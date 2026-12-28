import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import type { AddressInfo, Server } from 'node:net';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';

const folder = mkdtempSync(path.join(tmpdir(), 'crossdb-api-'));
const file = path.join(folder, 'app.sqlite');
let server: Server;
let base: string;
let close: () => Promise<void>;

beforeAll(async () => {
  new Database(file).exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items (name) VALUES ('one')").close();
  process.env['DATA_DIR'] = path.join(folder, 'data');
  const { createApp } = await import('../src/app.js');
  const created = createApp();
  close = created.close;
  server = created.app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});
afterAll(async () => {
  server.close();
  await close();
  rmSync(folder, { recursive: true, force: true });
});

async function call(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(base + url, {
    method,
    headers: { ...(body !== undefined && { 'content-type': 'application/json' }), ...headers },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: (text ? JSON.parse(text) : null) as any };
}

const postgres = { name: 'pg', type: 'postgres', host: 'db.example', port: 5432, username: 'u', password: 'hunter2-secret' };

it('stores secrets encrypted and never returns them', async () => {
  const created = await call('POST', '/connections', postgres);
  expect(created.status).toBe(201);
  expect(created.body).toMatchObject({ name: 'pg', hasPassword: true, hasUri: false });
  const { id } = created.body as { id: string };

  // Renaming without a password keeps it; an empty one clears it.
  const { password: _, ...withoutPassword } = postgres;
  expect((await call('PUT', `/connections/${id}`, { ...withoutPassword, name: 'renamed' })).body).toMatchObject({ name: 'renamed', hasPassword: true });

  const responses = JSON.stringify([created.body, (await call('GET', '/connections')).body]);
  expect(responses).not.toContain('hunter2');
  const stored = path.join(folder, 'data', 'cross-db.sqlite');
  expect(readFileSync(stored).includes('hunter2')).toBe(false);
  expect(statSync(path.join(folder, 'data', 'secret.key')).mode & 0o077).toBe(0);

  expect((await call('PUT', `/connections/${id}`, { ...withoutPassword, password: '' })).body.hasPassword).toBe(false);
  expect((await call('DELETE', `/connections/${id}`)).status).toBe(204);
  expect((await call('DELETE', `/connections/${id}`)).status).toBe(404);
});

it('validates input', async () => {
  expect((await call('POST', '/connections', { ...postgres, host: '' })).body.error.message).toBe('host: Enter a host');
  expect((await call('POST', '/connections', { ...postgres, extra: 1 })).status).toBe(400);
  expect((await call('POST', '/connections', { name: 'x', type: 'sqlite', filePath: 'relative.db' })).status).toBe(400);
  expect((await call('GET', '/connections/nope/databases')).status).toBe(400);
  expect((await call('GET', '/nope')).status).toBe(404);
});

it('refuses other websites and unknown hosts', async () => {
  expect((await call('GET', '/connections', undefined, { origin: 'https://evil.example' })).status).toBe(403);
  const allowed = await call('GET', '/connections', undefined, { origin: 'http://localhost:5173' });
  expect(allowed.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
  const status = await new Promise((resolve) => {
    request(`${base}/connections`, { headers: { host: 'evil.example' } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    }).end();
  });
  expect(status).toBe(403);
});

it('browses, edits, queries and cancels end to end', async () => {
  const { id } = (await call('POST', '/connections', { name: 'lite', type: 'sqlite', filePath: file })).body as { id: string };
  expect((await call('POST', `/connections/${id}/connect`)).body.version).toMatch(/^SQLite 3/);
  const ref = { database: 'main', name: 'items' };
  expect((await call('POST', `/connections/${id}/mutate`, { ref, changes: [{ kind: 'insert', values: { name: 'two' } }] })).body).toEqual({ saved: 1 });
  expect((await call('POST', `/connections/${id}/browse`, { ref })).body.rows).toEqual([[1, 'one'], [2, 'two']]);
  expect((await call('POST', `/connections/${id}/browse`, { ref: { ...ref, name: 'gone' } })).status).toBe(404);

  const query = (text: string, extra = {}) => call('POST', `/connections/${id}/query`, { queryId: randomUUID(), text, ...extra });
  expect((await query('SELECT count(*) AS n FROM items')).body.results[0].rows).toEqual([[2]]);

  const forever = 'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT count(*) FROM n';
  expect((await query(forever, { timeoutMs: 300 })).body.error.code).toBe('TIMEOUT');

  const queryId = randomUUID();
  const running = query(forever, { queryId });
  await new Promise((resolve) => setTimeout(resolve, 300));
  // The API still answers while the query runs.
  expect((await call('GET', '/health')).body).toEqual({ ok: true });
  expect((await call('POST', `/queries/${queryId}/cancel`)).body).toEqual({ cancelled: true });
  expect((await running).body.error.code).toBe('CANCELLED');
});
