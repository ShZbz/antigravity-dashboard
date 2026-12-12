import {
  DEFAULT_COST_CURRENCY,
  DEFAULT_COST_EXCHANGE_RATE,
  resolveCostExchangeRate,
  type CostCurrency,
  type CostPreferences,
  type ModelPriceRate,
} from '../contracts/preferences.ts';
import type { UsageBucketCounts } from '../contracts/usage.ts';

export {
  DEFAULT_COST_CURRENCY,
  DEFAULT_COST_EXCHANGE_RATE,
  type CostCurrency,
  type CostPreferences,
  type ModelPriceRate,
} from '../contracts/preferences.ts';

export type PricingTokenCounts = Pick<
  UsageBucketCounts,
  'uncached' | 'cacheRead' | 'cacheWrite' | 'output' | 'total'
>;

export interface CostBreakdownResult {
  costUsd: number;
  withoutCacheUsd: number;
  cacheSavingsUsd: number;
  complete: boolean;
  unpricedModels: string[];
}

export interface ResolvedModelPrice {
  key: string;
  rate: ModelPriceRate | null;
  source: 'custom' | 'builtin' | 'unpriced';
}

export interface KnownPricingModelEntry {
  key: string;
  inLedger: boolean;
  source: 'custom' | 'builtin' | 'unpriced';
  rate: ModelPriceRate | null;
  defaultRate: ModelPriceRate | null;
}

export interface FormatCurrencyOptions {
  compact?: boolean;
  approx?: boolean;
  unpriced?: boolean;
  dashOnUnpriced?: boolean;
}

const TOKENS_PER_MILLION = 1_000_000;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function freezeRate(rate: ModelPriceRate): Readonly<ModelPriceRate> {
  return Object.freeze({ ...rate });
}

/**
 * Verified 2026-12 standard-tier official API rates (USD per 1M tokens).
 */
export const DEFAULT_MODEL_PRICES: Readonly<Record<string, ModelPriceRate>> = Object.freeze({
  'Gemini 4 Carbon': freezeRate({ input: 4.0, cacheRead: 0.2, cacheWrite: 4.0, output: 20.0 }),
  'Gemini 4 Argon': freezeRate({ input: 4.0, cacheRead: 0.2, cacheWrite: 4.0, output: 20.0 }),
  'Gemini 4 Neon': freezeRate({ input: 3.0, cacheRead: 0.15, cacheWrite: 3.0, output: 15.0 }),
  'Gemini 4 Hydrogen': freezeRate({ input: 1.5, cacheRead: 0.075, cacheWrite: 1.5, output: 7.5 }),
  'Gemini 3.8 Flash': freezeRate({ input: 0.75, cacheRead: 0.075, cacheWrite: 0.75, output: 3.75 }),
  'Gemini 3.7 Flash': freezeRate({ input: 0.75, cacheRead: 0.075, cacheWrite: 0.75, output: 3.75 }),
  'Gemini 3.6 Flash': freezeRate({ input: 0.75, cacheRead: 0.075, cacheWrite: 0.75, output: 3.75 }),
  'Gemini 3.5 Flash Lite': freezeRate({
    input: 0.3,
    cacheRead: 0.03,
    cacheWrite: 0.3,
    output: 2.5,
  }),
  'Gemini 3.1 Pro': freezeRate({ input: 2.0, cacheRead: 0.2, cacheWrite: 2.0, output: 12.0 }),
  'Gemini 2.5 Pro': freezeRate({ input: 1.25, cacheRead: 0.125, cacheWrite: 1.25, output: 10.0 }),
  'Gemini 2.5 Flash': freezeRate({ input: 0.3, cacheRead: 0.03, cacheWrite: 0.3, output: 2.5 }),
  'Claude Opus 5.5': freezeRate({ input: 4.0, cacheRead: 0.2, cacheWrite: 5.0, output: 20.0 }),
  'Claude Sonnet 5.5': freezeRate({ input: 2.0, cacheRead: 0.1, cacheWrite: 2.5, output: 10.0 }),
  'Claude Opus 4.6': freezeRate({ input: 5.0, cacheRead: 0.5, cacheWrite: 6.25, output: 25.0 }),
  'Claude Opus 4.5': freezeRate({ input: 5.0, cacheRead: 0.5, cacheWrite: 6.25, output: 25.0 }),
  'Claude Sonnet 4.6': freezeRate({ input: 3.0, cacheRead: 0.3, cacheWrite: 3.75, output: 15.0 }),
  'Claude Sonnet 4.5': freezeRate({ input: 3.0, cacheRead: 0.3, cacheWrite: 3.75, output: 15.0 }),
  'Claude Haiku 4.5': freezeRate({ input: 1.0, cacheRead: 0.1, cacheWrite: 1.25, output: 5.0 }),
  'GPT-OSS 120B': freezeRate({ input: 0.15, cacheRead: 0.075, cacheWrite: 0.15, output: 0.6 }),
});

const DEFAULT_MODEL_ORDER = new Map<string, number>(
  Object.keys(DEFAULT_MODEL_PRICES).map((key, index) => [key, index]),
);

const RAW_PRICING_ALIASES: Record<string, string> = {
  'orchestrator (neon)': 'Gemini 4 Neon',
  'orchestrator-neon': 'Gemini 4 Neon',
  'orchestrator neon': 'Gemini 4 Neon',
  'gemini-pro-orchestrator-neon': 'Gemini 4 Neon',
  'orchestrator (argon)': 'Gemini 4 Argon',
  'orchestrator-argon': 'Gemini 4 Argon',
  'orchestrator argon': 'Gemini 4 Argon',
  'gemini-pro-orchestrator-g1-pro': 'Gemini 4 Argon',
  'orchestrator (hydrogen)': 'Gemini 4 Hydrogen',
  'orchestrator-hydrogen': 'Gemini 4 Hydrogen',
  'orchestrator hydrogen': 'Gemini 4 Hydrogen',
  'orchestrator (carbon)': 'Gemini 4 Carbon',
  'orchestrator-carbon': 'Gemini 4 Carbon',
  'orchestrator carbon': 'Gemini 4 Carbon',
  'gemini flash': 'Gemini 3.8 Flash',
  'gemini-flash': 'Gemini 3.8 Flash',
  'gemini-flash-worker-agy': 'Gemini 3.8 Flash',
};

const MODEL_TOKEN_CASE: Record<string, string> = {
  claude: 'Claude',
  opus: 'Opus',
  sonnet: 'Sonnet',
  haiku: 'Haiku',
  gemini: 'Gemini',
  flash: 'Flash',
  lite: 'Lite',
  pro: 'Pro',
  argon: 'Argon',
  hydrogen: 'Hydrogen',
  carbon: 'Carbon',
  neon: 'Neon',
  gpt: 'GPT',
  oss: 'OSS',
  orchestrator: 'Orchestrator',
};

const PRICING_PAREN_SUFFIX_RE =
  /\s*\((?:orchestrator|xhigh|high|medium|low|thinking|tiered|trial|preview(?:\b[^)]*)?|exp(?:erimental)?(?:\b[^)]*)?|fast|quality|\d{4}-\d{2}-\d{2})\)\s*$/i;
const PRICING_BARE_SUFFIX_RE =
  /(?:[\s-]+(?:orchestrator|xhigh|high|medium|low|thinking|tiered|trial|preview(?:[\s-]+[a-z0-9]{1,10})*|exp(?:erimental)?(?:[\s-]+[a-z0-9]{1,10})*|latest|n|\d{4}-\d{2}-\d{2}|\d{8}))$/i;
const GEMINI4_HOST_SUFFIX_RE =
  /^(gemini[\s-]+4[\s-]+(?:carbon|argon|neon|hydrogen))-(?:s|c)$/i;

const canonicalModelCache = new Map<string, string>();

const standardCurrencyFormatter = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

function isValidModelRate(rate: unknown): rate is ModelPriceRate {
  if (!rate || typeof rate !== 'object' || Array.isArray(rate)) return false;
  const r = rate as Record<string, unknown>;
  return (
    typeof r.input === 'number' &&
    Number.isFinite(r.input) &&
    r.input >= 0 &&
    typeof r.cacheRead === 'number' &&
    Number.isFinite(r.cacheRead) &&
    r.cacheRead >= 0 &&
    typeof r.cacheWrite === 'number' &&
    Number.isFinite(r.cacheWrite) &&
    r.cacheWrite >= 0 &&
    typeof r.output === 'number' &&
    Number.isFinite(r.output) &&
    r.output >= 0
  );
}

function safeTokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Normalize an arbitrary ledger model ID or display name into its canonical pricing key.
 */
export function canonicalPricingModelKey(rawModel: string | null | undefined): string {
  const raw = String(rawModel ?? '').trim();
  if (!raw) return '';
  const cached = canonicalModelCache.get(raw);
  if (cached !== undefined) return cached;

  const directAlias = RAW_PRICING_ALIASES[raw.toLowerCase()];
  if (directAlias) {
    if (canonicalModelCache.size > 2000) canonicalModelCache.clear();
    canonicalModelCache.set(raw, directAlias);
    return directAlias;
  }

  let current = raw;
  for (let i = 0; i < 8; i += 1) {
    const next = current
      .replace(PRICING_PAREN_SUFFIX_RE, '')
      .replace(PRICING_BARE_SUFFIX_RE, '')
      .replace(GEMINI4_HOST_SUFFIX_RE, '$1')
      .trim();
    if (next === current || !next) break;
    current = next;
  }

  current = current.replace(/(?<![\d.])(\d)-(\d)(?![\d.])/g, '$1.$2');
  current = current.replace(/-(?![^(]*\))/g, ' ').replace(/\s+/g, ' ').trim();
  current = current
    .split(' ')
    .map(
      (tok) =>
        MODEL_TOKEN_CASE[tok.toLowerCase()] || (/^\d+b$/i.test(tok) ? tok.toUpperCase() : tok),
    )
    .join(' ');
  current = current.replace(/^GPT OSS\b/, 'GPT-OSS');

  const postAlias = RAW_PRICING_ALIASES[current.toLowerCase()];
  const out = postAlias || current || raw;
  if (canonicalModelCache.size > 2000) canonicalModelCache.clear();
  canonicalModelCache.set(raw, out);
  return out;
}

/**
 * Resolve a model's 4-part rate: custom (raw -> canonical), then builtin, else unpriced.
 */
export function resolveModelPrice(
  rawModel: string,
  customPrices?: Record<string, ModelPriceRate> | null,
): ResolvedModelPrice {
  const trimmedRaw = String(rawModel ?? '').trim();
  const canonical = canonicalPricingModelKey(trimmedRaw);

  if (customPrices && typeof customPrices === 'object') {
    if (
      trimmedRaw &&
      !FORBIDDEN_KEYS.has(trimmedRaw) &&
      Object.hasOwn(customPrices, trimmedRaw) &&
      isValidModelRate(customPrices[trimmedRaw])
    ) {
      return {
        key: trimmedRaw,
        rate: customPrices[trimmedRaw],
        source: 'custom',
      };
    }
    if (
      canonical &&
      !FORBIDDEN_KEYS.has(canonical) &&
      Object.hasOwn(customPrices, canonical) &&
      isValidModelRate(customPrices[canonical])
    ) {
      return {
        key: canonical,
        rate: customPrices[canonical],
        source: 'custom',
      };
    }
  }

  if (canonical && Object.hasOwn(DEFAULT_MODEL_PRICES, canonical)) {
    return {
      key: canonical,
      rate: DEFAULT_MODEL_PRICES[canonical],
      source: 'builtin',
    };
  }

  return {
    key: canonical || trimmedRaw,
    rate: null,
    source: 'unpriced',
  };
}

/**
 * Calculate 4-part API cost and cache savings for a single model token bucket.
 */
export function calculateBucketCost(
  rawModel: string,
  counts: PricingTokenCounts,
  customPrices?: Record<string, ModelPriceRate> | null,
): CostBreakdownResult {
  const resolved = resolveModelPrice(rawModel, customPrices);
  if (!resolved.rate) {
    return {
      costUsd: 0,
      withoutCacheUsd: 0,
      cacheSavingsUsd: 0,
      complete: false,
      unpricedModels: resolved.key ? [resolved.key] : [],
    };
  }

  const uncached = safeTokenCount(counts?.uncached);
  const cacheRead = safeTokenCount(counts?.cacheRead);
  const cacheWrite = safeTokenCount(counts?.cacheWrite);
  const output = safeTokenCount(counts?.output);
  const { rate } = resolved;

  const costUsd =
    (uncached * rate.input +
      cacheRead * rate.cacheRead +
      cacheWrite * rate.cacheWrite +
      output * rate.output) /
    TOKENS_PER_MILLION;
  const withoutCacheUsd =
    ((uncached + cacheRead + cacheWrite) * rate.input + output * rate.output) /
    TOKENS_PER_MILLION;
  const cacheSavingsUsd = Math.max(0, withoutCacheUsd - costUsd);

  return {
    costUsd,
    withoutCacheUsd,
    cacheSavingsUsd,
    complete: true,
    unpricedModels: [],
  };
}

/**
 * Aggregate 4-part API cost and cache savings across a `{ [model]: counts }` map.
 */
export function calculateModelsMapCost(
  models: Record<string, PricingTokenCounts> | null | undefined,
  customPrices?: Record<string, ModelPriceRate> | null,
): CostBreakdownResult {
  if (!models || typeof models !== 'object') {
    return {
      costUsd: 0,
      withoutCacheUsd: 0,
      cacheSavingsUsd: 0,
      complete: true,
      unpricedModels: [],
    };
  }

  let costUsd = 0;
  let withoutCacheUsd = 0;
  let complete = true;
  const unpricedSet = new Set<string>();

  for (const [rawModel, counts] of Object.entries(models)) {
    if (!counts || typeof counts !== 'object') continue;
    const activeTokens =
      safeTokenCount(counts.uncached) +
      safeTokenCount(counts.cacheRead) +
      safeTokenCount(counts.cacheWrite) +
      safeTokenCount(counts.output) +
      safeTokenCount(counts.total);
    if (activeTokens === 0) continue;

    const bucket = calculateBucketCost(rawModel, counts, customPrices);
    if (!bucket.complete) {
      complete = false;
      for (const name of bucket.unpricedModels) {
        if (name) unpricedSet.add(name);
      }
      continue;
    }
    costUsd += bucket.costUsd;
    withoutCacheUsd += bucket.withoutCacheUsd;
  }

  return {
    costUsd,
    withoutCacheUsd,
    cacheSavingsUsd: Math.max(0, withoutCacheUsd - costUsd),
    complete,
    unpricedModels: [...unpricedSet],
  };
}

/**
 * Format a USD cost amount into USD (`$`) or CNY (`¥`) display text.
 */
export function formatCurrency(
  usd: number,
  currency: CostCurrency,
  exchangeRate: number,
  opts?: FormatCurrencyOptions,
): string {
  if (
    opts?.unpriced ||
    opts?.dashOnUnpriced ||
    typeof usd !== 'number' ||
    !Number.isFinite(usd)
  ) {
    return '—';
  }

  const safeCurrency: CostCurrency = currency === 'CNY' ? 'CNY' : DEFAULT_COST_CURRENCY;
  const symbol = safeCurrency === 'CNY' ? '¥' : '$';
  const fx =
    safeCurrency === 'CNY'
      ? resolveCostExchangeRate(exchangeRate, DEFAULT_COST_EXCHANGE_RATE)
      : 1;
  const converted = usd * fx;
  const negative = converted < -1e-12;
  const abs = Math.abs(converted) < 1e-12 ? 0 : Math.abs(converted);
  const approxPrefix = opts?.approx ? '≈ ' : '';
  const sign = negative ? '-' : '';

  if (opts?.compact) {
    if (abs === 0) return `${approxPrefix}${symbol}0`;
    if (abs >= 1_000_000) {
      return `${approxPrefix}${sign}${symbol}${(abs / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
    }
    if (abs >= 1_000 || Math.round(abs) >= 1_000) {
      return `${approxPrefix}${sign}${symbol}${(abs / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
    }
    if (abs >= 100) {
      return `${approxPrefix}${sign}${symbol}${Math.round(abs)}`;
    }
    if (abs >= 10) {
      return `${approxPrefix}${sign}${symbol}${Number(abs.toFixed(1))}`;
    }
    if (abs >= 0.01) {
      return `${approxPrefix}${sign}${symbol}${abs.toFixed(2).replace(/\.00$/, '')}`;
    }
    if (abs < 0.0001) {
      return `${approxPrefix}${sign}<${symbol}0.0001`;
    }
    return `${approxPrefix}${sign}${symbol}${abs.toFixed(4).replace(/0+$/, '').replace(/\.$/, '')}`;
  }

  if (abs === 0) return `${approxPrefix}${symbol}0.00`;
  if (abs < 0.01) {
    if (abs < 0.0001) {
      return `${approxPrefix}${sign}<${symbol}0.0001`;
    }
    const rounded4 = Math.round(abs * 10000) / 10000;
    if (rounded4 >= 0.01) {
      return `${approxPrefix}${sign}${symbol}${standardCurrencyFormatter.format(rounded4)}`;
    }
    return `${approxPrefix}${sign}${symbol}${abs.toFixed(4)}`;
  }

  return `${approxPrefix}${sign}${symbol}${standardCurrencyFormatter.format(abs)}`;
}

/**
 * Build the ordered catalog of pricing rows for the Pricing Settings dialog:
 * unpriced ledger models -> priced ledger models -> custom-only models -> remaining built-in models.
 */
export function listKnownPricingModels(
  ledgerModels: readonly string[],
  customPrices?: Record<string, ModelPriceRate> | null,
): KnownPricingModelEntry[] {
  const ledgerKeySet = new Set<string>();
  const allKeys = new Set<string>();
  const customMap = new Map<string, ModelPriceRate>();

  if (customPrices && typeof customPrices === 'object') {
    for (const [rawKey, rawRate] of Object.entries(customPrices)) {
      const key = rawKey.trim();
      if (!key || FORBIDDEN_KEYS.has(key) || !isValidModelRate(rawRate)) continue;
      customMap.set(key, rawRate);
      allKeys.add(key);
    }
  }

  for (const rawModel of ledgerModels || []) {
    const trimmed = String(rawModel ?? '').trim();
    if (!trimmed) continue;
    const key = customMap.has(trimmed) ? trimmed : canonicalPricingModelKey(trimmed);
    if (!key) continue;
    ledgerKeySet.add(key);
    allKeys.add(key);
  }

  for (const builtinKey of Object.keys(DEFAULT_MODEL_PRICES)) {
    allKeys.add(builtinKey);
  }

  const entries: KnownPricingModelEntry[] = [];
  for (const key of allKeys) {
    const inLedger = ledgerKeySet.has(key);
    const defaultRate = Object.hasOwn(DEFAULT_MODEL_PRICES, key)
      ? DEFAULT_MODEL_PRICES[key]
      : null;
    const customRate = customMap.get(key) ?? null;

    if (customRate) {
      entries.push({
        key,
        inLedger,
        source: 'custom',
        rate: { ...customRate },
        defaultRate: defaultRate ? { ...defaultRate } : null,
      });
    } else if (defaultRate) {
      entries.push({
        key,
        inLedger,
        source: 'builtin',
        rate: { ...defaultRate },
        defaultRate: { ...defaultRate },
      });
    } else {
      entries.push({
        key,
        inLedger,
        source: 'unpriced',
        rate: null,
        defaultRate: null,
      });
    }
  }

  const priority = (entry: KnownPricingModelEntry): number => {
    if (entry.inLedger && entry.source === 'unpriced') return 0;
    if (entry.inLedger) return 1;
    if (entry.source === 'custom') return 2;
    return 3;
  };

  entries.sort((a, b) => {
    const pDiff = priority(a) - priority(b);
    if (pDiff !== 0) return pDiff;
    const aIdx = DEFAULT_MODEL_ORDER.get(a.key);
    const bIdx = DEFAULT_MODEL_ORDER.get(b.key);
    if (aIdx !== undefined && bIdx !== undefined) return aIdx - bIdx;
    if (aIdx !== undefined) return -1;
    if (bIdx !== undefined) return 1;
    return a.key.localeCompare(b.key);
  });

  return entries;
}
