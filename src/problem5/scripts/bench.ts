/**
 * Measures what this server actually sustains, so the capacity claimed in the
 * README is an observation rather than a guess.
 *
 * Seeds a real on-disk database, starts the full app — every middleware
 * included — and drives it over HTTP with keep-alive connections. Reports
 * achieved throughput and latency percentiles per scenario.
 *
 *   npm run bench
 *   npm run bench -- --rows 500000 --seconds 10 --concurrency 100
 *
 * No external load tool, so a reviewer can reproduce it with `npm install`
 * alone.
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createApp } from '../src/app';
import { createDb } from '../src/db';
import { createProductRepository } from '../src/products/repository';

interface Options {
  rows: number;
  seconds: number;
  concurrency: number;
}

function parseArgs(argv: string[]): Options {
  const options: Options = { rows: 100_000, seconds: 5, concurrency: 50 };

  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]?.replace(/^--/, '');
    const value = Number(argv[i + 1]);

    if (key && key in options && Number.isFinite(value) && value > 0) {
      options[key as keyof Options] = value;
    }
  }

  return options;
}

const CATEGORIES = ['tech', 'home', 'garden', 'toys', 'books'];

/** Bulk insert in one transaction: 100k rows one statement at a time is minutes. */
function seed(databaseFile: string, rows: number) {
  const db = createDb(databaseFile);
  const insert = db.prepare(
    `INSERT INTO products (id, name, category, price, quantity, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const base = Date.parse('2026-01-01T00:00:00.000Z');

  db.transaction(() => {
    for (let i = 0; i < rows; i += 1) {
      // Timestamps spread across the range so the default createdAt sort has
      // to do real ordering work rather than tie-breaking on one value.
      const at = new Date(base + i * 1000).toISOString();

      insert.run(
        randomUUID(),
        `Product ${i}`,
        CATEGORIES[i % CATEGORIES.length],
        Math.round(Math.random() * 100_000) / 100,
        i % 50,
        at,
        at,
      );
    }
  })();

  const ids = db
    .prepare('SELECT id FROM products ORDER BY RANDOM() LIMIT 1000')
    .all()
    .map((row) => (row as { id: string }).id);

  return { db, ids };
}

interface Scenario {
  name: string;
  request(index: number): { method: string; path: string; body?: string };
}

interface Result {
  name: string;
  rps: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  count: number;
  errors: number;
  errorMessages: string[];
  statuses: Record<number, number>;
}

const percentile = (sorted: number[], p: number) =>
  sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? 0;

async function run(port: number, scenario: Scenario, options: Options): Promise<Result> {
  const agent = new http.Agent({ keepAlive: true, maxSockets: options.concurrency });
  const latencies: number[] = [];
  const statuses: Record<number, number> = {};
  let errors = 0;
  const errorMessages = new Set<string>();
  let index = 0;

  const deadline = performance.now() + options.seconds * 1000;

  const send = () =>
    new Promise<void>((resolve) => {
      const { method, path: requestPath, body } = scenario.request(index++);
      const started = performance.now();
      const request = http.request(
        {
          port,
          method,
          path: requestPath,
          agent,
          headers: body
            ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }
            : undefined,
        },
        (response) => {
          response.resume();
          response.on('end', () => {
            latencies.push(performance.now() - started);
            statuses[response.statusCode ?? 0] = (statuses[response.statusCode ?? 0] ?? 0) + 1;
            resolve();
          });
        },
      );

      request.on('error', (error) => {
        errors += 1;
        errorMessages.add(error.message);
        resolve();
      });

      if (body) request.write(body);
      request.end();
    });

  // One in-flight request per worker, looping until the deadline. Closed-loop,
  // so the achieved rate is what the server allows rather than what we push.
  const worker = async () => {
    while (performance.now() < deadline) await send();
  };

  const startedAt = performance.now();
  await Promise.all(Array.from({ length: options.concurrency }, worker));
  const elapsed = (performance.now() - startedAt) / 1000;

  agent.destroy();

  const sorted = [...latencies].sort((a, b) => a - b);

  return {
    name: scenario.name,
    rps: latencies.length / elapsed,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted.at(-1) ?? 0,
    count: latencies.length,
    errors,
    errorMessages: [...errorMessages],
    statuses,
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const databaseFile = path.join(os.tmpdir(), `bench-${randomUUID()}.db`);

  process.stdout.write(`Seeding ${options.rows.toLocaleString()} products…`);
  const seededAt = performance.now();
  const { db, ids } = seed(databaseFile, options.rows);
  process.stdout.write(` ${Math.round(performance.now() - seededAt)}ms\n`);

  const app = createApp({
    db,
    productRepository: createProductRepository(db),
    config: {
      nodeEnv: 'production',
      logLevel: 'silent',
      corsOrigin: true,
      // Lifted, or the benchmark measures the rate limiter rejecting itself.
      rateLimit: { windowMs: 60_000, max: Number.MAX_SAFE_INTEGER },
    },
  });

  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address() as { port: number };
  const scenarios: Scenario[] = [
    {
      name: 'GET /api/products (page 1)',
      request: () => ({ method: 'GET', path: '/api/products?limit=20' }),
    },
    {
      name: 'GET /api/products (filtered + sorted)',
      request: () => ({
        method: 'GET',
        path: '/api/products?category=tech&minPrice=100&maxPrice=500&sortBy=price&order=asc&limit=20',
      }),
    },
    {
      name: 'GET /api/products (name contains)',
      request: (i) => ({
        method: 'GET',
        path: `/api/products?name=Product%20${i % 1000}&limit=20`,
      }),
    },
    {
      name: 'GET /api/products (deep offset)',
      request: () => ({
        method: 'GET',
        path: `/api/products?limit=20&offset=${Math.max(0, options.rows - 100)}`,
      }),
    },
    {
      name: 'GET /api/products/:id',
      request: (i) => ({ method: 'GET', path: `/api/products/${ids[i % ids.length]}` }),
    },
    {
      name: 'POST /api/products',
      request: (i) => ({
        method: 'POST',
        path: '/api/products',
        body: JSON.stringify({
          name: `Bench ${i}`,
          category: 'tech',
          price: 10.5,
          quantity: 1,
        }),
      }),
    },
  ];

  const results: { serial: Result; loaded: Result }[] = [];

  for (const scenario of scenarios) {
    // Warm up so JIT and prepared statements are not charged to the first run.
    await run(port, scenario, { ...options, concurrency: 1, seconds: 1 });

    // Two passes, because better-sqlite3 is synchronous and the two numbers
    // answer different questions. One connection measures how long the work
    // itself takes; the configured concurrency measures what happens when
    // requests queue behind it on a single-threaded event loop. Latency under
    // load is close to serviceTime x concurrency, so the serial figure is the
    // one that improves with a better index.
    const serial = await run(port, scenario, { ...options, concurrency: 1 });
    const loaded = await run(port, scenario, options);

    results.push({ serial, loaded });
  }

  const pad = (value: string, width: number) => value.padStart(width);
  const header =
    `${'scenario'.padEnd(40)}${pad('service', 10)}` +
    `${pad('req/s', 10)}${pad('p50', 9)}${pad('p95', 9)}${pad('p99', 9)}`;

  console.log(`\nNode ${process.version} · ${os.cpus()[0]?.model ?? 'unknown cpu'}`);
  console.log(`${options.rows.toLocaleString()} rows · ${options.seconds}s per pass`);
  console.log(`"service" = p50 at concurrency 1; the rest at concurrency ${options.concurrency}\n`);
  console.log(header);
  console.log('-'.repeat(header.length));

  for (const { serial, loaded } of results) {
    console.log(
      loaded.name.padEnd(40) +
        pad(`${serial.p50.toFixed(2)}ms`, 10) +
        pad(Math.round(loaded.rps).toLocaleString(), 10) +
        pad(`${loaded.p50.toFixed(1)}ms`, 9) +
        pad(`${loaded.p95.toFixed(1)}ms`, 9) +
        pad(`${loaded.p99.toFixed(1)}ms`, 9),
    );
  }

  const unexpected = results
    .flatMap(({ serial, loaded }) => [serial, loaded])
    .filter(
      (result) => result.errors > 0 || Object.keys(result.statuses).some((s) => Number(s) >= 400),
    );

  if (unexpected.length > 0) {
    console.log('\nNon-success responses:');
    for (const result of unexpected) {
      console.log(
        `  ${result.name}: ${JSON.stringify(result.statuses)} errors=${result.errors} ${JSON.stringify(result.errorMessages)}`,
      );
    }
    process.exitCode = 1;
  } else {
    console.log('\nAll responses 2xx.');
  }

  server.close();
  db.close();
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${databaseFile}${suffix}`, { force: true });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
