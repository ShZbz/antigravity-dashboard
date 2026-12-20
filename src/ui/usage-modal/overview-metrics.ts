import type { UsageSummarySnapshot } from '../../contracts/index.ts';
import {
  addDays,
  diffDays,
  shiftMonth,
  startOfWeek,
  type BaseModelCostStat,
  type DayCostEntry,
  type UsageDayIndex,
} from './aggregator.ts';
import type { OverviewModelSort, OverviewRange, UsageDomContext, UsagePeriod } from './types.ts';

export interface PeakDaySummary {
  date: string;
  costUsd: number;
  tokens: number;
  hasPriced: boolean;
}

export interface RangeAggregate {
  total: number;
  uncached: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  requests: number;
  costUsd: number;
  withoutCacheUsd: number;
  cacheSavingsUsd: number;
  hasPriced: boolean;
  activeDays: number;
  peakDay: PeakDaySummary | null;
  peakTokenDay: PeakDaySummary | null;
  byBase: Map<string, BaseModelCostStat>;
}

export interface SparkBarBucket {
  from: string;
  to: string;
  label: string;
  period: UsagePeriod;
  total: number;
  requests: number;
  costUsd: number;
  hasPriced: boolean;
  topModel: { name: string; costUsd: number; total: number; hasPriced: boolean } | null;
}

export interface TopModelDisplayRow {
  name: string;
  total: number;
  costUsd: number;
  hasPriced: boolean;
  isOther: boolean;
}

export interface OverviewRangeBounds {
  from: string;
  to: string;
  earliestDay: string;
  spanDays: number;
  periodLabel: string;
}

export function daysBetweenInclusive(from: string, to: string): number {
  return Math.max(1, diffDays(from, to) + 1);
}

export function resolveOverviewRangeBounds(
  value: UsageSummarySnapshot,
  dayIndex: UsageDayIndex,
  range: OverviewRange,
  w: (cn: string, en: string) => string,
): OverviewRangeBounds {
  const today = value.today;
  const earliestDay = value.firstDate || dayIndex.sortedDays[0]?.date || today;
  const safeEarliest = earliestDay && earliestDay <= today ? earliestDay : today;
  const from =
    range === '30d'
      ? addDays(today, -29)
      : range === 'month'
        ? `${today.slice(0, 7)}-01`
        : safeEarliest;
  const spanDays = daysBetweenInclusive(from, today);
  const periodLabel =
    range === '30d'
      ? w('近 30 天', 'Last 30 days')
      : range === 'month'
        ? w('本月', 'This month')
        : w('累计全部', 'All time');
  return { from, to: today, earliestDay: safeEarliest, spanDays, periodLabel };
}

export function computeHeatmapBounds(
  earliestDay: string,
  today: string,
): { latestMonday: string; minEndMonday: string } {
  const latestMonday = startOfWeek(today);
  const safeEarliest = earliestDay && earliestDay <= today ? earliestDay : today;
  const candidateMin = addDays(startOfWeek(safeEarliest), 15 * 7);
  const minEndMonday = candidateMin < latestMonday ? candidateMin : latestMonday;
  return { latestMonday, minEndMonday };
}

export function clampHeatEndMonday(mon: string, earliestDay: string, today: string): string {
  const { latestMonday, minEndMonday } = computeHeatmapBounds(earliestDay, today);
  if (mon > latestMonday) return latestMonday;
  if (mon < minEndMonday) return minEndMonday;
  return mon;
}

export function snapHeatEndMondayForDate(dateStr: string, earliestDay: string, today: string): string {
  const { latestMonday } = computeHeatmapBounds(earliestDay, today);
  const targetMon = startOfWeek(dateStr);
  const weeksAgo = Math.max(0, Math.floor(diffDays(targetMon, latestMonday) / 7));
  const pageIdx = Math.floor(weeksAgo / 16);
  return clampHeatEndMonday(addDays(latestMonday, -pageIdx * 16 * 7), earliestDay, today);
}

export function aggregateDayEntries(entries: readonly DayCostEntry[]): RangeAggregate {
  let total = 0;
  let uncached = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let output = 0;
  let requests = 0;
  let costUsd = 0;
  let withoutCacheUsd = 0;
  let cacheSavingsUsd = 0;
  let hasPriced = false;
  let activeDays = 0;
  let peakDay: PeakDaySummary | null = null;
  let peakTokenDay: PeakDaySummary | null = null;
  const byBase = new Map<string, BaseModelCostStat>();

  for (const day of entries) {
    total += day.total;
    uncached += day.uncached;
    cacheRead += day.cacheRead;
    cacheWrite += day.cacheWrite;
    output += day.output;
    requests += day.requests;
    costUsd += day.costUsd;
    withoutCacheUsd += day.withoutCacheUsd;
    cacheSavingsUsd += day.cacheSavingsUsd;
    if (day.hasPriced) hasPriced = true;

    for (const [base, src] of day.byBase.entries()) {
      let stat = byBase.get(base);
      if (!stat) {
        stat = {
          total: 0,
          uncached: 0,
          cacheRead: 0,
          cacheWrite: 0,
          output: 0,
          requests: 0,
          costUsd: 0,
          withoutCacheUsd: 0,
          cacheSavingsUsd: 0,
          hasPriced: false,
        };
        byBase.set(base, stat);
      }
      stat.total += src.total;
      stat.uncached += src.uncached;
      stat.cacheRead += src.cacheRead;
      stat.cacheWrite += src.cacheWrite;
      stat.output += src.output;
      stat.requests += src.requests;
      stat.costUsd += src.costUsd;
      stat.withoutCacheUsd += src.withoutCacheUsd;
      stat.cacheSavingsUsd += src.cacheSavingsUsd;
      if (src.hasPriced) stat.hasPriced = true;
    }

    if (day.total > 0) {
      activeDays++;
      const candidate: PeakDaySummary = {
        date: day.date,
        costUsd: day.costUsd,
        tokens: day.total,
        hasPriced: day.hasPriced,
      };
      const betterCost =
        !peakDay ||
        (day.costUsd > 0 || peakDay.costUsd > 0 ? day.costUsd > peakDay.costUsd : day.total > peakDay.tokens);
      if (betterCost) peakDay = candidate;
      if (!peakTokenDay || day.total > peakTokenDay.tokens) {
        peakTokenDay = candidate;
      }
    }
  }

  return {
    total,
    uncached,
    cacheRead,
    cacheWrite,
    output,
    requests,
    costUsd,
    withoutCacheUsd,
    cacheSavingsUsd,
    hasPriced,
    activeDays,
    peakDay,
    peakTokenDay,
    byBase,
  };
}

function formatSliceLabel(from: string, to: string, period: UsagePeriod): string {
  if (from === to) return from;
  if (period === 'month' && from.slice(0, 7) === to.slice(0, 7)) return from.slice(0, 7);
  if (from.slice(0, 4) === to.slice(0, 4)) return `${from.slice(5)}–${to.slice(5)}`;
  return `${from}–${to}`;
}

export function buildSparkBars(
  dayIndex: UsageDayIndex,
  range: OverviewRange,
  from: string,
  today: string,
  customPrices: UsageDomContext['state']['customModelPrices'],
): SparkBarBucket[] {
  const spanDays = daysBetweenInclusive(from, today);
  const slices: Array<{ from: string; to: string; period: UsagePeriod }> = [];

  if (range === 'all' && spanDays > 600) {
    let cur = `${from.slice(0, 7)}-01`;
    while (cur <= today) {
      const monthEnd = addDays(shiftMonth(cur, 1), -1);
      slices.push({
        from: cur < from ? from : cur,
        to: monthEnd > today ? today : monthEnd,
        period: 'month',
      });
      cur = shiftMonth(cur, 1);
    }
  } else if (range === 'all' && spanDays > 365) {
    let cur = startOfWeek(from);
    while (cur <= today) {
      const biWeekEnd = addDays(cur, 13);
      slices.push({
        from: cur < from ? from : cur,
        to: biWeekEnd > today ? today : biWeekEnd,
        period: 'custom',
      });
      cur = addDays(cur, 14);
    }
  } else if (range === 'all' && spanDays > 140) {
    let cur = startOfWeek(from);
    while (cur <= today) {
      const weekEnd = addDays(cur, 6);
      slices.push({
        from: cur < from ? from : cur,
        to: weekEnd > today ? today : weekEnd,
        period: 'week',
      });
      cur = addDays(cur, 7);
    }
  } else if (range === 'all' && spanDays > 45) {
    const stepDays = Math.max(2, Math.ceil(spanDays / 30));
    let cur = from;
    while (cur <= today) {
      const bucketEnd = addDays(cur, stepDays - 1);
      slices.push({
        from: cur,
        to: bucketEnd > today ? today : bucketEnd,
        period: 'custom',
      });
      cur = addDays(cur, stepDays);
    }
  } else {
    for (let d = from; d <= today; d = addDays(d, 1)) {
      slices.push({ from: d, to: d, period: 'day' });
    }
  }

  return slices.map((slice) => {
    const label = formatSliceLabel(slice.from, slice.to, slice.period);
    if (slice.from === slice.to) {
      const day = dayIndex.getDayCost(slice.from, customPrices);
      return {
        from: slice.from,
        to: slice.to,
        label,
        period: slice.period,
        total: day?.total ?? 0,
        requests: day?.requests ?? 0,
        costUsd: day?.costUsd ?? 0,
        hasPriced: day?.hasPriced ?? false,
        topModel: day?.topBaseModel ?? null,
      };
    }
    const agg = aggregateDayEntries(dayIndex.getRangeDayCosts(slice.from, slice.to, customPrices));
    let topModel: SparkBarBucket['topModel'] = null;
    for (const [name, stat] of agg.byBase.entries()) {
      if (
        !topModel ||
        (stat.costUsd > 0 || topModel.costUsd > 0 ? stat.costUsd > topModel.costUsd : stat.total > topModel.total)
      ) {
        topModel = { name, costUsd: stat.costUsd, total: stat.total, hasPriced: stat.hasPriced };
      }
    }
    return {
      from: slice.from,
      to: slice.to,
      label,
      period: slice.period,
      total: agg.total,
      requests: agg.requests,
      costUsd: agg.costUsd,
      hasPriced: agg.hasPriced,
      topModel,
    };
  });
}

export function buildTopModelDisplayRows(
  agg: RangeAggregate,
  sort: OverviewModelSort,
  otherLabel: string,
): { useCostMetric: boolean; displayRows: TopModelDisplayRow[] } {
  const useCostMetric = sort === 'cost' && agg.costUsd > 0;
  const entries = [...agg.byBase.entries()]
    .filter(([, s]) => s.total > 0)
    .sort((a, b) =>
      useCostMetric
        ? b[1].costUsd - a[1].costUsd || b[1].total - a[1].total
        : b[1].total - a[1].total || b[1].costUsd - a[1].costUsd,
    );
  const displayRows: TopModelDisplayRow[] = entries.slice(0, 4).map(([name, stat]) => ({
    name,
    total: stat.total,
    costUsd: stat.costUsd,
    hasPriced: stat.hasPriced,
    isOther: false,
  }));
  const rest = entries.slice(4);
  if (rest.length > 0) {
    displayRows.push({
      name: otherLabel,
      total: rest.reduce((acc, [, s]) => acc + s.total, 0),
      costUsd: rest.reduce((acc, [, s]) => acc + s.costUsd, 0),
      hasPriced: rest.some(([, s]) => s.hasPriced),
      isOther: true,
    });
  }
  return { useCostMetric, displayRows };
}
