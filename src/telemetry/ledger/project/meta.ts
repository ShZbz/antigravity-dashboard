import { existsSync } from 'node:fs';
import {
  readSqliteConversationSummaries,
  type SqliteConversationSummaryRow,
} from '../../../platform/native-bridge.ts';
import { formatStatStamp, statStamp } from '../../../shared/atomic-fs.ts';
import {
  normalizeMs,
  parseWorkspaceUris,
  readSummaryDbWithNodeSqlite,
} from '../../reader/sqlite-summaries.ts';
import { isErrno, sha256 } from '../helpers.ts';
import type { UsageLedger } from '../summary.ts';
import { MAX_RECORD_FILE_BYTES } from '../types.ts';
import type { ProjectStatsCache, SummaryMetaCacheEntry } from './cache.ts';
import { buildProjectResolver, cleanText, type SummaryMetaEntry } from './resolver.ts';

function hasNonEmptyMeta(e: SummaryMetaEntry): boolean {
  return Boolean(
    e.title ||
      e.preview ||
      e.workspaceUris.length > 0 ||
      e.projectId ||
      e.parentConversationId ||
      e.source ||
      e.agentName ||
      e.lastModifiedTime > 0,
  );
}

function normalizeMetaEntry(fallbackCid: string, raw: unknown): SummaryMetaEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const cid = cleanText(typeof obj.cid === 'string' ? obj.cid : '') || cleanText(fallbackCid);
  if (!cid) return null;
  const entry: SummaryMetaEntry = {
    cid,
    title: cleanText(typeof obj.title === 'string' ? obj.title : ''),
    preview: cleanText(typeof obj.preview === 'string' ? obj.preview : ''),
    lastModifiedTime: normalizeMs(obj.lastModifiedTime),
    workspaceUris: parseWorkspaceUris(obj.workspaceUris),
    projectId: cleanText(typeof obj.projectId === 'string' ? obj.projectId : ''),
    parentConversationId: cleanText(
      typeof obj.parentConversationId === 'string' ? obj.parentConversationId : '',
    ),
    source: cleanText(typeof obj.source === 'string' ? obj.source : ''),
    agentName: cleanText(typeof obj.agentName === 'string' ? obj.agentName : ''),
  };
  return hasNonEmptyMeta(entry) ? entry : null;
}

function parseRawSummaryEntry(cid: string, val: unknown): SummaryMetaEntry | null {
  const cleanedCid = cleanText(cid);
  if (!cleanedCid || !val || typeof val !== 'object') return null;
  const obj = val as Record<string, unknown>;
  const tMeta =
    obj.trajectoryMetadata && typeof obj.trajectoryMetadata === 'object'
      ? (obj.trajectoryMetadata as Record<string, unknown>)
      : null;
  const spec =
    tMeta?.subagentSpec && typeof tMeta.subagentSpec === 'object'
      ? (tMeta.subagentSpec as Record<string, unknown>)
      : null;
  const urisFromRaw = Array.isArray(obj.workspaces)
    ? obj.workspaces
        .map((w) =>
          w && typeof w === 'object'
            ? String((w as Record<string, unknown>).workspaceFolderAbsoluteUri || '').trim()
            : '',
        )
        .filter(Boolean)
    : [];
  return {
    cid: cleanedCid,
    title: cleanText(obj.summary as string),
    preview: '',
    lastModifiedTime: normalizeMs(obj.lastModifiedTime),
    workspaceUris: urisFromRaw,
    projectId: '',
    parentConversationId: cleanText(tMeta?.parentConversationId as string),
    source: '',
    agentName: cleanText(spec?.role as string),
  };
}

function mergeSummaryMetaEntry(
  existing: SummaryMetaEntry | undefined,
  incoming: SummaryMetaEntry,
  preferIncomingOnEqualMtime: boolean,
): SummaryMetaEntry {
  if (!existing) return incoming;
  const incomingIsNewer = incoming.lastModifiedTime > existing.lastModifiedTime;
  const incomingCanUpdate =
    incomingIsNewer ||
    (preferIncomingOnEqualMtime && incoming.lastModifiedTime >= existing.lastModifiedTime);
  const pickStr = (oldVal: string, newVal: string): string => {
    if (!newVal) return oldVal;
    if (!oldVal) return newVal;
    return incomingCanUpdate ? newVal : oldVal;
  };
  const pickUris = (oldUris: string[], newUris: string[]): string[] => {
    if (newUris.length === 0) return oldUris;
    if (oldUris.length === 0) return newUris;
    return incomingCanUpdate ? [...newUris] : [...oldUris];
  };
  return {
    cid: incoming.cid || existing.cid,
    title: pickStr(existing.title, incoming.title),
    preview: pickStr(existing.preview, incoming.preview),
    lastModifiedTime: Math.max(existing.lastModifiedTime, incoming.lastModifiedTime),
    workspaceUris: pickUris(existing.workspaceUris, incoming.workspaceUris),
    projectId: pickStr(existing.projectId, incoming.projectId),
    parentConversationId: pickStr(existing.parentConversationId, incoming.parentConversationId),
    source: pickStr(existing.source, incoming.source),
    agentName: pickStr(existing.agentName, incoming.agentName),
  };
}

function metaEntryEquals(a: SummaryMetaEntry, b: SummaryMetaEntry): boolean {
  if (
    a.cid !== b.cid ||
    a.title !== b.title ||
    a.preview !== b.preview ||
    a.lastModifiedTime !== b.lastModifiedTime ||
    a.projectId !== b.projectId ||
    a.parentConversationId !== b.parentConversationId ||
    a.source !== b.source ||
    a.agentName !== b.agentName ||
    a.workspaceUris.length !== b.workspaceUris.length
  ) {
    return false;
  }
  for (let i = 0; i < a.workspaceUris.length; i++) {
    if (a.workspaceUris[i] !== b.workspaceUris[i]) return false;
  }
  return true;
}

export async function statProjectMetaStamp(ledger: UsageLedger): Promise<string> {
  try {
    const st = await ledger._stat(ledger.projectMetaFile());
    return formatStatStamp(st) ?? 'ENOENT';
  } catch {
    return 'ERR';
  }
}

async function readPersistedProjectMeta(ledger: UsageLedger): Promise<{
  stamp: string;
  entries: Map<string, SummaryMetaEntry>;
}> {
  const file = ledger.projectMetaFile();
  const entries = new Map<string, SummaryMetaEntry>();
  let stamp = 'ENOENT';
  try {
    const st = await ledger._stat(file);
    stamp = formatStatStamp(st) ?? 'ENOENT';
    if (!st) return { stamp, entries };
    const text = await ledger.fs.readFile(file, 'utf8');
    if (text.length <= MAX_RECORD_FILE_BYTES) {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        const rawEntries =
          obj.schema === 1 && obj.entries && typeof obj.entries === 'object' && !Array.isArray(obj.entries)
            ? (obj.entries as Record<string, unknown>)
            : null;
        if (rawEntries) {
          for (const [key, val] of Object.entries(rawEntries)) {
            const norm = normalizeMetaEntry(key, val);
            if (norm) entries.set(norm.cid.toLowerCase(), norm);
          }
        }
      }
    }
  } catch (error) {
    if (isErrno(error, 'ENOENT', 'ENOTDIR')) return { stamp: 'ENOENT', entries };
    if (!(error instanceof SyntaxError)) {
      return { stamp: 'ERR', entries };
    }
  }
  return { stamp, entries };
}

async function mergeAndPersistProjectMeta(
  ledger: UsageLedger,
  liveEntries: ReadonlyMap<string, SummaryMetaEntry>,
): Promise<{ stamp: string; entries: Map<string, SummaryMetaEntry> }> {
  return await ledger.enqueueWrite(async () => {
    const disk = await readPersistedProjectMeta(ledger);
    const mergedMap = new Map(disk.entries);
    let changed = false;
    for (const [key, live] of liveEntries) {
      if (!hasNonEmptyMeta(live)) continue;
      const prev = mergedMap.get(key);
      const merged = mergeSummaryMetaEntry(prev, live, true);
      if (!prev || !metaEntryEquals(prev, merged)) {
        mergedMap.set(key, merged);
        changed = true;
      }
    }
    if (!changed) {
      return { stamp: disk.stamp, entries: mergedMap };
    }
    const sortedEntries: Record<string, SummaryMetaEntry> = {};
    for (const key of [...mergedMap.keys()].sort()) {
      sortedEntries[key] = mergedMap.get(key)!;
    }
    const file = ledger.projectMetaFile();
    await ledger._atomicWrite(
      ledger.directory,
      file,
      JSON.stringify({ schema: 1, entries: sortedEntries }),
    );
    const nextStamp = await statProjectMetaStamp(ledger);
    return { stamp: nextStamp, entries: mergedMap };
  });
}

/**
 * Persists non-empty conversation metadata from `store.rawSummaries` into
 * `project-meta-v1.json` without clobbering existing fields or writing when unchanged.
 */
export async function persistProjectMetaFromRawSummaries(
  ledger: UsageLedger,
  rawSummaries: Record<string, unknown> | null | undefined,
): Promise<void> {
  if (!rawSummaries || typeof rawSummaries !== 'object') return;
  const live = new Map<string, SummaryMetaEntry>();
  for (const [cid, val] of Object.entries(rawSummaries)) {
    const entry = parseRawSummaryEntry(cid, val);
    if (entry && hasNonEmptyMeta(entry)) {
      live.set(entry.cid.toLowerCase(), entry);
    }
  }
  if (live.size === 0) return;
  const disk = await readPersistedProjectMeta(ledger);
  let needsPersist = false;
  for (const [key, entry] of live) {
    const prev = disk.entries.get(key);
    const merged = mergeSummaryMetaEntry(prev, entry, true);
    if (!prev || !metaEntryEquals(prev, merged)) {
      needsPersist = true;
      break;
    }
  }
  if (needsPersist) {
    await mergeAndPersistProjectMeta(ledger, live);
  }
}

export async function loadSummaryMeta(
  ledger: UsageLedger,
  dbPath: string | null,
  rawSummaries: Record<string, unknown> | null | undefined,
  customReader?: ((dbPath: string) => SqliteConversationSummaryRow[] | null) | null,
): Promise<{ metaByCid: Map<string, SummaryMetaEntry>; projectMetaStamp: string }> {
  const liveByCid = new Map<string, SummaryMetaEntry>();
  let dbRows: SqliteConversationSummaryRow[] | null = null;
  if (dbPath && existsSync(dbPath)) {
    dbRows = customReader ? customReader(dbPath) : readSqliteConversationSummaries(dbPath);
    if (dbRows === null && !customReader) {
      dbRows = readSummaryDbWithNodeSqlite(dbPath);
    }
  }
  for (const row of dbRows || []) {
    const cid = cleanText(row.conversationId);
    if (!cid) continue;
    liveByCid.set(cid.toLowerCase(), {
      cid,
      title: cleanText(row.title),
      preview: cleanText(row.preview),
      lastModifiedTime: normalizeMs(row.lastModifiedTime),
      workspaceUris: parseWorkspaceUris(row.workspaceUris),
      projectId: cleanText(row.projectId),
      parentConversationId: cleanText(row.parentConversationId),
      source: cleanText(row.source),
      agentName: cleanText(row.agentName),
    });
  }
  if (rawSummaries && typeof rawSummaries === 'object') {
    for (const [cid, val] of Object.entries(rawSummaries)) {
      const rawEntry = parseRawSummaryEntry(cid, val);
      if (!rawEntry) continue;
      const key = rawEntry.cid.toLowerCase();
      liveByCid.set(key, mergeSummaryMetaEntry(liveByCid.get(key), rawEntry, false));
    }
  }

  const disk = await readPersistedProjectMeta(ledger);
  const persistableLive = new Map<string, SummaryMetaEntry>();
  let needsPersist = false;
  for (const [key, live] of liveByCid) {
    if (!hasNonEmptyMeta(live)) continue;
    persistableLive.set(key, live);
    const prev = disk.entries.get(key);
    const merged = mergeSummaryMetaEntry(prev, live, true);
    if (!prev || !metaEntryEquals(prev, merged)) {
      needsPersist = true;
    }
  }

  let persisted = disk;
  if (needsPersist) {
    try {
      persisted = await mergeAndPersistProjectMeta(ledger, persistableLive);
    } catch {
      // Keep query resilient even if metadata persistence fails.
      const fallbackEntries = new Map(disk.entries);
      for (const [key, live] of persistableLive) {
        fallbackEntries.set(key, mergeSummaryMetaEntry(fallbackEntries.get(key), live, true));
      }
      persisted = { stamp: 'ERR', entries: fallbackEntries };
    }
  }

  const metaByCid = new Map(persisted.entries);
  for (const [key, live] of liveByCid) {
    if (!metaByCid.has(key)) {
      metaByCid.set(key, live);
    }
  }
  return { metaByCid, projectMetaStamp: persisted.stamp };
}

export async function getSummaryMetaState(
  cache: ProjectStatsCache,
  ledger: UsageLedger,
  dbPath: string | null,
  rawSummaries: Record<string, unknown> | null | undefined,
  customReader?: ((dbPath: string) => SqliteConversationSummaryRow[] | null) | null,
): Promise<SummaryMetaCacheEntry> {
  const normalizedReader = customReader ?? null;
  let dbStamp = 'NONE';
  let walStamp = 'NONE';
  const [projectMetaStamp, dbStamps] = await Promise.all([
    statProjectMetaStamp(ledger),
    dbPath
      ? Promise.all([statStamp(dbPath), statStamp(`${dbPath}-wal`)])
      : Promise.resolve<[string | null | undefined, string | null | undefined]>(['NONE', 'NONE']),
  ]);
  if (dbPath) {
    const [dbRaw, walRaw] = dbStamps;
    dbStamp = dbRaw === undefined ? 'ERR' : dbRaw ?? 'ENOENT';
    walStamp = walRaw === undefined ? 'ERR' : walRaw ?? 'ENOENT';
  }
  const cached = cache.summaryMeta;
  if (
    cached &&
    dbStamp !== 'ERR' &&
    walStamp !== 'ERR' &&
    projectMetaStamp !== 'ERR' &&
    cached.dbPath === dbPath &&
    cached.dbStamp === dbStamp &&
    cached.walStamp === walStamp &&
    cached.projectMetaStamp === projectMetaStamp &&
    cached.rawSummariesRef === rawSummaries &&
    cached.customReader === normalizedReader
  ) {
    return cached;
  }

  const { metaByCid, projectMetaStamp: finalProjectMetaStamp } = await loadSummaryMeta(
    ledger,
    dbPath,
    rawSummaries,
    normalizedReader,
  );
  const cidByHash = new Map<string, string>();
  const hashesByCid = new Map<string, readonly [string, string]>();
  for (const meta of metaByCid.values()) {
    if (!meta.cid) continue;
    const lower = meta.cid.toLowerCase();
    const lowerHash = sha256(lower);
    const altHash = lower === meta.cid ? lowerHash : sha256(meta.cid);
    cidByHash.set(altHash, meta.cid);
    cidByHash.set(lowerHash, meta.cid);
    hashesByCid.set(lower, [lowerHash, altHash]);
  }
  const resolver = buildProjectResolver(metaByCid);
  const next: SummaryMetaCacheEntry = {
    dbPath,
    dbStamp,
    walStamp,
    projectMetaStamp: finalProjectMetaStamp,
    rawSummariesRef: rawSummaries,
    customReader: normalizedReader,
    metaByCid,
    cidByHash,
    hashesByCid,
    resolver,
  };
  if (dbStamp !== 'ERR' && walStamp !== 'ERR' && finalProjectMetaStamp !== 'ERR') {
    cache.summaryMeta = next;
  }
  return next;
}
