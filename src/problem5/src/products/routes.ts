import { Router } from 'express';
import { HttpError } from '../middleware/errors';
import type { ProductRepository } from './repository';
import { createProductSchema, listProductsSchema, updateProductSchema } from './schemas';

export function createProductsRouter(repository: ProductRepository): Router {
  const router = Router();

  router.post('/', (req, res) => {
    const input = createProductSchema.parse(req.body);

    res.status(201).json({ data: repository.create(input) });
  });

  router.get('/', (req, res) => {
    const query = listProductsSchema.parse(req.query);
    const { items, total } = repository.list(query);

    res.json({
      data: items,
      meta: { total, limit: query.limit, offset: query.offset },
    });
  });

  router.get('/:id', (req, res) => {
    const product = repository.findById(req.params.id);

    if (!product) throw new HttpError(404, 'PRODUCT_NOT_FOUND', 'Product not found');

    res.json({ data: product });
  });

  router.patch('/:id', (req, res) => {
    const input = updateProductSchema.parse(req.body);
    const product = repository.update(req.params.id, input);

    if (!product) throw new HttpError(404, 'PRODUCT_NOT_FOUND', 'Product not found');

    res.json({ data: product });
  });

  router.delete('/:id', (req, res) => {
    if (!repository.remove(req.params.id)) {
      throw new HttpError(404, 'PRODUCT_NOT_FOUND', 'Product not found');
    }

    res.status(204).send();
  });

  return router;
}
