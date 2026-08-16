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

| Term | Meaning |
| --- | --- |
| Action | Any user activity the product decides is worth points. Opaque to this module. |
| Action Service | The backend component that owns and verifies an action. May be another module in the same service. |
| Completion token | Short-lived, single-use, server-signed proof that a specific user completed a specific action. |
| Score event | A persisted record of one applied increment. Source of truth for the audit trail. |
| Scoreboard | The ordered top 10 users by total score. |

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
    SCORE -->|5 - ZADD, read top 10| REDIS
    SCORE -->|6 - publish if top 10 changed| REDIS
    REDIS -->|7 - fan-out to every instance| STREAM
    STREAM -->|8 - scoreboard event| UI
```

The API service runs as N stateless instances behind a load balancer. A client's SSE connection lands on one instance, but a score can be written on any instance, so update notifications travel between instances over Redis pub/sub.

PostgreSQL is the source of truth. Redis holds a derived sorted set used for ranking and top-10 reads; it can be rebuilt from PostgreSQL at any time.

## Authorisation model

The core requirement is that a user must not be able to raise their own score by calling the API directly. The rules below are non-negotiable for the implementation.

1. **The caller never sends a score or a delta.** The request carries only a completion token. The point value is resolved server-side from the action type, using a configuration table the client cannot influence.
2. **The user identity comes from the access token**, i.e. the `sub` claim verified by the auth middleware. A `userId` in the request body is ignored; if present it is rejected as a malformed request.
3. **The increment is authorised by a completion token** that only a backend component can mint. Two supported issuance paths:
   - *Server-verified action (preferred).* The Action Service observes the completion itself and mints the token. The client only relays it.
   - *Client-reported action.* The client calls the Action Service to open an action session before starting; that service applies its own validity rules (session exists, belongs to this user, unused, minimum elapsed time, any gameplay checks) and mints the token on completion. This module trusts the Action Service, not the client.
4. **The token is single-use.** Its `jti` is consumed atomically; a replay is rejected with `409`.
5. **Every applied increment is written to `score_events`** with the token id, action type, resolved points, resulting total, request id, IP and user agent, so any score can be explained and reversed.

If a future action is fully client-side and unverifiable, that is an Action Service problem, not a scoreboard problem. This module's guarantee is: *no score changes without a token minted by a trusted backend component.*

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

| Control | Rule | Response |
| --- | --- | --- |
| Rate limit per user | 10 increments / minute, burst 20 | `429` with `Retry-After` |
| Rate limit per IP | 100 increments / minute | `429` |
| Daily cap per user | Configurable per action type, e.g. 500 points/day | `429`, security event |
| Anomaly detection | Async job flags users whose daily gain exceeds the p99 by 3x | Flag for review, no automatic block |
| Audit trail | Every event in `score_events`, immutable | Enables reversal |
| Admin reversal | Internal endpoint writes a compensating event | Score never edited in place |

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

| Key | Type | Purpose |
| --- | --- | --- |
| `scoreboard:global` | Sorted set | `member = userId`, `score = total`. Ranking and top-10 reads. |
| `scoreboard:top10` | String (JSON) | Cached rendered board, TTL 60s, refreshed on change. |
| `token:jti:<jti>` | String | Single-use marker, `SET NX` with TTL = token TTL + 60s. |
| `scoreboard:events` | Pub/sub channel | Cross-instance fan-out of board changes. |
| `ratelimit:user:<id>` | String | Sliding-window counter. |

Ties are broken by the earlier `updated_at`, so a user who reached a score first ranks higher. This must be applied consistently in both the SQL query and the Redis ordering, otherwise the board flickers between sources.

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

Behaviour:

- Idempotent by `jti`. Replaying the same token returns `409 TOKEN_ALREADY_USED`. It does not silently return the previous result, because a client that legitimately retries has a network-level retry path (below) and a genuine duplicate is a signal worth surfacing.
- Clients retrying after a timeout should send the same `Idempotency-Key` header; the module stores the response keyed by that header for 24h and replays it, so a lost response does not cost the user their points.
- `rank` is the user's global rank at the time of the write. Computing it for every request is an extra Redis `ZREVRANK`; it is cheap and the UI wants it.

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

Served from `scoreboard:top10` when warm, otherwise recomputed from Redis and cached. Falls back to PostgreSQL if Redis is unavailable.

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
{ "error": { "code": "TOKEN_EXPIRED", "message": "Completion token has expired" } }
```

| Status | Code | When |
| --- | --- | --- |
| 400 | `INVALID_REQUEST` | Malformed body, or a body field the client is not allowed to set |
| 401 | `UNAUTHENTICATED` | Missing/invalid access token |
| 401 | `TOKEN_INVALID` | Completion token fails signature, `aud` or `iss` checks |
| 403 | `TOKEN_SUBJECT_MISMATCH` | Token belongs to another user |
| 409 | `TOKEN_ALREADY_USED` | Replay |
| 422 | `TOKEN_EXPIRED` | Token past `exp` |
| 422 | `UNKNOWN_ACTION` | Action type not in the catalogue or disabled |
| 429 | `RATE_LIMITED` | Any rate limit or daily cap |
| 503 | `SERVICE_UNAVAILABLE` | Datastore unavailable |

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

    C->>S: POST /scores/actions (Bearer accessToken, completionToken)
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
        S->>R: ZADD scoreboard:global {newScore} {userId}
        S->>R: ZREVRANGE 0 9 -> new top 10
        alt top 10 changed
            S->>R: PUBLISH scoreboard:events {top10}
        end
        S-->>C: 200 { score, delta, rank, inTop10 }
    end
```

The Redis `jti` check happens before the transaction so the common replay case never touches PostgreSQL. If the process dies between the `SET NX` and the commit, the `jti` key expires and the retry succeeds; the unique index catches the case where the commit actually landed.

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

| Failure | Behaviour |
| --- | --- |
| Redis down | Writes still commit to PostgreSQL. `GET /scoreboard` falls back to `SELECT ... ORDER BY score DESC LIMIT 10`. Live updates degrade: clients keep the connection but receive only heartbeats, and the snapshot on reconnect repairs the view. Log `scoreboard.redis_unavailable`. |
| PostgreSQL down | `POST /scores/actions` returns `503`. Reads still served from Redis. |
| Redis and PostgreSQL disagree | PostgreSQL wins. A reconciliation job rebuilds `scoreboard:global` from `users` every 15 minutes and on startup. |
| SSE connection dropped | Client reconnects with backoff and receives a fresh snapshot. |
| Instance restart | Connections drop, clients reconnect and land on any instance. No state is held in the process beyond the subscriber and the client set. |

## Non-functional requirements

| Requirement | Target |
| --- | --- |
| `POST /scores/actions` latency | p95 < 100ms, p99 < 250ms |
| Scoreboard update visible to clients | < 1s from commit |
| `GET /scoreboard` latency | p95 < 30ms (cache hit) |
| Concurrent SSE connections per instance | 10,000 |
| Write throughput | 1,000 increments/s sustained |
| Score correctness | No lost or double-applied increment under concurrent writes for the same user |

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
4. A request with an expired token returns `422`.
5. A request carrying `points` or `userId` in the body returns `400`.
6. Exceeding the per-user rate limit returns `429` with `Retry-After`.
7. `GET /scoreboard` returns exactly 10 entries ordered by score desc, ties broken by earliest `updated_at`.
8. A client connected to `/scoreboard/stream` receives a snapshot on connect, and an update within 1s of a change to the top 10 written on a *different* instance.
9. A score change that does not affect the top 10 produces no `update` event.
10. With Redis stopped, increments still commit and `GET /scoreboard` still returns correct data.
11. Killing an instance while clients are connected results in reconnection and a correct board, with no manual intervention.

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

- Should users be able to hide their name from a public board? This affects whether `displayName` can be cached in Redis or must be joined per read.
- Do points ever expire or decay? A decaying score cannot use a plain running total and would change the data model significantly, so it is worth answering now.
- What is the intended behaviour when a user is banned — remove from the board, or freeze their score?
- Is the top 10 global only, or per region/friend group? Per-board keys are cheap to add now and expensive to retrofit.

**Note on trust.** Requirement 5 says "prevent malicious users from increasing scores without authorisation". This spec makes that true at the API boundary: a score cannot move without a backend-signed, single-use token. It does not make an *unverifiable client-side action* trustworthy — if the Action Service mints tokens on the client's word alone, the API is honest about what it enforces and the cheat has simply moved one hop. Whoever implements the Action Service needs to read this paragraph.
