import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { ColumnInfo } from '../src/adapters/base.adapter.js';
import { decrypt, encrypt } from '../src/utils/crypto.js';
import { parseMongoScript } from '../src/utils/mongoShell.js';
import { parseRedisScript } from '../src/utils/redisCommands.js';
import { splitSql } from '../src/utils/splitSql.js';
import { buildChange, buildSelect, type SqlDialect } from '../src/utils/sql.js';

describe('crypto', () => {
  const key = randomBytes(32);

  it('round-trips and never repeats a ciphertext', () => {
    const a = encrypt('pässword', key, 'ctx');
    expect(a).not.toBe(encrypt('pässword', key, 'ctx'));
    expect(a).not.toContain('pässword');
    expect(decrypt(a, key, 'ctx')).toBe('pässword');
  });

  it('rejects tampering, another key and another record', () => {
    const value = encrypt('secret', key, 'a:password');
    const parts = value.split(':');
    const body = Buffer.from(parts[3]!, 'base64');
    body[0]! ^= 1;
    expect(() => decrypt([...parts.slice(0, 3), body.toString('base64')].join(':'), key, 'a:password')).toThrow();
    expect(() => decrypt(value, randomBytes(32), 'a:password')).toThrow();
    expect(() => decrypt(value, key, 'b:password')).toThrow();
  });
});

describe('splitSql', () => {
  it('ignores semicolons in strings, comments and identifiers', () => {
    expect(splitSql(`select ';' as "a;b"; -- c;\n/* d; /* e; */ ; */ select 'it''s;';;`, 'postgres')).toEqual([
      `select ';' as "a;b"`,
      `-- c;\n/* d; /* e; */ ; */ select 'it''s;'`,
    ]);
  });

  it('understands PostgreSQL dollar quotes, escape strings and atomic bodies', () => {
    expect(splitSql(`do $x$ begin; $$ end; $x$; select $1; select e'\\';'; select 2`, 'postgres')).toHaveLength(4);
    expect(
      splitSql(
        'create function f() returns int begin atomic select case when true then 1 end; select 2; end; select 3',
        'postgres',
      ),
    ).toHaveLength(2);
  });

  it('keeps SQLite triggers whole', () => {
    const trigger = `create trigger t after insert on a begin update a set x = case when 1 then 2 end; delete from b; end`;
    expect(splitSql(`${trigger}; begin; select [a;b]; end;`, 'sqlite')).toEqual([trigger, 'begin', 'select [a;b]', 'end']);
  });

  it('returns nothing for comments only', () => {
    expect(splitSql('-- hello\n ; /* x */', 'postgres')).toEqual([]);
  });
});

describe('sql builder', () => {
  const dialect: SqlDialect = {
    quote: (name) => `"${name.replace(/"/g, '""')}"`,
    placeholder: (index) => `$${index}`,
    asText: (column) => column,
    like: 'LIKE',
    emptyInsert: 'DEFAULT VALUES',
  };
  const column = (name: string, primaryKey = false): ColumnInfo => ({
    name,
    type: 'text',
    nullable: true,
    primaryKey,
    defaultValue: null,
    generated: false,
  });
  const columns = [column('id', true), column('we"ird')];

  it('binds values, quotes names and escapes LIKE wildcards', () => {
    const { sql, params } = buildSelect(dialect, 't', columns, {
      offset: 10,
      limit: 5,
      sort: { column: 'we"ird', direction: 'desc' },
      filters: [{ column: 'we"ird', operator: 'contains', value: "50%_'; drop" }],
    });
    expect(sql).toBe(
      `SELECT "id", "we""ird" FROM t WHERE "we""ird" LIKE $1 ESCAPE '!' ORDER BY "we""ird" DESC, "id" LIMIT 5 OFFSET 10`,
    );
    expect(params).toEqual(["%50!%!_'; drop%"]);
  });

  it('refuses unknown columns and partial keys', () => {
    expect(() =>
      buildSelect(dialect, 't', columns, { offset: 0, limit: 1, sort: { column: 'x', direction: 'asc' }, filters: [] }),
    ).toThrow(/Unknown column/);
    expect(() => buildChange(dialect, 't', columns, { kind: 'delete', key: {} })).toThrow(/full primary key/);
    expect(() => buildChange(dialect, 't', [column('a')], { kind: 'delete', key: { a: 1 } })).toThrow(/no primary key/);
  });
});

describe('mongo shell parser', () => {
  it('reads shell syntax', () => {
    const [find, insert] = parseMongoScript(`
      // people
      db.users.find({ age: { $gt: 30, }, name: /^a\\/b/i }).sort({ age: -1 }).limit(5);
      db.getCollection("odd-name").insertOne({ 'k': [1, .5, -2e3], at: ISODate("2024-01-01"), id: ObjectId() })
    `);
    expect(find).toMatchObject({ collection: 'users', method: 'find', modifiers: [{ name: 'sort' }, { name: 'limit', args: [5] }] });
    expect((find!.args[0] as { name: { pattern: string } }).name.pattern).toBe('^a\\/b');
    expect(insert).toMatchObject({ collection: 'odd-name', method: 'insertOne' });
    expect((insert!.args[0] as { k: number[] }).k).toEqual([1, 0.5, -2000]);
  });

  it('supports dotted collections, database calls and bracket access', () => {
    expect(parseMongoScript('db.fs.files.find()')[0]).toMatchObject({ collection: 'fs.files', method: 'find' });
    expect(parseMongoScript('db.runCommand({ ping: 1 })')[0]).toMatchObject({ collection: null, method: 'runCommand' });
    expect(parseMongoScript('db["a b"].countDocuments({})')[0]).toMatchObject({ collection: 'a b' });
  });

  it('never evaluates code', () => {
    expect(() => parseMongoScript('db.a.find({ x: process.exit() })')).toThrow(/not supported/);
    expect(() => parseMongoScript('db.a.find({ x: constructor("return 1") })')).toThrow(/not supported/);
    expect(() => parseMongoScript('while(true){}')).toThrow(/expected a statement/);
  });
});

it('reads redis-cli quoting', () => {
  expect(parseRedisScript(`# note\nSET k "a \\"b\\"\\n"\nGET 'it\\'s' `)).toEqual([
    ['SET', 'k', 'a "b"\n'],
    ['GET', "it's"],
  ]);
  expect(() => parseRedisScript('GET "x')).toThrow(/Unbalanced/);
});
