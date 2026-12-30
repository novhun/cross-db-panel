import { ArrowLeftRight, ArrowRight, CheckCircle2, Download } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { DB_TYPES, ENGINES } from '../lib/engines';
import type { BackupFormat, Connection, DbType, TransferResult } from '../lib/types';
import { databaseKey, errorMessage, useApp } from '../store/app.store';
import { Button, EngineBadge, ErrorText, LoadingBar, Modal, Select, Spinner } from './ui';

interface Target {
  connection: Connection;
  database: string;
  mode: 'transfer' | 'convert';
}

const isSqlType = (type: DbType) => type === 'postgres' || type === 'mysql' || type === 'sqlite';

function formatDuration(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(2)} s`;
}

const EMPTY_CONNECTIONS: Connection[] = [];

export function TransferDialog({ target }: { target: Target }) {
  const { connection: source, database: sourceDb } = target;
  const connections = useApp((state) => state.connections) ?? EMPTY_CONNECTIONS;
  const databasesMap = useApp((state) => state.databases);
  const sourceKey = databaseKey(source.id, sourceDb);
  const loadedObjects = useApp((state) => state.objects[sourceKey]);
  const { set, connect, loadObjects, confirm, toast, withLoading } = useApp.getState();

  const writableTargets = connections.filter((c) => !c.readOnly);
  const defaultTargetConn = writableTargets.find((c) => c.id !== source.id) ?? writableTargets[0] ?? null;

  const [mode, setMode] = useState<'transfer' | 'convert'>(writableTargets.length > 0 ? target.mode : 'convert');
  const [targetConnId, setTargetConnId] = useState<string>(defaultTargetConn?.id ?? '');
  const [targetDb, setTargetDb] = useState<string>('');
  const [loadingTargetDbs, setLoadingTargetDbs] = useState(false);

  const defaultConvertEngine: DbType = source.type === 'postgres' ? 'mysql' : 'postgres';
  const [targetEngine, setTargetEngine] = useState<DbType>(defaultConvertEngine);
  const [format, setFormat] = useState<BackupFormat>(isSqlType(defaultConvertEngine) ? 'sql' : 'json');

  const [includeSchema, setIncludeSchema] = useState(true);
  const [includeData, setIncludeData] = useState(true);
  const [dropExisting, setDropExisting] = useState(false);
  const [continueOnError, setContinueOnError] = useState(false);
  const [selectSpecific, setSelectSpecific] = useState(false);
  const [selectedObjects, setSelectedObjects] = useState<Set<string>>(new Set());

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<TransferResult | null>(null);

  const targetConn = writableTargets.find((c) => c.id === targetConnId) ?? null;
  const targetDbs = targetConn ? (databasesMap[targetConn.id] ?? []) : [];
  const sourceDbLabel = source.type === 'redis' ? `db${sourceDb}` : sourceDb;

  const close = () => !busy && set({ transferDialog: null });

  // Ensure target connection's database list is loaded when picked.
  useEffect(() => {
    if (mode !== 'transfer' || !targetConn) return;
    if (databasesMap[targetConn.id]) {
      setTargetDb((curr) => {
        const list = databasesMap[targetConn.id] ?? [];
        if (curr && list.includes(curr)) return curr;
        const preferred = list.find((db) => !(targetConn.id === source.id && db === sourceDb));
        return preferred ?? list[0] ?? '';
      });
      return;
    }
    let active = true;
    setLoadingTargetDbs(true);
    void connect(targetConn.id).finally(() => {
      if (!active) return;
      setLoadingTargetDbs(false);
      const list = useApp.getState().databases[targetConn.id] ?? [];
      const preferred = list.find((db) => !(targetConn.id === source.id && db === sourceDb));
      setTargetDb(preferred ?? list[0] ?? '');
    });
    return () => {
      active = false;
    };
  }, [mode, targetConn, databasesMap, connect, source.id, sourceDb]);

  useEffect(() => {
    if (selectSpecific && !loadedObjects?.objects && !loadedObjects?.loading) {
      void loadObjects(source.id, sourceDb);
    }
  }, [selectSpecific, loadedObjects, loadObjects, source.id, sourceDb]);

  const objectNames = (loadedObjects?.objects ?? [])
    .filter((obj) => obj.kind !== 'view')
    .map((obj) => (obj.schema && source.type === 'postgres' ? `${obj.schema}.${obj.name}` : obj.name));

  const switchTargetEngine = (next: DbType) => {
    setTargetEngine(next);
    setFormat((curr) => {
      if (curr === 'zip' || curr === 'gz') return curr;
      return isSqlType(next) ? 'sql' : 'json';
    });
  };

  const runLiveTransfer = async () => {
    if (!targetConn || !targetDb) {
      setError('Select a target connection and database.');
      return;
    }
    if (targetConn.id === source.id && targetDb === sourceDb) {
      setError('Source and target database cannot be the same.');
      return;
    }
    if (!includeSchema && !includeData) {
      setError('Select at least schema or data to transfer.');
      return;
    }
    if (selectSpecific && selectedObjects.size === 0) {
      setError('Select at least one object to transfer.');
      return;
    }
    const targetLabel = targetConn.type === 'redis' ? `db${targetDb}` : targetDb;
    const ok = await confirm({
      title: `Transfer ${sourceDbLabel} → ${targetConn.name} (${targetLabel})?`,
      message: `CrossData will convert from ${ENGINES[source.type].label} to ${ENGINES[targetConn.type].label} and write into ${targetConn.name} / ${targetLabel}.${dropExisting ? ' Existing target objects with matching names will be dropped.' : ''}`,
      confirmLabel: 'Yes, start transfer',
      cancelLabel: 'No',
      tone: dropExisting ? 'danger' : 'primary',
    });
    if (!ok) return;

    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const summary = await withLoading(`Transferring ${sourceDbLabel} → ${targetConn.name}…`, () =>
        api.transferLive({
          sourceConnectionId: source.id,
          sourceDatabase: sourceDb,
          targetConnectionId: targetConn.id,
          targetDatabase: targetDb,
          includeSchema,
          includeData,
          dropExisting,
          continueOnError,
          ...(selectSpecific && { objects: [...selectedObjects] }),
        }),
      );
      setResult(summary);
      const targetKey = databaseKey(targetConn.id, targetDb);
      useApp.setState((state) => ({
        columns: Object.fromEntries(Object.entries(state.columns).filter(([k]) => k !== targetKey)),
      }));
      void loadObjects(targetConn.id, targetDb);
      toast(`Transferred ${summary.tables.length} object(s) to ${targetConn.name}`);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  };

  const runConvertDownload = async () => {
    if (!includeSchema && !includeData) {
      setError('Select at least schema or data to convert.');
      return;
    }
    if (selectSpecific && selectedObjects.size === 0) {
      setError('Select at least one object to convert.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const downloaded = await withLoading(`Converting ${sourceDbLabel} to ${ENGINES[targetEngine].label}…`, () =>
        api.convertExport(source.id, {
          database: sourceDb,
          targetType: targetEngine,
          format,
          includeSchema,
          includeData,
          dropExisting,
          ...(selectSpecific && { objects: [...selectedObjects] }),
        }),
      );
      const url = URL.createObjectURL(downloaded.blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = downloaded.filename;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast(`Downloaded ${downloaded.filename} (${downloaded.objects} objects, ${downloaded.records.toLocaleString()} records)`);
      set({ transferDialog: null });
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  };

  const activeTargetType = mode === 'transfer' ? (targetConn?.type ?? source.type) : targetEngine;
  const convertFormats: { id: BackupFormat; label: string }[] = isSqlType(targetEngine)
    ? [
        { id: 'sql', label: '.sql' },
        { id: 'zip', label: '.zip' },
        { id: 'gz', label: '.sql.gz' },
      ]
    : [
        { id: 'json', label: '.json' },
        { id: 'zip', label: '.zip' },
        { id: 'gz', label: '.json.gz' },
      ];

  return (
    <Modal title="Convert & Transfer Database" onClose={close} width={600}>
      <div className="flex flex-col gap-4 p-4">
        <div className="flex items-center justify-between gap-3 rounded border border-line bg-base px-3 py-2">
          <div className="flex min-w-0 items-center gap-2">
            <EngineBadge type={source.type} size={20} />
            <div className="min-w-0">
              <div className="truncate font-medium text-ink">{source.name}</div>
              <div className="truncate text-[12px] text-soft">Source: {sourceDbLabel}</div>
            </div>
          </div>
          <div role="tablist" aria-label="Transfer mode" className="flex shrink-0 rounded border border-line bg-panel p-0.5">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'transfer'}
              onClick={() => {
                setMode('transfer');
                setError(null);
              }}
              className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-[12px] font-medium ${mode === 'transfer' ? 'bg-raised text-ink' : 'text-soft hover:text-ink'}`}
            >
              <ArrowLeftRight size={13} /> Live Transfer
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'convert'}
              onClick={() => {
                setMode('convert');
                setError(null);
              }}
              className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-[12px] font-medium ${mode === 'convert' ? 'bg-raised text-ink' : 'text-soft hover:text-ink'}`}
            >
              <Download size={13} /> Convert &amp; Export
            </button>
          </div>
        </div>

        <div className="flex items-center justify-center gap-3 rounded border border-line bg-raised/50 px-3 py-2 text-[12px]">
          <span className="inline-flex items-center gap-1.5 font-medium text-ink">
            <EngineBadge type={source.type} size={16} />
            {ENGINES[source.type].label}
          </span>
          <ArrowRight size={14} className="text-accent" />
          <span className="inline-flex items-center gap-1.5 font-medium text-ink">
            <EngineBadge type={activeTargetType} size={16} />
            {ENGINES[activeTargetType].label}
          </span>
        </div>

        {mode === 'transfer' ? (
          writableTargets.length === 0 ? (
            <p className="rounded border border-line bg-base p-3 text-soft">
              Add a writable target connection first, or use <strong>Convert &amp; Export</strong> to download converted files.
            </p>
          ) : (
            <div className="grid grid-cols-2 gap-3">
              <label className="flex flex-col gap-1">
                <span className="text-soft">Target connection</span>
                <Select
                  value={targetConnId}
                  onChange={(e) => {
                    setTargetConnId(e.target.value);
                    setTargetDb('');
                    setResult(null);
                    setError(null);
                  }}
                >
                  {writableTargets.map((conn) => (
                    <option key={conn.id} value={conn.id}>
                      {conn.name} ({ENGINES[conn.type].label})
                    </option>
                  ))}
                </Select>
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-soft">Target database</span>
                {loadingTargetDbs ? (
                  <div className="flex h-7 items-center px-2"><Spinner label="Connecting…" /></div>
                ) : (
                  <Select value={targetDb} onChange={(e) => setTargetDb(e.target.value)} disabled={targetDbs.length === 0}>
                    {targetDbs.length === 0 && <option value="">No databases loaded</option>}
                    {targetDbs.map((db) => (
                      <option key={db} value={db}>
                        {targetConn?.type === 'redis' ? `db${db}` : db}
                      </option>
                    ))}
                  </Select>
                )}
              </label>
            </div>
          )
        ) : (
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <span className="text-soft">Convert to database type</span>
              <div role="radiogroup" aria-label="Target database type" className="grid grid-cols-5 gap-2">
                {DB_TYPES.map((type) => (
                  <button
                    key={type}
                    type="button"
                    role="radio"
                    aria-checked={targetEngine === type}
                    onClick={() => switchTargetEngine(type)}
                    className={`flex flex-col items-center gap-1.5 rounded border px-1 py-2.5 text-[12px] ${targetEngine === type ? 'border-accent bg-raised text-ink' : 'border-line text-soft hover:bg-hover'}`}
                  >
                    <EngineBadge type={type} size={22} />
                    {type === 'mysql' ? 'MySQL' : ENGINES[type].label}
                  </button>
                ))}
              </div>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-soft">Format:</span>
              {convertFormats.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setFormat(opt.id)}
                  className={`rounded border px-2.5 py-1 font-mono text-[12px] ${format === opt.id ? 'border-accent bg-raised text-accent' : 'border-line text-soft hover:bg-hover'}`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="flex flex-wrap gap-x-6 gap-y-2">
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={includeSchema} onChange={(e) => setIncludeSchema(e.target.checked)} className="accent-accent" />
            Convert schema / tables
          </label>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={includeData} onChange={(e) => setIncludeData(e.target.checked)} className="accent-accent" />
            Transfer data
          </label>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={dropExisting} onChange={(e) => setDropExisting(e.target.checked)} className="accent-accent" />
            Drop / replace existing target objects
          </label>
          {mode === 'transfer' && (
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={continueOnError} onChange={(e) => setContinueOnError(e.target.checked)} className="accent-accent" />
              Continue on error
            </label>
          )}
        </div>

        <div className="flex flex-col gap-2">
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={selectSpecific} onChange={(e) => setSelectSpecific(e.target.checked)} className="accent-accent" />
            Transfer specific objects only
          </label>
          {selectSpecific && (
            <div className="flex flex-col gap-1.5 rounded border border-line bg-base p-2.5">
              <div className="flex items-center justify-between text-[12px] text-soft">
                <span>{selectedObjects.size} of {objectNames.length} selected</span>
                <div className="flex gap-2">
                  <button type="button" onClick={() => setSelectedObjects(new Set(objectNames))} className="text-accent hover:underline">Select all</button>
                  <button type="button" onClick={() => setSelectedObjects(new Set())} className="text-soft hover:text-ink hover:underline">Clear</button>
                </div>
              </div>
              {loadedObjects?.loading && !loadedObjects.objects ? (
                <Spinner label="Loading objects…" />
              ) : (
                <div className="grid max-h-32 grid-cols-2 gap-1 overflow-y-auto pr-1">
                  {objectNames.map((name) => (
                    <label key={name} className="flex items-center gap-1.5 truncate rounded px-1 py-0.5 text-[12px] hover:bg-raised">
                      <input
                        type="checkbox"
                        checked={selectedObjects.has(name)}
                        onChange={(e) =>
                          setSelectedObjects((prev) => {
                            const next = new Set(prev);
                            if (e.target.checked) next.add(name);
                            else next.delete(name);
                            return next;
                          })
                        }
                        className="accent-accent"
                      />
                      <span className="truncate font-mono">{name}</span>
                    </label>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {result && (
          <div className="flex flex-col gap-2 rounded border border-good/40 bg-good/10 p-3 text-[12px]">
            <div className="flex items-center gap-1.5 font-medium text-good">
              <CheckCircle2 size={14} />
              Transfer completed in {formatDuration(result.durationMs)}
            </div>
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-ink">
              <span>Tables/Objects: <strong>{result.tables.length}</strong></span>
              <span>Records copied: <strong>{result.insertedRecords.toLocaleString()}</strong></span>
            </div>
            {result.tables.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {result.tables.map((t) => (
                  <span key={t.name} className="rounded border border-line bg-base px-1.5 py-0.5 font-mono text-[11px] text-soft">
                    {t.name}: {t.records}
                  </span>
                ))}
              </div>
            )}
            {result.warnings.length > 0 && (
              <div className="max-h-24 overflow-y-auto rounded border border-warn/30 bg-base p-2 font-mono text-[11px] text-warn">
                {result.warnings.map((w, i) => <div key={i}>{w}</div>)}
              </div>
            )}
          </div>
        )}

        {busy && (
          <LoadingBar
            label={
              mode === 'transfer'
                ? `Transferring ${sourceDbLabel} → ${targetConn?.name ?? 'target'}…`
                : `Converting ${sourceDbLabel} to ${ENGINES[targetEngine].label}…`
            }
          />
        )}
        {error && <ErrorText>{error}</ErrorText>}
      </div>

      <div className="flex items-center justify-end gap-2 border-t border-line px-4 py-3">
        <Button onClick={close} disabled={busy}>{result ? 'Done' : 'Cancel'}</Button>
        {mode === 'transfer' ? (
          <Button
            variant="primary"
            icon={ArrowLeftRight}
            busy={busy}
            disabled={!targetConn || !targetDb || loadingTargetDbs}
            onClick={() => void runLiveTransfer()}
          >
            Start transfer
          </Button>
        ) : (
          <Button variant="primary" icon={Download} busy={busy} onClick={() => void runConvertDownload()}>
            Convert &amp; download
          </Button>
        )}
      </div>
    </Modal>
  );
}
