import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { ConversationSummary } from '../../contracts/metrics.ts';
import {
  isNativeAccelAvailable,
  readSqliteConversationMeta,
  readSqliteConversationSummaries,
  type SqliteConversationSummaryRow,
} from '../../platform/native-bridge.ts';
import { conversationId, resolveLocalAntigravityDir } from './local-conversations.ts';
import { normalizeMs, parseWorkspaceUris, readSummaryDbWithNodeSqlite } from './sqlite-summaries.ts';

export { resolveLocalAntigravityDir };

export interface LocalSummaryRecord {
  summary?: string;
  lastModifiedTime: string;
  status: string;
  stepCount?: number;
  workspaces?: Array<{ workspaceFolderAbsoluteUri: string }>;
  trajectoryMetadata?: {
    parentConversationId?: string;
    rootConversationId?: string;
    nestingDepth?: number;
    subagentRole?: string;
    subagentSpec?: {
      typeName?: string;
      role?: string;
      inherit?: boolean;
      model?: string;
      modelTier?: string;
    };
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface LocalSummariesResult {
  rawSummaries: Record<string, LocalSummaryRecord>;
  summaries: ConversationSummary[];
}

interface SummaryCacheEntry {
  stamp: string;
  result: LocalSummariesResult;
}

const summaryCache = new Map<string, SummaryCacheEntry>();

/**
 * Clears the module-level local SQLite conversation summary cache.
 */
export function clearLocalSummariesCache(): number {
  const count = summaryCache.size;
  summaryCache.clear();
  return count;
}

/**
 * Compute a lightweight stat signature across a SQLite `.db` file and its optional `-wal` companion.
 */
export async function statSqliteDbStamp(dbPath: string): Promise<string | null> {
  if (!dbPath) return null;
  let mainStat: { size: number; mtimeMs: number };
  try {
    const info = await stat(dbPath);
    if (!info.isFile()) return null;
    mainStat = { size: info.size, mtimeMs: info.mtimeMs };
  } catch {
    return null;
  }
  let walPart = '0:0';
  try {
    const wal = await stat(`${dbPath}-wal`);
    if (wal.isFile()) walPart = `${wal.size}:${Math.trunc(wal.mtimeMs)}`;
  } catch {
    // Missing WAL file is normal for checkpointed databases.
  }
  return `${mainStat.size}:${Math.trunc(mainStat.mtimeMs)}|${walPart}`;
}

function rowsToSummaries(rows: readonly SqliteConversationSummaryRow[]): LocalSummariesResult {
  const rawSummaries: Record<string, LocalSummaryRecord> = {};
  const list: Array<{ ts: number; item: ConversationSummary }> = [];
  for (const row of rows) {
    const id = typeof row.conversationId === 'string' ? row.conversationId.trim() : '';
    if (!id) continue;
    const ts = normalizeMs(row.lastModifiedTime);
    const modifiedAt = ts > 0 ? new Date(ts).toISOString() : '';
    const cleanTitle = (row.title || '').replace(/\s+/g, ' ').trim();
    const agentName = (row.agentName || '').replace(/\s+/g, ' ').trim();
    const displayTitle = cleanTitle || agentName || '未命名会话';
    const parentId = (row.parentConversationId || '').trim();
    const uris = parseWorkspaceUris(row.workspaceUris);
    const trajectoryMetadata: NonNullable<LocalSummaryRecord['trajectoryMetadata']> = {
      ...(parentId ? { parentConversationId: parentId } : {}),
      ...(agentName ? { subagentRole: agentName } : {}),
    };
    const raw: LocalSummaryRecord = {
      ...(cleanTitle ? { summary: cleanTitle } : {}),
      lastModifiedTime: modifiedAt,
      status: '',
      ...(uris.length ? { workspaces: uris.map((u) => ({ workspaceFolderAbsoluteUri: u })) } : {}),
      ...(Object.keys(trajectoryMetadata).length ? { trajectoryMetadata } : {}),
    };
    rawSummaries[id] = raw;
    list.push({
      ts,
      item: {
        id,
        title: displayTitle,
        modifiedAt,
        status: '',
        stepCount: 0,
      },
    });
  }
  list.sort((a, b) => b.ts - a.ts);
  return { rawSummaries, summaries: list.map((r) => r.item) };
}

async function fallbackScanConversationsDir(conversationsDir: string): Promise<LocalSummariesResult> {
  const rawSummaries: Record<string, LocalSummaryRecord> = {};
  const entries: Array<{ id: string; dbPath: string; ts: number }> = [];
  try {
    const names = await readdir(conversationsDir);
    for (const name of names) {
      if (!name.endsWith('.db')) continue;
      const id = name.slice(0, -3);
      if (!conversationId.test(id)) continue;
      const dbPath = join(conversationsDir, name);
      try {
        const main = await stat(dbPath);
        if (!main.isFile()) continue;
        let ts = main.mtimeMs;
        try {
          const wal = await stat(`${dbPath}-wal`);
          if (wal.isFile() && wal.mtimeMs > ts) ts = wal.mtimeMs;
        } catch {
          // No WAL file.
        }
        entries.push({ id, dbPath, ts });
      } catch {
        // Skip disappearing files.
      }
    }
  } catch {
    return { rawSummaries: {}, summaries: [] };
  }
  entries.sort((a, b) => b.ts - a.ts);
  const top = entries.slice(0, 64);
  const summaries: ConversationSummary[] = [];
  const canReadMeta = isNativeAccelAvailable();
  for (const item of top) {
    const modifiedAt = item.ts > 0 ? new Date(item.ts).toISOString() : '';
    const meta = canReadMeta ? readSqliteConversationMeta(item.dbPath, item.id) : null;
    const specRole =
      (typeof meta?.subagentSpec?.role === 'string' && meta.subagentSpec.role.trim()) ||
      (typeof meta?.subagentSpec?.typeName === 'string' && meta.subagentSpec.typeName.trim()) ||
      '';
    const trajectoryMetadata: NonNullable<LocalSummaryRecord['trajectoryMetadata']> = {
      ...(meta?.parentConversationId ? { parentConversationId: meta.parentConversationId } : {}),
      ...(meta?.rootConversationId ? { rootConversationId: meta.rootConversationId } : {}),
      ...(typeof meta?.nestingDepth === 'number' ? { nestingDepth: meta.nestingDepth } : {}),
      ...(meta?.subagentSpec ? { subagentSpec: meta.subagentSpec } : {}),
    };
    const raw: LocalSummaryRecord = {
      lastModifiedTime: modifiedAt,
      status: '',
      ...(typeof meta?.stepCount === 'number' ? { stepCount: meta.stepCount } : {}),
      ...(Object.keys(trajectoryMetadata).length ? { trajectoryMetadata } : {}),
    };
    rawSummaries[item.id] = raw;
    summaries.push({
      id: item.id,
      title: specRole || '未命名会话',
      modifiedAt,
      status: '',
      stepCount: typeof meta?.stepCount === 'number' ? meta.stepCount : 0,
    });
  }
  return { rawSummaries, summaries };
}

/**
 * Read local conversation summaries from `conversation_summaries.db` (falling back to scanning
 * `conversations/*.db`) without calling any `language_server` RPC.
 */
export async function readLocalConversationSummaries(
  rootDir: string,
  options: {
    conversationsDir?: string;
    force?: boolean;
    readSummaries?: ((dbPath: string) => SqliteConversationSummaryRow[] | null) | null;
  } = {},
): Promise<LocalSummariesResult> {
  const conversationsDir = options.conversationsDir || join(rootDir, 'conversations');
  const dbPath = join(rootDir, 'conversation_summaries.db');
  const stamp = await statSqliteDbStamp(dbPath);
  if (stamp) {
    const cached = !options.force && !options.readSummaries ? summaryCache.get(dbPath) : undefined;
    if (cached && cached.stamp === stamp) {
      return cached.result;
    }
    let rows = options.readSummaries
      ? options.readSummaries(dbPath)
      : readSqliteConversationSummaries(dbPath);
    if (rows === null && !options.readSummaries) {
      rows = readSummaryDbWithNodeSqlite(dbPath);
    }
    if (rows && rows.length > 0) {
      const result = rowsToSummaries(rows);
      if (!options.readSummaries) {
        if (summaryCache.size >= 8) summaryCache.clear();
        summaryCache.set(dbPath, { stamp, result });
      }
      return result;
    }
  }
  return fallbackScanConversationsDir(conversationsDir);
}
