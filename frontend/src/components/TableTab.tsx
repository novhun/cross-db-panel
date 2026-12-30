import type { RowSelectionState } from '@tanstack/react-table';
import { ChevronLeft, ChevronRight, ListFilter, Lock, PanelRight, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../lib/api';
import { textToCell } from '../lib/cells';
import type { BrowseResult, Cell, Connection, Filter, RowChange, RowValues, Sort } from '../lib/types';
import { errorMessage, useApp, type Tab } from '../store/app.store';
import { CellPanel } from './CellPanel';
import { DataGrid, type CellPosition, type GridColumn, type GridRow } from './DataGrid';
import { ExportMenu } from './ExportMenu';
import { FilterBar } from './FilterBar';
import { StructureView } from './StructureView';
import { Button, ErrorText, IconButton, LoadingBar, Modal, Select, Spinner } from './ui';

const PAGE_SIZES = [50, 100, 200, 500];

interface Inserted {
  id: string;
  values: RowValues;
}

/** Edits wait here until the person saves them. Rows are keyed by their position on the page. */
interface Pending {
  edits: Record<string, RowValues>;
  deleted: ReadonlySet<string>;
  inserted: Inserted[];
}

const NOTHING_PENDING: Pending = { edits: {}, deleted: new Set(), inserted: [] };

function AddDocument({ onAdd, onClose }: { onAdd(values: RowValues): Promise<void>; onClose(): void }) {
  const [text, setText] = useState('{\n  \n}');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const add = async () => {
    setBusy(true);
    try {
      const document = JSON.parse(text) as Cell;
      if (typeof document !== 'object' || document === null || Array.isArray(document)) throw new Error('Enter one JSON object');
      await onAdd(document);
      onClose();
    } catch (reason) {
      setError(errorMessage(reason));
      setBusy(false);
    }
  };
  return (
    <Modal title="Add document" onClose={onClose}>
      <div className="flex flex-col gap-3 p-4">
        <p className="text-soft">JSON or extended JSON, such as <code className="font-mono text-ink">{'{ "at": { "$date": "2024-01-31T00:00:00Z" } }'}</code>. An _id is created if you leave it out.</p>
        <textarea autoFocus aria-label="Document" value={text} onChange={(event) => setText(event.target.value)} spellCheck={false} rows={12} className="rounded border border-line bg-base p-2 font-mono text-[12px]" />
        {error && <ErrorText>{error}</ErrorText>}
      </div>
      <div className="flex justify-end gap-2 border-t border-line px-4 py-3">
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="primary" busy={busy} onClick={() => void add()}>Add document</Button>
      </div>
    </Modal>
  );
}

export function TableTab({ tab, connection, visible }: { tab: Extract<Tab, { kind: 'table' }>; connection: Connection; visible: boolean }) {
  const { toast, confirm, setDirty, withLoading } = useApp.getState();
  const [view, setView] = useState<'data' | 'structure'>('data');
  const [version, setVersion] = useState(0);
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(100);
  const [sort, setSort] = useState<Sort | null>(null);
  const [filters, setFilters] = useState<Filter[]>([]);
  const [draftFilters, setDraftFilters] = useState<Filter[]>([]);
  const [result, setResult] = useState<BrowseResult | null>(null);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [pending, setPending] = useState<Pending>(NOTHING_PENDING);
  const [active, setActive] = useState<CellPosition | null>(null);
  const [selection, setSelection] = useState<RowSelectionState>({});
  const [panelOpen, setPanelOpen] = useState(false);
  const [addingDocument, setAddingDocument] = useState(false);
  const nextInsertId = useRef(1);
  const { type } = connection;

  const pendingCount = Object.keys(pending.edits).filter((id) => !pending.deleted.has(id)).length + pending.deleted.size + pending.inserted.length;
  useEffect(() => setDirty(tab.id, pendingCount > 0), [tab.id, pendingCount, setDirty]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    api.browse(connection.id, { ref: tab.ref, offset: page * pageSize, limit: pageSize, sort, filters }, controller.signal).then(
      (data) => {
        setResult(data);
        setOffset(page * pageSize);
        setError(null);
        setPending(NOTHING_PENDING);
        setSelection({});
        setActive(null);
        setSaveError(null);
        setLoading(false);
      },
      (reason) => {
        if (controller.signal.aborted) return;
        setError(errorMessage(reason));
        setLoading(false);
      },
    );
    return () => controller.abort();
  }, [connection.id, tab.ref, page, pageSize, sort, filters, version]);

  // Keeps column widths when a reload returns the same columns.
  const columnsKey = JSON.stringify(result?.columns ?? []);
  const columns = useMemo<GridColumn[]>(
    () =>
      (JSON.parse(columnsKey) as BrowseResult['columns']).map((column) => ({
        ...column,
        // MongoDB does not allow changing _id.
        editable: !column.generated && !(type === 'mongodb' && column.primaryKey),
      })),
    [columnsKey, type],
  );

  const rows = useMemo<GridRow[]>(() => {
    const saved = (result?.rows ?? []).map((cells, index): GridRow => {
      const id = String(index);
      const edits = pending.edits[id];
      return {
        id,
        cells: edits ? cells.map((cell, i) => edits[columns[i]!.name] ?? (columns[i]!.name in edits ? null : cell)) : cells,
        state: pending.deleted.has(id) ? 'deleted' : 'clean',
        ...(edits && { edited: new Set(columns.flatMap((column, i) => (column.name in edits ? [i] : []))) }),
      };
    });
    const inserted = pending.inserted.map((row): GridRow => ({ id: row.id, cells: columns.map((column) => row.values[column.name]), state: 'inserted' }));
    return [...saved, ...inserted];
  }, [result, pending, columns]);

  /** Loading other rows drops pending edits, so ask first. */
  const leavePage = async (action: () => void) => {
    if (
      pendingCount === 0 ||
      (await confirm({
        title: 'Discard unsaved edits?',
        message: 'Loading other rows drops the changes you have not saved.',
        confirmLabel: 'Yes, discard edits',
        cancelLabel: 'No',
        tone: 'danger',
      }))
    ) {
      action();
    }
  };
  const refresh = () => leavePage(() => setVersion((current) => current + 1));

  const editCell = useCallback(
    (position: CellPosition, value: { text: string } | { cell: Cell }): boolean => {
      const column = columns[position.column];
      const inserted = pending.inserted.find((row) => row.id === position.rowId);
      const original = result?.rows[Number(position.rowId)]?.[position.column] ?? null;
      if (!column) return false;
      let cell: Cell;
      try {
        cell = 'cell' in value ? value.cell : textToCell(value.text, inserted ? null : original, type);
      } catch (reason) {
        toast(errorMessage(reason), 'error');
        return false;
      }
      setSaveError(null);
      setPending((current) => {
        if (inserted) {
          return { ...current, inserted: current.inserted.map((row) => (row.id === inserted.id ? { ...row, values: { ...row.values, [column.name]: cell } } : row)) };
        }
        const edits = { ...current.edits[position.rowId], [column.name]: cell };
        // Typing the original value back removes the edit.
        const unchanged = JSON.stringify(cell) === JSON.stringify(original) || (type !== 'mongodb' && original !== null && typeof original !== 'object' && cell === String(original));
        if (unchanged) delete edits[column.name];
        const { [position.rowId]: _, ...others } = current.edits;
        return { ...current, edits: Object.keys(edits).length > 0 ? { ...others, [position.rowId]: edits } : others };
      });
      return true;
    },
    [columns, pending.inserted, result, type, toast],
  );

  const addRow = () => {
    if (type === 'mongodb') return setAddingDocument(true);
    const id = `new-${nextInsertId.current++}`;
    setPending((current) => ({ ...current, inserted: [...current.inserted, { id, values: {} }] }));
    const firstEditable = columns.findIndex((column) => column.editable);
    setActive({ rowId: id, column: Math.max(0, firstEditable) });
  };

  const selectedIds = Object.keys(selection).filter((id) => selection[id]);
  const deleteRows = () => {
    const ids = selectedIds.length > 0 ? selectedIds : active ? [active.rowId] : [];
    setPending((current) => {
      const deleted = new Set(current.deleted);
      const saved = ids.filter((id) => !id.startsWith('new-'));
      // Pressing it again on rows already marked brings them back.
      const restore = saved.length > 0 && saved.every((id) => deleted.has(id));
      for (const id of saved) {
        if (restore) deleted.delete(id);
        else deleted.add(id);
      }
      return { ...current, deleted, inserted: current.inserted.filter((row) => !ids.includes(row.id)) };
    });
    setSelection({});
  };

  const save = async () => {
    if (!result) return;
    const deleteCount = pending.deleted.size;
    const editCount = Object.keys(pending.edits).filter((id) => !pending.deleted.has(id)).length;
    const insertCount = pending.inserted.length;
    const parts = [
      insertCount > 0 ? `${insertCount} insert${insertCount === 1 ? '' : 's'}` : '',
      editCount > 0 ? `${editCount} update${editCount === 1 ? '' : 's'}` : '',
      deleteCount > 0 ? `${deleteCount} delete${deleteCount === 1 ? '' : 's'}` : '',
    ].filter(Boolean);
    const ok = await confirm({
      title: `Save changes to “${tab.title}”?`,
      message: `Apply ${parts.join(', ')} to ${tab.ref.database}.${tab.title}?`,
      confirmLabel: 'Yes, save changes',
      cancelLabel: 'No',
      tone: deleteCount > 0 ? 'danger' : 'primary',
    });
    if (!ok) return;

    const keyOf = (id: string): RowValues =>
      Object.fromEntries(columns.flatMap((column, i) => (column.primaryKey ? [[column.name, result.rows[Number(id)]![i]!]] : [])));
    const changes: RowChange[] = [
      ...[...pending.deleted].map((id): RowChange => ({ kind: 'delete', key: keyOf(id) })),
      ...Object.entries(pending.edits)
        .filter(([id]) => !pending.deleted.has(id))
        .map(([id, values]): RowChange => ({ kind: 'update', key: keyOf(id), values })),
      ...pending.inserted.map(({ values }): RowChange => ({ kind: 'insert', values })),
    ];
    setSaving(true);
    setSaveError(null);
    try {
      const { saved } = await withLoading(`Saving changes to ${tab.title}…`, () =>
        api.mutate(connection.id, tab.ref, changes),
      );
      toast(`Saved ${saved} ${saved === 1 ? 'change' : 'changes'}`);
      setPending(NOTHING_PENDING);
      setVersion((current) => current + 1);
    } catch (reason) {
      setSaveError(errorMessage(reason));
    }
    setSaving(false);
  };
  const saveRef = useRef(save);
  saveRef.current = async () => {
    if (pendingCount > 0 && !saving) await save();
  };

  useEffect(() => {
    if (!visible) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key === 's') {
        event.preventDefault();
        // Commit the cell being typed in before saving.
        (document.activeElement as HTMLElement | null)?.blur();
        setTimeout(() => void saveRef.current());
      }
    };
    // Captured, because the cell editor keeps its key presses to itself.
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [visible]);

  const total = result?.total ?? null;
  const shown = result?.rows.length ?? 0;
  const hasNext = total !== null && !result?.totalIsEstimate ? (page + 1) * pageSize < total : shown === pageSize;
  const activeRow = active ? rows.find((row) => row.id === active.rowId) : undefined;
  const editable = result?.editable ?? false;
  const noun = type === 'mongodb' ? 'document' : type === 'redis' ? 'entry' : 'row';

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-line px-2">
        <div role="tablist" aria-label="View" className="mr-2 flex rounded bg-raised p-0.5">
          {(['data', 'structure'] as const).map((name) => (
            <button key={name} type="button" role="tab" aria-selected={view === name} onClick={() => setView(name)} className={`h-5 rounded px-2 capitalize ${view === name ? 'bg-base text-ink' : 'text-soft hover:text-ink'}`}>
              {name}
            </button>
          ))}
        </div>
        <IconButton icon={RefreshCw} label="Refresh" busy={loading} onClick={() => void refresh()} />
        {view === 'data' && (
          <>
            {result?.sortable !== false && (
              <IconButton
                icon={ListFilter}
                label="Filter"
                active={draftFilters.length > 0}
                onClick={() => draftFilters.length === 0 && setDraftFilters([{ column: columns[0]?.name ?? '', operator: 'eq', value: '' }])}
              />
            )}
            {editable && !(type === 'redis' && columns[0]?.name === 'key') && <IconButton icon={Plus} label={`Add ${noun}`} onClick={addRow} />}
            {editable && <IconButton icon={Trash2} label={`Delete selected ${noun === 'entry' ? 'entries' : `${noun}s`}`} disabled={selectedIds.length === 0 && !active} onClick={deleteRows} />}
            <span className="flex-1" />
            {result?.readOnlyReason && <span className="flex items-center gap-1.5 px-2 text-faint"><Lock size={12} /> {result.readOnlyReason}</span>}
            <ExportMenu name={tab.title} columns={columns.map((column) => column.name)} rows={result?.rows ?? []} />
            <IconButton icon={PanelRight} label="Cell value panel" active={panelOpen} onClick={() => setPanelOpen(!panelOpen)} />
          </>
        )}
      </div>

      {(loading || saving) && <LoadingBar compact />}

      {view === 'structure' ? (
        <StructureView
          connection={connection}
          objectRef={tab.ref}
          objectKind={tab.objectKind}
          version={version}
          onChanged={() => setVersion((current) => current + 1)}
        />
      ) : (
        <>
          {draftFilters.length > 0 && (
            <FilterBar
              columns={result?.columns ?? []}
              filters={draftFilters}
              onChange={setDraftFilters}
              onApply={() => void leavePage(() => { setPage(0); setFilters(draftFilters); })}
              onClear={() => void leavePage(() => { setDraftFilters([]); if (filters.length > 0) { setPage(0); setFilters([]); } })}
            />
          )}
          {error && <div className="border-b border-line p-3"><ErrorText>{error}</ErrorText></div>}
          <div className="flex min-h-0 flex-1">
            {result ? (
              <div className="flex min-w-0 flex-1 flex-col">
                <DataGrid
                  columns={columns}
                  rows={rows}
                  firstRowNumber={offset + 1}
                  sort={sort}
                  sortable={result.sortable}
                  onSort={(next) => void leavePage(() => { setPage(0); setSort(next); })}
                  active={active}
                  onActive={setActive}
                  selection={selection}
                  onSelection={setSelection}
                  onEdit={editable ? editCell : undefined}
                  onOpenPanel={() => setPanelOpen(true)}
                />
                {rows.length === 0 && <p className="pointer-events-none absolute self-center pt-16 text-faint">{filters.length > 0 ? `No ${noun === 'entry' ? 'entries' : `${noun}s`} match the filter` : `This ${tab.objectKind} is empty`}</p>}
              </div>
            ) : (
              <div className="flex-1 p-4">{loading && <Spinner label="Loading…" />}</div>
            )}
            {panelOpen && (
              <CellPanel
                column={active ? (columns[active.column] ?? null) : null}
                cell={activeRow?.cells[active?.column ?? 0]}
                onEdit={editable && active && activeRow?.state !== 'deleted' ? (value) => editCell(active, value) : undefined}
                onClose={() => setPanelOpen(false)}
              />
            )}
          </div>

          {pendingCount > 0 && (
            <div className="flex shrink-0 items-center gap-2 border-t border-line bg-raised px-3 py-2">
              <span className="shrink-0">{pendingCount} unsaved {pendingCount === 1 ? 'change' : 'changes'}</span>
              <div className="max-h-24 min-w-0 flex-1 overflow-y-auto">{saveError && <ErrorText>{saveError}</ErrorText>}</div>
              <Button onClick={() => { setPending(NOTHING_PENDING); setSaveError(null); setActive(null); }} disabled={saving}>Discard</Button>
              <Button variant="primary" busy={saving} onClick={() => void save()} title="Ctrl+S or ⌘S">Save changes</Button>
            </div>
          )}

          <div className="flex h-8 shrink-0 items-center gap-2 border-t border-line px-2 text-soft">
            <IconButton icon={ChevronLeft} label="Previous page" disabled={page === 0 || loading} onClick={() => void leavePage(() => setPage(page - 1))} />
            <span className="tabular-nums">
              {shown === 0 ? '0' : `${(offset + 1).toLocaleString()}–${(offset + shown).toLocaleString()}`}
              {total !== null && ` of ${result?.totalIsEstimate ? 'about ' : ''}${total.toLocaleString()}`}
            </span>
            <IconButton icon={ChevronRight} label="Next page" disabled={!hasNext || loading} onClick={() => void leavePage(() => setPage(page + 1))} />
            <Select aria-label="Rows per page" value={pageSize} onChange={(event) => { const size = Number(event.target.value); void leavePage(() => { setPage(0); setPageSize(size); }); }} className="ml-auto !h-6">
              {PAGE_SIZES.map((size) => <option key={size} value={size}>{size} per page</option>)}
            </Select>
          </div>
        </>
      )}
      {addingDocument && (
        <AddDocument
          onClose={() => setAddingDocument(false)}
          onAdd={async (values) => {
            await api.mutate(connection.id, tab.ref, [{ kind: 'insert', values }]);
            toast('Document added');
            if (pendingCount === 0) setVersion((current) => current + 1);
          }}
        />
      )}
    </div>
  );
}
