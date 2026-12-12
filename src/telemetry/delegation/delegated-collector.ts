import { setImmediate as yieldLoop } from 'node:timers/promises';
import type { TaskUsageState, TaskUsageSummary } from '../../contracts/metrics.ts';
import {
  isNativeAccelAvailable,
  readSqliteConversationMeta,
  readSqliteTrajectory,
} from '../../platform/native-bridge.ts';
import { trajectoryMetrics } from '../metrics/index.ts';
import { resolveClientConversationDbPath } from '../reader/local-conversations.ts';
import type {
  ChildTimelineSummary,
  DelegatedClientLike,
  DelegatedTaskState,
  DelegatedUsageOptions,
} from './delegated-types.ts';
import { delegatedHints, delegatedIds } from './delegation.ts';
import {
  cleanRole,
  extractChildTimeRange,
  findSummaryEntry,
  mergeTaskHint,
  resolveTaskHint,
} from './hints.ts';
import {
  extractTaskRecordsBundle,
  type TaskModelRecord,
  type TaskUsageRecord,
} from './task-usage.ts';

export function buildTimelineChildren(
  task: DelegatedTaskState,
  summaries: Record<string, unknown>,
): ChildTimelineSummary[] {
  return [...task.children]
    .map((cid): ChildTimelineSummary | null => {
      const tl = task.childTimelines?.get(cid);
      if (tl) return tl;
      const d = task.details?.get(cid);
      if (!d) return null;
      const s = findSummaryEntry(summaries, cid);
      const meta =
        s.trajectoryMetadata && typeof s.trajectoryMetadata === 'object'
          ? (s.trajectoryMetadata as Record<string, unknown>)
          : null;
      const spec =
        meta?.subagentSpec && typeof meta.subagentSpec === 'object'
          ? (meta.subagentSpec as Record<string, unknown>)
          : null;
      const hintRole = task.hints?.get(cid)?.role || null;
      const safeRole =
        cleanRole(spec?.role) ||
        cleanRole(meta?.subagentRole) ||
        cleanRole(d.role) ||
        cleanRole(hintRole) ||
        cleanRole(spec?.typeName) ||
        (typeof spec?.modelTier === 'string' && spec.modelTier
          ? `worker (${spec.modelTier})`
          : 'subagent');
      return {
        id: cid,
        role: safeRole,
        parentId: d.parentId,
        depth: d.depth,
        model: d.model,
        planModel: null,
        activeModel: d.model,
        requests: 0,
        totalTokens: d.totalTokens ?? 0,
        outputTokens: 0,
        tokens: null,
        tps: d.tps,
        status: d.status,
        steps: d.steps,
        startedAt: null,
        endedAt: null,
        durationMs: 0,
        modelUsage: null,
      };
    })
    .filter((item): item is ChildTimelineSummary => item !== null);
}

export interface CollectContext {
  client: DelegatedClientLike;
  now: () => number;
  modelTimelineEnabled: boolean;
  addChildren: (task: DelegatedTaskState, ids: string[]) => void;
  put: (task: DelegatedTaskState, id: string, rows: TaskUsageRecord[]) => boolean;
  putModels: (task: DelegatedTaskState, id: string, rows: TaskModelRecord[]) => boolean;
  buildResult: (task: DelegatedTaskState, state: TaskUsageState) => TaskUsageSummary;
  onSource: NonNullable<DelegatedUsageOptions['onSource']>;
  onUpdate: NonNullable<DelegatedUsageOptions['onUpdate']>;
}

export async function fetchChildTrajectory(
  ctx: CollectContext,
  id: string,
  summary: Record<string, unknown>,
  force: boolean,
  current: () => boolean,
): Promise<unknown> {
  const dbPath = resolveClientConversationDbPath(ctx.client, id, { delegateReader: true });
  const status = typeof summary.status === 'string' ? summary.status : '';
  const isRunning = /RUNNING|ACTIVE|GENERATING/i.test(status);
  const hasReader = typeof (ctx.client.reader as { read?: unknown } | null)?.read === 'function';

  const trySqlite = (allowPartial = false): Record<string, unknown> | null => {
    if (!dbPath || !isNativeAccelAvailable()) return null;
    const sqliteRaw = readSqliteTrajectory<Record<string, unknown>>(dbPath, id, {
      modelTimelineEnabled: ctx.modelTimelineEnabled,
    });
    const traj =
      sqliteRaw?.trajectory && typeof sqliteRaw.trajectory === 'object'
        ? (sqliteRaw.trajectory as { steps?: unknown[]; generatorMetadata?: unknown[] })
        : null;
    if (!sqliteRaw || !traj || !Array.isArray(traj.steps) || !Array.isArray(traj.generatorMetadata)) {
      return null;
    }
    const count = typeof summary.stepCount === 'number' ? summary.stepCount : null;
    if (!allowPartial && count !== null && traj.steps.length < count) {
      return null;
    }
    if (!traj.steps.length && !traj.generatorMetadata.length && (count === null || count > 0)) {
      return null;
    }
    const meta = readSqliteConversationMeta(dbPath, id);
    return {
      ...sqliteRaw,
      status: status || sqliteRaw.status || 'CASCADE_RUN_STATUS_IDLE',
      numTotalSteps: traj.steps.length,
      numTotalGeneratorMetadata: traj.generatorMetadata.length,
      ...(meta && !sqliteRaw.trajectoryMetadata ? { trajectoryMetadata: meta } : {}),
    };
  };

  if (!isRunning && !hasReader && dbPath && isNativeAccelAvailable()) {
    const fast = trySqlite(false);
    if (fast) return fast;
  }

  try {
    const raw = await ctx.client.trajectory(id, { summary, force, isCurrent: current });
    if (
      raw &&
      typeof raw === 'object' &&
      !(raw as Record<string, unknown>).trajectoryMetadata &&
      !summary.trajectoryMetadata &&
      dbPath &&
      isNativeAccelAvailable()
    ) {
      const meta = readSqliteConversationMeta(dbPath, id);
      if (meta) {
        return { ...(raw as Record<string, unknown>), trajectoryMetadata: meta };
      }
    }
    return raw;
  } catch (err) {
    if (!current()) throw err;
    const fallback = trySqlite(true);
    if (fallback) return fallback;
    throw err;
  }
}

export async function collectTaskChildren(
  ctx: CollectContext,
  task: DelegatedTaskState,
  force: boolean,
  current: () => boolean,
): Promise<void> {
  const deadline = ctx.now() + 30000;
  let failed = false;
  try {
    // Resume oldest/unread sources first after a bounded pass. Starting from
    // the same first child every time can starve late children in a large task.
    const queue = [...task.children].sort(
      (a, b) => (task.attempted.get(a) || 0) - (task.attempted.get(b) || 0),
    );
    const queued = new Set(queue);
    for (const id of queue) {
      if (!current()) return;
      if (ctx.now() > deadline) {
        failed = true;
        break;
      }
      const failure = task.failures.get(id);
      if (!force && failure && failure.retryAt > ctx.now()) {
        failed = true;
        continue;
      }
      task.attempted.set(id, ++task.order);
      try {
        const summaries = ctx.client.reader?.summaries || {};
        const summary = findSummaryEntry(summaries, id);
        const raw = await fetchChildTrajectory(ctx, id, summary, force, current);
        if (!current()) return;
        const rawObj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
        const traj =
          rawObj?.trajectory && typeof rawObj.trajectory === 'object'
            ? (rawObj.trajectory as Record<string, unknown>)
            : null;
        if (
          !traj ||
          !Array.isArray(traj.generatorMetadata) ||
          (!traj.generatorMetadata.length &&
            !(Array.isArray(traj.steps) && traj.steps.length) &&
            !Object.keys(summary).length)
        ) {
          throw Error('Delegated statistics unavailable');
        }
        const { role, parentId, depth, specRole, meta } = resolveTaskHint(task, id, summaries, raw);
        mergeTaskHint(task.hints, task.id, id, { role: specRole || role, parentId, depth });
        const childIds = delegatedIds(id, raw, summaries);
        ctx.addChildren(task, childIds);
        for (const [cid, h] of delegatedHints(id, raw, summaries, depth, childIds)) {
          mergeTaskHint(task.hints, task.id, cid, h);
        }
        for (const child of task.children) {
          if (!queued.has(child)) {
            queued.add(child);
            queue.push(child);
          }
        }
        const { usageRows, modelRows } = extractTaskRecordsBundle(raw, id);
        if (!ctx.put(task, id, usageRows)) {
          task.truncated = true;
          failed = true;
          break;
        }
        ctx.putModels(task, id, modelRows);
        const m = trajectoryMetrics(raw);
        const context = m.context
          ? {
              usedTokens: m.context.usedTokens,
              maxTokens: m.context.maxTokens,
              usedFraction: m.context.usedFraction,
            }
          : null;
        const rawStatus = typeof rawObj?.status === 'string' ? rawObj.status : null;
        const rawSteps = typeof rawObj?.numTotalSteps === 'number' ? rawObj.numTotalSteps : 0;
        task.details.set(id, {
          id,
          role,
          parentId,
          depth,
          model: m.model || null,
          tps: m.tps ?? null,
          latestTps: m.latestTps ?? null,
          latestRateStatus: m.latestRateStatus || 'missing',
          totalTokens: m.tokens?.totalTokens ?? null,
          context,
          status: m.status || rawStatus || 'CASCADE_RUN_STATUS_IDLE',
          steps: m.steps ?? rawSteps,
        });
        if (ctx.modelTimelineEnabled) {
          const span = extractChildTimeRange(raw);
          const spec =
            meta?.subagentSpec && typeof meta.subagentSpec === 'object'
              ? (meta.subagentSpec as Record<string, unknown>)
              : null;
          task.childTimelines?.set(id, {
            id,
            role:
              cleanRole(specRole) ||
              cleanRole(task.hints?.get(id)?.role) ||
              (typeof spec?.modelTier === 'string' && spec.modelTier
                ? `worker (${spec.modelTier})`
                : 'subagent'),
            parentId,
            depth,
            model: m.activeModel || m.model || null,
            planModel: m.planModel || null,
            activeModel: m.activeModel || null,
            requests: m.requests ?? 0,
            totalTokens: m.tokens?.totalTokens ?? 0,
            outputTokens: m.tokens?.outputTokens ?? 0,
            tokens: m.tokens
              ? {
                  inputTokens: m.tokens.inputTokens ?? 0,
                  outputTokens: m.tokens.outputTokens ?? 0,
                  thinkingTokens: m.counts?.thinkingOutput ?? 0,
                  cachedTokens: m.tokens.cachedTokens ?? 0,
                  totalTokens: m.tokens.totalTokens ?? 0,
                }
              : null,
            tps: m.tps ?? null,
            status: m.status || rawStatus || 'CASCADE_RUN_STATUS_IDLE',
            steps: m.steps ?? rawSteps,
            ...span,
            modelUsage: m.modelUsage || null,
          });
        }
        await ctx.onSource(task.scope, id, raw, { isCurrent: current, guardKey: task });
        if (!current()) return;
        task.failures.delete(id);
      } catch {
        if (!current()) return;
        failed = true;
        const failures = (failure?.failures || 0) + 1;
        task.failures.set(id, {
          failures,
          retryAt: ctx.now() + Math.min(300000, 5000 * 2 ** Math.min(failures - 1, 6)),
        });
      }
      await yieldLoop();
    }
    if (!current()) return;
    task.lastAt = ctx.now();
    task.result = ctx.buildResult(task, failed ? 'partial' : 'ready');
    await ctx.onUpdate(task.scope, task.id, task.result, [...task.children]);
  } catch {
    if (current()) {
      task.lastAt = ctx.now();
      task.result = ctx.buildResult(task, 'partial');
    }
  }
}
