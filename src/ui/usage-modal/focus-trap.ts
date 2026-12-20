import type { UsageDomContext } from './types.ts';

export interface FocusTrapHandlers {
  onCloseYear: (restore?: boolean) => void;
  onIsYearOpen: () => boolean;
  onIsPricingOpen?: () => boolean;
  onClosePricingModal?: (restore?: boolean) => void;
  onCloseSubPopovers?: (restore?: boolean) => boolean;
  onCloseManualModal: (restore?: boolean) => void;
}

export interface FocusTrapController {
  present(): void;
  conceal(): void;
  close(): void;
  dispose(): void;
}

export function createFocusTrap(ctx: UsageDomContext, handlers: FocusTrapHandlers): FocusTrapController {
  const { dialog, view, state, $ } = ctx;
  const isFullpage = ctx.options.displayMode === 'fullpage';
  const within = (event: Event): boolean => event.composedPath().includes(dialog);

  let listenersAttached = false;

  const isFocusableTarget = (el: HTMLElement | null | undefined): el is HTMLElement => {
    if (!el || el.hidden || (el as HTMLButtonElement).disabled) return false;
    const pop = typeof el.closest === 'function' ? el.closest<HTMLElement>('[popover]') : null;
    if (pop && pop !== dialog && !pop.matches?.(':popover-open')) return false;
    if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0) return false;
    return true;
  };

  const focusInitialControl = (): void => {
    const tab = $('overview-tab');
    if (isFocusableTarget(tab)) {
      tab.focus({ preventScroll: true });
      return;
    }
    const candidates =
      typeof view.querySelectorAll === 'function'
        ? [...view.querySelectorAll<HTMLElement>('.top-header button, .top-header select, button, input, select')]
        : [];
    const first = candidates.find((el) => el.tabIndex >= 0 && isFocusableTarget(el));
    if (first) {
      first.focus({ preventScroll: true });
      return;
    }
    const fallback = $('locale');
    if (fallback && typeof fallback.focus === 'function') {
      const pop = typeof fallback.closest === 'function' ? fallback.closest<HTMLElement>('[popover]') : null;
      if (!pop || pop === dialog || pop.matches?.(':popover-open')) {
        fallback.focus({ preventScroll: true });
      }
    }
  };

  const containFocus = (event: FocusEvent): void => {
    if (!state.disposed && dialog.open && !within(event)) {
      focusInitialControl();
    }
  };

  const containKeys = (event: KeyboardEvent): void => {
    if (state.disposed || !dialog.open) return;
    if (event.key === 'Escape') {
      const manualModal = $('manual-modal');
      if (handlers.onIsPricingOpen?.()) {
        event.preventDefault();
        event.stopImmediatePropagation();
        handlers.onClosePricingModal?.(true);
      } else if (manualModal && !manualModal.hidden) {
        event.preventDefault();
        event.stopImmediatePropagation();
        handlers.onCloseManualModal();
      } else if (handlers.onIsYearOpen()) {
        event.preventDefault();
        event.stopImmediatePropagation();
        handlers.onCloseYear();
      } else if (handlers.onCloseSubPopovers?.(true)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      } else if (!isFullpage) {
        event.preventDefault();
        event.stopImmediatePropagation();
        close();
      }
      return;
    }
    if (isFullpage || event.key !== 'Tab' || handlers.onIsPricingOpen?.()) return;
    if (handlers.onIsYearOpen()) handlers.onCloseYear(false);
    const controls = [...view.querySelectorAll<HTMLElement>('button,input,select,a[href],[tabindex]')].filter(
      (n) => n.tabIndex >= 0 && !(n as HTMLButtonElement).disabled && n.getClientRects().length && getComputedStyle(n).visibility !== 'hidden',
    );
    if (!controls.length) {
      event.preventDefault();
      return;
    }
    const index = controls.indexOf(view.activeElement as HTMLElement);
    if (index < 0 || (event.shiftKey && index === 0) || (!event.shiftKey && index === controls.length - 1)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      (event.shiftKey ? controls.at(-1) : controls[0])?.focus({ preventScroll: true });
    }
  };

  const containScroll = (event: Event): void => {
    if (!state.disposed && dialog.open && !within(event)) event.preventDefault();
  };

  const containPointer = (event: MouseEvent): void => {
    if (state.disposed || !dialog.open) return;
    const r = dialog.getBoundingClientRect();
    const backdropHit = event.composedPath()[0] === dialog;
    if (!within(event) || (backdropHit && (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom))) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.type === 'click') close();
    }
  };

  const attachDocumentListeners = (): void => {
    if (listenersAttached) return;
    listenersAttached = true;
    if (!isFullpage) {
      document.addEventListener('focusin', containFocus, true);
      document.addEventListener('wheel', containScroll, { capture: true, passive: false });
      document.addEventListener('touchmove', containScroll, { capture: true, passive: false });
      for (const type of ['pointerdown', 'mousedown', 'click'] as const) {
        document.addEventListener(type, containPointer as EventListener, true);
      }
    }
    document.addEventListener('keydown', containKeys, true);
  };

  const detachDocumentListeners = (): void => {
    if (!listenersAttached) return;
    listenersAttached = false;
    document.removeEventListener('keydown', containKeys, true);
    if (!isFullpage) {
      document.removeEventListener('focusin', containFocus, true);
      document.removeEventListener('wheel', containScroll, true);
      document.removeEventListener('touchmove', containScroll, true);
      for (const type of ['pointerdown', 'mousedown', 'click'] as const) {
        document.removeEventListener(type, containPointer as EventListener, true);
      }
    }
  };

  const present = (): void => {
    if (isFullpage) {
      if (!dialog.hasAttribute('open')) dialog.setAttribute('open', '');
      attachDocumentListeners();
      return;
    }
    if (dialog.matches(':popover-open')) {
      attachDocumentListeners();
      return;
    }
    dialog.removeAttribute('open');
    dialog.showPopover();
    dialog.setAttribute('open', '');
    attachDocumentListeners();
    focusInitialControl();
  };

  const conceal = (): void => {
    detachDocumentListeners();
    if (!isFullpage && dialog.matches(':popover-open')) dialog.hidePopover();
    dialog.removeAttribute('open');
  };

  const close = (): void => {
    handlers.onClosePricingModal?.(false);
    handlers.onCloseYear(false);
    handlers.onCloseSubPopovers?.(false);
    const tip = $('tip');
    if (tip) {
      try {
        if (typeof tip.hidePopover === 'function' && tip.matches(':popover-open')) tip.hidePopover();
      } catch {
        // Ignore if Popover API is unavailable.
      }
      tip.hidden = true;
    }
    if (isFullpage) return;
    conceal();
    state.opener?.focus({ preventScroll: true });
  };

  if (!isFullpage) {
    $('close')?.addEventListener('click', close);
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      close();
    });
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) {
        const r = dialog.getBoundingClientRect();
        if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) {
          close();
        }
      }
    });
  }

  return {
    present,
    conceal,
    close,
    dispose() {
      conceal();
    },
  };
}
