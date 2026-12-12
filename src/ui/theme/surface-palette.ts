// Derived surface palette and font sanitization helpers for AgPulseTheme.
import {
  contrastRatio as contrast,
  luminance,
  mixRgb,
  readableColor,
  rgbToCss,
  type RgbTuple,
} from '../../shared/color.ts';
import { PALETTES, type PaletteKey, type ThemeMode } from './palettes.ts';

export function sanitizeFontFamily(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 260) return null;
  if (/[;{}<>]|url\s*\(|expression\s*\(/i.test(trimmed)) return null;
  if (/^(?:"?times new roman"?|serif|inherit|initial|unset)$/i.test(trimmed)) return null;
  return trimmed;
}

export function deriveSurfacePalette(params: {
  theme: ThemeMode;
  bg: RgbTuple | null;
  cardSeed: RgbTuple | null;
  foregroundSeed: RgbTuple | null;
  primary: RgbTuple | null;
  rgb: (color: string | undefined) => RgbTuple | null;
}): Partial<Record<PaletteKey, string>> {
  const { theme, bg, cardSeed, foregroundSeed, primary, rgb } = params;
  let values: Partial<Record<PaletteKey, string>> = {};

  if (bg) {
    const dark = luminance(bg) < 0.35;
    const end: RgbTuple = dark ? [255, 255, 255] : [0, 0, 0];
    let card = cardSeed || mixRgb(bg, end, dark ? 0.035 : 0.015);
    const commonContrast = (candidate: RgbTuple) =>
      Math.max(
        ...([
          [255, 255, 255],
          [0, 0, 0],
        ] as const).map((fg) => Math.min(contrast(fg, bg), contrast(fg, candidate))),
      );
    if (commonContrast(card) < 4.5) card = mixRgb(bg, end, dark ? 0.035 : 0.015);
    const hover = mixRgb(card, end, 0.055);
    const control = mixRgb(card, end, 0.065);
    const selected = mixRgb(card, end, 0.11);
    const surfaces: RgbTuple[] = [bg, card, hover, control, selected];
    const foreground = foregroundSeed || rgb(PALETTES[dark ? 'dark' : 'light'].foreground);
    const text = foreground ? rgb(readableColor(foreground, surfaces)) : null;
    const resolvedText: RgbTuple = text ?? (dark ? [255, 255, 255] : [0, 0, 0]);
    const derived: Record<string, RgbTuple> = {
      page: bg,
      background: bg,
      card,
      'card-end': card,
      menu: card,
      hover,
      control,
      selected,
      foreground: resolvedText,
      chip: mixRgb(card, resolvedText, 0.78),
      muted: mixRgb(card, resolvedText, 0.72),
      subtle: mixRgb(card, resolvedText, 0.68),
      label: mixRgb(card, resolvedText, 0.8),
      'hover-text': resolvedText,
      'control-text': mixRgb(card, resolvedText, 0.85),
      border: mixRgb(card, resolvedText, dark ? 0.16 : 0.18),
      separator: mixRgb(card, resolvedText, dark ? 0.09 : 0.11),
      track: mixRgb(card, resolvedText, 0.13),
      'ring-track': mixRgb(card, resolvedText, 0.22),
      dot: mixRgb(card, resolvedText, 0.58),
    };
    for (const key of ['chip', 'muted', 'subtle', 'label', 'control-text']) {
      const readable = rgb(readableColor(derived[key], surfaces));
      if (readable) derived[key] = readable;
    }
    values = Object.fromEntries(
      Object.entries(derived).map(([key, value]) => [key, rgbToCss(value)]),
    ) as Partial<Record<PaletteKey, string>>;
  }

  const surfaces = [
    values.card || PALETTES[theme].card,
    values.background || PALETTES[theme].background,
    values.control || PALETTES[theme].control,
  ]
    .map(rgb)
    .filter((item): item is RgbTuple => item !== null);

  if (primary) {
    values.accent = rgbToCss(primary);
    values.ring = rgbToCss(primary);
  }
  if (primary || values.card) {
    const seed = primary || rgb(PALETTES[theme].emphasis);
    if (seed) values.emphasis = readableColor(seed, surfaces);
  }
  if (values.card) {
    for (const key of ['success', 'warning', 'danger'] as const) {
      const seed = rgb(PALETTES[theme][key]);
      if (seed) values[key] = readableColor(seed, surfaces);
    }
  }
  return values;
}
