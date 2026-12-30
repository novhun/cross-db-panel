import mysql, { type FieldPacket, type ResultSetHeader } from 'mysql2';
import type { Connection, ConnectionOptions, Pool, RowDataPacket } from 'mysql2/promise';
import mysqlPromise from 'mysql2/promise';
import { toCell } from '../utils/cells.js';
import { extractSqlScripts, unpackRestoreFile } from '../utils/backup.js';
import { parseMysqlUri } from '../utils/connectionUri.js';
import { badRequest, conflict, describeError, notFound } from '../utils/errors.js';
import { buildChange, buildSelect, buildWhere, isIntegerText, type SqlDialect } from '../utils/sql.js';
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

const SYSTEM_DATABASES = new Set(['information_schema', 'mysql', 'performance_schema', 'sys']);
const IN_TRANSACTION = 1;
const QUERY_TIMEOUT_ERRORS = new Set(['ER_STATEMENT_TIMEOUT', 'ER_QUERY_TIMEOUT', 'ER_QUERY_INTERRUPTED']);

const typeNames = new Map(Object.entries(mysql.Types).map(([name, id]) => [Number(id), name.toLowerCase()]));

const dialect: SqlDialect = {
  quote: (identifier) => `\`${identifier.replace(/`/g, '``')}\``,
  placeholder: () => '?',
  asText: (column) => `CAST(${column} AS CHAR)`,
  like: 'LIKE',
  emptyInsert: '() VALUES ()',
  // MySQL compares an integer column with text as floating point, which would
  // confuse neighbouring values above 2^53.
  bind: (value, column) => (/int/i.test(column.type) && isIntegerText(value) ? BigInt(value) : value),
};

export class MysqlAdapter implements IDatabaseAdapter {
  readonly type = 'mysql' as const;
  private pool: Pool | null = null;
  private isMariaDb: boolean | null = null;

  constructor(private readonly config: ConnectionConfig) {}

  private connectionOptions(database: string): ConnectionOptions {
    const { host, port, username, password, ssl, sslVerify, uri } = this.config;
    if (uri) {
      const parsed = parseMysqlUri(uri);
      const targetDatabase = database || parsed.database;
      const tls = parsed.ssl ?? (ssl ? { rejectUnauthorized: sslVerify } : undefined);
      return {
        host: parsed.host,
        port: parsed.port,
        user: parsed.user || undefined,
        password: parsed.password || undefined,
        ...(targetDatabase && { database: targetDatabase }),
        ...(tls && { ssl: tls }),
        allowPublicKeyRetrieval:
          parsed.allowPublicKeyRetrieval ?? ['localhost', '127.0.0.1', '::1'].includes(parsed.host.toLowerCase()),
        connectTimeout: CONNECT_TIMEOUT_MS,
        charset: parsed.charset ?? 'utf8mb4',
        ...(parsed.timezone && { timezone: parsed.timezone }),
        dateStrings: true,
        jsonStrings: true,
        supportBigNumbers: true,
        bigNumberStrings: false,
      };
    }
    return {
      host,
      port,
      user: username,
      password,
      ...(database && { database }),
      ...(ssl && { ssl: { rejectUnauthorized: sslVerify } }),
      // MySQL 8 sends its public key before the password when there is no TLS.
      // Nobody can swap that key on this machine, but on a network they could,
      // so remote servers need TLS turned on.
      allowPublicKeyRetrieval: ['localhost', '127.0.0.1', '::1'].includes(host.toLowerCase()),
      connectTimeout: CONNECT_TIMEOUT_MS,
      charset: 'utf8mb4',
      dateStrings: true,
      jsonStrings: true,
      supportBigNumbers: true,
      bigNumberStrings: false,
    };
  }

  private getPool(): Pool {
    if (!this.pool) {
      this.pool = mysqlPromise.createPool({
        ...this.connectionOptions(this.config.database),
        connectionLimit: 4,
        idleTimeout: 60_000,
      });
    }
    return this.pool;
  }

  private async rows<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    const [rows] = await this.getPool().query<RowDataPacket[]>({ sql: await this.limitTime(sql, INTERNAL_TIMEOUT_MS), values: params });
    return rows as T[];
  }

  /** Adds a server-side time limit to a SELECT. MySQL and MariaDB spell it differently. */
  private async limitTime(sql: string, timeoutMs: number): Promise<string> {
    if (!/^SELECT\b/.test(sql)) return sql;
    return (await this.detectMariaDb())
      ? `SET STATEMENT max_statement_time=${timeoutMs / 1000} FOR ${sql}`
      : sql.replace(/^SELECT/, `SELECT /*+ MAX_EXECUTION_TIME(${timeoutMs}) */`);
  }

  private async detectMariaDb(): Promise<boolean> {
    if (this.isMariaDb === null) {
      const [rows] = await this.getPool().query<RowDataPacket[]>('SELECT VERSION() AS version');
      this.isMariaDb = /mariadb/i.test(String(rows[0]?.['version']));
    }
    return this.isMariaDb;
  }

  async ping(): Promise<string> {
    const [row] = await this.rows<{ version: string }>('SELECT VERSION() AS version');
    const version = row?.version ?? '';
    return (await this.detectMariaDb()) ? `MariaDB ${version.replace(/-MariaDB.*/i, '')}` : `MySQL ${version}`;
  }

  async listDatabases(): Promise<string[]> {
    const rows = await this.rows<{ name: string }>('SELECT schema_name AS name FROM information_schema.schemata ORDER BY schema_name');
    const names = rows.map((row) => row.name);
    return [...names.filter((name) => !SYSTEM_DATABASES.has(name)), ...names.filter((name) => SYSTEM_DATABASES.has(name))];
  }

  async listObjects(database: string, search: string): Promise<ObjectList> {
    const rows = await this.rows<{ name: string; type: string }>(
      `SELECT table_name AS name, table_type AS type FROM information_schema.tables
       WHERE table_schema = ? AND (? = '' OR LOCATE(LOWER(?), LOWER(table_name)) > 0) ORDER BY table_name`,
      [database, search, search],
    );
    return {
      objects: rows.map(({ name, type }) => ({ name, kind: type.includes('VIEW') ? 'view' : 'table' })),
      truncated: false,
    };
  }

  async listColumns(database: string): Promise<TableColumns[]> {
    const rows = await this.rows<{ table: string; name: string }>(
      `SELECT table_name AS \`table\`, column_name AS name FROM information_schema.columns
       WHERE table_schema = ? ORDER BY table_name, ordinal_position`,
      [database],
    );
    const tables = new Map<string, string[]>();
    for (const { table, name } of rows) tables.set(table, [...(tables.get(table) ?? []), name]);
    return [...tables].map(([table, columns]) => ({ table, columns }));
  }

  private tableName(ref: ObjectRef): string {
    return `${dialect.quote(ref.database)}.${dialect.quote(ref.name)}`;
  }

  private async columns(ref: ObjectRef): Promise<ColumnInfo[]> {
    const rows = await this.rows<{
      name: string;
      type: string;
      nullable: string;
      column_key: string;
      default_value: string | null;
      extra: string;
    }>(
      `SELECT column_name AS name, column_type AS type, is_nullable AS nullable,
              column_key AS column_key, column_default AS default_value, extra AS extra
       FROM information_schema.columns WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position`,
      [ref.database, ref.name],
    );
    if (rows.length === 0) throw notFound(`${this.tableName(ref)} does not exist`);
    return rows.map((row) => ({
      name: row.name,
      type: row.type,
      nullable: row.nullable === 'YES',
      primaryKey: row.column_key === 'PRI',
      defaultValue: /auto_increment/i.test(row.extra) ? 'auto_increment' : row.default_value,
      generated: /(VIRTUAL|STORED|PERSISTENT) GENERATED/i.test(row.extra),
    }));
  }

  private async isView(ref: ObjectRef): Promise<boolean> {
    const [row] = await this.rows<{ type: string }>(
      'SELECT table_type AS type FROM information_schema.tables WHERE table_schema = ? AND table_name = ?',
      [ref.database, ref.name],
    );
    return row?.type.includes('VIEW') ?? false;
  }

  async describe(ref: ObjectRef): Promise<ObjectStructure> {
    const columns = await this.columns(ref);
    const [indexRows, keyRows, tables, [created]] = await Promise.all([
      this.rows<{ name: string; column: string | null; non_unique: number }>(
        `SELECT index_name AS name, column_name AS \`column\`, non_unique AS non_unique
         FROM information_schema.statistics WHERE table_schema = ? AND table_name = ? ORDER BY index_name, seq_in_index`,
        [ref.database, ref.name],
      ),
      this.rows<{ name: string; column: string; target_schema: string; target: string; target_column: string }>(
        `SELECT constraint_name AS name, column_name AS \`column\`, referenced_table_schema AS target_schema,
                referenced_table_name AS target, referenced_column_name AS target_column
         FROM information_schema.key_column_usage
         WHERE table_schema = ? AND table_name = ? AND referenced_table_name IS NOT NULL
         ORDER BY constraint_name, ordinal_position`,
        [ref.database, ref.name],
      ),
      this.rows<{ engine: string | null; collation: string | null; bytes: number | null }>(
        `SELECT engine AS engine, table_collation AS collation, data_length + index_length AS bytes
         FROM information_schema.tables WHERE table_schema = ? AND table_name = ?`,
        [ref.database, ref.name],
      ),
      this.rows<Record<string, string>>(`SHOW CREATE TABLE ${this.tableName(ref)}`),
    ]);

    const indexes = new Map<string, { name: string; columns: string[]; unique: boolean }>();
    for (const row of indexRows) {
      const index = indexes.get(row.name) ?? { name: row.name, columns: [], unique: Number(row.non_unique) === 0 };
      index.columns.push(row.column ?? '(expression)');
      indexes.set(row.name, index);
    }
    const foreignKeys = new Map<string, ObjectStructure['foreignKeys'][number]>();
    for (const row of keyRows) {
      const target = row.target_schema === ref.database ? row.target : `${row.target_schema}.${row.target}`;
      const key = foreignKeys.get(row.name) ?? { name: row.name, columns: [], referencedTable: target, referencedColumns: [] };
      key.columns.push(row.column);
      key.referencedColumns.push(row.target_column);
      foreignKeys.set(row.name, key);
    }
    const table = tables[0];
    return {
      columns,
      indexes: [...indexes.values()],
      foreignKeys: [...foreignKeys.values()],
      ddl: created?.['Create Table'] ?? created?.['Create View'] ?? null,
      properties: [
        ...(table?.engine ? [{ label: 'Engine', value: table.engine }] : []),
        ...(table?.collation ? [{ label: 'Collation', value: table.collation }] : []),
        ...(table?.bytes != null ? [{ label: 'Size on disk', value: `${(Number(table.bytes) / 1024).toFixed(0)} KB` }] : []),
      ],
    };
  }

  async browse(ref: ObjectRef, options: BrowseOptions): Promise<BrowseResult> {
    const [columns, isView] = await Promise.all([this.columns(ref), this.isView(ref)]);
    const select = buildSelect(dialect, this.tableName(ref), columns, options);
    const sql = await this.limitTime(select.sql, INTERNAL_TIMEOUT_MS);
    const [[rows], count] = await Promise.all([
      this.getPool().query({ sql, values: select.params, rowsAsArray: true }),
      this.count(ref, columns, options),
    ]);
    const hasKey = columns.some((column) => column.primaryKey);
    return {
      columns,
      rows: (rows as unknown as unknown[][]).map((row) => row.map(toCell)),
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

  private async count(ref: ObjectRef, columns: ColumnInfo[], options: BrowseOptions) {
    const where = buildWhere(dialect, columns, options.filters);
    try {
      const sql = await this.limitTime(`SELECT COUNT(*) AS total FROM ${this.tableName(ref)}${where.sql}`, COUNT_TIMEOUT_MS);
      const [rows] = await this.getPool().query<RowDataPacket[]>(sql, where.params);
      return { total: Number(rows[0]?.['total']), totalIsEstimate: false };
    } catch (error) {
      if (!QUERY_TIMEOUT_ERRORS.has(describeError(error).code ?? '')) throw error;
      if (options.filters.length > 0) return { total: null, totalIsEstimate: false };
      const [row] = await this.rows<{ estimate: number | null }>(
        'SELECT table_rows AS estimate FROM information_schema.tables WHERE table_schema = ? AND table_name = ?',
        [ref.database, ref.name],
      );
      return row?.estimate == null ? { total: null, totalIsEstimate: false } : { total: Number(row.estimate), totalIsEstimate: true };
    }
  }

  async mutate(ref: ObjectRef, changes: RowChange[]): Promise<number> {
    const columns = await this.columns(ref);
    const statements = changes.map((change) => buildChange(dialect, this.tableName(ref), columns, change));
    const connection = await this.getPool().getConnection();
    try {
      await connection.beginTransaction();
      for (const [index, statement] of statements.entries()) {
        // mysql2 reports matched rows, so saving an unchanged value still counts as one.
        const [result] = await connection.query<ResultSetHeader>(statement.sql, statement.params);
        if (changes[index]?.kind !== 'insert' && result.affectedRows !== 1) {
          throw conflict('A row was changed or deleted by someone else. Nothing was saved; refresh and try again.');
        }
      }
      await connection.commit();
      connection.release();
      return statements.length;
    } catch (error) {
      await connection.rollback().then(
        () => connection.release(),
        () => connection.destroy(),
      );
      throw error;
    }
  }

  async execute(text: string, options: ExecuteOptions): Promise<ExecuteResult> {
    const results: ResultSet[] = [];
    const notices: string[] = [];
    let connection: Connection | undefined;
    let killRequested: Promise<unknown> = Promise.resolve();
    let forceClose: NodeJS.Timeout | undefined;
    const kill = () => {
      const id = connection?.threadId;
      if (id) killRequested = this.getPool().query(`KILL QUERY ${Number(id)}`).catch(() => {});
      // If the server does not react, drop the connection.
      forceClose = setTimeout(() => connection?.destroy(), 3000);
    };
    try {
      const mariaDb = await this.detectMariaDb();
      // The server splits the script itself, so procedures and triggers work.
      connection = await mysqlPromise.createConnection({
        ...this.connectionOptions(options.database || this.config.database),
        multipleStatements: true,
      });
      connection.on('error', () => {});
      options.signal.throwIfAborted();
      options.signal.addEventListener('abort', kill, { once: true });

      await connection.query(`SET SESSION sql_select_limit = ${options.maxRows + 1}`);
      await connection.query(
        mariaDb
          ? `SET SESSION max_statement_time = ${options.timeoutMs / 1000}`
          : `SET SESSION max_execution_time = ${options.timeoutMs}`,
      );
      if (this.config.readOnly) await connection.query('SET SESSION TRANSACTION READ ONLY');
      await this.streamScript(connection, text, options.maxRows, results);

      const [status] = await connection.query<ResultSetHeader>('DO 0');
      if (status.serverStatus & IN_TRANSACTION) {
        await connection.query('ROLLBACK');
        notices.push('The transaction was still open at the end of the run, so it was rolled back.');
      }
      return { results, error: null, notices };
    } catch (error) {
      return { results, error: describeError(error), notices };
    } finally {
      options.signal.removeEventListener('abort', kill);
      await killRequested;
      clearTimeout(forceClose);
      connection?.destroy();
    }
  }

  /** Collects each result set as it arrives and drops rows past the limit. */
  private streamScript(connection: Connection, sql: string, maxRows: number, results: ResultSet[]): Promise<void> {
    return new Promise((resolve, reject) => {
      const core = (connection as unknown as { connection: mysql.Connection }).connection;
      let current: ResultSet | undefined;
      core
        .query({ sql, rowsAsArray: true })
        .on('fields', (fields: FieldPacket[] | undefined) => {
          if (!fields) return;
          current = {
            columns: fields.map((field) => ({
              name: field.name,
              type: typeNames.get(field.columnType ?? field.type ?? -1) ?? 'unknown',
            })),
            rows: [],
            truncated: false,
            affectedRows: null,
            command: 'SELECT',
          };
          results.push(current);
        })
        .on('result', (row: unknown) => {
          if (Array.isArray(row)) {
            if (!current) return;
            if (current.rows.length < maxRows) current.rows.push(row.map(toCell));
            else current.truncated = true;
          } else {
            const header = row as ResultSetHeader;
            results.push({ columns: [], rows: [], truncated: false, affectedRows: header.affectedRows, command: 'OK' });
          }
        })
        .on('error', reject)
        .on('end', () => resolve());
    });
  }

  async backup(options: BackupOptions): Promise<BackupPayload> {
    if (!options.includeSchema && !options.includeData) {
      throw badRequest('Select at least schema or data to export');
    }
    const database =
      options.database || this.config.database || (this.config.uri ? parseMysqlUri(this.config.uri).database : '');
    if (!database) throw badRequest('Select a database to back up');

    const objects = await this.rows<{ name: string; type: string }>(
      `SELECT table_name AS name, table_type AS type
       FROM information_schema.tables WHERE table_schema = ? ORDER BY table_name`,
      [database],
    );
    const selected = options.objects && options.objects.length > 0 ? new Set(options.objects) : null;
    const filtered = objects.filter((item) => !selected || selected.has(item.name));
    const tables = filtered.filter((item) => !item.type.includes('VIEW'));
    const views = filtered.filter((item) => item.type.includes('VIEW'));

    const chunks: string[] = [
      sqlBackupHeader('mysql', database),
      'SET NAMES utf8mb4;',
      'SET FOREIGN_KEY_CHECKS = 0;',
      "SET SQL_MODE = 'NO_AUTO_VALUE_ON_ZERO';",
      '',
    ];
    let totalRecords = 0;

    if (options.dropExisting) {
      for (const view of views) chunks.push(`DROP VIEW IF EXISTS ${quoteIdent(view.name, 'mysql')};`);
      for (const table of [...tables].reverse()) chunks.push(`DROP TABLE IF EXISTS ${quoteIdent(table.name, 'mysql')};`);
      chunks.push('');
    }

    if (options.includeSchema) {
      for (const table of tables) {
        const [created] = await this.rows<Record<string, string>>(`SHOW CREATE TABLE ${this.tableName({ database, name: table.name })}`);
        const ddl = created?.['Create Table'];
        if (ddl) chunks.push(`${ddl.replace(/;$/, '')};`, '');
      }
    }

    if (options.includeData && tables.length > 0) {
      const connection = await mysqlPromise.createConnection(this.connectionOptions(database));
      try {
        for (const table of tables) {
          const cols = (await this.columns({ database, name: table.name })).filter((col) => !col.generated);
          if (cols.length === 0) continue;
          const colNames = cols.map((col) => col.name);
          const colExpr = colNames.map((name) => quoteIdent(name, 'mysql')).join(', ');
          const quotedTable = quoteIdent(table.name, 'mysql');
          let offset = 0;
          const pageSize = 500;
          while (true) {
            const [rows] = await connection.query<RowDataPacket[]>({
              sql: `SELECT ${colExpr} FROM ${this.tableName({ database, name: table.name })} LIMIT ${pageSize} OFFSET ${offset}`,
              rowsAsArray: true,
            });
            if (rows.length === 0) break;
            totalRecords += rows.length;
            const converted = (rows as unknown as unknown[][]).map((row) => row.map(toCell));
            chunks.push(...buildInsertStatements(quotedTable, colNames, converted, 'mysql'));
            if (rows.length < pageSize) break;
            offset += pageSize;
          }
          chunks.push('');
        }
      } finally {
        connection.destroy();
      }
    }

    if (options.includeSchema) {
      for (const view of views) {
        const [created] = await this.rows<Record<string, string>>(`SHOW CREATE VIEW ${this.tableName({ database, name: view.name })}`);
        const ddl = created?.['Create View'];
        if (ddl) chunks.push(`${ddl.replace(/;$/, '')};`, '');
      }
      const tableSet = new Set(tables.map((t) => t.name));
      const triggers = await this.rows<{
        name: string;
        timing: string;
        event: string;
        table: string;
        body: string;
      }>(
        `SELECT trigger_name AS name, action_timing AS timing, event_manipulation AS event,
                event_object_table AS \`table\`, action_statement AS body
         FROM information_schema.triggers WHERE trigger_schema = ? ORDER BY trigger_name`,
        [database],
      );
      for (const trigger of triggers) {
        if (!tableSet.has(trigger.table)) continue;
        if (options.dropExisting) chunks.push(`DROP TRIGGER IF EXISTS ${quoteIdent(trigger.name, 'mysql')};`);
        chunks.push(
          'DELIMITER ;;',
          `CREATE TRIGGER ${quoteIdent(trigger.name, 'mysql')} ${trigger.timing} ${trigger.event} ON ${quoteIdent(trigger.table, 'mysql')} FOR EACH ROW ${trigger.body};;`,
          'DELIMITER ;',
          '',
        );
      }
    }

    chunks.push('SET FOREIGN_KEY_CHECKS = 1;', '');
    const content = Buffer.from(chunks.join('\n'), 'utf8');
    const manifest = Buffer.from(
      JSON.stringify(
        {
          format: 'crossdata-backup',
          version: 1,
          engine: 'mysql',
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
    const database =
      options.database || this.config.database || (this.config.uri ? parseMysqlUri(this.config.uri).database : '');
    const entries = unpackRestoreFile(options.filename, options.data);
    const scripts = extractSqlScripts(entries);
    const connection = await mysqlPromise.createConnection(this.connectionOptions(database));
    const warnings: string[] = [];
    let executedStatements = 0;
    let insertedRecords = 0;
    let restoredObjects = 0;

    try {
      for (const script of scripts) {
        for (const statement of splitSql(script, 'mysql')) {
          try {
            const [result] = await connection.query<ResultSetHeader>(statement);
            executedStatements++;
            if (/^INSERT\b/i.test(statement) && typeof result?.affectedRows === 'number') {
              insertedRecords += result.affectedRows;
            }
            if (/^CREATE\s+(?:OR\s+REPLACE\s+)?(?:TABLE|VIEW)\b/i.test(statement)) restoredObjects++;
          } catch (error) {
            if (!options.continueOnError) throw error;
            if (warnings.length < 100) warnings.push(describeError(error).message);
          }
        }
      }
    } finally {
      connection.destroy();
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
    await this.getPool().query(`CREATE DATABASE ${quoteIdent(name, 'mysql')} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  }

  async dropDatabase(name: string): Promise<void> {
    await this.getPool().query(`DROP DATABASE ${quoteIdent(name, 'mysql')}`);
  }

  async createObject(input: CreateObjectInput): Promise<void> {
    const database = input.database || this.config.database;
    if (!database) throw badRequest('Select a database');
    const tableExpr = this.tableName({ database, name: input.name });
    const sql = buildCreateTableFromDraft(tableExpr, input.columns ?? [], 'mysql');
    await this.getPool().query(sql);
  }

  async dropObject(ref: ObjectRef, kind?: ObjectKind): Promise<void> {
    const kw = kind === 'view' ? 'VIEW' : 'TABLE';
    await this.getPool().query(`DROP ${kw} IF EXISTS ${this.tableName(ref)}`);
  }

  async alterColumn(ref: ObjectRef, action: AlterColumnAction): Promise<void> {
    const table = this.tableName(ref);
    switch (action.kind) {
      case 'add': {
        const def = formatColumnDraft(action.column, 'mysql');
        await this.getPool().query(`ALTER TABLE ${table} ADD COLUMN ${def}`);
        return;
      }
      case 'rename': {
        await this.getPool().query(
          `ALTER TABLE ${table} RENAME COLUMN ${quoteIdent(action.from, 'mysql')} TO ${quoteIdent(action.to, 'mysql')}`,
        );
        return;
      }
      case 'drop': {
        await this.getPool().query(`ALTER TABLE ${table} DROP COLUMN ${quoteIdent(action.name, 'mysql')}`);
        return;
      }
      case 'modify': {
        const def = formatColumnDraft(action.column, 'mysql');
        await this.getPool().query(`ALTER TABLE ${table} CHANGE COLUMN ${quoteIdent(action.name, 'mysql')} ${def}`);
        return;
      }
    }
  }

  async close(): Promise<void> {
    const pool = this.pool;
    this.pool = null;
    await pool?.end();
  }
}
