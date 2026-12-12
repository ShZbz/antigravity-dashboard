// Task-scoped usage only. Request identities are hashed in memory and are never
// included in persisted task summaries; speed and context stay conversation-local.
import type {
  CacheMetrics,
  ModelUsageSummary,
  SubagentItem,
  TaskUsageState,
  TaskUsageSummary,
  TokenSummary,
} from '../../contracts/metrics.ts';
import { normalizeModelId } from '../context.ts';
import {
  extractRequestIdentity,
  type GeneratorMetadataLike,
  type TrajectoryStepLike,
} from '../identity.ts';
import {
  isSupportedCacheProvider,
  requestCacheMetrics,
  resolveChatModelName,
  safeModelUsage,
  tokenCount,
} from '../metrics/index.ts';
import {
  aggregateTaskModelUsage,
  richerModelRow,
  type TaskModelRecord,
} from './task-models.ts';
import {
  contributionTotal,
  normalizedTaskRecord,
  richerTaskRecord,
  type TaskUsageRecord,
} from './task-records.ts';
import { safeSubagentItem } from './task-validation.ts';

export { mergeTaskRecords, taskRecords, type TaskUsageRecord } from './task-records.ts';
export {
  taskModelRecords,
  mergeTaskModelRecords,
  aggregateTaskModelUsage,
  type TaskModelRecord,
} from './task-models.ts';
export { safeTaskUsage } from './task-validation.ts';

const tokenValues = [
  'inputTokens',
  'cachedTokens',
  'cacheWriteTokens',
  'uncachedTokens',
  'outputTokens',
  'totalTokens',
] as const;
const cacheValues = [
  'inputTokens',
  'cachedTokens',
  'cacheWriteTokens',
  'uncachedTokens',
  'outputTokens',
  'totalTokens',
] as const;

export interface AggregateTaskUsageOptions {
  subagents?: number;
  loadedSubagents?: number;
  state?: TaskUsageState | string;
  items?: unknown[];
  modelUsage?: ModelUsageSummary | null;
  rootModelRecords?: unknown;
  childModelRecordSets?: unknown;
  planModel?: string | null;
  activeModel?: string | null;
}

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));

const checkedAdd = (values: Array<number | null | undefined>): number | null => {
  if (!values.every(isCount)) return null;
  const sum = values.reduce<number>((n, value) => n + value, 0);
  return isCount(sum) ? sum : null;
};

const addCount = (current: number | null, value: number): number | null =>
  current === null ? null : tokenCount(current + value);

/**
 * Extracts both deduplicated `TaskUsageRecord[]` and `TaskModelRecord[]` in a single pass
 * over `trajectory.generatorMetadata`, computing each request SHA-256 identity hash once.
 */
export function extractTaskRecordsBundle(
  raw: unknown,
  conversationId: unknown,
): { usageRows: TaskUsageRecord[]; modelRows: TaskModelRecord[] } {
  const rawObj = isObject(raw) ? raw : null;
  const trajectory = rawObj && isObject(rawObj.trajectory) ? rawObj.trajectory : {};
  const steps: TrajectoryStepLike[] = Array.isArray(trajectory.steps)
    ? (trajectory.steps as TrajectoryStepLike[])
    : [];
  const generators: GeneratorMetadataLike[] = Array.isArray(trajectory.generatorMetadata)
    ? (trajectory.generatorMetadata as GeneratorMetadataLike[])
    : [];
  const usageMap = new Map<string, TaskUsageRecord>();
  const modelMap = new Map<string, TaskModelRecord>();

  for (let index = 0; index < generators.length; index++) {
    const g = generators[index];
    const chat = g?.chatModel;
    const rawUsage = chat?.usage;
    if (!rawUsage) continue;
    const u = isObject(rawUsage) ? rawUsage : {};
    const input = tokenCount(u.inputTokens);
    const cacheRead =
      u.cacheReadTokens === undefined && input !== null ? 0 : tokenCount(u.cacheReadTokens);
    const cacheWrite =
      u.cacheWriteTokens === undefined && input !== null ? 0 : tokenCount(u.cacheWriteTokens);
    const output = tokenCount(u.outputTokens);
    const id = extractRequestIdentity(g, {
      index,
      conversationId: conversationId as string | null | undefined,
      steps,
      fallback: 'conversation',
    }).hash;

    const usageRow: TaskUsageRecord = {
      id,
      apiProvider: isSupportedCacheProvider(u.apiProvider) ? (u.apiProvider as string) : '',
      inputTokens: input,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      outputTokens: output,
    };
    const prevUsage = usageMap.get(id);
    usageMap.set(id, prevUsage ? richerTaskRecord(prevUsage, usageRow) : usageRow);

    const modelName = resolveChatModelName(chat) || 'Unknown';
    const modelId = normalizeModelId(modelName) || 'unknown';
    const modelRow: TaskModelRecord = {
      id,
      modelId,
      modelName,
      uncachedTokens: input,
      cachedTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      outputTokens: output,
      thinkingTokens: tokenCount(u.thinkingOutputTokens) ?? 0,
    };
    const prevModel = modelMap.get(id);
    modelMap.set(id, prevModel ? richerModelRow(prevModel, modelRow) : modelRow);
  }

  return {
    usageRows: [...usageMap.values()],
    modelRows: [...modelMap.values()],
  };
}

function summarize(rows: TaskUsageRecord[]): { tokens: TokenSummary; cache: CacheMetrics } {
  const tokens: TokenSummary = {
    inputTokens: 0,
    cachedTokens: 0,
    cacheWriteTokens: 0,
    uncachedTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    measuredRequests: 0,
    inputRequests: 0,
    outputRequests: 0,
    missingInputRequests: 0,
    missingOutputRequests: 0,
    uncachedRequests: 0,
    cachedRequests: 0,
    cacheWriteRequests: 0,
    outputAvailable: false,
    complete: false,
  };
  const cache: CacheMetrics = {
    inputTokens: 0,
    cachedTokens: 0,
    cacheWriteTokens: 0,
    uncachedTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    measuredRequests: 0,
    missingRequests: 0,
    hitRate: null,
    complete: false,
  };

  let cacheMeasured = 0;
  let cacheMissing = 0;
  let tokensMeasured = 0;
  let tokensInputReq = 0;
  let tokensOutputReq = 0;
  let tokensMissingInput = 0;
  let tokensMissingOutput = 0;
  let tokensUncachedReq = 0;
  let tokensCachedReq = 0;
  let tokensCacheWriteReq = 0;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const cached = requestCacheMetrics(row);
    if (cached) {
      cache.inputTokens = addCount(cache.inputTokens, cached.inputTokens);
      cache.cachedTokens = addCount(cache.cachedTokens, cached.cachedTokens);
      cache.cacheWriteTokens = addCount(cache.cacheWriteTokens, cached.cacheWriteTokens);
      cache.uncachedTokens = addCount(cache.uncachedTokens, cached.uncachedTokens);
      cache.outputTokens = addCount(cache.outputTokens, row.outputTokens ?? 0);
      cacheMeasured++;
    } else {
      cacheMissing++;
    }

    const input = row.inputTokens;
    const read = row.cacheReadTokens;
    const write = row.cacheWriteTokens;
    const output = row.outputTokens;

    if (input !== null) {
      tokens.uncachedTokens = addCount(tokens.uncachedTokens, input);
      tokensUncachedReq++;
    }
    if (read !== null) {
      tokens.cachedTokens = addCount(tokens.cachedTokens, read);
      tokensCachedReq++;
    }
    if (write !== null) {
      tokens.cacheWriteTokens = addCount(tokens.cacheWriteTokens, write);
      tokensCacheWriteReq++;
    }
    if (input !== null && read !== null && write !== null && tokenCount(input + read + write) !== null) {
      tokensInputReq++;
    } else {
      tokensMissingInput++;
    }
    if (output !== null) {
      tokens.outputTokens = addCount(tokens.outputTokens, output);
      tokensOutputReq++;
    } else {
      tokensMissingOutput++;
    }
    if (input !== null || read !== null || write !== null || output !== null) {
      tokensMeasured++;
    }
  }

  cache.measuredRequests = cacheMeasured;
  cache.missingRequests = cacheMissing;
  tokens.measuredRequests = tokensMeasured;
  tokens.inputRequests = tokensInputReq;
  tokens.outputRequests = tokensOutputReq;
  tokens.missingInputRequests = tokensMissingInput;
  tokens.missingOutputRequests = tokensMissingOutput;
  tokens.uncachedRequests = tokensUncachedReq;
  tokens.cachedRequests = tokensCachedReq;
  tokens.cacheWriteRequests = tokensCacheWriteReq;

  // At task scope an arithmetic overflow must remain unavailable, not become a smaller total.
  tokens.inputTokens = checkedAdd([
    tokens.uncachedTokens,
    tokens.cachedTokens,
    tokens.cacheWriteTokens,
  ]);
  tokens.totalTokens = checkedAdd([tokens.inputTokens, tokens.outputTokens]);
  tokens.outputAvailable = isCount(tokens.outputTokens) && (tokens.outputRequests ?? 0) > 0;
  tokens.complete =
    tokens.missingInputRequests === 0 &&
    tokens.missingOutputRequests === 0 &&
    tokenValues.every((key) => isCount(tokens[key]));

  for (const key of cacheValues) {
    if (!isCount(cache[key])) cache[key] = null;
  }
  cache.inputTokens = checkedAdd([cache.uncachedTokens, cache.cachedTokens, cache.cacheWriteTokens]);
  cache.totalTokens = checkedAdd([cache.inputTokens, cache.outputTokens]);
  cache.hitRate =
    cache.inputTokens !== null && cache.inputTokens > 0 && isCount(cache.cachedTokens)
      ? cache.cachedTokens / cache.inputTokens
      : null;
  cache.complete = cache.missingRequests === 0 && cacheValues.every((key) => isCount(cache[key]));
  return { tokens, cache };
}

export function aggregateTaskUsage(
  rootRecords: unknown,
  childRecordSets: unknown = [],
  options: AggregateTaskUsageOptions = {},
): TaskUsageSummary {
  const rows = new Map<string, { row: TaskUsageRecord; own: boolean }>();
  const collect = (values: unknown, own: boolean): void => {
    for (const value of Array.isArray(values) ? values : []) {
      const row = normalizedTaskRecord(value);
      if (!row) continue;
      const old = rows.get(row.id);
      rows.set(row.id, {
        row: old ? richerTaskRecord(old.row, row) : row,
        own: own || old?.own === true,
      });
    }
  };
  collect(rootRecords, true);
  const children = Array.isArray(childRecordSets) ? childRecordSets : [];
  for (const child of children) collect(child, false);
  const all = [...rows.values()];
  const summary = summarize(all.map((value) => value.row));
  const subagents = isCount(options.subagents) ? options.subagents : children.length;
  const loadedSubagents = isCount(options.loadedSubagents)
    ? Math.min(options.loadedSubagents, subagents)
    : Math.min(children.length, subagents);
  let state: TaskUsageState = ['ready', 'partial', 'loading'].includes(options.state as string)
    ? (options.state as TaskUsageState)
    : options.state === undefined
      ? 'ready'
      : 'partial';
  if (state === 'ready' && (loadedSubagents !== subagents || !summary.tokens.complete)) {
    state = 'partial';
  }
  const complete = state === 'ready' && loadedSubagents === subagents && summary.tokens.complete;
  summary.tokens.complete = complete;
  summary.cache.complete = summary.cache.complete && state === 'ready' && loadedSubagents === subagents;

  const res: TaskUsageSummary = {
    ...summary,
    ownTokens: contributionTotal(all.filter((value) => value.own).map((value) => value.row)),
    subagentTokens: contributionTotal(all.filter((value) => !value.own).map((value) => value.row)),
    subagents,
    loadedSubagents,
    state,
    complete,
  };
  if (Array.isArray(options.items)) {
    const items = options.items
      .map(safeSubagentItem)
      .filter((item): item is SubagentItem => item !== null);
    if (items.length) res.items = items;
  }
  if (options.modelUsage) {
    const mu = safeModelUsage(options.modelUsage);
    if (mu) res.modelUsage = mu;
  } else if (Array.isArray(options.rootModelRecords) || Array.isArray(options.childModelRecordSets)) {
    res.modelUsage = aggregateTaskModelUsage(
      options.rootModelRecords || [],
      options.childModelRecordSets || [],
      {
        planModel: options.planModel || null,
        activeModel: options.activeModel || null,
      },
    );
  }
  return res;
}
