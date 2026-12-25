import {
  isNativeAccelAvailable,
  readSqliteContextBreakdown,
  readSqliteConversationMeta,
  readSqliteTrajectoryWithBytes,
  type ReadSqliteTrajectoryWithBytesResult,
  type SqliteConversationMeta,
} from '../../platform/native-bridge.ts';
import type {
  RawGeneratorMetadataLike,
  TrajectoryResult,
  TrajectorySummaryLike,
} from './types.ts';

export interface SqliteTrajectoryReadResult {
  value: TrajectoryResult;
  estimatedBytes: number;
}

export interface ReadTrajectoryFromSqliteDeps {
  isNativeAvailable?: () => boolean;
  readTrajectoryWithBytes?: <T = unknown>(
    dbPath: string,
    conversationId: string,
    options?: { modelTimelineEnabled?: boolean; maxOutputBytes?: number },
  ) => ReadSqliteTrajectoryWithBytesResult<T> | null;
  readConversationMeta?: (dbPath: string, conversationId: string) => SqliteConversationMeta | null;
}

interface RawProjectedTrajectoryResult extends TrajectoryResult {
  maxStepIdx?: number;
  trajectory: TrajectoryResult['trajectory'] & {
    metadata?: Record<string, unknown>;
  };
}

export function normalizeSqliteStatus(rawStatus: unknown, summaryStatus?: unknown): string {
  if (typeof summaryStatus === 'string' && summaryStatus.trim()) return summaryStatus.trim();
  const s = typeof rawStatus === 'string' ? rawStatus.trim() : '';
  if (!s) return 'CASCADE_RUN_STATUS_IDLE';
  if (/^CASCADE_RUN_STATUS_/.test(s)) return s;
  if (/RUNNING|GENERATING|PENDING|WAITING|QUEUED/i.test(s)) return 'CASCADE_RUN_STATUS_RUNNING';
  return 'CASCADE_RUN_STATUS_IDLE';
}

export function readTrajectoryFromSqliteWithBytes(
  id: string,
  dbPath: string,
  resolvedSummary: TrajectorySummaryLike | null,
  wantTimeline: boolean,
  budgetBytes: number,
  allowPartialCount = false,
  deps?: ReadTrajectoryFromSqliteDeps,
): SqliteTrajectoryReadResult | null {
  const isAvailable = deps?.isNativeAvailable ?? isNativeAccelAvailable;
  if (!isAvailable()) return null;
  const readTraj = deps?.readTrajectoryWithBytes ?? readSqliteTrajectoryWithBytes;
  const readRes = readTraj<RawProjectedTrajectoryResult>(dbPath, id, {
    modelTimelineEnabled: wantTimeline,
    maxOutputBytes: budgetBytes,
  });
  if (!readRes) return null;
  const raw = readRes.value;
  if (
    !raw ||
    !raw.trajectory ||
    !Array.isArray(raw.trajectory.steps) ||
    !Array.isArray(raw.trajectory.generatorMetadata)
  ) {
    return null;
  }
  const count =
    resolvedSummary?.stepCount === undefined ? null : Number(resolvedSummary.stepCount);
  const numSteps = raw.trajectory.steps.length;
  const numGens = raw.trajectory.generatorMetadata.length;
  if (!allowPartialCount) {
    if (count !== null && Number.isSafeInteger(count) && count >= 0) {
      if (numSteps < count) return null;
      if (count > 0 && numSteps === 0 && numGens === 0) return null;
    } else if (numSteps === 0 && numGens === 0) {
      return null;
    }
  } else if (numSteps === 0 && numGens === 0) {
    return null;
  }
  const rawMeta = raw.trajectory.metadata;
  let meta: Record<string, unknown> | null;
  if (rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta)) {
    meta = {
      conversationId: id,
      stepCount: numSteps,
      ...(typeof raw.maxStepIdx === 'number' && Number.isSafeInteger(raw.maxStepIdx)
        ? { maxStepIdx: raw.maxStepIdx }
        : {}),
      ...rawMeta,
    };
  } else {
    const readMeta = deps?.readConversationMeta ?? readSqliteConversationMeta;
    meta = readMeta(dbPath, id) as Record<string, unknown> | null;
  }
  const status = normalizeSqliteStatus(raw.status, resolvedSummary?.status);
  const value = {
    ...raw,
    status,
    numTotalSteps: numSteps,
    numTotalGeneratorMetadata: numGens,
    ...(meta ? { trajectoryMetadata: meta } : {}),
  } as TrajectoryResult;
  return {
    value,
    estimatedBytes: readRes.bytes,
  };
}

export function readTrajectoryFromSqlite(
  id: string,
  dbPath: string,
  resolvedSummary: TrajectorySummaryLike | null,
  wantTimeline: boolean,
  budgetBytes: number,
  allowPartialCount = false,
  deps?: ReadTrajectoryFromSqliteDeps,
): TrajectoryResult | null {
  const res = readTrajectoryFromSqliteWithBytes(
    id,
    dbPath,
    resolvedSummary,
    wantTimeline,
    budgetBytes,
    allowPartialCount,
    deps,
  );
  return res ? res.value : null;
}

/**
 * Enriches the latest generator's `contextWindowMetadata` with a local SQLite context breakdown
 * when the RPC omitted `breakdown` and token counts align within tolerance.
 */
export function mergeSqliteContextBreakdown(
  dbPath: string | null,
  generators: readonly RawGeneratorMetadataLike[],
): void {
  if (!dbPath || !isNativeAccelAvailable() || generators.length === 0) return;
  let lastChat: RawGeneratorMetadataLike['chatModel'] | null = null;
  for (let i = generators.length - 1; i >= 0; i--) {
    if (generators[i]?.chatModel) {
      lastChat = generators[i]!.chatModel;
      break;
    }
  }
  const csm = lastChat?.chatStartMetadata;
  const cw =
    csm && typeof csm === 'object'
      ? (csm as Record<string, unknown>).contextWindowMetadata
      : null;
  if (!cw || typeof cw !== 'object' || Array.isArray(cw) || (cw as Record<string, unknown>).breakdown) {
    return;
  }
  const cwObj = cw as Record<string, unknown>;
  const side = readSqliteContextBreakdown(dbPath);
  if (!side?.breakdown || typeof side.breakdown !== 'object') return;
  const rpcUsed = Number(cwObj.estimatedTokensUsed);
  const sideUsed = Number(side.estimatedTokensUsed);
  const rpcMax = Number(cwObj.maxContextTokens);
  const sideMax = Number(side.maxContextTokens);
  const maxOk =
    !Number.isFinite(rpcMax) ||
    !Number.isFinite(sideMax) ||
    rpcMax <= 0 ||
    sideMax <= 0 ||
    rpcMax === sideMax;
  const usedClose =
    !Number.isFinite(rpcUsed) ||
    !Number.isFinite(sideUsed) ||
    rpcUsed <= 0 ||
    Math.abs(rpcUsed - sideUsed) <= Math.max(2048, rpcUsed * 0.08);
  if (maxOk && usedClose) {
    cwObj.breakdown = side.breakdown;
  }
}
