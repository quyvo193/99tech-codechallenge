import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { createDb, type Db } from '../db';
import { createProductRepository, type ProductRepository } from './repository';
import type { ListProductsQuery } from './schemas';

/**
 * The list endpoint's cost is decided by whether SQLite can walk an index or
 * has to sort. That is invisible from the HTTP surface — a query that sorts
 * the whole table returns exactly the right rows, just slowly, so the
 * integration tests pass either way. At 100k rows the difference measured 33ms
 * against 1.4ms per request.
 *
 * These tests read the real query plan, so the property is checked rather than
 * assumed.
 */

const SORT_OPTIONS = ['createdAt', 'price', 'name'] as const;
const ORDER_OPTIONS = ['asc', 'desc'] as const;

const baseQuery: ListProductsQuery = {
  sortBy: 'createdAt',
  order: 'desc',
  limit: 20,
  offset: 0,
};

/**
 * Captures the SQL the repository compiles, so the plans below are checked
 * against the statements it really runs rather than a copy of them kept in
 * the test.
 */
function recordingDb(db: Db): { db: Db; statements: string[] } {
  const statements: string[] = [];
  const original = db.prepare.bind(db);

  db.prepare = ((sql: string) => {
    statements.push(sql);

    return original(sql);
  }) as Db['prepare'];

  return { db, statements };
}

describe('list query plans', () => {
  let db: Db;
  let repository: ProductRepository;
  let statements: string[];

  before(() => {
    const created = recordingDb(createDb(':memory:'));

    db = created.db;
    statements = created.statements;
    repository = createProductRepository(db);

    // Enough rows that the planner is choosing between real alternatives
    // rather than treating every path as free.
    const insert = db.prepare(
      `INSERT INTO products (id, name, category, price, quantity, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const categories = ['tech', 'home', 'garden'];
    const base = Date.parse('2026-01-01T00:00:00.000Z');

    db.transaction(() => {
      for (let i = 0; i < 5_000; i += 1) {
        const at = new Date(base + i * 1000).toISOString();

        insert.run(randomUUID(), `Product ${i}`, categories[i % 3], i % 997, i % 50, at, at);
      }
    })();
  });

  after(() => db.close());

  /** Runs one list call and returns the plans for the SELECTs it issued. */
  function plansFor(query: ListProductsQuery): { sql: string; plan: string }[] {
    statements.length = 0;
    repository.list(query);

    return statements
      .filter((sql) => sql.trim().toUpperCase().startsWith('SELECT'))
      .map((sql) => ({
        sql,
        plan: (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(query) as { detail: string }[])
          .map((row) => row.detail)
          .join(' | '),
      }));
  }

  for (const sortBy of SORT_OPTIONS) {
    for (const order of ORDER_OPTIONS) {
      test(`sorting by ${sortBy} ${order} walks an index instead of sorting`, () => {
        for (const { sql, plan } of plansFor({ ...baseQuery, sortBy, order })) {
          assert.doesNotMatch(
            plan,
            /TEMP B-TREE/,
            `sorted in memory instead of using an index.\n  sql:  ${sql.replace(/\s+/g, ' ').trim()}\n  plan: ${plan}`,
          );
        }
      });

      test(`filtering by category and sorting by ${sortBy} ${order} uses one index`, () => {
        for (const { sql, plan } of plansFor({
          ...baseQuery,
          sortBy,
          order,
          category: 'tech',
        })) {
          assert.doesNotMatch(
            plan,
            /TEMP B-TREE/,
            `sorted in memory instead of using an index.\n  sql:  ${sql.replace(/\s+/g, ' ').trim()}\n  plan: ${plan}`,
          );
          assert.match(plan, /USING (COVERING )?INDEX idx_products_cat_/, plan);
        }
      });
    }
  }

  test('a price range narrows through an index rather than scanning', () => {
    for (const { plan } of plansFor({
      ...baseQuery,
      sortBy: 'price',
      order: 'asc',
      minPrice: 100,
      maxPrice: 500,
    })) {
      assert.match(plan, /SEARCH products USING (COVERING )?INDEX idx_products_price_id/, plan);
    }
  });

  test('a name filter is a scan, and is the one case that is', () => {
    // Documented rather than fixed: `LIKE '%term%'` has a leading wildcard, so
    // no B-tree can help. It is the slowest path in the API by an order of
    // magnitude, and the reason the capacity note in the README singles it
    // out. A trigram FTS5 index is the fix if it ever becomes the bottleneck.
    const plans = plansFor({ ...baseQuery, name: 'Product 1' });

    assert.ok(
      plans.some(({ plan }) => /SCAN products/.test(plan)),
      `expected a scan for a leading-wildcard LIKE, got: ${plans.map((p) => p.plan).join(' ;; ')}`,
    );
  });
});

describe('list ordering', () => {
  let db: Db;
  let repository: ProductRepository;

  before(() => {
    db = createDb(':memory:');
    repository = createProductRepository(db);

    for (let i = 0; i < 5; i += 1) {
      repository.create({ name: `Same ${i}`, category: 'tech', price: 10, quantity: 0 });
    }
  });

  after(() => db.close());

  for (const order of ORDER_OPTIONS) {
    test(`pages over identical sort keys in ${order} order without skipping or repeating`, () => {
      // The tie-break runs in the same direction as the sort column, which is
      // what lets one index serve both directions. Both must still be total
      // orders, or paging skips and repeats rows.
      const seen: string[] = [];

      for (const offset of [0, 2, 4]) {
        const page = repository.list({ sortBy: 'price', order, limit: 2, offset });

        seen.push(...page.items.map((item) => item.id));
      }

      assert.equal(seen.length, 5);
      assert.equal(new Set(seen).size, 5, 'paging returned a duplicate or missed a row');
    });
  }

  test('reversing the order reverses the sequence exactly', () => {
    const ascending = repository.list({ sortBy: 'price', order: 'asc', limit: 100, offset: 0 });
    const descending = repository.list({ sortBy: 'price', order: 'desc', limit: 100, offset: 0 });

    assert.deepEqual(
      descending.items.map((item) => item.id),
      ascending.items.map((item) => item.id).reverse(),
    );
  });
});
