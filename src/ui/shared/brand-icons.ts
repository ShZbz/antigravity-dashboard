// Quota brand icons, family metadata, and quota tone/window helpers.
import type { QuotaGroup, QuotaWindow, QuotaWindowAvailable } from '../../contracts/index.ts';
import { setStyle } from '../../shared/dom.ts';
import { clampRatio } from './interactive-donut.ts';
import { SVG_NS } from './model-donut.ts';

export type QuotaBrandFamily = 'gemini' | 'claude' | 'fallback';

export interface QuotaFamilyMeta {
  kind: QuotaBrandFamily;
  letter: string;
  color: string;
  bgTint: string;
}

const GEMINI_STAR_PATH =
  'M12 1C12 7.075 16.925 12 23 12C16.925 12 12 16.925 12 23C12 16.925 7.075 12 1 12C7.075 12 12 7.075 12 1Z';

const CLAUDE_STARBURST_PATH =
  'M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z';

let svgUidSeq = 0;

function nextSvgUid(): number {
  svgUidSeq += 1;
  return svgUidSeq;
}

export function quotaToneColor(remaining: number | null | undefined): string {
  return typeof remaining === 'number' && remaining < 0.05
    ? 'var(--pulse-quota-red)'
    : typeof remaining === 'number' && remaining < 0.25
      ? 'var(--pulse-quota-yellow)'
      : typeof remaining === 'number'
        ? 'var(--pulse-quota-green)'
        : 'var(--pulse-muted)';
}

export function applyQuotaBarFill(fill: HTMLElement | null, remaining: number | null | undefined): void {
  setStyle(fill, '--fill-scale', String(clampRatio(remaining)));
  setStyle(fill, 'background', quotaToneColor(remaining));
}

export function readAvailableQuotaWindow(bucket: QuotaWindow | undefined): QuotaWindowAvailable | null {
  if (!bucket?.available) return null;
  const avail = bucket as QuotaWindowAvailable;
  if (avail.disabled || typeof avail.remaining !== 'number' || !Number.isFinite(avail.remaining)) {
    return null;
  }
  return avail;
}

export function resolveQuotaFamily(group: QuotaGroup): QuotaFamilyMeta {
  const hint = `${group.name || ''} ${group.id || ''}`;
  if (/claude|gpt|3p/i.test(hint)) {
    return {
      kind: 'claude',
      letter: 'C',
      color: 'var(--pulse-claude, #d97757)',
      bgTint: 'color-mix(in srgb, #d97757 12%, transparent)',
    };
  }
  if (/gemini/i.test(hint)) {
    return {
      kind: 'gemini',
      letter: 'G',
      color: 'var(--pulse-gemini, #4285f4)',
      bgTint: 'color-mix(in srgb, var(--pulse-foreground) 7%, transparent)',
    };
  }
  const ch = (group.name || group.id || '?').trim().charAt(0).toUpperCase();
  return {
    kind: 'fallback',
    letter: ch || '?',
    color: 'var(--pulse-accent)',
    bgTint: 'color-mix(in srgb, var(--pulse-accent) 10%, transparent)',
  };
}

export function createSvgNode<K extends keyof SVGElementTagNameMap>(
  doc: Document,
  tag: K,
  attrs: Record<string, string | number>,
): SVGElementTagNameMap[K] {
  const node = doc.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, String(v));
  }
  return node;
}

/**
 * Creates a crisp, self-contained inline vector brand icon for Gemini (4-color star) or Claude (coral starburst).
 */
export function createBrandIconSvg(
  kind: 'gemini' | 'claude',
  doc: Document = document,
  className = 'quota-ring-icon-svg',
): SVGSVGElement {
  const svg = createSvgNode(doc, 'svg', {
    class: className,
    viewBox: '0 0 24 24',
    'aria-hidden': 'true',
    'data-family': kind,
  });

  if (kind === 'claude') {
    svg.append(createSvgNode(doc, 'path', { d: CLAUDE_STARBURST_PATH, fill: '#D97757' }));
    return svg;
  }

  const uid = nextSvgUid();
  const clipId = `ag-gem-clip-${uid}`;
  const defs = createSvgNode(doc, 'defs', {});
  const clip = createSvgNode(doc, 'clipPath', { id: clipId });
  clip.append(createSvgNode(doc, 'path', { d: GEMINI_STAR_PATH }));
  defs.append(clip);

  const glows: ReadonlyArray<readonly [string, string, number, number, number, string]> = [
    [`ag-gem-r-${uid}`, '#EA4335', 12, 2.8, 12.2, '42%'],
    [`ag-gem-y-${uid}`, '#FBBC04', 2.8, 12, 12.2, '42%'],
    [`ag-gem-g-${uid}`, '#34A853', 12, 21.2, 12.2, '44%'],
    [`ag-gem-b-${uid}`, '#4285F4', 21.2, 12, 11.4, '48%'],
  ];

  const group = createSvgNode(doc, 'g', { 'clip-path': `url(#${clipId})` });
  group.append(createSvgNode(doc, 'rect', { x: 0, y: 0, width: 24, height: 24, fill: '#4285F4' }));

  for (const [gradId, color, cx, cy, r, midStop] of glows) {
    const grad = createSvgNode(doc, 'radialGradient', {
      id: gradId,
      cx,
      cy,
      r,
      gradientUnits: 'userSpaceOnUse',
    });
    grad.append(
      createSvgNode(doc, 'stop', { offset: '0%', 'stop-color': color, 'stop-opacity': '1' }),
      createSvgNode(doc, 'stop', { offset: midStop, 'stop-color': color, 'stop-opacity': '0.95' }),
      createSvgNode(doc, 'stop', { offset: '100%', 'stop-color': color, 'stop-opacity': '0' }),
    );
    defs.append(grad);
    group.append(createSvgNode(doc, 'rect', { x: 0, y: 0, width: 24, height: 24, fill: `url(#${gradId})` }));
  }

  svg.append(defs, group);
  return svg;
}
