import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { DB_TYPES, type DbType } from './adapters/base.adapter.js';

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envFile = path.join(backendRoot, '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

const list = (fallback: string) =>
  z
    .string()
    .default(fallback)
    .transform((value) => value.split(',').map((item) => item.trim()).filter(Boolean));

const engineSet = z
  .string()
  .default('')
  .transform((value) =>
    value
      .split(',')
      .map((item) => item.trim().toLowerCase())
      .filter((item): item is DbType => (DB_TYPES as readonly string[]).includes(item)),
  );

const schema = z.object({
  HOST: z.string().default('127.0.0.1'),
  PORT: z.coerce.number().int().min(0).max(65535).default(4000),
  ALLOW_REMOTE: z.stringbool().default(false),
  TRUST_PROXY: z.stringbool().default(false),
  ALLOWED_HOSTS: list('localhost,127.0.0.1,[::1]'),
  CORS_ORIGINS: list('http://localhost:5173,http://127.0.0.1:5173'),
  DATA_DIR: z.string().default(path.join(backendRoot, 'data')),
  ENCRYPTION_KEY: z
    .string()
    .regex(/^[0-9a-f]{64}$/i, 'must be 64 hex characters')
    .optional(),
  MAX_QUERY_TIMEOUT_MS: z.coerce.number().int().min(1000).default(300_000),

  // Optional authentication & embed modes (default 'none' preserves local single-user behavior).
  AUTH_MODE: z.enum(['none', 'password', 'sso']).default('none'),
  ADMIN_USER: z.string().trim().min(1).default('admin'),
  ADMIN_PASSWORD: z.string().optional(),
  SSO_SECRET: z.string().min(16, 'must be at least 16 characters').optional(),
  SESSION_IDLE_MS: z.coerce.number().int().min(60_000).default(30 * 60_000),

  // Optional engine restrictions & white-label branding.
  DISABLED_ENGINES: engineSet,
  APP_NAME: z.string().trim().min(1).max(60).default('CrossData'),
  RETURN_URL: z.string().trim().default(''),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  throw new Error(`Invalid configuration:\n${z.prettifyError(parsed.error)}`);
}

const disabledEngines = new Set<DbType>(parsed.data.DISABLED_ENGINES);
// Never allow local SQLite filesystem access in multi-tenant SSO mode.
if (parsed.data.AUTH_MODE === 'sso') disabledEngines.add('sqlite');

export const config = {
  ...parsed.data,
  DISABLED_ENGINES: [...disabledEngines] as DbType[],
  frontendDist: path.resolve(backendRoot, '../frontend/dist'),
};

if (config.AUTH_MODE === 'password' && !config.ADMIN_PASSWORD) {
  throw new Error('AUTH_MODE=password requires ADMIN_PASSWORD to be set.');
}
if (config.AUTH_MODE === 'sso' && !config.SSO_SECRET) {
  throw new Error('AUTH_MODE=sso requires SSO_SECRET (at least 16 characters) to be set.');
}

if (
  config.AUTH_MODE === 'none' &&
  !['127.0.0.1', 'localhost', '::1'].includes(config.HOST) &&
  !config.ALLOW_REMOTE
) {
  throw new Error(
    `Refusing to listen on ${config.HOST}: AUTH_MODE=none has no login. Set AUTH_MODE=password, AUTH_MODE=sso, or ALLOW_REMOTE=true behind your own authentication.`,
  );
}
