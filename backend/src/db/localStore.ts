import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import type { ConnectionConfig } from '../adapters/base.adapter.js';
import { decrypt, encrypt } from '../utils/crypto.js';
import { AppError, notFound } from '../utils/errors.js';

/** Fields stored encrypted and never returned by the API. */
export const SECRET_FIELDS = ['password', 'uri'] as const;
type SecretField = (typeof SECRET_FIELDS)[number];

export type ConnectionInput = Omit<ConnectionConfig, 'id'>;
/** On update, a missing secret keeps the saved one. */
export type ConnectionUpdate = Omit<ConnectionInput, SecretField> & Partial<Pick<ConnectionInput, SecretField>>;
export type PublicConnection = Omit<ConnectionConfig, SecretField> & { hasPassword: boolean; hasUri: boolean };

interface Row {
  id: string;
  name: string;
  type: ConnectionConfig['type'];
  settings: string;
  secrets: string;
}

export class LocalStore {
  private readonly db: Database.Database;

  constructor(
    dataDir: string,
    private readonly key: Buffer,
  ) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const file = path.join(dataDir, 'cross-db.sqlite');
    this.db = new Database(file);
    chmodSync(file, 0o600);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS connections (
        id         TEXT PRIMARY KEY,
        name       TEXT NOT NULL,
        type       TEXT NOT NULL,
        settings   TEXT NOT NULL,
        secrets    TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
  }

  list(): PublicConnection[] {
    const rows = this.db.prepare('SELECT * FROM connections ORDER BY name COLLATE NOCASE').all() as Row[];
    return rows.map((row) => this.toPublic(row));
  }

  getPublic(id: string): PublicConnection {
    return this.toPublic(this.row(id));
  }

  /** The full profile, for opening a connection. */
  getWithSecrets(id: string): ConnectionConfig {
    const row = this.row(id);
    return { ...this.fromSettings(row), ...this.secrets(row) };
  }

  create(input: ConnectionInput): PublicConnection {
    const id = randomUUID();
    this.db
      .prepare('INSERT INTO connections (id, name, type, settings, secrets) VALUES (@id, @name, @type, @settings, @secrets)')
      .run(this.toRow(id, input));
    return this.getPublic(id);
  }

  update(id: string, input: ConnectionUpdate): PublicConnection {
    const merged = this.mergeSecrets(id, input);
    this.db
      .prepare(
        `UPDATE connections SET name = @name, type = @type, settings = @settings, secrets = @secrets,
         updated_at = datetime('now') WHERE id = @id`,
      )
      .run(this.toRow(id, merged));
    return this.getPublic(id);
  }

  mergeSecrets(id: string, input: ConnectionUpdate): ConnectionInput {
    const row = this.row(id);
    // Skip decryption when both are replaced, so a lost key can be recovered from.
    const saved = input.password !== undefined && input.uri !== undefined ? { password: '', uri: '' } : this.secrets(row);
    return { ...input, password: input.password ?? saved.password, uri: input.uri ?? saved.uri };
  }

  delete(id: string): void {
    const { changes } = this.db.prepare('DELETE FROM connections WHERE id = ?').run(id);
    if (changes === 0) throw notFound('Connection not found');
  }

  close(): void {
    this.db.close();
  }

  private row(id: string): Row {
    const row = this.db.prepare('SELECT * FROM connections WHERE id = ?').get(id) as Row | undefined;
    if (!row) throw notFound('Connection not found');
    return row;
  }

  private toRow(id: string, input: ConnectionInput): Row {
    const { name, type, password, uri, ...settings } = input;
    const secrets = Object.fromEntries(
      Object.entries({ password, uri }).map(([field, value]) => [
        field,
        value ? encrypt(value, this.key, `${id}:${field}`) : null,
      ]),
    );
    return { id, name, type, settings: JSON.stringify(settings), secrets: JSON.stringify(secrets) };
  }

  private fromSettings(row: Row): Omit<ConnectionConfig, SecretField> {
    const settings = JSON.parse(row.settings) as Omit<ConnectionConfig, SecretField | 'id' | 'name' | 'type'>;
    return { ...settings, id: row.id, name: row.name, type: row.type };
  }

  private secrets(row: Row): Record<SecretField, string> {
    const stored = JSON.parse(row.secrets) as Record<SecretField, string | null>;
    const read = (field: SecretField) => {
      const value = stored[field];
      if (!value) return '';
      try {
        return decrypt(value, this.key, `${row.id}:${field}`);
      } catch {
        throw new AppError(
          409,
          'SECRET_UNREADABLE',
          'The saved password cannot be decrypted with the current encryption key. Edit the connection and enter it again.',
        );
      }
    };
    return { password: read('password'), uri: read('uri') };
  }

  private toPublic(row: Row): PublicConnection {
    const stored = JSON.parse(row.secrets) as Record<SecretField, string | null>;
    return { ...this.fromSettings(row), hasPassword: Boolean(stored.password), hasUri: Boolean(stored.uri) };
  }
}
