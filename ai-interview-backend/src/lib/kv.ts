import { Redis } from 'ioredis';
import { logger } from './logger.js';

/**
 * Minimal key-value contract used for rate limiting, idempotency response caching and
 * short-lived coordination. Backed by Redis in dev/prod. The in-memory implementation is used
 * in tests and as a single-instance fallback when REDIS_URL is not configured.
 */
export interface KVStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  /** Sets only if absent. Returns true when the key was set. */
  setNX(key: string, value: string, ttlSeconds: number): Promise<boolean>;
  /** Increments and returns the new value; the TTL is set on first increment. */
  incr(key: string, ttlSeconds: number): Promise<{ value: number; ttlSeconds: number }>;
  del(key: string): Promise<void>;
  /** Deletes the key only if it still holds `value` (safe lock release). */
  delIfEquals(key: string, value: string): Promise<boolean>;
  close(): Promise<void>;
}

/**
 * Logs a Redis outage once (with the error), then once more when the connection is back,
 * instead of one error per reconnect attempt.
 */
export function logRedisConnection(client: Redis, label: string) {
  let down = false;
  client.on('error', (err) => {
    if (down) return;
    down = true;
    logger.error({ err, label }, `${label}: connection failed; retrying in the background (further errors suppressed until it recovers)`);
  });
  client.on('ready', () => {
    if (!down) return;
    down = false;
    logger.info({ label }, `${label}: connection restored`);
  });
}

const RELEASE_SCRIPT =
  'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end';

export class RedisKV implements KVStore {
  constructor(private readonly client: Redis) {}

  static connect(url: string): RedisKV {
    const client = new Redis(url, { maxRetriesPerRequest: 2 });
    logRedisConnection(client, 'redis');
    return new RedisKV(client);
  }

  async get(key: string) {
    return this.client.get(key);
  }
  async set(key: string, value: string, ttlSeconds: number) {
    await this.client.set(key, value, 'EX', ttlSeconds);
  }
  async setNX(key: string, value: string, ttlSeconds: number) {
    const res = await this.client.set(key, value, 'EX', ttlSeconds, 'NX');
    return res === 'OK';
  }
  async incr(key: string, ttlSeconds: number) {
    const value = await this.client.incr(key);
    if (value === 1) await this.client.expire(key, ttlSeconds);
    let ttl = await this.client.ttl(key);
    if (ttl < 0) {
      await this.client.expire(key, ttlSeconds);
      ttl = ttlSeconds;
    }
    return { value, ttlSeconds: ttl };
  }
  async del(key: string) {
    await this.client.del(key);
  }
  async delIfEquals(key: string, value: string) {
    const res = await this.client.eval(RELEASE_SCRIPT, 1, key, value);
    return Number(res) === 1;
  }
  async close() {
    await this.client.quit();
  }
}

export class MemoryKV implements KVStore {
  private store = new Map<string, { value: string; expiresAt: number }>();

  private live(key: string) {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.store.delete(key);
      return undefined;
    }
    return entry;
  }
  async get(key: string) {
    return this.live(key)?.value ?? null;
  }
  async set(key: string, value: string, ttlSeconds: number) {
    this.store.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
  }
  async setNX(key: string, value: string, ttlSeconds: number) {
    if (this.live(key)) return false;
    await this.set(key, value, ttlSeconds);
    return true;
  }
  async incr(key: string, ttlSeconds: number) {
    const entry = this.live(key);
    if (!entry) {
      this.store.set(key, { value: '1', expiresAt: Date.now() + ttlSeconds * 1000 });
      return { value: 1, ttlSeconds };
    }
    entry.value = String(Number(entry.value) + 1);
    return { value: Number(entry.value), ttlSeconds: Math.ceil((entry.expiresAt - Date.now()) / 1000) };
  }
  async del(key: string) {
    this.store.delete(key);
  }
  async delIfEquals(key: string, value: string) {
    if (this.live(key)?.value !== value) return false;
    this.store.delete(key);
    return true;
  }
  async close() {
    this.store.clear();
  }
}

let kvInstance: KVStore | null = null;

export function initKV(redisUrl: string | undefined): KVStore {
  if (redisUrl) {
    kvInstance = RedisKV.connect(redisUrl);
  } else {
    logger.warn('REDIS_URL not set: using in-memory KV (single-instance only)');
    kvInstance = new MemoryKV();
  }
  return kvInstance;
}

export function setKV(store: KVStore) {
  kvInstance = store;
}

export function kv(): KVStore {
  if (!kvInstance) throw new Error('KV store not initialised');
  return kvInstance;
}
