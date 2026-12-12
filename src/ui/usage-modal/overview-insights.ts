import { addDays, type UsageDayIndex } from './aggregator.ts';
import { createDomNode } from './dom-shell.ts';
import {
  aggregateDayEntries,
  buildSparkBars,
  buildTopModelDisplayRows,
  daysBetweenInclusive,
  type RangeAggregate,
  type SparkBarBucket,
} from './overview-metrics.ts';
import type { UsagePalette } from './palette.ts';
import type { TooltipController } from './tooltip.ts';
import type { OverviewModelSort, OverviewRange, UsageDomContext, UsagePeriod } from './types.ts';

export interface OverviewInsightsHandlers {
  onOpenPricing: () => void;
  onDrillDate: (from: string, to: string, period?: UsagePeriod) => void;
}

export interface OverviewInsightsController {
  render(): void;
  dispose(): void;
}

function idNode<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  id: string,
  cls = '',
  txt?: string,
): HTMLElementTagNameMap[K] {
  const node = createDomNode(tag, cls, txt);
  node.id = id;
  return node;
}

export function createOverviewInsightsController(
  ctx: UsageDomContext,
  dayIndex: UsageDayIndex,
  palette: UsagePalette,
  tooltip: TooltipController,
  handlers: OverviewInsightsHandlers,
): OverviewInsightsController {
  const { $, text, w, full, compactNum, state } = ctx;
  let mounted = false;
  let renderedSparkBars: SparkBarBucket[] = [];
  let hoveredSparkBtn: HTMLButtonElement | null = null;
  let lastAgg: RangeAggregate | null = null;
  let lastPeriodLabel = '';

  const showSparkBarTip = (btn: HTMLButtonElement, b: SparkBarBucket): void => {
    const dateText = b.from === b.to ? b.from : `${b.from} – ${b.to}`;
    const moneyText = b.hasPriced || b.total === 0 ? ctx.formatMoney(b.costUsd, { approx: true }) : '—';
    const nodes: Node[] = [
      createDomNode('div', 'tip-title', dateText),
      createDomNode('strong', '', moneyText),
      createDomNode('div', 'muted', `${compactNum(b.total)} Token · ${w(`${full(b.requests)} 次请求`, `${full(b.requests)} req`)}`),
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

  const renderTopModelsCard = (agg: RangeAggregate, periodLabel: string): void => {
    const sort: OverviewModelSort = state.overviewModelSort || 'cost';
    text('ov-model-heading', w('主力模型占比', 'Top Models'));
    text('ov-model-period-tag', periodLabel);
    const sortEl = $('ov-model-sort-controls');
    sortEl?.setAttribute('aria-label', w('排序方式', 'Sort by'));
    for (const btn of sortEl?.querySelectorAll<HTMLButtonElement>('[data-ov-model-sort]') || []) {
      const s = btn.dataset.ovModelSort as OverviewModelSort;
      btn.textContent = s === 'cost' ? w('按成本', 'Cost') : w('按 Token', 'Tokens');
      btn.setAttribute('aria-pressed', String(s === sort));
    }

    const { useCostMetric, displayRows } = buildTopModelDisplayRows(agg, sort, w('其他模型', 'Other models'));
    const barFrag = document.createDocumentFragment();
    const listFrag = document.createDocumentFragment();
    const shareDenom = useCostMetric ? agg.costUsd : agg.total;

    if (!displayRows.length) {
      listFrag.append(createDomNode('div', 'ov-empty-note', w('该周期暂无模型调用记录', 'No model usage in this range')));
    } else {
      for (const row of displayRows) {
        const shareVal = useCostMetric ? row.costUsd : row.total;
        const pct = shareDenom > 0 ? (shareVal / shareDenom) * 100 : 0;
        const color = row.isOther ? 'var(--pulse-muted)' : palette.modelColor(row.name, 'simple');

        if (pct > 0) {
          const seg = createDomNode('div', 'ov-model-seg');
          seg.style.width = `${pct.toFixed(2)}%`;
          seg.style.background = color;
          seg.title = `${row.name}: ${pct.toFixed(1)}%`;
          barFrag.append(seg);
        }

        const rowEl = createDomNode('div', 'ov-model-row');
        const left = createDomNode('div', 'ov-model-name-wrap');
        const dot = createDomNode('i', 'dot');
        dot.style.setProperty('--model-color', color);
        const nameEl = createDomNode('span', 'ov-model-name', row.name);
        nameEl.title = row.name;
        left.append(dot, nameEl);

        const right = createDomNode('div', 'ov-model-stats');
        right.append(
          createDomNode('span', 'ov-model-tok', `${compactNum(row.total)} Token`),
          createDomNode('span', 'ov-model-cost', row.hasPriced ? ctx.formatMoney(row.costUsd) : '—'),
          createDomNode('span', 'ov-model-pct', `${pct.toFixed(1)}%`),
        );
        rowEl.append(left, right);
        listFrag.append(rowEl);
      }
    }
    $('ov-model-bar')?.replaceChildren(barFrag);
    $('ov-model-list')?.replaceChildren(listFrag);
  };

  const ensureMounted = (): boolean => {
    const host = $('overview-insights');
    if (!host) return false;
    if (mounted && host.children.length > 0) return true;

    // Band A: Cost Estimation Trend Card
    const costCard = idNode('article', 'ov-cost-card', 'ov-card ov-cost-card');
    const costHead = createDomNode('div', 'ov-card-head');
    const costTitleGroup = createDomNode('div', 'ov-card-title-group');
    const pricingBadge = idNode('button', 'ov-pricing-badge', 'ov-pricing-badge');
    pricingBadge.type = 'button';
    pricingBadge.addEventListener('click', () => handlers.onOpenPricing());
    costTitleGroup.append(idNode('h2', 'ov-cost-heading'), pricingBadge);

    const rangeControls = idNode('div', 'ov-range-controls', 'seg ov-seg');
    rangeControls.setAttribute('role', 'group');
    for (const rangeVal of ['30d', 'month', 'all'] as const) {
      const btn = createDomNode('button');
      btn.type = 'button';
      btn.dataset.ovRange = rangeVal;
      btn.addEventListener('click', () => {
        if (state.overviewRange === rangeVal) return;
        state.overviewRange = rangeVal;
        render();
      });
      rangeControls.append(btn);
    }
    costHead.append(costTitleGroup, rangeControls);

    const costBody = createDomNode('div', 'ov-cost-body');
    const costLeft = createDomNode('div', 'ov-cost-left');
    costLeft.append(
      idNode('div', 'ov-cost-total', 'ov-cost-total'),
      idNode('div', 'ov-cost-period-lbl', 'ov-cost-sub'),
      idNode('div', 'ov-cost-meta', 'ov-cost-meta'),
    );

    const costCenter = createDomNode('div', 'ov-cost-center');
    const sparkBars = idNode('div', 'ov-spark-bars', 'ov-cost-bars');
    const resolveSparkBtn = (target: EventTarget | null): HTMLButtonElement | null =>
      (target as Element | null)?.closest?.<HTMLButtonElement>('button.ov-spark-bar[data-spark-idx]') ?? null;
    sparkBars.addEventListener('pointerover', (event) => {
      const btn = resolveSparkBtn(event.target);
      if (!btn || btn === hoveredSparkBtn) return;
      hoveredSparkBtn = btn;
      const bucket = renderedSparkBars[Number(btn.dataset.sparkIdx)];
      if (bucket) showSparkBarTip(btn, bucket);
    });
    sparkBars.addEventListener('pointerout', (event) => {
      if (!hoveredSparkBtn) return;
      const related = event.relatedTarget as Node | null;
      if (related && hoveredSparkBtn.contains(related)) return;
      hoveredSparkBtn = null;
      tooltip.hide();
    });
    sparkBars.addEventListener('pointerleave', () => {
      hoveredSparkBtn = null;
      tooltip.hide();
    });
    sparkBars.addEventListener('focusin', (event) => {
      const btn = resolveSparkBtn(event.target);
      if (!btn) return;
      const bucket = renderedSparkBars[Number(btn.dataset.sparkIdx)];
      if (bucket) showSparkBarTip(btn, bucket);
    });
    sparkBars.addEventListener('focusout', () => tooltip.hide());
    sparkBars.addEventListener('click', (event) => {
      const btn = resolveSparkBtn(event.target);
      if (!btn) return;
      const bucket = renderedSparkBars[Number(btn.dataset.sparkIdx)];
      if (!bucket) return;
      tooltip.hide();
      handlers.onDrillDate(bucket.from, bucket.to, bucket.period);
    });

    const sparkFoot = createDomNode('div', 'ov-spark-foot');
    const hintWrap = createDomNode('span', 'ov-spark-hint-wrap');
    hintWrap.append(createDomNode('span', 'ov-spark-hint-dot'), idNode('span', 'ov-spark-hint', 'ov-spark-hint'));
    sparkFoot.append(
      idNode('span', 'ov-spark-start'),
      hintWrap,
      idNode('span', 'ov-spark-end'),
    );
    costCenter.append(sparkBars, sparkFoot);

    const costRight = createDomNode('div', 'ov-cost-right ov-today-tile');
    costRight.append(
      idNode('div', 'ov-today-lbl', 'ov-cost-sub'),
      idNode('div', 'ov-today-cost', 'ov-today-cost'),
      idNode('div', 'ov-today-sub', 'ov-cost-meta'),
    );

    costBody.append(costLeft, costCenter, costRight);
    costCard.append(costHead, costBody);

    // Band B: Dual Bento Grid
    const bentoGrid = createDomNode('div', 'ov-bento-grid');

    // Left Card: Top Models Share
    const modelCard = idNode('article', 'ov-model-card', 'ov-card ov-model-card');
    const modelHead = createDomNode('div', 'ov-card-head');
    const modelTitleGroup = createDomNode('div', 'ov-card-title-group');
    modelTitleGroup.append(idNode('h2', 'ov-model-heading'), idNode('span', 'ov-model-period-tag', 'ov-period-tag'));

    const modelSortControls = idNode('div', 'ov-model-sort-controls', 'seg ov-seg ov-seg-sm');
    modelSortControls.setAttribute('role', 'group');
    for (const sortVal of ['cost', 'tokens'] as const) {
      const btn = createDomNode('button');
      btn.type = 'button';
      btn.dataset.ovModelSort = sortVal;
      btn.addEventListener('click', () => {
        if (state.overviewModelSort === sortVal) return;
        state.overviewModelSort = sortVal;
        if (lastAgg) renderTopModelsCard(lastAgg, lastPeriodLabel);
        else render();
      });
      modelSortControls.append(btn);
    }
    modelHead.append(modelTitleGroup, modelSortControls);
    modelCard.append(modelHead, idNode('div', 'ov-model-bar', 'ov-model-bar'), idNode('div', 'ov-model-list', 'ov-model-list'));

    // Right Card: Cache Efficiency & Activity
    const effCard = idNode('article', 'ov-eff-card', 'ov-card ov-eff-card');
    const effTop = createDomNode('div');
    const effHead = createDomNode('div', 'ov-card-head');
    effHead.append(idNode('h2', 'ov-eff-heading'), idNode('span', 'ov-eff-period-tag', 'ov-period-tag'));

    const effTiles = createDomNode('div', 'ov-eff-tiles');
    const tileRate = createDomNode('div', 'ov-eff-tile');
    const progTrack = createDomNode('div', 'ov-progress-track');
    progTrack.append(idNode('div', 'ov-cache-progress', 'ov-progress-fill'));
    tileRate.append(
      idNode('div', 'ov-lbl-cache-rate', 'ov-tile-label'),
      idNode('div', 'ov-cache-rate', 'ov-tile-val'),
      progTrack,
      idNode('div', 'ov-cache-ratio', 'ov-tile-sub'),
    );

    const tileSaved = createDomNode('div', 'ov-eff-tile');
    const savedValRow = createDomNode('div', 'ov-saved-val-row');
    savedValRow.append(
      idNode('div', 'ov-cache-saved', 'ov-tile-val ov-tile-success'),
      idNode('span', 'ov-saved-pct-badge', 'ov-saved-badge'),
    );
    const savedSubRow = createDomNode('div', 'ov-tile-sub-row');
    savedSubRow.append(
      idNode('span', 'ov-without-cache', 'ov-tile-sub'),
      idNode('span', 'ov-discount-pct', 'ov-tile-sub'),
    );
    tileSaved.append(
      idNode('div', 'ov-lbl-cache-saved', 'ov-tile-label'),
      savedValRow,
      savedSubRow,
    );

    effTiles.append(tileRate, tileSaved);
    effTop.append(effHead, effTiles);

    const effGrid = createDomNode('div', 'ov-eff-grid');
    for (const [lblId, valId] of [
      ['ov-lbl-active-days', 'ov-active-days'],
      ['ov-lbl-peak-day', 'ov-peak-day'],
      ['ov-lbl-req-count', 'ov-req-count'],
    ] as const) {
      const cell = createDomNode('div', 'ov-eff-cell');
      cell.append(idNode('div', lblId, 'ov-micro-label'), idNode('div', valId, 'ov-micro-val'));
      effGrid.append(cell);
    }

    effCard.append(effTop, effGrid);
    bentoGrid.append(modelCard, effCard);
    host.replaceChildren(costCard, bentoGrid);
    mounted = true;
    return true;
  };

  const render = (): void => {
    if (!state.value || !ensureMounted()) return;
    const today = state.value.today;
    const earliestDay = state.value.firstDate || dayIndex.sortedDays[0]?.date || today;
    const range: OverviewRange = state.overviewRange || '30d';
    const from =
      range === '30d'
        ? addDays(today, -29)
        : range === 'month'
          ? `${today.slice(0, 7)}-01`
          : earliestDay <= today
            ? earliestDay
            : today;
    const spanDays = daysBetweenInclusive(from, today);
    const periodLabel =
      range === '30d'
        ? w('近 30 天', 'Last 30 days')
        : range === 'month'
          ? w('本月', 'This month')
          : w('累计全部', 'All time');

    const agg = aggregateDayEntries(dayIndex.getRangeDayCosts(from, today, state.customModelPrices));
    const todayEntry = dayIndex.getDayCost(today, state.customModelPrices);
    lastAgg = agg;
    lastPeriodLabel = periodLabel;
    const hasCustom = Object.keys(state.customModelPrices || {}).length > 0;

    text('ov-cost-heading', w('成本估算', 'Estimated API Cost'));
    text(
      'ov-pricing-badge',
      hasCustom
        ? w(`自定义单价 · ${state.costCurrency} · 编辑`, `Custom rates · ${state.costCurrency} · Edit`)
        : w(`官方 API 等价 · ${state.costCurrency} · 编辑单价`, `Official API rates · ${state.costCurrency} · Edit`),
    );

    const rangeEl = $('ov-range-controls');
    rangeEl?.setAttribute('aria-label', w('概览统计周期', 'Overview range'));
    for (const btn of rangeEl?.querySelectorAll<HTMLButtonElement>('[data-ov-range]') || []) {
      const r = btn.dataset.ovRange as OverviewRange;
      btn.textContent = r === '30d' ? w('近 30 天', '30d') : r === 'month' ? w('本月', 'Month') : w('累计', 'All');
      btn.setAttribute('aria-pressed', String(r === range));
    }

    const totalCostText = agg.hasPriced || agg.total === 0 ? ctx.formatMoney(agg.costUsd) : '—';
    const avgDaily = agg.costUsd / spanDays;
    text('ov-cost-total', totalCostText);
    text('ov-cost-period-lbl', periodLabel);
    text(
      'ov-cost-meta',
      agg.hasPriced || agg.total === 0
        ? `${w('日均', 'Avg/d')} ${ctx.formatMoney(avgDaily)} · ${w('缓存已省', 'Cache saved')} ${ctx.formatMoney(agg.cacheSavingsUsd, { compact: true })}`
        : w('所选周期模型暂未配置单价', 'No pricing rates configured for models in range'),
    );

    const todayTok = (todayEntry?.total || 0) || state.value.todayTokens || 0;
    const todayHasPriced = todayEntry?.hasPriced ?? false;
    const todayCostUsd = todayEntry?.costUsd ?? 0;
    text('ov-today-lbl', w('近 1 天', 'Last 24h'));
    text('ov-today-cost', todayHasPriced || todayTok === 0 ? ctx.formatMoney(todayCostUsd) : '—');
    text('ov-today-sub', `${w('估算值', 'Estimated')} · ${compactNum(todayTok)} Token`);

    const bars = buildSparkBars(dayIndex, range, from, today, state.customModelPrices);
    renderedSparkBars = bars;
    hoveredSparkBtn = null;
    const maxCost = Math.max(0, ...bars.map((b) => b.costUsd));
    const maxTok = Math.max(0, ...bars.map((b) => b.total));
    const useCostScale = maxCost > 0;
    let peakIdx = -1;
    let peakVal = 0;
    for (let i = 0; i < bars.length; i++) {
      const val = useCostScale ? bars[i].costUsd : bars[i].total;
      if (val > peakVal) {
        peakVal = val;
        peakIdx = i;
      }
    }
    const sparkFrag = document.createDocumentFragment();
    for (let i = 0; i < bars.length; i++) {
      const b = bars[i];
      const btn = createDomNode('button', 'ov-spark-bar');
      btn.type = 'button';
      btn.dataset.sparkIdx = String(i);
      btn.dataset.from = b.from;
      btn.dataset.to = b.to;
      const val = useCostScale ? b.costUsd : b.total;
      const denom = useCostScale ? maxCost : maxTok;
      const ratio = denom > 0 ? val / denom : 0;
      const pct = val > 0 ? Math.max(8, Math.round(ratio * 100)) : 4;
      const isPeak = i === peakIdx && val > 0;
      const fill = createDomNode(
        'span',
        val > 0 ? (isPeak ? 'ov-spark-fill is-peak' : 'ov-spark-fill') : 'ov-spark-fill is-empty',
      );
      fill.style.height = `${pct}%`;
      if (val > 0 && !isPeak) fill.style.opacity = (0.42 + ratio * 0.58).toFixed(2);
      btn.append(fill);

      const dateText = b.from === b.to ? b.from : `${b.from} – ${b.to}`;
      const moneyText = b.hasPriced || b.total === 0 ? ctx.formatMoney(b.costUsd, { approx: true }) : '—';
      btn.setAttribute('aria-label', `${dateText}: ${moneyText} (${compactNum(b.total)} Token)`);
      sparkFrag.append(btn);
    }
    $('ov-spark-bars')?.replaceChildren(sparkFrag);
    const sameYear = from.slice(0, 4) === today.slice(0, 4);
    text('ov-spark-start', sameYear ? from.slice(5) : from.slice(0, 7));
    text('ov-spark-hint', w('悬停查看单日明细 · 点击柱子下钻', 'Hover for daily details · Click bar to drill down'));
    text('ov-spark-end', sameYear ? today.slice(5) : today.slice(0, 7));

    renderTopModelsCard(agg, periodLabel);

    text('ov-eff-heading', w('缓存效率与活跃', 'Cache Efficiency & Activity'));
    text('ov-eff-period-tag', periodLabel);
    text('ov-lbl-cache-rate', w('缓存命中率', 'Cache Hit Rate'));
    text('ov-lbl-cache-saved', w('缓存省钱额', 'Cache Savings'));
    text('ov-lbl-active-days', w('活跃天数', 'Active Days'));
    text('ov-lbl-peak-day', w('峰值单日', 'Peak Day'));
    text('ov-lbl-req-count', w('周期请求', 'Requests'));

    const totalInput = agg.uncached + agg.cacheRead + agg.cacheWrite;
    const hitRate = totalInput > 0 ? (agg.cacheRead / totalInput) * 100 : 0;
    const payRatio = agg.withoutCacheUsd > 0 ? (agg.costUsd / agg.withoutCacheUsd) * 100 : 100;
    const savedPct = agg.withoutCacheUsd > 0 ? Math.max(0, (agg.cacheSavingsUsd / agg.withoutCacheUsd) * 100) : 0;

    text('ov-cache-rate', totalInput > 0 ? `${hitRate.toFixed(1)}%` : '—');
    const prog = $('ov-cache-progress');
    if (prog) prog.style.width = `${Math.min(100, Math.max(0, hitRate)).toFixed(1)}%`;
    text('ov-cache-ratio', `${w('读', 'Read')} ${compactNum(agg.cacheRead)} / ${w('输入', 'In')} ${compactNum(totalInput)}`);

    text(
      'ov-cache-saved',
      agg.hasPriced || agg.total === 0 ? ctx.formatMoney(agg.cacheSavingsUsd, { compact: true }) : '—',
    );
    const savedBadge = $('ov-saved-pct-badge');
    if (savedBadge) {
      if (agg.withoutCacheUsd > 0 && savedPct > 0) {
        savedBadge.hidden = false;
        savedBadge.textContent = `${w('节省', 'Saved')} ${savedPct.toFixed(1)}%`;
      } else {
        savedBadge.hidden = true;
        savedBadge.textContent = '';
      }
    }
    text(
      'ov-without-cache',
      agg.hasPriced || agg.total === 0
        ? `${w('无缓存原价', 'No-cache')} ${ctx.formatMoney(agg.withoutCacheUsd, { compact: true })}`
        : w('暂无已定价模型', 'No priced models'),
    );
    text(
      'ov-discount-pct',
      agg.withoutCacheUsd > 0
        ? `· ${w('实际仅付', 'Paid')} ${payRatio.toFixed(1)}%`
        : w('无缓存对比数据', 'No cache baseline'),
    );

    text('ov-active-days', `${agg.activeDays} / ${spanDays} ${w('天', 'd')}`);
    text(
      'ov-peak-day',
      agg.peakDay
        ? `${agg.peakDay.date.slice(5)} · ${agg.peakDay.hasPriced ? ctx.formatMoney(agg.peakDay.costUsd, { compact: true }) : compactNum(agg.peakDay.tokens)}`
        : '—',
    );
    text('ov-req-count', `${full(agg.requests)} ${w('次', 'req')}`);
  };

  ensureMounted();

  return {
    render,
    dispose() {
      mounted = false;
      renderedSparkBars = [];
      hoveredSparkBtn = null;
      lastAgg = null;
    },
  };
}
