import { readFileSync, realpathSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { MetricsRequestInput, MetricsSnapshot, PreferencesUpdateInput } from '../contracts/index.ts';
import { releaseNativeCaches } from '../platform/native-bridge.ts';
import { PreferencesStore } from '../platform/preferences-store.ts';
import { SidecarOwner } from '../platform/sidecar-owner.ts';
import {
  DesktopUsage as LocalUsage,
  UsageLedger,
  queryProjectConversationDetail,
  queryProjectUsageOverview,
  trimProjectStatsCache,
} from '../telemetry/ledger/index.ts';
import { defaultConversationsDir } from '../telemetry/reader/local-conversations.ts';
import { TranscriptReader, transcriptBrainRoot } from '../telemetry/reader/transcript.ts';
import { SessionHistory } from '../telemetry/store/history.ts';
import { MetricsStore } from '../telemetry/store/index.ts';
import {
  RuntimeUi,
  bindWindowFactory,
  invokeCjsFactory,
  makeRendererSource,
  type RuntimePreferencesBridge,
} from '../ui/runtime-ui/index.ts';
import { IdeClient } from './client.ts';
import { ideTargets } from './runtime.ts';

type IdleTrimmable = {
  trimIdle?: (maxAgeMs?: number, keepIds?: ReadonlySet<string>) => number;
};

export interface IdeRendererSourceCache {
  build: () => string;
  clear: () => void;
  hasCached: () => boolean;
}

export function createIdeRendererSourceCache(params: {
  root: string;
  owner: string | null;
  startedAt: number;
  ttlMs?: number;
  readFileText?: (filePath: string) => string;
}): IdeRendererSourceCache {
  const {
    root,
    owner,
    startedAt,
    ttlMs = 30_000,
    readFileText = (filePath: string) => readFileSync(filePath, 'utf8'),
  } = params;
  let cachedSource: string | null = null;
  let cacheTimer: ReturnType<typeof setTimeout> | null = null;

  const clear = (): void => {
    if (cacheTimer !== null) {
      clearTimeout(cacheTimer);
      cacheTimer = null;
    }
    cachedSource = null;
  };

  const scheduleClear = (): void => {
    if (cacheTimer !== null) clearTimeout(cacheTimer);
    cacheTimer = setTimeout(() => {
      cachedSource = null;
      cacheTimer = null;
    }, ttlMs);
    (cacheTimer as unknown as { unref?: () => void }).unref?.();
  };

  const build = (): string => {
    if (cachedSource !== null) return cachedSource;
    const i18n = readFileText(join(root, 'compat/i18n.cjs'));
    const inlineWidget = readFileText(join(root, 'compat/inline-widget.cjs'));
    const theme = readFileText(join(root, 'compat/theme.cjs'));
    const surface = readFileText(join(root, 'ide/surface.cjs'));
    const adapter = `window.__agPulseSurface=${invokeCjsFactory(surface, 'surface')}`;
    const source = makeRendererSource(i18n, inlineWidget, theme, owner, startedAt);
    cachedSource = adapter + source;
    scheduleClear();
    return cachedSource;
  };

  return {
    build,
    clear,
    hasCached: () => cachedSource !== null,
  };
}

export function trimIdeStoreIdleCaches(
  targetStore: MetricsStore | null | undefined,
  maxAgeMs = 180_000,
): void {
  if (!targetStore) return;
  const withMethod = targetStore as MetricsStore & { trimIdleCaches?: (maxAgeMs?: number) => void };
  if (typeof withMethod.trimIdleCaches === 'function') {
    withMethod.trimIdleCaches(maxAgeMs);
    return;
  }
  const keep = new Set<string>();
  const addId = (id: unknown): void => {
    if (typeof id === 'string' && id) {
      keep.add(id);
      keep.add(id.toLowerCase());
    }
  };
  addId(targetStore.lastActiveConversationId);
  for (const id of targetStore.runningSessionIds) addId(id);
  for (const [id, entry] of targetStore.sessions) {
    if (entry.pending) addId(id);
  }
  const tasks = targetStore.delegated?.tasks;
  if (tasks) {
    for (const [parentId, task] of tasks) {
      if ((keep.has(parentId) || keep.has(parentId.toLowerCase())) && task.children) {
        for (const childId of task.children) addId(childId);
      }
    }
  }
  (targetStore.client?.reader as IdleTrimmable | undefined)?.trimIdle?.(maxAgeMs, keep);
  (targetStore.delegated as IdleTrimmable | null)?.trimIdle?.(maxAgeMs, keep);
  (targetStore.transcripts as IdleTrimmable | null)?.trimIdle?.(maxAgeMs, keep);
  (targetStore.history as IdleTrimmable | null)?.trimIdle?.(maxAgeMs);
  (targetStore.timelineStore as IdleTrimmable | null)?.trimIdle?.(maxAgeMs);
}

export function startIdeHousekeepingLoop(params: {
  store: MetricsStore;
  usage: LocalUsage;
  intervalMs?: number;
  idleSoftReleaseMs?: number;
  now?: () => number;
  releaseNative?: (mode: 'soft' | 'hard') => unknown;
  trimProjectCache?: (ledger: UsageLedger | null | undefined) => void;
}): { stop: () => void; runNow: () => void } {
  const {
    store,
    usage,
    intervalMs = 60_000,
    idleSoftReleaseMs = 120_000,
    now = Date.now,
    releaseNative = releaseNativeCaches,
    trimProjectCache = trimProjectStatsCache,
  } = params;
  let lastNativeSoftReleaseAt = 0;

  const runNow = (): void => {
    trimIdeStoreIdleCaches(store, 180_000);
    const currentNow = now();
    usage.ledger.trimCaches({ now: currentNow });
    usage.trimIdle();
    const lastUsageActivity = Math.max(
      usage.ledger.lastUsageActivityAt || 0,
      usage.ledger.lastNativeReadAt || 0,
    );
    if (
      lastUsageActivity > 0 &&
      lastUsageActivity > lastNativeSoftReleaseAt &&
      currentNow - lastUsageActivity >= idleSoftReleaseMs
    ) {
      lastNativeSoftReleaseAt = currentNow;
      trimProjectCache(usage.ledger);
      try {
        releaseNative('soft');
      } catch {
        // Best-effort native cache release.
      }
    }
  };

  const timer = setInterval(runNow, intervalMs);
  (timer as unknown as { unref?: () => void }).unref?.();
  return {
    stop: () => clearInterval(timer),
    runNow,
  };
}

export function createIdeProjectHandlers(params: {
  ledger: UsageLedger;
  store: MetricsStore;
  profileDir?: string;
  queryOverview?: typeof queryProjectUsageOverview;
  queryDetail?: typeof queryProjectConversationDetail;
}) {
  const {
    ledger,
    store,
    profileDir = dirname(defaultConversationsDir('ide', homedir())),
    queryOverview = queryProjectUsageOverview,
    queryDetail = queryProjectConversationDetail,
  } = params;
  return {
    getProjectUsage: (input?: { scope?: string | null; from?: string; to?: string; timeZone?: string }) => {
      ledger.touchUsageActivity?.();
      return queryOverview({
        ledger,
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
      ledger.touchUsageActivity?.();
      return queryDetail({
        ledger,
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

export function createIdeShutdownHandler(params: {
  housekeeping: { stop: () => void };
  rendererSource: { clear: () => void };
  usage: { dispose: () => void };
  store: { dispose: () => void };
  ui: { stop: () => Promise<void> };
  ownership: { stop: () => void };
  keepAlive: ReturnType<typeof setInterval>;
  exit?: (code: number) => void;
}): () => Promise<void> {
  let stopping = false;
  const exit = params.exit ?? ((code: number) => process.exit(code));
  return async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    params.housekeeping.stop();
    params.rendererSource.clear();
    params.usage.dispose();
    params.store.dispose();
    clearInterval(params.keepAlive);
    await params.ui.stop();
    params.ownership.stop();
    exit(0);
  };
}

export async function runIdeMain(): Promise<void> {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const profile = process.env.AG_PULSE_IDE_PROFILE;
  if (!profile) throw new Error('IDE profile is required');

  const data =
    process.env.AG_PULSE_IDE_DATA ||
    join(profile, 'User', 'globalStorage', 'shzbz.antigrative-dashboard-ide');

  let debugPort = 0;
  const client = new IdeClient({ profile, debugPort: () => debugPort });
  const ownership = new SidecarOwner(data);
  if (!(await ownership.claim())) process.exit(0);

  const store = new MetricsStore(client, {
    dataDir: data,
    owns: () => ownership.running,
    history: new SessionHistory(join(data, 'history-v1')),
    transcripts: new TranscriptReader({ root: transcriptBrainRoot('ide') }),
  });
  const usage = new LocalUsage(store, new UsageLedger(join(data, 'usage-v1'), { source: 'ide-local' }), {
    host: 'ide',
    owns: () => ownership.running,
  });
  store.onTrajectory = (scope, id, raw) => usage.ingest(scope, id, raw);

  const preferences = new PreferencesStore({ file: join(data, 'preferences.json') });
  const livePreferences: RuntimePreferencesBridge = {
    get: () => preferences.get(),
    snapshot: () => preferences.snapshot(),
    set: async (input: PreferencesUpdateInput) => {
      const saved = await preferences.set(input);
      store.setModelTimelineEnabled(saved.modelTimelineEnabled === true);
      return saved;
    },
  };

  const initialPrefs = await livePreferences.snapshot?.().catch(() => null);
  store.setModelTimelineEnabled(
    Boolean(initialPrefs && 'modelTimelineEnabled' in initialPrefs && initialPrefs.modelTimelineEnabled === true),
  );

  const loadUsageUiSource = async (): Promise<string> =>
    bindWindowFactory('__agPulseUsageFactory', await readFile(join(root, 'compat/usage-ui.cjs'), 'utf8'), 'usage-ui');
  const owner = ownership.token;
  const rendererSource = createIdeRendererSourceCache({
    root,
    owner,
    startedAt: ownership.startedAt,
  });

  // Each workbench has its own bridge request ID and DOM conversation ID. Empty
  // composers request account quota only; no most-recent-conversation fallback.
  const snapshot = async (input: MetricsRequestInput = {}): Promise<MetricsSnapshot> => {
    const prefs = await livePreferences.snapshot!();
    store.setModelTimelineEnabled(
      Boolean(prefs && 'modelTimelineEnabled' in prefs && prefs.modelTimelineEnabled === true),
    );
    let value: MetricsSnapshot;
    if (input.conversationId) {
      value = await store.snapshot(input);
    } else {
      try {
        const server = await client.discover();
        if (server.pid !== store.serverPid) {
          store.epoch++;
          store.transcripts?.reset();
          store.identity = null;
          store.quota = null;
          store.quotaAt = 0;
          store.sessions.clear();
          store.serverPid = server.pid;
        }
        await store.refreshQuota(input.force);
        value = {
          connection: 'live',
          error: null,
          serverTime: new Date().toISOString(),
          speed: null,
          groups: store.quota || [],
          quotaUpdatedAt: new Date(store.quotaAt).toISOString(),
        };
      } catch {
        value = {
          connection: 'offline',
          error: 'IDE local API unavailable',
          serverTime: new Date().toISOString(),
          speed: null,
          groups: [],
        };
      }
    }
    if (input.force) void usage.sync(true);
    if (input.includeUsage === false) {
      const { conversations: _omitted, ...compactValue } = value;
      const usageTotals = await usage.totalsSnapshot();
      return { ...compactValue, usageTotals, enabled: true, preferences: prefs };
    }
    return { ...value, usage: await usage.snapshot(), enabled: true, preferences: prefs };
  };

  const projectHandlers = createIdeProjectHandlers({ ledger: usage.ledger, store });

  const ui = new RuntimeUi({
    profile,
    source: () => rendererSource.build(),
    usageUiSource: loadUsageUiSource,
    owner,
    owns: () => ownership.running && ownership.isOwner(),
    preferences: livePreferences,
    snapshot,
    dataDir: data,
    mountedInterval: 10_000,
    healthWriteThrottleMs: 10_000,
    ...projectHandlers,
    clearTimeline: (input) => store.clearTimeline(input?.conversationId || null),
    targetOrigin: () => 'vscode-file://vscode-app',
    discover: async () => {
      const result = await ideTargets(profile);
      debugPort = result.port;
      await client.discover();
      return result.targets;
    },
  });

  await mkdir(data, { recursive: true });
  await writeFile(
    join(data, 'runtime.json'),
    JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), mode: 'ide' }),
  );
  ui.start();

  const housekeeping = startIdeHousekeepingLoop({ store, usage });
  const keepAlive = setInterval(() => {}, 60000);
  const stop = createIdeShutdownHandler({
    housekeeping,
    rendererSource,
    usage,
    store,
    ui,
    ownership,
    keepAlive,
  });

  ownership.watch(stop);
  process.on('message', (message: unknown) => {
    if ((message as { type?: unknown } | null)?.type === 'stop') void stop();
  });
  if ((process as NodeJS.Process & { connected?: boolean }).connected) {
    process.once('disconnect', () => {
      void stop();
    });
  }
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => {
      void stop();
    });
  }
}

function isDirectEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const normalize = (p: string): string => {
    let resolved: string;
    try {
      resolved = realpathSync(p);
    } catch {
      resolved = resolve(p);
    }
    return process.platform === 'win32' || process.platform === 'darwin'
      ? resolved.toLowerCase()
      : resolved;
  };
  try {
    return normalize(entry) === normalize(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectEntry()) {
  await runIdeMain();
}
