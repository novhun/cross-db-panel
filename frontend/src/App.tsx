import { Moon, Plus, SquareTerminal, Sun, Table2, X } from 'lucide-react';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { AuthGate } from './components/AuthGate';
import { BackupRestoreDialog } from './components/BackupRestoreDialog';
import { ConnectionDialog } from './components/ConnectionDialog';
import { MenuBar } from './components/MenuBar';
import { ConfirmDialog, GlobalLoadingBar, Toasts } from './components/Overlays';
import { CreateDatabaseDialog, CreateObjectDialog } from './components/SchemaDialogs';
import { Sidebar } from './components/Sidebar';
import { TableTab } from './components/TableTab';
import { TransferDialog } from './components/TransferDialog';
import { Button, EmptyState, EngineBadge, IconButton, Spinner, useDrag } from './components/ui';
import { useApp } from './store/app.store';

// Monaco is most of the bundle, so it loads with the first query tab.
const QueryTab = lazy(() => import('./components/QueryTab'));

function TabBar() {
  const tabs = useApp((state) => state.tabs);
  const activeTabId = useApp((state) => state.activeTabId);
  const dirtyTabs = useApp((state) => state.dirtyTabs);
  const connections = useApp((state) => state.connections);
  const { set, closeTab, closeAllTables, closeAllTabs, openQuery } = useApp.getState();
  const activeTab = tabs.find((tab) => tab.id === activeTabId);
  const hasTableTabs = tabs.some((tab) => tab.kind === 'table');
  const bar = useRef<HTMLDivElement>(null);
  useEffect(() => {
    bar.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  }, [activeTabId]);

  if (tabs.length === 0) return null;
  return (
    <div className="flex h-9 shrink-0 items-center border-b border-line bg-panel">
      <div ref={bar} role="tablist" aria-label="Open tabs" className="flex h-full min-w-0 overflow-x-auto [scrollbar-width:none]">
        {tabs.map((tab) => {
          const connection = connections?.find((candidate) => candidate.id === tab.connectionId);
          const isActive = tab.id === activeTabId;
          const Icon = tab.kind === 'query' ? SquareTerminal : Table2;
          return (
            <div
              key={tab.id}
              onAuxClick={(event) => event.button === 1 && void closeTab(tab.id)}
              className={`group flex max-w-56 shrink-0 items-center border-r border-line pr-1 ${isActive ? 'bg-base text-ink' : 'text-soft hover:bg-raised'}`}
            >
              <button
                type="button"
                role="tab"
                aria-selected={isActive}
                title={`${tab.title} on ${connection?.name ?? ''}`}
                onClick={() => set({ activeTabId: tab.id })}
                className="flex h-full min-w-0 items-center gap-1.5 pr-1 pl-3"
              >
                {connection ? <EngineBadge type={connection.type} size={15} /> : null}
                <Icon size={13} className="shrink-0 text-faint" />
                <span className="truncate">{tab.title}</span>
                {dirtyTabs[tab.id] && <span title="Unsaved edits" className="size-1.5 shrink-0 rounded-full bg-warn" />}
              </button>
              <IconButton icon={X} label={`Close ${tab.title}`} className="!size-5" onClick={() => void closeTab(tab.id)} />
            </div>
          );
        })}
      </div>
      {activeTab && (
        <IconButton
          icon={Plus}
          label="New query"
          className="mx-1.5"
          onClick={() => openQuery(activeTab.connectionId, activeTab.kind === 'query' ? activeTab.database : activeTab.ref.database)}
        />
      )}
      <span className="flex-1" />
      <div className="flex shrink-0 items-center gap-1 border-l border-line px-1.5">
        {hasTableTabs && (
          <button
            type="button"
            title="Close all open table tabs"
            onClick={() => void closeAllTables()}
            className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-[11.5px] whitespace-nowrap text-soft hover:bg-hover hover:text-ink"
          >
            <Table2 size={12} className="text-faint" />
            Close tables
          </button>
        )}
        <button
          type="button"
          title="Close all open tabs"
          onClick={() => void closeAllTabs()}
          className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-[11.5px] whitespace-nowrap text-soft hover:bg-hover hover:text-ink"
        >
          <X size={12} className="text-faint" />
          Close all
        </button>
      </div>
    </div>
  );
}

function TabPanels() {
  const tabs = useApp((state) => state.tabs);
  const activeTabId = useApp((state) => state.activeTabId);
  const connections = useApp((state) => state.connections);
  // A tab loads when it is first shown, then stays alive so results and edits survive switching.
  const [visited, setVisited] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    if (activeTabId) setVisited((current) => (current.has(activeTabId) ? current : new Set([...current, activeTabId])));
  }, [activeTabId]);

  return tabs.map((tab) => {
    const connection = connections?.find((candidate) => candidate.id === tab.connectionId);
    const visible = tab.id === activeTabId;
    if (!connection || !visited.has(tab.id)) return null;
    // Remount after the connection is edited, because everything loaded may be stale.
    const key = `${tab.id}:${JSON.stringify(connection)}`;
    return (
      <div key={key} role="tabpanel" aria-label={tab.title} className={`min-h-0 flex-1 flex-col ${visible ? 'flex' : 'hidden'}`}>
        {tab.kind === 'query' ? (
          <Suspense fallback={<div className="p-4"><Spinner label="Loading editor…" /></div>}>
            <QueryTab tab={tab} connection={connection} />
          </Suspense>
        ) : (
          <TableTab tab={tab} connection={connection} visible={visible} />
        )}
      </div>
    );
  });
}

function StatusBar() {
  const theme = useApp((state) => state.theme);
  const loadingTasks = useApp((state) => state.loadingTasks);
  const activeTab = useApp((state) => state.tabs.find((tab) => tab.id === state.activeTabId));
  const connection = useApp((state) => state.connections?.find((candidate) => candidate.id === activeTab?.connectionId));
  const status = useApp((state) => (connection ? state.statuses[connection.id] : undefined));
  const { set } = useApp.getState();
  const database = activeTab?.kind === 'query' ? activeTab.database : activeTab?.ref.database;
  const currentTask = loadingTasks[loadingTasks.length - 1];
  return (
    <footer className="flex h-7 shrink-0 items-center gap-3 border-t border-line bg-panel px-3 text-[12px] text-soft">
      {connection ? (
        <>
          <span className="flex items-center gap-1.5">
            <span className={`size-2 rounded-full ${status?.state === 'connected' ? 'bg-good' : status?.state === 'error' ? 'bg-bad' : 'bg-faint'}`} />
            {connection.name}
          </span>
          {database && connection.type !== 'sqlite' && <span>{connection.type === 'redis' ? `db${database}` : database}</span>}
          {status?.state === 'connected' && <span className="text-faint">{status.version}</span>}
          {connection.readOnly && <span className="text-warn">Read-only</span>}
        </>
      ) : (
        <span className="flex items-center gap-1.5 text-faint">
          <img src="/icon.svg" alt="" className="size-3.5 rounded-[3px]" />
          CrossData
        </span>
      )}
      <span className="flex-1" />
      {currentTask && <Spinner label={currentTask.label} />}
      <IconButton icon={theme === 'dark' ? Sun : Moon} label={theme === 'dark' ? 'Use light theme' : 'Use dark theme'} onClick={() => set({ theme: theme === 'dark' ? 'light' : 'dark' })} />
    </footer>
  );
}

export function App() {
  const theme = useApp((state) => state.theme);
  const sidebarWidth = useApp((state) => state.sidebarWidth);
  const editing = useApp((state) => state.editing);
  const backupDialog = useApp((state) => state.backupDialog);
  const createDbDialog = useApp((state) => state.createDbDialog);
  const createObjectDialog = useApp((state) => state.createObjectDialog);
  const transferDialog = useApp((state) => state.transferDialog);
  const auth = useApp((state) => state.auth);
  const connections = useApp((state) => state.connections);
  const loadError = useApp((state) => state.loadError);
  const hasTabs = useApp((state) => state.tabs.length > 0);
  const hasUnsaved = useApp((state) => Object.values(state.dirtyTabs).some(Boolean));
  const { set, loadAuth } = useApp.getState();
  const startResize = useDrag((dx) => set({ sidebarWidth: Math.min(600, Math.max(180, useApp.getState().sidebarWidth + dx)) }));

  useEffect(() => {
    void loadAuth();
  }, [loadAuth]);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  useEffect(() => {
    if (!hasUnsaved) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [hasUnsaved]);

  if (!auth && !loadError) {
    return (
      <div className="flex h-full items-center justify-center bg-base">
        <Spinner label="Loading…" />
      </div>
    );
  }

  if (auth && !auth.authenticated) {
    return (
      <AuthGate
        auth={auth}
        onAuthenticated={async () => {
          await loadAuth();
        }}
      />
    );
  }

  const isSso = auth?.authMode === 'sso';

  return (
    <div className="flex h-full flex-col">
      <MenuBar />
      <GlobalLoadingBar />
      <div className="flex min-h-0 flex-1">
        <div style={{ width: sidebarWidth }} className="relative shrink-0 border-r border-line">
          <Sidebar />
          <span onPointerDown={startResize} className="absolute inset-y-0 -right-1 z-30 w-2 cursor-col-resize hover:bg-accent/40" />
        </div>
        <main className="flex min-w-0 flex-1 flex-col">
          <TabBar />
          <TabPanels />
          {!hasTabs && connections && (
            <EmptyState
              graphic={
                <img
                  src="/logo.jpg"
                  alt="CrossData — Universal Database Manager"
                  className="size-44 rounded-2xl border border-line object-cover shadow-lg"
                />
              }
              title={connections.length > 0 ? 'Open a table from the sidebar, or start a query on a connection.' : 'Add a PostgreSQL, MySQL, SQLite, MongoDB or Redis connection to begin.'}
            >
              {connections.length === 0 && !isSso && <Button variant="primary" icon={Plus} onClick={() => set({ editing: 'new' })}>New connection</Button>}
            </EmptyState>
          )}
        </main>
      </div>
      <StatusBar />
      {editing && <ConnectionDialog connection={editing === 'new' ? null : editing} />}
      {backupDialog && <BackupRestoreDialog target={backupDialog} />}
      {createDbDialog && <CreateDatabaseDialog connection={createDbDialog} />}
      {createObjectDialog && <CreateObjectDialog target={createObjectDialog} />}
      {transferDialog && <TransferDialog target={transferDialog} />}
      <ConfirmDialog />
      <Toasts />
    </div>
  );
}
