/**
 * Runs in a child process. SQLite calls are synchronous and cannot be
 * interrupted from JavaScript, so this keeps them off the API's event loop and
 * lets the adapter stop a runaway query by killing the process. SQLite rolls
 * back an interrupted write the next time the file is opened.
 */
import Database from 'better-sqlite3';

export type SqliteRequest =
  | { id: number; kind: 'query'; sql: string; params: unknown[]; maxRows: number }
  | { id: number; kind: 'transaction'; statements: { sql: string; params: unknown[]; expectOneRow: boolean }[] };

export interface SqliteQueryResult {
  columns: { name: string; type: string }[];
  rows: unknown[][];
  truncated: boolean;
  affectedRows: number | null;
  inTransaction: boolean;
}

export type SqliteResponse =
  | { id: number; ok: true; value: unknown }
  | { id: number; ok: false; message: string; code?: string };

const [file, mode] = process.argv.slice(2);
let db: Database.Database | undefined;

function open(): Database.Database {
  if (!db) {
    db = new Database(file, { readonly: mode === 'readonly', fileMustExist: true, timeout: 5000 });
    db.defaultSafeIntegers(true);
    if (mode !== 'readonly') db.pragma('foreign_keys = ON');
  }
  return db;
}

function query(sql: string, params: unknown[], maxRows: number): SqliteQueryResult {
  const database = open();
  const statement = database.prepare(sql);
  if (!statement.reader) {
    const { changes } = statement.run(...params);
    const writes = /^\s*(insert|update|delete|replace|with)\b/i.test(sql.replace(/^(\s*(--[^\n]*(\n|$)|\/\*[\s\S]*?\*\/))+/, ''));
    return { columns: [], rows: [], truncated: false, affectedRows: writes ? changes : null, inTransaction: database.inTransaction };
  }
  const columns = statement.columns().map((column) => ({ name: column.name, type: (column.type ?? '').toLowerCase() }));
  const rows: unknown[][] = [];
  let truncated = false;
  // A statement that writes and returns rows must run to the end.
  const mustFinish = !statement.readonly;
  for (const row of statement.raw(true).iterate(...params) as Iterable<unknown[]>) {
    if (rows.length < maxRows) {
      rows.push(row);
    } else {
      truncated = true;
      if (!mustFinish) break;
    }
  }
  return { columns, rows, truncated, affectedRows: null, inTransaction: database.inTransaction };
}

function transaction(statements: Extract<SqliteRequest, { kind: 'transaction' }>['statements']): number {
  const database = open();
  return database.transaction(() => {
    for (const { sql, params, expectOneRow } of statements) {
      const { changes } = database.prepare(sql).run(...params);
      if (expectOneRow && changes !== 1) throw Object.assign(new Error('Row not found'), { code: 'ROW_CONFLICT' });
    }
    return statements.length;
  })();
}

process.on('message', (request: SqliteRequest) => {
  let response: SqliteResponse;
  try {
    const value =
      request.kind === 'query'
        ? query(request.sql, request.params, request.maxRows)
        : transaction(request.statements);
    response = { id: request.id, ok: true, value };
  } catch (error) {
    const { message, code } = error as Error & { code?: string };
    response = { id: request.id, ok: false, message, ...(code && { code }) };
  }
  process.send?.(response);
});

process.on('disconnect', () => process.exit(0));
