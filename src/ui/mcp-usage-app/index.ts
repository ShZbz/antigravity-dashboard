import { App } from './sep1865-client.ts';
import type {
  HostPrivacyConfig,
  HostThemeConfig,
  LanguageCode,
  PreferencesSnapshot,
  UsageSummarySnapshot,
} from '../../contracts/index.ts';
import { resolveThemeStyle } from '../../contracts/preferences.ts';
import { setMarkup } from '../../shared/dom.ts';
import createUsageDashboard, { type UsageDashboardHandle } from '../usage-modal/index.ts';
import {
  createMcpUsageBridge,
  unwrapMcpToolPayload,
  type McpInitialSnapshot,
  type McpOpenDashboardResult,
} from './bridge.ts';
import { createMcpThemeBridge } from './theme-bridge.ts';

declare const __AG_PULSE_VERSION__: string | undefined;
const APP_VERSION = typeof __AG_PULSE_VERSION__ === 'string' ? __AG_PULSE_VERSION__ : '0.0.0';

function detectLocaleLanguage(locale?: string | null): LanguageCode {
  const candidate = (locale || (typeof navigator !== 'undefined' ? navigator.language : '') || '').toLowerCase();
  return candidate.startsWith('zh') ? 'zh-CN' : 'en';
}

function ensureHostElement(): HTMLElement {
  const existing = document.getElementById('mcp-usage-root');
  if (existing) {
    existing.style.width = '100%';
    existing.style.height = '100%';
    existing.style.display = 'block';
    return existing;
  }
  const host = document.createElement('div');
  host.id = 'mcp-usage-root';
  host.style.width = '100%';
  host.style.height = '100%';
  host.style.display = 'block';
  document.body.append(host);
  return host;
}

const STATUS_STYLE = `
.mcp-usage-status{position:fixed;inset:0;z-index:20;display:grid;place-items:center;height:100%;padding:24px;box-sizing:border-box;background:var(--pulse-background,#1c1d1f);color:var(--pulse-muted,#adb2ba);font:13px/1.5 var(--pulse-font,system-ui,-apple-system,sans-serif);text-align:center}
.mcp-usage-status[hidden]{display:none}
.mcp-usage-status-card{display:flex;flex-direction:column;align-items:center;gap:12px;max-width:420px}
.mcp-usage-status-msg{color:var(--pulse-foreground,#e1e3e7)}
.mcp-usage-retry{padding:6px 14px;border-radius:8px;border:1px solid var(--pulse-border,#41454d);background:var(--pulse-control,#383b3f);color:var(--pulse-foreground,#e1e3e7);font:inherit;cursor:pointer}
.mcp-usage-retry:hover{background:var(--pulse-hover,#292b2e)}
`.trim();

function initMcpUsageApp(): void {
  const hostEl = ensureHostElement();
  const shadowRoot = hostEl.shadowRoot || hostEl.attachShadow({ mode: 'open' });
  const themeBridge = createMcpThemeBridge(hostEl, shadowRoot);

  const statusStyle = document.createElement('style');
  statusStyle.textContent = STATUS_STYLE;
  const statusWrap = document.createElement('div');
  statusWrap.className = 'mcp-usage-status';
  const statusCard = document.createElement('div');
  statusCard.className = 'mcp-usage-status-card';
  const statusMsg = document.createElement('div');
  statusMsg.className = 'mcp-usage-status-msg';
  const retryBtn = document.createElement('button');
  retryBtn.type = 'button';
  retryBtn.className = 'mcp-usage-retry';
  retryBtn.hidden = true;
  statusCard.append(statusMsg, retryBtn);
  statusWrap.append(statusCard);
  shadowRoot.append(statusStyle, statusWrap);

  let currentLanguage: LanguageCode = detectLocaleLanguage();
  const i18n = {
    get language(): LanguageCode {
      return currentLanguage;
    },
    setLanguage(next: LanguageCode): void {
      currentLanguage = next;
    },
  };
  const app = new App({ name: 'Antigrative Dashboard', version: APP_VERSION }, {});
  const bridge = createMcpUsageBridge(app);

  let dashboard: UsageDashboardHandle | null = null;
  let hasOpenedDashboard = false;
  let currentUsage: UsageSummarySnapshot | null = null;
  let currentPrefs: PreferencesSnapshot | null = null;
  let currentPrivacy: HostPrivacyConfig | null = null;
  let explicitLanguageSet = false;
  let sawToolInput = false;
  let disposed = false;
  let snapshotPromise: Promise<void> | null = null;
  let hostStatePromise: Promise<void> | null = null;
  let lastHostStateAt = 0;
  let hostStateTimer: ReturnType<typeof setInterval> | null = null;
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

  const w = (zh: string, en: string): string => (i18n.language === 'zh-CN' ? zh : en);

  const renderStatus = (mode: 'loading' | 'empty' | 'error', detail?: string): void => {
    if (hasOpenedDashboard) {
      statusWrap.hidden = true;
      return;
    }
    if (mode === 'loading' && dashboard?.showWaiting) {
      statusWrap.hidden = true;
      dashboard.showWaiting(w('正在加载 Token 用量统计…', 'Loading token usage dashboard…'));
      return;
    }
    statusWrap.hidden = false;
    if (mode === 'loading') {
      statusMsg.textContent = w('正在加载 Token 用量统计…', 'Loading token usage dashboard…');
      retryBtn.hidden = true;
    } else if (mode === 'empty') {
      statusMsg.textContent = w('暂未收到用量数据，请重试。', 'No usage snapshot available yet.');
      retryBtn.textContent = w('重新加载', 'Retry');
      retryBtn.hidden = false;
    } else {
      statusMsg.textContent = detail || w('加载用量数据失败，请重试。', 'Failed to load usage dashboard.');
      retryBtn.textContent = w('重新加载', 'Retry');
      retryBtn.hidden = false;
    }
  };

  const syncPreferences = (
    prefs?: PreferencesSnapshot | null,
    hostLocale?: string | null,
    opts?: { skipThemeStyle?: boolean },
  ): void => {
    if (!prefs || 'error' in prefs) return;
    currentPrefs = prefs;
    if (!opts?.skipThemeStyle && 'themeStyle' in prefs) {
      themeBridge.setThemeStyle(resolveThemeStyle(prefs.themeStyle));
    }
    if (prefs.language === 'zh-CN' || prefs.language === 'en') {
      i18n.setLanguage(prefs.language);
    } else if (!explicitLanguageSet && hostLocale) {
      i18n.setLanguage(detectLocaleLanguage(hostLocale));
    }
    if (dashboard) {
      dashboard.syncPreferences?.(prefs);
      if (prefs.usageGuideDismissed) {
        dashboard.syncGuideDismissed();
      }
    }
  };

  const applyHostPrivacy = (privacy?: HostPrivacyConfig | null): void => {
    if (privacy === undefined) return;
    currentPrivacy = privacy ?? null;
    dashboard?.syncPrivacy?.(currentPrivacy);
  };

  const ensureDashboard = (): UsageDashboardHandle => {
    if (dashboard) return dashboard;
    const validPrefs = currentPrefs && !('error' in currentPrefs) ? currentPrefs : undefined;
    dashboard = createUsageDashboard({
      root: shadowRoot,
      language: i18n,
      setMarkup,
      displayMode: 'fullpage',
      hostLabel: 'Antigravity',
      bridge,
      initialPreferences: validPrefs,
      initialPrivacy: currentPrivacy,
      guideDismissed: Boolean(validPrefs?.usageGuideDismissed),
      onDismissGuide: async () => {
        const saved = await bridge.setPreferences({ usageGuideDismissed: true });
        if ('error' in saved) throw new Error(saved.error);
        syncPreferences(saved, app.getHostContext()?.locale);
      },
      onLanguage: async (next) => {
        explicitLanguageSet = true;
        i18n.setLanguage(next);
        if (currentUsage) dashboard?.update(currentUsage);
        try {
          const saved = await bridge.setPreferences({ language: next });
          if (!('error' in saved)) syncPreferences(saved, app.getHostContext()?.locale);
        } catch {
          // Keep responsive local language switch if preference write fails transiently.
        }
      },
      onRefresh: async () => {
        const snap = await bridge.getSnapshot({ force: true });
        const hasTheme = snap.theme !== undefined;
        const validSnapPrefs = snap.preferences && !('error' in snap.preferences) ? snap.preferences : null;
        const hasStyle = Boolean(validSnapPrefs && 'themeStyle' in validSnapPrefs);
        if (hasTheme || hasStyle) {
          themeBridge.applyBatch({
            ...(hasTheme ? { hostTheme: (snap.theme ?? null) as HostThemeConfig | null } : {}),
            ...(hasStyle ? { themeStyle: resolveThemeStyle(validSnapPrefs?.themeStyle) } : {}),
          });
        }
        if (snap.privacy !== undefined) applyHostPrivacy(snap.privacy);
        if (snap.preferences) {
          syncPreferences(snap.preferences, app.getHostContext()?.locale, { skipThemeStyle: hasStyle });
        }
        if (snap.usage) {
          currentUsage = snap.usage;
          dashboard?.update(snap.usage);
        }
      },
      onAccountSwitched: (usage) => {
        currentUsage = usage;
      },
      onPreferencesSaved: (saved) => {
        syncPreferences(saved, app.getHostContext()?.locale);
      },
    });
    return dashboard;
  };

  const applySnapshot = (payload: McpInitialSnapshot): void => {
    const validPrefs =
      payload.preferences && !('error' in payload.preferences) ? payload.preferences : null;
    const hasTheme = payload.theme !== undefined;
    const hasStyle = Boolean(validPrefs && 'themeStyle' in validPrefs);
    if (hasTheme || hasStyle) {
      themeBridge.applyBatch({
        ...(hasTheme ? { hostTheme: (payload.theme ?? null) as HostThemeConfig | null } : {}),
        ...(hasStyle ? { themeStyle: resolveThemeStyle(validPrefs?.themeStyle) } : {}),
      });
    }
    if (payload.privacy !== undefined) {
      applyHostPrivacy(payload.privacy);
    }
    if (payload.preferences) {
      syncPreferences(payload.preferences, app.getHostContext()?.locale, { skipThemeStyle: hasStyle });
    }
    if (!payload.usage) {
      if (!hasOpenedDashboard) renderStatus('empty');
      return;
    }

    currentUsage = payload.usage;
    statusWrap.hidden = true;
    const activeDashboard = ensureDashboard();
    if (!hasOpenedDashboard) {
      hasOpenedDashboard = true;
      activeDashboard.open(currentUsage, null);
    } else {
      activeDashboard.update(currentUsage);
    }
  };

  const loadSnapshot = (force = false): Promise<void> => {
    if (snapshotPromise && !force) return snapshotPromise;
    if (!hasOpenedDashboard) renderStatus('loading');
    const pending = bridge
      .getSnapshot(force ? { force: true } : undefined)
      .then((snap) => {
        applySnapshot(snap);
      })
      .catch((err) => {
        if (!hasOpenedDashboard) {
          const msg = err instanceof Error ? err.message : String(err || '');
          renderStatus('error', msg);
        }
      })
      .finally(() => {
        if (snapshotPromise === pending) snapshotPromise = null;
      });
    snapshotPromise = pending;
    return pending;
  };

  retryBtn.addEventListener('click', () => {
    void loadSnapshot(true);
  });

  const clearFallbackTimer = (): void => {
    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
  };

  const syncHostState = (force = false): void => {
    if (disposed || hostStatePromise) return;
    const now = Date.now();
    if (!force && now - lastHostStateAt < 800) return;
    lastHostStateAt = now;
    const pending = bridge
      .getHostState()
      .then((res) => {
        if (disposed || !res) return;
        if (res.theme !== undefined) {
          themeBridge.setHostTheme((res.theme ?? null) as HostThemeConfig | null);
        }
        if (res.privacy !== undefined) {
          applyHostPrivacy(res.privacy);
        }
      })
      .catch(() => {
        // Non-fatal; next poll or refresh will reconcile host state.
      })
      .finally(() => {
        if (hostStatePromise === pending) hostStatePromise = null;
      });
    hostStatePromise = pending;
  };

  const stopHostStatePolling = (): void => {
    if (hostStateTimer !== null) {
      clearInterval(hostStateTimer);
      hostStateTimer = null;
    }
  };

  const startHostStatePolling = (): void => {
    if (disposed || document.hidden || hostStateTimer !== null) return;
    hostStateTimer = setInterval(() => {
      if (!document.hidden) syncHostState(false);
    }, 5000);
  };

  const onVisibilityChange = (): void => {
    if (document.hidden) {
      stopHostStatePolling();
    } else {
      startHostStatePolling();
      syncHostState(false);
    }
  };

  const onWindowFocus = (): void => {
    if (!document.hidden) syncHostState(false);
  };

  // Register all MCP App handlers BEFORE app.connect() so initial notifications are never missed.
  app.ontoolinput = () => {
    sawToolInput = true;
    if (!hasOpenedDashboard) renderStatus('loading');
  };

  app.ontoolresult = (result) => {
    clearFallbackTimer();
    try {
      const payload = unwrapMcpToolPayload(result) as McpOpenDashboardResult | null;
      if (payload && payload.ok === false) {
        if (!hasOpenedDashboard) renderStatus('error', payload.error);
        return;
      }
      if (payload?.initial) {
        applySnapshot(payload.initial);
      }
      if (payload?.deferred || !payload?.initial?.usage) {
        void loadSnapshot(false);
      }
    } catch (err) {
      if (!hasOpenedDashboard) {
        renderStatus('error', err instanceof Error ? err.message : String(err || ''));
      }
    }
  };

  app.ontoolcancelled = (params) => {
    clearFallbackTimer();
    if (!hasOpenedDashboard) {
      renderStatus('error', params?.reason || w('加载已取消。', 'Dashboard load cancelled.'));
    }
  };

  app.onhostcontextchanged = (ctx) => {
    themeBridge.applyHostContext(ctx);
    const hasSavedLang =
      currentPrefs && !('error' in currentPrefs) && (currentPrefs.language === 'zh-CN' || currentPrefs.language === 'en');
    if (ctx.locale && !hasSavedLang && !explicitLanguageSet) {
      const nextLang = detectLocaleLanguage(ctx.locale);
      if (nextLang !== i18n.language) {
        i18n.setLanguage(nextLang);
        if (currentUsage) dashboard?.update(currentUsage);
      }
    }
  };

  const cleanup = (): void => {
    disposed = true;
    hasOpenedDashboard = false;
    clearFallbackTimer();
    stopHostStatePolling();
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('focus', onWindowFocus);
    dashboard?.dispose();
    dashboard = null;
    themeBridge.dispose();
  };

  app.onteardown = () => {
    cleanup();
    return {};
  };

  window.addEventListener('pagehide', () => {
    cleanup();
    void app.close();
  });

  // Start SEP-1865 handshake first, then overlap Shadow DOM & CSS pre-mount with backend data fetch.
  const connectPromise = app.connect();
  ensureDashboard();
  renderStatus('loading');

  void connectPromise
    .then(() => {
      if (disposed) return;
      document.addEventListener('visibilitychange', onVisibilityChange);
      window.addEventListener('focus', onWindowFocus);
      startHostStatePolling();
      const hostCtx = app.getHostContext();
      themeBridge.applyHostContext(hostCtx);
      const hasSavedLang =
        currentPrefs && !('error' in currentPrefs) && (currentPrefs.language === 'zh-CN' || currentPrefs.language === 'en');
      if (hostCtx?.locale && !hasSavedLang && !explicitLanguageSet) {
        i18n.setLanguage(detectLocaleLanguage(hostCtx.locale));
        if (!hasOpenedDashboard) renderStatus('loading');
      }
      if (!currentUsage && !snapshotPromise) {
        fallbackTimer = setTimeout(() => {
          fallbackTimer = null;
          if (!currentUsage && !snapshotPromise) {
            void loadSnapshot(false);
          }
        }, sawToolInput ? 1500 : 80);
      }
    })
    .catch((err) => {
      clearFallbackTimer();
      if (!hasOpenedDashboard) {
        renderStatus('error', err instanceof Error ? err.message : String(err || ''));
      }
    });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initMcpUsageApp, { once: true });
} else {
  initMcpUsageApp();
}
