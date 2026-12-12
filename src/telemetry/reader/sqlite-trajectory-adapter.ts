import {
  isNativeAccelAvailable,
  readSqliteContextBreakdown,
  readSqliteConversationMeta,
  readSqliteTrajectory,
} from '../../platform/native-bridge.ts';
import type {
  RawGeneratorMetadataLike,
  TrajectoryResult,
  TrajectorySummaryLike,
} from './types.ts';

export function normalizeSqliteStatus(rawStatus: unknown, summaryStatus?: unknown): string {
  if (typeof summaryStatus === 'string' && summaryStatus.trim()) return summaryStatus.trim();
  const s = typeof rawStatus === 'string' ? rawStatus.trim() : '';
  if (!s) return 'CASCADE_RUN_STATUS_IDLE';
  if (/^CASCADE_RUN_STATUS_/.test(s)) return s;
  if (/RUNNING|GENERATING|PENDING|WAITING|QUEUED/i.test(s)) return 'CASCADE_RUN_STATUS_RUNNING';
  return 'CASCADE_RUN_STATUS_IDLE';
}

export function readTrajectoryFromSqlite(
  id: string,
  dbPath: string,
  resolvedSummary: TrajectorySummaryLike | null,
  wantTimeline: boolean,
  budgetBytes: number,
  allowPartialCount = false,
): TrajectoryResult | null {
  if (!isNativeAccelAvailable()) return null;
  const raw = readSqliteTrajectory<TrajectoryResult>(dbPath, id, {
    modelTimelineEnabled: wantTimeline,
    maxOutputBytes: budgetBytes,
  });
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
  const meta = readSqliteConversationMeta(dbPath, id);
  const status = normalizeSqliteStatus(raw.status, resolvedSummary?.status);
  return {
    ...raw,
    status,
    numTotalSteps: numSteps,
    numTotalGeneratorMetadata: numGens,
    ...(meta ? { trajectoryMetadata: meta } : {}),
  } as TrajectoryResult;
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
