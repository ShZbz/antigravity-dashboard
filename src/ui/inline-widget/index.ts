import type {
  CostPreferences,
  HostPrivacyConfig,
  InlineCardKey,
  InlineCardVisibility,
  PreferencesSnapshot,
  PreferencesState,
  QuotaGroup,
} from '../../contracts/index.ts';
import {
  DEFAULT_COST_CURRENCY,
  DEFAULT_COST_EXCHANGE_RATE,
  inlineCardsSignature,
  resolveCostCurrency,
  resolveCostExchangeRate,
  resolveCustomModelPrices,
  resolveFontScale,
  resolveHeaderQuotaVisible,
  resolveInlineCardVisibility,
} from '../../contracts/preferences.ts';
import { setMarkup as sharedSetMarkup } from '../../shared/dom.ts';
import { customModelPricesSignature } from '../../shared/pricing.ts';
import { CardInteractionController } from './card-interactions.ts';
import {
  localizeWidgetTree,
  parkUsageModalNode,
  prepareComposerMatch,
  reattachWidgetNode,
} from './cards.ts';
import {
  captureNative,
  findComposer,
  nativeComfortable,
  openHostSidebar,
  reserveNativeSpace,
  resolveConversationId,
} from './composer-probe.ts';
import { DensityMotionController } from './density-motion.ts';
import { HeaderQuotaController } from './header-quota.ts';
import {
  connectWidgetPreferences,
  LanguageGuideController,
  localGet,
  localSet,
  observeComposerElements,
} from './language-guide.ts';
import { bindHostLifecycleListeners, mountWidgetShadowDom, renderWidgetTree } from './mount-dom.ts';
import { WidgetPollingState } from './polling-state.ts';
import { createDefaultCostPreferences } from './speed-card.ts';
import type {
  ComposerMatch,
  UpdateMenuHandle,
  UsageDashboardHandle,
  WidgetBridgeApi,
  WidgetThemeController,
  WidgetWindow,
} from './types.ts';

declare const __agPulseSelf: (() => void) | undefined;

interface RevisionedPrefSlot<T> {
  get: () => T;
  apply: (prefs: PreferencesSnapshot | null | undefined) => {
    accepted: boolean;
    changed: boolean;
    value: T;
  };
}

function createRevisionedPrefSlot<T>(spec: {
  storageKey: string;
  parse: (raw: string | null) => T;
  serialize: (value: T) => string;
  signature: (value: T) => string;
  hasKeys: (prefs: PreferencesState) => boolean;
  extract: (prefs: PreferencesState, current: T) => T;
}): RevisionedPrefSlot<T> {
  let value = spec.parse(localGet(spec.storageKey));
  let sig = spec.signature(value);
  let lastRevision = -1;
  return {
    get: () => value,
    apply: (prefs) => {
      if (!prefs || typeof prefs !== 'object' || 'error' in prefs || !spec.hasKeys(prefs)) {
        return { accepted: false, changed: false, value };
      }
      const rev = typeof prefs.revision === 'number' ? prefs.revision : null;
      if (rev !== null && rev < lastRevision) {
        return { accepted: false, changed: false, value };
      }
      if (rev !== null) lastRevision = rev;
      const next = spec.extract(prefs, value);
      const nextSig = spec.signature(next);
      const changed = nextSig !== sig;
      value = next;
      sig = nextSig;
      localSet(spec.storageKey, spec.serialize(value));
      return { accepted: true, changed, value };
    },
  };
}

export default function installAgPulseInlineWidget(): void {
  const win = window as WidgetWindow;
  if (win.__agPulseInlineInstalled) return;
  if (!document.documentElement) {
    const retry = typeof __agPulseSelf === 'function' ? __agPulseSelf : installAgPulseInlineWidget;
    document.addEventListener('DOMContentLoaded', retry, { once: true });
    return;
  }
  const rawHost = win.agPulseHost;
  if (!rawHost || !win.__agPulseI18nFactory || !win.__agPulseThemeFactory) return;
  const bridgeHost: WidgetBridgeApi = rawHost;

  const language = win.__agPulseI18nFactory(localGet('ag-pulse-language'));
  const theme = win.__agPulseThemeFactory();
  const surface = win.__agPulseSurface;
  const setMarkup = (element: Element | ShadowRoot, markup: string): void => {
    if (surface?.setMarkup) surface.setMarkup(element, markup);
    else sharedSetMarkup(element, markup);
  };
  win.__agPulseInlineInstalled = true;

  let node: HTMLElement | null = null;
  let root: ShadowRoot | null = null;
  let resizeObserver: ResizeObserver | null = null;
  let themeController: WidgetThemeController | null = null;
  let chosen = localGet('ag-pulse-group');
  let group: QuotaGroup | undefined;
  let composer: ComposerMatch | null = null;
  let composerDirty = true;
  let pendingDirtyComposer = false;
  let pendingForceFit = false;
  let pendingRenderForceFit = false;
  let layoutFrame: number | null = null;
  let usageDashboard: UsageDashboardHandle | null = null;
  let updateMenu: UpdateMenuHandle | null = null;
  let pendingUsageOpen: Promise<void> | null = null;
  let pendingUsageFactoryLoad: Promise<boolean> | null = null;
  let latestPreferences: PreferencesSnapshot | null = null;
  let latestPrivacy: HostPrivacyConfig | null = null;
  let inlineFontScale = resolveFontScale(localGet('ag-pulse-inline-font-scale'));
  const applyInlineFontScale = (scale: unknown): boolean => {
    const next = resolveFontScale(scale);
    const changed = next !== inlineFontScale;
    inlineFontScale = next;
    localSet('ag-pulse-inline-font-scale', String(inlineFontScale));
    node?.style.setProperty('--pulse-inline-font-scale', String(inlineFontScale));
    if (changed) pendingRenderForceFit = true;
    return changed;
  };
  const cardVisibilitySlot = createRevisionedPrefSlot<InlineCardVisibility>({
    storageKey: 'ag-pulse-inline-cards',
    parse: (raw) => {
      if (!raw) return resolveInlineCardVisibility(null);
      try {
        return resolveInlineCardVisibility(JSON.parse(raw) as Partial<Record<InlineCardKey, unknown>>);
      } catch {
        return resolveInlineCardVisibility(null);
      }
    },
    serialize: (value) => JSON.stringify(value),
    signature: inlineCardsSignature,
    hasKeys: (prefs) =>
      'inlineShowSpeed' in prefs || 'inlineShowCache' in prefs || 'inlineShowContext' in prefs,
    extract: (prefs) => resolveInlineCardVisibility(prefs),
  });
  const headerQuotaSlot = createRevisionedPrefSlot<boolean>({
    storageKey: 'ag-pulse-header-quota',
    parse: (raw) => (raw === 'false' ? false : true),
    serialize: (value) => String(value),
    signature: (value) => String(value),
    hasKeys: (prefs) => 'inlineShowHeaderQuota' in prefs,
    extract: (prefs) => resolveHeaderQuotaVisible(prefs.inlineShowHeaderQuota, true),
  });
  const costPrefsSlot = createRevisionedPrefSlot<CostPreferences>({
    storageKey: 'ag-pulse-cost-prefs',
    parse: (raw) => {
      if (!raw) return createDefaultCostPreferences();
      try {
        const parsed = JSON.parse(raw) as Partial<CostPreferences>;
        return {
          costCurrency: resolveCostCurrency(parsed?.costCurrency, DEFAULT_COST_CURRENCY),
          costExchangeRate: resolveCostExchangeRate(parsed?.costExchangeRate, DEFAULT_COST_EXCHANGE_RATE),
          customModelPrices: resolveCustomModelPrices(parsed?.customModelPrices),
        };
      } catch {
        return createDefaultCostPreferences();
      }
    },
    serialize: (value) => JSON.stringify(value),
    signature: (value) =>
      `${value.costCurrency}|${value.costExchangeRate}|${customModelPricesSignature(value.customModelPrices)}`,
    hasKeys: (prefs) =>
      'costCurrency' in prefs || 'costExchangeRate' in prefs || 'customModelPrices' in prefs,
    extract: (prefs, current) => ({
      costCurrency:
        'costCurrency' in prefs
          ? resolveCostCurrency(prefs.costCurrency, DEFAULT_COST_CURRENCY)
          : current.costCurrency,
      costExchangeRate:
        'costExchangeRate' in prefs
          ? resolveCostExchangeRate(prefs.costExchangeRate, DEFAULT_COST_EXCHANGE_RATE)
          : current.costExchangeRate,
      customModelPrices:
        'customModelPrices' in prefs
          ? resolveCustomModelPrices(prefs.customModelPrices)
          : current.customModelPrices,
    }),
  });
  const applyCostPreferences = (prefs: PreferencesSnapshot | null | undefined): boolean =>
    costPrefsSlot.apply(prefs).changed;
  const headerQuota: HeaderQuotaController | null = surface
    ? null
    : new HeaderQuotaController({
        theme,
        language,
        initialEnabled: headerQuotaSlot.get(),
        onExpiredRefresh: () => {
          void polling.refresh(true);
        },
      });
  const applyHeaderQuotaVisibility = (prefs: PreferencesSnapshot | null | undefined): void => {
    const { accepted, value } = headerQuotaSlot.apply(prefs);
    if (accepted) headerQuota?.setPreferenceEnabled(value);
  };
  const allCardsDisabled = (): boolean => {
    const vis = cardVisibilitySlot.get();
    return !vis.inlineShowSpeed && !vis.inlineShowCache && !vis.inlineShowContext;
  };
  const applyCardVisibility = (prefs: PreferencesSnapshot | null | undefined): boolean => {
    const { changed, value } = cardVisibilitySlot.apply(prefs);
    if (!changed) return false;
    if (
      (cards.cardName === 'speed' && !value.inlineShowSpeed) ||
      (cards.cardName === 'cache' && !value.inlineShowCache) ||
      (cards.cardName === 'context' && !value.inlineShowContext)
    ) {
      cards.hide();
    }
    density.reset(node);
    pendingRenderForceFit = true;
    if (node) {
      if (allCardsDisabled()) node.classList.add('cards-all-hidden');
      else if (!polling.data) node.classList.remove('cards-all-hidden');
    }
    return true;
  };
  const syncWidgetPreferences = (
    prefs: PreferencesSnapshot | null | undefined,
    { renderIfChanged = false }: { renderIfChanged?: boolean } = {},
  ): void => {
    if (!prefs) return;
    latestPreferences = prefs;
    guide.sync(prefs);
    preferences.sync(prefs);
    guide.guideReady = !preferences.error;
    const fontScaleChanged =
      !('error' in prefs) && 'inlineFontScale' in prefs
        ? applyInlineFontScale(prefs.inlineFontScale)
        : false;
    const cardsChanged = applyCardVisibility(prefs);
    const costChanged = applyCostPreferences(prefs);
    applyHeaderQuotaVisibility(prefs);
    usageDashboard?.syncPreferences?.(prefs);
    if (renderIfChanged && (cardsChanged || costChanged || fontScaleChanged) && root) {
      if (polling.data && (cardsChanged || costChanged)) render(cardsChanged || fontScaleChanged);
      else {
        pendingRenderForceFit = false;
        fit(true);
        guide.update();
      }
    }
  };
  const density = new DensityMotionController();

  const guide = new LanguageGuideController({
    getRoot: () => root,
    getNode: () => node,
    getComposer: () => composer,
    getCardName: () => cards.cardName,
    isDisposed: () => polling.isDisposed,
    onSyncUsageGuide: () => usageDashboard?.syncGuideDismissed(),
    onSavePreferences: (input) => polling.setPreferences(input),
    onSyncPreferences: (value) => preferences.sync(value),
  });

  const cards = new CardInteractionController({
    getRoot: () => root,
    getNode: () => node,
    getComposer: () => composer,
    getConversationId: () => resolveConversationId(composer, surface),
    isDisposed: () => polling.isDisposed,
    isUsageOpen: () => Boolean(usageDashboard?.isOpen),
    guide,
    onChooseLanguage: (choice) => preferences.choose(choice),
    onRefreshManually: () => polling.refreshManually(() => cards.closeGroup()),
    onOpenSidebar: () => openHostSidebar(composer, resolveConversationId(composer, surface), bridgeHost),
  });

  const polling = new WidgetPollingState(bridgeHost, {
    getConversationId: () => resolveConversationId(composer, surface),
    getRoot: () => root,
    getNode: () => node,
    isMounted: () => Boolean(node?.isConnected || headerQuota?.isConnected),
    getLanguage: () => language,
    isUsageOpen: () => Boolean(usageDashboard?.isOpen),
    onConversationReset: () => density.reset(node),
    onRender: () => render(),
    onHide: () => cards.hide(),
    onGlobalEnabledChange: (enabled) => headerQuota?.setGlobalEnabled(enabled),
    onPreferencesSync: (prefs) => {
      syncWidgetPreferences(prefs);
    },
    onThemeSync: (hostTheme) => {
      themeController?.setHostTheme(hostTheme);
      headerQuota?.setHostTheme(hostTheme);
    },
    onPrivacySync: (privacy) => {
      latestPrivacy = privacy ?? null;
      usageDashboard?.syncPrivacy?.(privacy);
    },
  });
  polling.report('boot', { hostFound: true });

  const preferences = connectWidgetPreferences({
    language,
    guide,
    getPreferences: () => polling.getPreferences(),
    setPreferences: (input) => polling.setPreferences(input),
    onPreferences: (value) => {
      const fontScaleChanged =
        value && !('error' in value) && 'inlineFontScale' in value
          ? applyInlineFontScale(value.inlineFontScale)
          : false;
      applyHeaderQuotaVisibility(value);
      const costChanged = applyCostPreferences(value);
      const cardsChanged = applyCardVisibility(value);
      if ((cardsChanged || costChanged || fontScaleChanged) && root) {
        if (polling.data && (cardsChanged || costChanged)) render(cardsChanged || fontScaleChanged);
        else {
          pendingRenderForceFit = false;
          fit(true);
          guide.update();
        }
      }
    },
    onApplied: () => {
      headerQuota?.localize();
      if (root) {
        localize();
        render(true);
        polling.tick(group);
        cards.position();
      }
    },
    onReady: () => {
      guide.update();
      scheduleLayout(false, false);
    },
  });

  function localize(): void {
    headerQuota?.localize();
    if (root && node) localizeWidgetTree(root, node, language, preferences, updateMenu, () => guide.update());
  }

  function fit(force = false): void {
    if (!node || !root || !composer) return;
    const activeNode = node;
    const activeComposer = composer;
    density.fit({
      node: activeNode,
      root,
      composer: activeComposer,
      language,
      lastConversation: polling.lastConversation,
      isUsageOpen: Boolean(usageDashboard?.isOpen),
      force,
      reserveNativeSpace: () => reserveNativeSpace(activeNode, activeComposer),
      nativeComfortable: () => nativeComfortable(activeComposer),
      hide: () => cards.hide(),
      position: () => cards.position(),
      updateGuide: () => guide.update(),
    });
  }

  function scheduleLayout(dirtyComposer = true, forceFit = false): void {
    if (dirtyComposer) {
      composerDirty = true;
      pendingDirtyComposer = true;
    }
    if (forceFit) {
      pendingForceFit = true;
    }
    if (layoutFrame !== null) return;
    layoutFrame = requestAnimationFrame(() => {
      layoutFrame = null;
      const dirty = pendingDirtyComposer;
      const force = pendingForceFit;
      pendingDirtyComposer = false;
      pendingForceFit = false;
      mount(!dirty);
      fit(force);
      cards.position();
    });
  }

  const onComposerResize = (): void => {
    scheduleLayout(false, true);
  };

  function observeComposer(): void {
    resizeObserver = observeComposerElements(resizeObserver, onComposerResize, node, composer);
  }

  function unmountWidget(): void {
    density.reset(node);
    composer = null;
    composerDirty = true;
    pendingDirtyComposer = false;
    pendingForceFit = false;
    pendingRenderForceFit = false;
    resizeObserver?.disconnect();
    pendingUsageOpen = null;
    if (!node) return;
    cards.hide();
    usageDashboard?.dispose();
    updateMenu?.dispose();
    themeController?.dispose();
    node.remove();
    usageDashboard = null;
    updateMenu = null;
    themeController = null;
    node = null;
    root = null;
    // A disposed dialog cannot be reused with its old strip/listeners.
    // Invalidate this mount's pending requests and rebuild on discovery.
    polling.invalidateEpoch();
    unbindHost.syncObserverMode();
  }

  function ensureUsageDashboard(): UsageDashboardHandle | null {
    if (usageDashboard) return usageDashboard;
    if (!root || typeof win.__agPulseUsageFactory !== 'function') return null;
    usageDashboard = win.__agPulseUsageFactory({
      root,
      language,
      setMarkup,
      hostLabel: surface?.usageHostLabel || 'Antigravity',
      guideDismissed: guide.usageGuideDismissed,
      initialPreferences: latestPreferences ?? polling.data?.preferences ?? null,
      initialPrivacy: latestPrivacy ?? polling.data?.privacy ?? null,
      onPreferencesSaved: (prefs) => {
        latestPreferences = prefs;
        const fontScaleChanged =
          'inlineFontScale' in prefs ? applyInlineFontScale(prefs.inlineFontScale) : false;
        const costChanged = applyCostPreferences(prefs);
        guide.sync(prefs);
        preferences.sync(prefs);
        if (costChanged && root && polling.data) render(fontScaleChanged);
        else if (fontScaleChanged && root) {
          pendingRenderForceFit = false;
          fit(true);
        }
      },
      onDismissGuide: async () => {
        const saved = await polling.setPreferences({ usageGuideDismissed: true });
        if (!('usageGuideDismissed' in saved) || saved.usageGuideDismissed !== true) {
          throw new Error('Usage guide could not be saved');
        }
        guide.sync(saved);
      },
      onLanguage: (next) => preferences.choose(next),
      onRefresh: () => polling.refreshManually(() => cards.closeGroup()),
      onAccountSwitched: (usage) => {
        polling.applySwitchedUsage(usage);
      },
    });
    return usageDashboard;
  }

  function ensureUsageFactoryLoaded(): Promise<boolean> {
    if (typeof win.__agPulseUsageFactory === 'function') return Promise.resolve(true);
    if (typeof bridgeHost.loadUsageUi !== 'function') return Promise.resolve(false);
    if (pendingUsageFactoryLoad) return pendingUsageFactoryLoad;
    let loadReq: Promise<boolean> | null = null;
    loadReq = bridgeHost
      .loadUsageUi()
      .then(() => typeof win.__agPulseUsageFactory === 'function')
      .catch(() => false)
      .finally(() => {
        if (pendingUsageFactoryLoad === loadReq) pendingUsageFactoryLoad = null;
      });
    pendingUsageFactoryLoad = loadReq;
    return loadReq;
  }

  function openUsage(trigger: Element | null): boolean {
    if (polling.isDisposed || !node?.isConnected || !root) return false;
    const hasFactory = typeof win.__agPulseUsageFactory === 'function';
    const canLoad = typeof bridgeHost.loadUsageUi === 'function';
    if (!hasFactory && !canLoad) return false;
    cards.hide();
    if (hasFactory && polling.data?.usage) {
      const activeDashboard = ensureUsageDashboard();
      if (!activeDashboard) return false;
      activeDashboard.open(polling.data.usage, trigger);
      return true;
    }
    if (pendingUsageOpen) return true;
    const activeNode = node;
    const activeRoot = root;
    const activeConversation = polling.lastConversation;
    let req: Promise<void> | null = null;
    req = Promise.all([
      ensureUsageFactoryLoaded(),
      polling.data?.usage ? Promise.resolve(polling.data.usage) : polling.fetchUsage(),
    ])
      .then(([loaded, usage]) => {
        if (
          polling.isDisposed ||
          !activeNode.isConnected ||
          node !== activeNode ||
          root !== activeRoot ||
          polling.lastConversation !== activeConversation ||
          !loaded ||
          !usage
        ) {
          return;
        }
        const activeDashboard = ensureUsageDashboard();
        if (!activeDashboard) return;
        cards.hide();
        activeDashboard.open(usage, trigger);
      })
      .catch(() => {
        // Non-fatal; next click or poll can retry.
      })
      .finally(() => {
        if (pendingUsageOpen === req) {
          pendingUsageOpen = null;
        }
      });
    pendingUsageOpen = req;
    return true;
  }

  function mount(allowFastPath = false): void {
    const hadHeader = Boolean(headerQuota?.isConnected);
    const hasHeader = Boolean(headerQuota?.mount(allowFastPath));
    if (hasHeader && !hadHeader && !polling.data) {
      void polling.refresh();
    }

    // Account usage does not belong to a composer lifecycle. Keep its frame
    // during reflows and park the host if the app replaces the input subtree.
    if (parkUsageModalNode(node, usageDashboard)) return;

    const found = findComposer(composer, surface, allowFastPath && !composerDirty);
    if (!found) { unmountWidget(); return; }
    composerDirty = false;
    composer = prepareComposerMatch(
      found, composer, (f) => captureNative(f, surface), surface ? (f) => surface.nativeReserve(f) : undefined,
    );
    if (polling.syncConversation()) render(true);

    const { row, branch } = found;
    if (node) node.dataset.scope = found.kind;
    if (node?.isConnected && node.parentElement === row && node.previousElementSibling === branch) return;
    if (node) {
      themeController = reattachWidgetNode({
        node, found, theme, themeController, hostTheme: polling.data?.theme,
        resetDensity: () => density.reset(node), hideCards: () => cards.hide(),
        observeComposer, fit: () => fit(true), position: () => cards.position(),
      });
      return;
    }

    resizeObserver?.disconnect();
    const mounted = mountWidgetShadowDom({
      win, found, theme, language, surface, bridgeHost, setMarkup, cards, guide, polling,
      onObserveComposer: observeComposer,
      onOpenUsage: openUsage,
    });
    ({ node, root, themeController, updateMenu, usageDashboard } = mounted);
    unbindHost.syncObserverMode();
    applyInlineFontScale(inlineFontScale);
    if (allCardsDisabled()) node.classList.add('cards-all-hidden');
    localize();
    render(true);
    if (allCardsDisabled()) fit(true);
    void polling.refresh();
  }

  function render(forceFit = false): void {
    headerQuota?.render(polling.data);
    if (!root) return;
    const shouldForceFit = forceFit || pendingRenderForceFit;
    const nextGroup = renderWidgetTree({
      node,
      root,
      polling,
      usageDashboard,
      cards,
      chosen,
      composer,
      surface,
      language,
      cardVisibility: cardVisibilitySlot.get(),
      costPreferences: costPrefsSlot.get(),
      onSelectGroup: (groupId, trigger) => {
        chosen = groupId;
        localSet('ag-pulse-group', chosen);
        cards.closeGroup();
        render(false);
        trigger?.focus({ preventScroll: true });
      },
      onAfterRender: (activeGroup) => {
        polling.tick(activeGroup);
        pendingRenderForceFit = false;
        fit(shouldForceFit);
        cards.position();
      },
    });
    if (nextGroup !== undefined) group = nextGroup;
  }

  const isGuideVisible = (): boolean => {
    const tip = root?.getElementById('language-guide') as HTMLElement | null;
    return Boolean(tip && !tip.hidden);
  };
  const EMPTY_SIDEBAR_TARGETS: readonly (Element | null)[] = [];
  const unbindHost = bindHostLifecycleListeners({
    getNode: () => node,
    getHeaderNode: () => headerQuota?.node ?? null,
    getComposer: () => composer,
    getSidebarTargets: () => headerQuota?.getSidebarTargets() ?? EMPTY_SIDEBAR_TARGETS,
    expectsHeader: Boolean(headerQuota),
    shouldTrackScroll: () => cards.cardName !== null || isGuideVisible(),
    scheduleLayout,
    onSidebarMutation: () => headerQuota?.invalidateSidebarCache(),
    hideCards: () => cards.hide(),
  });
  const runHeartbeat = (): void => {
    if (document.hidden) return;
    mount(true);
    fit(false);
    polling.tick(group);
    headerQuota?.tick(false);
    cards.position();
    polling.pollIfDue();
  };
  const onVisibilityChange = (): void => {
    if (!document.hidden) runHeartbeat();
  };
  document.addEventListener('visibilitychange', onVisibilityChange);
  const timerId = setInterval(runHeartbeat, 1000);

  win.__agPulseOpenUsage = () => openUsage(null);
  win.__agPulseSyncPreferences = (prefs: PreferencesSnapshot) => {
    if (polling.isDisposed) return;
    syncWidgetPreferences(prefs, { renderIfChanged: true });
  };

  const onDomReady = (): void => {
    mount();
  };

  win.__agPulseDispose = () => {
    pendingUsageOpen = null;
    pendingUsageFactoryLoad = null;
    latestPreferences = null;
    latestPrivacy = null;
    polling.dispose();
    density.dispose(node);
    clearInterval(timerId);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    cards.disposeTimers();
    if (layoutFrame !== null) cancelAnimationFrame(layoutFrame);
    unbindHost();
    resizeObserver?.disconnect();
    themeController?.dispose();
    preferences.dispose();
    cards.hide();
    usageDashboard?.dispose();
    updateMenu?.dispose();
    headerQuota?.dispose();
    node?.remove();
    document.removeEventListener('DOMContentLoaded', onDomReady);
    node = null;
    root = null;
    composer = null;
    win.__agPulseInlineInstalled = false;
    delete win.__agPulseOpenUsage;
    delete win.__agPulseSyncPreferences;
    delete win.__agPulseDispose;
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', onDomReady, { once: true });
  } else {
    mount();
  }
}
