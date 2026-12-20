import type {
  ProjectUsageDayBucket,
  ProjectUsageOverview,
  UsageBucketCounts,
  UsageDayBucket,
  UsageSummarySnapshot,
  UsageUserBucket,
} from '../../contracts/index.ts';
import {
  calculateBucketCost,
  calculateModelsMapCost,
  type CostBreakdownResult,
  type ModelPriceRate,
} from '../../shared/pricing.ts';
import { baseModelName, effectiveModelKey } from './palette.ts';
import type { ModelViewMode, UsageDimension, UsagePeriod, UsageTotalsResult } from './types.ts';

const EMPTY_COST_COMPLETE: CostBreakdownResult = {
  costUsd: 0,
  withoutCacheUsd: 0,
  cacheSavingsUsd: 0,
  complete: true,
  unpricedModels: [],
};

const EMPTY_COST_INCOMPLETE: CostBreakdownResult = {
  costUsd: 0,
  withoutCacheUsd: 0,
  cacheSavingsUsd: 0,
  complete: false,
  unpricedModels: [],
};

export function modelCostInBucket(
  bucket: UsageTotalsResult,
  model: string,
  customPrices?: Record<string, ModelPriceRate> | null,
  useVariants = true,
): CostBreakdownResult {
  if (useVariants) {
    const variants = bucket.modelVariants?.[model];
    if (variants && Object.keys(variants).length > 0) {
      return calculateModelsMapCost(variants, customPrices);
    }
  }
  const counts = bucket.models[model];
  return counts ? calculateBucketCost(model, counts, customPrices) : EMPTY_COST_COMPLETE;
}

export function modelsMapCostInBucket(
  modelsMap: Record<string, UsageBucketCounts> | undefined,
  totalTokens: number,
  customPrices?: Record<string, ModelPriceRate> | null,
): CostBreakdownResult {
  if (modelsMap && Object.keys(modelsMap).length > 0) {
    return calculateModelsMapCost(modelsMap, customPrices);
  }
  return totalTokens > 0 ? EMPTY_COST_INCOMPLETE : EMPTY_COST_COMPLETE;
}

export function customPricesSignature(
  customPrices: Record<string, ModelPriceRate> | null | undefined,
): string {
  if (!customPrices) return '';
  const keys = Object.keys(customPrices);
  if (!keys.length) return '';
  keys.sort();
  let out = '';
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const r = customPrices[k];
    if (!r) continue;
    if (out) out += '|';
    out += `${k}:${r.input},${r.cacheRead},${r.cacheWrite},${r.output}`;
  }
  return out;
}

export interface BaseModelCostStat {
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
}

export interface DayCostEntry {
  date: string;
  total: number;
  uncached: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  requests: number;
  costUsd: number;
  withoutCacheUsd: number;
  cacheSavingsUsd: number;
  complete: boolean;
  hasPriced: boolean;
  hasPricedKpi: boolean;
  hasUnpriced: boolean;
  byBase: Map<string, BaseModelCostStat>;
  topBaseModel: { name: string; costUsd: number; total: number; hasPriced: boolean } | null;
}

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function diffDays(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);
}

export function startOfWeek(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  return addDays(date, -((d.getUTCDay() + 6) % 7));
}

export function shiftMonth(date: string, shift: number): string {
  const d = new Date(`${date.slice(0, 7)}-01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + shift);
  return d.toISOString().slice(0, 10);
}

export interface AggregationQuery {
  dimension: UsageDimension;
  modelViewMode: ModelViewMode;
  disabledModels: ReadonlySet<string>;
  disabledUsers: ReadonlySet<string>;
  disabledProjects?: ReadonlySet<string>;
}

export const OVERVIEW_MODEL_QUERY: AggregationQuery = Object.freeze({
  dimension: 'model',
  modelViewMode: 'simple',
  disabledModels: new Set<string>(),
  disabledUsers: new Set<string>(),
  disabledProjects: new Set<string>(),
});

const COUNT_KEYS: ReadonlyArray<keyof UsageBucketCounts> = [
  'total',
  'requests',
  'uncached',
  'cacheRead',
  'cacheWrite',
  'output',
];

function createEmptyBucket(): UsageBucketCounts {
  return { total: 0, requests: 0, uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
}

export interface HourlyRangeStats {
  hours: number[];
  requests: number[];
  hasRequests: boolean;
  hourModels: Array<Record<string, UsageBucketCounts>>;
  hasHourModels: boolean;
}

export function normalizeHourModelsMap(
  raw: Record<string, Record<string, UsageBucketCounts>> | null | undefined,
): Array<Record<string, UsageBucketCounts>> | null {
  if (!raw || typeof raw !== 'object') return null;
  const out = Array.from({ length: 24 }, (): Record<string, UsageBucketCounts> => ({}));
  for (const [hKey, src] of Object.entries(raw)) {
    const h = Number(hKey);
    if (!Number.isInteger(h) || h < 0 || h >= 24 || !src || typeof src !== 'object') continue;
    const dest = out[h];
    for (const [model, counts] of Object.entries(src)) {
      if (!counts || typeof counts !== 'object') continue;
      const b = (dest[model] ??= createEmptyBucket());
      for (const k of COUNT_KEYS) b[k] += counts[k] || 0;
    }
  }
  return out;
}

export class UsageDayIndex {
  readonly dayMap = new Map<string, UsageDayBucket>();
  sortedDays: UsageDayBucket[] = [];
  readonly projectDayMap = new Map<string, ProjectUsageDayBucket>();
  sortedProjectDays: ProjectUsageDayBucket[] = [];
  private readonly dayCostCache = new Map<string, DayCostEntry>();
  private dayCostPricesRef: Record<string, ModelPriceRate> | null | undefined = undefined;
  private dayCostPricesSig = '';

  rebuild(value: UsageSummarySnapshot | null): void {
    this.dayMap.clear();
    this.dayCostCache.clear();
    this.dayCostPricesRef = undefined;
    this.dayCostPricesSig = '';
    const list: UsageDayBucket[] = [];
    for (const day of value?.days || []) {
      if (day?.date) {
        this.dayMap.set(day.date, day);
        list.push(day);
      }
    }
    list.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    this.sortedDays = list;
  }

  private ensureCostCache(customPrices: Record<string, ModelPriceRate> | null | undefined): void {
    if (customPrices === this.dayCostPricesRef) return;
    const sig = customPricesSignature(customPrices);
    if (sig !== this.dayCostPricesSig) {
      this.dayCostCache.clear();
      this.dayCostPricesSig = sig;
    }
    this.dayCostPricesRef = customPrices;
  }

  collectDays(from: string, to: string): UsageDayBucket[] {
    if (from > to) return [];
    if (from === to) {
      const single = this.dayMap.get(from);
      return single ? [single] : [];
    }
    const days = this.sortedDays;
    if (!days.length) return [];
    let lo = 0;
    let hi = days.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (days[mid].date < from) lo = mid + 1;
      else hi = mid;
    }
    const out: UsageDayBucket[] = [];
    for (let i = lo; i < days.length; i++) {
      const day = days[i];
      if (day.date > to) break;
      out.push(day);
    }
    return out;
  }

  private computeDayCost(
    day: UsageDayBucket,
    customPrices: Record<string, ModelPriceRate> | null | undefined,
  ): DayCostEntry {
    let total = 0;
    let uncached = 0;
    let cacheRead = 0;
    let cacheWrite = 0;
    let output = 0;
    let requests = 0;
    let costUsd = 0;
    let withoutCacheUsd = 0;
    let cacheSavingsUsd = 0;
    let complete = true;
    let hasPriced = false;
    let hasUnpriced = false;
    const byBase = new Map<string, BaseModelCostStat>();

    for (const [rawModel, counts] of Object.entries(day.models || {})) {
      if (!counts) continue;
      const tok = counts.total || 0;
      const req = counts.requests || 0;
      const unc = counts.uncached || 0;
      const cr = counts.cacheRead || 0;
      const cw = counts.cacheWrite || 0;
      const out = counts.output || 0;
      const calc = calculateBucketCost(rawModel, counts, customPrices);
      const activeTokens = unc + cr + cw + out + tok;
      if (activeTokens > 0 && !calc.complete) {
        complete = false;
        if (calc.unpricedModels.length > 0) hasUnpriced = true;
      }
      total += tok;
      uncached += unc;
      cacheRead += cr;
      cacheWrite += cw;
      output += out;
      requests += req;
      costUsd += calc.costUsd;
      withoutCacheUsd += calc.withoutCacheUsd;
      cacheSavingsUsd += calc.cacheSavingsUsd;
      if (calc.complete) hasPriced = true;

      const base = baseModelName(rawModel) || rawModel;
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
      stat.total += tok;
      stat.uncached += unc;
      stat.cacheRead += cr;
      stat.cacheWrite += cw;
      stat.output += out;
      stat.requests += req;
      stat.costUsd += calc.costUsd;
      stat.withoutCacheUsd += calc.withoutCacheUsd;
      stat.cacheSavingsUsd += calc.cacheSavingsUsd;
      if (calc.complete) stat.hasPriced = true;
    }

    let topBaseModel: DayCostEntry['topBaseModel'] = null;
    for (const [name, stat] of byBase.entries()) {
      if (
        !topBaseModel ||
        (stat.costUsd > 0 || topBaseModel.costUsd > 0
          ? stat.costUsd > topBaseModel.costUsd
          : stat.total > topBaseModel.total)
      ) {
        topBaseModel = { name, costUsd: stat.costUsd, total: stat.total, hasPriced: stat.hasPriced };
      }
    }

    return {
      date: day.date,
      total,
      uncached,
      cacheRead,
      cacheWrite,
      output,
      requests,
      costUsd,
      withoutCacheUsd,
      cacheSavingsUsd,
      complete,
      hasPriced,
      hasPricedKpi: costUsd > 0 || (total > 0 && complete),
      hasUnpriced,
      byBase,
      topBaseModel,
    };
  }

  getDayCost(
    date: string,
    customPrices?: Record<string, ModelPriceRate> | null,
  ): DayCostEntry | null {
    this.ensureCostCache(customPrices);
    const cached = this.dayCostCache.get(date);
    if (cached) return cached;
    const day = this.dayMap.get(date);
    if (!day) return null;
    const entry = this.computeDayCost(day, customPrices);
    this.dayCostCache.set(date, entry);
    return entry;
  }

  getRangeDayCosts(
    from: string,
    to: string,
    customPrices?: Record<string, ModelPriceRate> | null,
  ): DayCostEntry[] {
    this.ensureCostCache(customPrices);
    if (from > to) return [];
    if (from === to) {
      const entry = this.getDayCost(from, customPrices);
      return entry ? [entry] : [];
    }
    const days = this.sortedDays;
    if (!days.length) return [];
    let lo = 0;
    let hi = days.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (days[mid].date < from) lo = mid + 1;
      else hi = mid;
    }
    const out: DayCostEntry[] = [];
    for (let i = lo; i < days.length; i++) {
      const day = days[i];
      if (day.date > to) break;
      let entry = this.dayCostCache.get(day.date);
      if (!entry) {
        entry = this.computeDayCost(day, customPrices);
        this.dayCostCache.set(day.date, entry);
      }
      out.push(entry);
    }
    return out;
  }

  rebuildProjects(overview: ProjectUsageOverview | null): void {
    this.projectDayMap.clear();
    const list: ProjectUsageDayBucket[] = [];
    for (const day of overview?.days || []) {
      if (day?.date) {
        this.projectDayMap.set(day.date, day);
        list.push(day);
      }
    }
    list.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    this.sortedProjectDays = list;
  }

  totals(from: string, to: string, query: AggregationQuery, filter = false): UsageTotalsResult {
    const models: Record<string, UsageBucketCounts> = {};
    const modelVariants: Record<string, Record<string, UsageBucketCounts>> = {};
    const users: Record<string, UsageUserBucket> = {};
    const userModels: Record<string, Record<string, UsageBucketCounts>> = {};
    const projects: Record<string, UsageBucketCounts> = {};
    const projectModels: Record<string, Record<string, UsageBucketCounts>> = {};
    let legacyTokens = 0;
    let total = 0;
    let requests = 0;

    const mergeModelsMap = (
      targetMap: Record<string, Record<string, UsageBucketCounts>>,
      bucketKey: string,
      sourceModels: Record<string, UsageBucketCounts> | undefined,
    ): void => {
      if (!sourceModels) return;
      const entries = Object.entries(sourceModels);
      if (!entries.length) return;
      const dest = (targetMap[bucketKey] ??= {});
      for (const [m, mc] of entries) {
        if (!mc) continue;
        const b = (dest[m] ??= createEmptyBucket());
        for (const k of COUNT_KEYS) b[k] += mc[k] || 0;
      }
    };

    if (query.dimension === 'project') {
      const accumProj = (day: ProjectUsageDayBucket | undefined): void => {
        if (!day) return;
        for (const [pKey, r] of Object.entries(day.projects || {})) {
          if (filter && query.disabledProjects?.has(pKey)) continue;
          const b = (projects[pKey] ??= createEmptyBucket());
          for (const k of COUNT_KEYS) b[k] += r[k] || 0;
          mergeModelsMap(projectModels, pKey, r.models);
          total += r.total || 0;
          requests += r.requests || 0;
        }
      };
      if (from === to) {
        accumProj(this.projectDayMap.get(from));
      } else if (from <= to && this.sortedProjectDays.length) {
        let lo = 0;
        let hi = this.sortedProjectDays.length;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (this.sortedProjectDays[mid].date < from) lo = mid + 1;
          else hi = mid;
        }
        for (let i = lo; i < this.sortedProjectDays.length; i++) {
          const day = this.sortedProjectDays[i];
          if (day.date > to) break;
          accumProj(day);
        }
      }
      return { from, to, models, modelVariants, users, projects, projectModels, legacyTokens, total, requests };
    }

    const accum = (day: UsageDayBucket | undefined): void => {
      if (!day) return;
      legacyTokens += day.legacyTokens || 0;
      for (const [rawModel, r] of Object.entries(day.models || {})) {
        const key = query.dimension === 'model' ? effectiveModelKey(rawModel, query.modelViewMode) : rawModel;
        if (filter && query.dimension === 'model' && query.disabledModels.has(key)) continue;
        const m = (models[key] ??= createEmptyBucket());
        for (const k of COUNT_KEYS) m[k] += r[k] || 0;
        if (query.dimension === 'model') {
          const gv = (modelVariants[key] ??= {});
          const v = (gv[rawModel] ??= createEmptyBucket());
          for (const k of COUNT_KEYS) v[k] += r[k] || 0;
        }
        if (query.dimension === 'model') {
          total += r.total || 0;
          requests += r.requests || 0;
        }
      }
      const userEntries = Object.entries(day.users || {});
      const isSingleUserDay = userEntries.length === 1;
      for (const [u, r] of userEntries) {
        if (filter && query.dimension === 'user' && query.disabledUsers.has(u)) continue;
        const usr = (users[u] ??= {
          name: r.name,
          userKey: u,
          isLegacy: r.isLegacy,
          ...createEmptyBucket(),
        });
        for (const k of COUNT_KEYS) usr[k] += r[k] || 0;
        const uModelSrc = r.models && Object.keys(r.models).length > 0 ? r.models : isSingleUserDay ? day.models : undefined;
        mergeModelsMap(userModels, u, uModelSrc);
        if (query.dimension === 'user') {
          total += r.total || 0;
          requests += r.requests || 0;
        }
      }
    };

    if (from === to) {
      accum(this.dayMap.get(from));
    } else if (from <= to && this.sortedDays.length) {
      let lo = 0;
      let hi = this.sortedDays.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (this.sortedDays[mid].date < from) lo = mid + 1;
        else hi = mid;
      }
      for (let i = lo; i < this.sortedDays.length; i++) {
        const day = this.sortedDays[i];
        if (day.date > to) break;
        accum(day);
      }
    }
    return { from, to, models, modelVariants, users, userModels, legacyTokens, total, requests };
  }

  aggregateHourlyRange(start: string, end: string): number[] {
    return this.aggregateHourlyRangeStats(start, end).hours;
  }

  aggregateHourlyRangeStats(
    start: string,
    end: string,
  ): HourlyRangeStats {
    const hours = Array<number>(24).fill(0);
    const requests = Array<number>(24).fill(0);
    const hourModels = Array.from({ length: 24 }, (): Record<string, UsageBucketCounts> => ({}));
    let sawDayWithHours = false;
    let missingRequestsOnActiveDay = false;
    let missingModelsOnActiveDay = false;
    if (start <= end && this.sortedDays.length) {
      let lo = 0;
      let hi = this.sortedDays.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (this.sortedDays[mid].date < start) lo = mid + 1;
        else hi = mid;
      }
      for (let i = lo; i < this.sortedDays.length; i++) {
        const day = this.sortedDays[i];
        if (day.date > end) break;
        if (Array.isArray(day.hours)) {
          let dayHasTokens = false;
          for (let h = 0; h < 24; h++) {
            const val = day.hours[h] || 0;
            hours[h] += val;
            if (val > 0) dayHasTokens = true;
          }
          if (dayHasTokens) sawDayWithHours = true;
          if (Array.isArray(day.hourRequests) && day.hourRequests.length >= 24) {
            for (let h = 0; h < 24; h++) requests[h] += day.hourRequests[h] || 0;
          } else if (dayHasTokens) {
            missingRequestsOnActiveDay = true;
          }
          const hm = day.hourModels;
          const hmEntries = hm && typeof hm === 'object' ? Object.entries(hm) : [];
          if (hmEntries.length > 0) {
            for (const [hKey, src] of hmEntries) {
              const h = Number(hKey);
              if (!Number.isInteger(h) || h < 0 || h >= 24 || !src || typeof src !== 'object') continue;
              const dest = hourModels[h];
              for (const [model, counts] of Object.entries(src)) {
                if (!counts || typeof counts !== 'object') continue;
                const b = (dest[model] ??= createEmptyBucket());
                for (const k of COUNT_KEYS) b[k] += counts[k] || 0;
              }
            }
          } else if (dayHasTokens) {
            missingModelsOnActiveDay = true;
          }
        }
      }
    }
    return {
      hours,
      requests,
      hasRequests: !sawDayWithHours || !missingRequestsOnActiveDay,
      hourModels,
      hasHourModels: !sawDayWithHours || !missingModelsOnActiveDay,
    };
  }

  buildPeriodBuckets(
    period: UsagePeriod,
    anchor: string,
    customStart: string,
    customEnd: string,
    query: AggregationQuery,
  ): { buckets: UsageTotalsResult[]; rangeLabel: string } {
    const buckets: UsageTotalsResult[] = [];
    let rangeLabel = '';
    if (period === 'day') {
      const start = shiftMonth(anchor, 0);
      const end = addDays(shiftMonth(anchor, 1), -1);
      for (let date = start; date <= end; date = addDays(date, 1)) {
        buckets.push(this.totals(date, date, query, true));
      }
      rangeLabel = start.slice(0, 7);
    } else if (period === 'week') {
      const start = addDays(startOfWeek(anchor), -11 * 7);
      for (let i = 0; i < 12; i++) {
        const from = addDays(start, i * 7);
        buckets.push(this.totals(from, addDays(from, 6), query, true));
      }
      rangeLabel = `${start.slice(5)} – ${addDays(startOfWeek(anchor), 6).slice(5)}`;
    } else if (period === 'month') {
      for (let i = -11; i <= 0; i++) {
        const from = shiftMonth(anchor, i);
        buckets.push(this.totals(from, addDays(shiftMonth(from, 1), -1), query, true));
      }
      rangeLabel = `${buckets[0].from.slice(0, 7)} – ${shiftMonth(anchor, 0).slice(0, 7)}`;
    } else {
      for (let date = customStart; date <= customEnd; date = addDays(date, 1)) {
        buckets.push(this.totals(date, date, query, true));
      }
      rangeLabel = `${customStart} – ${customEnd}`;
    }
    return { buckets, rangeLabel };
  }
}
