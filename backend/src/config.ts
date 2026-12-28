import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envFile = path.join(backendRoot, '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

const list = (fallback: string) =>
  z
    .string()
    .default(fallback)
    .transform((value) => value.split(',').map((item) => item.trim()).filter(Boolean));

const schema = z.object({
  HOST: z.string().default('127.0.0.1'),
  PORT: z.coerce.number().int().min(0).max(65535).default(4000),
  ALLOW_REMOTE: z.stringbool().default(false),
  ALLOWED_HOSTS: list('localhost,127.0.0.1,[::1]'),
  CORS_ORIGINS: list('http://localhost:5173,http://127.0.0.1:5173'),
  DATA_DIR: z.string().default(path.join(backendRoot, 'data')),
  ENCRYPTION_KEY: z
    .string()
    .regex(/^[0-9a-f]{64}$/i, 'must be 64 hex characters')
    .optional(),
  MAX_QUERY_TIMEOUT_MS: z.coerce.number().int().min(1000).default(300_000),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  throw new Error(`Invalid configuration:\n${z.prettifyError(parsed.error)}`);
}

export const config = {
  ...parsed.data,
  frontendDist: path.resolve(backendRoot, '../frontend/dist'),
};

if (!['127.0.0.1', 'localhost', '::1'].includes(config.HOST) && !config.ALLOW_REMOTE) {
  throw new Error(
    `Refusing to listen on ${config.HOST}: this API has no login. Set ALLOW_REMOTE=true only behind your own authentication.`,
  );
}
