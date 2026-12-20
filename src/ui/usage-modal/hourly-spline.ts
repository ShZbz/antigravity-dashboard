import type { UsageBucketCounts } from '../../contracts/index.ts';
import { SVG_NS } from '../shared/model-donut.ts';
import { modelCostInBucket, normalizeHourModelsMap, type UsageDayIndex } from './aggregator.ts';
import { effectiveModelKey } from './palette.ts';
import type { TooltipController } from './tooltip.ts';
import type { UsageDomContext, UsageTotalsResult } from './types.ts';

export interface SplinePointInput {
  x: number;
  y: number;
  val?: number;
}

export interface CatmullRomSvgPathResult {
  pathD: string;
  areaD: string;
}

function fmt1(v: number): string {
  if (!Number.isFinite(v)) return '0.0';
  const sign = v < 0 ? -1 : 1;
  const scaled = Math.round(Math.abs(v) * 10);
  const rounded = scaled === 0 ? 0 : (sign * scaled) / 10;
  return rounded.toFixed(1);
}

function isBaselinePoint(p: SplinePointInput, baselineY: number): boolean {
  if (typeof p.val === 'number' && Number.isFinite(p.val)) {
    return p.val === 0;
  }
  return Math.abs(p.y - baselineY) <= 1e-9 || p.y >= baselineY;
}

/**
 * Pure browser Catmull-Rom to cubic Bezier SVG path compiler with 0.1px formatting parity
 * to Rust `svg_compiler::compile_catmull_rom_svg_path`.
 */
export function compileCatmullRomSvgPathFallback(
  points: readonly SplinePointInput[],
  baselineY: number,
  tension = 0.5,
  minY?: number,
): CatmullRomSvgPathResult {
  if (!Number.isFinite(baselineY) || !Array.isArray(points) || points.length === 0) {
    return { pathD: '', areaD: '' };
  }
  const pts = points.filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.y));
  if (pts.length === 0) {
    return { pathD: '', areaD: '' };
  }
  const safeTension = Number.isFinite(tension) ? tension : 0.5;
  let resolvedMinY = typeof minY === 'number' && Number.isFinite(minY) ? minY : baselineY;
  if (typeof minY !== 'number' || !Number.isFinite(minY)) {
    for (const p of pts) {
      if (p.y < resolvedMinY) resolvedMinY = p.y;
    }
  }
  const lo = Math.min(resolvedMinY, baselineY);
  const hi = Math.max(resolvedMinY, baselineY);

  let pathD = `M ${fmt1(pts[0].x)},${fmt1(pts[0].y)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(pts.length - 1, i + 2)];
    const cp1x = p1.x + ((p2.x - p0.x) * safeTension) / 3;
    const cp2x = p2.x - ((p3.x - p1.x) * safeTension) / 3;
    let cp1y = p1.y + ((p2.y - p0.y) * safeTension) / 3;
    let cp2y = p2.y - ((p3.y - p1.y) * safeTension) / 3;
    const p1Zero = isBaselinePoint(p1, baselineY);
    const p2Zero = isBaselinePoint(p2, baselineY);
    if (p1Zero && p2Zero) {
      cp1y = baselineY;
      cp2y = baselineY;
    } else {
      if (p1Zero) cp1y = baselineY;
      if (p2Zero) cp2y = baselineY;
      cp1y = Math.min(hi, Math.max(lo, cp1y));
      cp2y = Math.min(hi, Math.max(lo, cp2y));
    }
    pathD += ` C ${fmt1(cp1x)},${fmt1(cp1y)} ${fmt1(cp2x)},${fmt1(cp2y)} ${fmt1(p2.x)},${fmt1(p2.y)}`;
  }
  const baseS = fmt1(baselineY);
  const areaD = `${pathD} L ${fmt1(pts[pts.length - 1].x)},${baseS} L ${fmt1(pts[0].x)},${baseS} Z`;
  return { pathD, areaD };
}

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {},
  txt?: string,
): SVGElementTagNameMap[K] {
  const n = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  if (txt !== undefined) n.textContent = txt;
  return n;
}

interface HourlyHoverEntry {
  x: string;
  y: string;
  val: number;
  circle: SVGCircleElement;
  bucket: UsageTotalsResult;
}

interface HourlyChartDelegationState {
  entries: HourlyHoverEntry[];
  crosshair: SVGLineElement;
  focusRing: SVGCircleElement;
  tooltip: TooltipController;
  activeHour: number | null;
}

const hourlyChartDelegations = new WeakMap<HTMLElement, HourlyChartDelegationState>();

function bindHourlyChartDelegation(
  chartEl: HTMLElement,
  nextState: Omit<HourlyChartDelegationState, 'activeHour'>,
): void {
  const existing = hourlyChartDelegations.get(chartEl);
  if (existing) {
    existing.entries = nextState.entries;
    existing.crosshair = nextState.crosshair;
    existing.focusRing = nextState.focusRing;
    existing.tooltip = nextState.tooltip;
    existing.activeHour = null;
    return;
  }
  const delegate: HourlyChartDelegationState = { ...nextState, activeHour: null };
  hourlyChartDelegations.set(chartEl, delegate);

  const clearActive = (): void => {
    if (delegate.activeHour !== null) {
      const prev = delegate.entries[delegate.activeHour];
      if (prev) {
        prev.circle.setAttribute('r', prev.val > 0 ? '2.5' : '1.5');
        prev.circle.setAttribute('fill-opacity', prev.val > 0 ? '1' : '0.4');
      }
      delegate.activeHour = null;
    }
    delegate.crosshair.style.opacity = '0';
    delegate.focusRing.style.opacity = '0';
    delegate.tooltip.hide();
  };

  chartEl.addEventListener('pointerover', (event) => {
    const bar = (event.target as Element | null)?.closest?.<SVGRectElement>('.hourly-hover');
    if (!bar) return;
    const h = Number(bar.getAttribute('data-h'));
    if (!Number.isInteger(h) || h === delegate.activeHour) return;
    const entry = delegate.entries[h];
    if (!entry) return;
    if (delegate.activeHour !== null) {
      const prev = delegate.entries[delegate.activeHour];
      if (prev) {
        prev.circle.setAttribute('r', prev.val > 0 ? '2.5' : '1.5');
        prev.circle.setAttribute('fill-opacity', prev.val > 0 ? '1' : '0.4');
      }
    }
    delegate.activeHour = h;
    delegate.crosshair.setAttribute('x1', entry.x);
    delegate.crosshair.setAttribute('x2', entry.x);
    delegate.crosshair.style.opacity = '1';
    delegate.focusRing.setAttribute('cx', entry.x);
    delegate.focusRing.setAttribute('cy', entry.y);
    delegate.focusRing.style.opacity = '1';
    entry.circle.setAttribute('r', '4');
    entry.circle.setAttribute('fill-opacity', '1');
    delegate.tooltip.show(entry.bucket, bar);
  });

  chartEl.addEventListener('pointerout', (event) => {
    if (delegate.activeHour === null) return;
    const related = event.relatedTarget as Element | null;
    if (related?.closest?.('.hourly-hover')) return;
    clearActive();
  });

  chartEl.addEventListener('pointerleave', clearActive);
}

function pickHourModels(
  primary: Record<string, Record<string, UsageBucketCounts>> | null | undefined,
  fallback: Record<string, Record<string, UsageBucketCounts>> | null | undefined,
): Record<string, Record<string, UsageBucketCounts>> | null | undefined {
  if (primary && Object.keys(primary).length > 0) return primary;
  if (fallback && Object.keys(fallback).length > 0) return fallback;
  return primary ?? fallback;
}

export function renderHourlySpline(
  ctx: UsageDomContext,
  dayIndex: UsageDayIndex,
  tooltip: TooltipController,
): void {
  const { $, text, state, w, compactNum, formatMoney } = ctx;
  const section = $('hourly-section');
  if (!section || !state.value) return;

  text('hourly-toggle-title', '');
  text('hourly-mode-combined', w('时段合集', 'Period total'));
  text('hourly-mode-today', w('今日', 'Today'));
  $('hourly-mode-combined')?.setAttribute('aria-pressed', String(state.hourlyMode === 'combined'));
  $('hourly-mode-today')?.setAttribute('aria-pressed', String(state.hourlyMode === 'today'));
  section.classList.toggle('is-open', state.hourlyExpanded);
  $('hourly-toggle')?.setAttribute('aria-expanded', String(state.hourlyExpanded));
  const content = $('hourly-content');
  if (content) {
    content.hidden = false;
    content.inert = !state.hourlyExpanded;
  }

  let hours: number[] | null | undefined = null;
  let hourRequests: number[] | null | undefined = null;
  let hasHourRequests = false;
  let rawHourModels: Array<Record<string, UsageBucketCounts>> | null = null;
  let hasHourModels = false;
  if (state.hourlyMode === 'today') {
    const todayDay = dayIndex.dayMap.get(state.value.today);
    hours = state.value.todayHours || todayDay?.hours;
    hourRequests = state.value.todayHourRequests || todayDay?.hourRequests;
    hasHourRequests = Array.isArray(hourRequests) && hourRequests.length >= 24;
    rawHourModels = normalizeHourModelsMap(pickHourModels(state.value.todayHourModels, todayDay?.hourModels));
    text('hourly-title', w('今日 24 小时用量趋势', "Today's 24-Hour Trend"));
  } else {
    const isSingleDay = state.selectedBar && state.selectedBar.from === state.selectedBar.to;
    if (isSingleDay && state.selectedBar) {
      const targetDate = state.selectedBar.from;
      const day = dayIndex.dayMap.get(targetDate);
      hours = day?.hours || (targetDate === state.value.today ? state.value.todayHours : null);
      hourRequests = day?.hourRequests || (targetDate === state.value.today ? state.value.todayHourRequests : null);
      hasHourRequests = Array.isArray(hourRequests) && hourRequests.length >= 24;
      rawHourModels = normalizeHourModelsMap(
        pickHourModels(day?.hourModels, targetDate === state.value.today ? state.value.todayHourModels : null),
      );
      text(
        'hourly-title',
        targetDate === state.value.today
          ? w('今日 24 小时用量趋势', "Today's 24-Hour Trend")
          : w(`${targetDate} 24 小时用量趋势`, `${targetDate} 24-Hour Trend`),
      );
    } else {
      const start = state.selectedBar ? state.selectedBar.from : state.currentBuckets[0]?.from || state.value.today;
      const end = state.selectedBar ? state.selectedBar.to : state.currentBuckets.at(-1)?.to || state.value.today;
      const stats = dayIndex.aggregateHourlyRangeStats(start, end);
      hours = stats.hours;
      hourRequests = stats.requests;
      hasHourRequests = stats.hasRequests;
      rawHourModels = stats.hourModels;
      hasHourModels = stats.hasHourModels;
      text(
        'hourly-title',
        w('所选时段 24 小时聚合分布', 'Period 24-Hour Distribution') +
          (state.currentBuckets.length ? ` (${start} – ${end})` : ''),
      );
    }
  }

  if (!hours || !Array.isArray(hours) || hours.length < 24) hours = Array<number>(24).fill(0);
  if (!hourRequests || !Array.isArray(hourRequests) || hourRequests.length < 24) {
    hourRequests = Array<number>(24).fill(0);
    if (hours.some((v) => v > 0)) hasHourRequests = false;
    else hasHourRequests = true;
  }
  const hasPositiveRawTokens = hours.some((v) => v > 0);
  if (state.hourlyMode === 'today' || Boolean(state.selectedBar && state.selectedBar.from === state.selectedBar.to)) {
    hasHourModels = Boolean(
      rawHourModels && (!hasPositiveRawTokens || rawHourModels.some((m) => Object.keys(m).length > 0)),
    );
  }

  const filterByDisabledModels = hasHourModels && state.dimension === 'model' && state.disabledModels.size > 0;
  const hourBuckets: UsageTotalsResult[] = [];
  const hourTokens: number[] = Array<number>(24).fill(0);
  const hourCosts: number[] = Array<number>(24).fill(0);
  let totalHourlyTokens = 0;
  let totalHourlyCostUsd = 0;
  let anyHourlyPriced = false;
  let anyHourlyUnpriced = false;

  for (let h = 0; h < 24; h++) {
    const models: Record<string, UsageBucketCounts> = {};
    const modelVariants: Record<string, Record<string, UsageBucketCounts>> = {};
    let filteredTokens = 0;
    let filteredReqs = 0;
    const rawMap = rawHourModels?.[h];
    if (rawMap) {
      for (const [rawModel, counts] of Object.entries(rawMap)) {
        if (!counts) continue;
        const key = effectiveModelKey(rawModel, state.modelViewMode);
        if (filterByDisabledModels && state.disabledModels.has(key)) continue;
        const m = (models[key] ??= { total: 0, requests: 0, uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
        m.total += counts.total || 0;
        m.requests += counts.requests || 0;
        m.uncached += counts.uncached || 0;
        m.cacheRead += counts.cacheRead || 0;
        m.cacheWrite += counts.cacheWrite || 0;
        m.output += counts.output || 0;
        const gv = (modelVariants[key] ??= {});
        const v = (gv[rawModel] ??= { total: 0, requests: 0, uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
        v.total += counts.total || 0;
        v.requests += counts.requests || 0;
        v.uncached += counts.uncached || 0;
        v.cacheRead += counts.cacheRead || 0;
        v.cacheWrite += counts.cacheWrite || 0;
        v.output += counts.output || 0;
        filteredTokens += counts.total || 0;
        filteredReqs += counts.requests || 0;
      }
    }
    const tok = filterByDisabledModels ? filteredTokens : hours[h] || 0;
    const reqCount = filterByDisabledModels ? filteredReqs : hasHourRequests ? hourRequests[h] || 0 : 0;
    const bucket: UsageTotalsResult = {
      from: `${String(h).padStart(2, '0')}:00`,
      to: `${String(h).padStart(2, '0')}:59`,
      total: tok,
      requests: reqCount,
      requestsKnown: filterByDisabledModels ? true : hasHourRequests,
      models,
      modelVariants,
      users: {},
      legacyTokens: 0,
    };
    let hCostUsd = 0;
    let hHasPriced = false;
    let hHasUnpriced = false;
    const mKeys = Object.keys(models);
    for (const mKey of mKeys) {
      const c = modelCostInBucket(bucket, mKey, state.customModelPrices, true);
      hCostUsd += c.costUsd;
      if (!c.complete) hHasUnpriced = true;
      if (c.costUsd > 0 || (models[mKey].total > 0 && c.complete)) hHasPriced = true;
    }
    if (tok > 0 && mKeys.length === 0) hHasUnpriced = true;
    hourBuckets[h] = bucket;
    hourTokens[h] = tok;
    hourCosts[h] = hCostUsd;
    totalHourlyTokens += tok;
    totalHourlyCostUsd += hCostUsd;
    if (hHasPriced) anyHourlyPriced = true;
    if (hHasUnpriced) anyHourlyUnpriced = true;
  }

  const isSingleDay = state.hourlyMode === 'today' || Boolean(state.selectedBar && state.selectedBar.from === state.selectedBar.to);
  const isCostMode = state.chartMetric === 'cost';
  const allHourlyUnpriced =
    totalHourlyTokens > 0 && totalHourlyCostUsd === 0 && anyHourlyUnpriced && !anyHourlyPriced;
  const costPart = allHourlyUnpriced
    ? formatMoney(0, { unpriced: true })
    : formatMoney(totalHourlyCostUsd, { approx: true });
  const showSubtitleCost = hasHourModels || totalHourlyTokens === 0;
  const modeSuffix = isCostMode
    ? !isSingleDay
      ? w('24小时合集成本', '24-hour aggregate cost')
      : w('每小时成本', 'hourly cost')
    : !isSingleDay
      ? w('24小时合集用量', '24-hour aggregate')
      : w('每小时用量', 'hourly distribution');
  const plotValues = isCostMode ? hourCosts : hourTokens;
  let peakHour = -1;
  let peakVal = 0;
  for (let h = 0; h < 24; h++) {
    if (plotValues[h] > peakVal) {
      peakVal = plotValues[h];
      peakHour = h;
    }
  }
  const peakText =
    peakHour >= 0 && peakVal > 0
      ? isCostMode
        ? formatMoney(peakVal, { compact: true })
        : compactNum(peakVal)
      : '';
  text(
    'hourly-meta',
    peakText
      ? w(`峰值 ${String(peakHour).padStart(2, '0')}:00 (${peakText})`, `Peak ${String(peakHour).padStart(2, '0')}:00 (${peakText})`)
      : '',
  );
  text(
    'hourly-subtitle',
    isCostMode
      ? `${costPart} · ${compactNum(totalHourlyTokens)} Token · ${modeSuffix}`
      : showSubtitleCost
        ? `${compactNum(totalHourlyTokens)} Token · ${costPart} · ${modeSuffix}`
        : `${compactNum(totalHourlyTokens)} Token · ${modeSuffix}`,
  );
  if (!state.hourlyExpanded) return;

  let maxVal: number;
  if (isCostMode) {
    const rawMax = Math.max(0, ...plotValues);
    if (rawMax <= 0) {
      maxVal = 1;
    } else {
      const mag = 10 ** Math.floor(Math.log10(rawMax));
      const norm = rawMax / mag;
      const step = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10;
      maxVal = step * mag;
    }
  } else {
    maxVal = Math.max(1, ...plotValues);
  }
  const padL = 44;
  const padR = 15;
  const padT = 15;
  const padB = 25;
  const wPlot = 556;
  const hPlot = 90;
  const width = padL + wPlot + padR;
  const height = padT + hPlot + padB;
  const baseY = padT + hPlot;

  const pts = plotValues.map((v, i) => ({
    x: padL + (i / 23) * wPlot,
    y: baseY - (v / maxVal) * hPlot,
    val: v,
    hour: i,
  }));

  const { pathD, areaD } = compileCatmullRomSvgPathFallback(pts, baseY, 0.5, padT);

  const svg = svgEl('svg', { viewBox: `0 0 ${width} ${height}`, width: '100%', height, preserveAspectRatio: 'none' });
  svg.style.overflow = 'visible';
  const defs = svgEl('defs');
  const grad = svgEl('linearGradient', {
    id: 'hourly-area-grad',
    gradientUnits: 'userSpaceOnUse',
    x1: '0',
    y1: padT,
    x2: '0',
    y2: baseY,
  });
  grad.append(
    svgEl('stop', { offset: '0%', 'stop-color': 'var(--pulse-accent)', 'stop-opacity': '0.30' }),
    svgEl('stop', { offset: '55%', 'stop-color': 'var(--pulse-accent-2, var(--pulse-accent))', 'stop-opacity': '0.09' }),
    svgEl('stop', { offset: '100%', 'stop-color': 'var(--pulse-accent-2, var(--pulse-accent))', 'stop-opacity': '0.0' }),
  );
  const lineGrad = svgEl('linearGradient', {
    id: 'hourly-line-grad',
    gradientUnits: 'userSpaceOnUse',
    x1: padL,
    y1: '0',
    x2: padL + wPlot,
    y2: '0',
  });
  lineGrad.append(
    svgEl('stop', { offset: '0%', 'stop-color': 'var(--pulse-accent-3, var(--pulse-accent))' }),
    svgEl('stop', { offset: '50%', 'stop-color': 'var(--pulse-accent)' }),
    svgEl('stop', { offset: '100%', 'stop-color': 'var(--pulse-accent-2, var(--pulse-accent))' }),
  );
  defs.append(grad, lineGrad);
  svg.append(defs);

  for (const r of [0, 0.5, 1]) {
    const gy = padT + hPlot * (1 - r);
    const tickLabel = isCostMode ? formatMoney(maxVal * r, { compact: true }) : compactNum(maxVal * r);
    const gridAttrs: Record<string, string | number> = {
      x1: padL,
      y1: gy.toFixed(1),
      x2: padL + wPlot,
      y2: gy.toFixed(1),
      stroke: 'var(--pulse-border-hairline, var(--pulse-separator))',
      'stroke-width': '1',
    };
    if (r > 0) gridAttrs['stroke-dasharray'] = '2 3';
    svg.append(
      svgEl('line', gridAttrs),
      svgEl('text', { x: padL - 6, y: (gy + 3).toFixed(1), 'text-anchor': 'end', fill: 'var(--pulse-subtle, var(--pulse-muted))', 'font-size': '9' }, tickLabel),
    );
  }
  svg.append(
    svgEl('path', { d: areaD, fill: 'url(#hourly-area-grad)', class: 'hourly-area' }),
    svgEl('path', { d: pathD, fill: 'none', stroke: 'url(#hourly-line-grad)', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', class: 'hourly-line' }),
  );

  const crosshair = svgEl('line', { class: 'hourly-crosshair', x1: '0', y1: padT, x2: '0', y2: baseY, stroke: 'var(--pulse-accent)', 'stroke-opacity': '0.45', 'stroke-width': '1', 'stroke-dasharray': '3 3' });
  crosshair.style.opacity = '0';
  const focusRing = svgEl('circle', { class: 'hourly-focus-ring', cx: '0', cy: '0', r: '5.5', fill: 'none', stroke: 'var(--pulse-accent)', 'stroke-opacity': '0.7', 'stroke-width': '1.5' });
  focusRing.style.opacity = '0';
  svg.append(crosshair);

  const circles = pts.map((p) => {
    const c = svgEl('circle', { class: 'hourly-pt', cx: p.x.toFixed(1), cy: p.y.toFixed(1), r: p.val > 0 ? '2.5' : '1.5', fill: 'var(--pulse-accent)', 'fill-opacity': p.val > 0 ? '1' : '0.35' });
    svg.append(c);
    return c;
  });
  svg.append(focusRing);

  for (const h of [0, 4, 8, 12, 16, 20, 23]) {
    svg.append(svgEl('text', { x: pts[h].x.toFixed(1), y: height - 6, 'text-anchor': 'middle', fill: 'var(--pulse-subtle, var(--pulse-muted))', 'font-size': '9' }, `${String(h).padStart(2, '0')}:00`));
  }

  const hoverEntries: HourlyHoverEntry[] = [];
  for (const p of pts) {
    const bucket = hourBuckets[p.hour];
    const bar = svgEl('rect', {
      x: (p.x - wPlot / 46).toFixed(1),
      y: padT,
      width: (wPlot / 23).toFixed(1),
      height: hPlot,
      fill: 'transparent',
      class: 'hourly-hover',
      'data-h': p.hour,
      'data-v': bucket.total,
      'data-req': bucket.requests,
      'data-cost': hourCosts[p.hour].toFixed(6),
    });
    bar.style.cursor = 'pointer';
    hoverEntries[p.hour] = {
      x: p.x.toFixed(1),
      y: p.y.toFixed(1),
      val: p.val,
      circle: circles[p.hour],
      bucket,
    };
    svg.append(bar);
  }
  const chartEl = $('hourly-chart');
  if (chartEl) {
    chartEl.replaceChildren(svg);
    bindHourlyChartDelegation(chartEl, { entries: hoverEntries, crosshair, focusRing, tooltip });
  }
}
