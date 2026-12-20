import type { LanguageCode, ModelPriceRate, ThemeStyle, UsageSummarySnapshot } from '../../contracts/index.ts';
import { sortUsageUserKeys } from '../../shared/account-order.ts';
import {
  buildAccentColor,
  contrastRatio,
  luminance,
  rgbToHsl,
  type RgbTuple,
} from '../../shared/color.ts';
import { calculateBucketCost } from '../../shared/pricing.ts';
import { buildUsageAccountIndexMap, formatAccountPlaceholder } from '../shared/privacy.ts';
import { createCssColorResolver } from '../theme/color-parser.ts';
import type { ModelViewMode } from './types.ts';

const SPECTRUM_MODEL_COLORS_DARK = [
  '#84acfa', // Cool Blue
  '#a394fa', // Indigo Lavender
  '#67c2d9', // Cool Cyan
  '#6b9ab8', // Steel Blue
  '#8394ad', // Slate
  '#7b8ff5', // Periwinkle
  '#6bc4b4', // Soft Teal
  '#a795d8', // Muted Violet
] as const;

const SPECTRUM_MODEL_COLORS_LIGHT = [
  '#2b66e8', // Deep Cool Blue
  '#6854e8', // Indigo
  '#15849e', // Deep Cyan
  '#3e688f', // Steel Blue
  '#52647a', // Slate
  '#4f5fd6', // Periwinkle
  '#168378', // Deep Teal
  '#7557bf', // Muted Violet
] as const;

const NATIVE_PROJECT_COLORS_DARK = [
  '#85a8ff',
  '#7496d8',
  '#648db5',
  '#8798bd',
  '#5e96a8',
  '#7b87b3',
  '#6e8fa6',
  '#92a5c8',
] as const;

const NATIVE_PROJECT_COLORS_LIGHT = [
  '#315fc4',
  '#466fa8',
  '#2f6d8c',
  '#52678a',
  '#2d787d',
  '#4f5f99',
  '#496e87',
  '#5f7291',
] as const;

const MODEL_TOKEN_CASE: Record<string, string> = {
  claude: 'Claude',
  opus: 'Opus',
  sonnet: 'Sonnet',
  haiku: 'Haiku',
  gemini: 'Gemini',
  flash: 'Flash',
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

const PAREN_SUFFIX_RE =
  /\s*\((?:orchestrator|xhigh|extra(?:\s+high)?|high|medium|low|minimal|thinking|tiered|trial|preview(?:\b[^)]*)?|exp(?:erimental)?(?:\b[^)]*)?|fast|lite|quality|\d{4}-\d{2}-\d{2})\)\s*$/i;
const BARE_SUFFIX_RE =
  /(?:[\s-]+(?:xhigh|extra|high|medium|low|minimal|thinking|tiered|trial|preview(?:[\s-]+[a-z0-9]{1,10})*|exp(?:erimental)?(?:[\s-]+[a-z0-9]{1,10})*|latest|n|\d{4}-\d{2}-\d{2}|\d{8}))$/i;
const GEMINI_ELEMENT_HOST_SUFFIX_RE =
  /^(gemini(?:[\s-]+4)?[\s-]+(?:carbon|argon|neon|helium|hydrogen))-(?:s|c)$/i;

const baseModelCache = new Map<string, string>();

export function formatModelName(model: string): string {
  return model
    .replace(/-n$/, '')
    .replace(/^gemini-/i, 'Gemini ')
    .replace(/^claude-/i, 'Claude ')
    .replace(/^gpt-/i, 'GPT ')
    .replace(/-/g, ' ');
}

export function baseModelName(rawModel: string | null | undefined): string {
  const raw = String(rawModel || '').trim();
  if (!raw) return '';
  const cached = baseModelCache.get(raw);
  if (cached !== undefined) return cached;
  let current = raw;
  for (let i = 0; i < 8; i++) {
    const next = current
      .replace(PAREN_SUFFIX_RE, '')
      .replace(BARE_SUFFIX_RE, '')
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
  current = current.replace(/^Gemini 4 (Carbon|Argon|Neon|Helium|Hydrogen)$/, 'Gemini $1');
  const out = current || raw;
  if (baseModelCache.size > 2000) baseModelCache.clear();
  baseModelCache.set(raw, out);
  return out;
}

export function effectiveModelKey(rawModel: string, modelViewMode: ModelViewMode): string {
  return modelViewMode === 'simple' ? baseModelName(rawModel) : rawModel;
}

export function modelLabel(key: string, modelViewMode: ModelViewMode): string {
  return modelViewMode === 'simple' ? key : formatModelName(key);
}

export function variantLabel(rawModel: string, groupKey: string): string {
  const formatted = formatModelName(rawModel);
  return formatted.toLowerCase() === groupKey.toLowerCase() && formatted !== rawModel
    ? `${formatted} (${rawModel})`
    : formatted;
}

export class UsagePalette {
  private readonly targetEl: () => Element;
  private paletteKey = '';
  private activeStyle: ThemeStyle = 'spectrum';
  private activeDark = true;
  private readonly modelColors = new Map<string, string>();
  private readonly groupColors = new Map<string, string>();
  private readonly userColors = new Map<string, string>();
  private readonly parseRgb: (color: string | undefined) => RgbTuple | null;

  constructor(targetEl: () => Element) {
    this.targetEl = targetEl;
    this.parseRgb = createCssColorResolver(document);
  }

  private resolveThemeStyle(host: Element | null | undefined, explicit?: ThemeStyle): ThemeStyle {
    if (explicit === 'spectrum' || explicit === 'native') return explicit;
    const targetStyle = (this.targetEl() as HTMLElement | null)?.dataset?.pulseStyle;
    if (targetStyle === 'spectrum' || targetStyle === 'native') return targetStyle;
    const hostStyle = (host as HTMLElement | null | undefined)?.dataset?.pulseStyle;
    if (hostStyle === 'spectrum' || hostStyle === 'native') return hostStyle;
    return 'native';
  }

  themeSignature(host: Element | null | undefined, themeStyle?: ThemeStyle): string {
    const style = getComputedStyle(host || this.targetEl());
    const resolvedStyle = this.resolveThemeStyle(host, themeStyle);
    const resolvedTheme =
      (this.targetEl() as HTMLElement | null)?.dataset?.pulseTheme ||
      (host as HTMLElement | null | undefined)?.dataset?.pulseTheme ||
      '';
    return [
      resolvedStyle,
      resolvedTheme,
      style.getPropertyValue('--pulse-accent'),
      style.getPropertyValue('--pulse-background'),
    ].join('|');
  }

  private resolveRgb(cssColor: string): RgbTuple {
    return this.parseRgb(cssColor) ?? [133, 168, 255];
  }

  sync(
    value: UsageSummarySnapshot | null,
    modelViewMode: ModelViewMode,
    host: Element | null | undefined,
    themeStyle?: ThemeStyle,
    customModelPrices?: Record<string, ModelPriceRate> | null,
  ): void {
    const rawTotals = new Map<
      string,
      { uncached: number; cacheRead: number; cacheWrite: number; output: number; total: number }
    >();
    const groupTotals = new Map<string, number>();
    const groupCosts = new Map<string, number>();
    for (const m of value?.models || []) {
      if (!rawTotals.has(m)) {
        rawTotals.set(m, { uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 });
      }
      const grp = baseModelName(m);
      if (!groupTotals.has(grp)) groupTotals.set(grp, 0);
      if (!groupCosts.has(grp)) groupCosts.set(grp, 0);
    }
    for (const day of value?.days || []) {
      for (const [model, counts] of Object.entries(day?.models || {})) {
        let bucket = rawTotals.get(model);
        if (!bucket) {
          bucket = { uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 };
          rawTotals.set(model, bucket);
        }
        bucket.uncached += counts?.uncached || 0;
        bucket.cacheRead += counts?.cacheRead || 0;
        bucket.cacheWrite += counts?.cacheWrite || 0;
        bucket.output += counts?.output || 0;
        bucket.total += counts?.total || 0;
        const grp = baseModelName(model);
        groupTotals.set(grp, (groupTotals.get(grp) || 0) + (counts?.total || 0));
      }
    }
    const rawCosts = new Map<string, number>();
    for (const [model, bucket] of rawTotals.entries()) {
      const { costUsd } = calculateBucketCost(model, bucket, customModelPrices);
      rawCosts.set(model, costUsd);
      const grp = baseModelName(model);
      groupCosts.set(grp, (groupCosts.get(grp) || 0) + costUsd);
    }
    const resolvedStyle = this.resolveThemeStyle(host, themeStyle);
    const models =
      resolvedStyle === 'spectrum'
        ? [...rawTotals.keys()].sort(
            (a, b) =>
              (rawCosts.get(b) || 0) - (rawCosts.get(a) || 0) ||
              (rawTotals.get(b)?.total || 0) - (rawTotals.get(a)?.total || 0) ||
              a.localeCompare(b),
          )
        : [...rawTotals.keys()].sort();
    const groupModels =
      resolvedStyle === 'spectrum'
        ? [...groupTotals.keys()].sort(
            (a, b) =>
              (groupCosts.get(b) || 0) - (groupCosts.get(a) || 0) ||
              (groupTotals.get(b) || 0) - (groupTotals.get(a) || 0) ||
              a.localeCompare(b),
          )
        : [...groupTotals.keys()].sort();
    const users = sortUsageUserKeys(value?.users || [], value);
    const key = [
      this.themeSignature(host, resolvedStyle),
      modelViewMode,
      models.join('|'),
      groupModels.join('|'),
      users.join('|'),
    ].join('|');
    if (key === this.paletteKey) return;
    this.paletteKey = key;
    this.activeStyle = resolvedStyle;
    this.modelColors.clear();
    this.groupColors.clear();
    this.userColors.clear();

    const targetNode = this.targetEl() as HTMLElement | null;
    const styleEl = resolvedStyle === 'spectrum' && targetNode ? targetNode : host || this.targetEl();
    const style = getComputedStyle(styleEl);
    const background = this.resolveRgb(style.getPropertyValue('--pulse-background').trim() || '#1c1d1f');
    const dark = luminance(background) < 0.35;
    this.activeDark = dark;

    if (resolvedStyle === 'spectrum') {
      const paletteSet = dark ? SPECTRUM_MODEL_COLORS_DARK : SPECTRUM_MODEL_COLORS_LIGHT;
      groupModels.forEach((group, i) => {
        this.groupColors.set(group, paletteSet[i % paletteSet.length]);
      });
      models.forEach((model, i) => {
        const grp = baseModelName(model);
        const grpIdx = groupModels.indexOf(grp);
        // Keep variants visually coherent when distinct, or rank-ordered in detailed mode
        this.modelColors.set(model, paletteSet[(grpIdx >= 0 && models.length <= paletteSet.length ? i : i) % paletteSet.length]);
      });
      users
        .filter((u) => u !== 'legacy')
        .forEach((u, i) => {
          this.userColors.set(u, paletteSet[i % paletteSet.length]);
        });
      this.userColors.set('legacy', 'var(--pulse-muted)');
      return;
    }

    const base = this.resolveRgb(style.getPropertyValue('--pulse-accent').trim() || '#85a8ff');
    const [hue, rawSat] = rgbToHsl(base);
    const offsets = [0, -18, 18, -36, 36, -9, 9, -27, 27];
    const tones = dark ? [0.64, 0.52, 0.73, 0.59, 0.68] : [0.43, 0.33, 0.51, 0.38, 0.47];
    const towardLight = contrastRatio([255, 255, 255], background) > contrastRatio([0, 0, 0], background);
    const sat = rawSat < 0.08 ? 0.07 : Math.max(0.28, Math.min(0.55, rawSat * 0.72));

    models.forEach((model, i) => {
      this.modelColors.set(
        model,
        buildAccentColor((hue + offsets[i % offsets.length] + 360) % 360, sat, tones[i % tones.length], background, towardLight),
      );
    });
    groupModels.forEach((group, i) => {
      this.groupColors.set(
        group,
        buildAccentColor((hue + offsets[i % offsets.length] + 360) % 360, sat, tones[i % tones.length], background, towardLight),
      );
    });
    users
      .filter((u) => u !== 'legacy')
      .forEach((u, i) => {
        this.userColors.set(
          u,
          buildAccentColor((hue + offsets[i % offsets.length] + 180) % 360, sat, tones[i % tones.length], background, towardLight),
        );
      });
    this.userColors.set('legacy', 'var(--pulse-muted)');
  }

  modelColor(model: string, modelViewMode: ModelViewMode): string {
    return (
      (modelViewMode === 'simple'
        ? this.groupColors.get(model) || this.modelColors.get(model)
        : this.modelColors.get(model) || this.groupColors.get(model)) || 'var(--pulse-accent)'
    );
  }

  userColor(userKey: string): string {
    return this.userColors.get(userKey) || (userKey === 'legacy' ? 'var(--pulse-muted)' : 'var(--pulse-accent)');
  }

  projectColor(projectKey: string): string {
    if (projectKey === 'conversations') return this.activeDark ? '#7a8ba3' : '#58697f';
    if (projectKey === 'cli') {
      return this.activeStyle === 'spectrum'
        ? this.activeDark
          ? '#67c2d9'
          : '#15849e'
        : this.activeDark
          ? '#648db5'
          : '#2f6d8c';
    }
    if (projectKey.startsWith('remote:')) {
      return this.activeStyle === 'spectrum'
        ? this.activeDark
          ? '#a394fa'
          : '#6854e8'
        : this.activeDark
          ? '#7b87b3'
          : '#4f5f99';
    }
    const colors =
      this.activeStyle === 'spectrum'
        ? this.activeDark
          ? SPECTRUM_MODEL_COLORS_DARK
          : SPECTRUM_MODEL_COLORS_LIGHT
        : this.activeDark
          ? NATIVE_PROJECT_COLORS_DARK
          : NATIVE_PROJECT_COLORS_LIGHT;
    let h = 2166136261;
    for (let i = 0; i < projectKey.length; i++) {
      h ^= projectKey.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return colors[(h >>> 0) % colors.length];
  }

  userDisplayName(
    userKey: string,
    value: UsageSummarySnapshot | null,
    w: (cn: string, en: string) => string,
    hideAccountInfo = false,
  ): string {
    if (userKey === 'legacy') return w('早期历史未区分用量', 'Legacy unassigned');
    if (hideAccountInfo) {
      const lang: LanguageCode = w('zh-CN', 'en') === 'zh-CN' ? 'zh-CN' : 'en';
      const indexMap = buildUsageAccountIndexMap(value);
      return formatAccountPlaceholder(indexMap.get(userKey), lang);
    }
    return value?.userMeta?.[userKey]?.email || value?.userMeta?.[userKey]?.name || userKey;
  }
}
