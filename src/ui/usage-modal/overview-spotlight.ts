import { addDays, startOfWeek, type UsageDayIndex } from './aggregator.ts';
import { createDomNode } from './dom-shell.ts';
import {
  computeKpiTrends,
  renderCacheRingSvg,
  renderSpotlightWaveSvg,
  type KpiDeltaTone,
} from './kpi-sparkline.ts';
import {
  aggregateDayEntries,
  buildSparkBars,
  daysBetweenInclusive,
  type RangeAggregate,
} from './overview-metrics.ts';
import type { OverviewFocusKey, UsageDomContext } from './types.ts';

export interface OverviewSpotlightController {
  render(rangeAgg: RangeAggregate, rangePeriodLabel: string): void;
  dispose(): void;
}

const FOCUS_PRIORITY: readonly OverviewFocusKey[] = ['today', 'week', 'month', 'total', 'cache'];

interface FocusMeta {
  key: OverviewFocusKey;
  label: string;
  date: string;
  heroVal: string;
  heroUnit: string;
  moneyText: string;
  deltaText: string;
  deltaTone: KpiDeltaTone;
  deltaTitle?: string;
  chips: string[];
  compactVal: string;
  compactSubPrefix: string;
  compactDeltaText?: string;
  compactDeltaTone?: KpiDeltaTone;
  compactDeltaTitle?: string;
  series?: number[];
  axis?: string[];
  isCache?: boolean;
  hitRate?: number;
  hasCacheInput?: boolean;
  cacheReadText?: string;
  totalInputText?: string;
  savedMoneyText?: string;
  savedPctText?: string;
  noCacheMoneyText?: string;
  paidPctText?: string;
  hasCachePriced?: boolean;
}

function pickAxisLabels(labels: readonly string[], maxCount = 5): string[] {
  if (labels.length <= maxCount) return [...labels];
  const out: string[] = [];
  for (let k = 0; k < maxCount; k++) {
    const idx = Math.round((k / (maxCount - 1)) * (labels.length - 1));
    out.push(labels[idx]);
  }
  return out;
}

function formatMoneyOrDash(
  ctx: UsageDomContext,
  usd: number,
  hasPriced: boolean,
  totalTokens: number,
  opts?: { compact?: boolean; approx?: boolean },
): string {
  if (!hasPriced && totalTokens > 0) return ctx.formatMoney(0, { unpriced: true });
  return ctx.formatMoney(usd, opts);
}

function makeDeltaNode(text: string, tone: KpiDeltaTone, title?: string): HTMLSpanElement {
  const classes: string[] = [];
  if (tone === 'down') classes.push('delta-coral');
  else if (tone === 'up') classes.push('delta-up');
  else classes.push('delta-flat');
  if (title) classes.push('delta-tip');
  const el = createDomNode('span', classes.join(' '), text);
  if (title) el.title = title;
  return el;
}

export function createOverviewSpotlightController(
  ctx: UsageDomContext,
  dayIndex: UsageDayIndex,
): OverviewSpotlightController {
  const { $, w, zh, full, compactNum, state } = ctx;
  let lastRangeAgg: RangeAggregate | null = null;
  let lastPeriodLabel = '';
  let activeAnimations: Animation[] = [];
  let swapEpoch = 0;

  const cancelAnimations = (): void => {
    for (const anim of activeAnimations) {
      try {
        anim.cancel();
      } catch {
        // Ignore animation cancel errors on detached nodes.
      }
    }
    activeAnimations = [];
  };

  const buildFocusMetas = (rangeAgg: RangeAggregate, rangePeriodLabel: string): Record<OverviewFocusKey, FocusMeta> => {
    const value = state.value!;
    const today = value.today;
    const earliestDay = value.firstDate || dayIndex.sortedDays[0]?.date || today;
    const safeEarliest = earliestDay && earliestDay <= today ? earliestDay : today;
    const [todayTrend, weekTrend, monthTrend] = computeKpiTrends(value, dayIndex, w);

    // 1. Today
    const todayEntry = dayIndex.getDayCost(today, state.customModelPrices);
    const todayTokens = value.todayTokens || todayEntry?.total || 0;
    const todayHasPriced = Boolean(todayEntry?.hasPriced || todayTokens === 0);
    const todayCostUsd = todayEntry?.costUsd ?? 0;
    const todayReqs = todayEntry?.requests ?? 0;
    const todayMoney = formatMoneyOrDash(ctx, todayCostUsd, todayHasPriced, todayTokens, { approx: true });
    let todayTopChip = w('今日暂无调用', 'No calls today');
    if (todayEntry?.topBaseModel && todayEntry.total > 0) {
      const share = Math.round((todayEntry.topBaseModel.total / todayEntry.total) * 100);
      todayTopChip = w(
        `主力 ${todayEntry.topBaseModel.name} (${share}%)`,
        `Top ${todayEntry.topBaseModel.name} (${share}%)`,
      );
    }

    // 2. Week (Mon..Sun)
    const weekStart = startOfWeek(today);
    const weekEnd = addDays(weekStart, 6);
    const weekAgg = aggregateDayEntries(dayIndex.getRangeDayCosts(weekStart, today, state.customModelPrices));
    const weekTokens = value.weekTokens || weekAgg.total;
    const weekHasPriced = Boolean(weekAgg.hasPriced || weekTokens === 0);
    const weekMoney = formatMoneyOrDash(ctx, weekAgg.costUsd, weekHasPriced, weekTokens, { approx: true });

    // 3. Month (1..today)
    const monthStart = `${today.slice(0, 7)}-01`;
    const elapsedMonthDays = Math.max(1, Number(today.slice(8, 10)) || 1);
    const monthAgg = aggregateDayEntries(dayIndex.getRangeDayCosts(monthStart, today, state.customModelPrices));
    const monthTokens = value.monthTokens || monthAgg.total;
    const monthHasPriced = Boolean(monthAgg.hasPriced || monthTokens === 0);
    const monthMoney = formatMoneyOrDash(ctx, monthAgg.costUsd, monthHasPriced, monthTokens, { approx: true });
    const monthDateLabels: string[] = [];
    for (let d = monthStart; d <= today; d = addDays(d, 1)) monthDateLabels.push(d.slice(5));
    const monthPeak = monthAgg.peakTokenDay || monthAgg.peakDay;
    const monthChips: string[] = [
      w(`活跃 ${monthAgg.activeDays} / ${elapsedMonthDays} 天`, `Active ${monthAgg.activeDays}/${elapsedMonthDays}d`),
    ];
    if (monthPeak) {
      const peakVal = monthPeak.hasPriced
        ? ctx.formatMoney(monthPeak.costUsd, { compact: true })
        : compactNum(monthPeak.tokens);
      monthChips.push(`${w('峰值', 'Peak')} ${monthPeak.date.slice(5)} · ${peakVal}`);
    }
    monthChips.push(`${w('日均', 'Avg/d')} ${compactNum(monthTokens / elapsedMonthDays)}`);

    // 4. Total (All-time)
    const allAgg = aggregateDayEntries(dayIndex.getRangeDayCosts(safeEarliest, today, state.customModelPrices));
    const totalTokens = value.totalTokens || allAgg.total;
    const allHasPriced = Boolean(allAgg.hasPriced || totalTokens === 0);
    const allMoney = formatMoneyOrDash(ctx, allAgg.costUsd, allHasPriced, totalTokens, { approx: true });
    const totalReqs = Math.max(allAgg.requests, value.requests || 0);
    const totalSpan = daysBetweenInclusive(safeEarliest, today);
    const allBars = buildSparkBars(dayIndex, 'all', safeEarliest, today, state.customModelPrices);
    const allSeries = allBars.map((b) => b.total);
    const allAxis = pickAxisLabels(
      allBars.map((b) => (b.from.slice(0, 4) === today.slice(0, 4) ? b.from.slice(5) : b.from.slice(0, 7))),
      5,
    );
    let topAllName = '';
    let topAllTok = -1;
    for (const [name, stat] of allAgg.byBase.entries()) {
      if (stat.total > topAllTok) {
        topAllTok = stat.total;
        topAllName = name;
      }
    }
    const allChips = [
      w(`跨度 ${totalSpan} 天`, `${totalSpan}d span`),
      topAllName ? w(`主力 ${topAllName}`, `Top ${topAllName}`) : w('本地账本', 'Local ledger'),
      w('本地账本实时汇总', 'Local ledger live'),
    ];

    // 5. Cache efficiency — follows Row 2 state.overviewRange (30d / month / all)
    const totalInput = rangeAgg.uncached + rangeAgg.cacheRead + rangeAgg.cacheWrite;
    const hasCacheInput = totalInput > 0;
    const hitRate = hasCacheInput ? (rangeAgg.cacheRead / totalInput) * 100 : 0;
    const hasCachePriced = Boolean(rangeAgg.hasPriced || rangeAgg.total === 0);
    const savedMoneyText = formatMoneyOrDash(ctx, rangeAgg.cacheSavingsUsd, hasCachePriced, rangeAgg.total, {
      compact: true,
    });
    const noCacheMoneyText = formatMoneyOrDash(ctx, rangeAgg.withoutCacheUsd, hasCachePriced, rangeAgg.total, {
      compact: true,
    });
    const savedPct =
      rangeAgg.withoutCacheUsd > 0 ? Math.max(0, (rangeAgg.cacheSavingsUsd / rangeAgg.withoutCacheUsd) * 100) : 0;
    const paidPct =
      rangeAgg.withoutCacheUsd > 0 ? Math.max(0, (rangeAgg.costUsd / rangeAgg.withoutCacheUsd) * 100) : 100;

    return {
      today: {
        key: 'today',
        label: w('今日用量', 'Today'),
        date: today,
        heroVal: compactNum(todayTokens),
        heroUnit: 'Token',
        moneyText: todayMoney,
        deltaText: todayTrend.deltaText,
        deltaTone: todayTrend.deltaTone,
        deltaTitle: todayTrend.deltaTitle,
        chips: [
          w(`${full(todayReqs)} 次请求`, `${full(todayReqs)} req`),
          todayTopChip,
          value.syncing ? w('同步历史中…', 'Syncing…') : w('实时同步', 'Live sync'),
        ],
        compactVal: `${compactNum(todayTokens)} Token`,
        compactSubPrefix: todayMoney,
        compactDeltaText: todayTrend.deltaText,
        compactDeltaTone: todayTrend.deltaTone,
        compactDeltaTitle: todayTrend.deltaTitle,
        series: todayTrend.series,
        axis: ['00:00', '06:00', '12:00', '18:00', '24:00'],
      },
      week: {
        key: 'week',
        label: w('本周用量', 'This week'),
        date: `${weekStart.slice(5)} – ${weekEnd.slice(5)}`,
        heroVal: compactNum(weekTokens),
        heroUnit: 'Token',
        moneyText: weekMoney,
        deltaText: weekTrend.deltaText,
        deltaTone: weekTrend.deltaTone,
        deltaTitle: weekTrend.deltaTitle,
        chips: [
          w(`${full(weekAgg.requests)} 次请求`, `${full(weekAgg.requests)} req`),
          w(`活跃 ${weekAgg.activeDays} / 7 天`, `Active ${weekAgg.activeDays}/7d`),
          w('自然周（周一始）', 'Mon–Sun week'),
        ],
        compactVal: `${compactNum(weekTokens)} Token`,
        compactSubPrefix: weekMoney,
        compactDeltaText: weekTrend.deltaText,
        compactDeltaTone: weekTrend.deltaTone,
        compactDeltaTitle: weekTrend.deltaTitle,
        series: weekTrend.series,
        axis: zh() ? ['周一', '周三', '周五', '周日'] : ['Mon', 'Wed', 'Fri', 'Sun'],
      },
      month: {
        key: 'month',
        label: w('本月用量', 'This month'),
        date: zh() ? `${today.slice(0, 4)} 年 ${Number(today.slice(5, 7))} 月` : today.slice(0, 7),
        heroVal: compactNum(monthTokens),
        heroUnit: 'Token',
        moneyText: monthMoney,
        deltaText: monthTrend.deltaText,
        deltaTone: monthTrend.deltaTone,
        deltaTitle: monthTrend.deltaTitle,
        chips: monthChips,
        compactVal: `${compactNum(monthTokens)} Token`,
        compactSubPrefix: monthMoney,
        compactDeltaText: monthTrend.deltaText,
        compactDeltaTone: monthTrend.deltaTone,
        compactDeltaTitle: monthTrend.deltaTitle,
        series: monthTrend.series,
        axis: pickAxisLabels(monthDateLabels, 5),
      },
      total: {
        key: 'total',
        label: w('累计用量', 'All time'),
        date: value.firstDate ? w(`始于 ${value.firstDate}`, `Since ${value.firstDate}`) : today,
        heroVal: compactNum(totalTokens),
        heroUnit: 'Token',
        moneyText: allMoney,
        deltaText: w(`已记录 ${full(totalReqs)} 次请求`, `${full(totalReqs)} requests`),
        deltaTone: 'flat',
        chips: allChips,
        compactVal: `${compactNum(totalTokens)} Token`,
        compactSubPrefix: value.firstDate
          ? `${allMoney} · ${w(`始于 ${value.firstDate}`, `Since ${value.firstDate}`)}`
          : allMoney,
        series: allSeries,
        axis: allAxis,
      },
      cache: {
        key: 'cache',
        label: w('缓存效率', 'Cache efficiency'),
        date: rangePeriodLabel,
        heroVal: hasCacheInput ? `${hitRate.toFixed(1)}%` : '—',
        heroUnit: w('命中率', 'hit rate'),
        moneyText: savedMoneyText,
        deltaText: '',
        deltaTone: 'flat',
        chips: [
          w(`${rangePeriodLabel} 读缓存 ${compactNum(rangeAgg.cacheRead)} Token`, `${rangePeriodLabel} read ${compactNum(rangeAgg.cacheRead)}`),
          w(`${full(rangeAgg.requests)} 次请求`, `${full(rangeAgg.requests)} req`),
        ],
        compactVal: hasCacheInput ? `${hitRate.toFixed(1)}% ${w('命中', 'hit')}` : '—',
        compactSubPrefix: `${w('已省', 'Saved')} ${savedMoneyText}`,
        isCache: true,
        hitRate,
        hasCacheInput,
        cacheReadText: compactNum(rangeAgg.cacheRead),
        totalInputText: compactNum(totalInput),
        savedMoneyText,
        savedPctText:
          rangeAgg.withoutCacheUsd > 0 && savedPct > 0 ? `${w('节省', 'Saved')} ${savedPct.toFixed(1)}%` : '',
        noCacheMoneyText,
        paidPctText: rangeAgg.withoutCacheUsd > 0 ? `${paidPct.toFixed(1)}%` : '',
        hasCachePriced: hasCachePriced && rangeAgg.withoutCacheUsd > 0,
      },
    };
  };

  const renderDom = (rangeAgg: RangeAggregate, rangePeriodLabel: string): void => {
    const pane = $('spotlight-pane');
    const stack = $('switcher-stack');
    if (!pane || !stack || !state.value) return;

    const metas = buildFocusMetas(rangeAgg, rangePeriodLabel);
    const activeKey: OverviewFocusKey = FOCUS_PRIORITY.includes(state.overviewFocus) ? state.overviewFocus : 'today';
    const active = metas[activeKey];

    // Left 60% Spotlight Pane
    const inner = createDomNode('div', 'spotlight-inner');
    inner.dataset.focusCard = active.key;

    const headerWrap = createDomNode('div');
    const topRow = createDomNode('div', 'spotlight-top');
    topRow.append(
      createDomNode('span', 'focus-tag', `${w('当前聚焦', 'Focus')} · ${active.label}`),
      createDomNode('span', 'spotlight-date num', active.date),
    );

    const valRow = createDomNode('div', 'spotlight-value-row');
    const numEl = createDomNode('div', 'spotlight-num num', active.heroVal);
    numEl.append(createDomNode('span', 'spotlight-unit', active.heroUnit));
    const subEl = createDomNode('span', 'spotlight-sub num');
    if (active.isCache) {
      const savedLbl = createDomNode('span', '', `${w('缓存已省', 'Cache saved')} `);
      const savedStrong = createDomNode('strong', '', active.savedMoneyText || '—');
      savedStrong.style.color = 'var(--pulse-foreground)';
      savedLbl.append(savedStrong);
      subEl.append(savedLbl);
      if (active.savedPctText) subEl.append(createDomNode('span', 'mint-pill', active.savedPctText));
    } else {
      subEl.append(createDomNode('span', '', `${w('等效 API 成本', 'Est. API cost')} ${active.moneyText}`));
      if (active.deltaText) subEl.append(makeDeltaNode(active.deltaText, active.deltaTone, active.deltaTitle));
    }
    valRow.append(numEl, subEl);

    const chipsRow = createDomNode('div', 'spotlight-chips num');
    for (const chip of active.chips) chipsRow.append(createDomNode('span', 'meta-chip', chip));
    headerWrap.append(topRow, valRow, chipsRow);

    let visualNode: HTMLElement;
    if (active.isCache) {
      visualNode = createDomNode('div', 'cache-spotlight-viz');
      const ringWrap = createDomNode('div', 'cache-ring-wrap');
      ringWrap.append(
        renderCacheRingSvg(active.hitRate || 0),
        createDomNode('div', 'cache-ring-val num', active.hasCacheInput ? `${(active.hitRate || 0).toFixed(1)}%` : '—'),
      );
      const breakdown = createDomNode('div', 'cache-breakdown num');
      const topMeta = createDomNode('div');
      topMeta.style.display = 'flex';
      topMeta.style.justifyContent = 'space-between';
      topMeta.style.alignItems = 'center';
      topMeta.style.gap = '8px';
      topMeta.style.color = 'var(--pulse-foreground)';
      topMeta.append(
        createDomNode(
          'span',
          '',
          `${w('读取', 'Read')} ${active.cacheReadText} / ${w('输入', 'In')} ${active.totalInputText}`,
        ),
      );

      const track = createDomNode('div', 'cache-bar-track');
      const fill = createDomNode('div', 'cache-bar-fill');
      fill.style.width = `${Math.min(100, Math.max(0, active.hitRate || 0)).toFixed(1)}%`;
      track.append(fill);

      const footLine = createDomNode('div');
      if (active.hasCachePriced) {
        footLine.append(
          document.createTextNode(
            `${w('无缓存原价', 'No-cache')} ${active.noCacheMoneyText} · ${w('实际仅付', 'Paid')} ${active.paidPctText} · ${w('已省', 'Saved')} `,
          ),
        );
        const strongSaved = createDomNode('strong', '', active.savedMoneyText || '—');
        strongSaved.style.color = 'var(--pulse-foreground)';
        footLine.append(strongSaved);
      } else {
        footLine.textContent = w('暂无已定价模型的缓存对比数据', 'No priced cache baseline in range');
      }
      breakdown.append(topMeta, track, footLine);
      visualNode.append(ringWrap, breakdown);
    } else {
      visualNode = createDomNode('div', 'spotlight-visual');
      const waveWrap = createDomNode('div', 'wave-wrap');
      waveWrap.append(renderSpotlightWaveSvg(active.series || [], `sp-${active.key}`));
      const axisEl = createDomNode('div', 'wave-axis num');
      for (const lbl of active.axis || []) axisEl.append(createDomNode('span', '', lbl));
      visualNode.append(waveWrap, axisEl);
    }

    inner.append(headerWrap, visualNode);
    pane.replaceChildren(inner);

    // Right 40% 4-Row Switcher (NO right chevrons)
    const stackFrag = document.createDocumentFragment();
    for (const key of FOCUS_PRIORITY) {
      if (key === activeKey) continue;
      const m = metas[key];
      const row = createDomNode('button', `switcher-row${state.lastReturnedFocus === key ? ' just-returned' : ''}`);
      row.type = 'button';
      row.dataset.focus = key;
      row.dataset.focusCard = key;

      const left = createDomNode('div');
      const titleLine = createDomNode('div', 'sw-title-line');
      titleLine.append(createDomNode('span', 'sw-label', m.label));
      if (m.isCache) {
        const track = createDomNode('span', 'sw-micro-track');
        const fill = createDomNode('span', 'sw-micro-fill');
        fill.style.width = `${Math.min(100, Math.max(0, m.hitRate || 0)).toFixed(1)}%`;
        track.append(fill);
        titleLine.append(track);
      }
      const subLine = createDomNode('div', 'sw-sub num');
      if (m.isCache) {
        subLine.append(createDomNode('span', '', m.compactSubPrefix));
        if (m.savedPctText) subLine.append(createDomNode('span', 'mint-pill', m.savedPctText));
      } else {
        subLine.append(createDomNode('span', '', m.compactSubPrefix));
        if (m.compactDeltaText) {
          subLine.append(
            document.createTextNode(' · '),
            makeDeltaNode(m.compactDeltaText, m.compactDeltaTone || 'flat', m.compactDeltaTitle),
          );
        }
      }
      left.append(titleLine, subLine);
      row.append(left, createDomNode('span', 'sw-val num', m.compactVal));
      stackFrag.append(row);
    }
    stack.replaceChildren(stackFrag);
  };

  const swapFocus = (next: OverviewFocusKey): void => {
    if (!lastRangeAgg || next === state.overviewFocus) return;
    const pane = $('spotlight-pane');
    const stack = $('switcher-stack');
    const prev = state.overviewFocus;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true;
    const epoch = ++swapEpoch;

    const applyUpdate = (): void => {
      state.overviewFocus = next;
      state.lastReturnedFocus = prev;
      if (lastRangeAgg) renderDom(lastRangeAgg, lastPeriodLabel);
    };

    cancelAnimations();
    if (reduced || !pane || !stack) {
      applyUpdate();
      state.lastReturnedFocus = null;
      return;
    }

    // Record Y position of each right-hand switcher row before DOM swap for pure Y-only FLIP.
    const beforeRowTops = new Map<string, number>();
    for (const row of stack.querySelectorAll<HTMLElement>('button.switcher-row[data-focus]')) {
      const k = row.dataset.focus;
      if (k) beforeRowTops.set(k, row.getBoundingClientRect().top);
    }

    applyUpdate();

    const springEasing = 'cubic-bezier(0.22, 1, 0.36, 1)';
    const started: Animation[] = [];

    // 1. Incoming Spotlight card slides in gently from right (zero bounding-box squish).
    const spotlightInner = pane.querySelector<HTMLElement>('.spotlight-inner');
    if (spotlightInner && typeof spotlightInner.animate === 'function') {
      started.push(
        spotlightInner.animate(
          [
            { transform: 'translateX(18px) scale(0.988)', opacity: 0 },
            { transform: 'translateX(0) scale(1)', opacity: 1 },
          ],
          { duration: 320, easing: springEasing },
        ),
      );
    }

    // 2. Staggered visual stage lift (wave chart or cache ring card).
    const visualStage = pane.querySelector<HTMLElement>('.spotlight-visual, .cache-spotlight-viz');
    if (visualStage && typeof visualStage.animate === 'function') {
      started.push(
        visualStage.animate(
          [
            { transform: 'translateY(6px)', opacity: 0 },
            { transform: 'translateY(0)', opacity: 1 },
          ],
          { duration: 320, delay: 40, fill: 'backwards', easing: springEasing },
        ),
      );
    }

    // 3. Returning row slides in from left; remaining 3 sibling rows perform pure Y-only FLIP.
    for (const row of stack.querySelectorAll<HTMLElement>('button.switcher-row[data-focus]')) {
      if (typeof row.animate !== 'function') continue;
      const k = row.dataset.focus;
      if (!k) continue;
      if (k === prev) {
        started.push(
          row.animate(
            [
              { transform: 'translateX(-16px)', opacity: 0.25 },
              { transform: 'translateX(0)', opacity: 1 },
            ],
            { duration: 340, easing: springEasing },
          ),
        );
      } else {
        const beforeTop = beforeRowTops.get(k);
        if (beforeTop !== undefined) {
          const dy = beforeTop - row.getBoundingClientRect().top;
          if (Math.abs(dy) > 0.5) {
            started.push(
              row.animate(
                [{ transform: `translateY(${dy.toFixed(1)}px)` }, { transform: 'translateY(0)' }],
                { duration: 320, easing: springEasing },
              ),
            );
          }
        }
      }
    }

    activeAnimations = started;
    if (started.length > 0) {
      void Promise.allSettled(started.map((a) => a.finished)).then(() => {
        if (epoch === swapEpoch) {
          activeAnimations = [];
          state.lastReturnedFocus = null;
        }
      });
    } else {
      state.lastReturnedFocus = null;
    }
  };

  const stackEl = $('switcher-stack');
  const onStackClick = (event: MouseEvent): void => {
    const btn = (event.target as Element | null)?.closest?.<HTMLButtonElement>('button.switcher-row[data-focus]');
    const next = btn?.dataset.focus as OverviewFocusKey | undefined;
    if (!next || !FOCUS_PRIORITY.includes(next)) return;
    swapFocus(next);
  };
  stackEl?.addEventListener('click', onStackClick);

  return {
    render(rangeAgg, rangePeriodLabel) {
      lastRangeAgg = rangeAgg;
      lastPeriodLabel = rangePeriodLabel;
      renderDom(rangeAgg, rangePeriodLabel);
      // Consume one-shot return highlight so subsequent polls don't replay the flash.
      state.lastReturnedFocus = null;
    },
    dispose() {
      cancelAnimations();
      stackEl?.removeEventListener('click', onStackClick);
      lastRangeAgg = null;
    },
  };
}
