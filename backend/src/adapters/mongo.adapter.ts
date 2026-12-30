import {
  BSON,
  Double,
  Int32,
  Long,
  MongoClient,
  ObjectId,
  type Collection,
  type Db,
  type Document,
  type Filter as MongoFilter,
  type MongoClientOptions,
  type Sort,
} from 'mongodb';
import { badRequest, conflict, describeError } from '../utils/errors.js';
import { unpackRestoreFile } from '../utils/backup.js';
import { uriDatabase } from '../utils/connectionUri.js';
import { parseMongoScript, parseMongoValue, type MongoStatement } from '../utils/mongoShell.js';
import {
  CONNECT_TIMEOUT_MS,
  COUNT_TIMEOUT_MS,
  INTERNAL_TIMEOUT_MS,
  type AlterColumnAction,
  type BackupEntry,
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
  type Filter,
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

type AnyDocument = Document & { _id: unknown };

const SAMPLE_SIZE = 100;
const READ_METHODS = new Set([
  'find',
  'findOne',
  'aggregate',
  'countDocuments',
  'estimatedDocumentCount',
  'distinct',
  'getIndexes',
  'getCollectionNames',
  'stats',
]);

/** Keeps numbers readable, but marks integers JSON would round. */
function toMongoCell(value: unknown): Cell {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : { $numberDouble: String(value) };
  if (typeof value === 'bigint') return toMongoCell(Long.fromBigInt(value));
  if (Array.isArray(value)) return value.map(toMongoCell);
  if (value instanceof Date) return { $date: Number.isNaN(value.getTime()) ? 'Invalid' : value.toISOString() };
  const bsonType = (value as { _bsontype?: string })._bsontype;
  if (bsonType === 'Long') {
    const long = value as Long;
    return Number.isSafeInteger(long.toNumber()) ? long.toNumber() : { $numberLong: long.toString() };
  }
  if (bsonType === 'Int32' || bsonType === 'Double') return toMongoCell((value as Int32 | Double).value);
  if (bsonType) return JSON.parse(BSON.EJSON.stringify(value)) as Cell;
  return Object.fromEntries(Object.entries(value as object).map(([key, item]) => [key, toMongoCell(item)]));
}

const fromMongoCell = (cell: Cell): unknown => BSON.EJSON.deserialize({ value: cell } as Document, { relaxed: true })['value'];

function typeOf(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return 'array';
  if (value instanceof Date) return 'date';
  const bsonType = (value as { _bsontype?: string })._bsontype;
  if (bsonType) return bsonType === 'ObjectId' ? 'objectId' : bsonType.toLowerCase();
  if (typeof value === 'number') return Number.isInteger(value) ? 'int' : 'double';
  return typeof value;
}

/** One column per top-level field, in the order the fields first appear. */
function columnsOf(documents: Document[]): ColumnInfo[] {
  const fields = new Map<string, { types: Set<string>; seen: number }>([]);
  for (const document of documents) {
    for (const [name, value] of Object.entries(document)) {
      const field = fields.get(name) ?? { types: new Set(), seen: 0 };
      field.types.add(typeOf(value));
      field.seen++;
      fields.set(name, field);
    }
  }
  if (!fields.has('_id')) fields.set('_id', { types: new Set(['objectId']), seen: documents.length });
  const names = ['_id', ...[...fields.keys()].filter((name) => name !== '_id')];
  return names.map((name) => {
    const { types, seen } = fields.get(name)!;
    return {
      name,
      type: [...types].join(' | '),
      nullable: name !== '_id' && (types.has('null') || seen < documents.length),
      primaryKey: name === '_id',
      defaultValue: null,
      generated: false,
    };
  });
}

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A filter typed as text could mean a string, a number or an id, so it matches any of them. */
function filterValues(text: string): unknown[] {
  const values: unknown[] = [text];
  if (/^[0-9a-f]{24}$/i.test(text)) values.push(new ObjectId(text));
  try {
    values.push(parseMongoValue(text));
  } catch {
    const date = /^\d{4}-\d{2}-\d{2}/.test(text) ? new Date(text) : null;
    if (date && !Number.isNaN(date.getTime())) values.push(date);
  }
  return values;
}

function toMongoFilter(filters: Filter[]): Document {
  const terms = filters.map(({ column, operator, value }): Document => {
    const field = (condition: unknown): Document => ({ [column]: condition });
    switch (operator) {
      case 'is_null':
        return field({ $eq: null });
      case 'not_null':
        return field({ $ne: null });
      case 'contains':
        return field({ $regex: escapeRegex(value), $options: 'i' });
      case 'starts_with':
        return field({ $regex: `^${escapeRegex(value)}`, $options: 'i' });
      case 'eq':
        return field({ $in: filterValues(value) });
      case 'ne':
        return field({ $nin: filterValues(value) });
      default: {
        // Compare as a number or date when the text reads as one. Text order
        // would put "5" after "10".
        const [asText, ...typed] = filterValues(value);
        const candidates = typed.length > 0 ? typed : [asText];
        return { $or: candidates.map((candidate) => field({ [`$${operator}`]: candidate })) };
      }
    }
  });
  return terms.length > 0 ? { $and: terms } : {};
}

export class MongoAdapter implements IDatabaseAdapter {
  readonly type = 'mongodb' as const;
  private client: Promise<MongoClient> | null = null;

  constructor(private readonly config: ConnectionConfig) {}

  private connect(): Promise<MongoClient> {
    if (!this.client) {
      const { host, port, username, password, authSource, ssl, sslVerify, uri } = this.config;
      const options: MongoClientOptions = {
        appName: 'cross-db',
        maxPoolSize: 5,
        serverSelectionTimeoutMS: CONNECT_TIMEOUT_MS,
        connectTimeoutMS: CONNECT_TIMEOUT_MS,
      };
      if (!uri) {
        options.directConnection = true;
        if (username) {
          options.auth = { username, password };
          options.authSource = authSource || 'admin';
        }
        if (ssl) options.tls = true;
        if (ssl && !sslVerify) options.tlsAllowInvalidCertificates = true;
      }
      const target = uri || `mongodb://${host.includes(':') ? `[${host}]` : host}:${port}`;
      this.client = Promise.resolve()
        .then(() => new MongoClient(target, options).connect())
        .catch((error: unknown) => {
          this.client = null;
          throw error;
        });
    }
    return this.client;
  }

  private async db(name: string): Promise<Db> {
    const client = await this.connect();
    return client.db(name || this.config.database || undefined);
  }

  private async collection(ref: ObjectRef): Promise<Collection<AnyDocument>> {
    return (await this.db(ref.database)).collection<AnyDocument>(ref.name);
  }

  async ping(): Promise<string> {
    const info = await (await this.db('admin')).command({ buildInfo: 1 });
    return `MongoDB ${String(info['version'])}`;
  }

  async listDatabases(): Promise<string[]> {
    const defaultDb = this.config.database || (this.config.uri ? uriDatabase(this.config.uri) : '');
    try {
      const { databases } = await (await this.connect()).db('admin').admin().listDatabases({ nameOnly: true, authorizedDatabases: true });
      const names = databases.map((database) => database.name);
      if (defaultDb && !names.includes(defaultDb)) names.unshift(defaultDb);
      return names;
    } catch (error) {
      // Some users may only see the database they were given.
      if (defaultDb) return [defaultDb];
      throw error;
    }
  }

  async listObjects(database: string, search: string): Promise<ObjectList> {
    const collections = await (await this.db(database))
      .listCollections({}, { nameOnly: true, authorizedCollections: true })
      .toArray();
    return {
      objects: collections
        .filter(({ name }) => !name.startsWith('system.') && name.toLowerCase().includes(search.toLowerCase()))
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(({ name, type }) => ({ name, kind: type === 'view' ? 'view' : 'collection' })),
      truncated: false,
    };
  }

  async listColumns(database: string): Promise<TableColumns[]> {
    const { objects } = await this.listObjects(database, '');
    return Promise.all(
      objects.slice(0, 100).map(async ({ name }) => {
        const documents = await (await this.collection({ database, name })).find({}, { limit: 10, maxTimeMS: COUNT_TIMEOUT_MS }).toArray();
        return { table: name, columns: columnsOf(documents).map((column) => column.name) };
      }),
    );
  }

  async describe(ref: ObjectRef): Promise<ObjectStructure> {
    const collection = await this.collection(ref);
    const [sample, indexes, count] = await Promise.all([
      collection.find({}, { limit: SAMPLE_SIZE, maxTimeMS: INTERNAL_TIMEOUT_MS, promoteValues: false }).toArray(),
      // Views have no indexes.
      collection.indexes().catch(() => []),
      collection.estimatedDocumentCount({ maxTimeMS: INTERNAL_TIMEOUT_MS }).catch(() => null),
    ]);
    return {
      columns: columnsOf(sample),
      indexes: indexes.map((index) => ({
        name: index.name ?? '',
        columns: Object.entries(index.key as Document).map(([field, order]) => (order === 1 ? field : `${field} (${String(order)})`)),
        unique: index.unique === true || index.name === '_id_',
      })),
      foreignKeys: [],
      ddl: null,
      properties: [
        ...(count === null ? [] : [{ label: 'Documents (estimate)', value: count.toLocaleString('en-US') }]),
        { label: 'Fields', value: `Read from the first ${sample.length} documents` },
      ],
    };
  }

  async browse(ref: ObjectRef, options: BrowseOptions): Promise<BrowseResult> {
    const database = await this.db(ref.database);
    const collection = await this.collection(ref);
    const filter = toMongoFilter(options.filters) as MongoFilter<AnyDocument>;
    const sort: Sort = options.sort
      ? { [options.sort.column]: options.sort.direction === 'desc' ? -1 : 1, ...(options.sort.column !== '_id' && { _id: 1 }) }
      : { _id: 1 };
    const [documents, count, [info]] = await Promise.all([
      collection
        .find(filter, { sort, skip: options.offset, limit: options.limit, maxTimeMS: INTERNAL_TIMEOUT_MS, promoteLongs: false })
        .toArray(),
      this.count(collection, filter, options.filters.length === 0),
      database.listCollections({ name: ref.name }, { nameOnly: true, authorizedCollections: true }).toArray(),
    ]);
    const columns = columnsOf(documents);
    const isView = info?.type === 'view';
    return {
      columns,
      rows: documents.map((document) => columns.map(({ name }) => toMongoCell((document as Document)[name]))),
      ...count,
      editable: !isView && !this.config.readOnly,
      readOnlyReason: this.config.readOnly ? 'This connection is read-only' : isView ? 'Views cannot be edited here' : null,
      sortable: true,
    };
  }

  private async count(collection: Collection<AnyDocument>, filter: MongoFilter<AnyDocument>, unfiltered: boolean) {
    try {
      return { total: await collection.countDocuments(filter, { maxTimeMS: COUNT_TIMEOUT_MS }), totalIsEstimate: false };
    } catch (error) {
      if (describeError(error).code !== '50') throw error;
      if (!unfiltered) return { total: null, totalIsEstimate: false };
      return { total: await collection.estimatedDocumentCount(), totalIsEstimate: true };
    }
  }

  async mutate(ref: ObjectRef, changes: RowChange[]): Promise<number> {
    const collection = await this.collection(ref);
    // Standalone servers have no transactions, so this stops at the first failure.
    let applied = 0;
    try {
      for (const change of changes) {
        if (change.kind === 'insert') {
          const document = Object.fromEntries(Object.entries(change.values).map(([name, value]) => [name, fromMongoCell(value)]));
          await collection.insertOne(document as never);
        } else {
          const id = change.key['_id'];
          if (id === undefined || Object.keys(change.key).length !== 1) throw badRequest('The row key must be _id');
          const filter = { _id: { $eq: fromMongoCell(id) } } as MongoFilter<AnyDocument>;
          if (change.kind === 'update') {
            // $setField treats names holding "." or "$" as plain field names.
            const pipeline = Object.entries(change.values).map(([field, value]) => ({
              $replaceWith: { $setField: { field: { $literal: field }, input: '$$ROOT', value: { $literal: fromMongoCell(value) } } },
            }));
            if (pipeline.length === 0) throw badRequest('An update needs at least one value');
            const result = await collection.updateOne(filter, pipeline);
            if (result.matchedCount !== 1) throw conflict('That document no longer exists.');
          } else {
            const result = await collection.deleteOne(filter);
            if (result.deletedCount !== 1) throw conflict('That document no longer exists.');
          }
        }
        applied++;
      }
      return applied;
    } catch (error) {
      if (applied === 0) throw error;
      throw conflict(`${describeError(error).message} The first ${applied} of ${changes.length} changes were saved; refresh to see them.`);
    }
  }

  async execute(text: string, options: ExecuteOptions): Promise<ExecuteResult> {
    const results: ResultSet[] = [];
    try {
      const statements = parseMongoScript(text);
      const db = await this.db(options.database);
      for (const statement of statements) {
        options.signal.throwIfAborted();
        results.push(await this.runStatement(db, statement, options));
      }
      return { results, error: null, notices: [] };
    } catch (error) {
      return { results, error: describeError(error), notices: [] };
    }
  }

  private async runStatement(db: Db, statement: MongoStatement, options: ExecuteOptions): Promise<ResultSet> {
    const { collection: name, method, args, modifiers } = statement;
    const limits = { maxTimeMS: options.timeoutMs, signal: options.signal };
    const [first, second, third] = args as [Document?, Document?, Document?];

    if (this.config.readOnly) {
      const writesOutput = method === 'aggregate' && Array.isArray(first) && first.some((stage: Document) => '$out' in stage || '$merge' in stage);
      if (!READ_METHODS.has(method) || writesOutput) throw badRequest(`This connection is read-only, so ${method} is not allowed`);
    }

    if (name === null) {
      switch (method) {
        case 'getCollectionNames': {
          const { objects } = await this.listObjects(db.databaseName, '');
          return this.documentsResult(objects.map((object) => ({ name: object.name })), options.maxRows, method);
        }
        case 'stats':
          return this.documentsResult([await db.command({ dbStats: 1 }, limits)], options.maxRows, method);
        case 'runCommand':
          return this.documentsResult([await db.command(first ?? {}, { signal: options.signal })], options.maxRows, method);
        case 'createCollection':
          await db.createCollection(String(first), second);
          return this.documentsResult([{ ok: 1 }], options.maxRows, method);
        default:
          throw badRequest(`db.${method}() is not supported`);
      }
    }

    const collection = db.collection(name);
    if (method !== 'find' && method !== 'aggregate' && modifiers.length > 0 && modifiers.some((modifier) => modifier.name !== 'toArray')) {
      throw badRequest(`.${modifiers[0]!.name}() cannot follow ${method}()`);
    }
    switch (method) {
      case 'find': {
        let cursor = collection.find(first ?? {}, { ...limits, ...(second && { projection: second }), promoteLongs: false });
        let limit: number | undefined;
        for (const modifier of modifiers) {
          const [argument] = modifier.args;
          switch (modifier.name) {
            case 'sort':
              cursor = cursor.sort(argument as Sort);
              break;
            case 'skip':
              cursor = cursor.skip(Number(argument));
              break;
            case 'limit':
              limit = Number(argument);
              break;
            case 'project':
            case 'projection':
              cursor = cursor.project(argument as Document);
              break;
            case 'hint':
              cursor = cursor.hint(argument as Document);
              break;
            case 'count':
              return this.documentsResult([{ count: await collection.countDocuments(first ?? {}, limits) }], options.maxRows, 'count');
            case 'explain':
              return this.documentsResult([await cursor.explain()], options.maxRows, 'explain');
            case 'toArray':
            case 'pretty':
              break;
            default:
              throw badRequest(`.${modifier.name}() is not supported after find()`);
          }
        }
        // limit(0) means no limit, as in the shell.
        cursor = cursor.limit(Math.min(limit || Infinity, options.maxRows + 1));
        return this.documentsResult(await cursor.toArray(), options.maxRows, method);
      }
      case 'aggregate': {
        const unsupported = modifiers.find((modifier) => !['toArray', 'pretty'].includes(modifier.name));
        if (unsupported) throw badRequest(`.${unsupported.name}() is not supported after aggregate()`);
        const cursor = collection.aggregate((first as Document[] | undefined) ?? [], { ...limits, ...second, promoteLongs: false });
        const documents: Document[] = [];
        for await (const document of cursor) {
          documents.push(document);
          if (documents.length > options.maxRows) break;
        }
        return this.documentsResult(documents, options.maxRows, method);
      }
      case 'findOne': {
        const document = await collection.findOne(first ?? {}, { ...limits, ...(second && { projection: second }), promoteLongs: false });
        return this.documentsResult(document ? [document] : [], options.maxRows, method);
      }
      case 'countDocuments':
        return this.documentsResult([{ count: await collection.countDocuments(first ?? {}, limits) }], options.maxRows, method);
      case 'estimatedDocumentCount':
        return this.documentsResult([{ count: await collection.estimatedDocumentCount(limits) }], options.maxRows, method);
      case 'distinct': {
        const values = await collection.distinct(String(first), second ?? {}, limits);
        return this.documentsResult(values.map((value: unknown) => ({ [String(first)]: value })), options.maxRows, method);
      }
      case 'getIndexes':
        return this.documentsResult(await collection.indexes(), options.maxRows, method);
      case 'insertOne': {
        const result = await collection.insertOne(first ?? {});
        return this.writeResult([{ insertedId: result.insertedId }], 1, method);
      }
      case 'insertMany': {
        const result = await collection.insertMany((first as Document[] | undefined) ?? [], second);
        return this.writeResult([{ insertedCount: result.insertedCount }], result.insertedCount, method);
      }
      case 'updateOne':
      case 'updateMany':
      case 'replaceOne': {
        const result =
          method === 'replaceOne'
            ? await collection.replaceOne(first ?? {}, second ?? {}, third)
            : await collection[method](first ?? {}, second ?? {}, third);
        const { matchedCount, modifiedCount, upsertedId } = result as { matchedCount: number; modifiedCount: number; upsertedId: unknown };
        return this.writeResult([{ matchedCount, modifiedCount, upsertedId }], modifiedCount, method);
      }
      case 'deleteOne':
      case 'deleteMany': {
        if (!first) throw badRequest(`${method}() needs a filter. Use {} to match every document.`);
        const { deletedCount } = await collection[method](first);
        return this.writeResult([{ deletedCount }], deletedCount, method);
      }
      case 'createIndex':
        return this.documentsResult([{ name: await collection.createIndex(first ?? {}, second) }], options.maxRows, method);
      case 'dropIndex':
        await collection.dropIndex(String(first));
        return this.documentsResult([{ ok: 1 }], options.maxRows, method);
      case 'drop':
        return this.documentsResult([{ dropped: await collection.drop() }], options.maxRows, method);
      default:
        throw badRequest(`${method}() is not supported`);
    }
  }

  private documentsResult(documents: Document[], maxRows: number, command: string): ResultSet {
    const shown = documents.slice(0, maxRows);
    const columns = shown.length === 0 ? [] : columnsOf(shown).filter(({ name }) => shown.some((document) => name in document));
    return {
      columns: columns.map(({ name, type }) => ({ name, type })),
      rows: shown.map((document) => columns.map(({ name }) => toMongoCell(document[name]))),
      truncated: documents.length > maxRows,
      affectedRows: null,
      command,
    };
  }

  private writeResult(documents: Document[], affectedRows: number, command: string): ResultSet {
    return { ...this.documentsResult(documents, 1, command), affectedRows };
  }

  async backup(options: BackupOptions): Promise<BackupPayload> {
    if (!options.includeSchema && !options.includeData) {
      throw badRequest('Select at least schema or data to export');
    }
    const dbName = options.database || this.config.database || (this.config.uri ? uriDatabase(this.config.uri) : '');
    if (!dbName) throw badRequest('Select a database to back up');
    const database = await this.db(dbName);
    const list = await database.listCollections({}, { nameOnly: true, authorizedCollections: true }).toArray();
    const selected = options.objects && options.objects.length > 0 ? new Set(options.objects) : null;
    const names = list
      .filter(({ name, type }) => !name.startsWith('system.') && type !== 'view' && (!selected || selected.has(name)))
      .map(({ name }) => name)
      .sort((a, b) => a.localeCompare(b));

    const collections: Record<string, { indexes: Document[]; documents: Document[] }> = {};
    const zipEntries: BackupEntry[] = [];
    let totalRecords = 0;

    for (const name of names) {
      const col = database.collection<AnyDocument>(name);
      const indexes = options.includeSchema
        ? (await col.indexes().catch(() => []))
            .filter((idx) => idx.name !== '_id_')
            .map(({ key, name: idxName, unique, sparse, expireAfterSeconds, partialFilterExpression }) => ({
              key,
              ...(idxName && { name: idxName }),
              ...(unique && { unique }),
              ...(sparse && { sparse }),
              ...(expireAfterSeconds !== undefined && { expireAfterSeconds }),
              ...(partialFilterExpression && { partialFilterExpression }),
            }))
        : [];
      const documents: Document[] = [];
      if (options.includeData) {
        const cursor = col.find({}, { promoteValues: false, promoteLongs: false });
        for await (const doc of cursor) {
          documents.push(BSON.EJSON.serialize(doc, { relaxed: false }) as Document);
        }
        totalRecords += documents.length;
      }
      collections[name] = { indexes, documents };
      zipEntries.push({
        name: `collections/${name}.json`,
        content: Buffer.from(JSON.stringify({ name, indexes, documents }, null, 2), 'utf8'),
      });
    }

    const createdAt = new Date().toISOString();
    const manifest = {
      format: 'crossdata-backup',
      version: 1,
      engine: 'mongodb',
      database: dbName,
      createdAt,
      objects: names.length,
      records: totalRecords,
      collections: names,
    };
    const fullBackup = { ...manifest, collections };
    const content = Buffer.from(JSON.stringify(fullBackup, null, 2), 'utf8');

    return {
      kind: 'json',
      baseName: dbName,
      content,
      zipEntries: [{ name: 'manifest.json', content: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') }, ...zipEntries],
      stats: { objects: names.length, records: totalRecords },
    };
  }

  async restore(options: RestoreOptions): Promise<RestoreResult> {
    if (this.config.readOnly) throw badRequest('Cannot restore into a read-only connection');
    const started = Date.now();
    const dbName = options.database || this.config.database || (this.config.uri ? uriDatabase(this.config.uri) : '');
    if (!dbName) throw badRequest('Select a target database to restore into');
    const database = await this.db(dbName);
    const entries = unpackRestoreFile(options.filename, options.data);

    const parsedCollections = new Map<string, { indexes: Document[]; documents: Document[] }>();

    for (const entry of entries) {
      if (entry.name.toLowerCase() === 'manifest.json' || !entry.name.toLowerCase().endsWith('.json')) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(entry.content.toString('utf8'));
      } catch {
        throw badRequest(`Invalid JSON in ${entry.name}`);
      }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        if (obj['format'] === 'crossdata-backup') {
          if (obj['engine'] && obj['engine'] !== 'mongodb') {
            throw badRequest(`This backup is for ${String(obj['engine'])}, not MongoDB`);
          }
          const cols = obj['collections'] as Record<string, { indexes?: Document[]; documents?: Document[] }> | undefined;
          if (cols && typeof cols === 'object') {
            for (const [colName, payload] of Object.entries(cols)) {
              parsedCollections.set(colName, {
                indexes: Array.isArray(payload?.indexes) ? payload.indexes : [],
                documents: Array.isArray(payload?.documents) ? payload.documents : [],
              });
            }
          }
          continue;
        }
        if (Array.isArray(obj['documents'])) {
          const fallbackName = entry.name.split('/').at(-1)?.replace(/\.json$/i, '') ?? '';
          const colName = typeof obj['name'] === 'string' && obj['name'] ? obj['name'] : fallbackName;
          if (colName) {
            parsedCollections.set(colName, {
              indexes: Array.isArray(obj['indexes']) ? (obj['indexes'] as Document[]) : [],
              documents: obj['documents'] as Document[],
            });
          }
          continue;
        }
      }
      if (Array.isArray(parsed)) {
        const colName = entry.name.split('/').at(-1)?.replace(/\.json$/i, '') ?? '';
        if (colName) parsedCollections.set(colName, { indexes: [], documents: parsed as Document[] });
      }
    }

    if (parsedCollections.size === 0) {
      throw badRequest('No MongoDB collection data found in the uploaded backup');
    }

    const warnings: string[] = [];
    let restoredObjects = 0;
    let executedStatements = 0;
    let insertedRecords = 0;

    for (const [name, payload] of parsedCollections) {
      const col = database.collection<AnyDocument>(name);
      if (options.dropExisting) {
        await col.drop().catch(() => {});
      }
      for (const idx of payload.indexes) {
        try {
          const { key, ...idxOpts } = idx;
          if (key && typeof key === 'object') {
            await col.createIndex(key as Document, idxOpts);
            executedStatements++;
          }
        } catch (error) {
          if (!options.continueOnError) throw error;
          if (warnings.length < 100) warnings.push(`Index on ${name}: ${describeError(error).message}`);
        }
      }
      for (let i = 0; i < payload.documents.length; i += 500) {
        const batch = payload.documents
          .slice(i, i + 500)
          .map((doc) => BSON.EJSON.deserialize(doc, { relaxed: false }) as AnyDocument);
        try {
          const result = await col.insertMany(batch as never[], { ordered: !options.continueOnError });
          insertedRecords += result.insertedCount;
          executedStatements++;
        } catch (error) {
          if (!options.continueOnError) throw error;
          const bulk = error as { result?: { insertedCount?: number } };
          if (typeof bulk.result?.insertedCount === 'number') insertedRecords += bulk.result.insertedCount;
          if (warnings.length < 100) warnings.push(`Collection ${name}: ${describeError(error).message}`);
        }
      }
      restoredObjects++;
    }

    return {
      restoredObjects,
      executedStatements,
      insertedRecords,
      warnings,
      durationMs: Date.now() - started,
    };
  }

  async createDatabase(name: string, initialCollection = 'items'): Promise<void> {
    const database = await this.db(name);
    await database.createCollection(initialCollection.trim() || 'items');
  }

  async dropDatabase(name: string): Promise<void> {
    const database = await this.db(name);
    await database.dropDatabase();
  }

  async createObject(input: CreateObjectInput): Promise<void> {
    const database = await this.db(input.database);
    const col = await database.createCollection(input.name);
    for (const field of input.columns ?? []) {
      if (field.unique && field.name.trim() && field.name.trim() !== '_id') {
        await col.createIndex({ [field.name.trim()]: 1 }, { unique: true });
      }
    }
  }

  async dropObject(ref: ObjectRef, _kind?: ObjectKind): Promise<void> {
    const database = await this.db(ref.database);
    await database.collection(ref.name).drop().catch(() => {});
  }

  async alterColumn(ref: ObjectRef, action: AlterColumnAction): Promise<void> {
    const col = await this.collection(ref);
    switch (action.kind) {
      case 'add': {
        const field = action.column.name.trim();
        if (!field || field === '_id') throw badRequest('Enter a valid field name');
        let value: unknown = null;
        if (action.column.defaultValue?.trim()) {
          try {
            value = parseMongoValue(action.column.defaultValue.trim());
          } catch {
            value = action.column.defaultValue.trim();
          }
        }
        await col.updateMany({ [field]: { $exists: false } }, { $set: { [field]: value } });
        if (action.column.unique) await col.createIndex({ [field]: 1 }, { unique: true });
        return;
      }
      case 'rename': {
        if (action.from === '_id' || action.to === '_id') throw badRequest('Cannot rename _id');
        await col.updateMany({ [action.from]: { $exists: true } }, { $rename: { [action.from]: action.to } });
        return;
      }
      case 'drop': {
        if (action.name === '_id') throw badRequest('Cannot drop _id');
        await col.updateMany({ [action.name]: { $exists: true } }, { $unset: { [action.name]: '' } });
        return;
      }
      case 'modify': {
        const nextName = action.column.name.trim();
        if (nextName && nextName !== action.name) {
          if (action.name === '_id' || nextName === '_id') throw badRequest('Cannot rename _id');
          await col.updateMany({ [action.name]: { $exists: true } }, { $rename: { [action.name]: nextName } });
        }
        if (action.column.unique && nextName && nextName !== '_id') {
          await col.createIndex({ [nextName]: 1 }, { unique: true });
        }
        return;
      }
    }
  }

  async close(): Promise<void> {
    const client = this.client;
    this.client = null;
    await (await client?.catch(() => null))?.close();
  }
}
