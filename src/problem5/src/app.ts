import express from 'express';
import { errorHandler, notFound } from './middleware/errors';
import { productsRouter } from './products/routes';

export const app = express();

app.use(express.json());

app.get('/health', (_req, res) => {
  res.json({ status: 'ok' });
});

app.use('/api/products', productsRouter);

app.use(notFound);
app.use(errorHandler);
