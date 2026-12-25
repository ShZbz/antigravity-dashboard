import { DEFAULT_THEME_STYLE, resolveFontScale, resolveThemeStyle, type ThemeStyle } from '../../contracts/preferences.ts';
import { setAttr, setHidden, setText } from '../../shared/dom.ts';
import { createPanelDashboardI18n } from '../i18n/index.ts';
import { FONT_CONTROL_CSS } from '../shared/font-popover.ts';
import quotaRingsCss from '../shared/quota-rings.css';
import { createQuotaRingsController } from '../shared/quota-rings.ts';
import { attachAgPulseTheme } from '../theme/index.ts';
import { bindContextCardEvents } from './context-card.ts';
import { createCardSwitcher, createDomLookup, setExpandedState, syncPinBottom } from './dom-motion.ts';
import { bindModelMixEvents, renderModelMix } from './model-mix.ts';
import { createPanelController } from './polling.ts';
import { renderQuotaAndSpeedSections, updateCountdowns } from './quota-section.ts';
import { initPanelSettingsPopover } from './settings-binding.ts';
import { bindSubagentEvents, renderSubagentsSection } from './subagent-tree.ts';
import { focusTimelineNodeByStep, renderTimeline, showSwimlaneTip } from './swimlane-timeline.ts';
import { formatClock } from './timeline-helpers.ts';
import type { PanelDomContext, PanelState, PanelWindow } from './types.ts';
import { createPanelUsageBridge } from './usage-bridge.ts';

function injectStyleBeforeLinks(id: string, cssText: string): void {
  if (document.getElementById(id)) return;
  const styleEl = document.createElement('style');
  styleEl.id = id;
  styleEl.textContent = cssText;
  const firstStyleLink = document.head.querySelector?.('link[rel="stylesheet"]') ?? null;
  if (firstStyleLink && typeof document.head.insertBefore === 'function') {
    document.head.insertBefore(styleEl, firstStyleLink);
  } else {
    document.head.append(styleEl);
  }
}

function initPanel(): void {
  const panelWin = window as PanelWindow;
  if (!document.querySelector('.widget') || panelWin.__agPulsePanelInstalled) return;
  panelWin.__agPulsePanelInstalled = true;

  // CSP-safe logo fallback (replaces inline onerror in index.html).
  const brandLogo = document.querySelector<HTMLImageElement>('.brand-logo');
  if (brandLogo) {
    const showLogoFallback = (): void => {
      brandLogo.style.display = 'none';
      const fallback = brandLogo.nextElementSibling as HTMLElement | null;
      if (fallback) fallback.style.display = 'block';
    };
    brandLogo.addEventListener('error', showLogoFallback, { once: true });
    if (brandLogo.complete && brandLogo.naturalWidth === 0) showLogoFallback();
  }

  const localGet = (key: string): string | null => {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  };
  const localSet = (key: string, value: string): void => {
    try {
      localStorage.setItem(key, value);
    } catch {
      // ignore storage errors in constrained webviews
    }
  };

  const applySidebarFontScale = (scale: unknown): void => {
    const resolved = String(resolveFontScale(scale));
    if (document.documentElement.style.getPropertyValue('--pulse-sidebar-font-scale') !== resolved) {
      document.documentElement.style.setProperty('--pulse-sidebar-font-scale', resolved);
    }
  };

  const readBootThemeStyle = (): ThemeStyle => {
    const bootStyle = document.documentElement.dataset.pulseStyle;
    if (bootStyle === 'spectrum' || bootStyle === 'native') return bootStyle;
    return resolveThemeStyle(localGet('ag-pulse-theme-style'), DEFAULT_THEME_STYLE);
  };

  const readBootFontScale = (): number => {
    const inlineScale = document.documentElement.style.getPropertyValue('--pulse-sidebar-font-scale').trim();
    const raw = inlineScale || localGet('ag-pulse-sidebar-font-scale');
    return resolveFontScale(raw ? Number(raw) : undefined);
  };

  // Apply initial font scale and shared stylesheets BEFORE attaching the theme
  // MutationObserver so cold start avoids extra style/head recalc passes.
  applySidebarFontScale(readBootFontScale());
  // Insert shared quota-rings CSS before <link rel="stylesheet"> so @container and
  // .motion-reduced overrides in styles.css remain higher in cascade order.
  injectStyleBeforeLinks('ag-pulse-quota-rings-style', quotaRingsCss);
  if (!document.getElementById('ag-pulse-font-popover-style')) {
    const styleEl = document.createElement('style');
    styleEl.id = 'ag-pulse-font-popover-style';
    styleEl.textContent = FONT_CONTROL_CSS;
    document.head.append(styleEl);
  }

  const theme = { attach: attachAgPulseTheme };
  const initialThemeStyle = readBootThemeStyle();
  if (
    document.documentElement.dataset.pulseStyle === 'spectrum' ||
    document.documentElement.dataset.pulseStyle === 'native'
  ) {
    localSet('ag-pulse-theme-style', initialThemeStyle);
  }
  let themeController = theme.attach(document.documentElement, { style: initialThemeStyle });

  const bootLang = document.documentElement.dataset.pulseLang;
  const initialLang = bootLang === 'zh-CN' || bootLang === 'en' ? bootLang : localGet('ag-pulse-language');
  const language = createPanelDashboardI18n(initialLang);
  const t = language.t;
  const host = panelWin.sidecar;
  if (!host) document.body.classList.add('standalone');

  const state: PanelState = {
    snapshot: null,
    selectedGroup: localGet('ag-pulse-group'),
    group: null,
    pending: false,
    timer: null,
    serverOffset: 0,
    lastExpiredRefresh: 0,
    selectedCard: 'speed',
    refreshRequest: null,
    manualRequest: null,
    syncingFromRefresh: false,
    lastThemeKey: null,
    lastLocalizedKey: null,
    mixMetric: 'total',
    mixScope: 'session',
    mixScopeManual: false,
    mixActiveId: null,
    mixHoverId: null,
    lastMixSig: null,
    mixDisplayModels: [],
    ctxSliceActiveId: null,
    ctxSliceHoverId: null,
    lastCtxBreakdownSig: null,
    timelineEnabled: false,
    timelineEpoch: 0,
    timelineBusy: false,
    timelineNoticeKey: null,
    timelineNoticeIsError: false,
    lastTimelineSig: null,
    lastTimelineRender: [],
    lastTimelineClearAt: 0,
    pinnedSwimlaneIdx: -1,
    lastTaskId: null,
    lastSubagentsSig: null,
    treeState: new Map(),
    detailState: new Set(),
    timelineToggled: new Map(),
  };

  let ctx!: PanelDomContext;
  let controller!: ReturnType<typeof createPanelController>;
  let usageBridge!: ReturnType<typeof createPanelUsageBridge>;
  let pageDisposed = false;

  const applySidebarThemeStyle = (style: unknown): ThemeStyle => {
    const resolved = resolveThemeStyle(style, DEFAULT_THEME_STYLE);
    themeController.setStyle(resolved);
    localSet('ag-pulse-theme-style', resolved);
    controller?.syncThemeStyleCache(resolved);
    usageBridge?.syncStyle(resolved);
    return resolved;
  };

  const render = (): void => {
    const snapshot = state.snapshot;
    if (!snapshot) return;
    const speed = snapshot.speed;

    renderQuotaAndSpeedSections(ctx, snapshot);

    const activeConvId = speed?.modelTimeline?.cascadeId || speed?.conversationId || snapshot.conversationId || null;
    if (activeConvId && activeConvId !== state.lastTaskId) {
      state.treeState.clear();
      state.detailState.clear();
      state.timelineToggled.clear();
      state.mixScopeManual = false;
      state.mixActiveId = null;
      state.mixHoverId = null;
      state.ctxSliceActiveId = null;
      state.ctxSliceHoverId = null;
      state.lastCtxBreakdownSig = null;
      const overheadDetails = ctx.$<HTMLDetailsElement>('context-overhead-details');
      if (overheadDetails) overheadDetails.open = false;
      const convDetails = ctx.$<HTMLDetailsElement>('context-conv-details');
      if (convDetails) convDetails.open = false;
      state.lastTaskId = activeConvId;
      state.lastSubagentsSig = null;
      state.lastMixSig = null;
      state.lastTimelineSig = null;
    }

    renderModelMix(ctx, speed);
    renderSubagentsSection(ctx, snapshot);
    renderTimeline(ctx, speed);

    setHidden(ctx.$('cache-note'), true);
    const dot = ctx.$('connection-dot');
    const dotClass = `connection-dot ${snapshot.connection}`;
    if (dot && dot.className !== dotClass) dot.className = dotClass;
    setAttr(dot, 'title', t(snapshot.connection === 'live' ? 'live' : snapshot.connection === 'stale' ? 'stale' : 'offline'));

    const timestamp = snapshot.quotaUpdatedAt ? formatClock(ctx, snapshot.quotaUpdatedAt) : null;
    const healthNote = ctx.$('health-note');
    setText(
      healthNote,
      language.errorMessage(snapshot.error || snapshot.sessionError) ||
        (timestamp ? t('health', { time: timestamp }) : t('firstUpdate')),
    );
    healthNote?.classList.toggle('warning', snapshot.connection !== 'live' || Boolean(snapshot.sessionError));

    const integration = snapshot.integration;
    const activePortPresent = Boolean(integration?.activePortPresent);
    const debugEnabled =
      integration?.debugLaunchEnabled ??
      (snapshot.preferences && !('error' in snapshot.preferences) ? snapshot.preferences.debugLaunchEnabled : false);
    let integrationMsg = '';
    if (integration && !['mounted', 'disabled'].includes(integration.state)) {
      if (activePortPresent) {
        integrationMsg =
          language.language === 'zh-CN'
            ? '内嵌栏正在自动重连；此面板仍可查看统计。'
            : 'Inline widget is reconnecting automatically; statistics remain available in this panel.';
      } else if (debugEnabled) {
        integrationMsg = t('integrationRestartHint');
      }
    }
    setText(ctx.$('integration-note'), integrationMsg);
    handleUpdateCountdowns();
  };

  const handleUpdateCountdowns = (forceDom = false): void => {
    updateCountdowns(
      ctx,
      () => {
        setTimeout(() => void controller.refresh(true), 0);
      },
      { forceDom },
    );
  };

  ctx = {
    state,
    language,
    preferences: null as never,
    themeController,
    setThemeController: (next) => {
      themeController = next;
      ctx.themeController = next;
    },
    setPreferences: (next) => { ctx.preferences = next; },
    host,
    $: createDomLookup(),
    localGet,
    localSet,
  };

  usageBridge = createPanelUsageBridge({
    ctx,
    panelWin,
    theme,
    getController: () => controller,
    applySidebarFontScale,
    applySidebarThemeStyle,
    isPageDisposed: () => pageDisposed,
  });

  controller = createPanelController(ctx, {
    render,
    updateCountdowns: () => handleUpdateCountdowns(),
    isUsageOpen: usageBridge.isOpen,
    onTheme: usageBridge.syncTheme,
    onPrivacy: usageBridge.syncPrivacy,
    onThemeStyle: (style) => {
      themeController.setStyle(style);
      usageBridge.syncStyle(style);
    },
    onUsage: usageBridge.updateIfOpen,
  });
  ctx.preferences = controller.connectPreferences();

  const showCard = createCardSwitcher(ctx);
  bindContextCardEvents(ctx);
  bindSubagentEvents(ctx);
  bindModelMixEvents(ctx, render);

  const quotaPill = ctx.$<HTMLButtonElement>('quota-rings-pill');
  const quotaPopover = ctx.$('quota-popover');
  const initQuotaRings = (): void => {
    if (!quotaPill || !quotaPopover || ctx.quotaRings) return;
    ctx.quotaRings = createQuotaRingsController({
      pill: quotaPill,
      popover: quotaPopover,
      language,
      onBeforeOpen: () => handleUpdateCountdowns(true),
    });
  };
  initQuotaRings();

  const initSettings = (): void => {
    initPanelSettingsPopover({ ctx, controller, usageBridge, applySidebarFontScale, applySidebarThemeStyle, render });
  };
  initSettings();

  ctx.$('timeline-enable-btn')?.addEventListener('click', () => { void controller.setTimelineEnabled(true); });
  ctx.$('timeline-disable-btn')?.addEventListener('click', () => {
    state.pinnedSwimlaneIdx = -1;
    void controller.setTimelineEnabled(false);
  });
  ctx.$('timeline-clear-btn')?.addEventListener('click', () => {
    state.pinnedSwimlaneIdx = -1;
    void controller.clearTimelineData();
  });

  const swimlanesEl = ctx.$('timeline-swimlanes');
  swimlanesEl?.addEventListener('pointerover', (event) => {
    const seg = (event.target instanceof Element ? event.target : null)?.closest<HTMLElement>('.timeline-seg[data-seg-idx]');
    if (seg) showSwimlaneTip(ctx, Number(seg.dataset.segIdx));
  });
  swimlanesEl?.addEventListener('pointerleave', () => showSwimlaneTip(ctx, state.pinnedSwimlaneIdx));
  swimlanesEl?.addEventListener('focusin', (event) => {
    const seg = (event.target instanceof Element ? event.target : null)?.closest<HTMLElement>('.timeline-seg[data-seg-idx]');
    if (seg) showSwimlaneTip(ctx, Number(seg.dataset.segIdx));
  });
  swimlanesEl?.addEventListener('focusout', (event) => {
    if (!swimlanesEl.contains(event.relatedTarget as Node | null)) showSwimlaneTip(ctx, state.pinnedSwimlaneIdx);
  });
  swimlanesEl?.addEventListener('click', (event) => {
    const segEl = (event.target instanceof Element ? event.target : null)?.closest<HTMLElement>('.timeline-seg[data-seg-idx]');
    if (!segEl) return;
    const idx = Number(segEl.dataset.segIdx);
    state.pinnedSwimlaneIdx = state.pinnedSwimlaneIdx === idx ? -1 : idx;
    showSwimlaneTip(ctx, state.pinnedSwimlaneIdx >= 0 ? state.pinnedSwimlaneIdx : idx);
    const segData = state.lastTimelineRender[idx];
    if (segData?.stepStart != null) focusTimelineNodeByStep(ctx, segData.stepStart);
  });
  ctx.$('timeline-tree')?.addEventListener('click', (event) => {
    const row = (event.target instanceof Element ? event.target : null)?.closest<HTMLElement>('.timeline-node-row');
    const nodeEl = row?.closest<HTMLElement>('.timeline-node');
    const btn = row?.querySelector<HTMLElement>(':scope > .timeline-toggle-btn');
    const kids = nodeEl?.querySelector<HTMLElement>(':scope > .timeline-children');
    if (!btn || !kids || !nodeEl?.dataset.nodeId) return;
    const expanded = btn.getAttribute('aria-expanded') !== 'true';
    state.timelineToggled.set(nodeEl.dataset.nodeId, !expanded);
    setAttr(btn, 'aria-expanded', String(expanded));
    setExpandedState(kids, expanded, true);
  });

  ctx.$('refresh-button')?.addEventListener('click', controller.refreshManually);

  let countdownTimer: ReturnType<typeof setInterval> | null = null;
  const startCountdownTimer = (): void => {
    if (countdownTimer !== null || document.hidden) return;
    countdownTimer = setInterval(() => handleUpdateCountdowns(false), 1000);
  };
  const stopCountdownTimer = (): void => {
    if (countdownTimer !== null) {
      clearInterval(countdownTimer);
      countdownTimer = null;
    }
  };

  const openUsageBtn = ctx.$<HTMLButtonElement>('open-usage-button');
  openUsageBtn?.addEventListener('click', () => {
    if (openUsageBtn.disabled) return;
    openUsageBtn.disabled = true;
    void usageBridge.open(openUsageBtn).finally(() => {
      openUsageBtn.disabled = false;
    });
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stopCountdownTimer();
    } else {
      startCountdownTimer();
      handleUpdateCountdowns(false);
      void controller.refresh();
    }
  });
  window.addEventListener('pagehide', () => {
    pageDisposed = true;
    ctx.quotaRings?.dispose();
    ctx.quotaRings = null;
    stopCountdownTimer();
    controller.stopTimers();
    ctx.settingsPopover?.dispose();
    ctx.settingsPopover = null;
    usageBridge.dispose();
    ctx.themeController.dispose();
    ctx.preferences.dispose();
  });
  window.addEventListener('pageshow', (event) => {
    if (!event.persisted) return;
    pageDisposed = false;
    ctx.setThemeController(
      theme.attach(document.documentElement, {
        style: readBootThemeStyle(),
      }),
    );
    ctx.setPreferences(controller.connectPreferences());
    initQuotaRings();
    initSettings();
    startCountdownTimer();
    controller.resumeTimers();
    void controller.refresh();
  });

  startCountdownTimer();
  controller.localize();
  showCard('speed');
  syncPinBottom(ctx);
  void controller.refresh();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initPanel, { once: true });
else initPanel();
