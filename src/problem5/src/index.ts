import pino from 'pino';
import { createApp } from './app';
import { config } from './config';
import { createDb } from './db';
import { createProductRepository } from './products/repository';

const logger = pino({ level: config.logLevel });

const db = createDb(config.databaseFile);
const app = createApp({ db, productRepository: createProductRepository(db), config });

const server = app.listen(config.port, () => {
  logger.info({ port: config.port, database: config.databaseFile }, 'Server listening');
});

// Node closes an idle keep-alive connection after 5s by default. Load
// balancers usually hold theirs for 60s, so the proxy keeps reusing a socket
// the server has just closed and the race surfaces as intermittent 502s that
// no application log explains. The server's timeout has to be the longer of
// the two; `headersTimeout` must in turn exceed it, or it fires first and
// undoes the setting.
server.keepAliveTimeout = config.keepAliveTimeoutMs;
server.headersTimeout = config.keepAliveTimeoutMs + 5_000;

let shuttingDown = false;

/**
 * Stop accepting connections, let in-flight requests finish, then close the
 * database. Without this, a deploy or a supervisor restart kills the process
 * mid-request and can leave the SQLite WAL needing recovery on next start.
 */
function shutdown(signal: string) {
  if (shuttingDown) return;

  shuttingDown = true;
  logger.info({ signal }, 'Shutting down');

  // A request that never completes must not hold the deploy open forever.
  const forceExit = setTimeout(() => {
    logger.error('Shutdown timed out, exiting forcefully');
    process.exit(1);
  }, config.shutdownTimeoutMs);

  forceExit.unref();

  server.close((err) => {
    if (err) {
      logger.error({ err }, 'Error while closing the server');
      process.exit(1);
    }

    db.close();
    logger.info('Shutdown complete');
    process.exit(0);
  });
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => shutdown(signal));
}

process.on('unhandledRejection', (reason) => {
  logger.fatal({ reason }, 'Unhandled rejection');
  shutdown('unhandledRejection');
});

process.on('uncaughtException', (err) => {
  // The process is in an unknown state; drain what we can and let the
  // supervisor restart us rather than serving from a corrupted one.
  logger.fatal({ err }, 'Uncaught exception');
  shutdown('uncaughtException');
});
