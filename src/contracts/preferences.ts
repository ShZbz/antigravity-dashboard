/**
 * Supported UI and sidecar language codes.
 */
export type LanguageCode = 'en' | 'zh-CN';

/**
 * Whitelisted preference keys accepted by the preferences store and IPC bridges.
 */
export const FONT_SCALE_KEYS = [
  'usageFontScale',
  'sidebarFontScale',
  'inlineFontScale',
] as const;

export type FontScaleKey = (typeof FONT_SCALE_KEYS)[number];

export const FONT_SCALE_MIN = 0.8;
export const FONT_SCALE_MAX = 1.5;

/**
 * Clamp and round a font-scale multiplier to 1% precision (`0.80`..`1.50`).
 */
export function resolveFontScale(value: unknown, fallback = 1): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const clamped = Math.min(FONT_SCALE_MAX, Math.max(FONT_SCALE_MIN, value));
  return Math.round(clamped * 100) / 100;
}

/**
 * Validate any font-scale keys present on a partial preference payload.
 */
export function validateFontScaleInput(input: Record<string, unknown>): void {
  for (const key of FONT_SCALE_KEYS) {
    if (!Object.hasOwn(input, key)) continue;
    const raw = input[key];
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < FONT_SCALE_MIN || raw > FONT_SCALE_MAX) {
      throw new Error('Invalid font scale preference');
    }
  }
}

export const INLINE_CARD_KEYS = [
  'inlineShowSpeed',
  'inlineShowCache',
  'inlineShowContext',
] as const;

export type InlineCardKey = (typeof INLINE_CARD_KEYS)[number];

export interface InlineCardVisibility {
  inlineShowSpeed: boolean;
  inlineShowCache: boolean;
  inlineShowContext: boolean;
}

/**
 * Resolve an inline bottom-bar card visibility flag, defaulting to `true`.
 */
export function resolveInlineCardVisible(value: unknown, fallback = true): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/**
 * Resolve all three bottom-bar card visibility flags from a partial preferences payload.
 */
export function resolveInlineCardVisibility(
  prefs?: Partial<Record<InlineCardKey, unknown>> | null,
): InlineCardVisibility {
  return {
    inlineShowSpeed: resolveInlineCardVisible(prefs?.inlineShowSpeed, true),
    inlineShowCache: resolveInlineCardVisible(prefs?.inlineShowCache, true),
    inlineShowContext: resolveInlineCardVisible(prefs?.inlineShowContext, true),
  };
}

/**
 * Compact 3-bit signature (`"000"`..`"111"`) for bottom-bar inline card visibility state.
 */
export function inlineCardsSignature(vis: InlineCardVisibility): string {
  return `${vis.inlineShowSpeed ? '1' : '0'}${vis.inlineShowCache ? '1' : '0'}${vis.inlineShowContext ? '1' : '0'}`;
}

/**
 * Validate any inline card visibility keys present on a partial preference payload.
 */
export function validateInlineCardInput(input: Record<string, unknown>): void {
  for (const key of INLINE_CARD_KEYS) {
    if (!Object.hasOwn(input, key)) continue;
    if (typeof input[key] !== 'boolean') {
      throw new Error('Invalid inline card preference');
    }
  }
}

/**
 * Resolve the main-window top-right header quota display visibility flag, defaulting to `true`.
 */
export function resolveHeaderQuotaVisible(value: unknown, fallback = true): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/**
 * Validate `inlineShowHeaderQuota` if present on a partial preference payload.
 */
export function validateHeaderQuotaInput(input: Record<string, unknown>): void {
  if (!Object.hasOwn(input, 'inlineShowHeaderQuota')) return;
  if (typeof input.inlineShowHeaderQuota !== 'boolean') {
    throw new Error('Invalid header quota preference');
  }
}

/**
 * Supported cost display currencies.
 */
export type CostCurrency = 'USD' | 'CNY';

/**
 * Four-part API model pricing rate (USD per 1M tokens).
 */
export interface ModelPriceRate {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

/**
 * Combined cost display and pricing override preferences.
 */
export interface CostPreferences {
  costCurrency: CostCurrency;
  costExchangeRate: number;
  customModelPrices: Record<string, ModelPriceRate>;
}

export const COST_PREFERENCE_KEYS = [
  'costCurrency',
  'costExchangeRate',
  'customModelPrices',
] as const;

export type CostPreferenceKey = (typeof COST_PREFERENCE_KEYS)[number];

export const DEFAULT_COST_CURRENCY: CostCurrency = 'USD';
export const DEFAULT_COST_EXCHANGE_RATE = 7.2;
export const COST_EXCHANGE_RATE_MIN = 0.01;
export const COST_EXCHANGE_RATE_MAX = 1000;
export const CUSTOM_MODEL_PRICES_MAX_KEYS = 128;
export const CUSTOM_MODEL_KEY_MAX_LENGTH = 120;
export const MODEL_PRICE_RATE_MIN = 0;
export const MODEL_PRICE_RATE_MAX = 10000;

const MODEL_PRICE_RATE_FIELDS = ['input', 'cacheRead', 'cacheWrite', 'output'] as const;
const FORBIDDEN_PRICE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isValidPriceNumber(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= MODEL_PRICE_RATE_MIN &&
    value <= MODEL_PRICE_RATE_MAX
  );
}

function normalizePriceNumber(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

/**
 * Resolve a cost display currency (`USD` | `CNY`), falling back to `USD`.
 */
export function resolveCostCurrency(
  value: unknown,
  fallback: CostCurrency = DEFAULT_COST_CURRENCY,
): CostCurrency {
  return value === 'USD' || value === 'CNY' ? value : fallback;
}

/**
 * Resolve and clamp a USD->CNY exchange rate to `[0.01, 1000]`, rounded to 4 decimals.
 */
export function resolveCostExchangeRate(
  value: unknown,
  fallback = DEFAULT_COST_EXCHANGE_RATE,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const clamped = Math.min(COST_EXCHANGE_RATE_MAX, Math.max(COST_EXCHANGE_RATE_MIN, value));
  return Math.round(clamped * 10000) / 10000;
}

/**
 * Sanitize a persisted or runtime custom model price map (`<= 128` keys, trimmed `1..120` chars, `[0, 10000]`).
 */
export function resolveCustomModelPrices(value: unknown): Record<string, ModelPriceRate> {
  const out: Record<string, ModelPriceRate> = {};
  if (!isPlainObject(value)) return out;
  let count = 0;
  for (const [rawKey, rawRate] of Object.entries(value)) {
    const key = rawKey.trim();
    if (!key || key.length > CUSTOM_MODEL_KEY_MAX_LENGTH || FORBIDDEN_PRICE_KEYS.has(key)) {
      continue;
    }
    if (!isPlainObject(rawRate)) continue;
    const input = rawRate.input;
    const cacheRead = rawRate.cacheRead;
    const cacheWrite = rawRate.cacheWrite;
    const output = rawRate.output;
    if (
      !isValidPriceNumber(input) ||
      !isValidPriceNumber(cacheRead) ||
      !isValidPriceNumber(cacheWrite) ||
      !isValidPriceNumber(output)
    ) {
      continue;
    }
    if (!Object.hasOwn(out, key)) {
      if (count >= CUSTOM_MODEL_PRICES_MAX_KEYS) break;
      count += 1;
    }
    out[key] = {
      input: normalizePriceNumber(input),
      cacheRead: normalizePriceNumber(cacheRead),
      cacheWrite: normalizePriceNumber(cacheWrite),
      output: normalizePriceNumber(output),
    };
  }
  return out;
}

/**
 * Validate any cost preference keys present on a partial preference payload.
 */
export function validateCostPreferencesInput(input: Record<string, unknown>): void {
  if (Object.hasOwn(input, 'costCurrency')) {
    const raw = input.costCurrency;
    if (raw !== 'USD' && raw !== 'CNY') {
      throw new Error('Invalid cost currency preference');
    }
  }
  if (Object.hasOwn(input, 'costExchangeRate')) {
    const raw = input.costExchangeRate;
    if (
      typeof raw !== 'number' ||
      !Number.isFinite(raw) ||
      raw < COST_EXCHANGE_RATE_MIN ||
      raw > COST_EXCHANGE_RATE_MAX
    ) {
      throw new Error('Invalid cost exchange rate preference');
    }
  }
  if (Object.hasOwn(input, 'customModelPrices')) {
    const raw = input.customModelPrices;
    if (!isPlainObject(raw)) {
      throw new Error('Invalid custom model prices preference');
    }
    const entries = Object.entries(raw);
    if (entries.length > CUSTOM_MODEL_PRICES_MAX_KEYS) {
      throw new Error('Invalid custom model prices preference');
    }
    for (const [rawKey, rawRate] of entries) {
      const key = rawKey.trim();
      if (!key || key.length > CUSTOM_MODEL_KEY_MAX_LENGTH || FORBIDDEN_PRICE_KEYS.has(key)) {
        throw new Error('Invalid custom model prices preference');
      }
      if (!isPlainObject(rawRate)) {
        throw new Error('Invalid custom model prices preference');
      }
      for (const field of MODEL_PRICE_RATE_FIELDS) {
        if (!Object.hasOwn(rawRate, field) || !isValidPriceNumber(rawRate[field])) {
          throw new Error('Invalid custom model prices preference');
        }
      }
    }
  }
}

/**
 * Supported visual color style presets (`spectrum` = Google 4-color obsidian/alabaster,
 * `native` = host-synced monochrome/minimal).
 */
export type ThemeStyle = 'spectrum' | 'native';

export const DEFAULT_THEME_STYLE: ThemeStyle = 'spectrum';

/**
 * Resolve a visual theme style preset (`spectrum` | `native`), falling back to `spectrum`.
 */
export function resolveThemeStyle(
  value: unknown,
  fallback: ThemeStyle = DEFAULT_THEME_STYLE,
): ThemeStyle {
  return value === 'spectrum' || value === 'native' ? value : fallback;
}

/**
 * Validate `themeStyle` if present on a partial preference payload.
 */
export function validateThemeStyleInput(input: Record<string, unknown>): void {
  if (!Object.hasOwn(input, 'themeStyle')) return;
  if (input.themeStyle !== 'spectrum' && input.themeStyle !== 'native') {
    throw new Error('Invalid theme style preference');
  }
}

const PREFERENCE_VALIDATION_ERRORS = new Set<string>([
  'Invalid timeline preference',
  'Invalid font scale preference',
  'Invalid debug launch preference',
  'Invalid inline card preference',
  'Invalid header quota preference',
  'Invalid cost currency preference',
  'Invalid cost exchange rate preference',
  'Invalid custom model prices preference',
  'Invalid theme style preference',
]);

/**
 * Format a preference validation or persistence error into a safe public message.
 */
export function formatPreferenceError(
  error: unknown,
  fallback = 'Language preference could not be saved',
): string {
  const msg = error instanceof Error ? error.message : String(error ?? '');
  return PREFERENCE_VALIDATION_ERRORS.has(msg) ? msg : fallback;
}

export const PREFERENCE_KEYS = [
  'language',
  'languageGuideDismissed',
  'usageGuideDismissed',
  'modelTimelineEnabled',
  'debugLaunchEnabled',
  ...FONT_SCALE_KEYS,
  ...INLINE_CARD_KEYS,
  'inlineShowHeaderQuota',
  ...COST_PREFERENCE_KEYS,
  'themeStyle',
] as const;

export type PreferenceKey = (typeof PREFERENCE_KEYS)[number];

const PREFERENCE_KEY_SET = new Set<string>(PREFERENCE_KEYS);

export interface ValidatePreferencesUpdateOptions {
  /** When `true`, an empty `{}` object is permitted (used by bridge endpoints where `{}` denotes a read). */
  allowEmpty?: boolean;
}

/**
 * Validate a partial preferences update payload against all whitelisted keys and value constraints,
 * including `themeStyle`.
 */
export function validatePreferencesUpdateInput(
  value: unknown,
  options?: ValidatePreferencesUpdateOptions,
): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid preferences request');
  }
  const input = value as Record<string, unknown>;
  const keys = Object.keys(input);
  if ((!options?.allowEmpty && keys.length === 0) || keys.some((key) => !PREFERENCE_KEY_SET.has(key))) {
    throw new Error('Invalid preferences request');
  }
  if (Object.hasOwn(input, 'language') && input.language !== 'en' && input.language !== 'zh-CN') {
    throw new Error('Invalid language preference');
  }
  if (Object.hasOwn(input, 'languageGuideDismissed') && input.languageGuideDismissed !== true) {
    throw new Error('Invalid guide preference');
  }
  if (Object.hasOwn(input, 'usageGuideDismissed') && input.usageGuideDismissed !== true) {
    throw new Error('Invalid usage guide preference');
  }
  if (
    Object.hasOwn(input, 'modelTimelineEnabled') &&
    typeof input.modelTimelineEnabled !== 'boolean'
  ) {
    throw new Error('Invalid timeline preference');
  }
  if (
    Object.hasOwn(input, 'debugLaunchEnabled') &&
    typeof input.debugLaunchEnabled !== 'boolean'
  ) {
    throw new Error('Invalid debug launch preference');
  }
  validateFontScaleInput(input);
  validateInlineCardInput(input);
  validateHeaderQuotaInput(input);
  validateCostPreferencesInput(input);
  validateThemeStyleInput(input);
  return input;
}

/**
 * Persisted and runtime preferences state.
 */
export interface PreferencesState {
  language: LanguageCode | null;
  languageGuideDismissed: boolean;
  usageGuideDismissed: boolean;
  modelTimelineEnabled: boolean;
  debugLaunchEnabled: boolean;
  usageFontScale?: number;
  sidebarFontScale?: number;
  inlineFontScale?: number;
  inlineShowSpeed?: boolean;
  inlineShowCache?: boolean;
  inlineShowContext?: boolean;
  inlineShowHeaderQuota?: boolean;
  costCurrency?: CostCurrency;
  costExchangeRate?: number;
  customModelPrices?: Record<string, ModelPriceRate>;
  themeStyle?: ThemeStyle;
  revision: number;
}

/**
 * Validated partial update payload accepted by `PreferencesStore.set`.
 */
export interface PreferencesUpdateInput {
  language?: LanguageCode;
  languageGuideDismissed?: true;
  usageGuideDismissed?: true;
  modelTimelineEnabled?: boolean;
  debugLaunchEnabled?: boolean;
  usageFontScale?: number;
  sidebarFontScale?: number;
  inlineFontScale?: number;
  inlineShowSpeed?: boolean;
  inlineShowCache?: boolean;
  inlineShowContext?: boolean;
  inlineShowHeaderQuota?: boolean;
  costCurrency?: CostCurrency;
  costExchangeRate?: number;
  customModelPrices?: Record<string, ModelPriceRate>;
  themeStyle?: ThemeStyle;
}

/**
 * Error payload returned when preferences cannot be read or saved.
 */
export interface PreferencesErrorResult {
  error: string;
}

/**
 * Result returned by `PreferencesStore.snapshot()` and IPC preference handlers.
 */
export type PreferencesSnapshot = PreferencesState | PreferencesErrorResult;

/**
 * Schema-1 on-disk representation stored in `preferences.json`.
 */
export interface PreferencesDiskRecord extends PreferencesState {
  schema: 1;
}
