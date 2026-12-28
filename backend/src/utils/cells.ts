import type { Cell, HexCell } from '../adapters/base.adapter.js';

const MAX_BINARY_BYTES = 4096;

export function hexCell(bytes: Uint8Array): HexCell {
  const shown = bytes.subarray(0, MAX_BINARY_BYTES);
  return { $hex: Buffer.from(shown).toString('hex'), size: bytes.length };
}

/** Converts a value returned by a SQL driver. */
export function toCell(value: unknown): Cell {
  if (value === null || value === undefined) return null;
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value;
    case 'number':
      return Number.isFinite(value) ? value : String(value);
    case 'bigint':
      return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
  }
  if (value instanceof Uint8Array) return hexCell(value);
  if (value instanceof Date) return value.toISOString();
  return JSON.stringify(value);
}

export function isHexCell(value: Cell | undefined): value is HexCell {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && typeof value['$hex'] === 'string';
}

/** Converts a cell sent by the client into a value a SQL driver can bind. */
export function fromCell(value: Cell): string | number | boolean | Buffer | null {
  if (isHexCell(value)) {
    const bytes = Buffer.from(value.$hex, 'hex');
    if (bytes.length !== value.size) {
      throw new Error('This binary value was shortened for display and cannot be written back');
    }
    return bytes;
  }
  if (typeof value === 'object' && value !== null) return JSON.stringify(value);
  return value;
}

/** Text when the bytes are valid UTF-8, otherwise hex. */
export function bytesToCell(bytes: Buffer): Cell {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return hexCell(bytes);
  }
}
