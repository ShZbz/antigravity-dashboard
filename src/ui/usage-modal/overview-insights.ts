import { hasEffectiveCustomPrices } from '../../shared/pricing.ts';
import { OVERVIEW_MODEL_QUERY, type UsageDayIndex } from './aggregator.ts';
import { createDomNode } from './dom-shell.ts';
import { renderTrendSplineOverlay } from './kpi-sparkline.ts';
import {
  aggregateDayEntries,
  buildSparkBars,
  buildTopModelDisplayRows,
  resolveOverviewRangeBounds,
  snapHeatEndMondayForDate,
  type RangeAggregate,
  type SparkBarBucket,
} from './overview-metrics.ts';
import { createOverviewSpotlightController } from './overview-spotlight.ts';
import type { UsagePalette } from './palette.ts';
import type { TooltipController } from './tooltip.ts';
import type {
  OverviewModelSort,
  OverviewRange,
  UsageDomContext,
  UsageMetricMode,
  UsagePeriod,
} from './types.ts';

export interface OverviewInsightsHandlers {
  onOpenPricing: () => void;
  onDrillDate: (from: string, to: string, period?: UsagePeriod) => void;
}

export interface OverviewInsightsController {
  render(): void;
  dispose(): void;
}

export function createOverviewInsightsController(
  ctx: UsageDomContext,
  dayIndex: UsageDayIndex,
  palette: UsagePalette,
  tooltip: TooltipController,
  handlers: OverviewInsightsHandlers,
): OverviewInsightsController {
  const { $, text, w, full, compactNum, state } = ctx;
  const spotlight = createOverviewSpotlightController(ctx, dayIndex);

  let renderedSparkBars: SparkBarBucket[] = [];
  let hoveredSparkBtn: HTMLButtonElement | null = null;
  let lastRangeAgg: RangeAggregate | null = null;
  let lastPeriodLabel = '';
  let lastEarliestDay = '';

  const showSparkBarTip = (btn: HTMLButtonElement, b: SparkBarBucket): void => {
    const dateText = b.from === b.to ? b.from : `${b.from} – ${b.to}`;
    const moneyText = b.hasPriced || b.total === 0 ? ctx.formatMoney(b.costUsd, { approx: true }) : '—';
    const primary = state.trendMetric === 'cost' ? moneyText : `${compactNum(b.total)} Token`;
    const secondary =
      state.trendMetric === 'cost'
        ? `${compactNum(b.total)} Token · ${w(`${full(b.requests)} 次请求`, `${full(b.requests)} req`)}`
        : `${moneyText} · ${w(`${full(b.requests)} 次请求`, `${full(b.requests)} req`)}`;
    const nodes: Node[] = [
      createDomNode('div', 'tip-title', dateText),
      createDomNode('strong', '', primary),
      createDomNode('div', 'muted', secondary),
    ];
    if (b.topModel) {
      const row = createDomNode('div', 'tip-model');
      const lbl = createDomNode('span');
      const dot = createDomNode('i', 'dot');
      dot.style.setProperty('--model-color', palette.modelColor(b.topModel.name, 'simple'));
      lbl.append(dot, document.createTextNode(b.topModel.name));
      const amt = createDomNode(
        'span',
        '',
        b.topModel.hasPriced ? ctx.formatMoney(b.topModel.costUsd) : compactNum(b.topModel.total),
      );
      row.append(lbl, amt);
      nodes.push(row);
    }
    tooltip.showNodes(btn, nodes);
  };

  const syncLockedBarClasses = (): void => {
    const barsEl = $('ov-spark-bars');
    if (!barsEl) return;
    const locked = state.overviewLockedRange;
    for (const node of barsEl.children) {
      const btn = node as HTMLButtonElement;
      const bFrom = btn.dataset.from || '';
      const bTo = btn.dataset.to || '';
      const isLocked = Boolean(
        locked &&
          ((bFrom === locked.from && bTo === locked.to) ||
            (locked.kind === 'day' && bFrom <= locked.from && bTo >= locked.from)),
      );
      btn.classList.toggle('is-locked', isLocked);
      btn.setAttribute('aria-pressed', String(isLocked));
    }
  };

  const renderTopModelsCol = (): void => {
    if (!state.value || !lastRangeAgg) return;
    const sort: OverviewModelSort = state.overviewModelSort || 'tokens';
    const locked = state.overviewLockedRange;
    const isLinked = Boolean(locked);

    const periodTag = $('ov-model-period-tag');
    if (periodTag) {
      periodTag.hidden = isLinked;
      periodTag.textContent = `(${lastPeriodLabel})`;
    }
    const lockedChip = $('ov-locked-chip');
    if (lockedChip) lockedChip.hidden = !isLinked;
    if (locked) text('ov-locked-label', locked.label);

    const jumpBtn = $<HTMLButtonElement>('ov-jump-details');
    if (jumpBtn) {
      jumpBtn.hidden = !isLinked;
      if (locked) {
        jumpBtn.textContent =
          locked.kind === 'week'
            ? w('查看该周详情 ↗', 'View week details ↗')
            : locked.kind === 'day'
              ? w('查看当日详情 ↗', 'View day details ↗')
              : w('查看该时段详情 ↗', 'View range details ↗');
      }
    }

    const sortSeg = $('ov-model-sort-seg');
    sortSeg?.setAttribute('aria-label', w('排序方式', 'Sort by'));
    for (const btn of sortSeg?.querySelectorAll<HTMLButtonElement>('[data-ov-model-sort]') || []) {
      const s = btn.dataset.ovModelSort as OverviewModelSort;
      btn.textContent = s === 'cost' ? w('按成本', 'Cost') : w('按 Token', 'Tokens');
      btn.setAttribute('aria-pressed', String(s === sort));
    }

    const activeAgg = locked
      ? aggregateDayEntries(dayIndex.getRangeDayCosts(locked.from, locked.to, state.customModelPrices))
      : lastRangeAgg;
    const { useCostMetric, displayRows } = buildTopModelDisplayRows(
      activeAgg,
      sort,
      w('其他模型', 'Other models'),
    );

    const ribbonFrag = document.createDocumentFragment();
    const listFrag = document.createDocumentFragment();
    const shareDenom = useCostMetric ? activeAgg.costUsd : activeAgg.total;
    const moneySuffix =
      activeAgg.hasPriced || activeAgg.total === 0
        ? ` · ${ctx.formatMoney(activeAgg.costUsd, { approx: true })}`
        : ' · —';

    if (!displayRows.length) {
      const labelPrefix = locked ? `${locked.label} ` : '';
      listFrag.append(
        createDomNode(
          'div',
          'ov-empty-note',
          w(`${labelPrefix}暂无模型调用记录`, `${labelPrefix}No model usage recorded`),
        ),
      );
      text(
        'ov-model-foot-text',
        locked
          ? `${locked.label} · 0 Token · ${w('0 次请求', '0 req')}`
          : `${lastPeriodLabel} · 0 Token`,
      );
    } else {
      for (const row of displayRows) {
        const shareVal = useCostMetric ? row.costUsd : row.total;
        const pct = shareDenom > 0 ? (shareVal / shareDenom) * 100 : 0;
        const color = row.isOther
          ? 'var(--pulse-accent-5, var(--pulse-muted))'
          : palette.modelColor(row.name, 'simple');

        if (pct > 0) {
          const seg = createDomNode('div', 'model-seg');
          seg.style.width = `${pct.toFixed(2)}%`;
          seg.style.background = color;
          seg.title = `${row.name}: ${pct.toFixed(1)}%`;
          ribbonFrag.append(seg);
        }

        const rowEl = createDomNode('div', 'model-row');
        const left = createDomNode('div', 'model-name-cell');
        const dot = createDomNode('i', 'model-dot');
        dot.style.setProperty('--model-color', color);
        const nameEl = createDomNode('span', 'model-name', row.name);
        nameEl.title = row.name;
        left.append(dot, nameEl);

        rowEl.append(
          left,
          createDomNode('span', 'model-tok num', `${compactNum(row.total)} Token`),
          createDomNode('span', 'model-cost num', row.hasPriced ? ctx.formatMoney(row.costUsd) : '—'),
          createDomNode('span', 'model-pct num', `${pct.toFixed(1)}%`),
        );
        listFrag.append(rowEl);
      }

      text(
        'ov-model-foot-text',
        locked
          ? `${locked.label} · ${compactNum(activeAgg.total)} Token · ${w(`${full(activeAgg.requests)} 次请求`, `${full(activeAgg.requests)} req`)}${moneySuffix}`
          : `${lastPeriodLabel} ${w(`共 ${activeAgg.byBase.size} 类模型`, `${activeAgg.byBase.size} models`)} · ${compactNum(activeAgg.total)} Token${moneySuffix}`,
      );
    }

    $('ov-model-ribbon')?.replaceChildren(ribbonFrag);
    $('ov-top-models')?.replaceChildren(listFrag);
  };

  const renderTrendCard = (
    agg: RangeAggregate,
    range: OverviewRange,
    from: string,
    today: string,
    spanDays: number,
  ): void => {
    const isCost = state.trendMetric === 'cost';
    const titleText =
      range === '30d'
        ? w('近 30 天趋势', 'Last 30 days')
        : range === 'month'
          ? w('本月趋势', 'This month')
          : w('累计趋势', 'All-time trend');
    text('ov-trend-title', titleText);

    const hasPriced = agg.hasPriced || agg.total === 0;
    const avgCost = agg.costUsd / spanDays;
    text(
      'ov-trend-summary',
      hasPriced
        ? `${w('等效 API 成本', 'Est. API cost')} ${ctx.formatMoney(agg.costUsd)} · ${w('日均', 'Avg/d')} ${ctx.formatMoney(avgCost)}`
        : `${compactNum(agg.total)} Token · ${w('暂未配置单价', 'No pricing rates')}`,
    );

    const hasCustom = hasEffectiveCustomPrices(state.customModelPrices);
    text(
      'ov-pricing-badge',
      hasCustom
        ? w(`自定义单价 · ${state.costCurrency} · 编辑`, `Custom rates · ${state.costCurrency} · Edit`)
        : w(`官方 API 等价 · ${state.costCurrency} · 编辑`, `API rates · ${state.costCurrency} · Edit`),
    );

    const metricSeg = $('ov-trend-metric-seg');
    metricSeg?.setAttribute('aria-label', w('趋势指标', 'Trend metric'));
    for (const btn of metricSeg?.querySelectorAll<HTMLButtonElement>('[data-trend-metric]') || []) {
      const m = btn.dataset.trendMetric as UsageMetricMode;
      btn.textContent = m === 'cost' ? w('成本', 'Cost') : w('Token', 'Tokens');
      btn.setAttribute('aria-pressed', String(m === state.trendMetric));
    }

    const rangeEl = $('ov-range-controls');
    rangeEl?.setAttribute('aria-label', w('概览统计周期', 'Overview range'));
    for (const btn of rangeEl?.querySelectorAll<HTMLButtonElement>('[data-ov-range]') || []) {
      const r = btn.dataset.ovRange as OverviewRange;
      btn.textContent = r === '30d' ? w('近30天', '30d') : r === 'month' ? w('本月', 'Month') : w('累计', 'All');
      btn.setAttribute('aria-pressed', String(r === range));
    }

    const bars = buildSparkBars(dayIndex, range, from, today, state.customModelPrices);
    renderedSparkBars = bars;
    hoveredSparkBtn = null;

    const vals = bars.map((b) => (isCost ? b.costUsd : b.total));
    const maxVal = Math.max(0, ...vals);
    let peakIdx = -1;
    let peakVal = 0;
    for (let i = 0; i < vals.length; i++) {
      if (vals[i] > peakVal) {
        peakVal = vals[i];
        peakIdx = i;
      }
    }

    const sparkFrag = document.createDocumentFragment();
    for (let i = 0; i < bars.length; i++) {
      const b = bars[i];
      const val = vals[i];
      const isPeak = i === peakIdx && val > 0;
      const btn = createDomNode('button', `trend-bar-btn${isPeak ? ' is-peak' : ''}`);
      btn.type = 'button';
      btn.dataset.sparkIdx = String(i);
      btn.dataset.from = b.from;
      btn.dataset.to = b.to;

      const ratio = maxVal > 0 ? val / maxVal : 0;
      const pct = val > 0 ? Math.max(7, Math.round(ratio * 100)) : 4;
      const col = createDomNode('span', `trend-bar-col${val <= 0 ? ' is-empty' : ''}`);
      col.style.height = `${pct}%`;
      btn.append(col);

      const moneyText = b.hasPriced || b.total === 0 ? ctx.formatMoney(b.costUsd, { approx: true }) : '—';
      btn.setAttribute('aria-label', `${b.label}: ${compactNum(b.total)} Token (${moneyText})`);
      sparkFrag.append(btn);
    }
    $('ov-spark-bars')?.replaceChildren(sparkFrag);
    syncLockedBarClasses();

    const peakPill = $('ov-peak-pill');
    if (peakPill) {
      if (peakIdx >= 0 && bars[peakIdx]) {
        const peak = bars[peakIdx];
        const peakPosPct = ((peakIdx + 0.5) / Math.max(1, bars.length)) * 100;
        const peakValText = isCost
          ? peak.hasPriced
            ? ctx.formatMoney(peak.costUsd)
            : '—'
          : `${compactNum(peak.total)} Token`;
        const dateTag = peak.from === peak.to ? peak.from.slice(5) : peak.label;
        peakPill.hidden = false;
        peakPill.style.left = `${Math.min(91, Math.max(11, peakPosPct)).toFixed(1)}%`;
        peakPill.textContent = `${dateTag} · ${w('峰值', 'Peak')} ${peakValText}`;
      } else {
        peakPill.hidden = true;
        peakPill.textContent = '';
      }
    }

    const splineSvg = ctx.view.getElementById('ov-trend-spline') as SVGSVGElement | null;
    if (splineSvg) renderTrendSplineOverlay(splineSvg, vals, 'ov-tr-line');

    const axisEl = $('ov-trend-axis');
    if (axisEl) {
      const axisFrag = document.createDocumentFragment();
      const sameYear = from.slice(0, 4) === today.slice(0, 4);
      const count = Math.min(5, bars.length);
      for (let k = 0; k < count; k++) {
        const idx = count === 1 ? 0 : Math.round((k / (count - 1)) * (bars.length - 1));
        const b = bars[idx];
        const lbl = b.from === b.to ? (sameYear ? b.from.slice(5) : b.from.slice(0, 7)) : b.label;
        axisFrag.append(createDomNode('span', '', lbl));
      }
      axisEl.replaceChildren(axisFrag);
    }

    const footStats = $('ov-trend-foot-stats');
    if (footStats) {
      const peakDay = isCost ? agg.peakDay || agg.peakTokenDay : agg.peakTokenDay || agg.peakDay;
      const peakDayText = peakDay
        ? `${peakDay.date.slice(5)} (${
            isCost
              ? peakDay.hasPriced
                ? ctx.formatMoney(peakDay.costUsd, { compact: true })
                : '—'
              : `${compactNum(peakDay.tokens)} Token`
          })`
        : '—';
      const mkStat = (label: string, val: string): HTMLSpanElement => {
        const s = createDomNode('span', '', `${label} `);
        s.append(createDomNode('strong', '', val));
        return s;
      };
      footStats.replaceChildren(
        mkStat(w('活跃天数', 'Active days'), `${agg.activeDays} / ${spanDays} ${w('天', 'd')}`),
        createDomNode('span', '', '·'),
        mkStat(w('峰值单日', 'Peak day'), peakDayText),
        createDomNode('span', '', '·'),
        mkStat(w('周期请求', 'Requests'), `${full(agg.requests)} ${w('次', 'req')}`),
      );
    }
    text(
      'ov-trend-hint',
      w('单击柱子联动下方模型占比 · 双击直达详情', 'Click bar to preview models · Double-click for details'),
    );
  };

  const render = (): void => {
    if (!state.value) return;
    const range: OverviewRange = state.overviewRange || '30d';
    const bounds = resolveOverviewRangeBounds(state.value, dayIndex, range, w);
    const agg = aggregateDayEntries(
      dayIndex.getRangeDayCosts(bounds.from, bounds.to, state.customModelPrices),
    );
    lastRangeAgg = agg;
    lastPeriodLabel = bounds.periodLabel;
    lastEarliestDay = bounds.earliestDay;

    spotlight.render(agg, bounds.periodLabel);
    renderTrendCard(agg, range, bounds.from, bounds.to, bounds.spanDays);
    renderTopModelsCol();
  };

  // Delegated listeners on shell elements (cleaned up in dispose)
  const pricingBadgeEl = $('ov-pricing-badge');
  const trendMetricSegEl = $('ov-trend-metric-seg');
  const rangeControlsEl = $('ov-range-controls');
  const sparkBarsEl = $('ov-spark-bars');
  const modelSortSegEl = $('ov-model-sort-seg');
  const lockedClearEl = $('ov-locked-clear');
  const jumpDetailsEl = $('ov-jump-details');

  const resolveSparkBtn = (target: EventTarget | null): HTMLButtonElement | null =>
    (target as Element | null)?.closest?.<HTMLButtonElement>('button.trend-bar-btn[data-spark-idx]') ?? null;

  const onPricingClick = (): void => handlers.onOpenPricing();
  const onTrendMetricClick = (event: MouseEvent): void => {
    const btn = (event.target as Element | null)?.closest?.<HTMLButtonElement>('[data-trend-metric]');
    if (!btn) return;
    const next: UsageMetricMode = btn.dataset.trendMetric === 'cost' ? 'cost' : 'tokens';
    if (state.trendMetric === next) return;
    state.trendMetric = next;
    render();
  };
  const onRangeClick = (event: MouseEvent): void => {
    const btn = (event.target as Element | null)?.closest?.<HTMLButtonElement>('[data-ov-range]');
    const next = btn?.dataset.ovRange as OverviewRange | undefined;
    if (!next || state.overviewRange === next) return;
    state.overviewRange = next;
    render();
  };
  const onModelSortClick = (event: MouseEvent): void => {
    const btn = (event.target as Element | null)?.closest?.<HTMLButtonElement>('[data-ov-model-sort]');
    const next = btn?.dataset.ovModelSort as OverviewModelSort | undefined;
    if (!next || state.overviewModelSort === next) return;
    state.overviewModelSort = next;
    renderTopModelsCol();
  };
  const onSparkPointerOver = (event: PointerEvent): void => {
    const btn = resolveSparkBtn(event.target);
    if (!btn || btn === hoveredSparkBtn) return;
    hoveredSparkBtn = btn;
    const bucket = renderedSparkBars[Number(btn.dataset.sparkIdx)];
    if (bucket) showSparkBarTip(btn, bucket);
  };
  const onSparkPointerOut = (event: PointerEvent): void => {
    if (!hoveredSparkBtn) return;
    const related = event.relatedTarget as Node | null;
    if (related && hoveredSparkBtn.contains(related)) return;
    hoveredSparkBtn = null;
    tooltip.hide();
  };
  const onSparkPointerLeave = (): void => {
    hoveredSparkBtn = null;
    tooltip.hide();
  };
  const onSparkFocusIn = (event: FocusEvent): void => {
    const btn = resolveSparkBtn(event.target);
    if (!btn) return;
    const bucket = renderedSparkBars[Number(btn.dataset.sparkIdx)];
    if (bucket) showSparkBarTip(btn, bucket);
  };
  const onSparkFocusOut = (): void => tooltip.hide();
  const onSparkClick = (event: MouseEvent): void => {
    // Ignore click #2 of a double-click so it never toggles off the lock before dblclick fires.
    if (event.detail >= 2) return;
    const btn = resolveSparkBtn(event.target);
    if (!btn || !state.value) return;
    const bucket = renderedSparkBars[Number(btn.dataset.sparkIdx)];
    if (!bucket) return;
    tooltip.hide();

    const cur = state.overviewLockedRange;
    if (cur && cur.from === bucket.from && cur.to === bucket.to) {
      state.overviewLockedRange = null;
      state.selected = null;
    } else {
      state.overviewLockedRange = {
        from: bucket.from,
        to: bucket.to,
        label: bucket.from === bucket.to ? bucket.from : bucket.label,
        kind: bucket.from === bucket.to ? 'day' : 'bucket',
      };
      state.selected = dayIndex.totals(bucket.from, bucket.to, OVERVIEW_MODEL_QUERY);
      state.anchor = bucket.from;
      state.year = bucket.from.slice(0, 4);
      state.heatEndMonday = snapHeatEndMondayForDate(
        bucket.from,
        lastEarliestDay || state.value.today,
        state.value.today,
      );
    }
    syncLockedBarClasses();
    renderTopModelsCol();
    ctx.syncOverviewLink?.('trend');
  };
  const onSparkDblClick = (event: MouseEvent): void => {
    const btn = resolveSparkBtn(event.target);
    if (!btn) return;
    const bucket = renderedSparkBars[Number(btn.dataset.sparkIdx)];
    if (!bucket) return;
    tooltip.hide();
    const drillPeriod: UsagePeriod = bucket.from === bucket.to ? 'day' : 'custom';
    if (drillPeriod === 'custom') {
      state.customStart = bucket.from;
      state.customEnd = bucket.to;
    }
    handlers.onDrillDate(bucket.from, bucket.to, drillPeriod);
  };
  const onLockedClearClick = (): void => {
    if (!state.overviewLockedRange) return;
    state.overviewLockedRange = null;
    state.selected = null;
    syncLockedBarClasses();
    renderTopModelsCol();
    ctx.syncOverviewLink?.('models');
  };
  const onJumpDetailsClick = (): void => {
    const locked = state.overviewLockedRange;
    if (!locked) return;
    tooltip.hide();
    if (locked.kind === 'day') {
      handlers.onDrillDate(locked.from, locked.to, 'day');
    } else if (locked.kind === 'week') {
      handlers.onDrillDate(locked.from, locked.to, 'week');
    } else {
      state.customStart = locked.from;
      state.customEnd = locked.to;
      handlers.onDrillDate(locked.from, locked.to, 'custom');
    }
  };

  pricingBadgeEl?.addEventListener('click', onPricingClick);
  trendMetricSegEl?.addEventListener('click', onTrendMetricClick);
  rangeControlsEl?.addEventListener('click', onRangeClick);
  modelSortSegEl?.addEventListener('click', onModelSortClick);
  sparkBarsEl?.addEventListener('pointerover', onSparkPointerOver);
  sparkBarsEl?.addEventListener('pointerout', onSparkPointerOut);
  sparkBarsEl?.addEventListener('pointerleave', onSparkPointerLeave);
  sparkBarsEl?.addEventListener('focusin', onSparkFocusIn);
  sparkBarsEl?.addEventListener('focusout', onSparkFocusOut);
  sparkBarsEl?.addEventListener('click', onSparkClick);
  sparkBarsEl?.addEventListener('dblclick', onSparkDblClick);
  lockedClearEl?.addEventListener('click', onLockedClearClick);
  jumpDetailsEl?.addEventListener('click', onJumpDetailsClick);

  return {
    render,
    dispose() {
      spotlight.dispose();
      pricingBadgeEl?.removeEventListener('click', onPricingClick);
      trendMetricSegEl?.removeEventListener('click', onTrendMetricClick);
      rangeControlsEl?.removeEventListener('click', onRangeClick);
      modelSortSegEl?.removeEventListener('click', onModelSortClick);
      sparkBarsEl?.removeEventListener('pointerover', onSparkPointerOver);
      sparkBarsEl?.removeEventListener('pointerout', onSparkPointerOut);
      sparkBarsEl?.removeEventListener('pointerleave', onSparkPointerLeave);
      sparkBarsEl?.removeEventListener('focusin', onSparkFocusIn);
      sparkBarsEl?.removeEventListener('focusout', onSparkFocusOut);
      sparkBarsEl?.removeEventListener('click', onSparkClick);
      sparkBarsEl?.removeEventListener('dblclick', onSparkDblClick);
      lockedClearEl?.removeEventListener('click', onLockedClearClick);
      jumpDetailsEl?.removeEventListener('click', onJumpDetailsClick);
      renderedSparkBars = [];
      hoveredSparkBtn = null;
      lastRangeAgg = null;
    },
  };
}
