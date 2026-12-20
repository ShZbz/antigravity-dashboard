import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { posix, resolve } from 'node:path';
import { Script } from 'node:vm';
import {
  ALLOWED_ESM_OUTS,
  CJS_FACTORY_TARGETS,
  CLI_STATUSLINE_TARGETS,
  CROSS_TARGET_NODE_ESM_TARGETS,
  EXTERNAL_TARGET_MAP,
  GENERATED_BANNER,
  LIFECYCLE_CLI_TARGETS,
  MCP_TARGETS,
  NODE_CJS_TARGETS,
  PANEL_TARGETS,
  ROOT,
  STANDALONE_NODE_ESM_TARGETS,
} from './targets.mjs';

let cachedEsbuild = null;
export async function getEsbuild() {
  if (!cachedEsbuild) {
    cachedEsbuild = await import('esbuild');
  }
  return cachedEsbuild;
}

const MCP_APP_MAX_BYTES = 1024 * 1024;

function readPluginVersion() {
  const raw = readFileSync(resolve(ROOT, 'plugin.json'), 'utf8').replace(/^\uFEFF/, '');
  const parsed = JSON.parse(raw);
  if (typeof parsed?.version !== 'string' || !parsed.version.trim()) {
    throw new Error('plugin.json is missing a valid version string');
  }
  return parsed.version.trim();
}

function minifyCssTextPlugin() {
  return {
    name: 'minify-css-text',
    setup(buildApi) {
      buildApi.onLoad({ filter: /\.css$/ }, async (args) => {
        const raw = await readFile(args.path, 'utf8');
        const { transform } = await getEsbuild();
        const result = await transform(raw, { loader: 'css', minify: true });
        return { contents: result.code.trim(), loader: 'text' };
      });
    },
  };
}

function extractMetafileImports(metafile) {
  const outputs = metafile?.outputs ? Object.values(metafile.outputs) : [];
  if (outputs.length === 0) return [];
  return (outputs[0].imports ?? []).map((entry) => entry.path).filter((p) => typeof p === 'string');
}

function externalizeCrossTargetsPlugin(currentOut) {
  return {
    name: 'externalize-cross-targets',
    setup(buildApi) {
      buildApi.onResolve({ filter: /^\./ }, (args) => {
        if (args.kind !== 'import-statement' && args.kind !== 'dynamic-import') return undefined;
        const resolved = resolve(args.resolveDir, args.path).toLowerCase();
        const targetOut = EXTERNAL_TARGET_MAP.get(resolved);
        if (!targetOut || targetOut === currentOut) return undefined;
        let rel = posix.relative(posix.dirname(currentOut), targetOut);
        if (!rel.startsWith('.')) rel = `./${rel}`;
        return { path: rel, external: true };
      });
    },
  };
}

function validateNodeEsmOutput(outPath, code, { allowCrossTargets = false, imports = [] } = {}) {
  const specifiers = new Set(imports);
  const staticImports = /(?:^|[\n;])\s*(?:import|export)\b[^;]*?from\s*['"]([^'"]+)['"]/g;
  const sideEffectImports = /(?:^|[\n;])\s*import\s*['"]([^'"]+)['"]/g;
  const dynamicImports = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const pattern of [staticImports, sideEffectImports, dynamicImports]) {
    for (const match of code.matchAll(pattern)) {
      specifiers.add(match[1]);
    }
  }
  for (const specifier of specifiers) {
    if (specifier.startsWith('node:')) continue;
    if (outPath === 'sidecars/panel/sdk.mjs' && specifier === 'sidecar_sdk') continue;
    if (!allowCrossTargets) {
      throw new Error(`${outPath} contains non-builtin import "${specifier}"`);
    }
    if (specifier.includes('node_modules') || specifier.endsWith('.ts') || specifier.endsWith('.mts')) {
      throw new Error(`${outPath} contains forbidden import "${specifier}"`);
    }
    if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
      throw new Error(`${outPath} contains external package import "${specifier}"`);
    }
    const resolvedOut = posix.normalize(posix.join(posix.dirname(outPath), specifier));
    if (!ALLOWED_ESM_OUTS.has(resolvedOut)) {
      throw new Error(`${outPath} imports unknown target "${specifier}" -> "${resolvedOut}"`);
    }
  }
}

function validateNodeCjsOutput(outPath, code, { allowedExternal = new Set(), requiredExports = [], imports = [] }) {
  new Script(code, { filename: outPath });
  const specifiers = new Set(imports);
  const requirePattern = /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const match of code.matchAll(requirePattern)) {
    specifiers.add(match[1]);
  }
  for (const specifier of specifiers) {
    if (specifier.startsWith('node:') || allowedExternal.has(specifier)) continue;
    throw new Error(`${outPath} contains forbidden require "${specifier}"`);
  }
  for (const name of requiredExports) {
    const hasExport =
      new RegExp(`\\bexports\\.${name}\\b`).test(code) ||
      new RegExp(`\\b${name}:\\s*\\(\\)\\s*=>`).test(code);
    if (!hasExport) {
      throw new Error(`${outPath} is missing required CJS export "${name}"`);
    }
  }
}

function validateCjsFactoryOutput(outPath, code, { factoryName, platform, imports = [] }) {
  const expectedPrefix = `${GENERATED_BANNER}\nmodule.exports = function ${factoryName}(...args) {`;
  if (!code.startsWith(expectedPrefix)) {
    throw new Error(`${outPath} does not start with expected CJS factory header`);
  }
  new Script(code, { filename: outPath });
  if (/node_modules/.test(code)) {
    throw new Error(`${outPath} references node_modules`);
  }
  const staticImports = /(?:^|[\n;])\s*import\b[^;]*?from\s*['"]([^'"]+)['"]/g;
  if (staticImports.test(code)) {
    throw new Error(`${outPath} contains top-level ESM import syntax`);
  }
  const specifiers = new Set(imports);
  const requirePattern = /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const match of code.matchAll(requirePattern)) {
    specifiers.add(match[1]);
  }
  for (const specifier of specifiers) {
    if (platform === 'node' && specifier.startsWith('node:')) continue;
    throw new Error(`${outPath} contains disallowed require("${specifier}")`);
  }
}

function validateMcpAppHtml(outPath, htmlText) {
  const byteLength = Buffer.byteLength(htmlText, 'utf8');
  if (byteLength === 0) {
    throw new Error(`${outPath} is empty`);
  }
  if (byteLength >= MCP_APP_MAX_BYTES) {
    throw new Error(`${outPath} exceeds 1 MiB limit (${byteLength} bytes)`);
  }
  if (/<script\b[^>]*\bsrc\s*=/i.test(htmlText)) {
    throw new Error(`${outPath} must not contain external <script src=...> tags`);
  }
  if (/<link\b[^>]*\bhref\s*=/i.test(htmlText)) {
    throw new Error(`${outPath} must not contain external <link href=...> tags`);
  }
}

async function compileNodeEsmTarget({ entry, out, shebang = false }, { allowCrossTargets = false } = {}) {
  const { build } = await getEsbuild();
  const banner = shebang ? `#!/usr/bin/env node\n${GENERATED_BANNER}` : GENERATED_BANNER;
  const result = await build({
    entryPoints: [resolve(ROOT, entry)],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    minifyWhitespace: true,
    minifySyntax: true,
    minifyIdentifiers: false,
    external: allowCrossTargets ? ['node:*', 'sidecar_sdk'] : ['node:*'],
    plugins: allowCrossTargets ? [externalizeCrossTargetsPlugin(out)] : [],
    loader: { '.css': 'text' },
    banner: { js: banner },
    metafile: true,
    write: false,
    logLevel: 'silent',
  });

  if (result.outputFiles.length !== 1) {
    throw new Error(`Expected single output for ${entry}`);
  }
  const text = result.outputFiles[0].text;
  const imports = extractMetafileImports(result.metafile);
  validateNodeEsmOutput(out, text, { allowCrossTargets, imports });
  return { out, text, imports };
}

async function compileNodeCjsTarget({ entry, out, external, allowedExternal, requiredExports }) {
  const { build } = await getEsbuild();
  const result = await build({
    entryPoints: [resolve(ROOT, entry)],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node20',
    minifyWhitespace: true,
    minifySyntax: true,
    minifyIdentifiers: false,
    external,
    loader: { '.css': 'text' },
    banner: { js: GENERATED_BANNER },
    metafile: true,
    write: false,
    logLevel: 'silent',
  });

  if (result.outputFiles.length !== 1) {
    throw new Error(`Expected single output for ${entry}`);
  }
  const text = result.outputFiles[0].text;
  const imports = extractMetafileImports(result.metafile);
  validateNodeCjsOutput(out, text, { allowedExternal, requiredExports, imports });
  return { out, text, imports };
}

async function compileCjsFactoryTarget({ entry, out, factoryName, platform, bindSelf = false }) {
  const { build } = await getEsbuild();
  const isBrowser = platform === 'browser';
  const result = await build({
    entryPoints: [resolve(ROOT, entry)],
    bundle: true,
    format: 'iife',
    globalName: '__agPulseModule',
    platform,
    target: platform === 'node' ? 'node20' : 'es2023',
    ...(isBrowser
      ? { minify: true, plugins: [minifyCssTextPlugin()] }
      : { minifyWhitespace: true, minifySyntax: true, minifyIdentifiers: false }),
    external: platform === 'node' ? ['node:*'] : [],
    loader: { '.css': 'text' },
    metafile: true,
    write: false,
    logLevel: 'silent',
  });

  if (result.outputFiles.length !== 1) {
    throw new Error(`Expected single output for ${entry}`);
  }
  let iife = result.outputFiles[0].text.trimEnd();
  if (/^"use strict";\s*/.test(iife)) {
    iife = iife.replace(/^"use strict";\s*/, '').replace(/(\(\(\)\s*=>\s*\{)/, '$1"use strict";');
  }
  const indented = iife
    .split('\n')
    .map((line) => (line.length > 0 ? `  ${line}` : ''))
    .join('\n');
  const body = [
    bindSelf ? `  const __agPulseSelf = ${factoryName};` : null,
    indented,
    '  const __agPulseFactoryFn = __agPulseModule && typeof __agPulseModule === "object" && "default" in __agPulseModule ? __agPulseModule.default : __agPulseModule;',
    '  return __agPulseFactoryFn.apply(this, args);',
  ]
    .filter(Boolean)
    .join('\n');
  const text = `${GENERATED_BANNER}\nmodule.exports = function ${factoryName}(...args) {\n${body}\n};\n`;
  const imports = extractMetafileImports(result.metafile);
  validateCjsFactoryOutput(out, text, { factoryName, platform, imports });
  return { out, text, imports };
}

async function compilePanelWebviewTargets() {
  const { build, transform } = await getEsbuild();
  const result = await build({
    entryPoints: [resolve(ROOT, 'src/ui/panel-webview/index.ts')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2023',
    minify: true,
    plugins: [minifyCssTextPlugin()],
    loader: { '.css': 'text' },
    banner: { js: GENERATED_BANNER },
    metafile: true,
    write: false,
    logLevel: 'silent',
  });
  if (result.outputFiles.length !== 1) {
    throw new Error('Expected single output for sidecars/panel/app.js');
  }
  const appText = result.outputFiles[0].text;
  new Script(appText, { filename: 'sidecars/panel/app.js' });
  if (/node_modules/.test(appText)) {
    throw new Error('sidecars/panel/app.js references node_modules');
  }
  const appImports = extractMetafileImports(result.metafile);
  if (appImports.length > 0 || /^\s*(?:import|export)\b/m.test(appText)) {
    throw new Error('sidecars/panel/app.js contains module syntax');
  }
  const rawStylesText = await readFile(resolve(ROOT, 'src/ui/panel-webview/panel.css'), 'utf8');
  const stylesResult = await transform(rawStylesText, { loader: 'css', minify: true });
  return [
    { out: 'sidecars/panel/app.js', text: appText, imports: appImports },
    { out: 'sidecars/panel/styles.css', text: stylesResult.code },
  ];
}

async function compileMcpUsageAppTarget() {
  const { build } = await getEsbuild();
  const pluginVersion = readPluginVersion();
  const result = await build({
    entryPoints: [resolve(ROOT, 'src/ui/mcp-usage-app/index.ts')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2023',
    minify: true,
    define: {
      __AG_PULSE_VERSION__: JSON.stringify(pluginVersion),
    },
    plugins: [minifyCssTextPlugin()],
    loader: { '.css': 'text' },
    write: false,
    logLevel: 'silent',
  });
  if (result.outputFiles.length !== 1) {
    throw new Error('Expected single output for mcp/apps/usage.html');
  }
  const jsText = result.outputFiles[0].text;
  new Script(jsText, { filename: 'mcp/apps/usage.html#script' });
  const safeScript = jsText.replace(/<\/script/gi, '<\\/script');
  const htmlText = [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '  <meta charset="utf-8">',
    '  <meta name="viewport" content="width=device-width,initial-scale=1">',
    '  <meta name="color-scheme" content="light dark">',
    '  <title>Token Usage — Antigrative Dashboard</title>',
    '  <style>',
    '    html,body,#mcp-usage-root{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:var(--color-background-primary,var(--pulse-background,#18191c));color:var(--color-text-primary,var(--pulse-foreground,#f4f4f5));font-family:var(--font-sans,system-ui,sans-serif);}',
    '  </style>',
    '</head>',
    '<body>',
    '  <div id="mcp-usage-root"></div>',
    `  <script>${safeScript}</script>`,
    '</body>',
    '</html>',
    '',
  ].join('\n');
  validateMcpAppHtml('mcp/apps/usage.html', htmlText);
  return { out: 'mcp/apps/usage.html', text: htmlText };
}

export async function compileAllJsTargets() {
  const compiledBundles = await Promise.all([
    ...STANDALONE_NODE_ESM_TARGETS.map((target) => compileNodeEsmTarget(target)),
    ...CROSS_TARGET_NODE_ESM_TARGETS.map((target) => compileNodeEsmTarget(target, { allowCrossTargets: true })),
    ...PANEL_TARGETS.map((target) => compileNodeEsmTarget(target, { allowCrossTargets: true })),
    ...CLI_STATUSLINE_TARGETS.map((target) => compileNodeEsmTarget(target, { allowCrossTargets: true })),
    ...MCP_TARGETS.map((target) => compileNodeEsmTarget(target, { allowCrossTargets: true })),
    ...LIFECYCLE_CLI_TARGETS.map((target) => compileNodeEsmTarget(target)),
    ...NODE_CJS_TARGETS.map((target) => compileNodeCjsTarget(target)),
    ...CJS_FACTORY_TARGETS.map((target) => compileCjsFactoryTarget(target)),
    compilePanelWebviewTargets(),
    compileMcpUsageAppTarget(),
  ]);
  return compiledBundles.flat();
}
