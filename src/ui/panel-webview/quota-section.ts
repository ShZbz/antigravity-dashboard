import type { QuotaGroup, TokenSummary } from '../../contracts/index.ts';
import { setAttr, setHidden, setStyle, setText } from '../../shared/dom.ts';
import { compact, count, percent, rate } from '../../shared/format.ts';
import { formatQuotaGroupLabel, selectPreferredQuotaGroup } from '../shared/model-donut.ts';
import { applyQuotaBarFill, createQuotaRingsController } from '../shared/quota-rings.ts';
import { renderContextCard } from './context-card.ts';
import type { PanelDomContext, PanelMetricsSnapshot, PanelSpeedMetrics } from './types.ts';

export function chooseGroup(
  ctx: PanelDomContext,
  groups: ReadonlyArray<QuotaGroup>,
  speed: PanelSpeedMetrics | null | undefined,
): QuotaGroup | null {
  return (
    selectPreferredQuotaGroup(
      groups,
      ctx.state.selectedGroup,
      speed?.activeModel || speed?.model,
    ) ?? null
  );
}

export function groupLabel(value: QuotaGroup): string {
  return formatQuotaGroupLabel(value, value.name);
}

export function applyQuotaFill(fill: HTMLElement | null, remaining: number | null | undefined): void {
  applyQuotaBarFill(fill, remaining);
}

function ensureQuotaRings(ctx: PanelDomContext) {
  if (ctx.quotaRings) return ctx.quotaRings;
  const pill = ctx.$<HTMLButtonElement>('quota-rings-pill');
  const popover = ctx.$('quota-popover');
  if (!pill || !popover) return null;
  const ctrl = createQuotaRingsController({
    pill,
    popover,
    language: ctx.language,
  });
  ctx.quotaRings = ctrl;
  return ctrl;
}

export function renderQuotaRings(ctx: PanelDomContext, groups: ReadonlyArray<QuotaGroup>): void {
  const ctrl = ensureQuotaRings(ctx);
  if (!ctrl) return;
  ctrl.render(groups, ctx.state.serverOffset);
}

export function renderQuotaAndSpeedSections(ctx: PanelDomContext, value: PanelMetricsSnapshot): void {
  const { $, state, language } = ctx;
  const t = language.t;
  const groups = value.groups || [];
  const speed = value.speed;
  state.group = chooseGroup(ctx, groups, speed);
  renderQuotaRings(ctx, groups);

  setText($('strip-tps'), rate(speed?.tps));
  setAttr($('speed-tab'), 'title', `${rate(speed?.tps)} tok/s`);
  setText($('session-tps'), speed?.latestRateStatus === 'legacy' ? t('ratePending') : `${rate(speed?.tps)} tok/s`);
  const latestDisplay =
    speed?.latestRateStatus === 'unreliable'
      ? t('timingUnreliable')
      : speed?.latestRateStatus === 'legacy'
        ? t('ratePending')
        : speed?.latestTps !== null && speed?.latestTps !== undefined
          ? `${rate(speed.latestTps)} tok/s`
          : '—';
  setText($('latest-tps'), latestDisplay);
  setText($('request-count'), t('sampleCount', { n: speed?.measuredRequests ?? 0 }));
  setText(
    $('session-steps'),
    speed ? t('rounds', { rounds: speed.rounds, steps: speed.steps }).replace(/\s*·\s*$/, '') : '',
  );
  const modelText =
    speed?.activeModel || speed?.context?.model || speed?.model || t('waitingRequest');
  setText($('strip-model'), modelText);
  setAttr($('strip-model'), 'title', modelText);
  setText($('model-time'), language.elapsed(speed?.modelSeconds));
  setText($('tool-time'), language.elapsed(speed?.toolSeconds));
  setText($('ttft'), language.elapsed(speed?.ttftSeconds));
  setText(
    $('token-detail'),
    speed ? `${count(speed.counts.responseOutput)} / ${count(speed.counts.thinkingOutput)} tok` : '—',
  );
  const savedNote = speed?.restoredFromHistory
    ? ` ${t('savedStats', { time: speed.savedAt ? language.resetDate(speed.savedAt) : '—' })}`
    : '';
  const saveWarning = value.persistenceError ? ` ${t('saveFailed')}` : '';
  setText($('speed-basis'), language.rateNote(speed) + savedNote + saveWarning);
  setHidden($('speed-basis'), true);

  renderContextAndCacheCards(ctx, speed, value);
}

function renderContextAndCacheCards(
  ctx: PanelDomContext,
  speed: PanelSpeedMetrics | null,
  value: PanelMetricsSnapshot,
): void {
  const { $, language } = ctx;
  const t = language.t;
  const cache = speed?.cache;

  renderContextCard(ctx, speed);

  setText($('strip-cache'), percent(cache?.hitRate));
  setText($('cache-rate'), percent(cache?.hitRate));
  const tokens: Partial<TokenSummary> | undefined = speed?.tokens || (cache as unknown as Partial<TokenSummary>);
  const hasTotal = Boolean(
    tokens?.measuredRequests && typeof tokens.totalTokens === 'number' && Number.isSafeInteger(tokens.totalTokens) && tokens.totalTokens >= 0,
  );
  setText($('strip-cache-total'), hasTotal ? `${compact(tokens?.totalTokens)} tok` : '— tok');
  const tokenRows: ReadonlyArray<readonly [keyof TokenSummary, string, keyof TokenSummary | null]> = [
    ['cachedTokens', 'cache-read', 'cachedRequests'],
    ['uncachedTokens', 'cache-miss', 'uncachedRequests'],
    ['cacheWriteTokens', 'cache-write', 'cacheWriteRequests'],
    ['outputTokens', 'cache-output', null],
  ];
  for (const [field, id, reqField] of tokenRows) {
    const available =
      field === 'outputTokens'
        ? (tokens?.outputAvailable ?? tokens?.outputRequests ?? tokens?.measuredRequests)
        : ((reqField ? tokens?.[reqField] : null) ?? tokens?.inputRequests ?? tokens?.measuredRequests);
    const numVal = tokens?.[field];
    const known = typeof numVal === 'number' && Number.isSafeInteger(numVal) && numVal >= 0;
    setText($(id), available && known ? `${count(numVal)} tok` : '—');
  }
  setText($('cache-coverage'), hasTotal ? `${count(tokens?.totalTokens)} tok` : '— tok');
  setHidden($('cache-write-row'), !((tokens?.cacheWriteTokens ?? 0) > 0));

  const task = speed?.taskUsage;
  if (task && task.subagents > 0) {
    setHidden($('panel-task-tokens-row'), false);
    setHidden($('panel-subagent-tokens-row'), false);
    setText(
      $('panel-task-total-tokens'),
      `${count(task.tokens?.totalTokens)} tok${task.state === 'loading' ? ` (${t('loading')})` : ''}`,
    );
    setText($('panel-subagent-tokens'), `${count(task.subagentTokens)} tok`);
    setText($('panel-subagent-tokens-label'), t('taskTokensSubagents', { count: task.subagents }));
  } else {
    setHidden($('panel-task-tokens-row'), true);
    setHidden($('panel-subagent-tokens-row'), true);
  }
  void value;
}

export function updateCountdowns(
  ctx: PanelDomContext,
  onExpiredRefresh: () => void,
  options: { forceDom?: boolean } = {},
): void {
  const ctrl = ensureQuotaRings(ctx);
  if (!ctrl) return;
  ctrl.updateCountdowns({
    groups: ctx.state.snapshot?.groups || [],
    serverOffset: ctx.state.serverOffset,
    isLive: ctx.state.snapshot?.connection === 'live',
    onExpiredRefresh,
    forceDom: options.forceDom,
  });
}
