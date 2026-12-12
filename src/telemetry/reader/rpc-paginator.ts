import { extractPlanModelFromSteps, settled, TOOL_STEP } from './remote-snapshot.ts';
import { estimateJsonBytes } from './size-estimate.ts';
import type {
  ProjectedStep,
  RawGeneratorMetadataLike,
  TrajectoryResult,
} from './types.ts';

export interface IncrementalOffsets {
  incremental: boolean;
  stepOffset: number;
  metadataOffset: number;
}

export function computeIncrementalOffsets(params: {
  old: TrajectoryResult | null;
  force: boolean;
  timelineModeMismatch: boolean;
  count: number | null;
  same: boolean;
  prevStatus?: string;
}): IncrementalOffsets {
  const { old, force, timelineModeMismatch, count, same, prevStatus } = params;
  const incremental = Boolean(
    old &&
      !force &&
      !timelineModeMismatch &&
      count !== null &&
      count >= old.trajectory.steps.length &&
      (count > old.trajectory.steps.length || !settled(prevStatus) || same),
  );
  let stepOffset = 0;
  let metadataOffset = 0;
  if (incremental && old) {
    const lastInput = old.trajectory.steps.findLastIndex((s) => /USER_INPUT/.test(String(s?.type || '')));
    stepOffset = lastInput < 0 ? 0 : lastInput + 1;
    const gs = old.trajectory.generatorMetadata;
    if (
      gs.length &&
      gs.every(
        (g) =>
          Array.isArray(g.stepIndices) &&
          g.stepIndices.length &&
          g.stepIndices.every((i) => typeof i === 'number' && Number.isInteger(i) && i >= 0),
      )
    ) {
      metadataOffset = Math.max(0, gs.length - 1);
      const associated = (gs.at(-1)?.stepIndices || []).filter(
        (i): i is number =>
          typeof i === 'number' &&
          Number.isInteger(i) &&
          i >= 0 &&
          i < old.trajectory.steps.length &&
          !/USER_INPUT/.test(String(old.trajectory.steps[i]?.type || '')),
      );
      stepOffset = associated.length ? Math.min(...associated) : old.trajectory.steps.length;
    }
    const pendingTool = old.trajectory.steps.findIndex(
      (s) =>
        s?.metadata &&
        (s.metadata.startedAt || s.metadata.createdAt) &&
        !s.metadata.completedAt &&
        (TOOL_STEP.test(String(s.type || '')) || Boolean(s.metadata.toolCall)),
    );
    if (pendingTool >= 0) stepOffset = Math.min(stepOffset, pendingTool);
    if (gs.some((g) => !Array.isArray(g.stepIndices) || !g.stepIndices.length)) metadataOffset = 0;
  }
  return { incremental, stepOffset, metadataOffset };
}

export interface PaginateTrajectoryRpcParams {
  id: string;
  count: number | null;
  old: TrajectoryResult | null;
  incremental: boolean;
  stepOffset: number;
  metadataOffset: number;
  budgetBytes: number;
  wantTimeline: boolean;
  now: () => number;
  assertCurrent: () => void;
  callStepRpc: (
    body: { cascadeId: string; stepOffset: number; trajectoryVerbosity: number },
    wantTimeline: boolean,
  ) => Promise<{ steps?: ProjectedStep[]; planModel?: unknown }>;
  callGeneratorRpc: (body: {
    cascadeId: string;
    generatorMetadataOffset: number;
    includeMessages: false;
  }) => Promise<{ generatorMetadata?: RawGeneratorMetadataLike[]; generatorMetadatas?: RawGeneratorMetadataLike[] }>;
}

export interface PaginatedTrajectoryPayload {
  steps: Array<ProjectedStep | undefined>;
  generators: RawGeneratorMetadataLike[];
  planModel: string | null;
  bytes: number;
}

export async function paginateTrajectoryRpc(
  params: PaginateTrajectoryRpcParams,
): Promise<PaginatedTrajectoryPayload> {
  const {
    id,
    count,
    old,
    incremental,
    stepOffset,
    metadataOffset,
    budgetBytes,
    wantTimeline,
    now,
    assertCurrent,
    callStepRpc,
    callGeneratorRpc,
  } = params;

  const steps: Array<ProjectedStep | undefined> =
    incremental && old ? old.trajectory.steps.slice(0, stepOffset) : [];
  const generators: RawGeneratorMetadataLike[] =
    incremental && old ? old.trajectory.generatorMetadata.slice(0, metadataOffset) : [];
  let planModel = incremental && old ? old.trajectory.planModel || null : null;
  let bytes =
    steps.length || generators.length
      ? 30 + estimateJsonBytes(steps) + estimateJsonBytes(generators)
      : 34;
  const deadline = now() + 30000;
  const append = <T>(target: T[], items: readonly T[]): void => {
    for (const item of items) {
      bytes += estimateJsonBytes(item) + 1;
      if (bytes > budgetBytes) throw new Error('会话统计数据超过内存预算');
      target.push(item);
    }
  };
  const check = (): void => {
    assertCurrent();
    if (now() > deadline) throw new Error('会话统计分页读取超时');
  };

  while (count === null || steps.length < count) {
    check();
    const page = await callStepRpc(
      { cascadeId: id, stepOffset: steps.length, trajectoryVerbosity: 3 },
      wantTimeline,
    );
    check();
    const items = page.steps || [];
    if (!Array.isArray(items)) throw new Error('会话统计分页格式无效');
    if (!items.length) {
      if (count === null) break;
      throw new Error('完整会话统计分页暂不可用');
    }
    const pagePlan =
      (typeof page.planModel === 'string' && page.planModel.trim()
        ? page.planModel.trim().slice(0, 256)
        : null) || extractPlanModelFromSteps(items);
    if (pagePlan) planModel = pagePlan;
    append(steps, items);
  }

  for (;;) {
    check();
    const page = await callGeneratorRpc({
      cascadeId: id,
      generatorMetadataOffset: generators.length,
      includeMessages: false,
    });
    check();
    const items = page.generatorMetadata || page.generatorMetadatas || [];
    if (!Array.isArray(items)) throw new Error('会话统计分页格式无效');
    if (!items.length) break;
    append(generators, items);
  }

  return { steps, generators, planModel, bytes };
}
