import type { ConnectionConfig, DbType, ExecuteOptions, IDatabaseAdapter } from '../src/adapters/base.adapter.js';

/**
 * Integration tests run for each engine whose URL is set, for example:
 * TEST_POSTGRES_URL=postgres://user:pass@localhost:5432/test
 * They create and drop objects whose names start with "crossdb_".
 */
export function configFromUrl(type: DbType, url: string): ConnectionConfig {
  const { hostname, port, username, password, pathname } = new URL(url);
  return {
    id: 'test',
    name: 'test',
    type,
    host: hostname,
    port: Number(port),
    username: decodeURIComponent(username),
    password: decodeURIComponent(password),
    database: pathname.slice(1),
    filePath: '',
    uri: '',
    authSource: '',
    ssl: false,
    sslVerify: true,
    readOnly: false,
  };
}

export async function run(adapter: IDatabaseAdapter, text: string, options: Partial<ExecuteOptions> = {}) {
  return adapter.execute(text, { database: '', maxRows: 100, timeoutMs: 10_000, signal: new AbortController().signal, ...options });
}

export async function mustRun(adapter: IDatabaseAdapter, text: string, options: Partial<ExecuteOptions> = {}) {
  const result = await run(adapter, text, options);
  if (result.error) throw new Error(result.error.message);
  return result;
}
