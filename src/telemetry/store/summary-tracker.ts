import type { ConversationSummary } from '../../contracts/metrics.ts';
import type { SessionDescriptorInput, SnapshotDiffOutput } from '../../platform/native-bridge.ts';
import { diffSessionSnapshotsWithFallback, parseSummaryMtimeMs } from '../snapshot-diff.ts';
import type { SessionEntry, SummarySnapshotState } from './types.ts';

export interface SummaryTrackerHost {
  summaryStates: Map<string, SummarySnapshotState>;
  dirtySessionIds: Set<string>;
  newlySettledSessionIds: Set<string>;
  runningSessionIds: Set<string>;
  lastSummaryDiff: SnapshotDiffOutput | null;
  sessions: Map<string, SessionEntry>;
  quotaDirtyAt: number;
  quotaSettledAt: number;
}

export function clearSummaryDiffState(host: SummaryTrackerHost): void {
  host.summaryStates.clear();
  host.dirtySessionIds.clear();
  host.newlySettledSessionIds.clear();
  host.runningSessionIds.clear();
  host.lastSummaryDiff = null;
}

export function applySummaryDiff(
  host: SummaryTrackerHost,
  summaries: readonly ConversationSummary[],
  now: number,
): SnapshotDiffOutput {
  const descriptors: SessionDescriptorInput[] = new Array(summaries.length);
  for (let i = 0; i < summaries.length; i++) {
    const item = summaries[i];
    const prev = host.summaryStates.get(item.id);
    descriptors[i] = {
      cascadeId: item.id,
      mtimeMs: parseSummaryMtimeMs(item.modifiedAt),
      sizeBytes: 0,
      stepCount:
        typeof item.stepCount === 'number' && Number.isFinite(item.stepCount)
          ? Math.trunc(item.stepCount)
          : 0,
      lastUserInputStepIndex:
        typeof item.lastUserInputStepIndex === 'number' &&
        Number.isFinite(item.lastUserInputStepIndex)
          ? Math.trunc(item.lastUserInputStepIndex)
          : -1,
      status: item.status || '',
      prevFingerprint: prev?.fingerprint ?? null,
      prevSettled: prev ? prev.settled : null,
    };
  }
  const diff = diffSessionSnapshotsWithFallback(descriptors);
  host.lastSummaryDiff = diff;
  host.dirtySessionIds = new Set(diff.dirtyIds);
  host.newlySettledSessionIds = new Set(diff.newlySettledIds);
  host.runningSessionIds = new Set(diff.runningIds);
  if (host.runningSessionIds.size > 0 || host.dirtySessionIds.size > 0) {
    host.quotaDirtyAt = now;
  }
  if (host.newlySettledSessionIds.size > 0) {
    host.quotaDirtyAt = now;
    host.quotaSettledAt = now;
  }
  const nextStates = new Map<string, SummarySnapshotState>();
  for (const item of diff.items) {
    const settled = item.statusKind === 'settled';
    nextStates.set(item.cascadeId, {
      fingerprint: item.fingerprint,
      settled,
      statusKind: item.statusKind,
    });
    const entry = host.sessions.get(item.cascadeId);
    if (entry) {
      entry.summaryFingerprint = item.fingerprint;
      entry.summaryStatusKind = item.statusKind;
      entry.summarySettled = settled;
    }
  }
  host.summaryStates = nextStates;
  return diff;
}
