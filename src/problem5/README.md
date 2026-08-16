# A Crude Server

CRUD API for a `product` resource. Express + TypeScript, persisted in SQLite
via `better-sqlite3`.

## Run

Requires Node.js 20+. Serves on <http://localhost:3000>.

```bash
npm install
cp .env.example .env    # optional, every variable has a default
npm run dev             # restarts on change
```

```bash
npm run build && npm start   # compiled
npm test                     # 52 tests
npm run typecheck
npm run lint
npm run bench                # measures throughput, see Capacity
```

The `products` table is created at startup, so there is no migration step.

## Configuration

Every variable has a default, so an absent `.env` is fine. Values are validated
at startup and the process **exits rather than starting on a bad one** — a typo
in `PORT` should not surface later as an unrelated connection failure.

| Variable                | Default         | Description                                                   |
| ----------------------- | --------------- | ------------------------------------------------------------- |
| `PORT`                  | `3000`          | HTTP port                                                     |
| `DATABASE_FILE`         | `./data/app.db` | SQLite file, created with its parent directory on first start |
| `NODE_ENV`              | `development`   | `development`, `test` or `production`                         |
| `LOG_LEVEL`             | `info`          | `fatal` … `trace`, or `silent`                                |
| `CORS_ORIGIN`           | `*`             | Comma-separated allowed origins, or `*`                       |
| `RATE_LIMIT_WINDOW_MS`  | `60000`         | Rate limit window for `/api`                                  |
| `RATE_LIMIT_MAX`        | `100`           | Requests per window, per IP                                   |
| `SHUTDOWN_TIMEOUT_MS`   | `10000`         | Grace period for in-flight requests on `SIGTERM`              |
| `KEEP_ALIVE_TIMEOUT_MS` | `65000`         | Idle keep-alive timeout; must exceed the proxy's in front     |

## Resource

```json
{
  "id": "uuid",
  "name": "Keyboard",
  "category": "tech",
  "price": 49.5,
  "quantity": 10,
  "createdAt": "2026-08-15T09:20:58.048Z",
  "updatedAt": "2026-08-15T09:20:58.048Z"
}
```

`id`, `createdAt` and `updatedAt` are server-assigned. Sending them is a `400`
rather than a silent ignore, so a client cannot pick its own id or backdate a
record and believe it worked.

## Endpoints

| Method   | Path                | Description                          |
| -------- | ------------------- | ------------------------------------ |
| `GET`    | `/health`           | Liveness, including a database query |
| `POST`   | `/api/products`     | Create                               |
| `GET`    | `/api/products`     | List, with filters                   |
| `GET`    | `/api/products/:id` | Read one                             |
| `PATCH`  | `/api/products/:id` | Update one or more fields            |
| `DELETE` | `/api/products/:id` | Delete                               |

### Create

`name`, `category` and `price` are required; `quantity` defaults to `0`.

```bash
curl -X POST http://localhost:3000/api/products \
  -H 'Content-Type: application/json' \
  -d '{"name":"Keyboard","category":"tech","price":49.5,"quantity":10}'
```

### List

| Query param | Description                                                                          |
| ----------- | ------------------------------------------------------------------------------------ |
| `name`      | Partial, case-insensitive match. `%` and `_` are matched literally, not as wildcards |
| `category`  | Exact match                                                                          |
| `minPrice`  | Price greater than or equal to                                                       |
| `maxPrice`  | Price less than or equal to                                                          |
| `sortBy`    | `createdAt` (default), `price`, `name`                                               |
| `order`     | `desc` (default), `asc`                                                              |
| `limit`     | 1–100, default `20`                                                                  |
| `offset`    | Default `0`                                                                          |

```bash
curl "http://localhost:3000/api/products?category=tech&maxPrice=30&sortBy=price&order=asc"
```

```json
{
  "data": [],
  "meta": { "total": 0, "limit": 20, "offset": 0 }
}
```

`meta.total` counts every row matching the filters, not the size of the page.
Results are ordered by the requested column and then by `id`, so paging over
rows that share a price or a timestamp cannot skip or repeat records. The `id`
tie-break runs in the same direction as the sort, which keeps the ordering a
single index walk — see [Capacity](#capacity).

### Update

`PATCH` replaces only the fields present in the body; anything omitted keeps
its current value.

```bash
curl -X PATCH http://localhost:3000/api/products/<id> \
  -H 'Content-Type: application/json' \
  -d '{"price":59.9}'
```

### Delete

```bash
curl -X DELETE http://localhost:3000/api/products/<id>   # 204 No Content
```

## Errors

Every failure returns the same shape. Branch on `code`, which is stable;
`message` is free to be reworded.

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Validation failed",
    "details": [{ "field": "price", "message": "Number must be greater than or equal to 0" }]
  }
}
```

| Status | Code                | When                                                        |
| ------ | ------------------- | ----------------------------------------------------------- |
| 400    | `VALIDATION_ERROR`  | Body or query fails validation; `details` names each field  |
| 400    | `INVALID_JSON`      | Body is not parseable JSON                                  |
| 404    | `PRODUCT_NOT_FOUND` | No product with that id                                     |
| 404    | `ROUTE_NOT_FOUND`   | No such route                                               |
| 413    | `PAYLOAD_TOO_LARGE` | Body over 100 kB                                            |
| 429    | `RATE_LIMITED`      | Rate limit exhausted                                        |
| 500    | `INTERNAL_ERROR`    | Unexpected. Logged in full; the client is told nothing else |

## Capacity

The target is 50 req/s sustained and 200 at peak over roughly 10,000 products,
which is the assumption recorded in [`ASSUMPTIONS.md`](../../ASSUMPTIONS.md).
`npm run bench` checks it: it seeds a real database, starts the full app and
drives it over HTTP, so a reviewer can reproduce the numbers with no external
load tool.

10,000 rows, concurrency 50, Node 22 on an M3:

| Scenario                        | Service time | Sustained   | Headroom over peak |
| ------------------------------- | ------------ | ----------- | ------------------ |
| `GET /products/:id`             | 0.10ms       | 9,041 req/s | 45×                |
| `GET /products` (page 1)        | 0.15ms       | 5,991 req/s | 30×                |
| `GET /products` (filter + sort) | 0.17ms       | 5,326 req/s | 27×                |
| `POST /products`                | 0.15ms       | 4,135 req/s | 21×                |
| `GET /products` (deep offset)   | 0.26ms       | 3,900 req/s | 20×                |
| `GET /products?name=…`          | 1.82ms       | 553 req/s   | 2.8×               |

_Service time_ is measured at concurrency 1 and _sustained_ at concurrency 50.
The gap between them matters more than usual here: `better-sqlite3` is
synchronous, so a query does not yield and requests queue behind it on one
thread. Latency under load is close to service time × concurrency, which makes
service time the only number worth optimising.

**Where it stops.** The name filter is the floor, and the only endpoint whose
cost grows with the table: 1.8ms per request at 10k rows, 4.8ms at 25k, 22ms at
100k. `LIKE '%term%'` has a leading wildcard, so no B-tree can help and SQLite
scans. It becomes the binding constraint at roughly 50,000 products — before
write throughput or connection count come anywhere near their limits.

The fix at that point is a trigram FTS5 index. I prototyped one and measured it
**slower** — 4× on selective terms, 6× on common ones, plus 29% on database
size — because an external-content FTS5 table materialises every matching
rowid and then looks each row up, while the plain scan stops as soon as it has
filled a page. It is the right tool at a size where the scan is hopeless and
the wrong one here, so it is not in the code.

**Indexes.** Every list query ends in `ORDER BY <column> <dir>, id <dir>`, and
there is one composite index per (filter, sort column) pair to match. Aligning
the tie-break direction with the sort is what makes them usable: `price DESC,
id ASC` is a perfectly stable order but matches no index, so SQLite sorted the
whole result set in a temp B-tree — 33ms per request on a deep offset at 100k
rows, against 1.4ms once the directions agree. Six tests in
`repository.test.ts` read the real query plan and fail if that regresses,
because the HTTP responses are identical either way.

## Design notes

**Validation at the edge, in one place.** Zod parses every body and query
string, and the inferred types are what the rest of the code is written
against, so there is no second definition of a product to drift out of sync.
Schemas are `.strict()`: an unrecognised field is an error rather than a silent
drop, which is what turns a client-supplied `id` into a `400`.

**SQL injection.** All values are bound parameters. `sortBy` is the exception —
it becomes part of the SQL text, where binding cannot help — so it is mapped
through a whitelist and never interpolated from client input. Note that binding
stops injection but not wildcards: `name` is additionally escaped, because
otherwise `?name=%` reaches SQLite as a pattern matching every row.

**Dependency injection over module singletons.** `createDb`,
`createProductRepository` and `createApp` are factories. Nothing opens a
connection as an import side effect, which is what lets every test run against
its own `:memory:` database and lets the process decide when I/O begins.

**Operational behaviour.** Structured JSON logs carry an `x-request-id`, reused
from the inbound header when present and echoed back. `SIGTERM` drains
in-flight requests and closes the database before exit. `trust proxy` is set to
one hop: left at the default, every caller looks like the load balancer and the
rate limiter collapses into a single global bucket, while trusting blindly
instead lets a client forge `X-Forwarded-For` straight past it.
`keepAliveTimeout` is raised to 65s for a related reason: Node closes an idle
connection after 5s, a load balancer holds its own for 60, and the proxy then
reuses a socket the server has already closed — which surfaces as intermittent
502s that no application log explains.

## Structure

```
scripts/
  bench.ts                throughput measurement, no external load tool
src/
  app.ts                  express app factory and middleware wiring
  config.ts               environment schema and parsed configuration
  db.ts                   sqlite connection factory, schema and indexes
  index.ts                entry point, listener and graceful shutdown
  test-support.ts         in-memory app builder for tests
  middleware/errors.ts    404 and error handling
  products/
    repository.ts         data access
    routes.ts             route handlers
    schemas.ts            zod validation schemas
    products.test.ts      integration tests over HTTP
    repository.test.ts    query plan and ordering tests
```

## What I would add next

Left out deliberately to keep the scope to the exercise:

1. **Authentication.** There is none. Every endpoint is public, and the rate
   limit is per IP because there is no user to attribute a request to.
2. **Cursor pagination.** `offset` still walks the rows it skips — 1.4ms at
   100k rows, which is tolerable, but the cost is linear and a client paging to
   the end pays it on every page. A cursor over `(sortColumn, id)` removes it,
   and the ordering is already the total order a cursor needs.
3. **Indexed name search**, if the catalogue outgrows the ceiling in
   [Capacity](#capacity). Postgres with a `pg_trgm` GIN index is the honest
   answer; SQLite's trigram FTS5 measured slower at this size.
4. **Migrations.** `CREATE TABLE IF NOT EXISTS` at startup cannot express a
   schema change. Anything beyond this exercise needs versioned migrations
   before the first column is altered.
5. **A service layer.** Routes call the repository directly, which is honest
   while the handlers are this thin. Once a write spans more than one table or
   has a side effect, that logic needs somewhere to live other than the route.
6. **Postgres.** SQLite is the right call for a self-contained exercise, but it
   is a single file: it does not survive more than one instance, and moving to
   it means running a server alongside the app.
7. **Optimistic concurrency.** Two clients patching the same product both
   succeed and the last write wins. An `If-Match` header against a version
   column would let the loser know it lost.
