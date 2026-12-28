import type { ExecuteResult, IDatabaseAdapter } from '../adapters/base.adapter.js';
import { conflict } from '../utils/errors.js';

export interface QueryRequest {
  queryId: string;
  database: string;
  text: string;
  maxRows: number;
  timeoutMs: number;
}

export type QueryResponse = ExecuteResult & { durationMs: number };

/** Runs user queries with a time limit and lets another request cancel them. */
export class QueryRunner {
  private readonly running = new Map<string, AbortController>();

  async run(adapter: IDatabaseAdapter, request: QueryRequest, clientGone: AbortSignal): Promise<QueryResponse> {
    const { queryId, database, text, maxRows, timeoutMs } = request;
    if (this.running.has(queryId)) throw conflict('A query with this id is already running');
    const cancelled = new AbortController();
    this.running.set(queryId, cancelled);
    const timeout = AbortSignal.timeout(timeoutMs);
    const startedAt = performance.now();
    try {
      const result = await adapter.execute(text, {
        database,
        maxRows,
        timeoutMs,
        signal: AbortSignal.any([cancelled.signal, timeout, clientGone]),
      });
      const durationMs = Math.round(performance.now() - startedAt);
      if (result.error && cancelled.signal.aborted) {
        result.error = { message: 'Query cancelled', code: 'CANCELLED' };
      } else if (result.error && (timeout.aborted || durationMs >= timeoutMs)) {
        result.error = { message: `Query stopped after the ${timeoutMs / 1000} s time limit`, code: 'TIMEOUT' };
      }
      return { ...result, durationMs };
    } finally {
      this.running.delete(queryId);
    }
  }

  cancel(queryId: string): boolean {
    const controller = this.running.get(queryId);
    controller?.abort();
    return controller !== undefined;
  }

  cancelAll(): void {
    for (const controller of this.running.values()) controller.abort();
  }
}
