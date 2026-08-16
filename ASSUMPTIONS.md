# Assumptions

The brief says to note uncertainties and declare assumptions. These are mine.

Each one says what the problem left open and what I assumed instead. Where the
assumption drives a design decision, it says what changes if it is wrong.

## Scale

Neither problem states a size, so I picked one. Without a number, "is this fast
enough?" has no answer and any architecture is defensible.

|                  | Problem 5 — product API      | Problem 6 — scoreboard                   |
| ---------------- | ---------------------------- | ---------------------------------------- |
| Registered users | 200 internal API clients     | 1,000,000                                |
| Active at peak   | 50 concurrent                | 50,000 daily, 100,000 concurrent viewers |
| Writes           | 50 req/s sustained, 200 peak | 1,000 score increments/s                 |
| Reads            | included above               | 5,000 scoreboard reads/s, mostly cached  |
| Data size        | 10,000 products              | 1M user rows, ~90M score events/year     |
| Instances        | 1                            | 10, stateless, behind a load balancer    |

**Problem 5 meets this, measured.** `npm run bench` seeds 10,000 products and
drives the real HTTP stack. Against the 200 req/s peak above:

| Endpoint                        | Sustained   | Headroom |
| ------------------------------- | ----------- | -------- |
| `GET /products/:id`             | 9,041 req/s | 45×      |
| `GET /products` (page 1)        | 5,991 req/s | 30×      |
| `GET /products` (filter + sort) | 5,326 req/s | 27×      |
| `POST /products`                | 4,135 req/s | 21×      |
| `GET /products?name=…`          | 553 req/s   | 2.8×     |

The name filter is the floor because `LIKE '%term%'` cannot use an index, so it
scans. It also scales linearly with the table where everything else is flat:
1.8ms per request at 10k rows, 4.8ms at 25k, 22ms at 100k. **That is the
binding constraint, and it binds at roughly 50,000 products** — not the write
rate, not the connection count. Past that point the fix is a trigram FTS5 index
or Postgres, and the [README](./src/problem5/README.md#capacity) says so.

**Problem 6's numbers are targets, not measurements** — it is a specification,
so there is nothing to run. They are in the spec's non-functional requirements
so an implementer can fail them.

If problem 6's real scale is 100× smaller, Redis and the entire fan-out layer
are unjustified and a single instance polling Postgres would do. If it is 10×
larger, the write moves off the request path onto a queue. Both are noted in
the spec.

## Problem 4 — sum to n

1. **"Unique" means a different algorithm**, not a renamed loop. The three
   differ in time and space complexity, which is what makes the requested
   complexity commentary worth writing.
2. **Integers only.** `5.5` is outside the stated domain, and the three
   disagree on it — `15`, `17.875`, and a stack overflow. The domain is
   documented rather than enforced: the problem asks for three implementations,
   so validation in each of them would be scope the exercise did not ask for.
3. **`|n| <= 134_217_727`**, past which `n(n+1)/2` stops being exact. The
   problem says to _assume_ the result fits, so the functions assume it. A test
   pins the boundary, so the number is checked rather than remembered.
4. **Negative `n` sums the other way**, so `sum_to_n(-5) === -15`. Returning
   `0` is equally valid — I chose this because it makes
   `sum_to_n(-n) === -sum_to_n(n)` hold, which is a property a test can pin.

## Problem 5 — a crude server

| Unspecified      | Assumed                                                                                                                                                     | If wrong                                                                 |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| The resource     | A `product`. It gives one text filter, one exact filter and one numeric range, so "basic filters" is a real requirement rather than a formality.            | Only the schema changes.                                                 |
| The database     | SQLite. "Simple" read as _nothing to install_ — `npm install && npm run dev` works on a clean machine.                                                      | Postgres touches `db.ts` and `repository.ts`, and needs a server to run. |
| Authentication   | **None.** Nothing asks for it, and inventing a scheme would bury the CRUD surface being assessed. So every endpoint is public and the rate limit is per IP. | It is the first item in _What I would add next_.                         |
| Update semantics | `PATCH`, partial. Omitted fields keep their value.                                                                                                          |                                                                          |
| Deletion         | Hard delete, `204`. Nothing implies an audit trail.                                                                                                         |                                                                          |
| Unknown fields   | Rejected, not ignored. A client-supplied `id` is a `400`, so nobody believes they set something they did not.                                               |                                                                          |

Rate limiting, structured logs, graceful shutdown and the health check are not
in the statement. I added them because "connected to a database" implies
something a person has to run.

## Problem 6 — architecture

### The one that matters

> "There is an action a user can perform that increases their score. **We do not
> need to know what this action is.**"

Taken literally this is unimplementable: you cannot verify what you may not
know about. My assumption resolves it —

**The module never sees the action. It consumes a proof that one happened.** A
separate Action Service, which does know, mints a short-lived single-use signed
token. The scoreboard verifies the token and resolves the point value
server-side.

This is what lets the module be specified alone while still satisfying
requirement 5. It also bounds what the spec can promise: if the Action Service
mints tokens on the client's word, the cheat has moved one hop and the API is
merely honest about it.

### "Without authorisation", defined

The phrase is undefined, so I read it as all of:

1. The caller never sends a score or a delta. A body with `points` or `userId`
   is a `400`.
2. Identity comes from the access token, never the body.
3. No increment without a token minted by a trusted backend component.
4. A token applies at most once, guaranteed by a unique index — Redis is only
   the fast path.
5. Every increment is auditable and reversible.

Rate limits and daily caps bound the damage from a compromised Action Service.
They do not authorise anything.

### The rest

| Unspecified       | Assumed                                                                                         | If wrong                                                                                                                                                                                       |
| ----------------- | ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Deliverable       | A specification, not code. The problem asks for documentation, a diagram and improvement notes. |                                                                                                                                                                                                |
| Live updates      | Server-Sent Events. One-directional traffic, no protocol upgrade, native browser reconnect.     | WebSocket changes the transport only; the payload contract is designed to survive the swap.                                                                                                    |
| Datastores        | Postgres as source of truth, Redis for ranking, single-use markers, rate limits and pub/sub.    | Without Redis every path still works, just slower — the spec covers each one.                                                                                                                  |
| Tie-breaks        | Equal scores rank by earliest `updated_at`. "Top 10" needs a deterministic order.               | This is why Postgres, not Redis, orders the board: a sorted-set score is one float and cannot hold a `BIGINT` and a timestamp. Drop the tie-break and a Redis-only read path becomes possible. |
| Board shape       | Top 10, global, all-time.                                                                       | Seasons and regions are cheap to plan now, expensive to retrofit.                                                                                                                              |
| Reading the board | Public. Only the increment endpoint authenticates.                                              | Middleware change only.                                                                                                                                                                        |
| Scores            | Only ever increase, except admin reversals written as compensating events.                      | Decay cannot use a running total and would change the schema.                                                                                                                                  |
| The service       | Already exists. This is a module inside it, not a new deployable.                               |                                                                                                                                                                                                |

Four questions need a product owner rather than an engineer — name privacy,
score decay, banned users, and board segmentation. They are listed as open
questions in the spec instead of being assumed away.

## Verified, not assumed

- Problem 4 — 12 tests. The domain bound was found by brute force, not recalled.
- Problem 5 — 52 tests, including six that read the real SQLite query plan and
  fail if a change makes the list endpoint sort instead of using an index.
  Throughput and graceful shutdown were checked against the running server.
- Problem 6 — all three diagrams rendered to confirm they parse.
