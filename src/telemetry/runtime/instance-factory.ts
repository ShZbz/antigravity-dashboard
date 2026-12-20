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
import { getDebugLaunchStatus } from '../../lifecycle/debug-launch.ts';
import { discoverDevToolsTargets } from '../../platform/devtools.ts';
import { platformPaths, type PlatformPaths } from '../../platform/paths.ts';
import type { SidecarOwner } from '../../platform/sidecar-owner.ts';
import { sortUsageUserKeys } from '../../shared/account-order.ts';
import { SHA256_HEX_RE, sha256Hex } from '../../shared/runtime-utils.ts';
import { RuntimeUi, type RuntimePreferencesBridge } from '../../ui/runtime-ui/index.ts';
import { readHostPrivacy, readHostTheme } from '../../ui/theme/host-theme.ts';
import { AntigravityClient } from '../client/index.ts';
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

export interface DebugLaunchCache {
  get: () => ReturnType<typeof getDebugLaunchStatus>;
  invalidate: () => void;
}

export function createDebugLaunchCache(): DebugLaunchCache {
  let cache: { value: ReturnType<typeof getDebugLaunchStatus>; at: number } | null = null;
  return {
    get: () => {
      const now = Date.now();
      if (cache && now - cache.at < DEBUG_LAUNCH_CACHE_TTL_MS) return cache.value;
      const value = getDebugLaunchStatus();
      cache = { value, at: now };
      return value;
    },
    invalidate: () => {
      cache = null;
    },
  };
}

export function createLocalIdentityResolver(
  ledger: UsageLedger,
  profileKey: string,
  isVertex = false,
): (recentConversationIds: readonly string[]) => Promise<string | null> {
  return async (recentConversationIds: readonly string[]): Promise<string | null> => {
    const [explicitSelected, meta, ownership, dirs] = await Promise.all([
      ledger.getActiveLocalAccount().catch(() => null),
      ledger.accountsMeta().catch(() => ({} as Record<string, { primary?: boolean; updatedAt?: unknown }>)),
      ledger.ownership().catch(() => ({} as Record<string, string>)),
      ledger.scopeDirectories().catch(() => [] as string[]),
    ]);
    if (explicitSelected && SHA256_HEX_RE.test(explicitSelected)) {
      return explicitSelected;
    }
    const known = new Set<string>([
      ...Object.keys(meta).filter((k) => SHA256_HEX_RE.test(k)),
      ...dirs.filter((k) => SHA256_HEX_RE.test(k)),
    ]);
    for (const cid of recentConversationIds) {
      const owner = ownership[String(cid || '').toLowerCase()];
      if (owner && SHA256_HEX_RE.test(owner) && (known.size === 0 || known.has(owner))) {
        return owner;
      }
    }
    const metaEntries = Object.entries(meta).filter(([k]) => SHA256_HEX_RE.test(k));
    const primary = metaEntries.find(([, info]) => info?.primary === true);
    if (primary) return primary[0];
    const newest = [...metaEntries].sort((a, b) => {
      const ta = typeof a[1]?.updatedAt === 'string' ? Date.parse(a[1].updatedAt) || 0 : 0;
      const tb = typeof b[1]?.updatedAt === 'string' ? Date.parse(b[1].updatedAt) || 0 : 0;
      return tb - ta;
    })[0];
    if (newest) return newest[0];
    const firstDir = dirs.find((k) => SHA256_HEX_RE.test(k));
    if (firstDir) return firstDir;
    const prefix = isVertex ? 'vertex:' : 'local:';
    return sha256Hex(`${prefix}${profileKey}`);
  };
}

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
  if (ledger.revision === startRevision) {
    usage.totalsCache = {
      revision: startRevision,
      today: raw.today,
      scope: effectiveScope,
      timeZone: raw.timeZone || ledger.timeZone,
      value: { todayTokens: raw.todayTokens, monthTokens: raw.monthTokens },
    };
  }
  const accounts = accountsRaw.map((item) => ({
    id: item.id,
    name: item.name,
    ...(item.email !== undefined ? { email: item.email } : {}),
    ...(item.primary !== undefined ? { primary: item.primary } : {}),
    active: Boolean(item.active),
  }));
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
    const [prefs, theme, privacy] = await Promise.all([
      livePreferences.snapshot(),
      readHostTheme({ file: targetPluginConfig }),
      readHostPrivacy({ file: join(targetProfile, 'app_storage.json') }),
    ]);
    store.setModelTimelineEnabled(
      Boolean(prefs && 'modelTimelineEnabled' in prefs && prefs.modelTimelineEnabled === true),
    );
    const base = await store.snapshot(input);
    if (input?.force) void usage.sync(true);
    const debugStatus = debugLaunchCache.get();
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
  const ledger = new UsageLedger(join(paths.data, 'usage-v1'));
  const conversationsDir = defaultConversationsDir('app', paths.home);
  const resolveLocalIdentity = createLocalIdentityResolver(ledger, paths.profile, paths.isIsolatedVertex);
  const store = new MetricsStore(undefined, {
    dataDir: paths.data,
    modelTimelineEnabled: initialTimeline,
    owns: () => !ownership || ownership.running,
    resolveLocalIdentity,
  });
  const runtimeSettings = createRuntimeSettingsReader(
    paths.isIsolatedVertex ? join(paths.data, 'settings.json') : paths.settings,
    paths.pluginConfig,
  );
  const usage = new DesktopUsage(store, ledger, {
    host: 'app',
    home: paths.home,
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
    targetProfile: paths.profile,
    targetPluginConfig: paths.pluginConfig,
    hostVersion,
    livePreferences,
    debugLaunchCache,
  });
  const usageBridge = createUsageBridge({ usage, store, conversationsDir });
  integration = new RuntimeUi({
    snapshot: (input) => metrics(input),
    preferences: livePreferences,
    updater,
    owner: ownership?.token,
    owns: () => (ownership ? ownership.running && ownership.isOwner() : true),
    source: () => assets.buildRendererSource(ownership?.token, ownership?.startedAt, assets.compatCache),
    usageUiSource: () => assets.usageUiModule(assets.compatCache),
    dataDir: paths.data,
    enabled: () => isSettingsEnabled(runtimeSettings),
    ...usageBridge,
    clearTimeline: (input) => store.clearTimeline(input?.conversationId || null),
  });

  return { ledger, store, usage, usageBridge, integration, metrics, resolveLocalIdentity };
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
    const vLedger = new UsageLedger(join(vDataDir, 'usage-v1'));
    const vConversationsDir = defaultConversationsDir('app', vertexHome);
    const vStore = new MetricsStore(vClient, {
      dataDir: vDataDir,
      modelTimelineEnabled: getTimelineEnabled(),
      owns: () => !ownership || ownership.running,
      history: new SessionHistory(join(vDataDir, 'history-v1')),
      transcripts: new TranscriptReader({ root: join(vertexHome, '.gemini', 'antigravity', 'brain') }),
      resolveLocalIdentity: createLocalIdentityResolver(vLedger, vertexProfile, true),
    });
    const vRuntimeSettings = createRuntimeSettingsReader(
      join(vDataDir, 'settings.json'),
      vPathsValue.pluginConfig,
    );
    const vertexUsage = new DesktopUsage(vStore, vLedger, {
      host: 'app',
      home: vertexHome,
      conversationsDir: vConversationsDir,
      owns: () => (!ownership || ownership.running) && vRuntimeSettings().enabled !== false,
    });
    vStore.onTrajectory = (scope, id, raw) => vertexUsage.ingest(scope, id, raw);
    vStore.onAccount = (scope, meta) => vertexUsage.ledger.registerAccount(scope, meta);

    const vToken = ownership?.token ? `${ownership.token}-vertex` : null;
    let vertexIntegration!: RuntimeUi;
    const vMetrics = createMetricsCollector({
      store: vStore,
      usage: vertexUsage,
      getHealth: () => vertexIntegration.health,
      targetProfile: vertexProfile,
      targetPluginConfig: vPathsValue.pluginConfig,
      hostVersion,
      livePreferences,
      debugLaunchCache,
    });
    const recordActivity = (reason: string): void => {
      getVertexController()?.recordActivity(reason);
    };
    const vUsageBridge = createUsageBridge({
      usage: vertexUsage,
      store: vStore,
      conversationsDir: vConversationsDir,
      onActivity: recordActivity,
    });
    vertexIntegration = new RuntimeUi({
      profile: vertexProfile,
      snapshot: (input) => {
        recordActivity('runtime-ui-snapshot');
        return vMetrics(input);
      },
      preferences: livePreferences,
      updater,
      owner: vToken,
      owns: () => (ownership ? ownership.running && ownership.isOwner() : true),
      source: () => assets.buildRendererSource(vToken, ownership?.startedAt, assets.compatCache),
      usageUiSource: () => assets.usageUiModule(assets.compatCache),
      dataDir: vDataDir,
      enabled: () => isSettingsEnabled(vRuntimeSettings),
      ...vUsageBridge,
      clearTimeline: (input) => {
        recordActivity('runtime-ui-timeline');
        return vStore.clearTimeline(input?.conversationId || null);
      },
    });
    return { store: vStore, usage: vertexUsage, integration: vertexIntegration };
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
