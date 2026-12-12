import type { UsageRecord } from '../../../contracts/usage.ts';
import {
  isNativeAccelAvailable,
  readLedgerSharedProjectSummaries,
  type LedgerProjectFileSummary,
  type LedgerSharedProjectQuery,
} from '../../../platform/native-bridge.ts';
import { formatStatStamp, type FileStatLike } from '../../../shared/atomic-fs.ts';
import {
  buildPrimaryPicker,
  compareAscii,
  isErrno,
  mapPool,
  recordSum,
  validRow,
} from '../helpers.ts';
import type { UsageLedger } from '../summary.ts';
import { resolveTimeZoneSpec } from '../timezone.ts';
import {
  MAX_RECORD_FILE_BYTES,
  type KnownAccountInfo,
  type LedgerDocument,
} from '../types.ts';
import type { ProjectStatsCache } from './cache.ts';
import {
  consumeDirtyRelPathsForScopes,
  loadScopeFileEntriesJs,
  summarizeRecordsToFileSummary,
  type LoadedScopeEntry,
  type ScopeFilePlan,
} from './scanner.ts';

const PROJECT_DEDUP_VERSION = 3;

interface ParsedSharedDocEntry {
  scope: string;
  fileHash: string;
  minAt: number | null;
  doc: LedgerDocument;
}

interface DedupCandidate {
  record: UsageRecord;
  sum: number;
  explicitOwnerMatch: boolean;
  fileMinAt: number | null;
  fileHash: string;
  scope: string;
  recordIdx: number;
  docEntry: ParsedSharedDocEntry;
}

/**
 * Strict total ordering for colliding `record.id` candidates (negative wins):
 * 1) Higher `recordSum`
 * 2) Explicit `ownerByHash` match (`ownerByHash.get(fileHash) === scope`)
 * 3) Earlier file `minAt` (`null` sorts after any non-negative timestamp)
 * 4) Smaller `fileHash` (lexicographic ASCII)
 * 5) Smaller `scope` (lexicographic ASCII)
 * 6) Earlier `recordIdx` within the same `(scope, fileHash)` document
 */
function compareDedupCandidates(a: DedupCandidate, b: DedupCandidate): number {
  if (a.sum !== b.sum) return a.sum > b.sum ? -1 : 1;
  if (a.explicitOwnerMatch !== b.explicitOwnerMatch) return a.explicitOwnerMatch ? -1 : 1;
  if (a.fileMinAt !== b.fileMinAt) {
    if (a.fileMinAt === null) return 1;
    if (b.fileMinAt === null) return -1;
    return a.fileMinAt < b.fileMinAt ? -1 : 1;
  }
  if (a.fileHash !== b.fileHash) return compareAscii(a.fileHash, b.fileHash);
  if (a.scope !== b.scope) return compareAscii(a.scope, b.scope);
  return a.recordIdx - b.recordIdx;
}

async function readValidatedLedgerDocCached(
  ledger: UsageLedger,
  cache: ProjectStatsCache,
  scope: string,
  fileHash: string,
  filePath: string,
  knownStamp: string,
  isDirty: boolean,
): Promise<{ entry: ParsedSharedDocEntry | null; transientError: boolean }> {
  const cacheKey = `${scope}\0${fileHash}`;
  const cached = cache.collidingDocs.get(cacheKey);
  if (!isDirty && cached && cached.stamp === knownStamp) {
    return {
      entry: cached.doc ? { scope, fileHash, minAt: cached.minAt, doc: cached.doc } : null,
      transientError: false,
    };
  }
  let st: FileStatLike | null;
  try {
    st = await ledger._stat(filePath);
  } catch {
    return { entry: null, transientError: true };
  }
  const stamp = formatStatStamp(st);
  if (!st || !stamp) {
    cache.collidingDocs.delete(cacheKey);
    return { entry: null, transientError: false };
  }
  if (Number(st.size) > MAX_RECORD_FILE_BYTES) {
    cache.collidingDocs.set(cacheKey, { stamp, minAt: null, doc: null });
    return { entry: null, transientError: false };
  }
  try {
    const text = await ledger.fs.readFile(filePath, 'utf8');
    if (text.length > MAX_RECORD_FILE_BYTES) {
      cache.collidingDocs.set(cacheKey, { stamp, minAt: null, doc: null });
      return { entry: null, transientError: false };
    }
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      cache.collidingDocs.set(cacheKey, { stamp, minAt: null, doc: null });
      return { entry: null, transientError: false };
    }
    const doc = parsed as LedgerDocument;
    if (
      doc.schema !== 1 ||
      doc.account !== scope ||
      !Array.isArray(doc.records) ||
      !doc.records.every(validRow)
    ) {
      cache.collidingDocs.set(cacheKey, { stamp, minAt: null, doc: null });
      return { entry: null, transientError: false };
    }
    let minAt: number | null = null;
    for (const rec of doc.records) {
      if (rec.at !== null && (minAt === null || rec.at < minAt)) {
        minAt = rec.at;
      }
    }
    cache.collidingDocs.set(cacheKey, { stamp, minAt, doc });
    return { entry: { scope, fileHash, minAt, doc }, transientError: false };
  } catch (err) {
    if (isErrno(err, 'ENOENT', 'ENOTDIR')) {
      cache.collidingDocs.delete(cacheKey);
      return { entry: null, transientError: false };
    }
    if (err instanceof SyntaxError) {
      cache.collidingDocs.set(cacheKey, { stamp, minAt: null, doc: null });
      return { entry: null, transientError: false };
    }
    return { entry: null, transientError: true };
  }
}

function deduplicateParsedDocsJs(params: {
  queryScope: string;
  targetSet: ReadonlySet<string>;
  targetHashes: ReadonlySet<string> | null;
  ownerByHash: ReadonlyMap<string, string>;
  meta: Record<string, KnownAccountInfo>;
  knownAccounts: Record<string, KnownAccountInfo>;
  parsedDocs: readonly ParsedSharedDocEntry[];
  timeZone: string;
  zeroAtDate: string;
}): LedgerProjectFileSummary[] {
  const {
    queryScope,
    targetSet,
    targetHashes,
    ownerByHash,
    meta,
    knownAccounts,
    parsedDocs,
    timeZone,
    zeroAtDate,
  } = params;
  if (parsedDocs.length === 0) return [];

  const docByScopeHash = new Map<string, LedgerDocument>();
  const candidatesByRid = new Map<string, DedupCandidate[]>();
  for (const docEntry of parsedDocs) {
    const { scope, fileHash, minAt, doc } = docEntry;
    docByScopeHash.set(`${scope}\0${fileHash}`, doc);
    const explicitOwnerMatch = ownerByHash.get(fileHash) === scope;
    for (let recordIdx = 0; recordIdx < doc.records.length; recordIdx++) {
      const record = doc.records[recordIdx];
      let list = candidatesByRid.get(record.id);
      if (!list) {
        list = [];
        candidatesByRid.set(record.id, list);
      }
      list.push({
        record,
        sum: recordSum(record),
        explicitOwnerMatch,
        fileMinAt: minAt,
        fileHash,
        scope,
        recordIdx,
        docEntry,
      });
    }
  }

  const pickPrimary = buildPrimaryPicker(meta, knownAccounts);
  const byHash = new Map<string, { records: UsageRecord[]; docs: ParsedSharedDocEntry[] }>();

  for (const candidates of candidatesByRid.values()) {
    if (targetHashes && !candidates.some((c) => targetHashes.has(c.fileHash))) {
      continue;
    }
    const firstHash = candidates[0].fileHash;
    const singleHash = candidates.every((c) => c.fileHash === firstHash);

    let winner: DedupCandidate | null = null;
    if (singleHash && queryScope !== 'all') {
      const scopesForRecord: string[] = [];
      for (const c of candidates) {
        if (!scopesForRecord.includes(c.scope)) scopesForRecord.push(c.scope);
      }
      scopesForRecord.sort(compareAscii);
      const explicitOwner = ownerByHash.get(firstHash);
      const resolvedOwner =
        explicitOwner && scopesForRecord.includes(explicitOwner) ? explicitOwner : null;
      const winningScope =
        resolvedOwner ??
        (scopesForRecord.length > 1 ? pickPrimary(scopesForRecord) : scopesForRecord[0]);
      if (!winningScope || !targetSet.has(winningScope)) continue;
      for (const c of candidates) {
        if (c.scope !== winningScope) continue;
        if (!winner || compareDedupCandidates(c, winner) < 0) {
          winner = c;
        }
      }
    } else {
      for (const c of candidates) {
        if (!winner || compareDedupCandidates(c, winner) < 0) {
          winner = c;
        }
      }
      if (!winner || !targetSet.has(winner.scope)) continue;
    }

    if (!winner) continue;
    if (targetHashes && !targetHashes.has(winner.fileHash)) continue;

    let group = byHash.get(winner.fileHash);
    if (!group) {
      group = { records: [], docs: [] };
      byHash.set(winner.fileHash, group);
    }
    group.records.push(winner.record);
    if (!group.docs.includes(winner.docEntry)) {
      group.docs.push(winner.docEntry);
    }
  }

  const summaries: LedgerProjectFileSummary[] = [];
  for (const [fileHash, group] of byHash) {
    group.docs.sort((a, b) => compareAscii(a.scope, b.scope));
    const explicitOwner = ownerByHash.get(fileHash);
    const ownerDoc = explicitOwner ? docByScopeHash.get(`${explicitOwner}\0${fileHash}`) : undefined;
    const metaDocs = ownerDoc
      ? [ownerDoc, ...group.docs.map((d) => d.doc)]
      : group.docs.map((d) => d.doc);
    let docId = '';
    let source = '';
    let projectName = '';
    let note = '';
    for (const d of metaDocs) {
      if (!docId && typeof d.id === 'string' && d.id) docId = d.id;
      if (!source && typeof d.metadata?.source === 'string' && d.metadata.source) {
        source = d.metadata.source;
      }
      if (!projectName && typeof d.metadata?.projectName === 'string' && d.metadata.projectName) {
        projectName = d.metadata.projectName;
      }
      if (!note && typeof d.metadata?.note === 'string' && d.metadata.note) {
        note = d.metadata.note;
      }
    }
    summaries.push(
      summarizeRecordsToFileSummary(
        fileHash,
        { docId, source, projectName, note },
        group.records,
        timeZone,
        zeroAtDate,
      ),
    );
  }
  return summaries;
}

export function tryReadNativeAllSummaries(params: {
  ledger: UsageLedger;
  cache: ProjectStatsCache;
  queryScope: string;
  scanScopes?: readonly string[] | null;
  targetHashes: ReadonlySet<string> | null;
  timeZone: string;
  zeroAtDate: string;
}): LedgerProjectFileSummary[] | null {
  const { ledger, cache, queryScope, scanScopes, targetHashes, timeZone, zeroAtDate } = params;
  if (ledger.hasCustomFs || !isNativeAccelAvailable()) return null;
  if (targetHashes && targetHashes.size === 0) return [];
  const dirtySnapshot = [...ledger.projectDirtyRelPaths];
  const tzSpec = resolveTimeZoneSpec(timeZone, Date.now());
  const sortedHashes = targetHashes ? [...targetHashes].sort(compareAscii) : undefined;
  const query: LedgerSharedProjectQuery = {
    directory: ledger.directory,
    scope: queryScope,
    timeZone,
    ...tzSpec,
    zeroAtDate,
    knownAccounts: ledger.knownAccounts || {},
    fallbackScope: ledger.scope ?? null,
    ...(sortedHashes ? { targetHashes: sortedHashes } : {}),
    dirtyRelPaths: dirtySnapshot,
    includeAll: true,
  };
  const res = readLedgerSharedProjectSummaries(query);
  if (!res || res.dedupVersion !== PROJECT_DEDUP_VERSION) return null;
  ledger.touchNativeRead();
  if (scanScopes && scanScopes.length > 0) {
    consumeDirtyRelPathsForScopes(ledger, dirtySnapshot, scanScopes);
    for (const s of scanScopes) {
      cache.scopes.delete(`${s}\0${timeZone}`);
    }
  } else {
    // Native shared-cache sync scans every scope directory under ledger.directory for cross-scope dedup.
    for (const rel of dirtySnapshot) {
      ledger.projectDirtyRelPaths.delete(rel);
    }
    const suffix = `\0${timeZone}`;
    for (const key of [...cache.scopes.keys()]) {
      if (key.endsWith(suffix)) cache.scopes.delete(key);
    }
  }
  cache.collidingDocs.clear();
  return res.files;
}

export async function loadDeduplicatedProjectSummariesJs(params: {
  ledger: UsageLedger;
  cache: ProjectStatsCache;
  queryScope: string;
  plan: ScopeFilePlan;
  targetHashes: ReadonlySet<string> | null;
  ownerByHash: ReadonlyMap<string, string>;
  timeZone: string;
  zeroAtDate: string;
}): Promise<LedgerProjectFileSummary[]> {
  const { ledger, cache, queryScope, plan, targetHashes, ownerByHash, timeZone, zeroAtDate } = params;
  if (targetHashes && targetHashes.size === 0) return [];

  const dirtySnapshot = [...ledger.projectDirtyRelPaths];
  const dirtyRelSet = new Set(dirtySnapshot.map((p) => p.replace(/\\/g, '/')));

  let hadTransientError = false;
  const scanEntries: LoadedScopeEntry[] = [];
  for (const s of plan.scanScopes) {
    const scopeFiles = plan.filesByScope.get(s) || [];
    const loaded = await loadScopeFileEntriesJs(
      ledger,
      cache,
      s,
      timeZone,
      zeroAtDate,
      scopeFiles,
      dirtyRelSet,
    );
    if (loaded.hadTransientError) hadTransientError = true;
    scanEntries.push(...loaded.entries);
  }

  const targetFilteredHashes = new Set<string>();
  for (const s of plan.targetScopes) {
    for (const f of plan.filesByScope.get(s) || []) {
      if (!targetHashes || targetHashes.has(f.fileHash)) {
        targetFilteredHashes.add(f.fileHash);
      }
    }
  }

  // Detect cross-file record.id collisions across ALL files in scanScopes.
  const firstSeen = new Map<string, number>();
  const collidingRids = new Set<string>();
  const entryCollides = new Array<boolean>(scanEntries.length).fill(false);
  for (let idx = 0; idx < scanEntries.length; idx++) {
    const rids = scanEntries[idx].recordIds;
    for (let j = 0; j < rids.length; j++) {
      const rid = rids[j];
      const prev = firstSeen.get(rid);
      if (prev !== undefined) {
        if (prev !== -1) {
          entryCollides[prev] = true;
          firstSeen.set(rid, -1);
        }
        entryCollides[idx] = true;
        collidingRids.add(rid);
      } else {
        firstSeen.set(rid, idx);
      }
    }
  }

  const isDedup = scanEntries.map(
    (item, idx) => plan.sharedHashes.has(item.fileHash) || entryCollides[idx],
  );
  const activeDedupKeys = new Set<string>();
  const neededRids = new Set<string>();
  for (let idx = 0; idx < scanEntries.length; idx++) {
    if (!isDedup[idx]) continue;
    const item = scanEntries[idx];
    activeDedupKeys.add(`${item.scope}\0${item.fileHash}`);
    const isTarget = plan.targetSet.has(item.scope);
    const inReqFilter = !targetHashes || targetHashes.has(item.fileHash);
    if (isTarget && inReqFilter && item.strictValid) {
      for (const rid of item.recordIds) {
        if (collidingRids.has(rid)) neededRids.add(rid);
      }
    }
  }

  const scanScopeSet = new Set(plan.scanScopes);
  for (const key of [...cache.collidingDocs.keys()]) {
    const sep = key.indexOf('\0');
    const cachedScope = sep > 0 ? key.slice(0, sep) : '';
    if (scanScopeSet.has(cachedScope) && !activeDedupKeys.has(key)) {
      cache.collidingDocs.delete(key);
    }
  }

  const tasks: LoadedScopeEntry[] = [];
  for (let idx = 0; idx < scanEntries.length; idx++) {
    if (!isDedup[idx]) continue;
    const item = scanEntries[idx];
    if (!item.strictValid) continue;
    const isTarget = plan.targetSet.has(item.scope);
    const inReqFilter = !targetHashes || targetHashes.has(item.fileHash);
    const needed =
      (plan.sharedHashes.has(item.fileHash) && targetFilteredHashes.has(item.fileHash)) ||
      (isTarget && inReqFilter) ||
      (neededRids.size > 0 && item.recordIds.some((rid) => neededRids.has(rid)));
    if (needed) tasks.push(item);
  }

  let dedupedSummaries: LedgerProjectFileSummary[] = [];
  if (tasks.length > 0) {
    const readResults = await mapPool(tasks, 4, async (task) => {
      const isDirty = dirtyRelSet.has(`${task.scope}/${task.fileHash}.json`);
      const res = await readValidatedLedgerDocCached(
        ledger,
        cache,
        task.scope,
        task.fileHash,
        task.filePath,
        task.stamp,
        isDirty,
      );
      if (res.transientError) hadTransientError = true;
      return res.entry;
    });
    const parsedDocs = readResults.filter((e): e is ParsedSharedDocEntry => e !== null);
    if (parsedDocs.length > 0) {
      const accountsMeta = await ledger.accountsMeta().catch(() => ({}));
      dedupedSummaries = deduplicateParsedDocsJs({
        queryScope,
        targetSet: plan.targetSet,
        targetHashes,
        ownerByHash,
        meta: accountsMeta,
        knownAccounts: ledger.knownAccounts || {},
        parsedDocs,
        timeZone,
        zeroAtDate,
      });
    }
  }

  if (!hadTransientError) {
    consumeDirtyRelPathsForScopes(ledger, dirtySnapshot, plan.scanScopes);
  }

  const out: LedgerProjectFileSummary[] = [...dedupedSummaries];
  for (let idx = 0; idx < scanEntries.length; idx++) {
    if (isDedup[idx]) continue;
    const item = scanEntries[idx];
    if (!plan.targetSet.has(item.scope)) continue;
    if (targetHashes && !targetHashes.has(item.fileHash)) continue;
    out.push(item.summary);
  }
  out.sort((a, b) => compareAscii(a.fileHash, b.fileHash));
  return out;
}
