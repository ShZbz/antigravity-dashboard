import { execFileSync } from 'node:child_process';
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { PLUGIN_NAME } from '../platform/manifest.ts';
import { isPidAlive, withFileLockSync } from '../shared/file-lock.ts';
import { isReparseOrSymlink, readJsonObjectSync, writeJsonObjectSync } from './fs-helpers.ts';

export interface PluginConfigFile {
  plugins?: Record<string, { enabled?: boolean; [key: string]: unknown }>;
  [key: string]: unknown;
}

export function ownPlugin(pluginDir: string, homeDir: string): void {
  const geminiRoot = resolve(join(homeDir, '.gemini'));
  const configRoot = resolve(join(geminiRoot, 'config'));
  const pluginsRoot = resolve(join(configRoot, 'plugins'));
  if (
    isReparseOrSymlink(geminiRoot) ||
    isReparseOrSymlink(configRoot) ||
    isReparseOrSymlink(pluginsRoot) ||
    isReparseOrSymlink(pluginDir) ||
    (existsSync(pluginDir) && realpathSync(dirname(resolve(pluginDir))) !== realpathSync(pluginsRoot))
  ) {
    throw new Error('Plugin destination must be a regular directory inside the customization root.');
  }
  if (existsSync(pluginDir)) {
    const manifest = readJsonObjectSync<{ name?: string }>(join(pluginDir, 'plugin.json'));
    if (manifest.name !== PLUGIN_NAME) {
      throw new Error('Destination is not an Antigrative Dashboard installation; refusing to overwrite it.');
    }
  }
}

export function guardDuplicatePlugins(pluginDir: string, configFile: string): void {
  const parent = dirname(pluginDir);
  if (!existsSync(parent) || !statSync(parent).isDirectory()) return;
  const targetName = pluginDir.split(/[\\/]/).pop();
  const duplicates: string[] = [];

  for (const entry of readdirSync(parent, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    if (!entry.isDirectory() || entry.name === targetName || entry.name.startsWith('.')) continue;
    const child = join(parent, entry.name);
    try {
      const meta = readJsonObjectSync<{ name?: string }>(join(child, 'plugin.json'));
      if (meta.name === PLUGIN_NAME) duplicates.push(child);
    } catch {
      // Ignore unreadable directories.
    }
  }
  if (duplicates.length === 0) return;

  if (existsSync(configFile)) {
    const conf = readJsonObjectSync<PluginConfigFile>(configFile);
    if (conf.plugins && typeof conf.plugins === 'object' && !Array.isArray(conf.plugins)) {
      let changed = false;
      for (const dup of duplicates) {
        const dupName = dup.split(/[\\/]/).pop() || '';
        const item = conf.plugins[dupName];
        if (item && item.enabled !== false) {
          item.enabled = false;
          changed = true;
        }
      }
      if (changed) writeJsonObjectSync(configFile, conf);
    }
  }
  for (const dup of duplicates) {
    console.error(
      `WARNING: Duplicate antigravity-pulse folder found in plugins directory (move backups out of ${parent} to avoid sidecar hijacking): ${dup}`,
    );
  }
}

export function removePluginDir(pluginDir: string, homeDir: string): void {
  const resolved = resolve(pluginDir);
  const geminiRoot = resolve(join(homeDir, '.gemini'));
  const configRoot = resolve(join(geminiRoot, 'config'));
  const expectedParent = resolve(join(configRoot, 'plugins'));
  if (
    isReparseOrSymlink(geminiRoot) ||
    isReparseOrSymlink(configRoot) ||
    isReparseOrSymlink(expectedParent) ||
    isReparseOrSymlink(pluginDir) ||
    dirname(resolved) !== expectedParent ||
    resolved !== resolve(join(expectedParent, PLUGIN_NAME))
  ) {
    throw new Error('Plugin target is outside the expected directory; refusing to delete it.');
  }
  rmSync(resolved, { recursive: true, force: true });
}

function probePosixPythonFlockBusy(pyLockPath: string): boolean {
  const script =
    'import fcntl, os, sys\n' +
    'fd = os.open(sys.argv[1], os.O_RDWR | getattr(os, "O_NOFOLLOW", 0))\n' +
    'try:\n' +
    '  try:\n' +
    '    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)\n' +
    '  except BlockingIOError:\n' +
    '    sys.exit(2)\n' +
    '  fcntl.flock(fd, fcntl.LOCK_UN)\n' +
    'finally:\n' +
    '  os.close(fd)\n';
  for (const pyCmd of ['python3', 'python']) {
    try {
      execFileSync(pyCmd, ['-B', '-c', script, pyLockPath], {
        stdio: 'ignore',
        timeout: 2000,
      });
      return false;
    } catch (error) {
      const err = error as NodeJS.ErrnoException & { status?: number | null };
      if (err?.code === 'ENOENT') continue;
      if (err?.status === 2) return true;
      return false;
    }
  }
  return false;
}

function assertPythonUpdateLockFree(pyLockPath: string): void {
  if (!existsSync(pyLockPath)) return;
  if (isReparseOrSymlink(pyLockPath)) {
    throw new Error('Linked lifecycle lock is unsupported');
  }
  let content = '';
  try {
    // On Windows, Python's update-lock.py holds a mandatory msvcrt byte-range lock
    // on byte 0, so readFileSync throws EBUSY/EPERM/EACCES while active.
    content = readFileSync(pyLockPath, 'utf8');
  } catch {
    throw new Error('Another lifecycle operation is running');
  }
  const trimmed = content.trim();
  if (trimmed.startsWith('{')) {
    try {
      const record = JSON.parse(trimmed) as { pid?: unknown };
      if (typeof record.pid === 'number' && isPidAlive(record.pid)) {
        throw new Error('Another lifecycle operation is running');
      }
    } catch (error) {
      if (error instanceof Error && error.message === 'Another lifecycle operation is running') {
        throw error;
      }
    }
    return;
  }
  // On POSIX, never unlink Python's flock file (unlinking a flocked inode breaks
  // mutual exclusion); probe LOCK_EX|LOCK_NB non-destructively instead.
  if (process.platform !== 'win32' && probePosixPythonFlockBusy(pyLockPath)) {
    throw new Error('Another lifecycle operation is running');
  }
}

export function withLifecycleLock<T>(pluginDir: string, fn: () => T): T {
  const pluginsParent = dirname(pluginDir);
  const pyLockPath = join(pluginsParent, '.antigravity-pulse-update.lock');
  const nodeLockPath = join(pluginsParent, '.antigravity-pulse-node.lock');
  if (isReparseOrSymlink(pyLockPath) || isReparseOrSymlink(nodeLockPath)) {
    throw new Error('Linked lifecycle lock is unsupported');
  }
  const transactionJournal = join(pluginsParent, '.antigravity-pulse-update-transaction', 'journal.json');
  const assertNoInterruptedTx = () => {
    if (existsSync(transactionJournal)) {
      throw new Error(
        'An interrupted update requires recovery. Run the saved recover.py helper before installing or uninstalling.',
      );
    }
  };

  assertPythonUpdateLockFree(pyLockPath);

  return withFileLockSync(
    nodeLockPath,
    () => {
      assertPythonUpdateLockFree(pyLockPath);
      assertNoInterruptedTx();
      return fn();
    },
    { timeoutMs: 25, timeoutMessage: 'Another lifecycle operation is running' },
  );
}
