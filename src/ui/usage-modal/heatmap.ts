import { createAnchoredPopover } from '../shared/anchored-popover.ts';
import {
  addDays,
  diffDays,
  OVERVIEW_MODEL_QUERY,
  startOfWeek,
  type AggregationQuery,
  type UsageDayIndex,
} from './aggregator.ts';
import { createDomNode } from './dom-shell.ts';
import { clampHeatEndMonday, computeHeatmapBounds, snapHeatEndMondayForDate } from './overview-metrics.ts';
import type { UsagePalette } from './palette.ts';
import type { TooltipController } from './tooltip.ts';
import type { UsageDomContext, UsageTotalsResult } from './types.ts';

export interface HeatmapController {
  renderHeat(): void;
  showSelection(): void;
  syncYear(): void;
  closeYear(restore?: boolean): void;
  positionYear(): void;
  isYearOpen(): boolean;
  dispose(): void;
}

const EN_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const ZH_WEEKDAYS = ['一', '', '三', '', '五', '', '日'];
const EN_WEEKDAYS = ['M', '', 'W', '', 'F', '', 'S'];

interface QuantileScale {
  max: number;
  count: number;
  q1: number;
  q2: number;
  q3: number;
}

function buildQuantiles(values: readonly number[]): QuantileScale {
  const active = values.filter((v) => v > 0).sort((a, b) => a - b);
  if (!active.length) return { max: 0, count: 0, q1: 0, q2: 0, q3: 0 };
  return {
    max: active[active.length - 1],
    count: active.length,
    q1: active[Math.floor(active.length * 0.25)],
    q2: active[Math.floor(active.length * 0.52)],
    q3: active[Math.floor(active.length * 0.8)],
  };
}

function levelFromScale(v: number, scale: QuantileScale): string {
  if (v <= 0 || scale.max <= 0) return '0';
  if (scale.count < 4) return String(Math.min(4, Math.max(1, Math.ceil((v / scale.max) * 4))));
  if (v <= scale.q1) return '1';
  if (v <= scale.q2) return '2';
  if (v <= scale.q3) return '3';
  return '4';
}

export function createHeatmapController(
  ctx: UsageDomContext,
  dayIndex: UsageDayIndex,
  tooltip: TooltipController,
  _getQuery?: () => AggregationQuery,
  _palette?: UsagePalette,
): HeatmapController {
  const { $, text, w, zh, full, compactNum, state, view, page, dialog, options } = ctx;
  let renderedBuckets: UsageTotalsResult[] = [];
  let renderedWeekNums: number[] = [];
  let hoveredHeatBtn: HTMLButtonElement | null = null;
  let lastVisibleEnd = '';
  let unlockWidthTimer: ReturnType<typeof setTimeout> | null = null;

  const getEarliestDay = (): string => {
    const today = state.value?.today || '';
    const first = state.value?.firstDate || dayIndex.sortedDays[0]?.date || today;
    return first && first <= today ? first : today;
  };

  const syncResetButton = (): void => {
    if (!state.value) return;
    const today = state.value.today;
    const todayYear = today.slice(0, 4);
    const { latestMonday } = computeHeatmapBounds(getEarliestDay(), today);
    const isFull = Boolean(state.heatExpanded && state.heatMode !== 'week');
    const isDefaultLatest = state.heatEndMonday === latestMonday && state.year === todayYear;
    const needsReset =
      !isDefaultLatest || state.overviewLockedRange !== null || state.selected !== null || isFull;
    const resetBtn = $<HTMLButtonElement>('heat-reset');
    if (resetBtn) {
      resetBtn.hidden = !needsReset;
      resetBtn.classList.toggle('is-highlighted', needsReset);
    }
  };

  const computeRangeMoney = (
    from: string,
    to: string,
  ): { total: number; requests: number; costUsd: number; hasPriced: boolean } => {
    if (from === to) {
      const e = dayIndex.getDayCost(from, state.customModelPrices);
      return e
        ? { total: e.total, requests: e.requests, costUsd: e.costUsd, hasPriced: e.hasPriced }
        : { total: 0, requests: 0, costUsd: 0, hasPriced: false };
    }
    const entries = dayIndex.getRangeDayCosts(from, to, state.customModelPrices);
    let total = 0;
    let requests = 0;
    let costUsd = 0;
    let hasPriced = false;
    for (const e of entries) {
      total += e.total;
      requests += e.requests;
      costUsd += e.costUsd;
      if (e.hasPriced) hasPriced = true;
    }
    return { total, requests, costUsd, hasPriced };
  };

  const setExpandedState = (nextExpanded: boolean): void => {
    const splitEl = $('bottom-split');
    if (unlockWidthTimer !== null) {
      clearTimeout(unlockWidthTimer);
      unlockWidthTimer = null;
    }
    if (nextExpanded) {
      const modelsCol = $('models-col');
      const lockW = modelsCol?.offsetWidth || 0;
      if (splitEl && lockW > 0) {
        splitEl.style.setProperty('--models-lock-w', `${lockW}px`);
      }
      state.heatExpanded = true;
      splitEl?.classList.add('is-expanded');
    } else {
      state.heatExpanded = false;
      splitEl?.classList.remove('is-expanded');
      if (splitEl) {
        unlockWidthTimer = setTimeout(() => {
          unlockWidthTimer = null;
          if (!state.heatExpanded) splitEl.style.removeProperty('--models-lock-w');
        }, 460);
      }
    }
  };

  const syncYear = (): void => {
    text('year-label', String(state.year || ''));
    $('year')?.setAttribute('aria-label', `${w('选择年份', 'Select year')} · ${state.year}`);
    $('year-menu')?.setAttribute('aria-label', w('年份', 'Year'));
    for (const option of $('year-menu')?.children || []) {
      const el = option as HTMLElement;
      option.setAttribute('aria-selected', String(el.dataset.year === String(state.year)));
    }
  };

  const yearTrigger = $('year');
  const yearMenuEl = $('year-menu');
  const yearPopover =
    yearTrigger && yearMenuEl
      ? createAnchoredPopover({
          trigger: yearTrigger,
          popover: yearMenuEl,
          doc: document,
          win: window,
          boundsEl: dialog,
          dismissRoot: view,
          closeOnScrollEl: page,
          align: 'right',
          gap: 7,
          margin: 12,
          flipBlock: true,
          fallbackWidth: 112,
          fallbackHeight: 160,
          clickMode: 'toggle',
          closeOnEscape: false,
          onBeforeOpen: () => tooltip.hide(),
          onOpen: () => {
            ((yearMenuEl.querySelector('[aria-selected=true]') || yearMenuEl.firstElementChild) as HTMLElement | null)?.focus({
              preventScroll: true,
            });
          },
        })
      : null;

  const closeYear = (restore = true): void => yearPopover?.close(restore);
  const positionYear = (): void => yearPopover?.position();
  const openYear = (): void => yearPopover?.open();

  const showSelection = (): void => {
    if (!state.value) return;
    const today = state.value.today;
    const locked = state.overviewLockedRange;
    const isWeekMode = state.heatMode === 'week';

    text(
      'selection-details',
      isWeekMode ? w('查看当周详情 →', 'View week →') : w('查看当日详情 →', 'View day →'),
    );
    syncResetButton();

    if (isWeekMode) {
      const weekStage = $('heat-week-stage');
      const activeFrom = locked?.kind === 'week' ? locked.from : state.selected?.from || '';
      const activeTo = locked?.kind === 'week' ? locked.to : state.selected?.to || '';
      if (weekStage) {
        for (const btn of weekStage.querySelectorAll<HTMLButtonElement>('button.week-tile')) {
          btn.classList.toggle('is-selected', Boolean(activeFrom && btn.dataset.from === activeFrom && btn.dataset.to === activeTo));
        }
      }
      if (locked?.kind === 'week' || (state.selected && state.selected.from !== state.selected.to)) {
        const from = locked?.kind === 'week' ? locked.from : state.selected!.from;
        const to = locked?.kind === 'week' ? locked.to : state.selected!.to;
        const b = dayIndex.totals(from, to, OVERVIEW_MODEL_QUERY);
        if (state.selected && state.selected.from === from && state.selected.to === to) {
          state.selected = b;
        }
        const stats = computeRangeMoney(b.from, b.to);
        const tok = b.total || stats.total;
        const reqs = b.requests || stats.requests;
        const costPart = stats.hasPriced || tok === 0 ? ` · ${ctx.formatMoney(stats.costUsd, { approx: true })}` : ' · —';
        const lbl = locked?.kind === 'week' ? `${locked.label} (${b.from.slice(5)}–${b.to.slice(5)})` : `${b.from} – ${b.to}`;
        text('selection-value', `${lbl} · ${compactNum(tok)} Token · ${w(`${full(reqs)} 次请求`, `${full(reqs)} req`)}${costPart}`);
      } else {
        const yr = state.year || today.slice(0, 4);
        const annual = dayIndex.totals(`${yr}-01-01`, `${yr}-12-31`, OVERVIEW_MODEL_QUERY);
        const stats = computeRangeMoney(`${yr}-01-01`, `${yr}-12-31`);
        const tok = annual.total || stats.total;
        const costPart = stats.hasPriced || tok === 0 ? ` · ${ctx.formatMoney(stats.costUsd, { approx: true })}` : ' · —';
        text('selection-value', `${yr} ${w('全年合计', 'annual total')} · ${compactNum(tok)} Token${costPart}`);
      }
      return;
    }

    const refDay =
      locked?.kind === 'day'
        ? locked.from
        : state.selected?.from || (state.year === today.slice(0, 4) ? today : lastVisibleEnd || today);
    const bucket = dayIndex.totals(refDay, refDay, OVERVIEW_MODEL_QUERY);
    if (state.selected && state.selected.from === refDay && state.selected.to === refDay) {
      state.selected = bucket;
    }
    const stats = computeRangeMoney(bucket.from, bucket.to);
    const totalTokens = bucket.total || stats.total;
    const totalRequests = bucket.requests || stats.requests;
    const costPart =
      stats.hasPriced || totalTokens === 0 ? ` · ${ctx.formatMoney(stats.costUsd, { approx: true })}` : ' · —';
    text(
      'selection-value',
      `${bucket.from} · ${full(totalTokens)} Token · ${w(`${full(totalRequests)} 次请求`, `${full(totalRequests)} req`)}${costPart}`,
    );

    const heatEl = $('heat');
    if (heatEl) {
      for (const node of heatEl.children) {
        const btn = node as HTMLButtonElement;
        if (btn.disabled) continue;
        btn.classList.toggle('is-selected', btn.dataset.from === refDay);
      }
    }
  };

  const renderHeat = (): void => {
    if (!state.value) return;
    const today = state.value.today;
    const todayYear = today.slice(0, 4);
    const earliestDay = getEarliestDay();
    const { latestMonday, minEndMonday: accountMinEndMonday } = computeHeatmapBounds(earliestDay, today);
    state.year ||= todayYear;
    if (state.heatEndMonday) {
      // Preserve an earlier historical window across accounts with later firstDate; only clamp upper bound.
      if (state.heatEndMonday > latestMonday) state.heatEndMonday = latestMonday;
    } else {
      state.heatEndMonday = latestMonday;
    }
    const minEndMonday =
      state.heatEndMonday < accountMinEndMonday ? state.heatEndMonday : accountMinEndMonday;

    const currentYear = Number(todayYear);
    const firstYear = Number(earliestDay.slice(0, 4));
    const selectedYear = Number(state.year);
    const effectiveFirstYear =
      Number.isFinite(selectedYear) && selectedYear > 0 && selectedYear < firstYear
        ? selectedYear
        : firstYear;
    const minYear = Math.max(effectiveFirstYear, currentYear - 10);
    const years: number[] = [];
    for (let y = currentYear; y >= minYear; y--) years.push(y);

    const yearBtn = $('year');
    const yearMenu = $('year-menu');
    if (yearBtn && yearMenu && yearBtn.dataset.years !== years.join(',')) {
      yearMenu.replaceChildren(
        ...years.map((y) => {
          const option = createDomNode('button', 'year-option');
          option.type = 'button';
          option.dataset.year = String(y);
          option.setAttribute('role', 'option');
          option.tabIndex = -1;
          options.setMarkup(
            option,
            '<span></span><svg class="year-check" viewBox="0 0 16 16" aria-hidden="true"><path d="m3 8 3 3 7-7"/></svg>',
          );
          if (option.firstElementChild) option.firstElementChild.textContent = String(y);
          return option;
        }),
      );
      yearBtn.dataset.years = years.join(',');
    }

    const isWeekMode = state.heatMode === 'week';
    const isCost = state.heatMetric === 'cost';
    const isFull = Boolean(state.heatExpanded && !isWeekMode);
    $('bottom-split')?.classList.toggle('is-expanded', isFull);

    const expandBtn = $<HTMLButtonElement>('heat-expand');
    if (expandBtn) {
      expandBtn.hidden = isWeekMode;
      expandBtn.setAttribute('aria-expanded', String(isFull));
      expandBtn.classList.toggle('is-highlighted', isFull);
    }
    text('heat-expand-label', isFull ? w('收起', 'Collapse') : w('全年', 'Full year'));

    const navGroup = $('heat-nav-group');
    if (navGroup) navGroup.hidden = isFull || isWeekMode;
    const prevBtn = $<HTMLButtonElement>('heat-prev');
    const nextBtn = $<HTMLButtonElement>('heat-next');
    if (prevBtn) prevBtn.disabled = state.heatEndMonday <= minEndMonday;
    if (nextBtn) nextBtn.disabled = state.heatEndMonday >= latestMonday;
    if (isWeekMode) $('bottom-split')?.style.removeProperty('--models-lock-w');
    syncResetButton();

    const dayStage = $('heat-day-stage');
    const weekStage = $('heat-week-stage');
    if (dayStage) dayStage.hidden = isWeekMode;
    if (weekStage) weekStage.hidden = !isWeekMode;

    const query = OVERVIEW_MODEL_QUERY;
    hoveredHeatBtn = null;

    if (isWeekMode) {
      syncYear();
      const yr = state.year;
      const yearStart = `${yr}-01-01`;
      const yearEnd = `${yr}-12-31`;
      const startMon = startOfWeek(yearStart);
      const totalWeeks = Math.floor(diffDays(startMon, yearEnd) / 7) + 1;
      const buckets: UsageTotalsResult[] = [];
      const weekNums: number[] = [];
      const metricVals: number[] = [];

      for (let i = 0; i < totalWeeks; i++) {
        const wStart = addDays(startMon, i * 7);
        const wEnd = addDays(wStart, 6);
        const from = wStart < yearStart ? yearStart : wStart;
        const to = wEnd > yearEnd ? yearEnd : wEnd;
        const bucket = dayIndex.totals(from, to, query);
        buckets.push(bucket);
        weekNums.push(i + 1);
        metricVals.push(isCost ? computeRangeMoney(from, to).costUsd : bucket.total);
      }
      renderedBuckets = buckets;
      renderedWeekNums = weekNums;
      const scale = buildQuantiles(metricVals);
      const hasW53 = totalWeeks > 52;
      const cols = hasW53 ? 14 : 13;
      const gridCols = `44px repeat(${cols}, minmax(0, 1fr))`;

      if (weekStage) {
        const colHead = createDomNode('div', 'week-col-head');
        colHead.style.gridTemplateColumns = gridCols;
        colHead.append(createDomNode('span'));
        for (let c = 1; c <= cols; c++) colHead.append(createDomNode('span', '', `W${c}`));

        const rowsWrap = createDomNode('div', 'week-rows');
        const quarters = [
          { q: 'Q1', sub: w('1–3月', 'Jan–Mar'), start: 0, end: 13 },
          { q: 'Q2', sub: w('4–6月', 'Apr–Jun'), start: 13, end: 26 },
          { q: 'Q3', sub: w('7–9月', 'Jul–Sep'), start: 26, end: 39 },
          { q: 'Q4', sub: w('10–12月', 'Oct–Dec'), start: 39, end: totalWeeks },
        ];
        let lastActive: HTMLButtonElement | null = null;
        let lastUsable: HTMLButtonElement | null = null;

        for (const qInfo of quarters) {
          const rowEl = createDomNode('div', 'week-q-row');
          rowEl.style.gridTemplateColumns = gridCols;
          const qLbl = createDomNode('div', 'week-q-label');
          qLbl.append(createDomNode('strong', '', qInfo.q), createDomNode('span', '', qInfo.sub));
          rowEl.append(qLbl);

          const count = qInfo.end - qInfo.start;
          for (let k = 0; k < cols; k++) {
            if (k >= count) {
              const spacer = createDomNode('span');
              spacer.setAttribute('aria-hidden', 'true');
              rowEl.append(spacer);
              continue;
            }
            const idx = qInfo.start + k;
            const b = buckets[idx];
            const isFuture = b.from > today;
            const lv = isFuture ? '0' : levelFromScale(metricVals[idx], scale);
            const btn = createDomNode('button', `week-tile${isFuture ? ' is-future' : ''}`);
            btn.type = 'button';
            btn.dataset.from = b.from;
            btn.dataset.to = b.to;
            btn.dataset.level = lv;
            btn.tabIndex = -1;
            if (isFuture) {
              btn.disabled = true;
            } else {
              btn.dataset.heatIdx = String(idx);
              btn.setAttribute(
                'aria-label',
                `${yr} W${String(idx + 1).padStart(2, '0')} (${b.from} – ${b.to}): ${full(b.total)} Token`,
              );
              lastUsable = btn;
              if (lv !== '0') lastActive = btn;
            }
            rowEl.append(btn);
          }
          rowsWrap.append(rowEl);
        }
        if (lastActive || lastUsable) (lastActive || lastUsable)!.tabIndex = 0;
        weekStage.replaceChildren(colHead, rowsWrap);
      }

      text(
        'heat-legend-hint',
        hasW53
          ? w(`${yr} 全年 · 4 季度 (${totalWeeks} 周)`, `${yr} · 4 quarters (${totalWeeks}w)`)
          : w(`${yr} 全年 · 4 季度 × 13 周`, `${yr} · 4 quarters × 13w`),
      );
      showSelection();
      return;
    }

    // Daily mode: continuous 16-week sliding ribbon OR seamless 52/53-week full-year panorama
    const numWeeks = isFull
      ? Math.floor(diffDays(startOfWeek(`${state.year}-01-01`), `${state.year}-12-31`) / 7) + 1
      : 16;
    const startMon = isFull ? startOfWeek(`${state.year}-01-01`) : addDays(state.heatEndMonday, -15 * 7);
    const endSun = addDays(startMon, numWeeks * 7 - 1);
    const visibleEnd = endSun > today ? today : endSun;
    const refEndDate = visibleEnd < endSun ? visibleEnd : state.heatEndMonday;

    if (!isFull) {
      const endYr = Number(refEndDate.slice(0, 4));
      if (years.includes(endYr) && state.year !== String(endYr)) {
        state.year = String(endYr);
      }
    }
    lastVisibleEnd =
      visibleEnd < endSun
        ? visibleEnd
        : endSun.slice(0, 4) !== state.year
          ? `${state.year}-12-31`
          : endSun;
    syncYear();

    // Global quantiles across ledger days for consistent cross-year intensity
    const ledgerVals = dayIndex.sortedDays.map((d) => {
      const entry = dayIndex.getDayCost(d.date, state.customModelPrices);
      return entry ? (isCost ? entry.costUsd : entry.total) : 0;
    });
    const scale = buildQuantiles(ledgerVals);

    const heatEl = $('heat');
    if (!heatEl) return;
    heatEl.className = `heat-grid${isFull ? ' is-full-year' : ''}`;
    heatEl.style.gridTemplateColumns = `repeat(${numWeeks}, minmax(0, 1fr))`;

    const buckets: UsageTotalsResult[] = [];
    const heatFrag = document.createDocumentFragment();
    let lastActive: HTMLButtonElement | null = null;
    let lastUsable: HTMLButtonElement | null = null;

    for (let i = 0; i < numWeeks * 7; i++) {
      const date = addDays(startMon, i);
      const bucket = dayIndex.totals(date, date, query);
      buckets.push(bucket);
      const isFuture = date > today;
      const val = isFuture ? 0 : isCost ? computeRangeMoney(date, date).costUsd : bucket.total;
      const lv = levelFromScale(val, scale);
      const btn = createDomNode('button', `heat-cell${isFuture ? ' is-future' : ''}`);
      btn.type = 'button';
      btn.dataset.from = date;
      btn.dataset.to = date;
      btn.dataset.level = lv;
      btn.tabIndex = -1;
      if (isFuture) {
        btn.disabled = true;
      } else {
        btn.dataset.heatIdx = String(i);
        btn.setAttribute('aria-label', `${date}: ${full(bucket.total)} Token`);
        lastUsable = btn;
        if (lv !== '0') lastActive = btn;
      }
      heatFrag.append(btn);
    }
    renderedBuckets = buckets;
    renderedWeekNums = [];
    if (lastActive || lastUsable) (lastActive || lastUsable)!.tabIndex = 0;
    heatEl.replaceChildren(heatFrag);

    const monthsEl = $('heat-months') || $('months');
    if (monthsEl) {
      monthsEl.style.gridTemplateColumns = `repeat(${numWeeks}, minmax(0, 1fr))`;
      const monthsFrag = document.createDocumentFragment();
      let prevKey = '';
      for (let col = 0; col < numWeeks; col++) {
        const midDay = addDays(startMon, col * 7 + 3);
        const y = midDay.slice(0, 4);
        const m = Number(midDay.slice(5, 7));
        const key = `${y}-${m}`;
        let labelText = '';
        if (key !== prevKey) {
          const crossed = prevKey !== '' && m === 1;
          labelText = crossed
            ? zh()
              ? `${y.slice(2)}/1月`
              : `Jan '${y.slice(2)}`
            : zh()
              ? `${m}月`
              : EN_MONTHS[m - 1];
          prevKey = key;
        }
        monthsFrag.append(createDomNode('span', '', labelText));
      }
      monthsEl.replaceChildren(monthsFrag);
    }

    const weekdaysEl = $('heat-weekdays') || $('weekdays');
    if (weekdaysEl) {
      const wdFrag = document.createDocumentFragment();
      for (let i = 0; i < 7; i++) {
        wdFrag.append(createDomNode('span', '', i % 2 === 0 ? (zh() ? ZH_WEEKDAYS[i] : EN_WEEKDAYS[i]) : ''));
      }
      weekdaysEl.replaceChildren(wdFrag);
    }

    const sY = startMon.slice(0, 4);
    const sM = Number(startMon.slice(5, 7));
    const eY = refEndDate.slice(0, 4);
    const eM = Number(refEndDate.slice(5, 7));
    const spanText =
      sY === eY
        ? zh()
          ? `${sY}年 ${sM}–${eM}月`
          : `${EN_MONTHS[sM - 1]}–${EN_MONTHS[eM - 1]} ${sY}`
        : zh()
          ? `${sY.slice(2)}/${sM}月 – ${eY.slice(2)}/${eM}月`
          : `${EN_MONTHS[sM - 1]} '${sY.slice(2)} – ${EN_MONTHS[eM - 1]} '${eY.slice(2)}`;
    text(
      'heat-legend-hint',
      isFull
        ? w(`${state.year} 全年全景 · 点击任意日自动定位`, `${state.year} full year · click any day to focus`)
        : state.heatEndMonday === latestMonday
          ? w(`近 16 周 · ${sM}–${eM}月`, `Last 16w · ${EN_MONTHS[sM - 1]}–${EN_MONTHS[eM - 1]}`)
          : spanText,
    );

    showSelection();
  };

  // Delegated listeners (0 per-cell listeners, full cleanup in dispose)
  const onYearTriggerKeyDown = (event: KeyboardEvent): void => {
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      openYear();
      const menu = $('year-menu');
      if (event.key === 'Home') (menu?.firstElementChild as HTMLElement | null)?.focus();
      if (event.key === 'End') (menu?.lastElementChild as HTMLElement | null)?.focus();
    }
  };
  const onYearMenuClick = (event: MouseEvent): void => {
    const opt = (event.target as Element | null)?.closest?.<HTMLButtonElement>('button.year-option[data-year]');
    if (!opt?.dataset.year || !state.value) return;
    const today = state.value.today;
    const earliestDay = getEarliestDay();
    state.year = opt.dataset.year;
    state.heatEndMonday = clampHeatEndMonday(
      startOfWeek(state.year === today.slice(0, 4) ? today : `${state.year}-12-31`),
      earliestDay,
      today,
    );
    closeYear();
    renderHeat();
  };
  const onYearMenuKeyDown = (event: KeyboardEvent): void => {
    const optionsList = [...($('year-menu')?.children || [])] as HTMLElement[];
    const current = optionsList.indexOf(view.activeElement as HTMLElement);
    let next: number | null = null;
    if (event.key === 'ArrowDown') next = Math.min(optionsList.length - 1, current + 1);
    else if (event.key === 'ArrowUp') next = Math.max(0, current - 1);
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = optionsList.length - 1;
    if (next !== null) {
      event.preventDefault();
      optionsList[next]?.focus({ preventScroll: true });
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeYear();
    } else if (event.key === 'Tab') {
      closeYear(false);
    }
  };

  const resolveHeatButton = (target: EventTarget | null): HTMLButtonElement | null => {
    const btn = (target as Element | null)?.closest?.<HTMLButtonElement>('button[data-heat-idx]');
    return btn && !btn.disabled ? btn : null;
  };
  const onCellPointerOver = (event: PointerEvent): void => {
    const btn = resolveHeatButton(event.target);
    if (!btn || btn === hoveredHeatBtn) return;
    hoveredHeatBtn = btn;
    const bucket = renderedBuckets[Number(btn.dataset.heatIdx)];
    if (bucket) tooltip.show(bucket, btn);
  };
  const onCellPointerOut = (event: PointerEvent): void => {
    if (!hoveredHeatBtn) return;
    const related = event.relatedTarget as Node | null;
    if (related && hoveredHeatBtn.contains(related)) return;
    hoveredHeatBtn = null;
    tooltip.hide();
  };
  const onCellPointerLeave = (): void => {
    hoveredHeatBtn = null;
    tooltip.hide();
  };
  const onCellFocusIn = (event: FocusEvent): void => {
    const btn = resolveHeatButton(event.target);
    if (!btn) return;
    const bucket = renderedBuckets[Number(btn.dataset.heatIdx)];
    if (bucket) tooltip.show(bucket, btn);
  };
  const onCellFocusOut = (): void => tooltip.hide();

  const onDayHeatClick = (event: MouseEvent): void => {
    const btn = resolveHeatButton(event.target);
    if (!btn || !state.value) return;
    const bucket = renderedBuckets[Number(btn.dataset.heatIdx)];
    if (!bucket) return;
    tooltip.hide();

    if (state.heatExpanded) {
      state.heatEndMonday = snapHeatEndMondayForDate(bucket.from, getEarliestDay(), state.value.today);
      state.year = bucket.from.slice(0, 4);
      state.selected = bucket;
      state.anchor = bucket.from;
      state.overviewLockedRange = { from: bucket.from, to: bucket.to, label: bucket.from, kind: 'day' };
      setExpandedState(false);
      renderHeat();
      ctx.syncOverviewLink?.('heatmap');
      return;
    }

    const cur = state.overviewLockedRange;
    if (cur?.kind === 'day' && cur.from === bucket.from) {
      state.overviewLockedRange = null;
      state.selected = null;
    } else {
      state.overviewLockedRange = { from: bucket.from, to: bucket.to, label: bucket.from, kind: 'day' };
      state.selected = bucket;
      state.anchor = bucket.from;
    }
    showSelection();
    ctx.syncOverviewLink?.('heatmap');
  };

  const onWeekHeatClick = (event: MouseEvent): void => {
    const btn = resolveHeatButton(event.target);
    if (!btn) return;
    const idx = Number(btn.dataset.heatIdx);
    const bucket = renderedBuckets[idx];
    const weekNum = renderedWeekNums[idx] || idx + 1;
    if (!bucket) return;
    tooltip.hide();

    const cur = state.overviewLockedRange;
    if (cur?.kind === 'week' && cur.from === bucket.from && cur.to === bucket.to) {
      state.overviewLockedRange = null;
      state.selected = null;
    } else {
      const yr = state.year || bucket.from.slice(0, 4);
      state.overviewLockedRange = {
        from: bucket.from,
        to: bucket.to,
        label: `${yr} W${String(weekNum).padStart(2, '0')}`,
        kind: 'week',
      };
      state.selected = bucket;
      state.anchor = bucket.from;
    }
    showSelection();
    ctx.syncOverviewLink?.('heatmap');
  };

  const onCellKeyDown = (event: KeyboardEvent): void => {
    const container = state.heatMode === 'week' ? $('heat-week-stage') : $('heat');
    if (!container) return;
    const buttons = [...container.querySelectorAll<HTMLButtonElement>('button[data-from]')];
    const target = event.target as HTMLButtonElement;
    const index = buttons.indexOf(target);
    if (index < 0) return;
    const delta: Record<string, number> =
      state.heatMode === 'day'
        ? { ArrowLeft: -7, ArrowRight: 7, ArrowUp: -1, ArrowDown: 1 }
        : { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -13, ArrowDown: 13 };
    const next =
      event.key === 'Home'
        ? buttons.findIndex((b) => !b.disabled)
        : event.key === 'End'
          ? buttons.findLastIndex((b) => !b.disabled)
          : state.heatMode === 'week' && event.key === 'ArrowUp' && index === 52
            ? 38
            : index + (delta[event.key] ?? NaN);
    if (!Number.isFinite(next) || next < 0 || next >= buttons.length || buttons[next].disabled) return;
    event.preventDefault();
    target.tabIndex = -1;
    buttons[next].tabIndex = 0;
    buttons[next].focus();
  };

  const onHeatPrevClick = (): void => {
    if (!state.value || !state.heatEndMonday) return;
    state.heatEndMonday = clampHeatEndMonday(addDays(state.heatEndMonday, -16 * 7), getEarliestDay(), state.value.today);
    renderHeat();
  };
  const onHeatNextClick = (): void => {
    if (!state.value || !state.heatEndMonday) return;
    const { latestMonday } = computeHeatmapBounds(getEarliestDay(), state.value.today);
    const nextMon = addDays(state.heatEndMonday, 16 * 7);
    state.heatEndMonday = nextMon > latestMonday ? latestMonday : nextMon;
    renderHeat();
  };
  const onHeatExpandClick = (): void => {
    if (state.heatMode === 'week') return;
    setExpandedState(!state.heatExpanded);
    renderHeat();
  };
  const onHeatResetClick = (): void => {
    if (!state.value) return;
    const today = state.value.today;
    const { latestMonday } = computeHeatmapBounds(getEarliestDay(), today);
    state.year = today.slice(0, 4);
    state.heatEndMonday = latestMonday;
    state.overviewLockedRange = null;
    state.selected = null;
    setExpandedState(false);
    renderHeat();
    ctx.syncOverviewLink?.('heatmap');
  };

  const heatContainer = $('heat');
  const weekStageEl = $('heat-week-stage');
  const prevBtnEl = $('heat-prev');
  const nextBtnEl = $('heat-next');
  const expandBtnEl = $('heat-expand');
  const resetBtnEl = $('heat-reset');

  yearTrigger?.addEventListener('keydown', onYearTriggerKeyDown);
  yearMenuEl?.addEventListener('click', onYearMenuClick);
  yearMenuEl?.addEventListener('keydown', onYearMenuKeyDown);
  for (const [el, clickHandler] of [
    [heatContainer, onDayHeatClick],
    [weekStageEl, onWeekHeatClick],
  ] as const) {
    el?.addEventListener('pointerover', onCellPointerOver);
    el?.addEventListener('pointerout', onCellPointerOut);
    el?.addEventListener('pointerleave', onCellPointerLeave);
    el?.addEventListener('focusin', onCellFocusIn);
    el?.addEventListener('focusout', onCellFocusOut);
    el?.addEventListener('click', clickHandler);
    el?.addEventListener('keydown', onCellKeyDown);
  }
  prevBtnEl?.addEventListener('click', onHeatPrevClick);
  nextBtnEl?.addEventListener('click', onHeatNextClick);
  expandBtnEl?.addEventListener('click', onHeatExpandClick);
  resetBtnEl?.addEventListener('click', onHeatResetClick);

  return {
    renderHeat,
    showSelection,
    syncYear,
    closeYear,
    positionYear,
    isYearOpen: () => Boolean(yearPopover?.isOpen()),
    dispose() {
      if (unlockWidthTimer !== null) {
        clearTimeout(unlockWidthTimer);
        unlockWidthTimer = null;
      }
      yearPopover?.dispose();
      yearTrigger?.removeEventListener('keydown', onYearTriggerKeyDown);
      yearMenuEl?.removeEventListener('click', onYearMenuClick);
      yearMenuEl?.removeEventListener('keydown', onYearMenuKeyDown);
      for (const [el, clickHandler] of [
        [heatContainer, onDayHeatClick],
        [weekStageEl, onWeekHeatClick],
      ] as const) {
        el?.removeEventListener('pointerover', onCellPointerOver);
        el?.removeEventListener('pointerout', onCellPointerOut);
        el?.removeEventListener('pointerleave', onCellPointerLeave);
        el?.removeEventListener('focusin', onCellFocusIn);
        el?.removeEventListener('focusout', onCellFocusOut);
        el?.removeEventListener('click', clickHandler);
        el?.removeEventListener('keydown', onCellKeyDown);
      }
      prevBtnEl?.removeEventListener('click', onHeatPrevClick);
      nextBtnEl?.removeEventListener('click', onHeatNextClick);
      expandBtnEl?.removeEventListener('click', onHeatExpandClick);
      resetBtnEl?.removeEventListener('click', onHeatResetClick);
      renderedBuckets = [];
      renderedWeekNums = [];
      hoveredHeatBtn = null;
    },
  };
}
