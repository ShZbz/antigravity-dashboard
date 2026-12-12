import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { appAsarCandidates, platformPaths, type PlatformPathOptions } from '../../platform/paths.ts';
import { readAsarEntryFromFile } from '../asar-recovery.ts';
import { readJsonObjectSync, writeJsonObjectSync } from '../fs-helpers.ts';
import {
  appendDebugFlags,
  DEBUG_ADDR_FLAG,
  DEBUG_LAUNCH_FLAGS,
  DEBUG_PORT_FLAG,
  hasDebugFlags,
  stripDebugFlags,
  tokenizeArgs,
} from './args.ts';
import {
  applyDarwinDebugLaunch,
  applyLinuxDebugLaunch,
  type DesktopBackupRecord,
  MAC_DASHBOARD_LAUNCHER_NAME,
} from './posix-launchers.ts';
import {
  applyWindowsShortcutsAsync,
  applyWindowsShortcutsSync,
  type AsyncWindowsShortcutDriver,
  type ShortcutEntry,
  type ShortcutUpdate,
  type WindowsShortcutDriver,
} from './windows-shortcuts.ts';

export {
  appendDebugFlags,
  DEBUG_ADDR_FLAG,
  DEBUG_LAUNCH_FLAGS,
  DEBUG_PORT_FLAG,
  hasDebugFlags,
  stripDebugFlags,
  tokenizeArgs,
  type AsyncWindowsShortcutDriver,
  type ShortcutEntry,
  type ShortcutUpdate,
  type WindowsShortcutDriver,
};

export interface DebugLaunchState {
  schema: 1;
  enabled: boolean;
  patchedShortcuts: string[];
  createdFiles: string[];
  desktopBackup?: DesktopBackupRecord | null;
}

export interface DebugLaunchOutcome {
  enabled: boolean;
  configured: boolean;
  platform: string;
  patchedTargets: string[];
  createdTargets: string[];
  removedTargets: string[];
  launcherPath: string | null;
  exeFound: boolean;
  message: string;
}

export interface DebugLaunchStatus {
  enabled: boolean;
  configured: boolean;
  platform: string;
  launcherPath: string | null;
  exeFound: boolean;
}

export interface DebugLaunchOptions extends PlatformPathOptions {
  appPath?: string;
  windowsDriver?: WindowsShortcutDriver;
  bypassCache?: boolean;
}

const CACHE_TTL_MS = 5000;
const MAX_CACHE_ENTRIES = 64;
const executableCache = new Map<string, { value: string | null; at: number }>();
const statusCache = new Map<string, { value: DebugLaunchStatus; at: number }>();

function cacheKeyFor(options: DebugLaunchOptions): string {
  const platform = options.platform ?? process.platform;
  const home = options.home ?? homedir();
  const env = options.env ?? process.env;
  return JSON.stringify([
    platform,
    home,
    options.appPath ? resolve(options.appPath) : '',
    env.APPDATA ?? '',
    env.LOCALAPPDATA ?? '',
    env.XDG_CONFIG_HOME ?? '',
    env.XDG_DATA_HOME ?? '',
    env.AG_PULSE_APP_ASAR ?? '',
    platform === 'linux' ? (env.PATH ?? '') : '',
  ]);
}

/**
 * Invalidates cached executable discovery and debug-launch status snapshots.
 */
export function invalidateDebugLaunchCache(): void {
  executableCache.clear();
  statusCache.clear();
}

function debugStateFile(options: PlatformPathOptions): string {
  return join(dirname(platformPaths(options).settings), 'debug-launch-state.json');
}

function readDebugState(file: string): DebugLaunchState {
  const raw = readJsonObjectSync<Partial<DebugLaunchState>>(file);
  return {
    schema: 1,
    enabled: raw.enabled === true,
    patchedShortcuts: Array.isArray(raw.patchedShortcuts)
      ? raw.patchedShortcuts.filter((v): v is string => typeof v === 'string')
      : [],
    createdFiles: Array.isArray(raw.createdFiles)
      ? raw.createdFiles.filter((v): v is string => typeof v === 'string')
      : [],
    desktopBackup: raw.desktopBackup && typeof raw.desktopBackup === 'object' ? raw.desktopBackup : null,
  };
}

function writeDebugState(file: string, state: DebugLaunchState): void {
  writeJsonObjectSync(file, state);
}

/**
 * Reads the host application's `package.json` version directly from `app.asar` header/entry.
 */
export function resolveHostAppVersion(appAsarPath: string): string | null {
  const pkgBuf = readAsarEntryFromFile(appAsarPath, ['package.json'], 1048576);
  if (!pkgBuf) return null;
  try {
    const pkg = JSON.parse(pkgBuf.toString('utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : null;
  } catch {
    return null;
  }
}

function resolveDesktopExecutableUncached(options: DebugLaunchOptions): string | null {
  const platform = options.platform ?? process.platform;
  const home = options.home ?? homedir();
  const candidates = options.appPath ? [resolve(options.appPath)] : appAsarCandidates(options);
  for (const asarPath of candidates) {
    if (!existsSync(asarPath)) continue;
    if (platform === 'win32') {
      const exe = join(dirname(dirname(asarPath)), 'Antigravity.exe');
      if (existsSync(exe)) return exe;
    } else if (platform === 'darwin') {
      const appBundle = dirname(dirname(dirname(asarPath)));
      if (appBundle.endsWith('.app') && existsSync(appBundle)) return appBundle;
    } else {
      const rootDir = dirname(dirname(asarPath));
      for (const name of ['antigravity', 'Antigravity']) {
        const bin = join(rootDir, name);
        if (existsSync(bin)) return bin;
      }
    }
  }
  if (platform === 'darwin') {
    for (const appBundle of ['/Applications/Antigravity.app', join(home, 'Applications', 'Antigravity.app')]) {
      if (existsSync(appBundle)) return appBundle;
    }
  }
  if (platform === 'linux') {
    for (const bin of ['/usr/bin/antigravity', '/opt/Antigravity/antigravity', '/opt/antigravity/antigravity']) {
      if (existsSync(bin)) return bin;
    }
  }
  return null;
}

export function resolveDesktopExecutable(options: DebugLaunchOptions = {}): string | null {
  const key = cacheKeyFor(options);
  const now = Date.now();
  if (!options.bypassCache) {
    const cached = executableCache.get(key);
    if (cached && now - cached.at < CACHE_TTL_MS) return cached.value;
  }
  const value = resolveDesktopExecutableUncached(options);
  if (executableCache.size >= MAX_CACHE_ENTRIES) executableCache.clear();
  executableCache.set(key, { value, at: now });
  return value;
}

export function getDebugLaunchStatus(options: DebugLaunchOptions = {}): DebugLaunchStatus {
  const key = cacheKeyFor(options);
  const now = Date.now();
  if (!options.bypassCache) {
    const cached = statusCache.get(key);
    if (cached && now - cached.at < CACHE_TTL_MS) return { ...cached.value };
  }

  const platform = options.platform ?? process.platform;
  const home = options.home ?? homedir();
  const state = readDebugState(debugStateFile(options));
  const exe = resolveDesktopExecutable(options);
  let launcherPath: string | null = null;
  let configured = state.enabled;

  if (platform === 'darwin') {
    const cmdPath = join(home, 'Desktop', MAC_DASHBOARD_LAUNCHER_NAME);
    if (existsSync(cmdPath)) {
      launcherPath = cmdPath;
      configured = true;
    }
  } else if (platform === 'linux') {
    const dataHome = (options.env ?? process.env).XDG_DATA_HOME || join(home, '.local', 'share');
    const desktopFile = join(dataHome, 'applications', 'antigravity.desktop');
    if (existsSync(desktopFile)) {
      launcherPath = desktopFile;
      try {
        configured = readFileSync(desktopFile, 'utf8').includes('--remote-debugging-port');
      } catch {
        // Keep state fallback.
      }
    }
  } else if (state.createdFiles.length > 0) {
    const first = state.createdFiles.find((p) => existsSync(p));
    launcherPath = first ?? null;
  }

  const value: DebugLaunchStatus = {
    enabled: state.enabled,
    configured,
    platform,
    launcherPath,
    exeFound: Boolean(exe),
  };
  if (statusCache.size >= MAX_CACHE_ENTRIES) statusCache.clear();
  statusCache.set(key, { value, at: now });
  return { ...value };
}

function buildDebugLaunchOutcome(params: {
  enabled: boolean;
  platform: string;
  patchedTargets: string[];
  createdTargets: string[];
  removedTargets: string[];
  launcherPath: string | null;
  exe: string | null;
}): DebugLaunchOutcome {
  const { enabled, platform, patchedTargets, createdTargets, removedTargets, launcherPath, exe } = params;
  const configured =
    enabled && (patchedTargets.length > 0 || createdTargets.length > 0 || existsSync(launcherPath ?? ''));
  return {
    enabled,
    configured,
    platform,
    patchedTargets,
    createdTargets,
    removedTargets,
    launcherPath,
    exeFound: Boolean(exe),
    message: enabled
      ? configured
        ? 'Debug launch flags configured; fully quit and reopen Antigravity to take effect.'
        : 'Debug launch preference saved, but no Antigravity executable or shortcut was found.'
      : 'Debug launch flags removed from managed shortcuts.',
  };
}

function persistWindowsState(
  statePath: string,
  enabled: boolean,
  prev: DebugLaunchState,
  res: { patchedTargets: string[]; createdTargets: string[] },
): void {
  if (enabled) {
    writeDebugState(statePath, {
      schema: 1,
      enabled: true,
      patchedShortcuts: [...new Set([...prev.patchedShortcuts, ...res.patchedTargets])],
      createdFiles: [...new Set([...prev.createdFiles, ...res.createdTargets])],
      desktopBackup: prev.desktopBackup ?? null,
    });
  } else {
    writeDebugState(statePath, {
      schema: 1,
      enabled: false,
      patchedShortcuts: [],
      createdFiles: [],
      desktopBackup: null,
    });
  }
}

/**
 * Applies or reverts Method 1 (OS shortcut / desktop entry / macOS launcher script)
 * to launch Antigravity with `--remote-debugging-port=0 --remote-debugging-address=127.0.0.1`.
 */
export function applyDebugLaunch(enabled: boolean, options: DebugLaunchOptions = {}): DebugLaunchOutcome {
  try {
    const platform = options.platform ?? process.platform;
    const home = options.home ?? homedir();
    const env = options.env ?? process.env;
    const statePath = debugStateFile(options);
    const state = readDebugState(statePath);
    const exe = resolveDesktopExecutable({ ...options, bypassCache: true });

    if (platform === 'win32') {
      const res = applyWindowsShortcutsSync({ enabled, options, state, exe });
      persistWindowsState(statePath, enabled, state, res);
      return buildDebugLaunchOutcome({ enabled, platform, ...res, exe });
    }
    if (platform === 'linux') {
      const res = applyLinuxDebugLaunch({ enabled, home, env, exe, state });
      writeDebugState(statePath, { schema: 1, enabled, ...res.nextState });
      return buildDebugLaunchOutcome({ enabled, platform, ...res, exe });
    }
    if (platform === 'darwin') {
      const res = applyDarwinDebugLaunch({ enabled, home, exe, state });
      writeDebugState(statePath, { schema: 1, enabled, ...res.nextState });
      return buildDebugLaunchOutcome({ enabled, platform, ...res, exe });
    }

    return buildDebugLaunchOutcome({
      enabled,
      platform,
      patchedTargets: [],
      createdTargets: [],
      removedTargets: [],
      launcherPath: null,
      exe,
    });
  } finally {
    invalidateDebugLaunchCache();
  }
}

/**
 * Non-blocking async variant of `applyDebugLaunch` for HTTP/sidecar handlers.
 * On Windows, runs shortcut discovery and PowerShell COM reads/writes asynchronously
 * so the Node event loop stays responsive.
 */
export async function applyDebugLaunchAsync(
  enabled: boolean,
  options: DebugLaunchOptions = {},
): Promise<DebugLaunchOutcome> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') {
    return applyDebugLaunch(enabled, options);
  }
  try {
    const statePath = debugStateFile(options);
    const state = readDebugState(statePath);
    const exe = resolveDesktopExecutable({ ...options, bypassCache: true });
    const res = await applyWindowsShortcutsAsync({ enabled, options, state, exe });
    persistWindowsState(statePath, enabled, state, res);
    return buildDebugLaunchOutcome({ enabled, platform, ...res, exe });
  } finally {
    invalidateDebugLaunchCache();
  }
}

/**
 * Launches the desktop Antigravity app with loopback CDP debugging switches enabled.
 */
export function launchDesktopWithDebug(options: DebugLaunchOptions = {}): ChildProcess {
  const platform = options.platform ?? process.platform;
  const exe = resolveDesktopExecutable(options);
  if (!exe) {
    throw new Error('Antigravity desktop application executable was not found.');
  }
  const env = { ...process.env, ...options.env };
  delete env.ELECTRON_RUN_AS_NODE;

  if (platform === 'darwin') {
    const child = spawn('open', ['-na', exe, '--args', ...DEBUG_LAUNCH_FLAGS], {
      env,
      stdio: 'ignore',
      detached: true,
    });
    child.unref();
    return child;
  }

  const child = spawn(exe, [...DEBUG_LAUNCH_FLAGS], {
    env,
    stdio: 'ignore',
    detached: platform !== 'win32',
    windowsHide: platform === 'win32',
  });
  child.unref();
  return child;
}
