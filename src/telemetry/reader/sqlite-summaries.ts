import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { SqliteConversationSummaryRow } from '../../platform/native-bridge.ts';

/**
 * Normalizes a numeric epoch millisecond timestamp or ISO-8601 date string to epoch ms (`0` if invalid).
 */
export function normalizeMs(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === 'string' && raw) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

/**
 * Parses `workspace_uris` column values encoded as an array, JSON array string,
 * or newline/comma-delimited list into trimmed non-empty URI strings.
 */
export function parseWorkspaceUris(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((v) => String(v || '').trim()).filter(Boolean);
  }
  if (typeof raw !== 'string') return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed.map((v) => String(v || '').trim()).filter(Boolean);
    } catch {
      // Fall through to delimiter splitting.
    }
  }
  return trimmed
    .split(/[\r\n,]+/)
    .map((v) => v.trim())
    .filter(Boolean);
}

/**
 * Pure-Node fallback reader for Antigravity's `conversation_summaries.db` using `node:sqlite`
 * when the native Rust bridge is unavailable or disabled.
 */
export function readSummaryDbWithNodeSqlite(dbPath: string): SqliteConversationSummaryRow[] | null {
  if (!dbPath || !existsSync(dbPath)) return null;
  try {
    const req = createRequire(import.meta.url);
    const mod = req('node:sqlite') as {
      DatabaseSync?: new (
        path: string,
        opts?: { readOnly?: boolean },
      ) => { prepare(sql: string): { all(): Array<Record<string, unknown>> }; close(): void };
    };
    const DatabaseSync = mod.DatabaseSync;
    if (typeof DatabaseSync !== 'function') return null;
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db
        .prepare(
          `SELECT conversation_id, COALESCE(title, '') AS title, COALESCE(preview, '') AS preview,
                  COALESCE(last_modified_time, 0) AS last_modified_time, COALESCE(workspace_uris, '') AS workspace_uris,
                  COALESCE(project_id, '') AS project_id, COALESCE(parent_conversation_id, '') AS parent_conversation_id,
                  COALESCE(source, '') AS source, COALESCE(agent_name, '') AS agent_name
           FROM conversation_summaries`,
        )
        .all();
      return rows.map((r) => {
        const vals = Object.values(r);
        return {
          conversationId: String(r.conversation_id ?? vals[0] ?? ''),
          title: String(r.title ?? vals[1] ?? ''),
          preview: String(r.preview ?? vals[2] ?? ''),
          lastModifiedTime: normalizeMs(r.last_modified_time ?? vals[3]),
          workspaceUris: String(r.workspace_uris ?? vals[4] ?? ''),
          projectId: String(r.project_id ?? vals[5] ?? ''),
          parentConversationId: String(r.parent_conversation_id ?? vals[6] ?? ''),
          source: String(r.source ?? vals[7] ?? ''),
          agentName: String(r.agent_name ?? vals[8] ?? ''),
        };
      });
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}
