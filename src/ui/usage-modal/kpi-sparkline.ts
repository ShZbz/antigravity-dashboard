import type { UsageSummarySnapshot } from '../../contracts/index.ts';
import { SVG_NS } from '../shared/model-donut.ts';
import { addDays, shiftMonth, startOfWeek, type UsageDayIndex } from './aggregator.ts';
import { compileCatmullRomSvgPathFallback } from './hourly-spline.ts';

export type KpiDeltaTone = 'up' | 'down' | 'flat';

export interface KpiTrendMetric {
  series: number[];
  deltaPct: number | null;
  deltaText: string;
  deltaTone: KpiDeltaTone;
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

function buildTodayHourlySeries(value: UsageSummarySnapshot, dayIndex?: UsageDayIndex): number[] {
  const rawHours = value.todayHours || dayIndex?.dayMap.get(value.today)?.hours;
  if (!Array.isArray(rawHours) || rawHours.length < 24) {
    return dailySeries(dayIndex, addDays(value.today, -6), value.today);
  }
  let lastNonZero = -1;
  for (let i = 23; i >= 0; i--) {
    if ((rawHours[i] || 0) > 0) {
      lastNonZero = i;
      break;
    }
  }
  if (lastNonZero < 0) return [0, 0, 0, 0];
  const endIdx = Math.max(5, lastNonZero);
  return rawHours.slice(0, endIdx + 1).map((v) => Math.max(0, Number(v) || 0));
}

function formatDelta(
  current: number,
  prev: number,
  label: string,
): { deltaPct: number | null; deltaText: string; deltaTone: KpiDeltaTone } {
  if (!(prev > 0)) {
    return { deltaPct: null, deltaText: '', deltaTone: 'flat' };
  }
  const pct = ((current - prev) / prev) * 100;
  if (!Number.isFinite(pct)) {
    return { deltaPct: null, deltaText: '', deltaTone: 'flat' };
  }
  const abs = Math.abs(pct);
  if (abs < 0.05) {
    return { deltaPct: 0, deltaText: `0.0% ${label}`, deltaTone: 'flat' };
  }
  const sign = pct > 0 ? '+' : '-';
  const numStr = abs >= 999.5 ? '999%+' : abs >= 100 ? `${Math.round(abs)}%` : `${abs.toFixed(1)}%`;
  return {
    deltaPct: pct,
    deltaText: `${sign}${numStr} ${label}`,
    deltaTone: pct > 0 ? 'up' : 'down',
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
      baselineLabel: '',
      prevTokens: 0,
    };
    return [empty, empty, empty];
  }

  // 1. Today vs Yesterday (full previous day)
  const yesterday = addDays(today, -1);
  const yesterdayTokens = dayTokens(dayIndex, yesterday);
  const todayDelta = formatDelta(value.todayTokens, yesterdayTokens, w('较昨日', 'vs yesterday'));
  const todayTrend: KpiTrendMetric = {
    series: buildTodayHourlySeries(value, dayIndex),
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
  const weekDelta = formatDelta(value.weekTokens, prevWeekTokens, w('较上周', 'vs last wk'));
  const weekTrend: KpiTrendMetric = {
    series: dailySeries(dayIndex, addDays(today, -6), today),
    ...weekDelta,
    baselineLabel: `${prevWeekStart} – ${prevWeekEnd}`,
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
  const monthDelta = formatDelta(value.monthTokens, prevMonthTokens, w('较上月', 'vs last mo'));
  const monthSeriesStart = elapsedMonthDays >= 5 ? monthStart : addDays(today, -13);
  const monthTrend: KpiTrendMetric = {
    series: dailySeries(dayIndex, monthSeriesStart, today),
    ...monthDelta,
    baselineLabel: `${prevMonthStart} – ${prevMonthEnd}`,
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

export function renderKpiSparklineSvg(values: readonly number[], gradId: string): SVGSVGElement {
  const width = 84;
  const height = 28;
  const padX = 2.5;
  const padT = 3.5;
  const padB = 3.5;
  const plotW = width - padX * 2;
  const plotH = height - padT - padB;
  const baseY = padT + plotH;

  const series = values.length >= 2 ? values : values.length === 1 ? [values[0], values[0]] : [0, 0];
  const maxVal = Math.max(0, ...series);
  const minVal = Math.min(0, ...series);
  const span = maxVal - minVal;

  const pts = series.map((v, i) => {
    const x = padX + (i / (series.length - 1)) * plotW;
    const norm = span > 0 ? (v - minVal) / span : 0.25;
    const y = baseY - norm * plotH;
    return { x, y, val: span > 0 ? v : 1 };
  });

  const { pathD, areaD } = compileCatmullRomSvgPathFallback(pts, baseY, 0.45, padT);

  const svg = svgEl('svg', {
    class: 'kpi-spark-svg',
    viewBox: `0 0 ${width} ${height}`,
    'aria-hidden': 'true',
    focusable: 'false',
  });
  const defs = svgEl('defs');

  const strokeGrad = svgEl('linearGradient', { id: `${gradId}-stroke`, x1: '0%', y1: '0%', x2: '100%', y2: '0%' });
  strokeGrad.append(
    svgEl('stop', { offset: '0%', 'stop-color': 'var(--pulse-g-blue, var(--pulse-accent))' }),
    svgEl('stop', { offset: '36%', 'stop-color': 'var(--pulse-g-green, var(--pulse-accent))' }),
    svgEl('stop', { offset: '70%', 'stop-color': 'var(--pulse-g-yellow, var(--pulse-accent))' }),
    svgEl('stop', { offset: '100%', 'stop-color': 'var(--pulse-g-red, var(--pulse-accent))' }),
  );

  const areaGrad = svgEl('linearGradient', { id: `${gradId}-area`, x1: '0%', y1: '0%', x2: '0%', y2: '100%' });
  areaGrad.append(
    svgEl('stop', { offset: '0%', 'stop-color': 'var(--pulse-accent)', 'stop-opacity': '0.20' }),
    svgEl('stop', { offset: '100%', 'stop-color': 'var(--pulse-accent)', 'stop-opacity': '0' }),
  );
  defs.append(strokeGrad, areaGrad);
  svg.append(defs);

  if (areaD) {
    svg.append(svgEl('path', { d: areaD, fill: `url(#${gradId}-area)`, class: 'kpi-spark-area' }));
  }
  if (pathD) {
    svg.append(
      svgEl('path', {
        d: pathD,
        fill: 'none',
        stroke: `url(#${gradId}-stroke)`,
        'stroke-width': '1.85',
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
        class: 'kpi-spark-line',
      }),
    );
  }
  return svg;
}
