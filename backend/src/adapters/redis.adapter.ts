import { Redis, type RedisOptions } from 'ioredis';
import { bytesToCell, fromCell } from '../utils/cells.js';
import { unpackRestoreFile } from '../utils/backup.js';
import { redisUriDatabase, withRedisUriDatabase } from '../utils/connectionUri.js';
import { AppError, badRequest, conflict, describeError, notFound } from '../utils/errors.js';
import { parseRedisScript } from '../utils/redisCommands.js';
import {
  CONNECT_TIMEOUT_MS,
  INTERNAL_TIMEOUT_MS,
  type AlterColumnAction,
  type BackupOptions,
  type BackupPayload,
  type BrowseOptions,
  type BrowseResult,
  type Cell,
  type ColumnInfo,
  type ConnectionConfig,
  type CreateObjectInput,
  type ExecuteOptions,
  type ExecuteResult,
  type IDatabaseAdapter,
  type ObjectKind,
  type ObjectList,
  type ObjectRef,
  type ObjectStructure,
  type RestoreOptions,
  type RestoreResult,
  type ResultSet,
  type RowChange,
  type TableColumns,
} from './base.adapter.js';

const MAX_LISTED_KEYS = 1000;
/** Bounds how much of a large keyspace one search walks through. */
const MAX_SCAN_ROUNDS = 200;
/** Hashes and sets have no order to page through, so only this many are read. */
const MAX_UNORDERED_ITEMS = 10_000;
// These take over the connection or never return.
const UNSUPPORTED_COMMANDS = new Set(['subscribe', 'psubscribe', 'ssubscribe', 'monitor', 'sync', 'psync', 'quit', 'reset', 'hello', 'client']);

type KeyType = 'string' | 'hash' | 'list' | 'set' | 'zset' | 'stream';

const column = (name: string, type: string, options: Partial<ColumnInfo> = {}): ColumnInfo => ({
  name,
  type,
  nullable: false,
  primaryKey: false,
  defaultValue: null,
  generated: false,
  ...options,
});

const COLUMNS: Record<KeyType, ColumnInfo[]> = {
  string: [column('key', 'key', { primaryKey: true, generated: true }), column('value', 'string')],
  hash: [column('field', 'string', { primaryKey: true }), column('value', 'string')],
  list: [column('index', 'integer', { primaryKey: true, generated: true }), column('value', 'string')],
  set: [column('member', 'string', { primaryKey: true })],
  zset: [column('member', 'string', { primaryKey: true }), column('score', 'double')],
  stream: [column('id', 'stream id', { primaryKey: true, generated: true }), column('fields', 'json')],
};

const toArgument = (value: Cell | undefined): string | Buffer => {
  if (value === undefined || value === null) throw badRequest('Redis cannot store NULL');
  const raw = fromCell(value);
  return Buffer.isBuffer(raw) ? raw : String(raw);
};

function replyToCell(reply: unknown): Cell {
  if (reply === null || reply === undefined) return null;
  if (Buffer.isBuffer(reply)) return bytesToCell(reply);
  if (Array.isArray(reply)) return reply.map(replyToCell);
  if (reply instanceof Error) return `(error) ${reply.message}`;
  if (typeof reply === 'number' || typeof reply === 'string' || typeof reply === 'boolean') return reply;
  return String(reply);
}

export class RedisAdapter implements IDatabaseAdapter {
  readonly type = 'redis' as const;
  private readonly clients = new Map<number, Redis>();

  constructor(private readonly config: ConnectionConfig) {}

  private index(database: string): number {
    const text = database || this.config.database || (this.config.uri ? redisUriDatabase(this.config.uri) : '') || '0';
    if (!/^\d{1,5}$/.test(text)) throw badRequest('A Redis database is a number');
    return Number(text);
  }

  private newClient(db: number, options: RedisOptions = {}): { client: Redis; ready: Promise<void> } {
    const { host, port, username, password, ssl, sslVerify, uri } = this.config;
    let lastError: Error | undefined;
    const baseOptions: RedisOptions = {
      connectionName: 'cross-db',
      connectTimeout: CONNECT_TIMEOUT_MS,
      commandTimeout: INTERNAL_TIMEOUT_MS,
      maxRetriesPerRequest: 1,
      lazyConnect: true,
      retryStrategy: () => null,
      ...options,
    };
    const client = uri
      ? new Redis(withRedisUriDatabase(uri, db), {
          ...(ssl && !/^rediss:\/\//i.test(uri) && { tls: { rejectUnauthorized: sslVerify } }),
          ...baseOptions,
        })
      : new Redis({
          host,
          port,
          db,
          ...(username && { username }),
          ...(password && { password }),
          ...(ssl && { tls: { rejectUnauthorized: sslVerify } }),
          ...baseOptions,
        });
    // "Connection is closed." hides the reason, so keep the real error.
    client.on('error', (error: Error) => (lastError = error));
    const ready = client.connect().catch((error: Error) => {
      throw lastError ?? error;
    });
    return { client, ready };
  }

  private async client(database: string): Promise<Redis> {
    const db = this.index(database);
    const existing = this.clients.get(db);
    if (existing?.status === 'ready') return existing;
    existing?.disconnect();
    const { client, ready } = this.newClient(db);
    await ready;
    this.clients.get(db)?.disconnect();
    this.clients.set(db, client);
    return client;
  }

  async ping(): Promise<string> {
    const info = await (await this.client('')).info('server');
    const valkey = /valkey_version:(\S+)/.exec(info)?.[1];
    return valkey ? `Valkey ${valkey}` : `Redis ${/redis_version:(\S+)/.exec(info)?.[1] ?? ''}`;
  }

  async listDatabases(): Promise<string[]> {
    const client = await this.client('');
    // Managed services often disable CONFIG.
    const count = await client.config('GET', 'databases').then(
      (reply) => Number((reply as string[])[1]) || 1,
      () => 1,
    );
    const used = [...(await client.info('keyspace')).matchAll(/^db(\d+):/gm)].map((match) => Number(match[1]));
    const total = Math.max(count, this.index('') + 1, ...used.map((index) => index + 1));
    return Array.from({ length: total }, (_, index) => String(index));
  }

  async listObjects(database: string, search: string): Promise<ObjectList> {
    const client = await this.client(database);
    const pattern = search ? `*${search.replace(/[\\*?[\]]/g, '\\$&')}*` : '*';
    const keys = new Set<string>();
    let cursor = '0';
    let rounds = 0;
    do {
      const [next, found] = await client.scan(cursor, 'MATCH', pattern, 'COUNT', 1000);
      cursor = next;
      for (const key of found) keys.add(key);
      rounds++;
    } while (cursor !== '0' && keys.size < MAX_LISTED_KEYS && rounds < MAX_SCAN_ROUNDS);
    const names = [...keys].slice(0, MAX_LISTED_KEYS).sort();
    const pipeline = client.pipeline();
    for (const name of names) pipeline.type(name);
    const types = (await pipeline.exec()) ?? [];
    return {
      objects: names.map((name, i) => ({ name, kind: 'key', detail: String(types[i]?.[1] ?? '') })),
      truncated: cursor !== '0' || keys.size > MAX_LISTED_KEYS,
    };
  }

  async listColumns(): Promise<TableColumns[]> {
    return [];
  }

  private async keyType(client: Redis, name: string): Promise<KeyType> {
    const type = await client.type(name);
    if (type === 'none') throw notFound(`The key "${name}" does not exist. It may have expired.`);
    if (!(type in COLUMNS)) throw badRequest(`Keys of type "${type}" cannot be shown`);
    return type as KeyType;
  }

  async describe(ref: ObjectRef): Promise<ObjectStructure> {
    const client = await this.client(ref.database);
    const type = await this.keyType(client, ref.name);
    const [ttl, encoding, memory] = await Promise.all([
      client.pttl(ref.name),
      client.object('ENCODING', ref.name).catch(() => null),
      client.memory('USAGE', ref.name).catch(() => null),
    ]);
    return {
      columns: COLUMNS[type],
      indexes: [],
      foreignKeys: [],
      ddl: null,
      properties: [
        { label: 'Type', value: type },
        { label: 'Expires', value: ttl < 0 ? 'Never' : `In ${Math.ceil(ttl / 1000)} s` },
        ...(encoding ? [{ label: 'Encoding', value: String(encoding) }] : []),
        ...(memory ? [{ label: 'Memory', value: `${memory} bytes` }] : []),
      ],
    };
  }

  async browse(ref: ObjectRef, options: BrowseOptions): Promise<BrowseResult> {
    const client = await this.client(ref.database);
    const key = ref.name;
    const type = await this.keyType(client, key);
    const { offset, limit } = options;
    let rows: Cell[][];
    let total: number;
    let partial = false;

    switch (type) {
      case 'string': {
        const value = await client.getBuffer(key);
        rows = value === null ? [] : [[key, bytesToCell(value)]];
        total = rows.length;
        break;
      }
      case 'list': {
        const values = await client.lrangeBuffer(key, offset, offset + limit - 1);
        rows = values.map((value, i) => [offset + i, bytesToCell(value)]);
        total = await client.llen(key);
        break;
      }
      case 'zset': {
        const flat = (await client.callBuffer('ZRANGE', key, offset, offset + limit - 1, 'WITHSCORES')) as Buffer[];
        rows = [];
        for (let i = 0; i < flat.length; i += 2) rows.push([bytesToCell(flat[i]!), Number(flat[i + 1]!.toString())]);
        total = await client.zcard(key);
        break;
      }
      case 'stream': {
        const entries = (await client.callBuffer('XRANGE', key, '-', '+', 'COUNT', offset + limit)) as [Buffer, Buffer[]][];
        rows = entries.slice(offset).map(([id, flat]) => {
          const fields: Record<string, Cell> = {};
          for (let i = 0; i < flat.length; i += 2) fields[flat[i]!.toString()] = bytesToCell(flat[i + 1]!);
          return [id.toString(), fields];
        });
        total = await client.xlen(key);
        break;
      }
      case 'hash':
      case 'set': {
        const items = await this.scanItems(client, type, key);
        total = type === 'hash' ? await client.hlen(key) : await client.scard(key);
        partial = total > items.length;
        rows = items.slice(offset, offset + limit);
        if (partial) total = items.length;
        break;
      }
    }

    return {
      columns: COLUMNS[type],
      rows,
      total,
      totalIsEstimate: partial,
      editable: !this.config.readOnly && type !== 'stream',
      readOnlyReason: this.config.readOnly
        ? 'This connection is read-only'
        : type === 'stream'
          ? 'Stream entries cannot be changed'
          : null,
      sortable: false,
    };
  }

  private async scanItems(client: Redis, type: 'hash' | 'set', key: string): Promise<Cell[][]> {
    const items = new Map<string, Cell[]>();
    let cursor = '0';
    do {
      const command = type === 'hash' ? 'HSCAN' : 'SSCAN';
      const [next, flat] = (await client.callBuffer(command, key, cursor, 'COUNT', 1000)) as [Buffer, Buffer[]];
      cursor = next.toString();
      const width = type === 'hash' ? 2 : 1;
      for (let i = 0; i < flat.length; i += width) {
        items.set(flat[i]!.toString('latin1'), flat.slice(i, i + width).map(bytesToCell));
      }
    } while (cursor !== '0' && items.size < MAX_UNORDERED_ITEMS);
    // A stable order, so pages do not overlap.
    return [...items].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).slice(0, MAX_UNORDERED_ITEMS).map(([, row]) => row);
  }

  async mutate(ref: ObjectRef, changes: RowChange[]): Promise<number> {
    // Its own connection, because WATCH applies to a whole connection.
    const { client, ready } = this.newClient(this.index(ref.database));
    const key = ref.name;
    const gone = () => conflict('That entry no longer exists. Nothing was saved; refresh and try again.');
    try {
      await ready;
      await client.watch(key);
      const type = await this.keyType(client, key);
      const transaction = client.multi();
      // Deleting list items by index: mark them first, then remove the marks,
      // so the other indexes do not shift under later changes.
      const tombstone = `cross-db:deleted:${crypto.randomUUID()}`;
      let deletedListItems = 0;

      for (const change of changes) {
        const id = change.kind === 'insert' ? undefined : toArgument(change.key[COLUMNS[type][0]!.name]);
        const values = change.kind === 'delete' ? {} : change.values;
        for (const name of Object.keys(values)) {
          const target = COLUMNS[type].find((candidate) => candidate.name === name);
          if (!target || target.generated) throw badRequest(`"${name}" cannot be written`);
        }
        switch (type) {
          case 'string':
            if (change.kind === 'insert') throw badRequest('A string key holds one value');
            if (change.kind === 'delete') transaction.del(key);
            else transaction.set(key, toArgument(values['value']), 'KEEPTTL');
            break;
          case 'hash': {
            if (id !== undefined && !(await client.hexists(key, id))) throw gone();
            if (change.kind === 'delete') {
              transaction.hdel(key, id!);
              break;
            }
            const field = values['field'] === undefined ? id : toArgument(values['field']);
            if (field === undefined) throw badRequest('Enter a field name');
            const value = values['value'] !== undefined ? toArgument(values['value']) : id === undefined ? '' : (await client.hgetBuffer(key, id))!;
            if (id !== undefined && !Buffer.from(id).equals(Buffer.from(field))) transaction.hdel(key, id);
            transaction.hset(key, field, value);
            break;
          }
          case 'list': {
            if (change.kind === 'insert') {
              transaction.rpush(key, toArgument(values['value'] ?? ''));
              break;
            }
            const index = Number(id);
            if (!Number.isInteger(index) || index < 0 || index >= (await client.llen(key))) throw gone();
            if (change.kind === 'delete') {
              transaction.lset(key, index, tombstone);
              deletedListItems++;
            } else {
              transaction.lset(key, index, toArgument(values['value']));
            }
            break;
          }
          case 'set': {
            if (id !== undefined && !(await client.sismember(key, id))) throw gone();
            if (id !== undefined) transaction.srem(key, id);
            if (change.kind !== 'delete') transaction.sadd(key, toArgument(values['member']));
            break;
          }
          case 'zset': {
            const oldScore = id === undefined ? '0' : await client.zscore(key, id);
            if (oldScore === null) throw gone();
            const member = values['member'] === undefined ? id : toArgument(values['member']);
            const score = values['score'] === undefined ? oldScore : String(toArgument(values['score']));
            if (member === undefined) throw badRequest('Enter a member');
            if (score.trim() === '' || Number.isNaN(Number(score))) throw badRequest('A score must be a number');
            if (id !== undefined) transaction.zrem(key, id);
            if (change.kind !== 'delete') transaction.zadd(key, score, member);
            break;
          }
          case 'stream':
            throw badRequest('Stream entries cannot be changed');
        }
      }
      if (deletedListItems > 0) transaction.lrem(key, 0, tombstone);

      const replies = await transaction.exec();
      if (replies === null) throw conflict('The key changed while saving. Nothing was saved; refresh and try again.');
      const failed = replies.find(([error]) => error !== null);
      if (failed?.[0]) throw failed[0];
      return changes.length;
    } finally {
      client.disconnect();
    }
  }

  async execute(text: string, options: ExecuteOptions): Promise<ExecuteResult> {
    const results: ResultSet[] = [];
    const { client, ready } = this.newClient(this.index(options.database), { commandTimeout: options.timeoutMs + 1000 });
    // Redis cannot interrupt a command, but this stops waiting for it.
    const stop = () => client.disconnect();
    options.signal.addEventListener('abort', stop, { once: true });
    try {
      const commands = parseRedisScript(text);
      await ready;
      for (const [name, ...args] of commands) {
        options.signal.throwIfAborted();
        await this.checkAllowed(client, name!);
        const reply = await client.callBuffer(name!, ...args);
        results.push(this.toResult(name!.toUpperCase(), args, reply, options.maxRows));
      }
      return { results, error: null, notices: [] };
    } catch (error) {
      // A command queued before the connection failed must not go unhandled.
      await ready.catch(() => {});
      return { results, error: describeError(error), notices: [] };
    } finally {
      options.signal.removeEventListener('abort', stop);
      client.disconnect();
    }
  }

  private async checkAllowed(client: Redis, name: string): Promise<void> {
    if (UNSUPPORTED_COMMANDS.has(name.toLowerCase())) throw badRequest(`${name.toUpperCase()} is not supported here`);
    if (!this.config.readOnly) return;
    const [info] = (await client.call('COMMAND', 'INFO', name)) as [[string, number, string[]] | null];
    const flags = info?.[2]?.map(String) ?? [];
    const harmless = ['ping', 'echo', 'info', 'select', 'time'].includes(name.toLowerCase());
    if (!flags.includes('readonly') && !harmless) {
      throw new AppError(403, 'READ_ONLY', `This connection is read-only, so ${name.toUpperCase()} is not allowed`);
    }
  }

  private toResult(command: string, args: string[], reply: unknown, maxRows: number): ResultSet {
    const text = { type: 'reply' };
    const pairs =
      command === 'HGETALL' ? ['field', 'value'] : args.some((arg) => arg.toUpperCase() === 'WITHSCORES') ? ['member', 'score'] : null;
    let names = ['value'];
    let rows: Cell[][];
    if (!Array.isArray(reply)) {
      rows = [[replyToCell(reply)]];
    } else if (pairs && reply.length % 2 === 0 && !reply.some(Array.isArray)) {
      names = pairs;
      rows = [];
      for (let i = 0; i < reply.length; i += 2) rows.push([replyToCell(reply[i]), replyToCell(reply[i + 1])]);
    } else {
      names = ['#', 'value'];
      rows = reply.map((item, i) => [i + 1, replyToCell(item)]);
    }
    return {
      columns: names.map((name) => ({ name, ...text })),
      rows: rows.slice(0, maxRows),
      truncated: rows.length > maxRows,
      affectedRows: null,
      command,
    };
  }

  async backup(options: BackupOptions): Promise<BackupPayload> {
    if (!options.includeSchema && !options.includeData) {
      throw badRequest('Select at least schema or data to export');
    }
    const dbIndex = this.index(options.database);
    const client = await this.client(String(dbIndex));
    const keys: string[] = [];

    if (options.objects && options.objects.length > 0) {
      keys.push(...options.objects);
    } else {
      let cursor = '0';
      const maxBackupKeys = 100_000;
      do {
        const [next, batch] = await client.scan(cursor, 'COUNT', 1000);
        cursor = next;
        for (const key of batch) keys.push(key);
      } while (cursor !== '0' && keys.length < maxBackupKeys);
      keys.sort();
    }

    interface RedisBackupKey {
      key: string;
      type: KeyType;
      pttl: number;
      value: unknown;
    }

    const dumped: RedisBackupKey[] = [];
    if (options.includeData) {
      for (const key of keys) {
        const type = await client.type(key);
        if (!(type in COLUMNS)) continue;
        const pttl = await client.pttl(key);
        let value: unknown;
        switch (type as KeyType) {
          case 'string': {
            const buf = await client.getBuffer(key);
            if (buf === null) continue;
            value = buf.toString('base64');
            break;
          }
          case 'list': {
            const items = await client.lrangeBuffer(key, 0, -1);
            value = items.map((item) => item.toString('base64'));
            break;
          }
          case 'set': {
            const members = await client.smembersBuffer(key);
            value = members.map((item) => item.toString('base64'));
            break;
          }
          case 'zset': {
            const flat = (await client.callBuffer('ZRANGE', key, 0, -1, 'WITHSCORES')) as Buffer[];
            const pairs: [string, number][] = [];
            for (let i = 0; i < flat.length; i += 2) {
              pairs.push([flat[i]!.toString('base64'), Number(flat[i + 1]!.toString())]);
            }
            value = pairs;
            break;
          }
          case 'hash': {
            const flat = (await client.callBuffer('HGETALL', key)) as Buffer[];
            const entries: [string, string][] = [];
            for (let i = 0; i < flat.length; i += 2) {
              entries.push([flat[i]!.toString('base64'), flat[i + 1]!.toString('base64')]);
            }
            value = entries;
            break;
          }
          case 'stream': {
            const streamEntries = (await client.callBuffer('XRANGE', key, '-', '+')) as [Buffer, Buffer[]][];
            value = streamEntries.map(([id, flat]) => [id.toString(), flat.map((buf) => buf.toString('base64'))]);
            break;
          }
        }
        dumped.push({ key, type: type as KeyType, pttl, value });
      }
    }

    const baseName = `redis-db${dbIndex}`;
    const createdAt = new Date().toISOString();
    const manifest = {
      format: 'crossdata-backup',
      version: 1,
      engine: 'redis',
      database: String(dbIndex),
      createdAt,
      objects: dumped.length,
      records: dumped.length,
      files: ['keys.json'],
    };
    const full = { ...manifest, keys: dumped };
    const content = Buffer.from(JSON.stringify(full, null, 2), 'utf8');

    return {
      kind: 'json',
      baseName,
      content,
      zipEntries: [
        { name: 'manifest.json', content: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') },
        { name: 'keys.json', content },
      ],
      stats: { objects: dumped.length, records: dumped.length },
    };
  }

  async restore(options: RestoreOptions): Promise<RestoreResult> {
    if (this.config.readOnly) throw badRequest('Cannot restore into a read-only connection');
    const started = Date.now();
    const dbIndex = this.index(options.database);
    const client = await this.client(String(dbIndex));
    const entries = unpackRestoreFile(options.filename, options.data);

    const jsonEntry =
      entries.find((entry) => entry.name.toLowerCase().endsWith('keys.json')) ??
      entries.find((entry) => entry.name.toLowerCase() !== 'manifest.json' && entry.name.toLowerCase().endsWith('.json'));
    if (!jsonEntry) throw badRequest('No Redis JSON backup file found in the uploaded archive');

    let parsed: { format?: string; engine?: string; keys?: { key: string; type: KeyType; pttl?: number; value: unknown }[] };
    try {
      parsed = JSON.parse(jsonEntry.content.toString('utf8')) as typeof parsed;
    } catch {
      throw badRequest(`Invalid JSON in ${jsonEntry.name}`);
    }
    if (parsed.engine && parsed.engine !== 'redis') {
      throw badRequest(`This backup is for ${parsed.engine}, not Redis`);
    }
    if (!Array.isArray(parsed.keys)) {
      throw badRequest('Backup file does not contain a Redis keys array');
    }

    const warnings: string[] = [];
    let restoredObjects = 0;
    let executedStatements = 0;

    for (const item of parsed.keys) {
      try {
        if (options.dropExisting || item.type !== 'string') {
          await client.del(item.key);
        }
        switch (item.type) {
          case 'string':
            await client.set(item.key, Buffer.from(String(item.value), 'base64'));
            break;
          case 'list': {
            const list = (item.value as string[]).map((v) => Buffer.from(v, 'base64'));
            if (list.length > 0) await client.rpush(item.key, ...list);
            break;
          }
          case 'set': {
            const members = (item.value as string[]).map((v) => Buffer.from(v, 'base64'));
            if (members.length > 0) await client.sadd(item.key, ...members);
            break;
          }
          case 'zset': {
            const args: (string | number | Buffer)[] = [];
            for (const [member, score] of item.value as [string, number][]) {
              args.push(score, Buffer.from(member, 'base64'));
            }
            if (args.length > 0) await client.zadd(item.key, ...(args as [number, Buffer]));
            break;
          }
          case 'hash': {
            const args: Buffer[] = [];
            for (const [field, val] of item.value as [string, string][]) {
              args.push(Buffer.from(field, 'base64'), Buffer.from(val, 'base64'));
            }
            if (args.length > 0) await client.call('HSET', item.key, ...args);
            break;
          }
          case 'stream': {
            for (const [id, flat] of item.value as [string, string[]][]) {
              const args = flat.map((v) => Buffer.from(v, 'base64'));
              if (args.length > 0) await client.call('XADD', item.key, id, ...args);
            }
            break;
          }
        }
        if (typeof item.pttl === 'number' && item.pttl > 0) {
          await client.pexpire(item.key, item.pttl);
        }
        restoredObjects++;
        executedStatements++;
      } catch (error) {
        if (!options.continueOnError) throw error;
        if (warnings.length < 100) warnings.push(`Key ${item.key}: ${describeError(error).message}`);
      }
    }

    return {
      restoredObjects,
      executedStatements,
      insertedRecords: restoredObjects,
      warnings,
      durationMs: Date.now() - started,
    };
  }

  async createDatabase(): Promise<void> {
    throw badRequest('Redis uses fixed numbered databases (db0, db1, …).');
  }

  async dropDatabase(): Promise<void> {
    throw badRequest('Redis databases cannot be dropped. Run FLUSHDB in a query tab if you want to clear a Redis DB.');
  }

  async createObject(input: CreateObjectInput): Promise<void> {
    const client = await this.client(input.database);
    const key = input.name.trim();
    if (!key) throw badRequest('Enter a key name');
    const type = input.redisType ?? 'string';
    const raw = input.redisValue ?? '';
    switch (type) {
      case 'string':
        await client.set(key, raw);
        return;
      case 'hash': {
        const parsed = raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : { field: '' };
        const entries = Object.entries(parsed).flatMap(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]);
        if (entries.length === 0) throw badRequest('Provide at least one hash field');
        await client.call('HSET', key, ...entries);
        return;
      }
      case 'list': {
        const items = raw.trim().startsWith('[') ? (JSON.parse(raw) as unknown[]).map(String) : [raw];
        await client.rpush(key, ...items);
        return;
      }
      case 'set': {
        const members = raw.trim().startsWith('[') ? (JSON.parse(raw) as unknown[]).map(String) : [raw];
        await client.sadd(key, ...members);
        return;
      }
      case 'zset':
        await client.zadd(key, 0, raw || 'member');
        return;
    }
  }

  async dropObject(ref: ObjectRef, _kind?: ObjectKind): Promise<void> {
    const client = await this.client(ref.database);
    await client.del(ref.name);
  }

  async alterColumn(ref: ObjectRef, action: AlterColumnAction): Promise<void> {
    const client = await this.client(ref.database);
    const type = await client.type(ref.name);
    if (type !== 'hash') throw badRequest('Column/field actions in Redis apply only to hash keys');
    switch (action.kind) {
      case 'add':
        await client.hset(ref.name, action.column.name.trim(), action.column.defaultValue ?? '');
        return;
      case 'drop':
        await client.hdel(ref.name, action.name);
        return;
      case 'rename': {
        const val = await client.hgetBuffer(ref.name, action.from);
        if (val !== null) {
          await client.hset(ref.name, action.to, val);
          await client.hdel(ref.name, action.from);
        }
        return;
      }
      case 'modify': {
        const nextName = action.column.name.trim();
        if (nextName && nextName !== action.name) {
          const val = await client.hgetBuffer(ref.name, action.name);
          if (val !== null) {
            await client.hset(ref.name, nextName, val);
            await client.hdel(ref.name, action.name);
          }
        }
        return;
      }
    }
  }

  async close(): Promise<void> {
    for (const client of this.clients.values()) client.disconnect();
    this.clients.clear();
  }
}
