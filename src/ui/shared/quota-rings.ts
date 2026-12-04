import type { QuotaGroup, QuotaWindow, QuotaWindowAvailable } from '../../contracts/index.ts';
import { createEl, setAttr, setHidden, setStyle, setText } from '../../shared/dom.ts';
import { percent } from '../../shared/format.ts';
import { formatQuotaGroupLabel, SVG_NS } from './model-donut.ts';

export type QuotaBrandFamily = 'gemini' | 'claude' | 'fallback';

export interface QuotaFamilyMeta {
  kind: QuotaBrandFamily;
  letter: string;
  color: string;
  bgTint: string;
}

export interface QuotaRingsLanguage {
  readonly language: string;
  t(key: string, args?: Record<string, string | number>): string;
  countdown(at: string | number | null | undefined, now?: number, compact?: boolean): string;
}

interface RingNodeRef {
  wrap: HTMLElement;
  svg: SVGSVGElement;
  innerBg: SVGCircleElement;
  innerTrack: SVGCircleElement;
  innerHole: SVGCircleElement;
  innerArc: SVGCircleElement;
  outerArc: SVGCircleElement;
  brandSvg: SVGSVGElement | null;
  centerEl: HTMLElement;
  renderedKind: QuotaBrandFamily | null;
  renderedLetter: string | null;
  renderedHas5h: boolean | null;
}

interface PopoverRowRef {
  row: HTMLElement;
  labelEl: HTMLElement;
  numsEl: HTMLElement;
  fillEl: HTMLElement;
}

interface PopoverGroupRef {
  block: HTMLElement;
  iconSlotEl: HTMLElement;
  iconKind: QuotaBrandFamily | null;
  titleTextEl: HTMLElement;
  badgeEl: HTMLElement;
  weekRow: PopoverRowRef;
  fiveRow: PopoverRowRef;
}

export interface QuotaRingsControllerOptions {
  pill: HTMLButtonElement;
  popover: HTMLElement;
  language: QuotaRingsLanguage;
  doc?: Document;
  win?: Window;
  onBeforeOpen?: () => void;
}

export interface QuotaRingsController {
  render(groups: ReadonlyArray<QuotaGroup>, serverOffset?: number): void;
  updateCountdowns(params: {
    groups: ReadonlyArray<QuotaGroup>;
    serverOffset?: number;
    isLive: boolean;
    onExpiredRefresh: () => void;
    forceDom?: boolean;
  }): void;
  isOpen(): boolean;
  open(): void;
  close(): void;
  invalidate(): void;
  dispose(): void;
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

function clampRatio(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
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

function createSvgNode<K extends keyof SVGElementTagNameMap>(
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

function createRingNode(doc: Document, groupId: string): RingNodeRef {
  const wrap = createEl('span', { class: 'quota-ring-item', 'data-group-id': groupId }, doc);
  const svg = createSvgNode(doc, 'svg', {
    class: 'quota-ring-svg',
    viewBox: '0 0 28 28',
    'aria-hidden': 'true',
  });

  const innerBg = createSvgNode(doc, 'circle', { cx: 14, cy: 14, r: 6.9 });
  const innerTrack = createSvgNode(doc, 'circle', { cx: 14, cy: 14, r: 8.75, fill: 'none' });
  const innerHole = createSvgNode(doc, 'circle', { cx: 14, cy: 14, r: 8.75, fill: 'none', stroke: 'var(--pill-bg)' });
  const innerArc = createSvgNode(doc, 'circle', {
    class: 'quota-ring-arc',
    cx: 14,
    cy: 14,
    r: 8.75,
    fill: 'none',
    pathLength: 100,
    transform: 'rotate(-90 14 14)',
  });
  const outerArc = createSvgNode(doc, 'circle', {
    class: 'quota-ring-arc',
    cx: 14,
    cy: 14,
    r: 12.3,
    fill: 'none',
    'stroke-width': 1.35,
    pathLength: 100,
    transform: 'rotate(-90 14 14)',
  });

  svg.append(innerBg, innerTrack, innerHole, innerArc, outerArc);
  const centerEl = createEl('span', { class: 'quota-ring-icon', hidden: '' }, doc);
  wrap.append(svg, centerEl);
  return {
    wrap,
    svg,
    innerBg,
    innerTrack,
    innerHole,
    innerArc,
    outerArc,
    brandSvg: null,
    centerEl,
    renderedKind: null,
    renderedLetter: null,
    renderedHas5h: null,
  };
}

function ringBrandIconBox(kind: 'gemini' | 'claude', has5h: boolean): { xy: string; size: string } {
  // Coordinates in the parent ring's viewBox="0 0 28 28" so the icon always shares
  // the exact mathematical center (14, 14) and scales proportionally at every width/DPI.
  const size = kind === 'gemini' ? (has5h ? 12.6 : 14.4) : has5h ? 11.8 : 13.4;
  const xy = (28 - size) / 2;
  return { xy: xy.toFixed(2), size: size.toFixed(2) };
}

function syncRingNode(
  doc: Document,
  ref: RingNodeRef,
  family: QuotaFamilyMeta,
  weekAvail: QuotaWindowAvailable | null,
  fiveAvail: QuotaWindowAvailable | null,
): void {
  const has5h = Boolean(fiveAvail);
  const innerR = has5h ? 8.75 : 10.3;
  const innerOuterW = has5h ? 2.25 : 2.4;
  const innerHoleW = has5h ? 1.05 : 1.15;
  const wPct = weekAvail ? Math.max(0, Math.min(100, (weekAvail.remaining ?? 0) * 100)) : 0;
  const weeklyColor = weekAvail ? quotaToneColor(weekAvail.remaining) : 'var(--pulse-ring-track)';

  setAttr(ref.wrap, 'data-family', family.kind);
  ref.wrap.classList.toggle('is-weekly-only', !has5h);

  setAttr(ref.innerBg, 'r', (innerR - innerOuterW / 2 - 0.72).toFixed(2));
  setAttr(ref.innerBg, 'fill', family.bgTint);

  setAttr(ref.innerTrack, 'r', innerR);
  setAttr(ref.innerTrack, 'stroke', weeklyColor);
  setAttr(ref.innerTrack, 'stroke-opacity', weekAvail ? '0.75' : '0.45');
  setAttr(ref.innerTrack, 'stroke-width', innerOuterW);

  setAttr(ref.innerHole, 'r', innerR);
  setAttr(ref.innerHole, 'stroke-width', innerHoleW);

  if (wPct > 0) {
    setAttr(ref.innerArc, 'display', null);
    setAttr(ref.innerArc, 'r', innerR);
    setAttr(ref.innerArc, 'stroke', weeklyColor);
    setAttr(ref.innerArc, 'stroke-width', innerOuterW);
    setAttr(ref.innerArc, 'stroke-linecap', wPct < 99 ? 'round' : null);
    setAttr(ref.innerArc, 'stroke-dasharray', wPct < 99 ? `${wPct} ${100 - wPct}` : '100 0');
  } else {
    setAttr(ref.innerArc, 'display', 'none');
    setAttr(ref.innerArc, 'stroke-dasharray', '0 100');
  }

  if (fiveAvail) {
    const remaining5h = fiveAvail.remaining ?? 0;
    if (remaining5h > 0) {
      const fPct = Math.max(0, Math.min(100, remaining5h * 100));
      setAttr(ref.outerArc, 'display', null);
      setAttr(ref.outerArc, 'data-depleted', null);
      setAttr(ref.outerArc, 'stroke-opacity', null);
      setAttr(ref.outerArc, 'stroke', quotaToneColor(remaining5h));
      setAttr(ref.outerArc, 'stroke-linecap', fPct < 99 ? 'round' : null);
      setAttr(ref.outerArc, 'stroke-dasharray', fPct < 99 ? `${fPct} ${100 - fPct}` : '100 0');
    } else {
      setAttr(ref.outerArc, 'display', null);
      setAttr(ref.outerArc, 'data-depleted', 'true');
      setAttr(ref.outerArc, 'stroke', 'var(--pulse-quota-red)');
      setAttr(ref.outerArc, 'stroke-linecap', null);
      setAttr(ref.outerArc, 'stroke-dasharray', '4.5 3.83');
      setAttr(ref.outerArc, 'stroke-opacity', '0.92');
    }
  } else {
    setAttr(ref.outerArc, 'display', 'none');
    setAttr(ref.outerArc, 'data-depleted', null);
    setAttr(ref.outerArc, 'stroke-opacity', null);
    setAttr(ref.outerArc, 'stroke-dasharray', '0 100');
  }

  if (family.kind === 'gemini' || family.kind === 'claude') {
    if (ref.renderedKind !== family.kind || !ref.brandSvg) {
      ref.brandSvg?.remove();
      ref.brandSvg = createBrandIconSvg(family.kind, doc);
      ref.svg.append(ref.brandSvg);
      ref.centerEl.className = 'quota-ring-icon';
      setAttr(ref.centerEl, 'data-family', family.kind);
      setStyle(ref.centerEl, 'color', '');
      ref.centerEl.replaceChildren();
      setHidden(ref.centerEl, true);
      ref.renderedKind = family.kind;
      ref.renderedLetter = null;
      ref.renderedHas5h = null;
    }
    if (ref.renderedHas5h !== has5h && ref.brandSvg) {
      const box = ringBrandIconBox(family.kind, has5h);
      setAttr(ref.brandSvg, 'x', box.xy);
      setAttr(ref.brandSvg, 'y', box.xy);
      setAttr(ref.brandSvg, 'width', box.size);
      setAttr(ref.brandSvg, 'height', box.size);
      ref.renderedHas5h = has5h;
    }
  } else {
    if (ref.brandSvg) {
      ref.brandSvg.remove();
      ref.brandSvg = null;
    }
    if (ref.renderedKind !== 'fallback' || ref.renderedLetter !== family.letter) {
      ref.centerEl.className = 'quota-ring-icon quota-ring-letter';
      setAttr(ref.centerEl, 'data-family', 'fallback');
      ref.centerEl.replaceChildren();
      ref.centerEl.textContent = family.letter;
      setHidden(ref.centerEl, false);
      ref.renderedKind = 'fallback';
      ref.renderedLetter = family.letter;
      ref.renderedHas5h = null;
    }
    setStyle(ref.centerEl, 'color', family.color);
  }
}

function createPopoverRow(doc: Document): PopoverRowRef {
  const row = createEl('div', { class: 'quota-pop-row' }, doc);
  const meta = createEl('div', { class: 'quota-pop-meta' }, doc);
  const labelEl = createEl('span', {}, doc);
  const numsEl = createEl('span', { class: 'quota-pop-nums' }, doc);
  meta.append(labelEl, numsEl);
  const track = createEl('div', { class: 'quota-pop-track' }, doc);
  const fillEl = createEl('i', { class: 'quota-pop-fill' }, doc);
  track.appendChild(fillEl);
  row.append(meta, track);
  return { row, labelEl, numsEl, fillEl };
}

function createPopoverGroup(doc: Document, groupId: string): PopoverGroupRef {
  const block = createEl('div', { class: 'quota-pop-group', 'data-group-id': groupId }, doc);
  const title = createEl('div', { class: 'quota-pop-title' }, doc);
  const titleMain = createEl('span', { class: 'quota-pop-title-main' }, doc);
  const iconSlotEl = createEl('span', { class: 'quota-pop-brand-icon', 'aria-hidden': 'true' }, doc);
  const titleTextEl = createEl('span', {}, doc);
  titleMain.append(iconSlotEl, titleTextEl);
  const badgeEl = createEl('span', { class: 'quota-pop-badge' }, doc);
  title.append(titleMain, badgeEl);
  const weekRow = createPopoverRow(doc);
  const fiveRow = createPopoverRow(doc);
  block.append(title, weekRow.row, fiveRow.row);
  return { block, iconSlotEl, iconKind: null, titleTextEl, badgeEl, weekRow, fiveRow };
}

function syncPopoverRow(
  rowRef: PopoverRowRef,
  label: string,
  bucket: QuotaWindowAvailable | null,
  language: QuotaRingsLanguage,
  now: number,
): void {
  if (!bucket) {
    setHidden(rowRef.row, true);
    delete rowRef.numsEl.dataset.resetAt;
    return;
  }
  setHidden(rowRef.row, false);
  setText(rowRef.labelEl, label);
  const pctText = percent(bucket.remaining);
  const resetText = bucket.resetAt ? language.countdown(bucket.resetAt, now, true) : '';
  setText(rowRef.numsEl, resetText ? `${pctText} · ${resetText}` : pctText);
  if (rowRef.numsEl.dataset.pct !== pctText) rowRef.numsEl.dataset.pct = pctText;
  if (bucket.resetAt) {
    if (rowRef.numsEl.dataset.resetAt !== bucket.resetAt) rowRef.numsEl.dataset.resetAt = bucket.resetAt;
  } else {
    delete rowRef.numsEl.dataset.resetAt;
  }
  applyQuotaBarFill(rowRef.fillEl, bucket.remaining);
}

export function createQuotaRingsController(options: QuotaRingsControllerOptions): QuotaRingsController {
  const { pill, popover, language, onBeforeOpen } = options;
  const doc = options.doc ?? pill.ownerDocument;
  const win = options.win ?? doc.defaultView ?? window;

  const rings = new Map<string, RingNodeRef>();
  const popGroups = new Map<string, PopoverGroupRef>();
  let emptyPill: HTMLElement | null = null;
  let emptyPop: HTMLElement | null = null;
  let lastSig: string | null = null;
  let nextResetAtMs = Infinity;
  let resetTimesComputed = false;
  let lastExpiredRefresh = 0;

  let closeTimer: ReturnType<typeof setTimeout> | null = null;
  let resizeRaf: number | null = null;
  let pinned = false;
  let suppressFocusOpen = false;
  let disposed = false;

  const supportsAnchor = (): boolean =>
    typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('position-area', 'block-end');

  const positionFallback = (): void => {
    if (supportsAnchor()) return;
    const r = pill.getBoundingClientRect();
    const pw = popover.offsetWidth || 256;
    const vw = doc.documentElement.clientWidth || win.innerWidth;
    const left = Math.max(8, Math.min(vw - pw - 8, r.right - pw));
    popover.style.left = `${Math.round(left)}px`;
    popover.style.top = `${Math.round(r.bottom + 6)}px`;
  };

  const isOpen = (): boolean =>
    Boolean(popover.matches?.(':popover-open')) || pill.getAttribute('aria-expanded') === 'true';

  const open = (): void => {
    if (disposed) return;
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
    onBeforeOpen?.();
    if (!popover.matches?.(':popover-open')) {
      popover.style.display = '';
      try {
        popover.showPopover();
      } catch {
        popover.style.display = 'block';
      }
    }
    positionFallback();
    setAttr(pill, 'aria-expanded', 'true');
  };

  const close = (): void => {
    pinned = false;
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
    if (resizeRaf !== null) {
      cancelAnimationFrame(resizeRaf);
      resizeRaf = null;
    }
    if (typeof popover.hidePopover === 'function') {
      if (popover.matches?.(':popover-open')) {
        try {
          popover.hidePopover();
        } catch {
          popover.style.display = 'none';
        }
      }
    } else {
      popover.style.display = 'none';
    }
    setAttr(pill, 'aria-expanded', 'false');
  };

  const scheduleClose = (): void => {
    if (pinned || disposed) return;
    if (closeTimer) clearTimeout(closeTimer);
    closeTimer = setTimeout(close, 120);
  };

  const onPillFocus = (): void => {
    if (suppressFocusOpen) return;
    open();
  };
  const onPillClick = (event: MouseEvent): void => {
    event.stopPropagation();
    if (pinned && isOpen()) {
      close();
    } else {
      pinned = true;
      open();
    }
  };
  const onPopoverEnter = (): void => {
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
  };
  const onDocPointerDown = (event: PointerEvent): void => {
    if (!isOpen()) return;
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target];
    if (path.includes(popover) || path.includes(pill)) return;
    close();
  };
  const onDocKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape' && isOpen()) {
      const restoreFocus = popover.matches?.(':focus-within') === true;
      close();
      if (restoreFocus) {
        suppressFocusOpen = true;
        try {
          pill.focus();
        } finally {
          suppressFocusOpen = false;
        }
      }
    }
  };
  const onResize = (): void => {
    if (!isOpen() || resizeRaf !== null) return;
    resizeRaf = requestAnimationFrame(() => {
      resizeRaf = null;
      if (isOpen()) positionFallback();
    });
  };

  pill.addEventListener('pointerenter', open);
  pill.addEventListener('pointerleave', scheduleClose);
  pill.addEventListener('focus', onPillFocus);
  pill.addEventListener('blur', scheduleClose);
  pill.addEventListener('click', onPillClick);
  popover.addEventListener('pointerenter', onPopoverEnter);
  popover.addEventListener('pointerleave', scheduleClose);
  doc.addEventListener('pointerdown', onDocPointerDown, true);
  doc.addEventListener('keydown', onDocKeyDown, true);
  win.addEventListener('resize', onResize, { passive: true });

  const render = (groups: ReadonlyArray<QuotaGroup>, serverOffset = 0): void => {
    if (disposed) return;
    const t = language.t;
    const label = t('quotaRingsLabel');
    setAttr(pill, 'aria-label', label);
    setAttr(pill, 'title', label);
    setAttr(popover, 'aria-label', label);

    const usable = groups.filter(
      (g) => readAvailableQuotaWindow(g.windows?.weekly) || readAvailableQuotaWindow(g.windows?.['5h']),
    );

    const sig = `${language.language}|${usable
      .map((g) => {
        const w = readAvailableQuotaWindow(g.windows?.weekly);
        const f = readAvailableQuotaWindow(g.windows?.['5h']);
        const fTag = f ? ((f.remaining ?? 0) <= 0 ? '0:depleted' : String(f.remaining)) : '';
        return `${g.id}:${g.name}:${w?.remaining ?? ''}:${w?.resetAt ?? ''}:${fTag}:${f?.resetAt ?? ''}`;
      })
      .join('|')}`;
    if (sig === lastSig) return;
    lastSig = sig;

    let minReset = Infinity;
    for (const g of groups) {
      for (const windowName of ['5h', 'weekly'] as const) {
        const avail = readAvailableQuotaWindow(g.windows?.[windowName]);
        if (avail?.resetAt) {
          const parsed = Date.parse(avail.resetAt);
          if (Number.isFinite(parsed) && parsed < minReset) minReset = parsed;
        }
      }
    }
    nextResetAtMs = minReset;
    resetTimesComputed = true;

    if (usable.length === 0) {
      for (const ref of rings.values()) ref.wrap.remove();
      rings.clear();
      for (const ref of popGroups.values()) ref.block.remove();
      popGroups.clear();

      if (!emptyPill) {
        emptyPill = createEl('span', { class: 'quota-unavailable-text' }, doc);
      }
      setText(emptyPill, t('unavailableQuota'));
      for (const child of [...pill.children]) {
        if (child !== emptyPill) child.remove();
      }
      if (emptyPill.parentNode !== pill) pill.appendChild(emptyPill);

      if (!emptyPop) {
        emptyPop = createEl('div', { class: 'quota-pop-empty' }, doc);
      }
      setText(emptyPop, t('unavailableQuota'));
      for (const child of [...popover.children]) {
        if (child !== emptyPop) child.remove();
      }
      if (emptyPop.parentNode !== popover) popover.appendChild(emptyPop);
      return;
    }

    emptyPill?.remove();
    emptyPop?.remove();

    const desiredIds = new Set(usable.map((g) => g.id));
    for (const [id, ref] of rings) {
      if (!desiredIds.has(id)) {
        ref.wrap.remove();
        rings.delete(id);
      }
    }
    for (const [id, ref] of popGroups) {
      if (!desiredIds.has(id)) {
        ref.block.remove();
        popGroups.delete(id);
      }
    }
    for (const child of [...pill.children]) {
      const gid = (child as HTMLElement).dataset?.groupId;
      if (!gid || !rings.has(gid)) child.remove();
    }
    for (const child of [...popover.children]) {
      const gid = (child as HTMLElement).dataset?.groupId;
      if (!gid || !popGroups.has(gid)) child.remove();
    }

    const now = Date.now() + serverOffset;
    let pillCursor: Element | null = pill.firstElementChild;
    let popCursor: Element | null = popover.firstElementChild;

    for (const g of usable) {
      const weekAvail = readAvailableQuotaWindow(g.windows?.weekly);
      const fiveAvail = readAvailableQuotaWindow(g.windows?.['5h']);
      const has5h = Boolean(fiveAvail);
      const family = resolveQuotaFamily(g);

      let ringRef = rings.get(g.id);
      if (!ringRef) {
        ringRef = createRingNode(doc, g.id);
        rings.set(g.id, ringRef);
      }
      syncRingNode(doc, ringRef, family, weekAvail, fiveAvail);
      if (ringRef.wrap !== pillCursor) {
        pill.insertBefore(ringRef.wrap, pillCursor);
      } else {
        pillCursor = pillCursor.nextElementSibling;
      }

      let popRef = popGroups.get(g.id);
      if (!popRef) {
        popRef = createPopoverGroup(doc, g.id);
        popGroups.set(g.id, popRef);
      }
      if (popRef.iconKind !== family.kind) {
        if (family.kind === 'gemini' || family.kind === 'claude') {
          popRef.iconSlotEl.replaceChildren(createBrandIconSvg(family.kind, doc, 'quota-pop-brand-svg'));
          setHidden(popRef.iconSlotEl, false);
        } else {
          popRef.iconSlotEl.replaceChildren();
          setHidden(popRef.iconSlotEl, true);
        }
        popRef.iconKind = family.kind;
      }
      setText(popRef.titleTextEl, g.name || formatQuotaGroupLabel(g, g.name));
      setHidden(popRef.badgeEl, has5h);
      if (!has5h) setText(popRef.badgeEl, t('quotaNo5hTag'));
      syncPopoverRow(popRef.weekRow, t('week'), weekAvail, language, now);
      syncPopoverRow(popRef.fiveRow, t('five'), fiveAvail, language, now);
      if (popRef.block !== popCursor) {
        popover.insertBefore(popRef.block, popCursor);
      } else {
        popCursor = popCursor.nextElementSibling;
      }
    }
  };

  const updateCountdowns: QuotaRingsController['updateCountdowns'] = ({
    groups,
    serverOffset = 0,
    isLive,
    onExpiredRefresh,
    forceDom = false,
  }) => {
    if (disposed) return;
    const now = Date.now() + serverOffset;
    if (forceDom || (!doc.hidden && isOpen())) {
      if (popGroups.size > 0) {
        for (const groupRef of popGroups.values()) {
          for (const rowRef of [groupRef.weekRow, groupRef.fiveRow]) {
            if (rowRef.row.hidden) continue;
            const resetAt = rowRef.numsEl.dataset.resetAt;
            const pctText = rowRef.numsEl.dataset.pct || '—';
            if (resetAt) {
              setText(rowRef.numsEl, `${pctText} · ${language.countdown(resetAt, now, true)}`);
            }
          }
        }
      } else {
        for (const el of popover.querySelectorAll<HTMLElement>('.quota-pop-nums[data-reset-at]')) {
          const resetAt = el.dataset.resetAt;
          const pctText = el.dataset.pct || '—';
          if (resetAt) {
            setText(el, `${pctText} · ${language.countdown(resetAt, now, true)}`);
          }
        }
      }
    }

    if (!isLive || now - lastExpiredRefresh <= 30000) return;

    if (resetTimesComputed) {
      if (nextResetAtMs <= now) {
        lastExpiredRefresh = now;
        onExpiredRefresh();
      }
      return;
    }

    for (const group of groups) {
      for (const windowName of ['5h', 'weekly'] as const) {
        const avail = readAvailableQuotaWindow(group.windows?.[windowName]);
        if (avail?.resetAt && Date.parse(avail.resetAt) <= now) {
          lastExpiredRefresh = now;
          onExpiredRefresh();
          return;
        }
      }
    }
  };

  return {
    render,
    updateCountdowns,
    isOpen,
    open,
    close,
    invalidate() {
      lastSig = null;
    },
    dispose() {
      if (disposed) return;
      close();
      disposed = true;
      pill.removeEventListener('pointerenter', open);
      pill.removeEventListener('pointerleave', scheduleClose);
      pill.removeEventListener('focus', onPillFocus);
      pill.removeEventListener('blur', scheduleClose);
      pill.removeEventListener('click', onPillClick);
      popover.removeEventListener('pointerenter', onPopoverEnter);
      popover.removeEventListener('pointerleave', scheduleClose);
      doc.removeEventListener('pointerdown', onDocPointerDown, true);
      doc.removeEventListener('keydown', onDocKeyDown, true);
      win.removeEventListener('resize', onResize);
      rings.clear();
      popGroups.clear();
      emptyPill = null;
      emptyPop = null;
      lastSig = null;
    },
  };
}
