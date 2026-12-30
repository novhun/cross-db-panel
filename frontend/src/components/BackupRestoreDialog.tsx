import { Archive, CheckCircle2, Download, FileCode2, FileUp, Lock, Upload, X } from 'lucide-react';
import { useEffect, useRef, useState, type DragEvent } from 'react';
import { api } from '../lib/api';
import type { BackupFormat, Connection, RestoreResult } from '../lib/types';
import { databaseKey, errorMessage, useApp } from '../store/app.store';
import { Button, EngineBadge, ErrorText, LoadingBar, Modal, Spinner } from './ui';

interface Target {
  connection: Connection;
  database: string;
  mode: 'backup' | 'restore';
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDuration(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(2)} s`;
}

export function BackupRestoreDialog({ target }: { target: Target }) {
  const { connection, database } = target;
  const isSql = connection.type === 'postgres' || connection.type === 'mysql' || connection.type === 'sqlite';
  const isRedis = connection.type === 'redis';
  const dbLabel = isRedis ? `db${database}` : database;

  const { set, toast, confirm, loadObjects, withLoading } = useApp.getState();
  const key = databaseKey(connection.id, database);
  const loadedObjects = useApp((state) => state.objects[key]);

  const [mode, setMode] = useState<'backup' | 'restore'>(target.mode);
  const [format, setFormat] = useState<BackupFormat>(isSql ? 'sql' : 'json');
  const [includeSchema, setIncludeSchema] = useState(!isRedis);
  const [includeData, setIncludeData] = useState(true);
  const [dropExisting, setDropExisting] = useState(false);
  const [selectSpecific, setSelectSpecific] = useState(false);
  const [selectedObjects, setSelectedObjects] = useState<Set<string>>(new Set());

  const [file, setFile] = useState<File | null>(null);
  const [dragging, setDragging] = useState(false);
  const [continueOnError, setContinueOnError] = useState(false);
  const [restoreDrop, setRestoreDrop] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [restoreSummary, setRestoreSummary] = useState<RestoreResult | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const close = () => {
    if (!busy) set({ backupDialog: null });
  };

  useEffect(() => {
    if (selectSpecific && !loadedObjects?.objects && !loadedObjects?.loading) {
      void loadObjects(connection.id, database);
    }
  }, [selectSpecific, loadedObjects, loadObjects, connection.id, database]);

  const objectNames = (loadedObjects?.objects ?? []).map((obj) =>
    obj.schema && connection.type === 'postgres' ? `${obj.schema}.${obj.name}` : obj.name,
  );

  const formatOptions: { id: BackupFormat; label: string; ext: string; hint: string }[] = isSql
    ? [
        { id: 'sql', label: 'SQL Script', ext: '.sql', hint: 'Plain SQL schema & inserts' },
        { id: 'zip', label: 'ZIP Archive', ext: '.zip', hint: 'Compressed SQL + manifest' },
        { id: 'gz', label: 'Gzip SQL', ext: '.sql.gz', hint: 'Single gzipped SQL stream' },
      ]
    : [
        { id: 'json', label: 'JSON Backup', ext: '.json', hint: 'Structured backup with types' },
        { id: 'zip', label: 'ZIP Archive', ext: '.zip', hint: 'Compressed files + manifest' },
        { id: 'gz', label: 'Gzip JSON', ext: '.json.gz', hint: 'Single gzipped JSON stream' },
      ];

  const runBackup = async () => {
    if (!includeSchema && !includeData) {
      setError('Select at least schema or data to export.');
      return;
    }
    if (selectSpecific && selectedObjects.size === 0) {
      setError('Select at least one object, or switch back to backing up everything.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await withLoading(`Backing up ${dbLabel}…`, () =>
        api.backup(connection.id, {
          database,
          format,
          includeSchema: isRedis ? false : includeSchema,
          includeData,
          dropExisting: isSql && dropExisting,
          ...(selectSpecific && { objects: [...selectedObjects] }),
        }),
      );
      const url = URL.createObjectURL(result.blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = result.filename;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast(`Downloaded ${result.filename} (${result.objects} objects, ${result.records.toLocaleString()} records)`);
      set({ backupDialog: null });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const runRestore = async () => {
    if (!file) {
      setError('Choose a backup file to restore.');
      return;
    }
    const ok = await confirm({
      title: `Restore into ${dbLabel}?`,
      message: `This will run “${file.name}” against ${connection.name} (${dbLabel}) and may modify or overwrite existing data.`,
      confirmLabel: 'Yes, restore database',
      cancelLabel: 'No',
      tone: 'danger',
    });
    if (!ok) return;

    setBusy(true);
    setError(null);
    setRestoreSummary(null);
    try {
      const summary = await withLoading(`Restoring ${file.name} into ${dbLabel}…`, () =>
        api.restore(connection.id, {
          database,
          file,
          continueOnError,
          dropExisting: restoreDrop,
        }),
      );
      setRestoreSummary(summary);
      useApp.setState((state) => ({
        columns: Object.fromEntries(Object.entries(state.columns).filter(([k]) => k !== key)),
      }));
      void loadObjects(connection.id, database);
      toast(`Restored into ${dbLabel} in ${formatDuration(summary.durationMs)}`);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    const dropped = event.dataTransfer.files[0];
    if (dropped) {
      setFile(dropped);
      setError(null);
      setRestoreSummary(null);
    }
  };

  const accept = isSql ? '.sql,.zip,.gz' : '.json,.zip,.gz';

  return (
    <Modal title="Backup & Restore" onClose={close} width={560}>
      <div className="flex flex-col gap-4 p-4">
        <div className="flex items-center justify-between gap-3 rounded border border-line bg-base px-3 py-2">
          <div className="flex min-w-0 items-center gap-2">
            <EngineBadge type={connection.type} size={20} />
            <div className="min-w-0">
              <div className="truncate font-medium text-ink">{connection.name}</div>
              <div className="truncate text-[12px] text-soft">Database: {dbLabel}</div>
            </div>
          </div>
          <div role="tablist" aria-label="Mode" className="flex shrink-0 rounded border border-line bg-panel p-0.5">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'backup'}
              onClick={() => {
                setMode('backup');
                setError(null);
              }}
              className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-[12px] font-medium ${mode === 'backup' ? 'bg-raised text-ink' : 'text-soft hover:text-ink'}`}
            >
              <Download size={13} /> Backup
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'restore'}
              onClick={() => {
                setMode('restore');
                setError(null);
              }}
              className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-[12px] font-medium ${mode === 'restore' ? 'bg-raised text-ink' : 'text-soft hover:text-ink'}`}
            >
              <Upload size={13} /> Restore
            </button>
          </div>
        </div>

        {mode === 'backup' ? (
          <>
            <div className="flex flex-col gap-1.5">
              <span className="text-soft">Export format</span>
              <div role="radiogroup" aria-label="Export format" className="grid grid-cols-3 gap-2">
                {formatOptions.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    role="radio"
                    aria-checked={format === opt.id}
                    onClick={() => setFormat(opt.id)}
                    className={`flex flex-col items-start gap-1 rounded border p-2.5 text-left ${format === opt.id ? 'border-accent bg-raised' : 'border-line hover:bg-hover'}`}
                  >
                    <div className="flex items-center gap-1.5 font-medium text-ink">
                      {opt.id === 'zip' ? <Archive size={13} className="text-accent" /> : <FileCode2 size={13} className="text-accent" />}
                      {opt.label}
                    </div>
                    <span className="font-mono text-[11px] text-accent">{opt.ext}</span>
                    <span className="text-[11px] text-faint">{opt.hint}</span>
                  </button>
                ))}
              </div>
            </div>

            <div className="flex flex-wrap gap-x-6 gap-y-2">
              {!isRedis && (
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={includeSchema}
                    onChange={(event) => setIncludeSchema(event.target.checked)}
                    className="accent-accent"
                  />
                  Include {isSql ? 'schema (DDL, indexes, views)' : 'indexes'}
                </label>
              )}
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={includeData}
                  onChange={(event) => setIncludeData(event.target.checked)}
                  className="accent-accent"
                />
                Include data
              </label>
              {isSql && (
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={dropExisting}
                    onChange={(event) => setDropExisting(event.target.checked)}
                    className="accent-accent"
                  />
                  Include DROP statements
                </label>
              )}
            </div>

            <div className="flex flex-col gap-2">
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={selectSpecific}
                  onChange={(event) => setSelectSpecific(event.target.checked)}
                  className="accent-accent"
                />
                Export specific {isRedis ? 'keys' : connection.type === 'mongodb' ? 'collections' : 'tables / views'} only
              </label>

              {selectSpecific && (
                <div className="flex flex-col gap-1.5 rounded border border-line bg-base p-2.5">
                  <div className="flex items-center justify-between text-[12px] text-soft">
                    <span>{selectedObjects.size} of {objectNames.length} selected</span>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={() => setSelectedObjects(new Set(objectNames))}
                        className="text-accent hover:underline"
                      >
                        Select all
                      </button>
                      <button
                        type="button"
                        onClick={() => setSelectedObjects(new Set())}
                        className="text-soft hover:text-ink hover:underline"
                      >
                        Clear
                      </button>
                    </div>
                  </div>
                  {loadedObjects?.loading && !loadedObjects.objects ? (
                    <div className="py-2"><Spinner label="Loading objects…" /></div>
                  ) : objectNames.length === 0 ? (
                    <p className="py-1 text-[12px] text-faint">No objects found in {dbLabel}.</p>
                  ) : (
                    <div className="grid max-h-36 grid-cols-2 gap-1 overflow-y-auto pr-1">
                      {objectNames.map((name) => (
                        <label key={name} className="flex items-center gap-1.5 truncate rounded px-1 py-0.5 text-[12px] hover:bg-raised">
                          <input
                            type="checkbox"
                            checked={selectedObjects.has(name)}
                            onChange={(event) => {
                              setSelectedObjects((prev) => {
                                const next = new Set(prev);
                                if (event.target.checked) next.add(name);
                                else next.delete(name);
                                return next;
                              });
                            }}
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
          </>
        ) : (
          <>
            {connection.readOnly && (
              <div className="flex items-center gap-2 rounded border border-warn/40 bg-warn/10 px-3 py-2 text-[12px] text-warn">
                <Lock size={14} className="shrink-0" />
                This connection is read-only. Disable read-only in connection settings to restore a backup.
              </div>
            )}

            <div
              onDragOver={(event) => {
                event.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={onDrop}
              onClick={() => fileInput.current?.click()}
              className={`flex cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border border-dashed p-6 text-center transition-colors ${
                dragging ? 'border-accent bg-accent/10' : 'border-line bg-base hover:border-soft hover:bg-raised/40'
              }`}
            >
              <input
                ref={fileInput}
                type="file"
                accept={accept}
                className="hidden"
                onChange={(event) => {
                  const picked = event.target.files?.[0] ?? null;
                  if (picked) {
                    setFile(picked);
                    setError(null);
                    setRestoreSummary(null);
                  }
                }}
              />
              {file ? (
                <div className="flex w-full items-center justify-between gap-2 rounded border border-line bg-panel px-3 py-2 text-left">
                  <div className="min-w-0">
                    <div className="truncate font-mono text-[12.5px] text-ink">{file.name}</div>
                    <div className="text-[11px] text-faint">{formatBytes(file.size)}</div>
                  </div>
                  <button
                    type="button"
                    aria-label="Remove file"
                    onClick={(event) => {
                      event.stopPropagation();
                      setFile(null);
                      if (fileInput.current) fileInput.current.value = '';
                    }}
                    className="rounded p-1 text-soft hover:bg-hover hover:text-ink"
                  >
                    <X size={14} />
                  </button>
                </div>
              ) : (
                <>
                  <FileUp size={22} className="text-accent" />
                  <div className="text-ink">Drop a backup file here, or click to browse</div>
                  <div className="text-[12px] text-faint">
                    Supports {isSql ? '.sql, .zip, and .sql.gz' : '.json, .zip, and .json.gz'} (up to 100 MB)
                  </div>
                </>
              )}
            </div>

            <div className="flex flex-wrap gap-x-6 gap-y-2">
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={continueOnError}
                  onChange={(event) => setContinueOnError(event.target.checked)}
                  className="accent-accent"
                />
                Continue on error
              </label>
              {!isSql && (
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={restoreDrop}
                    onChange={(event) => setRestoreDrop(event.target.checked)}
                    className="accent-accent"
                  />
                  Replace existing {isRedis ? 'keys' : 'collections'}
                </label>
              )}
            </div>

            {restoreSummary && (
              <div className="flex flex-col gap-2 rounded border border-good/40 bg-good/10 p-3 text-[12px]">
                <div className="flex items-center gap-1.5 font-medium text-good">
                  <CheckCircle2 size={14} />
                  Restore completed in {formatDuration(restoreSummary.durationMs)}
                </div>
                <div className="flex flex-wrap gap-x-4 gap-y-1 text-ink">
                  <span>Objects: <strong>{restoreSummary.restoredObjects}</strong></span>
                  <span>Statements: <strong>{restoreSummary.executedStatements}</strong></span>
                  <span>Records: <strong>{restoreSummary.insertedRecords.toLocaleString()}</strong></span>
                </div>
                {restoreSummary.warnings.length > 0 && (
                  <div className="max-h-28 overflow-y-auto rounded border border-warn/30 bg-base p-2 font-mono text-[11px] text-warn">
                    {restoreSummary.warnings.map((warning, index) => (
                      <div key={index}>{warning}</div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </>
        )}

        {busy && (
          <LoadingBar label={mode === 'backup' ? `Exporting ${dbLabel}…` : `Restoring ${file?.name ?? 'backup'} into ${dbLabel}…`} />
        )}
        {error && <ErrorText>{error}</ErrorText>}
      </div>

      <div className="flex items-center justify-end gap-2 border-t border-line px-4 py-3">
        <Button onClick={close} disabled={busy}>
          {restoreSummary ? 'Done' : 'Cancel'}
        </Button>
        {mode === 'backup' ? (
          <Button variant="primary" icon={Download} busy={busy} onClick={() => void runBackup()}>
            Download backup
          </Button>
        ) : (
          <Button
            variant="primary"
            icon={Upload}
            busy={busy}
            disabled={!file || connection.readOnly}
            onClick={() => void runRestore()}
          >
            Restore database
          </Button>
        )}
      </div>
    </Modal>
  );
}
