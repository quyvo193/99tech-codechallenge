import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_FILE: z.string().min(1).default('./data/app.db'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  // Comma-separated list of allowed origins, or `*` for any.
  CORS_ORIGIN: z.string().default('*'),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(100),
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  // Longer than a typical load balancer's 60s idle timeout, so the proxy is
  // always the side that closes a connection first.
  KEEP_ALIVE_TIMEOUT_MS: z.coerce.number().int().positive().default(65_000),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  // Refuse to start on bad configuration. The previous Number(process.env.PORT)
  // turned PORT=abc into NaN and listened on a random port, so the mistake only
  // surfaced later as an unrelated connection failure.
  console.error('Invalid environment configuration:');

  for (const issue of parsed.error.issues) {
    console.error(`  ${issue.path.join('.')}: ${issue.message}`);
  }

  process.exit(1);
}

const env = parsed.data;

export interface AppConfig {
  nodeEnv: 'development' | 'test' | 'production';
  logLevel: string;
  corsOrigin: string[] | true;
  rateLimit: { windowMs: number; max: number };
}

export const config = {
  nodeEnv: env.NODE_ENV,
  port: env.PORT,
  databaseFile: env.DATABASE_FILE,
  logLevel: env.LOG_LEVEL,
  corsOrigin:
    env.CORS_ORIGIN === '*'
      ? (true as const)
      : env.CORS_ORIGIN.split(',')
          .map((origin) => origin.trim())
          .filter(Boolean),
  rateLimit: { windowMs: env.RATE_LIMIT_WINDOW_MS, max: env.RATE_LIMIT_MAX },
  shutdownTimeoutMs: env.SHUTDOWN_TIMEOUT_MS,
  keepAliveTimeoutMs: env.KEEP_ALIVE_TIMEOUT_MS,
} satisfies AppConfig & Record<string, unknown>;
