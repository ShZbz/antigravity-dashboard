import { createAnchoredPopover } from '../shared/anchored-popover.ts';
import { createDomNode } from './dom-shell.ts';

export interface PickerOption {
  value: string;
  label: string;
  hint?: string;
}

export interface PopoverListboxOptions {
  trigger: HTMLButtonElement;
  menu: HTMLElement;
  labelEl: HTMLElement;
  dialog: HTMLDialogElement;
  view: ShadowRoot;
  setMarkup: (element: Element | ShadowRoot, markup: string) => void;
  getSelected: () => string;
  onSelect: (value: string) => void;
  placeholder?: () => string;
}

export interface PopoverListboxHandle {
  setOptions(options: readonly PickerOption[], menuLabel?: string): void;
  sync(): void;
  open(): void;
  close(restore?: boolean): void;
  isOpen(): boolean;
  position(): void;
  dispose(): void;
}

const CHECK_SVG =
  '<span></span><span class="picker-hint"></span><svg class="picker-check" viewBox="0 0 16 16" aria-hidden="true"><path d="m3 8 3 3 7-7"/></svg>';

/**
 * Shared accessible popover listbox controller used by the usage modal's
 * dimension selector and project-detail selector.
 */
export function createPopoverListbox(opts: PopoverListboxOptions): PopoverListboxHandle {
  const { trigger, menu, labelEl, dialog, view, setMarkup, getSelected, onSelect } = opts;
  let currentOptions: PickerOption[] = [];

  const pop = createAnchoredPopover({
    trigger,
    popover: menu,
    boundsEl: dialog,
    align: 'left',
    gap: 6,
    margin: 12,
    flipBlock: true,
    fallbackWidth: 160,
    fallbackHeight: 120,
    clickMode: 'toggle',
    closeOnEscape: false,
    onOpen: () => {
      ((menu.querySelector('[aria-selected=true]') || menu.firstElementChild) as HTMLElement | null)?.focus({
        preventScroll: true,
      });
    },
  });

  const close = (restore = true): void => pop.close(restore);

  const sync = (): void => {
    const selected = getSelected();
    const matched = currentOptions.find((o) => o.value === selected);
    const labelText = matched?.label ?? opts.placeholder?.() ?? selected;
    if (labelEl.textContent !== labelText) labelEl.textContent = labelText;
    for (const child of menu.children) {
      const btn = child as HTMLElement;
      btn.setAttribute('aria-selected', String(btn.dataset.value === selected));
    }
  };

  const setOptions = (options: readonly PickerOption[], menuLabel?: string): void => {
    currentOptions = [...options];
    if (menuLabel) menu.setAttribute('aria-label', menuLabel);
    const sig = currentOptions.map((o) => `${o.value}\t${o.label}\t${o.hint || ''}`).join('\n');
    if (menu.dataset.sig !== sig) {
      menu.dataset.sig = sig;
      menu.replaceChildren(
        ...currentOptions.map((item) => {
          const btn = createDomNode('button', 'picker-option');
          btn.type = 'button';
          btn.dataset.value = item.value;
          btn.setAttribute('role', 'option');
          btn.tabIndex = -1;
          setMarkup(btn, CHECK_SVG);
          const spans = btn.querySelectorAll('span');
          spans[0].textContent = item.label;
          if (item.hint) spans[1].textContent = item.hint;
          else spans[1].remove();
          return btn;
        }),
      );
    }
    sync();
  };

  const onTriggerKeyDown = (e: KeyboardEvent): void => {
    if (!['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(e.key)) return;
    e.preventDefault();
    if (!pop.isOpen()) pop.open();
  };

  const onMenuClick = (e: MouseEvent): void => {
    const opt = (e.target as Element | null)?.closest<HTMLElement>('.picker-option');
    if (!opt || opt.dataset.value == null) return;
    const next = opt.dataset.value;
    close(true);
    if (next !== getSelected()) onSelect(next);
  };

  const onMenuKeyDown = (e: KeyboardEvent): void => {
    const options = [...menu.querySelectorAll<HTMLElement>('.picker-option')];
    const index = options.indexOf(view.activeElement as HTMLElement);
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close(true);
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      options[(Math.max(index, 0) + (e.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length]?.focus({
        preventScroll: true,
      });
    } else if (e.key === 'Home') {
      e.preventDefault();
      options[0]?.focus({ preventScroll: true });
    } else if (e.key === 'End') {
      e.preventDefault();
      options.at(-1)?.focus({ preventScroll: true });
    }
  };

  trigger.addEventListener('keydown', onTriggerKeyDown);
  menu.addEventListener('click', onMenuClick);
  menu.addEventListener('keydown', onMenuKeyDown);

  return {
    setOptions,
    sync,
    open: pop.open,
    close,
    isOpen: pop.isOpen,
    position: pop.position,
    dispose: () => {
      pop.dispose();
      trigger.removeEventListener('keydown', onTriggerKeyDown);
      menu.removeEventListener('click', onMenuClick);
      menu.removeEventListener('keydown', onMenuKeyDown);
    },
  };
}
