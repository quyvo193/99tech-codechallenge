import { Router } from 'express';
import { HttpError } from '../middleware/errors';
import * as products from './repository';
import { createProductSchema, listProductsSchema, updateProductSchema } from './schemas';

export const productsRouter = Router();

productsRouter.post('/', (req, res) => {
  const input = createProductSchema.parse(req.body);

  res.status(201).json({ data: products.create(input) });
});

productsRouter.get('/', (req, res) => {
  const query = listProductsSchema.parse(req.query);
  const { items, total } = products.list(query);

  res.json({
    data: items,
    meta: { total, limit: query.limit, offset: query.offset },
  });
});

productsRouter.get('/:id', (req, res) => {
  const product = products.findById(req.params.id);

  if (!product) throw new HttpError(404, 'Product not found');

  res.json({ data: product });
});

productsRouter.patch('/:id', (req, res) => {
  const input = updateProductSchema.parse(req.body);
  const product = products.update(req.params.id, input);

  if (!product) throw new HttpError(404, 'Product not found');

  res.json({ data: product });
});

productsRouter.delete('/:id', (req, res) => {
  if (!products.remove(req.params.id)) throw new HttpError(404, 'Product not found');

  res.status(204).send();
});
