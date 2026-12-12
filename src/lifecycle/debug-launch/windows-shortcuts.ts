import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import type { PlatformPathOptions } from '../../platform/paths.ts';
import { appendDebugFlags, DEBUG_ADDR_FLAG, DEBUG_PORT_FLAG, stripDebugFlags } from './args.ts';

export const WIN_DASHBOARD_SHORTCUT_NAME = 'Antigravity (Dashboard).lnk';

export interface ShortcutEntry {
  path: string;
  targetPath: string;
  arguments: string;
}

export interface ShortcutUpdate {
  path: string;
  targetPath?: string;
  arguments: string;
}

export interface WindowsShortcutDriver {
  readShortcuts(paths: string[]): ShortcutEntry[];
  writeShortcuts(updates: ShortcutUpdate[]): void;
}

export interface AsyncWindowsShortcutDriver {
  readShortcuts(paths: string[]): Promise<ShortcutEntry[]>;
  writeShortcuts(updates: ShortcutUpdate[]): Promise<void>;
}

export interface WindowsShortcutStateSlice {
  patchedShortcuts: string[];
  createdFiles: string[];
}

export interface WindowsShortcutPlan {
  updates: ShortcutUpdate[];
  patchedTargets: string[];
  createdTargets: string[];
  launcherPath: string | null;
  needsDesktopDir: boolean;
}

export interface WindowsApplyResult {
  patchedTargets: string[];
  createdTargets: string[];
  removedTargets: string[];
  launcherPath: string | null;
}

const READ_SHORTCUTS_PS = [
  '[Console]::InputEncoding = [System.Text.Encoding]::UTF8',
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  '$paths = [Console]::In.ReadToEnd() | ConvertFrom-Json',
  '$sh = New-Object -ComObject WScript.Shell',
  '$out = @()',
  'foreach ($p in $paths) {',
  '  if (Test-Path -LiteralPath $p) {',
  '    try {',
  '      $sc = $sh.CreateShortcut($p)',
  '      $out += [PSCustomObject]@{ path = $p; targetPath = [string]$sc.TargetPath; arguments = [string]$sc.Arguments }',
  '    } catch {}',
  '  }',
  '}',
  '$out | ConvertTo-Json -Compress',
].join('\n');

const WRITE_SHORTCUTS_PS = [
  '[Console]::InputEncoding = [System.Text.Encoding]::UTF8',
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  '$items = [Console]::In.ReadToEnd() | ConvertFrom-Json',
  '$sh = New-Object -ComObject WScript.Shell',
  'foreach ($item in $items) {',
  '  $sc = $sh.CreateShortcut($item.path)',
  '  if ($item.targetPath) { $sc.TargetPath = [string]$item.targetPath }',
  '  $sc.Arguments = [string]$item.arguments',
  '  $sc.Save()',
  '}',
].join('\n');

const PS_BASE_ARGS = ['-NoProfile', '-NonInteractive', '-Command'] as const;
const PS_TIMEOUT_MS = 15000;

function parseReadShortcutsOutput(stdout: string): ShortcutEntry[] {
  const raw = stdout.trim();
  if (!raw) return [];
  const parsed = JSON.parse(raw) as ShortcutEntry | ShortcutEntry[];
  return Array.isArray(parsed) ? parsed : [parsed];
}

function windowsSearchRoots(options: PlatformPathOptions): {
  desktopDir: string;
  roots: Array<{ dir: string; maxDepth: number }>;
} {
  const home = options.home ?? homedir();
  const env = options.env ?? process.env;
  const appData = env.APPDATA || join(home, 'AppData', 'Roaming');
  const desktopDir = join(home, 'Desktop');
  return {
    desktopDir,
    roots: [
      { dir: desktopDir, maxDepth: 2 },
      { dir: join(home, 'OneDrive', 'Desktop'), maxDepth: 2 },
      { dir: join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'), maxDepth: 3 },
    ],
  };
}

function collectLnkFilesSync(dir: string, maxDepth: number, out: Set<string>, depth = 0): void {
  if (depth > maxDepth || !existsSync(dir)) return;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        collectLnkFilesSync(full, maxDepth, out, depth + 1);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.lnk')) {
        out.add(full);
      }
    }
  } catch {
    // Ignore inaccessible folders.
  }
}

async function collectLnkFilesAsync(dir: string, maxDepth: number, out: Set<string>, depth = 0): Promise<void> {
  if (depth > maxDepth) return;
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await collectLnkFilesAsync(full, maxDepth, out, depth + 1);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.lnk')) {
        out.add(full);
      }
    }
  } catch {
    // Ignore missing or inaccessible folders.
  }
}

export function findWindowsShortcutCandidates(options: PlatformPathOptions): {
  desktopDir: string;
  shortcuts: string[];
} {
  const { desktopDir, roots } = windowsSearchRoots(options);
  const found = new Set<string>();
  for (const { dir, maxDepth } of roots) {
    collectLnkFilesSync(dir, maxDepth, found);
  }
  return { desktopDir, shortcuts: [...found].sort() };
}

export async function findWindowsShortcutCandidatesAsync(options: PlatformPathOptions): Promise<{
  desktopDir: string;
  shortcuts: string[];
}> {
  const { desktopDir, roots } = windowsSearchRoots(options);
  const found = new Set<string>();
  await Promise.all(roots.map(({ dir, maxDepth }) => collectLnkFilesAsync(dir, maxDepth, found)));
  return { desktopDir, shortcuts: [...found].sort() };
}

function runPowerShellSync(script: string, payload: unknown): string {
  return execFileSync('powershell.exe', [...PS_BASE_ARGS, script], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    windowsHide: true,
    timeout: PS_TIMEOUT_MS,
  });
}

function runPowerShellAsync(script: string, payload: unknown): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = execFile(
      'powershell.exe',
      [...PS_BASE_ARGS, script],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: PS_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
      },
      (error, stdout) => {
        if (error) {
          rejectPromise(error);
          return;
        }
        resolvePromise(typeof stdout === 'string' ? stdout : stdout.toString('utf8'));
      },
    );
    if (child.stdin) {
      child.stdin.on('error', () => {
        // Ignore EPIPE if PowerShell exits before consuming stdin.
      });
      child.stdin.end(JSON.stringify(payload));
    }
  });
}

export function defaultWindowsDriver(): WindowsShortcutDriver {
  return {
    readShortcuts(paths) {
      return paths.length === 0 ? [] : parseReadShortcutsOutput(runPowerShellSync(READ_SHORTCUTS_PS, paths));
    },
    writeShortcuts(updates) {
      if (updates.length > 0) runPowerShellSync(WRITE_SHORTCUTS_PS, updates);
    },
  };
}

export function defaultWindowsDriverAsync(): AsyncWindowsShortcutDriver {
  return {
    async readShortcuts(paths) {
      return paths.length === 0 ? [] : parseReadShortcutsOutput(await runPowerShellAsync(READ_SHORTCUTS_PS, paths));
    },
    async writeShortcuts(updates) {
      if (updates.length > 0) await runPowerShellAsync(WRITE_SHORTCUTS_PS, updates);
    },
  };
}

function isDirectAntigravityShortcut(entry: ShortcutEntry): boolean {
  const fileLower = basename(entry.path).toLowerCase();
  if (fileLower.includes('uninstall') || fileLower.includes('卸载')) return false;
  return basename(entry.targetPath || '').toLowerCase() === 'antigravity.exe';
}

export function planWindowsShortcutUpdates(
  enabled: boolean,
  entries: ShortcutEntry[],
  state: WindowsShortcutStateSlice,
  desktopDir: string,
  exe: string | null,
): WindowsShortcutPlan {
  const updates: ShortcutUpdate[] = [];
  const patchedTargets: string[] = [];
  const createdTargets: string[] = [];
  let launcherPath: string | null = null;
  let needsDesktopDir = false;

  if (enabled) {
    const matching = entries.filter(isDirectAntigravityShortcut);
    for (const entry of matching) {
      const { next, changed } = appendDebugFlags(entry.arguments || '');
      if (changed) updates.push({ path: entry.path, arguments: next });
      patchedTargets.push(entry.path);
    }
    if (matching.length === 0 && exe) {
      needsDesktopDir = true;
      const created = join(desktopDir, WIN_DASHBOARD_SHORTCUT_NAME);
      updates.push({
        path: created,
        targetPath: exe,
        arguments: `${DEBUG_PORT_FLAG} ${DEBUG_ADDR_FLAG}`,
      });
      createdTargets.push(created);
      launcherPath = created;
    }
  } else {
    for (const entry of entries) {
      if (state.createdFiles.includes(entry.path)) continue;
      if (!isDirectAntigravityShortcut(entry)) continue;
      const { next, changed } = stripDebugFlags(entry.arguments || '');
      if (changed) {
        updates.push({ path: entry.path, arguments: next });
        patchedTargets.push(entry.path);
      }
    }
  }

  return { updates, patchedTargets, createdTargets, launcherPath, needsDesktopDir };
}

export function applyWindowsShortcutsSync(params: {
  enabled: boolean;
  options: PlatformPathOptions & { windowsDriver?: WindowsShortcutDriver };
  state: WindowsShortcutStateSlice;
  exe: string | null;
}): WindowsApplyResult {
  const { enabled, options, state, exe } = params;
  const driver = options.windowsDriver ?? defaultWindowsDriver();
  const { desktopDir, shortcuts } = findWindowsShortcutCandidates(options);
  const allPaths = [...new Set([...shortcuts, ...state.patchedShortcuts, ...state.createdFiles])];
  const plan = planWindowsShortcutUpdates(enabled, driver.readShortcuts(allPaths), state, desktopDir, exe);
  const removedTargets: string[] = [];

  if (enabled) {
    if (plan.needsDesktopDir) mkdirSync(desktopDir, { recursive: true });
    driver.writeShortcuts(plan.updates);
  } else {
    driver.writeShortcuts(plan.updates);
    for (const created of state.createdFiles) {
      if (existsSync(created)) {
        rmSync(created, { force: true });
        removedTargets.push(created);
      }
    }
  }

  return {
    patchedTargets: plan.patchedTargets,
    createdTargets: plan.createdTargets,
    removedTargets,
    launcherPath: plan.launcherPath,
  };
}

export async function applyWindowsShortcutsAsync(params: {
  enabled: boolean;
  options: PlatformPathOptions & { windowsDriver?: WindowsShortcutDriver };
  state: WindowsShortcutStateSlice;
  exe: string | null;
}): Promise<WindowsApplyResult> {
  const { enabled, options, state, exe } = params;
  const { desktopDir, shortcuts } = await findWindowsShortcutCandidatesAsync(options);
  const allPaths = [...new Set([...shortcuts, ...state.patchedShortcuts, ...state.createdFiles])];
  const driver: AsyncWindowsShortcutDriver = options.windowsDriver
    ? {
        readShortcuts: async (paths) => options.windowsDriver!.readShortcuts(paths),
        writeShortcuts: async (updates) => options.windowsDriver!.writeShortcuts(updates),
      }
    : defaultWindowsDriverAsync();

  const plan = planWindowsShortcutUpdates(enabled, await driver.readShortcuts(allPaths), state, desktopDir, exe);
  const removedTargets: string[] = [];

  if (enabled) {
    if (plan.needsDesktopDir) await mkdir(desktopDir, { recursive: true });
    await driver.writeShortcuts(plan.updates);
  } else {
    await driver.writeShortcuts(plan.updates);
    for (const created of state.createdFiles) {
      if (existsSync(created)) {
        await rm(created, { force: true });
        removedTargets.push(created);
      }
    }
  }

  return {
    patchedTargets: plan.patchedTargets,
    createdTargets: plan.createdTargets,
    removedTargets,
    launcherPath: plan.launcherPath,
  };
}
