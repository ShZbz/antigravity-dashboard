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
