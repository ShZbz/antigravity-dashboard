import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  DESKTOP_PLUGIN_README_SOURCE,
  DESKTOP_RUNTIME_EXCLUDED_DIRS,
  DESKTOP_RUNTIME_EXCLUDED_REL_FILES,
  DESKTOP_RUNTIME_IGNORED_SUFFIXES,
  DESKTOP_RUNTIME_ROOTS,
  PACKAGER_IGNORED_NAMES,
  PLUGIN_NAME,
  PRIVATE_RUNTIME_DIRS,
} from '../platform/manifest.ts';
import { instancePaths, type InstancePaths } from '../platform/paths.ts';
import {
  hasLegacyPreloadMarkerFromFile,
  restoreVerifiedLegacyAdapter,
} from './asar-recovery.ts';
import { applyDebugLaunch, getDebugLaunchStatus } from './debug-launch.ts';
import {
  copyTreeFilteredSync,
  isReparseOrSymlink,
  readJsonObjectSync,
  writeJsonObjectSync,
} from './fs-helpers.ts';
import {
  IDE_DEBUG_ARGS,
  type IdeManageOptions,
  manageIde,
  resolveIdeApplication,
} from './ide-installer.ts';
import {
  guardDuplicatePlugins,
  ownPlugin,
  type PluginConfigFile,
  removePluginDir,
  withLifecycleLock,
} from './plugin-guards.ts';

export { IDE_DEBUG_ARGS, type IdeManageOptions, manageIde, resolveIdeApplication };

export type LifecycleInstanceTarget = 'all' | 'pro' | 'vertex';

export interface LifecycleEnvOptions {
  sourceRoot: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
  platform?: string;
  appPath?: string;
}

export interface InstallDesktopOptions extends LifecycleEnvOptions {
  panelOnly?: boolean;
  instance?: LifecycleInstanceTarget;
  enableDebugLaunch?: boolean;
}

interface DesktopSettingsFile {
  enabled?: boolean;
  inline?: boolean;
  mode?: string;
  appResources?: string;
  profile?: string;
  [key: string]: unknown;
}

const PRIVATE_RUNTIME_DIR_SET = new Set<string>(PRIVATE_RUNTIME_DIRS);

function shouldSkipDesktopRuntimeEntry(relPath: string, entryName: string, isDir: boolean): boolean {
  if (isDir && DESKTOP_RUNTIME_EXCLUDED_DIRS.has(entryName)) return true;
  if (!isDir && DESKTOP_RUNTIME_EXCLUDED_REL_FILES.has(relPath)) return true;
  if (PACKAGER_IGNORED_NAMES.has(entryName)) return true;
  const lower = entryName.toLowerCase();
  for (const suffix of DESKTOP_RUNTIME_IGNORED_SUFFIXES) {
    if (lower.endsWith(suffix)) return true;
  }
  return false;
}

function shouldPreserveDesktopRuntimeEntry(_relPath: string, entryName: string, isDir: boolean): boolean {
  return entryName === '.data' || (isDir && PRIVATE_RUNTIME_DIR_SET.has(entryName));
}

function validateInstance(instance: string): asserts instance is LifecycleInstanceTarget {
  if (instance !== 'all' && instance !== 'pro' && instance !== 'vertex') {
    throw new Error(`Invalid instance: ${instance}`);
  }
}

function resolveTargets(options: LifecycleEnvOptions): { pro: InstancePaths; vertex: InstancePaths } {
  const pathOpts = {
    home: options.home,
    env: options.env,
    platform: options.platform,
  };
  const pro = instancePaths('pro', pathOpts);
  if (options.appPath) {
    pro.appAsar = resolve(options.appPath);
  }
  const vertex = instancePaths('vertex', pathOpts);
  return { pro, vertex };
}

function updateInstanceEnabled(
  enabled: boolean,
  inst: InstancePaths,
  checkSettingsDir = false,
): void {
  ownPlugin(inst.pluginDir, inst.home);
  if (!existsSync(join(inst.pluginDir, 'plugin.json'))) {
    throw new Error('Install Antigrative Dashboard before changing its state.');
  }
  const config = readJsonObjectSync<PluginConfigFile>(inst.pluginConfig);
  if (!config.plugins || typeof config.plugins !== 'object' || Array.isArray(config.plugins)) {
    config.plugins = {};
  }
  if (!config.plugins[PLUGIN_NAME] || typeof config.plugins[PLUGIN_NAME] !== 'object') {
    config.plugins[PLUGIN_NAME] = {};
  }
  config.plugins[PLUGIN_NAME].enabled = enabled;
  writeJsonObjectSync(inst.pluginConfig, config);

  if (!checkSettingsDir || existsSync(inst.data) || existsSync(inst.instanceSettings)) {
    const settings = readJsonObjectSync<DesktopSettingsFile>(inst.instanceSettings);
    settings.enabled = enabled;
    writeJsonObjectSync(inst.instanceSettings, settings);
  }
}

/**
 * Installs or updates desktop runtime files for Pro and/or `.antigravity-vertex`.
 */
export function installDesktop(options: InstallDesktopOptions): void {
  const instance = options.instance ?? 'all';
  const panelOnly = Boolean(options.panelOnly);
  validateInstance(instance);
  const { pro, vertex } = resolveTargets(options);

  withLifecycleLock(pro.pluginDir, () => {
    if (instance === 'all' || instance === 'pro') {
      ownPlugin(pro.pluginDir, pro.home);
      const config = readJsonObjectSync<PluginConfigFile>(pro.pluginConfig);
      if (config.plugins !== undefined && (typeof config.plugins !== 'object' || Array.isArray(config.plugins))) {
        throw new Error('Existing customization configuration has an incompatible shape.');
      }
      if (!panelOnly) {
        if (!existsSync(pro.appAsar) || !statSync(pro.appAsar).isFile()) {
          throw new Error(
            'Antigravity desktop app not found. Use --app-path /path/to/resources/app.asar for a custom installation. See COMPATIBILITY.md.',
          );
        }
        if (restoreVerifiedLegacyAdapter(pro.appAsar, pro.backups)) {
          console.log('Restored the exact verified legacy archive; future updates need no archive patches.');
        }
      }
    }

    const installVertex =
      (instance === 'all' || instance === 'vertex') &&
      (vertex.exists || existsSync(dirname(vertex.pluginDir)) || instance === 'vertex');
    if (installVertex) {
      ownPlugin(vertex.pluginDir, vertex.home);
    }

    const destinations: string[] = [];
    if (instance === 'all' || instance === 'pro') destinations.push(pro.pluginDir);
    if (installVertex) destinations.push(vertex.pluginDir);

    const localAccounts = join(options.sourceRoot, '.data', 'usage-accounts.local.json');
    const pluginReadme = join(options.sourceRoot, DESKTOP_PLUGIN_README_SOURCE);
    for (const dest of destinations) {
      mkdirSync(dest, { recursive: true });
      for (const name of DESKTOP_RUNTIME_ROOTS) {
        const src = join(options.sourceRoot, name);
        const dst = join(dest, name);
        if (resolve(src) === resolve(dst)) continue;
        if (!existsSync(src) && (name === 'mcp' || name === 'mcp_config.json')) continue;
        copyTreeFilteredSync(src, dst, shouldSkipDesktopRuntimeEntry, name, {
          prune: true,
          shouldPreserve: shouldPreserveDesktopRuntimeEntry,
        });
      }
      if (
        existsSync(pluginReadme) &&
        !isReparseOrSymlink(pluginReadme) &&
        statSync(pluginReadme).isFile()
      ) {
        const targetReadme = join(dest, 'README.md');
        if (resolve(pluginReadme) !== resolve(targetReadme) && resolve(options.sourceRoot) !== resolve(dest)) {
          copyTreeFilteredSync(pluginReadme, targetReadme, shouldSkipDesktopRuntimeEntry, 'README.md');
        }
      }
      if (resolve(options.sourceRoot) !== resolve(dest)) {
        const strayLock = join(dest, '.antigravity-pulse-update.lock');
        if (existsSync(strayLock) && !isReparseOrSymlink(strayLock) && lstatSync(strayLock).isFile()) {
          try {
            rmSync(strayLock, { force: true });
          } catch {
            // Best-effort cleanup of stray lock inside plugin root (real lock lives in parent dir).
          }
        }
      }
      if (existsSync(localAccounts) && statSync(localAccounts).isFile()) {
        const targetAccounts = join(dest, '.data', 'usage-accounts.local.json');
        if (resolve(localAccounts) !== resolve(targetAccounts)) {
          mkdirSync(dirname(targetAccounts), { recursive: true });
          copyFileSync(localAccounts, targetAccounts);
        }
      }
      console.log(`Installed runtime files to: ${dest}`);
    }

    if (instance === 'all' || instance === 'pro') {
      const settings = readJsonObjectSync<DesktopSettingsFile>(pro.instanceSettings);
      settings.inline = !panelOnly;
      settings.mode = 'runtime';
      if (existsSync(pro.appAsar) && statSync(pro.appAsar).isFile()) {
        settings.appResources = dirname(pro.appAsar);
      }
      if (options.env?.AG_PULSE_PROFILE ?? process.env.AG_PULSE_PROFILE) {
        settings.profile = pro.profile;
      }
      writeJsonObjectSync(pro.instanceSettings, settings);
      updateInstanceEnabled(true, pro);
      guardDuplicatePlugins(pro.pluginDir, pro.pluginConfig);
      console.log(`Installed to Pro instance: ${pro.pluginDir}`);
    }

    if (installVertex) {
      if (existsSync(dirname(vertex.pluginConfig))) {
        const vConf = readJsonObjectSync<PluginConfigFile>(vertex.pluginConfig);
        if (!vConf.plugins || typeof vConf.plugins !== 'object' || Array.isArray(vConf.plugins)) {
          vConf.plugins = {};
        }
        vConf.plugins[PLUGIN_NAME] = { ...(vConf.plugins[PLUGIN_NAME] || {}), enabled: true };
        writeJsonObjectSync(vertex.pluginConfig, vConf);
        guardDuplicatePlugins(vertex.pluginDir, vertex.pluginConfig);
      }
      if (existsSync(vertex.data) || existsSync(vertex.instanceSettings)) {
        const vSettings = readJsonObjectSync<DesktopSettingsFile>(vertex.instanceSettings);
        vSettings.inline = !panelOnly;
        vSettings.mode = 'runtime';
        vSettings.enabled = true;
        writeJsonObjectSync(vertex.instanceSettings, vSettings);
      }
      console.log(`Installed to Vertex instance: ${vertex.pluginDir}`);
    }

    const prefsFile = join(dirname(pro.settings), 'preferences.json');
    const savedPrefs = existsSync(prefsFile)
      ? readJsonObjectSync<{ debugLaunchEnabled?: unknown }>(prefsFile)
      : {};
    const shouldConfigureDebugLaunch =
      options.enableDebugLaunch === true || savedPrefs.debugLaunchEnabled === true;
    if (shouldConfigureDebugLaunch && !panelOnly) {
      const outcome = applyDebugLaunch(true, {
        home: options.home,
        env: options.env,
        platform: options.platform,
        appPath: options.appPath,
      });
      console.log(outcome.message);
    }
  });

  console.log('Fully quit and reopen Antigravity to start the plugin runtime. App updates no longer overwrite the inline adapter.');
}

/**
 * Enables or disables the desktop plugin for Pro, Vertex, or both instances.
 */
export function setDesktopEnabled(
  enabled: boolean,
  options: LifecycleEnvOptions & { instance?: LifecycleInstanceTarget },
): void {
  const instance = options.instance ?? 'all';
  validateInstance(instance);
  const { pro, vertex } = resolveTargets(options);

  if (instance === 'all' || instance === 'pro') {
    updateInstanceEnabled(enabled, pro);
  }
  if (instance === 'all' || instance === 'vertex') {
    if (existsSync(join(vertex.pluginDir, 'plugin.json')) || instance === 'vertex') {
      updateInstanceEnabled(enabled, vertex, true);
    }
  }
  console.log(
    enabled
      ? 'Antigrative Dashboard enabled.'
      : 'Antigrative Dashboard disabled; the toolbar hides on its next poll.',
  );
}

/**
 * Uninstalls the desktop plugin and safely restores any verified legacy ASAR backup.
 */
export function uninstallDesktop(
  options: LifecycleEnvOptions & { instance?: LifecycleInstanceTarget },
): void {
  const instance = options.instance ?? 'all';
  validateInstance(instance);
  const { pro, vertex } = resolveTargets(options);

  withLifecycleLock(pro.pluginDir, () => {
    if (instance === 'all' || instance === 'pro') {
      ownPlugin(pro.pluginDir, pro.home);
      if (
        restoreVerifiedLegacyAdapter(pro.appAsar, pro.backups, {
          onRestoreErrorMessage: 'Restored application verification failed.',
          onUnknownChangeMessage: 'Application changed since patching. Inspect the backup before uninstalling.',
        })
      ) {
        console.log('Original Antigravity archive restored.');
      }
      if (existsSync(pro.pluginDir)) {
        updateInstanceEnabled(false, pro);
        removePluginDir(pro.pluginDir, pro.home);
      } else {
        writeJsonObjectSync(pro.instanceSettings, { enabled: false });
      }
    }

    if (instance === 'all' || instance === 'vertex') {
      ownPlugin(vertex.pluginDir, vertex.home);
      if (existsSync(vertex.pluginDir)) {
        updateInstanceEnabled(false, vertex, true);
        removePluginDir(vertex.pluginDir, vertex.home);
      } else if (existsSync(vertex.instanceSettings)) {
        writeJsonObjectSync(vertex.instanceSettings, { enabled: false });
      }
    }

    if (instance === 'all' || instance === 'pro') {
      try {
        applyDebugLaunch(false, {
          home: options.home,
          env: options.env,
          platform: options.platform,
          appPath: options.appPath,
        });
      } catch {
        // Best-effort cleanup of debug launch shortcuts on uninstall.
      }
    }
  });

  console.log('Antigrative Dashboard removed. Backups and diagnostic logs are retained for recovery.');
  console.log('Fully quit and reopen Antigravity to unload the UI adapter.');
}

/**
 * Prints and returns dual-instance installation and integration health status.
 */
export function statusDesktop(
  options: LifecycleEnvOptions & { instance?: LifecycleInstanceTarget },
): Record<string, unknown> {
  const instance = options.instance ?? 'all';
  validateInstance(instance);
  const { pro, vertex } = resolveTargets(options);

  const proInstalled = existsSync(join(pro.pluginDir, 'plugin.json'));
  const proConf = readJsonObjectSync<PluginConfigFile>(pro.pluginConfig);
  const proEnabled = proInstalled && (proConf.plugins?.[PLUGIN_NAME]?.enabled ?? true);
  const proHealth = existsSync(pro.health) ? readJsonObjectSync(pro.health) : null;
  const recoverable =
    existsSync(pro.backups) && existsSync(pro.appAsar) && hasLegacyPreloadMarkerFromFile(pro.appAsar);

  const proPayload = {
    installed: proInstalled,
    enabled: Boolean(proEnabled),
    pluginDirectory: pro.pluginDir,
    integrationMode: readJsonObjectSync<DesktopSettingsFile>(pro.instanceSettings).mode ?? 'legacy',
    inlineIntegration: proHealth,
    debugLaunch: getDebugLaunchStatus({
      home: options.home,
      env: options.env,
      platform: options.platform,
      appPath: options.appPath,
    }),
    toolbarAdapterRecoverable: recoverable,
  };

  const vInstalled = existsSync(join(vertex.pluginDir, 'plugin.json'));
  const vConf = readJsonObjectSync<PluginConfigFile>(vertex.pluginConfig);
  const vEnabled = vInstalled && (vConf.plugins?.[PLUGIN_NAME]?.enabled ?? true);
  const vHealth = existsSync(vertex.health) ? readJsonObjectSync(vertex.health) : null;
  const vPayload = {
    installed: vInstalled,
    enabled: Boolean(vEnabled),
    pluginDirectory: vertex.pluginDir,
    integrationMode:
      readJsonObjectSync<DesktopSettingsFile>(vertex.instanceSettings).mode ??
      (vInstalled ? 'runtime' : 'legacy'),
    inlineIntegration: vHealth,
  };

  const payload = { ...(instance === 'vertex' ? vPayload : proPayload), vertex: vPayload };
  console.log(JSON.stringify(payload, null, 2));
  return payload;
}
