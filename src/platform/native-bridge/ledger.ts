import { callSingleJsonAddon, getAddon } from './loader.ts';
import type {
  LedgerProjectSummariesResult,
  LedgerSharedProjectQuery,
  LedgerSummaryQuery,
  ReleaseNativeCachesResult,
} from './types.ts';

/**
 * Queries and aggregates a `UsageSummarySnapshot` directly in Rust using the
 * binary sidecar index `ledger-compact-v1.bin`, returning `null` if unavailable or on fallback.
 */
export function queryUsageLedgerSummary<T = unknown>(query: LedgerSummaryQuery): T | null {
  if (!query?.directory || !query?.scope) return null;
  return callSingleJsonAddon<T>('queryUsageLedgerSummaryJson', query);
}

/**
 * Deduplicates and summarizes single- or multi-scope ledger files directly in Rust
 * (`PROJECT_MEM_CACHE`), returning `null` if unavailable or on fallback.
 */
export function readLedgerSharedProjectSummaries(
  query: LedgerSharedProjectQuery,
): LedgerProjectSummariesResult | null {
  if (!query?.directory || !query?.scope || !query?.zeroAtDate) return null;
  const payload: LedgerSharedProjectQuery = {
    ...query,
    knownAccounts: query.knownAccounts ?? {},
    dirtyRelPaths: query.dirtyRelPaths ?? [],
  };
  return callSingleJsonAddon<LedgerProjectSummariesResult>(
    'readLedgerSharedProjectSummariesJson',
    payload,
    (parsed) => Array.isArray(parsed.files),
  );
}

/**
 * Releases Rust in-memory ledger, project, and pooled SQLite shared-cache handles
 * (`'soft'` keeps ledger snapshot + file stamps for < 1 ms unchanged reads; `'full'` clears all).
 */
export function releaseNativeCaches(
  mode: 'soft' | 'full',
): ReleaseNativeCachesResult | null {
  if (mode !== 'soft' && mode !== 'full') return null;
  const addon = getAddon();
  const fn = addon?.releaseNativeCachesJson;
  if (typeof fn !== 'function') return null;
  try {
    const json = fn(mode);
    if (typeof json !== 'string' || !json) return null;
    const parsed = JSON.parse(json) as Partial<ReleaseNativeCachesResult> | null;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.released !== 'boolean' ||
      (parsed.mode !== 'soft' && parsed.mode !== 'full') ||
      typeof parsed.ledgerCleared !== 'boolean' ||
      typeof parsed.projectCleared !== 'boolean'
    ) {
      return null;
    }
    return parsed as ReleaseNativeCachesResult;
  } catch {
    return null;
  }
}
