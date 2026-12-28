import { fork, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { toCell } from '../utils/cells.js';
import { badRequest, conflict, describeError, notFound } from '../utils/errors.js';
import { buildChange, buildSelect, buildWhere, isIntegerText, type SqlDialect } from '../utils/sql.js';
import { splitSql } from '../utils/splitSql.js';
import {
  COUNT_TIMEOUT_MS,
  INTERNAL_TIMEOUT_MS,
  type BrowseOptions,
  type BrowseResult,
  type ColumnInfo,
  type ConnectionConfig,
  type ExecuteOptions,
  type ExecuteResult,
  type IDatabaseAdapter,
  type ObjectList,
  type ObjectRef,
  type ObjectStructure,
  type ResultSet,
  type RowChange,
  type TableColumns,
} from './base.adapter.js';
import type { SqliteQueryResult, SqliteRequest, SqliteResponse } from './sqlite.process.js';

const dialect: SqlDialect = {
  quote: (identifier) => `"${identifier.replace(/"/g, '""')}"`,
  placeholder: () => '?',
  asText: (column) => `CAST(${column} AS TEXT)`,
  like: 'LIKE',
  emptyInsert: 'DEFAULT VALUES',
  bind(value, column) {
    // better-sqlite3 cannot bind booleans, and binds plain numbers as floats.
    if (typeof value === 'boolean') return value ? 1n : 0n;
    if (typeof value === 'number' && Number.isInteger(value)) return BigInt(value);
    if (isIntegerText(value) && /int/i.test(column.type)) {
      const integer = BigInt(value);
      if (BigInt.asIntN(64, integer) === integer) return integer;
    }
    return value;
  },
};

type Unsent<T> = T extends unknown ? Omit<T, 'id'> : never;

/** One child process holding one open database. */
class SqliteSession {
  private readonly child: ChildProcess;
  private readonly pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  private nextId = 1;
  private failure: Error | null = null;

  constructor(file: string, readOnly: boolean) {
    const self = fileURLToPath(import.meta.url);
    const extension = path.extname(self);
    this.child = fork(path.join(path.dirname(self), `sqlite.process${extension}`), [file, readOnly ? 'readonly' : 'readwrite'], {
      serialization: 'advanced',
      execArgv: extension === '.ts' ? ['--import', 'tsx'] : [],
      // The child never needs the encryption key.
      env: { PATH: process.env['PATH'] },
    });
    this.child.on('message', (response: SqliteResponse) => {
      const request = this.pending.get(response.id);
      this.pending.delete(response.id);
      if (response.ok) request?.resolve(response.value);
      else request?.reject(Object.assign(new Error(response.message), { code: response.code }));
    });
    this.child.on('error', (error) => this.fail(error));
    this.child.on('exit', () => this.fail(new Error('The SQLite process stopped')));
  }

  get alive(): boolean {
    return this.failure === null;
  }

  private fail(error: Error): void {
    this.failure ??= error;
    for (const request of this.pending.values()) request.reject(this.failure);
    this.pending.clear();
  }

  request(message: Unsent<SqliteRequest>): Promise<unknown> {
    if (this.failure) return Promise.reject(this.failure);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.send({ ...message, id }, (error) => {
        if (error) this.fail(error);
      });
    });
  }

  query(sql: string, params: unknown[] = [], maxRows = Number.MAX_SAFE_INTEGER): Promise<SqliteQueryResult> {
    return this.request({ kind: 'query', sql, params, maxRows }) as Promise<SqliteQueryResult>;
  }

  kill(reason: Error): void {
    this.fail(reason);
    this.child.kill('SIGKILL');
  }

  end(): void {
    this.fail(new Error('The SQLite session was closed'));
    if (this.child.connected) this.child.disconnect();
  }
}

export class SqliteAdapter implements IDatabaseAdapter {
  readonly type = 'sqlite' as const;
  private session: SqliteSession | null = null;

  constructor(private readonly config: ConnectionConfig) {}

  private open(): SqliteSession {
    const { filePath, readOnly } = this.config;
    if (!path.isAbsolute(filePath)) throw badRequest('The SQLite file needs an absolute path');
    if (!existsSync(filePath)) throw notFound(`${filePath} does not exist`);
    return new SqliteSession(filePath, readOnly);
  }

  private explorer(): SqliteSession {
    if (!this.session?.alive) this.session = this.open();
    return this.session;
  }

  /** Runs an explorer request, killing the process if it takes too long. */
  private async withTimeout<T>(session: SqliteSession, run: Promise<T>, timeoutMs: number): Promise<T> {
    const timer = setTimeout(
      () => session.kill(Object.assign(new Error(`Timed out after ${timeoutMs / 1000} s`), { code: 'TIMEOUT' })),
      timeoutMs,
    );
    try {
      return await run;
    } finally {
      clearTimeout(timer);
    }
  }

  private async rows<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    const session = this.explorer();
    const result = await this.withTimeout(session, session.query(sql, params), INTERNAL_TIMEOUT_MS);
    return result.rows.map((row) => Object.fromEntries(result.columns.map(({ name }, i) => [name, toCell(row[i])])) as T);
  }

  async ping(): Promise<string> {
    // Reading the schema fails if the file is not a database.
    await this.rows('SELECT count(*) AS n FROM sqlite_master');
    const [row] = await this.rows<{ version: string }>('SELECT sqlite_version() AS version');
    return `SQLite ${row?.version}`;
  }

  async listDatabases(): Promise<string[]> {
    return ['main'];
  }

  async listObjects(_database: string, search: string): Promise<ObjectList> {
    const rows = await this.rows<{ name: string; type: 'table' | 'view' }>(
      `SELECT name, type FROM sqlite_master
       WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite!_%' ESCAPE '!'
         AND (? = '' OR instr(lower(name), lower(?)) > 0)
       ORDER BY name`,
      [search, search],
    );
    return { objects: rows.map(({ name, type }) => ({ name, kind: type })), truncated: false };
  }

  async listColumns(): Promise<TableColumns[]> {
    const rows = await this.rows<{ table: string; columns: string }>(
      `SELECT m.name AS "table", json_group_array(p.name) AS columns
       FROM sqlite_master m JOIN pragma_table_info(m.name) p
       WHERE m.type IN ('table', 'view') AND m.name NOT LIKE 'sqlite!_%' ESCAPE '!'
       GROUP BY m.name ORDER BY m.name`,
    );
    return rows.map((row) => ({ table: row.table, columns: JSON.parse(row.columns) as string[] }));
  }

  private async columns(ref: ObjectRef): Promise<ColumnInfo[]> {
    const rows = await this.rows<{ name: string; type: string; notnull: number; dflt_value: string | null; pk: number; hidden: number }>(
      'SELECT * FROM pragma_table_xinfo(?) WHERE hidden <> 1 ORDER BY cid',
      [ref.name],
    );
    if (rows.length === 0) throw notFound(`${ref.name} does not exist`);
    return rows.map((row) => ({
      name: row.name,
      type: row.type.toLowerCase(),
      nullable: row.notnull === 0 && row.pk === 0,
      primaryKey: row.pk > 0,
      defaultValue: row.dflt_value,
      generated: row.hidden > 1,
    }));
  }

  async describe(ref: ObjectRef): Promise<ObjectStructure> {
    const [columns, indexes, keys, master] = await Promise.all([
      this.columns(ref),
      this.rows<{ name: string; unique: number; columns: string }>(
        `SELECT l.name, l."unique", (SELECT json_group_array(coalesce(i.name, '(expression)')) FROM pragma_index_info(l.name) i) AS columns
         FROM pragma_index_list(?) l ORDER BY l.name`,
        [ref.name],
      ),
      this.rows<{ id: number; table: string; from: string; to: string | null }>(
        'SELECT id, "table", "from", "to" FROM pragma_foreign_key_list(?) ORDER BY id, seq',
        [ref.name],
      ),
      this.rows<{ sql: string | null }>('SELECT sql FROM sqlite_master WHERE name = ? AND type IN (\'table\', \'view\')', [ref.name]),
    ]);
    const foreignKeys = new Map<number, ObjectStructure['foreignKeys'][number]>();
    for (const row of keys) {
      const key = foreignKeys.get(row.id) ?? { name: `fk_${row.id}`, columns: [], referencedTable: row.table, referencedColumns: [] };
      key.columns.push(row.from);
      key.referencedColumns.push(row.to ?? 'primary key');
      foreignKeys.set(row.id, key);
    }
    return {
      columns,
      indexes: indexes.map((index) => ({
        name: index.name,
        unique: index.unique === 1,
        columns: JSON.parse(index.columns) as string[],
      })),
      foreignKeys: [...foreignKeys.values()],
      ddl: master[0]?.sql ?? null,
      properties: [],
    };
  }

  async browse(ref: ObjectRef, options: BrowseOptions): Promise<BrowseResult> {
    const columns = await this.columns(ref);
    const [object] = await this.rows<{ type: string }>('SELECT type FROM sqlite_master WHERE name = ?', [ref.name]);
    const table = dialect.quote(ref.name);
    const select = buildSelect(dialect, table, columns, options);
    const session = this.explorer();
    const data = await this.withTimeout(session, session.query(select.sql, select.params), INTERNAL_TIMEOUT_MS);
    const isView = object?.type === 'view';
    const hasKey = columns.some((column) => column.primaryKey);
    return {
      columns,
      rows: data.rows.map((row) => row.map(toCell)),
      total: await this.count(table, columns, options),
      totalIsEstimate: false,
      editable: hasKey && !isView && !this.config.readOnly,
      readOnlyReason: this.config.readOnly
        ? 'This connection is read-only'
        : isView
          ? 'Views cannot be edited here'
          : hasKey
            ? null
            : 'This table has no primary key',
      sortable: true,
    };
  }

  private async count(table: string, columns: ColumnInfo[], options: BrowseOptions): Promise<number | null> {
    const where = buildWhere(dialect, columns, options.filters);
    // Its own session, so stopping a slow count does not disturb other requests.
    const session = this.open();
    try {
      const result = await this.withTimeout(session, session.query(`SELECT count(*) FROM ${table}${where.sql}`, where.params), COUNT_TIMEOUT_MS);
      return Number(result.rows[0]?.[0]);
    } catch (error) {
      if (describeError(error).code === 'TIMEOUT') return null;
      throw error;
    } finally {
      session.end();
    }
  }

  async mutate(ref: ObjectRef, changes: RowChange[]): Promise<number> {
    const columns = await this.columns(ref);
    const statements = changes.map((change) => ({
      ...buildChange(dialect, dialect.quote(ref.name), columns, change),
      expectOneRow: change.kind !== 'insert',
    }));
    const session = this.explorer();
    try {
      return (await this.withTimeout(session, session.request({ kind: 'transaction', statements }), INTERNAL_TIMEOUT_MS)) as number;
    } catch (error) {
      if (describeError(error).code === 'ROW_CONFLICT') {
        throw conflict('A row was changed or deleted by someone else. Nothing was saved; refresh and try again.');
      }
      throw error;
    }
  }

  async execute(text: string, options: ExecuteOptions): Promise<ExecuteResult> {
    const session = this.open();
    const results: ResultSet[] = [];
    const notices: string[] = [];
    const stop = () => session.kill(new Error('Interrupted'));
    options.signal.addEventListener('abort', stop, { once: true });
    let inTransaction = false;
    try {
      options.signal.throwIfAborted();
      for (const sql of splitSql(text, 'sqlite')) {
        const result = await session.query(sql, [], options.maxRows);
        inTransaction = result.inTransaction;
        results.push({
          columns: result.columns,
          rows: result.rows.map((row) => row.map(toCell)),
          truncated: result.truncated,
          affectedRows: result.affectedRows,
          command: result.columns.length > 0 ? 'SELECT' : 'OK',
        });
      }
      if (inTransaction) {
        await session.query('ROLLBACK');
        notices.push('The transaction was still open at the end of the run, so it was rolled back.');
      }
      return { results, error: null, notices };
    } catch (error) {
      if (inTransaction) notices.push('The open transaction was rolled back.');
      return { results, error: describeError(error), notices };
    } finally {
      options.signal.removeEventListener('abort', stop);
      session.end();
    }
  }

  async close(): Promise<void> {
    this.session?.end();
    this.session = null;
  }
}
