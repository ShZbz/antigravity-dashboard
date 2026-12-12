import type { UsageRecord } from '../../contracts/usage.ts';
import { isErrno, mapPool, sha256Hex } from '../../shared/runtime-utils.ts';
import { HASH_RE, RECORD_KEYS, type KnownAccountInfo } from './types.ts';

export { isErrno, mapPool };
export const sha256 = (value: string): string => sha256Hex(value);

export function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function buildPrimaryPicker(
  meta: Record<string, KnownAccountInfo>,
  knownAccounts: Record<string, KnownAccountInfo>,
): (scopesList: readonly string[]) => string | null {
  const knownKeys = Object.keys(knownAccounts);
  const primaryRank = (s: string): number => {
    const m = meta[s];
    const k = knownAccounts[s];
    if (m?.primary === true || k?.primary === true) return 0;
    if (m?.primary === false || k?.primary === false || m?.secondary === true || k?.secondary === true) return 2;
    if (k && knownKeys.indexOf(s) > 0) return 2;
    return 1;
  };
  return (scopesList: readonly string[]): string | null => {
    if (!scopesList.length) return null;
    return [...scopesList].sort((a, b) => {
      const ra = primaryRank(a);
      const rb = primaryRank(b);
      if (ra !== rb) return ra - rb;
      const ta = meta[a]?.addedAt ?? meta[a]?.createdAt ?? Number.MAX_SAFE_INTEGER;
      const tb = meta[b]?.addedAt ?? meta[b]?.createdAt ?? Number.MAX_SAFE_INTEGER;
      if (ta !== tb) return ta - tb;
      const ia = knownKeys.indexOf(a);
      const ib = knownKeys.indexOf(b);
      if (ia !== -1 && ib !== -1 && ia !== ib) return ia - ib;
      return compareAscii(a, b);
    })[0];
  };
}

export const cleanModel = (value: unknown): string =>
  String(value || 'Unknown').replace(/[\x00-\x1f\x7f]/g, '').slice(0, 120);

export const recordSum = (r: Pick<UsageRecord, 'uncached' | 'cacheRead' | 'cacheWrite' | 'output'>): number =>
  RECORD_KEYS.reduce((n, k) => n + (r[k] ?? 0), 0);

export function validRow(r: unknown): r is UsageRecord {
  if (!r || typeof r !== 'object') return false;
  const row = r as Record<string, unknown>;
  const validAt = row.at === null || (typeof row.at === 'number' && Number.isSafeInteger(row.at) && row.at >= 0);
  return (
    typeof row.id === 'string' &&
    HASH_RE.test(row.id) &&
    typeof row.model === 'string' &&
    row.model.length <= 120 &&
    validAt &&
    RECORD_KEYS.every(
      (k) => row[k] === null || (typeof row[k] === 'number' && Number.isSafeInteger(row[k]) && (row[k] as number) >= 0),
    )
  );
}

export function uniqueRecordIds(records: readonly UsageRecord[]): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const r of records) {
    if (!seen.has(r.id)) {
      seen.add(r.id);
      ids.push(r.id);
    }
  }
  return ids;
}
