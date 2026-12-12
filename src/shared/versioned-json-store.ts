import { atomicWriteFile, statStamp } from './atomic-fs.ts';

export type ScopedWriteCacheEntry<TResult, THashKey extends string> = {
  fileStamp: string;
  result: TResult;
} & Record<THashKey, string>;

export interface ScopedJsonFileStoreOptions<THashKey extends string> {
  hashKey: THashKey;
  maxCacheEntries: number;
  now?: () => number;
}

/**
 * Generic per-file serialized write queue, directory cache, and bounded LRU stamp/hash
 * write-deduplication store shared by `SessionHistory` and `TimelineStore`.
 */
export class ScopedJsonFileStore<TResult, THashKey extends string = 'bodyHash'> {
  readonly hashKey: THashKey;
  readonly maxCacheEntries: number;
  readonly now: () => number;
  readonly pending = new Map<string, Promise<unknown>>();
  readonly createdDirs = new Set<string>();
  readonly writeCache = new Map<string, ScopedWriteCacheEntry<TResult, THashKey>>();
  private readonly accessTimes = new Map<string, number>();

  constructor({ hashKey, maxCacheEntries, now = Date.now }: ScopedJsonFileStoreOptions<THashKey>) {
    this.hashKey = hashKey;
    this.maxCacheEntries = Math.max(1, maxCacheEntries);
    this.now = now;
  }

  async stamp(file: string): Promise<string | null | undefined> {
    return statStamp(file);
  }

  enqueue<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.pending.get(key) || Promise.resolve();
    const pending = previous.catch(() => {}).then(fn);
    this.pending.set(key, pending);
    return pending.finally(() => {
      if (this.pending.get(key) === pending) this.pending.delete(key);
    });
  }

  rememberWrite(file: string, fileStamp: string, result: TResult, hash: string): void {
    this.writeCache.delete(file);
    this.accessTimes.delete(file);
    while (this.writeCache.size >= this.maxCacheEntries) {
      const oldest = this.writeCache.keys().next().value;
      if (oldest === undefined) break;
      this.writeCache.delete(oldest);
      this.accessTimes.delete(oldest);
    }
    const entry = {
      fileStamp,
      result,
      [this.hashKey]: hash,
    } as ScopedWriteCacheEntry<TResult, THashKey>;
    this.writeCache.set(file, entry);
    this.accessTimes.set(file, this.now());
  }

  deleteCached(file: string): void {
    this.writeCache.delete(file);
    this.accessTimes.delete(file);
  }

  clearPrefix(prefix: string): void {
    this.createdDirs.delete(prefix);
    for (const key of [...this.writeCache.keys()]) {
      if (key.startsWith(prefix)) {
        this.writeCache.delete(key);
        this.accessTimes.delete(key);
      }
    }
  }

  clearAll(): void {
    this.createdDirs.clear();
    this.writeCache.clear();
    this.accessTimes.clear();
  }

  trimIdle(maxAgeMs = 180_000, keepFiles?: ReadonlySet<string>): number {
    const cutoff = this.now() - maxAgeMs;
    let evicted = 0;
    for (const file of [...this.writeCache.keys()]) {
      if (this.pending.has(file) || keepFiles?.has(file)) continue;
      const at = this.accessTimes.get(file) ?? 0;
      if (at <= cutoff) {
        this.writeCache.delete(file);
        this.accessTimes.delete(file);
        evicted++;
      }
    }
    return evicted;
  }

  async writeAtomic(file: string, payload: string): Promise<void> {
    try {
      await atomicWriteFile(file, payload, {
        encoding: 'utf8',
        mode: 0o600,
        createdDirs: this.createdDirs,
      });
    } catch (error) {
      this.deleteCached(file);
      throw error;
    }
  }
}
