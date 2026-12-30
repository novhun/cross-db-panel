import pg from 'pg';
import Cursor from 'pg-cursor';
import { hexCell, toCell } from '../utils/cells.js';
import { extractSqlScripts, unpackRestoreFile } from '../utils/backup.js';
import { uriDatabase, withPostgresUriDatabase } from '../utils/connectionUri.js';
import { badRequest, conflict, describeError, notFound } from '../utils/errors.js';
import { buildChange, buildSelect, buildWhere, type SqlDialect } from '../utils/sql.js';
import { buildCreateTableFromDraft, buildInsertStatements, formatColumnDraft, quoteIdent, sqlBackupHeader } from '../utils/sqlDump.js';
import { splitSql } from '../utils/splitSql.js';
import {
  CONNECT_TIMEOUT_MS,
  COUNT_TIMEOUT_MS,
  INTERNAL_TIMEOUT_MS,
  type AlterColumnAction,
  type BackupOptions,
  type BackupPayload,
  type BrowseOptions,
  type BrowseResult,
  type ColumnInfo,
  type ConnectionConfig,
  type CreateObjectInput,
  type ExecuteOptions,
  type ExecuteResult,
  type IDatabaseAdapter,
  type ObjectKind,
  type ObjectList,
  type ObjectRef,
  type ObjectStructure,
  type RestoreOptions,
  type RestoreResult,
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
    this.defaultDatabase = config.database || (config.uri ? uriDatabase(config.uri) : '') || 'postgres';
  }

  private clientConfig(database: string): pg.ClientConfig {
    const { host, port, username, password, ssl, sslVerify, uri } = this.config;
    const targetDatabase = database || this.defaultDatabase;
    if (uri) {
      const hasSslInUri = /[?&](?:ssl|sslmode|sslcert|sslrootcert)=/i.test(uri);
      return {
        connectionString: withPostgresUriDatabase(uri, targetDatabase),
        ...(ssl && !hasSslInUri && { ssl: { rejectUnauthorized: sslVerify } }),
        connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
        application_name: 'cross-db',
        types: typeParsers,
      };
    }
    return {
      host,
      port,
      user: username || undefined,
      password,
      database: targetDatabase,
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

  async backup(options: BackupOptions): Promise<BackupPayload> {
    if (!options.includeSchema && !options.includeData) {
      throw badRequest('Select at least schema or data to export');
    }
    const database = options.database || this.defaultDatabase;
    const relations = await this.rows<{ oid: number; schema: string; name: string; relkind: string }>(
      database,
      `SELECT c.oid::int AS oid, n.nspname AS schema, c.relname AS name, c.relkind::text AS relkind
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('r', 'p', 'v', 'm')
         AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
       ORDER BY n.nspname, c.relname`,
    );

    const selected = options.objects && options.objects.length > 0 ? new Set(options.objects) : null;
    const matchSelected = (rel: { schema: string; name: string }) =>
      !selected || selected.has(`${rel.schema}.${rel.name}`) || (rel.schema === 'public' && selected.has(rel.name));

    const tables = relations.filter((rel) => (rel.relkind === 'r' || rel.relkind === 'p') && matchSelected(rel));
    const views = relations.filter((rel) => (rel.relkind === 'v' || rel.relkind === 'm') && matchSelected(rel));
    const schemas = [...new Set([...tables, ...views].map((rel) => rel.schema))].filter((s) => s !== 'public');

    const chunks: string[] = [sqlBackupHeader('postgres', database), 'SET standard_conforming_strings = on;', ''];
    let totalRecords = 0;

    if (options.includeSchema && schemas.length > 0) {
      for (const schema of schemas) chunks.push(`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(schema, 'postgres')};`);
      chunks.push('');
    }

    if (options.dropExisting) {
      for (const view of views) {
        const kw = view.relkind === 'm' ? 'MATERIALIZED VIEW' : 'VIEW';
        chunks.push(`DROP ${kw} IF EXISTS ${quoteIdent(view.schema, 'postgres')}.${quoteIdent(view.name, 'postgres')} CASCADE;`);
      }
      for (const table of [...tables].reverse()) {
        chunks.push(`DROP TABLE IF EXISTS ${quoteIdent(table.schema, 'postgres')}.${quoteIdent(table.name, 'postgres')} CASCADE;`);
      }
      chunks.push('');
    }

    const fkStatements: string[] = [];
    const indexStatements: string[] = [];
    const sequenceSyncs: string[] = [];

    if (options.includeSchema) {
      // Emit sequences in active schemas so nextval(...) defaults resolve cleanly.
      const seqSchemas = [...new Set(tables.map((t) => t.schema))];
      if (seqSchemas.length > 0) {
        const sequences = await this.rows<{ schema: string; name: string }>(
          database,
          `SELECT n.nspname AS schema, c.relname AS name
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE c.relkind = 'S' AND n.nspname = ANY($1)
           ORDER BY n.nspname, c.relname`,
          [seqSchemas],
        );
        for (const seq of sequences) {
          chunks.push(`CREATE SEQUENCE IF NOT EXISTS ${quoteIdent(seq.schema, 'postgres')}.${quoteIdent(seq.name, 'postgres')};`);
        }
        if (sequences.length > 0) chunks.push('');
      }
    }

    const tableMeta = new Map<
      number,
      {
        cols: { name: string; generated: boolean; identity: string; defaultExpr: string | null }[];
      }
    >();

    for (const table of tables) {
      const fqName = `${quoteIdent(table.schema, 'postgres')}.${quoteIdent(table.name, 'postgres')}`;
      const cols = await this.rows<{
        name: string;
        type: string;
        notnull: boolean;
        identity: string;
        generated: string;
        default_expr: string | null;
      }>(
        database,
        `SELECT a.attname AS name,
                format_type(a.atttypid, a.atttypmod) AS type,
                a.attnotnull AS notnull,
                a.attidentity::text AS identity,
                a.attgenerated::text AS generated,
                pg_get_expr(d.adbin, d.adrelid) AS default_expr
         FROM pg_attribute a
         LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
         WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped
         ORDER BY a.attnum`,
        [table.oid],
      );
      tableMeta.set(table.oid, {
        cols: cols.map((col) => ({
          name: col.name,
          generated: col.generated !== '',
          identity: col.identity,
          defaultExpr: col.default_expr,
        })),
      });

      if (options.includeSchema) {
        const constraints = await this.rows<{ name: string; contype: string; def: string }>(
          database,
          `SELECT conname AS name, contype::text AS contype, pg_get_constraintdef(oid, true) AS def
           FROM pg_constraint WHERE conrelid = $1 ORDER BY contype, conname`,
          [table.oid],
        );
        const colDefs = cols.map((col) => {
          let line = `  ${quoteIdent(col.name, 'postgres')} ${col.type}`;
          if (col.identity === 'a') line += ' GENERATED ALWAYS AS IDENTITY';
          else if (col.identity === 'd') line += ' GENERATED BY DEFAULT AS IDENTITY';
          else if (col.generated === 's' && col.default_expr) line += ` GENERATED ALWAYS AS (${col.default_expr}) STORED`;
          else if (col.default_expr) line += ` DEFAULT ${col.default_expr}`;
          if (col.notnull && col.identity === '') line += ' NOT NULL';
          return line;
        });
        for (const constraint of constraints) {
          if (constraint.contype === 'f') {
            fkStatements.push(`ALTER TABLE ${fqName} ADD CONSTRAINT ${quoteIdent(constraint.name, 'postgres')} ${constraint.def};`);
          } else {
            colDefs.push(`  CONSTRAINT ${quoteIdent(constraint.name, 'postgres')} ${constraint.def}`);
          }
        }
        chunks.push(`CREATE TABLE ${fqName} (\n${colDefs.join(',\n')}\n);`, '');

        const indexes = await this.rows<{ def: string }>(
          database,
          `SELECT pg_get_indexdef(i.indexrelid) AS def
           FROM pg_index i
           LEFT JOIN pg_constraint con ON con.conindid = i.indexrelid
           WHERE i.indrelid = $1 AND con.oid IS NULL
           ORDER BY i.indexrelid`,
          [table.oid],
        );
        for (const index of indexes) indexStatements.push(`${index.def};`);
      }

      if (options.includeData) {
        for (const col of cols) {
          if (col.identity !== '' || (col.default_expr && /nextval\(/i.test(col.default_expr))) {
            const relLiteral = `${table.schema}.${table.name}`.replace(/'/g, "''");
            const colLiteral = col.name.replace(/'/g, "''");
            const colIdent = quoteIdent(col.name, 'postgres');
            sequenceSyncs.push(
              `SELECT setval(pg_get_serial_sequence('${relLiteral}', '${colLiteral}'), COALESCE(MAX(${colIdent}), 1), MAX(${colIdent}) IS NOT NULL) FROM ${fqName};`,
            );
          }
        }
      }
    }

    if (options.includeData && tables.length > 0) {
      const client = new Client(this.clientConfig(database));
      await client.connect();
      try {
        for (const table of tables) {
          const meta = tableMeta.get(table.oid);
          const writable = (meta?.cols ?? []).filter((col) => !col.generated);
          if (writable.length === 0) continue;
          const fqName = `${quoteIdent(table.schema, 'postgres')}.${quoteIdent(table.name, 'postgres')}`;
          const colNames = writable.map((col) => col.name);
          const colExpr = colNames.map((name) => quoteIdent(name, 'postgres')).join(', ');
          const hasAlwaysIdentity = writable.some((col) => col.identity === 'a');
          const cursor = client.query(new Cursor(`SELECT ${colExpr} FROM ${fqName}`, [], { rowMode: 'array', types: typeParsers } as never));
          try {
            while (true) {
              const rows = await new Promise<unknown[][]>((resolve, reject) =>
                cursor.read(500, (error, batch) => (error ? reject(error) : resolve(batch as unknown[][]))),
              );
              if (rows.length === 0) break;
              totalRecords += rows.length;
              const converted = rows.map((row) => row.map(cellFromDriver));
              chunks.push(...buildInsertStatements(fqName, colNames, converted, 'postgres', { overridingSystem: hasAlwaysIdentity }));
            }
          } finally {
            await new Promise<void>((resolve) => cursor.close(() => resolve()));
          }
          chunks.push('');
        }
      } finally {
        await client.end().catch(() => {});
      }
      if (sequenceSyncs.length > 0) chunks.push(...sequenceSyncs, '');
    }

    if (options.includeSchema) {
      if (fkStatements.length > 0) chunks.push(...fkStatements, '');
      if (indexStatements.length > 0) chunks.push(...indexStatements, '');
      for (const view of views) {
        const [row] = await this.rows<{ def: string }>(database, 'SELECT pg_get_viewdef($1, true) AS def', [view.oid]);
        if (!row?.def) continue;
        const fqName = `${quoteIdent(view.schema, 'postgres')}.${quoteIdent(view.name, 'postgres')}`;
        const def = row.def.trim().replace(/;$/, '');
        if (view.relkind === 'm') {
          chunks.push(`CREATE MATERIALIZED VIEW ${fqName} AS\n${def};`, '');
        } else {
          chunks.push(`CREATE OR REPLACE VIEW ${fqName} AS\n${def};`, '');
        }
      }
    }

    const content = Buffer.from(chunks.join('\n'), 'utf8');
    const manifest = Buffer.from(
      JSON.stringify(
        {
          format: 'crossdata-backup',
          version: 1,
          engine: 'postgres',
          database,
          createdAt: new Date().toISOString(),
          objects: tables.length + views.length,
          records: totalRecords,
          files: [`${database}.sql`],
        },
        null,
        2,
      ),
      'utf8',
    );
    return {
      kind: 'sql',
      baseName: database,
      content,
      zipEntries: [
        { name: 'manifest.json', content: manifest },
        { name: `${database}.sql`, content },
      ],
      stats: { objects: tables.length + views.length, records: totalRecords },
    };
  }

  async restore(options: RestoreOptions): Promise<RestoreResult> {
    if (this.config.readOnly) throw badRequest('Cannot restore into a read-only connection');
    const started = Date.now();
    const database = options.database || this.defaultDatabase;
    const entries = unpackRestoreFile(options.filename, options.data);
    const scripts = extractSqlScripts(entries);
    const client = new Client(this.clientConfig(database));
    const warnings: string[] = [];
    let executedStatements = 0;
    let insertedRecords = 0;
    let restoredObjects = 0;

    await client.connect();
    try {
      for (const script of scripts) {
        for (const statement of splitSql(script, 'postgres')) {
          try {
            const result = await client.query(statement);
            executedStatements++;
            if (result.command === 'INSERT' && result.rowCount) insertedRecords += result.rowCount;
            if (/^CREATE\s+(?:OR\s+REPLACE\s+)?(?:TABLE|VIEW|MATERIALIZED\s+VIEW)\b/i.test(statement)) restoredObjects++;
          } catch (error) {
            if (!options.continueOnError) throw error;
            if (warnings.length < 100) warnings.push(describeError(error).message);
            if (client.getTransactionStatus() === 'E') {
              await client.query('ROLLBACK').catch(() => {});
            }
          }
        }
      }
      if (client.getTransactionStatus() !== 'I') {
        await client.query('COMMIT').catch(async () => {
          await client.query('ROLLBACK').catch(() => {});
        });
      }
    } catch (error) {
      if (client.getTransactionStatus() !== 'I') await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      await client.end().catch(() => {});
    }

    return {
      restoredObjects,
      executedStatements,
      insertedRecords,
      warnings,
      durationMs: Date.now() - started,
    };
  }

  async createDatabase(name: string): Promise<void> {
    await this.pool('').query(`CREATE DATABASE ${quoteIdent(name, 'postgres')}`);
  }

  async dropDatabase(name: string): Promise<void> {
    const existing = this.pools.get(name);
    if (existing) {
      this.pools.delete(name);
      await existing.end().catch(() => {});
    }
    await this.pool('').query(`DROP DATABASE ${quoteIdent(name, 'postgres')}`);
  }

  async createObject(input: CreateObjectInput): Promise<void> {
    const schema = input.schema?.trim() || 'public';
    if (schema !== 'public') {
      await this.pool(input.database).query(`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(schema, 'postgres')}`);
    }
    const tableExpr = `${quoteIdent(schema, 'postgres')}.${quoteIdent(input.name, 'postgres')}`;
    const sql = buildCreateTableFromDraft(tableExpr, input.columns ?? [], 'postgres');
    await this.pool(input.database).query(sql);
  }

  async dropObject(ref: ObjectRef, kind?: ObjectKind): Promise<void> {
    const kw = kind === 'view' ? 'VIEW' : 'TABLE';
    await this.pool(ref.database).query(`DROP ${kw} IF EXISTS ${this.tableName(ref)}`);
  }

  async alterColumn(ref: ObjectRef, action: AlterColumnAction): Promise<void> {
    const table = this.tableName(ref);
    const pool = this.pool(ref.database);
    switch (action.kind) {
      case 'add': {
        const def = formatColumnDraft(action.column, 'postgres');
        await pool.query(`ALTER TABLE ${table} ADD COLUMN ${def}`);
        return;
      }
      case 'rename': {
        await pool.query(
          `ALTER TABLE ${table} RENAME COLUMN ${quoteIdent(action.from, 'postgres')} TO ${quoteIdent(action.to, 'postgres')}`,
        );
        return;
      }
      case 'drop': {
        await pool.query(`ALTER TABLE ${table} DROP COLUMN ${quoteIdent(action.name, 'postgres')}`);
        return;
      }
      case 'modify': {
        let colName = action.name;
        const nextName = action.column.name.trim();
        if (nextName && nextName !== colName) {
          await pool.query(
            `ALTER TABLE ${table} RENAME COLUMN ${quoteIdent(colName, 'postgres')} TO ${quoteIdent(nextName, 'postgres')}`,
          );
          colName = nextName;
        }
        const ident = quoteIdent(colName, 'postgres');
        const type = action.column.type.trim();
        const clauses: string[] = [];
        if (type) clauses.push(`ALTER COLUMN ${ident} TYPE ${type} USING ${ident}::${type}`);
        clauses.push(`ALTER COLUMN ${ident} ${action.column.nullable ? 'DROP NOT NULL' : 'SET NOT NULL'}`);
        const def = action.column.defaultValue?.trim();
        clauses.push(def ? `ALTER COLUMN ${ident} SET DEFAULT ${def}` : `ALTER COLUMN ${ident} DROP DEFAULT`);
        await pool.query(`ALTER TABLE ${table} ${clauses.join(', ')}`);
        return;
      }
    }
  }

  async close(): Promise<void> {
    const pools = [...this.pools.values()];
    this.pools.clear();
    await Promise.all(pools.map((pool) => pool.end()));
  }
}
