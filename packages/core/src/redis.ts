import { Redis, RedisOptions } from 'ioredis';

export interface CreateRedisClientOptions {
  lazyConnect?: boolean;
}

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

export function getRedisOptions(url: string, options?: CreateRedisClientOptions): RedisOptions {
  const opts: RedisOptions = {
    maxRetriesPerRequest: 3,
    lazyConnect: options?.lazyConnect,
  };
  try {
    const parsed = new URL(url);
    if (isLocalOrDockerHost(parsed.hostname)) return opts;
  } catch {
    // fall through
  }
  if (url.startsWith('rediss://')) {
    opts.tls = { rejectUnauthorized: false };
  }
  return opts;
}

export function createRedisClient(url: string, options?: CreateRedisClientOptions): Redis {
  const redis = new Redis(url, getRedisOptions(url, options));
  redis.on('error', (err) => {
    // eslint-disable-next-line no-console
    console.error('Redis connection error:', err.message);
  });
  return redis;
}
