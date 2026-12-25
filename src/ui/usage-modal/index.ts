// Shared local usage views. Values and model labels are inserted as text.
import type { PreferencesState, UsageBucketCounts, UsageSummarySnapshot } from '../../contracts/index.ts';
import {
  DEFAULT_THEME_STYLE,
  resolveCostCurrency,
  resolveCostExchangeRate,
  resolveCustomModelPrices,
  resolveThemeStyle,
} from '../../contracts/preferences.ts';
import { DEFAULT_COST_CURRENCY, DEFAULT_COST_EXCHANGE_RATE } from '../../shared/pricing.ts';
import { resolveHostPrivacy } from '../shared/privacy.ts';
import { customPricesSignature, UsageDayIndex, type AggregationQuery } from './aggregator.ts';
import { mountUsageDomShell, renderOnboardingGuide, resolveUsageBridge } from './dom-shell.ts';
import { bindUsageModalEvents, type UsageEventsCleanup } from './events.ts';
import { createFocusTrap } from './focus-trap.ts';
import { createHeatmapController } from './heatmap.ts';
import { renderHeaderAndLabels, renderWaitingState } from './localize-modal.ts';
import { bindManualModal, renderManualEntries } from './manual-modal.ts';
import { createOverviewInsightsController } from './overview-insights.ts';
import { UsagePalette } from './palette.ts';
import { bindPricingModal } from './pricing-modal.ts';
import { createProjectDetailController, type ProjectDetailController } from './project-detail.ts';
import { createStackedBarController } from './stacked-bar.ts';
import { createTooltipController } from './tooltip.ts';
import type {
  UsageDashboardHandle,
  UsageDashboardOptions,
  UsageModalState,
  UsageWindow,
} from './types.ts';

export type { UsageDashboardHandle, UsageDashboardOptions } from './types.ts';

// Lightweight streaming 64-bit FNV-1a fingerprint of UsageSummarySnapshot (ignoring updatedAt)
// so frequent polls avoid cloning and JSON.stringify-ing the entire multi-month ledger.
function usageSnapshotSignature(data: UsageSummarySnapshot): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5 ^ 0x9e3779b9;
  const mixByte = (b: number): void => {
    h1 = Math.imul(h1 ^ (b & 0xff), 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ((b + 31) & 0xff), 0x01000193) >>> 0;
  };
  const mixNum = (n: number | null | undefined): void => {
    if (n == null || !Number.isFinite(n)) {
      mixByte(0xfd);
      return;
    }
    mixByte(0xfe);
    const v = Math.trunc(n);
    mixByte(v & 0xff);
    mixByte((v >>> 8) & 0xff);
    mixByte((v >>> 16) & 0xff);
    mixByte((v >>> 24) & 0xff);
    const hi = Math.floor(v / 0x100000000);
    if (hi !== 0) {
      mixByte(hi & 0xff);
      mixByte((hi >>> 8) & 0xff);
    }
  };
  const mixStr = (s: string | null | undefined): void => {
    if (!s) {
      mixByte(0xfc);
      return;
    }
    mixByte(0xfb);
    mixNum(s.length);
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      mixByte(c & 0xff);
      if (c > 0xff) mixByte((c >>> 8) & 0xff);
    }
  };
  const mixBool = (b: boolean | undefined): void => {
    mixByte(b === true ? 1 : b === false ? 2 : 0);
  };
  const mixNumArr = (arr: readonly number[] | undefined): void => {
    if (!arr) {
      mixByte(0xfa);
      return;
    }
    mixNum(arr.length);
    for (let i = 0; i < arr.length; i++) mixNum(arr[i]);
  };
  const mixCounts = (c: {
    uncached?: number;
    cacheRead?: number;
    cacheWrite?: number;
    output?: number;
    total?: number;
    requests?: number;
  } | undefined): void => {
    if (!c) {
      mixByte(0xf9);
      return;
    }
    mixNum(c.total);
    mixNum(c.requests);
    mixNum(c.uncached);
    mixNum(c.cacheRead);
    mixNum(c.cacheWrite);
    mixNum(c.output);
  };
  const mixHourModels = (hm: Record<string, Record<string, UsageBucketCounts>> | undefined): void => {
    if (!hm) {
      mixByte(0xf7);
      return;
    }
    const hKeys = Object.keys(hm);
    mixNum(hKeys.length);
    for (let i = 0; i < hKeys.length; i++) {
      const hk = hKeys[i];
      mixStr(hk);
      const mMap = hm[hk];
      const mKeys = mMap ? Object.keys(mMap) : [];
      mixNum(mKeys.length);
      for (let j = 0; j < mKeys.length; j++) {
        const mk = mKeys[j];
        mixStr(mk);
        mixCounts(mMap[mk]);
      }
    }
  };

  mixStr(data.accountKey);
  mixStr(data.viewScope);
  mixStr(data.timeZone);
  mixStr(data.today);
  mixNum(data.todayTokens);
  mixNum(data.weekTokens);
  mixNum(data.monthTokens);
  mixNum(data.totalTokens);
  mixNum(data.legacyTokens);
  mixNum(data.unknownTokens);
  mixNum(data.unknownRequests);
  mixNum(data.partialRequests);
  mixNum(data.unreadableFiles);
  mixNum(data.requests);
  mixStr(data.firstDate);
  mixStr(data.source);
  mixStr(data.activeAccount);
  mixStr(data.recordingAccount);
  mixBool(data.localAccountMode);
  mixBool(data.syncing);
  mixStr(data.status);
  mixNum(data.missingConversations);
  mixNum(data.confirmedMissingConversations);
  mixNum(data.retryingConversations);
  mixBool(data.persistenceError);

  mixNumArr(data.todayHours);
  mixNumArr(data.todayHourRequests);
  mixHourModels(data.todayHourModels);

  const models = data.models || [];
  mixNum(models.length);
  for (let i = 0; i < models.length; i++) mixStr(models[i]);

  const users = data.users || [];
  mixNum(users.length);
  for (let i = 0; i < users.length; i++) mixStr(users[i]);

  const userMetaKeys = Object.keys(data.userMeta || {});
  mixNum(userMetaKeys.length);
  for (let i = 0; i < userMetaKeys.length; i++) {
    const k = userMetaKeys[i];
    const m = data.userMeta[k];
    mixStr(k);
    mixStr(m?.name);
    mixStr(m?.email);
    mixBool(m?.isLegacy);
  }

  const accounts = data.accounts || [];
  mixNum(accounts.length);
  for (let i = 0; i < accounts.length; i++) {
    const a = accounts[i];
    mixStr(a.id);
    mixStr(a.name);
    mixStr(a.email);
    mixBool(a.active);
    mixBool(a.primary);
  }

  const manuals = data.manualEntries || [];
  mixNum(manuals.length);
  for (let i = 0; i < manuals.length; i++) {
    const m = manuals[i];
    mixStr(m.id);
    mixStr(m.hash);
    mixStr(m.account);
    mixNum(m.timestamp);
    mixStr(m.model);
    mixStr(m.projectName);
    mixStr(m.note);
    mixNum(m.tokens?.total);
    mixNum(m.tokens?.prompt);
    mixNum(m.tokens?.candidates);
    mixNum(m.tokens?.cacheRead);
  }

  const days = data.days || [];
  mixNum(days.length);
  for (let i = 0; i < days.length; i++) {
    const d = days[i];
    mixStr(d.date);
    mixNum(d.legacyTokens);
    mixNumArr(d.hours);
    mixNumArr(d.hourRequests);
    mixHourModels(d.hourModels);
    const mKeys = Object.keys(d.models || {});
    mixNum(mKeys.length);
    for (let j = 0; j < mKeys.length; j++) {
      const mk = mKeys[j];
      mixStr(mk);
      mixCounts(d.models[mk]);
    }
    const uKeys = Object.keys(d.users || {});
    mixNum(uKeys.length);
    for (let j = 0; j < uKeys.length; j++) {
      const uk = uKeys[j];
      const u = d.users[uk];
      mixStr(uk);
      mixStr(u?.name);
      mixCounts(u);
      if (u?.models) {
        const umKeys = Object.keys(u.models);
        mixNum(umKeys.length);
        for (let k = 0; k < umKeys.length; k++) {
          const umk = umKeys[k];
          mixStr(umk);
          mixCounts(u.models[umk]);
        }
      } else {
        mixByte(0xf8);
      }
    }
  }

  return `${h1.toString(36)}:${h2.toString(36)}`;
}

export default function createUsageDashboard(options: UsageDashboardOptions): UsageDashboardHandle {
  const hostLabel = options.hostLabel ?? 'Antigravity';
  const initPrefs: Partial<PreferencesState> | null =
    options.initialPreferences && !('error' in options.initialPreferences)
      ? (options.initialPreferences as Partial<PreferencesState>)
      : null;
  const state: UsageModalState = {
    value: null,
    tab: 'overview',
    heatMode: 'day',
    period: 'day',
    year: null,
    anchor: null,
    selected: null,
    disabledModels: new Set(),
    disabledUsers: new Set(),
    disabledProjects: new Set(),
    dimension: 'model',
    projectOverview: null,
    projectOverviewKey: '',
    projectLoading: false,
    projectError: null,
    selectedProjectKey: null,
    projectDetail: null,
    projectDetailKey: '',
    projectDetailLoading: false,
    projectDetailError: null,
    activeConvId: null,
    modelViewMode: 'simple',
    expandedModelGroups: new Set(),
    hourlyMode: 'combined',
    lastKey: '',
    busy: false,
    opener: null,
    showAllModels: false,
    selectedBar: null,
    hourlyExpanded: false,
    customStart: '',
    customEnd: '',
    disposed: false,
    accountKey: null,
    currentBuckets: [],
    guideDismissed: Boolean(options.guideDismissed),
    guideSaving: false,
    guideError: false,
    guideSignature: null,
    lastManualSig: '',
    lastAccQueryKey: '',
    overviewRange: '30d',
    overviewFocus: 'today',
    lastReturnedFocus: null,
    trendMetric: 'tokens',
    overviewModelSort: 'tokens',
    overviewLockedRange: null,
    heatMetric: 'tokens',
    heatEndMonday: null,
    heatExpanded: false,
    chartMetric: 'tokens',
    refreshError: null,
    costCurrency: resolveCostCurrency(initPrefs?.costCurrency, DEFAULT_COST_CURRENCY),
    costExchangeRate: resolveCostExchangeRate(initPrefs?.costExchangeRate, DEFAULT_COST_EXCHANGE_RATE),
    customModelPrices: resolveCustomModelPrices(initPrefs?.customModelPrices),
    themeStyle: resolveThemeStyle(initPrefs?.themeStyle, DEFAULT_THEME_STYLE),
    hideAccountInfo: resolveHostPrivacy(options.initialPrivacy),
  };

  const { dialog, backdrop, context: ctx } = mountUsageDomShell(options, state);
  const { $, page } = ctx;
  const syncHostThemeAttrs = (): void => {
    const hostMode = (options.root.host as HTMLElement | null)?.dataset?.pulseTheme;
    const mode =
      hostMode === 'light' || hostMode === 'dark'
        ? hostMode
        : window.matchMedia?.('(prefers-color-scheme: light)').matches
          ? 'light'
          : 'dark';
    if (dialog.dataset.pulseTheme !== mode) dialog.dataset.pulseTheme = mode;
    if (page.dataset.pulseTheme !== mode) page.dataset.pulseTheme = mode;
    if (dialog.dataset.pulseStyle !== state.themeStyle) dialog.dataset.pulseStyle = state.themeStyle;
    if (page.dataset.pulseStyle !== state.themeStyle) page.dataset.pulseStyle = state.themeStyle;
  };
  syncHostThemeAttrs();
  const palette = new UsagePalette(() => dialog);
  const computeObservedThemeSig = (): string =>
    `${dialog.dataset.pulseTheme ?? ''}|${dialog.dataset.pulseStyle ?? ''}|${palette.themeSignature(options.root.host, state.themeStyle)}`;
  let lastObservedThemeSig = '';
  const dayIndex = new UsageDayIndex();
  const getQuery = (): AggregationQuery => ({
    dimension: state.dimension,
    modelViewMode: state.modelViewMode,
    disabledModels: state.disabledModels,
    disabledUsers: state.disabledUsers,
    disabledProjects: state.disabledProjects,
  });

  const tooltip = createTooltipController(ctx, palette);
  const heatmap = createHeatmapController(ctx, dayIndex, tooltip, undefined, palette);
  let events!: UsageEventsCleanup;
  let projectDetail!: ProjectDetailController;
  let projectReqEpoch = 0;
  let projectDetailEpoch = 0;

  const activeRangeBounds = (): { from: string; to: string } => {
    if (state.selectedBar) {
      return { from: state.selectedBar.from, to: state.selectedBar.to };
    }
    return {
      from: state.currentBuckets[0]?.from || state.value?.today || '',
      to: state.currentBuckets.at(-1)?.to || state.value?.today || '',
    };
  };

  const loadProjectDetail = async (projectKey: string, from: string, to: string): Promise<void> => {
    const scope = state.value?.viewScope || state.value?.accountKey || state.value?.activeAccount || null;
    const reqKey = `${scope || ''}|${projectKey}|${from}|${to}`;
    if (state.projectDetailKey === reqKey && (state.projectDetail || state.projectDetailLoading)) return;
    const bridge = resolveUsageBridge(options);
    if (typeof bridge?.getProjectDetail !== 'function') return;

    const myEpoch = ++projectDetailEpoch;
    state.projectDetailKey = reqKey;
    state.projectDetailLoading = true;
    state.projectDetailError = null;
    projectDetail.render();
    try {
      const res = await bridge.getProjectDetail({ projectKey, scope, from, to });
      if (state.disposed || myEpoch !== projectDetailEpoch) return;
      if (res && typeof res === 'object' && 'error' in res) {
        state.projectDetail = null;
        state.projectDetailError = res.error;
      } else {
        state.projectDetail = res;
      }
    } catch (err) {
      if (state.disposed || myEpoch !== projectDetailEpoch) return;
      state.projectDetail = null;
      state.projectDetailError = err instanceof Error ? err.message : ctx.w('加载失败', 'Load failed');
    } finally {
      if (!state.disposed && myEpoch === projectDetailEpoch) {
        state.projectDetailLoading = false;
        projectDetail.render();
      }
    }
  };

  const ensureProjectUsage = async (from: string, to: string): Promise<void> => {
    const scope = state.value?.viewScope || state.value?.accountKey || state.value?.activeAccount || null;
    const reqKey = `${scope || ''}|${from}|${to}`;
    if (state.projectOverviewKey === reqKey) return;
    const bridge = resolveUsageBridge(options);
    if (typeof bridge?.getProjectUsage !== 'function') return;

    const myEpoch = ++projectReqEpoch;
    state.projectOverviewKey = reqKey;
    state.projectLoading = true;
    state.projectError = null;
    try {
      const res = await bridge.getProjectUsage({ scope, from, to });
      if (state.disposed || myEpoch !== projectReqEpoch) return;
      if (res && typeof res === 'object' && 'error' in res) {
        state.projectOverview = null;
        state.projectOverviewKey = '';
        dayIndex.rebuildProjects(null);
        state.projectError = res.error;
      } else {
        state.projectOverview = res;
        dayIndex.rebuildProjects(res);
        if (state.selectedProjectKey) {
          if (res.projects.some((p) => p.projectKey === state.selectedProjectKey)) {
            const bounds = activeRangeBounds();
            void loadProjectDetail(state.selectedProjectKey, bounds.from || from, bounds.to || to);
          } else {
            state.selectedProjectKey = null;
            state.projectDetail = null;
            state.projectDetailKey = '';
          }
        }
      }
    } catch (err) {
      if (state.disposed || myEpoch !== projectReqEpoch) return;
      state.projectOverview = null;
      state.projectOverviewKey = '';
      dayIndex.rebuildProjects(null);
      state.projectError = err instanceof Error ? err.message : ctx.w('加载失败', 'Load failed');
    } finally {
      if (!state.disposed && myEpoch === projectReqEpoch) {
        state.projectLoading = false;
        if (state.tab === 'details') {
          if (state.dimension === 'project') chart.renderChart();
          renderManualEntries(ctx);
        }
      }
    }
  };

  const syncProjectDetailToActiveRange = (): void => {
    if (!state.selectedProjectKey) return;
    const { from, to } = activeRangeBounds();
    if (from && to) void loadProjectDetail(state.selectedProjectKey, from, to);
  };

  const selectProject = (projectKey: string): void => {
    state.selectedProjectKey = projectKey;
    state.projectDetailKey = '';
    chart.updateDrilldownView();
    if (state.dimension !== 'project') syncProjectDetailToActiveRange();
  };

  projectDetail = createProjectDetailController(ctx, palette, tooltip, selectProject);
  const chart = createStackedBarController(ctx, dayIndex, palette, tooltip, getQuery, {
    onSyncPickers: () => events?.syncPickers(),
    onProjectRange: (from, to) => {
      void ensureProjectUsage(from, to);
    },
    onSelectProject: selectProject,
    onRenderProjectDetail: () => projectDetail.render(),
    onProjectDrilldown: syncProjectDetailToActiveRange,
  });
  const manual = bindManualModal(ctx);

  const contentKey = (data: UsageSummarySnapshot): string =>
    `${usageSnapshotSignature(data)}|${options.language.language}|${palette.themeSignature(options.root.host, state.themeStyle)}|${state.costCurrency}|${state.costExchangeRate}|${customPricesSignature(state.customModelPrices)}|${state.hideAccountInfo ? '1' : '0'}`;

  let render = (): void => {};

  const pricingModal = bindPricingModal(ctx, {
    onApplyLocal: (next) => {
      state.costCurrency = next.costCurrency;
      state.costExchangeRate = next.costExchangeRate;
      state.customModelPrices = next.customModelPrices;
      events?.syncPickers();
      if (state.value && dialog.open) render();
    },
    onSaved: (prefs) => {
      if (prefs && !('error' in prefs)) {
        options.onPreferencesSaved?.(prefs);
      }
    },
  });

  const overviewInsights = createOverviewInsightsController(ctx, dayIndex, palette, tooltip, {
    onOpenPricing: () => {
      events?.closeSubPopovers(false);
      heatmap.closeYear(false);
      tooltip.hide();
      pricingModal.open($('ov-pricing-badge'));
    },
    onDrillDate: (from, to, period) => {
      if (!state.value) return;
      const prevTab = state.tab;
      events?.closeSubPopovers(false);
      heatmap.closeYear(false);
      tooltip.hide();
      state.anchor = from || state.value.today;
      state.period = period ?? (from && to && from !== to ? 'week' : 'day');
      state.tab = 'details';
      state.dimension = 'model';
      state.selectedBar = from && to ? dayIndex.totals(from, to, getQuery(), true) : null;
      if (prevTab !== 'details') page.scrollTop = 0;
      render();
      if (prevTab !== 'details') {
        events?.animateTabPanel($('details'));
      }
    },
  });

  ctx.syncOverviewLink = (source) => {
    if (state.disposed || !state.value || state.tab !== 'overview') return;
    if (source === 'heatmap') {
      overviewInsights.render();
    } else {
      heatmap.renderHeat();
    }
  };

  const focusTrap = createFocusTrap(ctx, {
    onCloseYear: (restore) => heatmap.closeYear(restore),
    onIsYearOpen: () => heatmap.isYearOpen(),
    onIsPricingOpen: () => pricingModal.isOpen(),
    onClosePricingModal: (restore) => pricingModal.close(restore),
    onCloseSubPopovers: (restore = false) => {
      let closed = false;
      if (projectDetail.isPickerOpen()) {
        projectDetail.closePicker(restore);
        closed = true;
      }
      if (events?.closeSubPopovers(restore)) closed = true;
      return closed;
    },
    onCloseManualModal: (restore) => manual.closeManualModal(restore),
  });

  render = (): void => {
    syncHostThemeAttrs();
    lastObservedThemeSig = computeObservedThemeSig();
    renderOnboardingGuide(ctx, palette);
    const value = state.value;
    if (!value) {
      events?.closeSubPopovers(false);
      heatmap.closeYear(false);
      tooltip.hide();
      renderWaitingState(ctx);
      return;
    }

    state.refreshError = null;
    state.lastKey = contentKey(value);
    const waitEl = $('usage-waiting');
    if (waitEl) {
      waitEl.hidden = true;
      if (waitEl.classList.contains('is-skeleton')) {
        waitEl.classList.remove('is-skeleton');
        waitEl.replaceChildren();
      }
    }
    palette.sync(value, state.modelViewMode, options.root.host, state.themeStyle, state.customModelPrices);

    renderHeaderAndLabels(ctx, hostLabel);
    events?.syncHeaderTabsThumb(true);
    events?.syncPickers();
    pricingModal.localize();
    manual.localize();
    void events?.syncAccountSwitcher();
    manual.syncAccountLabels();
    $('hourly-section')?.classList.toggle('is-open', state.hourlyExpanded);

    if (state.tab === 'overview') {
      overviewInsights.render();
      heatmap.renderHeat();
    } else {
      renderManualEntries(ctx);
      chart.renderChart();
    }
  };

  let updateUsageSnapshot = (_data: UsageSummarySnapshot | null | undefined): void => {};

  events = bindUsageModalEvents(ctx, options, {
    palette,
    dayIndex,
    tooltip,
    heatmap,
    chart,
    pricingModal,
    manualModal: manual,
    onApplySwitchedUsage: (usage) => {
      if (state.disposed) return;
      options.onAccountSwitched?.(usage);
      updateUsageSnapshot(usage);
    },
    render,
  });

  syncHostThemeAttrs();
  lastObservedThemeSig = computeObservedThemeSig();

  const themeObserver = new MutationObserver(() => {
    if (state.disposed) return;
    syncHostThemeAttrs();
    if (!state.value || !dialog.open) return;
    const nextThemeSig = computeObservedThemeSig();
    if (nextThemeSig === lastObservedThemeSig) return;
    lastObservedThemeSig = nextThemeSig;
    const key = contentKey(state.value);
    if (key !== state.lastKey) {
      state.lastKey = key;
      render();
    }
  });
  if (options.root.host) {
    themeObserver.observe(options.root.host, { attributes: true, attributeFilter: ['style', 'data-pulse-theme', 'data-pulse-style'] });
  }

  updateUsageSnapshot = (data) => {
    if (state.disposed) return;
    if (!data) {
      if (!state.value) return;
      state.value = null;
      state.lastKey = '';
      dayIndex.rebuild(null);
      if (dialog.open) render();
      return;
    }
    if (
      (state.accountKey && state.accountKey !== data.accountKey) ||
      (state.value?.viewScope && data.viewScope && state.value.viewScope !== data.viewScope)
    ) {
      state.selected = null;
      state.selectedBar = null;
      state.disabledModels.clear();
      state.disabledUsers.clear();
      state.disabledProjects.clear();
      state.expandedModelGroups.clear();
      state.projectOverview = null;
      state.projectOverviewKey = '';
      dayIndex.rebuildProjects(null);
      state.selectedProjectKey = null;
      state.projectDetail = null;
      state.projectDetailKey = '';
      state.lastAccQueryKey = '';
      state.overviewLockedRange = null;
      state.lastReturnedFocus = null;
      state.refreshError = null;
      // Preserve active Details & Overview time windows across account switches.
      if (!state.year) {
        state.year = data.today.slice(0, 4);
      }
      if (!state.anchor || state.anchor > data.today) {
        state.anchor = data.today;
      }
    }
    state.accountKey = data.accountKey;
    state.value = data;
    if (!dialog.open) return;
    const key = contentKey(data);
    if (key === state.lastKey) return;
    state.lastKey = key;
    dayIndex.rebuild(data);
    render();
  };

  return {
    open(data, trigger) {
      if (!data || state.disposed) return;
      state.accountKey = data.accountKey;
      state.value = data;
      state.opener = (trigger as HTMLElement | null) ?? null;
      state.year ||= data.today.slice(0, 4);
      state.anchor ||= data.today;
      dayIndex.rebuild(data);
      events.loadPreferencesIfNeeded();
      render();
      focusTrap.present();
      events.syncHeaderTabsThumb(false);
    },
    showWaiting(message) {
      if (state.disposed) return;
      state.value = null;
      state.lastKey = '';
      syncHostThemeAttrs();
      lastObservedThemeSig = computeObservedThemeSig();
      events.closeSubPopovers(false);
      heatmap.closeYear(false);
      tooltip.hide();
      renderWaitingState(ctx, { skeleton: true, message, hostLabel });
      focusTrap.present();
      events.syncHeaderTabsThumb(false);
    },
    update: updateUsageSnapshot,
    restoreModal() {
      if (options.displayMode === 'fullpage') return;
      if (!state.disposed && dialog.open && dialog.isConnected && !dialog.matches(':popover-open')) {
        heatmap.closeYear(false);
        focusTrap.present();
      }
    },
    close: focusTrap.close,
    syncGuideDismissed() {
      if ((window as UsageWindow).__agPulseUsageGuidePreview !== true) events.dismissGuide();
    },
    syncPreferences(prefs) {
      events.syncPreferences(prefs);
    },
    syncPrivacy(privacy) {
      if (state.disposed) return;
      const next = resolveHostPrivacy(privacy);
      if (next === state.hideAccountInfo) return;
      state.hideAccountInfo = next;
      state.lastManualSig = '';
      if (state.value && dialog.open) render();
    },
    dispose() {
      state.disposed = true;
      themeObserver.disconnect();
      events.dispose();
      overviewInsights.dispose();
      pricingModal.dispose();
      projectDetail.dispose();
      chart.dispose();
      heatmap.dispose();
      focusTrap.dispose();
      dialog.remove();
      backdrop.remove();
    },
    get isOpen() {
      return dialog.open;
    },
  };
}
