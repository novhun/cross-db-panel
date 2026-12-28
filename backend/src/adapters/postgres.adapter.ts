import pg from 'pg';
import Cursor from 'pg-cursor';
import { hexCell, toCell } from '../utils/cells.js';
import { conflict, describeError, notFound } from '../utils/errors.js';
import { buildChange, buildSelect, buildWhere, type SqlDialect } from '../utils/sql.js';
import { splitSql } from '../utils/splitSql.js';
import {
  CONNECT_TIMEOUT_MS,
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

const { Client, Pool, types } = pg;

const typeNames = new Map(Object.entries(types.builtins).map(([name, oid]) => [Number(oid), name.toLowerCase()]));

/** Keeps the server's own text for every type JavaScript would round or reformat. */
const typeParsers = {
  getTypeParser(oid: number) {
    switch (oid) {
      case types.builtins.BOOL:
        return (text: string) => text === 't';
      case types.builtins.INT8:
        return (text: string) => toCell(BigInt(text));
      case types.builtins.INT2:
      case types.builtins.INT4:
      case types.builtins.OID:
      case types.builtins.FLOAT4:
      case types.builtins.FLOAT8:
        return Number;
      case types.builtins.BYTEA:
        return (text: string) => hexCell(Buffer.from(text.slice(2), 'hex'));
      default:
        return (text: string) => text;
    }
  },
} as unknown as pg.CustomTypesConfig;

const cellFromDriver = (value: unknown) =>
  typeof value === 'object' && value !== null ? (value as ReturnType<typeof hexCell>) : toCell(value);

const dialect: SqlDialect = {
  quote: (identifier) => `"${identifier.replace(/"/g, '""')}"`,
  placeholder: (index) => `$${index}`,
  asText: (column) => `${column}::text`,
  like: 'ILIKE',
  emptyInsert: 'DEFAULT VALUES',
};

export class PostgresAdapter implements IDatabaseAdapter {
  readonly type = 'postgres' as const;
  private readonly pools = new Map<string, pg.Pool>();
  private readonly defaultDatabase: string;

  constructor(private readonly config: ConnectionConfig) {
    this.defaultDatabase = config.database || 'postgres';
  }

  private clientConfig(database: string): pg.ClientConfig {
    const { host, port, username, password, ssl, sslVerify } = this.config;
    return {
      host,
      port,
      user: username || undefined,
      password,
      database: database || this.defaultDatabase,
      ssl: ssl ? { rejectUnauthorized: sslVerify } : false,
      connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
      application_name: 'cross-db',
      types: typeParsers,
    };
  }

  private pool(database: string): pg.Pool {
    const name = database || this.defaultDatabase;
    let pool = this.pools.get(name);
    if (!pool) {
      pool = new Pool({
        ...this.clientConfig(name),
        max: 4,
        idleTimeoutMillis: 60_000,
        statement_timeout: INTERNAL_TIMEOUT_MS,
      });
      // An idle connection that drops is replaced on next use.
      pool.on('error', () => {});
      this.pools.set(name, pool);
    }
    return pool;
  }

  private async rows<T>(database: string, sql: string, params: unknown[] = []): Promise<T[]> {
    const result = await this.pool(database).query(sql, params);
    return result.rows as T[];
  }

  async ping(): Promise<string> {
    const [row] = await this.rows<{ server_version: string }>('', 'SHOW server_version');
    return `PostgreSQL ${row?.server_version}`;
  }

  async listDatabases(): Promise<string[]> {
    const rows = await this.rows<{ datname: string }>(
      '',
      `SELECT datname FROM pg_database
       WHERE datallowconn AND NOT datistemplate AND has_database_privilege(datname, 'CONNECT')
       ORDER BY datname`,
    );
    return rows.map((row) => row.datname);
  }

  async listObjects(database: string, search: string): Promise<ObjectList> {
    const rows = await this.rows<{ schema: string; name: string; relkind: string }>(
      database,
      `SELECT n.nspname AS schema, c.relname AS name, c.relkind::text AS relkind
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
         AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
         AND ($1 = '' OR strpos(lower(c.relname), lower($1)) > 0)
       ORDER BY n.nspname, c.relname`,
      [search],
    );
    return {
      objects: rows.map(({ schema, name, relkind }) => ({
        schema,
        name,
        kind: relkind === 'v' || relkind === 'm' ? 'view' : 'table',
      })),
      truncated: false,
    };
  }

  async listColumns(database: string): Promise<TableColumns[]> {
    return this.rows<TableColumns>(
      database,
      `SELECT n.nspname AS schema, c.relname AS table, json_agg(a.attname ORDER BY a.attnum)::text AS columns
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
       WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
         AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
       GROUP BY n.nspname, c.relname
       ORDER BY n.nspname, c.relname`,
    ).then((rows) => rows.map((row) => ({ ...row, columns: JSON.parse(row.columns as unknown as string) as string[] })));
  }

  private tableName(ref: ObjectRef): string {
    return `${dialect.quote(ref.schema ?? 'public')}.${dialect.quote(ref.name)}`;
  }

  private async columns(ref: ObjectRef): Promise<ColumnInfo[]> {
    const rows = await this.rows<{
      name: string;
      type: string;
      nullable: boolean;
      primary_key: boolean;
      default_value: string | null;
      generated: boolean;
    }>(
      ref.database,
      `SELECT a.attname AS name,
              format_type(a.atttypid, a.atttypmod) AS type,
              NOT a.attnotnull AS nullable,
              COALESCE(a.attnum = ANY (i.indkey), false) AS primary_key,
              CASE WHEN a.attidentity <> '' THEN 'identity' ELSE pg_get_expr(d.adbin, d.adrelid) END AS default_value,
              (a.attgenerated <> '' OR a.attidentity = 'a') AS generated
       FROM pg_attribute a
       LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
       LEFT JOIN pg_index i ON i.indrelid = a.attrelid AND i.indisprimary
       WHERE a.attrelid = to_regclass($1) AND a.attnum > 0 AND NOT a.attisdropped
       ORDER BY a.attnum`,
      [this.tableName(ref)],
    );
    if (rows.length === 0) throw notFound(`${this.tableName(ref)} does not exist or has no columns`);
    return rows.map((row) => ({
      name: row.name,
      type: row.type,
      nullable: row.nullable,
      primaryKey: row.primary_key,
      defaultValue: row.default_value,
      generated: row.generated,
    }));
  }

  async describe(ref: ObjectRef): Promise<ObjectStructure> {
    const table = this.tableName(ref);
    const [columns, indexes, foreignKeys, details] = await Promise.all([
      this.columns(ref),
      this.rows<{ name: string; columns: string; unique: boolean }>(
        ref.database,
        `SELECT c.relname AS name, i.indisunique AS unique,
                (SELECT json_agg(pg_get_indexdef(i.indexrelid, k, true) ORDER BY k)
                 FROM generate_series(1, i.indnkeyatts) AS k)::text AS columns
         FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
         WHERE i.indrelid = to_regclass($1) ORDER BY c.relname`,
        [table],
      ),
      this.rows<{ name: string; columns: string; target: string; target_columns: string }>(
        ref.database,
        `SELECT k.conname AS name, k.confrelid::regclass::text AS target,
                (SELECT json_agg(a.attname ORDER BY u.ord) FROM unnest(k.conkey) WITH ORDINALITY u(num, ord)
                 JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = u.num)::text AS columns,
                (SELECT json_agg(a.attname ORDER BY u.ord) FROM unnest(k.confkey) WITH ORDINALITY u(num, ord)
                 JOIN pg_attribute a ON a.attrelid = k.confrelid AND a.attnum = u.num)::text AS target_columns
         FROM pg_constraint k WHERE k.contype = 'f' AND k.conrelid = to_regclass($1) ORDER BY k.conname`,
        [table],
      ),
      this.rows<{ size: string; definition: string | null }>(
        ref.database,
        `SELECT pg_size_pretty(pg_total_relation_size(oid)) AS size,
                CASE WHEN relkind IN ('v', 'm') THEN pg_get_viewdef(oid, true) END AS definition
         FROM pg_class WHERE oid = to_regclass($1)`,
        [table],
      ),
    ]);
    return {
      columns,
      indexes: indexes.map((index) => ({ ...index, columns: JSON.parse(index.columns) as string[] })),
      foreignKeys: foreignKeys.map((key) => ({
        name: key.name,
        columns: JSON.parse(key.columns) as string[],
        referencedTable: key.target,
        referencedColumns: JSON.parse(key.target_columns) as string[],
      })),
      ddl: details[0]?.definition ?? null,
      properties: details[0] ? [{ label: 'Size on disk', value: details[0].size }] : [],
    };
  }

  async browse(ref: ObjectRef, options: BrowseOptions): Promise<BrowseResult> {
    const table = this.tableName(ref);
    const columns = await this.columns(ref);
    const [kind] = await this.rows<{ relkind: string; estimate: number }>(
      ref.database,
      'SELECT relkind::text AS relkind, reltuples::float8 AS estimate FROM pg_class WHERE oid = to_regclass($1)',
      [table],
    );
    const select = buildSelect(dialect, table, columns, options);
    const [data, count] = await Promise.all([
      this.pool(ref.database).query({ text: select.sql, values: select.params, rowMode: 'array' }),
      this.count(ref, columns, options, kind?.estimate ?? -1),
    ]);
    const isView = kind?.relkind === 'v' || kind?.relkind === 'm';
    const hasKey = columns.some((column) => column.primaryKey);
    return {
      columns,
      rows: (data.rows as unknown[][]).map((row) => row.map(cellFromDriver)),
      ...count,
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

  private async count(ref: ObjectRef, columns: ColumnInfo[], options: BrowseOptions, estimate: number) {
    const where = buildWhere(dialect, columns, options.filters);
    const client = await this.pool(ref.database).connect();
    try {
      await client.query(`BEGIN READ ONLY; SET LOCAL statement_timeout = ${COUNT_TIMEOUT_MS}`);
      const result = await client.query(`SELECT count(*)::float8 AS total FROM ${this.tableName(ref)}${where.sql}`, where.params);
      return { total: (result.rows[0] as { total: number }).total, totalIsEstimate: false };
    } catch (error) {
      if (describeError(error).code !== '57014') throw error;
      const usable = options.filters.length === 0 && estimate >= 0;
      return { total: usable ? Math.round(estimate) : null, totalIsEstimate: usable };
    } finally {
      await client.query('ROLLBACK').then(
        () => client.release(),
        (error: Error) => client.release(error),
      );
    }
  }

  async mutate(ref: ObjectRef, changes: RowChange[]): Promise<number> {
    const columns = await this.columns(ref);
    const statements = changes.map((change) => buildChange(dialect, this.tableName(ref), columns, change));
    const client = await this.pool(ref.database).connect();
    let failure: Error | undefined;
    try {
      await client.query('BEGIN');
      for (const [index, statement] of statements.entries()) {
        const result = await client.query(statement.sql, statement.params);
        if (changes[index]?.kind !== 'insert' && result.rowCount !== 1) {
          throw conflict('A row was changed or deleted by someone else. Nothing was saved; refresh and try again.');
        }
      }
      await client.query('COMMIT');
      return statements.length;
    } catch (error) {
      await client.query('ROLLBACK').catch((rollbackError: Error) => {
        failure = rollbackError;
      });
      throw error;
    } finally {
      client.release(failure);
    }
  }

  async execute(text: string, options: ExecuteOptions): Promise<ExecuteResult> {
    const client = new Client({ ...this.clientConfig(options.database), statement_timeout: options.timeoutMs });
    const results: ResultSet[] = [];
    const notices: string[] = [];
    client.on('notice', (notice) => {
      if (notices.length < 100) notices.push(`${notice.severity ?? 'NOTICE'}: ${notice.message}`);
    });
    // The failure itself is reported by the statement that was running.
    client.on('error', () => {});

    let cancelRequested: Promise<unknown> = Promise.resolve();
    let forceClose: NodeJS.Timeout | undefined;
    const cancel = () => {
      const pid = (client as unknown as { processID: number | null }).processID;
      if (pid !== null) {
        cancelRequested = this.rows(options.database, 'SELECT pg_cancel_backend($1)', [pid]).catch(() => {});
      }
      // If the server does not react, drop the connection.
      forceClose = setTimeout(() => (client as unknown as { connection: { stream: { destroy(): void } } }).connection.stream.destroy(), 3000);
    };

    try {
      await client.connect();
      options.signal.throwIfAborted();
      options.signal.addEventListener('abort', cancel, { once: true });
      if (this.config.readOnly) await client.query('SET default_transaction_read_only = on');
      for (const statement of splitSql(text, 'postgres')) {
        options.signal.throwIfAborted();
        results.push(await this.runStatement(client, statement, options.maxRows));
      }
      if (client.getTransactionStatus() !== 'I') {
        await client.query('ROLLBACK');
        notices.push('The transaction was still open at the end of the run, so it was rolled back.');
      }
      return { results, error: null, notices };
    } catch (error) {
      if (client.getTransactionStatus() === 'T' || client.getTransactionStatus() === 'E') {
        notices.push('The open transaction was rolled back.');
      }
      return { results, error: describeError(error), notices };
    } finally {
      options.signal.removeEventListener('abort', cancel);
      await cancelRequested;
      clearTimeout(forceClose);
      void client.end().catch(() => {});
    }
  }

  /** Reads through a cursor, so a huge result is never loaded in full. */
  private runStatement(client: pg.Client, sql: string, maxRows: number): Promise<ResultSet> {
    return new Promise((resolve, reject) => {
      const cursor = client.query(new Cursor(sql, [], { rowMode: 'array', types: typeParsers } as never));
      cursor.read(maxRows + 1, (error, rows: unknown[][], result) => {
        if (error) return reject(error);
        const fields = result?.fields ?? [];
        const command = result?.command ?? 'SELECT';
        cursor.close((closeError) => {
          if (closeError) return reject(closeError);
          resolve({
            columns: fields.map((field) => ({
              name: field.name,
              type: typeNames.get(field.dataTypeID) ?? `oid ${field.dataTypeID}`,
            })),
            rows: rows.slice(0, maxRows).map((row) => row.map(cellFromDriver)),
            truncated: rows.length > maxRows,
            affectedRows: ['INSERT', 'UPDATE', 'DELETE', 'MERGE'].includes(command) ? (result?.rowCount ?? null) : null,
            command,
          });
        });
      });
    });
  }

  async close(): Promise<void> {
    const pools = [...this.pools.values()];
    this.pools.clear();
    await Promise.all(pools.map((pool) => pool.end()));
  }
}
