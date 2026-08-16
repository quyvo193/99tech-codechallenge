# Scoreboard Module — Specification

Specification for the `scoreboard` module of the API service. It owns user scores, exposes the top 10 leaderboard, pushes live updates to connected clients, and is the only component allowed to mutate a score.

Audience: the backend engineering team implementing it. Everything under [Scope](#scope) is in scope for the first release; [Improvements](#improvements-and-open-questions) lists what we deliberately left out.

## Scope

In scope:

- Apply a score increment triggered by a completed user action.
- Serve the current top 10 scoreboard.
- Push live scoreboard updates to clients without polling.
- Reject unauthorised or replayed increments, and keep an audit trail of every change.

Out of scope:

- What the action is, and how it is performed. The module only consumes a proof that it happened.
- User registration, login, and issuance of access tokens. Handled by the existing auth service.
- Historical/seasonal leaderboards, per-region boards, and rewards.

## Terminology

| Term             | Meaning                                                                                            |
| ---------------- | -------------------------------------------------------------------------------------------------- |
| Action           | Any user activity the product decides is worth points. Opaque to this module.                      |
| Action Service   | The backend component that owns and verifies an action. May be another module in the same service. |
| Completion token | Short-lived, single-use, server-signed proof that a specific user completed a specific action.     |
| Score event      | A persisted record of one applied increment. Source of truth for the audit trail.                  |
| Scoreboard       | The ordered top 10 users by total score.                                                           |

## Architecture

```mermaid
flowchart LR
    subgraph Client
        UI[Web app]
    end

    subgraph API[API service]
        AUTH[Auth middleware]
        ACT[Action service]
        SCORE[Scoreboard module]
        STREAM[Stream handler - SSE]
    end

    subgraph Data
        PG[(PostgreSQL<br/>users, score_events)]
        REDIS[(Redis<br/>sorted set, jti keys, pub/sub)]
    end

    UI -->|1 - complete action| ACT
    ACT -->|2 - completion token| UI
    UI -->|3 - POST /scores/actions| AUTH --> SCORE
    SCORE -->|4 - write event and total| PG
    SCORE -->|5 - ZADD, ZREVRANK| REDIS
    SCORE -->|6 - recompute top 10 if changed| PG
    SCORE -->|6b - cache and publish| REDIS
    REDIS -->|7 - fan-out to every instance| STREAM
    STREAM -->|8 - scoreboard event| UI
```

The API service runs as N stateless instances behind a load balancer. A client's SSE connection lands on one instance, but a score can be written on any instance, so update notifications travel between instances over Redis pub/sub.

PostgreSQL is the source of truth, and the only place the board is ordered.
Redis holds a derived sorted set used for ranking and change detection, plus a
cache of the rendered board; everything in it can be rebuilt from PostgreSQL at
any time. See [Ordering and ties](#ordering-and-ties) for why the split falls
there.

## Authorisation model

The core requirement is that a user must not be able to raise their own score by calling the API directly. The rules below are non-negotiable for the implementation.

1. **The caller never sends a score or a delta.** The request carries only a completion token. The point value is resolved server-side from the action type, using a configuration table the client cannot influence.
2. **The user identity comes from the access token**, i.e. the `sub` claim verified by the auth middleware. A `userId` in the request body is ignored; if present it is rejected as a malformed request.
3. **The increment is authorised by a completion token** that only a backend component can mint. Two supported issuance paths:
   - _Server-verified action (preferred)._ The Action Service observes the completion itself and mints the token. The client only relays it.
   - _Client-reported action._ The client calls the Action Service to open an action session before starting; that service applies its own validity rules (session exists, belongs to this user, unused, minimum elapsed time, any gameplay checks) and mints the token on completion. This module trusts the Action Service, not the client.
4. **The token is single-use.** Its `jti` is consumed atomically; a replay is rejected with `409`.
5. **Every applied increment is written to `score_events`** with the token id, action type, resolved points, resulting total, request id, IP and user agent, so any score can be explained and reversed.

If a future action is fully client-side and unverifiable, that is an Action Service problem, not a scoreboard problem. This module's guarantee is: _no score changes without a token minted by a trusted backend component._

### Completion token

A JWT signed with an asymmetric key (EdDSA or RS256) held by the Action Service. The scoreboard module verifies with the public key fetched from the internal JWKS endpoint and cached. A symmetric secret is acceptable only while both live in the same deployable.

```json
{
  "iss": "action-service",
  "aud": "scoreboard",
  "sub": "<userId>",
  "jti": "<uuid, unique per completion>",
  "act": "<actionType>",
  "ref": "<action instance id, for the audit trail>",
  "iat": 1760000000,
  "exp": 1760000120
}
```

Rules:

- TTL is 120 seconds. Longer TTLs widen the replay window; shorter ones break on slow mobile networks.
- `aud` must equal `scoreboard` and `iss` must be an allow-listed issuer, so a token minted for another service cannot be reused here.
- `sub` must equal the authenticated user. A mismatch is `403` and is logged as a security event — it means a user is relaying somebody else's token.
- `act` must exist in the action catalogue and be enabled. Unknown or disabled types are `422`.

### Defence in depth

| Control             | Rule                                                         | Response                            |
| ------------------- | ------------------------------------------------------------ | ----------------------------------- |
| Rate limit per user | 10 increments / minute, burst 20                             | `429` with `Retry-After`            |
| Rate limit per IP   | 100 increments / minute                                      | `429`                               |
| Daily cap per user  | Configurable per action type, e.g. 500 points/day            | `429`, security event               |
| Anomaly detection   | Async job flags users whose daily gain exceeds the p99 by 3x | Flag for review, no automatic block |
| Audit trail         | Every event in `score_events`, immutable                     | Enables reversal                    |
| Admin reversal      | Internal endpoint writes a compensating event                | Score never edited in place         |

**Rate limiter algorithm.** Two adjacent fixed-window counters, not a literal
sliding window log. Each `INCR`s `ratelimit:user:<id>:<minute>` with a 120s
expiry, and the check weights the previous bucket by how much of it still falls
inside the trailing 60 seconds:

```
count = current + previous * (1 - elapsedFractionOfCurrentWindow)
```

Two integers per user per minute, and one round trip. A true sliding window
needs a sorted set holding one member per request, which is the accurate answer
and roughly two orders of magnitude more memory at this write rate; the
approximation is wrong only at the boundary and only by less than one window's
worth of burst. Implement it as a Lua script so the read and the increment are
atomic — done as separate calls, two concurrent requests both read the
pre-increment value and both pass a limit of one.

**Daily cap.** `INCR dailycap:<userId>:<actionType>:<yyyymmdd>` against
`action_catalogue.daily_cap`, expiring after 48h. This counter is a fast path
and may drift if Redis is flushed; `score_events` is authoritative, and the
reconciliation job rebuilds the day's counters alongside the sorted set.

Transport is HTTPS only; access tokens are short-lived and refreshed by the existing auth flow.

## Data model

PostgreSQL:

```sql
CREATE TABLE users (
  id           UUID PRIMARY KEY,
  display_name TEXT NOT NULL,
  score        BIGINT NOT NULL DEFAULT 0,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE score_events (
  id            BIGSERIAL PRIMARY KEY,
  user_id       UUID NOT NULL REFERENCES users (id),
  token_id      UUID NOT NULL,            -- jti of the completion token
  action_type   TEXT NOT NULL,
  points        INTEGER NOT NULL,         -- negative for reversals
  score_after   BIGINT NOT NULL,
  request_id    TEXT NOT NULL,
  ip            INET,
  user_agent    TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX uq_score_events_token ON score_events (token_id);
CREATE INDEX ix_score_events_user_created ON score_events (user_id, created_at DESC);
CREATE INDEX ix_users_score ON users (score DESC, updated_at ASC);

CREATE TABLE action_catalogue (
  action_type TEXT PRIMARY KEY,
  points      INTEGER NOT NULL CHECK (points > 0),
  daily_cap   INTEGER,
  enabled     BOOLEAN NOT NULL DEFAULT true
);
```

`uq_score_events_token` is the durable idempotency guarantee. The Redis `jti` check is a fast path; this constraint is what actually makes double-apply impossible, including across a Redis flush.

Redis:

| Key                                         | Type            | Purpose                                                                                                          |
| ------------------------------------------- | --------------- | ---------------------------------------------------------------------------------------------------------------- |
| `scoreboard:global`                         | Sorted set      | `member = userId`, `score = total`. Change detection and `ZREVRANK`. Not the ordering authority — see below.     |
| `scoreboard:top10`                          | String (JSON)   | The rendered board, `displayName` included. TTL 60s, rewritten whenever the board changes.                       |
| `token:jti:<jti>`                           | String          | Single-use marker, `SET NX` with TTL = token TTL + 60s. Deleted if the transaction that followed it rolled back. |
| `idem:<userId>:<key>`                       | String (JSON)   | Stored response for an `Idempotency-Key`, TTL 24h. Namespaced by user so one caller cannot probe another's keys. |
| `ratelimit:user:<id>:<minute>`              | String          | Fixed-window counter, `INCR` + `EXPIRE 120`. Two adjacent buckets are weighted to approximate a sliding window.  |
| `dailycap:<userId>:<actionType>:<yyyymmdd>` | String          | Daily cap counter, `INCR` + `EXPIRE 48h`.                                                                        |
| `scoreboard:events`                         | Pub/sub channel | Cross-instance fan-out of board changes.                                                                         |

`displayName` is denormalised into `scoreboard:top10` so a read never joins
against `users`. A rename must therefore invalidate that key; the reconciliation
job rewrites it regardless, so a missed invalidation self-corrects within 15
minutes rather than sticking.

### Ordering and ties

Ties are broken by the earlier `updated_at`, so a user who reached a score first
ranks higher.

A Redis sorted set cannot express that by itself. A member carries a single
64-bit float, and there is no room to pack a timestamp beside a `BIGINT` score
without losing precision in one of them. Rather than approximate it, the two
stores get different jobs:

- **PostgreSQL is the only place the board is ordered.**
  `SELECT ... ORDER BY score DESC, updated_at ASC LIMIT 10` against
  `ix_users_score` is one indexed query, and it runs when the board _changes_,
  not when it is _read_ — reads are served from `scoreboard:top10`.
- **Redis answers "did anything change?" and "what rank is this user?"**
  `ZADD` followed by `ZREVRANK` is O(log N) and needs no tie-break to be useful.

One consequence to pass on to the client team: the `rank` returned by
`POST /scores/actions` comes from `ZREVRANK`, which orders users tied on the
same score arbitrarily. It can therefore differ from a user's position on the
rendered board by up to the size of their tie group. For a user at rank 4,271
that is noise. Exact rank costs a
`SELECT COUNT(*) WHERE (score, updated_at) > (...)` per request, which is why it
is not the default.

Do not try to encode the timestamp into the sorted-set score. Schemes like
`score * 10^k - timestamp` hold only while `score` stays small, and they fail
silently — the board comes back subtly misordered rather than erroring — the
first time a user crosses the threshold.

## API

All endpoints are under `/api/v1`. Authenticated endpoints expect `Authorization: Bearer <accessToken>`.

### POST /scores/actions

Applies one increment. Requires authentication.

Request:

```json
{ "completionToken": "<jwt>" }
```

Response `200`:

```json
{
  "data": {
    "userId": "8a1f...",
    "score": 1450,
    "delta": 50,
    "rank": 7,
    "inTop10": true
  }
}
```

Behaviour. The two idempotency mechanisms answer different questions and the
order they run in is part of the contract:

1. **`Idempotency-Key`, if the header is present — checked first.** A stored
   response under `idem:<userId>:<key>` is replayed verbatim with its original
   status. Before processing, a marker is written with `SET NX`, so a second
   copy arriving while the first is still in flight gets `409 REQUEST_IN_FLIGHT`
   instead of both applying. The stored entry carries a hash of the request
   body: reusing a key with a _different_ body is `422
IDEMPOTENCY_KEY_REUSED`, never a silently wrong replay. The key is
   namespaced by the authenticated user so one caller cannot probe another's.
2. **Completion token verification**, then the single-use `jti` claim.
3. **A spent token is `409 TOKEN_ALREADY_USED`.** It does not return the
   previous result, because at that point the module cannot tell an honest
   retry from a genuine duplicate, and the latter is worth surfacing.

This is why the order matters: a client that times out mid-request and retries
is sending a token that is already spent. Without an `Idempotency-Key` it gets
`409` and the user loses points they earned. **`Idempotency-Key` is what makes
a retry safe, and the client team must treat it as required on every retry**,
not as an optional extra. Retrying without one is a client bug and `409` is the
honest answer to it.

`rank` is the user's global rank at the time of the write, from a Redis
`ZREVRANK`. It is cheap and the UI wants it; see [Ordering and
ties](#ordering-and-ties) for what it does and does not promise about
users on equal scores.

### GET /scoreboard

Public. Returns the current top 10.

```json
{
  "data": {
    "entries": [
      { "rank": 1, "userId": "8a1f...", "displayName": "Ada", "score": 9800 }
    ],
    "updatedAt": "2026-08-15T09:20:58.048Z"
  }
}
```

Served from `scoreboard:top10`. On a miss it is recomputed from PostgreSQL —
the ordering authority, see [Ordering and ties](#ordering-and-ties) — and
cached for 60s. If Redis is unavailable the same query serves the request
directly, so this endpoint stays correct with Redis entirely down.

### GET /scoreboard/stream

Public. Server-Sent Events. The client opens it once and keeps it open.

```
event: snapshot
data: {"entries":[...],"updatedAt":"..."}

event: update
data: {"entries":[...],"updatedAt":"..."}

event: heartbeat
data: {"t":"2026-08-15T09:21:28.000Z"}
```

- The first event is always a `snapshot`, so a client that connects late or reconnects is immediately correct without a separate fetch.
- `update` carries the full top 10, not a delta. Ten rows is small, and full replacement removes a whole class of client-side merge bugs.
- `heartbeat` every 30s keeps proxies from closing idle connections and lets the client detect a dead link.
- Updates are coalesced: at most one `update` per second per instance, and only when the top 10 actually changed. A score change outside the top 10 changes nothing visible and must not produce traffic.
- Clients reconnect with exponential backoff and jitter (1s → 30s). Since every connection starts with a snapshot, no event replay or `Last-Event-ID` handling is needed.

**Why SSE over WebSocket.** The traffic is one-directional server → client, SSE runs over plain HTTP/2 with no protocol upgrade, browsers reconnect natively, and it needs no extra infrastructure. If the product later needs client → server messages on the same channel, WebSocket becomes the right call; the client-facing contract is designed so that swap does not change the event payloads.

### Error responses

```json
{
  "error": {
    "code": "TOKEN_EXPIRED",
    "message": "Completion token has expired"
  }
}
```

| Status | Code                     | When                                                             |
| ------ | ------------------------ | ---------------------------------------------------------------- |
| 400    | `INVALID_REQUEST`        | Malformed body, or a body field the client is not allowed to set |
| 401    | `UNAUTHENTICATED`        | Missing/invalid access token                                     |
| 401    | `TOKEN_INVALID`          | Completion token fails signature, `aud` or `iss` checks          |
| 401    | `TOKEN_EXPIRED`          | Completion token past `exp`                                      |
| 403    | `TOKEN_SUBJECT_MISMATCH` | Token belongs to another user                                    |
| 409    | `TOKEN_ALREADY_USED`     | Replay of a spent token                                          |
| 409    | `REQUEST_IN_FLIGHT`      | Same `Idempotency-Key` while the first request is still running  |
| 422    | `IDEMPOTENCY_KEY_REUSED` | Same `Idempotency-Key`, different request body                   |
| 422    | `UNKNOWN_ACTION`         | Action type not in the catalogue or disabled                     |
| 429    | `RATE_LIMITED`           | Any rate limit or daily cap                                      |
| 503    | `SERVICE_UNAVAILABLE`    | Datastore unavailable                                            |

`TOKEN_EXPIRED` is `401`, alongside the other completion-token failures. An
earlier draft had it as `422`, which split one situation across two classes: the
token is a credential, and every way it can be unacceptable — bad signature,
wrong audience, too old — is an authentication failure the client resolves the
same way, by obtaining a new one. `422` is reserved for a request that is
authenticated and well-formed but asks for something the server will not do,
which is `UNKNOWN_ACTION` and `IDEMPOTENCY_KEY_REUSED`.

## Execution flows

### Score update

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant A as Action service
    participant S as Scoreboard module
    participant R as Redis
    participant P as PostgreSQL

    C->>A: Complete action
    A->>A: Verify completion, resolve action type
    A-->>C: completionToken (single-use, 120s)

    C->>S: POST /scores/actions (Bearer accessToken, Idempotency-Key, completionToken)
    S->>R: GET idem:{userId}:{key}
    alt stored response exists
        R-->>S: cached response
        S-->>C: replay original status and body
    end
    S->>S: Verify access token -> userId
    S->>S: Verify completion token (sig, aud, iss, exp, sub == userId)
    S->>R: SET token:jti:{jti} NX
    alt jti already present
        R-->>S: nil
        S-->>C: 409 TOKEN_ALREADY_USED
    else first use
        R-->>S: OK
        S->>R: Check rate limits and daily cap
        S->>P: BEGIN
        S->>P: INSERT score_events (unique on token_id)
        S->>P: UPDATE users SET score = score + points
        S->>P: COMMIT
        alt transaction failed
            P-->>S: error
            S->>R: DEL token:jti:{jti}
            S-->>C: 503 SERVICE_UNAVAILABLE
        else committed
            S->>R: ZADD scoreboard:global {newScore} {userId}
            S->>R: ZREVRANK -> rank
            S->>P: Recompute top 10 (ORDER BY score DESC, updated_at ASC)
            alt top 10 changed
                S->>R: SET scoreboard:top10, PUBLISH scoreboard:events
            end
            S->>R: SETEX idem:{userId}:{key} 24h {response}
            S-->>C: 200 { score, delta, rank, inTop10 }
        end
    end
```

The Redis `jti` check runs before the transaction so the common replay case
never touches PostgreSQL. That ordering creates two failure paths, and an
implementation must handle both:

- **The transaction fails** — deadlock, statement timeout, lost connection. The
  `jti` key is already set, so the honest retry a second later is rejected as a
  replay and the user permanently loses points they earned. The handler
  **must `DEL token:jti:<jti>` on the error path** before returning `503`. This
  is the case that is easy to miss, because the happy path and the
  process-death path both look fine without it.
- **The process dies between the `SET NX` and the commit.** Nothing is left to
  run a compensating delete, so the key simply expires on its TTL and a retry
  after that succeeds. `uq_score_events_token` covers the other side of it: if
  the commit did land before the process died, the retry hits the unique
  constraint and is reported as a replay rather than applied a second time.

Redis is the fast path; the unique index is the guarantee. **An implementation
that relies on the Redis check alone is incorrect** — a Redis flush would let
every token in flight be spent twice.

### Live update fan-out

```mermaid
sequenceDiagram
    autonumber
    participant C1 as Client A
    participant C2 as Client B
    participant I1 as API instance 1
    participant I2 as API instance 2
    participant R as Redis

    C1->>I1: GET /scoreboard/stream
    I1->>R: Read top 10
    I1-->>C1: event: snapshot
    C2->>I2: GET /scoreboard/stream
    I2-->>C2: event: snapshot

    Note over I2: A score is written on instance 2
    I2->>R: PUBLISH scoreboard:events

    R-->>I1: scoreboard:events
    R-->>I2: scoreboard:events
    I1-->>C1: event: update (coalesced, max 1/s)
    I2-->>C2: event: update

    loop every 30s
        I1-->>C1: event: heartbeat
    end
```

Each instance subscribes to `scoreboard:events` once at startup, not once per connection, and fans out in-process to its own connected clients.

### Failure handling

| Failure                       | Behaviour                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Redis down                    | Writes still commit to PostgreSQL. `GET /scoreboard` falls back to `SELECT ... ORDER BY score DESC, updated_at ASC LIMIT 10` — the same query that populates the cache, so the answer is identical, only slower. `POST` responses omit `rank`, since `ZREVRANK` is unavailable and computing it exactly per request is not worth a degraded-mode round trip. Live updates degrade: clients keep the connection but receive only heartbeats, and the snapshot on reconnect repairs the view. Log `scoreboard.redis_unavailable`. |
| Single-use check unavailable  | With Redis down the `jti` fast path is gone, so `uq_score_events_token` becomes the only replay defence. It is sufficient — a duplicate hits the unique violation and is reported as `409` — but every replay now costs a PostgreSQL round trip. Alert on it.                                                                                                                                                                                                                                                                   |
| PostgreSQL down               | `POST /scores/actions` returns `503`. Reads still served from Redis.                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Redis and PostgreSQL disagree | PostgreSQL wins. A reconciliation job rebuilds `scoreboard:global` from `users` every 15 minutes and on startup.                                                                                                                                                                                                                                                                                                                                                                                                                |
| SSE connection dropped        | Client reconnects with backoff and receives a fresh snapshot.                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Instance restart              | Connections drop, clients reconnect and land on any instance. No state is held in the process beyond the subscriber and the client set.                                                                                                                                                                                                                                                                                                                                                                                         |

## Non-functional requirements

The problem statement gives no numbers, so these are assumed. They are stated
here rather than left implicit because they are what the design is answerable
to — an architecture with no target cannot be reviewed, only admired.

Assumed scale:

|                               | Assumed                                         |
| ----------------------------- | ----------------------------------------------- |
| Registered users              | 1,000,000                                       |
| Daily active users            | 50,000                                          |
| Concurrent scoreboard viewers | 100,000 across 10 instances                     |
| Score increments              | 1,000/s sustained, 3,000/s peak                 |
| Scoreboard reads              | 5,000/s, almost all served from cache           |
| Score events retained         | ~90M/year, partitioned by month once it matters |

At a million members the `scoreboard:global` sorted set is roughly 80MB of
Redis — small enough to keep, large enough that it should not be rebuilt
casually. Two orders of magnitude smaller in either direction changes the
design: see the [improvements](#improvements-and-open-questions) for the
queue at 10x, and note that below ~100 increments/s Redis earns nothing here
and a single instance querying PostgreSQL directly would do.

Targets:

| Requirement                             | Target                                                                        |
| --------------------------------------- | ----------------------------------------------------------------------------- |
| `POST /scores/actions` latency          | p95 < 100ms, p99 < 250ms                                                      |
| Scoreboard update visible to clients    | < 1s from commit                                                              |
| `GET /scoreboard` latency               | p95 < 30ms (cache hit)                                                        |
| Concurrent SSE connections per instance | 10,000                                                                        |
| Write throughput                        | 1,000 increments/s sustained                                                  |
| Score correctness                       | No lost or double-applied increment under concurrent writes for the same user |

Concurrency for a single user is handled by the row-level lock from `UPDATE users SET score = score + :points`. Do not read-modify-write in application code.

## Observability

Metrics (Prometheus):

- `scoreboard_increment_total{result}` — `applied`, `replayed`, `rejected_auth`, `rate_limited`
- `scoreboard_increment_duration_seconds`
- `scoreboard_sse_connections` — gauge per instance
- `scoreboard_publish_total` and `scoreboard_publish_suppressed_total` — how often the top 10 actually changed
- `scoreboard_redis_unavailable_total`

Structured logs carry `requestId`, `userId`, `jti`, `actionType`, `points`. Never log the raw tokens.

Alerts: rejection rate > 5% of increments over 5 minutes (points at a broken client or an attack); p99 latency breach; Redis unavailable; reconciliation job finding more than 0 mismatches twice in a row.

## Acceptance criteria

The implementation is complete when:

1. A valid completion token increments the score exactly once and returns the new score and rank.
2. Replaying the same token returns `409` and leaves the score unchanged. Verified with concurrent duplicate requests, not just sequential ones.
3. A request with a token whose `sub` is another user returns `403` and emits a security event.
4. A request with an expired token returns `401`.
5. A request carrying `points` or `userId` in the body returns `400`.
6. Exceeding the per-user rate limit returns `429` with `Retry-After`, and the limiter holds under concurrent requests — two simultaneous calls against a limit of one must not both pass.
7. `GET /scoreboard` returns exactly 10 entries ordered by score desc, ties broken by earliest `updated_at`. Verified with users deliberately tied on the same score.
8. A client connected to `/scoreboard/stream` receives a snapshot on connect, and an update within 1s of a change to the top 10 written on a _different_ instance.
9. A score change that does not affect the top 10 produces no `update` event.
10. With Redis stopped, increments still commit and `GET /scoreboard` still returns correct data.
11. Killing an instance while clients are connected results in reconnection and a correct board, with no manual intervention.
12. **A failed transaction releases the `jti`.** With the database made to fail mid-transaction, the request returns `503` and an immediate retry with the same token succeeds. Without the compensating `DEL` this returns `409` and the user silently loses points, which is the defect this criterion exists to catch.
13. **A retry with the same `Idempotency-Key` replays the original response** rather than returning `409`, and the score moves exactly once. Reusing that key with a different body returns `422`.
14. **A second request arriving with the same `Idempotency-Key` while the first is still in flight** returns `409 REQUEST_IN_FLIGHT`, and the score moves exactly once.
15. **A Redis flush mid-flight does not permit a double apply**: replaying a token whose commit already landed is rejected by `uq_score_events_token`, not by the Redis marker.

Load test: 1,000 increments/s with 10,000 open SSE connections for 10 minutes, no connection leak, memory flat.

## Improvements and open questions

Deliberately excluded from the first release, listed so the team can plan for them.

**Worth doing soon**

1. **Move the write off the request path.** At high volume, `POST /scores/actions` can validate and enqueue to a durable queue, with a consumer applying the increment. It absorbs spikes and isolates the client from datastore latency, at the cost of the response no longer carrying the new score. Not worth it at the stated 1,000/s target — revisit at 10x.
2. **Rank pagination and "my rank" endpoint.** Users outside the top 10 currently see nothing about themselves. `GET /scoreboard/me` is a small addition users will ask for immediately.
3. **Mint the completion token with a per-user nonce issued at action start.** Closes the window where a token is intercepted in transit on a compromised client, at the cost of one extra round trip.
4. **Reversal tooling.** The data model supports compensating events, but there is no admin UI or endpoint in this release. Decide who is allowed to reverse a score and how it is approved before the first fraud case, not after.

**Consider when the shape of the product is clearer**

5. **Seasonal boards.** `score_events` already contains everything needed to compute a board over an arbitrary window; the current design only maintains an all-time total. If seasons are likely, agree on the key layout (`scoreboard:season:<id>`) before the sorted set is in production, since backfilling is easy but changing the read path is not.
6. **WebSocket instead of SSE**, if the client ever needs to send on the same channel. The payload contract is unchanged; only the transport differs.
7. **Dedicated read replica or a cache-only read path** if scoreboard reads grow far faster than writes, which is the usual pattern for a public leaderboard.
8. **Sharded fan-out.** One Redis pub/sub channel is fine to roughly 100k concurrent connections. Beyond that, either shard the channel or put a dedicated push service in front.

**Open questions for the product owner**

- Should users be able to hide their name from a public board? The design denormalises `displayName` into `scoreboard:top10`; an opt-out turns that into a per-read decision and is much cheaper to accommodate now than after the cache shape is in production.
- Do points ever expire or decay? A decaying score cannot use a plain running total and would change the data model significantly, so it is worth answering now.
- What is the intended behaviour when a user is banned — remove from the board, or freeze their score?
- Is the top 10 global only, or per region/friend group? Per-board keys are cheap to add now and expensive to retrofit.

**Note on trust.** Requirement 5 says "prevent malicious users from increasing scores without authorisation". This spec makes that true at the API boundary: a score cannot move without a backend-signed, single-use token. It does not make an _unverifiable client-side action_ trustworthy — if the Action Service mints tokens on the client's word alone, the API is honest about what it enforces and the cheat has simply moved one hop. Whoever implements the Action Service needs to read this paragraph.
