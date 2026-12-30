import type { BackupEntry, BackupFormat, BackupPayload, Cell, DbType, IDatabaseAdapter, ObjectRef } from '../adapters/base.adapter.js';
import { packageBackup, type PackagedBackup } from '../utils/backup.js';
import { badRequest } from '../utils/errors.js';
import { quoteIdent, sqlBackupHeader, type DumpDialect } from '../utils/sqlDump.js';
import {
  buildConvertedInserts,
  buildCreateTableSql,
  convertValueForMongo,
  normalizeColumnType,
  toCanonicalColumns,
  type CanonicalColumn,
  type CanonicalTable,
} from '../utils/typeConverter.js';
import type { ConnectionManager } from './connectionManager.js';

export interface ConvertOptions {
  sourceConnectionId: string;
  sourceDatabase: string;
  targetType: DbType;
  targetDatabase?: string;
  format: BackupFormat;
  includeSchema: boolean;
  includeData: boolean;
  dropExisting: boolean;
  objects?: string[];
}

export interface LiveTransferOptions {
  sourceConnectionId: string;
  sourceDatabase: string;
  targetConnectionId: string;
  targetDatabase: string;
  includeSchema: boolean;
  includeData: boolean;
  dropExisting: boolean;
  continueOnError: boolean;
  objects?: string[];
}

export interface TransferResult {
  sourceType: DbType;
  targetType: DbType;
  tables: { name: string; records: number }[];
  restoredObjects: number;
  executedStatements: number;
  insertedRecords: number;
  warnings: string[];
  durationMs: number;
}

const isSqlType = (type: DbType): type is DumpDialect => type === 'postgres' || type === 'mysql' || type === 'sqlite';

function decodeBase64Readable(b64: string): string {
  const buf = Buffer.from(b64, 'base64');
  const text = buf.toString('utf8');
  return Buffer.from(text, 'utf8').equals(buf) ? text : `base64:${b64}`;
}

async function extractCanonicalTables(
  adapter: IDatabaseAdapter,
  database: string,
  includeData: boolean,
  selectedObjects?: string[],
): Promise<CanonicalTable[]> {
  if (adapter.type === 'redis') {
    const dump = await adapter.backup({
      database,
      includeSchema: false,
      includeData: true,
      dropExisting: false,
      ...(selectedObjects && selectedObjects.length > 0 && { objects: selectedObjects }),
    });
    const parsed = JSON.parse(dump.content.toString('utf8')) as {
      keys: { key: string; type: string; pttl: number; value: unknown }[];
    };
    const columns: CanonicalColumn[] = [
      { name: 'key', canonicalType: 'string', nullable: false, primaryKey: true, autoIncrement: false },
      { name: 'type', canonicalType: 'string', nullable: false, primaryKey: false, autoIncrement: false },
      { name: 'pttl', canonicalType: 'bigint', nullable: true, primaryKey: false, autoIncrement: false },
      { name: 'value', canonicalType: 'json', nullable: true, primaryKey: false, autoIncrement: false },
    ];
    const rows: Record<string, Cell>[] = includeData
      ? parsed.keys.map((entry) => {
          let readable: Cell;
          switch (entry.type) {
            case 'string':
              readable = decodeBase64Readable(String(entry.value));
              break;
            case 'list':
            case 'set':
              readable = (entry.value as string[]).map(decodeBase64Readable);
              break;
            case 'zset':
              readable = (entry.value as [string, number][]).map(([m, score]) => ({
                member: decodeBase64Readable(m),
                score,
              }));
              break;
            case 'hash':
              readable = Object.fromEntries(
                (entry.value as [string, string][]).map(([f, v]) => [decodeBase64Readable(f), decodeBase64Readable(v)]),
              );
              break;
            default:
              readable = entry.value as Cell;
          }
          return { key: entry.key, type: entry.type, pttl: entry.pttl, value: readable };
        })
      : [];
    return [{ name: 'redis_keys', columns, rows }];
  }

  const { objects } = await adapter.listObjects(database, '');
  const selected = selectedObjects && selectedObjects.length > 0 ? new Set(selectedObjects) : null;
  const targets = objects.filter((obj) => {
    if (obj.kind === 'view') return false;
    if (!selected) return true;
    const fq = obj.schema ? `${obj.schema}.${obj.name}` : obj.name;
    return selected.has(fq) || selected.has(obj.name);
  });

  const tables: CanonicalTable[] = [];
  for (const obj of targets) {
    const ref: ObjectRef = { database, name: obj.name, ...(obj.schema !== undefined && { schema: obj.schema }) };
    const structure = await adapter.describe(ref);
    const colMap = new Map<string, CanonicalColumn>(
      toCanonicalColumns(structure.columns, adapter.type).map((col) => [col.name, col]),
    );

    const rows: Record<string, Cell>[] = [];
    if (includeData) {
      let offset = 0;
      const pageSize = 500;
      while (true) {
        const page = await adapter.browse(ref, { offset, limit: pageSize, sort: null, filters: [] });
        if (page.rows.length === 0) break;
        // MongoDB is schemaless: merge any columns discovered on later pages.
        for (const col of page.columns) {
          if (!col.generated && !colMap.has(col.name)) {
            colMap.set(col.name, {
              name: col.name,
              canonicalType: normalizeColumnType(col.type, adapter.type),
              nullable: col.nullable && !col.primaryKey,
              primaryKey: col.primaryKey,
              autoIncrement: false,
            });
          }
        }
        const pageColNames = page.columns.map((c) => c.name);
        for (const rawRow of page.rows) {
          const record: Record<string, Cell> = {};
          for (let i = 0; i < pageColNames.length; i++) {
            const colName = pageColNames[i]!;
            if (colMap.has(colName)) record[colName] = rawRow[i] ?? null;
          }
          rows.push(record);
        }
        if (page.rows.length < pageSize) break;
        offset += pageSize;
      }
    }

    const columns = [...colMap.values()];
    if (columns.length === 0) {
      columns.push({ name: '_id', canonicalType: 'string', nullable: false, primaryKey: true, autoIncrement: false });
    }
    tables.push({
      name: obj.name,
      ...(obj.schema !== undefined && { schema: obj.schema }),
      columns,
      rows,
    });
  }

  return tables;
}

function buildTargetPayload(
  tables: CanonicalTable[],
  sourceType: DbType,
  targetType: DbType,
  baseName: string,
  options: { includeSchema: boolean; includeData: boolean; dropExisting: boolean },
): BackupPayload {
  const totalRecords = tables.reduce((sum, t) => sum + t.rows.length, 0);
  const createdAt = new Date().toISOString();

  if (isSqlType(targetType)) {
    const chunks: string[] = [
      sqlBackupHeader(`${sourceType} -> ${targetType}`, baseName),
    ];
    if (targetType === 'sqlite') chunks.push('PRAGMA foreign_keys = OFF;', 'BEGIN TRANSACTION;', '');
    else if (targetType === 'mysql') chunks.push('SET NAMES utf8mb4;', 'SET FOREIGN_KEY_CHECKS = 0;', "SET SQL_MODE = 'NO_AUTO_VALUE_ON_ZERO';", '');
    else chunks.push('SET standard_conforming_strings = on;', '');

    if (targetType === 'postgres' && options.includeSchema) {
      const schemas = [...new Set(tables.map((t) => t.schema).filter((s): s is string => Boolean(s && s !== 'public')))];
      for (const s of schemas) chunks.push(`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(s, 'postgres')};`);
      if (schemas.length > 0) chunks.push('');
    }

    if (options.dropExisting) {
      for (const table of [...tables].reverse()) {
        const fq =
          targetType === 'postgres' && table.schema
            ? `${quoteIdent(table.schema, targetType)}.${quoteIdent(table.name, targetType)}`
            : quoteIdent(table.name, targetType);
        chunks.push(`DROP TABLE IF EXISTS ${fq}${targetType === 'postgres' ? ' CASCADE' : ''};`);
      }
      chunks.push('');
    }

    if (options.includeSchema) {
      for (const table of tables) {
        chunks.push(
          buildCreateTableSql(table.name, table.columns, targetType, {
            ...(targetType === 'postgres' && table.schema && { schema: table.schema }),
            ifNotExists: !options.dropExisting,
          }),
          '',
        );
      }
    }

    if (options.includeData) {
      for (const table of tables) {
        const inserts = buildConvertedInserts(table.name, table.columns, table.rows, targetType, {
          ...(targetType === 'postgres' && table.schema && { schema: table.schema }),
        });
        if (inserts.length > 0) chunks.push(...inserts, '');
      }
    }

    if (targetType === 'sqlite') chunks.push('COMMIT;', 'PRAGMA foreign_keys = ON;', '');
    else if (targetType === 'mysql') chunks.push('SET FOREIGN_KEY_CHECKS = 1;', '');

    const content = Buffer.from(chunks.join('\n'), 'utf8');
    const manifest = Buffer.from(
      JSON.stringify(
        {
          format: 'crossdata-backup',
          version: 1,
          engine: targetType,
          convertedFrom: sourceType,
          database: baseName,
          createdAt,
          objects: tables.length,
          records: totalRecords,
          files: [`${baseName}.sql`],
        },
        null,
        2,
      ),
      'utf8',
    );
    return {
      kind: 'sql',
      baseName: `${baseName}-${targetType}`,
      content,
      zipEntries: [
        { name: 'manifest.json', content: manifest },
        { name: `${baseName}.sql`, content },
      ],
      stats: { objects: tables.length, records: totalRecords },
    };
  }

  if (targetType === 'mongodb') {
    const collections: Record<string, { indexes: unknown[]; documents: Record<string, Cell>[] }> = {};
    const zipEntries: BackupEntry[] = [];
    for (const table of tables) {
      const documents = options.includeData
        ? table.rows.map((row) =>
            Object.fromEntries(
              table.columns.map((col) => [col.name, convertValueForMongo(row[col.name] ?? null, col.canonicalType)]),
            ),
          )
        : [];
      collections[table.name] = { indexes: [], documents };
      zipEntries.push({
        name: `collections/${table.name}.json`,
        content: Buffer.from(JSON.stringify({ name: table.name, indexes: [], documents }, null, 2), 'utf8'),
      });
    }
    const manifest = {
      format: 'crossdata-backup',
      version: 1,
      engine: 'mongodb',
      convertedFrom: sourceType,
      database: baseName,
      createdAt,
      objects: tables.length,
      records: totalRecords,
      collections: tables.map((t) => t.name),
    };
    const content = Buffer.from(JSON.stringify({ ...manifest, collections }, null, 2), 'utf8');
    return {
      kind: 'json',
      baseName: `${baseName}-mongodb`,
      content,
      zipEntries: [{ name: 'manifest.json', content: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') }, ...zipEntries],
      stats: { objects: tables.length, records: totalRecords },
    };
  }

  // Target is Redis: store each row as a Redis Hash keyed by `<table>:<pkOrIndex>`.
  const keys: { key: string; type: 'hash' | 'string'; pttl: number; value: unknown }[] = [];
  if (options.includeData) {
    for (const table of tables) {
      const pkCols = table.columns.filter((col) => col.primaryKey);
      table.rows.forEach((row, index) => {
        const suffix =
          pkCols.length > 0
            ? pkCols
                .map((col) => {
                  const val = row[col.name];
                  if (val && typeof val === 'object' && '$oid' in val) return String((val as { $oid: string }).$oid);
                  return val === null || val === undefined ? String(index) : String(val);
                })
                .join(':')
            : String(index + 1);
        const keyName = `${table.name}:${suffix}`;
        const entries: [string, string][] = table.columns
          .filter((col) => row[col.name] !== null && row[col.name] !== undefined)
          .map((col) => {
            const raw = row[col.name];
            const str = typeof raw === 'object' ? JSON.stringify(raw) : String(raw);
            return [Buffer.from(col.name, 'utf8').toString('base64'), Buffer.from(str, 'utf8').toString('base64')];
          });
        if (entries.length > 0) {
          keys.push({ key: keyName, type: 'hash', pttl: -1, value: entries });
        }
      });
    }
  }
  const manifest = {
    format: 'crossdata-backup',
    version: 1,
    engine: 'redis',
    convertedFrom: sourceType,
    database: baseName,
    createdAt,
    objects: keys.length,
    records: keys.length,
    files: ['keys.json'],
  };
  const content = Buffer.from(JSON.stringify({ ...manifest, keys }, null, 2), 'utf8');
  return {
    kind: 'json',
    baseName: `${baseName}-redis`,
    content,
    zipEntries: [
      { name: 'manifest.json', content: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') },
      { name: 'keys.json', content },
    ],
    stats: { objects: keys.length, records: keys.length },
  };
}

export class TransferService {
  constructor(private readonly manager: ConnectionManager) {}

  async convertAndExport(options: ConvertOptions): Promise<{ packaged: PackagedBackup; stats: { objects: number; records: number } }> {
    if (!options.includeSchema && !options.includeData) {
      throw badRequest('Select at least schema or data to convert');
    }
    const sourceConn = this.manager.getPublicConnection(options.sourceConnectionId);
    const tables = await this.manager.use(options.sourceConnectionId, (adapter) =>
      extractCanonicalTables(adapter, options.sourceDatabase, options.includeData, options.objects),
    );
    const baseName = options.targetDatabase || options.sourceDatabase || sourceConn.name || 'converted';
    const payload = buildTargetPayload(tables, sourceConn.type, options.targetType, baseName, {
      includeSchema: options.includeSchema,
      includeData: options.includeData,
      dropExisting: options.dropExisting,
    });
    return { packaged: packageBackup(payload, options.format), stats: payload.stats };
  }

  async transferLive(options: LiveTransferOptions): Promise<TransferResult> {
    if (!options.includeSchema && !options.includeData) {
      throw badRequest('Select at least schema or data to transfer');
    }
    if (
      options.sourceConnectionId === options.targetConnectionId &&
      options.sourceDatabase === options.targetDatabase
    ) {
      throw badRequest('Source and target database cannot be the exact same database');
    }
    const started = Date.now();
    const sourceConn = this.manager.getPublicConnection(options.sourceConnectionId);
    const targetConn = this.manager.getPublicConnection(options.targetConnectionId);
    if (targetConn.readOnly) throw badRequest('Target connection is read-only');

    const tables = await this.manager.use(options.sourceConnectionId, (adapter) =>
      extractCanonicalTables(adapter, options.sourceDatabase, options.includeData, options.objects),
    );
    const baseName = options.targetDatabase || options.sourceDatabase || 'transfer';
    const payload = buildTargetPayload(tables, sourceConn.type, targetConn.type, baseName, {
      includeSchema: options.includeSchema,
      includeData: options.includeData,
      dropExisting: options.dropExisting,
    });

    const restored = await this.manager.restore(options.targetConnectionId, {
      database: options.targetDatabase,
      filename: `transfer.${payload.kind}`,
      data: payload.content,
      continueOnError: options.continueOnError,
      dropExisting: options.dropExisting,
    });

    return {
      sourceType: sourceConn.type,
      targetType: targetConn.type,
      tables: tables.map((t) => ({ name: t.name, records: t.rows.length })),
      restoredObjects: restored.restoredObjects,
      executedStatements: restored.executedStatements,
      insertedRecords: restored.insertedRecords,
      warnings: restored.warnings,
      durationMs: Date.now() - started,
    };
  }
}
