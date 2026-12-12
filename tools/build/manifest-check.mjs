import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { posix, resolve } from 'node:path';
import { createContext, Script } from 'node:vm';
import { getEsbuild } from './compilers.mjs';
import { ROOT } from './targets.mjs';

async function loadTsManifest() {
  const { build } = await getEsbuild();
  const result = await build({
    entryPoints: [resolve(ROOT, 'src/platform/manifest.ts')],
    bundle: false,
    format: 'cjs',
    platform: 'node',
    target: 'node20',
    write: false,
    logLevel: 'silent',
  });
  const mod = { exports: {} };
  const sandbox = { module: mod, exports: mod.exports };
  createContext(sandbox);
  new Script(result.outputFiles[0].text, { filename: 'src/platform/manifest.ts' }).runInContext(sandbox);
  return mod.exports;
}

function collectRelativeModuleSpecifiers(code, metaImports = null) {
  const specs = new Set();
  if (Array.isArray(metaImports)) {
    for (const specifier of metaImports) {
      if (specifier.startsWith('./') || specifier.startsWith('../')) {
        specs.add(specifier);
      }
    }
  }
  const patterns = [
    /(?:^|[\n;])\s*(?:import|export)\b[^;]*?from\s*['"]([^'"]+)['"]/g,
    /(?:^|[\n;])\s*import\s*['"]([^'"]+)['"]/g,
    /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of code.matchAll(pattern)) {
      const specifier = match[1];
      if (specifier.startsWith('./') || specifier.startsWith('../')) {
        specs.add(specifier);
      }
    }
  }
  return [...specs];
}

async function readOutputText(outPath, compiledMap) {
  if (compiledMap.has(outPath)) return compiledMap.get(outPath);
  const fullPath = resolve(ROOT, outPath);
  if (!existsSync(fullPath)) return null;
  return await readFile(fullPath, 'utf8');
}

async function traceReachableWorkspaceFiles(seeds, compiledMap, compiledImportsMap = new Map()) {
  const visited = new Set();
  const queue = [...seeds];
  while (queue.length > 0) {
    const current = queue.shift();
    if (visited.has(current)) continue;
    const text = await readOutputText(current, compiledMap);
    if (text === null) {
      throw new Error(`Manifest verification: missing target or runtime file "${current}"`);
    }
    visited.add(current);
    const metaImports = compiledImportsMap.get(current) ?? null;
    for (const relSpec of collectRelativeModuleSpecifiers(text, metaImports)) {
      const target = posix.normalize(posix.join(posix.dirname(current), relSpec));
      if (!visited.has(target) && /\.(?:mjs|cjs|js)$/.test(target)) {
        queue.push(target);
      }
    }
  }
  return visited;
}

export async function verifyManifestDependencyGraph(compiled) {
  const compiledMap = new Map(compiled.map((item) => [item.out, item.text]));
  const compiledImportsMap = new Map(compiled.map((item) => [item.out, item.imports ?? null]));
  const manifest = await loadTsManifest();

  // 1. IDE VSIX static dependency graph check
  const ideAllowlist = new Set(manifest.IDE_VSIX_MODULES);
  const ideJsSeeds = manifest.IDE_VSIX_MODULES.filter((file) => /\.(?:mjs|cjs|js)$/.test(file));
  const ideReachable = await traceReachableWorkspaceFiles(ideJsSeeds, compiledMap, compiledImportsMap);
  for (const file of ideReachable) {
    if (!ideAllowlist.has(file)) {
      throw new Error(`Manifest mismatch: "${file}" is imported inside IDE bundle but missing from IDE_VSIX_MODULES`);
    }
  }
  for (const staticFile of manifest.IDE_VSIX_STATIC_FILES) {
    if (!existsSync(resolve(ROOT, staticFile))) {
      throw new Error(`Manifest mismatch: missing IDE_VSIX_STATIC_FILES entry "${staticFile}"`);
    }
  }

  // 2. CLI runtime static dependency graph check
  const cliAllowlist = new Set(manifest.CLI_RUNTIME_FILES);
  const cliReachable = await traceReachableWorkspaceFiles(['cli/statusline.mjs'], compiledMap, compiledImportsMap);
  for (const file of cliReachable) {
    if (!cliAllowlist.has(file)) {
      throw new Error(`Manifest mismatch: "${file}" is imported by CLI statusline but missing from CLI_RUNTIME_FILES`);
    }
  }

  // 3. Desktop runtime root containment check
  const desktopRoots = new Set(manifest.DESKTOP_RUNTIME_ROOTS);
  const desktopReachable = await traceReachableWorkspaceFiles(
    ['compat/inline-widget.cjs', 'compat/runtime-ui.mjs', 'sidecars/panel/main.mjs', 'mcp/server.mjs'],
    compiledMap,
    compiledImportsMap,
  );
  for (const file of desktopReachable) {
    const topLevel = file.split('/')[0];
    if (!desktopRoots.has(topLevel)) {
      throw new Error(`Manifest mismatch: desktop runtime module "${file}" falls outside DESKTOP_RUNTIME_ROOTS`);
    }
  }
  if (!desktopRoots.has('mcp') || !desktopRoots.has('mcp_config.json')) {
    throw new Error('Manifest mismatch: DESKTOP_RUNTIME_ROOTS must include "mcp" and "mcp_config.json"');
  }
  return manifest;
}
