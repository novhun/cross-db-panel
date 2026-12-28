import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAdapter } from '../src/adapters/adapter.factory.js';
import type { BrowseOptions, IDatabaseAdapter, RowChange } from '../src/adapters/base.adapter.js';
import { configFromUrl, mustRun, run } from './helpers.js';

const page: BrowseOptions = { offset: 0, limit: 100, sort: null, filters: [] };
const mongoUrl = process.env['TEST_MONGO_URL'];
const redisUrl = process.env['TEST_REDIS_URL'];

describe.skipIf(!mongoUrl)('mongodb', () => {
  const database = 'crossdb_test';
  const ref = { database, name: 'crossdb_users' };
  let adapter: IDatabaseAdapter;
  const exec = (text: string, options = {}) => mustRun(adapter, text, { database, ...options });

  beforeAll(async () => {
    adapter = createAdapter({ ...configFromUrl('mongodb', mongoUrl!), database });
    await exec(`
      db.runCommand({ dropDatabase: 1 });
      db.crossdb_users.insertMany([
        { _id: ObjectId("65a000000000000000000001"), name: "Ada", age: 36, big: NumberLong("9007199254740993"), tags: ["a"] },
        { _id: ObjectId("65a000000000000000000002"), name: "Bob", age: 5, at: ISODate("2024-01-02T03:04:05Z") },
        { _id: 3, name: "Cy", age: "5", "odd.name": 1, price: NumberDecimal("1.10") }
      ]);
      db.crossdb_users.createIndex({ name: 1 }, { unique: true })`);
  });
  afterAll(async () => {
    await exec('db.runCommand({ dropDatabase: 1 })');
    await adapter.close();
  });

  it('explores', async () => {
    expect(await adapter.ping()).toMatch(/^MongoDB \d/);
    expect(await adapter.listDatabases()).toContain(database);
    expect((await adapter.listObjects(database, 'USER')).objects).toEqual([{ name: 'crossdb_users', kind: 'collection' }]);
    const structure = await adapter.describe(ref);
    expect(structure.indexes).toContainEqual({ name: 'name_1', columns: ['name'], unique: true });
    expect(structure.columns.map(({ name }) => name)).toEqual(['_id', 'name', 'age', 'big', 'tags', 'at', 'odd.name', 'price']);
  });

  it('browses with types intact', async () => {
    const { rows, columns, total } = await adapter.browse(ref, page);
    expect(total).toBe(3);
    const cell = (row: number, name: string) => rows[row]![columns.findIndex((column) => column.name === name)];
    expect(cell(0, 'name')).toBe('Cy');
    expect(cell(0, 'price')).toEqual({ $numberDecimal: '1.10' });
    expect(cell(1, '_id')).toEqual({ $oid: '65a000000000000000000001' });
    expect(cell(1, 'big')).toEqual({ $numberLong: '9007199254740993' });
    expect(cell(2, 'at')).toEqual({ $date: '2024-01-02T03:04:05.000Z' });
    const filtered = async (column: string, operator: 'eq' | 'gt' | 'contains', value: string) =>
      (await adapter.browse(ref, { ...page, filters: [{ column, operator, value }] })).total;
    expect(await filtered('age', 'eq', '5')).toBe(2);
    expect(await filtered('age', 'gt', '10')).toBe(1);
    expect(await filtered('_id', 'eq', '65a000000000000000000002')).toBe(1);
    expect(await filtered('name', 'contains', '.')).toBe(0);
  });

  it('edits documents', async () => {
    const changes: RowChange[] = [
      { kind: 'insert', values: { name: 'Dee', when: { $date: '2024-05-05T00:00:00.000Z' } } },
      { kind: 'update', key: { _id: { $oid: '65a000000000000000000001' } }, values: { tags: ['$x', { b: 1 }], name: '$literal' } },
      { kind: 'update', key: { _id: 3 }, values: { 'odd.name': 2 } },
      { kind: 'delete', key: { _id: { $oid: '65a000000000000000000002' } } },
    ];
    expect(await adapter.mutate(ref, changes)).toBe(4);
    const { results } = await exec('db.crossdb_users.find({ name: "$literal" }, { tags: 1, big: 1, _id: 0 }); db.crossdb_users.find({ _id: 3 }); db.crossdb_users.find({ when: { $type: "date" } })');
    expect(results[0]!.rows).toEqual([[{ $numberLong: '9007199254740993' }, ['$x', { b: 1 }]]]);
    expect(results[1]!.columns.map(({ name }) => name)).toContain('odd.name');
    expect(results[1]!.rows[0]).toContain(2);
    expect(results[2]!.rows).toHaveLength(1);
    await expect(adapter.mutate(ref, [{ kind: 'delete', key: { _id: { $ne: null } } }])).rejects.toMatchObject({ status: 409 });
  });

  it('limits, aggregates, times out and respects read-only', async () => {
    const { results } = await exec('db.crossdb_users.find().sort({ _id: 1 }); db.crossdb_users.aggregate([{ $group: { _id: null, n: { $sum: 1 } } }])', { maxRows: 1 });
    expect(results[0]).toMatchObject({ truncated: true });
    expect(results[1]!.rows).toEqual([[null, 3]]);

    const startedAt = Date.now();
    const slow = await run(adapter, 'db.crossdb_users.find({ $where: "sleep(5000) || true" })', { database, signal: AbortSignal.timeout(400) });
    expect(slow.error).not.toBeNull();
    expect(Date.now() - startedAt).toBeLessThan(3000);

    const readOnly = createAdapter({ ...configFromUrl('mongodb', mongoUrl!), database, readOnly: true });
    expect((await run(readOnly, 'db.crossdb_users.deleteMany({})')).error?.message).toMatch(/read-only/);
    expect((await run(readOnly, 'db.crossdb_users.aggregate([{ $out: "x" }])')).error?.message).toMatch(/read-only/);
    expect((await run(readOnly, 'db.crossdb_users.countDocuments()')).results[0]!.rows).toEqual([[3]]);
    await readOnly.close();
  });
});

describe.skipIf(!redisUrl)('redis', () => {
  const database = '9';
  let adapter: IDatabaseAdapter;
  const exec = (text: string) => mustRun(adapter, text, { database });
  const rows = async (name: string, options = page) => (await adapter.browse({ database, name }, options)).rows;
  const save = (name: string, ...changes: RowChange[]) => adapter.mutate({ database, name }, changes);
  const clean = 'DEL crossdb:s crossdb:h crossdb:l crossdb:set crossdb:z crossdb:x crossdb:b';

  beforeAll(async () => {
    adapter = createAdapter({ ...configFromUrl('redis', redisUrl!), database: '0' });
    await exec(`${clean}
      SET crossdb:s "hello world" EX 100
      HSET crossdb:h a 1 b 2
      RPUSH crossdb:l a b a c
      SADD crossdb:set x y
      ZADD crossdb:z 1.5 one 2 two
      XADD crossdb:x 1-1 k v`);
  });
  afterAll(async () => {
    await exec(clean);
    await adapter.close();
  });

  it('explores', async () => {
    expect(await adapter.ping()).toMatch(/^(Redis|Valkey) \d/);
    expect((await adapter.listDatabases()).length).toBeGreaterThan(9);
    const { objects } = await adapter.listObjects(database, 'crossdb:');
    expect(objects.map(({ name, detail }) => `${name}=${detail}`)).toEqual([
      'crossdb:h=hash', 'crossdb:l=list', 'crossdb:s=string', 'crossdb:set=set', 'crossdb:x=stream', 'crossdb:z=zset',
    ]);
    expect((await adapter.describe({ database, name: 'crossdb:s' })).properties[1]!.value).toMatch(/^In \d+ s$/);
  });

  it('browses every type', async () => {
    expect(await rows('crossdb:s')).toEqual([['crossdb:s', 'hello world']]);
    expect(await rows('crossdb:h')).toEqual([['a', '1'], ['b', '2']]);
    expect(await rows('crossdb:l', { ...page, offset: 1, limit: 2 })).toEqual([[1, 'b'], [2, 'a']]);
    expect(await rows('crossdb:z')).toEqual([['one', 1.5], ['two', 2]]);
    expect(await rows('crossdb:x')).toEqual([['1-1', { k: 'v' }]]);
    await expect(rows('crossdb:none')).rejects.toMatchObject({ status: 404 });
  });

  it('edits', async () => {
    await save('crossdb:s', { kind: 'update', key: { key: 'crossdb:s' }, values: { value: 'bye' } });
    expect((await exec('GET crossdb:s\nTTL crossdb:s')).results.map((result) => result.rows[0]![0])).toEqual(['bye', expect.any(Number)]);
    expect((await exec('TTL crossdb:s')).results[0]!.rows[0]![0]).toBeGreaterThan(0);

    await save('crossdb:h', { kind: 'update', key: { field: 'a' }, values: { field: 'z' } }, { kind: 'insert', values: { field: 'n', value: '3' } });
    expect(await rows('crossdb:h')).toEqual([['b', '2'], ['n', '3'], ['z', '1']]);

    await save('crossdb:l', { kind: 'delete', key: { index: 0 } }, { kind: 'update', key: { index: 3 }, values: { value: 'C' } }, { kind: 'insert', values: { value: 'd' } });
    expect((await rows('crossdb:l')).map((row) => row[1])).toEqual(['b', 'a', 'C', 'd']);

    await save('crossdb:z', { kind: 'update', key: { member: 'one' }, values: { score: '9' } });
    expect(await rows('crossdb:z')).toEqual([['two', 2], ['one', 9]]);
    await expect(save('crossdb:set', { kind: 'delete', key: { member: 'x' } }, { kind: 'delete', key: { member: 'gone' } })).rejects.toMatchObject({ status: 409 });
    expect(await rows('crossdb:set')).toEqual([['x'], ['y']]);
  });

  it('runs commands, stops blocking ones and respects read-only', async () => {
    expect((await exec('HGETALL crossdb:h')).results[0]!.columns.map(({ name }) => name)).toEqual(['field', 'value']);
    const partial = await run(adapter, 'PING\nNOPE x', { database });
    expect(partial.results).toHaveLength(1);
    expect(partial.error?.message).toMatch(/unknown command/i);
    const startedAt = Date.now();
    const blocked = await run(adapter, 'BLPOP crossdb:none 30', { database, signal: AbortSignal.timeout(300) });
    expect(blocked.error).not.toBeNull();
    expect(Date.now() - startedAt).toBeLessThan(2000);

    const readOnly = createAdapter({ ...configFromUrl('redis', redisUrl!), database, readOnly: true });
    expect((await run(readOnly, 'GET crossdb:s')).error).toBeNull();
    expect((await run(readOnly, 'DEL crossdb:s')).error?.message).toMatch(/read-only/);
    await readOnly.close();
  });

  it('explains a wrong password', async () => {
    const wrong = createAdapter({ ...configFromUrl('redis', redisUrl!), password: 'wrong' });
    await expect(wrong.ping()).rejects.toThrow(/WRONGPASS|AUTH/i);
    await wrong.close();
  });
});
