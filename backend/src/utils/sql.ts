import type {
  BrowseOptions,
  Cell,
  ColumnInfo,
  FilterOperator,
  RowChange,
  RowValues,
} from '../adapters/base.adapter.js';
import { fromCell } from './cells.js';
import { badRequest } from './errors.js';

export type SqlParam = ReturnType<typeof fromCell> | bigint;

/** The parts of SQL that differ between engines. */
export interface SqlDialect {
  quote(identifier: string): string;
  /** `index` starts at 1. */
  placeholder(index: number): string;
  /** Expression that compares a column as text. */
  asText(column: string): string;
  like: string;
  emptyInsert: string;
  /** Adjusts a value for the column it is compared with or written to. */
  bind?(value: ReturnType<typeof fromCell>, column: ColumnInfo): SqlParam;
}

export interface SqlStatement {
  sql: string;
  params: SqlParam[];
}

const COMPARISONS: Partial<Record<FilterOperator, string>> = {
  eq: '=',
  ne: '<>',
  lt: '<',
  lte: '<=',
  gt: '>',
  gte: '>=',
};

const escapeLike = (text: string) => text.replace(/[!%_]/g, '!$&');

class Builder {
  readonly params: SqlParam[] = [];

  constructor(
    readonly dialect: SqlDialect,
    private readonly columns: ColumnInfo[],
  ) {}

  /** Only names the database itself reported ever reach the SQL text. */
  column(name: string): ColumnInfo {
    const column = this.columns.find((candidate) => candidate.name === name);
    if (!column) throw badRequest(`Unknown column "${name}"`);
    return column;
  }

  param(value: SqlParam): string {
    this.params.push(value);
    return this.dialect.placeholder(this.params.length);
  }

  bind(value: Cell, column: ColumnInfo): string {
    const raw = fromCell(value);
    return this.param(this.dialect.bind ? this.dialect.bind(raw, column) : raw);
  }
}

export function buildWhere(
  dialect: SqlDialect,
  columns: ColumnInfo[],
  filters: BrowseOptions['filters'],
): SqlStatement {
  const builder = new Builder(dialect, columns);
  const terms = filters.map(({ column: name, operator, value }) => {
    const column = builder.column(name);
    const quoted = dialect.quote(name);
    switch (operator) {
      case 'is_null':
        return `${quoted} IS NULL`;
      case 'not_null':
        return `${quoted} IS NOT NULL`;
      case 'contains':
      case 'starts_with': {
        const pattern = `${operator === 'contains' ? '%' : ''}${escapeLike(value)}%`;
        return `${dialect.asText(quoted)} ${dialect.like} ${builder.param(pattern)} ESCAPE '!'`;
      }
      default:
        return `${quoted} ${COMPARISONS[operator]} ${builder.bind(value, column)}`;
    }
  });
  return { sql: terms.length ? ` WHERE ${terms.join(' AND ')}` : '', params: builder.params };
}

export function buildSelect(
  dialect: SqlDialect,
  table: string,
  columns: ColumnInfo[],
  options: BrowseOptions,
): SqlStatement {
  const where = buildWhere(dialect, columns, options.filters);
  const order: string[] = [];
  if (options.sort) {
    const { column, direction } = options.sort;
    order.push(`${dialect.quote(new Builder(dialect, columns).column(column).name)} ${direction === 'desc' ? 'DESC' : 'ASC'}`);
  }
  // The primary key makes paging stable.
  for (const column of columns) {
    if (column.primaryKey && column.name !== options.sort?.column) order.push(dialect.quote(column.name));
  }
  const selected = columns.map((column) => dialect.quote(column.name)).join(', ') || '*';
  return {
    sql:
      `SELECT ${selected} FROM ${table}${where.sql}` +
      (order.length ? ` ORDER BY ${order.join(', ')}` : '') +
      ` LIMIT ${Math.trunc(options.limit)} OFFSET ${Math.trunc(options.offset)}`,
    params: where.params,
  };
}

export function buildChange(
  dialect: SqlDialect,
  table: string,
  columns: ColumnInfo[],
  change: RowChange,
): SqlStatement {
  const builder = new Builder(dialect, columns);

  const writable = (values: RowValues) =>
    Object.entries(values).map(([name, value]) => {
      const column = builder.column(name);
      if (column.generated) throw badRequest(`Column "${name}" is generated and cannot be written`);
      return [column, value] as const;
    });

  // The key must be the whole primary key, so a change can only match one row.
  const whereKey = (key: RowValues) => {
    const primaryKey = columns.filter((column) => column.primaryKey);
    if (primaryKey.length === 0) throw badRequest('This table has no primary key, so its rows cannot be edited');
    if (Object.keys(key).length !== primaryKey.length) throw badRequest('The row key must be the full primary key');
    return primaryKey
      .map((column) => {
        const value = key[column.name];
        if (value === undefined || value === null) throw badRequest(`Missing key value for "${column.name}"`);
        return `${dialect.quote(column.name)} = ${builder.bind(value, column)}`;
      })
      .join(' AND ');
  };

  let sql: string;
  if (change.kind === 'insert') {
    const entries = writable(change.values);
    sql =
      entries.length === 0
        ? `INSERT INTO ${table} ${dialect.emptyInsert}`
        : `INSERT INTO ${table} (${entries.map(([column]) => dialect.quote(column.name)).join(', ')}) VALUES (${entries
            .map(([column, value]) => builder.bind(value, column))
            .join(', ')})`;
  } else if (change.kind === 'update') {
    const entries = writable(change.values);
    if (entries.length === 0) throw badRequest('An update needs at least one value');
    const assignments = entries.map(([column, value]) => `${dialect.quote(column.name)} = ${builder.bind(value, column)}`);
    sql = `UPDATE ${table} SET ${assignments.join(', ')} WHERE ${whereKey(change.key)}`;
  } else {
    sql = `DELETE FROM ${table} WHERE ${whereKey(change.key)}`;
  }
  return { sql, params: builder.params };
}

export const isIntegerText = (value: unknown): value is string => typeof value === 'string' && /^[+-]?\d+$/.test(value);
