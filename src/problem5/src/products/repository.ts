import { randomUUID } from 'node:crypto';
import type { Db } from '../db';
import {
  type CreateProductInput,
  type ListProductsQuery,
  type UpdateProductInput,
} from './schemas';

export interface Product {
  id: string;
  name: string;
  category: string;
  price: number;
  quantity: number;
  createdAt: string;
  updatedAt: string;
}

export interface ProductPage {
  items: Product[];
  total: number;
}

interface ProductRow {
  id: string;
  name: string;
  category: string;
  price: number;
  quantity: number;
  created_at: string;
  updated_at: string;
}

// Whitelist rather than interpolation of client input: `sortBy` reaches the
// SQL text itself, where bound parameters cannot protect us.
const SORT_COLUMNS: Record<ListProductsQuery['sortBy'], string> = {
  createdAt: 'created_at',
  price: 'price',
  name: 'name',
};

/**
 * Neutralises the wildcards SQLite's LIKE understands.
 *
 * Binding the parameter stops injection but not wildcards: `?name=%` arrives
 * as the pattern `%%%`, which matches every row, and `_` matches any single
 * character. Both make the filter quietly return the wrong set. Escaped here
 * and paired with an explicit ESCAPE clause in the query.
 */
const escapeLikePattern = (value: string) => value.replace(/[\\%_]/g, '\\$&');

const toProduct = (row: ProductRow): Product => ({
  id: row.id,
  name: row.name,
  category: row.category,
  price: row.price,
  quantity: row.quantity,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

function buildFilters(query: ListProductsQuery) {
  const clauses: string[] = [];
  const params: Record<string, unknown> = {};

  if (query.name) {
    clauses.push("name LIKE :name ESCAPE '\\'");
    params.name = `%${escapeLikePattern(query.name)}%`;
  }

  if (query.category) {
    clauses.push('category = :category');
    params.category = query.category;
  }

  if (query.minPrice !== undefined) {
    clauses.push('price >= :minPrice');
    params.minPrice = query.minPrice;
  }

  if (query.maxPrice !== undefined) {
    clauses.push('price <= :maxPrice');
    params.maxPrice = query.maxPrice;
  }

  return {
    where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '',
    params,
  };
}

export interface ProductRepository {
  create(input: CreateProductInput): Product;
  list(query: ListProductsQuery): ProductPage;
  findById(id: string): Product | null;
  update(id: string, input: UpdateProductInput): Product | null;
  remove(id: string): boolean;
}

export function createProductRepository(db: Db): ProductRepository {
  // Prepared once at construction. The list query varies with the filters
  // supplied, so it is the one statement that has to be built per call.
  const insertStatement = db.prepare(
    `INSERT INTO products (id, name, category, price, quantity, created_at, updated_at)
     VALUES (:id, :name, :category, :price, :quantity, :createdAt, :updatedAt)`,
  );
  const selectByIdStatement = db.prepare('SELECT * FROM products WHERE id = ?');
  const updateStatement = db.prepare(
    `UPDATE products
     SET name = :name, category = :category, price = :price, quantity = :quantity, updated_at = :updatedAt
     WHERE id = :id`,
  );
  const deleteStatement = db.prepare('DELETE FROM products WHERE id = ?');

  function findById(id: string): Product | null {
    const row = selectByIdStatement.get(id) as ProductRow | undefined;

    return row ? toProduct(row) : null;
  }

  function create(input: CreateProductInput): Product {
    const now = new Date().toISOString();
    const product: Product = { id: randomUUID(), ...input, createdAt: now, updatedAt: now };

    insertStatement.run(product);

    return product;
  }

  // The page and its total are two statements describing one answer. In a
  // transaction they see the same snapshot, so `meta.total` can never
  // contradict the rows returned alongside it.
  const listInTransaction = db.transaction((query: ListProductsQuery): ProductPage => {
    const { where, params } = buildFilters(query);
    const direction = query.order === 'asc' ? 'ASC' : 'DESC';

    // `id` as the final sort key: without it, rows sharing a price or a
    // timestamp come back in an order SQLite is free to vary between calls,
    // which makes paging through them skip and repeat records.
    //
    // It tie-breaks in the *same* direction as the sort column, not always
    // ascending. Either is a total order and so equally stable, but a mixed
    // pair like `price DESC, id ASC` matches no index, so SQLite sorts the
    // whole result set in a temp B-tree instead of walking the index. Keeping
    // the directions aligned is what lets one index serve both orders.
    const orderBy = `${SORT_COLUMNS[query.sortBy]} ${direction}, id ${direction}`;

    const rows = db
      .prepare(
        `SELECT * FROM products ${where}
         ORDER BY ${orderBy}
         LIMIT :limit OFFSET :offset`,
      )
      .all({ ...params, limit: query.limit, offset: query.offset }) as ProductRow[];

    const { total } = db.prepare(`SELECT COUNT(*) AS total FROM products ${where}`).get(params) as {
      total: number;
    };

    return { items: rows.map(toProduct), total };
  });

  const list = (query: ListProductsQuery): ProductPage => listInTransaction(query);

  // Read-modify-write, so it has to be atomic. It happens to be safe today
  // because better-sqlite3 is synchronous and Node is single-threaded, but
  // that is a property of the driver, not of this code: a second process on
  // the same file, or a swap to an async driver, reintroduces the lost update.
  const update = db.transaction((id: string, input: UpdateProductInput): Product | null => {
    const current = findById(id);

    if (!current) return null;

    const next: Product = { ...current, ...input, updatedAt: new Date().toISOString() };

    updateStatement.run({
      id: next.id,
      name: next.name,
      category: next.category,
      price: next.price,
      quantity: next.quantity,
      updatedAt: next.updatedAt,
    });

    return next;
  });

  function remove(id: string): boolean {
    return deleteStatement.run(id).changes > 0;
  }

  return { create, list, findById, update, remove };
}
