export type DbType = 'mysql' | 'postgres' | 'sqlite' | 'mongodb' | 'redis';

export type Cell = null | string | number | boolean | Cell[] | { [key: string]: Cell };

export interface Connection {
  id: string;
  name: string;
  type: DbType;
  host: string;
  port: number;
  username: string;
  database: string;
  filePath: string;
  authSource: string;
  ssl: boolean;
  sslVerify: boolean;
  readOnly: boolean;
  hasPassword: boolean;
  hasUri: boolean;
}

export type ConnectionInput = Omit<Connection, 'id' | 'hasPassword' | 'hasUri'> & { password?: string; uri?: string };

export interface ObjectRef {
  database: string;
  schema?: string;
  name: string;
}

export interface DbObject {
  schema?: string;
  name: string;
  kind: 'table' | 'view' | 'collection' | 'key';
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
  generated: boolean;
}

export interface ObjectStructure {
  columns: ColumnInfo[];
  indexes: { name: string; columns: string[]; unique: boolean }[];
  foreignKeys: { name: string; columns: string[]; referencedTable: string; referencedColumns: string[] }[];
  ddl: string | null;
  properties: { label: string; value: string }[];
}

export type FilterOperator =
  | 'eq'
  | 'ne'
  | 'lt'
  | 'lte'
  | 'gt'
  | 'gte'
  | 'contains'
  | 'starts_with'
  | 'is_null'
  | 'not_null';

export interface Filter {
  column: string;
  operator: FilterOperator;
  value: string;
}

export interface Sort {
  column: string;
  direction: 'asc' | 'desc';
}

export interface BrowseResult {
  columns: ColumnInfo[];
  rows: Cell[][];
  total: number | null;
  totalIsEstimate: boolean;
  editable: boolean;
  readOnlyReason: string | null;
  sortable: boolean;
}

export type RowValues = Record<string, Cell>;

export type RowChange =
  | { kind: 'insert'; values: RowValues }
  | { kind: 'update'; key: RowValues; values: RowValues }
  | { kind: 'delete'; key: RowValues };

export interface ResultSet {
  columns: { name: string; type: string }[];
  rows: Cell[][];
  truncated: boolean;
  affectedRows: number | null;
  command: string;
}

export interface QueryResponse {
  results: ResultSet[];
  error: { message: string; code?: string } | null;
  notices: string[];
  durationMs: number;
}

export interface TableColumns {
  schema?: string;
  table: string;
  columns: string[];
}

export type BackupFormat = 'sql' | 'json' | 'zip' | 'gz';

export interface BackupRequest {
  database: string;
  format: BackupFormat;
  includeSchema: boolean;
  includeData: boolean;
  dropExisting: boolean;
  objects?: string[];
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

export interface ConvertRequest {
  database: string;
  targetType: DbType;
  targetDatabase?: string;
  format: BackupFormat;
  includeSchema: boolean;
  includeData: boolean;
  dropExisting: boolean;
  objects?: string[];
}

export interface LiveTransferRequest {
  sourceConnectionId: string;
  sourceDatabase: string;
  targetConnectionId: string;
  targetDatabase: string;
  includeSchema: boolean;
  includeData: boolean;
  dropExisting: boolean;
  continueOnError: boolean;
  objects?: string[];
}

export interface TransferResult {
  sourceType: DbType;
  targetType: DbType;
  tables: { name: string; records: number }[];
  restoredObjects: number;
  executedStatements: number;
  insertedRecords: number;
  warnings: string[];
  durationMs: number;
}
