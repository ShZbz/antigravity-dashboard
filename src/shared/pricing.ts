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
 * Date when `DEFAULT_MODEL_PRICES` was last verified against live official API pricing.
 */
export const DEFAULT_MODEL_PRICES_UPDATED_AT = '2026-12-21';

/**
 * Verified 2026-12-21 standard-tier official API rates (USD per 1M tokens).
 */
export const DEFAULT_MODEL_PRICES: Readonly<Record<string, ModelPriceRate>> = Object.freeze({
  'Gemini Neon': freezeRate({ input: 3.0, cacheRead: 0.15, cacheWrite: 3.0, output: 15.0 }),
  'Gemini Carbon': freezeRate({ input: 4.0, cacheRead: 0.2, cacheWrite: 4.0, output: 20.0 }),
  'Gemini Helium': freezeRate({ input: 1.5, cacheRead: 0.075, cacheWrite: 1.5, output: 7.5 }),
  'Gemini Hydrogen': freezeRate({ input: 1.5, cacheRead: 0.075, cacheWrite: 1.5, output: 7.5 }),
  'Gemini Argon': freezeRate({ input: 4.0, cacheRead: 0.2, cacheWrite: 4.0, output: 20.0 }),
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
  'Claude Haiku 5.5': freezeRate({ input: 0.1, cacheRead: 0.01, cacheWrite: 0.125, output: 0.5 }),
  'Claude Opus 4.6': freezeRate({ input: 5.0, cacheRead: 0.5, cacheWrite: 6.25, output: 25.0 }),
  'Claude Opus 4.5': freezeRate({ input: 5.0, cacheRead: 0.5, cacheWrite: 6.25, output: 25.0 }),
  'Claude Sonnet 4.6': freezeRate({ input: 3.0, cacheRead: 0.3, cacheWrite: 3.75, output: 15.0 }),
  'Claude Sonnet 4.5': freezeRate({ input: 3.0, cacheRead: 0.3, cacheWrite: 3.75, output: 15.0 }),
  'Claude Haiku 4.5': freezeRate({ input: 1.0, cacheRead: 0.1, cacheWrite: 1.25, output: 5.0 }),
  'GPT-OSS 120B': freezeRate({ input: 0.15, cacheRead: 0.075, cacheWrite: 0.15, output: 0.6 }),
});

const LEGACY_CANONICAL_KEYS: Readonly<Record<string, string>> = Object.freeze({
  'gemini 4 carbon': 'Gemini Carbon',
  'gemini 4 argon': 'Gemini Argon',
  'gemini 4 neon': 'Gemini Neon',
  'gemini 4 hydrogen': 'Gemini Hydrogen',
});

const CANONICAL_TO_LEGACY_KEY: Readonly<Record<string, string>> = Object.freeze({
  'Gemini Carbon': 'Gemini 4 Carbon',
  'Gemini Argon': 'Gemini 4 Argon',
  'Gemini Neon': 'Gemini 4 Neon',
  'Gemini Hydrogen': 'Gemini 4 Hydrogen',
});

const DEFAULT_MODEL_ORDER = new Map<string, number>(
  Object.keys(DEFAULT_MODEL_PRICES).map((key, index) => [key, index]),
);

const RAW_PRICING_ALIASES: Record<string, string> = {
  'orchestrator (neon)': 'Gemini Neon',
  'orchestrator-neon': 'Gemini Neon',
  'orchestrator neon': 'Gemini Neon',
  'gemini-pro-orchestrator-neon': 'Gemini Neon',
  'gemini pro orchestrator neon': 'Gemini Neon',
  'orchestrator (argon)': 'Gemini Argon',
  'orchestrator-argon': 'Gemini Argon',
  'orchestrator argon': 'Gemini Argon',
  'gemini-pro-orchestrator-g1-pro': 'Gemini Argon',
  'gemini pro orchestrator g1 pro': 'Gemini Argon',
  'gemini-pro-orchestrator-argon': 'Gemini Argon',
  'gemini pro orchestrator argon': 'Gemini Argon',
  'orchestrator (hydrogen)': 'Gemini Hydrogen',
  'orchestrator-hydrogen': 'Gemini Hydrogen',
  'orchestrator hydrogen': 'Gemini Hydrogen',
  'gemini-pro-orchestrator-hydrogen': 'Gemini Hydrogen',
  'gemini pro orchestrator hydrogen': 'Gemini Hydrogen',
  'orchestrator (carbon)': 'Gemini Carbon',
  'orchestrator-carbon': 'Gemini Carbon',
  'orchestrator carbon': 'Gemini Carbon',
  'gemini-pro-orchestrator-carbon': 'Gemini Carbon',
  'gemini pro orchestrator carbon': 'Gemini Carbon',
  'orchestrator (helium)': 'Gemini Helium',
  'orchestrator-helium': 'Gemini Helium',
  'orchestrator helium': 'Gemini Helium',
  'gemini-pro-orchestrator-helium': 'Gemini Helium',
  'gemini pro orchestrator helium': 'Gemini Helium',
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
  helium: 'Helium',
  carbon: 'Carbon',
  neon: 'Neon',
  gpt: 'GPT',
  oss: 'OSS',
  orchestrator: 'Orchestrator',
};

const PRICING_PAREN_SUFFIX_RE =
  /\s*\((?:orchestrator|xhigh|extra(?:\s+high)?|high|medium|low|minimal|thinking|tiered|trial|preview(?:\b[^)]*)?|exp(?:erimental)?(?:\b[^)]*)?|fast|quality|\d{4}-\d{2}-\d{2})\)\s*$/i;
const DISPLAY_PAREN_SUFFIX_RE =
  /\s*\((?:orchestrator|xhigh|extra(?:\s+high)?|high|medium|low|minimal|thinking|tiered|trial|preview(?:\b[^)]*)?|exp(?:erimental)?(?:\b[^)]*)?|fast|lite|quality|\d{4}-\d{2}-\d{2})\)\s*$/i;
const PRICING_BARE_SUFFIX_RE =
  /(?:[\s-]+(?:orchestrator|xhigh|extra|high|medium|low|minimal|thinking|tiered|trial|preview(?:[\s-]+[a-z0-9]{1,10})*|exp(?:erimental)?(?:[\s-]+[a-z0-9]{1,10})*|latest|n|\d{4}-\d{2}-\d{2}|\d{8}))$/i;
const DISPLAY_BARE_SUFFIX_RE =
  /(?:[\s-]+(?:xhigh|extra|high|medium|low|minimal|thinking|tiered|trial|preview(?:[\s-]+[a-z0-9]{1,10})*|exp(?:erimental)?(?:[\s-]+[a-z0-9]{1,10})*|latest|n|\d{4}-\d{2}-\d{2}|\d{8}))$/i;
const GEMINI_ELEMENT_HOST_SUFFIX_RE =
  /^(gemini(?:[\s-]+4)?[\s-]+(?:carbon|argon|neon|helium|hydrogen))-(?:s|c)$/i;

const baseModelCache = new Map<string, string>();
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

export function modelRatesEqual(
  a: ModelPriceRate | null | undefined,
  b: ModelPriceRate | null | undefined,
): boolean {
  if (!a || !b) return false;
  return (
    Math.abs(a.input - b.input) < 1e-9 &&
    Math.abs(a.cacheRead - b.cacheRead) < 1e-9 &&
    Math.abs(a.cacheWrite - b.cacheWrite) < 1e-9 &&
    Math.abs(a.output - b.output) < 1e-9
  );
}

/**
 * Map a legacy saved built-in pricing key (e.g. `Gemini 4 Carbon`) to its current canonical key.
 */
export function resolveCustomPricingKey(rawKey: string | null | undefined): string {
  const trimmed = String(rawKey ?? '').trim();
  if (!trimmed || FORBIDDEN_KEYS.has(trimmed)) return '';
  const lower = trimmed.toLowerCase();
  return Object.hasOwn(LEGACY_CANONICAL_KEYS, lower) ? LEGACY_CANONICAL_KEYS[lower] : trimmed;
}

/**
 * Migrate legacy built-in pricing keys to canonical keys and strip redundant overrides that
 * exactly match the built-in default rate for their canonical key.
 */
export function normalizeCustomModelPrices(
  customPrices?: Record<string, ModelPriceRate> | null,
): Record<string, ModelPriceRate> {
  const out: Record<string, ModelPriceRate> = {};
  if (!customPrices || typeof customPrices !== 'object') return out;

  const merged = new Map<string, ModelPriceRate>();
  const directKeys = new Set<string>();

  for (const [rawKey, rawRate] of Object.entries(customPrices)) {
    const trimmed = rawKey.trim();
    if (!trimmed || FORBIDDEN_KEYS.has(trimmed) || !isValidModelRate(rawRate)) continue;
    if (Object.hasOwn(LEGACY_CANONICAL_KEYS, trimmed.toLowerCase())) continue;
    merged.set(trimmed, rawRate);
    directKeys.add(trimmed);
  }

  for (const [rawKey, rawRate] of Object.entries(customPrices)) {
    const trimmed = rawKey.trim();
    if (!trimmed || FORBIDDEN_KEYS.has(trimmed) || !isValidModelRate(rawRate)) continue;
    const lower = trimmed.toLowerCase();
    const migrated = Object.hasOwn(LEGACY_CANONICAL_KEYS, lower)
      ? LEGACY_CANONICAL_KEYS[lower]
      : '';
    if (!migrated || directKeys.has(migrated)) continue;
    merged.set(migrated, rawRate);
  }

  for (const [key, rate] of merged.entries()) {
    if (
      Object.hasOwn(DEFAULT_MODEL_PRICES, key) &&
      modelRatesEqual(rate, DEFAULT_MODEL_PRICES[key])
    ) {
      continue;
    }
    out[key] = {
      input: rate.input,
      cacheRead: rate.cacheRead,
      cacheWrite: rate.cacheWrite,
      output: rate.output,
    };
  }

  return out;
}

/**
 * Returns true only if `customPrices` contains at least one effective override that differs
 * from the built-in default rate or targets a non-built-in model.
 */
export function hasEffectiveCustomPrices(
  customPrices?: Record<string, ModelPriceRate> | null,
): boolean {
  if (!customPrices || typeof customPrices !== 'object') return false;
  return Object.keys(normalizeCustomModelPrices(customPrices)).length > 0;
}

function findLegacyCustomRate(
  customPrices: Record<string, ModelPriceRate>,
  canonical: string,
): ModelPriceRate | null {
  if (!Object.hasOwn(CANONICAL_TO_LEGACY_KEY, canonical)) return null;
  const legacyKey = CANONICAL_TO_LEGACY_KEY[canonical];
  if (Object.hasOwn(customPrices, legacyKey) && isValidModelRate(customPrices[legacyKey])) {
    return customPrices[legacyKey];
  }
  const legacyLower = legacyKey.toLowerCase();
  for (const rawKey in customPrices) {
    if (!Object.hasOwn(customPrices, rawKey)) continue;
    if (rawKey.trim().toLowerCase() === legacyLower && isValidModelRate(customPrices[rawKey])) {
      return customPrices[rawKey];
    }
  }
  return null;
}

function safeTokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Build a deterministic string signature for a custom model price map for cache/change checks.
 */
export function customModelPricesSignature(
  prices: Record<string, ModelPriceRate> | null | undefined,
): string {
  if (!prices) return '';
  const keys = Object.keys(prices);
  if (!keys.length) return '';
  keys.sort();
  let out = '';
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    const r = prices[k];
    if (!r) continue;
    if (out) out += '|';
    out += `${k}:${r.input},${r.cacheRead},${r.cacheWrite},${r.output}`;
  }
  return out;
}

/**
 * Normalize an arbitrary model ID or display name into its canonical base name.
 * Pass `{ stripLite: true }` for Simple view grouping (`(Lite)` stripped) or
 * `{ stripLite: false }` for independent pricing keys (`Gemini 3.5 Flash Lite`).
 */
export function normalizeModelNameBase(
  rawModel: string | null | undefined,
  options?: { stripLite?: boolean },
): string {
  const raw = String(rawModel ?? '').trim();
  if (!raw) return '';
  const stripLite = options?.stripLite === true;
  const cacheKey = `${stripLite ? '1' : '0'}:${raw}`;
  const cached = baseModelCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const parenRe = stripLite ? DISPLAY_PAREN_SUFFIX_RE : PRICING_PAREN_SUFFIX_RE;
  const bareRe = stripLite ? DISPLAY_BARE_SUFFIX_RE : PRICING_BARE_SUFFIX_RE;

  let current = raw;
  for (let i = 0; i < 8; i += 1) {
    const next = current
      .replace(parenRe, '')
      .replace(bareRe, '')
      .replace(GEMINI_ELEMENT_HOST_SUFFIX_RE, '$1')
      .trim();
    if (next === current || !next) break;
    current = next;
  }

  current = current.replace(/(?<![\d.])(\d)-(\d)(?![\d.])/g, '$1.$2');
  current = current.replace(/-(?![^(]*\))/g, ' ').replace(/\s+/g, ' ').trim();
  current = current
    .split(' ')
    .map((tok) => {
      const lower = tok.toLowerCase();
      return Object.hasOwn(MODEL_TOKEN_CASE, lower)
        ? MODEL_TOKEN_CASE[lower]
        : /^\d+b$/i.test(tok)
          ? tok.toUpperCase()
          : tok;
    })
    .join(' ');
  current = current.replace(/^GPT OSS\b/, 'GPT-OSS');
  current = current.replace(/^Gemini 4 (Carbon|Argon|Neon|Helium|Hydrogen)$/, 'Gemini $1');

  const out = current || raw;
  if (baseModelCache.size > 2000) baseModelCache.clear();
  baseModelCache.set(cacheKey, out);
  return out;
}

/**
 * Normalize an arbitrary ledger model ID or display name into its canonical pricing key.
 */
export function canonicalPricingModelKey(rawModel: string | null | undefined): string {
  const raw = String(rawModel ?? '').trim();
  if (!raw) return '';
  const cached = canonicalModelCache.get(raw);
  if (cached !== undefined) return cached;

  const rawLower = raw.toLowerCase();
  const directAlias = Object.hasOwn(RAW_PRICING_ALIASES, rawLower)
    ? RAW_PRICING_ALIASES[rawLower]
    : '';
  if (directAlias) {
    if (canonicalModelCache.size > 2000) canonicalModelCache.clear();
    canonicalModelCache.set(raw, directAlias);
    return directAlias;
  }

  const current = normalizeModelNameBase(raw, { stripLite: false });
  const currentLower = current.toLowerCase();
  const postAlias = Object.hasOwn(RAW_PRICING_ALIASES, currentLower)
    ? RAW_PRICING_ALIASES[currentLower]
    : '';
  const out = postAlias || current || raw;
  if (canonicalModelCache.size > 2000) canonicalModelCache.clear();
  canonicalModelCache.set(raw, out);
  return out;
}

/**
 * Resolve a model's 4-part rate: custom (raw -> canonical -> legacy canonical), then builtin, else unpriced.
 * Custom entries whose 4 rates equal the built-in default for that key resolve cleanly as `builtin`.
 */
export function resolveModelPrice(
  rawModel: string,
  customPrices?: Record<string, ModelPriceRate> | null,
): ResolvedModelPrice {
  const trimmedRaw = String(rawModel ?? '').trim();
  const canonical = canonicalPricingModelKey(trimmedRaw);

  if (customPrices && typeof customPrices === 'object') {
    const rawIsLegacy = Boolean(trimmedRaw) && Object.hasOwn(LEGACY_CANONICAL_KEYS, trimmedRaw.toLowerCase());
    if (
      trimmedRaw &&
      !rawIsLegacy &&
      !FORBIDDEN_KEYS.has(trimmedRaw) &&
      Object.hasOwn(customPrices, trimmedRaw) &&
      isValidModelRate(customPrices[trimmedRaw])
    ) {
      const rate = customPrices[trimmedRaw];
      if (
        Object.hasOwn(DEFAULT_MODEL_PRICES, trimmedRaw) &&
        modelRatesEqual(rate, DEFAULT_MODEL_PRICES[trimmedRaw])
      ) {
        return {
          key: trimmedRaw,
          rate: DEFAULT_MODEL_PRICES[trimmedRaw],
          source: 'builtin',
        };
      }
      return {
        key: trimmedRaw,
        rate,
        source: 'custom',
      };
    }
    if (
      canonical &&
      !FORBIDDEN_KEYS.has(canonical) &&
      Object.hasOwn(customPrices, canonical) &&
      isValidModelRate(customPrices[canonical])
    ) {
      const rate = customPrices[canonical];
      if (
        Object.hasOwn(DEFAULT_MODEL_PRICES, canonical) &&
        modelRatesEqual(rate, DEFAULT_MODEL_PRICES[canonical])
      ) {
        return {
          key: canonical,
          rate: DEFAULT_MODEL_PRICES[canonical],
          source: 'builtin',
        };
      }
      return {
        key: canonical,
        rate,
        source: 'custom',
      };
    }
    if (canonical && !FORBIDDEN_KEYS.has(canonical)) {
      const legacyRate = findLegacyCustomRate(customPrices, canonical);
      if (legacyRate) {
        if (
          Object.hasOwn(DEFAULT_MODEL_PRICES, canonical) &&
          modelRatesEqual(legacyRate, DEFAULT_MODEL_PRICES[canonical])
        ) {
          return {
            key: canonical,
            rate: DEFAULT_MODEL_PRICES[canonical],
            source: 'builtin',
          };
        }
        return {
          key: canonical,
          rate: legacyRate,
          source: 'custom',
        };
      }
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
  const customMap = new Map<string, ModelPriceRate>(
    Object.entries(normalizeCustomModelPrices(customPrices)),
  );

  for (const key of customMap.keys()) {
    allKeys.add(key);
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
