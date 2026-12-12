import {
  resolveInlineCardVisibility,
  type InlineCardVisibility,
} from '../../contracts/index.ts';
import { setAttr, setStyle, setText } from '../../shared/dom.ts';
import { compact } from '../../shared/format.ts';
import { buildSessionCardViewModel } from '../shared/session-view-model.ts';
import { toggleHidden } from './cards.ts';
import type { ComposerMatch, WidgetLanguage, WidgetMetricsSnapshot, WidgetSurface } from './types.ts';

export function renderSpeedContextCacheCards(params: {
  root: ShadowRoot;
  data: WidgetMetricsSnapshot;
  composer: ComposerMatch | null;
  lastConversation: string | null;
  surface: WidgetSurface | undefined;
  language: WidgetLanguage;
  cardVisibility?: InlineCardVisibility;
}): { visibleCount: number } {
  const { root, data, composer, lastConversation, surface, language } = params;
  const cardVisibility = params.cardVisibility ?? resolveInlineCardVisibility(null);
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

  setText($('tps'), vm.tpsText);
  setText(
    $('rounds'),
    speed ? t('rounds', { rounds: speed.rounds ?? 0, steps: speed.steps ?? 0 }) : '',
  );
  setText(
    $('samples'),
    speed
      ? t('sample', {
          rounds: speed.rounds ?? 0,
          steps: speed.steps ?? 0,
          requests: speed.measuredRequests ?? 0,
        })
      : t('waitingRequest'),
  );
  setText($('model-time'), vm.modelTimeText);
  setText($('tool-time'), vm.toolTimeText);
  setText($('ttft'), vm.ttftText);
  setText($('session-rate'), vm.sessionTpsText);
  setText($('latest-rate'), vm.latestTpsText);
  setText($('tokens'), vm.tokenDetailText);

  setText($('rate-note'), vm.rateNoteText);
  const rateNoteEl = $('rate-note') as HTMLElement | null;
  if (rateNoteEl && !rateNoteEl.hidden) rateNoteEl.hidden = true;

  setText($('cache-rate'), vm.cacheRateText);
  setText($('cache-detail-rate'), vm.cacheRateText);
  setText($('cache-total'), vm.compactTotalText);
  setText($('cache-coverage'), vm.fullTotalText);
  setText($('cache-read'), vm.tokenRows.read);
  setText($('cache-miss'), vm.tokenRows.miss);
  setText($('cache-write'), vm.tokenRows.write);
  setText($('cache-output'), vm.tokenRows.output);
  toggleHidden($('cache-write-row') as HTMLElement | null, !vm.showCacheWriteRow);

  toggleHidden($('task-tokens-row') as HTMLElement | null, !vm.taskUsage.visible);
  toggleHidden($('subagent-tokens-row') as HTMLElement | null, !vm.taskUsage.visible);
  if (vm.taskUsage.visible) {
    setText($('task-total-tokens'), vm.taskUsage.totalText);
    setText($('subagent-tokens'), vm.taskUsage.subagentText);
    setText($('subagent-tokens-label'), vm.taskUsage.subagentLabel);
  }
  toggleHidden($('cache-note') as HTMLElement | null, true);
  return { visibleCount };
}
