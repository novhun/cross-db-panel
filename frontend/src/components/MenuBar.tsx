import {
  ArrowLeft,
  ArrowLeftRight,
  ChevronDown,
  Database,
  Download,
  FileCode2,
  FolderPlus,
  LogOut,
  Moon,
  Plus,
  SquareTerminal,
  Sun,
  Table2,
  Trash2,
  Upload,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { Connection } from '../lib/types';
import { useApp } from '../store/app.store';
import { EngineBadge, IconButton } from './ui';

function MenuButton({
  icon: Icon,
  label,
  active,
  disabled,
  chevron,
  onClick,
}: {
  icon: LucideIcon;
  label: string;
  active?: boolean;
  disabled?: boolean;
  chevron?: boolean;
  onClick(): void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded px-2 text-[12.5px] whitespace-nowrap transition-colors disabled:pointer-events-none disabled:opacity-40 ${
        active ? 'bg-hover text-ink' : 'text-soft hover:bg-raised hover:text-ink'
      }`}
    >
      <Icon size={14} className="shrink-0 text-accent" />
      <span>{label}</span>
      {chevron && <ChevronDown size={12} className="shrink-0 text-faint" />}
    </button>
  );
}

function MenuItem({
  icon: Icon,
  label,
  hint,
  danger,
  disabled,
  onClick,
}: {
  icon: LucideIcon;
  label: string;
  hint?: string;
  danger?: boolean;
  disabled?: boolean;
  onClick(): void;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={onClick}
      className={`flex w-full items-center gap-2 rounded px-2.5 py-1.5 text-left text-[12.5px] disabled:pointer-events-none disabled:opacity-40 ${
        danger ? 'text-bad hover:bg-bad/10' : 'text-ink hover:bg-hover'
      }`}
    >
      <Icon size={14} className={danger ? 'shrink-0 text-bad' : 'shrink-0 text-soft'} />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {hint && <span className="shrink-0 text-[11px] text-faint">{hint}</span>}
    </button>
  );
}

function Dropdown({
  open,
  align = 'left',
  children,
}: {
  open: boolean;
  align?: 'left' | 'right';
  children: ReactNode;
}) {
  if (!open) return null;
  return (
    <div
      role="menu"
      className={`absolute top-full z-40 mt-1 min-w-56 rounded-md border border-line bg-panel p-1 shadow-xl ${
        align === 'right' ? 'right-0' : 'left-0'
      }`}
    >
      {children}
    </div>
  );
}

const EMPTY_CONNECTIONS: Connection[] = [];

export function MenuBar() {
  const theme = useApp((state) => state.theme);
  const auth = useApp((state) => state.auth);
  const connections = useApp((state) => state.connections) ?? EMPTY_CONNECTIONS;
  const statuses = useApp((state) => state.statuses);
  const databasesMap = useApp((state) => state.databases);
  const tabs = useApp((state) => state.tabs);
  const activeTab = useApp((state) => state.tabs.find((tab) => tab.id === state.activeTabId));
  const { set, connect, logout, openQuery, dropDatabase, closeOtherTabs, closeAllTables, closeAllTabs, toast } = useApp.getState();
  const isSso = auth?.authMode === 'sso';
  const appName = auth?.appName || 'CrossData';

  const [selectedConnId, setSelectedConnId] = useState<string>('');
  const [selectedDb, setSelectedDb] = useState<string>('');
  const [openMenu, setOpenMenu] = useState<'schema' | 'transfer' | 'tabs' | 'context' | null>(null);
  const barRef = useRef<HTMLElement>(null);

  // Follow the active tab's connection & database when switching tabs.
  useEffect(() => {
    if (!activeTab) return;
    setSelectedConnId(activeTab.connectionId);
    const tabDb = activeTab.kind === 'query' ? activeTab.database : activeTab.ref.database;
    if (tabDb) setSelectedDb(tabDb);
  }, [activeTab]);

  // Close dropdown menus on outside click or Escape.
  useEffect(() => {
    if (!openMenu) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!barRef.current?.contains(event.target as Node)) setOpenMenu(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpenMenu(null);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [openMenu]);

  const activeConnection: Connection | null =
    connections.find((c) => c.id === selectedConnId) ??
    connections.find((c) => statuses[c.id]?.state === 'connected') ??
    connections[0] ??
    null;

  const availableDbs = activeConnection ? (databasesMap[activeConnection.id] ?? []) : [];
  const activeDatabase =
    (selectedDb && availableDbs.includes(selectedDb) ? selectedDb : '') ||
    (activeConnection?.database && availableDbs.includes(activeConnection.database) ? activeConnection.database : '') ||
    availableDbs[0] ||
    activeConnection?.database ||
    (activeConnection?.type === 'sqlite' ? 'main' : activeConnection?.type === 'redis' ? '0' : '');

  const resolveContext = async (requireDatabase = true): Promise<{ connection: Connection; database: string } | null> => {
    setOpenMenu(null);
    if (!activeConnection) {
      toast('Add a database connection first.');
      set({ editing: 'new' });
      return null;
    }
    let dbs = useApp.getState().databases[activeConnection.id];
    if (!dbs) {
      const ok = await connect(activeConnection.id);
      if (!ok) {
        toast(`Could not connect to “${activeConnection.name}”.`, 'error');
        return null;
      }
      dbs = useApp.getState().databases[activeConnection.id] ?? [];
    }
    const db =
      (selectedDb && dbs.includes(selectedDb) ? selectedDb : '') ||
      (activeConnection.database && dbs.includes(activeConnection.database) ? activeConnection.database : '') ||
      dbs[0] ||
      activeConnection.database ||
      (activeConnection.type === 'sqlite' ? 'main' : activeConnection.type === 'redis' ? '0' : '');

    if (requireDatabase && !db) {
      toast(`No database available on “${activeConnection.name}”. Create a database first.`, 'error');
      return null;
    }
    setSelectedConnId(activeConnection.id);
    if (db) setSelectedDb(db);
    return { connection: activeConnection, database: db };
  };

  const supportsCreateDropDb =
    activeConnection !== null &&
    (activeConnection.type === 'postgres' || activeConnection.type === 'mysql' || activeConnection.type === 'mongodb');

  const createObjectLabel =
    activeConnection?.type === 'mongodb'
      ? 'Create Collection…'
      : activeConnection?.type === 'redis'
        ? 'Create Key…'
        : 'Create Table…';

  const activeDbDisplay = activeConnection?.type === 'redis' && activeDatabase ? `db${activeDatabase}` : activeDatabase;

  return (
    <header
      ref={barRef}
      aria-label="Main menu bar"
      className="flex h-10 shrink-0 items-center gap-1 border-b border-line bg-panel px-2.5 select-none"
    >
      {/* Brand */}
      <div className="mr-2 flex shrink-0 items-center gap-2 pr-2 border-r border-line">
        <img src="/icon.svg" alt="" className="size-5 shrink-0 rounded-[4px]" />
        <span className="text-[13.5px] font-semibold tracking-tight text-ink">
          {appName === 'CrossData' ? <>Cross<span className="text-accent">Data</span></> : appName}
        </span>
      </div>

      {/* Quick actions */}
      {!isSso && (
        <MenuButton
          icon={Plus}
          label="New Connection"
          onClick={() => {
            setOpenMenu(null);
            set({ editing: 'new' });
          }}
        />
      )}
      <MenuButton
        icon={SquareTerminal}
        label="New Query"
        disabled={connections.length === 0}
        onClick={() => {
          void resolveContext(false).then((ctx) => {
            if (ctx) openQuery(ctx.connection.id, ctx.database);
          });
        }}
      />

      <span className="mx-1 h-4 w-px shrink-0 bg-line" />

      {/* Schema menu (Create DB, Create Table/Collection/Key, Drop DB) */}
      <div className="relative">
        <MenuButton
          icon={Table2}
          label="Schema"
          chevron
          active={openMenu === 'schema'}
          onClick={() => setOpenMenu((m) => (m === 'schema' ? null : 'schema'))}
        />
        <Dropdown open={openMenu === 'schema'}>
          <MenuItem
            icon={FolderPlus}
            label="Create Database…"
            hint={activeConnection && !supportsCreateDropDb ? 'PG / MySQL / Mongo' : undefined}
            disabled={!activeConnection || activeConnection.readOnly || !supportsCreateDropDb}
            onClick={() => {
              void resolveContext(false).then((ctx) => {
                if (ctx) set({ createDbDialog: ctx.connection });
              });
            }}
          />
          <MenuItem
            icon={Table2}
            label={createObjectLabel}
            disabled={!activeConnection || activeConnection.readOnly}
            onClick={() => {
              void resolveContext(true).then((ctx) => {
                if (ctx) set({ createObjectDialog: ctx });
              });
            }}
          />
          <div className="my-1 border-t border-line" />
          <MenuItem
            icon={Trash2}
            label={activeDbDisplay ? `Drop Database “${activeDbDisplay}”…` : 'Drop Database…'}
            danger
            disabled={!activeConnection || activeConnection.readOnly || !supportsCreateDropDb || !activeDatabase}
            onClick={() => {
              void resolveContext(true).then((ctx) => {
                if (ctx) void dropDatabase(ctx.connection, ctx.database);
              });
            }}
          />
        </Dropdown>
      </div>

      {/* Backup & Restore direct buttons */}
      <MenuButton
        icon={Download}
        label="Backup"
        disabled={connections.length === 0}
        onClick={() => {
          void resolveContext(true).then((ctx) => {
            if (ctx) set({ backupDialog: { ...ctx, mode: 'backup' } });
          });
        }}
      />
      <MenuButton
        icon={Upload}
        label="Restore"
        disabled={connections.length === 0 || Boolean(activeConnection?.readOnly)}
        onClick={() => {
          void resolveContext(true).then((ctx) => {
            if (ctx) set({ backupDialog: { ...ctx, mode: 'restore' } });
          });
        }}
      />

      {/* Transfer & Convert dropdown */}
      <div className="relative">
        <MenuButton
          icon={ArrowLeftRight}
          label="Transfer / Convert"
          chevron
          active={openMenu === 'transfer'}
          disabled={connections.length === 0}
          onClick={() => setOpenMenu((m) => (m === 'transfer' ? null : 'transfer'))}
        />
        <Dropdown open={openMenu === 'transfer'}>
          {!isSso && (
            <MenuItem
              icon={ArrowLeftRight}
              label="Live Database Transfer…"
              hint="DB → DB"
              onClick={() => {
                void resolveContext(true).then((ctx) => {
                  if (ctx) set({ transferDialog: { ...ctx, mode: 'transfer' } });
                });
              }}
            />
          )}
          <MenuItem
            icon={FileCode2}
            label="Convert & Export File…"
            hint="Any engine"
            onClick={() => {
              void resolveContext(true).then((ctx) => {
                if (ctx) set({ transferDialog: { ...ctx, mode: 'convert' } });
              });
            }}
          />
        </Dropdown>
      </div>

      {/* Tabs menu (Close Other Tabs, Close All Tables, Close All Tabs) */}
      <div className="relative">
        <MenuButton
          icon={X}
          label="Tabs"
          chevron
          active={openMenu === 'tabs'}
          disabled={tabs.length === 0}
          onClick={() => setOpenMenu((m) => (m === 'tabs' ? null : 'tabs'))}
        />
        <Dropdown open={openMenu === 'tabs'}>
          <MenuItem
            icon={X}
            label="Close Other Tabs"
            disabled={!activeTab || tabs.length <= 1}
            onClick={() => {
              setOpenMenu(null);
              if (activeTab) void closeOtherTabs(activeTab.id);
            }}
          />
          <MenuItem
            icon={Table2}
            label="Close All Table Tabs"
            disabled={!tabs.some((tab) => tab.kind === 'table')}
            onClick={() => {
              setOpenMenu(null);
              void closeAllTables();
            }}
          />
          <div className="my-1 border-t border-line" />
          <MenuItem
            icon={X}
            label="Close All Tabs"
            hint={`${tabs.length}`}
            disabled={tabs.length === 0}
            onClick={() => {
              setOpenMenu(null);
              void closeAllTabs();
            }}
          />
        </Dropdown>
      </div>

      <span className="flex-1" />

      {/* Active Target Switcher */}
      {activeConnection && (
        <div className="relative">
          <button
            type="button"
            title="Active target for menu bar actions"
            onClick={() => setOpenMenu((m) => (m === 'context' ? null : 'context'))}
            className="inline-flex h-7 max-w-64 items-center gap-1.5 rounded border border-line bg-base px-2 text-[12px] text-ink hover:bg-raised"
          >
            <EngineBadge type={activeConnection.type} size={15} />
            <span className="truncate font-medium">{activeConnection.name}</span>
            {activeDbDisplay && (
              <>
                <span className="text-faint">/</span>
                <span className="truncate font-mono text-soft">{activeDbDisplay}</span>
              </>
            )}
            <ChevronDown size={12} className="shrink-0 text-faint" />
          </button>
          <Dropdown open={openMenu === 'context'} align="right">
            <div className="px-2 py-1 text-[11px] font-medium tracking-wide text-faint uppercase">Target Connection</div>
            <div className="max-h-44 overflow-y-auto">
              {connections.map((conn) => (
                <button
                  key={conn.id}
                  type="button"
                  onClick={() => {
                    setSelectedConnId(conn.id);
                    setSelectedDb('');
                    if (!databasesMap[conn.id]) void connect(conn.id);
                  }}
                  className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[12px] ${
                    conn.id === activeConnection.id ? 'bg-raised text-ink' : 'text-soft hover:bg-hover hover:text-ink'
                  }`}
                >
                  <EngineBadge type={conn.type} size={15} />
                  <span className="min-w-0 flex-1 truncate">{conn.name}</span>
                </button>
              ))}
            </div>
            {availableDbs.length > 0 && (
              <>
                <div className="my-1 border-t border-line" />
                <div className="px-2 py-1 text-[11px] font-medium tracking-wide text-faint uppercase">Target Database</div>
                <div className="max-h-44 overflow-y-auto">
                  {availableDbs.map((db) => (
                    <button
                      key={db}
                      type="button"
                      onClick={() => {
                        setSelectedDb(db);
                        setOpenMenu(null);
                      }}
                      className={`flex w-full items-center gap-2 rounded px-2 py-1 text-left font-mono text-[12px] ${
                        db === activeDatabase ? 'bg-raised text-accent' : 'text-soft hover:bg-hover hover:text-ink'
                      }`}
                    >
                      <Database size={12} className="shrink-0" />
                      <span className="truncate">{activeConnection.type === 'redis' ? `db${db}` : db}</span>
                    </button>
                  ))}
                </div>
              </>
            )}
          </Dropdown>
        </div>
      )}

      {auth?.returnUrl && (
        <a
          href={auth.returnUrl}
          className="inline-flex h-7 shrink-0 items-center gap-1 rounded px-2 text-[12px] text-soft hover:bg-raised hover:text-ink"
        >
          <ArrowLeft size={13} />
          Console
        </a>
      )}
      {auth && auth.authMode !== 'none' && (
        <IconButton icon={LogOut} label="Sign out" onClick={() => void logout()} />
      )}
      <IconButton
        icon={theme === 'dark' ? Sun : Moon}
        label={theme === 'dark' ? 'Use light theme' : 'Use dark theme'}
        onClick={() => set({ theme: theme === 'dark' ? 'light' : 'dark' })}
      />
    </header>
  );
}
