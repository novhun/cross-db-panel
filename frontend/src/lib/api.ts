import type {
  AlterColumnAction,
  BackupRequest,
  BrowseResult,
  Connection,
  ConnectionInput,
  ConvertRequest,
  CreateObjectInput,
  DbObject,
  DbType,
  Filter,
  LiveTransferRequest,
  ObjectList,
  ObjectRef,
  ObjectStructure,
  QueryResponse,
  RestoreResult,
  RowChange,
  Sort,
  TableColumns,
  TransferResult,
} from './types';

export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface AuthStatus {
  authMode: 'none' | 'password' | 'sso';
  authenticated: boolean;
  appName: string;
  returnUrl: string | null;
  disabledEngines: DbType[];
  ssoConnection?: Connection;
}

async function request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api${path}`, {
      method,
      credentials: 'include',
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
  authStatus: () => request<AuthStatus>('GET', '/auth/status'),
  login: (username: string, password: string) => request<{ ok: boolean }>('POST', '/auth/login', { username, password }),
  logout: () => request<void>('POST', '/auth/logout'),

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

  async backup(id: string, body: BackupRequest): Promise<{ blob: Blob; filename: string; objects: number; records: number }> {
    let response: Response;
    try {
      response = await fetch(`/api/connections/${id}/backup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch {
      throw new ApiError('OFFLINE', 'Cannot reach the CrossData server. Check that it is running.');
    }
    if (!response.ok) {
      const data = (await response.json().catch(() => null)) as { error?: { code: string; message: string } } | null;
      throw new ApiError(
        data?.error?.code ?? 'BACKUP_FAILED',
        data?.error?.message ?? 'Backup failed.',
      );
    }
    const disposition = response.headers.get('Content-Disposition') ?? '';
    const match = /filename="([^"]+)"/.exec(disposition);
    const filename = match?.[1] ?? `backup.${body.format}`;
    const objects = Number(response.headers.get('X-Backup-Objects') ?? 0);
    const records = Number(response.headers.get('X-Backup-Records') ?? 0);
    return { blob: await response.blob(), filename, objects, records };
  },

  async restore(
    id: string,
    options: { database: string; file: File; continueOnError: boolean; dropExisting: boolean },
  ): Promise<RestoreResult> {
    const query = params({
      database: options.database,
      filename: options.file.name,
      continueOnError: String(options.continueOnError),
      dropExisting: String(options.dropExisting),
    });
    let response: Response;
    try {
      response = await fetch(`/api/connections/${id}/restore?${query}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: options.file,
      });
    } catch {
      throw new ApiError('OFFLINE', 'Cannot reach the CrossData server. Check that it is running.');
    }
    const data = (await response.json().catch(() => null)) as (RestoreResult & { error?: { code: string; message: string } }) | null;
    if (!response.ok) {
      throw new ApiError(
        data?.error?.code ?? 'RESTORE_FAILED',
        data?.error?.message ?? 'Restore failed.',
      );
    }
    return data as RestoreResult;
  },

  createDatabase: (id: string, name: string, initialCollection?: string) =>
    request<{ created: string }>('POST', `/connections/${id}/databases`, { name, ...(initialCollection && { initialCollection }) }),
  dropDatabase: (id: string, name: string) => request<void>('DELETE', `/connections/${id}/databases`, { name }),
  createObject: (id: string, input: CreateObjectInput) => request<{ created: string }>('POST', `/connections/${id}/objects`, input),
  dropObject: (id: string, ref: ObjectRef, kind?: DbObject['kind']) =>
    request<void>('DELETE', `/connections/${id}/objects`, { ref, ...(kind && { kind }) }),
  alterColumn: (id: string, ref: ObjectRef, action: AlterColumnAction) =>
    request<{ ok: boolean }>('POST', `/connections/${id}/columns`, { ref, action }),

  async convertExport(
    id: string,
    body: ConvertRequest,
  ): Promise<{ blob: Blob; filename: string; objects: number; records: number }> {
    let response: Response;
    try {
      response = await fetch(`/api/connections/${id}/convert`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch {
      throw new ApiError('OFFLINE', 'Cannot reach the CrossData server. Check that it is running.');
    }
    if (!response.ok) {
      const data = (await response.json().catch(() => null)) as { error?: { code: string; message: string } } | null;
      throw new ApiError(data?.error?.code ?? 'CONVERT_FAILED', data?.error?.message ?? 'Conversion failed.');
    }
    const disposition = response.headers.get('Content-Disposition') ?? '';
    const match = /filename="([^"]+)"/.exec(disposition);
    const filename = match?.[1] ?? `converted.${body.format}`;
    const objects = Number(response.headers.get('X-Backup-Objects') ?? 0);
    const records = Number(response.headers.get('X-Backup-Records') ?? 0);
    return { blob: await response.blob(), filename, objects, records };
  },

  transferLive: (body: LiveTransferRequest) => request<TransferResult>('POST', '/transfer', body),
};
