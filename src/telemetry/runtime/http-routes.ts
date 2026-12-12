import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AddAccountRequest,
  DeleteManualUsageRequest,
  ManualUsageInput,
  MetricsSnapshot,
  PreferencesUpdateInput,
  ReassignConversationRequest,
  SetRecordingAccountRequest,
  SwitchAccountRequest,
} from '../../contracts/index.ts';
import { formatPreferenceError } from '../../contracts/preferences.ts';
import { applyDebugLaunchAsync } from '../../lifecycle/debug-launch.ts';
import type { PlatformPaths } from '../../platform/paths.ts';
import type { SidecarOwner } from '../../platform/sidecar-owner.ts';
import { errorMessage, SCOPED_GUID_RE, SHA256_HEX_RE } from '../../shared/runtime-utils.ts';
import type { RuntimePreferencesBridge, RuntimeUi } from '../../ui/runtime-ui/index.ts';
import { readHostTheme } from '../../ui/theme/host-theme.ts';
import type { LazyVertexController } from '../lazy-vertex.ts';
import type { DesktopUsage } from '../ledger/index.ts';
import { panelAppSource, panelPageSource } from '../panel-source.ts';
import type { SidecarSdkModule } from '../sdk.ts';
import type { MetricsStore } from '../store/index.ts';
import {
  lazyAsset,
  STATIC_FILES,
  staticCacheControl,
  type CompatAssets,
} from './compat-assets.ts';
import type {
  DebugLaunchCache,
  PanelMetricsRequestInput,
  ProInstance,
} from './instance-factory.ts';
import { PulseIpcServer, toPlainAccounts } from './pulse-ipc-server.ts';

const parseIncludeUsage = (value: unknown): boolean =>
  value !== '0' && value !== 0 && value !== false && value !== 'false';

export interface SidecarRoutesContext {
  here: string;
  paths: PlatformPaths;
  assets: CompatAssets;
  pro: ProInstance;
  vertexController: LazyVertexController<MetricsStore, DesktopUsage, RuntimeUi>;
  runVertexMetrics: (input?: PanelMetricsRequestInput) => Promise<MetricsSnapshot | null>;
  livePreferences: Required<RuntimePreferencesBridge>;
  hostVersion: string | null;
  debugLaunchCache: DebugLaunchCache;
}

export function registerSidecarRoutes(
  sdk: SidecarSdkModule,
  app: InstanceType<SidecarSdkModule['SidecarApp']>,
  ctx: SidecarRoutesContext,
): void {
  const { Response } = sdk;
  const {
    here,
    paths,
    assets,
    pro,
    vertexController,
    runVertexMetrics,
    livePreferences,
    hostVersion,
    debugLaunchCache,
  } = ctx;

  const getPage = lazyAsset(() => panelPageSource());
  const getApp = lazyAsset(() => panelAppSource());
  const getUsageUi = lazyAsset(() => assets.usageUiModule(assets.compatCache));
  const getI18n = lazyAsset(() => assets.i18nModule(assets.compatCache));
  const getTheme = lazyAsset(() => assets.themeModule(assets.compatCache));
  const getCss = lazyAsset(() => assets.themeCss());

  for (const [path, [file, type]] of Object.entries(STATIC_FILES)) {
    const getContent = path === '/' ? getPage : lazyAsset(() => readFileSync(join(here, file), 'utf8'));
    app.api(
      path,
      (data) =>
        new Response(getContent(), {
          contentType: type,
          headers: { 'Cache-Control': staticCacheControl(path, data) },
        }),
      'GET',
    );
  }
  app.api(
    '/app.js',
    (data) =>
      new Response(getApp(), {
        contentType: 'application/javascript',
        headers: { 'Cache-Control': staticCacheControl('/app.js', data) },
      }),
    'GET',
  );
  app.api(
    '/usage-ui.js',
    (data) =>
      new Response(getUsageUi(), {
        contentType: 'application/javascript; charset=utf-8',
        headers: { 'Cache-Control': staticCacheControl('/usage-ui.js', data) },
      }),
    'GET',
  );
  app.page('/i18n.js', () => getI18n());
  app.page('/theme.js', () => getTheme());
  app.api(
    '/theme.css',
    (data) =>
      new Response(getCss(), {
        contentType: 'text/css',
        headers: { 'Cache-Control': staticCacheControl('/theme.css', data) },
      }),
    'GET',
  );

  const jsonError = (status: number, error: string) =>
    new Response(JSON.stringify({ error }), { status, contentType: 'application/json' });

  app.api(
    '/api/metrics',
    async (data) => {
      const input: PanelMetricsRequestInput = {
        conversationId: typeof data.conversationId === 'string' ? data.conversationId : null,
        force: data.force === true || data.force === '1' || data.force === 'true',
        includeUsage: parseIncludeUsage(data.includeUsage),
      };
      if (data.vertex === true || data.vertex === '1' || data.instance === 'vertex') {
        const snap = await runVertexMetrics(input);
        return (
          snap ??
          new Response(JSON.stringify({ error: 'Vertex integration unavailable', state: 'disabled' }), {
            status: 503,
            contentType: 'application/json',
          })
        );
      }
      return pro.metrics(input);
    },
    'GET',
  );
  app.api(
    '/api/vertex/metrics',
    async (data) => {
      const snap = await runVertexMetrics({
        conversationId: typeof data.conversationId === 'string' ? data.conversationId : null,
        force: data.force === true || data.force === '1' || data.force === 'true',
        includeUsage: parseIncludeUsage(data.includeUsage),
      });
      return (
        snap ??
        new Response(JSON.stringify({ error: 'Vertex integration unavailable', state: 'disabled' }), {
          status: 503,
          contentType: 'application/json',
        })
      );
    },
    'GET',
  );
  app.api(
    '/api/vertex/integration',
    async () => {
      const instance = await vertexController.ensureStarted('http-integration');
      return instance
        ? instance.integration.health
        : { state: 'disabled', mode: 'runtime', message: 'Vertex profile unavailable', windows: 0 };
    },
    'GET',
  );
  app.api(
    '/api/integration',
    () => ({
      ...pro.integration.health,
      hostVersion,
      activePortPresent: existsSync(join(paths.profile, 'DevToolsActivePort')),
      debugLaunchConfigured: debugLaunchCache.get().configured,
    }),
    'GET',
  );
  app.api(
    '/api/debug-launch',
    () => ({
      ...debugLaunchCache.get(),
      hostVersion,
      activePortPresent: existsSync(join(paths.profile, 'DevToolsActivePort')),
    }),
    'GET',
  );
  app.api(
    '/api/debug-launch',
    async (data) => {
      try {
        const enabled = (data as { enabled?: unknown } | null)?.enabled;
        if (typeof enabled !== 'boolean') throw new Error('Invalid debug launch preference');
        const outcome = await applyDebugLaunchAsync(enabled);
        debugLaunchCache.invalidate();
        const saved = await livePreferences.set({ debugLaunchEnabled: enabled });
        return {
          ...outcome,
          hostVersion,
          activePortPresent: existsSync(join(paths.profile, 'DevToolsActivePort')),
          preferences: saved,
        };
      } catch (error) {
        return jsonError(400, errorMessage(error, 'Failed to update debug launch setting'));
      }
    },
    'POST',
  );

  app.api(
    '/api/usage/open',
    async () => ({ openedInHost: await pro.integration.openUsageModal() }),
    'POST',
  );
  app.api('/api/usage/accounts', () => pro.usageBridge.getAccounts(), 'POST');
  app.api('/api/usage/switch-account', (data) => pro.usageBridge.switchAccount(data as SwitchAccountRequest), 'POST');
  app.api('/api/usage/recording-account', () => pro.usageBridge.getRecordingAccount(), 'GET');
  app.api(
    '/api/usage/recording-account',
    async (data) => {
      try {
        return await pro.usageBridge.setRecordingAccount(data as SetRecordingAccountRequest);
      } catch (error) {
        return jsonError(400, errorMessage(error, 'Failed to switch recording account'));
      }
    },
    'POST',
  );
  app.api(
    '/api/usage/accounts/add',
    async (data) => {
      try {
        return await pro.usageBridge.addAccount(data as AddAccountRequest);
      } catch (error) {
        return jsonError(400, errorMessage(error, 'Failed to add account'));
      }
    },
    'POST',
  );
  app.api(
    '/api/usage/reassign-conversation',
    async (data) => {
      try {
        return await pro.usageBridge.reassignConversation(data as ReassignConversationRequest);
      } catch (error) {
        return jsonError(400, errorMessage(error, 'Failed to reassign conversation'));
      }
    },
    'POST',
  );
  app.api('/api/usage/manual/add', (data) => pro.usageBridge.addManualUsage(data as { scope?: string; data?: ManualUsageInput }), 'POST');
  app.api('/api/usage/manual/delete', (data) => pro.usageBridge.deleteManualUsage(data as DeleteManualUsageRequest), 'POST');
  app.api(
    '/api/usage/project-overview',
    (data) =>
      pro.usageBridge.getProjectUsage(
        data as { scope?: string | null; from?: string; to?: string; timeZone?: string },
      ),
    'POST',
  );
  app.api(
    '/api/usage/project-detail',
    (data) =>
      pro.usageBridge.getProjectDetail(
        data as { projectKey: string; scope?: string | null; from?: string; to?: string; timeZone?: string },
      ),
    'POST',
  );
  app.api('/api/preferences', () => livePreferences.snapshot(), 'GET');
  app.api(
    '/api/preferences',
    async (data) => {
      try {
        return await livePreferences.set(data as PreferencesUpdateInput);
      } catch (error) {
        return jsonError(400, formatPreferenceError(error));
      }
    },
    'POST',
  );
  app.api(
    '/api/timeline/clear',
    async (data) => {
      try {
        if (data != null && (typeof data !== 'object' || Array.isArray(data))) {
          throw new Error('Invalid clear timeline request');
        }
        const cid = (data as { conversationId?: unknown } | null)?.conversationId;
        if (cid != null && (typeof cid !== 'string' || !SCOPED_GUID_RE.test(cid))) {
          throw new Error('Invalid conversation ID');
        }
        return await pro.store.clearTimeline(typeof cid === 'string' ? cid : null);
      } catch (error) {
        return jsonError(400, errorMessage(error, 'Timeline cache could not be cleared'));
      }
    },
    'POST',
  );
}

export function createSidecarIpcServer(params: {
  ownership: SidecarOwner;
  paths: PlatformPaths;
  pro: ProInstance;
  livePreferences: Required<RuntimePreferencesBridge>;
}): PulseIpcServer {
  const { ownership, paths, pro, livePreferences } = params;
  const { store, usage, ledger: proLedger, usageBridge: proUsageBridge } = pro;

  const resolveIpcWriteScope = async (rawScope: unknown): Promise<string> => {
    if (typeof rawScope === 'string' && rawScope.trim() && rawScope.trim() !== 'all') {
      return rawScope.trim();
    }
    if (store.identity && SHA256_HEX_RE.test(store.identity)) return store.identity;
    const resolved = await pro.resolveLocalIdentity([]);
    if (resolved && SHA256_HEX_RE.test(resolved)) return resolved;
    throw new Error('Invalid usage scope');
  };

  return new PulseIpcServer({
    token: ownership.token,
    startedAt: ownership.startedAt,
    handlers: {
      getMetrics: (input) => pro.metrics(input),
      getUsageSnapshot: async ({ scope, force }) => {
        if (force) proLedger.cache = null;
        const effectiveScope = scope || usage.viewScope || 'all';
        proLedger.touchUsageActivity();
        const [raw, accountsRaw, activeLocal, prefs, theme] = await Promise.all([
          proLedger.summary(effectiveScope),
          proLedger.getAccounts(effectiveScope),
          proLedger.getActiveLocalAccount().catch(() => null),
          livePreferences.snapshot(),
          readHostTheme({ file: paths.pluginConfig }),
        ]);
        const accounts = toPlainAccounts(accountsRaw);
        const storeIdentity = store.identity || null;
        const recordingAccount = storeIdentity || activeLocal || null;
        const firstReal = accounts.find((a) => a.id !== 'all')?.id;
        const activeAccount =
          storeIdentity || activeLocal || (effectiveScope !== 'all' ? effectiveScope : firstReal) || effectiveScope;
        const usageSnap = raw
          ? {
              ...raw,
              viewScope: effectiveScope,
              activeAccount,
              recordingAccount,
              localAccountMode: Boolean((store as { localFallbackActive?: boolean }).localFallbackActive),
              accounts,
              syncing: usage.syncing || Boolean(usage.continuation),
              status: usage.status,
              missingConversations: usage.missingConversations,
              confirmedMissingConversations: usage.confirmedMissingConversations,
              retryingConversations: usage.retryingConversations,
              persistenceError: store.usagePersistenceError === true,
            }
          : null;
        return { usage: usageSnap, preferences: prefs, theme };
      },
      getAccounts: async () => {
        const res = await proUsageBridge.getAccounts();
        return {
          active: res.active ?? usage.viewScope ?? 'all',
          activeAccount: res.activeAccount ?? res.active ?? 'all',
          accounts: toPlainAccounts(res),
        };
      },
      switchAccount: (input) => proUsageBridge.switchAccount(input),
      getRecordingAccount: async () => {
        const state = await proUsageBridge.getRecordingAccount();
        return { ...state, accounts: toPlainAccounts(state.accounts) };
      },
      setRecordingAccount: async (input) => {
        const state = await proUsageBridge.setRecordingAccount(input);
        return { ...state, accounts: toPlainAccounts(state.accounts) };
      },
      addAccount: async (input) => {
        const res = await proUsageBridge.addAccount(input);
        return { ...res, accounts: toPlainAccounts(res.accounts) };
      },
      reassignConversation: (input) => proUsageBridge.reassignConversation(input),
      addManualUsage: async (input) => {
        const scope = await resolveIpcWriteScope(input?.scope);
        return usage.addManualUsage(scope, (input?.data || input || {}) as ManualUsageInput);
      },
      deleteManualUsage: async (input) => {
        const id = typeof input === 'string' ? input : typeof input?.id === 'string' ? input.id : '';
        const rawScope = typeof input === 'object' && input !== null ? input.scope : '';
        if (typeof rawScope === 'string' && SHA256_HEX_RE.test(rawScope)) {
          return usage.deleteManualUsage(rawScope, id);
        }
        if (!rawScope || rawScope === 'all') {
          const dirs = await proLedger.scopeDirectories();
          for (const dir of dirs) {
            if (await usage.deleteManualUsage(dir, id)) return true;
          }
          return false;
        }
        return usage.deleteManualUsage(rawScope, id);
      },
      getProjectOverview: (input) =>
        proUsageBridge.getProjectUsage({
          scope: input?.scope ?? usage.viewScope ?? 'all',
          from: input?.from,
          to: input?.to,
          timeZone: input?.timeZone,
        }),
      getProjectDetail: (input) =>
        proUsageBridge.getProjectDetail({
          projectKey: input.projectKey,
          scope: input.scope ?? usage.viewScope ?? 'all',
          from: input.from,
          to: input.to,
          timeZone: input.timeZone,
        }),
      getPreferences: () => livePreferences.snapshot(),
      setPreferences: (input) => livePreferences.set(input),
    },
  });
}
