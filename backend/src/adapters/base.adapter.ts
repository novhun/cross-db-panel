export const DB_TYPES = ['mysql', 'postgres', 'sqlite', 'mongodb', 'redis'] as const;
export type DbType = (typeof DB_TYPES)[number];

export const BACKUP_FORMATS = ['sql', 'json', 'zip', 'gz'] as const;
export type BackupFormat = (typeof BACKUP_FORMATS)[number];

export interface BackupOptions {
  database: string;
  includeSchema: boolean;
  includeData: boolean;
  dropExisting: boolean;
  objects?: string[];
}

export interface BackupEntry {
  name: string;
  content: Buffer;
}

export interface BackupPayload {
  kind: 'sql' | 'json';
  baseName: string;
  content: Buffer;
  zipEntries: BackupEntry[];
  stats: { objects: number; records: number };
}

export interface RestoreOptions {
  database: string;
  filename: string;
  data: Buffer;
  continueOnError: boolean;
  dropExisting: boolean;
}

export interface RestoreResult {
  restoredObjects: number;
  executedStatements: number;
  insertedRecords: number;
  warnings: string[];
  durationMs: number;
}

export interface ColumnDraft {
  name: string;
  type: string;
  nullable: boolean;
  primaryKey?: boolean;
  autoIncrement?: boolean;
  unique?: boolean;
  defaultValue?: string;
}

export interface CreateObjectInput {
  database: string;
  schema?: string;
  name: string;
  columns?: ColumnDraft[];
  redisType?: 'string' | 'hash' | 'list' | 'set' | 'zset';
  redisValue?: string;
}

export type AlterColumnAction =
  | { kind: 'add'; column: ColumnDraft }
  | { kind: 'rename'; from: string; to: string }
  | { kind: 'modify'; name: string; column: ColumnDraft }
  | { kind: 'drop'; name: string };

/** A connection profile with its secrets decrypted. Never sent to the client. */
export interface ConnectionConfig {
  id: string;
  name: string;
  type: DbType;
  host: string;
  port: number;
  username: string;
  password: string;
  /** Default database; Redis uses the numeric database index. */
  database: string;
  /** SQLite only. */
  filePath: string;
  /** Optional full connection string, used instead of host and port. */
  uri: string;
  /** MongoDB only. */
  authSource: string;
  ssl: boolean;
  sslVerify: boolean;
  readOnly: boolean;
}

/**
 * A JSON-safe cell. Integers beyond 2^53, decimals and dates travel as text so
 * nothing is rounded. Binary data travels as `{ $hex }`, and MongoDB values
 * that JSON cannot express travel as extended JSON, such as `{ $oid }`.
 */
export type Cell = null | string | number | boolean | Cell[] | { [key: string]: Cell };

export interface HexCell {
  [key: string]: Cell;
  $hex: string;
  size: number;
}

export interface ObjectRef {
  database: string;
  schema?: string | undefined;
  name: string;
}

export type ObjectKind = 'table' | 'view' | 'collection' | 'key';

export interface DbObject {
  schema?: string;
  name: string;
  kind: ObjectKind;
  /** Redis value type, for example. */
  detail?: string;
}

export interface ObjectList {
  objects: DbObject[];
  truncated: boolean;
}

export interface ColumnInfo {
  name: string;
  type: string;
  nullable: boolean;
  primaryKey: boolean;
  defaultValue: string | null;
  /** Computed by the database, so it cannot be written. */
  generated: boolean;
}

export interface IndexInfo {
  name: string;
  columns: string[];
  unique: boolean;
}

export interface ForeignKeyInfo {
  name: string;
  columns: string[];
  referencedTable: string;
  referencedColumns: string[];
}

export interface ObjectStructure {
  columns: ColumnInfo[];
  indexes: IndexInfo[];
  foreignKeys: ForeignKeyInfo[];
  ddl: string | null;
  properties: { label: string; value: string }[];
}

export const FILTER_OPERATORS = [
  'eq',
  'ne',
  'lt',
  'lte',
  'gt',
  'gte',
  'contains',
  'starts_with',
  'is_null',
  'not_null',
] as const;
export type FilterOperator = (typeof FILTER_OPERATORS)[number];

export interface Filter {
  column: string;
  operator: FilterOperator;
  value: string;
}

export interface BrowseOptions {
  offset: number;
  limit: number;
  sort: { column: string; direction: 'asc' | 'desc' } | null;
  filters: Filter[];
}

export interface BrowseResult {
  columns: ColumnInfo[];
  rows: Cell[][];
  /** Null when counting would take too long. */
  total: number | null;
  totalIsEstimate: boolean;
  /** False when rows cannot be identified or the object cannot be written. */
  editable: boolean;
  readOnlyReason: string | null;
  sortable: boolean;
}

export type RowValues = Record<string, Cell>;

export type RowChange =
  | { kind: 'insert'; values: RowValues }
  | { kind: 'update'; key: RowValues; values: RowValues }
  | { kind: 'delete'; key: RowValues };

export interface ExecuteOptions {
  database: string;
  maxRows: number;
  timeoutMs: number;
  /** Aborted on timeout, on cancel, and when the client disconnects. */
  signal: AbortSignal;
}

export interface ResultSet {
  columns: { name: string; type: string }[];
  rows: Cell[][];
  /** True when the statement had more rows than `maxRows`. */
  truncated: boolean;
  /** Set for statements that change data. */
  affectedRows: number | null;
  command: string;
}

export interface ExecuteResult {
  results: ResultSet[];
  /** The first failure. `results` holds what ran before it. */
  error: { message: string; code?: string } | null;
  notices: string[];
}

export interface TableColumns {
  schema?: string;
  table: string;
  columns: string[];
}

/**
 * What every database engine implements. The routes only know this interface,
 * so a new engine needs an adapter and an entry in the factory.
 */
export interface IDatabaseAdapter {
  readonly type: DbType;
  /** Connects if needed and returns the server version. */
  ping(): Promise<string>;
  listDatabases(): Promise<string[]>;
  listObjects(database: string, search: string): Promise<ObjectList>;
  /** Table and column names for editor autocomplete. */
  listColumns(database: string): Promise<TableColumns[]>;
  describe(ref: ObjectRef): Promise<ObjectStructure>;
  browse(ref: ObjectRef, options: BrowseOptions): Promise<BrowseResult>;
  /**
   * Applies every change or none, where the engine supports transactions.
   * Returns the number of rows written.
   */
  mutate(ref: ObjectRef, changes: RowChange[]): Promise<number>;
  /** Runs user-written text in its own session. */
  execute(text: string, options: ExecuteOptions): Promise<ExecuteResult>;
  /** Exports schema and/or data for a database. */
  backup(options: BackupOptions): Promise<BackupPayload>;
  /** Restores a backup file (.sql, .json, .zip, .gz) into a database. */
  restore(options: RestoreOptions): Promise<RestoreResult>;
  /** Creates a new database (PostgreSQL, MySQL, MongoDB). */
  createDatabase(name: string, initialCollection?: string): Promise<void>;
  /** Drops a database (PostgreSQL, MySQL, MongoDB). */
  dropDatabase(name: string): Promise<void>;
  /** Creates a table, collection, or Redis key. */
  createObject(input: CreateObjectInput): Promise<void>;
  /** Drops a table, view, collection, or Redis key. */
  dropObject(ref: ObjectRef, kind?: ObjectKind): Promise<void>;
  /** Adds, renames, alters, or drops a column/field. */
  alterColumn(ref: ObjectRef, action: AlterColumnAction): Promise<void>;
  close(): Promise<void>;
}

export const CONNECT_TIMEOUT_MS = 10_000;
/** Limit for the queries the explorer runs itself. */
export const INTERNAL_TIMEOUT_MS = 30_000;
/** Exact counts slower than this fall back to an estimate. */
export const COUNT_TIMEOUT_MS = 3_000;
