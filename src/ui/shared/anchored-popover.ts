// Unified anchored top-layer popover controller (`popover="manual"`).
import { setAttr } from '../../shared/dom.ts';

export interface AnchoredPopoverOptions {
  trigger: HTMLElement;
  popover: HTMLElement;
  doc?: Document;
  win?: Window;
  /** Optional bounding element (e.g. parent `<dialog>`) to clamp inside instead of viewport. */
  boundsEl?: HTMLElement | null;
  /** Event target for outside-click dismissal (defaults to `doc`). */
  dismissRoot?: EventTarget;
  /** Optional scrollable container that closes the popover on scroll. */
  closeOnScrollEl?: EventTarget | null;
  align?: 'left' | 'right';
  gap?: number;
  margin?: number;
  fallbackWidth?: number;
  fallbackHeight?: number;
  /** Flip above trigger when overflowing bottom bounds. */
  flipBlock?: boolean;
  /** Constrain `maxHeight` to remaining space below trigger when using JS fallback positioning. */
  setMaxHeight?: boolean;
  /** Skip JS left/top positioning when CSS Anchor Positioning (`position-area: block-end`) is supported. */
  useCssAnchor?: boolean;
  hoverOpen?: boolean;
  hoverCloseDelayMs?: number;
  clickMode?: 'toggle' | 'pin' | 'none';
  closeOnEscape?: boolean;
  stopEscapePropagation?: boolean;
  restoreFocusOnEscape?: boolean | 'if-focus-within';
  onBeforeOpen?: () => void;
  onOpen?: () => void;
  onClose?: () => void;
}

export interface AnchoredPopoverHandle {
  isOpen(): boolean;
  open(): void;
  close(restoreFocus?: boolean): void;
  position(): void;
  dispose(): void;
}

export function supportsCssAnchorPositioning(): boolean {
  return (
    typeof CSS !== 'undefined' &&
    typeof CSS.supports === 'function' &&
    CSS.supports('position-area', 'block-end')
  );
}

let supportsDisplayTransitionCache: boolean | undefined;

function canTransitionDisplay(doc: Document, win: Window): boolean {
  if (supportsDisplayTransitionCache !== undefined) return supportsDisplayTransitionCache;
  const cssApi = (win as unknown as { CSS?: typeof CSS }).CSS;
  if (!cssApi?.supports?.('transition-behavior', 'allow-discrete') || !doc.body) {
    return false;
  }
  try {
    const probe = doc.createElement('div');
    probe.style.cssText = 'transition: display 1s allow-discrete !important; display: block;';
    doc.body.appendChild(probe);
    win.getComputedStyle?.(probe)?.display;
    probe.style.display = 'none';
    supportsDisplayTransitionCache = win.getComputedStyle?.(probe)?.display === 'block';
    probe.remove();
    return Boolean(supportsDisplayTransitionCache);
  } catch {
    supportsDisplayTransitionCache = false;
    return false;
  }
}

function supportsTopLayerExit(doc: Document, win: Window): boolean {
  const cssApi = (win as unknown as { CSS?: typeof CSS }).CSS;
  return Boolean(cssApi?.supports?.('overlay', 'auto')) && canTransitionDisplay(doc, win);
}

export function createAnchoredPopover(options: AnchoredPopoverOptions): AnchoredPopoverHandle {
  const {
    trigger,
    popover,
    boundsEl = null,
    closeOnScrollEl = null,
    align = 'right',
    gap = 6,
    margin = 8,
    fallbackWidth = 240,
    fallbackHeight = 140,
    flipBlock = false,
    setMaxHeight = false,
    useCssAnchor = false,
    hoverOpen = false,
    hoverCloseDelayMs = 120,
    clickMode = 'toggle',
    closeOnEscape = true,
    stopEscapePropagation = false,
    restoreFocusOnEscape = true,
    onBeforeOpen,
    onOpen,
    onClose,
  } = options;
  const doc = options.doc ?? trigger.ownerDocument;
  const win = options.win ?? doc.defaultView ?? window;
  const dismissRoot = options.dismissRoot ?? doc;

  let closeTimer: ReturnType<typeof setTimeout> | null = null;
  let resizeRaf: number | null = null;
  let pinned = false;
  let suppressFocusOpen = false;
  let disposed = false;
  let closingEpoch = 0;
  let openedScrollPos: { top: number; left: number } | null = null;

  const readScrollPos = (): { top: number; left: number } | null => {
    if (!closeOnScrollEl) return null;
    const el = closeOnScrollEl as Partial<HTMLElement>;
    if (typeof el.scrollTop === 'number' && typeof el.scrollLeft === 'number') {
      return { top: el.scrollTop, left: el.scrollLeft };
    }
    return null;
  };

  const cancelTimers = (): void => {
    if (closeTimer !== null) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
    if (resizeRaf !== null) {
      cancelAnimationFrame(resizeRaf);
      resizeRaf = null;
    }
  };

  const isOpen = (): boolean =>
    !popover.hasAttribute('data-closing') &&
    (Boolean(popover.matches?.(':popover-open')) ||
      popover.dataset.open === 'true' ||
      trigger.getAttribute('aria-expanded') === 'true');

  const position = (): void => {
    if (useCssAnchor && supportsCssAnchorPositioning()) return;
    const r = trigger.getBoundingClientRect();
    const popRect = popover.getBoundingClientRect();
    const pw = popover.offsetWidth || popRect.width || fallbackWidth;
    const ph = popover.offsetHeight || popRect.height || fallbackHeight;
    const bounds = boundsEl
      ? boundsEl.getBoundingClientRect()
      : {
          left: 0,
          top: 0,
          right: doc.documentElement.clientWidth || win.innerWidth,
          bottom: doc.documentElement.clientHeight || win.innerHeight,
        };
    const desiredLeft = align === 'left' ? r.left : r.right - pw;
    const left = Math.max(bounds.left + margin, Math.min(bounds.right - pw - margin, desiredLeft));
    const below = r.bottom + gap;
    let flippedAbove = false;
    let top: number;
    if (setMaxHeight) {
      top = Math.max(bounds.top + margin, below);
    } else if (flipBlock) {
      if (below + ph <= bounds.bottom - margin) {
        top = below;
      } else {
        flippedAbove = true;
        top = Math.max(bounds.top + margin, r.top - ph - gap);
      }
    } else {
      top = Math.max(bounds.top + margin, Math.min(bounds.bottom - ph - margin, below));
    }
    popover.dataset.placement = flippedAbove ? 'top' : 'bottom';
    popover.style.left = `${Math.round(left)}px`;
    popover.style.top = `${Math.round(top)}px`;
    if (setMaxHeight) {
      const maxH = Math.max(120, bounds.bottom - top - margin);
      popover.style.maxHeight = `${Math.round(maxH)}px`;
    }
  };

  const focusTriggerSafely = (): void => {
    suppressFocusOpen = true;
    try {
      trigger.focus({ preventScroll: true });
    } catch {
      trigger.focus();
    } finally {
      suppressFocusOpen = false;
    }
  };

  const open = (): void => {
    if (disposed) return;
    closingEpoch++;
    popover.removeAttribute('data-closing');
    if (closeTimer !== null) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
    onBeforeOpen?.();
    if (!popover.matches?.(':popover-open')) {
      popover.style.display = '';
      try {
        popover.showPopover();
      } catch {
        popover.dataset.open = 'true';
        popover.style.display = 'block';
      }
    }
    position();
    openedScrollPos = readScrollPos();
    setAttr(trigger, 'aria-expanded', 'true');
    onOpen?.();
  };

  const hidePopoverNow = (): void => {
    popover.removeAttribute('data-closing');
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
  };

  const close = (restoreFocus = false): void => {
    pinned = false;
    cancelTimers();
    const wasOpen = isOpen();
    delete popover.dataset.open;
    setAttr(trigger, 'aria-expanded', 'false');

    const canNativeHide = typeof popover.hidePopover === 'function' && popover.matches?.(':popover-open');
    if (
      canNativeHide &&
      wasOpen &&
      !disposed &&
      !supportsTopLayerExit(doc, win) &&
      typeof popover.getAnimations === 'function'
    ) {
      const epoch = ++closingEpoch;
      popover.setAttribute('data-closing', '');
      onClose?.();
      if (restoreFocus) focusTriggerSafely();
      const animations = popover.getAnimations({ subtree: true });
      if (animations.length > 0) {
        void Promise.race([
          Promise.allSettled(animations.map((a) => a.finished)),
          new Promise<void>((resolve) => setTimeout(resolve, 350)),
        ]).then(() => {
          if (epoch === closingEpoch && popover.hasAttribute('data-closing')) {
            hidePopoverNow();
          }
        });
        return;
      }
      hidePopoverNow();
      return;
    }

    closingEpoch++;
    if (canNativeHide || wasOpen || popover.hasAttribute('data-closing')) {
      hidePopoverNow();
    }
    if (wasOpen) onClose?.();
    if (restoreFocus && wasOpen) focusTriggerSafely();
  };

  const scheduleClose = (): void => {
    if (pinned || disposed) return;
    if (closeTimer !== null) clearTimeout(closeTimer);
    closeTimer = setTimeout(() => close(false), hoverCloseDelayMs);
  };

  const onTriggerFocus = (): void => {
    if (!suppressFocusOpen) open();
  };
  const onTriggerClick = (event: Event): void => {
    event.stopPropagation();
    if (clickMode === 'pin') {
      if (pinned && isOpen()) close(false);
      else {
        pinned = true;
        open();
      }
    } else if (clickMode === 'toggle') {
      if (isOpen()) close(false);
      else open();
    }
  };
  const onPopoverEnter = (): void => {
    if (closeTimer !== null) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
  };
  const onOutsidePointerDown = (event: Event): void => {
    if (!isOpen()) return;
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target];
    if (path.includes(popover) || path.includes(trigger)) return;
    close(false);
  };
  const onDocKeyDown = (event: KeyboardEvent): void => {
    if (!closeOnEscape || event.key !== 'Escape' || !isOpen()) return;
    if (stopEscapePropagation) event.stopPropagation();
    const shouldRestore =
      restoreFocusOnEscape === 'if-focus-within'
        ? popover.matches?.(':focus-within') === true
        : Boolean(restoreFocusOnEscape);
    close(shouldRestore);
  };
  const onResize = (): void => {
    if (!isOpen() || (useCssAnchor && supportsCssAnchorPositioning()) || resizeRaf !== null) return;
    resizeRaf = requestAnimationFrame(() => {
      resizeRaf = null;
      if (isOpen()) position();
    });
  };
  const onScrollClose = (): void => {
    if (!isOpen()) return;
    const current = readScrollPos();
    if (
      current &&
      openedScrollPos &&
      current.top === openedScrollPos.top &&
      current.left === openedScrollPos.left
    ) {
      return;
    }
    close(false);
  };

  if (hoverOpen) {
    trigger.addEventListener('pointerenter', open);
    trigger.addEventListener('pointerleave', scheduleClose);
    trigger.addEventListener('focus', onTriggerFocus);
    trigger.addEventListener('blur', scheduleClose);
    popover.addEventListener('pointerenter', onPopoverEnter);
    popover.addEventListener('pointerleave', scheduleClose);
  }
  if (clickMode !== 'none') {
    trigger.addEventListener('click', onTriggerClick);
  }
  dismissRoot.addEventListener('pointerdown', onOutsidePointerDown, true);
  if (closeOnEscape) {
    doc.addEventListener('keydown', onDocKeyDown, true);
  }
  win.addEventListener('resize', onResize, { passive: true });
  closeOnScrollEl?.addEventListener('scroll', onScrollClose, { passive: true });

  return {
    isOpen,
    open,
    close,
    position,
    dispose() {
      if (disposed) return;
      close(false);
      disposed = true;
      if (hoverOpen) {
        trigger.removeEventListener('pointerenter', open);
        trigger.removeEventListener('pointerleave', scheduleClose);
        trigger.removeEventListener('focus', onTriggerFocus);
        trigger.removeEventListener('blur', scheduleClose);
        popover.removeEventListener('pointerenter', onPopoverEnter);
        popover.removeEventListener('pointerleave', scheduleClose);
      }
      if (clickMode !== 'none') {
        trigger.removeEventListener('click', onTriggerClick);
      }
      dismissRoot.removeEventListener('pointerdown', onOutsidePointerDown, true);
      if (closeOnEscape) {
        doc.removeEventListener('keydown', onDocKeyDown, true);
      }
      win.removeEventListener('resize', onResize);
      closeOnScrollEl?.removeEventListener('scroll', onScrollClose);
    },
  };
}
