import path from 'node:path';
import { z } from 'zod';
import { BACKUP_FORMATS, DB_TYPES, FILTER_OPERATORS, type Cell, type DbType } from '../adapters/base.adapter.js';
import { config } from '../config.js';
import { validateConnectionUri } from '../utils/connectionUri.js';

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
const uri = text(4096).trim();

function checkProfile(
  profile: { type: DbType; host: string; port: number; filePath: string; database: string; uri?: string | undefined },
  context: z.core.$RefinementCtx,
): void {
  const issue = (field: string, message: string) => context.issues.push({ code: 'custom', path: [field], message, input: profile });
  if (profile.type === 'redis' && !/^\d*$/.test(profile.database)) issue('database', 'A Redis database is a number');
  if (profile.uri) {
    const error = validateConnectionUri(profile.type, profile.uri);
    if (error) issue('uri', error);
    return;
  }
  if (profile.type === 'sqlite') {
    if (!path.isAbsolute(profile.filePath)) issue('filePath', 'Enter the full path of the SQLite file');
    return;
  }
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
    // With a saved URI the host/filePath may be empty; routes re-validate after merging secrets.
    if (profile.uri === undefined && !profile.host && (profile.type !== 'sqlite' || !profile.filePath)) {
      if (profile.type === 'redis' && !/^\d*$/.test(profile.database)) {
        context.issues.push({ code: 'custom', path: ['database'], message: 'A Redis database is a number', input: profile });
      }
      return;
    }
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

export const backupSchema = z.strictObject({
  database: name.default(''),
  format: z.enum(BACKUP_FORMATS).default('sql'),
  includeSchema: z.boolean().default(true),
  includeData: z.boolean().default(true),
  dropExisting: z.boolean().default(false),
  objects: z.array(name.min(1)).max(5000).optional(),
});

export const restoreQuerySchema = z.object({
  database: name.default(''),
  filename: text(512).trim().default('backup'),
  continueOnError: z.stringbool().default(false),
  dropExisting: z.stringbool().default(false),
});

export const createDatabaseSchema = z.strictObject({
  name: text(128).trim().min(1, 'Enter a database name'),
  initialCollection: text(128).trim().optional(),
});

export const dropDatabaseSchema = z.strictObject({
  name: text(128).trim().min(1, 'Enter a database name'),
});

const columnDraftSchema = z.strictObject({
  name: text(255).trim().min(1, 'Enter a column name'),
  type: text(255).trim().default('TEXT'),
  nullable: z.boolean().default(true),
  primaryKey: z.boolean().default(false),
  autoIncrement: z.boolean().default(false),
  unique: z.boolean().default(false),
  defaultValue: text(1024).default(''),
});

export const createObjectSchema = z.strictObject({
  database: name.default(''),
  schema: name.optional(),
  name: text(255).trim().min(1, 'Enter a name'),
  columns: z.array(columnDraftSchema).max(500).optional(),
  redisType: z.enum(['string', 'hash', 'list', 'set', 'zset']).optional(),
  redisValue: text(100_000).optional(),
});

export const dropObjectSchema = z.strictObject({
  ref: refSchema,
  kind: z.enum(['table', 'view', 'collection', 'key']).optional(),
});

export const alterColumnSchema = z.strictObject({
  ref: refSchema,
  action: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('add'), column: columnDraftSchema }),
    z.strictObject({ kind: z.literal('rename'), from: text(255).trim().min(1), to: text(255).trim().min(1) }),
    z.strictObject({ kind: z.literal('modify'), name: text(255).trim().min(1), column: columnDraftSchema }),
    z.strictObject({ kind: z.literal('drop'), name: text(255).trim().min(1) }),
  ]),
});

export const convertExportSchema = z.strictObject({
  database: name.default(''),
  targetType: z.enum(DB_TYPES),
  targetDatabase: name.optional(),
  format: z.enum(BACKUP_FORMATS).default('sql'),
  includeSchema: z.boolean().default(true),
  includeData: z.boolean().default(true),
  dropExisting: z.boolean().default(false),
  objects: z.array(name.min(1)).max(5000).optional(),
});

export const liveTransferSchema = z.strictObject({
  sourceConnectionId: z.uuid(),
  sourceDatabase: name.default(''),
  targetConnectionId: z.uuid(),
  targetDatabase: name.default(''),
  includeSchema: z.boolean().default(true),
  includeData: z.boolean().default(true),
  dropExisting: z.boolean().default(false),
  continueOnError: z.boolean().default(false),
  objects: z.array(name.min(1)).max(5000).optional(),
});
