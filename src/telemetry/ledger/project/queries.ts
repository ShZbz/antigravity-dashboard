import { join } from 'node:path';
import type {
  ProjectConversationDetail,
  ProjectConversationItem,
  ProjectKind,
  ProjectUsageBucketCounts,
  ProjectUsageDayBucket,
  ProjectUsageItem,
  ProjectUsageOverview,
  UsageBucketCounts,
} from '../../../contracts/usage.ts';
import type {
  LedgerProjectDayBucket,
  LedgerProjectModelCounts,
  LedgerProjectUnknownBucket,
  SqliteConversationSummaryRow,
} from '../../../platform/native-bridge.ts';
import { sha256 } from '../helpers.ts';
import type { UsageLedger } from '../summary.ts';
import { dateTimeParts } from '../timezone.ts';
import { HASH_RE } from '../types.ts';
import { getCachedOwnerByHash, getProjectStatsCache } from './cache.ts';
import { loadDeduplicatedProjectSummariesJs, tryReadNativeAllSummaries } from './dedup.ts';
import { getSummaryMetaState } from './meta.ts';
import {
  resolveConversationTitle,
  resolveProjectForSummary,
  resolveRootAncestor,
  type ResolvedProject,
} from './resolver.ts';
import { buildScopeFilePlan } from './scanner.ts';

export interface ProjectStatsStoreLike {
  identity?: { accountScope?: string | null; email?: string | null } | string | null;
  rawSummaries?: Record<string, unknown> | null;
}

export interface ProjectUsageQueryOptions {
  ledger: UsageLedger;
  store?: ProjectStatsStoreLike | null;
  profileDir?: string | null;
  scope?: string | null;
  from?: string | null;
  to?: string | null;
  timeZone?: string | null;
  readSummaries?: ((dbPath: string) => SqliteConversationSummaryRow[] | null) | null;
}

export interface ProjectDetailQueryOptions extends ProjectUsageQueryOptions {
  projectKey: string;
}

function emptyBucket(): UsageBucketCounts {
  return { uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0, requests: 0 };
}

function mergeProjectModelCounts(
  target: ProjectUsageBucketCounts,
  models?: Record<string, LedgerProjectModelCounts>,
): void {
  if (!models) return;
  for (const [model, counts] of Object.entries(models)) {
    if (!counts) continue;
    const total = counts.uncached + counts.cacheRead + counts.cacheWrite + counts.output;
    if (total === 0 && counts.requests === 0) continue;
    const map = (target.models ??= {});
    const m = (map[model] ??= emptyBucket());
    m.uncached += counts.uncached;
    m.cacheRead += counts.cacheRead;
    m.cacheWrite += counts.cacheWrite;
    m.output += counts.output;
    m.total += total;
    m.requests += counts.requests;
  }
}

function addDayBucket(target: ProjectUsageBucketCounts, day: LedgerProjectDayBucket): void {
  const total = day.uncached + day.cacheRead + day.cacheWrite + day.output;
  target.uncached += day.uncached;
  target.cacheRead += day.cacheRead;
  target.cacheWrite += day.cacheWrite;
  target.output += day.output;
  target.total += total;
  target.requests += day.requests;
  mergeProjectModelCounts(target, day.models);
}

function addUnknownBucket(
  target: ProjectUsageBucketCounts,
  unknown: LedgerProjectUnknownBucket,
): void {
  const total = unknown.uncached + unknown.cacheRead + unknown.cacheWrite + unknown.output;
  target.uncached += unknown.uncached;
  target.cacheRead += unknown.cacheRead;
  target.cacheWrite += unknown.cacheWrite;
  target.output += unknown.output;
  target.total += total;
  target.requests += unknown.requests;
  mergeProjectModelCounts(target, unknown.models);
}

function isValidScope(scope: string | null | undefined): scope is string {
  return Boolean(scope && (scope === 'all' || HASH_RE.test(scope)));
}

function resolveRange(opts: ProjectUsageQueryOptions): {
  from: string;
  to: string;
  timeZone: string;
} {
  const timeZone = opts.timeZone || opts.ledger.timeZone || 'Asia/Shanghai';
  const today = dateTimeParts(Date.now(), timeZone).date;
  const from =
    typeof opts.from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(opts.from) ? opts.from : '';
  const to =
    typeof opts.to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(opts.to) ? opts.to : from || today;
  return { from: from || to, to: from ? to : today, timeZone };
}

function inDateRange(
  date: string,
  from: string,
  to: string,
  hasExplicitRange: boolean,
): boolean {
  if (!hasExplicitRange) return true;
  return date >= from && date <= to;
}

function resolveScope(opts: ProjectUsageQueryOptions): string | null {
  if (opts.scope !== undefined && opts.scope !== null) return opts.scope;
  const id = opts.store?.identity;
  if (typeof id === 'string') return id;
  if (id && typeof id === 'object' && id.accountScope) return id.accountScope;
  return opts.ledger.scope ?? null;
}

/**
 * Queries Level-1 per-project usage aggregated across the requested account
 * scope (`'all'` or 64-hex account hash) within `[from, to]`.
 */
export async function queryProjectUsageOverview(
  opts: ProjectUsageQueryOptions,
): Promise<ProjectUsageOverview> {
  const scope = resolveScope(opts);
  const { from, to, timeZone } = resolveRange(opts);
  const hasExplicitRange = Boolean(
    (typeof opts.from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(opts.from)) ||
      (typeof opts.to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(opts.to)),
  );
  const updatedAt = new Date().toISOString();

  if (!isValidScope(scope)) {
    return {
      accountKey: '',
      from,
      to,
      projects: [],
      days: [],
      totalTokens: 0,
      requests: 0,
      unknownTokens: 0,
      unknownRequests: 0,
      updatedAt,
    };
  }

  const cache = getProjectStatsCache(opts.ledger);
  const dbPath = opts.profileDir ? join(opts.profileDir, 'conversation_summaries.db') : null;
  const rawSummaries = opts.store?.rawSummaries;
  const zeroAtDate = dateTimeParts(0, timeZone).date;

  const summaryMetaState = await getSummaryMetaState(
    cache,
    opts.ledger,
    dbPath,
    rawSummaries,
    opts.readSummaries,
  );
  const { cidByHash, resolver } = summaryMetaState;

  let fileSummaries = tryReadNativeAllSummaries({
    ledger: opts.ledger,
    cache,
    queryScope: scope,
    targetHashes: null,
    timeZone,
    zeroAtDate,
  });
  if (!fileSummaries) {
    const ownership = await opts.ledger.ownership().catch(() => ({}) as Record<string, string>);
    const ownerByHash = getCachedOwnerByHash(cache, opts.ledger, ownership);
    const plan = await buildScopeFilePlan(opts.ledger, scope, ownerByHash);

    if (plan.targetScopes.length === 0) {
      return {
        accountKey: scope,
        from,
        to,
        projects: [],
        days: [],
        totalTokens: 0,
        requests: 0,
        unknownTokens: 0,
        unknownRequests: 0,
        updatedAt,
      };
    }

    fileSummaries = await loadDeduplicatedProjectSummariesJs({
      ledger: opts.ledger,
      cache,
      queryScope: scope,
      plan,
      targetHashes: null,
      ownerByHash,
      timeZone,
      zeroAtDate,
    });
  }

  const projectMap = new Map<string, ProjectUsageItem & { cids: Set<string> }>();
  const getOrCreateProject = (proj: ResolvedProject): ProjectUsageItem & { cids: Set<string> } => {
    let pEntry = projectMap.get(proj.projectKey);
    if (!pEntry) {
      pEntry = {
        projectKey: proj.projectKey,
        name: proj.name,
        kind: proj.kind,
        ...(proj.workspacePath ? { workspacePath: proj.workspacePath } : {}),
        conversationCount: 0,
        ...emptyBucket(),
        cids: new Set<string>(),
      };
      projectMap.set(proj.projectKey, pEntry);
    }
    return pEntry;
  };
  const dayMap = new Map<string, Record<string, ProjectUsageBucketCounts>>();
  let grandTotal = 0;
  let grandRequests = 0;
  let unknownTokens = 0;
  let unknownRequests = 0;

  for (const file of fileSummaries) {
    const cid = file.docId || cidByHash.get(file.fileHash) || file.fileHash;
    const proj = resolveProjectForSummary(resolver, cid, file);
    let matchedInFile = false;
    for (const day of file.days) {
      if (!inDateRange(day.date, from, to, hasExplicitRange)) continue;
      matchedInFile = true;
      addDayBucket(getOrCreateProject(proj), day);

      let dayProjects = dayMap.get(day.date);
      if (!dayProjects) {
        dayProjects = {};
        dayMap.set(day.date, dayProjects);
      }
      const dayBucket =
        dayProjects[proj.projectKey] || (dayProjects[proj.projectKey] = emptyBucket());
      addDayBucket(dayBucket, day);

      grandTotal += day.uncached + day.cacheRead + day.cacheWrite + day.output;
      grandRequests += day.requests;
    }

    if (!hasExplicitRange && file.unknown && file.unknown.requests > 0) {
      matchedInFile = true;
      addUnknownBucket(getOrCreateProject(proj), file.unknown);
      const uTotal =
        file.unknown.uncached +
        file.unknown.cacheRead +
        file.unknown.cacheWrite +
        file.unknown.output;
      unknownTokens += uTotal;
      unknownRequests += file.unknown.requests;
      grandTotal += uTotal;
      grandRequests += file.unknown.requests;
    }

    if (matchedInFile) {
      const pEntry = projectMap.get(proj.projectKey);
      if (pEntry) pEntry.cids.add(cid.toLowerCase());
    }
  }

  const projects: ProjectUsageItem[] = Array.from(projectMap.values())
    .filter((p) => p.total > 0 || p.requests > 0)
    .map(({ cids, ...rest }) => ({ ...rest, conversationCount: cids.size }))
    .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));

  const days: ProjectUsageDayBucket[] = Array.from(dayMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, projectsByDate]) => ({ date, projects: projectsByDate }));

  return {
    accountKey: scope,
    from,
    to,
    projects,
    days,
    totalTokens: grandTotal,
    requests: grandRequests,
    unknownTokens,
    unknownRequests,
    updatedAt,
  };
}

/**
 * Queries Level-2 per-conversation breakdown on demand for a single selected
 * `projectKey` under the requested account scope (`'all'` or 64-hex account hash).
 */
export async function queryProjectConversationDetail(
  opts: ProjectDetailQueryOptions,
): Promise<ProjectConversationDetail> {
  const scope = resolveScope(opts);
  const { from, to, timeZone } = resolveRange(opts);
  const hasExplicitRange = Boolean(
    (typeof opts.from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(opts.from)) ||
      (typeof opts.to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(opts.to)),
  );
  const updatedAt = new Date().toISOString();
  const targetKey = opts.projectKey || 'conversations';

  const emptyDetail = (
    accountKey: string,
    name = targetKey,
    kind: ProjectKind = 'project',
  ): ProjectConversationDetail => ({
    accountKey,
    projectKey: targetKey,
    projectName: name,
    kind,
    from,
    to,
    totalTokens: 0,
    requests: 0,
    unknownTokens: 0,
    unknownRequests: 0,
    conversations: [],
    updatedAt,
  });

  if (!isValidScope(scope)) return emptyDetail('');

  const cache = getProjectStatsCache(opts.ledger);
  const dbPath = opts.profileDir ? join(opts.profileDir, 'conversation_summaries.db') : null;
  const rawSummaries = opts.store?.rawSummaries;
  const zeroAtDate = dateTimeParts(0, timeZone).date;

  const summaryMetaState = await getSummaryMetaState(
    cache,
    opts.ledger,
    dbPath,
    rawSummaries,
    opts.readSummaries,
  );
  const { metaByCid, cidByHash, hashesByCid, resolver } = summaryMetaState;

  let projectName = targetKey;
  let projectKind: ProjectKind =
    targetKey === 'conversations' ? 'conversations' : targetKey === 'cli' ? 'cli' : 'project';

  const candidateHashSet = new Set<string>();
  const excludedHashes = new Set<string>();
  for (const meta of metaByCid.values()) {
    if (!meta.cid) continue;
    const resolved = resolver.resolve(meta.cid);
    const lower = meta.cid.toLowerCase();
    const cachedPair = hashesByCid.get(lower);
    const lowerHash = cachedPair ? cachedPair[0] : sha256(lower);
    const altHash = cachedPair ? cachedPair[1] : lower === meta.cid ? lowerHash : sha256(meta.cid);
    if (resolved.projectKey !== targetKey) {
      excludedHashes.add(lowerHash);
      if (altHash !== lowerHash) excludedHashes.add(altHash);
      continue;
    }
    projectName = resolved.name;
    projectKind = resolved.kind;
    candidateHashSet.add(lowerHash);
    if (altHash !== lowerHash) candidateHashSet.add(altHash);
  }

  const includeUnindexed = targetKey.startsWith('remote:') || targetKey === 'conversations';
  if (!includeUnindexed && candidateHashSet.size === 0) {
    return emptyDetail(scope, projectName, projectKind);
  }

  let fileSummaries = tryReadNativeAllSummaries({
    ledger: opts.ledger,
    cache,
    queryScope: scope,
    targetHashes: includeUnindexed ? null : candidateHashSet,
    timeZone,
    zeroAtDate,
  });
  if (!fileSummaries) {
    const ownership = await opts.ledger.ownership().catch(() => ({}) as Record<string, string>);
    const ownerByHash = getCachedOwnerByHash(cache, opts.ledger, ownership);
    const plan = await buildScopeFilePlan(opts.ledger, scope, ownerByHash);

    if (plan.targetScopes.length === 0) {
      return emptyDetail(scope, projectName, projectKind);
    }

    const detailTargetHashes = new Set<string>();
    for (const s of plan.targetScopes) {
      for (const f of plan.filesByScope.get(s) || []) {
        if (excludedHashes.has(f.fileHash)) continue;
        if (candidateHashSet.has(f.fileHash) || includeUnindexed) {
          detailTargetHashes.add(f.fileHash);
        }
      }
    }
    if (detailTargetHashes.size === 0) {
      return emptyDetail(scope, projectName, projectKind);
    }

    fileSummaries = await loadDeduplicatedProjectSummariesJs({
      ledger: opts.ledger,
      cache,
      queryScope: scope,
      plan,
      targetHashes: detailTargetHashes,
      ownerByHash,
      timeZone,
      zeroAtDate,
    });
  }

  const items: ProjectConversationItem[] = [];
  let grandTotal = 0;
  let grandRequests = 0;
  let unknownTokens = 0;
  let unknownRequests = 0;

  for (const file of fileSummaries) {
    const cid = file.docId || cidByHash.get(file.fileHash) || file.fileHash;
    const resolved = resolveProjectForSummary(resolver, cid, file);
    if (resolved.projectKey !== targetKey) continue;
    projectName = resolved.name;
    projectKind = resolved.kind;

    const bucket = emptyBucket();
    let maxAt = 0;
    for (const day of file.days) {
      if (!inDateRange(day.date, from, to, hasExplicitRange)) continue;
      addDayBucket(bucket, day);
      if (day.maxAt > maxAt) maxAt = day.maxAt;
    }
    if (!hasExplicitRange && file.unknown && file.unknown.requests > 0) {
      addUnknownBucket(bucket, file.unknown);
      unknownTokens +=
        file.unknown.uncached +
        file.unknown.cacheRead +
        file.unknown.cacheWrite +
        file.unknown.output;
      unknownRequests += file.unknown.requests;
    }
    if (bucket.total === 0 && bucket.requests === 0) continue;

    const meta = metaByCid.get(cid.toLowerCase());
    const { rootId, rootTitle } = resolveRootAncestor(cid, metaByCid);
    items.push({
      id: cid,
      title: resolveConversationTitle(cid, metaByCid, file),
      ...bucket,
      share: 0,
      lastActiveAt: maxAt > 0 ? new Date(maxAt).toISOString() : null,
      isSubagent: Boolean(meta?.parentConversationId),
      isRemote: cid.includes('/') || file.source === 'remote-manual',
      parentId: meta?.parentConversationId || null,
      rootId,
      rootTitle,
      agentName: meta?.agentName || null,
    });
    grandTotal += bucket.total;
    grandRequests += bucket.requests;
  }

  items.sort((a, b) => b.total - a.total || a.title.localeCompare(b.title));
  if (grandTotal > 0) {
    for (const item of items) item.share = item.total / grandTotal;
  }

  return {
    accountKey: scope,
    projectKey: targetKey,
    projectName,
    kind: projectKind,
    from,
    to,
    totalTokens: grandTotal,
    requests: grandRequests,
    unknownTokens,
    unknownRequests,
    conversations: items,
    updatedAt,
  };
}
