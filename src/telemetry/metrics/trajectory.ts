import type { RateReason, SpeedMetrics, TokenSummary } from '../../contracts/metrics.ts';
import { contextMetrics, formatModelName } from '../context.ts';
import {
  extractRequestIdentity,
  type GeneratorMetadataLike,
  type TrajectoryStepLike,
} from '../identity.ts';
import { classifyRates, RATE_REASONS, RATE_VERSION, type RateSample } from '../rate-quality.ts';
import { accumulateGeneratorUsage, createTrajectoryAccumulator } from './accumulator.ts';
import {
  buildChatRateSample,
  chatTimingSignature,
  extractPlanModel,
  resolveChatModelName,
} from './chat.ts';
import { buildModelUsage } from './model-usage.ts';
import { seconds, tokenCount, unionSeconds } from './primitives.ts';

const parseMs = (value: unknown): number => (typeof value === 'string' ? Date.parse(value) : NaN);

const hasValidTimestamp = (value: unknown): value is string =>
  typeof value === 'string' && Number.isFinite(Date.parse(value));

const stepTimestamp = (step: TrajectoryStepLike | null | undefined): string | null => {
  const meta = step?.metadata;
  if (!meta) return null;
  for (const cand of [meta.createdAt, meta.startedAt, meta.completedAt]) {
    if (hasValidTimestamp(cand)) return cand;
  }
  return null;
};

function fallbackSampledAt(
  generator: GeneratorMetadataLike | undefined,
  steps: readonly TrajectoryStepLike[],
): string | null {
  const stepIndices = Array.isArray(generator?.stepIndices) ? generator.stepIndices : [];
  let fallback: string | null = null;
  for (const idx of stepIndices) {
    if (!Number.isInteger(idx) || (idx as number) < 0) continue;
    const step = steps[idx as number];
    const ts = stepTimestamp(step);
    if (!ts) continue;
    if (/PLANNER_RESPONSE/.test(String(step?.type || ''))) return ts;
    if (fallback === null) fallback = ts;
  }
  return fallback;
}

export function trajectoryMetrics(response: unknown): SpeedMetrics {
  const resp = response && typeof response === 'object' ? (response as Record<string, unknown>) : {};
  const trajectory =
    resp.trajectory && typeof resp.trajectory === 'object'
      ? (resp.trajectory as Record<string, unknown>)
      : {};
  const generators: GeneratorMetadataLike[] = Array.isArray(trajectory.generatorMetadata)
    ? (trajectory.generatorMetadata as GeneratorMetadataLike[])
    : [];
  const steps: TrajectoryStepLike[] = Array.isArray(trajectory.steps)
    ? (trajectory.steps as TrajectoryStepLike[])
    : [];

  const samples: RateSample[] = [];
  const ids = new Map<string, { signature: string; sample: RateSample }>();
  const acc = createTrajectoryAccumulator();

  for (const [index, generator] of generators.entries()) {
    const chat = generator?.chatModel;
    if (!chat?.usage) continue;
    const usage =
      chat.usage && typeof chat.usage === 'object' ? (chat.usage as Record<string, unknown>) : {};

    // IDE executionId identifies a planner run/turn, not an individual model
    // request: tool follow-ups share it while having distinct responseIds.
    // Never collapse those follow-ups, even when no request ID was returned.
    const id = extractRequestIdentity(generator, { index, fallback: 'index' }).key;
    const signature = chatTimingSignature(chat, usage);
    if (ids.has(id)) {
      const previous = ids.get(id)!;
      if (previous.signature !== signature && !previous.sample.reasons.includes('duplicate-scope')) {
        previous.sample.reasons.push('duplicate-scope');
      }
      continue;
    }

    const parsed = accumulateGeneratorUsage(acc, chat, usage);
    const sample = buildChatRateSample(generator, chat, usage, steps, parsed);
    samples.push(sample);
    ids.set(id, { signature, sample });
  }

  classifyRates(samples);
  const statusStr = typeof resp.status === 'string' ? resp.status : '';
  const isSettled = /IDLE|DONE|COMPLETED|CANCELLED|CANCELED|STOPPED|FAILED|ERROR/.test(statusStr);
  const isRunning = !isSettled && (/RUNNING/i.test(statusStr) || resp.running === true);
  let lastGenerator: GeneratorMetadataLike | undefined;
  for (let i = generators.length - 1; i >= 0; i--) {
    if (generators[i]?.chatModel) {
      lastGenerator = generators[i];
      break;
    }
  }
  const lastChat = lastGenerator?.chatModel;
  const inFlightDur = seconds(lastChat?.streamingDuration);
  const hasActiveGen =
    isRunning &&
    Boolean(lastChat) &&
    (inFlightDur === null || inFlightDur === 0) &&
    Boolean(
      lastChat?.chatStartMetadata?.createdAt ||
        lastChat?.timeToFirstToken !== undefined ||
        lastChat?.usage,
    );
  const hasActiveInSamples = Boolean(hasActiveGen && lastChat?.usage);

  const timingReasons = {} as Record<RateReason, number>;
  for (let i = 0; i < RATE_REASONS.length; i++) {
    timingReasons[RATE_REASONS[i]] = 0;
  }

  let acceptedCount = 0;
  let streamingSeconds = 0;
  let sampledTokens = 0;
  let missingTiming = 0;
  let excludedTiming = 0;
  let rateWarnings = 0;
  let allAcceptedResponse = true;
  let allSamplesResponse = true;
  const lastSampleIdx = samples.length - 1;

  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i];
    if (sample.basis !== 'response') allSamplesResponse = false;
    if (sample.status === 'ok') {
      acceptedCount++;
      streamingSeconds += sample.duration ?? 0;
      sampledTokens += sample.responseTokens ?? 0;
      if (sample.basis !== 'response') allAcceptedResponse = false;
      if ((sample.duration !== null && sample.duration < 1) || sample.outlier) {
        rateWarnings++;
      }
    } else if (sample.status === 'unreliable') {
      excludedTiming++;
    } else if (
      sample.status === 'missing' &&
      ((sample.responseTokens ?? 0) > 0 || (sample.rawOutput ?? 0) > 0) &&
      (!hasActiveInSamples || i !== lastSampleIdx)
    ) {
      missingTiming++;
    }
    const reasons = sample.reasons;
    for (let j = 0; j < reasons.length; j++) {
      const reason = reasons[j];
      if (Object.prototype.hasOwnProperty.call(timingReasons, reason) && reasons.indexOf(reason) === j) {
        timingReasons[reason]++;
      }
    }
  }

  const toolIntervals: Array<[number, number]> = [];
  let rounds = 0;
  let lastStepModel: string | null = null;
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const typeStr = String(s?.type || '');
    if (/USER_INPUT/.test(typeStr)) rounds++;
    const gm = s?.metadata?.generatorModel;
    if (typeof gm === 'string' && gm.trim()) lastStepModel = gm;
    if (
      /SEARCH_WEB|BROWSE|RUN_COMMAND|COMMAND|READ|WRITE|EDIT|CODE_ACTION|TOOL|MCP|LIST|GREP|VIEW|FIND|TERMINAL/i.test(
        typeStr,
      ) ||
      Boolean(s?.metadata?.toolCall)
    ) {
      toolIntervals.push([
        parseMs(s.metadata?.startedAt || s.metadata?.createdAt),
        parseMs(s.metadata?.completedAt),
      ]);
    }
  }
  const toolSeconds = unionSeconds(toolIntervals);

  const poolEnd = isRunning && hasActiveInSamples && samples.length > 0 ? samples.length - 1 : samples.length;
  let latestOk: RateSample | null = null;
  let latestFallback: RateSample | null = null;
  for (let i = poolEnd - 1; i >= 0; i--) {
    const s = samples[i];
    if (isRunning && latestOk === null && s.status === 'ok') {
      latestOk = s;
      break;
    }
    if (
      latestFallback === null &&
      (s.reasons.length ||
        (s.duration ?? 0) > 0 ||
        (s.rawOutput ?? 0) > 0 ||
        (s.responseTokens ?? 0) > 0)
    ) {
      latestFallback = s;
      if (!isRunning) break;
    }
  }
  const latest = latestOk || latestFallback || (poolEnd > 0 ? samples[poolEnd - 1] : null);

  const { tokens, cache, counts, modelBuckets } = acc;
  const inputParts = [tokens.uncachedTokens, tokens.cachedTokens, tokens.cacheWriteTokens];
  tokens.inputTokens = tokenCount(inputParts.reduce<number>((sum, value) => sum + (value ?? 0), 0));
  const totalTokens = tokenCount((tokens.inputTokens ?? 0) + (tokens.outputTokens ?? 0));
  const tokenSummary: TokenSummary = {
    ...tokens,
    totalTokens,
    complete:
      tokens.missingInputRequests === 0 &&
      tokens.missingOutputRequests === 0 &&
      inputParts.every((value) => value !== null) &&
      tokens.outputTokens !== null &&
      totalTokens !== null,
  };

  const planModel = extractPlanModel(response);
  const activeModel =
    resolveChatModelName(lastChat) ||
    (latest?.model ? formatModelName(latest.model) : null) ||
    (lastStepModel ? formatModelName(lastStepModel) : null);
  const modelUsage = buildModelUsage(modelBuckets.values(), { planModel, activeModel });

  const cacheTotalTokens =
    cache.inputTokens !== null && cache.outputTokens !== null
      ? tokenCount(cache.inputTokens + cache.outputTokens)
      : null;
  const cacheComplete =
    cache.missingRequests === 0 &&
    cache.inputTokens !== null &&
    cache.cachedTokens !== null &&
    cache.cacheWriteTokens !== null &&
    cache.uncachedTokens !== null &&
    cache.outputTokens !== null &&
    cacheTotalTokens !== null;
  const chatCreatedAt = lastChat?.chatStartMetadata?.createdAt;
  const contextSampledAt = hasValidTimestamp(chatCreatedAt)
    ? chatCreatedAt
    : fallbackSampledAt(lastGenerator, steps);

  return {
    source: 'Antigravity request metadata',
    status: statusStr || null,
    conversationId:
      typeof trajectory.cascadeId === 'string' && trajectory.cascadeId ? trajectory.cascadeId : null,
    planModel,
    activeModel,
    modelUsage,
    steps: Number(resp.numTotalSteps ?? steps.length),
    rounds,
    requests: ids.size,
    measuredRequests: acceptedCount,
    missingTiming,
    excludedTiming,
    rateWarnings,
    timingReasons,
    rateVersion: RATE_VERSION,
    counts,
    tokens: tokenSummary,
    cache: {
      ...cache,
      totalTokens: cacheTotalTokens,
      hitRate:
        cache.inputTokens !== null && cache.inputTokens > 0 && cache.cachedTokens !== null
          ? cache.cachedTokens / cache.inputTokens
          : null,
      complete: cacheComplete,
    },
    tps: streamingSeconds > 0 ? sampledTokens / streamingSeconds : null,
    latestTps: latest?.status === 'ok' ? latest.tps : null,
    latestRateStatus: latest?.status ?? 'missing',
    rateBasis:
      (acceptedCount > 0 ? allAcceptedResponse : samples.length > 0 && allSamplesResponse)
        ? 'response'
        : 'all-output',
    streamingSeconds,
    modelSeconds: acc.modelSeconds,
    toolSeconds,
    ttftSeconds: acc.ttftSamples ? acc.ttftSeconds / acc.ttftSamples : null,
    latestShortSample: Boolean(
      latest?.status === 'ok' && latest.duration !== null && latest.duration < 1,
    ),
    model: latest?.model || null,
    context: contextMetrics(
      lastChat?.chatStartMetadata?.contextWindowMetadata ||
        resp.contextWindowUsage ||
        trajectory.contextWindowUsage,
      {
        model:
          lastChat?.modelDisplayName || lastChat?.responseModel || String(lastChat?.model || '') || null,
        sampledAt: contextSampledAt,
      },
    ),
    complete: Number(resp.numTotalGeneratorMetadata ?? generators.length) === generators.length,
  };
}
