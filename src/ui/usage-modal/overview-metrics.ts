import {
  addDays,
  shiftMonth,
  startOfWeek,
  type BaseModelCostStat,
  type DayCostEntry,
  type UsageDayIndex,
} from './aggregator.ts';
import type { OverviewModelSort, OverviewRange, UsageDomContext, UsagePeriod } from './types.ts';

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
  peakDay: { date: string; costUsd: number; tokens: number; hasPriced: boolean } | null;
  byBase: Map<string, BaseModelCostStat>;
}

export interface SparkBarBucket {
  from: string;
  to: string;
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

export function daysBetweenInclusive(from: string, to: string): number {
  const diff = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);
  return Math.max(1, diff + 1);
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
  let peakDay: RangeAggregate['peakDay'] = null;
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
      const better =
        !peakDay ||
        (day.costUsd > 0 || peakDay.costUsd > 0 ? day.costUsd > peakDay.costUsd : day.total > peakDay.tokens);
      if (better) {
        peakDay = { date: day.date, costUsd: day.costUsd, tokens: day.total, hasPriced: day.hasPriced };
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
    byBase,
  };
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

  if (range === 'all' && spanDays > 280) {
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
  } else if (range === 'all' && spanDays > 42) {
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
  } else {
    for (let d = from; d <= today; d = addDays(d, 1)) {
      slices.push({ from: d, to: d, period: 'day' });
    }
  }

  return slices.map((slice) => {
    if (slice.from === slice.to) {
      const day = dayIndex.getDayCost(slice.from, customPrices);
      return {
        from: slice.from,
        to: slice.to,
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
  const entries = [...agg.byBase.entries()].sort((a, b) =>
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
