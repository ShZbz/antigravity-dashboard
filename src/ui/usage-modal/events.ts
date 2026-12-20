import type { PreferencesSnapshot, ThemeStyle, UsageSummarySnapshot } from '../../contracts/index.ts';
import {
  DEFAULT_THEME_STYLE,
  resolveCostCurrency,
  resolveCostExchangeRate,
  resolveCustomModelPrices,
  resolveFontScale,
  resolveThemeStyle,
} from '../../contracts/preferences.ts';
import type { CostCurrency } from '../../shared/pricing.ts';
import { createAnchoredPopover } from '../shared/anchored-popover.ts';
import { createAccountSwitcherController } from './account-switcher.ts';
import type { UsageDayIndex } from './aggregator.ts';
import { addDays, customPricesSignature, shiftMonth } from './aggregator.ts';
import { renderOnboardingGuide, resolveUsageBridge } from './dom-shell.ts';
import type { HeatmapController } from './heatmap.ts';
import { renderHourlySpline } from './hourly-spline.ts';
import {
  renderFooterAlerts,
  syncChartMetricToggle,
  syncHeatMetricToggle,
  syncModelViewToggle,
  syncStyleSwitcher,
} from './localize-modal.ts';
import type { ManualModalController } from './manual-modal.ts';
import type { UsagePalette } from './palette.ts';
import { createPopoverListbox } from './picker.ts';
import type { PricingModalController } from './pricing-modal.ts';
import { createUsageSettingsPopover } from './settings-popover.ts';
import type { StackedBarController } from './stacked-bar.ts';
import type { TooltipController } from './tooltip.ts';
import type {
  UsageDashboardOptions,
  UsageDimension,
  UsageDomContext,
  UsageHeatMode,
  UsagePeriod,
  UsageTab,
} from './types.ts';

export interface UsageEventsCleanup {
  dismissGuide: () => void;
  syncPickers: () => void;
  syncAccountSwitcher: () => Promise<void>;
  syncHeaderTabsThumb: (animate?: boolean) => void;
  animateTabPanel: (panel: HTMLElement | null) => void;
  syncPreferences: (prefs?: Partial<PreferencesSnapshot> | null) => void;
  closeSubPopovers: (restore?: boolean) => boolean;
  loadPreferencesIfNeeded: () => void;
  dispose: () => void;
}

export function bindUsageModalEvents(
  ctx: UsageDomContext,
  options: UsageDashboardOptions,
  deps: {
    palette: UsagePalette;
    dayIndex: UsageDayIndex;
    tooltip: TooltipController;
    heatmap: HeatmapController;
    chart: StackedBarController;
    pricingModal: PricingModalController;
    manualModal: ManualModalController;
    onApplySwitchedUsage: (usage: UsageSummarySnapshot) => void;
    render: () => void;
  },
): UsageEventsCleanup {
  const { $, view, page, dialog, state, zh, w } = ctx;
  const {
    palette,
    dayIndex,
    tooltip,
    heatmap,
    chart,
    pricingModal,
    manualModal,
    onApplySwitchedUsage,
    render,
  } = deps;

  const applyUsageFontScale = (scale: unknown): void => {
    const resolved = String(resolveFontScale(scale));
    dialog.style.setProperty('--pulse-usage-font-scale', resolved);
    page.style.setProperty('--pulse-usage-font-scale', resolved);
  };
  const applyThemeStyle = (style: unknown): boolean => {
    const nextStyle: ThemeStyle = resolveThemeStyle(style, DEFAULT_THEME_STYLE);
    const changed = nextStyle !== state.themeStyle;
    state.themeStyle = nextStyle;
    if (dialog.dataset.pulseStyle !== nextStyle) dialog.dataset.pulseStyle = nextStyle;
    if (page.dataset.pulseStyle !== nextStyle) page.dataset.pulseStyle = nextStyle;
    syncStyleSwitcher(ctx);
    return changed;
  };
  const applyCostPreferences = (prefs?: Partial<PreferencesSnapshot> | null): boolean => {
    if (!prefs || 'error' in prefs) return false;
    let changed = false;
    if ('costCurrency' in prefs) {
      const nextCurrency = resolveCostCurrency(prefs.costCurrency, state.costCurrency);
      if (nextCurrency !== state.costCurrency) {
        state.costCurrency = nextCurrency;
        changed = true;
      }
    }
    if ('costExchangeRate' in prefs) {
      const nextRate = resolveCostExchangeRate(prefs.costExchangeRate, state.costExchangeRate);
      if (nextRate !== state.costExchangeRate) {
        state.costExchangeRate = nextRate;
        changed = true;
      }
    }
    if ('customModelPrices' in prefs) {
      const nextPrices = resolveCustomModelPrices(prefs.customModelPrices);
      if (customPricesSignature(nextPrices) !== customPricesSignature(state.customModelPrices)) {
        state.customModelPrices = nextPrices;
        changed = true;
      }
    }
    return changed;
  };

  const initScale =
    options.initialPreferences &&
    !('error' in options.initialPreferences) &&
    'usageFontScale' in options.initialPreferences
      ? options.initialPreferences.usageFontScale
      : undefined;
  applyUsageFontScale(initScale);
  applyCostPreferences(options.initialPreferences ?? null);
  if (
    options.initialPreferences &&
    !('error' in options.initialPreferences) &&
    'themeStyle' in options.initialPreferences
  ) {
    applyThemeStyle(options.initialPreferences.themeStyle);
  } else {
    applyThemeStyle(state.themeStyle);
  }

  const dimTrigger = $<HTMLButtonElement>('dim-trigger');
  const dimMenu = $('dim-menu');
  const dimLabel = $('dim-label');
  const dimPicker =
    dimTrigger && dimMenu && dimLabel
      ? createPopoverListbox({
          trigger: dimTrigger,
          menu: dimMenu,
          labelEl: dimLabel,
          dialog,
          view,
          setMarkup: options.setMarkup,
          getSelected: () => state.dimension,
          onSelect: (val) => {
            state.dimension = (val as UsageDimension) || 'model';
            state.selectedBar = null;
            chart.renderChart();
          },
        })
      : null;

  const alertTrigger = $<HTMLButtonElement>('alert');
  const alertPopoverEl = $('alert-popover');
  const alertPopover =
    alertTrigger && alertPopoverEl
      ? createAnchoredPopover({
          trigger: alertTrigger,
          popover: alertPopoverEl,
          doc: document,
          win: window,
          boundsEl: dialog,
          dismissRoot: view,
          closeOnScrollEl: page,
          align: 'left',
          gap: 8,
          margin: 12,
          flipBlock: true,
          fallbackWidth: 300,
          fallbackHeight: 110,
          hoverOpen: true,
          hoverCloseDelayMs: 140,
          clickMode: 'pin',
          closeOnEscape: false,
        })
      : null;

  const persistThemeStyle = async (nextStyle: ThemeStyle): Promise<void> => {
    if (nextStyle === state.themeStyle) return;
    applyThemeStyle(nextStyle);
    settingsPopover?.syncStyle();
    if (state.value && dialog.open) render();
    const bridge = resolveUsageBridge(options);
    try {
      if (typeof bridge?.setPreferences === 'function') {
        const saved = await bridge.setPreferences({ themeStyle: nextStyle });
        if (saved && typeof saved === 'object' && !('error' in saved)) {
          if ('themeStyle' in saved) applyThemeStyle(saved.themeStyle);
          settingsPopover?.syncStyle();
          options.onPreferencesSaved?.(saved);
        }
      }
    } catch {
      // Keep optimistic style preview if persistence fails transiently.
    }
  };

  const persistQuickCurrency = async (nextCurrency: CostCurrency): Promise<void> => {
    if (nextCurrency === state.costCurrency) return;
    state.costCurrency = nextCurrency;
    settingsPopover?.syncCurrency();
    pricingModal.localize();
    if (state.value && dialog.open) render();
    const bridge = resolveUsageBridge(options);
    try {
      if (typeof bridge?.setPreferences === 'function') {
        const saved = await bridge.setPreferences({ costCurrency: nextCurrency });
        if (saved && typeof saved === 'object' && !('error' in saved)) {
          applyCostPreferences(saved);
          settingsPopover?.syncCurrency();
          options.onPreferencesSaved?.(saved);
          if (state.value && dialog.open) render();
        }
      }
    } catch {
      // Keep optimistic currency preview if persistence fails transiently.
    }
  };

  const settingsTrigger = $<HTMLButtonElement>('settings-trigger');
  let settingsPopover: ReturnType<typeof createUsageSettingsPopover> | null = null;
  const accountSwitcher = createAccountSwitcherController(ctx, {
    onBeforeOpen: () => {
      dimPicker?.close(false);
      settingsPopover?.close(false);
      alertPopover?.close(false);
      heatmap.closeYear(false);
      tooltip.hide();
    },
    onSwitchedUsage: onApplySwitchedUsage,
  });

  settingsPopover = settingsTrigger
    ? createUsageSettingsPopover(ctx, settingsTrigger, {
        onBeforeOpen: () => {
          accountSwitcher.close(false);
          dimPicker?.close(false);
          alertPopover?.close(false);
          heatmap.closeYear(false);
          tooltip.hide();
        },
        onSelectThemeStyle: persistThemeStyle,
        onToggleLanguage: () => options.onLanguage(zh() ? 'en' : 'zh-CN'),
        onSelectCurrency: persistQuickCurrency,
        onOpenPricing: () => {
          accountSwitcher.close(false);
          dimPicker?.close(false);
          alertPopover?.close(false);
          heatmap.closeYear(false);
          tooltip.hide();
          pricingModal.open(settingsTrigger);
        },
        onFontChange: async (update, next) => {
          applyUsageFontScale(next.usageFontScale);
          const bridge = resolveUsageBridge(options);
          try {
            if (typeof bridge?.setPreferences === 'function') {
              const saved = await bridge.setPreferences(update);
              if (saved && typeof saved === 'object' && !('error' in saved)) {
                settingsPopover?.syncPreferences(saved);
                applyUsageFontScale(saved.usageFontScale);
                options.onPreferencesSaved?.(saved);
              }
            }
          } catch {
            // Keep optimistic preview if persistence fails.
          }
        },
        onOpenManual: () => {
          accountSwitcher.close(false);
          dimPicker?.close(false);
          alertPopover?.close(false);
          heatmap.closeYear(false);
          tooltip.hide();
          manualModal.openManualModal(settingsTrigger);
        },
      })
    : null;

  let prefsLoaded = Boolean(options.initialPreferences && !('error' in options.initialPreferences));
  const loadPreferencesIfNeeded = (): void => {
    settingsPopover?.localize();
    pricingModal.localize();
    if (prefsLoaded) return;
    prefsLoaded = true;
    const bridge = resolveUsageBridge(options);
    if (typeof bridge?.getPreferences !== 'function') return;
    void bridge
      .getPreferences()
      .then((prefs) => {
        if (state.disposed || !prefs || typeof prefs !== 'object' || 'error' in prefs) return;
        applyUsageFontScale(prefs.usageFontScale);
        const costChanged = applyCostPreferences(prefs);
        const styleChanged = 'themeStyle' in prefs ? applyThemeStyle(prefs.themeStyle) : false;
        settingsPopover?.syncPreferences(prefs);
        options.onPreferencesSaved?.(prefs);
        if ((costChanged || styleChanged) && state.value && dialog.open) render();
      })
      .catch(() => {
        prefsLoaded = false;
      });
  };

  $('model-view-trigger')?.addEventListener('click', () => {
    state.modelViewMode = state.modelViewMode === 'simple' ? 'detailed' : 'simple';
    state.disabledModels.clear();
    syncModelViewToggle(ctx);
    chart.renderChart();
  });

  $('chart-metric-trigger')?.addEventListener('click', () => {
    state.chartMetric = state.chartMetric === 'cost' ? 'tokens' : 'cost';
    syncChartMetricToggle(ctx);
    chart.renderChart();
  });

  $('heat-metric-toggle')?.addEventListener('click', () => {
    state.heatMetric = state.heatMetric === 'cost' ? 'tokens' : 'cost';
    syncHeatMetricToggle(ctx);
    heatmap.renderHeat();
  });

  const syncPickers = (): void => {
    dimPicker?.setOptions(
      [
        { value: 'model', label: w('按模型统计', 'By Model') },
        { value: 'user', label: w('按用户统计', 'By User') },
        { value: 'project', label: w('项目统计', 'Project Stats') },
      ],
      w('统计维度', 'Dimension'),
    );
    syncModelViewToggle(ctx);
    syncChartMetricToggle(ctx);
    syncHeatMetricToggle(ctx);
    settingsPopover?.localize();
    pricingModal.localize();
  };

  const closeSubPopovers = (restore = false): boolean => {
    let closed = false;
    if (accountSwitcher.isOpen()) {
      accountSwitcher.close(restore);
      closed = true;
    }
    if (dimPicker?.isOpen()) {
      dimPicker.close(restore);
      closed = true;
    }
    if (settingsPopover?.isOpen()) {
      settingsPopover.close(restore);
      closed = true;
    }
    if (alertPopover?.isOpen()) {
      alertPopover.close(restore);
      closed = true;
    }
    return closed;
  };

  const dismissGuide = (): void => {
    if (state.disposed) return;
    const focused = view.activeElement === $('usage-intro-done');
    state.guideDismissed = true;
    renderOnboardingGuide(ctx, palette);
    if (focused && dialog.open) $('overview-tab')?.focus({ preventScroll: true });
  };

  $('usage-intro-done')?.addEventListener('click', async () => {
    if (state.guideSaving || state.disposed) return;
    state.guideSaving = true;
    state.guideError = false;
    renderOnboardingGuide(ctx, palette);
    try {
      await options.onDismissGuide();
      dismissGuide();
    } catch {
      if (!state.disposed) state.guideError = true;
    } finally {
      state.guideSaving = false;
      if (!state.disposed) renderOnboardingGuide(ctx, palette);
    }
  });

  let activeTabAnim: Animation | null = null;
  let thumbReadyRaf: number | null = null;
  let lastThumbTab: UsageTab | null = null;
  const headerTabsNav = view.querySelector<HTMLElement>('.header-tabs');

  const syncHeaderTabsThumb = (allowAnimate = false): void => {
    if (!headerTabsNav) return;
    const activeBtn = $(state.tab === 'details' ? 'details-tab' : 'overview-tab');
    if (!activeBtn) return;
    const x = activeBtn.offsetLeft;
    const width = activeBtn.offsetWidth;
    if (width <= 0) return;
    const tabChanged = lastThumbTab !== null && lastThumbTab !== state.tab;
    const shouldAnimate = allowAnimate && tabChanged && headerTabsNav.classList.contains('has-thumb');
    lastThumbTab = state.tab;
    if (!shouldAnimate) {
      headerTabsNav.classList.remove('is-thumb-animated');
    } else {
      headerTabsNav.classList.add('is-thumb-animated');
    }
    headerTabsNav.style.setProperty('--tab-x', `${x}px`);
    headerTabsNav.style.setProperty('--tab-w', `${width}px`);
    headerTabsNav.classList.add('has-thumb');
    if (!shouldAnimate) {
      if (thumbReadyRaf !== null) cancelAnimationFrame(thumbReadyRaf);
      thumbReadyRaf = requestAnimationFrame(() => {
        thumbReadyRaf = null;
        if (!state.disposed) headerTabsNav.classList.add('is-thumb-animated');
      });
    }
  };

  let headerTabsRo: ResizeObserver | null = null;
  if (headerTabsNav && typeof ResizeObserver === 'function') {
    headerTabsRo = new ResizeObserver(() => {
      if (!state.disposed && dialog.open) syncHeaderTabsThumb(false);
    });
    headerTabsRo.observe(headerTabsNav);
  }

  const animateTabPanel = (panel: HTMLElement | null): void => {
    activeTabAnim?.cancel();
    activeTabAnim = null;
    if (!panel || typeof panel.animate !== 'function') return;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) return;
    const anim = panel.animate(
      [{ opacity: 0 }, { opacity: 1 }],
      { duration: 200, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
    );
    activeTabAnim = anim;
    void anim.finished
      .then(() => {
        if (activeTabAnim === anim) activeTabAnim = null;
      })
      .catch(() => {
        if (activeTabAnim === anim) activeTabAnim = null;
      });
  };

  const changeTab = (next: UsageTab, preserveSelectedBar = false): void => {
    const prevTab = state.tab;
    closeSubPopovers(false);
    heatmap.closeYear(false);
    state.tab = next;
    if (!preserveSelectedBar) state.selectedBar = null;
    tooltip.hide();
    if (prevTab !== next) page.scrollTop = 0;
    render();
    if (prevTab !== next) {
      animateTabPanel($(next));
    }
  };
  $('overview-tab')?.addEventListener('click', () => changeTab('overview'));
  $('details-tab')?.addEventListener('click', () => changeTab('details'));

  for (const b of view.querySelectorAll<HTMLElement>('[data-heat]')) {
    b.addEventListener('click', () => {
      const nextMode: UsageHeatMode = b.dataset.heat === 'week' ? 'week' : 'day';
      if (state.heatMode === nextMode) return;
      state.heatMode = nextMode;
      if (nextMode === 'week') state.heatExpanded = false;
      for (const btn of view.querySelectorAll<HTMLElement>('[data-heat]')) {
        btn.setAttribute('aria-pressed', String(btn.dataset.heat === state.heatMode));
      }
      heatmap.renderHeat();
    });
  }
  for (const b of view.querySelectorAll<HTMLElement>('[data-period]')) {
    b.addEventListener('click', () => {
      state.period = (b.dataset.period as UsagePeriod) || 'day';
      state.selectedBar = null;
      chart.renderChart();
    });
  }

  const handleCustomChange = (): void => {
    const s = $<HTMLInputElement>('custom-start')?.value || '';
    const e = $<HTMLInputElement>('custom-end')?.value || '';
    if (s && e && s <= e) {
      state.customStart = s;
      state.customEnd = e;
      state.selectedBar = null;
      chart.renderChart();
    }
  };
  $('custom-start')?.addEventListener('change', handleCustomChange);
  $('custom-end')?.addEventListener('change', handleCustomChange);

  const syncHourlyStripOpen = (): void => {
    $('hourly-section')?.classList.toggle('is-open', state.hourlyExpanded);
    $('hourly-toggle')?.setAttribute('aria-expanded', String(state.hourlyExpanded));
  };
  $('hourly-mode-combined')?.addEventListener('click', (e) => {
    e.stopPropagation();
    state.hourlyMode = 'combined';
    state.hourlyExpanded = true;
    syncHourlyStripOpen();
    renderHourlySpline(ctx, dayIndex, tooltip);
  });
  $('hourly-mode-today')?.addEventListener('click', (e) => {
    e.stopPropagation();
    state.hourlyMode = 'today';
    state.hourlyExpanded = true;
    syncHourlyStripOpen();
    renderHourlySpline(ctx, dayIndex, tooltip);
  });
  $('hourly-toggle')?.addEventListener('click', () => {
    state.hourlyExpanded = !state.hourlyExpanded;
    syncHourlyStripOpen();
    renderHourlySpline(ctx, dayIndex, tooltip);
  });

  $('selection-details')?.addEventListener('click', () => {
    if (!state.value) return;
    const locked = state.overviewLockedRange;
    let targetFrom: string | null = null;
    let targetTo: string | null = null;
    let drillPeriod: UsagePeriod = state.heatMode;

    if (state.heatMode === 'week') {
      if (locked?.kind === 'week') {
        targetFrom = locked.from;
        targetTo = locked.to;
        drillPeriod = 'week';
      } else if (state.selected && state.selected.from !== state.selected.to) {
        targetFrom = state.selected.from;
        targetTo = state.selected.to;
        drillPeriod = 'week';
      }
    } else if (locked?.kind === 'day') {
      targetFrom = locked.from;
      targetTo = locked.to;
      drillPeriod = 'day';
    } else if (locked?.kind === 'bucket') {
      targetFrom = locked.from;
      targetTo = locked.to;
      drillPeriod = 'custom';
      state.customStart = targetFrom;
      state.customEnd = targetTo;
    } else if (state.selected) {
      targetFrom = state.selected.from;
      targetTo = state.selected.to;
      drillPeriod = targetFrom === targetTo ? 'day' : 'custom';
      if (drillPeriod === 'custom') {
        state.customStart = targetFrom;
        state.customEnd = targetTo;
      }
    }

    state.dimension = 'model';
    state.anchor = targetFrom || state.value.today;
    state.period = drillPeriod;
    state.selectedBar =
      targetFrom && targetTo
        ? dayIndex.totals(
            targetFrom,
            targetTo,
            {
              dimension: 'model',
              modelViewMode: state.modelViewMode,
              disabledModels: state.disabledModels,
              disabledUsers: state.disabledUsers,
              disabledProjects: state.disabledProjects,
            },
            true,
          )
        : null;
    changeTab('details', Boolean(state.selectedBar));
  });
  for (const [id, step] of [
    ['previous', -1],
    ['next', 1],
  ] as const) {
    $(id)?.addEventListener('click', () => {
      if (!state.anchor) return;
      state.selectedBar = null;
      state.anchor =
        state.period === 'day'
          ? shiftMonth(state.anchor, step)
          : state.period === 'week'
            ? addDays(state.anchor, step * 84)
            : shiftMonth(state.anchor, step * 12);
      chart.renderChart();
    });
  }

  let refreshMotion: Animation | null = null;
  let refreshDelay: ReturnType<typeof setTimeout> | null = null;
  let finishRefresh: (() => void) | null = null;
  $('refresh')?.addEventListener('click', async () => {
    if (state.busy || state.disposed) return;
    const button = $<HTMLButtonElement>('refresh');
    if (!button) return;
    state.busy = true;
    state.refreshError = null;
    const turn = 600;
    const started = performance.now();
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    refreshMotion =
      button.querySelector('svg')?.animate([{ transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' }], {
        duration: turn,
        iterations: Infinity,
      }) ?? null;
    try {
      state.projectOverviewKey = '';
      state.projectDetailKey = '';
      await options.onRefresh();
    } catch {
      if (!state.disposed) {
        state.refreshError = w('暂时无法刷新，请稍后重试', 'Refresh unavailable. Try again shortly.');
        renderFooterAlerts(ctx);
      }
    } finally {
      if (!state.disposed) {
        const elapsed = performance.now() - started;
        const remaining = Math.max(turn, Math.ceil(elapsed / turn) * turn) - elapsed;
        await new Promise<void>((resolve) => {
          finishRefresh = resolve;
          refreshDelay = setTimeout(resolve, Math.max(0, remaining));
        });
      }
      if (refreshDelay) clearTimeout(refreshDelay);
      refreshDelay = null;
      finishRefresh = null;
      refreshMotion?.cancel();
      refreshMotion = null;
      state.busy = false;
      if (!state.disposed) {
        button.disabled = false;
        button.setAttribute('aria-busy', 'false');
      }
    }
  });

  return {
    dismissGuide,
    syncPickers,
    syncAccountSwitcher: () => accountSwitcher.sync(),
    syncHeaderTabsThumb,
    animateTabPanel,
    syncPreferences: (prefs) => {
      if (!prefs || 'error' in prefs) return;
      prefsLoaded = true;
      if ('usageFontScale' in prefs) applyUsageFontScale(prefs.usageFontScale);
      const costChanged = applyCostPreferences(prefs);
      const styleChanged = 'themeStyle' in prefs ? applyThemeStyle(prefs.themeStyle) : false;
      settingsPopover?.syncPreferences(prefs);
      if ((costChanged || styleChanged) && state.value && dialog.open) render();
    },
    closeSubPopovers,
    loadPreferencesIfNeeded,
    dispose() {
      if (refreshDelay) clearTimeout(refreshDelay);
      if (thumbReadyRaf !== null) {
        cancelAnimationFrame(thumbReadyRaf);
        thumbReadyRaf = null;
      }
      headerTabsRo?.disconnect();
      headerTabsRo = null;
      finishRefresh?.();
      refreshMotion?.cancel();
      activeTabAnim?.cancel();
      activeTabAnim = null;
      accountSwitcher.dispose();
      dimPicker?.dispose();
      settingsPopover?.dispose();
      alertPopover?.dispose();
    },
  };
}
