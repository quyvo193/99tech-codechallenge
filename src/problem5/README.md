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
npm test                     # 35 integration tests
npm run typecheck
npm run lint
```

The `products` table is created at startup, so there is no migration step.

## Configuration

Every variable has a default, so an absent `.env` is fine. Values are validated
at startup and the process **exits rather than starting on a bad one** — a typo
in `PORT` should not surface later as an unrelated connection failure.

| Variable               | Default         | Description                                                   |
| ---------------------- | --------------- | ------------------------------------------------------------- |
| `PORT`                 | `3000`          | HTTP port                                                     |
| `DATABASE_FILE`        | `./data/app.db` | SQLite file, created with its parent directory on first start |
| `NODE_ENV`             | `development`   | `development`, `test` or `production`                         |
| `LOG_LEVEL`            | `info`          | `fatal` … `trace`, or `silent`                                |
| `CORS_ORIGIN`          | `*`             | Comma-separated allowed origins, or `*`                       |
| `RATE_LIMIT_WINDOW_MS` | `60000`         | Rate limit window for `/api`                                  |
| `RATE_LIMIT_MAX`       | `100`           | Requests per window, per IP                                   |
| `SHUTDOWN_TIMEOUT_MS`  | `10000`         | Grace period for in-flight requests on `SIGTERM`              |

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
rows that share a price or a timestamp cannot skip or repeat records.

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

## Structure

```
src/
  app.ts                  express app factory and middleware wiring
  config.ts               environment schema and parsed configuration
  db.ts                   sqlite connection factory and schema
  index.ts                entry point, listener and graceful shutdown
  test-support.ts         in-memory app builder for tests
  middleware/errors.ts    404 and error handling
  products/
    repository.ts         data access
    routes.ts             route handlers
    schemas.ts            zod validation schemas
    products.test.ts      integration tests
```

## What I would add next

Left out deliberately to keep the scope to the exercise:

1. **Authentication.** There is none. Every endpoint is public, and the rate
   limit is per IP because there is no user to attribute a request to.
2. **Cursor pagination.** `offset` is fine for a few thousand rows and degrades
   past that, since SQLite still walks the rows it skips. A cursor over
   `(sortColumn, id)` — the ordering is already stable enough for it — would
   replace it.
3. **Migrations.** `CREATE TABLE IF NOT EXISTS` at startup cannot express a
   schema change. Anything beyond this exercise needs versioned migrations
   before the first column is altered.
4. **A service layer.** Routes call the repository directly, which is honest
   while the handlers are this thin. Once a write spans more than one table or
   has a side effect, that logic needs somewhere to live other than the route.
5. **Postgres.** SQLite is the right call for a self-contained exercise, but it
   is a single file: it does not survive more than one instance, and moving to
   it means running a server alongside the app.
6. **Optimistic concurrency.** Two clients patching the same product both
   succeed and the last write wins. An `If-Match` header against a version
   column would let the loser know it lost.
