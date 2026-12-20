import type {
  HostPrivacyConfig,
  LanguageCode,
  ManualUsageRecord,
  ProjectKind,
  ProjectUsageItem,
  UsageAccountInfo,
  UsageSummarySnapshot,
  UsageUserMeta,
} from '../../contracts/index.ts';
import {
  buildAccountOrderLookup,
  compareAccountEntries,
  extractAccountOrderId,
  type AccountOrderEntry,
} from '../../shared/account-order.ts';

export type AccountIndexInput = AccountOrderEntry;

const SYNTHETIC_ACCOUNT_IDS = new Set(['all', 'legacy']);

export function resolveHostPrivacy(privacy?: HostPrivacyConfig | null): boolean {
  return privacy?.hideAccountInfo === true;
}

export function extractAccountId(entry: AccountIndexInput): string {
  return extractAccountOrderId(entry);
}

/**
 * Build a deterministic 1-based index map for real accounts so every UI surface
 * (switcher, By-User legend/table, reassign dropdown, manual modal, sidebar settings)
 * assigns the exact same placeholder index in canonical order:
 * primary account -> regular accounts (A-Z / 0-9 by email/name) -> Vertex accounts.
 */
export function buildAccountIndexMap(
  accounts?: readonly AccountIndexInput[] | null,
  extraIds?: readonly (string | null | undefined)[] | null,
  userMeta?: Record<string, UsageUserMeta> | null,
): Map<string, number> {
  const lookup = buildAccountOrderLookup(accounts, userMeta);
  const realIds = new Set<string>();

  for (const entry of accounts || []) {
    const id = extractAccountId(entry);
    if (!id || SYNTHETIC_ACCOUNT_IDS.has(id)) continue;
    realIds.add(id);
  }

  for (const rawId of extraIds || []) {
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (!id || SYNTHETIC_ACCOUNT_IDS.has(id)) continue;
    realIds.add(id);
  }

  const ordered = [...realIds].sort((a, b) => compareAccountEntries(a, b, lookup));
  const map = new Map<string, number>();
  for (let i = 0; i < ordered.length; i++) {
    map.set(ordered[i], i + 1);
  }
  return map;
}

export function buildUsageAccountIndexMap(
  value?: UsageSummarySnapshot | null,
  extraAccounts?: readonly AccountIndexInput[] | null,
): Map<string, number> {
  const extraIds: Array<string | null | undefined> = [];
  if (value?.users) extraIds.push(...value.users);
  if (value?.userMeta) extraIds.push(...Object.keys(value.userMeta));
  if (value?.activeAccount) extraIds.push(value.activeAccount);
  if (value?.recordingAccount) extraIds.push(value.recordingAccount);
  if (value?.accountKey) extraIds.push(value.accountKey);
  if (value?.viewScope) extraIds.push(value.viewScope);
  const mergedAccounts: AccountIndexInput[] = [
    ...(value?.accounts || []),
    ...(extraAccounts || []),
  ];
  return buildAccountIndexMap(
    mergedAccounts.length ? mergedAccounts : (extraAccounts ?? value?.accounts),
    extraIds,
    value?.userMeta,
  );
}

export function formatAccountPlaceholder(index: number | undefined, lang: LanguageCode): string {
  if (lang === 'zh-CN') return index ? `账号 ${index}` : '已隐藏账号';
  return index ? `Account ${index}` : 'Hidden account';
}

export function isSyntheticProjectBucket(projectKey: string, kind?: ProjectKind): boolean {
  return (
    kind === 'conversations' ||
    kind === 'cli' ||
    projectKey === 'conversations' ||
    projectKey === 'cli'
  );
}

/**
 * Bucket rank for project legend and picker display:
 * 0: real workspace / remote projects (preserves incoming usage-descending order)
 * 1: built-in `cli` bucket
 * 2: built-in `conversations` bucket (always last)
 */
export function projectDisplayBucketRank(project: { projectKey: string; kind?: ProjectKind }): number {
  if (project.kind === 'conversations' || project.projectKey === 'conversations') return 2;
  if (project.kind === 'cli' || project.projectKey === 'cli') return 1;
  return 0;
}

export function sortProjectsForDisplay<T extends { projectKey: string; kind?: ProjectKind }>(
  projects: readonly T[],
): T[] {
  if (projects.length <= 1) return [...projects];
  return [...projects].sort((a, b) => projectDisplayBucketRank(a) - projectDisplayBucketRank(b));
}

/**
 * Build a deterministic 1-based index map for real projects across Project Stats
 * and Remote Manual Usage tables, preserving non-sensitive built-in buckets.
 */
export function buildProjectIndexMap(
  projects?: readonly ProjectUsageItem[] | null,
  manualEntries?: readonly ManualUsageRecord[] | null,
): Map<string, number> {
  const map = new Map<string, number>();
  let nextIdx = 1;

  for (const p of projects || []) {
    if (!p?.projectKey || isSyntheticProjectBucket(p.projectKey, p.kind)) continue;
    if (!map.has(p.projectKey)) {
      map.set(p.projectKey, nextIdx++);
    }
    if (p.kind === 'remote' && p.name) {
      const remoteKey = `remote:${p.name.trim().toLowerCase()}`;
      if (!map.has(remoteKey)) {
        map.set(remoteKey, map.get(p.projectKey)!);
      }
    }
  }

  const manualKeys = new Set<string>();
  for (const entry of manualEntries || []) {
    const clean = (entry?.projectName || '').trim();
    if (!clean) continue;
    const remoteKey = `remote:${clean.toLowerCase()}`;
    if (!map.has(remoteKey)) manualKeys.add(remoteKey);
  }
  for (const key of [...manualKeys].sort()) {
    map.set(key, nextIdx++);
  }

  return map;
}

export function formatProjectPlaceholder(index: number | undefined, lang: LanguageCode): string {
  if (lang === 'zh-CN') return index ? `项目 ${index}` : '已隐藏项目';
  return index ? `Project ${index}` : 'Hidden project';
}

export function formatProjectDisplayName(params: {
  projectKey: string;
  name?: string | null;
  kind?: ProjectKind;
  hideAccountInfo: boolean;
  projectIndexMap: ReadonlyMap<string, number>;
  lang: LanguageCode;
}): string {
  const { projectKey, name, kind, hideAccountInfo, projectIndexMap, lang } = params;
  const fallback = name || projectKey;
  if (!hideAccountInfo || isSyntheticProjectBucket(projectKey, kind)) {
    return fallback;
  }
  const direct = projectIndexMap.get(projectKey);
  if (direct !== undefined) return formatProjectPlaceholder(direct, lang);
  const trimmedName = (name || '').trim();
  if (trimmedName) {
    const byRemote = projectIndexMap.get(`remote:${trimmedName.toLowerCase()}`);
    if (byRemote !== undefined) return formatProjectPlaceholder(byRemote, lang);
  }
  return formatProjectPlaceholder(undefined, lang);
}

export function formatManualProjectName(
  projectName: string | null | undefined,
  hideAccountInfo: boolean,
  projectIndexMap: ReadonlyMap<string, number>,
  lang: LanguageCode,
): string {
  const trimmed = (projectName || '').trim();
  if (!trimmed) return '—';
  if (!hideAccountInfo) return trimmed;
  const idx = projectIndexMap.get(`remote:${trimmed.toLowerCase()}`);
  return formatProjectPlaceholder(idx, lang);
}

export function formatManualNote(
  note: string | null | undefined,
  hideAccountInfo: boolean,
  lang: LanguageCode,
): string {
  const trimmed = (note || '').trim();
  if (!trimmed) return '—';
  if (!hideAccountInfo) return trimmed;
  return lang === 'zh-CN' ? '已隐藏' : 'Hidden';
}

export function formatSessionPlaceholder(index: number, lang: LanguageCode): string {
  return lang === 'zh-CN' ? `会话 ${index}` : `Session ${index}`;
}

export function formatSubagentPlaceholder(index: number, lang: LanguageCode): string {
  return lang === 'zh-CN' ? `子代理 ${index}` : `Subagent ${index}`;
}
