import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAdapter } from '../src/adapters/adapter.factory.js';
import type { BrowseOptions, ConnectionConfig, IDatabaseAdapter, ObjectRef } from '../src/adapters/base.adapter.js';
import { configFromUrl, mustRun, run } from './helpers.js';

const folder = mkdtempSync(path.join(tmpdir(), 'crossdb-'));
const sqliteFile = path.join(folder, 'test.sqlite');
new Database(sqliteFile).exec('CREATE TABLE seed (x); DROP TABLE seed').close();

const BIG = '9007199254740993';
const page: BrowseOptions = { offset: 0, limit: 100, sort: null, filters: [] };

interface Engine {
  name: string;
  config: ConnectionConfig | null;
  schema?: string;
  setup: string;
  slow: string;
  binary: string;
}

const people = (extra: string) => `
  CREATE TABLE crossdb_people (
    id BIGINT PRIMARY KEY, name VARCHAR(50) NOT NULL, note TEXT, price DECIMAL(20, 4), ${extra}
  );
  INSERT INTO crossdb_people (id, name, note, price) VALUES
    (1, 'Ada', NULL, 12345678901234.5678), (2, 'Bob', 'semi;colon', 1), (3, '100%', '', NULL),
    (${BIG}, 'Big', 'big', 2), (9007199254740992, 'Near', 'near', 2);
  CREATE TABLE crossdb_nokey (a INTEGER);
  INSERT INTO crossdb_nokey VALUES (1);
  CREATE VIEW crossdb_view AS SELECT name FROM crossdb_people;`;
const drop = `
  DROP VIEW IF EXISTS crossdb_view;
  DROP TABLE IF EXISTS crossdb_pets; DROP TABLE IF EXISTS crossdb_nokey; DROP TABLE IF EXISTS crossdb_people;`;

const env = process.env;
const engines: Engine[] = [
  {
    name: 'sqlite',
    config: { ...configFromUrl('sqlite', 'file://localhost/'), filePath: sqliteFile },
    setup: people('data BLOB'),
    slow: 'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT count(*) FROM n',
    binary: "x'00ff'",
  },
  {
    name: 'postgres',
    config: env['TEST_POSTGRES_URL'] ? configFromUrl('postgres', env['TEST_POSTGRES_URL']) : null,
    schema: 'public',
    setup: people('data BYTEA'),
    slow: 'SELECT pg_sleep(30)',
    binary: "'\\x00ff'::bytea",
  },
  {
    name: 'mysql',
    config: env['TEST_MYSQL_URL'] ? configFromUrl('mysql', env['TEST_MYSQL_URL']) : null,
    setup: people('data BLOB'),
    slow: 'SELECT SLEEP(30) FROM crossdb_people',
    binary: "x'00ff'",
  },
];

afterAll(() => rmSync(folder, { recursive: true, force: true }));

for (const engine of engines) {
  describe.skipIf(!engine.config)(engine.name, () => {
    let adapter: IDatabaseAdapter;
    const ref = (name: string): ObjectRef => ({ database: engine.config!.database || 'main', schema: engine.schema, name });

    beforeAll(async () => {
      adapter = createAdapter(engine.config!);
      await mustRun(adapter, drop + engine.setup);
      await mustRun(adapter, `UPDATE crossdb_people SET data = ${engine.binary} WHERE id = 1`);
    });
    afterAll(async () => {
      await mustRun(adapter, drop);
      await adapter.close();
    });

    it('explores the schema', async () => {
      expect(await adapter.ping()).toMatch(/\d+\.\d+/);
      expect(await adapter.listDatabases()).toContain(ref('x').database);
      const { objects } = await adapter.listObjects(ref('x').database, 'CROSSDB_');
      expect(objects.map(({ name, kind }) => [name, kind])).toEqual([
        ['crossdb_nokey', 'table'],
        ['crossdb_people', 'table'],
        ['crossdb_view', 'view'],
      ]);
      const columns = await adapter.listColumns(ref('x').database);
      expect(columns.find((entry) => entry.table === 'crossdb_people')?.columns).toEqual(['id', 'name', 'note', 'price', 'data']);
    });

    it('describes keys and indexes', async () => {
      await mustRun(
        adapter,
        `CREATE TABLE crossdb_pets (id INTEGER PRIMARY KEY, owner BIGINT, FOREIGN KEY (owner) REFERENCES crossdb_people (id));
         CREATE UNIQUE INDEX crossdb_owner ON crossdb_pets (owner, id)`,
      );
      const structure = await adapter.describe(ref('crossdb_pets'));
      expect(structure.columns.map(({ name, primaryKey }) => [name, primaryKey])).toEqual([['id', true], ['owner', false]]);
      expect(structure.indexes).toContainEqual({ name: 'crossdb_owner', columns: ['owner', 'id'], unique: true });
      expect(structure.foreignKeys).toMatchObject([{ columns: ['owner'], referencedTable: 'crossdb_people', referencedColumns: ['id'] }]);
      await mustRun(adapter, 'DROP TABLE crossdb_pets');
    });

    it('pages, sorts and filters without losing precision', async () => {
      const all = await adapter.browse(ref('crossdb_people'), page);
      expect(all).toMatchObject({ total: 5, totalIsEstimate: false, editable: true });
      expect(all.rows.map((row) => row[0])).toEqual([1, 2, 3, '9007199254740992', BIG]);
      expect(all.rows[0]).toMatchObject([1, 'Ada', null, engine.name === 'sqlite' ? 12345678901234.568 : '12345678901234.5678', { $hex: '00ff', size: 2 }]);

      const second = await adapter.browse(ref('crossdb_people'), { ...page, offset: 1, limit: 2, sort: { column: 'name', direction: 'desc' } });
      expect(second.rows.map((row) => row[1])).toEqual(['Bob', 'Big']);

      const names = async (filter: BrowseOptions['filters'][number]) => {
        const result = await adapter.browse(ref('crossdb_people'), { ...page, filters: [filter] });
        expect(result.total).toBe(result.rows.length);
        return result.rows.map((row) => row[1]);
      };
      expect(await names({ column: 'id', operator: 'eq', value: BIG })).toEqual(['Big']);
      expect(await names({ column: 'id', operator: 'lte', value: '2' })).toEqual(['Ada', 'Bob']);
      expect(await names({ column: 'name', operator: 'contains', value: '%' })).toEqual(['100%']);
      expect(await names({ column: 'name', operator: 'starts_with', value: 'b' })).toEqual(['Bob', 'Big']);
      expect(await names({ column: 'note', operator: 'is_null', value: '' })).toEqual(['Ada']);
      expect(await names({ column: 'name', operator: 'eq', value: "' OR 1=1 --" })).toEqual([]);
    });

    it('saves changes together or not at all', async () => {
      const table = ref('crossdb_people');
      await adapter.mutate(table, [
        { kind: 'insert', values: { id: '10', name: "O'Neil", price: '1.5' } },
        { kind: 'update', key: { id: BIG }, values: { note: null, name: 'Bigger' } },
        { kind: 'delete', key: { id: 2 } },
      ]);
      const after = await adapter.browse(table, page);
      expect(after.rows.map((row) => row[1])).toEqual(['Ada', '100%', "O'Neil", 'Near', 'Bigger']);

      await expect(
        adapter.mutate(table, [
          { kind: 'delete', key: { id: 1 } },
          { kind: 'update', key: { id: 404 }, values: { name: 'x' } },
        ]),
      ).rejects.toMatchObject({ status: 409 });
      expect((await adapter.browse(table, page)).total).toBe(5);
      // Saving the value a row already has is not a conflict.
      await adapter.mutate(table, [{ kind: 'update', key: { id: 1 }, values: { name: 'Ada' } }]);
    });

    it('does not offer editing without a primary key or on views', async () => {
      expect((await adapter.browse(ref('crossdb_nokey'), page)).editable).toBe(false);
      expect((await adapter.browse(ref('crossdb_view'), page)).editable).toBe(false);
      await expect(adapter.mutate(ref('crossdb_nokey'), [{ kind: 'delete', key: { a: 1 } }])).rejects.toThrow(/primary key/);
    });

    it('returns each result, and what ran before an error', async () => {
      const result = await run(adapter, 'SELECT 1 AS a, 2 AS a; SELECT name FROM crossdb_people ORDER BY id; SELECT nope FROM crossdb_people', { maxRows: 2 });
      expect(result.results).toHaveLength(2);
      expect(result.results[0]).toMatchObject({ rows: [[1, 2]], truncated: false });
      expect(result.results[1]!.rows).toHaveLength(2);
      expect(result.results[1]!.truncated).toBe(true);
      expect(result.error?.message).toMatch(/nope/);
    });

    it('reports affected rows and keeps column names of empty results', async () => {
      const { results } = await mustRun(adapter, 'UPDATE crossdb_nokey SET a = 2; SELECT a FROM crossdb_nokey WHERE a = 9');
      expect(results[0]!.affectedRows).toBe(1);
      expect(results[1]).toMatchObject({ columns: [{ name: 'a' }], rows: [] });
    });

    it('rolls back a transaction left open', async () => {
      const result = await run(adapter, 'BEGIN; DELETE FROM crossdb_nokey');
      expect(result.notices.join()).toMatch(/rolled back/);
      expect((await adapter.browse(ref('crossdb_nokey'), page)).total).toBe(1);
    });

    it('stops a slow query quickly', async () => {
      const startedAt = Date.now();
      const result = await run(adapter, engine.slow, { signal: AbortSignal.timeout(500), timeoutMs: 60_000 });
      expect(Date.now() - startedAt).toBeLessThan(3000);
      expect(result.error).not.toBeNull();
      expect((await adapter.browse(ref('crossdb_people'), page)).total).toBe(5);
    });

    it('refuses writes on a read-only connection', async () => {
      const readOnly = createAdapter({ ...engine.config!, readOnly: true });
      expect((await run(readOnly, 'SELECT 1')).error).toBeNull();
      expect((await run(readOnly, 'DELETE FROM crossdb_nokey')).error?.message).toMatch(/read.?only/i);
      expect((await run(readOnly, 'CREATE TABLE crossdb_x (a INTEGER)')).error?.message).toMatch(/read.?only/i);
      expect((await readOnly.browse(ref('crossdb_people'), page)).editable).toBe(false);
      await readOnly.close();
    });

    it('explains a failed connection', async () => {
      const broken = createAdapter({ ...engine.config!, port: 1, filePath: '/nope.sqlite' });
      await expect(broken.ping()).rejects.toThrow();
      await broken.close();
    });
  });
}
