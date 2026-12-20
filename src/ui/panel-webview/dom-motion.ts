import { setAttr, setHidden } from '../../shared/dom.ts';
import type { PanelCardName, PanelDomContext } from './types.ts';

interface MotionEntry {
  anim: Animation;
  expanding: boolean;
  fullHeight: number;
}

export const panelMotion = new WeakMap<Element, MotionEntry>();
const dockFlipMotion = new WeakMap<Element, Animation>();

const reducedMotionQuery = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
const MOTION_EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';
const EXPAND_DURATION_MS = 220;
const COLLAPSE_DURATION_MS = 180;
const CARD_SWAP_DURATION_MS = 160;
const DOCK_FLIP_DURATION_MS = 260;

export function isMotionReduced(): boolean {
  return Boolean(
    reducedMotionQuery?.matches ||
      document.documentElement.classList.contains('motion-reduced') ||
      document.body.classList.contains('motion-reduced') ||
      document.querySelector('.widget')?.classList.contains('motion-reduced'),
  );
}

function clearMotionProps(el: HTMLElement): void {
  el.style.maxHeight = '';
  el.style.height = '';
  el.style.paddingTop = '';
  el.style.paddingBottom = '';
  el.style.marginTop = '';
  el.style.marginBottom = '';
  el.style.borderTopWidth = '';
  el.style.borderBottomWidth = '';
  el.style.boxSizing = '';
  el.style.opacity = '';
  el.style.overflow = '';
}

interface BoxMotionSnapshot {
  height: number;
  paddingTop: string;
  paddingBottom: string;
  marginTop: string;
  marginBottom: string;
  borderTopWidth: string;
  borderBottomWidth: string;
  opacity: number;
}

function readBoxSnapshot(el: HTMLElement, exactRect = false): BoxMotionSnapshot {
  const cs = getComputedStyle(el);
  const rawOpacity = parseFloat(cs.opacity);
  const rectH = el.getBoundingClientRect().height;
  return {
    height: exactRect ? rectH : rectH || el.scrollHeight,
    paddingTop: cs.paddingTop || '0px',
    paddingBottom: cs.paddingBottom || '0px',
    marginTop: cs.marginTop || '0px',
    marginBottom: cs.marginBottom || '0px',
    borderTopWidth: cs.borderTopWidth || '0px',
    borderBottomWidth: cs.borderBottomWidth || '0px',
    opacity: Number.isFinite(rawOpacity) ? rawOpacity : 1,
  };
}

function buildBoxKeyframe(snap: BoxMotionSnapshot, target: BoxMotionSnapshot, collapsed: boolean): Keyframe {
  const frame: Keyframe = {
    height: collapsed ? '0px' : `${snap.height.toFixed(1)}px`,
    opacity: collapsed ? 0 : snap.opacity,
  };
  if (parseFloat(target.paddingTop) > 0 || parseFloat(snap.paddingTop) > 0) {
    frame.paddingTop = collapsed ? '0px' : snap.paddingTop;
  }
  if (parseFloat(target.paddingBottom) > 0 || parseFloat(snap.paddingBottom) > 0) {
    frame.paddingBottom = collapsed ? '0px' : snap.paddingBottom;
  }
  if (parseFloat(target.marginTop) > 0 || parseFloat(snap.marginTop) > 0) {
    frame.marginTop = collapsed ? '0px' : snap.marginTop;
  }
  if (parseFloat(target.marginBottom) > 0 || parseFloat(snap.marginBottom) > 0) {
    frame.marginBottom = collapsed ? '0px' : snap.marginBottom;
  }
  if (parseFloat(target.borderTopWidth) > 0 || parseFloat(snap.borderTopWidth) > 0) {
    frame.borderTopWidth = collapsed ? '0px' : snap.borderTopWidth;
  }
  if (parseFloat(target.borderBottomWidth) > 0 || parseFloat(snap.borderBottomWidth) > 0) {
    frame.borderBottomWidth = collapsed ? '0px' : snap.borderBottomWidth;
  }
  return frame;
}

export function setExpandedState(
  el: HTMLElement | null,
  expanded: boolean,
  animate = true,
  onSettled?: (cancelled: boolean) => void,
): void {
  if (!el) {
    onSettled?.(false);
    return;
  }
  const prev = panelMotion.get(el);
  const isVisible = !el.hidden && !(prev && !prev.expanding);
  if (!prev && isVisible === expanded) {
    onSettled?.(false);
    return;
  }
  if (prev && prev.expanding === expanded && !onSettled) {
    return;
  }

  // Read mid-flight visual geometry BEFORE cancelling prior animation so rapid toggles never jump.
  let midSnap: BoxMotionSnapshot | null = null;
  if (prev) {
    midSnap = readBoxSnapshot(el, true);
    prev.anim.cancel();
    clearMotionProps(el);
    panelMotion.delete(el);
    if (isVisible === expanded) {
      el.hidden = !expanded;
      onSettled?.(false);
      return;
    }
  }

  if (!animate || isMotionReduced() || typeof el.animate !== 'function') {
    el.hidden = !expanded;
    onSettled?.(false);
    return;
  }

  if (el.hidden) {
    el.hidden = false;
  }

  const targetSnap = readBoxSnapshot(el);
  if (targetSnap.height <= 0) {
    el.hidden = !expanded;
    onSettled?.(false);
    return;
  }

  const fromFrame = midSnap
    ? buildBoxKeyframe(midSnap, targetSnap, false)
    : buildBoxKeyframe(targetSnap, targetSnap, expanded);
  const toFrame = buildBoxKeyframe(targetSnap, targetSnap, !expanded);

  el.style.boxSizing = 'border-box';
  el.style.overflow = 'hidden';
  const anim = el.animate([fromFrame, toFrame], {
    duration: expanded ? EXPAND_DURATION_MS : COLLAPSE_DURATION_MS,
    easing: MOTION_EASE,
    fill: 'forwards',
  });
  panelMotion.set(el, { anim, expanding: expanded, fullHeight: targetSnap.height });
  const settle = (cancelled: boolean) => {
    if (panelMotion.get(el)?.anim !== anim) return;
    panelMotion.delete(el);
    if (!cancelled && !expanded) el.hidden = true;
    clearMotionProps(el);
    if (!cancelled) anim.cancel();
    onSettled?.(cancelled);
  };
  anim.onfinish = () => settle(false);
  anim.oncancel = () => settle(true);
}

function collectBottomDockElements(widget: HTMLElement): HTMLElement[] {
  const out: HTMLElement[] = [];
  let collecting = false;
  for (const child of widget.children) {
    if (!(child instanceof HTMLElement)) continue;
    if (!collecting && (child.id === 'subagents-section' || child.id === 'timeline-section')) {
      collecting = true;
    }
    if (!collecting) continue;
    if (child.hidden || child.getClientRects().length === 0) continue;
    out.push(child);
  }
  return out;
}

export function animateDockLayout(ctx: PanelDomContext, mutate: () => void, animate = true): void {
  const widget = document.querySelector<HTMLElement>('.widget');
  if (!widget || !animate || isMotionReduced() || typeof widget.animate !== 'function') {
    mutate();
    return;
  }

  // Measure visual top BEFORE cancelling active dock FLIPs so mid-flight reversals start smoothly in place.
  const beforeItems = collectBottomDockElements(widget);
  const beforeTops = new Map<HTMLElement, number>();
  for (const el of beforeItems) {
    beforeTops.set(el, el.getBoundingClientRect().top);
  }

  for (const el of beforeItems) {
    const prevAnim = dockFlipMotion.get(el);
    if (prevAnim) {
      dockFlipMotion.delete(el);
      prevAnim.cancel();
    }
  }

  mutate();

  const afterItems = collectBottomDockElements(widget);
  const deltas: Array<{ el: HTMLElement; dy: number }> = [];
  for (const el of afterItems) {
    const beforeTop = beforeTops.get(el);
    if (beforeTop === undefined) continue;
    const dy = beforeTop - el.getBoundingClientRect().top;
    if (Math.abs(dy) > 1) {
      deltas.push({ el, dy });
    }
  }

  for (const { el, dy } of deltas) {
    const anim = el.animate(
      [{ transform: `translateY(${dy.toFixed(1)}px)` }, { transform: 'translateY(0)' }],
      { duration: DOCK_FLIP_DURATION_MS, easing: MOTION_EASE },
    );
    dockFlipMotion.set(el, anim);
    const cleanup = () => {
      if (dockFlipMotion.get(el) === anim) dockFlipMotion.delete(el);
    };
    anim.onfinish = cleanup;
    anim.oncancel = cleanup;
  }
}

export function syncPinBottom(ctx: PanelDomContext, animate = false): void {
  const widget = document.querySelector<HTMLElement>('.widget');
  if (!widget) return;
  const subSection = ctx.$('subagents-section');
  const subToggle = ctx.$('subagents-toggle');
  const subagentsOpen = Boolean(
    subSection && !subSection.hidden && subToggle?.getAttribute('aria-expanded') === 'true',
  );
  const shouldPin = Boolean(ctx.state.selectedCard) && !subagentsOpen && !ctx.state.timelineEnabled;
  const nextVal = String(shouldPin);
  if (widget.dataset.pinBottom === nextVal) return;
  animateDockLayout(
    ctx,
    () => {
      widget.dataset.pinBottom = nextVal;
    },
    animate,
  );
}

export function createDomLookup(): <T extends HTMLElement = HTMLElement>(id: string) => T | null {
  const domCache = new Map<string, HTMLElement>();
  return <T extends HTMLElement = HTMLElement>(id: string): T | null => {
    let el = domCache.get(id);
    if (!el || !el.isConnected) {
      el = document.getElementById(id) ?? undefined;
      if (el) domCache.set(id, el);
    }
    return (el as T | undefined) ?? null;
  };
}

export function createCardSwitcher(
  ctx: PanelDomContext,
): (name: PanelCardName | null, animate?: boolean, allowToggle?: boolean) => void {
  const chips = [...document.querySelectorAll<HTMLElement>('[data-card]')];
  const cardScroll = new Map<PanelCardName, number>();
  let cardMotion: Animation | null = null;
  let stageMorphAnim: Animation | null = null;

  const showCard = (name: PanelCardName | null, animate = false, allowToggle = false): void => {
    if (name !== null && name !== 'speed' && name !== 'cache' && name !== 'context') return;
    const prev = ctx.state.selectedCard;
    const nextName: PanelCardName | null = allowToggle && prev === name ? null : name;
    const changed = prev !== nextName;

    // Batch all DOM reads BEFORE any writes to avoid forced synchronous layouts.
    const prevEl = changed && prev ? ctx.$(`${prev}-card`) : null;
    const prevScrollTop = prevEl ? prevEl.scrollTop : null;
    const cardStage = ctx.$('card-stage');
    const prevStageMotion = cardStage ? panelMotion.get(cardStage) : undefined;
    const wasHidden = !cardStage || cardStage.hidden || Boolean(prevStageMotion && !prevStageMotion.expanding);
    const shouldAnimate = Boolean(animate && !isMotionReduced() && typeof cardStage?.animate === 'function');
    const startH =
      cardStage && !wasHidden && shouldAnimate && nextName !== null && changed
        ? cardStage.getBoundingClientRect().height
        : 0;

    if (prev && prevScrollTop !== null) {
      cardScroll.set(prev, prevScrollTop);
    }

    ctx.state.selectedCard = nextName;

    if (cardStage && prevStageMotion && nextName !== null && !wasHidden) {
      prevStageMotion.anim.cancel();
      clearMotionProps(cardStage);
      panelMotion.delete(cardStage);
    }
    stageMorphAnim?.cancel();
    stageMorphAnim = null;
    cardMotion?.cancel();
    cardMotion = null;

    for (const chip of chips) {
      const selected = chip.dataset.card === nextName;
      setAttr(chip, 'aria-selected', String(selected));
      chip.tabIndex = selected || (!nextName && chip.dataset.card === (name ?? 'speed')) ? 0 : -1;
    }

    if (!nextName) {
      if (cardStage) {
        setExpandedState(cardStage, false, animate, () => syncPinBottom(ctx, false));
      }
      syncPinBottom(ctx, animate);
      return;
    }

    syncPinBottom(ctx, animate);

    for (const key of ['speed', 'cache', 'context'] as const) {
      setHidden(ctx.$(`${key}-card`), nextName !== key);
    }
    const card = ctx.$(`${nextName}-card`);
    if (card && changed) card.scrollTop = cardScroll.get(nextName) ?? 0;

    if (cardStage) {
      if (wasHidden) {
        setExpandedState(cardStage, true, animate, () => syncPinBottom(ctx, false));
      } else {
        cardStage.hidden = false;
        if (shouldAnimate && changed && startH > 0) {
          const endH = cardStage.getBoundingClientRect().height;
          if (Math.abs(endH - startH) > 1) {
            cardStage.style.overflow = 'hidden';
            stageMorphAnim = cardStage.animate(
              [{ height: `${startH}px` }, { height: `${endH}px` }],
              { duration: EXPAND_DURATION_MS, easing: MOTION_EASE },
            );
            stageMorphAnim.onfinish = stageMorphAnim.oncancel = () => {
              cardStage.style.overflow = '';
              cardStage.style.height = '';
              stageMorphAnim = null;
            };
          }
        }
      }
    }

    if (changed && animate && !isMotionReduced() && card?.animate) {
      cardMotion = card.animate(
        [
          { opacity: 0.25, transform: 'translateY(4px)' },
          { opacity: 1, transform: 'translateY(0)' },
        ],
        { duration: CARD_SWAP_DURATION_MS, easing: MOTION_EASE },
      );
      cardMotion.onfinish = cardMotion.oncancel = () => {
        cardMotion = null;
      };
    }
  };

  for (const chip of chips) {
    chip.addEventListener('click', (event) => showCard(chip.dataset.card as PanelCardName, event.detail > 0, true));
    chip.addEventListener('keydown', (event) => {
      const current = chips.indexOf(chip);
      let next: number | undefined;
      if (event.key === 'ArrowRight') next = (current + 1) % chips.length;
      else if (event.key === 'ArrowLeft') next = (current + chips.length - 1) % chips.length;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = chips.length - 1;
      else return;
      event.preventDefault();
      showCard(chips[next].dataset.card as PanelCardName, true, false);
      chips[next].focus();
    });
  }

  return showCard;
}
