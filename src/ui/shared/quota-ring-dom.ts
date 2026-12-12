// DOM builders and incremental sync helpers for dual-ring quota gauges and popover rows.
import type { QuotaWindowAvailable } from '../../contracts/index.ts';
import { createEl, setAttr, setHidden, setStyle, setText } from '../../shared/dom.ts';
import { percent } from '../../shared/format.ts';
import {
  applyQuotaBarFill,
  createBrandIconSvg,
  createSvgNode,
  quotaToneColor,
  type QuotaBrandFamily,
  type QuotaFamilyMeta,
} from './brand-icons.ts';

export interface QuotaRingsLanguage {
  readonly language: string;
  t(key: string, args?: Record<string, string | number>): string;
  countdown(at: string | number | null | undefined, now?: number, compact?: boolean): string;
}

export interface RingNodeRef {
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

export interface PopoverRowRef {
  row: HTMLElement;
  labelEl: HTMLElement;
  numsEl: HTMLElement;
  fillEl: HTMLElement;
}

export interface PopoverGroupRef {
  block: HTMLElement;
  iconSlotEl: HTMLElement;
  iconKind: QuotaBrandFamily | null;
  titleTextEl: HTMLElement;
  badgeEl: HTMLElement;
  weekRow: PopoverRowRef;
  fiveRow: PopoverRowRef;
}

export function createRingNode(doc: Document, groupId: string): RingNodeRef {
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
  const size = kind === 'gemini' ? (has5h ? 12.6 : 14.4) : has5h ? 11.8 : 13.4;
  const xy = (28 - size) / 2;
  return { xy: xy.toFixed(2), size: size.toFixed(2) };
}

export function syncRingNode(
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

export function createPopoverGroup(doc: Document, groupId: string): PopoverGroupRef {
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

export function syncPopoverRow(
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
