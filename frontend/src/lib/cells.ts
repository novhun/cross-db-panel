import type { Cell, DbType } from './types';

export type CellKind = 'null' | 'text' | 'number' | 'boolean' | 'binary' | 'json';

const isObject = (cell: Cell): cell is { [key: string]: Cell } =>
  typeof cell === 'object' && cell !== null && !Array.isArray(cell);

/** Unwraps `{ $oid }`, `{ $date }` and similar single-value wrappers. */
function unwrap(cell: { [key: string]: Cell }): { text: string; kind: CellKind } | null {
  const keys = Object.keys(cell);
  if (typeof cell.$hex === 'string') {
    const text = cell.$hex;
    return { text: `0x${text.slice(0, 32)}${text.length > 32 ? '…' : ''} · ${String(cell.size)} B`, kind: 'binary' };
  }
  if (keys.length !== 1) return null;
  const key = keys[0]!;
  const value = cell[key]!;
  if ((key === '$oid' || key === '$date' || key === '$uuid') && typeof value === 'string') return { text: value, kind: 'text' };
  if (/^\$number(Long|Decimal|Double|Int)$/.test(key) && typeof value === 'string') return { text: value, kind: 'number' };
  return null;
}

export function describeCell(cell: Cell): { text: string; kind: CellKind } {
  if (cell === null) return { text: 'NULL', kind: 'null' };
  if (typeof cell === 'string') return { text: cell, kind: 'text' };
  if (typeof cell === 'number') return { text: String(cell), kind: 'number' };
  if (typeof cell === 'boolean') return { text: String(cell), kind: 'boolean' };
  return (isObject(cell) && unwrap(cell)) || { text: JSON.stringify(cell), kind: 'json' };
}

/** The text a person edits or copies. */
export function cellToText(cell: Cell, pretty = false): string {
  if (cell === null) return '';
  if (typeof cell === 'string') return cell;
  if (typeof cell !== 'object') return String(cell);
  if (isObject(cell) && typeof cell.$hex === 'string') return `0x${cell.$hex}`;
  const wrapped = isObject(cell) ? unwrap(cell) : null;
  return wrapped ? wrapped.text : JSON.stringify(cell, null, pretty ? 2 : undefined);
}

/** Spreads JSON text over several lines, unless parsing it would change a value. */
export function prettyJson(text: string): string {
  try {
    const value = JSON.parse(text) as unknown;
    const strip = (json: string) => json.replace(/\s/g, '');
    return strip(JSON.stringify(value)) === strip(text) ? JSON.stringify(value, null, 2) : text;
  } catch {
    return text;
  }
}

/**
 * Turns edited text back into a cell. SQL engines convert text to the column's
 * type themselves. MongoDB fields have no fixed type, so the value keeps the
 * type it had. Throws when the text does not fit that type.
 */
export function textToCell(text: string, original: Cell, engine: DbType): Cell {
  if (engine !== 'mongodb') return text;
  if (typeof original === 'string') return text;
  if (isObject(original)) {
    const keys = Object.keys(original);
    const key = keys[0];
    if (keys.length === 1 && key?.startsWith('$')) {
      if (key === '$oid' && !/^[0-9a-f]{24}$/i.test(text)) throw new Error('An ObjectId has 24 hex characters');
      if (key === '$date') {
        const date = new Date(text);
        if (Number.isNaN(date.getTime())) throw new Error('Enter a date such as 2024-01-31T09:00:00Z');
        return { $date: date.toISOString() };
      }
      if (key.startsWith('$number') && (text.trim() === '' || Number.isNaN(Number(text)))) throw new Error('Enter a number');
      if (typeof original[key] === 'string') return { [key]: text.trim() };
    }
  }
  let parsed: Cell;
  try {
    parsed = JSON.parse(text) as Cell;
  } catch {
    // An empty field can take any type; anything unreadable as JSON is text.
    if (original === null) return text;
    throw new Error(typeof original === 'object' ? 'This is not valid JSON' : `Enter a ${typeof original}, or valid JSON to change the type`);
  }
  if (typeof parsed === 'number' && /^-?\d+$/.test(text.trim()) && !Number.isSafeInteger(parsed)) return { $numberLong: text.trim() };
  return parsed;
}

export function isNumericType(type: string): boolean {
  return /^(int|bigint|smallint|tinyint|mediumint|integer|numeric|decimal|newdecimal|float|double|real|long|short|tiny|serial|money|year)/i.test(type);
}

export function compareCells(a: Cell, b: Cell): number {
  const left = describeCell(a);
  const right = describeCell(b);
  const x = Number(left.text);
  const y = Number(right.text);
  if (left.text !== '' && right.text !== '' && !Number.isNaN(x) && !Number.isNaN(y) && x !== y) return x - y;
  return left.text.localeCompare(right.text, undefined, { numeric: true });
}

function download(name: string, type: string, content: string): void {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function toCsv(columns: string[], rows: Cell[][]): string {
  const quote = (text: string) => (/[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text);
  // NULL is an empty field and an empty string is "", as PostgreSQL's COPY does.
  const field = (cell: Cell) => (cell === null ? '' : cell === '' ? '""' : quote(cellToText(cell)));
  return [columns.map(quote).join(','), ...rows.map((row) => row.map(field).join(','))].join('\r\n') + '\r\n';
}

export function toJson(columns: string[], rows: Cell[][]): string {
  // Repeated column names would overwrite each other.
  const seen = new Map<string, number>();
  const names = columns.map((name) => {
    const count = (seen.get(name) ?? 0) + 1;
    seen.set(name, count);
    return count === 1 ? name : `${name}_${count}`;
  });
  return JSON.stringify(rows.map((row) => Object.fromEntries(row.map((cell, i) => [names[i]!, cell]))), null, 2);
}

export function exportRows(format: 'csv' | 'json', name: string, columns: string[], rows: Cell[][]): void {
  const safeName = name.replace(/[^\w.-]+/g, '_') || 'export';
  if (format === 'csv') download(`${safeName}.csv`, 'text/csv;charset=utf-8', toCsv(columns, rows));
  else download(`${safeName}.json`, 'application/json', toJson(columns, rows));
}
