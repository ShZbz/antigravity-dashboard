import type {
  LedgerProjectFileSummary,
  SqliteConversationSummaryRow,
} from '../../../platform/native-bridge.ts';
import { sha256 } from '../helpers.ts';
import type { UsageLedger } from '../summary.ts';
import { HASH_RE, type LedgerDocument } from '../types.ts';
import type { ProjectResolver, SummaryMetaEntry } from './resolver.ts';

export interface SummaryMetaCacheEntry {
  dbPath: string | null;
  dbStamp: string;
  walStamp: string;
  projectMetaStamp: string;
  rawSummariesRef: Record<string, unknown> | null | undefined;
  customReader: ((dbPath: string) => SqliteConversationSummaryRow[] | null) | null;
  metaByCid: Map<string, SummaryMetaEntry>;
  cidByHash: Map<string, string>;
  hashesByCid: Map<string, readonly [string, string]>;
  resolver: ProjectResolver;
}

export interface OwnerByHashCacheEntry {
  stamp: string;
  version: number;
  map: Map<string, string>;
}

export interface ScopeFileCacheEntry {
  stamp: string;
  strictValid: boolean;
  minAt: number | null;
  recordIds: string[];
  summary: LedgerProjectFileSummary | null;
}

export interface CollidingDocCacheEntry {
  stamp: string;
  minAt: number | null;
  doc: LedgerDocument | null;
}

export interface ScopeTimeZoneCacheEntry {
  filesByHash: Map<string, ScopeFileCacheEntry>;
}

export interface ProjectStatsCache {
  summaryMeta: SummaryMetaCacheEntry | null;
  ownerByHash: OwnerByHashCacheEntry | null;
  scopes: Map<string, ScopeTimeZoneCacheEntry>;
  collidingDocs: Map<string, CollidingDocCacheEntry>;
}

const projectStatsCache = new WeakMap<object, ProjectStatsCache>();

export function getProjectStatsCache(ledger: UsageLedger): ProjectStatsCache {
  let entry = projectStatsCache.get(ledger);
  if (!entry) {
    entry = { summaryMeta: null, ownerByHash: null, scopes: new Map(), collidingDocs: new Map() };
    projectStatsCache.set(ledger, entry);
  }
  return entry;
}

/**
 * Releases cached project-stats summary metadata, scope file indexes, colliding-doc parses,
 * and ownership hash maps associated with `ledger`.
 */
export function trimProjectStatsCache(ledger: UsageLedger | null | undefined): void {
  if (!ledger) return;
  const cache = projectStatsCache.get(ledger);
  if (!cache) return;
  cache.summaryMeta = null;
  cache.ownerByHash = null;
  cache.scopes.clear();
  cache.collidingDocs.clear();
}

export function getScopeTimeZoneCache(
  cache: ProjectStatsCache,
  scope: string,
  timeZone: string,
): ScopeTimeZoneCacheEntry {
  const key = `${scope}\0${timeZone}`;
  let entry = cache.scopes.get(key);
  if (!entry) {
    entry = { filesByHash: new Map() };
    cache.scopes.set(key, entry);
  }
  return entry;
}

function buildOwnerByHash(ownership: Record<string, string>): Map<string, string> {
  const ownerByHash = new Map<string, string>();
  for (const [convId, ownerScope] of Object.entries(ownership || {})) {
    if (convId && HASH_RE.test(ownerScope)) {
      ownerByHash.set(sha256(convId.toLowerCase()), ownerScope);
    }
  }
  return ownerByHash;
}

export function getCachedOwnerByHash(
  cache: ProjectStatsCache,
  ledger: UsageLedger,
  ownership: Record<string, string>,
): Map<string, string> {
  const stamp = ledger.ownershipCache?.stamp ?? null;
  const version = ledger.ownershipVersion;
  if (
    stamp !== null &&
    cache.ownerByHash &&
    cache.ownerByHash.stamp === stamp &&
    cache.ownerByHash.version === version
  ) {
    return cache.ownerByHash.map;
  }
  const map = buildOwnerByHash(ownership);
  if (stamp !== null) {
    cache.ownerByHash = { stamp, version, map };
  }
  return map;
}
