import {
  addDays,
  modelCostInBucket,
  modelsMapCostInBucket,
  startOfWeek,
  type AggregationQuery,
  type UsageDayIndex,
} from './aggregator.ts';
import { sortUsageUserKeys } from '../../shared/account-order.ts';
import {
  buildProjectIndexMap,
  formatProjectDisplayName,
  sortProjectsForDisplay,
} from '../shared/privacy.ts';
import { renderChartSummaryAndTable } from './breakdown-table.ts';
import { createDomNode } from './dom-shell.ts';
import { renderHourlySpline } from './hourly-spline.ts';
import { effectiveModelKey, modelLabel, type UsagePalette } from './palette.ts';
import type { TooltipController } from './tooltip.ts';
import type { UsageDomContext, UsageTotalsResult } from './types.ts';

export interface StackedBarController {
  renderChart(): void;
  updateDrilldownView(): void;
  dispose(): void;
}

export interface StackedBarHandlers {
  onSyncPickers?: () => void;
  onProjectRange?: (from: string, to: string) => void;
  onSelectProject?: (projectKey: string) => void;
  onRenderProjectDetail?: () => void;
  onProjectDrilldown?: () => void;
}

export function createStackedBarController(
  ctx: UsageDomContext,
  dayIndex: UsageDayIndex,
  palette: UsagePalette,
  tooltip: TooltipController,
  getQuery: () => AggregationQuery,
  handlers: StackedBarHandlers = {},
): StackedBarController {
  const { $, view, state, root, options, text, w, full, compactNum } = ctx;

  const existingSub = $('details-sub');
  const chartSummary = existingSub || createDomNode('span', 'chart-summary');
  chartSummary.id = 'details-sub';
  chartSummary.classList.add('chart-summary');
  const resetDrilldown = createDomNode('button', 'reset-drilldown', w('显示全部时段', 'Show all'));
  resetDrilldown.type = 'button';
  resetDrilldown.id = 'reset-drilldown';
  resetDrilldown.hidden = true;
  if (existingSub) {
    existingSub.after(resetDrilldown);
  } else {
    $('detail-summary-row')?.append(chartSummary, resetDrilldown);
  }

  let renderedBuckets: UsageTotalsResult[] = [];
  let otherModelsCount = 0;
  let hoveredLegendBtn: HTMLButtonElement | null = null;
  let hoveredBarBtn: HTMLButtonElement | null = null;
  let lastHourlyAutoKey: string | null = null;

  const syncSmartHourlyExpand = (): void => {
    const drillKey = state.selectedBar ? `${state.selectedBar.from}:${state.selectedBar.to}` : '';
    const nextAutoKey = `${state.period}|${drillKey}`;
    if (nextAutoKey === lastHourlyAutoKey) return;
    lastHourlyAutoKey = nextAutoKey;
    state.hourlyExpanded = state.period === 'day' || Boolean(state.selectedBar);
  };

  const updateDrilldownView = (): void => {
    for (const col of $('plot')?.querySelectorAll<HTMLElement>('.bar-column') || []) {
      const active = Boolean(
        state.selectedBar && col.dataset.from === state.selectedBar.from && col.dataset.to === state.selectedBar.to,
      );
      col.classList.toggle('selected', active);
      col.setAttribute('aria-pressed', String(active));
    }
    renderChartSummaryAndTable(ctx, dayIndex, palette, chartSummary, getQuery, handlers.onSelectProject);
    if (state.dimension === 'project') {
      handlers.onProjectDrilldown?.();
      handlers.onRenderProjectDetail?.();
    } else {
      syncSmartHourlyExpand();
      renderHourlySpline(ctx, dayIndex, tooltip);
    }
  };

  resetDrilldown.addEventListener('click', () => {
    state.selectedBar = null;
    updateDrilldownView();
  });

  const renderChart = (): void => {
    if (!state.value || !state.anchor) return;
    palette.sync(state.value, state.modelViewMode, root.host, state.themeStyle, state.customModelPrices);
    tooltip.hide();

    if (state.period === 'custom') {
      state.customStart ||= addDays(state.value.today, -14);
      state.customEnd ||= state.value.today;
    }
    const query = getQuery();
    const { buckets, rangeLabel } = dayIndex.buildPeriodBuckets(
      state.period,
      state.anchor,
      state.customStart,
      state.customEnd,
      query,
    );
    text('range-label', rangeLabel);
    state.currentBuckets = buckets;
    if (state.dimension === 'project' && buckets.length) {
      handlers.onProjectRange?.(buckets[0].from, buckets.at(-1)!.to);
    }

    const plotEl = $('plot');
    const chartEl = view.querySelector<HTMLElement>('.chart');
    const wrapEl = view.querySelector<HTMLElement>('.chart-wrap');
    if (buckets.length > 31) {
      if (plotEl) plotEl.style.minWidth = `${buckets.length * 24}px`;
      if (chartEl) chartEl.style.minWidth = `${buckets.length * 24 + 66}px`;
      if (wrapEl) wrapEl.style.scrollBehavior = 'smooth';
    } else {
      if (plotEl) plotEl.style.minWidth = '';
      if (chartEl) chartEl.style.minWidth = '';
      if (wrapEl) wrapEl.style.scrollBehavior = '';
    }

    const customControls = $('custom-range-controls');
    if (customControls) customControls.hidden = state.period !== 'custom';
    const rangeEl = view.querySelector<HTMLElement>('.range');
    if (rangeEl) rangeEl.hidden = state.period === 'custom';

    const startInput = $<HTMLInputElement>('custom-start');
    const endInput = $<HTMLInputElement>('custom-end');
    if (startInput) {
      startInput.value = state.customStart;
      startInput.max = state.value.today;
    }
    if (endInput) {
      endInput.value = state.customEnd;
      endInput.max = state.value.today;
    }

    const prevBtn = $<HTMLButtonElement>('previous');
    const nextBtn = $<HTMLButtonElement>('next');
    if (prevBtn) prevBtn.disabled = state.period === 'custom';
    if (nextBtn) {
      nextBtn.disabled =
        state.period === 'custom'
          ? true
          : state.period === 'week'
            ? startOfWeek(state.anchor) >= startOfWeek(state.value.today)
            : state.anchor.slice(0, 7) >= state.value.today.slice(0, 7);
    }

    const mvPicker = $('model-view-picker');
    if (mvPicker) mvPicker.hidden = state.dimension !== 'model';
    const scopeNote = $('project-scope-note');
    if (scopeNote) {
      scopeNote.hidden = state.dimension !== 'project';
      const viewScope = state.value?.viewScope;
      const activeAccount = state.value?.activeAccount;
      if (viewScope === 'all') {
        scopeNote.textContent = w(
          '汇总全部已记录账号 · 依赖本机保留的项目元数据',
          'Aggregated across recorded accounts · uses locally available project metadata',
        );
      } else if (viewScope && activeAccount && viewScope !== activeAccount) {
        scopeNote.textContent = w(
          '仅统计所选账号在本机保留项目信息的对话',
          'Shows selected account projects with locally available metadata',
        );
      } else {
        scopeNote.textContent = w(
          '统计当前账号可见项目（含本机缓存元数据）',
          'Shows projects visible to the current account',
        );
      }
    }
    const hourlySec = $('hourly-section');
    if (hourlySec) hourlySec.hidden = state.dimension === 'project';
    const projectSec = $('project-detail-section');
    if (projectSec) projectSec.hidden = state.dimension !== 'project';
    handlers.onSyncPickers?.();

    const allRangeTotals = dayIndex.totals(buckets[0].from, buckets.at(-1)!.to, query, false);
    const legendFrag = document.createDocumentFragment();
    const modelKeys =
      state.dimension !== 'model'
        ? []
        : [...new Set([...(state.value.models || []).map((m) => effectiveModelKey(m, state.modelViewMode)), ...Object.keys(allRangeTotals.models)])];

    otherModelsCount = 0;
    hoveredLegendBtn = null;
    if (state.dimension === 'project') {
      const projList = sortProjectsForDisplay(
        (state.projectOverview?.projects || []).filter(
          (p) => (allRangeTotals.projects?.[p.projectKey]?.total ?? 0) > 0 || p.total > 0,
        ),
      );
      const projectIndexMap = state.hideAccountInfo
        ? buildProjectIndexMap(state.projectOverview?.projects, state.value?.manualEntries)
        : new Map<string, number>();
      for (const p of projList) {
        const button = createDomNode('button');
        const dot = createDomNode('i', 'dot');
        dot.style.setProperty('--model-color', palette.projectColor(p.projectKey));
        const projLabel = formatProjectDisplayName({
          projectKey: p.projectKey,
          name: p.name,
          kind: p.kind,
          hideAccountInfo: state.hideAccountInfo,
          projectIndexMap,
          lang: options.language.language,
        });
        button.append(dot, document.createTextNode(projLabel));
        button.type = 'button';
        button.dataset.legendKey = p.projectKey;
        button.setAttribute('aria-pressed', String(!state.disabledProjects.has(p.projectKey)));
        legendFrag.append(button);
      }
    } else if (state.dimension === 'user') {
      const activeUserSet = new Set(Object.keys(allRangeTotals.users).filter((u) => allRangeTotals.users[u].total > 0));
      const orderedActiveUsers = sortUsageUserKeys(
        (state.value.users || []).filter((user) => activeUserSet.has(user)),
        state.value,
      );
      for (const u of orderedActiveUsers) {
        const button = createDomNode('button');
        const dot = createDomNode('i', 'dot');
        dot.style.setProperty('--model-color', palette.userColor(u));
        if (u === 'legacy') dot.classList.add('legacy');
        button.append(dot, document.createTextNode(palette.userDisplayName(u, state.value, w, state.hideAccountInfo)));
        button.type = 'button';
        button.dataset.legendKey = u;
        button.setAttribute('aria-pressed', String(!state.disabledUsers.has(u)));
        legendFrag.append(button);
      }
    } else {
      const activeModelSet = new Set(Object.keys(allRangeTotals.models).filter((m) => allRangeTotals.models[m].total > 0));
      const inRangeModels = modelKeys.filter((m) => activeModelSet.has(m));
      const otherModels = modelKeys.filter((m) => !activeModelSet.has(m));
      otherModelsCount = otherModels.length;
      const makeModelBtn = (model: string): HTMLButtonElement => {
        const button = createDomNode('button');
        const dot = createDomNode('i', 'dot');
        dot.style.setProperty('--model-color', palette.modelColor(model, state.modelViewMode));
        button.append(dot, document.createTextNode(modelLabel(model, state.modelViewMode)));
        button.type = 'button';
        button.dataset.legendKey = model;
        button.setAttribute('aria-pressed', String(!state.disabledModels.has(model)));
        return button;
      };
      for (const model of inRangeModels) legendFrag.append(makeModelBtn(model));
      if (otherModels.length > 0) {
        const toggleBtn = createDomNode('button', 'toggle-all-models');
        toggleBtn.id = 'toggle-all-models';
        toggleBtn.type = 'button';
        toggleBtn.textContent = state.showAllModels
          ? w('收起历史模型 ▲', 'Collapse historical models ▲')
          : w(`更多历史模型 (${otherModels.length}) ▼`, `More historical models (${otherModels.length}) ▼`);
        toggleBtn.setAttribute('aria-expanded', String(state.showAllModels));
        const otherContainer = createDomNode('div', 'other-models');
        otherContainer.hidden = !state.showAllModels;
        for (const model of otherModels) otherContainer.append(makeModelBtn(model));
        legendFrag.append(toggleBtn, otherContainer);
      }
    }
    $('legend')?.replaceChildren(legendFrag);

    const isCostMode = state.chartMetric === 'cost';
    const useVariants = state.modelViewMode === 'simple';
    const bucketItemCosts: Array<Map<string, number>> = [];
    const bucketCosts = isCostMode
      ? buckets.map((bucket) => {
          const itemMap = new Map<string, number>();
          bucketItemCosts.push(itemMap);
          let sum = 0;
          if (state.dimension === 'project') {
            for (const pKey of Object.keys(bucket.projects || {})) {
              if (!state.disabledProjects.has(pKey)) {
                const c = modelsMapCostInBucket(bucket.projectModels?.[pKey], 0, state.customModelPrices).costUsd;
                itemMap.set(pKey, c);
                sum += c;
              }
            }
          } else if (state.dimension === 'user') {
            for (const u of Object.keys(bucket.users || {})) {
              if (!state.disabledUsers.has(u)) {
                const c = modelsMapCostInBucket(bucket.userModels?.[u], 0, state.customModelPrices).costUsd;
                itemMap.set(u, c);
                sum += c;
              }
            }
          } else {
            for (const model of Object.keys(bucket.models)) {
              if (!state.disabledModels.has(model)) {
                const c = modelCostInBucket(bucket, model, state.customModelPrices, useVariants).costUsd;
                itemMap.set(model, c);
                sum += c;
              }
            }
          }
          return sum;
        })
      : [];

    let ceiling: number;
    if (isCostMode) {
      const rawMax = Math.max(0, ...bucketCosts);
      if (rawMax <= 0) {
        ceiling = 1;
      } else {
        const mag = 10 ** Math.floor(Math.log10(rawMax));
        const norm = rawMax / mag;
        const step = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10;
        ceiling = step * mag;
      }
    } else {
      const max = Math.max(1, ...buckets.map((b) => b.total));
      const mag = 10 ** Math.floor(Math.log10(max));
      ceiling = max > 1 ? Math.ceil(max / mag) * mag : 1;
    }

    const chartHeight = chartEl?.clientHeight || 234;
    const topInset = 10;
    const plotHeight = Math.max(120, Math.min(227, chartHeight - 19 - topInset));

    const axisFrag = document.createDocumentFragment();
    const plotFrag = document.createDocumentFragment();
    for (let i = 0; i <= 4; i++) {
      const bottom = `${19 + (plotHeight * i) / 4}px`;
      const tickVal = (ceiling * i) / 4;
      const tickLabel = isCostMode ? ctx.formatMoney(tickVal, { compact: true }) : compactNum(tickVal);
      const label = createDomNode('span', '', tickLabel);
      label.style.bottom = bottom;
      axisFrag.append(label);
      const line = createDomNode('i', 'grid-line');
      line.style.bottom = bottom;
      plotFrag.append(line);
    }

    renderedBuckets = buckets;
    hoveredBarBtn = null;
    for (const [i, bucket] of buckets.entries()) {
      const button = createDomNode('button', 'bar-column');
      button.type = 'button';
      button.dataset.barIdx = String(i);
      button.dataset.from = bucket.from;
      button.dataset.to = bucket.to;
      button.setAttribute(
        'aria-label',
        `${bucket.from === bucket.to ? bucket.from : `${bucket.from} – ${bucket.to}`}: ${full(bucket.total)} Token`,
      );
      const isDrilled = Boolean(state.selectedBar && state.selectedBar.from === bucket.from && state.selectedBar.to === bucket.to);
      if (isDrilled) button.classList.add('selected');
      button.setAttribute('aria-pressed', String(isDrilled));
      const stack = createDomNode('div', 'stack');
      stack.style.borderRadius = '4px 4px 0 0';
      const costMap = isCostMode ? bucketItemCosts[i] : null;

      if (state.dimension === 'project') {
        const projEntries = Object.entries(bucket.projects || {})
          .map(([pKey, b]) => ({
            pKey,
            val: isCostMode ? (costMap?.get(pKey) ?? 0) : b.total,
          }))
          .filter((entry) => entry.val > 0 && !state.disabledProjects.has(entry.pKey))
          .sort((a, b) => b.val - a.val);
        for (const [j, { pKey, val }] of projEntries.entries()) {
          const height = (val / ceiling) * plotHeight;
          const bar = createDomNode('i', 'bar-segment');
          bar.dataset.project = pKey;
          bar.setAttribute('aria-hidden', 'true');
          bar.style.setProperty('--model-color', palette.projectColor(pKey));
          bar.style.height = `${height}px`;
          if (j && height >= 3) bar.style.boxShadow = 'inset 0 -1px 0 color-mix(in srgb,var(--pulse-background) 48%,transparent)';
          stack.append(bar);
        }
      } else if (state.dimension === 'user') {
        const userEntries = sortUsageUserKeys(state.value.users || [], state.value)
          .filter((u) => !state.disabledUsers.has(u))
          .map((u) => ({
            u,
            val: isCostMode ? (costMap?.get(u) ?? 0) : bucket.users[u]?.total || 0,
          }))
          .filter((entry) => entry.val > 0);
        for (const [j, { u, val }] of userEntries.entries()) {
          const height = (val / ceiling) * plotHeight;
          const bar = createDomNode('i', 'bar-segment');
          bar.dataset.user = u;
          bar.setAttribute('aria-hidden', 'true');
          bar.style.setProperty('--model-color', palette.userColor(u));
          if (u === 'legacy') bar.classList.add('legacy');
          bar.style.height = `${height}px`;
          if (j && height >= 3) bar.style.boxShadow = 'inset 0 -1px 0 color-mix(in srgb,var(--pulse-background) 48%,transparent)';
          stack.append(bar);
        }
      } else if (isCostMode) {
        const segments = modelKeys.filter((model) => !state.disabledModels.has(model) && (costMap?.get(model) ?? 0) > 0);
        for (const [j, model] of segments.entries()) {
          const height = ((costMap?.get(model) ?? 0) / ceiling) * plotHeight;
          const bar = createDomNode('i', 'bar-segment');
          bar.dataset.model = model;
          bar.setAttribute('aria-hidden', 'true');
          bar.style.setProperty('--model-color', palette.modelColor(model, state.modelViewMode));
          bar.style.height = `${height}px`;
          if (j && height >= 3) bar.style.boxShadow = 'inset 0 -1px 0 color-mix(in srgb,var(--pulse-background) 48%,transparent)';
          stack.append(bar);
        }
      } else {
        const segments = modelKeys.filter((model) => bucket.models[model]?.total > 0 && !state.disabledModels.has(model));
        for (const [j, model] of segments.entries()) {
          const height = (bucket.models[model].total / ceiling) * plotHeight;
          const bar = createDomNode('i', 'bar-segment');
          bar.dataset.model = model;
          bar.setAttribute('aria-hidden', 'true');
          bar.style.setProperty('--model-color', palette.modelColor(model, state.modelViewMode));
          bar.style.height = `${height}px`;
          if (j && height >= 3) bar.style.boxShadow = 'inset 0 -1px 0 color-mix(in srgb,var(--pulse-background) 48%,transparent)';
          stack.append(bar);
        }
      }

      if (isCostMode ? bucketCosts[i] <= 0 : !bucket.total) stack.append(createDomNode('i', 'empty-bar'));
      button.append(stack);

      const showX =
        state.period === 'day'
          ? buckets.length <= 31 || i % 3 === 0 || i === buckets.length - 1
          : state.period === 'custom'
            ? buckets.length > 31
              ? i % Math.ceil(buckets.length / 15) === 0 || i === buckets.length - 1
              : true
            : true;
      if (showX) {
        const xTxt =
          state.period === 'day'
            ? buckets.length <= 31 && /^\d{4}-\d{2}-\d{2}$/.test(bucket.from)
              ? String(Number(bucket.from.slice(8)))
              : String(i + 1)
            : state.period === 'week'
              ? bucket.from.slice(5)
              : state.period === 'month'
                ? bucket.from.slice(0, 7)
                : bucket.from.slice(5);
        button.append(createDomNode('span', 'x-label', xTxt));
      }

      plotFrag.append(button);
    }

    const hasVisibleData = isCostMode ? bucketCosts.some((c) => c > 0) : buckets.some((b) => b.total);
    if (!hasVisibleData) {
      const emptyMsg =
        state.dimension === 'project' && state.projectLoading
          ? w('正在加载所选范围项目用量…', 'Loading project statistics…')
          : isCostMode && buckets.some((b) => b.total > 0)
            ? w('所选时段模型均未配置价格', 'No priced models in this period')
            : w('所选时段暂无用量记录', 'No usage recorded in this period');
      plotFrag.append(createDomNode('div', 'chart-empty', emptyMsg));
    }
    $('axis')?.replaceChildren(axisFrag);
    plotEl?.replaceChildren(plotFrag);
    tooltip.invalidateHighlightCache();

    renderChartSummaryAndTable(ctx, dayIndex, palette, chartSummary, getQuery, handlers.onSelectProject);
    for (const b of view.querySelectorAll<HTMLElement>('[data-period]')) {
      b.setAttribute('aria-pressed', String(b.dataset.period === state.period));
    }
    if (state.dimension === 'project') {
      handlers.onRenderProjectDetail?.();
    } else {
      syncSmartHourlyExpand();
      renderHourlySpline(ctx, dayIndex, tooltip);
    }
  };

  // Container-level delegation on #legend
  const legendContainer = $('legend');
  const getDisabledSet = (): Set<string> =>
    state.dimension === 'project'
      ? state.disabledProjects
      : state.dimension === 'user'
        ? state.disabledUsers
        : state.disabledModels;
  const onLegendClick = (event: MouseEvent): void => {
    const target = event.target as Element | null;
    const toggleBtn = target?.closest<HTMLButtonElement>('#toggle-all-models');
    if (toggleBtn) {
      state.showAllModels = !state.showAllModels;
      toggleBtn.textContent = state.showAllModels
        ? w('收起历史模型 ▲', 'Collapse historical models ▲')
        : w(`更多历史模型 (${otherModelsCount}) ▼`, `More historical models (${otherModelsCount}) ▼`);
      toggleBtn.setAttribute('aria-expanded', String(state.showAllModels));
      const otherContainer = legendContainer?.querySelector<HTMLElement>('.other-models');
      if (otherContainer) otherContainer.hidden = !state.showAllModels;
      return;
    }
    const btn = target?.closest<HTMLButtonElement>('button[data-legend-key]');
    const key = btn?.dataset.legendKey;
    if (!key) return;
    const disabled = getDisabledSet();
    if (disabled.has(key)) disabled.delete(key);
    else disabled.add(key);
    renderChart();
  };
  const onLegendPointerOver = (event: PointerEvent): void => {
    const btn = (event.target as Element | null)?.closest<HTMLButtonElement>('button[data-legend-key]');
    if (!btn || btn === hoveredLegendBtn) return;
    hoveredLegendBtn = btn;
    const key = btn.dataset.legendKey;
    if (!key) return;
    tooltip.highlightItem(getDisabledSet().has(key) ? null : key);
  };
  const onLegendPointerOut = (event: PointerEvent): void => {
    if (!hoveredLegendBtn) return;
    const related = event.relatedTarget as Node | null;
    if (related && hoveredLegendBtn.contains(related)) return;
    hoveredLegendBtn = null;
    tooltip.highlightItem(null);
  };
  const onLegendPointerLeave = (): void => {
    hoveredLegendBtn = null;
    tooltip.highlightItem(null);
  };
  legendContainer?.addEventListener('click', onLegendClick);
  legendContainer?.addEventListener('pointerover', onLegendPointerOver);
  legendContainer?.addEventListener('pointerout', onLegendPointerOut);
  legendContainer?.addEventListener('pointerleave', onLegendPointerLeave);

  // Container-level delegation on #plot
  const plotContainer = $('plot');
  const resolveBarButton = (target: EventTarget | null): HTMLButtonElement | null =>
    (target as Element | null)?.closest?.<HTMLButtonElement>('button.bar-column[data-bar-idx]') ?? null;
  const resolveSegmentItem = (target: EventTarget | null): string | null => {
    const seg = (target as Element | null)?.closest?.<HTMLElement>('.bar-segment');
    if (!seg) return null;
    return state.dimension === 'user'
      ? seg.dataset.user || null
      : state.dimension === 'project'
        ? seg.dataset.project || null
        : seg.dataset.model || null;
  };
  const onPlotPointerOver = (event: PointerEvent): void => {
    const btn = resolveBarButton(event.target);
    if (!btn) return;
    hoveredBarBtn = btn;
    const bucket = renderedBuckets[Number(btn.dataset.barIdx)];
    if (bucket) tooltip.show(bucket, btn, resolveSegmentItem(event.target));
  };
  const onPlotPointerMove = (event: PointerEvent): void => {
    const btn = resolveBarButton(event.target);
    if (!btn) return;
    const bucket = renderedBuckets[Number(btn.dataset.barIdx)];
    if (bucket) tooltip.show(bucket, btn, resolveSegmentItem(event.target));
  };
  const onPlotPointerOut = (event: PointerEvent): void => {
    if (!hoveredBarBtn) return;
    const related = event.relatedTarget as Node | null;
    if (related && hoveredBarBtn.contains(related)) return;
    hoveredBarBtn = null;
    tooltip.hide();
  };
  const onPlotPointerLeave = (): void => {
    hoveredBarBtn = null;
    tooltip.hide();
  };
  const onPlotFocusIn = (event: FocusEvent): void => {
    const btn = resolveBarButton(event.target);
    if (!btn) return;
    const bucket = renderedBuckets[Number(btn.dataset.barIdx)];
    if (bucket) tooltip.show(bucket, btn);
  };
  const onPlotFocusOut = (): void => {
    tooltip.hide();
  };
  const onPlotClick = (event: MouseEvent): void => {
    const btn = resolveBarButton(event.target);
    if (!btn) return;
    const bucket = renderedBuckets[Number(btn.dataset.barIdx)];
    if (!bucket) return;
    event.stopPropagation();
    state.anchor = bucket.from;
    state.selectedBar =
      state.selectedBar && state.selectedBar.from === bucket.from && state.selectedBar.to === bucket.to ? null : bucket;
    updateDrilldownView();
  };
  plotContainer?.addEventListener('pointerover', onPlotPointerOver);
  plotContainer?.addEventListener('pointermove', onPlotPointerMove);
  plotContainer?.addEventListener('pointerout', onPlotPointerOut);
  plotContainer?.addEventListener('pointerleave', onPlotPointerLeave);
  plotContainer?.addEventListener('focusin', onPlotFocusIn);
  plotContainer?.addEventListener('focusout', onPlotFocusOut);
  plotContainer?.addEventListener('click', onPlotClick);

  return {
    renderChart,
    updateDrilldownView,
    dispose() {
      renderedBuckets = [];
      hoveredLegendBtn = null;
      hoveredBarBtn = null;
      legendContainer?.removeEventListener('click', onLegendClick);
      legendContainer?.removeEventListener('pointerover', onLegendPointerOver);
      legendContainer?.removeEventListener('pointerout', onLegendPointerOut);
      legendContainer?.removeEventListener('pointerleave', onLegendPointerLeave);
      plotContainer?.removeEventListener('pointerover', onPlotPointerOver);
      plotContainer?.removeEventListener('pointermove', onPlotPointerMove);
      plotContainer?.removeEventListener('pointerout', onPlotPointerOut);
      plotContainer?.removeEventListener('pointerleave', onPlotPointerLeave);
      plotContainer?.removeEventListener('focusin', onPlotFocusIn);
      plotContainer?.removeEventListener('focusout', onPlotFocusOut);
      plotContainer?.removeEventListener('click', onPlotClick);
    },
  };
}
