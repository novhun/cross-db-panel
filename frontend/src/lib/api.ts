import type {
  BrowseResult,
  Connection,
  ConnectionInput,
  Filter,
  ObjectList,
  ObjectRef,
  ObjectStructure,
  QueryResponse,
  RowChange,
  Sort,
  TableColumns,
} from './types';

export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api${path}`, {
      method,
      signal,
      ...(body !== undefined && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    });
  } catch (error) {
    if ((error as Error).name === 'AbortError') throw error;
    throw new ApiError('OFFLINE', 'Cannot reach the CrossData server. Check that it is running.');
  }
  if (response.status === 204) return undefined as T;
  const data = (await response.json().catch(() => null)) as { error?: { code: string; message: string } } | null;
  if (!response.ok) {
    // The dev proxy answers with an empty 500 or 502 when the API is down.
    throw new ApiError(
      data?.error?.code ?? 'OFFLINE',
      data?.error?.message ?? 'Cannot reach the CrossData server. Check that it is running.',
    );
  }
  return data as T;
}

const params = (values: Record<string, string | undefined>) =>
  new URLSearchParams(Object.entries(values).filter((entry): entry is [string, string] => entry[1] !== undefined));

export interface BrowseRequest {
  ref: ObjectRef;
  offset: number;
  limit: number;
  sort: Sort | null;
  filters: Filter[];
}

export const api = {
  listConnections: () => request<Connection[]>('GET', '/connections'),
  createConnection: (input: ConnectionInput) => request<Connection>('POST', '/connections', input),
  updateConnection: (id: string, input: ConnectionInput) => request<Connection>('PUT', `/connections/${id}`, input),
  deleteConnection: (id: string) => request<void>('DELETE', `/connections/${id}`),
  testConnection: (id: string | null, input: ConnectionInput) =>
    request<{ version: string }>('POST', id ? `/connections/${id}/test` : '/connections/test', input),
  connect: (id: string) => request<{ version: string }>('POST', `/connections/${id}/connect`),
  disconnect: (id: string) => request<void>('POST', `/connections/${id}/disconnect`),

  listDatabases: (id: string) => request<string[]>('GET', `/connections/${id}/databases`),
  listObjects: (id: string, database: string, search = '') =>
    request<ObjectList>('GET', `/connections/${id}/objects?${params({ database, search })}`),
  listColumns: (id: string, database: string) =>
    request<TableColumns[]>('GET', `/connections/${id}/columns?${params({ database })}`),
  structure: (id: string, ref: ObjectRef) =>
    request<ObjectStructure>('GET', `/connections/${id}/structure?${params({ ...ref })}`),
  browse: (id: string, body: BrowseRequest, signal?: AbortSignal) =>
    request<BrowseResult>('POST', `/connections/${id}/browse`, body, signal),
  mutate: (id: string, ref: ObjectRef, changes: RowChange[]) =>
    request<{ saved: number }>('POST', `/connections/${id}/mutate`, { ref, changes }),

  query: (id: string, body: { queryId: string; database: string; text: string; maxRows: number; timeoutMs: number }) =>
    request<QueryResponse>('POST', `/connections/${id}/query`, body),
  cancelQuery: (queryId: string) => request<{ cancelled: boolean }>('POST', `/queries/${queryId}/cancel`),
};
