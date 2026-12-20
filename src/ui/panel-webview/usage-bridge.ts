import type {
  MetricsSnapshot,
  PreferencesSnapshot,
  RuntimeBridgeApi,
  ThemeStyle,
} from '../../contracts/index.ts';
import { DEFAULT_THEME_STYLE, resolveFontScale, resolveThemeStyle } from '../../contracts/preferences.ts';
import { setMarkup, setText } from '../../shared/dom.ts';
import type { AgPulseThemeController } from '../theme/index.ts';
import type { UsageDashboardHandle, UsageDashboardOptions } from '../usage-modal/types.ts';
import type { createPanelController } from './polling.ts';
import type { PanelDomContext, PanelMetricsSnapshot, PanelWindow } from './types.ts';

type UsageDashboardFactory = (options: UsageDashboardOptions) => UsageDashboardHandle;
type PanelWindowWithUsage = PanelWindow & {
  __agPulseUsageFactory?: UsageDashboardFactory;
};

export interface PanelUsageBridgeHandle {
  isOpen: () => boolean;
  open: (trigger: HTMLButtonElement | null) => Promise<void>;
  syncTheme: (hostTheme: MetricsSnapshot['theme'] | null | undefined) => void;
  syncPrivacy: (privacy: MetricsSnapshot['privacy'] | null | undefined) => void;
  syncStyle: (style: ThemeStyle) => void;
  updateIfOpen: (usage: PanelMetricsSnapshot['usage']) => void;
  syncPreferences: (prefs: PreferencesSnapshot) => void;
  dispose: () => void;
}

export function createPanelUsageBridge(params: {
  ctx: PanelDomContext;
  panelWin: PanelWindow;
  theme: Pick<AgPulseThemeController, 'attach'>;
  getController: () => ReturnType<typeof createPanelController>;
  applySidebarFontScale: (scale: unknown) => void;
  applySidebarThemeStyle: (style: unknown) => ThemeStyle;
  isPageDisposed: () => boolean;
}): PanelUsageBridgeHandle {
  const { ctx, panelWin, theme, getController, applySidebarFontScale, applySidebarThemeStyle, isPageDisposed } = params;
  const { state, language, localSet } = ctx;
  const t = language.t;

  let localUsage: UsageDashboardHandle | null = null;
  let usageThemeController: ReturnType<typeof theme.attach> | null = null;
  let usageFactoryPromise: Promise<UsageDashboardFactory> | null = null;

  const resolveUsageUiUrl = (): string => {
    const version = document.querySelector('meta[name="ag-pulse-panel-assets"]')?.getAttribute('content');
    return version ? `/usage-ui.js?v=${encodeURIComponent(version)}` : '/usage-ui.js';
  };

  const loadUsageFactory = (): Promise<UsageDashboardFactory> => {
    const winWithUsage = panelWin as PanelWindowWithUsage;
    if (typeof winWithUsage.__agPulseUsageFactory === 'function') {
      return Promise.resolve(winWithUsage.__agPulseUsageFactory);
    }
    if (usageFactoryPromise) return usageFactoryPromise;

    usageFactoryPromise = new Promise<UsageDashboardFactory>((resolve, reject) => {
      const existing = document.querySelector<HTMLScriptElement>('script[data-ag-pulse-usage-ui="1"]');
      const attachTarget = document.head || document.documentElement || document.body;
      if (!attachTarget) {
        reject(new Error('Document unavailable for usage dashboard script'));
        return;
      }
      const script = existing || document.createElement('script');
      let settled = false;
      const cleanup = (): void => {
        script.removeEventListener('load', onLoad);
        script.removeEventListener('error', onError);
      };
      const onLoad = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        const factory = winWithUsage.__agPulseUsageFactory;
        if (typeof factory === 'function') {
          resolve(factory);
        } else {
          script.remove();
          reject(new Error('Usage dashboard factory did not initialize'));
        }
      };
      const onError = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        script.remove();
        reject(new Error('Failed to load /usage-ui.js'));
      };
      script.addEventListener('load', onLoad);
      script.addEventListener('error', onError);
      if (!existing) {
        script.dataset.agPulseUsageUi = '1';
        script.async = true;
        script.src = resolveUsageUiUrl();
        attachTarget.append(script);
      }
    }).catch((err) => {
      usageFactoryPromise = null;
      throw err;
    });

    return usageFactoryPromise;
  };

  const ensureLocalUsage = (createUsageDashboard: UsageDashboardFactory): UsageDashboardHandle => {
    if (localUsage) return localUsage;
    const controller = getController();
    const usageHost = ctx.$('panel-usage-host') || document.body;
    const shadow = usageHost.shadowRoot || usageHost.attachShadow({ mode: 'open' });
    const currentPrefs =
      state.snapshot?.preferences && !('error' in state.snapshot.preferences)
        ? state.snapshot.preferences
        : undefined;
    const bootThemeStyle = document.documentElement.dataset.pulseStyle;
    const initialStyle = resolveThemeStyle(
      currentPrefs?.themeStyle ??
        (bootThemeStyle === 'spectrum' || bootThemeStyle === 'native' ? bootThemeStyle : null) ??
        ctx.localGet('ag-pulse-theme-style'),
      DEFAULT_THEME_STYLE,
    );
    usageThemeController = theme.attach(usageHost, { style: initialStyle });
    usageThemeController.setHostTheme(state.snapshot?.theme ?? null);
    const usageBridge: Partial<RuntimeBridgeApi> = {
      getPreferences: () => controller.apiJson('/api/preferences'),
      setPreferences: (input) => controller.apiJson('/api/preferences', input),
      getAccounts: () => controller.apiJson('/api/usage/accounts', {}),
      switchAccount: (input) => controller.apiJson('/api/usage/switch-account', input),
      getRecordingAccount: () => controller.apiJson('/api/usage/recording-account'),
      setRecordingAccount: (input) => controller.apiJson('/api/usage/recording-account', input),
      addAccount: (input) => controller.apiJson('/api/usage/accounts/add', input),
      reassignConversation: (input) => controller.apiJson('/api/usage/reassign-conversation', input),
      addManualUsage: (input) => controller.apiJson('/api/usage/manual/add', input),
      deleteManualUsage: (input) => controller.apiJson('/api/usage/manual/delete', input),
      getProjectUsage: (input) => controller.apiJson('/api/usage/project-overview', input),
      getProjectDetail: (input) => controller.apiJson('/api/usage/project-detail', input),
    };
    localUsage = createUsageDashboard({
      root: shadow,
      language,
      setMarkup,
      hostLabel: 'Antigravity',
      bridge: usageBridge,
      initialPreferences: currentPrefs,
      initialPrivacy: state.snapshot?.privacy ?? null,
      guideDismissed: Boolean(currentPrefs?.usageGuideDismissed),
      onDismissGuide: async () => {
        const saved = await controller.savePreferences({ usageGuideDismissed: true });
        if (saved && !('error' in saved)) {
          ctx.preferences.sync(saved);
          localUsage?.syncGuideDismissed();
        }
      },
      onLanguage: async (next) => {
        await ctx.preferences.choose(next);
        if (state.snapshot?.usage) localUsage?.update(state.snapshot.usage);
      },
      onRefresh: async () => {
        await controller.refresh(true, { includeUsage: true });
        if (state.snapshot?.usage) localUsage?.update(state.snapshot.usage);
      },
      onAccountSwitched: (usage) => {
        controller.applySwitchedUsage(usage);
      },
      onPreferencesSaved: (saved) => {
        ctx.preferences.sync(saved);
        ctx.settingsPopover?.syncPreferences(saved);
        if ('sidebarFontScale' in saved) {
          const scale = resolveFontScale(saved.sidebarFontScale);
          applySidebarFontScale(scale);
          controller.syncFontScaleCache(scale);
          localSet('ag-pulse-sidebar-font-scale', String(scale));
        }
        if ('themeStyle' in saved) {
          const nextStyle = applySidebarThemeStyle(saved.themeStyle);
          usageThemeController?.setStyle(nextStyle);
        }
      },
    });
    return localUsage;
  };

  const open = async (trigger: HTMLButtonElement | null): Promise<void> => {
    const controller = getController();
    try {
      try {
        const res = await controller.apiJson<{ openedInHost?: boolean }>('/api/usage/open', {});
        if (res?.openedInHost) return;
      } catch {
        // Fall back to embedded local usage modal when host CDP modal is unavailable.
      }
      const [usageFactory] = await Promise.all([
        loadUsageFactory(),
        state.snapshot?.usage ? Promise.resolve() : controller.refresh(true, { includeUsage: true }),
      ]);
      if (isPageDisposed() || !state.snapshot?.usage) return;
      const dashboard = ensureLocalUsage(usageFactory);
      dashboard.open(state.snapshot.usage, trigger);
    } catch (err) {
      const note = ctx.$('health-note');
      if (note) {
        setText(note, err instanceof Error ? err.message : t('panelUnavailable'));
        note.classList.add('warning');
      }
    }
  };

  return {
    isOpen: () => Boolean(localUsage?.isOpen),
    open,
    syncTheme: (hostTheme) => {
      usageThemeController?.setHostTheme(hostTheme ?? null);
    },
    syncPrivacy: (privacy) => {
      localUsage?.syncPrivacy?.(privacy ?? null);
    },
    syncStyle: (style) => {
      usageThemeController?.setStyle(resolveThemeStyle(style, DEFAULT_THEME_STYLE));
    },
    updateIfOpen: (usage) => {
      if (localUsage?.isOpen) localUsage.update(usage);
    },
    syncPreferences: (prefs) => {
      localUsage?.syncPreferences?.(prefs);
    },
    dispose: () => {
      localUsage?.dispose();
      localUsage = null;
      usageThemeController?.dispose();
      usageThemeController = null;
    },
  };
}
