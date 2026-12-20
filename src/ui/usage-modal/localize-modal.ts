import { createDomNode } from './dom-shell.ts';
import type { UsageDomContext } from './types.ts';

export function renderWaitingState(
  ctx: UsageDomContext,
  opts: { skeleton?: boolean; message?: string; hostLabel?: string } = {},
): void {
  const { $, text, w, dialog } = ctx;
  const ov = $('overview');
  const det = $('details');
  const wait = $('usage-waiting');
  if (ov) ov.hidden = true;
  if (det) det.hidden = true;
  if (wait) {
    wait.hidden = false;
    if (opts.skeleton) {
      wait.classList.add('is-skeleton');
      text('title', w('用量统计', 'Token usage'));
      dialog.setAttribute('aria-label', w('用量统计', 'Token usage'));
      text('overview-tab', w('活动概览', 'Activity'));
      text('details-tab', w('用量详情', 'Usage details'));
      const hostLabel = opts.hostLabel ?? ctx.options.hostLabel ?? 'Antigravity';
      text('subtitle', w(`本机 ${hostLabel}`, `Local ${hostLabel}`));
      const hero = createDomNode('div', 'usage-skel-card');
      hero.append(createDomNode('div', 'usage-skel-bar is-sm'), createDomNode('div', 'usage-skel-bar is-lg'), createDomNode('div', 'usage-skel-bar is-md'));
      const trend = createDomNode('div', 'usage-skel-card');
      trend.append(createDomNode('div', 'usage-skel-bar is-sm'), createDomNode('div', 'usage-skel-bar is-block'));
      const grid = createDomNode('div', 'usage-skel-grid');
      const left = createDomNode('div', 'usage-skel-card');
      left.append(createDomNode('div', 'usage-skel-bar is-sm'), createDomNode('div', 'usage-skel-bar is-block'));
      const right = createDomNode('div', 'usage-skel-card');
      right.append(createDomNode('div', 'usage-skel-bar is-sm'), createDomNode('div', 'usage-skel-bar is-block'));
      grid.append(left, right);
      const note = createDomNode(
        'div',
        'usage-skel-note',
        opts.message || w('正在加载 Token 用量统计…', 'Loading token usage dashboard…'),
      );
      wait.replaceChildren(hero, trend, grid, note);
    } else {
      wait.classList.remove('is-skeleton');
      wait.replaceChildren();
      text('usage-waiting', opts.message || w('正在重新连接统计…', 'Reconnecting usage…'));
      text('subtitle', w('正在重新连接本机统计', 'Reconnecting local usage'));
    }
  } else {
    text('subtitle', w('正在重新连接本机统计', 'Reconnecting local usage'));
  }
  text('coverage', '');
  text('timezone', '');
  const alertEl = $('alert');
  if (alertEl) {
    alertEl.hidden = true;
    alertEl.setAttribute('aria-expanded', 'false');
  }
  const alertPop = $('alert-popover');
  if (alertPop?.matches?.(':popover-open')) {
    try {
      alertPop.hidePopover();
    } catch {
      // Ignore if Popover API is unavailable.
    }
  }
  $('alert-text')?.replaceChildren();
}

export function localizeManualModal(ctx: UsageDomContext): void {
  const { text, w } = ctx;
  text('manual-modal-title', w('录入远程项目用量', 'Record Remote Usage'));
  text('lbl-account', w('归属账号', 'Account'));
  text('lbl-project', w('项目名称', 'Project Name'));
  text('lbl-datetime', w('时间', 'Datetime'));
  text('lbl-model', w('模型', 'Model'));
  text('lbl-prompt', w('Prompt Tokens (输入)', 'Prompt Tokens'));
  text('lbl-completion', w('Completion Tokens (补全)', 'Completion Tokens'));
  text('lbl-cache', w('Cache Tokens (缓存, 可选)', 'Cache Tokens (Optional)'));
  text('lbl-note', w('备注', 'Note'));
  text('manual-cancel', w('取消', 'Cancel'));
  text('manual-submit', w('确认录入', 'Submit'));
}

export function renderSubtitle(ctx: UsageDomContext, hostLabel = ctx.options.hostLabel ?? 'Antigravity'): void {
  const { $, state, text, w } = ctx;
  const value = state.value;
  if (!value) return;
  const hasMultipleAccounts = Array.isArray(value.accounts)
    ? value.accounts.length > 1
    : !($('account-switcher')?.hidden ?? true);
  text(
    'subtitle',
    hasMultipleAccounts
      ? w(`本机 ${hostLabel}`, `Local ${hostLabel}`)
      : w(`本机 ${hostLabel} · 当前账号`, `Local ${hostLabel} · current account`),
  );
}

export function syncModelViewToggle(ctx: UsageDomContext): void {
  const { $, state, text, w } = ctx;
  const mvTrigger = $<HTMLButtonElement>('model-view-trigger');
  const isDetailed = state.modelViewMode === 'detailed';
  text('model-view-label', isDetailed ? w('详细', 'Detailed') : w('简易', 'Simple'));
  if (!mvTrigger) return;
  mvTrigger.setAttribute('aria-pressed', String(isDetailed));
  const mvTip = isDetailed
    ? w('当前：详细（展开后缀）· 点击切换为简易', 'Detailed (variants) · Click to switch to Simple')
    : w('当前：简易（合并后缀）· 点击切换为详细', 'Simple (grouped) · Click to switch to Detailed');
  mvTrigger.title = mvTip;
  mvTrigger.setAttribute('aria-label', mvTip);
}

export function syncChartMetricToggle(ctx: UsageDomContext): void {
  const { $, state, text, w } = ctx;
  const chartMetricTrigger = $<HTMLButtonElement>('chart-metric-trigger');
  const isCostChart = state.chartMetric === 'cost';
  text('chart-metric-label', isCostChart ? w('成本', 'Cost') : w('Token', 'Tokens'));
  if (!chartMetricTrigger) return;
  chartMetricTrigger.setAttribute('aria-pressed', String(isCostChart));
  const chartTip = isCostChart
    ? w('当前纵轴：估算成本 · 点击切换为 Token', 'Y-axis: Est. cost · Click to switch to Tokens')
    : w('当前纵轴：Token · 点击切换为估算成本', 'Y-axis: Tokens · Click to switch to Est. cost');
  chartMetricTrigger.title = chartTip;
  chartMetricTrigger.setAttribute('aria-label', chartTip);
}

export function syncHeatMetricToggle(ctx: UsageDomContext): void {
  const { $, state, text, w } = ctx;
  const heatMetricTrigger = $<HTMLButtonElement>('heat-metric-toggle');
  const isCostHeat = state.heatMetric === 'cost';
  text('heat-metric-label', isCostHeat ? w('成本', 'Cost') : w('Token', 'Tokens'));
  if (!heatMetricTrigger) return;
  heatMetricTrigger.setAttribute('aria-pressed', String(isCostHeat));
  const heatTip = isCostHeat
    ? w('当前热力维度：估算成本 · 点击切换为 Token', 'Heatmap metric: Est. cost · Click to switch to Tokens')
    : w('当前热力维度：Token · 点击切换为估算成本', 'Heatmap metric: Tokens · Click to switch to Est. cost');
  heatMetricTrigger.title = heatTip;
  heatMetricTrigger.setAttribute('aria-label', heatTip);
}

export function syncStyleSwitcher(ctx: UsageDomContext): void {
  const { $, state, w } = ctx;
  const switcher = $('style-switcher');
  if (!switcher) return;
  switcher.setAttribute('aria-label', w('配色风格', 'Theme style'));
  const nativeBtn = $<HTMLButtonElement>('style-opt-native');
  const spectrumBtn = $<HTMLButtonElement>('style-opt-spectrum');
  const isSpectrum = state.themeStyle === 'spectrum';
  if (spectrumBtn) {
    const lbl = w('微光蓝紫（低饱和蓝紫氛围）', 'Ambient (subtle blue-violet accent)');
    spectrumBtn.textContent = w('微光蓝紫', 'Ambient');
    spectrumBtn.setAttribute('aria-pressed', String(isSpectrum));
    spectrumBtn.setAttribute('aria-label', lbl);
    spectrumBtn.title = lbl;
  }
  if (nativeBtn) {
    const lbl = w('素雅单色（跟随宿主配色）', 'Native (follow host theme)');
    nativeBtn.textContent = w('素雅单色', 'Native');
    nativeBtn.setAttribute('aria-pressed', String(!isSpectrum));
    nativeBtn.setAttribute('aria-label', lbl);
    nativeBtn.title = lbl;
  }
}

export function renderFooterAlerts(ctx: UsageDomContext): void {
  const { $, state, text, w, full, compactNum } = ctx;
  const value = state.value;
  const lines: string[] = [];
  let hasDataGap = false;

  if (value) {
    if (value.unknownRequests) {
      lines.push(
        w(
          `${full(value.unknownRequests)} 次请求日期未知，共 ${compactNum(value.unknownTokens)} Token`,
          `${full(value.unknownRequests)} undated requests (${compactNum(value.unknownTokens)} tokens)`,
        ),
      );
    }
    if (value.partialRequests) {
      hasDataGap = true;
      lines.push(
        w(
          `${full(value.partialRequests)} 次请求用量记录不完整`,
          `${full(value.partialRequests)} partial request record(s)`,
        ),
      );
    }
    if (value.unreadableFiles) {
      hasDataGap = true;
      lines.push(
        w(
          `${full(value.unreadableFiles)} 个本地记录文件暂不可读取`,
          `${full(value.unreadableFiles)} local file(s) unreadable`,
        ),
      );
    }
    const confirmedMissing =
      value.confirmedMissingConversations ?? (value.syncing ? 0 : value.missingConversations ?? 0);
    if (confirmedMissing > 0 && !value.syncing) {
      hasDataGap = true;
      lines.push(
        w(
          `${full(confirmedMissing)} 个历史对话暂未读取到`,
          `${full(confirmedMissing)} historical conversation(s) unavailable`,
        ),
      );
    }
    if (value.persistenceError) {
      hasDataGap = true;
      lines.push(
        w(
          '本地账本持久化写入异常，部分最新记录可能尚未保存',
          'Local ledger persistence error; some recent updates may not be saved',
        ),
      );
    }
  }
  if (state.refreshError) {
    lines.push(state.refreshError);
  }

  const alertBtn = $<HTMLButtonElement>('alert');
  const alertPop = $('alert-popover');
  const alertText = $('alert-text');
  if (!lines.length) {
    if (alertBtn) {
      alertBtn.hidden = true;
      alertBtn.setAttribute('aria-expanded', 'false');
    }
    if (alertPop?.matches?.(':popover-open')) {
      try {
        alertPop.hidePopover();
      } catch {
        // Ignore if Popover API is unavailable.
      }
    }
    alertText?.replaceChildren();
    return;
  }

  const summaryPill =
    state.refreshError && !hasDataGap && !value?.unknownRequests
      ? w('刷新失败', 'Refresh failed')
      : hasDataGap
        ? w('部分记录暂不可读取', 'Some records unavailable')
        : w(
            `${full(value?.unknownRequests)} 次请求日期未知`,
            `${full(value?.unknownRequests)} undated requests`,
          );

  if (alertBtn) {
    alertBtn.hidden = false;
    alertBtn.setAttribute('aria-label', summaryPill);
  }
  text('alert-label', summaryPill);

  if (alertPop) {
    alertPop.setAttribute('aria-label', w('数据完整性提示', 'Data completeness warnings'));
  }
  if (alertText) {
    const nodes: Node[] = [];
    if (hasDataGap) {
      nodes.push(
        createDomNode(
          'div',
          'alert-popover-lead',
          w('部分记录暂不可读取，用量可能不完整', 'Some records are unavailable; usage may be incomplete'),
        ),
      );
    }
    for (const line of lines) {
      nodes.push(createDomNode('div', 'alert-popover-item', line));
    }
    alertText.replaceChildren(...nodes);
  }
}

export function renderHeaderAndLabels(ctx: UsageDomContext, hostLabel: string): void {
  const { $, view, dialog, state, text, zh, w, full } = ctx;
  const value = state.value;
  if (!value) return;

  text('title', w('用量统计', 'Token usage'));
  dialog.setAttribute('aria-label', w('用量统计', 'Token usage'));
  renderSubtitle(ctx, hostLabel);
  text('overview-tab', w('活动概览', 'Activity'));
  text('details-tab', w('用量详情', 'Usage details'));
  text('ov-trend-title', w('用量趋势', 'Usage trend'));
  text('ov-trend-hint', w('单击任意柱子可联动下方模型占比', 'Click any bar to filter top models below'));
  text('ov-models-title', w('主力模型占比', 'Top models'));
  text('heat-title', w('活动热力图', 'Activity heatmap'));

  syncModelViewToggle(ctx);
  syncChartMetricToggle(ctx);
  syncHeatMetricToggle(ctx);
  syncStyleSwitcher(ctx);

  const localeBtn = $('locale');
  if (localeBtn) {
    localeBtn.dataset.activeLang = zh() ? 'zh' : 'en';
  }
  text('pricing-code', state.costCurrency === 'CNY' ? 'CNY' : 'USD');

  for (const [id, label] of [
    ['refresh', w('刷新用量', 'Refresh usage')],
    ['settings-trigger', w('设置与偏好', 'Settings & preferences')],
    ['close', w('关闭', 'Close')],
    ['ov-locked-clear', w('清除日期筛选', 'Clear date filter')],
    ['heat-prev', w('前移热力图窗口', 'Earlier weeks')],
    ['heat-next', w('后移热力图窗口', 'Later weeks')],
    ['heat-reset', w('回到最新 16 周', 'Return to latest 16 weeks')],
  ] as const) {
    const btn = $(id);
    if (btn) {
      btn.setAttribute('aria-label', label);
      btn.title = label;
    }
  }

  text('heat-expand-label', state.heatExpanded ? w('收起', 'Collapse') : w('展开全年', 'Full year'));
  text('less', w('少', 'Less'));
  text('more', w('多', 'More'));
  text(
    'selection-details',
    state.heatMode === 'week' ? w('查看当周详情 →', 'View week →') : w('查看当日详情 →', 'View day →'),
  );
  text('add-manual-label', w('录入远程用量', 'Add remote usage'));

  for (const b of view.querySelectorAll<HTMLElement>('[data-trend-metric]')) {
    const mode = b.dataset.trendMetric;
    b.textContent = mode === 'cost' ? w('成本', 'Cost') : w('Token', 'Tokens');
    b.setAttribute('aria-pressed', String(mode === state.trendMetric));
  }
  const rangeLabels: Record<string, string> = {
    '30d': w('近30天', '30d'),
    month: w('本月', 'Month'),
    all: w('全部', 'All'),
  };
  for (const b of view.querySelectorAll<HTMLElement>('[data-ov-range]')) {
    const key = b.dataset.ovRange || '';
    b.textContent = rangeLabels[key] || key;
    b.setAttribute('aria-pressed', String(key === state.overviewRange));
  }
  for (const b of view.querySelectorAll<HTMLElement>('[data-ov-model-sort]')) {
    const mode = b.dataset.ovModelSort;
    b.textContent = mode === 'cost' ? w('按成本', 'Cost') : w('按 Token', 'Tokens');
    b.setAttribute('aria-pressed', String(mode === state.overviewModelSort));
  }
  for (const b of view.querySelectorAll<HTMLElement>('[data-heat]')) {
    b.textContent = b.dataset.heat === 'day' ? w('每天', 'Daily') : w('每周', 'Weekly');
    b.setAttribute('aria-pressed', String(b.dataset.heat === state.heatMode));
  }

  text('chart-x-title', w('时间', 'Time'));
  const periodLabels: Record<string, string> = {
    day: w('天', 'Day'),
    week: w('周', 'Week'),
    month: w('月', 'Month'),
    custom: w('自定义', 'Custom'),
  };
  for (const b of view.querySelectorAll<HTMLElement>('[data-period]')) {
    b.textContent = periodLabels[b.dataset.period || ''] || '';
  }

  $('overview-tab')?.setAttribute('aria-selected', String(state.tab === 'overview'));
  $('details-tab')?.setAttribute('aria-selected', String(state.tab === 'details'));
  const ovSec = $('overview');
  const detSec = $('details');
  if (ovSec) ovSec.hidden = state.tab !== 'overview';
  if (detSec) detSec.hidden = state.tab !== 'details';

  text(
    'coverage',
    w(
      `已记录 ${full(value.requests)} 次请求${value.firstDate ? ` · 始于 ${value.firstDate}` : ''}`,
      `${full(value.requests)} requests recorded${value.firstDate ? ` · since ${value.firstDate}` : ''}`,
    ),
  );
  text(
    'timezone',
    `${value.timeZone} · ${value.syncing || (value.retryingConversations ?? 0) > 0 ? w('正在同步历史…', 'Syncing history…') : w('本地统计', 'Local usage')}`,
  );
  renderFooterAlerts(ctx);
}
