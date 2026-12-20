// On-demand MCP backend backed by the live sidecar proxy with lazy local-store fallback.
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import type {
  HostPrivacyConfig,
  HostThemeConfig,
  PreferencesSnapshot,
  UsageSummarySnapshot,
} from '../contracts/index.ts';
import type { PlatformPaths } from '../platform/paths.ts';
import type { PreferencesStore } from '../platform/preferences-store.ts';
import { sortUsageUserKeys } from '../shared/account-order.ts';
import type { DesktopUsage, DesktopUsageStore, UsageLedger } from '../telemetry/ledger/index.ts';
import type { MetricsStore } from '../telemetry/store/index.ts';
import {
  errAction,
  formatOpenDashboardResult,
  formatProjectStatsResult,
  formatQuotaSessionResult,
  formatSummaryStatsResult,
  ISO_DATE,
  isoWeekStart,
  localDateKey,
  resolveDateRange,
  SCOPE_HASH,
  toPlainAccounts,
} from './formatters.ts';
import type { McpCallToolResult } from './protocol.ts';
import {
  createSidecarProxy,
  type SidecarProxyClient,
  type SidecarProxyResult,
} from './sidecar-proxy.ts';
import { DEFAULT_IDLE_DISPOSE_MS } from './tool-schemas.ts';
import { dispatchUsageAction, type LedgerModule } from './usage-actions.ts';

type PathsModule = typeof import('../platform/paths.ts');
type PreferencesModule = typeof import('../platform/preferences-store.ts');
type LocalConversationsModule = typeof import('../telemetry/reader/local-conversations.ts');
type StoreModule = typeof import('../telemetry/store/index.ts');
type HostThemeModule = typeof import('../ui/theme/host-theme.ts');
type NativeBridgeModule = typeof import('../platform/native-bridge.ts');

let pathsModPromise: Promise<PathsModule> | null = null;
let prefsModPromise: Promise<PreferencesModule> | null = null;
let ledgerModPromise: Promise<LedgerModule> | null = null;
let localConvModPromise: Promise<LocalConversationsModule> | null = null;
let storeModPromise: Promise<StoreModule> | null = null;
let themeModPromise: Promise<HostThemeModule> | null = null;
let nativeBridgeModPromise: Promise<NativeBridgeModule> | null = null;

const loadPathsModule = (): Promise<PathsModule> => (pathsModPromise ??= import('../platform/paths.ts'));
const loadPreferencesModule = (): Promise<PreferencesModule> =>
  (prefsModPromise ??= import('../platform/preferences-store.ts'));
const loadLedgerModule = (): Promise<LedgerModule> =>
  (ledgerModPromise ??= import('../telemetry/ledger/index.ts'));
const loadLocalConversationsModule = (): Promise<LocalConversationsModule> =>
  (localConvModPromise ??= import('../telemetry/reader/local-conversations.ts'));
const loadStoreModule = (): Promise<StoreModule> =>
  (storeModPromise ??= import('../telemetry/store/index.ts'));
const loadThemeModule = (): Promise<HostThemeModule> =>
  (themeModPromise ??= import('../ui/theme/host-theme.ts'));
const loadNativeBridgeModule = (): Promise<NativeBridgeModule> =>
  (nativeBridgeModPromise ??= import('../platform/native-bridge.ts'));

export interface PulseMcpBackendOptions {
  paths?: PlatformPaths;
  ledger?: UsageLedger;
  preferences?: PreferencesStore;
  store?: MetricsStore;
  usage?: DesktopUsage;
  readTheme?: () => Promise<HostThemeConfig>;
  readPrivacy?: () => Promise<HostPrivacyConfig>;
  profileDir?: string;
  now?: () => number;
  idleDisposeMs?: number | null;
  sidecarProxy?: SidecarProxyClient | null;
  sidecarProxyTimeoutMs?: number;
}

export interface PulseMcpBackend {
  callTool(name: string, args: Record<string, unknown>): Promise<McpCallToolResult>;
  dispose(): void;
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
    if (explicitSelected && SCOPE_HASH.test(explicitSelected)) return explicitSelected;
    const known = new Set<string>([
      ...Object.keys(meta).filter((k) => SCOPE_HASH.test(k)),
      ...dirs.filter((k) => SCOPE_HASH.test(k)),
    ]);
    for (const cid of recentConversationIds) {
      const owner = ownership[String(cid || '').toLowerCase()];
      if (owner && SCOPE_HASH.test(owner) && (known.size === 0 || known.has(owner))) return owner;
    }
    const metaEntries = Object.entries(meta).filter(([k]) => SCOPE_HASH.test(k));
    const primary = metaEntries.find(([, info]) => info?.primary === true);
    if (primary) return primary[0];
    const newest = [...metaEntries].sort((a, b) => {
      const ta = typeof a[1]?.updatedAt === 'string' ? Date.parse(a[1].updatedAt) || 0 : 0;
      const tb = typeof b[1]?.updatedAt === 'string' ? Date.parse(b[1].updatedAt) || 0 : 0;
      return tb - ta;
    })[0];
    if (newest) return newest[0];
    const firstDir = dirs.find((k) => SCOPE_HASH.test(k));
    if (firstDir) return firstDir;
    const prefix = isVertex ? 'vertex:' : 'local:';
    return createHash('sha256').update(`${prefix}${profileKey}`).digest('hex');
  };
}

export function createPulseMcpBackend(options: PulseMcpBackendOptions = {}): PulseMcpBackend {
  const nowFn = options.now ?? Date.now;
  const idleDisposeMs =
    options.idleDisposeMs === undefined
      ? DEFAULT_IDLE_DISPOSE_MS
      : options.idleDisposeMs === null
        ? 0
        : Number.isFinite(options.idleDisposeMs) && options.idleDisposeMs > 0
          ? options.idleDisposeMs
          : 0;
  const hasInjectedBackendDouble = Boolean(
    options.ledger || options.store || options.usage || options.preferences,
  );

  let pathsCache: PlatformPaths | null = options.paths ?? null;
  let ledgerCache: UsageLedger | null = options.ledger ?? null;
  let prefsCache: PreferencesStore | null = options.preferences ?? null;
  let storeCache: MetricsStore | null = options.store ?? null;
  let usageCache: DesktopUsage | null = options.usage ?? null;
  let identityResolver: ((recent: readonly string[]) => Promise<string | null>) | null = null;
  let nativeBridgeMod: NativeBridgeModule | null = null;
  let nativeLoaded = false;

  let disposed = false;
  let inFlightCalls = 0;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let teardownPromise: Promise<void> | null = null;

  const currentViewScope = (): string =>
    usageCache?.viewScope ?? options.usage?.viewScope ?? 'all';

  const markNativeBackendUsed = (): void => {
    nativeLoaded = true;
    if (!nativeBridgeMod) {
      void loadNativeBridgeModule()
        .then((mod) => {
          nativeBridgeMod = mod;
        })
        .catch(() => {});
    }
  };

  const usageStoreAdapter: DesktopUsageStore & {
    localFallbackActive?: boolean;
    rawSummaries?: Record<string, unknown> | null;
    setLocalIdentity?: (next: string | null) => boolean;
  } = {
    get identity() {
      return storeCache?.identity ?? null;
    },
    get epoch() {
      return storeCache?.epoch ?? 0;
    },
    get usagePersistenceError() {
      return storeCache?.usagePersistenceError === true;
    },
    get localFallbackActive() {
      return Boolean(storeCache?.localFallbackActive);
    },
    get rawSummaries() {
      return storeCache?.rawSummaries ?? null;
    },
    async listConversations(includeArchive?: boolean) {
      return storeCache ? storeCache.listConversations(includeArchive) : [];
    },
    setLocalIdentity(next: string | null) {
      return storeCache ? storeCache.setLocalIdentity(next) : false;
    },
  };

  const getPaths = async (): Promise<PlatformPaths> => {
    if (!pathsCache) {
      if (options.paths) {
        pathsCache = options.paths;
      } else {
        const { platformPaths } = await loadPathsModule();
        pathsCache = platformPaths();
      }
    }
    return pathsCache;
  };
  const sidecarProxy: SidecarProxyClient | null =
    options.sidecarProxy !== undefined
      ? options.sidecarProxy
      : hasInjectedBackendDouble
        ? null
        : createSidecarProxy({
            getDataDir: async () => (await getPaths()).data,
            timeoutMs: options.sidecarProxyTimeoutMs,
            now: nowFn,
          });

  const tryProxy = async <T>(
    invoke: (proxy: SidecarProxyClient) => Promise<SidecarProxyResult<T>>,
  ): Promise<{ hit: true; data: T; rawBytes?: number } | { hit: false }> => {
    if (!sidecarProxy) return { hit: false };
    const res = await invoke(sidecarProxy);
    if (res.ok) return { hit: true, data: res.data, rawBytes: res.rawBytes };
    if (!res.fallback) throw new Error(res.error);
    return { hit: false };
  };

  const getLedger = async (): Promise<UsageLedger> => {
    if (!ledgerCache) {
      if (options.ledger) {
        ledgerCache = options.ledger;
      } else {
        const [{ UsageLedger }, p] = await Promise.all([loadLedgerModule(), getPaths()]);
        ledgerCache = new UsageLedger(join(p.data, 'usage-v1'));
        markNativeBackendUsed();
      }
    }
    return ledgerCache;
  };
  const getPrefs = async (): Promise<PreferencesStore> => {
    if (!prefsCache) {
      if (options.preferences) {
        prefsCache = options.preferences;
      } else {
        const [{ PreferencesStore }, p] = await Promise.all([loadPreferencesModule(), getPaths()]);
        const file =
          process.env.AG_PULSE_PREFERENCES_FILE ||
          join(dirname(p.settings), 'preferences.json');
        prefsCache = new PreferencesStore({ file });
      }
    }
    return prefsCache;
  };
  const getIdentityResolver = async () => {
    if (!identityResolver) {
      const [ledger, p] = await Promise.all([getLedger(), getPaths()]);
      identityResolver = createLocalIdentityResolver(ledger, p.profile, p.isIsolatedVertex);
    }
    return identityResolver;
  };
  const getStore = async (): Promise<MetricsStore> => {
    if (!storeCache) {
      if (options.store) {
        storeCache = options.store;
      } else {
        const [{ MetricsStore }, p, resolveLocalIdentity] = await Promise.all([
          loadStoreModule(),
          getPaths(),
          getIdentityResolver(),
        ]);
        storeCache = new MetricsStore(undefined, {
          dataDir: p.data,
          owns: () => true,
          resolveLocalIdentity,
        });
        markNativeBackendUsed();
      }
    }
    return storeCache;
  };
  const getUsage = async (): Promise<DesktopUsage> => {
    if (!usageCache) {
      const injectedUsage = options.usage as (DesktopUsage & { disposed?: boolean }) | undefined;
      if (injectedUsage && !injectedUsage.disposed) {
        usageCache = injectedUsage;
      } else {
        const [{ DesktopUsage }, { defaultConversationsDir }, ledger, p] = await Promise.all([
          loadLedgerModule(),
          loadLocalConversationsModule(),
          getLedger(),
          getPaths(),
        ]);
        // owns: () => false guarantees zero background sync loops or continuation timers.
        usageCache = new DesktopUsage(usageStoreAdapter, ledger, {
          host: 'app',
          conversationsDir: defaultConversationsDir('app', p.home),
          owns: () => false,
          now: nowFn,
        });
        markNativeBackendUsed();
      }
    }
    return usageCache;
  };
  const getProfileDir = async (): Promise<string> => {
    if (options.profileDir !== undefined) return options.profileDir;
    const [{ defaultConversationsDir }, p] = await Promise.all([
      loadLocalConversationsModule(),
      getPaths(),
    ]);
    return dirname(defaultConversationsDir('app', p.home));
  };
  const getTheme = async (): Promise<HostThemeConfig> => {
    if (options.readTheme) return options.readTheme();
    const [{ readHostTheme }, p] = await Promise.all([loadThemeModule(), getPaths()]);
    return readHostTheme({ file: p.pluginConfig });
  };
  const getPrivacy = async (): Promise<HostPrivacyConfig> => {
    if (options.readPrivacy) return options.readPrivacy();
    const [{ readHostPrivacy }, p] = await Promise.all([loadThemeModule(), getPaths()]);
    return readHostPrivacy({ file: join(p.profile, 'app_storage.json') });
  };
  const getHostState = async (): Promise<{
    theme: HostThemeConfig;
    privacy: HostPrivacyConfig;
  }> => {
    const [theme, privacy] = await Promise.all([getTheme(), getPrivacy()]);
    return { theme, privacy };
  };

  const buildUsageSnapshot = async (force = false): Promise<UsageSummarySnapshot | null> => {
    const [ledger, usage] = await Promise.all([getLedger(), getUsage()]);
    const store = storeCache;
    if (force) ledger.cache = null;
    const scope = usage.viewScope || 'all';
    const [raw, accountsRaw, activeLocal] = await Promise.all([
      ledger.summary(scope, nowFn()),
      ledger.getAccounts(scope),
      ledger.getActiveLocalAccount().catch(() => null),
    ]);
    if (!raw) return null;
    const accounts = toPlainAccounts(accountsRaw);
    const storeIdentity = store?.identity || null;
    const recordingAccount = storeIdentity || activeLocal || null;
    const firstReal = accounts.find((a) => a.id !== 'all')?.id;
    const activeAccount =
      storeIdentity || activeLocal || (scope !== 'all' ? scope : firstReal) || scope;
    return {
      ...raw,
      users: sortUsageUserKeys(raw.users || [], { accounts, userMeta: raw.userMeta }),
      viewScope: scope,
      activeAccount,
      recordingAccount,
      localAccountMode: Boolean(store?.localFallbackActive),
      accounts,
      syncing: false,
      status: 'ready',
      missingConversations: 0,
      confirmedMissingConversations: 0,
      retryingConversations: 0,
      persistenceError: store?.usagePersistenceError === true,
    };
  };

  const buildFullSnapshot = async (force = false): Promise<{
    usage: UsageSummarySnapshot | null;
    preferences: PreferencesSnapshot;
    theme: HostThemeConfig;
    privacy: HostPrivacyConfig;
  }> => {
    const prefs = await getPrefs();
    const [usageSnap, preferences, theme, privacy] = await Promise.all([
      buildUsageSnapshot(force),
      prefs.snapshot(),
      getTheme(),
      getPrivacy(),
    ]);
    return { usage: usageSnap, preferences, theme, privacy };
  };

  const resolveScopeForWrite = async (rawScope: unknown): Promise<string> => {
    if (typeof rawScope === 'string' && rawScope.trim() && rawScope !== 'all') {
      return rawScope.trim();
    }
    const store = storeCache;
    if (store?.identity && SCOPE_HASH.test(store.identity)) return store.identity;
    const resolveLocalIdentity = await getIdentityResolver();
    const resolved = await resolveLocalIdentity([]);
    if (resolved && SCOPE_HASH.test(resolved)) return resolved;
    throw new Error('Invalid usage scope');
  };

  const handleOpenDashboard = async (args: Record<string, unknown>): Promise<McpCallToolResult> => {
    const requestedScope = typeof args.scope === 'string' && args.scope.trim() ? args.scope.trim() : null;
    const force = args.force === true;
    const proxied = await tryProxy(async (proxy) => {
      if (requestedScope) {
        const switched = await proxy.switchAccount({ account: requestedScope });
        if (!switched.ok) return switched;
      }
      return proxy.getUsageSnapshot({ scope: requestedScope, force });
    });
    if (proxied.hit) return formatOpenDashboardResult(proxied.data, proxied.rawBytes);
    if (requestedScope) {
      const usage = await getUsage();
      await usage.switchAccount(requestedScope);
    }
    return formatOpenDashboardResult(await buildFullSnapshot(force));
  };

  const handleQueryStats = async (args: Record<string, unknown>): Promise<McpCallToolResult> => {
    const periodRaw = typeof args.period === 'string' ? args.period : 'month';
    if (periodRaw !== 'today' && periodRaw !== 'week' && periodRaw !== 'month' && periodRaw !== 'custom') {
      throw new Error(`Invalid period: ${periodRaw}`);
    }
    const dimRaw = typeof args.dimension === 'string' ? args.dimension : 'model';
    if (dimRaw !== 'model' && dimRaw !== 'user' && dimRaw !== 'project') {
      throw new Error(`Invalid dimension: ${dimRaw}`);
    }
    const fromArg = typeof args.from === 'string' ? args.from : undefined;
    const toArg = typeof args.to === 'string' ? args.to : undefined;
    if (fromArg && !ISO_DATE.test(fromArg)) throw new Error(`Invalid 'from' date (expected YYYY-MM-DD): ${fromArg}`);
    if (toArg && !ISO_DATE.test(toArg)) throw new Error(`Invalid 'to' date (expected YYYY-MM-DD): ${toArg}`);
    const requestedScope = typeof args.scope === 'string' && args.scope.trim() ? args.scope.trim() : null;
    if (requestedScope !== null && requestedScope !== 'all' && !SCOPE_HASH.test(requestedScope)) {
      throw new Error('Invalid account scope');
    }

    if (dimRaw === 'project') {
      const proxied = await tryProxy(async (proxy) => {
        let from: string;
        let to: string;
        let effectiveScope = requestedScope;
        if (fromArg && toArg) {
          ({ from, to } = resolveDateRange(toArg, periodRaw, isoWeekStart, fromArg, toArg));
        } else {
          const snapRes = await proxy.getUsageSnapshot({ scope: requestedScope, force: false });
          if (!snapRes.ok) return snapRes;
          const today = snapRes.data.usage?.today || localDateKey(nowFn());
          if (!effectiveScope) effectiveScope = snapRes.data.usage?.viewScope || 'all';
          ({ from, to } = resolveDateRange(today, periodRaw, isoWeekStart, fromArg, toArg));
        }
        const overviewRes = await proxy.getProjectOverview({ scope: effectiveScope, from, to });
        if (!overviewRes.ok) return overviewRes;
        return {
          ok: true as const,
          data: {
            overview: overviewRes.data,
            from,
            to,
            scope: effectiveScope || overviewRes.data.accountKey || 'all',
          },
        };
      });
      if (proxied.hit) {
        return formatProjectStatsResult(
          proxied.data.overview,
          periodRaw,
          proxied.data.from,
          proxied.data.to,
          proxied.data.scope,
        );
      }
    } else {
      const proxied = await tryProxy((proxy) =>
        proxy.getUsageSnapshot({ scope: requestedScope, force: false }),
      );
      if (proxied.hit) {
        const summary = proxied.data.usage;
        const effectiveScope = requestedScope || summary?.viewScope || 'all';
        const today = summary?.today || localDateKey(nowFn());
        const { from, to } = resolveDateRange(today, periodRaw, isoWeekStart, fromArg, toArg);
        return formatSummaryStatsResult(summary, periodRaw, from, to, dimRaw, effectiveScope, nowFn());
      }
    }

    const scope = requestedScope ?? currentViewScope();
    const [ledger, ledgerMod] = await Promise.all([getLedger(), loadLedgerModule()]);
    const summary = await ledger.summary(scope, nowFn());
    const today = summary?.today || ledgerMod.dateKey(nowFn(), ledger.timeZone);
    const { from, to } = resolveDateRange(today, periodRaw, ledgerMod.weekStart, fromArg, toArg);

    if (dimRaw === 'project') {
      const overview = await ledgerMod.queryProjectUsageOverview({
        ledger,
        store: storeCache ?? undefined,
        profileDir: await getProfileDir(),
        scope,
        from,
        to,
      });
      return formatProjectStatsResult(overview, periodRaw, from, to, scope);
    }
    return formatSummaryStatsResult(summary, periodRaw, from, to, dimRaw, scope, nowFn());
  };

  const handleQuotaAndSession = async (args: Record<string, unknown>): Promise<McpCallToolResult> => {
    const conversationId =
      typeof args.conversationId === 'string' && args.conversationId.trim()
        ? args.conversationId.trim()
        : null;
    const force = args.force === true;
    const proxied = await tryProxy((proxy) =>
      proxy.getMetrics({ conversationId, force, includeUsage: false }),
    );
    if (proxied.hit) return formatQuotaSessionResult(proxied.data, nowFn());
    const store = await getStore();
    return formatQuotaSessionResult(await store.snapshot({ conversationId, force }), nowFn());
  };

  const actionCtx = {
    tryProxy,
    getUsage,
    getLedger,
    getPrefs,
    getProfileDir,
    getStoreCache: () => storeCache,
    loadLedgerModule,
    currentViewScope,
    buildUsageSnapshot,
    buildFullSnapshot,
    getHostState,
    resolveScopeForWrite,
  };

  const clearIdleTimer = (): void => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const disposeInMemoryCaches = (): void => {
    sidecarProxy?.reset();
    try { usageCache?.dispose?.(); } catch {}
    usageCache = null;
    try { storeCache?.dispose?.(); } catch {}
    storeCache = null;
    try { ledgerCache?.clearCaches?.(); } catch {}
    ledgerCache = null;
    prefsCache = null;
    pathsCache = null;
    identityResolver = null;
  };

  const releaseNativeCachesSafe = async (): Promise<void> => {
    try {
      const mod = nativeBridgeMod ?? (await loadNativeBridgeModule());
      nativeBridgeMod = mod;
      (mod as { releaseNativeCaches?: (mode: 'soft' | 'full') => unknown }).releaseNativeCaches?.('full');
    } catch {}
  };

  const runIdleTeardown = (): Promise<void> => {
    if (teardownPromise) return teardownPromise;
    disposeInMemoryCaches();
    if (nativeLoaded) {
      nativeLoaded = false;
      teardownPromise = releaseNativeCachesSafe().finally(() => {
        teardownPromise = null;
      });
      return teardownPromise;
    }
    return Promise.resolve();
  };

  const scheduleIdleTeardown = (): void => {
    clearIdleTimer();
    if (disposed || idleDisposeMs <= 0 || inFlightCalls > 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (disposed || inFlightCalls > 0) return;
      void runIdleTeardown();
    }, idleDisposeMs);
    (idleTimer as unknown as { unref?: () => void }).unref?.();
  };

  return {
    async callTool(name: string, args: Record<string, unknown>): Promise<McpCallToolResult> {
      if (disposed) return errAction(new Error('MCP backend is disposed'));
      inFlightCalls += 1;
      clearIdleTimer();
      if (teardownPromise) await teardownPromise;
      try {
        if (name === 'open_usage_dashboard') return await handleOpenDashboard(args);
        if (name === 'query_usage_stats') return await handleQueryStats(args);
        if (name === 'get_quota_and_session') return await handleQuotaAndSession(args);
        if (name === 'pulse_usage_action') return await dispatchUsageAction(actionCtx, args);
        return errAction(new Error(`Unknown tool: ${name}`));
      } catch (error) {
        return errAction(error);
      } finally {
        inFlightCalls = Math.max(0, inFlightCalls - 1);
        if (!disposed && inFlightCalls === 0) scheduleIdleTeardown();
      }
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      clearIdleTimer();
      disposeInMemoryCaches();
      if (nativeLoaded) {
        nativeLoaded = false;
        if (nativeBridgeMod) {
          try {
            (nativeBridgeMod as { releaseNativeCaches?: (mode: 'soft' | 'full') => unknown }).releaseNativeCaches?.('full');
          } catch {}
        } else {
          void releaseNativeCachesSafe();
        }
      }
    },
  };
}
