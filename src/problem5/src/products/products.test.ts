import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import request from 'supertest';
import { createTestApp, validProduct, type TestContext } from '../test-support';

let ctx: TestContext;

beforeEach(() => {
  ctx = createTestApp();
});

afterEach(() => {
  ctx.close();
});

const create = (overrides: Record<string, unknown> = {}) =>
  request(ctx.app)
    .post('/api/products')
    .send({ ...validProduct, ...overrides })
    .expect(201)
    .then((res) => res.body.data);

describe('GET /health', () => {
  test('reports the database as reachable', async () => {
    const res = await request(ctx.app).get('/health').expect(200);

    assert.deepEqual(res.body, { status: 'ok', database: 'ok' });
  });

  test('reports degraded once the database is gone', async () => {
    ctx.db.close();

    const res = await request(ctx.app).get('/health').expect(503);

    assert.equal(res.body.status, 'degraded');
  });
});

describe('POST /api/products', () => {
  test('creates a product and echoes it back with server-assigned fields', async () => {
    const product = await create();

    assert.match(product.id, /^[0-9a-f-]{36}$/);
    assert.equal(product.name, 'Keyboard');
    assert.equal(product.price, 49.5);
    assert.equal(product.quantity, 10);
    assert.equal(product.createdAt, product.updatedAt);
    assert.ok(!Number.isNaN(Date.parse(product.createdAt)));
  });

  test('defaults quantity to zero', async () => {
    const res = await request(ctx.app)
      .post('/api/products')
      .send({ name: 'Mouse', category: 'tech', price: 19 })
      .expect(201);

    assert.equal(res.body.data.quantity, 0);
  });

  test('trims surrounding whitespace', async () => {
    const product = await create({ name: '  Padded  ', category: '  tech  ' });

    assert.equal(product.name, 'Padded');
    assert.equal(product.category, 'tech');
  });

  test('rejects a missing required field and names it', async () => {
    const res = await request(ctx.app).post('/api/products').send({ name: 'Orphan' }).expect(400);

    assert.equal(res.body.error.code, 'VALIDATION_ERROR');
    assert.deepEqual(
      res.body.error.details.map((d: { field: string }) => d.field).sort(),
      ['category', 'price'],
    );
  });

  test('rejects invalid values', async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['negative price', { price: -1 }],
      ['fractional quantity', { quantity: 1.5 }],
      ['negative quantity', { quantity: -1 }],
      ['empty name', { name: '' }],
      ['whitespace-only name', { name: '   ' }],
      ['overlong name', { name: 'a'.repeat(121) }],
      ['price as string', { price: '49.5' }],
    ];

    for (const [label, override] of cases) {
      const res = await request(ctx.app)
        .post('/api/products')
        .send({ ...validProduct, ...override })
        .expect(400);

      assert.equal(res.body.error.code, 'VALIDATION_ERROR', label);
    }
  });

  test('rejects fields the client is not allowed to set', async () => {
    // Otherwise a caller could pick its own id or backdate createdAt.
    const res = await request(ctx.app)
      .post('/api/products')
      .send({ ...validProduct, id: 'chosen-by-client', createdAt: '1999-01-01T00:00:00.000Z' })
      .expect(400);

    assert.equal(res.body.error.code, 'VALIDATION_ERROR');
    assert.match(res.body.error.details[0].message, /Unrecognized key/);
  });

  test('rejects a malformed JSON body', async () => {
    const res = await request(ctx.app)
      .post('/api/products')
      .set('Content-Type', 'application/json')
      .send('{"name":')
      .expect(400);

    assert.equal(res.body.error.code, 'INVALID_JSON');
  });
});

describe('GET /api/products', () => {
  test('returns an empty page rather than 404', async () => {
    const res = await request(ctx.app).get('/api/products').expect(200);

    assert.deepEqual(res.body.data, []);
    assert.equal(res.body.meta.total, 0);
  });

  test('filters by exact category', async () => {
    await create({ name: 'Keyboard', category: 'tech' });
    await create({ name: 'Desk', category: 'furniture' });

    const res = await request(ctx.app).get('/api/products?category=furniture').expect(200);

    assert.equal(res.body.data.length, 1);
    assert.equal(res.body.data[0].name, 'Desk');
  });

  test('filters by partial, case-insensitive name', async () => {
    await create({ name: 'Mechanical Keyboard' });
    await create({ name: 'Mouse' });

    const res = await request(ctx.app).get('/api/products?name=keyboard').expect(200);

    assert.equal(res.body.data.length, 1);
    assert.equal(res.body.data[0].name, 'Mechanical Keyboard');
  });

  test('treats LIKE wildcards in the name filter as literal characters', async () => {
    // Regression: `?name=%` bound straight into the pattern matched every row,
    // silently turning a filter into "return everything".
    await create({ name: 'Keyboard' });
    await create({ name: 'Mouse' });
    await create({ name: '100% Cotton Cloth' });
    await create({ name: 'snake_case Mat' });

    const percent = await request(ctx.app).get('/api/products?name=%25').expect(200);

    assert.equal(percent.body.meta.total, 1, 'a bare % must not match every product');
    assert.equal(percent.body.data[0].name, '100% Cotton Cloth');

    const underscore = await request(ctx.app).get('/api/products?name=_').expect(200);

    assert.equal(underscore.body.meta.total, 1, 'a bare _ must not match any single character');
    assert.equal(underscore.body.data[0].name, 'snake_case Mat');
  });

  test('filters by price range', async () => {
    await create({ name: 'Cheap', price: 5 });
    await create({ name: 'Mid', price: 50 });
    await create({ name: 'Dear', price: 500 });

    const res = await request(ctx.app)
      .get('/api/products?minPrice=10&maxPrice=100')
      .expect(200);

    assert.deepEqual(
      res.body.data.map((p: { name: string }) => p.name),
      ['Mid'],
    );
  });

  test('rejects an inverted price range', async () => {
    const res = await request(ctx.app)
      .get('/api/products?minPrice=50&maxPrice=10')
      .expect(400);

    assert.equal(res.body.error.code, 'VALIDATION_ERROR');
    assert.equal(res.body.error.details[0].field, 'maxPrice');
  });

  test('sorts by the requested column and direction', async () => {
    await create({ name: 'B', price: 20 });
    await create({ name: 'A', price: 30 });
    await create({ name: 'C', price: 10 });

    const asc = await request(ctx.app).get('/api/products?sortBy=price&order=asc').expect(200);
    assert.deepEqual(
      asc.body.data.map((p: { price: number }) => p.price),
      [10, 20, 30],
    );

    const desc = await request(ctx.app).get('/api/products?sortBy=name&order=desc').expect(200);
    assert.deepEqual(
      desc.body.data.map((p: { name: string }) => p.name),
      ['C', 'B', 'A'],
    );
  });

  test('reports the full count in meta, not the size of the page', async () => {
    for (let i = 0; i < 5; i++) await create({ name: `Item ${i}` });

    const res = await request(ctx.app).get('/api/products?limit=2').expect(200);

    assert.equal(res.body.data.length, 2);
    assert.deepEqual(res.body.meta, { total: 5, limit: 2, offset: 0 });
  });

  test('pages over rows with identical sort keys without skipping or repeating', async () => {
    // Every row shares a price, so only the id tiebreak keeps the order stable
    // between the three queries.
    for (let i = 0; i < 5; i++) await create({ name: `Same ${i}`, price: 10 });

    const seen: string[] = [];

    for (const offset of [0, 2, 4]) {
      const res = await request(ctx.app)
        .get(`/api/products?sortBy=price&limit=2&offset=${offset}`)
        .expect(200);

      seen.push(...res.body.data.map((p: { id: string }) => p.id));
    }

    assert.equal(seen.length, 5);
    assert.equal(new Set(seen).size, 5, 'paging returned a duplicate or missed a row');
  });

  test('rejects out-of-range paging parameters', async () => {
    for (const query of ['limit=0', 'limit=101', 'offset=-1', 'limit=abc', 'sortBy=id']) {
      const res = await request(ctx.app).get(`/api/products?${query}`).expect(400);

      assert.equal(res.body.error.code, 'VALIDATION_ERROR', query);
    }
  });
});

describe('GET /api/products/:id', () => {
  test('returns the product', async () => {
    const created = await create();
    const res = await request(ctx.app).get(`/api/products/${created.id}`).expect(200);

    assert.deepEqual(res.body.data, created);
  });

  test('returns 404 for an unknown id', async () => {
    const res = await request(ctx.app).get('/api/products/does-not-exist').expect(404);

    assert.equal(res.body.error.code, 'PRODUCT_NOT_FOUND');
  });
});

describe('PATCH /api/products/:id', () => {
  test('updates only the fields supplied', async () => {
    const created = await create({ quantity: 10, category: 'tech' });
    const res = await request(ctx.app)
      .patch(`/api/products/${created.id}`)
      .send({ price: 59.9 })
      .expect(200);

    assert.equal(res.body.data.price, 59.9);
    assert.equal(res.body.data.quantity, 10, 'an omitted field must not be reset');
    assert.equal(res.body.data.category, 'tech');
    assert.equal(res.body.data.name, created.name);
  });

  test('persists the change', async () => {
    const created = await create();

    await request(ctx.app).patch(`/api/products/${created.id}`).send({ name: 'Renamed' });

    const res = await request(ctx.app).get(`/api/products/${created.id}`).expect(200);

    assert.equal(res.body.data.name, 'Renamed');
  });

  test('advances updatedAt and leaves createdAt alone', async () => {
    const created = await create();
    const res = await request(ctx.app)
      .patch(`/api/products/${created.id}`)
      .send({ price: 1 })
      .expect(200);

    assert.equal(res.body.data.createdAt, created.createdAt);
    assert.ok(res.body.data.updatedAt >= created.updatedAt);
  });

  test('rejects an empty body', async () => {
    const created = await create();
    const res = await request(ctx.app).patch(`/api/products/${created.id}`).send({}).expect(400);

    assert.equal(res.body.error.code, 'VALIDATION_ERROR');
  });

  test('rejects unknown and invalid fields', async () => {
    const created = await create();

    for (const body of [{ unknownField: 1 }, { price: -1 }, { quantity: 0.5 }, { name: '' }]) {
      const res = await request(ctx.app)
        .patch(`/api/products/${created.id}`)
        .send(body)
        .expect(400);

      assert.equal(res.body.error.code, 'VALIDATION_ERROR', JSON.stringify(body));
    }
  });

  test('returns 404 for an unknown id', async () => {
    const res = await request(ctx.app)
      .patch('/api/products/does-not-exist')
      .send({ price: 1 })
      .expect(404);

    assert.equal(res.body.error.code, 'PRODUCT_NOT_FOUND');
  });
});

describe('DELETE /api/products/:id', () => {
  test('removes the product and returns no content', async () => {
    const created = await create();

    const res = await request(ctx.app).delete(`/api/products/${created.id}`).expect(204);
    assert.deepEqual(res.body, {});

    await request(ctx.app).get(`/api/products/${created.id}`).expect(404);
  });

  test('returns 404 when deleting twice', async () => {
    const created = await create();

    await request(ctx.app).delete(`/api/products/${created.id}`).expect(204);

    const res = await request(ctx.app).delete(`/api/products/${created.id}`).expect(404);
    assert.equal(res.body.error.code, 'PRODUCT_NOT_FOUND');
  });
});

describe('routing and transport', () => {
  test('returns a structured 404 for an unknown route', async () => {
    const res = await request(ctx.app).get('/nope').expect(404);

    assert.equal(res.body.error.code, 'ROUTE_NOT_FOUND');
    assert.match(res.body.error.message, /GET \/nope/);
  });

  test('echoes an inbound request id and generates one otherwise', async () => {
    const echoed = await request(ctx.app).get('/health').set('x-request-id', 'abc-123');
    assert.equal(echoed.headers['x-request-id'], 'abc-123');

    const generated = await request(ctx.app).get('/health');
    assert.match(generated.headers['x-request-id'], /^[0-9a-f-]{36}$/);
  });

  test('sets security headers and hides the framework', async () => {
    const res = await request(ctx.app).get('/health');

    assert.ok(res.headers['content-security-policy']);
    assert.equal(res.headers['x-powered-by'], undefined);
  });

  test('rejects a body over the size limit', async () => {
    const res = await request(ctx.app)
      .post('/api/products')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ ...validProduct, name: 'a'.repeat(200_000) }))
      .expect(413);

    assert.equal(res.body.error.code, 'PAYLOAD_TOO_LARGE');
  });
});

describe('rate limiting', () => {
  test('returns 429 with a structured body once the window is exhausted', async () => {
    const limited = createTestApp({ rateLimit: { windowMs: 60_000, max: 2 } });

    try {
      await request(limited.app).get('/api/products').expect(200);
      await request(limited.app).get('/api/products').expect(200);

      const res = await request(limited.app).get('/api/products').expect(429);

      assert.equal(res.body.error.code, 'RATE_LIMITED');
    } finally {
      limited.close();
    }
  });

  test('does not rate limit the health endpoint', async () => {
    const limited = createTestApp({ rateLimit: { windowMs: 60_000, max: 1 } });

    try {
      // Health is what a load balancer polls; limiting it takes the instance
      // out of rotation under exactly the load it is meant to report on.
      for (let i = 0; i < 5; i++) await request(limited.app).get('/health').expect(200);
    } finally {
      limited.close();
    }
  });
});
