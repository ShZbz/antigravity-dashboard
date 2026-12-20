import {
  DEFAULT_COST_CURRENCY,
  DEFAULT_COST_EXCHANGE_RATE,
  resolveCostCurrency,
  resolveCostExchangeRate,
  resolveCustomModelPrices,
  resolveInlineCardVisibility,
  type CostPreferences,
  type InlineCardVisibility,
  type ModelUsageBucket,
  type PreferencesSnapshot,
  type TokenSummary,
  type UsageTotalsModelCounts,
} from '../../contracts/index.ts';
import { setAttr, setStyle, setText } from '../../shared/dom.ts';
import { compact } from '../../shared/format.ts';
import {
  calculateModelsMapCost,
  formatCurrency,
  type PricingTokenCounts,
} from '../../shared/pricing.ts';
import {
  buildSessionCardViewModel,
  computePercentSplit,
  computeTwoPartSplit,
  formatCompactTokens,
  formatExactTokens,
} from '../shared/session-view-model.ts';
import { toggleHidden } from './cards.ts';
import type { ComposerMatch, WidgetLanguage, WidgetMetricsSnapshot, WidgetSurface } from './types.ts';

const FORBIDDEN_MODEL_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface FormattedEstimatedCost {
  text: string;
  title: string;
}

export function createDefaultCostPreferences(): CostPreferences {
  return {
    costCurrency: DEFAULT_COST_CURRENCY,
    costExchangeRate: DEFAULT_COST_EXCHANGE_RATE,
    customModelPrices: {},
  };
}

export function resolveEffectiveCostPreferences(
  preferred?: CostPreferences | null,
  fallbackPrefs?: PreferencesSnapshot | null,
): CostPreferences {
  if (preferred) return preferred;
  if (fallbackPrefs && typeof fallbackPrefs === 'object' && !('error' in fallbackPrefs)) {
    return {
      costCurrency: resolveCostCurrency(fallbackPrefs.costCurrency, DEFAULT_COST_CURRENCY),
      costExchangeRate: resolveCostExchangeRate(fallbackPrefs.costExchangeRate, DEFAULT_COST_EXCHANGE_RATE),
      customModelPrices: resolveCustomModelPrices(fallbackPrefs.customModelPrices),
    };
  }
  return createDefaultCostPreferences();
}

export function customModelPricesSignature(
  prices: CostPreferences['customModelPrices'] | null | undefined,
): string {
  if (!prices) return '';
  const keys = Object.keys(prices).sort();
  if (!keys.length) return '';
  let out = '';
  for (const k of keys) {
    const r = prices[k];
    if (!r) continue;
    if (out) out += '|';
    out += `${k}:${r.input},${r.cacheRead},${r.cacheWrite},${r.output}`;
  }
  return out;
}

function safeNonNeg(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function isKnownTokenInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function hasAnyModelBucketTokens(map: Record<string, PricingTokenCounts>): boolean {
  for (const counts of Object.values(map)) {
    if (!counts) continue;
    const sum =
      safeNonNeg(counts.uncached) +
      safeNonNeg(counts.cacheRead) +
      safeNonNeg(counts.cacheWrite) +
      safeNonNeg(counts.output) +
      safeNonNeg(counts.total);
    if (sum > 0) return true;
  }
  return false;
}

export function modelUsageBucketsToMap(
  buckets: readonly ModelUsageBucket[] | null | undefined,
): Record<string, UsageTotalsModelCounts> {
  const out: Record<string, UsageTotalsModelCounts> = {};
  if (!Array.isArray(buckets) || !buckets.length) return out;
  for (const bucket of buckets) {
    if (!bucket) continue;
    const rawKey = String(bucket.name || bucket.id || '').trim();
    if (!rawKey || FORBIDDEN_MODEL_KEYS.has(rawKey)) continue;
    const uncached = safeNonNeg(bucket.uncachedTokens);
    const cacheRead = safeNonNeg(bucket.cachedTokens);
    const cacheWrite = safeNonNeg(bucket.cacheWriteTokens);
    const output = safeNonNeg(bucket.outputTokens);
    const total = safeNonNeg(bucket.totalTokens) || uncached + cacheRead + cacheWrite + output;
    if (uncached + cacheRead + cacheWrite + output + total === 0) continue;
    const prev = out[rawKey];
    if (prev) {
      prev.uncached += uncached;
      prev.cacheRead += cacheRead;
      prev.cacheWrite += cacheWrite;
      prev.output += output;
      prev.total += total;
    } else {
      out[rawKey] = { uncached, cacheRead, cacheWrite, output, total };
    }
  }
  return out;
}

function formatApproxMoney(usd: number, costPrefs: CostPreferences): string {
  const formatted = formatCurrency(usd, costPrefs.costCurrency, costPrefs.costExchangeRate, {
    approx: false,
  });
  if (formatted === '—' || formatted.startsWith('<')) return formatted;
  return `~${formatted}`;
}

function hasAnyPricedComponentTokens(map: Record<string, PricingTokenCounts>): boolean {
  for (const counts of Object.values(map)) {
    if (!counts) continue;
    const sum =
      safeNonNeg(counts.uncached) +
      safeNonNeg(counts.cacheRead) +
      safeNonNeg(counts.cacheWrite) +
      safeNonNeg(counts.output);
    if (sum > 0) return true;
  }
  return false;
}

export function formatEstimatedCostFromMap(
  modelsMap: Record<string, PricingTokenCounts> | undefined | null,
  totalTokens: number | null | undefined,
  costPrefs: CostPreferences,
  opts?: { allowZero?: boolean },
): FormattedEstimatedCost {
  if (!modelsMap || typeof modelsMap !== 'object') {
    return { text: '—', title: '' };
  }
  const hasEntries = hasAnyModelBucketTokens(modelsMap);
  if (!hasEntries) {
    if (opts?.allowZero && totalTokens === 0) {
      return { text: formatApproxMoney(0, costPrefs), title: '' };
    }
    return { text: '—', title: '' };
  }
  if (!hasAnyPricedComponentTokens(modelsMap)) {
    return { text: '—', title: '' };
  }

  const calc = calculateModelsMapCost(modelsMap, costPrefs.customModelPrices);
  if (!calc.complete && calc.costUsd <= 0) {
    return {
      text: '—',
      title: calc.unpricedModels.length > 0 ? calc.unpricedModels.join(', ') : '',
    };
  }
  const text = formatApproxMoney(calc.costUsd, costPrefs);
  const title = !calc.complete && calc.unpricedModels.length > 0 ? calc.unpricedModels.join(', ') : '';
  return { text, title };
}

function resolveSpeedTokens(
  speed: WidgetMetricsSnapshot['speed'],
): Partial<TokenSummary> | undefined {
  return (speed?.tokens || (speed?.cache as unknown as Partial<TokenSummary>)) as
    | Partial<TokenSummary>
    | undefined;
}

function buildMainSessionModelsMap(
  speed: WidgetMetricsSnapshot['speed'],
): Record<string, UsageTotalsModelCounts> | null {
  if (!speed) return null;
  const buckets = speed.modelUsage?.models;
  if (Array.isArray(buckets) && buckets.length > 0) {
    const map = modelUsageBucketsToMap(buckets);
    if (Object.keys(map).length > 0) return map;
  }
  const fallbackModel = String(
    speed.activeModel || speed.modelUsage?.activeModel || speed.model || '',
  ).trim();
  const tokens = resolveSpeedTokens(speed);
  if (!fallbackModel || FORBIDDEN_MODEL_KEYS.has(fallbackModel) || !tokens) return null;
  const uncached = safeNonNeg(tokens.uncachedTokens);
  const cacheRead = safeNonNeg(tokens.cachedTokens);
  const cacheWrite = safeNonNeg(tokens.cacheWriteTokens);
  const output = safeNonNeg(tokens.outputTokens);
  const total = safeNonNeg(tokens.totalTokens) || uncached + cacheRead + cacheWrite + output;
  if (uncached + cacheRead + cacheWrite + output + total === 0) return null;
  return {
    [fallbackModel]: { uncached, cacheRead, cacheWrite, output, total },
  };
}

function setSegment(el: HTMLElement | null, exactPct: number, nonZero: boolean): void {
  if (!el) return;
  setAttr(el, 'data-nonzero', nonZero ? 'true' : 'false');
  setStyle(el, 'width', nonZero ? `${exactPct}%` : '0%');
}

function setTextAndTitle(el: HTMLElement | null, text: string, title: string): void {
  setText(el, text);
  setAttr(el, 'title', title || null);
}

export function renderSpeedContextCacheCards(params: {
  root: ShadowRoot;
  data: WidgetMetricsSnapshot;
  composer: ComposerMatch | null;
  lastConversation: string | null;
  surface: WidgetSurface | undefined;
  language: WidgetLanguage;
  cardVisibility?: InlineCardVisibility;
  costPreferences?: CostPreferences;
}): { visibleCount: number } {
  const { root, data, composer, lastConversation, surface, language } = params;
  const cardVisibility = params.cardVisibility ?? resolveInlineCardVisibility(null);
  const costPrefs = resolveEffectiveCostPreferences(params.costPreferences, data.preferences);
  const $ = (id: string) => root.getElementById(id);
  const t = language.t;
  const speed = data.speed;

  const showSpeed = cardVisibility.inlineShowSpeed && (Boolean(lastConversation) || Boolean(surface?.showEmpty));
  const hasUsageSummary = Boolean(data.usage ?? data.usageTotals);
  const showCache =
    cardVisibility.inlineShowCache &&
    (Boolean(lastConversation) || Boolean(surface?.showEmpty) || hasUsageSummary);
  const showContext = cardVisibility.inlineShowContext;

  toggleHidden(root.querySelector<HTMLElement>('[data-card="speed"]'), !showSpeed);
  toggleHidden(root.querySelector<HTMLElement>('[data-card="cache"]'), !showCache);
  toggleHidden(root.querySelector<HTMLElement>('[data-card="context"]'), !showContext);
  const visibleCount = Number(showSpeed) + Number(showCache) + Number(showContext);

  const context = speed?.context;
  const hasCapacity = typeof context?.usedFraction === 'number';
  const empty = surface?.conversationState?.(composer).status === 'new' && !lastConversation && data.connection === 'live';

  setText($('context-percent'), hasCapacity ? `${Math.round((context.usedFraction ?? 0) * 100)}%` : '—');
  setStyle(
    $('context-ring') as HTMLElement | null,
    '--used-angle',
    `${hasCapacity ? Math.min(1, context.usedFraction ?? 0) * 360 : 0}deg`,
  );
  setText(
    $('context-summary'),
    hasCapacity
      ? t('contextUsed', {
          used: Math.round((context.usedFraction ?? 0) * 100),
          remaining: Math.round((context.remainingFraction ?? 0) * 100),
        })
      : t(empty ? 'waitingRequest' : 'contextUnknown'),
  );
  setText(
    $('context-tokens'),
    context
      ? t('contextTokens', {
          used: compact(context.usedTokens),
          max: context.maxTokens === null ? '—' : compact(context.maxTokens),
        })
      : '—',
  );

  const activeModel = speed?.activeModel || speed?.modelUsage?.activeModel || context?.model || null;
  setText($('context-model'), activeModel || '—');

  const contextFill = $('context-fill') as HTMLElement | null;
  setStyle(contextFill, 'width', hasCapacity ? `${Math.min(1, context.usedFraction ?? 0) * 100}%` : '0%');
  setStyle(
    contextFill,
    'background',
    hasCapacity && (context.usedFraction ?? 0) >= 0.9 ? 'var(--pulse-danger)' : '',
  );
  const contextTrack = $('context-track');
  setAttr(contextTrack, 'aria-valuenow', hasCapacity ? Math.min(100, (context.usedFraction ?? 0) * 100) : null);
  setAttr(contextTrack, 'aria-valuemin', '0');
  setAttr(contextTrack, 'aria-valuemax', '100');

  const vm = buildSessionCardViewModel({
    speed,
    language,
    error: data.error,
    sessionError: data.sessionError,
    persistenceError: Boolean(data.persistenceError),
    inlineLatestStyle: true,
  });

  const roundCount = speed?.rounds ?? 0;
  const stepCount = speed?.steps ?? 0;
  const roundsStepsKey =
    roundCount === 1 && stepCount === 1
      ? 'roundsStepsOneBoth'
      : roundCount === 1
        ? 'roundsStepsOneTurn'
        : stepCount === 1
          ? 'roundsStepsOneStep'
          : 'roundsSteps';
  const roundsStepsText = speed ? t(roundsStepsKey, { rounds: roundCount, steps: stepCount }) : '';

  // Bottom bar Speed chip
  setText($('tps'), vm.tpsText);
  const speedUnitEl = root.querySelector<HTMLElement>('[data-card="speed"] .chip-unit');
  toggleHidden(speedUnitEl, vm.tpsText === '—');
  setText($('rounds'), roundsStepsText);

  // Card 1: Session statistics
  setText($('samples'), speed ? roundsStepsText : '—');
  const isLegacy = speed?.latestRateStatus === 'legacy';
  setText($('session-rate'), isLegacy ? vm.sessionTpsText : vm.tpsText);
  toggleHidden($('session-rate-unit') as HTMLElement | null, isLegacy || vm.tpsText === '—');
  setText($('latest-rate'), vm.latestTpsText);
  setText($('ttft'), vm.ttftText);

  // Card 1: Time split block
  const hasModelSec = typeof speed?.modelSeconds === 'number' && Number.isFinite(speed.modelSeconds);
  const hasToolSec = typeof speed?.toolSeconds === 'number' && Number.isFinite(speed.toolSeconds);
  const timeSplit = computeTwoPartSplit(hasModelSec ? speed?.modelSeconds : 0, hasToolSec ? speed?.toolSeconds : 0);
  const hasTimeData = Boolean(speed && (hasModelSec || hasToolSec));
  setText(
    $('time-total'),
    hasTimeData ? t('timeTotal', { value: language.elapsed(timeSplit.total) }) : '—',
  );
  setSegment($('time-bar-model') as HTMLElement | null, timeSplit.first.exactPct, hasTimeData && timeSplit.first.nonZero);
  setSegment($('time-bar-tool') as HTMLElement | null, timeSplit.second.exactPct, hasTimeData && timeSplit.second.nonZero);
  setText(
    $('model-time'),
    hasTimeData && timeSplit.total > 0 ? `${vm.modelTimeText} · ${timeSplit.first.roundedPct}%` : vm.modelTimeText,
  );
  setText(
    $('tool-time'),
    hasTimeData && timeSplit.total > 0 ? `${vm.toolTimeText} · ${timeSplit.second.roundedPct}%` : vm.toolTimeText,
  );

  // Card 1: Output split block
  const responseOut = safeNonNeg(speed?.counts?.responseOutput);
  const thinkingOut = safeNonNeg(speed?.counts?.thinkingOutput);
  const outSplit = computeTwoPartSplit(responseOut, thinkingOut);
  setTextAndTitle(
    $('tokens'),
    speed ? `${formatCompactTokens(outSplit.total)} tok` : '—',
    speed ? formatExactTokens(outSplit.total) : '',
  );
  setSegment(
    $('output-bar-response') as HTMLElement | null,
    outSplit.first.exactPct,
    Boolean(speed) && outSplit.first.nonZero,
  );
  setSegment(
    $('output-bar-thinking') as HTMLElement | null,
    outSplit.second.exactPct,
    Boolean(speed) && outSplit.second.nonZero,
  );
  setTextAndTitle(
    $('response-output-val'),
    speed ? (outSplit.total > 0 ? `${formatCompactTokens(responseOut)} · ${outSplit.first.roundedPct}%` : '0 · 0%') : '—',
    speed ? formatExactTokens(responseOut) : '',
  );
  setTextAndTitle(
    $('thinking-output-val'),
    speed ? (outSplit.total > 0 ? `${formatCompactTokens(thinkingOut)} · ${outSplit.second.roundedPct}%` : '0 · 0%') : '—',
    speed ? formatExactTokens(thinkingOut) : '',
  );

  setText($('rate-note'), vm.rateNoteText);
  toggleHidden($('rate-note') as HTMLElement | null, true);

  // Bottom bar Cache / Token chip
  const tokens = resolveSpeedTokens(speed);
  const hasValidTotal =
    vm.hasTotalTokens &&
    typeof tokens?.totalTokens === 'number' &&
    Number.isFinite(tokens.totalTokens) &&
    tokens.totalTokens >= 0;
  const cacheRateEmpty = vm.cacheRateText === '—';
  const barTotal = hasValidTotal ? formatCompactTokens(tokens?.totalTokens) : '—';
  setText($('cache-total'), barTotal);
  const cacheRateEl = $('cache-rate');
  setText(cacheRateEl, vm.cacheRateText);
  setAttr(cacheRateEl, 'data-empty', cacheRateEmpty ? 'true' : null);

  // Card 2: Hero total & main session estimated cost
  setTextAndTitle(
    $('cache-hero-total'),
    hasValidTotal ? formatCompactTokens(tokens?.totalTokens, { keepTrailingZero: true }) : '—',
    hasValidTotal ? formatExactTokens(tokens?.totalTokens) : '',
  );
  const mainModelsMap = hasValidTotal ? buildMainSessionModelsMap(speed) : null;
  const mainCost = formatEstimatedCostFromMap(mainModelsMap, tokens?.totalTokens, costPrefs);
  setTextAndTitle($('session-cost'), mainCost.text, mainCost.title);

  // Card 2: Token split block
  const cacheDetailRateEl = $('cache-detail-rate');
  setText(cacheDetailRateEl, t('cacheHitRatio', { rate: vm.cacheRateText }));
  setAttr(cacheDetailRateEl, 'data-empty', cacheRateEmpty ? 'true' : null);
  const readAvailable = Boolean(tokens?.cachedRequests ?? tokens?.inputRequests ?? tokens?.measuredRequests);
  const missAvailable = Boolean(tokens?.uncachedRequests ?? tokens?.inputRequests ?? tokens?.measuredRequests);
  const writeAvailable = Boolean(tokens?.cacheWriteRequests ?? tokens?.inputRequests ?? tokens?.measuredRequests);
  const outAvailable = Boolean(tokens?.outputAvailable ?? tokens?.outputRequests ?? tokens?.measuredRequests);

  const readVal = readAvailable && isKnownTokenInt(tokens?.cachedTokens) ? tokens.cachedTokens : 0;
  const missVal = missAvailable && isKnownTokenInt(tokens?.uncachedTokens) ? tokens.uncachedTokens : 0;
  const writeVal = writeAvailable && isKnownTokenInt(tokens?.cacheWriteTokens) ? tokens.cacheWriteTokens : 0;
  const outVal = outAvailable && isKnownTokenInt(tokens?.outputTokens) ? tokens.outputTokens : 0;

  const showWrite = vm.showCacheWriteRow;
  toggleHidden($('cache-write-row') as HTMLElement | null, !showWrite);
  toggleHidden($('token-bar-write') as HTMLElement | null, !showWrite);
  setAttr($('token-legend'), 'data-cols', showWrite ? '4' : '3');

  const tokenSplit = computePercentSplit(showWrite ? [readVal, missVal, writeVal, outVal] : [readVal, missVal, outVal]);
  setSegment($('token-bar-read') as HTMLElement | null, tokenSplit.items[0].exactPct, tokenSplit.items[0].nonZero);
  setSegment($('token-bar-miss') as HTMLElement | null, tokenSplit.items[1].exactPct, tokenSplit.items[1].nonZero);
  if (showWrite) {
    setSegment($('token-bar-write') as HTMLElement | null, tokenSplit.items[2].exactPct, tokenSplit.items[2].nonZero);
    setSegment($('token-bar-output') as HTMLElement | null, tokenSplit.items[3].exactPct, tokenSplit.items[3].nonZero);
  } else {
    setSegment($('token-bar-write') as HTMLElement | null, 0, false);
    setSegment($('token-bar-output') as HTMLElement | null, tokenSplit.items[2].exactPct, tokenSplit.items[2].nonZero);
  }

  setTextAndTitle(
    $('cache-read'),
    readAvailable && isKnownTokenInt(tokens?.cachedTokens) ? formatCompactTokens(tokens.cachedTokens) : '—',
    readAvailable && isKnownTokenInt(tokens?.cachedTokens) ? formatExactTokens(tokens.cachedTokens) : '',
  );
  setTextAndTitle(
    $('cache-miss'),
    missAvailable && isKnownTokenInt(tokens?.uncachedTokens) ? formatCompactTokens(tokens.uncachedTokens) : '—',
    missAvailable && isKnownTokenInt(tokens?.uncachedTokens) ? formatExactTokens(tokens.uncachedTokens) : '',
  );
  setTextAndTitle(
    $('cache-write'),
    writeAvailable && isKnownTokenInt(tokens?.cacheWriteTokens) ? formatCompactTokens(tokens.cacheWriteTokens) : '—',
    writeAvailable && isKnownTokenInt(tokens?.cacheWriteTokens) ? formatExactTokens(tokens.cacheWriteTokens) : '',
  );
  setTextAndTitle(
    $('cache-output'),
    outAvailable && isKnownTokenInt(tokens?.outputTokens) ? formatCompactTokens(tokens.outputTokens) : '—',
    outAvailable && isKnownTokenInt(tokens?.outputTokens) ? formatExactTokens(tokens.outputTokens) : '',
  );

  // Card 2: Single-row subagent rollup strip + aligned task cost
  const task = speed?.taskUsage;
  const subagentStrip = $('subagent-rollup-strip') as HTMLElement | null;
  toggleHidden(subagentStrip, !vm.taskUsage.visible);
  if (vm.taskUsage.visible && task) {
    const rollupKey = task.subagents === 1 ? 'subagentRollupOne' : 'subagentRollup';
    const taskTotal = task.tokens?.totalTokens;
    const hasTaskTotal = typeof taskTotal === 'number' && Number.isFinite(taskTotal) && taskTotal >= 0;
    const totalCompact = hasTaskTotal ? formatCompactTokens(taskTotal) : '—';
    const loadingSuffix = task.state === 'loading' ? ` (${t('loading')})` : '';
    setText($('subagent-rollup-text'), `${t(rollupKey, { count: task.subagents, total: totalCompact })}${loadingSuffix}`);

    const subTooltipParts: string[] = [];
    if (hasTaskTotal) subTooltipParts.push(formatExactTokens(taskTotal));
    if (typeof task.subagentTokens === 'number' && Number.isFinite(task.subagentTokens) && task.subagentTokens >= 0) {
      subTooltipParts.push(t('subagentTokensTooltip', { tokens: formatExactTokens(task.subagentTokens, { unit: false }) }));
    }
    setAttr(subagentStrip, 'title', subTooltipParts.length > 0 ? subTooltipParts.join(' · ') : null);

    const taskModelsMap =
      Array.isArray(task.modelUsage?.models) && task.modelUsage.models.length > 0
        ? modelUsageBucketsToMap(task.modelUsage.models)
        : null;
    const taskCost = formatEstimatedCostFromMap(taskModelsMap, taskTotal, costPrefs);
    setTextAndTitle($('task-total-cost'), taskCost.text, taskCost.title);
  } else {
    setAttr(subagentStrip, 'title', null);
    setTextAndTitle($('task-total-cost'), '—', '');
  }

  toggleHidden($('cache-note') as HTMLElement | null, true);
  return { visibleCount };
}
