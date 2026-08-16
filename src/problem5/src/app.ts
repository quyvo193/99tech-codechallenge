import express, { Express } from 'express';
import type { Db } from './db';
import { errorHandler, notFound } from './middleware/errors';
import { createProductsRouter } from './products/routes';
import type { ProductRepository } from './products/repository';

export interface AppDependencies {
  db: Db;
  productRepository: ProductRepository;
}

export function createApp({ db, productRepository }: AppDependencies): Express {
  const app = express();

  app.use(express.json());

  app.get('/health', (_req, res) => {
    // Touch the database rather than reporting "ok" for a process that is
    // running but cannot serve a single request.
    try {
      db.prepare('SELECT 1').get();
      res.json({ status: 'ok', database: 'ok' });
    } catch {
      res.status(503).json({ status: 'degraded', database: 'unavailable' });
    }
  });

  app.use('/api/products', createProductsRouter(productRepository));

  app.use(notFound);
  app.use(errorHandler);

  return app;
}
