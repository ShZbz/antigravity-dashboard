// Shared interactive SVG donut focus/pin/hover/keyboard helpers.
import { setAttr } from '../../shared/dom.ts';

export function clampRatio(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}

export interface DonutFocusState {
  activeSeg: SVGElement | null;
  activeRow: HTMLElement | null;
  pressedRow: HTMLElement | null;
}

/**
 * Applies O(1) incremental focus/pin DOM updates to a donut SVG and its legend list.
 */
export function syncInteractiveDonutFocus(params: {
  svg: Element;
  focusedId: string | null;
  pinnedId: string | null;
  /** Optional override controlling whether SVG segments dim/highlight (e.g. false for `free` slice). */
  hasSegmentFocus?: boolean;
  getSegment: (id: string) => SVGElement | null;
  getRow: (id: string) => HTMLElement | null;
  focusState: DonutFocusState;
}): void {
  const { svg, focusedId, pinnedId, getSegment, getRow, focusState } = params;
  const segmentActive = params.hasSegmentFocus ?? Boolean(focusedId);
  svg.classList.toggle('has-focus', segmentActive);

  const nextSeg = focusedId && segmentActive ? getSegment(focusedId) : null;
  if (focusState.activeSeg !== nextSeg) {
    focusState.activeSeg?.classList.remove('is-active');
    nextSeg?.classList.add('is-active');
    focusState.activeSeg = nextSeg;
  }

  const nextRow = focusedId ? getRow(focusedId) : null;
  if (focusState.activeRow !== nextRow) {
    focusState.activeRow?.classList.remove('is-active');
    nextRow?.classList.add('is-active');
    focusState.activeRow = nextRow;
  }

  const nextPressed = pinnedId ? getRow(pinnedId) : null;
  if (focusState.pressedRow !== nextPressed) {
    if (focusState.pressedRow) setAttr(focusState.pressedRow, 'aria-pressed', 'false');
    if (nextPressed) setAttr(nextPressed, 'aria-pressed', 'true');
    focusState.pressedRow = nextPressed;
  }
}

export interface BindInteractiveDonutOptions {
  clickHost: Element | null;
  hoverHosts: ReadonlyArray<Element | null>;
  /** Dataset property name (e.g. `'ctxSlice'` for `data-ctx-slice`, `'modelId'` for `data-model-id`). */
  datasetKey: string;
  /** CSS attribute selector (e.g. `'[data-ctx-slice]'` or `'[data-model-id]'`). */
  itemSelector: string;
  /** Segment selector for Enter/Space keyboard activation. */
  segmentSelector: string;
  getHoverId: () => string | null;
  setHoverId: (id: string | null) => void;
  onTogglePin: (id: string) => void;
  onFocusChange: () => void;
  /** Optional click interceptor (return true if click was handled before donut item toggle). */
  onCustomClick?: (target: Element) => boolean;
}

/**
 * Binds delegated click, keyboard (Enter/Space on SVG segments), pointerover/pointerleave,
 * and focusin/focusout listeners for an interactive donut + legend pair.
 */
export function bindInteractiveDonutEvents(options: BindInteractiveDonutOptions): void {
  const {
    clickHost,
    hoverHosts,
    datasetKey,
    itemSelector,
    segmentSelector,
    getHoverId,
    setHoverId,
    onTogglePin,
    onFocusChange,
    onCustomClick,
  } = options;

  const readId = (el: HTMLElement | SVGElement | null | undefined): string | null =>
    (el?.dataset?.[datasetKey] as string | undefined) || null;

  clickHost?.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    if (onCustomClick?.(target)) return;
    const id = readId(target.closest<HTMLElement | SVGElement>(itemSelector));
    if (!id) return;
    onTogglePin(id);
  });

  clickHost?.addEventListener('keydown', (event) => {
    const keyEvent = event as KeyboardEvent;
    if (keyEvent.key !== 'Enter' && keyEvent.key !== ' ') return;
    const target = event.target instanceof Element ? event.target : null;
    const id = readId(target?.closest<SVGElement>(segmentSelector));
    if (!id) return;
    event.preventDefault();
    onTogglePin(id);
  });

  for (const host of hoverHosts) {
    host?.addEventListener('pointerover', (event) => {
      const target = event.target instanceof Element ? event.target : null;
      const id = readId(target?.closest<HTMLElement | SVGElement>(itemSelector));
      if (!id || getHoverId() === id) return;
      setHoverId(id);
      onFocusChange();
    });
    host?.addEventListener('pointerleave', () => {
      if (!getHoverId()) return;
      setHoverId(null);
      onFocusChange();
    });
    host?.addEventListener('focusin', (event) => {
      const target = event.target instanceof Element ? event.target : null;
      const id = readId(target?.closest<HTMLElement | SVGElement>(itemSelector));
      if (!id) return;
      setHoverId(id);
      onFocusChange();
    });
    host?.addEventListener('focusout', (event) => {
      const focusEvent = event as FocusEvent;
      if (host.contains(focusEvent.relatedTarget as Node | null)) return;
      if (getHoverId()) {
        setHoverId(null);
        onFocusChange();
      }
    });
  }
}
