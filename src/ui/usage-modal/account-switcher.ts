import type { LanguageCode, UsageAccountInfo, UsageSummarySnapshot } from '../../contracts/index.ts';
import { buildAccountOrderLookup, sortAccounts } from '../../shared/account-order.ts';
import { createAnchoredPopover } from '../shared/anchored-popover.ts';
import {
  buildUsageAccountIndexMap,
  extractAccountId,
  formatAccountPlaceholder,
} from '../shared/privacy.ts';
import { createDomNode, resolveUsageBridge } from './dom-shell.ts';
import { renderSubtitle } from './localize-modal.ts';
import type { UsageDomContext } from './types.ts';

type AccountEntry =
  | UsageAccountInfo
  | { id?: string; account?: string; accountKey?: string; name?: string; email?: string | null; primary?: boolean }
  | string;

type AccountDisplayKind = 'all' | 'vertex' | 'account';

interface FormattedAccountItem {
  id: string;
  kind: AccountDisplayKind;
  triggerLabel: string;
  title: string;
  subtitle: string | null;
  badge: string | null;
  monogram: string | null;
  tooltip: string;
}

export interface AccountSwitcherHandlers {
  onBeforeOpen?: () => void;
  onSwitchedUsage?: (usage: UsageSummarySnapshot) => void;
}

export interface AccountSwitcherController {
  sync(): Promise<void>;
  isOpen(): boolean;
  close(restore?: boolean): void;
  position(): void;
  dispose(): void;
}

const ICON_ALL_SVG =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.4 2.4 5.4 8 8.4l5.6-3L8 2.4Z"/><path d="m2.4 8.3 5.6 3 5.6-3"/><path d="m2.4 11.1 5.6 3 5.6-3"/></svg>';
const ICON_VERTEX_SVG =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.1 9.7 6.3 13.9 8 9.7 9.7 8 13.9 6.3 9.7 2.1 8 6.3 6.3 8 2.1Z"/></svg>';
const ICON_USER_SVG =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="5.5" r="2.6"/><path d="M3 13.4c.7-2.3 2.6-3.6 5-3.6s4.3 1.3 5 3.6"/></svg>';
const CHECK_SVG =
  '<svg class="account-check" viewBox="0 0 16 16" aria-hidden="true"><path d="m3 8 3 3 7-7"/></svg>';

const GENERIC_PROFILE_DIRS = new Set(['user-data', 'userdata', 'profile', 'profiles', 'data', 'default', 'home']);

function formatVertexAccount(
  raw: string,
  w: (cn: string, en: string) => string,
): Omit<FormattedAccountItem, 'id'> {
  const target = raw.slice('vertex:'.length).trim();
  const segments = target.split(/[/\\]+/).filter(Boolean);
  let instanceLabel = '';
  let compactPath: string | null = null;

  if (segments.length >= 2) {
    const last = segments[segments.length - 1];
    const parent = segments[segments.length - 2];
    const isGenericLast = GENERIC_PROFILE_DIRS.has(last.toLowerCase());
    const chosen = isGenericLast ? parent.replace(/^\.+/, '') || last : last;
    instanceLabel = chosen;
    const tail = segments.slice(-2).join('\\');
    compactPath = segments.length > 2 ? `…\\${tail}` : tail;
  } else if (segments.length === 1) {
    instanceLabel = segments[0];
    compactPath = w('Vertex AI 实例', 'Vertex AI profile');
  } else {
    compactPath = w('Vertex AI 实例', 'Vertex AI profile');
  }

  const label = instanceLabel ? `Vertex · ${instanceLabel}` : 'Vertex AI';
  return {
    kind: 'vertex',
    triggerLabel: label,
    title: label,
    subtitle: compactPath,
    badge: 'Vertex',
    monogram: null,
    tooltip: raw,
  };
}

function formatAccountItem(
  acc: AccountEntry,
  individualCount: number,
  w: (cn: string, en: string) => string,
  privacy: { hideAccountInfo: boolean; accountIndexMap: ReadonlyMap<string, number>; lang: LanguageCode },
): FormattedAccountItem {
  const id = extractAccountId(acc) || 'default';

  if (id === 'all') {
    const label = w('全部账号 (汇总)', 'All Accounts (Aggregated)');
    return {
      id,
      kind: 'all',
      triggerLabel: w('全部账号 (汇总)', 'All Accounts'),
      title: label,
      subtitle: null,
      badge: individualCount > 0 ? w(`${individualCount} 个账号`, `${individualCount} accts`) : null,
      monogram: null,
      tooltip: w('汇总全部已记录账号用量', 'Aggregated usage across all recorded accounts'),
    };
  }

  if (privacy.hideAccountInfo) {
    const idx = privacy.accountIndexMap.get(id);
    const label = formatAccountPlaceholder(idx, privacy.lang);
    const isPrimary = typeof acc !== 'string' && 'primary' in acc && acc.primary === true;
    return {
      id,
      kind: 'account',
      triggerLabel: label,
      title: label,
      subtitle: null,
      badge: isPrimary ? w('主', 'Primary') : null,
      monogram: idx ? String(idx) : null,
      tooltip: label,
    };
  }

  if (typeof acc === 'string') {
    if (acc.toLowerCase().startsWith('vertex:')) {
      return { id, ...formatVertexAccount(acc, w) };
    }
    const short = acc.length > 18 ? `${acc.slice(0, 16)}…` : acc;
    const monoMatch = acc.match(/[a-z0-9]/i);
    return {
      id,
      kind: 'account',
      triggerLabel: short,
      title: short,
      subtitle: null,
      badge: null,
      monogram: monoMatch ? monoMatch[0].toUpperCase() : null,
      tooltip: acc,
    };
  }

  const rawEmail = (acc.email || '').trim();
  const rawName = (acc.name || '').trim();
  const primaryCandidate = rawEmail || rawName || id;

  if (primaryCandidate.toLowerCase().startsWith('vertex:')) {
    return { id, ...formatVertexAccount(primaryCandidate, w) };
  }

  const hasDistinctName = Boolean(
    rawName &&
      rawEmail &&
      rawName.toLowerCase() !== rawEmail.toLowerCase() &&
      !rawName.toLowerCase().startsWith('vertex:'),
  );
  const monoMatch = primaryCandidate.match(/[a-z0-9]/i);
  const isPrimary = 'primary' in acc && acc.primary === true;

  return {
    id,
    kind: 'account',
    triggerLabel: primaryCandidate,
    title: primaryCandidate,
    subtitle: hasDistinctName ? rawName : null,
    badge: isPrimary ? w('主', 'Primary') : null,
    monogram: monoMatch ? monoMatch[0].toUpperCase() : null,
    tooltip: hasDistinctName ? `${rawName} (${rawEmail})` : primaryCandidate,
  };
}

export function createAccountSwitcherController(
  ctx: UsageDomContext,
  handlers: AccountSwitcherHandlers = {},
): AccountSwitcherController {
  const { $, dialog, view, page, options, state, w } = ctx;
  const pickerWrap = $('account-picker');
  const trigger = $<HTMLButtonElement>('account-switcher');
  const triggerIcon = $('account-switcher-icon');
  const triggerLabel = $('account-switcher-label');
  const menu = $('account-menu');

  let currentItems: FormattedAccountItem[] = [];
  let lastRawList: AccountEntry[] = [];
  let currentKey = 'all';
  let switching = false;
  let switchSeq = 0;
  let lastTriggerIconKind: AccountDisplayKind | '' = '';
  let openedByKeyboard = false;

  if (menu) menu.tabIndex = -1;

  const pop =
    trigger && menu
      ? createAnchoredPopover({
          trigger,
          popover: menu,
          doc: document,
          win: window,
          boundsEl: dialog,
          dismissRoot: view,
          closeOnScrollEl: page,
          align: 'right',
          gap: 7,
          margin: 12,
          flipBlock: true,
          fallbackWidth: 248,
          fallbackHeight: 220,
          clickMode: 'toggle',
          closeOnEscape: false,
          onBeforeOpen: () => {
            handlers.onBeforeOpen?.();
          },
          onOpen: () => {
            const viaKeyboard = openedByKeyboard;
            openedByKeyboard = false;
            if (viaKeyboard) {
              ((menu.querySelector('[role="option"][aria-selected="true"]') ||
                menu.querySelector('[role="option"]')) as HTMLElement | null)?.focus({ preventScroll: true });
            } else {
              menu.focus({ preventScroll: true });
            }
          },
        })
      : null;

  const setTriggerIcon = (kind: AccountDisplayKind): void => {
    if (!triggerIcon || lastTriggerIconKind === kind) return;
    lastTriggerIconKind = kind;
    triggerIcon.dataset.kind = kind;
    options.setMarkup(
      triggerIcon,
      kind === 'all' ? ICON_ALL_SVG : kind === 'vertex' ? ICON_VERTEX_SVG : ICON_USER_SVG,
    );
  };

  const syncSelectionState = (): void => {
    if (!trigger || !menu) return;
    const matched = currentItems.find((item) => item.id === currentKey) || currentItems[0];
    if (matched) {
      if (triggerLabel && triggerLabel.textContent !== matched.triggerLabel) {
        triggerLabel.textContent = matched.triggerLabel;
      }
      setTriggerIcon(matched.kind);
      trigger.dataset.accountValue = matched.id;
      trigger.title = matched.tooltip;
      const ariaText = `${w('切换账号', 'Switch account')} · ${matched.title}`;
      trigger.setAttribute('aria-label', ariaText);
    }
    menu.setAttribute('aria-label', w('选择账号', 'Select account'));
    for (const opt of menu.querySelectorAll<HTMLElement>('[role="option"]')) {
      opt.setAttribute('aria-selected', String(opt.dataset.value === currentKey));
    }
  };

  const renderMenuOptions = (items: readonly FormattedAccountItem[]): void => {
    if (!menu) return;
    const listSig = `${options.language.language}|${state.hideAccountInfo ? '1' : '0'}|${items
      .map((item) => `${item.id}\t${item.kind}\t${item.title}\t${item.subtitle || ''}\t${item.badge || ''}\t${item.monogram || ''}`)
      .join('\n')}`;
    if (menu.dataset.listSig === listSig) return;
    menu.dataset.listSig = listSig;

    const frag = document.createDocumentFragment();
    let addedDivider = false;

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const btn = createDomNode('button', `account-option is-${item.kind}`);
      btn.type = 'button';
      btn.dataset.value = item.id;
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', String(item.id === currentKey));
      btn.tabIndex = -1;
      btn.title = item.tooltip;

      const avatar = createDomNode('span', `account-avatar is-${item.kind}`);
      avatar.setAttribute('aria-hidden', 'true');
      if (item.kind === 'all') {
        options.setMarkup(avatar, ICON_ALL_SVG);
      } else if (item.kind === 'vertex') {
        options.setMarkup(avatar, ICON_VERTEX_SVG);
      } else if (item.monogram) {
        avatar.textContent = item.monogram;
      } else {
        options.setMarkup(avatar, ICON_USER_SVG);
      }

      const copy = createDomNode('span', 'account-option-copy');
      const titleEl = createDomNode('span', 'account-option-title', item.title);
      copy.append(titleEl);
      if (item.subtitle) {
        copy.append(createDomNode('span', 'account-option-sub', item.subtitle));
      }

      const trail = createDomNode('span', 'account-option-trail');
      if (item.badge) {
        trail.append(createDomNode('span', `account-badge is-${item.kind}`, item.badge));
      }
      const checkWrap = createDomNode('span', 'account-check-wrap');
      checkWrap.setAttribute('aria-hidden', 'true');
      options.setMarkup(checkWrap, CHECK_SVG);
      trail.append(checkWrap);

      btn.append(avatar, copy, trail);
      frag.append(btn);

      if (item.kind === 'all' && !addedDivider && i < items.length - 1) {
        addedDivider = true;
        const divider = createDomNode('div', 'account-menu-divider');
        divider.setAttribute('role', 'separator');
        frag.append(divider);
      }
    }

    menu.replaceChildren(frag);
  };

  const selectAccount = async (nextAccount: string): Promise<void> => {
    if (!nextAccount || state.disposed) return;
    const activeScope = state.value?.viewScope || state.value?.accountKey || currentKey;
    if (nextAccount === activeScope && !switching) return;
    const mySeq = ++switchSeq;
    currentKey = nextAccount;
    syncSelectionState();
    switching = true;
    if (trigger) trigger.setAttribute('aria-busy', 'true');
    const bridge = resolveUsageBridge(options);
    let directUsage: UsageSummarySnapshot | null = null;
    try {
      const res = await bridge?.switchAccount?.({ account: nextAccount, includeSnapshot: true });
      if (res && typeof res === 'object' && 'usage' in res && res.usage) {
        directUsage = res.usage;
      }
    } catch {
      // Ignore transient switch error and let fallback refresh reconcile state.
    }
    if (state.disposed || mySeq !== switchSeq) return;
    try {
      if (directUsage) {
        switching = false;
        if (trigger) trigger.setAttribute('aria-busy', 'false');
        handlers.onSwitchedUsage?.(directUsage);
      } else {
        await options.onRefresh();
      }
    } finally {
      if (mySeq === switchSeq) {
        switching = false;
        if (!state.disposed && trigger) trigger.setAttribute('aria-busy', 'false');
      }
    }
  };

  const onTriggerKeyDown = (event: KeyboardEvent): void => {
    if (!pop || !menu) return;
    if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) {
      event.preventDefault();
      if (!pop.isOpen()) {
        openedByKeyboard = true;
        pop.open();
      }
    }
  };

  const onMenuClick = (event: MouseEvent): void => {
    const opt = (event.target as Element | null)?.closest<HTMLElement>('.account-option');
    if (!opt || opt.dataset.value == null) return;
    const next = opt.dataset.value;
    pop?.close(true);
    void selectAccount(next);
  };

  const onMenuKeyDown = (event: KeyboardEvent): void => {
    if (!menu) return;
    const optionEls = [...menu.querySelectorAll<HTMLElement>('.account-option')];
    const index = optionEls.indexOf(view.activeElement as HTMLElement);
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      pop?.close(true);
      return;
    }
    if (event.key === 'Tab') {
      pop?.close(false);
      return;
    }
    if (!optionEls.length) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      if (index < 0) {
        const activeIdx = optionEls.findIndex((el) => el.getAttribute('aria-selected') === 'true');
        const start = activeIdx >= 0 ? activeIdx : 0;
        optionEls[(start + delta + optionEls.length) % optionEls.length]?.focus({ preventScroll: true });
        return;
      }
      optionEls[(index + delta + optionEls.length) % optionEls.length]?.focus({ preventScroll: true });
    } else if (event.key === 'Home') {
      event.preventDefault();
      optionEls[0]?.focus({ preventScroll: true });
    } else if (event.key === 'End') {
      event.preventDefault();
      optionEls.at(-1)?.focus({ preventScroll: true });
    }
  };

  trigger?.addEventListener('keydown', onTriggerKeyDown);
  menu?.addEventListener('click', onMenuClick);
  menu?.addEventListener('keydown', onMenuKeyDown);

  const sync = async (): Promise<void> => {
    if (!trigger || !menu) return;
    const bridge = resolveUsageBridge(options);
    let list: AccountEntry[] | null = null;

    if (state.value?.accounts && Array.isArray(state.value.accounts)) {
      list = state.value.accounts;
    } else if (bridge?.getAccounts && state.lastAccQueryKey !== state.value?.accountKey) {
      state.lastAccQueryKey = state.value?.accountKey || '';
      try {
        const res = await bridge.getAccounts();
        list = Array.isArray(res) ? res : res?.accounts || [];
      } catch {
        // Keep existing options if bridge call fails transiently.
      }
    } else if (!bridge?.getAccounts) {
      list = [];
    } else if (lastRawList.length > 0) {
      list = lastRawList;
    } else {
      syncSelectionState();
      return;
    }

    if (state.disposed) return;
    if (!list || !list.length) list = [state.value?.viewScope || state.value?.accountKey || 'default'];
    lastRawList = list;
    currentKey = state.value?.viewScope || 'all';

    const shouldHide = list.length <= 1;
    if (pickerWrap) pickerWrap.hidden = shouldHide;
    trigger.hidden = shouldHide;
    if (shouldHide) pop?.close(false);
    renderSubtitle(ctx);

    const orderedList = sortAccounts(
      list,
      buildAccountOrderLookup(state.value?.accounts, state.value?.userMeta),
    );
    const individualCount = orderedList.filter((entry) => {
      const entryId = extractAccountId(entry) || 'default';
      return entryId !== 'all';
    }).length;

    const accountIndexMap = state.hideAccountInfo
      ? buildUsageAccountIndexMap(state.value, orderedList)
      : new Map<string, number>();
    const privacyOpt = {
      hideAccountInfo: state.hideAccountInfo,
      accountIndexMap,
      lang: options.language.language,
    };
    currentItems = orderedList.map((acc) => formatAccountItem(acc, individualCount, w, privacyOpt));
    renderMenuOptions(currentItems);
    syncSelectionState();
  };

  return {
    sync,
    isOpen: () => Boolean(pop?.isOpen()),
    close: (restore = false) => pop?.close(restore),
    position: () => pop?.position(),
    dispose() {
      pop?.dispose();
      trigger?.removeEventListener('keydown', onTriggerKeyDown);
      menu?.removeEventListener('click', onMenuClick);
      menu?.removeEventListener('keydown', onMenuKeyDown);
      currentItems = [];
    },
  };
}
