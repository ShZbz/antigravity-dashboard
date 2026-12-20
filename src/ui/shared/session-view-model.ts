// Shared speed/cache/token card view-model formatting used by inline-widget and panel-webview.
import type { SpeedMetrics, TokenSummary } from '../../contracts/index.ts';
import { compact, count, percent, rate } from '../../shared/format.ts';

type ExtendedLatestRateStatus = SpeedMetrics['latestRateStatus'] | 'generating';

export interface SessionCardLanguage {
  t(key: string, args?: Record<string, string | number | boolean | null | undefined>): string;
  rateNote(speed: SpeedMetrics | null | undefined): string;
  elapsed(value: number | null | undefined): string;
  resetDate(value: string | number | Date | null | undefined): string;
  errorMessage?(value: string | null | undefined): string;
}

export interface PercentSplitItem {
  value: number;
  /** Exact percentage in `0..100` for proportion bar widths. */
  exactPct: number;
  /** Integer percentage in `0..100` using largest-remainder rounding (sums to 100 when total > 0). */
  roundedPct: number;
  /** True when the sanitized input value is strictly positive (use min-width for bar visibility). */
  nonZero: boolean;
}

export interface PercentSplitResult {
  total: number;
  items: PercentSplitItem[];
}

export interface FormatCompactTokensOptions {
  /** Keep trailing `.0` for `K`/`M`/`B` units (e.g. `21.0M` for hero totals). Default `false` (`21M`). */
  keepTrailingZero?: boolean;
  fallback?: string;
}

export interface FormatExactTokensOptions {
  /** Append `' tok'` suffix. Default `true`. */
  unit?: boolean;
  fallback?: string;
}

/**
 * Formats a token count into compact `B`/`M`/`K` notation (e.g. `21M`, `21.0M`, `17.4M`, `3.4M`, `130K`, `1.3B`).
 */
export function formatCompactTokens(
  value: number | null | undefined,
  options: FormatCompactTokensOptions = {},
): string {
  const fallback = options.fallback ?? '—';
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return fallback;
  if (options.keepTrailingZero) {
    if (value >= 1e9) return `${(value / 1e9).toFixed(1)}B`;
    if (value >= 1e6) return `${(value / 1e6).toFixed(1)}M`;
    if (value >= 1e3) return `${(value / 1e3).toFixed(1)}K`;
  }
  return compact(Math.round(value), { fallback });
}

/**
 * Formats an exact integer token count for native `title` tooltips (e.g. `20,987,793 tok`).
 */
export function formatExactTokens(
  value: number | null | undefined,
  options: FormatExactTokensOptions = {},
): string {
  const fallback = options.fallback ?? '—';
  const withUnit = options.unit ?? true;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return fallback;
  const formatted = count(Math.round(value));
  return withUnit ? `${formatted} tok` : formatted;
}

/**
 * Computes safe N-part exact and integer-rounded percentage splits (largest-remainder method).
 * Invalid, negative, or missing inputs are treated as `0`.
 */
export function computePercentSplit(
  values: ReadonlyArray<number | null | undefined>,
): PercentSplitResult {
  const sanitized = values.map((v) =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0,
  );
  const total = sanitized.reduce((sum, v) => sum + v, 0);
  if (total <= 0) {
    return {
      total: 0,
      items: sanitized.map((value) => ({
        value,
        exactPct: 0,
        roundedPct: 0,
        nonZero: false,
      })),
    };
  }

  const exactPcts = sanitized.map((v) => (v / total) * 100);
  const floors = exactPcts.map((p) => Math.floor(p));
  let remainder = 100 - floors.reduce((sum, f) => sum + f, 0);
  const order = exactPcts
    .map((p, index) => ({ index, frac: p - floors[index] }))
    .sort((a, b) => b.frac - a.frac || a.index - b.index);
  const rounded = [...floors];
  for (let i = 0; i < order.length && remainder > 0; i++) {
    rounded[order[i].index] += 1;
    remainder -= 1;
  }

  return {
    total,
    items: sanitized.map((value, index) => ({
      value,
      exactPct: exactPcts[index],
      roundedPct: rounded[index],
      nonZero: value > 0,
    })),
  };
}

/**
 * Convenience wrapper for 2-part stacked proportion bars and legends (e.g. model vs tool time, text vs thinking).
 */
export function computeTwoPartSplit(
  first: number | null | undefined,
  second: number | null | undefined,
): { total: number; first: PercentSplitItem; second: PercentSplitItem } {
  const split = computePercentSplit([first, second]);
  return {
    total: split.total,
    first: split.items[0],
    second: split.items[1],
  };
}

export interface SessionCardViewModel {
  tpsText: string;
  sessionTpsText: string;
  latestTpsText: string;
  modelTimeText: string;
  toolTimeText: string;
  ttftText: string;
  tokenDetailText: string;
  rateNoteText: string;
  cacheRateText: string;
  hasTotalTokens: boolean;
  compactTotalText: string;
  fullTotalText: string;
  tokenRows: {
    read: string;
    miss: string;
    write: string;
    output: string;
  };
  showCacheWriteRow: boolean;
  taskUsage: {
    visible: boolean;
    totalText: string;
    subagentText: string;
    subagentLabel: string;
  };
}

export function buildSessionCardViewModel(params: {
  speed: SpeedMetrics | null | undefined;
  language: SessionCardLanguage;
  error?: string | null;
  sessionError?: string | null;
  persistenceError?: boolean;
  /** Inline card distinguishes `'generating'` status and formats missing latestTps as `'— tok/s'`. */
  inlineLatestStyle?: boolean;
}): SessionCardViewModel {
  const { speed, language, error, sessionError, persistenceError, inlineLatestStyle = false } = params;
  const t = language.t;
  const tpsText = rate(speed?.tps);
  const status = speed?.latestRateStatus as ExtendedLatestRateStatus | undefined;
  const sessionTpsText = status === 'legacy' ? t('ratePending') : `${tpsText} tok/s`;

  let latestTpsText: string;
  if (inlineLatestStyle && status === 'generating') {
    latestTpsText =
      speed?.latestTps !== null && speed?.latestTps !== undefined
        ? `~${rate(speed.latestTps)} tok/s`
        : t('generating');
  } else if (status === 'unreliable') {
    latestTpsText = t('timingUnreliable');
  } else if (status === 'legacy') {
    latestTpsText = t('ratePending');
  } else if (speed?.latestTps !== null && speed?.latestTps !== undefined) {
    latestTpsText = `${rate(speed.latestTps)} tok/s`;
  } else {
    latestTpsText = inlineLatestStyle ? `${rate(speed?.latestTps)} tok/s` : '—';
  }

  const savedNote = speed?.restoredFromHistory
    ? ` ${t('savedStats', { time: speed.savedAt ? language.resetDate(speed.savedAt) : '—' })}`
    : '';
  const saveWarning = persistenceError ? ` ${t('saveFailed')}` : '';
  const errText = language.errorMessage ? language.errorMessage(error || sessionError) : '';
  const rateNoteText =
    [errText, language.rateNote(speed)].filter(Boolean).join(' ') + savedNote + saveWarning;

  const cache = speed?.cache;
  const tokens = (speed?.tokens || (cache as unknown as Partial<TokenSummary>)) as
    | Partial<TokenSummary>
    | undefined;
  const hasTotalTokens = Boolean(
    tokens?.measuredRequests &&
      typeof tokens.totalTokens === 'number' &&
      Number.isSafeInteger(tokens.totalTokens) &&
      tokens.totalTokens >= 0,
  );

  const formatTokenField = (
    field: 'cachedTokens' | 'uncachedTokens' | 'cacheWriteTokens' | 'outputTokens',
    reqField: 'cachedRequests' | 'uncachedRequests' | 'cacheWriteRequests' | null,
  ): string => {
    const available =
      field === 'outputTokens'
        ? (tokens?.outputAvailable ?? tokens?.outputRequests ?? tokens?.measuredRequests)
        : ((reqField ? tokens?.[reqField] : null) ?? tokens?.inputRequests ?? tokens?.measuredRequests);
    const val = tokens?.[field];
    const known = typeof val === 'number' && Number.isSafeInteger(val) && val >= 0;
    return available && known ? `${count(val)} tok` : '—';
  };

  const task = speed?.taskUsage;
  const hasSubagents = Boolean(task && task.subagents > 0);

  return {
    tpsText,
    sessionTpsText,
    latestTpsText,
    modelTimeText: language.elapsed(speed?.modelSeconds),
    toolTimeText: language.elapsed(speed?.toolSeconds),
    ttftText: language.elapsed(speed?.ttftSeconds),
    tokenDetailText: speed
      ? `${count(speed.counts.responseOutput)} / ${count(speed.counts.thinkingOutput)} tok`
      : '—',
    rateNoteText,
    cacheRateText: percent(cache?.hitRate),
    hasTotalTokens,
    compactTotalText: hasTotalTokens ? `${compact(tokens?.totalTokens)} tok` : '— tok',
    fullTotalText: hasTotalTokens ? `${count(tokens?.totalTokens)} tok` : '— tok',
    tokenRows: {
      read: formatTokenField('cachedTokens', 'cachedRequests'),
      miss: formatTokenField('uncachedTokens', 'uncachedRequests'),
      write: formatTokenField('cacheWriteTokens', 'cacheWriteRequests'),
      output: formatTokenField('outputTokens', null),
    },
    showCacheWriteRow: (tokens?.cacheWriteTokens ?? 0) > 0,
    taskUsage: {
      visible: hasSubagents,
      totalText: hasSubagents
        ? `${count(task!.tokens?.totalTokens)} tok${task!.state === 'loading' ? ` (${t('loading')})` : ''}`
        : '—',
      subagentText: hasSubagents ? `${count(task!.subagentTokens)} tok` : '—',
      subagentLabel: hasSubagents ? t('taskTokensSubagents', { count: task!.subagents }) : '',
    },
  };
}
