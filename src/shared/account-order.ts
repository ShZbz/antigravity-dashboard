import type { UsageAccountInfo, UsageSummarySnapshot, UsageUserMeta } from '../contracts/index.ts';

export type AccountOrderEntry =
  | UsageAccountInfo
  | {
      id?: string;
      account?: string;
      accountKey?: string;
      name?: string | null;
      email?: string | null;
      primary?: boolean;
      isLegacy?: boolean;
    }
  | string;

export interface AccountOrderMeta {
  id: string;
  email?: string | null;
  name?: string | null;
  primary?: boolean;
  isLegacy?: boolean;
}

export function extractAccountOrderId(entry: AccountOrderEntry): string {
  if (typeof entry === 'string') return entry.trim();
  return (
    entry.id ||
    ('account' in entry ? entry.account : undefined) ||
    ('accountKey' in entry ? entry.accountKey : undefined) ||
    ''
  ).trim();
}

function isVertexIdentifier(raw?: string | null): boolean {
  if (!raw) return false;
  return raw.trim().toLowerCase().startsWith('vertex:');
}

function isVertexAccount(
  entry: AccountOrderEntry,
  fallbackMeta?: AccountOrderMeta | null,
): boolean {
  if (typeof entry === 'string') {
    if (isVertexIdentifier(entry)) return true;
    return Boolean(
      fallbackMeta &&
        (isVertexIdentifier(fallbackMeta.email) || isVertexIdentifier(fallbackMeta.name)),
    );
  }
  return (
    isVertexIdentifier(entry.email) ||
    isVertexIdentifier(entry.name) ||
    isVertexIdentifier(extractAccountOrderId(entry)) ||
    Boolean(
      fallbackMeta &&
        (isVertexIdentifier(fallbackMeta.email) || isVertexIdentifier(fallbackMeta.name)),
    )
  );
}

/**
 * Canonical account tier ranking:
 * -1: synthetic `'all'` aggregate option
 *  0: default primary account (`primary === true`)
 *  1: regular non-primary accounts
 *  2: Vertex AI accounts (`vertex:...`)
 *  3: synthetic `'legacy'` unassigned bucket
 */
function accountTierRank(
  entry: AccountOrderEntry,
  fallbackMeta?: AccountOrderMeta | null,
): number {
  const id = extractAccountOrderId(entry);
  if (id === 'all') return -1;
  const isLegacy =
    id === 'legacy' ||
    (typeof entry !== 'string' && 'isLegacy' in entry && entry.isLegacy === true) ||
    fallbackMeta?.isLegacy === true;
  if (isLegacy) return 3;
  const isPrimary =
    (typeof entry !== 'string' && 'primary' in entry && entry.primary === true) ||
    fallbackMeta?.primary === true;
  if (isPrimary) return 0;
  if (isVertexAccount(entry, fallbackMeta)) return 2;
  return 1;
}

function accountSortLabel(
  entry: AccountOrderEntry,
  fallbackMeta?: AccountOrderMeta | null,
): string {
  const id = extractAccountOrderId(entry);
  if (typeof entry === 'string') {
    return (fallbackMeta?.email || '').trim() || (fallbackMeta?.name || '').trim() || id;
  }
  return (
    (entry.email || '').trim() ||
    (entry.name || '').trim() ||
    (fallbackMeta?.email || '').trim() ||
    (fallbackMeta?.name || '').trim() ||
    id
  );
}

export function buildAccountOrderLookup(
  accounts?: readonly AccountOrderEntry[] | null,
  userMeta?: Record<string, UsageUserMeta> | null,
): Map<string, AccountOrderMeta> {
  const lookup = new Map<string, AccountOrderMeta>();

  const merge = (meta: AccountOrderMeta): void => {
    if (!meta.id) return;
    const prev = lookup.get(meta.id);
    if (!prev) {
      lookup.set(meta.id, { ...meta });
      return;
    }
    lookup.set(meta.id, {
      id: meta.id,
      email: prev.email || meta.email || null,
      name: prev.name || meta.name || null,
      primary: prev.primary === true || meta.primary === true,
      isLegacy: prev.isLegacy === true || meta.isLegacy === true,
    });
  };

  for (const entry of accounts || []) {
    const id = extractAccountOrderId(entry);
    if (!id) continue;
    if (typeof entry === 'string') {
      merge({ id, isLegacy: id === 'legacy' });
    } else {
      merge({
        id,
        email: 'email' in entry ? (entry.email ?? null) : null,
        name: 'name' in entry ? (entry.name ?? null) : null,
        primary: 'primary' in entry && entry.primary === true,
        isLegacy: id === 'legacy' || ('isLegacy' in entry && entry.isLegacy === true),
      });
    }
  }

  if (userMeta) {
    for (const [id, info] of Object.entries(userMeta)) {
      const cleanId = id.trim();
      if (!cleanId) continue;
      merge({
        id: cleanId,
        email: info?.email ?? null,
        name: info?.name ?? null,
        isLegacy: cleanId === 'legacy' || info?.isLegacy === true,
      });
    }
  }

  return lookup;
}

export function compareAccountEntries(
  a: AccountOrderEntry,
  b: AccountOrderEntry,
  lookup?: ReadonlyMap<string, AccountOrderMeta> | null,
): number {
  const idA = extractAccountOrderId(a);
  const idB = extractAccountOrderId(b);
  const metaA = lookup?.get(idA) ?? null;
  const metaB = lookup?.get(idB) ?? null;

  const rankDiff = accountTierRank(a, metaA) - accountTierRank(b, metaB);
  if (rankDiff !== 0) return rankDiff;

  const labelA = accountSortLabel(a, metaA);
  const labelB = accountSortLabel(b, metaB);
  const lowerA = labelA.toLowerCase();
  const lowerB = labelB.toLowerCase();
  if (lowerA !== lowerB) {
    const cmp = lowerA.localeCompare(lowerB, 'en');
    if (cmp !== 0) return cmp;
    return lowerA < lowerB ? -1 : 1;
  }
  if (labelA !== labelB) {
    return labelA.localeCompare(labelB, 'en');
  }
  return idA.localeCompare(idB, 'en');
}

export function sortAccounts<T extends AccountOrderEntry>(
  entries: readonly T[],
  lookup?: ReadonlyMap<string, AccountOrderMeta> | null,
): T[] {
  if (entries.length <= 1) return [...entries];
  return [...entries].sort((a, b) => compareAccountEntries(a, b, lookup));
}

export function sortUsageUserKeys(
  userKeys: readonly string[],
  value?: Pick<UsageSummarySnapshot, 'accounts' | 'userMeta'> | null,
): string[] {
  if (userKeys.length <= 1) return [...userKeys];
  const lookup = buildAccountOrderLookup(value?.accounts, value?.userMeta);
  return [...userKeys].sort((a, b) => compareAccountEntries(a, b, lookup));
}

export interface PlainAccountsOptions {
  /** When `true`, fills missing `email` with `acc.name` (preserving MCP formatter contract). */
  fallbackEmailToName?: boolean;
}

/**
 * Strip custom array properties or extra fields from account lists into plain serializable objects.
 */
export function toPlainAccounts(
  raw: readonly UsageAccountInfo[] | null | undefined,
  options?: PlainAccountsOptions,
): UsageAccountInfo[] {
  if (!Array.isArray(raw)) return [];
  const fallbackEmail = options?.fallbackEmailToName === true;
  return raw.map((acc) => ({
    id: acc.id,
    name: acc.name,
    ...(fallbackEmail
      ? { email: acc.email ?? acc.name }
      : acc.email !== undefined
        ? { email: acc.email }
        : {}),
    ...(acc.primary !== undefined ? { primary: acc.primary } : {}),
    active: Boolean(acc.active),
  }));
}
