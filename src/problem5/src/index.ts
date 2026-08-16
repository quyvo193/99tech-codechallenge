import { createApp } from './app';
import { config } from './config';
import { createDb } from './db';
import { createProductRepository } from './products/repository';

const db = createDb(config.databaseFile);
const app = createApp({ db, productRepository: createProductRepository(db) });

const server = app.listen(config.port, () => {
  console.log(`Server listening on http://localhost:${config.port}`);
});

export { app, db, server };
