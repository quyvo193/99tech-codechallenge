import { randomUUID } from 'node:crypto';
import { db } from '../db';
import { CreateProductInput, ListProductsQuery, UpdateProductInput } from './schemas';

export interface Product {
  id: string;
  name: string;
  category: string;
  price: number;
  quantity: number;
  createdAt: string;
  updatedAt: string;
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

const SORT_COLUMNS: Record<ListProductsQuery['sortBy'], string> = {
  createdAt: 'created_at',
  price: 'price',
  name: 'name',
};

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
    clauses.push('name LIKE :name');
    params.name = `%${query.name}%`;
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

export function create(input: CreateProductInput): Product {
  const now = new Date().toISOString();
  const product: Product = { id: randomUUID(), ...input, createdAt: now, updatedAt: now };

  db.prepare(
    `INSERT INTO products (id, name, category, price, quantity, created_at, updated_at)
     VALUES (:id, :name, :category, :price, :quantity, :createdAt, :updatedAt)`,
  ).run(product);

  return product;
}

export function list(query: ListProductsQuery): { items: Product[]; total: number } {
  const { where, params } = buildFilters(query);
  const orderBy = `${SORT_COLUMNS[query.sortBy]} ${query.order === 'asc' ? 'ASC' : 'DESC'}`;

  const rows = db
    .prepare(`SELECT * FROM products ${where} ORDER BY ${orderBy} LIMIT :limit OFFSET :offset`)
    .all({ ...params, limit: query.limit, offset: query.offset }) as ProductRow[];

  const { total } = db.prepare(`SELECT COUNT(*) AS total FROM products ${where}`).get(params) as {
    total: number;
  };

  return { items: rows.map(toProduct), total };
}

export function findById(id: string): Product | null {
  const row = db.prepare('SELECT * FROM products WHERE id = ?').get(id) as ProductRow | undefined;

  return row ? toProduct(row) : null;
}

export function update(id: string, input: UpdateProductInput): Product | null {
  const current = findById(id);

  if (!current) return null;

  const next: Product = { ...current, ...input, updatedAt: new Date().toISOString() };

  db.prepare(
    `UPDATE products
     SET name = :name, category = :category, price = :price, quantity = :quantity, updated_at = :updatedAt
     WHERE id = :id`,
  ).run({
    id: next.id,
    name: next.name,
    category: next.category,
    price: next.price,
    quantity: next.quantity,
    updatedAt: next.updatedAt,
  });

  return next;
}

export function remove(id: string): boolean {
  return db.prepare('DELETE FROM products WHERE id = ?').run(id).changes > 0;
}
