import {
  Archive,
  ArrowLeftRight,
  ChevronRight,
  CircleAlert,
  Database,
  Eye,
  FolderPlus,
  FolderTree,
  KeyRound,
  Lock,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  SquareTerminal,
  Table2,
  Trash2,
  Unplug,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { Connection, DbObject } from '../lib/types';
import { databaseKey, useApp } from '../store/app.store';
import { Button, EngineBadge, IconButton, Input, Spinner } from './ui';

const OBJECT_ICONS: Record<DbObject['kind'], LucideIcon> = { table: Table2, view: Eye, collection: Table2, key: KeyRound };

interface RowProps {
  depth: number;
  label: string;
  icon: ReactNode;
  open?: boolean;
  active?: boolean;
  title?: string;
  detail?: ReactNode;
  actions?: ReactNode;
  onClick(): void;
}

function TreeRow({ depth, label, icon, open, active, title, detail, actions, onClick }: RowProps) {
  return (
    <div className={`group flex h-[26px] items-center pr-1 ${active ? 'bg-hover' : 'hover:bg-raised'}`}>
      <button
        type="button"
        title={title ?? label}
        aria-expanded={open}
        onClick={onClick}
        style={{ paddingLeft: 6 + depth * 14 }}
        className="flex h-full min-w-0 flex-1 items-center gap-1.5 text-left"
      >
        <ChevronRight size={12} className={`shrink-0 text-faint ${open === undefined ? 'invisible' : ''} ${open ? 'rotate-90' : ''}`} />
        {icon}
        <span className="truncate">{label}</span>
        {detail && <span className="ml-auto shrink-0 pl-2 text-[11px] text-faint group-hover:hidden">{detail}</span>}
      </button>
      {actions && <div className="hidden shrink-0 group-focus-within:flex group-hover:flex">{actions}</div>}
    </div>
  );
}

const Note = ({ depth, children }: { depth: number; children: ReactNode }) => (
  <div style={{ paddingLeft: 24 + depth * 14 }} className="py-1 pr-2 text-[12px] text-faint">
    {children}
  </div>
);

function ObjectRows({ connection, database, objects, depth }: { connection: Connection; database: string; objects: DbObject[]; depth: number }) {
  const activeTabId = useApp((state) => state.activeTabId);
  const { openTable, dropObject } = useApp.getState();
  return objects.map((object) => {
    const Icon = OBJECT_ICONS[object.kind];
    const ref = { database, name: object.name, ...(object.schema !== undefined && { schema: object.schema }) };
    const tabId = JSON.stringify([connection.id, database, object.schema ?? '', object.name]);
    return (
      <TreeRow
        key={tabId}
        depth={depth}
        label={object.name}
        icon={<Icon size={13} className="shrink-0 text-faint" />}
        active={activeTabId === tabId}
        detail={object.detail}
        onClick={() => openTable(connection.id, ref, object.kind)}
        actions={
          !connection.readOnly ? (
            <IconButton icon={Trash2} label={`Drop ${object.kind} ${object.name}`} onClick={() => void dropObject(connection, ref, object.kind)} />
          ) : undefined
        }
      />
    );
  });
}

function DatabaseNode({ connection, database, filter }: { connection: Connection; database: string; filter: string }) {
  const key = databaseKey(connection.id, database);
  const open = useApp((state) => state.expanded[key] ?? false);
  const loaded = useApp((state) => state.objects[key]);
  const expanded = useApp((state) => state.expanded);
  const { toggle, loadObjects, openQuery, dropDatabase, set } = useApp.getState();
  const isRedis = connection.type === 'redis';
  const canDropDb = !connection.readOnly && (connection.type === 'postgres' || connection.type === 'mysql' || connection.type === 'mongodb');
  const createLabel = connection.type === 'mongodb' ? 'Create collection' : isRedis ? 'Create key' : 'Create table';
  const [search, setSearch] = useState(loaded?.search ?? '');
  const searchTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => {
    if (open && !loaded) void loadObjects(connection.id, database);
  }, [open, loaded, loadObjects, connection.id, database]);

  const objects = (loaded?.objects ?? []).filter((object) => object.name.toLowerCase().includes(filter));
  const schemas = [...new Set(objects.map((object) => object.schema))].filter((schema) => schema !== undefined);
  // A single schema adds nothing to the tree.
  const grouped = schemas.length > 1 || (schemas.length === 1 && schemas[0] !== 'public');

  return (
    <>
      <TreeRow
        depth={1}
        label={isRedis ? `db${database}` : database}
        icon={<Database size={13} className="shrink-0 text-faint" />}
        open={open}
        onClick={() => toggle(key)}
        actions={
          <>
            {!connection.readOnly && (
              <IconButton
                icon={Plus}
                label={createLabel}
                onClick={() => set({ createObjectDialog: { connection, database } })}
              />
            )}
            <IconButton icon={SquareTerminal} label={`New query on ${database}`} onClick={() => openQuery(connection.id, database)} />
            <IconButton
              icon={ArrowLeftRight}
              label={`Convert / transfer ${isRedis ? `db${database}` : database}`}
              onClick={() => set({ transferDialog: { connection, database, mode: 'transfer' } })}
            />
            <IconButton
              icon={Archive}
              label={`Backup / restore ${isRedis ? `db${database}` : database}`}
              onClick={() => set({ backupDialog: { connection, database, mode: 'backup' } })}
            />
            <IconButton
              icon={RefreshCw}
              label="Refresh"
              onClick={() => {
                toggle(key, true);
                useApp.setState((state) => ({ columns: Object.fromEntries(Object.entries(state.columns).filter(([name]) => name !== key)) }));
                void loadObjects(connection.id, database);
              }}
            />
            {canDropDb && (
              <IconButton icon={Trash2} label={`Drop database ${database}`} onClick={() => void dropDatabase(connection, database)} />
            )}
          </>
        }
      />
      {open && (
        <>
          {isRedis && (
            <div className="py-1 pr-2 pl-9">
              <Input
                type="search"
                value={search}
                placeholder="Search keys"
                aria-label={`Search keys in db${database}`}
                className="h-6 w-full"
                onChange={(event) => {
                  const { value } = event.target;
                  setSearch(value);
                  clearTimeout(searchTimer.current);
                  searchTimer.current = setTimeout(() => void loadObjects(connection.id, database, value), 250);
                }}
              />
            </div>
          )}
          {grouped
            ? schemas.map((schema) => {
                const schemaKey = `${key}/${schema}`;
                const schemaOpen = expanded[schemaKey] ?? (schema === 'public' || filter !== '');
                return (
                  <div key={schema}>
                    <TreeRow
                      depth={2}
                      label={schema}
                      icon={<FolderTree size={13} className="shrink-0 text-faint" />}
                      open={schemaOpen}
                      onClick={() => toggle(schemaKey, !schemaOpen)}
                    />
                    {schemaOpen && (
                      <ObjectRows connection={connection} database={database} depth={3} objects={objects.filter((object) => object.schema === schema)} />
                    )}
                  </div>
                );
              })
            : <ObjectRows connection={connection} database={database} depth={2} objects={objects} />}
          {loaded?.loading && !loaded.objects && <Note depth={1}><Spinner label="Loading…" /></Note>}
          {loaded?.error && <Note depth={1}><span className="text-bad">{loaded.error}</span></Note>}
          {loaded?.objects && objects.length === 0 && !loaded.loading && (
            <Note depth={1}>{filter || loaded.search ? 'Nothing matches' : isRedis ? 'No keys' : connection.type === 'mongodb' ? 'No collections' : 'No tables'}</Note>
          )}
          {loaded?.truncated && <Note depth={1}>Showing the first {loaded.objects?.length} keys. Search to narrow the list.</Note>}
        </>
      )}
    </>
  );
}

function ConnectionNode({ connection, filter }: { connection: Connection; filter: string }) {
  const { id } = connection;
  const isSso = useApp((state) => state.auth?.authMode === 'sso');
  const status = useApp((state) => state.statuses[id]);
  const databases = useApp((state) => state.databases[id]);
  const open = useApp((state) => state.expanded[id] ?? false);
  const { toggle, connect, disconnect, deleteConnection, openQuery, set } = useApp.getState();

  // Reconnects a node that was left open before the page was reloaded.
  useEffect(() => {
    if (open && !status) void connect(id);
  }, [open, status, connect, id]);

  // With one database there is nothing to choose, so open it.
  useEffect(() => {
    const only = databases?.length === 1 ? databases[0] : databases?.find((name) => name === connection.database);
    const key = only === undefined ? null : databaseKey(id, only);
    if (key && useApp.getState().expanded[key] === undefined) toggle(key, true);
  }, [databases, connection.database, id, toggle]);

  return (
    <div className="pb-0.5">
      <TreeRow
        depth={0}
        label={connection.name}
        title={connection.type === 'sqlite' ? connection.filePath : connection.host ? `${connection.host}:${connection.port}` : connection.name}
        icon={
          <span className="relative">
            <EngineBadge type={connection.type} />
            {status?.state === 'connected' && <span className="absolute -right-0.5 -bottom-0.5 size-2 rounded-full border border-panel bg-good" />}
          </span>
        }
        open={open}
        detail={connection.readOnly && <Lock size={11} aria-label="Read-only" />}
        onClick={() => {
          toggle(id);
          if (!open && status?.state === 'error') void connect(id);
        }}
        actions={
          <>
            {status?.state === 'connected' && !connection.readOnly && (connection.type === 'postgres' || connection.type === 'mysql' || connection.type === 'mongodb') && (
              <IconButton icon={FolderPlus} label="Create database" onClick={() => set({ createDbDialog: connection })} />
            )}
            <IconButton icon={SquareTerminal} label="New query" onClick={() => openQuery(id)} />
            {status?.state === 'connected' && <IconButton icon={Unplug} label="Disconnect" onClick={() => void disconnect(id)} />}
            {!isSso && <IconButton icon={Pencil} label="Edit connection" onClick={() => set({ editing: connection })} />}
            {!isSso && <IconButton icon={Trash2} label="Delete connection" onClick={() => void deleteConnection(connection)} />}
          </>
        }
      />
      {open && status?.state === 'connecting' && <Note depth={0}><Spinner label="Connecting…" /></Note>}
      {open && status?.state === 'error' && (
        <Note depth={0}>
          <p className="flex gap-1.5 text-bad"><CircleAlert size={13} className="mt-0.5 shrink-0" /><span className="min-w-0 break-words">{status.message}</span></p>
          <button type="button" onClick={() => void connect(id)} className="mt-1 text-accent hover:underline">Try again</button>
        </Note>
      )}
      {open && databases?.map((database) => <DatabaseNode key={database} connection={connection} database={database} filter={filter} />)}
    </div>
  );
}

export function Sidebar() {
  const connections = useApp((state) => state.connections);
  const isSso = useApp((state) => state.auth?.authMode === 'sso');
  const loadError = useApp((state) => state.loadError);
  const { set, loadConnections } = useApp.getState();
  const [filter, setFilter] = useState('');
  return (
    <nav aria-label="Connections" className="flex h-full flex-col bg-panel">
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-line px-2">
        <div className="relative flex-1">
          <Search size={13} className="pointer-events-none absolute top-[7px] left-2 text-faint" />
          <Input
            type="search"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder="Filter loaded tables"
            aria-label="Filter loaded tables"
            className="w-full pl-7"
          />
        </div>
        {!isSso && <IconButton icon={Plus} label="New connection" onClick={() => set({ editing: 'new' })} />}
      </div>
      <div className="flex-1 overflow-y-auto py-1">
        {connections?.map((connection) => (
          <ConnectionNode key={connection.id} connection={connection} filter={filter.trim().toLowerCase()} />
        ))}
        {!connections && !loadError && <div className="p-3"><Spinner label="Loading…" /></div>}
        {loadError && (
          <div className="flex flex-col items-start gap-2 p-3">
            <p className="text-bad">{loadError}</p>
            <Button icon={RefreshCw} onClick={() => void loadConnections()}>Try again</Button>
          </div>
        )}
        {connections?.length === 0 && (
          <div className="flex flex-col items-start gap-2 p-3">
            <p className="text-soft">No connections yet.</p>
            {!isSso && <Button icon={Plus} onClick={() => set({ editing: 'new' })}>New connection</Button>}
          </div>
        )}
      </div>
    </nav>
  );
}
