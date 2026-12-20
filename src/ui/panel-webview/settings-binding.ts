import type { InlineCardKey, PreferencesSnapshot, ThemeStyle } from '../../contracts/index.ts';
import {
  DEFAULT_THEME_STYLE,
  resolveFontScale,
  resolveHeaderQuotaVisible,
  resolveInlineCardVisibility,
  resolveThemeStyle,
} from '../../contracts/preferences.ts';
import type { createPanelController } from './polling.ts';
import { createSettingsPopover } from './settings-popover.ts';
import type { PanelDomContext } from './types.ts';
import type { PanelUsageBridgeHandle } from './usage-bridge.ts';

function extractAccountList(accounts: unknown): never[] {
  if (Array.isArray(accounts)) return accounts as never[];
  const nested = (accounts as { accounts?: unknown[] } | null)?.accounts;
  return Array.isArray(nested) ? (nested as never[]) : [];
}

export function initPanelSettingsPopover(params: {
  ctx: PanelDomContext;
  controller: ReturnType<typeof createPanelController>;
  usageBridge: PanelUsageBridgeHandle;
  applySidebarFontScale: (scale: unknown) => void;
  applySidebarThemeStyle: (style: unknown) => ThemeStyle;
  render: () => void;
}): void {
  const { ctx, controller, usageBridge, applySidebarFontScale, applySidebarThemeStyle, render } = params;
  const { state, language, localGet, localSet } = ctx;
  const t = language.t;
  const settingsTrigger = ctx.$<HTMLButtonElement>('settings-button');
  if (!settingsTrigger || ctx.settingsPopover) return;

  let cachedInlineCards: Partial<Record<InlineCardKey, unknown>> | null = null;
  try {
    const rawCards = localGet('ag-pulse-inline-cards');
    if (rawCards) cachedInlineCards = JSON.parse(rawCards) as Partial<Record<InlineCardKey, unknown>>;
  } catch {
    cachedInlineCards = null;
  }
  const rawHeaderQuota = localGet('ag-pulse-header-quota');
  const cachedHeaderQuota = rawHeaderQuota === 'false' ? false : rawHeaderQuota === 'true' ? true : true;
  const bootThemeStyle = document.documentElement.dataset.pulseStyle;
  const cachedThemeStyle = resolveThemeStyle(
    bootThemeStyle === 'spectrum' || bootThemeStyle === 'native'
      ? bootThemeStyle
      : localGet('ag-pulse-theme-style'),
    DEFAULT_THEME_STYLE,
  );
  const bootFontScaleRaw =
    document.documentElement.style.getPropertyValue('--pulse-sidebar-font-scale').trim() ||
    localGet('ag-pulse-sidebar-font-scale');

  ctx.settingsPopover = createSettingsPopover({
    trigger: settingsTrigger,
    mountRoot: document.body,
    language,
    initialPreferences: {
      sidebarFontScale: resolveFontScale(bootFontScaleRaw ? Number(bootFontScaleRaw) : undefined),
      ...resolveInlineCardVisibility(cachedInlineCards),
      inlineShowHeaderQuota: cachedHeaderQuota,
      themeStyle: cachedThemeStyle,
    },
    initialPrivacy: state.snapshot?.privacy ?? null,
    onToggleInlineCard: async (key, nextEnabled) => {
      const saved = await controller.savePreferences({ [key]: nextEnabled });
      if (!saved || 'error' in saved) {
        throw new Error(saved && 'error' in saved ? saved.error : t('inlineCardsSaveFailed'));
      }
      ctx.preferences.sync(saved);
      ctx.settingsPopover?.syncPreferences(saved);
      if (state.snapshot) state.snapshot.preferences = saved;
      localSet('ag-pulse-inline-cards', JSON.stringify(resolveInlineCardVisibility(saved)));
      return saved;
    },
    onToggleHeaderQuota: async (nextEnabled) => {
      const saved = await controller.savePreferences({ inlineShowHeaderQuota: nextEnabled });
      if (!saved || 'error' in saved) {
        throw new Error(saved && 'error' in saved ? saved.error : t('headerQuotaSaveFailed'));
      }
      ctx.preferences.sync(saved);
      ctx.settingsPopover?.syncPreferences(saved);
      if (state.snapshot) state.snapshot.preferences = saved;
      localSet('ag-pulse-header-quota', String(resolveHeaderQuotaVisible(saved.inlineShowHeaderQuota, true)));
      return saved;
    },
    onFontChange: async (update, next) => {
      applySidebarFontScale(next.sidebarFontScale);
      controller.syncFontScaleCache(next.sidebarFontScale);
      localSet('ag-pulse-sidebar-font-scale', String(next.sidebarFontScale));
      try {
        const saved = await controller.savePreferences(update);
        if (saved && !('error' in saved)) {
          ctx.settingsPopover?.syncPreferences(saved);
          usageBridge.syncPreferences(saved);
          applySidebarFontScale(saved.sidebarFontScale);
          const resolved = resolveFontScale(saved.sidebarFontScale);
          controller.syncFontScaleCache(resolved);
          localSet('ag-pulse-sidebar-font-scale', String(resolved));
        }
      } catch {
        // Keep optimistic preview if offline/standalone.
      }
    },
    onSelectLanguage: async (lang) => {
      await ctx.preferences.choose(lang);
      ctx.settingsPopover?.syncLanguage(language.language, ctx.preferences.error);
      ctx.settingsPopover?.localize();
    },
    onSelectThemeStyle: async (style) => {
      const resolved = applySidebarThemeStyle(style);
      ctx.settingsPopover?.syncThemeStyle(resolved, false);
      try {
        const saved = await controller.savePreferences({ themeStyle: resolved });
        if (!saved || 'error' in saved) {
          ctx.settingsPopover?.syncThemeStyle(resolved, true);
          return;
        }
        const finalStyle = applySidebarThemeStyle(saved.themeStyle);
        ctx.preferences.sync(saved);
        ctx.settingsPopover?.syncPreferences(saved);
        usageBridge.syncPreferences(saved);
        if (state.snapshot) state.snapshot.preferences = saved;
        ctx.settingsPopover?.syncThemeStyle(finalStyle, false);
      } catch {
        ctx.settingsPopover?.syncThemeStyle(resolved, true);
      }
    },
    onToggleDebugLaunch: async (nextEnabled) => {
      ctx.settingsPopover?.syncDebugLaunch({ busy: true, error: null });
      try {
        const result = await controller.apiJson<{
          enabled?: boolean;
          configured?: boolean;
          activePortPresent?: boolean;
          platform?: string | null;
          preferences?: PreferencesSnapshot;
        }>('/api/debug-launch', { enabled: nextEnabled });
        const finalEnabled = result.enabled ?? nextEnabled;
        if (result.preferences && !('error' in result.preferences)) {
          ctx.preferences.sync(result.preferences);
          ctx.settingsPopover?.syncPreferences(result.preferences);
          if (state.snapshot) state.snapshot.preferences = result.preferences;
        }
        if (state.snapshot?.integration) {
          state.snapshot.integration.debugLaunchEnabled = finalEnabled;
          state.snapshot.integration.debugLaunchConfigured = Boolean(result.configured);
          state.snapshot.integration.activePortPresent = Boolean(result.activePortPresent);
        }
        ctx.settingsPopover?.syncDebugLaunch({
          enabled: finalEnabled,
          configured: Boolean(result.configured),
          activePortPresent: Boolean(result.activePortPresent),
          platform: result.platform ?? null,
          busy: false,
          error: null,
        });
        if (state.snapshot) render();
        void controller.refresh(false);
      } catch (err) {
        ctx.settingsPopover?.syncDebugLaunch({
          busy: false,
          error: err instanceof Error ? err.message : t('debugLaunchFailed'),
        });
      }
    },
    onRefreshDebugLaunch: async () => {
      try {
        const [statusRes, accRes] = await Promise.allSettled([
          controller.apiJson<{
            enabled?: boolean;
            configured?: boolean;
            activePortPresent?: boolean;
            platform?: string | null;
          }>('/api/debug-launch'),
          controller.apiJson<{
            active?: string | null;
            selected?: string | null;
            localMode?: boolean;
            accounts?: unknown;
          }>('/api/usage/recording-account'),
        ]);
        if (statusRes.status === 'fulfilled') {
          const status = statusRes.value;
          ctx.settingsPopover?.syncDebugLaunch({
            ...(typeof status.enabled === 'boolean' ? { enabled: status.enabled } : {}),
            ...(typeof status.configured === 'boolean' ? { configured: status.configured } : {}),
            ...(typeof status.activePortPresent === 'boolean' ? { activePortPresent: status.activePortPresent } : {}),
            platform: status.platform ?? null,
            error: null,
          });
        }
        if (accRes.status === 'fulfilled') {
          const acc = accRes.value;
          ctx.settingsPopover?.syncRecordingAccount({
            active: acc.active ?? null,
            selected: acc.selected ?? null,
            localMode: Boolean(acc.localMode),
            accounts: extractAccountList(acc.accounts),
            hideAccountInfo: Boolean(state.snapshot?.privacy?.hideAccountInfo),
            busy: false,
            error: null,
          });
        }
      } catch {
        // Non-fatal in standalone/offline mode.
      }
    },
    onSelectRecordingAccount: async (scope) => {
      ctx.settingsPopover?.syncRecordingAccount({ busy: true, error: null, notice: null });
      try {
        const acc = await controller.apiJson<{
          active?: string | null;
          selected?: string | null;
          localMode?: boolean;
          accounts?: unknown;
        }>('/api/usage/recording-account', { scope });
        ctx.settingsPopover?.syncRecordingAccount({
          active: acc.active ?? null,
          selected: acc.selected ?? null,
          localMode: Boolean(acc.localMode),
          accounts: extractAccountList(acc.accounts),
          busy: false,
          error: null,
          notice: t('recordingAccountSaved'),
        });
        await controller.refresh(true, { includeUsage: usageBridge.isOpen() });
      } catch (err) {
        ctx.settingsPopover?.syncRecordingAccount({
          busy: false,
          error: err instanceof Error ? err.message : t('recordingAccountFailed'),
        });
      }
    },
    onAddRecordingAccount: async (identifier) => {
      ctx.settingsPopover?.syncRecordingAccount({ busy: true, error: null, notice: null });
      try {
        const res = await controller.apiJson<{
          active?: string | null;
          selected?: string | null;
          accounts?: unknown;
        }>('/api/usage/accounts/add', { identifier, activate: true });
        ctx.settingsPopover?.syncRecordingAccount({
          active: res.active ?? null,
          selected: res.selected ?? null,
          accounts: extractAccountList(res.accounts),
          busy: false,
          error: null,
          notice: t('recordingAccountSaved'),
        });
        await controller.refresh(true, { includeUsage: usageBridge.isOpen() });
      } catch (err) {
        ctx.settingsPopover?.syncRecordingAccount({
          busy: false,
          error: err instanceof Error ? err.message : t('recordingAccountFailed'),
        });
      }
    },
  });

  ctx.settingsPopover.syncLanguage(language.language, ctx.preferences.error);
  if (state.snapshot?.preferences) {
    ctx.settingsPopover.syncPreferences(state.snapshot.preferences);
  }
  if (state.snapshot?.privacy) {
    ctx.settingsPopover.syncPrivacy(state.snapshot.privacy);
  }
  if (state.snapshot?.integration) {
    ctx.settingsPopover.syncDebugLaunch({
      ...(typeof state.snapshot.integration.debugLaunchEnabled === 'boolean'
        ? { enabled: state.snapshot.integration.debugLaunchEnabled }
        : {}),
      ...(typeof state.snapshot.integration.debugLaunchConfigured === 'boolean'
        ? { configured: state.snapshot.integration.debugLaunchConfigured }
        : {}),
      activePortPresent: Boolean(state.snapshot.integration.activePortPresent),
      integrationState: state.snapshot.integration.state ?? null,
    });
  }
}
