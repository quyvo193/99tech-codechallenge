# A Crude Server

CRUD backend for a `product` resource, built with ExpressJS + TypeScript and persisted in SQLite (via `better-sqlite3`).

## Requirements

- Node.js 18+
- npm

## Setup

```bash
npm install
cp .env.example .env
```

| Variable        | Default          | Description                                        |
| --------------- | ---------------- | -------------------------------------------------- |
| `PORT`          | `3000`           | Port the HTTP server listens on                    |
| `DATABASE_FILE` | `./data/app.db`  | SQLite file, created automatically on first start  |

## Run

```bash
npm run dev     # development, restarts on change
npm run build   # compile to dist/
npm start       # run the compiled server
```

The `products` table is created on startup, so no migration step is needed.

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

## Endpoints

| Method   | Path                 | Description                     |
| -------- | -------------------- | ------------------------------- |
| `GET`    | `/health`            | Health check                    |
| `POST`   | `/api/products`      | Create a product                |
| `GET`    | `/api/products`      | List products with filters      |
| `GET`    | `/api/products/:id`  | Get a single product            |
| `PATCH`  | `/api/products/:id`  | Update one or more fields       |
| `DELETE` | `/api/products/:id`  | Delete a product                |

### Create

`name`, `category` and `price` are required; `quantity` defaults to `0`.

```bash
curl -X POST http://localhost:3000/api/products \
  -H 'Content-Type: application/json' \
  -d '{"name":"Keyboard","category":"tech","price":49.5,"quantity":10}'
```

### List

| Query param | Description                                     |
| ----------- | ----------------------------------------------- |
| `name`      | Partial, case-insensitive match on the name     |
| `category`  | Exact match                                     |
| `minPrice`  | Price greater than or equal to                  |
| `maxPrice`  | Price less than or equal to                     |
| `sortBy`    | `createdAt` (default), `price`, `name`          |
| `order`     | `desc` (default), `asc`                         |
| `limit`     | 1–100, default `20`                             |
| `offset`    | Default `0`                                     |

```bash
curl "http://localhost:3000/api/products?category=tech&maxPrice=30&sortBy=price&order=asc"
```

```json
{
  "data": [ ... ],
  "meta": { "total": 1, "limit": 20, "offset": 0 }
}
```

### Update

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

Failures return a consistent shape, with `400` for invalid payloads or query params, `404` for a missing product or route, and `500` otherwise.

```json
{
  "error": {
    "message": "Validation failed",
    "details": [{ "field": "price", "message": "Number must be greater than or equal to 0" }]
  }
}
```

## Structure

```
src/
  app.ts                  express app and middleware wiring
  config.ts               environment configuration
  db.ts                   sqlite connection and schema
  index.ts                entry point
  middleware/errors.ts    404 and error handling
  products/
    repository.ts         data access
    routes.ts             route handlers
    schemas.ts            zod validation schemas
```
