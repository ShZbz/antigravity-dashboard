import { createAnchoredPopover } from '../shared/anchored-popover.ts';
import { addDays, startOfWeek, type AggregationQuery, type UsageDayIndex } from './aggregator.ts';
import { createDomNode } from './dom-shell.ts';
import { UsagePalette } from './palette.ts';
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

interface RangeCostStats {
  total: number;
  costUsd: number;
  hasPriced: boolean;
  byBase: ReadonlyMap<string, { total: number; costUsd: number; hasPriced: boolean }>;
}

const EMPTY_BY_BASE: ReadonlyMap<string, { total: number; costUsd: number; hasPriced: boolean }> = new Map();

export function createHeatmapController(
  ctx: UsageDomContext,
  dayIndex: UsageDayIndex,
  tooltip: TooltipController,
  getQuery: () => AggregationQuery,
  palette?: UsagePalette,
): HeatmapController {
  const { $, text, w, zh, full, compactNum, state, view, page, dialog, options } = ctx;
  const chipPalette = palette || new UsagePalette(() => dialog);
  let renderedBuckets: UsageTotalsResult[] = [];
  let hoveredHeatBtn: HTMLButtonElement | null = null;

  const computeRangeStats = (from: string, to: string): RangeCostStats => {
    if (from === to) {
      const entry = dayIndex.getDayCost(from, state.customModelPrices);
      if (!entry) return { total: 0, costUsd: 0, hasPriced: false, byBase: EMPTY_BY_BASE };
      return {
        total: entry.total,
        costUsd: entry.costUsd,
        hasPriced: entry.hasPriced,
        byBase: entry.byBase,
      };
    }
    const entries = dayIndex.getRangeDayCosts(from, to, state.customModelPrices);
    if (!entries.length) return { total: 0, costUsd: 0, hasPriced: false, byBase: EMPTY_BY_BASE };
    if (entries.length === 1) {
      const entry = entries[0];
      return {
        total: entry.total,
        costUsd: entry.costUsd,
        hasPriced: entry.hasPriced,
        byBase: entry.byBase,
      };
    }
    let total = 0;
    let costUsd = 0;
    let hasPriced = false;
    const byBase = new Map<string, { total: number; costUsd: number; hasPriced: boolean }>();
    for (const dayEntry of entries) {
      total += dayEntry.total;
      costUsd += dayEntry.costUsd;
      if (dayEntry.hasPriced) hasPriced = true;
      for (const [base, stat] of dayEntry.byBase.entries()) {
        let agg = byBase.get(base);
        if (!agg) {
          agg = { total: 0, costUsd: 0, hasPriced: false };
          byBase.set(base, agg);
        }
        agg.total += stat.total;
        agg.costUsd += stat.costUsd;
        if (stat.hasPriced) agg.hasPriced = true;
      }
    }
    return { total, costUsd, hasPriced, byBase };
  };

  const showSelection = (): void => {
    if (!state.value) return;
    const bucket = state.selected || dayIndex.totals(state.value.today, state.value.today, getQuery());
    const stats = computeRangeStats(bucket.from, bucket.to);
    const totalTokens = bucket.total || stats.total;
    const dateTitle = bucket.from === bucket.to ? bucket.from : `${bucket.from} – ${bucket.to}`;
    text('selection-title', `${dateTitle} ${w('详细用量', 'Details')}`);
    const costPart =
      stats.hasPriced || totalTokens === 0
        ? ` · ${w('总成本', 'Est. cost')} ${ctx.formatMoney(stats.costUsd, { approx: true })}`
        : '';
    text(
      'selection-value',
      `${full(totalTokens)} Token · ${w(`${bucket.requests} 次请求`, `${bucket.requests} requests`)}${costPart}`,
    );
    text(
      'selection-details',
      state.heatMode === 'week'
        ? w('查看这周用量 →', 'View week usage →')
        : w('查看这天用量 →', 'View day usage →'),
    );

    const heatEl = $('heat');
    if (heatEl) {
      for (const node of heatEl.children) {
        const btn = node as HTMLButtonElement;
        if (btn.disabled) continue;
        const bFrom = btn.dataset.from || '';
        const bTo = btn.dataset.to || '';
        const match =
          (bFrom === bucket.from && bTo === bucket.to) ||
          (bucket.from === bucket.to && bFrom <= bucket.from && bTo >= bucket.from);
        btn.classList.toggle('is-selected', match);
      }
    }

    const modelsEl = $('selection-models');
    if (!modelsEl) return;
    const top = [...stats.byBase.entries()]
      .filter(([, s]) => s.total > 0)
      .sort((a, b) => (b[1].costUsd !== a[1].costUsd ? b[1].costUsd - a[1].costUsd : b[1].total - a[1].total))
      .slice(0, 3);
    if (!top.length) {
      modelsEl.hidden = true;
      modelsEl.replaceChildren();
      return;
    }
    if (!palette) chipPalette.sync(state.value, 'simple', options.root.host, state.themeStyle);
    modelsEl.hidden = false;
    const frag = document.createDocumentFragment();
    const denom = Math.max(1, stats.total || totalTokens);
    for (const [modelName, stat] of top) {
      const chip = createDomNode('div', 'selection-model-chip selection-model-row');
      const dot = createDomNode('i', 'dot');
      dot.style.setProperty('--model-color', chipPalette.modelColor(modelName, 'simple'));
      const nameEl = createDomNode('span', 'selection-model-name', `${modelName}:`);
      nameEl.title = modelName;
      const pct = ((stat.total / denom) * 100).toFixed(1);
      const tokPart = `${compactNum(stat.total)} Token (${pct}%)`;
      const meta = stat.hasPriced
        ? `${tokPart} · ${w('成本', 'Cost')} ${ctx.formatMoney(stat.costUsd)}`
        : tokPart;
      chip.append(dot, nameEl, createDomNode('span', 'selection-model-meta', meta));
      frag.append(chip);
    }
    modelsEl.replaceChildren(frag);
  };

  const syncYear = (): void => {
    text('year-label', String(state.year));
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

  const closeYear = (restore = true): void => {
    yearPopover?.close(restore);
  };

  const positionYear = (): void => {
    yearPopover?.position();
  };

  const openYear = (): void => {
    yearPopover?.open();
  };

  const renderHeat = (): void => {
    if (!state.value || !state.year) return;
    const years: number[] = [];
    const first = Number(state.value.firstDate?.slice(0, 4) || state.value.today.slice(0, 4));
    const currentYear = Number(state.value.today.slice(0, 4));
    const minimum = Math.max(first, currentYear - 10);
    for (let y = currentYear; y >= minimum; y--) years.push(y);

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
          options.setMarkup(option, '<span></span><svg class="year-check" viewBox="0 0 16 16" aria-hidden="true"><path d="m3 8 3 3 7-7"/></svg>');
          if (option.firstElementChild) option.firstElementChild.textContent = String(y);
          option.addEventListener('click', () => {
            state.year = String(y);
            syncYear();
            closeYear();
            renderHeat();
          });
          return option;
        }),
      );
      yearBtn.dataset.years = years.join(',');
    }
    syncYear();

    const start = startOfWeek(`${state.year}-01-01`);
    const end = `${state.year}-12-31`;
    const weeks = Math.floor((Date.parse(end) - Date.parse(start)) / 604800000) + 1;
    const heatEl = $('heat');
    if (!heatEl) return;
    heatEl.className = `heat${state.heatMode === 'week' ? ' week' : ''}`;
    heatEl.style.gridTemplateColumns = `repeat(${weeks},minmax(0,1fr))`;
    if (state.heatMode === 'week') {
      heatEl.style.setProperty('grid-template-columns', `repeat(${Math.ceil(weeks / 2)},minmax(0,1fr))`, 'important');
    }

    const query = getQuery();
    const buckets: UsageTotalsResult[] = [];
    const heatFrag = document.createDocumentFragment();
    for (let i = 0; i < (state.heatMode === 'day' ? weeks * 7 : weeks); i++) {
      const date = addDays(start, state.heatMode === 'day' ? i : i * 7);
      const to = state.heatMode === 'day' ? date : addDays(date, 6);
      buckets.push(
        state.heatMode === 'day'
          ? dayIndex.totals(date, date, query)
          : dayIndex.totals(date < `${state.year}-01-01` ? `${state.year}-01-01` : date, to > end ? end : to, query),
      );
    }

    const metricValues = buckets.map((b) =>
      state.heatMetric === 'cost' ? computeRangeStats(b.from, b.to).costUsd : b.total,
    );
    renderedBuckets = buckets;
    hoveredHeatBtn = null;
    const max = Math.max(0, ...metricValues);
    let lastActiveBtn: HTMLButtonElement | null = null;
    let lastUsableBtn: HTMLButtonElement | null = null;
    for (let i = 0; i < buckets.length; i++) {
      const bucket = buckets[i];
      const val = metricValues[i];
      const button = createDomNode('button');
      button.type = 'button';
      button.dataset.from = bucket.from;
      button.dataset.to = bucket.to;
      const future = bucket.from > state.value.today || bucket.to < `${state.year}-01-01` || bucket.from > `${state.year}-12-31`;
      button.dataset.level = val <= 0 || max <= 0 ? '0' : String(Math.min(4, Math.max(1, Math.ceil((val / max) * 4))));
      if (future) {
        button.className = 'future';
        button.disabled = true;
      } else {
        button.dataset.heatIdx = String(i);
        button.setAttribute(
          'aria-label',
          `${bucket.from === bucket.to ? bucket.from : `${bucket.from} – ${bucket.to}`}: ${full(bucket.total)} Token`,
        );
        lastUsableBtn = button;
        if (button.dataset.level !== '0') lastActiveBtn = button;
      }
      button.tabIndex = -1;
      heatFrag.append(button);
    }
    if (lastActiveBtn || lastUsableBtn) (lastActiveBtn || lastUsableBtn)!.tabIndex = 0;
    heatEl.replaceChildren(heatFrag);

    const monthsFrag = document.createDocumentFragment();
    const weekdaysFrag = document.createDocumentFragment();
    const monthsEl = $('months');
    if (state.heatMode === 'day' && monthsEl) {
      monthsEl.style.gridTemplateColumns = `repeat(${weeks},minmax(0,1fr))`;
      for (let m = 1; m <= 12; m++) {
        const date = `${state.year}-${String(m).padStart(2, '0')}-01`;
        const col = Math.floor((Date.parse(date) - Date.parse(start)) / 604800000) + 1;
        const label = createDomNode('span', '', zh() ? `${m}月` : EN_MONTHS[m - 1]);
        label.style.gridColumn = String(col);
        label.style.gridRow = '1';
        monthsFrag.append(label);
      }
      for (let i = 0; i < 7; i++) {
        weekdaysFrag.append(createDomNode('span', '', i % 2 === 0 ? (zh() ? ZH_WEEKDAYS[i] : EN_WEEKDAYS[i]) : ''));
      }
    }
    monthsEl?.replaceChildren(monthsFrag);
    $('weekdays')?.replaceChildren(weekdaysFrag);

    const modeSub =
      state.heatMode === 'day'
        ? w('每格代表一天', 'Each square is one day')
        : w('每格代表一周 · 周一开始', 'Each square is one week · starts Monday');
    const metricSub =
      state.heatMetric === 'cost'
        ? w('按估算成本着色', 'Colored by est. cost')
        : w('按 Token 着色', 'Colored by tokens');
    text('heat-sub', `${modeSub} · ${metricSub}`);
    const annual = dayIndex.totals(`${state.year}-01-01`, `${state.year}-12-31`, query);
    const annualStats = computeRangeStats(`${state.year}-01-01`, `${state.year}-12-31`);
    const annualCost =
      annualStats.hasPriced || annual.total === 0
        ? ` · ${ctx.formatMoney(annualStats.costUsd, { approx: true })}`
        : '';
    text(
      'heat-summary',
      w(
        `${state.year} 年 · ${full(annual.total)} Token${annualCost}`,
        `${state.year} · ${full(annual.total)} tokens${annualCost}`,
      ),
    );
    for (const b of view.querySelectorAll<HTMLElement>('[data-heat]')) {
      b.setAttribute('aria-pressed', String(b.dataset.heat === state.heatMode));
    }
    for (const b of view.querySelectorAll<HTMLElement>('[data-heat-metric]')) {
      b.setAttribute('aria-pressed', String(b.dataset.heatMetric === state.heatMetric));
    }
    showSelection();
  };

  const onYearTriggerKeyDown = (event: KeyboardEvent): void => {
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      openYear();
      const menu = $('year-menu');
      if (event.key === 'Home') (menu?.firstElementChild as HTMLElement | null)?.focus();
      if (event.key === 'End') (menu?.lastElementChild as HTMLElement | null)?.focus();
    }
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
  yearTrigger?.addEventListener('keydown', onYearTriggerKeyDown);
  yearMenuEl?.addEventListener('keydown', onYearMenuKeyDown);

  const heatContainer = $('heat');
  const resolveHeatButton = (target: EventTarget | null): HTMLButtonElement | null => {
    const btn = (target as Element | null)?.closest?.<HTMLButtonElement>('button[data-heat-idx]');
    return btn && !btn.disabled ? btn : null;
  };
  const onHeatPointerOver = (event: PointerEvent): void => {
    const btn = resolveHeatButton(event.target);
    if (!btn || btn === hoveredHeatBtn) return;
    hoveredHeatBtn = btn;
    const bucket = renderedBuckets[Number(btn.dataset.heatIdx)];
    if (bucket) tooltip.show(bucket, btn);
  };
  const onHeatPointerOut = (event: PointerEvent): void => {
    if (!hoveredHeatBtn) return;
    const related = event.relatedTarget as Node | null;
    if (related && hoveredHeatBtn.contains(related)) return;
    hoveredHeatBtn = null;
    tooltip.hide();
  };
  const onHeatPointerLeave = (): void => {
    hoveredHeatBtn = null;
    tooltip.hide();
  };
  const onHeatFocusIn = (event: FocusEvent): void => {
    const btn = resolveHeatButton(event.target);
    if (!btn) return;
    const bucket = renderedBuckets[Number(btn.dataset.heatIdx)];
    if (bucket) tooltip.show(bucket, btn);
  };
  const onHeatFocusOut = (): void => {
    tooltip.hide();
  };
  const onHeatClick = (event: MouseEvent): void => {
    const btn = resolveHeatButton(event.target);
    if (!btn) return;
    const bucket = renderedBuckets[Number(btn.dataset.heatIdx)];
    if (!bucket) return;
    state.selected = bucket;
    state.anchor = bucket.from;
    showSelection();
  };
  const onHeatKeyDown = (event: KeyboardEvent): void => {
    const buttons = [...($('heat')?.children || [])] as HTMLButtonElement[];
    const target = event.target as HTMLButtonElement;
    const index = buttons.indexOf(target);
    if (index < 0) return;
    const half = Math.ceil(buttons.length / 2);
    const delta: Record<string, number> =
      state.heatMode === 'day'
        ? { ArrowLeft: -7, ArrowRight: 7, ArrowUp: -1, ArrowDown: 1 }
        : { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -half, ArrowDown: half };
    const next =
      event.key === 'Home'
        ? buttons.findIndex((b) => !b.disabled)
        : event.key === 'End'
          ? buttons.findLastIndex((b) => !b.disabled)
          : index + (delta[event.key] ?? NaN);
    if (!Number.isFinite(next) || next < 0 || next >= buttons.length || buttons[next].disabled) return;
    event.preventDefault();
    target.tabIndex = -1;
    buttons[next].tabIndex = 0;
    buttons[next].focus();
  };
  heatContainer?.addEventListener('pointerover', onHeatPointerOver);
  heatContainer?.addEventListener('pointerout', onHeatPointerOut);
  heatContainer?.addEventListener('pointerleave', onHeatPointerLeave);
  heatContainer?.addEventListener('focusin', onHeatFocusIn);
  heatContainer?.addEventListener('focusout', onHeatFocusOut);
  heatContainer?.addEventListener('click', onHeatClick);
  heatContainer?.addEventListener('keydown', onHeatKeyDown);

  return {
    renderHeat,
    showSelection,
    syncYear,
    closeYear,
    positionYear,
    isYearOpen: () => Boolean(yearPopover?.isOpen()),
    dispose() {
      yearPopover?.dispose();
      yearTrigger?.removeEventListener('keydown', onYearTriggerKeyDown);
      yearMenuEl?.removeEventListener('keydown', onYearMenuKeyDown);
      renderedBuckets = [];
      hoveredHeatBtn = null;
      heatContainer?.removeEventListener('pointerover', onHeatPointerOver);
      heatContainer?.removeEventListener('pointerout', onHeatPointerOut);
      heatContainer?.removeEventListener('pointerleave', onHeatPointerLeave);
      heatContainer?.removeEventListener('focusin', onHeatFocusIn);
      heatContainer?.removeEventListener('focusout', onHeatFocusOut);
      heatContainer?.removeEventListener('click', onHeatClick);
      heatContainer?.removeEventListener('keydown', onHeatKeyDown);
    },
  };
}
