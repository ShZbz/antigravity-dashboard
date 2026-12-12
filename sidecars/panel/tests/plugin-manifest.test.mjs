import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const NATIVE_PLUGIN_SCHEMA = 'https://antigravity.google/schemas/v1/plugin.json';

const ALLOWED_PLUGIN_KEYS = new Set([
  '$schema',
  'name',
  'displayName',
  'display_name',
  'description',
  'version',
  'disabled',
  'logo',
  'suggestedPrompts',
  'suggested_prompts',
  'skills',
  'author',
  'homepage',
  'repository',
  'license',
  'keywords',
  'extensions',
]);

const ALLOWED_AUTHOR_KEYS = new Set(['name', 'email', 'url']);
const ALLOWED_RESTART_POLICIES = new Set(['always', 'on-failure', 'never']);
const RESERVED_PLUGIN_ENV_KEYS = new Set(['PLUGIN_ROOT', 'PLUGIN_DATA']);

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const KEBAB_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const LOGO_REL_RE = /^(?![A-Za-z][A-Za-z0-9+.-]*:)(?!\/)\S.*\.(?:png|svg|jpe?g|webp)$/i;
const HTTPS_URL_RE = /^https:\/\/\S+$/;

function readUtf8NoBom(relPath) {
  const fullPath = join(ROOT, relPath);
  assert.ok(existsSync(fullPath), `Missing required file: ${relPath}`);
  const raw = readFileSync(fullPath);
  const hasBom = raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf;
  assert.equal(hasBom, false, `${relPath} must be encoded as UTF-8 without BOM (Antigravity loader rejects BOM)`);
  return raw.toString('utf8');
}

function readJsonNoBom(relPath) {
  const text = readUtf8NoBom(relPath);
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    assert.fail(`${relPath} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  assert.ok(parsed && typeof parsed === 'object' && !Array.isArray(parsed), `${relPath} must be a JSON object`);
  return parsed;
}

function assertContainedFile(baseDir, relPath, label) {
  assert.equal(isAbsolute(relPath), false, `${label} must be a relative path, got: ${relPath}`);
  const resolvedBase = resolve(baseDir);
  const resolvedTarget = resolve(resolvedBase, relPath);
  const rel = relative(resolvedBase, resolvedTarget);
  assert.ok(
    rel && !rel.startsWith('..') && !isAbsolute(rel),
    `${label} escapes base directory: ${relPath}`,
  );
  assert.ok(existsSync(resolvedTarget) && statSync(resolvedTarget).isFile(), `${label} not found: ${relPath}`);
}

test('plugin manifest and package JSON files are valid UTF-8 without BOM', () => {
  const files = [
    'plugin.json',
    'mcp_config.json',
    'sidecars/panel/sidecar.json',
    'package.json',
    'ide/package.json',
    'sidecars/panel/package.json',
  ];
  for (const relPath of files) {
    readJsonNoBom(relPath);
  }
  if (existsSync(join(ROOT, 'package-lock.json'))) {
    readJsonNoBom('package-lock.json');
  }
});

test('plugin.json conforms to Antigravity native v1 schema and stays compatible with Agent Plugins field types', () => {
  const manifest = readJsonNoBom('plugin.json');

  for (const key of Object.keys(manifest)) {
    assert.ok(ALLOWED_PLUGIN_KEYS.has(key), `Unrecognized top-level key in plugin.json: ${key}`);
  }

  assert.equal(
    manifest.$schema,
    NATIVE_PLUGIN_SCHEMA,
    'plugin.json should target native v1 schema so older Antigravity App/CLI loaders do not skip the plugin',
  );
  assert.equal(typeof manifest.name, 'string');
  assert.ok(manifest.name.length >= 1 && manifest.name.length <= 64);
  assert.match(manifest.name, KEBAB_NAME_RE);

  assert.equal(typeof manifest.displayName, 'string');
  assert.ok(manifest.displayName.trim().length > 0);

  assert.equal(typeof manifest.description, 'string');
  assert.ok(manifest.description.trim().length > 0);

  assert.equal(typeof manifest.version, 'string');
  assert.match(manifest.version, SEMVER_RE, `Invalid semver in plugin.json: ${manifest.version}`);

  assert.equal(typeof manifest.logo, 'string');
  assert.match(manifest.logo, LOGO_REL_RE);
  assertContainedFile(ROOT, manifest.logo, 'plugin.json logo');

  // Keep author as an object and repository as a string URL to match both
  // antigravity.google/schemas/v1/plugin.json and agent-plugins.org 1.0/1.1 schemas.
  assert.ok(
    manifest.author && typeof manifest.author === 'object' && !Array.isArray(manifest.author),
    'plugin.json author must be an object',
  );
  for (const key of Object.keys(manifest.author)) {
    assert.ok(ALLOWED_AUTHOR_KEYS.has(key), `Unrecognized key in plugin.json author: ${key}`);
    assert.equal(typeof manifest.author[key], 'string', `plugin.json author.${key} must be a string`);
  }
  assert.ok(typeof manifest.author.name === 'string' && manifest.author.name.trim().length > 0);
  if (manifest.author.url !== undefined) {
    assert.match(manifest.author.url, HTTPS_URL_RE);
  }

  assert.equal(typeof manifest.homepage, 'string');
  assert.match(manifest.homepage, HTTPS_URL_RE);

  assert.equal(typeof manifest.repository, 'string', 'plugin.json repository must be a URL string');
  assert.match(manifest.repository, HTTPS_URL_RE);

  assert.equal(typeof manifest.license, 'string');
  assert.ok(manifest.license.trim().length > 0);

  assert.ok(Array.isArray(manifest.keywords) && manifest.keywords.length > 0);
  for (const kw of manifest.keywords) {
    assert.equal(typeof kw, 'string');
    assert.ok(kw.trim().length > 0 && kw === kw.toLowerCase(), `Invalid keyword: ${kw}`);
  }

  assert.ok(Array.isArray(manifest.suggestedPrompts));
  assert.ok(
    manifest.suggestedPrompts.length >= 1 && manifest.suggestedPrompts.length <= 3,
    'plugin.json suggestedPrompts must contain 1 to 3 entries',
  );
  for (const prompt of manifest.suggestedPrompts) {
    assert.equal(typeof prompt, 'string');
    assert.ok(prompt.trim().length > 0, 'plugin.json suggestedPrompts must not contain blank items');
  }
});

test('version matches across plugin.json and package manifests', () => {
  const version = readJsonNoBom('plugin.json').version;
  assert.equal(readJsonNoBom('package.json').version, version);
  assert.equal(readJsonNoBom('ide/package.json').version, version);
  assert.equal(readJsonNoBom('sidecars/panel/package.json').version, version);
  if (existsSync(join(ROOT, 'package-lock.json'))) {
    const lock = readJsonNoBom('package-lock.json');
    assert.equal(lock.version, version);
    if (lock.packages?.['']) {
      assert.equal(lock.packages[''].version, version);
    }
  }
});

test('mcp_config.json is valid and no shadowed mcp.json exists in native plugin mode', () => {
  assert.equal(
    existsSync(join(ROOT, 'mcp.json')),
    false,
    'mcp.json is ignored in native plugin mode and triggers agy plugin validate --strict warnings',
  );
  assert.equal(
    existsSync(join(ROOT, '.mcp.json')),
    false,
    '.mcp.json is ignored in native plugin mode and triggers agy plugin validate --strict warnings',
  );

  const mcp = readJsonNoBom('mcp_config.json');
  assert.ok(
    mcp.mcpServers && typeof mcp.mcpServers === 'object' && !Array.isArray(mcp.mcpServers),
    'mcp_config.json must define mcpServers object',
  );
  const serverEntries = Object.entries(mcp.mcpServers);
  assert.ok(serverEntries.length > 0, 'mcp_config.json mcpServers must not be empty');

  for (const [serverName, cfg] of serverEntries) {
    assert.ok(cfg && typeof cfg === 'object' && !Array.isArray(cfg), `Invalid server entry: ${serverName}`);
    assert.equal(typeof cfg.command, 'string');
    assert.ok(cfg.command.trim().length > 0 && !/\s/.test(cfg.command), `command must be a single token: ${serverName}`);
    if (cfg.args !== undefined) {
      assert.ok(Array.isArray(cfg.args), `args must be an array: ${serverName}`);
      for (const arg of cfg.args) {
        assert.equal(typeof arg, 'string', `args entries must be strings: ${serverName}`);
        if (arg.startsWith('${PLUGIN_ROOT}/')) {
          assertContainedFile(ROOT, arg.slice('${PLUGIN_ROOT}/'.length), `mcp_config.json ${serverName} arg`);
        }
      }
    }
    if (cfg.env !== undefined) {
      assert.ok(cfg.env && typeof cfg.env === 'object' && !Array.isArray(cfg.env));
      for (const [envKey, envVal] of Object.entries(cfg.env)) {
        assert.equal(
          RESERVED_PLUGIN_ENV_KEYS.has(envKey),
          false,
          `mcp_config.json ${serverName}.env must not declare reserved key ${envKey}`,
        );
        assert.equal(typeof envVal, 'string');
      }
    }
  }
});

test('sidecars/panel/sidecar.json defines a valid AUX_PANE web UI sidecar', () => {
  const sidecarDir = join(ROOT, 'sidecars', 'panel');
  const sidecar = readJsonNoBom('sidecars/panel/sidecar.json');
  assert.equal(typeof sidecar.command, 'string');
  assert.ok(sidecar.command.trim().length > 0 && !/\s/.test(sidecar.command));
  assert.ok(Array.isArray(sidecar.args) && sidecar.args.length > 0);
  assertContainedFile(sidecarDir, sidecar.args[0], 'sidecar.json entry script');

  if (sidecar.restart_policy !== undefined) {
    assert.ok(ALLOWED_RESTART_POLICIES.has(sidecar.restart_policy), `Invalid restart_policy: ${sidecar.restart_policy}`);
  }
  assert.equal(sidecar.has_web_ui, true);
  assert.ok(Array.isArray(sidecar.ui_config?.views) && sidecar.ui_config.views.length > 0);
  const auxView = sidecar.ui_config.views.find((v) => v?.entrypoint === 'SIDECAR_UI_ENTRYPOINT_AUX_PANE');
  assert.ok(auxView, 'sidecar.json must expose a SIDECAR_UI_ENTRYPOINT_AUX_PANE view');
  assert.equal(typeof auxView.path, 'string');
  assert.ok(auxView.path.startsWith('/'));
  assert.equal(typeof auxView.title, 'string');
  assert.ok(auxView.title.trim().length > 0);
});

test('docs/PLUGIN_README.md is UTF-8 without BOM and self-contained without broken local links', () => {
  const readme = readUtf8NoBom('docs/PLUGIN_README.md');
  assert.ok(readme.trim().length > 100, 'docs/PLUGIN_README.md must not be empty');
  assert.equal(readme.includes('docs/assets/'), false, 'installed plugin README must not reference unbundled docs/assets/');

  const linkRe = /!?\[[^\]]*\]\(([^)]+)\)/g;
  for (const match of readme.matchAll(linkRe)) {
    const target = match[1].trim();
    assert.ok(
      target.startsWith('https://') || target.startsWith('http://') || target.startsWith('#') || target.startsWith('sidecar://'),
      `docs/PLUGIN_README.md contains non-portable relative link target: ${target}`,
    );
  }
  const htmlSrcRe = /\b(?:src|href)=["']([^"']+)["']/gi;
  for (const match of readme.matchAll(htmlSrcRe)) {
    const target = match[1].trim();
    assert.ok(
      target.startsWith('https://') || target.startsWith('http://') || target.startsWith('#'),
      `docs/PLUGIN_README.md contains non-portable HTML asset/link target: ${target}`,
    );
  }
});
