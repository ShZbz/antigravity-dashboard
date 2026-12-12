import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  DEBUG_ADDR_FLAG,
  DEBUG_PORT_FLAG,
  injectFlagsIntoDesktopExec,
  stripFlagsFromDesktopExec,
} from './args.ts';

export const MAC_DASHBOARD_LAUNCHER_NAME = 'Antigravity (Dashboard).command';

export interface DesktopBackupRecord {
  path: string;
  existed: boolean;
  content: string | null;
}

export interface PosixDebugStateInput {
  createdFiles: string[];
  desktopBackup?: DesktopBackupRecord | null;
}

export interface PosixApplyResult {
  patchedTargets: string[];
  createdTargets: string[];
  removedTargets: string[];
  launcherPath: string | null;
  nextState: {
    patchedShortcuts: string[];
    createdFiles: string[];
    desktopBackup: DesktopBackupRecord | null;
  };
}

export function applyLinuxDebugLaunch(params: {
  enabled: boolean;
  home: string;
  env: NodeJS.ProcessEnv;
  exe: string | null;
  state: PosixDebugStateInput;
}): PosixApplyResult {
  const { enabled, home, env, exe, state } = params;
  const dataHome = env.XDG_DATA_HOME || join(home, '.local', 'share');
  const appsDir = join(dataHome, 'applications');
  const userDesktop = join(appsDir, 'antigravity.desktop');
  const systemCandidates = [
    '/usr/share/applications/antigravity.desktop',
    '/usr/local/share/applications/antigravity.desktop',
  ];
  const patchedTargets: string[] = [];
  const createdTargets: string[] = [];
  const removedTargets: string[] = [];
  let launcherPath: string | null = null;

  if (enabled) {
    let sourceContent: string | null = null;
    let backup = state.desktopBackup ?? null;
    if (existsSync(userDesktop)) {
      sourceContent = readFileSync(userDesktop, 'utf8');
      if (!backup) backup = { path: userDesktop, existed: true, content: sourceContent };
    } else {
      const sysFile = systemCandidates.find((p) => existsSync(p));
      if (sysFile) sourceContent = readFileSync(sysFile, 'utf8');
      if (!backup) backup = { path: userDesktop, existed: false, content: null };
    }
    if (!sourceContent && exe) {
      sourceContent = [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Antigravity',
        `Exec="${exe}" %U`,
        'Terminal=false',
        'Categories=Development;',
        '',
      ].join('\n');
    }
    if (sourceContent) {
      const updated = sourceContent.split(/\r?\n/).map(injectFlagsIntoDesktopExec).join('\n');
      mkdirSync(appsDir, { recursive: true });
      writeFileSync(userDesktop, updated, 'utf8');
      launcherPath = userDesktop;
      if (backup.existed) patchedTargets.push(userDesktop);
      else createdTargets.push(userDesktop);
    }
    return {
      patchedTargets,
      createdTargets,
      removedTargets,
      launcherPath,
      nextState: {
        patchedShortcuts: patchedTargets,
        createdFiles: createdTargets,
        desktopBackup: backup,
      },
    };
  }

  const backup = state.desktopBackup;
  if (backup && backup.path === userDesktop) {
    if (backup.existed && backup.content !== null) {
      writeFileSync(userDesktop, backup.content, 'utf8');
      patchedTargets.push(userDesktop);
    } else if (!backup.existed && existsSync(userDesktop)) {
      rmSync(userDesktop, { force: true });
      removedTargets.push(userDesktop);
    }
  } else if (existsSync(userDesktop)) {
    const stripped = readFileSync(userDesktop, 'utf8')
      .split(/\r?\n/)
      .map(stripFlagsFromDesktopExec)
      .join('\n');
    writeFileSync(userDesktop, stripped, 'utf8');
    patchedTargets.push(userDesktop);
  }
  return {
    patchedTargets,
    createdTargets,
    removedTargets,
    launcherPath,
    nextState: {
      patchedShortcuts: [],
      createdFiles: [],
      desktopBackup: null,
    },
  };
}

export function applyDarwinDebugLaunch(params: {
  enabled: boolean;
  home: string;
  exe: string | null;
  state: PosixDebugStateInput;
}): PosixApplyResult {
  const { enabled, home, exe, state } = params;
  const cmdPath = join(home, 'Desktop', MAC_DASHBOARD_LAUNCHER_NAME);
  const createdTargets: string[] = [];
  const removedTargets: string[] = [];
  let launcherPath: string | null = null;

  if (enabled) {
    const appTarget = exe || '/Applications/Antigravity.app';
    mkdirSync(dirname(cmdPath), { recursive: true });
    const script = [
      '#!/bin/sh',
      `exec open -na ${JSON.stringify(appTarget)} --args ${DEBUG_PORT_FLAG} ${DEBUG_ADDR_FLAG} "$@"`,
      '',
    ].join('\n');
    writeFileSync(cmdPath, script, 'utf8');
    try {
      chmodSync(cmdPath, 0o755);
    } catch {
      // Best-effort chmod.
    }
    createdTargets.push(cmdPath);
    launcherPath = cmdPath;
    return {
      patchedTargets: [],
      createdTargets,
      removedTargets,
      launcherPath,
      nextState: {
        patchedShortcuts: [],
        createdFiles: [cmdPath],
        desktopBackup: null,
      },
    };
  }

  for (const created of [...new Set([...state.createdFiles, cmdPath])]) {
    if (existsSync(created)) {
      rmSync(created, { force: true });
      removedTargets.push(created);
    }
  }
  return {
    patchedTargets: [],
    createdTargets,
    removedTargets,
    launcherPath,
    nextState: {
      patchedShortcuts: [],
      createdFiles: [],
      desktopBackup: null,
    },
  };
}
