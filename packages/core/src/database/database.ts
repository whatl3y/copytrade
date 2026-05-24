import { Database } from './types';
import { Pool, PoolConfig } from 'pg';
import { Kysely, PostgresDialect } from 'kysely';
import config from '../config';
import log from '../logger';

function isLocalOrDockerHost(host: string): boolean {
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return true;
  if (!host.includes('.')) return true;
  const parts = host.split('.').map(Number);
  if (parts.length === 4 && parts.every((p) => !isNaN(p) && p >= 0 && p <= 255)) {
    if (parts[0] === 10) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
  }
  return false;
}

export function getPoolConfig(connectionString: string): PoolConfig {
  const poolConfig: PoolConfig = { connectionString };
  const url = new URL(connectionString);
  const sslmode = url.searchParams.get('sslmode');

  if (sslmode === 'disable') {
    poolConfig.ssl = false;
  } else if (sslmode) {
    poolConfig.ssl = { rejectUnauthorized: false };
  } else {
    poolConfig.ssl = isLocalOrDockerHost(url.hostname) ? false : { rejectUnauthorized: false };
  }

  return poolConfig;
}

let _db: Kysely<Database> | null = null;

function getDb(): Kysely<Database> {
  if (!_db) {
    if (!config.postgres.url) {
      throw new Error('DATABASE_URL environment variable is required');
    }
    const pool = new Pool(getPoolConfig(config.postgres.url));
    pool.on('error', (err) => {
      log.error({ err: err.message }, 'Unexpected error on idle database client');
    });
    _db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
  }
  return _db;
}

export const db: Kysely<Database> = new Proxy({} as Kysely<Database>, {
  get(_target, prop) {
    const instance = getDb();
    const value = (instance as any)[prop];
    if (typeof value === 'function') return value.bind(instance);
    return value;
  },
});
