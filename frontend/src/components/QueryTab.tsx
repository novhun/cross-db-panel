import Editor, { type OnMount } from '@monaco-editor/react';
import { AlignLeft, Play, Square } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { formatDialect, mysql, postgresql, sqlite } from 'sql-formatter';
import { api } from '../lib/api';
import { ENGINES } from '../lib/engines';
import { monaco, registerSchema } from '../lib/monaco';
import type { Connection, QueryResponse } from '../lib/types';
import { databaseKey, errorMessage, useApp, type Tab } from '../store/app.store';
import { ResultPanel } from './ResultPanel';
import { Button, EmptyState, LoadingBar, Select, Spinner, useDrag } from './ui';

function isDestructiveQuery(text: string): boolean {
  const cleaned = text.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, ' ');
  return /\b(drop\s+(?:database|schema|table|view|index|trigger)|truncate\s+table|flushdb|flushall)\b/i.test(cleaned) ||
    /\.(dropDatabase|drop)\s*\(/i.test(cleaned) ||
    (/\bdelete\s+from\b/i.test(cleaned) && !/\bwhere\b/i.test(cleaned));
}

const DIALECTS = { mysql, postgresql, sqlite };
const ROW_LIMITS = [100, 1000, 5000, 10_000];
const TIMEOUTS = [10, 30, 60, 300];
const isMac = navigator.platform.startsWith('Mac');

export default function QueryTab({ tab, connection }: { tab: Extract<Tab, { kind: 'query' }>; connection: Connection }) {
  const theme = useApp((state) => state.theme);
  const maxRows = useApp((state) => state.maxRows);
  const timeoutMs = useApp((state) => state.timeoutMs);
  const databases = useApp((state) => state.databases[connection.id]);
  const status = useApp((state) => state.statuses[connection.id]);
  const { set, updateQueryTab, connect, loadColumns, loadObjects, toast, confirm, withLoading } = useApp.getState();
  const engine = ENGINES[connection.type];
  // PostgreSQL connects to a "postgres" database by default. Elsewhere the first one is a fair guess.
  const database = tab.database || (connection.type === 'postgres' && databases?.includes('postgres') ? 'postgres' : '') || databases?.[0] || '';

  const [response, setResponse] = useState<{ id: string; data: QueryResponse } | null>(null);
  const [runningId, setRunningId] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [editorHeight, setEditorHeight] = useState(240);
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const startResize = useDrag((_, dy) => setEditorHeight((current) => Math.min(window.innerHeight - 220, Math.max(80, current + dy))));

  useEffect(() => {
    if (!status) void connect(connection.id);
  }, [status, connect, connection.id]);

  useEffect(() => {
    if (database && status?.state === 'connected') void loadColumns(connection.id, database);
  }, [connection.id, database, status, loadColumns]);

  const modelPath = `query/${tab.id}`;
  useEffect(() => {
    const uri = monaco.Uri.parse(modelPath).toString();
    const unregister = registerSchema(uri, () => useApp.getState().columns[databaseKey(connection.id, database)] ?? []);
    return () => unregister();
  }, [modelPath, connection.id, database]);

  const run = async () => {
    const editor = editorRef.current;
    if (!editor || runningId) return;
    const selection = editor.getSelection();
    const selected = selection && !selection.isEmpty() ? editor.getModel()?.getValueInRange(selection) : '';
    const text = selected?.trim() ? selected : editor.getValue();
    if (!text.trim()) return;
    if (isDestructiveQuery(text)) {
      const ok = await confirm({
        title: 'Run destructive query?',
        message: `This query contains a DROP, TRUNCATE, FLUSH, or unfiltered DELETE statement on ${connection.name}${database ? ` (${database})` : ''}. Do you want to run it?`,
        confirmLabel: 'Yes, run query',
        cancelLabel: 'No',
        tone: 'danger',
      });
      if (!ok) return;
    }
    const queryId = crypto.randomUUID();
    setRunningId(queryId);
    setCancelling(false);
    try {
      const data = await withLoading(`Running query on ${connection.name}…`, () =>
        api.query(connection.id, { queryId, database, text, maxRows, timeoutMs }),
      );
      setResponse({ id: queryId, data });
      // The script may have changed the schema, so refresh what the sidebar shows.
      if (/\b(create|drop|alter|rename|insert|del|set|flushdb)/i.test(text)) {
        const key = databaseKey(connection.id, database);
        useApp.setState((state) => ({ columns: Object.fromEntries(Object.entries(state.columns).filter(([name]) => name !== key)) }));
        void loadColumns(connection.id, database);
        if (useApp.getState().objects[key]) void loadObjects(connection.id, database);
      }
    } catch (error) {
      setResponse({ id: queryId, data: { results: [], notices: [], durationMs: 0, error: { message: errorMessage(error) } } });
    }
    setRunningId(null);
  };
  // Editor commands are registered once, so they reach the latest version through a ref.
  const runRef = useRef(run);
  runRef.current = run;

  const format = () => {
    const editor = editorRef.current;
    const model = editor?.getModel();
    if (!editor || !model || !engine.formatter) return;
    try {
      const text = formatDialect(model.getValue(), { dialect: DIALECTS[engine.formatter], keywordCase: 'upper', tabWidth: 2 });
      // An edit, unlike setValue, can be undone.
      editor.pushUndoStop();
      editor.executeEdits('format', [{ range: model.getFullModelRange(), text }]);
      editor.pushUndoStop();
      // One long line may have left the editor scrolled to the right.
      editor.setPosition({ lineNumber: 1, column: 1 });
      editor.setScrollPosition({ scrollTop: 0, scrollLeft: 0 });
      editor.focus();
    } catch (error) {
      toast(`Could not format this. ${errorMessage(error).split('\n')[0]}`, 'error');
    }
  };
  const formatRef = useRef(format);
  formatRef.current = format;

  const onMount: OnMount = (editor) => {
    editorRef.current = editor;
    // addAction is scoped to this editor. addCommand would act on the last one created.
    editor.addAction({ id: 'crossdb.run', label: 'Run query', keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter], run: () => void runRef.current() });
    if (engine.formatter) {
      editor.addAction({ id: 'crossdb.format', label: 'Format SQL', keybindings: [monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.KeyF], run: () => formatRef.current() });
    }
    editor.focus();
  };

  const cancel = async () => {
    if (!runningId) return;
    setCancelling(true);
    await api.cancelQuery(runningId).catch((error) => toast(errorMessage(error), 'error'));
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-9 shrink-0 items-center gap-1.5 border-b border-line px-2">
        {runningId ? (
          <Button icon={Square} onClick={() => void cancel()} disabled={cancelling}>{cancelling ? 'Cancelling…' : 'Cancel'}</Button>
        ) : (
          <Button variant="primary" icon={Play} onClick={() => void run()} title={`Runs the selection, or everything (${isMac ? '⌘' : 'Ctrl+'}Enter)`}>Run</Button>
        )}
        {engine.formatter && <Button variant="ghost" icon={AlignLeft} onClick={format}>Format</Button>}
        <span className="flex-1" />
        {connection.type !== 'sqlite' && (
          <Select aria-label="Database" value={database} onChange={(event) => updateQueryTab(tab.id, { database: event.target.value })} className="max-w-48">
            {[...new Set([...(database ? [database] : []), ...(databases ?? [])])].map((name) => (
              <option key={name} value={name}>{connection.type === 'redis' ? `db${name}` : name}</option>
            ))}
          </Select>
        )}
        <Select aria-label="Row limit" value={maxRows} onChange={(event) => set({ maxRows: Number(event.target.value) })}>
          {ROW_LIMITS.map((limit) => <option key={limit} value={limit}>{limit.toLocaleString()} rows</option>)}
        </Select>
        <Select aria-label="Time limit" value={timeoutMs} onChange={(event) => set({ timeoutMs: Number(event.target.value) })}>
          {TIMEOUTS.map((seconds) => <option key={seconds} value={seconds * 1000}>{seconds < 60 ? `${seconds} s` : `${seconds / 60} min`}</option>)}
        </Select>
      </div>
      {runningId && <LoadingBar compact />}

      <div style={{ height: editorHeight }} className="shrink-0">
        <Editor
          path={modelPath}
          language={engine.language}
          theme={theme === 'dark' ? 'crossdb-dark' : 'crossdb-light'}
          defaultValue={tab.text}
          onChange={(text) => updateQueryTab(tab.id, { text: text ?? '' })}
          onMount={onMount}
          loading={<Spinner label="Loading editor…" />}
          options={{
            minimap: { enabled: false },
            fontSize: 13,
            automaticLayout: true,
            scrollBeyondLastLine: false,
            tabSize: 2,
            padding: { top: 8, bottom: 8 },
            placeholder: engine.placeholder,
            fixedOverflowWidgets: true,
            wordBasedSuggestions: 'currentDocument',
            quickSuggestions: { other: true, comments: false, strings: connection.type === 'mongodb' },
          }}
        />
      </div>
      <div onPointerDown={startResize} className="h-1 shrink-0 cursor-row-resize border-t border-line hover:bg-accent/40" />

      {runningId ? (
        <div className="p-4"><Spinner label="Running…" /></div>
      ) : response ? (
        <ResultPanel key={response.id} response={response.data} name={tab.title} />
      ) : (
        <EmptyState title={`Press ${isMac ? '⌘' : 'Ctrl+'}Enter to run. Select part of the text to run only that.`} />
      )}
    </div>
  );
}
