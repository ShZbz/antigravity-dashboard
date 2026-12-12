import type { QuotaGroup } from '../../contracts/index.ts';
import { setAttr, setHidden, setText } from '../../shared/dom.ts';
import { selectPreferredQuotaGroup } from '../shared/model-donut.ts';
import { createQuotaRingsController } from '../shared/quota-rings.ts';
import { buildSessionCardViewModel } from '../shared/session-view-model.ts';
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

  const vm = buildSessionCardViewModel({
    speed,
    language,
    persistenceError: Boolean(value.persistenceError),
  });

  setText($('strip-tps'), vm.tpsText);
  setAttr($('speed-tab'), 'title', `${vm.tpsText} tok/s`);
  setText($('session-tps'), vm.sessionTpsText);
  setText($('latest-tps'), vm.latestTpsText);
  setText($('request-count'), t('sampleCount', { n: speed?.measuredRequests ?? 0 }));
  setText(
    $('session-steps'),
    speed ? t('rounds', { rounds: speed.rounds, steps: speed.steps }).replace(/\s*·\s*$/, '') : '',
  );
  const modelText =
    speed?.activeModel || speed?.context?.model || speed?.model || t('waitingRequest');
  setText($('strip-model'), modelText);
  setAttr($('strip-model'), 'title', modelText);
  setText($('model-time'), vm.modelTimeText);
  setText($('tool-time'), vm.toolTimeText);
  setText($('ttft'), vm.ttftText);
  setText($('token-detail'), vm.tokenDetailText);
  setText($('speed-basis'), vm.rateNoteText);
  setHidden($('speed-basis'), true);

  renderContextCard(ctx, speed);

  setText($('strip-cache'), vm.cacheRateText);
  setText($('cache-rate'), vm.cacheRateText);
  setText($('strip-cache-total'), vm.compactTotalText);
  setText($('cache-read'), vm.tokenRows.read);
  setText($('cache-miss'), vm.tokenRows.miss);
  setText($('cache-write'), vm.tokenRows.write);
  setText($('cache-output'), vm.tokenRows.output);
  setText($('cache-coverage'), vm.fullTotalText);
  setHidden($('cache-write-row'), !vm.showCacheWriteRow);

  setHidden($('panel-task-tokens-row'), !vm.taskUsage.visible);
  setHidden($('panel-subagent-tokens-row'), !vm.taskUsage.visible);
  if (vm.taskUsage.visible) {
    setText($('panel-task-total-tokens'), vm.taskUsage.totalText);
    setText($('panel-subagent-tokens'), vm.taskUsage.subagentText);
    setText($('panel-subagent-tokens-label'), vm.taskUsage.subagentLabel);
  }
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
