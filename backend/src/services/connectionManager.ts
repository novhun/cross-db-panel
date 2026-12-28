import { createAdapter } from '../adapters/adapter.factory.js';
import type { ConnectionConfig, IDatabaseAdapter, ObjectRef, RowChange } from '../adapters/base.adapter.js';
import type { LocalStore } from '../db/localStore.js';
import { AppError, toDatabaseError } from '../utils/errors.js';

const IDLE_MS = 15 * 60_000;

/** Keeps one open adapter per saved connection and closes it when unused. */
export class ConnectionManager {
  private readonly open = new Map<string, { adapter: IDatabaseAdapter; lastUsed: number; active: number }>();
  private readonly sweep: NodeJS.Timeout;

  constructor(private readonly store: LocalStore) {
    this.sweep = setInterval(() => {
      for (const [id, entry] of this.open) {
        if (entry.active === 0 && Date.now() - entry.lastUsed > IDLE_MS) void this.disconnect(id);
      }
    }, 60_000);
    this.sweep.unref();
  }

  /** Runs work against a saved connection. Driver errors become client errors. */
  async use<T>(id: string, work: (adapter: IDatabaseAdapter) => Promise<T>): Promise<T> {
    let entry = this.open.get(id);
    if (!entry) {
      entry = { adapter: createAdapter(this.store.getWithSecrets(id)), lastUsed: Date.now(), active: 0 };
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

  async mutate(id: string, ref: ObjectRef, changes: RowChange[]): Promise<number> {
    if (this.store.getPublic(id).readOnly) throw new AppError(403, 'READ_ONLY', 'This connection is read-only');
    return this.use(id, (adapter) => adapter.mutate(ref, changes));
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
