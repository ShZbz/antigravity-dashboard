import type { HostThemeConfig } from '../../contracts/index.ts';
import { createEl, setAttr } from '../../shared/dom.ts';
import { createQuotaRingsController, type QuotaRingsController } from '../shared/quota-rings.ts';
import quotaRingsCss from '../shared/quota-rings.css';
import { isElementVisible } from './composer-matchers.ts';
import headerQuotaCss from './header-quota.css';
import type { WidgetLanguage, WidgetMetricsSnapshot, WidgetThemeController, WidgetThemeFactory } from './types.ts';

export const HEADER_QUOTA_CONTAINER_ID = 'ag-pulse-header-quota';

const OWN_SIDECAR_ID = 'antigravity-pulse/panel';
const OWN_PANEL_TITLE = 'Antigrative Dashboard';
const OWN_SIDECAR_SLOT_SELECTOR = `[data-testid="sidecar-iframe-slot"][data-sidecar-id="${OWN_SIDECAR_ID}"],[data-testid="sidecar-iframe-slot"][data-sidecar-id$="/${OWN_SIDECAR_ID}"]`;
const SIDECAR_IFRAME_SELECTOR = 'iframe[data-testid="sidecar-iframe"]';
const SLIDE_TRANSITION_PROPERTIES = new Set([
  'width',
  'max-width',
  'flex-basis',
  'transform',
  'margin',
  'margin-left',
  'margin-right',
  'inset',
  'left',
  'right',
]);

export interface HeaderQuotaAnchor {
  container: HTMLElement;
  before: Element | null;
  gapPx: number;
  kind: 'toolbar' | 'aux';
}

export interface OwnSidebarVisibilityCache {
  slotEl: HTMLElement | null;
  iframeEl: HTMLIFrameElement | null;
  multiple: boolean;
  scanned: boolean;
  dirty: boolean;
}

function createOwnSidebarCache(): OwnSidebarVisibilityCache {
  return {
    slotEl: null,
    iframeEl: null,
    multiple: false,
    scanned: false,
    dirty: true,
  };
}

function matchesOwnSidecarId(id: string | null | undefined): boolean {
  return Boolean(id && (id === OWN_SIDECAR_ID || id.endsWith(`/${OWN_SIDECAR_ID}`)));
}

function matchesOwnIframe(frame: HTMLIFrameElement): boolean {
  const closestId = frame.closest('[data-sidecar-id]')?.getAttribute('data-sidecar-id') || '';
  const src = frame.getAttribute('src') || '';
  return (
    matchesOwnSidecarId(closestId) ||
    frame.title === OWN_PANEL_TITLE ||
    /^plugin:\/\/antigravity-pulse--panel\b/i.test(src)
  );
}

function isCachedOwnSlotValid(slotEl: HTMLElement | null): slotEl is HTMLElement {
  return Boolean(
    slotEl?.isConnected &&
      slotEl.getAttribute('data-testid') === 'sidecar-iframe-slot' &&
      matchesOwnSidecarId(slotEl.getAttribute('data-sidecar-id')),
  );
}

function isCachedOwnIframeValid(
  iframeEl: HTMLIFrameElement | null,
  slotEl: HTMLElement | null,
): iframeEl is HTMLIFrameElement {
  if (!iframeEl?.isConnected) return false;
  if (slotEl) {
    return isCachedOwnSlotValid(slotEl) && slotEl.contains(iframeEl);
  }
  return matchesOwnIframe(iframeEl);
}

function isVisiblyInViewport(el: Element, win: Window = window): boolean {
  if (!el.isConnected || el.closest('[hidden],[inert]')) return false;
  const cs = getComputedStyle(el);
  if (cs.display === 'none' || cs.visibility !== 'visible' || parseFloat(cs.opacity) <= 0.05) {
    return false;
  }
  const rect = el.getBoundingClientRect();
  let left = Math.max(0, rect.left);
  let top = Math.max(0, rect.top);
  let right = Math.min(win.innerWidth, rect.right);
  let bottom = Math.min(win.innerHeight, rect.bottom);
  if (right - left <= 40 || bottom - top <= 40) return false;

  for (let p = el.parentElement; p && p !== el.ownerDocument?.documentElement; p = p.parentElement) {
    const pcs = getComputedStyle(p);
    if (pcs.display === 'none' || pcs.visibility === 'hidden' || parseFloat(pcs.opacity) <= 0.05) {
      return false;
    }
    if (/(?:hidden|clip|scroll|auto)/.test(`${pcs.overflowX} ${pcs.overflowY}`)) {
      const pr = p.getBoundingClientRect();
      left = Math.max(left, pr.left);
      top = Math.max(top, pr.top);
      right = Math.min(right, pr.right);
      bottom = Math.min(bottom, pr.bottom);
      if (right - left <= 40 || bottom - top <= 40) return false;
    }
  }
  return true;
}

/**
 * Returns true ONLY when the right auxiliary side panel is currently open
 * and visibly displaying THIS plugin's sidecar panel (`antigravity-pulse/panel`).
 * Returns false when the side panel is closed or showing any other tab/plugin.
 *
 * When `cache` is provided, performs an O(1) check on cached connected elements
 * first and only falls back to `document.querySelectorAll` when invalidated or
 * disconnected.
 */
export function isOwnSidebarPanelVisible(
  doc: Document = document,
  win: Window = window,
  cache?: OwnSidebarVisibilityCache,
): boolean {
  if (cache && !cache.dirty && cache.scanned && !cache.multiple) {
    if (cache.iframeEl) {
      if (isCachedOwnIframeValid(cache.iframeEl, cache.slotEl)) {
        return isVisiblyInViewport(cache.iframeEl, win);
      }
    } else if (cache.slotEl) {
      if (isCachedOwnSlotValid(cache.slotEl)) {
        const childIframe =
          cache.slotEl.childElementCount !== 0
            ? cache.slotEl.querySelector<HTMLIFrameElement>('iframe[data-testid="sidecar-iframe"], iframe')
            : null;
        if (childIframe) {
          cache.iframeEl = childIframe;
          return isVisiblyInViewport(childIframe, win);
        }
        return isVisiblyInViewport(cache.slotEl, win);
      }
    } else {
      return false;
    }
  }

  let firstSlot: HTMLElement | null = null;
  let firstIframe: HTMLIFrameElement | null = null;
  let matchCount = 0;

  const slots = doc.querySelectorAll<HTMLElement>(OWN_SIDECAR_SLOT_SELECTOR);
  for (const slot of slots) {
    matchCount++;
    const iframe = slot.querySelector<HTMLIFrameElement>('iframe[data-testid="sidecar-iframe"], iframe');
    if (!firstSlot && !firstIframe) {
      firstSlot = slot;
      firstIframe = iframe;
    }
    if (iframe) {
      if (isVisiblyInViewport(iframe, win)) {
        if (cache) {
          cache.slotEl = slot;
          cache.iframeEl = iframe;
          cache.multiple = slots.length > 1;
          cache.scanned = true;
          cache.dirty = false;
        }
        return true;
      }
    } else if (isVisiblyInViewport(slot, win)) {
      if (cache) {
        cache.slotEl = slot;
        cache.iframeEl = null;
        cache.multiple = slots.length > 1;
        cache.scanned = true;
        cache.dirty = false;
      }
      return true;
    }
  }

  const iframes = doc.querySelectorAll<HTMLIFrameElement>(SIDECAR_IFRAME_SELECTOR);
  for (const frame of iframes) {
    if (!matchesOwnIframe(frame)) continue;
    const owningSlot = frame.closest<HTMLElement>('[data-testid="sidecar-iframe-slot"]');
    if (owningSlot && owningSlot === firstSlot && frame === firstIframe) {
      continue;
    }
    matchCount++;
    if (!firstSlot && !firstIframe) {
      firstSlot = owningSlot;
      firstIframe = frame;
    }
    if (isVisiblyInViewport(frame, win)) {
      if (cache) {
        cache.slotEl = owningSlot;
        cache.iframeEl = frame;
        cache.multiple = matchCount > 1;
        cache.scanned = true;
        cache.dirty = false;
      }
      return true;
    }
  }

  if (cache) {
    cache.slotEl = firstSlot;
    cache.iframeEl = firstIframe;
    cache.multiple = matchCount > 1;
    cache.scanned = true;
    cache.dirty = false;
  }
  return false;
}

/**
 * Finds the best top-right header anchor in Antigravity Desktop:
 * 1. Primary: visible `[data-testid="pane-titlebar-toolbar"]` in the top bar (prepended before native actions)
 * 2. Fallback: flex container holding `button[data-testid="toggle-aux-sidebar"]` (inserted immediately left of it)
 */
export function findHeaderQuotaAnchor(doc: Document = document): HeaderQuotaAnchor | null {
  const toolbars = Array.from(doc.querySelectorAll<HTMLElement>('[data-testid="pane-titlebar-toolbar"]')).filter(
    (el) => {
      if (!isElementVisible(el)) return false;
      const r = el.getBoundingClientRect();
      return r.top >= 10 && r.top <= 96 && r.height >= 20 && r.width >= 20;
    },
  );
  if (toolbars.length > 0) {
    toolbars.sort((a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right);
    const toolbar = toolbars[0];
    const firstNativeChild =
      Array.from(toolbar.children).find(
        (child) => child.id !== HEADER_QUOTA_CONTAINER_ID && isElementVisible(child),
      ) ?? null;
    return {
      container: toolbar,
      before: firstNativeChild,
      gapPx: firstNativeChild ? 6 : 0,
      kind: 'toolbar',
    };
  }

  const auxButtons = Array.from(doc.querySelectorAll<HTMLElement>('button[data-testid="toggle-aux-sidebar"]')).filter(
    (btn) => {
      if (!isElementVisible(btn)) return false;
      const r = btn.getBoundingClientRect();
      return r.top >= 10 && r.top <= 96 && r.height >= 20;
    },
  );
  if (auxButtons.length > 0) {
    auxButtons.sort((a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right);
    const auxBtn = auxButtons[0];
    const parent = auxBtn.parentElement;
    if (parent && ['flex', 'inline-flex'].includes(getComputedStyle(parent).display)) {
      return {
        container: parent,
        before: auxBtn,
        gapPx: 4,
        kind: 'aux',
      };
    }
  }

  return null;
}

export interface HeaderQuotaOptions {
  theme: WidgetThemeFactory;
  language: WidgetLanguage;
  initialEnabled?: boolean;
  onExpiredRefresh: () => void;
}

export class HeaderQuotaController {
  private readonly theme: WidgetThemeFactory;
  private readonly language: WidgetLanguage;
  private readonly onExpiredRefresh: () => void;

  private host: HTMLElement | null = null;
  private root: ShadowRoot | null = null;
  private innerEl: HTMLElement | null = null;
  private pillEl: HTMLButtonElement | null = null;
  private popoverEl: HTMLElement | null = null;
  private themeController: WidgetThemeController | null = null;
  private rings: QuotaRingsController | null = null;
  private auxResizeObserver: ResizeObserver | null = null;
  private observedAuxTarget: Element | null = null;
  private observedOwnSlotTarget: Element | null = null;
  private auxTargetDirty = true;
  private readonly ownSidebarCache: OwnSidebarVisibilityCache = createOwnSidebarCache();
  private readonly sidebarTargets: [Element | null, Element | null] = [null, null];
  private slideCheckTimer: ReturnType<typeof setTimeout> | null = null;
  private transitionListenersBound = false;

  private enabledByPreference: boolean;
  private enabledGlobally = true;
  private hidden = false;
  private lastHiddenReason: string | null | undefined = undefined;
  private anchorContainer: HTMLElement | null = null;
  private anchorBefore: Element | null = null;
  private anchorKind: 'toolbar' | 'aux' | null = null;
  private hasRenderedQuota = false;
  private lastData: WidgetMetricsSnapshot | null = null;
  private lastHostTheme: HostThemeConfig | undefined;
  private disposed = false;

  constructor(options: HeaderQuotaOptions) {
    this.theme = options.theme;
    this.language = options.language;
    this.onExpiredRefresh = options.onExpiredRefresh;
    this.enabledByPreference = options.initialEnabled ?? true;
  }

  get node(): HTMLElement | null {
    return this.host;
  }

  get isConnected(): boolean {
    return Boolean(this.host?.isConnected);
  }

  get isHidden(): boolean {
    return this.hidden;
  }

  getSidebarTargets(): readonly (Element | null)[] {
    this.sidebarTargets[0] = this.observedAuxTarget;
    this.sidebarTargets[1] = this.ownSidebarCache.slotEl;
    return this.sidebarTargets;
  }

  invalidateSidebarCache(): void {
    this.ownSidebarCache.dirty = true;
    this.auxTargetDirty = true;
  }

  private hasConnectedOwnTarget(): boolean {
    return (
      isCachedOwnIframeValid(this.ownSidebarCache.iframeEl, this.ownSidebarCache.slotEl) ||
      isCachedOwnSlotValid(this.ownSidebarCache.slotEl)
    );
  }

  private ensureDom(): void {
    if (this.host && this.root && this.rings) return;
    const host = createEl('div', { id: HEADER_QUOTA_CONTAINER_ID, lang: this.language.language });
    const root = host.attachShadow({ mode: 'open' });

    const styleEl = document.createElement('style');
    styleEl.textContent = `${this.theme.shadowCss()}\n${quotaRingsCss}\n${headerQuotaCss}`;

    const inner = createEl('div', { class: 'header-quota-inner' });
    const pill = createEl('button', {
      class: 'quota-rings-pill',
      id: 'header-quota-pill',
      type: 'button',
      'aria-haspopup': 'dialog',
      'aria-expanded': 'false',
      'aria-controls': 'header-quota-popover',
      'aria-label': this.language.t('quotaRingsLabel'),
    });
    pill.append(createEl('span', { class: 'quota-unavailable-text', text: this.language.t('loadingQuota') }));

    const popover = createEl('div', {
      id: 'header-quota-popover',
      class: 'quota-popover-card',
      popover: 'manual',
      role: 'dialog',
      'aria-label': this.language.t('quotaRingsLabel'),
    });

    inner.append(pill);
    root.append(styleEl, inner, popover);

    this.host = host;
    this.root = root;
    this.innerEl = inner;
    this.pillEl = pill;
    this.popoverEl = popover;
    this.rings = createQuotaRingsController({
      pill,
      popover,
      language: this.language,
      doc: document,
      win: window,
      onBeforeOpen: () => this.tick(true),
    });
  }

  private readonly onSlideTransition = (event: TransitionEvent): void => {
    if (this.disposed || !this.host?.isConnected) return;
    if (!SLIDE_TRANSITION_PROPERTIES.has(event.propertyName)) return;
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;

    const aux = this.observedAuxTarget?.isConnected ? this.observedAuxTarget : null;
    const slot = this.ownSidebarCache.slotEl?.isConnected ? this.ownSidebarCache.slotEl : null;

    let isSidebarSlide = false;
    if (aux && (target === aux || aux.contains(target) || target.contains(aux))) {
      isSidebarSlide = true;
    } else if (slot && (target === slot || slot.contains(target) || target.contains(slot))) {
      isSidebarSlide = true;
    } else if (!aux && !slot) {
      isSidebarSlide = Boolean(
        target.closest('[data-testid="aux-pane-split"],[data-testid="sidecar-iframe-slot"]') ||
          target.querySelector('[data-testid="sidecar-iframe-slot"]'),
      );
    } else {
      return;
    }

    if (!isSidebarSlide) return;
    if (!this.hasConnectedOwnTarget()) {
      this.ownSidebarCache.dirty = true;
    }
    this.syncVisibility();
    if (event.type === 'transitionrun') {
      if (this.slideCheckTimer) clearTimeout(this.slideCheckTimer);
      this.slideCheckTimer = setTimeout(() => {
        this.slideCheckTimer = null;
        if (!this.disposed) {
          if (!this.hasConnectedOwnTarget()) {
            this.ownSidebarCache.dirty = true;
          }
          this.syncVisibility();
        }
      }, 120);
    }
  };

  private bindTransitionListeners(): void {
    if (this.transitionListenersBound) return;
    this.transitionListenersBound = true;
    document.addEventListener('transitionrun', this.onSlideTransition, true);
    document.addEventListener('transitionend', this.onSlideTransition, true);
  }

  private unbindTransitionListeners(): void {
    if (!this.transitionListenersBound) return;
    this.transitionListenersBound = false;
    document.removeEventListener('transitionrun', this.onSlideTransition, true);
    document.removeEventListener('transitionend', this.onSlideTransition, true);
    if (this.slideCheckTimer) {
      clearTimeout(this.slideCheckTimer);
      this.slideCheckTimer = null;
    }
  }

  private ensureAuxResizeObserver(): ResizeObserver | null {
    if (typeof ResizeObserver !== 'function') return null;
    if (!this.auxResizeObserver) {
      this.auxResizeObserver = new ResizeObserver((entries) => {
        if (this.disposed) return;
        const hitAux = entries.some((entry) => entry.target === this.observedAuxTarget);
        if (hitAux && !this.hasConnectedOwnTarget()) {
          this.ownSidebarCache.dirty = true;
        }
        this.syncVisibility();
      });
    }
    return this.auxResizeObserver;
  }

  private syncOwnSlotObserver(): void {
    const observer = this.ensureAuxResizeObserver();
    if (!observer) return;
    const slot = this.ownSidebarCache.slotEl;
    const next = slot?.isConnected && slot !== this.observedAuxTarget ? slot : null;
    if (next === this.observedOwnSlotTarget) return;
    if (this.observedOwnSlotTarget) observer.unobserve(this.observedOwnSlotTarget);
    this.observedOwnSlotTarget = next;
    if (next) observer.observe(next);
  }

  private observeAuxSplit(allowFastPath = false): void {
    const observer = this.ensureAuxResizeObserver();
    if (!observer) return;
    if (
      allowFastPath &&
      !this.auxTargetDirty &&
      (this.observedAuxTarget === null || this.observedAuxTarget.isConnected)
    ) {
      return;
    }
    const target = document.querySelector('[data-testid="aux-pane-split"]');
    this.auxTargetDirty = false;
    if (target === this.observedAuxTarget) return;
    if (this.observedAuxTarget) observer.unobserve(this.observedAuxTarget);
    this.observedAuxTarget = target;
    if (target) observer.observe(target);
    this.syncOwnSlotObserver();
  }

  private isAnchorStillValid(): boolean {
    const host = this.host;
    const container = this.anchorContainer;
    if (!host || !container || !host.isConnected || host.parentElement !== container) return false;
    if (!isElementVisible(container)) return false;
    if (this.anchorKind === 'aux') {
      return Boolean(this.anchorBefore?.isConnected && host.nextElementSibling === this.anchorBefore);
    }
    if (this.anchorKind === 'toolbar') {
      // Ensure no new visible native button was prepended ahead of us.
      for (let prev = host.previousElementSibling; prev; prev = prev.previousElementSibling) {
        if (isElementVisible(prev)) return false;
      }
      return true;
    }
    return false;
  }

  mount(allowFastPath = false): boolean {
    if (this.disposed) return false;
    if (this.isAnchorStillValid()) {
      this.observeAuxSplit(allowFastPath);
      this.bindTransitionListeners();
      this.syncVisibility();
      return true;
    }

    const anchor = findHeaderQuotaAnchor(document);
    if (!anchor) {
      this.unmount();
      return false;
    }

    this.ensureDom();
    const host = this.host!;
    const gapVal = `${anchor.gapPx}px`;
    if (host.style.getPropertyValue('--header-quota-gap') !== gapVal) {
      host.style.setProperty('--header-quota-gap', gapVal);
    }
    setAttr(host, 'data-anchor', anchor.kind);

    const alreadyPlaced =
      host.isConnected &&
      host.parentElement === anchor.container &&
      (anchor.before ? host.nextElementSibling === anchor.before : host.nextElementSibling === null);

    if (!alreadyPlaced) {
      if (anchor.before && anchor.before.parentElement === anchor.container) {
        anchor.container.insertBefore(host, anchor.before);
      } else {
        anchor.container.append(host);
      }
      this.themeController?.dispose();
      this.themeController = this.theme.attach(host, { embedded: true });
      if (this.lastHostTheme) this.themeController.setHostTheme(this.lastHostTheme);
    }

    this.anchorContainer = anchor.container;
    this.anchorBefore = anchor.before;
    this.anchorKind = anchor.kind;

    this.observeAuxSplit(false);
    this.bindTransitionListeners();
    this.syncVisibility();
    if (!alreadyPlaced && this.lastData) {
      this.render(this.lastData);
    }
    return true;
  }

  private unmount(): void {
    this.auxResizeObserver?.disconnect();
    this.observedAuxTarget = null;
    this.observedOwnSlotTarget = null;
    this.auxTargetDirty = true;
    this.ownSidebarCache.slotEl = null;
    this.ownSidebarCache.iframeEl = null;
    this.ownSidebarCache.multiple = false;
    this.ownSidebarCache.scanned = false;
    this.ownSidebarCache.dirty = true;
    this.sidebarTargets[0] = null;
    this.sidebarTargets[1] = null;
    this.anchorContainer = null;
    this.anchorBefore = null;
    this.anchorKind = null;
    this.lastHiddenReason = undefined;
    this.unbindTransitionListeners();
    if (!this.host) return;
    this.rings?.dispose();
    this.themeController?.dispose();
    this.host.remove();
    this.rings = null;
    this.themeController = null;
    this.host = null;
    this.root = null;
    this.innerEl = null;
    this.pillEl = null;
    this.popoverEl = null;
  }

  syncVisibility(): void {
    if (!this.host || !this.innerEl) return;
    const ownSidebarOpen = isOwnSidebarPanelVisible(document, window, this.ownSidebarCache);
    this.syncOwnSlotObserver();
    const shouldHide = !this.enabledByPreference || !this.enabledGlobally || ownSidebarOpen;
    const reason = !this.enabledByPreference
      ? 'preference'
      : !this.enabledGlobally
        ? 'disabled'
        : ownSidebarOpen
          ? 'sidebar'
          : null;
    if (this.lastHiddenReason !== undefined && this.hidden === shouldHide && this.lastHiddenReason === reason) {
      return;
    }
    this.hidden = shouldHide;
    this.lastHiddenReason = reason;
    setAttr(this.host, 'data-hidden', shouldHide ? 'true' : 'false');
    setAttr(this.host, 'data-hidden-reason', reason);
    setAttr(this.host, 'aria-hidden', shouldHide ? 'true' : null);
    this.innerEl.inert = shouldHide;
    if (shouldHide) {
      this.rings?.close();
    }
  }

  setPreferenceEnabled(enabled: boolean): void {
    if (this.enabledByPreference === enabled) return;
    this.enabledByPreference = enabled;
    this.syncVisibility();
  }

  setGlobalEnabled(enabled: boolean): void {
    if (this.enabledGlobally === enabled) return;
    this.enabledGlobally = enabled;
    this.syncVisibility();
  }

  setHostTheme(hostTheme: HostThemeConfig | undefined): void {
    this.lastHostTheme = hostTheme;
    this.themeController?.setHostTheme(hostTheme);
  }

  render(data: WidgetMetricsSnapshot | null): void {
    this.lastData = data;
    if (!data) return;
    this.setGlobalEnabled(data.enabled !== false);
    if (!this.rings) return;
    const groups = data.groups || [];
    // Preserve last rendered account quota across transient conversation resets
    // (`syncConversation` seeds an offline empty placeholder before the next RPC resolves).
    if (data.connection === 'offline' && groups.length === 0 && !data.error && this.hasRenderedQuota) {
      this.syncVisibility();
      return;
    }
    const serverOffset = this.computeServerOffset(data.serverTime);
    this.rings.render(groups, serverOffset);
    if (groups.length > 0) this.hasRenderedQuota = true;
    this.syncVisibility();
  }

  localize(): void {
    if (!this.host) return;
    setAttr(this.host, 'lang', this.language.language);
    this.rings?.invalidate();
    if (this.lastData) {
      this.render(this.lastData);
    } else if (this.pillEl && this.popoverEl) {
      const label = this.language.t('quotaRingsLabel');
      setAttr(this.pillEl, 'aria-label', label);
      setAttr(this.pillEl, 'title', label);
      setAttr(this.popoverEl, 'aria-label', label);
      const loadingEl = this.pillEl.querySelector('.quota-unavailable-text');
      if (loadingEl) loadingEl.textContent = this.language.t('loadingQuota');
    }
  }

  tick(forceDom = false): void {
    if (!this.rings || !this.lastData || this.hidden) return;
    const serverOffset = this.computeServerOffset(this.lastData.serverTime);
    this.rings.updateCountdowns({
      groups: this.lastData.groups || [],
      serverOffset,
      isLive: this.lastData.connection === 'live',
      onExpiredRefresh: this.onExpiredRefresh,
      forceDom,
    });
  }

  private computeServerOffset(serverTime: string | undefined): number {
    if (!serverTime) return 0;
    const parsed = Date.parse(serverTime);
    return Number.isFinite(parsed) ? parsed - Date.now() : 0;
  }

  dispose(): void {
    this.disposed = true;
    this.unmount();
    this.auxResizeObserver = null;
    this.lastData = null;
  }
}
