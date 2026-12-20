import type {
  CostPreferences,
  HostPrivacyConfig,
  InlineCardKey,
  InlineCardVisibility,
  PreferencesSnapshot,
  QuotaGroup,
} from '../../contracts/index.ts';
import {
  DEFAULT_COST_CURRENCY,
  DEFAULT_COST_EXCHANGE_RATE,
  resolveCostCurrency,
  resolveCostExchangeRate,
  resolveCustomModelPrices,
  resolveFontScale,
  resolveHeaderQuotaVisible,
  resolveInlineCardVisibility,
} from '../../contracts/preferences.ts';
import { setMarkup as sharedSetMarkup } from '../../shared/dom.ts';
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
import { createDefaultCostPreferences, customModelPricesSignature } from './speed-card.ts';
import type {
  ComposerMatch,
  UpdateMenuHandle,
  UsageDashboardHandle,
  WidgetBridgeApi,
  WidgetThemeController,
  WidgetWindow,
} from './types.ts';

declare const __agPulseSelf: (() => void) | undefined;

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
  let layoutFrame: number | null = null;
  let usageDashboard: UsageDashboardHandle | null = null;
  let updateMenu: UpdateMenuHandle | null = null;
  let pendingUsageOpen: Promise<void> | null = null;
  let pendingUsageFactoryLoad: Promise<boolean> | null = null;
  let latestPreferences: PreferencesSnapshot | null = null;
  let latestPrivacy: HostPrivacyConfig | null = null;
  let inlineFontScale = resolveFontScale(localGet('ag-pulse-inline-font-scale'));
  const applyInlineFontScale = (scale: unknown): void => {
    inlineFontScale = resolveFontScale(scale);
    localSet('ag-pulse-inline-font-scale', String(inlineFontScale));
    node?.style.setProperty('--pulse-inline-font-scale', String(inlineFontScale));
  };
  const parseCachedCardVisibility = (): InlineCardVisibility => {
    const raw = localGet('ag-pulse-inline-cards');
    if (!raw) return resolveInlineCardVisibility(null);
    try {
      return resolveInlineCardVisibility(JSON.parse(raw) as Partial<Record<InlineCardKey, unknown>>);
    } catch {
      return resolveInlineCardVisibility(null);
    }
  };
  let cardVisibility: InlineCardVisibility = parseCachedCardVisibility();
  let lastCardPrefsRevision = -1;
  const parseCachedHeaderQuota = (): boolean => {
    const raw = localGet('ag-pulse-header-quota');
    return raw === 'false' ? false : true;
  };
  let headerQuotaVisible: boolean = parseCachedHeaderQuota();
  let lastHeaderQuotaRevision = -1;
  const parseCachedCostPreferences = (): CostPreferences => {
    const raw = localGet('ag-pulse-cost-prefs');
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
  };
  let costPreferences: CostPreferences = parseCachedCostPreferences();
  let costPricesSig = customModelPricesSignature(costPreferences.customModelPrices);
  let lastCostPrefsRevision = -1;
  const applyCostPreferences = (prefs: PreferencesSnapshot | null | undefined): boolean => {
    if (!prefs || typeof prefs !== 'object' || 'error' in prefs) return false;
    const hasAny =
      'costCurrency' in prefs ||
      'costExchangeRate' in prefs ||
      'customModelPrices' in prefs;
    if (!hasAny) return false;
    const rev = typeof prefs.revision === 'number' ? prefs.revision : null;
    if (rev !== null && rev < lastCostPrefsRevision) return false;
    if (rev !== null) lastCostPrefsRevision = rev;
    const nextCurrency =
      'costCurrency' in prefs
        ? resolveCostCurrency(prefs.costCurrency, DEFAULT_COST_CURRENCY)
        : costPreferences.costCurrency;
    const nextRate =
      'costExchangeRate' in prefs
        ? resolveCostExchangeRate(prefs.costExchangeRate, DEFAULT_COST_EXCHANGE_RATE)
        : costPreferences.costExchangeRate;
    const nextPrices =
      'customModelPrices' in prefs
        ? resolveCustomModelPrices(prefs.customModelPrices)
        : costPreferences.customModelPrices;
    const nextSig = customModelPricesSignature(nextPrices);
    const changed =
      nextCurrency !== costPreferences.costCurrency ||
      nextRate !== costPreferences.costExchangeRate ||
      nextSig !== costPricesSig;
    costPreferences = {
      costCurrency: nextCurrency,
      costExchangeRate: nextRate,
      customModelPrices: nextPrices,
    };
    costPricesSig = nextSig;
    localSet('ag-pulse-cost-prefs', JSON.stringify(costPreferences));
    return changed;
  };
  const headerQuota: HeaderQuotaController | null = surface
    ? null
    : new HeaderQuotaController({
        theme,
        language,
        initialEnabled: headerQuotaVisible,
        onExpiredRefresh: () => {
          void polling.refresh(true);
        },
      });
  const applyHeaderQuotaVisibility = (prefs: PreferencesSnapshot | null | undefined): void => {
    if (!prefs || typeof prefs !== 'object' || 'error' in prefs || !('inlineShowHeaderQuota' in prefs)) return;
    const rev = typeof prefs.revision === 'number' ? prefs.revision : null;
    if (rev !== null && rev < lastHeaderQuotaRevision) return;
    if (rev !== null) lastHeaderQuotaRevision = rev;
    const next = resolveHeaderQuotaVisible(prefs.inlineShowHeaderQuota, true);
    headerQuotaVisible = next;
    localSet('ag-pulse-header-quota', String(next));
    headerQuota?.setPreferenceEnabled(next);
  };
  const allCardsDisabled = (): boolean =>
    !cardVisibility.inlineShowSpeed && !cardVisibility.inlineShowCache && !cardVisibility.inlineShowContext;
  const applyCardVisibility = (prefs: PreferencesSnapshot | null | undefined): boolean => {
    if (!prefs || typeof prefs !== 'object' || 'error' in prefs) return false;
    const hasAny =
      'inlineShowSpeed' in prefs ||
      'inlineShowCache' in prefs ||
      'inlineShowContext' in prefs;
    if (!hasAny) return false;
    const rev = typeof prefs.revision === 'number' ? prefs.revision : null;
    if (rev !== null && rev < lastCardPrefsRevision) return false;
    if (rev !== null) lastCardPrefsRevision = rev;
    const next = resolveInlineCardVisibility(prefs);
    const changed =
      next.inlineShowSpeed !== cardVisibility.inlineShowSpeed ||
      next.inlineShowCache !== cardVisibility.inlineShowCache ||
      next.inlineShowContext !== cardVisibility.inlineShowContext;
    cardVisibility = next;
    localSet('ag-pulse-inline-cards', JSON.stringify(cardVisibility));
    if (!changed) return false;
    if (
      (cards.cardName === 'speed' && !cardVisibility.inlineShowSpeed) ||
      (cards.cardName === 'cache' && !cardVisibility.inlineShowCache) ||
      (cards.cardName === 'context' && !cardVisibility.inlineShowContext)
    ) {
      cards.hide();
    }
    density.reset(node);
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
    if (!('error' in prefs) && 'inlineFontScale' in prefs) {
      applyInlineFontScale(prefs.inlineFontScale);
    }
    const cardsChanged = applyCardVisibility(prefs);
    const costChanged = applyCostPreferences(prefs);
    applyHeaderQuotaVisibility(prefs);
    usageDashboard?.syncPreferences?.(prefs);
    if (renderIfChanged && (cardsChanged || costChanged) && root) {
      if (polling.data) render();
      else {
        fit();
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
      if (value && !('error' in value) && 'inlineFontScale' in value) {
        applyInlineFontScale(value.inlineFontScale);
      }
      applyHeaderQuotaVisibility(value);
      const costChanged = applyCostPreferences(value);
      const cardsChanged = applyCardVisibility(value);
      if ((cardsChanged || costChanged) && root) {
        if (polling.data) render();
        else {
          fit();
          guide.update();
        }
      }
    },
    onApplied: () => {
      headerQuota?.localize();
      if (root) {
        localize();
        render();
        polling.tick(group);
        cards.position();
      }
    },
    onReady: () => scheduleLayout(),
  });

  function localize(): void {
    headerQuota?.localize();
    if (root && node) localizeWidgetTree(root, node, language, preferences, updateMenu, () => guide.update());
  }

  function fit(force = true): void {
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

  function scheduleLayout(): void {
    composerDirty = true;
    if (layoutFrame !== null) return;
    layoutFrame = requestAnimationFrame(() => {
      layoutFrame = null;
      mount(false);
      fit();
      cards.position();
    });
  }

  function observeComposer(): void {
    resizeObserver = observeComposerElements(resizeObserver, scheduleLayout, node, composer);
  }

  function unmountWidget(): void {
    density.reset(node);
    composer = null;
    composerDirty = true;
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
        if ('inlineFontScale' in prefs) applyInlineFontScale(prefs.inlineFontScale);
        const costChanged = applyCostPreferences(prefs);
        guide.sync(prefs);
        preferences.sync(prefs);
        if (costChanged && root && polling.data) render();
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
    const hasHeader = Boolean(headerQuota?.mount());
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
    if (polling.syncConversation()) render();

    const { row, branch } = found;
    if (node) node.dataset.scope = found.kind;
    if (node?.isConnected && node.parentElement === row && node.previousElementSibling === branch) return;
    if (node) {
      themeController = reattachWidgetNode({
        node, found, theme, themeController, hostTheme: polling.data?.theme,
        resetDensity: () => density.reset(node), hideCards: () => cards.hide(),
        observeComposer, fit, position: () => cards.position(),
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
    render();
    if (allCardsDisabled()) fit();
    void polling.refresh();
  }

  function render(): void {
    headerQuota?.render(polling.data);
    if (!root) return;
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
      cardVisibility,
      costPreferences,
      onSelectGroup: (groupId, trigger) => {
        chosen = groupId;
        localSet('ag-pulse-group', chosen);
        cards.closeGroup();
        render();
        trigger?.focus({ preventScroll: true });
      },
      onAfterRender: (activeGroup) => { polling.tick(activeGroup); fit(); cards.position(); },
    });
    if (nextGroup !== undefined) group = nextGroup;
  }

  const isGuideVisible = (): boolean => {
    const tip = root?.getElementById('language-guide') as HTMLElement | null;
    return Boolean(tip && !tip.hidden);
  };
  const unbindHost = bindHostLifecycleListeners({
    getNode: () => node,
    getHeaderNode: () => headerQuota?.node ?? null,
    expectsHeader: Boolean(headerQuota),
    shouldTrackScroll: () => cards.cardName !== null || isGuideVisible(),
    scheduleLayout,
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
