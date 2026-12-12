// Opt-in local persistence for bounded structural model timelines.
// Stores snapshots under <dataDir>/timeline-v1/<scope>/<cascadeId>.json.
import { readdir, rm, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { ClearTimelineResult, ModelTimelineSnapshot } from '../../contracts/timeline.ts';
import { platformPaths } from '../../platform/paths.ts';
import { readJsonSafe } from '../../shared/atomic-fs.ts';
import { isErrnoCode, SCOPED_GUID_RE, sha256Hex } from '../../shared/runtime-utils.ts';
import { ScopedJsonFileStore, type ScopedWriteCacheEntry } from '../../shared/versioned-json-store.ts';
import {
  compactTimelineWithJson,
  MAX_TIMELINE_BYTES,
  MAX_TIMELINE_NODES,
  safeTimeline,
} from './compactor.ts';

const SCOPE = /^(?:[0-9a-f]{64}|[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63})$/;
const MAX_WRITE_CACHE_ENTRIES = 8;

function validScope(scope: unknown): scope is string {
  return typeof scope === 'string' && SCOPE.test(scope) && !scope.includes('..');
}

type TimelineWriteCacheEntry = ScopedWriteCacheEntry<ModelTimelineSnapshot, 'bodyHash'>;

interface PersistedTimelineRecord {
  schema: number;
  account: string;
  cascadeId: string;
  savedAt: string;
  timeline: unknown;
}

export interface TimelineStoreOptions {
  maxNodes?: number;
  maxBytes?: number;
}

export class TimelineStore {
  directory: string;
  maxNodes: number;
  maxBytes: number;
  private readonly fileStore: ScopedJsonFileStore<ModelTimelineSnapshot, 'bodyHash'>;
  pending: Map<string, Promise<unknown>>;
  createdDirs: Set<string>;
  writeCache: Map<string, TimelineWriteCacheEntry>;

  constructor(
    directory = join(platformPaths().data, 'timeline-v1'),
    { maxNodes = MAX_TIMELINE_NODES, maxBytes = MAX_TIMELINE_BYTES }: TimelineStoreOptions = {},
  ) {
    this.directory = directory;
    this.maxNodes = maxNodes;
    this.maxBytes = maxBytes;
    this.fileStore = new ScopedJsonFileStore<ModelTimelineSnapshot, 'bodyHash'>({
      hashKey: 'bodyHash',
      maxCacheEntries: MAX_WRITE_CACHE_ENTRIES,
    });
    this.pending = this.fileStore.pending;
    this.createdDirs = this.fileStore.createdDirs;
    this.writeCache = this.fileStore.writeCache;
  }

  file(scope: string, cascadeId: string): string {
    if (!validScope(scope) || typeof cascadeId !== 'string' || !SCOPED_GUID_RE.test(cascadeId)) {
      throw new Error('Invalid timeline scope or conversation ID');
    }
    const safeId = cascadeId.toLowerCase().replace(/[^a-z0-9_-]/g, '_');
    return join(this.directory, scope, `${safeId}.json`);
  }

  async stamp(file: string): Promise<string | null | undefined> {
    return this.fileStore.stamp(file);
  }

  rememberWrite(
    file: string,
    fileStamp: string,
    result: ModelTimelineSnapshot,
    bodyHash: string,
  ): void {
    this.fileStore.rememberWrite(file, fileStamp, result, bodyHash);
  }

  trimIdle(maxAgeMs = 180_000, keepFiles?: ReadonlySet<string>): number {
    return this.fileStore.trimIdle(maxAgeMs, keepFiles);
  }

  async load(scope: string | null | undefined, cascadeId: string): Promise<ModelTimelineSnapshot | null> {
    if (!scope) return null;
    try {
      const file = this.file(scope, cascadeId);
      const record = await readJsonSafe<PersistedTimelineRecord>(file, { maxBytes: this.maxBytes });
      if (!record || typeof record !== 'object') return null;
      if (
        record.schema !== 1 ||
        record.account !== scope ||
        record.cascadeId !== cascadeId.toLowerCase()
      ) {
        return null;
      }
      if (typeof record.savedAt !== 'string' || !Number.isFinite(Date.parse(record.savedAt))) {
        return null;
      }
      const timeline = safeTimeline(record.timeline, {
        maxNodes: this.maxNodes,
        maxBytes: this.maxBytes,
      });
      if (!timeline) return null;
      return { ...timeline, savedAt: record.savedAt };
    } catch {
      return null;
    }
  }

  async save(
    scope: string | null | undefined,
    cascadeId: string,
    timeline: ModelTimelineSnapshot | null | undefined,
  ): Promise<ModelTimelineSnapshot | null> {
    if (!scope || !timeline || timeline.enabled !== true) return null;
    const key = this.file(scope, cascadeId);
    return this.fileStore.enqueue(key, () => this.write(scope, cascadeId, timeline));
  }

  async write(
    scope: string,
    cascadeId: string,
    rawTimeline: ModelTimelineSnapshot,
  ): Promise<ModelTimelineSnapshot | null> {
    const compacted = compactTimelineWithJson(rawTimeline, {
      maxNodes: this.maxNodes,
      maxBytes: Math.max(4096, this.maxBytes - 512),
      fallbackCascadeId: cascadeId,
    });
    if (!compacted) return null;
    const { timeline: normalized, json: normalizedJson } = compacted;
    const file = this.file(scope, cascadeId);
    const bodyHash = sha256Hex(normalizedJson);
    const fileStamp = await this.stamp(file);
    const cached = this.writeCache.get(file);
    if (fileStamp === null) {
      this.fileStore.deleteCached(file);
    } else if (cached && fileStamp !== undefined && cached.fileStamp === fileStamp && cached.bodyHash === bodyHash) {
      this.rememberWrite(file, fileStamp, cached.result, bodyHash);
      return cached.result;
    }

    const savedAt = new Date().toISOString();
    const persisted: ModelTimelineSnapshot = { ...normalized, savedAt };
    const payload = JSON.stringify({
      schema: 1,
      account: scope,
      cascadeId: cascadeId.toLowerCase(),
      savedAt,
      timeline: persisted,
    });
    if (Buffer.byteLength(payload, 'utf8') > this.maxBytes) return null;

    await this.fileStore.writeAtomic(file, payload);

    const nextStamp = await this.stamp(file);
    if (nextStamp) this.rememberWrite(file, nextStamp, persisted, bodyHash);
    return persisted;
  }

  async clear(scope: string, cascadeId: string): Promise<ClearTimelineResult> {
    const file = this.file(scope, cascadeId);
    return this.fileStore.enqueue(file, async (): Promise<ClearTimelineResult> => {
      this.fileStore.deleteCached(file);
      await unlink(file).catch((err: unknown) => {
        if (!isErrnoCode(err, 'ENOENT')) throw err;
      });
      return { cleared: true, scope, cascadeId: cascadeId.toLowerCase() };
    });
  }

  async clearAll(scope: string | null = null): Promise<ClearTimelineResult> {
    if (scope !== null && scope !== undefined) {
      if (!validScope(scope)) throw new Error('Invalid timeline scope');
      const dir = join(this.directory, scope);
      this.fileStore.clearPrefix(dir);
      await rm(dir, { recursive: true, force: true });
      return { cleared: true, scope };
    }
    this.fileStore.clearAll();
    const entries = await readdir(this.directory, { withFileTypes: true }).catch((err: unknown) => {
      if (isErrnoCode(err, 'ENOENT')) return [];
      throw err;
    });
    for (const entry of entries) {
      await rm(join(this.directory, entry.name), { recursive: true, force: true });
    }
    return { cleared: true, scope: 'all' };
  }
}
