import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { IDE_EXTENSION_ID } from '../platform/manifest.ts';
import { DEBUG_LAUNCH_FLAGS } from './debug-launch.ts';
import { readJsonObjectSync } from './fs-helpers.ts';

export interface IdeManageOptions {
  action: 'install' | 'launch' | 'uninstall';
  executable: string;
  sourceRoot: string;
  vsix?: string;
  workspace?: string;
  platform?: string;
}

export const IDE_DEBUG_ARGS = DEBUG_LAUNCH_FLAGS;

/**
 * Resolves the standalone Antigravity IDE executable and bundled `resources/app` directory.
 */
export function resolveIdeApplication(executable: string): { executable: string; appDir: string } {
  const resolved = resolve(executable);
  if (!existsSync(resolved) || !statSync(resolved).isFile()) {
    throw new Error('--exe must name the IDE executable, not its directory or .app bundle');
  }
  const candidates = [
    join(dirname(resolved), 'resources', 'app'),
    join(dirname(dirname(resolved)), 'Resources', 'app'),
  ];
  for (const appDir of candidates) {
    try {
      const product = readJsonObjectSync<{ applicationName?: string }>(join(appDir, 'product.json'));
      if (product.applicationName === 'antigravity-ide' && existsSync(join(appDir, 'out', 'cli.js'))) {
        return { executable: resolved, appDir };
      }
    } catch {
      // Try next candidate.
    }
  }
  throw new Error('This installer supports the standalone Antigravity IDE only');
}

/**
 * Installs, launches with loopback debugging, or uninstalls the standalone Antigravity IDE extension.
 */
export function manageIde(options: IdeManageOptions): ChildProcess | void {
  const { executable, appDir } = resolveIdeApplication(options.executable);
  const platform = options.platform ?? process.platform;
  if (options.action === 'launch') {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const args: string[] = [...IDE_DEBUG_ARGS];
    if (options.workspace) args.push(resolve(options.workspace));
    const child = spawn(executable, args, {
      env,
      stdio: 'ignore',
      detached: platform !== 'win32',
      windowsHide: platform === 'win32',
    });
    child.unref();
    return child;
  }

  let cliArgs: string[];
  if (options.action === 'install') {
    let vsixPath = options.vsix;
    if (!vsixPath) {
      const pkg = readJsonObjectSync<{ version: string }>(join(options.sourceRoot, 'ide', 'package.json'));
      vsixPath = join(options.sourceRoot, 'dist', `antigrative-dashboard-ide-${pkg.version}.vsix`);
    }
    const resolvedVsix = resolve(vsixPath);
    if (!existsSync(resolvedVsix)) {
      throw new Error(`VSIX package not found: ${resolvedVsix}`);
    }
    cliArgs = ['--install-extension', resolvedVsix, '--force'];
  } else if (options.action === 'uninstall') {
    cliArgs = ['--uninstall-extension', IDE_EXTENSION_ID];
  } else {
    throw new Error('Unknown IDE action');
  }

  execFileSync(executable, [join(appDir, 'out', 'cli.js'), ...cliArgs], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: 'inherit',
    windowsHide: platform === 'win32',
  });
}
