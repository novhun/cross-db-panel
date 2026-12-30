import { gunzipSync, gzipSync } from 'node:zlib';
import type { BackupFormat, BackupPayload } from '../adapters/base.adapter.js';
import { badRequest } from './errors.js';
import { createZip, isZipBuffer, readZip, type ZipEntry } from './zip.js';

const MAX_DECOMPRESSED_BYTES = 256 * 1024 * 1024;

export interface PackagedBackup {
  filename: string;
  contentType: string;
  data: Buffer;
}

function safeFilename(name: string): string {
  return (name || 'backup').replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'backup';
}

/** Packages an adapter's BackupPayload into the requested download format (.sql, .json, .zip, .gz). */
export function packageBackup(payload: BackupPayload, format: BackupFormat): PackagedBackup {
  const base = safeFilename(payload.baseName);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);

  if (format === 'zip') {
    return {
      filename: `${base}-${stamp}.zip`,
      contentType: 'application/zip',
      data: createZip(payload.zipEntries),
    };
  }
  if (format === 'gz') {
    return {
      filename: `${base}-${stamp}.${payload.kind}.gz`,
      contentType: 'application/gzip',
      data: gzipSync(payload.content),
    };
  }
  if (format === 'sql') {
    if (payload.kind !== 'sql') throw badRequest('SQL format is only supported for SQL databases. Use JSON, ZIP, or GZIP.');
    return {
      filename: `${base}-${stamp}.sql`,
      contentType: 'application/sql; charset=utf-8',
      data: payload.content,
    };
  }
  if (payload.kind !== 'json') throw badRequest('JSON format is only supported for MongoDB and Redis. Use SQL, ZIP, or GZIP.');
  return {
    filename: `${base}-${stamp}.json`,
    contentType: 'application/json; charset=utf-8',
    data: payload.content,
  };
}

export function isGzipBuffer(data: Buffer): boolean {
  return data.length >= 2 && data[0] === 0x1f && data[1] === 0x8b;
}

/** Unpacks an uploaded restore file (.sql, .json, .zip, .gz) into individual named entries. */
export function unpackRestoreFile(filename: string, data: Buffer): ZipEntry[] {
  if (data.length === 0) throw badRequest('The uploaded backup file is empty');
  const lower = filename.toLowerCase();

  if (isGzipBuffer(data) || lower.endsWith('.gz')) {
    let decompressed: Buffer;
    try {
      decompressed = gunzipSync(data, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
    } catch {
      throw badRequest('Could not decompress gzip archive');
    }
    const innerName = lower.endsWith('.gz') ? filename.slice(0, -3) || 'backup' : filename;
    // Handle .zip.gz just in case.
    if (isZipBuffer(decompressed) || innerName.toLowerCase().endsWith('.zip')) {
      return readZip(decompressed, MAX_DECOMPRESSED_BYTES);
    }
    return [{ name: innerName, content: decompressed }];
  }

  if (isZipBuffer(data) || lower.endsWith('.zip')) {
    const entries = readZip(data, MAX_DECOMPRESSED_BYTES);
    if (entries.length === 0) throw badRequest('The ZIP archive does not contain any files');
    return entries;
  }

  return [{ name: filename || 'backup', content: data }];
}

/** Extracts SQL script text(s) from unpacked restore entries. */
export function extractSqlScripts(entries: ZipEntry[]): string[] {
  const sqlEntries = entries
    .filter((entry) => entry.name.toLowerCase().endsWith('.sql'))
    .sort((a, b) => a.name.localeCompare(b.name));

  if (sqlEntries.length > 0) {
    return sqlEntries.map((entry) => entry.content.toString('utf8'));
  }

  // If a single raw non-manifest file was uploaded (e.g. .txt or extensionless dump), treat it as SQL.
  const nonManifest = entries.filter((entry) => entry.name.toLowerCase() !== 'manifest.json');
  if (nonManifest.length === 1 && !nonManifest[0]!.name.toLowerCase().endsWith('.json')) {
    return [nonManifest[0]!.content.toString('utf8')];
  }

  throw badRequest('No .sql file found in the uploaded backup');
}
