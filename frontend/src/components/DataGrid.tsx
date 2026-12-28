import {
  columnResizingFeature,
  columnSizingFeature,
  createPaginatedRowModel,
  createSortedRowModel,
  rowPaginationFeature,
  rowSelectionFeature,
  rowSortingFeature,
  tableFeatures,
  useTable,
  type ColumnDef,
  type Row,
  type RowSelectionState,
  type SortingState,
} from '@tanstack/react-table';
import { ArrowDown, ArrowUp, KeyRound } from 'lucide-react';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { cellToText, compareCells, describeCell, isNumericType } from '../lib/cells';
import type { Cell, Sort } from '../lib/types';

export interface GridColumn {
  name: string;
  type: string;
  primaryKey?: boolean;
  nullable?: boolean;
  /** False when the database computes the value. */
  editable?: boolean;
}

export interface GridRow {
  id: string;
  cells: (Cell | undefined)[];
  state: 'clean' | 'inserted' | 'deleted';
  /** Columns with a value that is not saved yet. */
  edited?: ReadonlySet<number>;
}

export interface CellPosition {
  rowId: string;
  column: number;
}

const features = tableFeatures({
  rowSortingFeature,
  rowPaginationFeature,
  rowSelectionFeature,
  columnSizingFeature,
  columnResizingFeature,
  sortedRowModel: createSortedRowModel(),
  paginatedRowModel: createPaginatedRowModel(),
});
type Features = typeof features;

const MAX_SHOWN_CHARS = 300;
const KIND_STYLES = { null: '', text: '', number: 'text-value', boolean: 'text-warn', binary: 'text-faint', json: 'text-soft' };

function CellView({ cell }: { cell: Cell | undefined }) {
  if (cell === undefined) return <span className="text-[11px] text-faint italic">default</span>;
  if (cell === null) return <span className="rounded bg-raised px-1 py-px text-[10px] tracking-wide text-faint">NULL</span>;
  if (cell === '') return <span className="text-[11px] text-faint italic">empty</span>;
  const { text, kind } = describeCell(cell);
  return <span className={KIND_STYLES[kind]}>{text.slice(0, MAX_SHOWN_CHARS).replace(/\r?\n/g, ' ↵ ')}</span>;
}

/** Long, multi-line and structured values are edited in the side panel. */
const needsPanel = (cell: Cell | undefined, type: string) => {
  if (/^jsonb?$/i.test(type)) return true;
  if (cell === undefined || cell === null) return false;
  const { text, kind } = describeCell(cell);
  return kind === 'json' || kind === 'binary' || text.length > 200 || text.includes('\n');
};

interface EditorProps {
  cell: Cell | undefined;
  nullable: boolean;
  /** Returns false when the value was refused, which keeps the editor open. */
  onCommit(text: string, move: 'down' | 'next' | null): boolean;
  onNull(): void;
  onCancel(): void;
}

function CellEditor({ cell, nullable, onCommit, onNull, onCancel }: EditorProps) {
  const initial = cell === undefined ? '' : cellToText(cell);
  const [text, setText] = useState(initial);
  const [invalid, setInvalid] = useState(false);
  const done = useRef(false);
  const commit = (move: 'down' | 'next' | null) => {
    if (done.current) return;
    // Leaving a NULL or default cell untouched must not turn it into text.
    if (text === initial) {
      done.current = true;
      onCancel();
      return;
    }
    done.current = onCommit(text, move);
    setInvalid(!done.current);
  };
  return (
    <span className="absolute inset-0 z-10 flex bg-base">
      <input
        autoFocus
        aria-label="Cell value"
        aria-invalid={invalid}
        value={text}
        spellCheck={false}
        onFocus={(event) => event.target.select()}
        onChange={(event) => setText(event.target.value)}
        onBlur={() => commit(null)}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === 'Enter' || event.key === 'Tab') {
            event.preventDefault();
            commit(event.key === 'Enter' ? 'down' : 'next');
          } else if (event.key === 'Escape') {
            done.current = true;
            onCancel();
          }
        }}
        className={`min-w-0 flex-1 bg-transparent px-2 outline-2 -outline-offset-2 ${invalid ? 'outline-bad' : 'outline-accent'}`}
      />
      {nullable && (
        <button
          type="button"
          tabIndex={-1}
          title="Set to NULL"
          onMouseDown={(event) => {
            event.preventDefault();
            done.current = true;
            onNull();
          }}
          className="mr-0.5 self-center rounded bg-raised px-1 text-[10px] leading-4 text-soft hover:text-ink"
        >
          NULL
        </button>
      )}
    </span>
  );
}

interface GridRowProps {
  row: Row<Features, GridRow>;
  number: number;
  columns: GridColumn[];
  selected: boolean;
  activeColumn: number | null;
  editing: boolean;
  handlers: {
    activate(position: CellPosition): void;
    edit(position: CellPosition): void;
    commit(position: CellPosition, text: string, move: 'down' | 'next' | null): boolean;
    setNull(position: CellPosition): void;
    cancel(): void;
  };
}

const RowView = memo(function RowView({ row, number, columns, selected, activeColumn, editing, handlers }: GridRowProps) {
  const { id, cells, state, edited } = row.original;
  const tint = state === 'inserted' ? 'bg-good/10' : state === 'deleted' ? 'bg-bad/10 line-through opacity-70' : selected ? 'bg-accent/15' : 'hover:bg-panel';
  return (
    <div role="row" aria-selected={selected} className={`flex w-max min-w-full ${tint}`}>
      <button
        type="button"
        tabIndex={-1}
        aria-label={`Select row ${number}`}
        onClick={(event) => row.getToggleSelectedHandler()({ ...event, target: { checked: !selected }, shiftKey: event.shiftKey, nativeEvent: event.nativeEvent })}
        className="grid-cell sticky left-0 z-[5] w-12 bg-panel px-1 text-right text-[11px] text-faint hover:text-ink"
      >
        {state === 'inserted' ? '+' : number}
      </button>
      {columns.map((column, index) => {
        const cell = cells[index];
        const active = activeColumn === index;
        const numeric = typeof cell === 'number' || isNumericType(column.type);
        return (
          <div
            key={index}
            role="gridcell"
            data-cell={`${id}:${index}`}
            onMouseDown={() => handlers.activate({ rowId: id, column: index })}
            onDoubleClick={() => handlers.edit({ rowId: id, column: index })}
            style={{ width: `var(--w${index})` }}
            className={`grid-cell relative ${numeric ? 'text-right tabular-nums' : ''} ${edited?.has(index) ? 'bg-warn/20' : ''} ${active ? 'outline-2 -outline-offset-2 outline-accent' : ''}`}
          >
            {active && editing ? (
              <CellEditor
                cell={cell}
                nullable={column.nullable ?? false}
                onCommit={(text, move) => handlers.commit({ rowId: id, column: index }, text, move)}
                onNull={() => handlers.setNull({ rowId: id, column: index })}
                onCancel={handlers.cancel}
              />
            ) : (
              <CellView cell={cell} />
            )}
          </div>
        );
      })}
    </div>
  );
});

interface DataGridProps {
  columns: GridColumn[];
  rows: GridRow[];
  /** Number shown for the first row. */
  firstRowNumber?: number;
  /** Server sorting. Without it the grid sorts the rows it has. */
  sort?: Sort | null;
  onSort?(sort: Sort | null): void;
  sortable?: boolean;
  /** Client paging. Without it every row is shown. */
  pageSize?: number;
  active: CellPosition | null;
  onActive(position: CellPosition | null): void;
  selection?: RowSelectionState;
  onSelection?(selection: RowSelectionState): void;
  /** Leaving this out makes the grid read-only. Returns false to refuse a value. */
  onEdit?(position: CellPosition, value: { text: string } | { cell: Cell }): boolean;
  /** Opens the side panel for values that do not fit in a cell. */
  onOpenPanel?(position: CellPosition): void;
  footer?(paging: { page: number; pages: number; setPage(page: number): void }): ReactNode;
}

const noSelection: RowSelectionState = {};

export function DataGrid(props: DataGridProps) {
  const { columns, rows, firstRowNumber = 1, sort, onSort, sortable = true, pageSize, active, onActive, onEdit, onOpenPanel, footer } = props;
  const container = useRef<HTMLDivElement>(null);
  const [localSorting, setLocalSorting] = useState<SortingState>([]);
  const [localSelection, setLocalSelection] = useState<RowSelectionState>(noSelection);
  const [pageIndex, setPageIndex] = useState(0);
  const [editing, setEditing] = useState(false);
  const isServerSorted = onSort !== undefined;

  // Column names can repeat in a query result, so columns are identified by position.
  const sorting = useMemo<SortingState>(() => {
    if (!isServerSorted) return localSorting;
    const index = sort ? columns.findIndex((column) => column.name === sort.column) : -1;
    return index === -1 ? [] : [{ id: String(index), desc: sort?.direction === 'desc' }];
  }, [isServerSorted, localSorting, sort, columns]);

  const columnDefs = useMemo<ColumnDef<Features, GridRow>[]>(
    () =>
      columns.map((column, index) => ({
        id: String(index),
        accessorFn: (row: GridRow) => row.cells[index] ?? null,
        sortFn: (a: Row<Features, GridRow>, b: Row<Features, GridRow>) => {
          const left = a.original.cells[index] ?? null;
          const right = b.original.cells[index] ?? null;
          if (left === null || right === null) return left === right ? 0 : left === null ? -1 : 1;
          return compareCells(left, right);
        },
        size: Math.min(320, Math.max(90, column.name.length * 8 + Math.min(column.type.length, 10) * 6 + 36, ...rows.slice(0, 30).map((row) => {
          const cell = row.cells[index];
          return cell === undefined ? 0 : describeCell(cell).text.length * 7.4 + 20;
        }))),
        minSize: 48,
        maxSize: 1200,
      })),
    // Widths are measured once per set of columns, so they stay put while paging.
    [columns],
  );

  const pagination = useMemo(() => ({ pageIndex: pageSize ? pageIndex : 0, pageSize: pageSize ?? Math.max(1, rows.length) }), [pageIndex, pageSize, rows.length]);
  const selection = props.selection ?? localSelection;

  const table = useTable({
    features,
    columns: columnDefs,
    data: rows,
    getRowId: (row) => row.id,
    enableSorting: sortable,
    manualSorting: isServerSorted,
    enableMultiSort: false,
    columnResizeMode: 'onChange',
    autoResetPageIndex: false,
    state: { sorting, pagination, rowSelection: selection },
    onSortingChange: (updater) => {
      const next = typeof updater === 'function' ? updater(sorting) : updater;
      if (!onSort) return setLocalSorting(next);
      const [first] = next;
      onSort(first ? { column: columns[Number(first.id)]!.name, direction: first.desc ? 'desc' : 'asc' } : null);
    },
    onPaginationChange: () => {},
    onRowSelectionChange: (updater) => {
      const next = typeof updater === 'function' ? updater(selection) : updater;
      if (props.onSelection) props.onSelection(next);
      else setLocalSelection(next);
    },
  });

  const visibleRows = table.getRowModel().rows;
  const pages = pageSize ? Math.max(1, Math.ceil(rows.length / pageSize)) : 1;

  useEffect(() => setPageIndex(0), [columns, pageSize]);
  useEffect(() => {
    if (!active) setEditing(false);
  }, [active]);

  // Scroll the active cell into view, clear of the sticky header and gutter.
  useLayoutEffect(() => {
    if (!active) return;
    container.current?.querySelector(`[data-cell="${CSS.escape(`${active.rowId}:${active.column}`)}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [active]);

  const move = useCallback(
    (dRow: number, dColumn: number) => {
      if (!active) return;
      const from = visibleRows.findIndex((row) => row.id === active.rowId);
      const row = visibleRows[Math.min(visibleRows.length - 1, Math.max(0, from + dRow))];
      if (row) onActive({ rowId: row.id, column: Math.min(columns.length - 1, Math.max(0, active.column + dColumn)) });
    },
    [active, visibleRows, columns.length, onActive],
  );

  const startEdit = (position: CellPosition) => {
    onActive(position);
    const row = rows.find((candidate) => candidate.id === position.rowId);
    const column = columns[position.column];
    if (!row || !column) return;
    const canEdit = onEdit && column.editable !== false && row.state !== 'deleted';
    if (!canEdit || needsPanel(row.cells[position.column], column.type)) onOpenPanel?.(position);
    else setEditing(true);
  };

  const stopEditing = () => {
    setEditing(false);
    container.current?.focus({ preventScroll: true });
  };

  // Rows are memoised, so they get one stable object that calls the latest handlers.
  const latest = useRef<GridRowProps['handlers']>(null!);
  latest.current = {
    activate: (position) => {
      if (active?.rowId !== position.rowId || active.column !== position.column) onActive(position);
    },
    edit: startEdit,
    commit: (position, text, direction) => {
      if (!onEdit?.(position, { text })) return false;
      stopEditing();
      if (direction === 'down') move(1, 0);
      if (direction === 'next') move(0, 1);
      return true;
    },
    setNull: (position) => {
      if (onEdit?.(position, { cell: null })) stopEditing();
    },
    cancel: stopEditing,
  };
  const handlers = useMemo<GridRowProps['handlers']>(
    () => ({
      activate: (position) => latest.current.activate(position),
      edit: (position) => latest.current.edit(position),
      commit: (position, text, direction) => latest.current.commit(position, text, direction),
      setNull: (position) => latest.current.setNull(position),
      cancel: () => latest.current.cancel(),
    }),
    [],
  );

  const onKeyDown = (event: KeyboardEvent) => {
    if (!active) {
      if (event.key === 'ArrowDown' && visibleRows[0]) {
        event.preventDefault();
        onActive({ rowId: visibleRows[0].id, column: 0 });
      }
      return;
    }
    const steps: Record<string, [number, number]> = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1], PageUp: [-20, 0], PageDown: [20, 0] };
    const step = steps[event.key];
    if (step) {
      event.preventDefault();
      move(...step);
    } else if (event.key === 'Enter' || event.key === 'F2') {
      event.preventDefault();
      startEdit(active);
    } else if (event.key === 'Escape') {
      onActive(null);
    } else if ((event.metaKey || event.ctrlKey) && event.key === 'c' && !window.getSelection()?.toString()) {
      const cell = rows.find((row) => row.id === active.rowId)?.cells[active.column];
      if (cell !== undefined) void navigator.clipboard.writeText(cellToText(cell));
    }
  };

  const widths = Object.fromEntries(table.getFlatHeaders().map((header) => [`--w${header.id}`, `${header.getSize()}px`])) as CSSProperties;
  const offset = pagination.pageIndex * pagination.pageSize;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        ref={container}
        role="grid"
        aria-rowcount={rows.length}
        tabIndex={0}
        onKeyDown={onKeyDown}
        style={{ ...widths, scrollPaddingTop: 30, scrollPaddingLeft: 52 }}
        className="min-h-0 flex-1 overflow-auto font-mono text-[12px] outline-none select-none focus-visible:outline-none"
      >
        {table.getHeaderGroups().map((group) => (
          <div key={group.id} role="row" className="sticky top-0 z-20 flex w-max min-w-full bg-panel">
            <span className="grid-cell sticky left-0 z-10 w-12 bg-panel" />
            {group.headers.map((header) => {
              const column = columns[Number(header.id)]!;
              const sorted = header.column.getIsSorted();
              return (
                <div
                  key={header.id}
                  role="columnheader"
                  aria-sort={sorted === 'asc' ? 'ascending' : sorted === 'desc' ? 'descending' : 'none'}
                  style={{ width: `var(--w${header.id})` }}
                  className="grid-cell relative !px-0 font-sans"
                >
                  <button
                    type="button"
                    disabled={!header.column.getCanSort()}
                    onClick={header.column.getToggleSortingHandler()}
                    title={column.type ? `${column.name}: ${column.type}` : column.name}
                    className="flex h-full w-full items-center gap-1 px-2 text-left enabled:hover:bg-hover"
                  >
                    {column.primaryKey && <KeyRound size={11} className="shrink-0 text-warn" aria-label="Primary key" />}
                    <span className="shrink truncate font-semibold">{column.name}</span>
                    <span className="shrink-[99] truncate text-[11px] text-faint">{column.type}</span>
                    {sorted && <span className="ml-auto text-accent">{sorted === 'asc' ? <ArrowUp size={12} /> : <ArrowDown size={12} />}</span>}
                  </button>
                  <span
                    onMouseDown={header.getResizeHandler()}
                    onTouchStart={header.getResizeHandler()}
                    onDoubleClick={() => header.column.resetSize()}
                    className={`absolute top-0 right-0 h-full w-1.5 cursor-col-resize touch-none ${header.column.getIsResizing() ? 'bg-accent' : 'hover:bg-accent/60'}`}
                  />
                </div>
              );
            })}
          </div>
        ))}
        {visibleRows.map((row, index) => (
          <RowView
            key={row.id}
            row={row}
            number={firstRowNumber + offset + index}
            columns={columns}
            selected={selection[row.id] ?? false}
            activeColumn={active?.rowId === row.id ? active.column : null}
            editing={editing && active?.rowId === row.id}
            handlers={handlers}
          />
        ))}
      </div>
      {footer?.({ page: pagination.pageIndex, pages, setPage: setPageIndex })}
    </div>
  );
}
