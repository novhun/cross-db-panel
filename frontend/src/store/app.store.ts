import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { api, type AuthStatus } from '../lib/api';
import type { Connection, DbObject, ObjectList, ObjectRef, TableColumns } from '../lib/types';

export type Tab =
  | { id: string; kind: 'query'; connectionId: string; database: string; title: string; text: string }
  | { id: string; kind: 'table'; connectionId: string; ref: ObjectRef; objectKind: DbObject['kind']; title: string };

export type ConnectionStatus =
  | { state: 'connecting' }
  | { state: 'connected'; version: string }
  | { state: 'error'; message: string };

export interface Toast {
  id: number;
  kind: 'info' | 'error';
  message: string;
}

export interface Confirmation {
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel?: string;
  tone?: 'danger' | 'primary';
  resolve(confirmed: boolean): void;
}

export interface LoadingTask {
  id: number;
  label: string;
}

/** Objects of one database. `error` is set when they could not be read. */
export type LoadedObjects = Partial<ObjectList> & { loading: boolean; error?: string; search: string };

export const databaseKey = (connectionId: string, database: string) => `${connectionId}/${database}`;
export const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

interface AppState {
  theme: 'dark' | 'light';
  sidebarWidth: number;
  tabs: Tab[];
  activeTabId: string | null;
  maxRows: number;
  timeoutMs: number;

  connections: Connection[] | null;
  auth: AuthStatus | null;
  loadError: string | null;
  statuses: Record<string, ConnectionStatus>;
  databases: Record<string, string[]>;
  objects: Record<string, LoadedObjects>;
  columns: Record<string, TableColumns[]>;
  expanded: Record<string, boolean>;
  /** Tabs with edits that are not saved to the database. */
  dirtyTabs: Record<string, boolean>;
  toasts: Toast[];
  confirmation: Confirmation | null;
  loadingTasks: LoadingTask[];
  /** The connection being edited, `'new'`, or null when the dialog is closed. */
  editing: Connection | 'new' | null;
  /** Active database backup/restore modal target, or null when closed. */
  backupDialog: { connection: Connection; database: string; mode: 'backup' | 'restore' } | null;
  /** Create database modal target. */
  createDbDialog: Connection | null;
  /** Create table/collection/key modal target. */
  createObjectDialog: { connection: Connection; database: string } | null;
  /** Cross-database convert & transfer modal target. */
  transferDialog: { connection: Connection; database: string; mode: 'transfer' | 'convert' } | null;

  set(values: Partial<AppState>): void;
  toggle(key: string, open?: boolean): void;
  toast(message: string, kind?: Toast['kind']): void;
  dismissToast(id: number): void;
  confirm(options: Omit<Confirmation, 'resolve'>): Promise<boolean>;
  withLoading<T>(label: string, fn: () => Promise<T>): Promise<T>;

  loadAuth(): Promise<AuthStatus | null>;
  logout(): Promise<void>;
  loadConnections(): Promise<void>;
  connect(id: string): Promise<boolean>;
  disconnect(id: string): Promise<void>;
  deleteConnection(connection: Connection): Promise<void>;
  /** Forgets everything loaded through a connection, after it was edited. */
  forget(id: string): void;
  loadObjects(id: string, database: string, search?: string): Promise<void>;
  loadColumns(id: string, database: string): Promise<void>;
  refreshDatabases(id: string): Promise<void>;
  dropDatabase(connection: Connection, database: string): Promise<void>;
  dropObject(connection: Connection, ref: ObjectRef, kind: DbObject['kind']): Promise<void>;

  openQuery(connectionId: string, database?: string, text?: string): void;
  openTable(connectionId: string, ref: ObjectRef, objectKind: DbObject['kind']): void;
  updateQueryTab(id: string, values: { text?: string; database?: string }): void;
  setDirty(id: string, dirty: boolean): void;
  closeTab(id: string): Promise<void>;
  closeOtherTabs(id: string): Promise<void>;
  closeAllTables(): Promise<void>;
  closeAllTabs(): Promise<void>;
}

const without = <T>(record: Record<string, T>, drop: (key: string) => boolean): Record<string, T> =>
  Object.fromEntries(Object.entries(record).filter(([key]) => !drop(key)));

let nextToastId = 1;
let nextLoadingId = 1;
const connecting = new Map<string, Promise<boolean>>();

export const useApp = create<AppState>()(
  persist(
    (set, get) => ({
      theme: 'dark',
      sidebarWidth: 270,
      tabs: [],
      activeTabId: null,
      maxRows: 1000,
      timeoutMs: 30_000,

      connections: null,
      auth: null,
      loadError: null,
      statuses: {},
      databases: {},
      objects: {},
      columns: {},
      expanded: {},
      dirtyTabs: {},
      toasts: [],
      confirmation: null,
      loadingTasks: [],
      editing: null,
      backupDialog: null,
      createDbDialog: null,
      createObjectDialog: null,
      transferDialog: null,

      set,
      toggle: (key, open) => set((state) => ({ expanded: { ...state.expanded, [key]: open ?? !state.expanded[key] } })),

      toast(message, kind = 'info') {
        const id = nextToastId++;
        set((state) => ({ toasts: [...state.toasts.slice(-3), { id, kind, message }] }));
        setTimeout(() => get().dismissToast(id), kind === 'error' ? 9000 : 3500);
      },
      dismissToast: (id) => set((state) => ({ toasts: state.toasts.filter((toast) => toast.id !== id) })),
      confirm: (options) => new Promise((resolve) => set({ confirmation: { ...options, resolve } })),
      async withLoading(label, fn) {
        const id = nextLoadingId++;
        set((state) => ({ loadingTasks: [...state.loadingTasks, { id, label }] }));
        try {
          return await fn();
        } finally {
          set((state) => ({ loadingTasks: state.loadingTasks.filter((task) => task.id !== id) }));
        }
      },

      async loadAuth() {
        try {
          const auth = await api.authStatus();
          set({ auth, loadError: null });
          if (auth.appName) document.title = auth.appName;
          if (auth.authenticated) {
            await get().loadConnections();
            if (auth.authMode === 'sso' && auth.ssoConnection) {
              get().toggle(auth.ssoConnection.id, true);
              void get().connect(auth.ssoConnection.id);
            }
          }
          return auth;
        } catch (error) {
          set({ loadError: errorMessage(error) });
          return null;
        }
      },

      async logout() {
        await api.logout().catch(() => {});
        set({
          connections: null,
          statuses: {},
          databases: {},
          objects: {},
          columns: {},
          tabs: [],
          activeTabId: null,
          dirtyTabs: {},
        });
        await get().loadAuth();
      },

      async loadConnections() {
        try {
          const connections = await api.listConnections();
          const ids = new Set(connections.map((connection) => connection.id));
          set((state) => {
            const tabs = state.tabs.filter((tab) => ids.has(tab.connectionId));
            const activeTabId = tabs.some((tab) => tab.id === state.activeTabId) ? state.activeTabId : (tabs[0]?.id ?? null);
            return { connections, loadError: null, tabs, activeTabId };
          });
        } catch (error) {
          set({ loadError: errorMessage(error) });
        }
      },

      connect(id) {
        const running = connecting.get(id);
        if (running) return running;
        const name = get().connections?.find((c) => c.id === id)?.name ?? 'database';
        const attempt = get().withLoading(`Connecting to ${name}…`, async () => {
          set((state) => ({ statuses: { ...state.statuses, [id]: { state: 'connecting' } } }));
          try {
            const { version } = await api.connect(id);
            const databases = await api.listDatabases(id);
            set((state) => ({
              statuses: { ...state.statuses, [id]: { state: 'connected', version } },
              databases: { ...state.databases, [id]: databases },
            }));
            return true;
          } catch (error) {
            set((state) => ({ statuses: { ...state.statuses, [id]: { state: 'error', message: errorMessage(error) } } }));
            return false;
          } finally {
            connecting.delete(id);
          }
        });
        connecting.set(id, attempt);
        return attempt;
      },

      async disconnect(id) {
        await api.disconnect(id).catch(() => {});
        get().forget(id);
        get().toggle(id, false);
      },

      async deleteConnection(connection) {
        const confirmed = await get().confirm({
          title: `Delete “${connection.name}”?`,
          message: 'This removes the saved connection and closes its tabs. The database itself is not touched.',
          confirmLabel: 'Yes, delete connection',
          cancelLabel: 'No',
          tone: 'danger',
        });
        if (!confirmed) return;
        try {
          await get().withLoading(`Deleting connection ${connection.name}…`, async () => {
            await api.deleteConnection(connection.id);
            get().forget(connection.id);
            await get().loadConnections();
          });
        } catch (error) {
          get().toast(errorMessage(error), 'error');
        }
      },

      forget(id) {
        const ofConnection = (key: string) => key === id || key.startsWith(`${id}/`);
        set((state) => ({
          statuses: without(state.statuses, ofConnection),
          databases: without(state.databases, ofConnection),
          objects: without(state.objects, ofConnection),
          columns: without(state.columns, ofConnection),
        }));
      },

      async loadObjects(id, database, search) {
        const key = databaseKey(id, database);
        const wanted = search ?? get().objects[key]?.search ?? '';
        const update = (values: Partial<LoadedObjects>) =>
          set((state) => ({ objects: { ...state.objects, [key]: { loading: false, search: wanted, ...state.objects[key], ...values } } }));
        update({ loading: true, search: wanted, error: undefined });
        try {
          const list = await api.listObjects(id, database, wanted);
          // Skip an answer to an older search.
          if (get().objects[key]?.search === wanted) update({ ...list, loading: false });
        } catch (error) {
          if (get().objects[key]?.search === wanted) update({ loading: false, error: errorMessage(error) });
        }
      },

      async loadColumns(id, database) {
        const key = databaseKey(id, database);
        if (get().columns[key]) return;
        // Autocomplete works without these, so a failure is not reported.
        const columns = await api.listColumns(id, database).catch(() => null);
        if (columns) set((state) => ({ columns: { ...state.columns, [key]: columns } }));
      },

      async refreshDatabases(id) {
        try {
          const databases = await api.listDatabases(id);
          set((state) => ({ databases: { ...state.databases, [id]: databases } }));
        } catch (error) {
          get().toast(errorMessage(error), 'error');
        }
      },

      async dropDatabase(connection, database) {
        const confirmed = await get().confirm({
          title: `Drop database “${database}”?`,
          message: `This permanently deletes the entire “${database}” database on ${connection.name}. This cannot be undone.`,
          confirmLabel: 'Yes, drop database',
          cancelLabel: 'No',
          tone: 'danger',
        });
        if (!confirmed) return;
        try {
          await get().withLoading(`Dropping database ${database}…`, async () => {
            await api.dropDatabase(connection.id, database);
            const prefix = databaseKey(connection.id, database);
            set((state) => {
              const tabs = state.tabs.filter(
                (tab) =>
                  !(
                    tab.connectionId === connection.id &&
                    ((tab.kind === 'table' && tab.ref.database === database) || (tab.kind === 'query' && tab.database === database))
                  ),
              );
              const activeTabId = tabs.some((tab) => tab.id === state.activeTabId) ? state.activeTabId : (tabs[0]?.id ?? null);
              return {
                tabs,
                activeTabId,
                objects: without(state.objects, (k) => k === prefix),
                columns: without(state.columns, (k) => k === prefix),
              };
            });
            await get().refreshDatabases(connection.id);
          });
          get().toast(`Dropped database “${database}”`);
        } catch (error) {
          get().toast(errorMessage(error), 'error');
        }
      },

      async dropObject(connection, ref, kind) {
        const label = ref.schema ? `${ref.schema}.${ref.name}` : ref.name;
        const confirmed = await get().confirm({
          title: `Drop ${kind} “${label}”?`,
          message: `This permanently deletes ${kind} “${label}” from ${ref.database}. This cannot be undone.`,
          confirmLabel: `Yes, drop ${kind}`,
          cancelLabel: 'No',
          tone: 'danger',
        });
        if (!confirmed) return;
        try {
          await get().withLoading(`Dropping ${kind} ${label}…`, async () => {
            await api.dropObject(connection.id, ref, kind);
            const tabId = JSON.stringify([connection.id, ref.database, ref.schema ?? '', ref.name]);
            const dbKey = databaseKey(connection.id, ref.database);
            set((state) => {
              const tabs = state.tabs.filter((tab) => tab.id !== tabId);
              const activeTabId = state.activeTabId === tabId ? (tabs[0]?.id ?? null) : state.activeTabId;
              return {
                tabs,
                activeTabId,
                columns: without(state.columns, (k) => k === dbKey),
                dirtyTabs: without(state.dirtyTabs, (k) => k === tabId),
              };
            });
            await get().loadObjects(connection.id, ref.database);
          });
          get().toast(`Dropped ${kind} “${label}”`);
        } catch (error) {
          get().toast(errorMessage(error), 'error');
        }
      },

      openQuery(connectionId, database, text = '') {
        const connection = get().connections?.find((candidate) => candidate.id === connectionId);
        const numbers = get().tabs.map((tab) => Number(/^Query (\d+)$/.exec(tab.title)?.[1] ?? 0));
        const tab: Tab = {
          id: crypto.randomUUID(),
          kind: 'query',
          connectionId,
          database: database ?? connection?.database ?? '',
          title: `Query ${Math.max(0, ...numbers) + 1}`,
          text,
        };
        set((state) => ({ tabs: [...state.tabs, tab], activeTabId: tab.id }));
      },

      openTable(connectionId, ref, objectKind) {
        const id = JSON.stringify([connectionId, ref.database, ref.schema ?? '', ref.name]);
        set((state) => ({
          tabs: state.tabs.some((tab) => tab.id === id)
            ? state.tabs
            : [...state.tabs, { id, kind: 'table', connectionId, ref, objectKind, title: ref.name }],
          activeTabId: id,
        }));
      },

      updateQueryTab: (id, values) =>
        set((state) => ({ tabs: state.tabs.map((tab) => (tab.id === id && tab.kind === 'query' ? { ...tab, ...values } : tab)) })),

      setDirty(id, dirty) {
        if (Boolean(get().dirtyTabs[id]) !== dirty) set((state) => ({ dirtyTabs: { ...state.dirtyTabs, [id]: dirty } }));
      },

      async closeTab(id) {
        if (get().dirtyTabs[id]) {
          const confirmed = await get().confirm({
            title: 'Discard unsaved edits?',
            message: 'This tab has changes that are not saved to the database.',
            confirmLabel: 'Yes, discard edits',
            cancelLabel: 'No',
            tone: 'danger',
          });
          if (!confirmed) return;
        }
        set((state) => {
          const index = state.tabs.findIndex((tab) => tab.id === id);
          const tabs = state.tabs.filter((tab) => tab.id !== id);
          const activeTabId = state.activeTabId === id ? (tabs[Math.min(index, tabs.length - 1)]?.id ?? null) : state.activeTabId;
          return { tabs, activeTabId, dirtyTabs: without(state.dirtyTabs, (key) => key === id) };
        });
      },

      async closeOtherTabs(keepId) {
        const closing = get().tabs.filter((tab) => tab.id !== keepId);
        if (closing.length === 0) return;
        const dirtyCount = closing.filter((tab) => get().dirtyTabs[tab.id]).length;
        if (dirtyCount > 0) {
          const confirmed = await get().confirm({
            title: 'Discard unsaved edits?',
            message: `${dirtyCount} ${dirtyCount === 1 ? 'tab has' : 'tabs have'} unsaved changes that will be discarded.`,
            confirmLabel: 'Yes, discard & close',
            cancelLabel: 'No',
            tone: 'danger',
          });
          if (!confirmed) return;
        }
        const closingIds = new Set(closing.map((tab) => tab.id));
        set((state) => ({
          tabs: state.tabs.filter((tab) => tab.id === keepId),
          activeTabId: keepId,
          dirtyTabs: without(state.dirtyTabs, (key) => closingIds.has(key)),
        }));
      },

      async closeAllTables() {
        const closing = get().tabs.filter((tab) => tab.kind === 'table');
        if (closing.length === 0) return;
        const dirtyCount = closing.filter((tab) => get().dirtyTabs[tab.id]).length;
        if (dirtyCount > 0) {
          const confirmed = await get().confirm({
            title: 'Discard unsaved edits?',
            message: `${dirtyCount} ${dirtyCount === 1 ? 'table tab has' : 'table tabs have'} unsaved changes that will be discarded.`,
            confirmLabel: 'Yes, discard & close',
            cancelLabel: 'No',
            tone: 'danger',
          });
          if (!confirmed) return;
        }
        const closingIds = new Set(closing.map((tab) => tab.id));
        set((state) => {
          const tabs = state.tabs.filter((tab) => tab.kind !== 'table');
          const activeTabId = state.activeTabId && !closingIds.has(state.activeTabId) ? state.activeTabId : (tabs[0]?.id ?? null);
          return {
            tabs,
            activeTabId,
            dirtyTabs: without(state.dirtyTabs, (key) => closingIds.has(key)),
          };
        });
      },

      async closeAllTabs() {
        if (get().tabs.length === 0) return;
        const dirtyCount = get().tabs.filter((tab) => get().dirtyTabs[tab.id]).length;
        if (dirtyCount > 0) {
          const confirmed = await get().confirm({
            title: 'Discard unsaved edits?',
            message: `${dirtyCount} ${dirtyCount === 1 ? 'tab has' : 'tabs have'} unsaved changes that will be discarded.`,
            confirmLabel: 'Yes, discard & close all',
            cancelLabel: 'No',
            tone: 'danger',
          });
          if (!confirmed) return;
        }
        set({ tabs: [], activeTabId: null, dirtyTabs: {} });
      },
    }),
    {
      name: 'cross-db',
      partialize: ({ theme, sidebarWidth, tabs, activeTabId, maxRows, timeoutMs, expanded }) => ({
        theme,
        sidebarWidth,
        tabs,
        activeTabId,
        maxRows,
        timeoutMs,
        expanded,
      }),
    },
  ),
);
