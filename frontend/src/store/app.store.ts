import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { api } from '../lib/api';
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
  resolve(confirmed: boolean): void;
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
  /** The connection being edited, `'new'`, or null when the dialog is closed. */
  editing: Connection | 'new' | null;

  set(values: Partial<AppState>): void;
  toggle(key: string, open?: boolean): void;
  toast(message: string, kind?: Toast['kind']): void;
  dismissToast(id: number): void;
  confirm(options: Omit<Confirmation, 'resolve'>): Promise<boolean>;

  loadConnections(): Promise<void>;
  connect(id: string): Promise<boolean>;
  disconnect(id: string): Promise<void>;
  deleteConnection(connection: Connection): Promise<void>;
  /** Forgets everything loaded through a connection, after it was edited. */
  forget(id: string): void;
  loadObjects(id: string, database: string, search?: string): Promise<void>;
  loadColumns(id: string, database: string): Promise<void>;

  openQuery(connectionId: string, database?: string, text?: string): void;
  openTable(connectionId: string, ref: ObjectRef, objectKind: DbObject['kind']): void;
  updateQueryTab(id: string, values: { text?: string; database?: string }): void;
  setDirty(id: string, dirty: boolean): void;
  closeTab(id: string): Promise<void>;
}

const without = <T>(record: Record<string, T>, drop: (key: string) => boolean): Record<string, T> =>
  Object.fromEntries(Object.entries(record).filter(([key]) => !drop(key)));

let nextToastId = 1;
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
      loadError: null,
      statuses: {},
      databases: {},
      objects: {},
      columns: {},
      expanded: {},
      dirtyTabs: {},
      toasts: [],
      confirmation: null,
      editing: null,

      set,
      toggle: (key, open) => set((state) => ({ expanded: { ...state.expanded, [key]: open ?? !state.expanded[key] } })),

      toast(message, kind = 'info') {
        const id = nextToastId++;
        set((state) => ({ toasts: [...state.toasts.slice(-3), { id, kind, message }] }));
        setTimeout(() => get().dismissToast(id), kind === 'error' ? 9000 : 3500);
      },
      dismissToast: (id) => set((state) => ({ toasts: state.toasts.filter((toast) => toast.id !== id) })),
      confirm: (options) => new Promise((resolve) => set({ confirmation: { ...options, resolve } })),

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
        const attempt = (async () => {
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
        })();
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
          confirmLabel: 'Delete connection',
        });
        if (!confirmed) return;
        try {
          await api.deleteConnection(connection.id);
          get().forget(connection.id);
          await get().loadConnections();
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
            confirmLabel: 'Discard edits',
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
