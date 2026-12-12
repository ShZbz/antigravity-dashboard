import type { PreferencesSnapshot, ThemeStyle } from '../../contracts/index.ts';
import {
  DEFAULT_THEME_STYLE,
  resolveCostCurrency,
  resolveCostExchangeRate,
  resolveCustomModelPrices,
  resolveFontScale,
  resolveThemeStyle,
} from '../../contracts/preferences.ts';
import { createFontPopover } from '../shared/font-popover.ts';
import type { UsageDayIndex } from './aggregator.ts';
import { addDays, customPricesSignature, shiftMonth } from './aggregator.ts';
import { renderOnboardingGuide, resolveUsageBridge } from './dom-shell.ts';
import type { HeatmapController } from './heatmap.ts';
import { renderHourlySpline } from './hourly-spline.ts';
import { syncChartMetricToggle, syncModelViewToggle, syncStyleSwitcher } from './localize-modal.ts';
import type { UsagePalette } from './palette.ts';
import { createPopoverListbox } from './picker.ts';
import type { PricingModalController } from './pricing-modal.ts';
import type { StackedBarController } from './stacked-bar.ts';
import type { TooltipController } from './tooltip.ts';
import type {
  UsageDashboardOptions,
  UsageDimension,
  UsageDomContext,
  UsageHeatMode,
  UsageMetricMode,
  UsagePeriod,
  UsageTab,
} from './types.ts';

export interface UsageEventsCleanup {
  dismissGuide: () => void;
  syncPickers: () => void;
  syncPreferences: (prefs?: Partial<PreferencesSnapshot> | null) => void;
  closeSubPopovers: () => boolean;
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
    render: () => void;
  },
): UsageEventsCleanup {
  const { $, view, page, dialog, state, text, zh, w } = ctx;
  const { palette, dayIndex, tooltip, heatmap, chart, pricingModal, render } = deps;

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

  const fontTrigger = $<HTMLButtonElement>('font-settings');
  const fontPopover = fontTrigger
    ? createFontPopover({
        trigger: fontTrigger,
        mountRoot: view,
        getLanguage: () => options.language.language,
        initial: options.initialPreferences ?? null,
        onChange: async (update, next) => {
          applyUsageFontScale(next.usageFontScale);
          const bridge = resolveUsageBridge(options);
          try {
            if (typeof bridge?.setPreferences === 'function') {
              const saved = await bridge.setPreferences(update);
              if (saved && typeof saved === 'object' && !('error' in saved)) {
                fontPopover?.sync(saved);
                applyUsageFontScale(saved.usageFontScale);
                options.onPreferencesSaved?.(saved);
              }
            }
          } catch {
            // Keep optimistic preview if persistence fails.
          }
        },
      })
    : null;

  let prefsLoaded = Boolean(options.initialPreferences && !('error' in options.initialPreferences));
  const loadPreferencesIfNeeded = (): void => {
    fontPopover?.localize();
    pricingModal.localize();
    if (prefsLoaded) return;
    prefsLoaded = true;
    const bridge = resolveUsageBridge(options);
    if (typeof bridge?.getPreferences !== 'function') return;
    void bridge
      .getPreferences()
      .then((prefs) => {
        if (state.disposed || !prefs || typeof prefs !== 'object' || 'error' in prefs) return;
        fontPopover?.sync(prefs);
        applyUsageFontScale(prefs.usageFontScale);
        const costChanged = applyCostPreferences(prefs);
        const styleChanged = 'themeStyle' in prefs ? applyThemeStyle(prefs.themeStyle) : false;
        options.onPreferencesSaved?.(prefs);
        if ((costChanged || styleChanged) && state.value && dialog.open) render();
      })
      .catch(() => {
        prefsLoaded = false;
      });
  };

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
    fontPopover?.localize();
    pricingModal.localize();
  };

  const closeSubPopovers = (): boolean => {
    let closed = false;
    if (dimPicker?.isOpen()) {
      dimPicker.close();
      closed = true;
    }
    if (fontPopover?.element.matches(':popover-open')) {
      fontPopover.close();
      closed = true;
    }
    return closed;
  };

  $('pricing-settings')?.addEventListener('click', () => {
    closeSubPopovers();
    heatmap.closeYear(false);
    tooltip.hide();
    pricingModal.open();
  });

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

  const changeTab = (next: UsageTab): void => {
    heatmap.closeYear(false);
    state.tab = next;
    state.selectedBar = null;
    tooltip.hide();
    render();
  };
  $('overview-tab')?.addEventListener('click', () => changeTab('overview'));
  $('details-tab')?.addEventListener('click', () => changeTab('details'));

  for (const b of view.querySelectorAll<HTMLElement>('[data-heat-metric]')) {
    b.addEventListener('click', () => {
      const next: UsageMetricMode = b.dataset.heatMetric === 'cost' ? 'cost' : 'tokens';
      if (state.heatMetric === next) return;
      state.heatMetric = next;
      for (const btn of view.querySelectorAll<HTMLElement>('[data-heat-metric]')) {
        btn.setAttribute('aria-pressed', String(btn.dataset.heatMetric === state.heatMetric));
      }
      heatmap.renderHeat();
    });
  }
  for (const b of view.querySelectorAll<HTMLElement>('[data-heat]')) {
    b.addEventListener('click', () => {
      state.heatMode = (b.dataset.heat as UsageHeatMode) || 'day';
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
  $('hourly-mode-combined')?.addEventListener('click', (e) => {
    e.stopPropagation();
    state.hourlyMode = 'combined';
    state.hourlyExpanded = true;
    renderHourlySpline(ctx, dayIndex, tooltip);
  });
  $('hourly-mode-today')?.addEventListener('click', (e) => {
    e.stopPropagation();
    state.hourlyMode = 'today';
    state.hourlyExpanded = true;
    renderHourlySpline(ctx, dayIndex, tooltip);
  });
  $('hourly-toggle')?.addEventListener('click', () => {
    state.hourlyExpanded = !state.hourlyExpanded;
    renderHourlySpline(ctx, dayIndex, tooltip);
  });

  $('selection-details')?.addEventListener('click', () => {
    if (!state.value) return;
    state.anchor = state.selected?.from || state.value.today;
    state.period = state.heatMode;
    changeTab('details');
  });
  for (const [id, step] of [['previous', -1], ['next', 1]] as const) {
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
  for (const btn of view.querySelectorAll<HTMLButtonElement>('#style-switcher [data-theme-style]')) {
    btn.addEventListener('click', async () => {
      const nextStyle = resolveThemeStyle(btn.dataset.themeStyle, DEFAULT_THEME_STYLE);
      if (nextStyle === state.themeStyle) return;
      applyThemeStyle(nextStyle);
      if (state.value && dialog.open) render();
      const bridge = resolveUsageBridge(options);
      try {
        if (typeof bridge?.setPreferences === 'function') {
          const saved = await bridge.setPreferences({ themeStyle: nextStyle });
          if (saved && typeof saved === 'object' && !('error' in saved)) {
            if ('themeStyle' in saved) applyThemeStyle(saved.themeStyle);
            options.onPreferencesSaved?.(saved);
          }
        }
      } catch {
        // Keep optimistic style preview if persistence fails transiently.
      }
    });
  }

  $('locale')?.addEventListener('click', () => void options.onLanguage(zh() ? 'en' : 'zh-CN'));

  let refreshMotion: Animation | null = null;
  let refreshDelay: ReturnType<typeof setTimeout> | null = null;
  let finishRefresh: (() => void) | null = null;
  $('refresh')?.addEventListener('click', async () => {
    if (state.busy || state.disposed) return;
    const button = $<HTMLButtonElement>('refresh');
    if (!button) return;
    state.busy = true;
    const turn = 600;
    const started = performance.now();
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    refreshMotion = button.querySelector('svg')?.animate(
      [{ transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' }],
      { duration: turn, iterations: Infinity },
    ) ?? null;
    try {
      state.projectOverviewKey = '';
      state.projectDetailKey = '';
      await options.onRefresh();
    } catch {
      if (!state.disposed) {
        text('alert-text', w('暂时无法刷新，请稍后重试', 'Refresh unavailable. Try again shortly.'));
        const alertEl = $('alert');
        if (alertEl) alertEl.hidden = false;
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
    syncPreferences: (prefs) => {
      if (!prefs || 'error' in prefs) return;
      prefsLoaded = true;
      fontPopover?.sync(prefs);
      if ('usageFontScale' in prefs) applyUsageFontScale(prefs.usageFontScale);
      const costChanged = applyCostPreferences(prefs);
      const styleChanged = 'themeStyle' in prefs ? applyThemeStyle(prefs.themeStyle) : false;
      if ((costChanged || styleChanged) && state.value && dialog.open) render();
    },
    closeSubPopovers,
    loadPreferencesIfNeeded,
    dispose() {
      if (refreshDelay) clearTimeout(refreshDelay);
      finishRefresh?.();
      refreshMotion?.cancel();
      dimPicker?.dispose();
      fontPopover?.dispose();
    },
  };
}
