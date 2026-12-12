// App-independent preferences: no renderer origin, account, or conversation data.
import { readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type {
  CostCurrency,
  LanguageCode,
  ModelPriceRate,
  PreferencesDiskRecord,
  PreferencesSnapshot,
  PreferencesState,
  PreferencesUpdateInput,
  ThemeStyle,
} from '../contracts/preferences.ts';
import {
  DEFAULT_COST_CURRENCY,
  DEFAULT_COST_EXCHANGE_RATE,
  DEFAULT_THEME_STYLE,
  FONT_SCALE_KEYS,
  INLINE_CARD_KEYS,
  PREFERENCE_KEYS,
  resolveCostCurrency,
  resolveCostExchangeRate,
  resolveCustomModelPrices,
  resolveFontScale,
  resolveHeaderQuotaVisible,
  resolveInlineCardVisibility,
  resolveThemeStyle,
  validateCostPreferencesInput,
  validateFontScaleInput,
  validateHeaderQuotaInput,
  validateInlineCardInput,
  validateThemeStyleInput,
} from '../contracts/preferences.ts';
import { atomicWriteJson, readJsonSafe } from '../shared/atomic-fs.ts';
import { isErrnoCode } from '../shared/runtime-utils.ts';
import { platformPaths } from './paths.ts';

export interface PreferencesStoreOptions {
  file?: string;
}

const PREFERENCE_KEY_SET = new Set<string>(PREFERENCE_KEYS);

/**
 * Validate a UI language code against the supported locale set (`en` | `zh-CN`).
 */
export function validateLanguage(value: unknown): LanguageCode {
  if (value !== 'en' && value !== 'zh-CN') {
    throw new Error('Invalid language preference');
  }
  return value;
}

interface PreferencesCacheEntry {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  ino: number;
  value: PreferencesState;
}

function cloneCustomModelPrices(
  prices: Record<string, ModelPriceRate> | undefined,
): Record<string, ModelPriceRate> {
  const out: Record<string, ModelPriceRate> = {};
  if (!prices) return out;
  for (const [key, rate] of Object.entries(prices)) {
    out[key] = { ...rate };
  }
  return out;
}

function clonePreferencesState(state: PreferencesState): PreferencesState {
  return {
    ...state,
    customModelPrices: cloneCustomModelPrices(state.customModelPrices),
  };
}

/**
 * Serialized, atomic, schema-versioned store for user UI preferences.
 */
export class PreferencesStore {
  file: string;
  private queue: Promise<void>;
  private cache: PreferencesCacheEntry | null;

  constructor({
    file = join(dirname(platformPaths().settings), 'preferences.json'),
  }: PreferencesStoreOptions = {}) {
    this.file = file;
    this.queue = Promise.resolve();
    this.cache = null;
  }

  /**
   * Read the current persisted preferences state, or defaults when missing.
   */
  async get(): Promise<PreferencesState> {
    await this.queue;
    try {
      const info = await stat(this.file);
      if (
        this.cache &&
        this.cache.mtimeMs === info.mtimeMs &&
        this.cache.ctimeMs === info.ctimeMs &&
        this.cache.size === info.size &&
        this.cache.ino === info.ino
      ) {
        return clonePreferencesState(this.cache.value);
      }
      const raw = (await readFile(this.file, 'utf8')).replace(/^\uFEFF/, '');
      const value = JSON.parse(raw) as Record<string, unknown> | null;
      if (!value || typeof value !== 'object' || Array.isArray(value) || value.schema !== 1) {
        throw new Error('Invalid preferences schema');
      }
      const parsed: PreferencesState = {
        language: value.language === null ? null : validateLanguage(value.language),
        languageGuideDismissed: value.languageGuideDismissed === true,
        usageGuideDismissed: value.usageGuideDismissed === true,
        modelTimelineEnabled: value.modelTimelineEnabled === true,
        debugLaunchEnabled: value.debugLaunchEnabled === true,
        usageFontScale: resolveFontScale(value.usageFontScale),
        sidebarFontScale: resolveFontScale(value.sidebarFontScale),
        inlineFontScale: resolveFontScale(value.inlineFontScale),
        ...resolveInlineCardVisibility(value),
        inlineShowHeaderQuota: resolveHeaderQuotaVisible(value.inlineShowHeaderQuota, true),
        costCurrency: resolveCostCurrency(value.costCurrency, DEFAULT_COST_CURRENCY),
        costExchangeRate: resolveCostExchangeRate(
          value.costExchangeRate,
          DEFAULT_COST_EXCHANGE_RATE,
        ),
        customModelPrices: resolveCustomModelPrices(value.customModelPrices),
        themeStyle: resolveThemeStyle(value.themeStyle, DEFAULT_THEME_STYLE),
        revision:
          typeof value.revision === 'number' &&
          Number.isSafeInteger(value.revision) &&
          value.revision >= 0
            ? value.revision
            : 0,
      };
      this.cache = {
        mtimeMs: info.mtimeMs,
        ctimeMs: info.ctimeMs,
        size: info.size,
        ino: info.ino,
        value: parsed,
      };
      return clonePreferencesState(parsed);
    } catch (error) {
      this.cache = null;
      if (isErrnoCode(error, 'ENOENT')) {
        return {
          language: null,
          languageGuideDismissed: false,
          usageGuideDismissed: false,
          modelTimelineEnabled: false,
          debugLaunchEnabled: false,
          usageFontScale: 1,
          sidebarFontScale: 1,
          inlineFontScale: 1,
          inlineShowSpeed: true,
          inlineShowCache: true,
          inlineShowContext: true,
          inlineShowHeaderQuota: true,
          costCurrency: DEFAULT_COST_CURRENCY,
          costExchangeRate: DEFAULT_COST_EXCHANGE_RATE,
          customModelPrices: {},
          themeStyle: DEFAULT_THEME_STYLE,
          revision: 0,
        };
      }
      throw new Error('Language preference could not be read');
    }
  }

  /**
   * Validate and atomically merge a partial preference update in FIFO queue order.
   */
  async set(input: PreferencesUpdateInput): Promise<PreferencesState> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new Error('Invalid preferences request');
    }
    const keys = Object.keys(input);
    if (keys.length === 0 || keys.some((key) => !PREFERENCE_KEY_SET.has(key))) {
      throw new Error('Invalid preferences request');
    }
    const hasLanguage = Object.hasOwn(input, 'language');
    if (hasLanguage) {
      validateLanguage(input.language);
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
    validateFontScaleInput(input as Record<string, unknown>);
    validateInlineCardInput(input as Record<string, unknown>);
    validateHeaderQuotaInput(input as Record<string, unknown>);
    validateCostPreferencesInput(input as Record<string, unknown>);
    validateThemeStyleInput(input as Record<string, unknown>);

    const operation = this.queue.then(async (): Promise<PreferencesState> => {
      const existing = await readJsonSafe<Record<string, unknown>>(this.file);
      const validRecord =
        existing && typeof existing === 'object' && !Array.isArray(existing) ? existing : null;
      const prior =
        validRecord &&
        typeof validRecord.revision === 'number' &&
        Number.isSafeInteger(validRecord.revision)
          ? validRecord.revision
          : 0;
      const previousLanguage: LanguageCode | null =
        validRecord && (validRecord.language === 'en' || validRecord.language === 'zh-CN')
          ? validRecord.language
          : null;
      const previous = {
        language: previousLanguage,
        languageGuideDismissed: validRecord?.languageGuideDismissed === true,
        usageGuideDismissed: validRecord?.usageGuideDismissed === true,
        modelTimelineEnabled: validRecord?.modelTimelineEnabled === true,
        debugLaunchEnabled: validRecord?.debugLaunchEnabled === true,
        usageFontScale: resolveFontScale(validRecord?.usageFontScale),
        sidebarFontScale: resolveFontScale(validRecord?.sidebarFontScale),
        inlineFontScale: resolveFontScale(validRecord?.inlineFontScale),
        ...resolveInlineCardVisibility(validRecord),
        inlineShowHeaderQuota: resolveHeaderQuotaVisible(validRecord?.inlineShowHeaderQuota, true),
        costCurrency: resolveCostCurrency(validRecord?.costCurrency, DEFAULT_COST_CURRENCY),
        costExchangeRate: resolveCostExchangeRate(
          validRecord?.costExchangeRate,
          DEFAULT_COST_EXCHANGE_RATE,
        ),
        customModelPrices: resolveCustomModelPrices(validRecord?.customModelPrices),
        themeStyle: resolveThemeStyle(validRecord?.themeStyle, DEFAULT_THEME_STYLE),
      };

      const language: LanguageCode | null = hasLanguage
        ? (input.language as LanguageCode)
        : previous.language;
      const languageGuideDismissed =
        previous.languageGuideDismissed || hasLanguage || input.languageGuideDismissed === true;
      const usageGuideDismissed =
        previous.usageGuideDismissed || input.usageGuideDismissed === true;
      const modelTimelineEnabled = Object.hasOwn(input, 'modelTimelineEnabled')
        ? (input.modelTimelineEnabled as boolean)
        : previous.modelTimelineEnabled;
      const debugLaunchEnabled = Object.hasOwn(input, 'debugLaunchEnabled')
        ? (input.debugLaunchEnabled as boolean)
        : previous.debugLaunchEnabled;
      const scales = Object.fromEntries(
        FONT_SCALE_KEYS.map((key) => [
          key,
          Object.hasOwn(input, key) ? resolveFontScale(input[key]) : previous[key],
        ]),
      ) as Record<(typeof FONT_SCALE_KEYS)[number], number>;
      const inlineCards = Object.fromEntries(
        INLINE_CARD_KEYS.map((key) => [
          key,
          Object.hasOwn(input, key) ? (input[key] as boolean) : previous[key],
        ]),
      ) as Record<(typeof INLINE_CARD_KEYS)[number], boolean>;
      const inlineShowHeaderQuota = Object.hasOwn(input, 'inlineShowHeaderQuota')
        ? (input.inlineShowHeaderQuota as boolean)
        : previous.inlineShowHeaderQuota;
      const costCurrency: CostCurrency = Object.hasOwn(input, 'costCurrency')
        ? resolveCostCurrency(input.costCurrency, DEFAULT_COST_CURRENCY)
        : previous.costCurrency;
      const costExchangeRate = Object.hasOwn(input, 'costExchangeRate')
        ? resolveCostExchangeRate(input.costExchangeRate, DEFAULT_COST_EXCHANGE_RATE)
        : previous.costExchangeRate;
      const customModelPrices = Object.hasOwn(input, 'customModelPrices')
        ? resolveCustomModelPrices(input.customModelPrices)
        : previous.customModelPrices;
      const themeStyle: ThemeStyle = Object.hasOwn(input, 'themeStyle')
        ? resolveThemeStyle(input.themeStyle, DEFAULT_THEME_STYLE)
        : previous.themeStyle;
      const revision = Math.max(Date.now(), prior + 1);

      const diskRecord: PreferencesDiskRecord = {
        schema: 1,
        language,
        languageGuideDismissed,
        usageGuideDismissed,
        modelTimelineEnabled,
        debugLaunchEnabled,
        ...scales,
        ...inlineCards,
        inlineShowHeaderQuota,
        costCurrency,
        costExchangeRate,
        customModelPrices,
        themeStyle,
        revision,
      };
      this.cache = null;
      await atomicWriteJson(this.file, diskRecord, { fsync: true, trailingNewline: true });

      const nextState: PreferencesState = {
        language,
        languageGuideDismissed,
        usageGuideDismissed,
        modelTimelineEnabled,
        debugLaunchEnabled,
        ...scales,
        ...inlineCards,
        inlineShowHeaderQuota,
        costCurrency,
        costExchangeRate,
        customModelPrices,
        themeStyle,
        revision,
      };
      try {
        const info = await stat(this.file);
        this.cache = {
          mtimeMs: info.mtimeMs,
          ctimeMs: info.ctimeMs,
          size: info.size,
          ino: info.ino,
          value: nextState,
        };
      } catch {
        this.cache = null;
      }
      return clonePreferencesState(nextState);
    });

    this.queue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  /**
   * Read current preferences without throwing, returning an error payload on failure.
   */
  async snapshot(): Promise<PreferencesSnapshot> {
    try {
      return await this.get();
    } catch {
      return { error: 'Language preference could not be read' };
    }
  }
}
