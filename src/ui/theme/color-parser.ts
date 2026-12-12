// Fast CSS color parsing + cached 1x1 canvas fallback shared by theme and usage-modal palette.
import type { RgbTuple } from '../../shared/color.ts';

const HEX3_RE = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i;
const HEX4_RE = /^#([0-9a-f])([0-9a-f])([0-9a-f])([0-9a-f])$/i;
const HEX6_RE = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i;
const HEX8_RE = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i;
const RGB_COMMA_RE =
  /^rgba?\(\s*([+-]?(?:\d+\.?\d*|\.\d+)%?)\s*,\s*([+-]?(?:\d+\.?\d*|\.\d+)%?)\s*,\s*([+-]?(?:\d+\.?\d*|\.\d+)%?)(?:\s*,\s*([+-]?(?:\d+\.?\d*|\.\d+)%?))?\s*\)$/i;
const RGB_SPACE_RE =
  /^rgba?\(\s*([+-]?(?:\d+\.?\d*|\.\d+)%?)\s+([+-]?(?:\d+\.?\d*|\.\d+)%?)\s+([+-]?(?:\d+\.?\d*|\.\d+)%?)(?:\s*\/\s*([+-]?(?:\d+\.?\d*|\.\d+)%?))?\s*\)$/i;

const MAX_RGB_CACHE = 256;

function parseAlphaByte(token: string | undefined): number {
  if (token === undefined) return 255;
  const isPct = token.endsWith('%');
  const raw = parseFloat(token);
  if (!Number.isFinite(raw)) return -1;
  const scaled = isPct ? (raw / 100) * 255 : raw * 255;
  return Math.max(0, Math.min(255, Math.round(scaled)));
}

function parseRgbChannel(token: string, isPercent: boolean): number {
  const raw = parseFloat(token);
  if (!Number.isFinite(raw)) return -1;
  const scaled = isPercent ? (raw / 100) * 255 : raw;
  return Math.max(0, Math.min(255, Math.round(scaled)));
}

export function parseFastColor(trimmed: string): RgbTuple | null | undefined {
  if (trimmed.toLowerCase() === 'transparent') return null;
  const c0 = trimmed.charCodeAt(0);
  if (c0 === 35 /* '#' */) {
    const len = trimmed.length;
    if (len === 7) {
      const m = HEX6_RE.exec(trimmed);
      return m ? [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)] : undefined;
    }
    if (len === 4) {
      const m = HEX3_RE.exec(trimmed);
      return m ? [parseInt(m[1], 16) * 17, parseInt(m[2], 16) * 17, parseInt(m[3], 16) * 17] : undefined;
    }
    if (len === 9) {
      const m = HEX8_RE.exec(trimmed);
      if (!m) return undefined;
      return parseInt(m[4], 16) < 250 ? null : [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)];
    }
    if (len === 5) {
      const m = HEX4_RE.exec(trimmed);
      if (!m) return undefined;
      return parseInt(m[4], 16) * 17 < 250
        ? null
        : [parseInt(m[1], 16) * 17, parseInt(m[2], 16) * 17, parseInt(m[3], 16) * 17];
    }
    return undefined;
  }
  if (c0 === 114 /* 'r' */ || c0 === 82 /* 'R' */) {
    const m = RGB_COMMA_RE.exec(trimmed) || RGB_SPACE_RE.exec(trimmed);
    if (!m) return undefined;
    const p1 = m[1].endsWith('%');
    const p2 = m[2].endsWith('%');
    const p3 = m[3].endsWith('%');
    if (p1 !== p2 || p2 !== p3) return undefined;
    const alpha = parseAlphaByte(m[4]);
    if (alpha < 0) return undefined;
    if (alpha < 250) return null;
    const r = parseRgbChannel(m[1], p1);
    const g = parseRgbChannel(m[2], p2);
    const b = parseRgbChannel(m[3], p3);
    if (r < 0 || g < 0 || b < 0) return undefined;
    return [r, g, b];
  }
  return undefined;
}

export function rgbKey(color: RgbTuple | null): string {
  return color ? `${color[0]},${color[1]},${color[2]}` : '';
}

export function createCssColorResolver(doc: Document): (color: string | undefined) => RgbTuple | null {
  const rgbCache = new Map<string, RgbTuple | null>();
  let canvasCtx: CanvasRenderingContext2D | null | undefined;

  const cacheRgb = (key: string, value: RgbTuple | null): RgbTuple | null => {
    if (rgbCache.size >= MAX_RGB_CACHE) rgbCache.clear();
    rgbCache.set(key, value);
    return value;
  };

  return (color: string | undefined): RgbTuple | null => {
    const trimmed = color?.trim();
    if (!trimmed) return null;
    if (rgbCache.has(trimmed)) return rgbCache.get(trimmed) ?? null;
    const fast = parseFastColor(trimmed);
    if (fast !== undefined) return cacheRgb(trimmed, fast);
    if (typeof CSS === 'undefined' || typeof CSS.supports !== 'function' || !CSS.supports('color', trimmed)) {
      return cacheRgb(trimmed, null);
    }
    if (canvasCtx === undefined) {
      try {
        const canvas = doc.createElement('canvas');
        canvas.width = canvas.height = 1;
        canvasCtx = canvas.getContext('2d', { willReadFrequently: true });
      } catch {
        canvasCtx = null;
      }
    }
    if (!canvasCtx) return null;
    canvasCtx.clearRect(0, 0, 1, 1);
    canvasCtx.fillStyle = 'transparent';
    canvasCtx.fillStyle = trimmed;
    canvasCtx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = canvasCtx.getImageData(0, 0, 1, 1).data;
    return cacheRgb(trimmed, a < 250 ? null : [r, g, b]);
  };
}
