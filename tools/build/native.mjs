import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ROOT } from './targets.mjs';

export const NATIVE_TARGET_MATRIX = [
  {
    triple: 'x86_64-pc-windows-gnu',
    platform: 'win32',
    arch: 'x64',
    libName: 'pulse_accel.dll',
    binName: 'ag-pulse-statusline.exe',
  },
  {
    triple: 'x86_64-pc-windows-msvc',
    platform: 'win32',
    arch: 'x64',
    libName: 'pulse_accel.dll',
    binName: 'ag-pulse-statusline.exe',
  },
  {
    triple: 'aarch64-pc-windows-msvc',
    platform: 'win32',
    arch: 'arm64',
    libName: 'pulse_accel.dll',
    binName: 'ag-pulse-statusline.exe',
  },
  {
    triple: 'x86_64-apple-darwin',
    platform: 'darwin',
    arch: 'x64',
    libName: 'libpulse_accel.dylib',
    binName: 'ag-pulse-statusline',
  },
  {
    triple: 'aarch64-apple-darwin',
    platform: 'darwin',
    arch: 'arm64',
    libName: 'libpulse_accel.dylib',
    binName: 'ag-pulse-statusline',
  },
  {
    triple: 'x86_64-unknown-linux-gnu',
    platform: 'linux',
    arch: 'x64',
    libName: 'libpulse_accel.so',
    binName: 'ag-pulse-statusline',
  },
  {
    triple: 'aarch64-unknown-linux-gnu',
    platform: 'linux',
    arch: 'arm64',
    libName: 'libpulse_accel.so',
    binName: 'ag-pulse-statusline',
  },
];

export function resolveNativeTargetSpec({
  targetTriple = null,
  platform = process.platform,
  arch = process.arch,
} = {}) {
  const normalizedTriple = typeof targetTriple === 'string' && targetTriple.trim() ? targetTriple.trim() : null;
  let entry;
  if (normalizedTriple) {
    entry = NATIVE_TARGET_MATRIX.find((item) => item.triple === normalizedTriple);
    if (!entry) {
      throw new Error(`Unsupported Rust target triple: ${normalizedTriple}`);
    }
  } else {
    entry = NATIVE_TARGET_MATRIX.find((item) => item.platform === platform && item.arch === arch) ?? {
      triple: null,
      platform,
      arch,
      libName:
        platform === 'win32'
          ? 'pulse_accel.dll'
          : platform === 'darwin'
            ? 'libpulse_accel.dylib'
            : 'libpulse_accel.so',
      binName: platform === 'win32' ? 'ag-pulse-statusline.exe' : 'ag-pulse-statusline',
    };
  }
  const tag = `${entry.platform}-${entry.arch}`;
  const exeSuffix = entry.platform === 'win32' ? '.exe' : '';
  return {
    triple: normalizedTriple,
    platform: entry.platform,
    arch: entry.arch,
    tag,
    libName: entry.libName,
    binName: entry.binName,
    untaggedNodeName: 'pulse-accel.node',
    taggedNodeName: `pulse-accel.${tag}.node`,
    cliBinName: entry.binName,
    taggedCliBinName: `ag-pulse-statusline.${tag}${exeSuffix}`,
    isHostMatch: entry.platform === platform && entry.arch === arch,
  };
}

export function resolveCargoTargetDir() {
  const envDir = process.env.CARGO_TARGET_DIR?.trim();
  if (envDir) return envDir;
  return join(ROOT, 'native', 'pulse-accel', 'target');
}

export function buildNativeAccel({ nativeTag = false, targetTriple = null, strict = false } = {}) {
  if (process.env.PULSE_SKIP_NATIVE_BUILD === '1') return;
  const manifestPath = resolve(ROOT, 'native', 'pulse-accel', 'Cargo.toml');
  if (!existsSync(manifestPath)) return;
  const targetDir = resolveCargoTargetDir();
  const spec = resolveNativeTargetSpec({ targetTriple });
  const cargoCwd = resolve(ROOT, 'native', 'pulse-accel');
  const cargoEnv = { ...process.env, CARGO_TARGET_DIR: targetDir };
  const accelArgs = ['build', '--release', '-p', 'pulse-accel', '--manifest-path', manifestPath];
  const cliArgs = [
    'build',
    '--profile',
    'release-cli',
    '-p',
    'pulse-statusline',
    '--manifest-path',
    manifestPath,
  ];
  if (spec.triple) {
    accelArgs.push('--target', spec.triple);
    cliArgs.push('--target', spec.triple);
  }
  try {
    execFileSync('cargo', accelArgs, {
      cwd: cargoCwd,
      env: cargoEnv,
      stdio: 'inherit',
    });
    const releaseDir = spec.triple ? join(targetDir, spec.triple, 'release') : join(targetDir, 'release');
    const builtLib = join(releaseDir, spec.libName);
    if (existsSync(builtLib)) {
      if (spec.isHostMatch) {
        const destNode = resolve(ROOT, 'sidecars', 'panel', spec.untaggedNodeName);
        copyFileSync(builtLib, destNode);
        console.log(`Built native accelerator -> sidecars/panel/${spec.untaggedNodeName}`);
      }
      if (nativeTag) {
        const destTaggedNode = resolve(ROOT, 'sidecars', 'panel', spec.taggedNodeName);
        copyFileSync(builtLib, destTaggedNode);
        console.log(`Built tagged native accelerator -> sidecars/panel/${spec.taggedNodeName}`);
      }
    }
    execFileSync('cargo', cliArgs, {
      cwd: cargoCwd,
      env: cargoEnv,
      stdio: 'inherit',
    });
    const releaseCliDir = spec.triple
      ? join(targetDir, spec.triple, 'release-cli')
      : join(targetDir, 'release-cli');
    const builtBin = join(releaseCliDir, spec.binName);
    if (existsSync(builtBin)) {
      const cliBinDir = resolve(ROOT, 'cli', 'bin');
      mkdirSync(cliBinDir, { recursive: true });
      if (spec.isHostMatch) {
        const destBin = join(cliBinDir, spec.cliBinName);
        copyFileSync(builtBin, destBin);
        if (spec.platform !== 'win32' && process.platform !== 'win32') chmodSync(destBin, 0o755);
        console.log(`Built native CLI -> cli/bin/${spec.cliBinName}`);
      }
      if (nativeTag) {
        const destTaggedBin = join(cliBinDir, spec.taggedCliBinName);
        copyFileSync(builtBin, destTaggedBin);
        if (spec.platform !== 'win32' && process.platform !== 'win32') chmodSync(destTaggedBin, 0o755);
        console.log(`Built tagged native CLI -> cli/bin/${spec.taggedCliBinName}`);
      }
    }
  } catch (error) {
    if (strict) throw error;
    const msg = error instanceof Error ? error.message : String(error);
    console.warn(`Warning: native pulse-accel build skipped or failed (${msg}); using JS fallback.`);
  }
}
