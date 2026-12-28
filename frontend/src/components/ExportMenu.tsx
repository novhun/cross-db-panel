import { Download } from 'lucide-react';
import { exportRows } from '../lib/cells';
import type { Cell } from '../lib/types';

/** Exports the rows that are loaded, not the whole table. */
export function ExportMenu({ name, columns, rows }: { name: string; columns: string[]; rows: Cell[][] }) {
  return (
    <label title="Export the loaded rows" className={`relative inline-flex h-6 items-center gap-1 rounded px-1.5 text-soft focus-within:outline-2 focus-within:outline-accent hover:bg-hover hover:text-ink ${rows.length === 0 ? 'pointer-events-none opacity-40' : ''}`}>
      <Download size={14} /> Export
      <select
        aria-label="Export the loaded rows"
        value=""
        disabled={rows.length === 0}
        onChange={(event) => exportRows(event.target.value as 'csv' | 'json', name, columns, rows)}
        className="absolute inset-0 cursor-pointer opacity-0"
      >
        <option value="" disabled>Export loaded rows as</option>
        <option value="csv">CSV</option>
        <option value="json">JSON</option>
      </select>
    </label>
  );
}
