import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

export type Db = Database.Database;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS products (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    category TEXT NOT NULL,
    price REAL NOT NULL,
    quantity INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  -- One index per (filter, sort column) pair the list endpoint can produce.
  --
  -- Each ends in id because every list query tie-breaks on it, and SQLite can
  -- only walk an index instead of sorting when the ORDER BY is a prefix of
  -- one. Single-column indexes on category, created_at and price were not
  -- enough: they left the tie-break to a temp B-tree, which made a deep offset
  -- sort the whole table on every request -- 33ms at 100k rows, against 1.4ms
  -- now.
  --
  -- The three category-prefixed indexes cover filtered lists; the three
  -- without cover unfiltered ones. category alone needs no index of its own,
  -- being a prefix of the first three.
  CREATE INDEX IF NOT EXISTS idx_products_created_at_id ON products (created_at, id);
  CREATE INDEX IF NOT EXISTS idx_products_price_id ON products (price, id);
  CREATE INDEX IF NOT EXISTS idx_products_name_id ON products (name, id);
  CREATE INDEX IF NOT EXISTS idx_products_cat_created_at_id ON products (category, created_at, id);
  CREATE INDEX IF NOT EXISTS idx_products_cat_price_id ON products (category, price, id);
  CREATE INDEX IF NOT EXISTS idx_products_cat_name_id ON products (category, name, id);
`;

/**
 * Opens a connection and applies the schema.
 *
 * A factory rather than a module-level singleton, so tests can hand every case
 * its own `:memory:` database and the process decides when a connection opens,
 * instead of it happening as an import side effect.
 */
export function createDb(databaseFile: string): Db {
  if (databaseFile !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(databaseFile)), { recursive: true });
  }

  const db = new Database(databaseFile);

  // WAL lets reads proceed during a write. SQLite ignores it for in-memory
  // databases, which always use their own journal mode.
  db.pragma('journal_mode = WAL');
  db.exec(SCHEMA);

  return db;
}
