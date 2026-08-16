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

  CREATE INDEX IF NOT EXISTS idx_products_category ON products (category);
  CREATE INDEX IF NOT EXISTS idx_products_created_at ON products (created_at);
  CREATE INDEX IF NOT EXISTS idx_products_price ON products (price);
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
