import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ConnectionOptions as MysqlConnectionOptions } from 'mysql2/promise';
import type { DbType } from '../adapters/base.adapter.js';
import { badRequest } from './errors.js';

const URI_SCHEMES: Record<DbType, { pattern: RegExp; message: string }> = {
  postgres: {
    pattern: /^postgres(?:ql)?:\/\//i,
    message: 'Must start with postgres:// or postgresql://',
  },
  mysql: {
    pattern: /^(?:mysql2?|mariadb):\/\//i,
    message: 'Must start with mysql:// or mariadb://',
  },
  mongodb: {
    pattern: /^mongodb(?:\+srv)?:\/\//i,
    message: 'Must start with mongodb:// or mongodb+srv://',
  },
  redis: {
    pattern: /^rediss?:\/\//i,
    message: 'Must start with redis:// or rediss://',
  },
  sqlite: {
    pattern: /^(?:sqlite|file):\/\//i,
    message: 'Must start with sqlite:// or file://',
  },
};

function decodeSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function parseStandardUrl(uri: string): URL | null {
  try {
    return new URL(uri);
  } catch {
    return null;
  }
}

/** Extracts the database segment from a URI path, if any. */
export function uriDatabase(uri: string): string {
  const parsed = parseStandardUrl(uri);
  if (parsed) {
    const segment = parsed.pathname.slice(1);
    return segment ? decodeSegment(segment) : '';
  }
  // Fallback for multi-host URIs (e.g. mongodb://h1,h2/db or postgres://h1,h2/db).
  const withoutQuery = uri.split(/[?#]/, 1)[0] ?? '';
  const schemeEnd = withoutQuery.indexOf('://');
  if (schemeEnd === -1) return '';
  const slash = withoutQuery.indexOf('/', schemeEnd + 3);
  return slash === -1 ? '' : decodeSegment(withoutQuery.slice(slash + 1));
}

/** Validates a connection URI against its engine's expected scheme and structure. */
export function validateConnectionUri(type: DbType, uri: string): string | null {
  const rule = URI_SCHEMES[type];
  if (!rule.pattern.test(uri)) return rule.message;

  if (type === 'sqlite') {
    try {
      const filePath = sqliteFilePathFromUri(uri);
      return path.isAbsolute(filePath) ? null : 'Enter a SQLite connection string with an absolute path';
    } catch {
      return 'Enter a valid SQLite connection string';
    }
  }

  if (type === 'mysql' || type === 'redis') {
    const parsed = parseStandardUrl(uri);
    if (!parsed || !parsed.hostname) return 'Enter a valid connection string with a host';
    if (type === 'redis') {
      const db = redisUriDatabase(uri);
      if (db && !/^\d{1,5}$/.test(db)) return 'A Redis database in the connection string must be a number';
    }
  }

  return null;
}

/** Converts a sqlite:// or file:// URI into a local file path. */
export function sqliteFilePathFromUri(uri: string): string {
  const asFileUrl = uri.replace(/^sqlite:\/\//i, 'file://');
  return fileURLToPath(asFileUrl);
}

/** Returns a PostgreSQL URI targeting the requested database, keeping auth and query options. */
export function withPostgresUriDatabase(uri: string, database: string): string {
  const encoded = encodeURIComponent(database);
  const parsed = parseStandardUrl(uri);
  if (parsed) {
    parsed.pathname = `/${encoded}`;
    return parsed.toString();
  }
  const [beforeQuery = '', query] = uri.split('?', 2);
  const schemeEnd = beforeQuery.indexOf('://');
  if (schemeEnd === -1) return uri;
  const slash = beforeQuery.indexOf('/', schemeEnd + 3);
  const base = slash === -1 ? beforeQuery : beforeQuery.slice(0, slash);
  return `${base}/${encoded}${query !== undefined ? `?${query}` : ''}`;
}

/** Extracts the numeric database index from a Redis URI's path or ?db= parameter. */
export function redisUriDatabase(uri: string): string {
  const parsed = parseStandardUrl(uri);
  if (!parsed) return '';
  const fromPath = parsed.pathname.slice(1);
  if (fromPath) return decodeSegment(fromPath);
  return parsed.searchParams.get('db') ?? '';
}

/** Returns a Redis URI targeting the requested database index while preserving auth and TLS. */
export function withRedisUriDatabase(uri: string, db: number): string {
  const parsed = parseStandardUrl(uri);
  if (!parsed) return uri;
  parsed.pathname = `/${db}`;
  parsed.searchParams.delete('db');
  return parsed.toString();
}

export interface ParsedMysqlUri {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  ssl?: MysqlConnectionOptions['ssl'];
  allowPublicKeyRetrieval?: boolean;
  charset?: string;
  timezone?: string;
}

function parseMysqlSslMode(value: string): MysqlConnectionOptions['ssl'] | undefined {
  switch (value.trim().toLowerCase()) {
    case 'disabled':
    case 'disable':
    case 'false':
    case '0':
      return undefined;
    case 'preferred':
    case 'prefer':
    case 'no-verify':
    case 'no_verify':
      return { rejectUnauthorized: false };
    case 'required':
    case 'require':
    case 'verify_ca':
    case 'verify-ca':
    case 'verify_identity':
    case 'verify-identity':
    case 'verify_full':
    case 'verify-full':
      return { rejectUnauthorized: true };
    default:
      return { rejectUnauthorized: true };
  }
}

function parseMysqlSslParam(value: string): MysqlConnectionOptions['ssl'] | undefined {
  const trimmed = value.trim();
  const lower = trimmed.toLowerCase();
  if (lower === 'false' || lower === '0' || lower === 'disabled') return undefined;
  if (lower === 'true' || lower === '1') return { rejectUnauthorized: true };
  if (lower === 'no-verify' || lower === 'no_verify') return { rejectUnauthorized: false };
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as MysqlConnectionOptions['ssl'];
      }
    } catch {
      throw badRequest('Invalid JSON in MySQL ssl parameter');
    }
  }
  // Named SSL profiles supported by mysql2 (e.g. "Amazon RDS").
  return trimmed;
}

/** Parses mysql://, mysql2:// and mariadb:// connection strings into mysql2 options. */
export function parseMysqlUri(uri: string): ParsedMysqlUri {
  const parsed = parseStandardUrl(uri);
  if (!parsed || !parsed.hostname) throw badRequest('Invalid MySQL connection string');
  const host = decodeSegment(parsed.hostname.replace(/^\[|\]$/g, ''));
  const port = parsed.port ? Number(parsed.port) : 3306;
  const result: ParsedMysqlUri = {
    host,
    port: Number.isFinite(port) && port > 0 ? port : 3306,
    user: decodeSegment(parsed.username),
    password: decodeSegment(parsed.password),
    database: decodeSegment(parsed.pathname.slice(1)),
  };

  for (const [rawKey, value] of parsed.searchParams) {
    const key = rawKey.toLowerCase();
    if (key === 'ssl') {
      const ssl = parseMysqlSslParam(value);
      if (ssl !== undefined) result.ssl = ssl;
    } else if (key === 'ssl-mode' || key === 'sslmode') {
      const ssl = parseMysqlSslMode(value);
      if (ssl !== undefined) result.ssl = ssl;
    } else if (key === 'allowpublickeyretrieval') {
      result.allowPublicKeyRetrieval = value.toLowerCase() === 'true' || value === '1';
    } else if (key === 'charset' && value) {
      result.charset = value;
    } else if (key === 'timezone' && value) {
      result.timezone = value;
    }
  }

  return result;
}
