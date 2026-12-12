// Dual-ring model quota pill & popover controller shared by Panel and Desktop Header.
import type { QuotaGroup } from '../../contracts/index.ts';
import { createEl, setAttr, setHidden, setText } from '../../shared/dom.ts';
import { createAnchoredPopover } from './anchored-popover.ts';
import {
  createBrandIconSvg,
  readAvailableQuotaWindow,
  resolveQuotaFamily,
} from './brand-icons.ts';
import { formatQuotaGroupLabel } from './model-donut.ts';
import {
  createPopoverGroup,
  createRingNode,
  syncPopoverRow,
  syncRingNode,
  type PopoverGroupRef,
  type QuotaRingsLanguage,
  type RingNodeRef,
} from './quota-ring-dom.ts';

export {
  applyQuotaBarFill,
  createBrandIconSvg,
  quotaToneColor,
  readAvailableQuotaWindow,
  resolveQuotaFamily,
  type QuotaBrandFamily,
  type QuotaFamilyMeta,
} from './brand-icons.ts';
export type { QuotaRingsLanguage } from './quota-ring-dom.ts';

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
  let disposed = false;

  const pop = createAnchoredPopover({
    trigger: pill,
    popover,
    doc,
    win,
    align: 'right',
    gap: 6,
    margin: 8,
    fallbackWidth: 256,
    useCssAnchor: true,
    hoverOpen: true,
    hoverCloseDelayMs: 120,
    clickMode: 'pin',
    closeOnEscape: true,
    restoreFocusOnEscape: 'if-focus-within',
    onBeforeOpen,
  });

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

      if (!emptyPill) emptyPill = createEl('span', { class: 'quota-unavailable-text' }, doc);
      setText(emptyPill, t('unavailableQuota'));
      for (const child of [...pill.children]) {
        if (child !== emptyPill) child.remove();
      }
      if (emptyPill.parentNode !== pill) pill.appendChild(emptyPill);

      if (!emptyPop) emptyPop = createEl('div', { class: 'quota-pop-empty' }, doc);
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
      if (ringRef.wrap !== pillCursor) pill.insertBefore(ringRef.wrap, pillCursor);
      else pillCursor = pillCursor.nextElementSibling;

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
      if (popRef.block !== popCursor) popover.insertBefore(popRef.block, popCursor);
      else popCursor = popCursor.nextElementSibling;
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
    if (forceDom || (!doc.hidden && pop.isOpen())) {
      if (popGroups.size > 0) {
        for (const groupRef of popGroups.values()) {
          for (const rowRef of [groupRef.weekRow, groupRef.fiveRow]) {
            if (rowRef.row.hidden) continue;
            const resetAt = rowRef.numsEl.dataset.resetAt;
            const pctText = rowRef.numsEl.dataset.pct || '—';
            if (resetAt) setText(rowRef.numsEl, `${pctText} · ${language.countdown(resetAt, now, true)}`);
          }
        }
      } else {
        for (const el of popover.querySelectorAll<HTMLElement>('.quota-pop-nums[data-reset-at]')) {
          const resetAt = el.dataset.resetAt;
          const pctText = el.dataset.pct || '—';
          if (resetAt) setText(el, `${pctText} · ${language.countdown(resetAt, now, true)}`);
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
    isOpen: pop.isOpen,
    open: pop.open,
    close: () => pop.close(false),
    invalidate() {
      lastSig = null;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      pop.dispose();
      rings.clear();
      popGroups.clear();
      emptyPill = null;
      emptyPop = null;
      lastSig = null;
    },
  };
}
