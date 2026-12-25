import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type {
  AddAccountRequest,
  DeleteManualUsageRequest,
  IntegrationHealth,
  ManualUsageInput,
  MetricsRequestInput,
  MetricsSnapshot,
  ReassignConversationRequest,
  SetRecordingAccountRequest,
  SwitchAccountRequest,
  SwitchAccountResponse,
  UsageSummarySnapshot,
} from '../../contracts/index.ts';
import type { DebugLaunchStatus } from '../../lifecycle/debug-launch.ts';
import { discoverDevToolsTargets } from '../../platform/devtools.ts';
import { platformPaths, type PlatformPaths } from '../../platform/paths.ts';
import type { SidecarOwner } from '../../platform/sidecar-owner.ts';
import { sortUsageUserKeys, toPlainAccounts } from '../../shared/account-order.ts';
import { RuntimeUi, type RuntimePreferencesBridge } from '../../ui/runtime-ui/index.ts';
import { readHostPrivacy, readHostTheme } from '../../ui/theme/host-theme.ts';
import { AntigravityClient } from '../client/index.ts';
import { createLocalIdentityResolver } from '../identity.ts';
import type { LazyVertexController } from '../lazy-vertex.ts';
import {
  DesktopUsage,
  UsageLedger,
  queryProjectConversationDetail,
  queryProjectUsageOverview,
} from '../ledger/index.ts';
import { defaultConversationsDir } from '../reader/local-conversations.ts';
import { TranscriptReader } from '../reader/transcript.ts';
import { SessionHistory } from '../store/history.ts';
import { MetricsStore } from '../store/index.ts';
import type { AppUpdater } from '../updater.ts';
import type { CompatAssets } from './compat-assets.ts';

export type PanelMetricsRequestInput = MetricsRequestInput & { includeUsage?: boolean };

const DEBUG_LAUNCH_CACHE_TTL_MS = 30_000;

type DebugLaunchModule = typeof import('../../lifecycle/debug-launch.ts');

let debugLaunchModulePromise: Promise<DebugLaunchModule> | null = null;

export function loadDebugLaunchModule(): Promise<DebugLaunchModule> {
  if (!debugLaunchModulePromise) {
    debugLaunchModulePromise = import('../../lifecycle/debug-launch.ts').catch((error) => {
      debugLaunchModulePromise = null;
      throw error;
    });
  }
  return debugLaunchModulePromise;
}

const DEFAULT_DEBUG_LAUNCH_STATUS: DebugLaunchStatus = {
  enabled: false,
  configured: false,
  platform: process.platform,
  launcherPath: null,
  exeFound: false,
};

export interface DebugLaunchCache {
  get: () => DebugLaunchStatus | Promise<DebugLaunchStatus>;
  invalidate: () => void;
}

export function createDebugLaunchCache(): DebugLaunchCache {
  let cache: { value: DebugLaunchStatus; at: number } | null = null;
  let pending: Promise<DebugLaunchStatus> | null = null;
  let generation = 0;

  return {
    get: () => {
      const now = Date.now();
      if (cache && now - cache.at < DEBUG_LAUNCH_CACHE_TTL_MS) return cache.value;
      if (pending) return pending;
      const gen = generation;
      const req = loadDebugLaunchModule()
        .then((mod) => {
          const value = mod.getDebugLaunchStatus();
          if (gen === generation) {
            cache = { value, at: Date.now() };
          }
          return value;
        })
        .catch(() => ({ ...DEFAULT_DEBUG_LAUNCH_STATUS }))
        .finally(() => {
          if (pending === req) pending = null;
        });
      pending = req;
      return req;
    },
    invalidate: () => {
      generation += 1;
      cache = null;
      pending = null;
    },
  };
}

export { createLocalIdentityResolver };

export function createRuntimeSettingsReader(
  settingsFile: string,
  pluginConfigFile: string,
): () => Record<string, unknown> {
  let cache: { value: Record<string, unknown> | null; at: number } = { value: null, at: 0 };
  return (): Record<string, unknown> => {
    const now = Date.now();
    if (cache.value && now - cache.at < 5000) return cache.value;
    let settings: Record<string, unknown> = {};
    try {
      settings = JSON.parse(readFileSync(settingsFile, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
    } catch {}
    try {
      const cfg = JSON.parse(readFileSync(pluginConfigFile, 'utf8').replace(/^\uFEFF/, '')) as {
        plugins?: Record<string, { enabled?: boolean }>;
      };
      if (cfg.plugins?.['antigravity-pulse']?.enabled === false) settings.enabled = false;
    } catch {}
    cache = { value: settings, at: now };
    return settings;
  };
}

export function isSettingsEnabled(readSettings: () => Record<string, unknown>): boolean {
  const s = readSettings();
  return s.enabled !== false && s.inline !== false && s.mode !== 'legacy';
}

export async function buildLightweightUsageSnapshot(params: {
  usage: DesktopUsage;
  store: MetricsStore;
  scope?: string | null;
  force?: boolean;
}): Promise<UsageSummarySnapshot | null> {
  const { usage, store, scope, force = false } = params;
  const ledger = usage.ledger;
  if (force) ledger.cache = null;
  const effectiveScope = scope || usage.viewScope || 'all';
  ledger.touchUsageActivity?.(Date.now());
  const startRevision = ledger.revision;
  const [raw, accountsRaw, activeLocal] = await Promise.all([
    ledger.summary(effectiveScope),
    ledger.getAccounts(effectiveScope),
    ledger.getActiveLocalAccount().catch(() => null),
  ]);
  if (!raw) return null;
  usage.syncTotalsCacheFromSummary(raw, effectiveScope, startRevision);
  const accounts = toPlainAccounts(accountsRaw);
  const storeIdentity = store.identity || null;
  const recordingAccount = storeIdentity || activeLocal || null;
  const firstReal = accounts.find((a) => a.id !== 'all')?.id;
  const activeAccount =
    storeIdentity || activeLocal || (effectiveScope !== 'all' ? effectiveScope : firstReal) || effectiveScope;
  return {
    ...raw,
    users: sortUsageUserKeys(raw.users || [], { accounts, userMeta: raw.userMeta }),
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
  };
}

export function createUsageBridge(params: {
  usage: DesktopUsage;
  store: MetricsStore;
  conversationsDir: string;
  onActivity?: (reason: string) => void;
}) {
  const { usage, store, conversationsDir, onActivity } = params;
  const profileDir = dirname(conversationsDir);
  return {
    addManualUsage: (input?: { scope?: string; data?: ManualUsageInput } & Partial<ManualUsageInput>) => {
      onActivity?.('runtime-ui-usage');
      return usage.addManualUsage(input?.scope || '', (input?.data || input || {}) as ManualUsageInput);
    },
    deleteManualUsage: (input?: DeleteManualUsageRequest) => {
      onActivity?.('runtime-ui-usage');
      return usage.deleteManualUsage(
        typeof input === 'object' && input !== null ? input.scope || '' : '',
        typeof input === 'string' ? input : input?.id || '',
      );
    },
    getAccounts: () => {
      onActivity?.('runtime-ui-accounts');
      return usage.getAccounts();
    },
    switchAccount: async (input?: SwitchAccountRequest): Promise<SwitchAccountResponse> => {
      onActivity?.('runtime-ui-switch');
      const res = await usage.switchAccount(input || { account: '' });
      const includeSnapshot =
        typeof input === 'object' && input !== null && input.includeSnapshot === true;
      if (!includeSnapshot) return res;
      const snap = await buildLightweightUsageSnapshot({ usage, store, scope: res.active });
      return { ...res, usage: snap };
    },
    getRecordingAccount: () => {
      onActivity?.('runtime-ui-accounts');
      return usage.getRecordingAccountState();
    },
    setRecordingAccount: (input?: SetRecordingAccountRequest) => {
      onActivity?.('runtime-ui-switch');
      return usage.setRecordingAccount(input);
    },
    addAccount: (input?: AddAccountRequest) => {
      onActivity?.('runtime-ui-accounts');
      return usage.addLocalAccount(input || {});
    },
    reassignConversation: (input: ReassignConversationRequest) => {
      onActivity?.('runtime-ui-usage');
      return usage.reassignConversation(input);
    },
    getProjectUsage: (input?: { scope?: string | null; from?: string; to?: string; timeZone?: string }) => {
      onActivity?.('runtime-ui-usage');
      usage.ledger.touchUsageActivity();
      return queryProjectUsageOverview({
        ledger: usage.ledger,
        store,
        profileDir,
        scope: input?.scope ?? null,
        from: input?.from,
        to: input?.to,
        timeZone: input?.timeZone,
      });
    },
    getProjectDetail: (input: {
      projectKey: string;
      scope?: string | null;
      from?: string;
      to?: string;
      timeZone?: string;
    }) => {
      onActivity?.('runtime-ui-usage');
      usage.ledger.touchUsageActivity();
      return queryProjectConversationDetail({
        ledger: usage.ledger,
        store,
        profileDir,
        projectKey: input.projectKey,
        scope: input?.scope ?? null,
        from: input?.from,
        to: input?.to,
        timeZone: input?.timeZone,
      });
    },
  };
}

export type RuntimeUsageBridge = ReturnType<typeof createUsageBridge>;

export function createMetricsCollector(params: {
  store: MetricsStore;
  usage: DesktopUsage;
  getHealth: () => IntegrationHealth;
  targetProfile: string;
  targetPluginConfig: string;
  hostVersion: string | null;
  livePreferences: Required<RuntimePreferencesBridge>;
  debugLaunchCache: DebugLaunchCache;
}): (input?: PanelMetricsRequestInput) => Promise<MetricsSnapshot> {
  const {
    store,
    usage,
    getHealth,
    targetProfile,
    targetPluginConfig,
    hostVersion,
    livePreferences,
    debugLaunchCache,
  } = params;
  return async (input?: PanelMetricsRequestInput): Promise<MetricsSnapshot> => {
    const [prefs, theme, privacy, debugStatus] = await Promise.all([
      livePreferences.snapshot(),
      readHostTheme({ file: targetPluginConfig }),
      readHostPrivacy({ file: join(targetProfile, 'app_storage.json') }),
      Promise.resolve(debugLaunchCache.get()),
    ]);
    store.setModelTimelineEnabled(
      Boolean(prefs && 'modelTimelineEnabled' in prefs && prefs.modelTimelineEnabled === true),
    );
    const base = await store.snapshot(input);
    if (input?.force) void usage.sync(true);
    const integration: IntegrationHealth = {
      ...getHealth(),
      hostVersion,
      activePortPresent: existsSync(join(targetProfile, 'DevToolsActivePort')),
      debugLaunchEnabled:
        prefs && !('error' in prefs) ? prefs.debugLaunchEnabled === true : debugStatus.enabled,
      debugLaunchConfigured: debugStatus.configured,
    };
    if (input?.includeUsage === false) {
      const { conversations: _omitted, ...compactBase } = base;
      const usageTotals = await usage.totalsSnapshot();
      return { ...compactBase, usageTotals, preferences: prefs, theme, privacy, integration };
    }
    return { ...base, usage: await usage.snapshot(), preferences: prefs, theme, privacy, integration };
  };
}

export interface ProInstance {
  ledger: UsageLedger;
  store: MetricsStore;
  usage: DesktopUsage;
  usageBridge: RuntimeUsageBridge;
  integration: RuntimeUi;
  metrics: (input?: PanelMetricsRequestInput) => Promise<MetricsSnapshot>;
  resolveLocalIdentity: (recentConversationIds: readonly string[]) => Promise<string | null>;
}

interface WireDesktopInstanceOptions {
  home: string;
  profile: string;
  runtimeUiProfile?: string;
  dataDir: string;
  settingsFile: string;
  pluginConfig: string;
  isVertex: boolean;
  client?: AntigravityClient;
  history?: SessionHistory;
  transcripts?: TranscriptReader;
  ownership: SidecarOwner | null;
  ownerToken: string | null | undefined;
  modelTimelineEnabled: boolean;
  livePreferences: Required<RuntimePreferencesBridge>;
  updater: AppUpdater;
  assets: CompatAssets;
  hostVersion: string | null;
  debugLaunchCache: DebugLaunchCache;
  onActivity?: (reason: string) => void;
}

function wireDesktopInstance(params: WireDesktopInstanceOptions): ProInstance {
  const {
    home,
    profile,
    runtimeUiProfile,
    dataDir,
    settingsFile,
    pluginConfig,
    isVertex,
    client,
    history,
    transcripts,
    ownership,
    ownerToken,
    modelTimelineEnabled,
    livePreferences,
    updater,
    assets,
    hostVersion,
    debugLaunchCache,
    onActivity,
  } = params;
  const ledger = new UsageLedger(join(dataDir, 'usage-v1'));
  const conversationsDir = defaultConversationsDir('app', home);
  const resolveLocalIdentity = createLocalIdentityResolver(ledger, profile, isVertex);
  const store = new MetricsStore(client, {
    dataDir,
    modelTimelineEnabled,
    owns: () => !ownership || ownership.running,
    ...(history ? { history } : {}),
    ...(transcripts ? { transcripts } : {}),
    resolveLocalIdentity,
  });
  const runtimeSettings = createRuntimeSettingsReader(settingsFile, pluginConfig);
  const usage = new DesktopUsage(store, ledger, {
    host: 'app',
    home,
    conversationsDir,
    owns: () => (!ownership || ownership.running) && runtimeSettings().enabled !== false,
  });
  store.onTrajectory = (scope, id, raw) => usage.ingest(scope, id, raw);
  store.onAccount = (scope, meta) => usage.ledger.registerAccount(scope, meta);

  let integration!: RuntimeUi;
  const metrics = createMetricsCollector({
    store,
    usage,
    getHealth: () => integration.health,
    targetProfile: profile,
    targetPluginConfig: pluginConfig,
    hostVersion,
    livePreferences,
    debugLaunchCache,
  });
  const usageBridge = createUsageBridge({ usage, store, conversationsDir, onActivity });
  integration = new RuntimeUi({
    ...(runtimeUiProfile ? { profile: runtimeUiProfile } : {}),
    snapshot: (input) => {
      onActivity?.('runtime-ui-snapshot');
      return metrics(input);
    },
    preferences: livePreferences,
    updater,
    owner: ownerToken,
    owns: () => (ownership ? ownership.running && ownership.isOwner() : true),
    source: () => assets.buildRendererSource(ownerToken, ownership?.startedAt, assets.compatCache),
    usageUiSource: () => assets.usageUiModule(assets.compatCache),
    dataDir,
    enabled: () => isSettingsEnabled(runtimeSettings),
    ...usageBridge,
    clearTimeline: (input) => {
      onActivity?.('runtime-ui-timeline');
      return store.clearTimeline(input?.conversationId || null);
    },
  });

  return { ledger, store, usage, usageBridge, integration, metrics, resolveLocalIdentity };
}

export function createProInstance(params: {
  paths: PlatformPaths;
  ownership: SidecarOwner | null;
  initialTimeline: boolean;
  livePreferences: Required<RuntimePreferencesBridge>;
  updater: AppUpdater;
  assets: CompatAssets;
  hostVersion: string | null;
  debugLaunchCache: DebugLaunchCache;
}): ProInstance {
  const {
    paths,
    ownership,
    initialTimeline,
    livePreferences,
    updater,
    assets,
    hostVersion,
    debugLaunchCache,
  } = params;
  return wireDesktopInstance({
    home: paths.home,
    profile: paths.profile,
    dataDir: paths.data,
    settingsFile: paths.isIsolatedVertex ? join(paths.data, 'settings.json') : paths.settings,
    pluginConfig: paths.pluginConfig,
    isVertex: paths.isIsolatedVertex,
    ownership,
    ownerToken: ownership?.token,
    modelTimelineEnabled: initialTimeline,
    livePreferences,
    updater,
    assets,
    hostVersion,
    debugLaunchCache,
  });
}

export function createVertexInstanceFactory(params: {
  vertexHome: string;
  vertexProfile: string;
  ownership: SidecarOwner | null;
  getTimelineEnabled: () => boolean;
  livePreferences: Required<RuntimePreferencesBridge>;
  updater: AppUpdater;
  assets: CompatAssets;
  hostVersion: string | null;
  debugLaunchCache: DebugLaunchCache;
  getVertexController: () => LazyVertexController<MetricsStore, DesktopUsage, RuntimeUi> | null;
}) {
  const {
    vertexHome,
    vertexProfile,
    ownership,
    getTimelineEnabled,
    livePreferences,
    updater,
    assets,
    hostVersion,
    debugLaunchCache,
    getVertexController,
  } = params;

  return () => {
    const vDataDir = join(vertexHome, '.gemini', 'antigravity', 'sidecar_data', 'antigravity-pulse', 'panel', 'data');
    const vPathsValue = platformPaths({
      home: vertexHome,
      env: {
        ...process.env,
        USERPROFILE: vertexHome,
        HOME: vertexHome,
        AG_PULSE_PROFILE: vertexProfile,
        ANTIGRAVITY_EXECUTABLE_DATA_DIR: vDataDir,
      },
    });
    const vClient = new AntigravityClient({ paths: () => vPathsValue, env: {} });
    const vToken = ownership?.token ? `${ownership.token}-vertex` : null;
    const recordActivity = (reason: string): void => {
      getVertexController()?.recordActivity(reason);
    };
    const wired = wireDesktopInstance({
      home: vertexHome,
      profile: vertexProfile,
      runtimeUiProfile: vertexProfile,
      dataDir: vDataDir,
      settingsFile: join(vDataDir, 'settings.json'),
      pluginConfig: vPathsValue.pluginConfig,
      isVertex: true,
      client: vClient,
      history: new SessionHistory(join(vDataDir, 'history-v1')),
      transcripts: new TranscriptReader({ root: join(vertexHome, '.gemini', 'antigravity', 'brain') }),
      ownership,
      ownerToken: vToken,
      modelTimelineEnabled: getTimelineEnabled(),
      livePreferences,
      updater,
      assets,
      hostVersion,
      debugLaunchCache,
      onActivity: recordActivity,
    });
    return {
      store: wired.store,
      usage: wired.usage,
      integration: wired.integration,
      metrics: wired.metrics,
    };
  };
}

export async function probeVertexActive(vertexProfile: string): Promise<boolean> {
  if (!existsSync(join(vertexProfile, 'DevToolsActivePort'))) return false;
  try {
    const { targets } = await discoverDevToolsTargets(vertexProfile, { mode: 'desktop', timeoutMs: 800 });
    return targets.length > 0;
  } catch {
    return false;
  }
}
