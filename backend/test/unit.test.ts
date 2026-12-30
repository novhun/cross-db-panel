import { randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import type { ColumnInfo } from '../src/adapters/base.adapter.js';
import { extractSqlScripts, unpackRestoreFile } from '../src/utils/backup.js';
import {
  parseMysqlUri,
  redisUriDatabase,
  sqliteFilePathFromUri,
  uriDatabase,
  validateConnectionUri,
  withPostgresUriDatabase,
  withRedisUriDatabase,
} from '../src/utils/connectionUri.js';
import { decrypt, encrypt } from '../src/utils/crypto.js';
import { parseMongoScript } from '../src/utils/mongoShell.js';
import { parseRedisScript } from '../src/utils/redisCommands.js';
import { splitSql } from '../src/utils/splitSql.js';
import { buildChange, buildSelect, type SqlDialect } from '../src/utils/sql.js';
import { buildCreateTableFromDraft, buildInsertStatements, sortTablesByDependencies, sqlLiteral } from '../src/utils/sqlDump.js';
import {
  buildCreateTableSql,
  convertValueForMongo,
  convertValueForSql,
  normalizeColumnType,
  toSqlType,
} from '../src/utils/typeConverter.js';
import { createZip, isZipBuffer, readZip } from '../src/utils/zip.js';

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

describe('connectionUri', () => {
  it('validates schemes per engine', () => {
    expect(validateConnectionUri('postgres', 'postgresql://user:pass@localhost:5432/app?sslmode=require')).toBeNull();
    expect(validateConnectionUri('postgres', 'mysql://localhost:3306/app')).toMatch(/postgres:\/\//);
    expect(validateConnectionUri('mysql', 'mariadb://root:pw@127.0.0.1:3306/shop')).toBeNull();
    expect(validateConnectionUri('mysql', 'postgres://localhost/shop')).toMatch(/mysql:\/\//);
    expect(validateConnectionUri('mongodb', 'mongodb+srv://u:p@cluster.example.net/app')).toBeNull();
    expect(validateConnectionUri('redis', 'rediss://:secret@cache.example.net:6379/2')).toBeNull();
    expect(validateConnectionUri('redis', 'redis://localhost:6379/notanumber')).toMatch(/number/);
    expect(validateConnectionUri('sqlite', 'sqlite:///tmp/app.sqlite')).toBeNull();
    expect(validateConnectionUri('sqlite', 'sqlite://relative.db')).toMatch(/valid|absolute/i);
  });

  it('extracts and replaces database names on Postgres and Redis URIs', () => {
    expect(uriDatabase('postgresql://u:p@host:5432/prod_db?sslmode=require')).toBe('prod_db');
    expect(withPostgresUriDatabase('postgresql://u:p@host:5432/prod_db?sslmode=require', 'analytics')).toBe(
      'postgresql://u:p@host:5432/analytics?sslmode=require',
    );
    expect(withPostgresUriDatabase('postgres://u:p@h1:5432,h2:5432/db1?sslmode=require', 'db2')).toBe(
      'postgres://u:p@h1:5432,h2:5432/db2?sslmode=require',
    );
    expect(redisUriDatabase('rediss://:pw@host:6379/3')).toBe('3');
    expect(redisUriDatabase('redis://host:6379?db=4')).toBe('4');
    expect(withRedisUriDatabase('rediss://:pw@host:6379/3?db=3&family=4', 7)).toBe('rediss://:pw@host:6379/7?family=4');
    expect(sqliteFilePathFromUri('sqlite:///tmp/my%20app.sqlite')).toBe('/tmp/my app.sqlite');
  });

  it('parses MySQL and MariaDB URIs including SSL modes', () => {
    expect(parseMysqlUri('mysql://alice:p%40ss@db.example:3307/shop?ssl-mode=REQUIRED&charset=utf8mb4')).toEqual({
      host: 'db.example',
      port: 3307,
      user: 'alice',
      password: 'p@ss',
      database: 'shop',
      ssl: { rejectUnauthorized: true },
      charset: 'utf8mb4',
    });
    expect(parseMysqlUri('mariadb://root@localhost/app?ssl=true&allowPublicKeyRetrieval=true')).toMatchObject({
      host: 'localhost',
      port: 3306,
      user: 'root',
      database: 'app',
      ssl: { rejectUnauthorized: true },
      allowPublicKeyRetrieval: true,
    });
    expect(parseMysqlUri('mysql://u:p@host/db?ssl={"rejectUnauthorized":false}').ssl).toEqual({ rejectUnauthorized: false });
    expect(parseMysqlUri('mysql://u:p@host/db?ssl-mode=DISABLED').ssl).toBeUndefined();
  });
});

describe('zip and backup utilities', () => {
  it('round-trips compressed and stored ZIP entries with UTF-8 names', () => {
    const bigSql = Buffer.from('INSERT INTO items VALUES (1, \'hello world\');\n'.repeat(200), 'utf8');
    const tiny = Buffer.from('ok', 'utf8');
    const archive = createZip([
      { name: 'manifest.json', content: tiny },
      { name: 'dumps/café.sql', content: bigSql },
    ]);
    expect(isZipBuffer(archive)).toBe(true);
    expect(archive.length).toBeLessThan(bigSql.length);
    const extracted = readZip(archive);
    expect(extracted.map((e) => e.name)).toEqual(['manifest.json', 'dumps/café.sql']);
    expect(extracted[0]!.content.toString('utf8')).toBe('ok');
    expect(extracted[1]!.content.equals(bigSql)).toBe(true);
  });

  it('rejects path traversal and corrupted ZIP checksums', () => {
    expect(() => createZip([{ name: '../escape.sql', content: Buffer.from('x') }])).toThrow(/Invalid ZIP/);
    const archive = createZip([{ name: 'a.sql', content: Buffer.from('SELECT 1;') }]);
    // Flip a byte in the CRC32 field of the central directory or payload.
    const tampered = Buffer.from(archive);
    tampered[tampered.indexOf(Buffer.from('SELECT 1;'))]! ^= 0xff;
    expect(() => readZip(tampered)).toThrow(/Checksum|decompress/i);
  });

  it('unpacks .sql, .zip, and .sql.gz files', () => {
    const sql = 'CREATE TABLE t (id INT); INSERT INTO t VALUES (1);';
    expect(extractSqlScripts(unpackRestoreFile('dump.sql', Buffer.from(sql)))).toEqual([sql]);
    expect(extractSqlScripts(unpackRestoreFile('dump.sql.gz', gzipSync(Buffer.from(sql))))).toEqual([sql]);
    const zip = createZip([
      { name: 'manifest.json', content: Buffer.from('{}') },
      { name: '01_schema.sql', content: Buffer.from('CREATE TABLE t (id INT);') },
      { name: '02_data.sql', content: Buffer.from('INSERT INTO t VALUES (1);') },
    ]);
    expect(extractSqlScripts(unpackRestoreFile('dump.zip', zip))).toEqual([
      'CREATE TABLE t (id INT);',
      'INSERT INTO t VALUES (1);',
    ]);
  });

  it('formats SQL literals, dependency order, and MySQL DELIMITER scripts', () => {
    expect(sqlLiteral(null, 'postgres')).toBe('NULL');
    expect(sqlLiteral(true, 'postgres')).toBe('TRUE');
    expect(sqlLiteral(true, 'mysql')).toBe('1');
    expect(sqlLiteral("O'Brien\\n", 'mysql')).toBe("'O''Brien\\\\n'");
    expect(sqlLiteral({ $hex: 'deadbeef' }, 'postgres')).toBe("'\\xdeadbeef'::bytea");
    expect(sqlLiteral({ $hex: 'deadbeef' }, 'sqlite')).toBe("X'deadbeef'");
    expect(buildInsertStatements('"items"', ['id', 'name'], [[1, "a'b"], [2, null]], 'sqlite')).toEqual([
      `INSERT INTO "items" ("id", "name") VALUES\n  (1, 'a''b'),\n  (2, NULL);`,
    ]);
    const ordered = sortTablesByDependencies(
      ['order_items', 'orders', 'users'],
      new Map([
        ['order_items', new Set(['orders'])],
        ['orders', new Set(['users'])],
        ['users', new Set()],
      ]),
    );
    expect(ordered).toEqual(['users', 'orders', 'order_items']);

    const mysqlScript = `
      # comment
      /*!40101 SET NAMES utf8mb4 */;
      DELIMITER ;;
      CREATE TRIGGER t AFTER INSERT ON a FOR EACH ROW BEGIN INSERT INTO b VALUES ('x\\';y'); END;;
      DELIMITER ;
      SELECT 1;
    `;
    expect(splitSql(mysqlScript, 'mysql')).toHaveLength(3);
  });
});

describe('cross-database type conversion and DDL builder', () => {
  it('maps native types across engines', () => {
    expect(normalizeColumnType('jsonb', 'postgres')).toBe('json');
    expect(normalizeColumnType('tinyint(1)', 'mysql')).toBe('boolean');
    expect(normalizeColumnType('objectId', 'mongodb')).toBe('string');
    expect(toSqlType('boolean', 'postgres')).toBe('BOOLEAN');
    expect(toSqlType('boolean', 'mysql')).toBe('TINYINT(1)');
    expect(toSqlType('text', 'mysql', { primaryKey: true })).toBe('VARCHAR(255)');
    expect(toSqlType('binary', 'postgres')).toBe('BYTEA');
    expect(toSqlType('binary', 'mysql')).toBe('LONGBLOB');
    expect(toSqlType('binary', 'sqlite')).toBe('BLOB');
  });

  it('converts values across SQL and MongoDB cleanly', () => {
    expect(convertValueForSql('2026-01-15T10:20:30.123Z', 'datetime', 'mysql')).toBe('2026-01-15 10:20:30');
    expect(convertValueForSql({ $oid: '507f1f77bcf86cd799439011' }, 'string', 'postgres')).toBe('507f1f77bcf86cd799439011');
    expect(convertValueForSql(1, 'boolean', 'postgres')).toBe(true);
    expect(convertValueForSql(true, 'boolean', 'sqlite')).toBe(1);
    expect(convertValueForMongo('{"a":1}', 'json')).toEqual({ a: 1 });
    expect(convertValueForMongo({ $hex: '6869' }, 'binary')).toEqual({ $binary: { base64: 'aGk=', subType: '00' } });
  });

  it('generates target CREATE TABLE DDL from drafts and canonical columns', () => {
    const mysqlDdl = buildCreateTableFromDraft(
      '`users`',
      [
        { name: 'id', type: 'INT', nullable: false, primaryKey: true, autoIncrement: true },
        { name: 'email', type: 'VARCHAR(255)', nullable: false, unique: true },
      ],
      'mysql',
    );
    expect(mysqlDdl).toContain('`id` INT NOT NULL AUTO_INCREMENT');
    expect(mysqlDdl).toContain('PRIMARY KEY (`id`)');
    expect(mysqlDdl).toContain('UNIQUE');

    const pgDdl = buildCreateTableSql(
      'users',
      [
        { name: 'id', canonicalType: 'integer', nullable: false, primaryKey: true, autoIncrement: true },
        { name: 'meta', canonicalType: 'json', nullable: true, primaryKey: false, autoIncrement: false },
      ],
      'postgres',
      { schema: 'public', ifNotExists: true },
    );
    expect(pgDdl).toContain('CREATE TABLE IF NOT EXISTS "public"."users"');
    expect(pgDdl).toContain('"id" INTEGER GENERATED BY DEFAULT AS IDENTITY NOT NULL');
    expect(pgDdl).toContain('"meta" JSONB');
  });
});
