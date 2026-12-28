import { ChevronLeft, ChevronRight, PanelRight } from 'lucide-react';
import { useMemo, useState } from 'react';
import type { QueryResponse, ResultSet } from '../lib/types';
import { CellPanel } from './CellPanel';
import { DataGrid, type CellPosition, type GridRow } from './DataGrid';
import { ExportMenu } from './ExportMenu';
import { ErrorText, IconButton } from './ui';

const PAGE_SIZE = 200;
const plural = (count: number, noun: string) => `${count.toLocaleString()} ${noun}${count === 1 ? '' : 's'}`;

function ResultGrid({ result, name }: { result: ResultSet; name: string }) {
  const [active, setActive] = useState<CellPosition | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const rows = useMemo(() => result.rows.map((cells, index): GridRow => ({ id: String(index), cells, state: 'clean' })), [result]);
  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex min-w-0 flex-1 flex-col">
        <DataGrid
          columns={result.columns}
          rows={rows}
          pageSize={PAGE_SIZE}
          active={active}
          onActive={setActive}
          onOpenPanel={() => setPanelOpen(true)}
          footer={({ page, pages, setPage }) => (
            <div className="flex h-8 shrink-0 items-center gap-2 border-t border-line px-2 text-soft">
              {pages > 1 && (
                <>
                  <IconButton icon={ChevronLeft} label="Previous page" disabled={page === 0} onClick={() => setPage(page - 1)} />
                  <span className="tabular-nums">Page {page + 1} of {pages}</span>
                  <IconButton icon={ChevronRight} label="Next page" disabled={page + 1 >= pages} onClick={() => setPage(page + 1)} />
                </>
              )}
              <span>{plural(result.rows.length, 'row')}</span>
              {result.truncated && <span className="text-warn">More rows exist. Raise the row limit to load them.</span>}
              <span className="flex-1" />
              <ExportMenu name={name} columns={result.columns.map((column) => column.name)} rows={result.rows} />
              <IconButton icon={PanelRight} label="Cell value panel" active={panelOpen} onClick={() => setPanelOpen(!panelOpen)} />
            </div>
          )}
        />
      </div>
      {panelOpen && (
        <CellPanel
          column={active ? (result.columns[active.column] ?? null) : null}
          cell={active ? result.rows[Number(active.rowId)]?.[active.column] : undefined}
          onClose={() => setPanelOpen(false)}
        />
      )}
    </div>
  );
}

export function ResultPanel({ response, name }: { response: QueryResponse; name: string }) {
  const { results, error, notices, durationMs } = response;
  const grids = results.flatMap((result, index) => (result.columns.length > 0 ? [{ result, index }] : []));
  // Show the error first, otherwise the last rows returned.
  const [selected, setSelected] = useState<number | 'messages'>(error || grids.length === 0 ? 'messages' : grids.at(-1)!.index);
  const current = selected === 'messages' ? undefined : results[selected];
  const tabClass = (isActive: boolean) => `h-full border-b-2 px-3 ${isActive ? 'border-accent text-ink' : 'border-transparent text-soft hover:text-ink'}`;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-8 shrink-0 items-center overflow-x-auto border-b border-line">
        <div role="tablist" aria-label="Results" className="flex h-full">
          {grids.map(({ result, index }, position) => (
            <button key={index} type="button" role="tab" aria-selected={selected === index} onClick={() => setSelected(index)} className={`${tabClass(selected === index)} whitespace-nowrap`}>
              {grids.length === 1 ? 'Result' : `Result ${position + 1}`} <span className="text-faint">{result.rows.length}{result.truncated ? '+' : ''}</span>
            </button>
          ))}
          <button type="button" role="tab" aria-selected={selected === 'messages'} onClick={() => setSelected('messages')} className={`${tabClass(selected === 'messages')} ${error ? '!text-bad' : ''}`}>
            Messages
          </button>
        </div>
        <span className="ml-auto px-3 whitespace-nowrap text-faint tabular-nums">{durationMs.toLocaleString()} ms</span>
      </div>
      {current ? (
        <ResultGrid key={String(selected)} result={current} name={name} />
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto p-3 font-mono text-[12px] select-text">
          {results.map((result, index) => (
            <p key={index} className="text-soft">
              {index + 1}. {result.affectedRows !== null ? `${plural(result.affectedRows, 'row')} affected` : result.columns.length > 0 ? `${plural(result.rows.length, 'row')} returned` : `${result.command} done`}
            </p>
          ))}
          {notices.map((notice, index) => <p key={index} className="text-warn">{notice}</p>)}
          {error && <ErrorText>{error.code && !['CANCELLED', 'TIMEOUT', 'BAD_REQUEST'].includes(error.code) ? `${error.code}: ` : ''}{error.message}</ErrorText>}
        </div>
      )}
    </div>
  );
}
