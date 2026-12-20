import type { UsageSummarySnapshot } from '../../contracts/index.ts';
import { compact } from '../../shared/format.ts';
import { SVG_NS } from '../shared/model-donut.ts';
import { addDays, shiftMonth, startOfWeek, type UsageDayIndex } from './aggregator.ts';
import { compileCatmullRomSvgPathFallback } from './hourly-spline.ts';

export type KpiDeltaTone = 'up' | 'down' | 'flat';

export interface KpiDeltaFormatOptions {
  label: string;
  zeroBaselineText: string;
  baselineDesc: string;
  w: (cn: string, en: string) => string;
}

export interface KpiDeltaResult {
  deltaPct: number | null;
  deltaText: string;
  deltaTone: KpiDeltaTone;
  deltaTitle: string;
}

export interface KpiTrendMetric extends KpiDeltaResult {
  series: number[];
  baselineLabel: string;
  prevTokens: number;
}

function dayTokens(dayIndex: UsageDayIndex | undefined, date: string): number {
  if (!dayIndex) return 0;
  const cached = dayIndex.getDayCost(date);
  if (cached) return cached.total;
  const raw = dayIndex.dayMap.get(date);
  if (!raw) return 0;
  let total = 0;
  for (const counts of Object.values(raw.models || {})) {
    total += counts?.total || 0;
  }
  return total;
}

function sumRangeTokens(dayIndex: UsageDayIndex | undefined, from: string, to: string): number {
  if (!dayIndex || !from || !to || from > to) return 0;
  const entries = dayIndex.getRangeDayCosts(from, to);
  let sum = 0;
  for (const e of entries) sum += e.total;
  return sum;
}

function dailySeries(dayIndex: UsageDayIndex | undefined, from: string, to: string): number[] {
  const out: number[] = [];
  if (!from || !to || from > to) return out;
  for (let d = from; d <= to; d = addDays(d, 1)) {
    out.push(dayTokens(dayIndex, d));
  }
  return out;
}

export function buildFull24hSeries(value: UsageSummarySnapshot, dayIndex?: UsageDayIndex): number[] {
  const rawHours = value.todayHours || dayIndex?.dayMap.get(value.today)?.hours;
  if (!Array.isArray(rawHours) || rawHours.length < 24) {
    return Array<number>(24).fill(0);
  }
  return Array.from({ length: 24 }, (_, i) => {
    const n = Number(rawHours[i] || 0);
    return Number.isFinite(n) && n > 0 ? n : 0;
  });
}

function compactTokens(value: number, isZh: boolean): string {
  const safe = Number.isFinite(value) && value > 0 ? value : 0;
  return compact(safe, { localeFallback: isZh ? 'zh-CN' : 'en-US' });
}

function formatMultiplier(ratio: number, capAt999: boolean): string {
  if (capAt999 && ratio >= 999.5) return '>999×';
  if (ratio < 100) return `${ratio.toFixed(1).replace(/\.0$/, '')}×`;
  return `${Math.round(ratio).toLocaleString('en-US')}×`;
}

function formatSignedPctDetail(pct: number): string {
  const abs = Math.abs(pct);
  if (abs < 0.05) return '0.0%';
  const sign = pct > 0 ? '+' : '-';
  if (abs >= 99.95) {
    return `${sign}${Math.round(abs).toLocaleString('en-US')}%`;
  }
  return `${sign}${abs.toFixed(1)}%`;
}

function formatDateRange(from: string, to: string): string {
  return from === to ? from : `${from} – ${to}`;
}

export function formatDelta(
  current: number,
  prev: number,
  options: KpiDeltaFormatOptions,
): KpiDeltaResult {
  const { label, zeroBaselineText, baselineDesc, w } = options;
  const cur = Number.isFinite(current) && current > 0 ? current : 0;
  const base = Number.isFinite(prev) && prev > 0 ? prev : 0;

  if (base <= 0 && cur <= 0) {
    return { deltaPct: null, deltaText: '', deltaTone: 'flat', deltaTitle: '' };
  }

  const isZh = w('zh', 'en') === 'zh';
  const curStr = compactTokens(cur, isZh);

  if (base <= 0) {
    const deltaTitle = w(
      `Token 环比（对比 ${baselineDesc}）：前期无用量，本期已用 ${curStr} Token`,
      `Token delta (vs ${baselineDesc}): no prior usage, ${curStr} tokens this period`,
    );
    return {
      deltaPct: null,
      deltaText: zeroBaselineText,
      deltaTone: 'flat',
      deltaTitle,
    };
  }

  const ratio = cur / base;
  const pct = ((cur - base) / base) * 100;
  if (!Number.isFinite(pct) || !Number.isFinite(ratio)) {
    return { deltaPct: null, deltaText: '', deltaTone: 'flat', deltaTitle: '' };
  }

  const baseStr = compactTokens(base, isZh);
  const pctDetail = formatSignedPctDetail(pct);
  const multDetail = ratio >= 2 ? formatMultiplier(ratio, false) : '';
  const deltaTitle = multDetail
    ? w(
        `Token 环比（对比 ${baselineDesc}）：${curStr} vs ${baseStr} Token（${pctDetail}，约 ${multDetail}）`,
        `Token delta (vs ${baselineDesc}): ${curStr} vs ${baseStr} tokens (${pctDetail}, ~${multDetail})`,
      )
    : w(
        `Token 环比（对比 ${baselineDesc}）：${curStr} vs ${baseStr} Token（${pctDetail}）`,
        `Token delta (vs ${baselineDesc}): ${curStr} vs ${baseStr} tokens (${pctDetail})`,
      );

  const abs = Math.abs(pct);
  if (abs < 0.05) {
    return {
      deltaPct: 0,
      deltaText: `0.0% ${label}`,
      deltaTone: 'flat',
      deltaTitle,
    };
  }

  if (ratio >= 10) {
    return {
      deltaPct: pct,
      deltaText: `${formatMultiplier(ratio, true)} ${label}`,
      deltaTone: 'up',
      deltaTitle,
    };
  }

  const sign = pct > 0 ? '+' : '-';
  const numStr = abs >= 99.95 ? `${Math.round(abs)}%` : `${abs.toFixed(1)}%`;
  return {
    deltaPct: pct,
    deltaText: `${sign}${numStr} ${label}`,
    deltaTone: pct > 0 ? 'up' : 'down',
    deltaTitle,
  };
}

export function computeKpiTrends(
  value: UsageSummarySnapshot,
  dayIndex: UsageDayIndex | undefined,
  w: (cn: string, en: string) => string,
): [KpiTrendMetric, KpiTrendMetric, KpiTrendMetric] {
  const today = value.today;
  if (!today) {
    const empty: KpiTrendMetric = {
      series: [],
      deltaPct: null,
      deltaText: '',
      deltaTone: 'flat',
      deltaTitle: '',
      baselineLabel: '',
      prevTokens: 0,
    };
    return [empty, empty, empty];
  }

  // 1. Today vs Yesterday (full 24h series)
  const yesterday = addDays(today, -1);
  const yesterdayTokens = dayTokens(dayIndex, yesterday);
  const todayDelta = formatDelta(value.todayTokens, yesterdayTokens, {
    label: w('较昨日', 'vs yesterday'),
    zeroBaselineText: w('昨日无用量', 'None yesterday'),
    baselineDesc: w(`${yesterday} 昨日全天`, `${yesterday} full day`),
    w,
  });
  const todayTrend: KpiTrendMetric = {
    series: buildFull24hSeries(value, dayIndex),
    ...todayDelta,
    baselineLabel: yesterday,
    prevTokens: yesterdayTokens,
  };

  // 2. This Week (elapsed Mon..today) vs Last Week (same elapsed N days)
  const weekStart = startOfWeek(today);
  const elapsedWeekDays = Math.max(
    1,
    Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${weekStart}T00:00:00Z`)) / 86400000) + 1,
  );
  const prevWeekStart = addDays(weekStart, -7);
  const prevWeekEnd = addDays(prevWeekStart, elapsedWeekDays - 1);
  const prevWeekTokens = sumRangeTokens(dayIndex, prevWeekStart, prevWeekEnd);
  const weekBaselineLabel = formatDateRange(prevWeekStart, prevWeekEnd);
  const weekDelta = formatDelta(value.weekTokens, prevWeekTokens, {
    label: w('较上周', 'vs last wk'),
    zeroBaselineText: w('上周同期无用量', 'None last wk'),
    baselineDesc: w(`${weekBaselineLabel} 上周同期`, `${weekBaselineLabel} last wk, same elapsed period`),
    w,
  });
  const weekTrend: KpiTrendMetric = {
    series: dailySeries(dayIndex, weekStart, addDays(weekStart, 6)),
    ...weekDelta,
    baselineLabel: weekBaselineLabel,
    prevTokens: prevWeekTokens,
  };

  // 3. This Month (1..D) vs Last Month (same elapsed 1..min(D, prevMonthDays))
  const monthStart = `${today.slice(0, 7)}-01`;
  const elapsedMonthDays = Math.max(1, Number(today.slice(8, 10)) || 1);
  const prevMonthStart = shiftMonth(today, -1);
  const prevMonthLast = addDays(monthStart, -1);
  const prevMonthCandidateEnd = addDays(prevMonthStart, elapsedMonthDays - 1);
  const prevMonthEnd = prevMonthCandidateEnd <= prevMonthLast ? prevMonthCandidateEnd : prevMonthLast;
  const prevMonthTokens = sumRangeTokens(dayIndex, prevMonthStart, prevMonthEnd);
  const monthBaselineLabel = formatDateRange(prevMonthStart, prevMonthEnd);
  const monthDelta = formatDelta(value.monthTokens, prevMonthTokens, {
    label: w('较上月', 'vs last mo'),
    zeroBaselineText: w('上月同期无用量', 'None last mo'),
    baselineDesc: w(`${monthBaselineLabel} 上月同期`, `${monthBaselineLabel} last mo, same elapsed period`),
    w,
  });
  const monthTrend: KpiTrendMetric = {
    series: dailySeries(dayIndex, monthStart, today),
    ...monthDelta,
    baselineLabel: monthBaselineLabel,
    prevTokens: prevMonthTokens,
  };

  return [todayTrend, weekTrend, monthTrend];
}

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {},
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

export function renderSpotlightWaveSvg(values: readonly number[], gradId: string): SVGSVGElement {
  const width = 560;
  const height = 78;
  const padT = 10;
  const padB = 6;
  const baseY = height - padB;
  const usableH = height - padT - padB;

  const clean = values.map((v) => (Number.isFinite(v) && v > 0 ? v : 0));
  const series = clean.length >= 2 ? clean : clean.length === 1 ? [clean[0], clean[0]] : [0, 0];
  const maxVal = Math.max(0, ...series);

  const pts = series.map((v, i) => {
    const x = (i / (series.length - 1)) * width;
    const y = maxVal > 0 ? baseY - (v / maxVal) * usableH : baseY;
    return { x, y, val: v };
  });

  const { pathD, areaD } = compileCatmullRomSvgPathFallback(pts, baseY, 0.45, padT);

  const svg = svgEl('svg', {
    class: 'wave-svg',
    viewBox: `0 0 ${width} ${height}`,
    preserveAspectRatio: 'none',
    'aria-hidden': 'true',
    focusable: 'false',
  });
  const defs = svgEl('defs');
  const fillGrad = svgEl('linearGradient', { id: `${gradId}-fill`, x1: '0', y1: '0', x2: '0', y2: '1' });
  fillGrad.append(
    svgEl('stop', { offset: '0%', 'stop-color': 'var(--pulse-accent)', 'stop-opacity': '0.28' }),
    svgEl('stop', { offset: '70%', 'stop-color': 'var(--pulse-accent-2, var(--pulse-accent))', 'stop-opacity': '0.06' }),
    svgEl('stop', { offset: '100%', 'stop-color': 'var(--pulse-accent)', 'stop-opacity': '0' }),
  );
  const strokeGrad = svgEl('linearGradient', { id: `${gradId}-stroke`, x1: '0', y1: '0', x2: '1', y2: '0' });
  strokeGrad.append(
    svgEl('stop', { offset: '0%', 'stop-color': 'var(--pulse-accent-3, var(--pulse-accent))' }),
    svgEl('stop', { offset: '50%', 'stop-color': 'var(--pulse-accent)' }),
    svgEl('stop', { offset: '100%', 'stop-color': 'var(--pulse-accent-2, var(--pulse-accent))' }),
  );
  defs.append(fillGrad, strokeGrad);
  svg.append(defs);

  if (maxVal > 0 && areaD) {
    svg.append(svgEl('path', { d: areaD, fill: `url(#${gradId}-fill)` }));
  }
  if (pathD) {
    svg.append(
      svgEl('path', {
        d: pathD,
        fill: 'none',
        stroke: maxVal > 0 ? `url(#${gradId}-stroke)` : 'var(--pulse-border)',
        'stroke-width': maxVal > 0 ? '2.1' : '1.4',
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
        'stroke-opacity': maxVal > 0 ? '1' : '0.6',
      }),
    );
  }
  if (maxVal > 0) {
    let peak = pts[0];
    for (const p of pts) {
      if (p.val > peak.val) peak = p;
    }
    svg.append(
      svgEl('circle', {
        cx: peak.x.toFixed(1),
        cy: peak.y.toFixed(1),
        r: '3.6',
        fill: 'var(--pulse-foreground)',
        stroke: 'var(--pulse-accent)',
        'stroke-width': '2',
      }),
    );
  }
  return svg;
}

export function renderCacheRingSvg(hitRatePct: number): SVGSVGElement {
  const clamped = Number.isFinite(hitRatePct) ? Math.min(100, Math.max(0, hitRatePct)) : 0;
  const r = 26;
  const circ = 2 * Math.PI * r;
  const offset = circ * (1 - clamped / 100);
  const svg = svgEl('svg', {
    viewBox: '0 0 64 64',
    width: '62',
    height: '62',
    'aria-hidden': 'true',
    focusable: 'false',
  });
  svg.append(
    svgEl('circle', {
      cx: '32',
      cy: '32',
      r: String(r),
      fill: 'none',
      stroke: 'var(--pulse-inset, var(--pulse-track))',
      'stroke-width': '5.5',
    }),
    svgEl('circle', {
      cx: '32',
      cy: '32',
      r: String(r),
      fill: 'none',
      stroke: 'var(--pulse-accent)',
      'stroke-width': '5.5',
      'stroke-linecap': 'round',
      'stroke-dasharray': circ.toFixed(1),
      'stroke-dashoffset': offset.toFixed(1),
      transform: 'rotate(-90 32 32)',
    }),
  );
  return svg;
}

export function renderTrendSplineOverlay(
  svg: SVGSVGElement,
  values: readonly number[],
  gradId: string,
): void {
  const clean = values.map((v) => (Number.isFinite(v) && v > 0 ? v : 0));
  const maxBar = Math.max(0, ...clean);
  if (clean.length < 2 || maxBar <= 0) {
    svg.replaceChildren();
    return;
  }
  // 3-point moving smooth for graceful wave silhouette over bars
  const smooth = clean.map((v, i) => {
    const prev = clean[Math.max(0, i - 1)];
    const next = clean[Math.min(clean.length - 1, i + 1)];
    return prev * 0.22 + v * 0.56 + next * 0.22;
  });
  const width = 1000;
  const height = 86;
  const padT = 8;
  const padB = 6;
  const baseY = height - padB;
  const usableH = height - padT - padB;
  const scaleMax = Math.max(maxBar, ...smooth, 1e-9);
  const pts = smooth.map((v, i) => ({
    x: ((i + 0.5) / smooth.length) * width,
    y: baseY - (v / scaleMax) * usableH,
    val: v,
  }));
  const { pathD } = compileCatmullRomSvgPathFallback(pts, baseY, 0.45, padT);
  if (!pathD) {
    svg.replaceChildren();
    return;
  }

  const defs = svgEl('defs');
  const grad = svgEl('linearGradient', { id: gradId, x1: '0', y1: '0', x2: '1', y2: '0' });
  grad.append(
    svgEl('stop', { offset: '0%', 'stop-color': 'var(--pulse-accent)', 'stop-opacity': '0.65' }),
    svgEl('stop', { offset: '65%', 'stop-color': 'var(--pulse-accent-2, var(--pulse-accent))', 'stop-opacity': '0.95' }),
    svgEl('stop', { offset: '100%', 'stop-color': 'var(--pulse-accent)', 'stop-opacity': '0.9' }),
  );
  defs.append(grad);
  const path = svgEl('path', {
    d: pathD,
    fill: 'none',
    stroke: `url(#${gradId})`,
    'stroke-width': '2',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
  });
  svg.replaceChildren(defs, path);
}

export function renderKpiSparklineSvg(values: readonly number[], gradId: string): SVGSVGElement {
  return renderSpotlightWaveSvg(values, gradId);
}
