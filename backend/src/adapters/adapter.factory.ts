import type { ConnectionConfig, DbType, IDatabaseAdapter } from './base.adapter.js';
import { MongoAdapter } from './mongo.adapter.js';
import { MysqlAdapter } from './mysql.adapter.js';
import { PostgresAdapter } from './postgres.adapter.js';
import { RedisAdapter } from './redis.adapter.js';
import { SqliteAdapter } from './sqlite.adapter.js';

const ADAPTERS: Record<DbType, new (config: ConnectionConfig) => IDatabaseAdapter> = {
  mysql: MysqlAdapter,
  postgres: PostgresAdapter,
  sqlite: SqliteAdapter,
  mongodb: MongoAdapter,
  redis: RedisAdapter,
};

export const createAdapter = (config: ConnectionConfig): IDatabaseAdapter => new ADAPTERS[config.type](config);
