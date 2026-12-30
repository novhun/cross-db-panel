import type { Cell, ColumnInfo, DbType } from '../adapters/base.adapter.js';
import { quoteIdent, sqlLiteral, type DumpDialect } from './sqlDump.js';

export type CanonicalType =
  | 'integer'
  | 'bigint'
  | 'float'
  | 'decimal'
  | 'boolean'
  | 'string'
  | 'text'
  | 'date'
  | 'datetime'
  | 'time'
  | 'json'
  | 'binary'
  | 'uuid';

export interface CanonicalColumn {
  name: string;
  canonicalType: CanonicalType;
  nullable: boolean;
  primaryKey: boolean;
  autoIncrement: boolean;
}

export interface CanonicalTable {
  name: string;
  schema?: string;
  columns: CanonicalColumn[];
  rows: Record<string, Cell>[];
}

/** Normalizes any engine's native column/field type into a canonical cross-DB type. */
export function normalizeColumnType(rawType: string, sourceEngine: DbType): CanonicalType {
  const t = rawType.trim().toLowerCase();
  if (!t || t === 'null') return 'text';

  if (sourceEngine === 'mongodb') {
    if (t.includes('objectid')) return 'string';
    if (t.includes('bool')) return 'boolean';
    if (t.includes('date')) return 'datetime';
    if (t.includes('long')) return 'bigint';
    if (t.includes('int')) return 'integer';
    if (t.includes('double') || t.includes('decimal')) return 'float';
    if (t.includes('binary') || t.includes('bindata')) return 'binary';
    if (t.includes('object') || t.includes('array')) return 'json';
    return 'text';
  }

  if (t.includes('uuid')) return 'uuid';
  if (t === 'tinyint(1)' || t === 'bool' || t === 'boolean' || t === 'bit(1)') return 'boolean';
  if (t.includes('json')) return 'json';
  if (t.includes('bytea') || t.includes('blob') || t.includes('binary') || t.includes('varbinary')) return 'binary';
  if (t.includes('timestamp') || t.includes('datetime')) return 'datetime';
  if (t === 'date') return 'date';
  if (t.startsWith('time')) return 'time';
  if (t.includes('decimal') || t.includes('numeric') || t.includes('money')) return 'decimal';
  if (t.includes('float') || t.includes('double') || t.includes('real')) return 'float';
  if (t.includes('bigint') || t === 'int8' || t.includes('bigserial')) return 'bigint';
  if (t.includes('int') || t.includes('serial') || t === 'year') return 'integer';
  if (t.includes('varchar') || t.includes('character varying') || t.startsWith('char(') || t.startsWith('character(')) {
    const lenMatch = /\((\d+)\)/.exec(t);
    if (lenMatch && Number(lenMatch[1]) > 500) return 'text';
    return 'string';
  }
  return 'text';
}

/** Maps a canonical type to the best native type for a target SQL engine. */
export function toSqlType(
  canonical: CanonicalType,
  target: DumpDialect,
  options: { primaryKey?: boolean; autoIncrement?: boolean } = {},
): string {
  const { primaryKey = false, autoIncrement = false } = options;

  if (target === 'sqlite') {
    switch (canonical) {
      case 'integer':
      case 'bigint':
      case 'boolean':
        return 'INTEGER';
      case 'float':
      case 'decimal':
        return 'REAL';
      case 'binary':
        return 'BLOB';
      default:
        return 'TEXT';
    }
  }

  if (target === 'postgres') {
    if (autoIncrement) return canonical === 'bigint' ? 'BIGINT' : 'INTEGER';
    switch (canonical) {
      case 'integer':
        return 'INTEGER';
      case 'bigint':
        return 'BIGINT';
      case 'float':
        return 'DOUBLE PRECISION';
      case 'decimal':
        return 'NUMERIC';
      case 'boolean':
        return 'BOOLEAN';
      case 'string':
        return 'VARCHAR(255)';
      case 'text':
        return 'TEXT';
      case 'date':
        return 'DATE';
      case 'datetime':
        return 'TIMESTAMPTZ';
      case 'time':
        return 'TIME';
      case 'json':
        return 'JSONB';
      case 'binary':
        return 'BYTEA';
      case 'uuid':
        return 'UUID';
    }
  }

  // MySQL / MariaDB: primary keys cannot be TEXT/LONGTEXT/JSON/BLOB without key length.
  if (primaryKey && (canonical === 'text' || canonical === 'json' || canonical === 'binary')) {
    return 'VARCHAR(255)';
  }
  switch (canonical) {
    case 'integer':
      return 'INT';
    case 'bigint':
      return 'BIGINT';
    case 'float':
      return 'DOUBLE';
    case 'decimal':
      return 'DECIMAL(38,10)';
    case 'boolean':
      return 'TINYINT(1)';
    case 'string':
      return 'VARCHAR(255)';
    case 'text':
      return 'LONGTEXT';
    case 'date':
      return 'DATE';
    case 'datetime':
      return 'DATETIME';
    case 'time':
      return 'TIME';
    case 'json':
      return 'JSON';
    case 'binary':
      return 'LONGBLOB';
    case 'uuid':
      return 'CHAR(36)';
  }
}

/** Converts a cell value to fit a target SQL engine and canonical type. */
export function convertValueForSql(value: Cell, canonical: CanonicalType, target: DumpDialect): unknown {
  if (value === null || value === undefined) return null;

  // Unwrap MongoDB Extended JSON wrappers when coming from MongoDB.
  if (typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, Cell>;
    if (typeof obj['$oid'] === 'string') return obj['$oid'];
    if (typeof obj['$date'] === 'string') value = obj['$date'];
    else if (typeof obj['$numberLong'] === 'string') value = obj['$numberLong'];
    else if (typeof obj['$numberDecimal'] === 'string') value = obj['$numberDecimal'];
    else if (typeof obj['$numberDouble'] === 'string') value = obj['$numberDouble'];
    else if (typeof obj['$hex'] === 'string') return obj;
    else if (obj['$binary'] && typeof obj['$binary'] === 'object') {
      const bin = obj['$binary'] as { base64?: string };
      if (typeof bin.base64 === 'string') return Buffer.from(bin.base64, 'base64');
    }
  }

  if (canonical === 'boolean') {
    const truthy = value === true || value === 1 || value === '1' || value === 'true' || value === 't';
    return target === 'postgres' ? truthy : truthy ? 1 : 0;
  }

  if (canonical === 'integer' || canonical === 'bigint') {
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (typeof value === 'number') return Math.trunc(value);
    if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return BigInt(value.trim());
    return value;
  }

  if (canonical === 'float') {
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
    return value;
  }

  if (canonical === 'datetime' && target === 'mysql' && typeof value === 'string') {
    // MySQL DATETIME rejects ISO-8601 "T" and trailing "Z"/timezone offsets.
    const iso = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/i.exec(value.trim());
    if (iso) return `${iso[1]} ${iso[2]}`;
  }

  if (canonical === 'json') {
    if (typeof value === 'string') {
      if (target === 'mysql' || target === 'postgres') {
        try {
          JSON.parse(value);
          return value;
        } catch {
          return JSON.stringify(value);
        }
      }
      return value;
    }
    return JSON.stringify(value);
  }

  if (typeof value === 'object') {
    return JSON.stringify(value);
  }
  return value;
}

/** Converts a cell value from SQL/Redis into a clean MongoDB Extended JSON value. */
export function convertValueForMongo(value: Cell, canonical: CanonicalType): Cell {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, Cell>;
    if (typeof obj['$hex'] === 'string') {
      return { $binary: { base64: Buffer.from(obj['$hex'], 'hex').toString('base64'), subType: '00' } };
    }
    return value;
  }
  if (canonical === 'boolean') {
    return value === true || value === 1 || value === '1' || value === 'true' || value === 't';
  }
  if (canonical === 'json' && typeof value === 'string') {
    try {
      return JSON.parse(value) as Cell;
    } catch {
      return value;
    }
  }
  if (canonical === 'datetime' && typeof value === 'string') {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return { $date: parsed.toISOString() };
  }
  if ((canonical === 'integer' || canonical === 'bigint') && typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    const n = Number(value.trim());
    if (Number.isSafeInteger(n)) return n;
    return { $numberLong: value.trim() };
  }
  if (canonical === 'float' && typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return value;
}

/** Converts ColumnInfo[] from a source engine into CanonicalColumn[]. */
export function toCanonicalColumns(columns: ColumnInfo[], sourceEngine: DbType): CanonicalColumn[] {
  return columns
    .filter((col) => !col.generated)
    .map((col) => ({
      name: col.name,
      canonicalType: normalizeColumnType(col.type, sourceEngine),
      nullable: col.nullable && !col.primaryKey,
      primaryKey: col.primaryKey,
      autoIncrement:
        col.primaryKey &&
        (/auto_increment|identity|nextval\(/i.test(col.defaultValue ?? '') ||
          (sourceEngine === 'sqlite' && col.type.toLowerCase() === 'integer')),
    }));
}

/** Generates a CREATE TABLE DDL statement in the target SQL dialect from canonical columns. */
export function buildCreateTableSql(
  tableName: string,
  columns: CanonicalColumn[],
  target: DumpDialect,
  options: { schema?: string; ifNotExists?: boolean } = {},
): string {
  const fq =
    target === 'postgres' && options.schema
      ? `${quoteIdent(options.schema, target)}.${quoteIdent(tableName, target)}`
      : quoteIdent(tableName, target);
  const pks = columns.filter((col) => col.primaryKey);
  const singleIntPk = pks.length === 1 && pks[0]!;
  const useInlineSqliteAutoInc =
    target === 'sqlite' && singleIntPk && singleIntPk.autoIncrement && (singleIntPk.canonicalType === 'integer' || singleIntPk.canonicalType === 'bigint');

  const defs = columns.map((col) => {
    const sqlType = toSqlType(col.canonicalType, target, { primaryKey: col.primaryKey, autoIncrement: col.autoIncrement });
    let line = `  ${quoteIdent(col.name, target)} ${sqlType}`;
    if (useInlineSqliteAutoInc && col.name === singleIntPk.name) {
      line += ' PRIMARY KEY AUTOINCREMENT';
    } else {
      if (col.autoIncrement && target === 'postgres') line += ' GENERATED BY DEFAULT AS IDENTITY';
      if (!col.nullable || col.primaryKey) line += ' NOT NULL';
      if (col.autoIncrement && target === 'mysql') line += ' AUTO_INCREMENT';
    }
    return line;
  });

  if (pks.length > 0 && !useInlineSqliteAutoInc) {
    defs.push(`  PRIMARY KEY (${pks.map((pk) => quoteIdent(pk.name, target)).join(', ')})`);
  }

  const ine = options.ifNotExists ? 'IF NOT EXISTS ' : '';
  const suffix = target === 'mysql' ? ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4' : '';
  return `CREATE TABLE ${ine}${fq} (\n${defs.join(',\n')}\n)${suffix};`;
}

/** Generates converted batched INSERT statements for a CanonicalTable targeting a SQL dialect. */
export function buildConvertedInserts(
  tableName: string,
  columns: CanonicalColumn[],
  rows: Record<string, Cell>[],
  target: DumpDialect,
  options: { schema?: string; batchSize?: number } = {},
): string[] {
  if (rows.length === 0 || columns.length === 0) return [];
  const fq =
    target === 'postgres' && options.schema
      ? `${quoteIdent(options.schema, target)}.${quoteIdent(tableName, target)}`
      : quoteIdent(tableName, target);
  const colList = columns.map((col) => quoteIdent(col.name, target)).join(', ');
  const batchSize = options.batchSize ?? 200;
  const statements: string[] = [];

  for (let i = 0; i < rows.length; i += batchSize) {
    const slice = rows.slice(i, i + batchSize);
    const values = slice
      .map((row) => {
        const cells = columns.map((col) => sqlLiteral(convertValueForSql(row[col.name] ?? null, col.canonicalType, target), target));
        return `  (${cells.join(', ')})`;
      })
      .join(',\n');
    statements.push(`INSERT INTO ${fq} (${colList}) VALUES\n${values};`);
  }
  return statements;
}
