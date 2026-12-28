import { Copy, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { cellToText, describeCell, prettyJson } from '../lib/cells';
import type { Cell } from '../lib/types';
import { useApp } from '../store/app.store';
import type { GridColumn } from './DataGrid';
import { Button, IconButton, useDrag } from './ui';

interface CellPanelProps {
  column: GridColumn | null;
  cell: Cell | undefined;
  /** Leaving this out makes the panel read-only. Returns false to refuse a value. */
  onEdit?(value: { text: string } | { cell: Cell }): boolean;
  onClose(): void;
}

/** Shows one whole value beside the grid, with JSON laid out over several lines. */
export function CellPanel({ column, cell, onEdit, onClose }: CellPanelProps) {
  const raw = cell === undefined ? '' : cellToText(cell, true);
  // SQL engines send JSON columns as text.
  const initial = typeof cell === 'string' && /^jsonb?$/i.test(column?.type ?? '') ? prettyJson(raw) : raw;
  const [text, setText] = useState(initial);
  const [width, setWidth] = useState(320);
  const startResize = useDrag((dx) => setWidth((current) => Math.min(900, Math.max(220, current - dx))));
  useEffect(() => setText(initial), [initial, column]);

  const isBinary = cell !== undefined && describeCell(cell).kind === 'binary';
  const canEdit = onEdit && column && column.editable !== false && !isBinary;
  return (
    <aside aria-label="Cell value" style={{ width }} className="relative flex shrink-0 flex-col border-l border-line bg-panel">
      <span onPointerDown={startResize} className="absolute inset-y-0 -left-1 z-20 w-2 cursor-col-resize hover:bg-accent/40" />
      <header className="flex h-9 shrink-0 items-center gap-2 border-b border-line pr-1 pl-3">
        <span className="truncate font-semibold">{column?.name ?? 'Cell value'}</span>
        <span className="truncate text-[12px] text-faint">{column?.type}</span>
        <span className="flex-1" />
        <IconButton icon={Copy} label="Copy value" disabled={cell === undefined} onClick={() => void navigator.clipboard.writeText(initial).then(() => useApp.getState().toast('Copied'))} />
        <IconButton icon={X} label="Close panel" onClick={onClose} />
      </header>
      {column ? (
        <textarea
          aria-label={`Value of ${column.name}`}
          value={text}
          readOnly={!canEdit}
          spellCheck={false}
          placeholder={cell === null ? 'NULL' : cell === undefined ? 'Default value' : 'Empty'}
          onChange={(event) => setText(event.target.value)}
          className="min-h-0 flex-1 resize-none bg-transparent p-3 font-mono text-[12px] outline-none placeholder:text-faint"
        />
      ) : (
        <p className="p-3 text-faint">Select a cell to see its whole value.</p>
      )}
      {canEdit && (
        <footer className="flex gap-2 border-t border-line p-2">
          {column.nullable && <Button onClick={() => onEdit({ cell: null })} disabled={cell === null}>Set NULL</Button>}
          <span className="flex-1" />
          <Button onClick={() => setText(initial)} disabled={text === initial}>Reset</Button>
          <Button variant="primary" onClick={() => onEdit({ text })} disabled={text === initial}>Apply</Button>
        </footer>
      )}
    </aside>
  );
}
