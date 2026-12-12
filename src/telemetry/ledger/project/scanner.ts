import { join } from 'node:path';
import type { UsageRecord } from '../../../contracts/usage.ts';
import type {
  LedgerProjectDayBucket,
  LedgerProjectFileSummary,
  LedgerProjectModelCounts,
  LedgerProjectUnknownBucket,
} from '../../../platform/native-bridge.ts';
import { formatStatStamp, type FileStatLike } from '../../../shared/atomic-fs.ts';
import { isErrno, mapPool, recordSum, validRow } from '../helpers.ts';
import type { UsageLedger } from '../summary.ts';
import { dateTimeParts } from '../timezone.ts';
import {
  HASH_RE,
  LEDGER_FILE_RE,
  MAX_RECORD_FILE_BYTES,
  type LedgerDocument,
} from '../types.ts';
import { getScopeTimeZoneCache, type ProjectStatsCache } from './cache.ts';

interface DirentLike {
  name: string;
  isFile(): boolean;
}

export interface LoadedScopeEntry {
  scope: string;
  fileHash: string;
  filePath: string;
  stamp: string;
  strictValid: boolean;
  minAt: number | null;
  recordIds: string[];
  summary: LedgerProjectFileSummary;
}

export interface ScopeFilePlan {
  targetScopes: string[];
  targetSet: Set<string>;
  scanScopes: string[];
  filesByScope: Map<string, Array<{ fileHash: string; filePath: string }>>;
  scopesByHash: Map<string, string[]>;
  sharedHashes: Set<string>;
}

function addRecordModelCount(
  models: Record<string, LedgerProjectModelCounts>,
  rec: UsageRecord,
): void {
  const key = rec.model;
  let m = models[key];
  if (!m) {
    m = { uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0, requests: 0 };
    models[key] = m;
  }
  m.uncached += rec.uncached ?? 0;
  m.cacheRead += rec.cacheRead ?? 0;
  m.cacheWrite += rec.cacheWrite ?? 0;
  m.output += rec.output ?? 0;
  m.requests += 1;
}

export function summarizeRecordsToFileSummary(
  fileHash: string,
  meta: { docId: string; source: string; projectName: string; note: string },
  records: readonly UsageRecord[],
  timeZone: string,
  zeroAtDate: string,
): LedgerProjectFileSummary {
  const dayBuckets = new Map<string, LedgerProjectDayBucket>();
  const unknownModels: Record<string, LedgerProjectModelCounts> = {};
  const unknown: LedgerProjectUnknownBucket = {
    uncached: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    requests: 0,
  };
  for (const rec of records) {
    if (rec.at === null) {
      unknown.uncached += rec.uncached ?? 0;
      unknown.cacheRead += rec.cacheRead ?? 0;
      unknown.cacheWrite += rec.cacheWrite ?? 0;
      unknown.output += rec.output ?? 0;
      unknown.requests += 1;
      addRecordModelCount(unknownModels, rec);
      continue;
    }
    const at = rec.at;
    const date = at === 0 ? zeroAtDate : dateTimeParts(at, timeZone).date;
    let bucket = dayBuckets.get(date);
    if (!bucket) {
      bucket = {
        date,
        uncached: 0,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
        requests: 0,
        maxAt: 0,
        models: {},
      };
      dayBuckets.set(date, bucket);
    }
    bucket.uncached += rec.uncached ?? 0;
    bucket.cacheRead += rec.cacheRead ?? 0;
    bucket.cacheWrite += rec.cacheWrite ?? 0;
    bucket.output += rec.output ?? 0;
    bucket.requests += 1;
    if (at > bucket.maxAt) bucket.maxAt = at;
    addRecordModelCount(bucket.models!, rec);
  }
  const days = Array.from(dayBuckets.values()).sort((a, b) =>
    a.date < b.date ? -1 : a.date > b.date ? 1 : 0,
  );
  if (unknown.requests > 0 && Object.keys(unknownModels).length > 0) {
    unknown.models = unknownModels;
  }
  return {
    fileHash,
    docId: meta.docId,
    source: meta.source,
    projectName: meta.projectName,
    note: meta.note,
    days,
    ...(unknown.requests > 0 ? { unknown } : {}),
  };
}

function summarizeLedgerDoc(
  scope: string,
  fileHash: string,
  doc: LedgerDocument,
  timeZone: string,
  zeroAtDate: string,
): {
  summary: LedgerProjectFileSummary;
  strictValid: boolean;
  minAt: number | null;
  recordIds: string[];
} {
  const seenRecords: UsageRecord[] = [];
  const seenIdx = new Map<string, number>();
  let minAt: number | null = null;
  let allRowsValid = true;

  for (const rec of doc.records) {
    if (!validRow(rec)) {
      allRowsValid = false;
      continue;
    }
    if (rec.at !== null && (minAt === null || rec.at < minAt)) {
      minAt = rec.at;
    }
    const prevIdx = seenIdx.get(rec.id);
    if (prevIdx !== undefined) {
      if (recordSum(rec) > recordSum(seenRecords[prevIdx])) {
        seenRecords[prevIdx] = rec;
      }
    } else {
      seenIdx.set(rec.id, seenRecords.length);
      seenRecords.push(rec);
    }
  }

  const summary = summarizeRecordsToFileSummary(
    fileHash,
    {
      docId: typeof doc.id === 'string' ? doc.id : '',
      source: typeof doc.metadata?.source === 'string' ? doc.metadata.source : '',
      projectName: typeof doc.metadata?.projectName === 'string' ? doc.metadata.projectName : '',
      note: typeof doc.metadata?.note === 'string' ? doc.metadata.note : '',
    },
    seenRecords,
    timeZone,
    zeroAtDate,
  );
  const strictValid = doc.schema === 1 && doc.account === scope && allRowsValid;
  return {
    summary,
    strictValid,
    minAt,
    recordIds: seenRecords.map((r) => r.id),
  };
}

async function readAndSummarizeLedgerFile(
  ledger: UsageLedger,
  scope: string,
  fileHash: string,
  filePath: string,
  st: FileStatLike,
  timeZone: string,
  zeroAtDate: string,
): Promise<{
  cacheable: boolean;
  enoent: boolean;
  strictValid: boolean;
  minAt: number | null;
  recordIds: string[];
  summary: LedgerProjectFileSummary | null;
}> {
  const emptyUnreadable = {
    cacheable: true,
    enoent: false,
    strictValid: false,
    minAt: null,
    recordIds: [] as string[],
    summary: null,
  };
  if (Number(st.size) > MAX_RECORD_FILE_BYTES) {
    return emptyUnreadable;
  }
  try {
    const text = await ledger.fs.readFile(filePath, 'utf8');
    if (text.length > MAX_RECORD_FILE_BYTES) {
      return emptyUnreadable;
    }
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return emptyUnreadable;
    }
    const doc = parsed as LedgerDocument;
    if (!Array.isArray(doc.records)) {
      return emptyUnreadable;
    }
    const res = summarizeLedgerDoc(scope, fileHash, doc, timeZone, zeroAtDate);
    return {
      cacheable: true,
      enoent: false,
      strictValid: res.strictValid,
      minAt: res.minAt,
      recordIds: res.recordIds,
      summary: res.summary,
    };
  } catch (err) {
    if (isErrno(err, 'ENOENT', 'ENOTDIR')) {
      return {
        cacheable: false,
        enoent: true,
        strictValid: false,
        minAt: null,
        recordIds: [],
        summary: null,
      };
    }
    if (err instanceof SyntaxError) {
      return emptyUnreadable;
    }
    return {
      cacheable: false,
      enoent: false,
      strictValid: false,
      minAt: null,
      recordIds: [],
      summary: null,
    };
  }
}

export function consumeDirtyRelPathsForScopes(
  ledger: UsageLedger,
  dirtySnapshot: readonly string[],
  scopes: readonly string[],
): void {
  if (dirtySnapshot.length === 0 || scopes.length === 0) return;
  const scopeSet = new Set(scopes);
  for (const rel of dirtySnapshot) {
    const slash = rel.indexOf('/');
    if (slash > 0 && scopeSet.has(rel.slice(0, slash))) {
      ledger.projectDirtyRelPaths.delete(rel);
    }
  }
}

export async function loadScopeFileEntriesJs(
  ledger: UsageLedger,
  cache: ProjectStatsCache,
  scope: string,
  timeZone: string,
  zeroAtDate: string,
  allFiles: ReadonlyArray<{ fileHash: string; filePath: string }>,
  dirtyRelSet: ReadonlySet<string>,
): Promise<{ entries: LoadedScopeEntry[]; hadTransientError: boolean }> {
  const scopeCache = getScopeTimeZoneCache(cache, scope, timeZone);
  const presentHashes = new Set<string>();
  for (const f of allFiles) presentHashes.add(f.fileHash);
  for (const oldHash of [...scopeCache.filesByHash.keys()]) {
    if (!presentHashes.has(oldHash)) {
      scopeCache.filesByHash.delete(oldHash);
      cache.collidingDocs.delete(`${scope}\0${oldHash}`);
    }
  }

  let hadTransientError = false;
  const loaded = await mapPool(allFiles, 16, async ({ fileHash, filePath }) => {
    let st: FileStatLike | null;
    try {
      st = await ledger._stat(filePath);
    } catch {
      hadTransientError = true;
      return null;
    }
    const stamp = formatStatStamp(st);
    if (!st || !stamp) {
      scopeCache.filesByHash.delete(fileHash);
      cache.collidingDocs.delete(`${scope}\0${fileHash}`);
      return null;
    }
    const isDirty = dirtyRelSet.has(`${scope}/${fileHash}.json`);
    const cached = scopeCache.filesByHash.get(fileHash);
    if (!isDirty && cached && cached.stamp === stamp) {
      return cached.summary
        ? {
            scope,
            fileHash,
            filePath,
            stamp,
            strictValid: cached.strictValid,
            minAt: cached.minAt,
            recordIds: cached.recordIds,
            summary: cached.summary,
          }
        : null;
    }
    const res = await readAndSummarizeLedgerFile(
      ledger,
      scope,
      fileHash,
      filePath,
      st,
      timeZone,
      zeroAtDate,
    );
    if (res.cacheable) {
      scopeCache.filesByHash.set(fileHash, {
        stamp,
        strictValid: res.strictValid,
        minAt: res.minAt,
        recordIds: res.recordIds,
        summary: res.summary,
      });
    } else {
      scopeCache.filesByHash.delete(fileHash);
      cache.collidingDocs.delete(`${scope}\0${fileHash}`);
      if (!res.enoent) hadTransientError = true;
    }
    return res.summary
      ? {
          scope,
          fileHash,
          filePath,
          stamp,
          strictValid: res.strictValid,
          minAt: res.minAt,
          recordIds: res.recordIds,
          summary: res.summary,
        }
      : null;
  });

  return {
    entries: loaded.filter((e): e is LoadedScopeEntry => e !== null),
    hadTransientError,
  };
}

async function listScopeLedgerFiles(
  ledger: UsageLedger,
  scope: string,
): Promise<Array<{ fileHash: string; filePath: string }>> {
  const scopeDir = join(ledger.directory, scope);
  try {
    const entries = (await ledger.fs.readdir(scopeDir, { withFileTypes: true })) as DirentLike[];
    const out: Array<{ fileHash: string; filePath: string }> = [];
    for (const ent of entries) {
      if (!ent?.name || !LEDGER_FILE_RE.test(ent.name)) continue;
      if (typeof ent.isFile === 'function' && !ent.isFile()) continue;
      out.push({
        fileHash: ent.name.slice(0, -5),
        filePath: join(scopeDir, ent.name),
      });
    }
    return out;
  } catch (err) {
    if (isErrno(err, 'ENOENT', 'ENOTDIR')) return [];
    throw err;
  }
}

export async function buildScopeFilePlan(
  ledger: UsageLedger,
  scope: string,
  ownerByHash: ReadonlyMap<string, string>,
): Promise<ScopeFilePlan> {
  const allScopes = await ledger.scopeDirectories();
  const targetScopes =
    scope === 'all'
      ? allScopes.length
        ? allScopes
        : ledger.scope && HASH_RE.test(ledger.scope)
          ? [ledger.scope]
          : []
      : [scope];
  const targetSet = new Set(targetScopes);
  const scanScopes =
    allScopes.length > 1 ? [...new Set([...allScopes, ...targetScopes])] : targetScopes;

  const listedEntries = await mapPool(scanScopes, 8, async (s) => ({
    scope: s,
    files: await listScopeLedgerFiles(ledger, s),
  }));
  const filesByScope = new Map<string, Array<{ fileHash: string; filePath: string }>>();
  const scopesByHash = new Map<string, string[]>();
  for (const { scope: s, files } of listedEntries) {
    filesByScope.set(s, files);
    for (const f of files) {
      let list = scopesByHash.get(f.fileHash);
      if (!list) {
        list = [];
        scopesByHash.set(f.fileHash, list);
      }
      list.push(s);
    }
  }

  const sharedHashes = new Set<string>();
  for (const [fileHash, scopesWithFile] of scopesByHash) {
    const explicitOwner = ownerByHash.get(fileHash);
    if (
      scopesWithFile.length > 1 ||
      (explicitOwner !== undefined && scopesWithFile.some((s) => s !== explicitOwner))
    ) {
      sharedHashes.add(fileHash);
    }
  }

  return { targetScopes, targetSet, scanScopes, filesByScope, scopesByHash, sharedHashes };
}
