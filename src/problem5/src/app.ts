import { randomUUID } from 'node:crypto';
import cors from 'cors';
import express, { type Express } from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import pinoHttp from 'pino-http';
import type { AppConfig } from './config';
import type { Db } from './db';
import { errorHandler, notFound } from './middleware/errors';
import { createProductsRouter } from './products/routes';
import type { ProductRepository } from './products/repository';

export interface AppDependencies {
  db: Db;
  productRepository: ProductRepository;
  config: AppConfig;
}

export function createApp({ db, productRepository, config }: AppDependencies): Express {
  const app = express();

  // Trust exactly one proxy hop. Left at the default, req.ip is the load
  // balancer for every caller and the rate limiter becomes a single global
  // bucket; trusting blindly instead lets a client forge X-Forwarded-For and
  // sidestep the limit entirely.
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  app.use(helmet());
  app.use(cors({ origin: config.corsOrigin }));
  app.use(
    pinoHttp({
      level: config.logLevel,
      // A request id on every line, so one request's logs can be pulled out of
      // an interleaved stream.
      genReqId: (req, res) => {
        const existing = req.headers['x-request-id'];
        const id = typeof existing === 'string' ? existing : randomUUID();

        res.setHeader('x-request-id', id);

        return id;
      },
      redact: ['req.headers.authorization', 'req.headers.cookie'],
    }),
  );

  // An explicit ceiling. The body-parser default is also 100kb, but relying on
  // a library default for a limit that matters is how it silently changes.
  app.use(express.json({ limit: '100kb' }));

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

  app.use(
    '/api',
    rateLimit({
      windowMs: config.rateLimit.windowMs,
      limit: config.rateLimit.max,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      handler: (_req, res) => {
        res.status(429).json({
          error: { code: 'RATE_LIMITED', message: 'Too many requests, please retry later' },
        });
      },
    }),
  );

  app.use('/api/products', createProductsRouter(productRepository));

  app.use(notFound);
  app.use(errorHandler);

  return app;
}
