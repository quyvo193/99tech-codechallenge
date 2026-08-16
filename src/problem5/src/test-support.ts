import type { Express } from 'express';
import { createApp } from './app';
import type { AppConfig } from './config';
import { createDb, type Db } from './db';
import { createProductRepository } from './products/repository';

/**
 * Logging off so a failing test shows assertions rather than request lines,
 * and the rate limit lifted so a suite that fires hundreds of requests from
 * one address does not start 429-ing halfway through.
 */
const testConfig: AppConfig = {
  nodeEnv: 'test',
  logLevel: 'silent',
  corsOrigin: true,
  rateLimit: { windowMs: 60_000, max: 100_000 },
};

export interface TestContext {
  app: Express;
  db: Db;
  close(): void;
}

/** A fresh in-memory database per call, so no test can observe another's rows. */
export function createTestApp(overrides: Partial<AppConfig> = {}): TestContext {
  const db = createDb(':memory:');
  const app = createApp({
    db,
    productRepository: createProductRepository(db),
    config: { ...testConfig, ...overrides },
  });

  return { app, db, close: () => db.close() };
}

export const validProduct = {
  name: 'Keyboard',
  category: 'tech',
  price: 49.5,
  quantity: 10,
};
