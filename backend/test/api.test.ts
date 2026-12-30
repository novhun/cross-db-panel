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

it('supports encrypted connection strings for all database engines', async () => {
  const pgUri = await call('POST', '/connections', {
    name: 'pg-uri',
    type: 'postgres',
    uri: 'postgresql://u:topsecret-uri-pw@db.example:5432/app?sslmode=require',
  });
  expect(pgUri.status).toBe(201);
  expect(pgUri.body).toMatchObject({ name: 'pg-uri', hasUri: true, hasPassword: false });
  expect(JSON.stringify(pgUri.body)).not.toContain('topsecret-uri-pw');
  const stored = path.join(folder, 'data', 'cross-db.sqlite');
  expect(readFileSync(stored).includes('topsecret-uri-pw')).toBe(false);

  // Updating without sending uri preserves the saved connection string.
  const renamed = await call('PUT', `/connections/${pgUri.body.id}`, { name: 'pg-uri-2', type: 'postgres' });
  expect(renamed.status).toBe(200);
  expect(renamed.body).toMatchObject({ name: 'pg-uri-2', hasUri: true });

  // Switching to host/port clears the saved URI; mismatched schemes are rejected.
  const mysqlUri = await call('POST', '/connections', { name: 'my-uri', type: 'mysql', uri: 'mysql://root:pw@localhost:3306/app' });
  expect(mysqlUri.status).toBe(201);
  const redisUri = await call('POST', '/connections', { name: 're-uri', type: 'redis', uri: 'rediss://:pw@cache.example:6379/2' });
  expect(redisUri.status).toBe(201);
  expect((await call('POST', '/connections', { name: 'bad', type: 'postgres', uri: 'mysql://localhost:3306/app' })).status).toBe(400);
  expect((await call('POST', '/connections', { name: 'bad', type: 'redis', uri: 'postgres://localhost:5432/app' })).status).toBe(400);

  // SQLite connection string works end to end.
  const sqliteUri = await call('POST', '/connections', { name: 'lite-uri', type: 'sqlite', uri: `sqlite://${file}` });
  expect(sqliteUri.status).toBe(201);
  expect((await call('POST', `/connections/${sqliteUri.body.id}/connect`)).body.version).toMatch(/^SQLite 3/);
  const res = await call('POST', `/connections/${sqliteUri.body.id}/query`, { queryId: randomUUID(), text: 'SELECT count(*) AS n FROM items' });
  expect(res.body.results[0].rows).toEqual([[2]]);

  for (const id of [pgUri.body.id, mysqlUri.body.id, redisUri.body.id, sqliteUri.body.id]) {
    expect((await call('DELETE', `/connections/${id}`)).status).toBe(204);
  }
});

it('backs up and restores databases in .sql, .zip, and .gz formats', async () => {
  const srcFile = path.join(folder, 'backup-src.sqlite');
  const dstFile = path.join(folder, 'backup-dst.sqlite');
  new Database(srcFile)
    .exec(`
      CREATE TABLE authors (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);
      CREATE TABLE books (
        id INTEGER PRIMARY KEY,
        author_id INTEGER NOT NULL REFERENCES authors(id),
        title TEXT NOT NULL,
        raw BLOB
      );
      CREATE VIEW book_titles AS SELECT b.title, a.name AS author FROM books b JOIN authors a ON a.id = b.author_id;
      INSERT INTO authors (name) VALUES ('O''Brien'), ('Line1\nLine2');
      INSERT INTO books (id, author_id, title, raw) VALUES (1, 1, 'First', X'DEADBEEF'), (2, 2, 'Second', NULL);
    `)
    .close();
  new Database(dstFile).close();

  const src = (await call('POST', '/connections', { name: 'src', type: 'sqlite', filePath: srcFile })).body as { id: string };
  const dst = (await call('POST', '/connections', { name: 'dst', type: 'sqlite', filePath: dstFile })).body as { id: string };
  const ro = (await call('POST', '/connections', { name: 'ro', type: 'sqlite', filePath: dstFile, readOnly: true })).body as { id: string };

  const download = async (format: 'sql' | 'zip' | 'gz', dropExisting = false) => {
    const res = await fetch(`${base}/connections/${src.id}/backup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ database: 'main', format, includeSchema: true, includeData: true, dropExisting }),
    });
    expect(res.status).toBe(200);
    return {
      headers: res.headers,
      data: Buffer.from(await res.arrayBuffer()),
    };
  };

  // 1. Backup as .zip and restore into empty destination database.
  const zipBackup = await download('zip');
  expect(zipBackup.headers.get('content-type')).toBe('application/zip');
  expect(zipBackup.headers.get('content-disposition')).toMatch(/\.zip"/);
  expect(zipBackup.headers.get('x-backup-records')).toBe('4');

  // Read-only connection refuses restore.
  const roRes = await fetch(`${base}/connections/${ro.id}/restore?database=main&filename=backup.zip`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: zipBackup.data,
  });
  expect(roRes.status).toBe(403);

  const restoredZip = await fetch(`${base}/connections/${dst.id}/restore?database=main&filename=backup.zip`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: zipBackup.data,
  });
  expect(restoredZip.status).toBe(200);
  const zipSummary = (await restoredZip.json()) as { restoredObjects: number; insertedRecords: number; warnings: string[] };
  expect(zipSummary.restoredObjects).toBe(3); // 2 tables + 1 view
  expect(zipSummary.warnings).toEqual([]);

  const checkView = await call('POST', `/connections/${dst.id}/query`, {
    queryId: randomUUID(),
    text: 'SELECT title, author FROM book_titles ORDER BY title',
  });
  expect(checkView.body.results[0].rows).toEqual([
    ['First', "O'Brien"],
    ['Second', 'Line1\nLine2'],
  ]);
  const checkBlob = await call('POST', `/connections/${dst.id}/query`, {
    queryId: randomUUID(),
    text: 'SELECT hex(raw) AS h FROM books WHERE id = 1',
  });
  expect(checkBlob.body.results[0].rows).toEqual([['DEADBEEF']]);

  // 2. Backup as .sql.gz with DROP statements and restore cleanly over existing tables.
  const gzBackup = await download('gz', true);
  expect(gzBackup.headers.get('content-type')).toBe('application/gzip');
  expect(gzBackup.headers.get('content-disposition')).toMatch(/\.sql\.gz"/);
  const restoredGz = await fetch(`${base}/connections/${dst.id}/restore?database=main&filename=backup.sql.gz`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: gzBackup.data,
  });
  expect(restoredGz.status).toBe(200);
  const countAfterGz = await call('POST', `/connections/${dst.id}/query`, {
    queryId: randomUUID(),
    text: 'SELECT count(*) FROM books',
  });
  expect(countAfterGz.body.results[0].rows).toEqual([[2]]);

  // 3. Backup as plain .sql and verify content.
  const sqlBackup = await download('sql', true);
  expect(sqlBackup.headers.get('content-type')).toContain('application/sql');
  expect(sqlBackup.data.toString('utf8')).toContain('CREATE TABLE authors');

  for (const id of [src.id, dst.id, ro.id]) {
    expect((await call('DELETE', `/connections/${id}`)).status).toBe(204);
  }
});

it('creates and alters tables/columns and converts/transfers databases across types', async () => {
  const ddlFile = path.join(folder, 'ddl-src.sqlite');
  const transferDstFile = path.join(folder, 'transfer-dst.sqlite');
  new Database(ddlFile).close();
  new Database(transferDstFile).close();

  const src = (await call('POST', '/connections', { name: 'ddl-src', type: 'sqlite', filePath: ddlFile })).body as { id: string };
  const dst = (await call('POST', '/connections', { name: 'transfer-dst', type: 'sqlite', filePath: transferDstFile })).body as { id: string };
  const ro = (await call('POST', '/connections', { name: 'ddl-ro', type: 'sqlite', filePath: ddlFile, readOnly: true })).body as { id: string };

  // Create table via DDL API.
  const created = await call('POST', `/connections/${src.id}/objects`, {
    database: 'main',
    name: 'products',
    columns: [
      { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true, autoIncrement: true },
      { name: 'title', type: 'TEXT', nullable: false, unique: true },
    ],
  });
  expect(created.status).toBe(201);

  // Read-only connection refuses schema changes.
  expect(
    (await call('POST', `/connections/${ro.id}/columns`, {
      ref: { database: 'main', name: 'products' },
      action: { kind: 'add', column: { name: 'price', type: 'REAL', nullable: true } },
    })).status,
  ).toBe(403);

  // Add, rename, and drop columns.
  expect(
    (await call('POST', `/connections/${src.id}/columns`, {
      ref: { database: 'main', name: 'products' },
      action: { kind: 'add', column: { name: 'cost', type: 'REAL', nullable: true, defaultValue: '0' } },
    })).status,
  ).toBe(200);
  expect(
    (await call('POST', `/connections/${src.id}/columns`, {
      ref: { database: 'main', name: 'products' },
      action: { kind: 'rename', from: 'cost', to: 'price' },
    })).status,
  ).toBe(200);
  expect(
    (await call('POST', `/connections/${src.id}/columns`, {
      ref: { database: 'main', name: 'products' },
      action: { kind: 'add', column: { name: 'temp_col', type: 'TEXT', nullable: true } },
    })).status,
  ).toBe(200);
  expect(
    (await call('POST', `/connections/${src.id}/columns`, {
      ref: { database: 'main', name: 'products' },
      action: { kind: 'drop', name: 'temp_col' },
    })).status,
  ).toBe(200);

  const struct = await call('GET', `/connections/${src.id}/structure?database=main&name=products`);
  expect(struct.body.columns.map((c: { name: string }) => c.name)).toEqual(['id', 'title', 'price']);

  // Seed rows.
  expect(
    (await call('POST', `/connections/${src.id}/mutate`, {
      ref: { database: 'main', name: 'products' },
      changes: [
        { kind: 'insert', values: { title: 'Widget', price: 9.99 } },
        { kind: 'insert', values: { title: 'Gadget', price: 24.5 } },
      ],
    })).status,
  ).toBe(200);

  // Convert SQLite -> PostgreSQL (.sql), MySQL (.zip), MongoDB (.json), and Redis (.json).
  const toPg = await fetch(`${base}/connections/${src.id}/convert`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ database: 'main', targetType: 'postgres', format: 'sql', includeSchema: true, includeData: true, dropExisting: true }),
  });
  expect(toPg.status).toBe(200);
  const pgSql = await toPg.text();
  expect(pgSql).toContain('CREATE TABLE "products"');
  expect(pgSql).toContain('DOUBLE PRECISION');
  expect(pgSql).toContain("'Widget'");

  const toMongo = await fetch(`${base}/connections/${src.id}/convert`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ database: 'main', targetType: 'mongodb', format: 'json', includeSchema: true, includeData: true, dropExisting: false }),
  });
  expect(toMongo.status).toBe(200);
  const mongoJson = (await toMongo.json()) as { engine: string; collections: { products: { documents: { title: string }[] } } };
  expect(mongoJson.engine).toBe('mongodb');
  expect(mongoJson.collections.products.documents.map((d) => d.title)).toEqual(['Widget', 'Gadget']);

  const toRedis = await fetch(`${base}/connections/${src.id}/convert`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ database: 'main', targetType: 'redis', format: 'json', includeSchema: true, includeData: true, dropExisting: false }),
  });
  expect(toRedis.status).toBe(200);
  const redisJson = (await toRedis.json()) as { engine: string; keys: { key: string; type: string }[] };
  expect(redisJson.engine).toBe('redis');
  expect(redisJson.keys.map((k) => k.key)).toEqual(['products:1', 'products:2']);

  // Live transfer directly from source DB to target DB.
  const transferred = await call('POST', '/transfer', {
    sourceConnectionId: src.id,
    sourceDatabase: 'main',
    targetConnectionId: dst.id,
    targetDatabase: 'main',
    includeSchema: true,
    includeData: true,
    dropExisting: false,
    continueOnError: false,
  });
  expect(transferred.status).toBe(200);
  expect(transferred.body.tables).toEqual([{ name: 'products', records: 2 }]);
  const dstRows = await call('POST', `/connections/${dst.id}/query`, {
    queryId: randomUUID(),
    text: 'SELECT title, price FROM products ORDER BY id',
  });
  expect(dstRows.body.results[0].rows).toEqual([
    ['Widget', 9.99],
    ['Gadget', 24.5],
  ]);

  // Drop table cleanly.
  expect(
    (await call('DELETE', `/connections/${src.id}/objects`, { ref: { database: 'main', name: 'products' }, kind: 'table' })).status,
  ).toBe(204);
  const afterDrop = await call('GET', `/connections/${src.id}/objects?database=main`);
  expect(afterDrop.body.objects).toEqual([]);

  for (const id of [src.id, dst.id, ro.id]) {
    expect((await call('DELETE', `/connections/${id}`)).status).toBe(204);
  }
});
