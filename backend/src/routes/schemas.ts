import path from 'node:path';
import { z } from 'zod';
import { DB_TYPES, FILTER_OPERATORS, type Cell } from '../adapters/base.adapter.js';
import { config } from '../config.js';

const text = (max = 255) => z.string().max(max);

const profileShape = {
  name: text(100).trim().min(1, 'Enter a name'),
  type: z.enum(DB_TYPES),
  host: text().trim().default(''),
  port: z.number().int().min(0).max(65535).default(0),
  username: text().default(''),
  database: text().trim().default(''),
  filePath: text(4096).trim().default(''),
  authSource: text().trim().default(''),
  ssl: z.boolean().default(false),
  sslVerify: z.boolean().default(true),
  readOnly: z.boolean().default(false),
};

const password = text(4096);
const uri = text(4096)
  .trim()
  .refine((value) => value === '' || /^mongodb(\+srv)?:\/\//.test(value), 'Must start with mongodb:// or mongodb+srv://');

function checkProfile(
  profile: { type: string; host: string; port: number; filePath: string; database: string; uri?: string | undefined },
  context: z.core.$RefinementCtx,
): void {
  const issue = (field: string, message: string) => context.issues.push({ code: 'custom', path: [field], message, input: profile });
  if (profile.type === 'sqlite') {
    if (!path.isAbsolute(profile.filePath)) issue('filePath', 'Enter the full path of the SQLite file');
    return;
  }
  if (profile.type === 'redis' && !/^\d*$/.test(profile.database)) issue('database', 'A Redis database is a number');
  if (profile.type === 'mongodb' && profile.uri) return;
  if (!profile.host) issue('host', 'Enter a host');
  if (profile.port === 0) issue('port', 'Enter a port');
}

export const createConnectionSchema = z
  .strictObject({ ...profileShape, password: password.default(''), uri: uri.default('') })
  .superRefine(checkProfile);

/** Leaving out `password` or `uri` keeps the saved value. */
export const updateConnectionSchema = z
  .strictObject({ ...profileShape, password: password.optional(), uri: uri.optional() })
  .superRefine((profile, context) => {
    // With a saved URI the host may be empty, which only the store can tell.
    if (profile.type === 'mongodb' && profile.uri === undefined && !profile.host) return;
    checkProfile(profile, context);
  });

export const idParams = z.object({ id: z.uuid() });
export const queryIdParams = z.object({ queryId: z.uuid() });

const name = text(1024);
export const databaseQuery = z.object({ database: name.default('') });
export const objectsQuery = z.object({ database: name.default(''), search: text().default('') });
export const refSchema = z.object({ database: name.default(''), schema: name.optional(), name: name.min(1) });

export const browseSchema = z.strictObject({
  ref: refSchema,
  offset: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(1000).default(100),
  sort: z.strictObject({ column: name, direction: z.enum(['asc', 'desc']) }).nullable().default(null),
  filters: z
    .array(z.strictObject({ column: name.min(1), operator: z.enum(FILTER_OPERATORS), value: text(10_000).default('') }))
    .max(20)
    .default([]),
});

const cell: z.ZodType<Cell> = z.json();
const values = z.record(z.string(), cell);

export const mutateSchema = z.strictObject({
  ref: refSchema,
  changes: z
    .array(
      z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('insert'), values }),
        z.strictObject({ kind: z.literal('update'), key: values, values }),
        z.strictObject({ kind: z.literal('delete'), key: values }),
      ]),
    )
    .min(1)
    .max(1000),
});

export const querySchema = z.strictObject({
  queryId: z.uuid(),
  database: name.default(''),
  text: text(1_000_000).refine((value) => value.trim() !== '', 'Enter a query'),
  maxRows: z.number().int().min(1).max(10_000).default(1000),
  timeoutMs: z.number().int().min(100).max(config.MAX_QUERY_TIMEOUT_MS).default(Math.min(30_000, config.MAX_QUERY_TIMEOUT_MS)),
});
