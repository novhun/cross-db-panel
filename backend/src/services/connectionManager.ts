import { createAdapter } from '../adapters/adapter.factory.js';
import type {
  AlterColumnAction,
  BackupOptions,
  BackupPayload,
  ConnectionConfig,
  CreateObjectInput,
  IDatabaseAdapter,
  ObjectKind,
  ObjectRef,
  RestoreOptions,
  RestoreResult,
  RowChange,
} from '../adapters/base.adapter.js';
import type { LocalStore, PublicConnection } from '../db/localStore.js';
import { toPublicConnection } from './authService.js';
import { AppError, toDatabaseError } from '../utils/errors.js';

const IDLE_MS = 15 * 60_000;

/** Keeps one open adapter per saved connection and closes it when unused. */
export class ConnectionManager {
  private readonly open = new Map<string, { adapter: IDatabaseAdapter; lastUsed: number; active: number }>();
  private readonly sweep: NodeJS.Timeout;

  constructor(
    private readonly store: LocalStore,
    private readonly ephemeralLookup?: (id: string) => ConnectionConfig | undefined,
    idleMs = IDLE_MS,
  ) {
    this.sweep = setInterval(() => {
      for (const [id, entry] of this.open) {
        if (entry.active === 0 && Date.now() - entry.lastUsed > idleMs) void this.disconnect(id);
      }
    }, 60_000);
    this.sweep.unref();
  }

  private resolveWithSecrets(id: string): ConnectionConfig {
    return this.ephemeralLookup?.(id) ?? this.store.getWithSecrets(id);
  }

  private resolvePublic(id: string): PublicConnection {
    const ephemeral = this.ephemeralLookup?.(id);
    return ephemeral ? toPublicConnection(ephemeral) : this.store.getPublic(id);
  }

  /** Runs work against a saved or ephemeral SSO connection. Driver errors become client errors. */
  async use<T>(id: string, work: (adapter: IDatabaseAdapter) => Promise<T>): Promise<T> {
    let entry = this.open.get(id);
    if (!entry) {
      entry = { adapter: createAdapter(this.resolveWithSecrets(id)), lastUsed: Date.now(), active: 0 };
      this.open.set(id, entry);
    }
    entry.active++;
    try {
      return await work(entry.adapter);
    } catch (error) {
      throw toDatabaseError(error);
    } finally {
      entry.active--;
      entry.lastUsed = Date.now();
    }
  }

  private ensureWritable(id: string): void {
    if (this.resolvePublic(id).readOnly) throw new AppError(403, 'READ_ONLY', 'This connection is read-only');
  }

  async mutate(id: string, ref: ObjectRef, changes: RowChange[]): Promise<number> {
    this.ensureWritable(id);
    return this.use(id, (adapter) => adapter.mutate(ref, changes));
  }

  async backup(id: string, options: BackupOptions): Promise<BackupPayload> {
    return this.use(id, (adapter) => adapter.backup(options));
  }

  async restore(id: string, options: RestoreOptions): Promise<RestoreResult> {
    this.ensureWritable(id);
    return this.use(id, (adapter) => adapter.restore(options));
  }

  async createDatabase(id: string, name: string, initialCollection?: string): Promise<void> {
    this.ensureWritable(id);
    return this.use(id, (adapter) => adapter.createDatabase(name, initialCollection));
  }

  async dropDatabase(id: string, name: string): Promise<void> {
    this.ensureWritable(id);
    return this.use(id, (adapter) => adapter.dropDatabase(name));
  }

  async createObject(id: string, input: CreateObjectInput): Promise<void> {
    this.ensureWritable(id);
    return this.use(id, (adapter) => adapter.createObject(input));
  }

  async dropObject(id: string, ref: ObjectRef, kind?: ObjectKind): Promise<void> {
    this.ensureWritable(id);
    return this.use(id, (adapter) => adapter.dropObject(ref, kind));
  }

  async alterColumn(id: string, ref: ObjectRef, action: AlterColumnAction): Promise<void> {
    this.ensureWritable(id);
    return this.use(id, (adapter) => adapter.alterColumn(ref, action));
  }

  getPublicConnection(id: string) {
    return this.resolvePublic(id);
  }

  /** Tries a profile that is not saved, and always closes it. */
  async test(config: ConnectionConfig): Promise<string> {
    const adapter = createAdapter(config);
    try {
      return await adapter.ping();
    } catch (error) {
      throw toDatabaseError(error);
    } finally {
      await adapter.close().catch(() => {});
    }
  }

  async disconnect(id: string): Promise<void> {
    const entry = this.open.get(id);
    this.open.delete(id);
    await entry?.adapter.close().catch(() => {});
  }

  async closeAll(): Promise<void> {
    clearInterval(this.sweep);
    await Promise.all([...this.open.keys()].map((id) => this.disconnect(id)));
  }
}
