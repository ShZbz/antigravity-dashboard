import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { MetricsSnapshot, PreferencesUpdateInput } from '../contracts/index.ts';
import { resolveHostAppVersion } from '../lifecycle/debug-launch.ts';
import { platformPaths } from '../platform/paths.ts';
import { PreferencesStore } from '../platform/preferences-store.ts';
import { SidecarOwner } from '../platform/sidecar-owner.ts';
import { SCOPED_GUID_RE } from '../shared/runtime-utils.ts';
import type { RuntimePreferencesBridge, RuntimeUi } from '../ui/runtime-ui/index.ts';
import { HostLivenessWatchdog } from './host-watchdog.ts';
import { LazyVertexController } from './lazy-vertex.ts';
import type { DesktopUsage } from './ledger/index.ts';
import { startPreviewServer } from './preview-server.ts';
import { createCompatAssets, STATIC_FILES } from './runtime/compat-assets.ts';
import { createRendererProbe, startHousekeepingLoop } from './runtime/housekeeping.ts';
import { createSidecarIpcServer, registerSidecarRoutes } from './runtime/http-routes.ts';
import {
  createDebugLaunchCache,
  createMetricsCollector,
  createProInstance,
  createVertexInstanceFactory,
  probeVertexActive,
  type PanelMetricsRequestInput,
} from './runtime/instance-factory.ts';
import { loadSidecarSdk } from './sdk.ts';
import type { MetricsStore } from './store/index.ts';
import { AppUpdater } from './updater.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const paths = platformPaths();
const isSidecar = Boolean(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT);
const ownership = isSidecar ? new SidecarOwner(paths.data) : null;
if (ownership && !(await ownership.claim())) process.exit(0);

const assets = createCompatAssets(HERE);
const preferences = new PreferencesStore();
const initialPrefs = await preferences.snapshot().catch(() => null);
const initialTimeline = Boolean(
  initialPrefs && 'modelTimelineEnabled' in initialPrefs && initialPrefs.modelTimelineEnabled === true,
);
let timelineEnabled = initialTimeline;

const updater = new AppUpdater({ pluginDir: join(HERE, '..', '..'), dataDir: paths.data });
const hostVersion = resolveHostAppVersion(paths.appAsar);
const debugLaunchCache = createDebugLaunchCache();

let proIntegration: RuntimeUi | null = null;
let vertexController: LazyVertexController<MetricsStore, DesktopUsage, RuntimeUi> | null = null;

const livePreferences: Required<RuntimePreferencesBridge> = {
  get: () => preferences.get(),
  snapshot: () => preferences.snapshot(),
  set: async (input: PreferencesUpdateInput) => {
    const saved = await preferences.set(input);
    const next = saved.modelTimelineEnabled === true;
    timelineEnabled = next;
    pro.store.setModelTimelineEnabled(next);
    vertexController?.getStore()?.setModelTimelineEnabled(next);
    void proIntegration?.pushPreferences(saved);
    void vertexController?.getIntegration()?.pushPreferences(saved);
    return saved;
  },
};

const pro = createProInstance({
  paths,
  ownership,
  initialTimeline,
  livePreferences,
  updater,
  assets,
  hostVersion,
  debugLaunchCache,
});
proIntegration = pro.integration;

const vertexRoot = join(homedir(), '.antigravity-vertex');
const vertexHome = join(vertexRoot, 'home');
const vertexProfile = join(vertexRoot, 'user-data');
const canActivateVertex = (): boolean =>
  existsSync(vertexProfile) && homedir().toLowerCase() !== vertexHome.toLowerCase();

vertexController = new LazyVertexController({
  createInstance: createVertexInstanceFactory({
    vertexHome,
    vertexProfile,
    ownership,
    getTimelineEnabled: () => timelineEnabled,
    livePreferences,
    updater,
    assets,
    hostVersion,
    debugLaunchCache,
    getVertexController: () => vertexController,
  }),
  canActivate: canActivateVertex,
  probeActive: () => probeVertexActive(vertexProfile),
  portFile: join(vertexProfile, 'DevToolsActivePort'),
});

const runVertexMetrics = async (input?: PanelMetricsRequestInput): Promise<MetricsSnapshot | null> => {
  const instance = await vertexController?.ensureStarted('http-metrics');
  if (!instance) return null;
  return createMetricsCollector({
    store: instance.store,
    usage: instance.usage,
    getHealth: () => instance.integration.health,
    targetProfile: vertexProfile,
    targetPluginConfig: paths.pluginConfig,
    hostVersion,
    livePreferences,
    debugLaunchCache,
  })(input);
};

if (isSidecar) {
  const sdk = await loadSidecarSdk();
  const app = new sdk.SidecarApp();
  registerSidecarRoutes(sdk, app, {
    here: HERE,
    paths,
    assets,
    pro,
    vertexController,
    runVertexMetrics,
    livePreferences,
    hostVersion,
    debugLaunchCache,
  });

  const housekeeping = startHousekeepingLoop({
    store: pro.store,
    usage: pro.usage,
    proLedger: pro.ledger,
    vertexController,
  });
  const ipcServer = ownership
    ? createSidecarIpcServer({ ownership, paths, pro, livePreferences })
    : null;
  if (ipcServer && ownership) {
    try {
      const ipcPort = await ipcServer.start();
      await ownership.setIpcPort(ipcPort);
    } catch {
      await ipcServer.close().catch(() => {});
    }
  }

  app.run();
  pro.integration.start();
  vertexController.start();

  let shuttingDown = false;
  let hostWatchdog: HostLivenessWatchdog | null = null;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    housekeeping.stop();
    assets.dispose();
    hostWatchdog?.stop();
    pro.usage.dispose();
    const exitTimer = setTimeout(() => process.exit(0), 2000) as unknown as { unref?: () => void };
    exitTimer.unref?.();
    await ipcServer?.close();
    await pro.integration.stop();
    await vertexController?.dispose();
    ownership?.stop();
    process.exit(0);
  };

  hostWatchdog = new HostLivenessWatchdog({
    profiles: [paths.profile, vertexProfile],
    probeRendererCount: createRendererProbe({
      proIntegration: pro.integration,
      vertexController,
      profiles: [paths.profile, vertexProfile],
    }),
    getKnownHostPids: () => [pro.store.serverPid, vertexController?.getStore()?.serverPid],
    onShutdown: () => shutdown(),
  });
  hostWatchdog.start();
  ownership?.watch(shutdown);
  updater.onReload = () => void shutdown();
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { void shutdown(); });
} else {
  assets.clearCache();
  // A dependency-free local preview uses the same collector and frontend.
  startPreviewServer({
    here: HERE,
    port: Number(process.env.AG_PULSE_PORT || 17891),
    guidPattern: SCOPED_GUID_RE,
    staticFiles: STATIC_FILES,
    livePreferences,
    store: pro.store,
    metrics: pro.metrics,
    getHealth: () => pro.integration.health,
    usageBridge: pro.usageBridge,
    i18nModule: () => assets.i18nModule(),
    themeModule: () => assets.themeModule(),
    themeCss: assets.themeCss,
    inlineSource: () => assets.inlineSource(),
    usageUiModule: assets.usageUiModule,
  });
}
