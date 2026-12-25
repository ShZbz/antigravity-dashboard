import { getAddon } from './loader.ts';
import type {
  SqliteContextBreakdownPayload,
  SqliteConversationMeta,
  SqliteConversationSummaryRow,
} from './types.ts';

/**
 * Extracts normalized `UsageRecord[]` directly from a local Antigravity `.db` SQLite file.
 * Returns `null` if the native addon is unavailable, disabled, or the file cannot be read.
 */
export function extractSqliteUsageRecords<T = unknown>(
  dbPath: string,
  conversationId: string,
): T[] | null {
  if (!dbPath || !conversationId) return null;
  const addon = getAddon();
  if (!addon) return null;
  try {
    const json = addon.extractSqliteUsageRecordsJson(dbPath, conversationId);
    if (typeof json !== 'string' || !json) return null;
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? (parsed as T[]) : null;
  } catch {
    return null;
  }
}

export interface ReadSqliteTrajectoryWithBytesResult<T = unknown> {
  value: T;
  bytes: number;
}

/**
 * Reads and projects a `TrajectoryResult` directly from a local Antigravity `.db` SQLite file,
 * returning both the parsed value and the UTF-8 byte length of the raw N-API JSON payload.
 * Returns `null` if the native addon is unavailable, disabled, or the file cannot be read.
 */
export function readSqliteTrajectoryWithBytes<T = unknown>(
  dbPath: string,
  conversationId: string,
  options?: { modelTimelineEnabled?: boolean; maxOutputBytes?: number },
): ReadSqliteTrajectoryWithBytesResult<T> | null {
  if (!dbPath || !conversationId) return null;
  const addon = getAddon();
  if (!addon) return null;
  let json: string | null;
  let parsed: unknown;
  try {
    json = addon.readSqliteTrajectoryJson(
      dbPath,
      conversationId,
      options?.modelTimelineEnabled === true,
      options?.maxOutputBytes,
    );
    if (typeof json !== 'string' || !json) return null;
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (
    parsed &&
    typeof parsed === 'object' &&
    !Array.isArray(parsed) &&
    (parsed as Record<string, unknown>).__budgetExceeded === true
  ) {
    throw new Error('会话统计数据超过内存预算');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return {
    value: parsed as T,
    bytes: Buffer.byteLength(json, 'utf8'),
  };
}

/**
 * Reads and projects a `TrajectoryResult` directly from a local Antigravity `.db` SQLite file.
 * Returns `null` if the native addon is unavailable, disabled, or the file cannot be read.
 */
export function readSqliteTrajectory<T = unknown>(
  dbPath: string,
  conversationId: string,
  options?: { modelTimelineEnabled?: boolean; maxOutputBytes?: number },
): T | null {
  const res = readSqliteTrajectoryWithBytes<T>(dbPath, conversationId, options);
  return res ? res.value : null;
}

/**
 * Reads lightweight conversation metadata (parent/root IDs, subagent role/spec, step count)
 * directly from a local Antigravity `.db` SQLite file.
 */
export function readSqliteConversationMeta(
  dbPath: string,
  conversationId: string,
): SqliteConversationMeta | null {
  if (!dbPath || !conversationId) return null;
  const addon = getAddon();
  if (!addon) return null;
  try {
    const json = addon.readSqliteConversationMetaJson(dbPath, conversationId);
    if (typeof json !== 'string' || !json) return null;
    const parsed: unknown = JSON.parse(json);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as SqliteConversationMeta)
      : null;
  } catch {
    return null;
  }
}

/**
 * Reads all conversation summary rows from `conversation_summaries.db` via the
 * native SQLite reader, returning `null` when unavailable or invalid.
 */
export function readSqliteConversationSummaries(
  dbPath: string,
): SqliteConversationSummaryRow[] | null {
  if (!dbPath) return null;
  const addon = getAddon();
  const fn = addon?.readSqliteConversationSummariesJson;
  if (typeof fn !== 'function') return null;
  try {
    const json = fn(dbPath);
    if (typeof json !== 'string' || !json) return null;
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? (parsed as SqliteConversationSummaryRow[]) : null;
  } catch {
    return null;
  }
}

/**
 * Reads the latest context window breakdown (overhead sections + conversation
 * breakdown) from a local Antigravity `.db` SQLite file (including live WAL).
 */
export function readSqliteContextBreakdown(
  dbPath: string,
): SqliteContextBreakdownPayload | null {
  if (!dbPath) return null;
  const addon = getAddon();
  const fn = addon?.readSqliteContextBreakdownJson;
  if (typeof fn !== 'function') return null;
  try {
    const json = fn(dbPath);
    if (typeof json !== 'string' || !json) return null;
    const parsed: unknown = JSON.parse(json);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as SqliteContextBreakdownPayload)
      : null;
  } catch {
    return null;
  }
}
