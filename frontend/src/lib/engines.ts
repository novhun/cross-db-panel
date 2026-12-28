import type { DbType } from './types';

interface Engine {
  label: string;
  /** Two letters shown in the engine badge. */
  badge: string;
  color: string;
  port: number;
  /** Monaco language id. */
  language: string;
  /** sql-formatter dialect, for SQL engines. */
  formatter: 'mysql' | 'postgresql' | 'sqlite' | null;
  placeholder: string;
}

export const ENGINES: Record<DbType, Engine> = {
  postgres: { label: 'PostgreSQL', badge: 'Pg', color: '#6d9fd8', port: 5432, language: 'pgsql', formatter: 'postgresql', placeholder: 'SELECT …' },
  mysql: { label: 'MySQL / MariaDB', badge: 'My', color: '#e0a04f', port: 3306, language: 'mysql', formatter: 'mysql', placeholder: 'SELECT …' },
  sqlite: { label: 'SQLite', badge: 'Sq', color: '#5fbfc4', port: 0, language: 'sql', formatter: 'sqlite', placeholder: 'SELECT …' },
  mongodb: { label: 'MongoDB', badge: 'Mo', color: '#74b96b', port: 27017, language: 'javascript', formatter: null, placeholder: 'db.users.find({ age: { $gt: 30 } })' },
  redis: { label: 'Redis', badge: 'Re', color: '#e27468', port: 6379, language: 'redis', formatter: null, placeholder: 'GET my-key' },
};

export const DB_TYPES = Object.keys(ENGINES) as DbType[];
