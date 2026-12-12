import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readZipArchive } from '../../../src/shared/zip.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

function runNode(scriptRel, args = [], extraEnv = {}) {
  return execFileSync(process.execPath, [join(ROOT, scriptRel), ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...extraEnv },
  });
}

function buildMinimalAsar(contentBytes, { preloadEntry = false } = {}) {
  const files = preloadEntry
    ? { dist: { files: { 'preload.js': { size: contentBytes.length, offset: '0' } } } }
    : { 'index.js': { size: contentBytes.length, offset: '0' } };
  const headerJson = Buffer.from(JSON.stringify({ files }), 'utf8');
  const pad = (4 - (headerJson.length % 4)) % 4;
  const headerPadded = Buffer.concat([headerJson, Buffer.alloc(pad)]);
  const meta = Buffer.alloc(16);
  meta.writeUInt32LE(4, 0);
  meta.writeUInt32LE(headerPadded.length + 8, 4);
  meta.writeUInt32LE(headerPadded.length + 4, 8);
  meta.writeUInt32LE(headerJson.length, 12);
  return Buffer.concat([meta, headerPadded, contentBytes]);
}

test('SSOT manifest stays aligned with thin Python shims and release packaging rules', async () => {
  const manifest = await import(pathToFileURL(join(ROOT, 'src', 'platform', 'manifest.ts')).href);
  const manifestSrc = readFileSync(join(ROOT, 'src', 'platform', 'manifest.ts'), 'utf8');
  assert.match(manifestSrc, /'manage\.mjs'/);
  assert.match(manifestSrc, /'ide\/manage\.mjs'/);
  assert.match(manifestSrc, /'tools\/export-opensource\.mjs'/);
  assert.ok(manifest.PACKAGER_IGNORED_REL_FILES.has('tools/reconcile-usage-ledger.mjs'));

  const expectedShims = [
    ['manage.py', 'manage.mjs'],
    ['ide/manage.py', 'ide/manage.mjs'],
    ['ide/package.py', 'ide/package.mjs'],
    ['cli/lifecycle.py', 'manage.mjs'],
    ['tools/publish-release.py', 'tools/publish-release.mjs'],
  ];
  if (existsSync(join(ROOT, 'tools', 'export-opensource.py'))) {
    expectedShims.push(['tools/export-opensource.py', 'tools/export-opensource.mjs']);
  }
  for (const [pyRel, mjsRel] of expectedShims) {
    const src = readFileSync(join(ROOT, pyRel), 'utf8');
    assert.ok(src.includes(mjsRel), `${pyRel} must delegate to ${mjsRel}`);
    assert.ok(src.includes('ELECTRON_RUN_AS_NODE'), `${pyRel} must support Electron fallback`);
  }
});

test('manage.mjs dual-instance install, toggle, status, and legacy ASAR uninstall', async () => {
  const { platformPaths } = await import(pathToFileURL(join(ROOT, 'compat', 'platform.mjs')).href);
  const home = mkdtempSync(join(tmpdir(), 'ag-stage7-desktop-'));
  const testEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    APPDATA: join(home, 'AppData', 'Roaming'),
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
  };
  try {
    mkdirSync(join(home, '.antigravity-vertex', 'home'), { recursive: true });
    mkdirSync(join(home, '.antigravity-vertex', 'user-data'), { recursive: true });
    const appAsar = join(home, 'app.asar');
    const originalAsar = buildMinimalAsar(Buffer.from('console.log("clean");'));
    const patchedAsar = buildMinimalAsar(Buffer.from('// AG_PULSE_INLINE_V1\nconsole.log("legacy");'));
    writeFileSync(appAsar, patchedAsar);

    const backupDir = join(platformPaths({ home, env: testEnv }).backups, '20260101-000000');
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(join(backupDir, 'app.asar'), originalAsar);
    writeFileSync(
      join(backupDir, 'patch.json'),
      JSON.stringify({
        originalSha256: createHash('sha256').update(originalAsar).digest('hex'),
        patchedSha256: createHash('sha256').update(patchedAsar).digest('hex'),
      }),
    );

    runNode('manage.mjs', ['install', '--home', home, '--app-path', appAsar], testEnv);
    assert.deepEqual(readFileSync(appAsar), originalAsar);
    assert.ok(existsSync(join(home, '.gemini', 'config', 'plugins', 'antigravity-pulse', 'plugin.json')));
    assert.ok(existsSync(join(home, '.antigravity-vertex', 'home', '.gemini', 'config', 'plugins', 'antigravity-pulse', 'plugin.json')));
    const expectedReadme = readFileSync(join(ROOT, 'docs', 'PLUGIN_README.md'), 'utf8');
    assert.equal(readFileSync(join(home, '.gemini', 'config', 'plugins', 'antigravity-pulse', 'README.md'), 'utf8'), expectedReadme);
    assert.equal(readFileSync(join(home, '.antigravity-vertex', 'home', '.gemini', 'config', 'plugins', 'antigravity-pulse', 'README.md'), 'utf8'), expectedReadme);

    runNode('manage.mjs', ['disable', '--home', home, '--app-path', appAsar], testEnv);
    let status = JSON.parse(runNode('manage.mjs', ['status', '--home', home, '--app-path', appAsar], testEnv));
    assert.equal(status.enabled, false);
    assert.equal(status.vertex.enabled, false);

    runNode('manage.mjs', ['enable', '--home', home, '--app-path', appAsar], testEnv);
    status = JSON.parse(runNode('manage.mjs', ['status', '--home', home, '--app-path', appAsar], testEnv));
    assert.equal(status.enabled, true);
    assert.equal(status.vertex.enabled, true);

    // Also verify uninstall restores verified legacy ASAR when present
    writeFileSync(appAsar, patchedAsar);
    runNode('manage.mjs', ['uninstall', '--home', home, '--app-path', appAsar], testEnv);
    assert.deepEqual(readFileSync(appAsar), originalAsar);
    assert.equal(existsSync(join(home, '.gemini', 'config', 'plugins', 'antigravity-pulse')), false);
    assert.equal(existsSync(join(home, '.antigravity-vertex', 'home', '.gemini', 'config', 'plugins', 'antigravity-pulse')), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('manage.mjs CLI adapter install, compiled statusline execution, and uninstall restore', () => {
  const home = mkdtempSync(join(tmpdir(), 'ag-stage7-cli-'));
  try {
    const cliDir = join(home, '.gemini', 'antigravity-cli');
    mkdirSync(cliDir, { recursive: true });
    writeFileSync(
      join(cliDir, 'settings.json'),
      JSON.stringify({ statusLine: { type: 'command', command: 'echo prior' } }),
    );

    runNode('manage.mjs', ['--home', home, 'install-cli', '--node', process.execPath, '--language', 'zh-CN']);
    const status = JSON.parse(runNode('manage.mjs', ['--home', home, 'status-cli']));
    assert.equal(status.installed, true);
    assert.equal(status.configured, true);

    const installedScript = join(cliDir, 'antigrative-dashboard', 'cli', 'statusline.mjs');
    const renderedJson = execFileSync(process.execPath, [installedScript, '--json'], {
      input: JSON.stringify({ model: { display_name: 'Gemini Flash' }, context_window: { context_window_size: 100000, used_percentage: 25 } }),
      encoding: 'utf8',
      env: { ...process.env, HOME: home, USERPROFILE: home },
    });
    const parsed = JSON.parse(renderedJson);
    assert.equal(parsed.model, 'Gemini Flash');
    assert.equal(parsed.context.usedPercentage, 25);

    runNode('manage.mjs', ['--home', home, 'uninstall-cli']);
    const restored = JSON.parse(readFileSync(join(cliDir, 'settings.json'), 'utf8'));
    assert.deepEqual(restored.statusLine, { type: 'command', command: 'echo prior' });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('manage.mjs package and ide/package.mjs build valid ZIP/VSIX archives with SHA256 sidecars', () => {
  const tmpDist = mkdtempSync(join(tmpdir(), 'ag-stage7-pkg-'));
  try {
    const pluginVersion = JSON.parse(readFileSync(join(ROOT, 'plugin.json'), 'utf8')).version;
    const zipOut = join(tmpDist, `antigrative-dashboard-${pluginVersion}.zip`);
    const vsixOut = join(tmpDist, `antigrative-dashboard-ide-${pluginVersion}.vsix`);

    runNode('manage.mjs', ['package', '--output', zipOut]);
    runNode('ide/package.mjs', ['--output', vsixOut]);

    assert.ok(existsSync(zipOut));
    assert.ok(existsSync(join(tmpDist, `antigrative-dashboard-${pluginVersion}.zip.sha256`)));
    assert.ok(existsSync(vsixOut));
    assert.ok(existsSync(join(tmpDist, `antigrative-dashboard-ide-${pluginVersion}.vsix.sha256`)));

    const zipEntries = readZipArchive(readFileSync(zipOut));
    assert.equal(
      JSON.parse(zipEntries.get('antigrative-dashboard/plugin.json').readText()).version,
      pluginVersion,
    );
    assert.ok(zipEntries.has('antigrative-dashboard/manage.mjs'));
    assert.equal(zipEntries.has('antigrative-dashboard/tools/reconcile-usage-ledger.mjs'), false);

    const vsixEntries = readZipArchive(readFileSync(vsixOut));
    assert.ok(vsixEntries.has('extension.vsixmanifest'));
    assert.ok(vsixEntries.has('extension/ide/manage.mjs'));
    assert.equal(
      JSON.parse(vsixEntries.get('extension/package.json').readText()).version,
      pluginVersion,
    );
  } finally {
    rmSync(tmpDist, { recursive: true, force: true });
  }
});

test('tools/export-opensource.mjs --check passes, enforces privacy patterns, and strips local/private files on export', async (t) => {
  const exporterPath = join(ROOT, 'tools', 'export-opensource.mjs');
  if (!existsSync(exporterPath)) {
    t.skip('export-opensource.mjs is excluded in exported open-source trees');
    return;
  }
  const checkOut = runNode('tools/export-opensource.mjs', ['--check']);
  assert.match(checkOut, /Privacy check passed/);

  const exporter = await import(pathToFileURL(exporterPath).href);
  const patterns = exporter.buildForbiddenPatterns(ROOT);
  assert.ok(patterns.length >= 6, 'Must include generic secret pattern plus local forbidden patterns');

  const exportDest = mkdtempSync(join(tmpdir(), 'ag-stage7-oss-'));
  try {
    runNode('tools/export-opensource.mjs', ['--dest', exportDest, '--skip-tests']);
    assert.equal(existsSync(join(exportDest, 'tools', 'export-opensource.mjs')), false);
    assert.equal(existsSync(join(exportDest, 'tools', 'export-opensource.py')), false);
    assert.equal(existsSync(join(exportDest, '.data')), false);
    assert.ok(existsSync(join(exportDest, 'manage.mjs')));
    assert.ok(existsSync(join(exportDest, 'sidecars', 'panel', 'usage.mjs')));
  } finally {
    rmSync(exportDest, { recursive: true, force: true });
  }
});

test('publishRelease stages as private draft, rejects public overwrite, and leaves draft on upload error', async () => {
  const { publishRelease } = await import(pathToFileURL(join(ROOT, 'tools', 'publish-release.mjs')).href);
  const tmpDir = mkdtempSync(join(tmpdir(), 'ag-stage7-rel-'));
  try {
    const asset1 = join(tmpDir, 'bundle.zip');
    const asset2 = join(tmpDir, 'bundle.zip.sha256');
    writeFileSync(asset1, 'checked-zip');
    writeFileSync(asset2, 'checked-sha');
    const uploads = [
      { path: asset1, name: 'bundle.zip', contentType: 'application/zip' },
      { path: asset2, name: 'bundle.zip.sha256', contentType: 'text/plain; charset=utf-8' },
    ];

    function makeClient({ failUpload = false, isPublic = false } = {}) {
      const state = {
        id: 1,
        tag_name: 'v0.11.0-beta.1',
        draft: !isPublic,
        assets: [
          { id: 10, name: 'bundle.zip' },
          { id: 11, name: 'bundle.zip.sha256' },
        ],
        upload_url: 'https://uploads.github.com/repos/test/test/releases/1/assets{?name,label}',
        html_url: 'https://github.com/test/test/releases/tag/v0.11.0-beta.1',
        publications: 0,
      };
      return {
        state,
        async find() {
          return state;
        },
        async request(method, url, body) {
          if (method === 'DELETE') {
            const id = Number(url.split('/').pop());
            state.assets = state.assets.filter((a) => a.id !== id);
          } else if (method === 'POST' && url.includes('?name=')) {
            if (failUpload) throw new Error('upload failed');
            const name = decodeURIComponent(url.split('?name=')[1]);
            state.assets.push({ id: 20 + state.assets.length, name });
          } else if (method === 'PATCH') {
            if (body && body.draft === false) state.publications += 1;
            Object.assign(state, body);
          }
          return state;
        },
      };
    }

    const okClient = makeClient();
    const res = await publishRelease(okClient, 'v0.11.0-beta.1', 'sha123', 'release notes', uploads);
    assert.ok(res.htmlUrl.endsWith('/v0.11.0-beta.1'));
    assert.equal(okClient.state.publications, 1);
    assert.equal(okClient.state.draft, false);
    assert.equal(okClient.state.target_commitish, 'sha123');
    assert.deepEqual(
      new Set(okClient.state.assets.map((a) => a.name)),
      new Set(['bundle.zip', 'bundle.zip.sha256']),
    );

    const failClient = makeClient({ failUpload: true });
    await assert.rejects(
      () => publishRelease(failClient, 'v0.11.0-beta.1', 'sha123', 'notes', uploads),
      /upload failed/,
    );
    assert.equal(failClient.state.draft, true);
    assert.equal(failClient.state.publications, 0);

    const publicClient = makeClient({ isPublic: true });
    await assert.rejects(
      () => publishRelease(publicClient, 'v0.11.0-beta.1', 'sha123', 'notes', uploads),
      /already public/,
    );
    assert.equal(publicClient.state.publications, 0);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ui-runner ScopedBrowser isolates per-test contexts and all check-*.mjs parse cleanly', async () => {
  const uiRunner = await import(pathToFileURL(join(ROOT, 'tools', 'ui-runner.mjs')).href);
  let closedShared = false;
  const closedContexts = [];
  const closedPages = [];
  let ctxCounter = 0;

  const fakeBrowser = {
    async newContext() {
      const id = ++ctxCounter;
      return {
        async newPage() {
          return {
            contextId: id,
            async close() {
              closedPages.push(id);
            },
          };
        },
        async close() {
          closedContexts.push(id);
        },
      };
    },
    async close() {
      closedShared = true;
    },
  };

  await uiRunner.withSharedBrowser(fakeBrowser, async () => {
    const [b1, b2] = await Promise.all([uiRunner.launchTestBrowser(), uiRunner.launchTestBrowser()]);
    assert.equal(b1.isScoped, true);
    assert.equal(b2.isScoped, true);
    const p1 = await b1.newPage();
    const p2 = await b2.newPage();
    assert.notEqual(p1.contextId, p2.contextId);
    await p1.close();
    await b1.close();
    await b2.close();
  });

  assert.equal(closedShared, false, 'ScopedBrowser must never close the shared browser');
  assert.deepEqual(closedPages, [1]);
  assert.deepEqual(new Set(closedContexts), new Set([1, 2]));

  for (const name of readdirSync(join(ROOT, 'tools')).filter((f) => f.startsWith('check-') && f.endsWith('.mjs'))) {
    execFileSync(process.execPath, ['--check', join(ROOT, 'tools', name)], { stdio: 'ignore' });
  }
});

test('runUiSuite launches one shared browser across concurrent workers and closes it cleanly', async () => {
  const uiRunner = await import(pathToFileURL(join(ROOT, 'tools', 'ui-runner.mjs')).href);
  let launchCount = 0;
  let newContextCount = 0;
  let browserClosed = false;

  const fakeBrowser = {
    async newContext() {
      newContextCount += 1;
      const id = newContextCount;
      return {
        async newPage() {
          return {
            contextId: id,
            async close() {},
          };
        },
        async close() {},
      };
    },
    async close() {
      browserClosed = true;
    },
  };

  const makeTask = (name) => ({
    file: name,
    args: [],
    async run() {
      const b = await uiRunner.launchTestBrowser();
      const ctx = await b.newContext();
      const page = await b.newPage();
      await page.close();
      await ctx.close();
      await b.close();
    },
  });

  const result = await uiRunner.runUiSuite({
    concurrency: 3,
    launchBrowser: async () => {
      launchCount += 1;
      await new Promise((r) => setTimeout(r, 20));
      return fakeBrowser;
    },
    tasks: {
      concurrent: [makeTask('worker-a'), makeTask('worker-b'), makeTask('worker-c')],
      sequential: [],
    },
  });

  assert.deepEqual(result, { passed: 3, total: 3 });
  assert.equal(launchCount, 1);
  assert.equal(newContextCount, 6);
  assert.equal(browserClosed, true);
});

test('ancestor symlinks like macOS /var do not trigger false symlink rejection while target symlinks still fail', async (t) => {
  const { assertRegularTree, isReparseOrSymlink } = await import(
    pathToFileURL(join(ROOT, 'src', 'lifecycle', 'fs-helpers.ts')).href
  );
  const tmp = mkdtempSync(join(tmpdir(), 'ag-ancestor-symlink-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const realRoot = join(tmp, 'private-var');
  const aliasRoot = join(tmp, 'var-alias');
  const regularPluginDir = join(realRoot, 'home', '.gemini', 'config', 'plugins', 'antigravity-pulse');
  mkdirSync(regularPluginDir, { recursive: true });
  writeFileSync(join(regularPluginDir, 'plugin.json'), '{"name":"antigravity-pulse"}\n');

  symlinkSync(realRoot, aliasRoot, process.platform === 'win32' ? 'junction' : 'dir');

  const viaAlias = join(aliasRoot, 'home', '.gemini', 'config', 'plugins', 'antigravity-pulse');
  assert.equal(isReparseOrSymlink(viaAlias), false);
  assertRegularTree(viaAlias);

  const linkTarget = join(tmp, 'outside');
  mkdirSync(linkTarget, { recursive: true });
  const evilLink = join(realRoot, 'home', '.gemini', 'config', 'plugins', 'evil-link');
  symlinkSync(linkTarget, evilLink, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(isReparseOrSymlink(evilLink), true);
  assert.throws(() => assertRegularTree(evilLink), /symlink or junction/);
});

test('verifyReleaseAssets validates packaged ZIP/VSIX and rejects tampered VSIX checksum', async (t) => {
  const { packageDesktopRelease, packageIdeVsix, verifyReleaseAssets } = await import(
    pathToFileURL(join(ROOT, 'src', 'lifecycle', 'packager.ts')).href
  );
  const tmp = mkdtempSync(join(tmpdir(), 'ag-stage7-verify-rel-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const pluginVersion = JSON.parse(readFileSync(join(ROOT, 'plugin.json'), 'utf8')).version;
  const ideMeta = JSON.parse(readFileSync(join(ROOT, 'ide', 'package.json'), 'utf8'));
  const fakeRoot = join(tmp, 'repo');
  mkdirSync(join(fakeRoot, 'ide'), { recursive: true });
  mkdirSync(join(fakeRoot, 'dist'), { recursive: true });
  writeFileSync(join(fakeRoot, 'plugin.json'), JSON.stringify({ name: 'antigravity-pulse', version: pluginVersion }) + '\n');
  writeFileSync(join(fakeRoot, 'ide', 'package.json'), JSON.stringify(ideMeta) + '\n');
  writeFileSync(join(fakeRoot, 'GITHUB_RELEASE.md'), `# v${pluginVersion}\n`);

  const zipOut = join(fakeRoot, 'dist', `antigrative-dashboard-${pluginVersion}.zip`);
  const vsixOut = join(fakeRoot, 'dist', `${ideMeta.name}-${pluginVersion}.vsix`);
  packageDesktopRelease(ROOT, zipOut);
  packageIdeVsix(ROOT, vsixOut);

  const verified = verifyReleaseAssets(fakeRoot, `v${pluginVersion}`);
  assert.equal(verified.version, pluginVersion);

  // Tamper with VSIX bytes without updating .vsix.sha256
  const origBytes = readFileSync(vsixOut);
  writeFileSync(vsixOut, Buffer.concat([origBytes, Buffer.from('x')]));
  assert.throws(() => verifyReleaseAssets(fakeRoot, `v${pluginVersion}`), /IDE package checksum mismatch/);
});

test('installDesktop excludes tests & toolbar-preview, prunes stale files and stray lock, and preserves .data', async (t) => {
  const { installDesktop } = await import(pathToFileURL(join(ROOT, 'src', 'lifecycle', 'installer.ts')).href);
  const tmp = mkdtempSync(join(tmpdir(), 'ag-stage7-sync-prune-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const sourceRoot = join(tmp, 'source');
  const home = join(tmp, 'home');
  const testEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    APPDATA: join(home, 'AppData', 'Roaming'),
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
  };

  mkdirSync(join(sourceRoot, 'assets'), { recursive: true });
  mkdirSync(join(sourceRoot, 'compat'), { recursive: true });
  mkdirSync(join(sourceRoot, 'sidecars', 'panel', 'tests'), { recursive: true });
  mkdirSync(join(sourceRoot, 'sidecars', 'panel', '__pycache__'), { recursive: true });
  mkdirSync(join(sourceRoot, '.data'), { recursive: true });

  writeFileSync(join(sourceRoot, 'plugin.json'), JSON.stringify({ name: 'antigravity-pulse', version: '0.12.5' }) + '\n');
  writeFileSync(join(sourceRoot, 'assets', 'logo.svg'), '<svg/>');
  writeFileSync(join(sourceRoot, 'compat', 'runtime-ui.mjs'), '// runtime\n');
  writeFileSync(join(sourceRoot, 'compat', 'ipc-host.cjs'), '// retired legacy\n');
  writeFileSync(join(sourceRoot, 'compat', 'patch-loader.py'), '# retired legacy\n');
  writeFileSync(join(sourceRoot, 'compat', 'platform_paths.py'), '# retired legacy\n');
  writeFileSync(join(sourceRoot, 'sidecars', 'panel', 'main.mjs'), '// panel v2\n');
  writeFileSync(join(sourceRoot, 'sidecars', 'panel', 'pulse-accel.node'), 'native-addon');
  writeFileSync(join(sourceRoot, 'sidecars', 'panel', 'toolbar-preview.html'), '<html>preview</html>');
  writeFileSync(join(sourceRoot, 'sidecars', 'panel', 'tests', 'sample.test.mjs'), '// test\n');
  writeFileSync(join(sourceRoot, 'sidecars', 'panel', '__pycache__', 'mod.pyc'), 'pyc');
  writeFileSync(join(sourceRoot, '.data', 'usage-accounts.local.json'), '{"acct1":{"email":"a@example.test"}}\n');

  const pluginDir = join(home, '.gemini', 'config', 'plugins', 'antigravity-pulse');
  mkdirSync(join(pluginDir, 'sidecars', 'panel', 'tests'), { recursive: true });
  mkdirSync(join(pluginDir, 'sidecars', 'panel', 'data'), { recursive: true });
  mkdirSync(join(pluginDir, 'sidecars', 'panel', 'history-v1'), { recursive: true });
  mkdirSync(join(pluginDir, '.data'), { recursive: true });
  writeFileSync(join(pluginDir, 'plugin.json'), JSON.stringify({ name: 'antigravity-pulse', version: '0.12.4' }) + '\n');
  writeFileSync(join(pluginDir, 'sidecars', 'panel', 'background-worker.mjs'), '// stale');
  writeFileSync(join(pluginDir, 'sidecars', 'panel', 'usage-disk-worker.mjs'), '// stale');
  writeFileSync(join(pluginDir, 'sidecars', 'panel', 'sidebar-preview.html'), '<html>stale</html>');
  writeFileSync(join(pluginDir, 'sidecars', 'panel', 'toolbar-preview.html'), '<html>leaked</html>');
  writeFileSync(join(pluginDir, 'sidecars', 'panel', 'tests', 'old.test.mjs'), '// leaked');
  writeFileSync(join(pluginDir, 'sidecars', 'panel', 'data', 'legacy.json'), '{"keep":true}');
  writeFileSync(join(pluginDir, 'sidecars', 'panel', 'history-v1', 'conv.json'), '{"keep":true}');
  writeFileSync(join(pluginDir, '.data', 'custom-state.json'), '{"keep":true}');
  writeFileSync(join(pluginDir, '.antigravity-pulse-update.lock'), '0');

  installDesktop({ sourceRoot, home, env: testEnv, panelOnly: true, instance: 'pro' });

  // Active runtime files & native addon are synced
  assert.equal(readFileSync(join(pluginDir, 'sidecars', 'panel', 'main.mjs'), 'utf8'), '// panel v2\n');
  assert.equal(readFileSync(join(pluginDir, 'sidecars', 'panel', 'pulse-accel.node'), 'utf8'), 'native-addon');
  assert.equal(JSON.parse(readFileSync(join(pluginDir, 'plugin.json'), 'utf8')).version, '0.12.5');
  assert.ok(existsSync(join(pluginDir, 'assets', 'logo.svg')));
  assert.ok(existsSync(join(pluginDir, 'compat', 'runtime-ui.mjs')));

  // Dev/test files, stale files, and stray inner lock are excluded/pruned
  assert.equal(existsSync(join(pluginDir, 'sidecars', 'panel', 'tests')), false);
  assert.equal(existsSync(join(pluginDir, 'sidecars', 'panel', 'toolbar-preview.html')), false);
  assert.equal(existsSync(join(pluginDir, 'sidecars', 'panel', '__pycache__')), false);
  assert.equal(existsSync(join(pluginDir, 'sidecars', 'panel', 'background-worker.mjs')), false);
  assert.equal(existsSync(join(pluginDir, 'sidecars', 'panel', 'usage-disk-worker.mjs')), false);
  assert.equal(existsSync(join(pluginDir, 'sidecars', 'panel', 'sidebar-preview.html')), false);
  assert.equal(existsSync(join(pluginDir, '.antigravity-pulse-update.lock')), false);
  assert.equal(existsSync(join(pluginDir, 'compat', 'ipc-host.cjs')), false);
  assert.equal(existsSync(join(pluginDir, 'compat', 'patch-loader.py')), false);
  assert.equal(existsSync(join(pluginDir, 'compat', 'platform_paths.py')), false);

  // User .data state and legacy private runtime dirs are strictly preserved
  assert.equal(readFileSync(join(pluginDir, '.data', 'custom-state.json'), 'utf8'), '{"keep":true}');
  assert.equal(JSON.parse(readFileSync(join(pluginDir, '.data', 'usage-accounts.local.json'), 'utf8')).acct1.email, 'a@example.test');
  assert.equal(readFileSync(join(pluginDir, 'sidecars', 'panel', 'data', 'legacy.json'), 'utf8'), '{"keep":true}');
  assert.equal(readFileSync(join(pluginDir, 'sidecars', 'panel', 'history-v1', 'conv.json'), 'utf8'), '{"keep":true}');
});

test('copyTreeFilteredSync prune handles live/broken junctions and symlinks without touching external targets', async (t) => {
  const { copyTreeFilteredSync, isReparseOrSymlink } = await import(
    pathToFileURL(join(ROOT, 'src', 'lifecycle', 'fs-helpers.ts')).href
  );
  const tmp = mkdtempSync(join(tmpdir(), 'ag-stage7-link-prune-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  const src = join(tmp, 'src');
  const dst = join(tmp, 'dst');
  const external = join(tmp, 'external');
  const externalForReplace = join(tmp, 'external-replace');
  const brokenTarget = join(tmp, 'broken-target');

  mkdirSync(join(src, 'sub'), { recursive: true });
  writeFileSync(join(src, 'main.mjs'), '// real file\n');
  writeFileSync(join(src, 'sub', 'item.mjs'), '// real sub\n');

  mkdirSync(external, { recursive: true });
  writeFileSync(join(external, 'secret.txt'), 'do-not-delete');
  mkdirSync(externalForReplace, { recursive: true });
  writeFileSync(join(externalForReplace, 'keep.txt'), 'still-intact');
  mkdirSync(brokenTarget, { recursive: true });

  mkdirSync(join(dst, 'stale-dir'), { recursive: true });
  // 1. Live junction/dir-symlink at stale path and nested inside stale dir
  symlinkSync(external, join(dst, 'stale-link'), linkType);
  symlinkSync(external, join(dst, 'stale-dir', 'nested-link'), linkType);
  // 2. Live junction/dir-symlink at expected directory path (`sub`)
  symlinkSync(externalForReplace, join(dst, 'sub'), linkType);
  // 3. Broken junction/dir-symlink at expected file path (`main.mjs`) and at stale path
  symlinkSync(brokenTarget, join(dst, 'main.mjs'), linkType);
  symlinkSync(brokenTarget, join(dst, 'broken-stale'), linkType);
  rmSync(brokenTarget, { recursive: true, force: true });

  // 4. Optional file symlink test (always runs on POSIX; runs on Windows when symlink privilege is available)
  const externalFile = join(tmp, 'external-file.txt');
  writeFileSync(externalFile, 'untouched-external-file');
  let fileSymlinkCreated = false;
  try {
    writeFileSync(join(src, 'file-target.mjs'), '// fresh file\n');
    symlinkSync(externalFile, join(dst, 'file-target.mjs'), 'file');
    fileSymlinkCreated = true;
  } catch {
    rmSync(join(src, 'file-target.mjs'), { force: true });
  }

  // Also verify single-file copy replaces a broken link at destination
  const singleSrc = join(tmp, 'plugin.json');
  const singleDst = join(tmp, 'plugin-dst.json');
  writeFileSync(singleSrc, '{"name":"antigravity-pulse"}\n');
  const brokenSingle = join(tmp, 'broken-single-target');
  mkdirSync(brokenSingle, { recursive: true });
  symlinkSync(brokenSingle, singleDst, linkType);
  rmSync(brokenSingle, { recursive: true, force: true });

  copyTreeFilteredSync(src, dst, () => false, '', { prune: true });
  copyTreeFilteredSync(singleSrc, singleDst, () => false, '', { prune: true });

  assert.equal(readFileSync(join(dst, 'main.mjs'), 'utf8'), '// real file\n');
  assert.equal(isReparseOrSymlink(join(dst, 'main.mjs')), false);
  assert.equal(readFileSync(join(dst, 'sub', 'item.mjs'), 'utf8'), '// real sub\n');
  assert.equal(isReparseOrSymlink(join(dst, 'sub')), false);
  assert.equal(readFileSync(singleDst, 'utf8'), '{"name":"antigravity-pulse"}\n');
  assert.equal(isReparseOrSymlink(singleDst), false);

  assert.equal(existsSync(join(dst, 'stale-link')), false);
  assert.equal(existsSync(join(dst, 'stale-dir')), false);
  assert.equal(isReparseOrSymlink(join(dst, 'broken-stale')), false);

  // External targets must be completely untouched
  assert.equal(readFileSync(join(external, 'secret.txt'), 'utf8'), 'do-not-delete');
  assert.equal(readFileSync(join(externalForReplace, 'keep.txt'), 'utf8'), 'still-intact');
  assert.equal(existsSync(join(externalForReplace, 'item.mjs')), false);
  if (fileSymlinkCreated) {
    assert.equal(readFileSync(join(dst, 'file-target.mjs'), 'utf8'), '// fresh file\n');
    assert.equal(isReparseOrSymlink(join(dst, 'file-target.mjs')), false);
    assert.equal(readFileSync(externalFile, 'utf8'), 'untouched-external-file');
  }
});

test('copyFileWithLockedNodeFallbackSync displaces locked Windows .node to tmpdir (with EXDEV fallback)', async (t) => {
  const { copyFileWithLockedNodeFallbackSync } = await import(
    pathToFileURL(join(ROOT, 'src', 'lifecycle', 'fs-helpers.ts')).href
  );
  const tmp = mkdtempSync(join(tmpdir(), 'ag-stage7-locked-node-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const src = join(tmp, 'src.node');
  const dst = join(tmp, 'pulse-accel.node');
  const parkDir = join(tmp, 'park');
  mkdirSync(parkDir, { recursive: true });
  writeFileSync(src, 'new-binary');
  writeFileSync(dst, 'locked-binary');

  let attempts = 0;
  copyFileWithLockedNodeFallbackSync(src, dst, {
    platform: 'win32',
    tempDir: parkDir,
    copyFile(s, d) {
      attempts += 1;
      if (attempts === 1) {
        const err = new Error('EBUSY');
        err.code = 'EBUSY';
        throw err;
      }
      writeFileSync(d, readFileSync(s));
    },
  });

  assert.equal(attempts, 2);
  assert.equal(readFileSync(dst, 'utf8'), 'new-binary');
  const parked = readdirSync(parkDir);
  assert.equal(parked.length, 1);
  assert.match(parked[0], /^ag-pulse-locked-.*-pulse-accel\.node$/);
  assert.equal(readFileSync(join(parkDir, parked[0]), 'utf8'), 'locked-binary');
  assert.equal(readdirSync(tmp).filter((name) => name.includes('.old.')).length, 0);

  // Verify EXDEV fallback renames beside dst when tmpDir is on another device
  const dst2 = join(tmp, 'pulse-accel-2.node');
  writeFileSync(dst2, 'locked-binary-2');
  let attempts2 = 0;
  let renameCalls = 0;
  copyFileWithLockedNodeFallbackSync(src, dst2, {
    platform: 'win32',
    tempDir: parkDir,
    copyFile(s, d) {
      attempts2 += 1;
      if (attempts2 === 1) {
        const err = new Error('EPERM');
        err.code = 'EPERM';
        throw err;
      }
      writeFileSync(d, readFileSync(s));
    },
    rename(oldPath, newPath) {
      renameCalls += 1;
      if (renameCalls === 1) {
        const err = new Error('EXDEV');
        err.code = 'EXDEV';
        throw err;
      }
      writeFileSync(newPath, readFileSync(oldPath));
      rmSync(oldPath);
    },
  });
  assert.equal(attempts2, 2);
  assert.equal(readFileSync(dst2, 'utf8'), 'new-binary');
  assert.equal(readdirSync(tmp).filter((name) => name.startsWith('pulse-accel-2.node.old.')).length, 1);
});

test('installDesktop preserves Python update-lock inode without unlinking it and sanitizer handles optional semicolon', async (t) => {
  const { installDesktop } = await import(pathToFileURL(join(ROOT, 'src', 'lifecycle', 'installer.ts')).href);
  const { sanitizeUsageMjs } = await import(pathToFileURL(join(ROOT, 'src', 'lifecycle', 'sanitizer.ts')).href);
  const { runManageCli } = await import(pathToFileURL(join(ROOT, 'src', 'lifecycle', 'manage-cli.ts')).href);
  const { platformPaths } = await import(pathToFileURL(join(ROOT, 'src', 'platform', 'paths.ts')).href);

  // 1. Sanitizer matches syntax-minified usage.mjs with or without trailing semicolon
  const minifiedNoSemi =
    'accounts.push({id:"all",name:"\\u5168\\u90E8\\u8D26\\u53F7 (\\u6C47\\u603B)",email:"\\u5168\\u90E8\\u8D26\\u53F7 (\\u6C47\\u603B)",active:activeScope==="all"})}';
  assert.equal(
    sanitizeUsageMjs(minifiedNoSemi),
    'accounts.push({ id: "all", name: "All Accounts (Aggregated)", email: "All Accounts (Aggregated)", active: activeScope === "all" })}',
  );

  // 2. Python update-lock.py sentinel ('0') in plugins parent is probed non-destructively (never unlinked)
  const tmp = mkdtempSync(join(tmpdir(), 'ag-stage7-lock-prefs-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const sourceRoot = join(tmp, 'source');
  const home = join(tmp, 'home');
  const testEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    APPDATA: join(home, 'AppData', 'Roaming'),
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
  };
  mkdirSync(join(sourceRoot, 'assets'), { recursive: true });
  mkdirSync(join(sourceRoot, 'compat'), { recursive: true });
  mkdirSync(join(sourceRoot, 'sidecars', 'panel'), { recursive: true });
  writeFileSync(join(sourceRoot, 'plugin.json'), JSON.stringify({ name: 'antigravity-pulse', version: '0.12.9' }) + '\n');
  writeFileSync(join(sourceRoot, 'assets', 'logo.svg'), '<svg/>');
  writeFileSync(join(sourceRoot, 'sidecars', 'panel', 'main.mjs'), '// ok\n');

  const pluginsParent = join(home, '.gemini', 'config', 'plugins');
  mkdirSync(pluginsParent, { recursive: true });
  const pyLock = join(pluginsParent, '.antigravity-pulse-update.lock');
  writeFileSync(pyLock, '0', 'utf8');

  installDesktop({ sourceRoot, home, env: testEnv, panelOnly: true, instance: 'pro' });
  assert.equal(existsSync(pyLock), true, 'Python flock sentinel file must not be unlinked');
  assert.equal(readFileSync(pyLock, 'utf8'), '0');
  assert.equal(existsSync(join(pluginsParent, '.antigravity-pulse-node.lock')), false, 'Node lock must be cleaned up');

  // 3. manage-cli debug-launch preference save preserves costCurrency, costExchangeRate, and customModelPrices
  const prefsFile = join(dirname(platformPaths({ home, env: testEnv }).settings), 'preferences.json');
  mkdirSync(dirname(prefsFile), { recursive: true });
  writeFileSync(
    prefsFile,
    JSON.stringify({
      schema: 1,
      language: 'zh-CN',
      costCurrency: 'CNY',
      costExchangeRate: 7.35,
      customModelPrices: {
        'my-model': { input: 1.5, cacheRead: 0.15, cacheWrite: 2, output: 6 },
      },
      revision: 10,
    }),
  );
  const prevEnv = {
    LOCALAPPDATA: process.env.LOCALAPPDATA,
    APPDATA: process.env.APPDATA,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_DATA_HOME: process.env.XDG_DATA_HOME,
  };
  try {
    process.env.LOCALAPPDATA = testEnv.LOCALAPPDATA;
    process.env.APPDATA = testEnv.APPDATA;
    process.env.XDG_CONFIG_HOME = testEnv.XDG_CONFIG_HOME;
    process.env.XDG_DATA_HOME = testEnv.XDG_DATA_HOME;
    runManageCli(['debug-launch', 'off', '--home', home]);
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  const savedPrefs = JSON.parse(readFileSync(prefsFile, 'utf8'));
  assert.equal(savedPrefs.language, 'zh-CN');
  assert.equal(savedPrefs.debugLaunchEnabled, false);
  assert.equal(savedPrefs.costCurrency, 'CNY');
  assert.equal(savedPrefs.costExchangeRate, 7.35);
  assert.deepEqual(savedPrefs.customModelPrices, {
    'my-model': { input: 1.5, cacheRead: 0.15, cacheWrite: 2, output: 6 },
  });
});

test('desktop lifecycle guards preserve unrelated keys, block foreign/interrupted/unknown states, and probe ASAR non-destructively', async (t) => {
  const { installDesktop, setDesktopEnabled, statusDesktop, uninstallDesktop } = await import(
    pathToFileURL(join(ROOT, 'src', 'lifecycle', 'installer.ts')).href
  );
  const { hasLegacyPreloadMarkerFromFile } = await import(
    pathToFileURL(join(ROOT, 'src', 'lifecycle', 'asar-recovery.ts')).href
  );
  const { platformPaths } = await import(pathToFileURL(join(ROOT, 'src', 'platform', 'paths.ts')).href);

  const tmp = mkdtempSync(join(tmpdir(), 'ag-stage7-guards-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const sourceRoot = join(tmp, 'source');
  const home = join(tmp, 'home');
  const testEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    APPDATA: join(home, 'AppData', 'Roaming'),
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
  };
  mkdirSync(join(sourceRoot, 'assets'), { recursive: true });
  mkdirSync(join(sourceRoot, 'compat'), { recursive: true });
  mkdirSync(join(sourceRoot, 'sidecars', 'panel'), { recursive: true });
  writeFileSync(join(sourceRoot, 'plugin.json'), JSON.stringify({ name: 'antigravity-pulse', version: '0.12.9' }) + '\n');
  writeFileSync(join(sourceRoot, 'assets', 'logo.svg'), '<svg/>');
  writeFileSync(join(sourceRoot, 'sidecars', 'panel', 'main.mjs'), '// ok\n');

  const pro = platformPaths({ home, env: testEnv });
  const appAsar = join(tmp, 'app.asar');
  const cleanAsar = buildMinimalAsar(Buffer.from('console.log("clean");'), { preloadEntry: true });
  const unknownPatchedAsar = buildMinimalAsar(
    Buffer.from('// AG_PULSE_INLINE_V1\nconsole.log("unknown");'),
    { preloadEntry: true },
  );
  writeFileSync(appAsar, cleanAsar);

  // 1. Non-allocating ASAR preload marker check
  assert.equal(hasLegacyPreloadMarkerFromFile(appAsar), false);
  const patchedProbe = join(tmp, 'patched.asar');
  writeFileSync(patchedProbe, unknownPatchedAsar);
  assert.equal(hasLegacyPreloadMarkerFromFile(patchedProbe), true);

  // 2. Refuse overwriting or uninstalling a foreign plugin directory
  mkdirSync(pro.pluginDir, { recursive: true });
  writeFileSync(join(pro.pluginDir, 'plugin.json'), JSON.stringify({ name: 'different' }));
  assert.throws(
    () => installDesktop({ sourceRoot, home, env: testEnv, appPath: appAsar, instance: 'pro' }),
    /refusing to overwrite it/,
  );
  assert.throws(
    () => uninstallDesktop({ sourceRoot, home, env: testEnv, appPath: appAsar, instance: 'pro' }),
    /refusing to overwrite it/,
  );
  rmSync(pro.pluginDir, { recursive: true, force: true });

  // 3. Preserve unrelated keys in config.json and settings.json across install/disable/uninstall
  mkdirSync(dirname(pro.pluginConfig), { recursive: true });
  mkdirSync(dirname(pro.settings), { recursive: true });
  writeFileSync(pro.pluginConfig, JSON.stringify({ other: 1, plugins: { unrelated: { enabled: true } } }));
  writeFileSync(pro.settings, JSON.stringify({ customFlag: true }));

  installDesktop({ sourceRoot, home, env: testEnv, appPath: appAsar, instance: 'pro' });
  setDesktopEnabled(false, { sourceRoot, home, env: testEnv, appPath: appAsar, instance: 'pro' });
  assert.equal(JSON.parse(readFileSync(pro.pluginConfig, 'utf8')).other, 1);
  assert.deepEqual(JSON.parse(readFileSync(pro.pluginConfig, 'utf8')).plugins.unrelated, { enabled: true });
  assert.equal(JSON.parse(readFileSync(pro.settings, 'utf8')).customFlag, true);

  // 4. Block install/uninstall when an interrupted update transaction journal exists
  const txDir = join(dirname(pro.pluginDir), '.antigravity-pulse-update-transaction');
  mkdirSync(txDir, { recursive: true });
  writeFileSync(join(txDir, 'journal.json'), JSON.stringify({ state: 'pending' }));
  assert.throws(
    () => installDesktop({ sourceRoot, home, env: testEnv, appPath: appAsar, instance: 'pro' }),
    /interrupted update requires recovery/,
  );
  assert.throws(
    () => uninstallDesktop({ sourceRoot, home, env: testEnv, appPath: appAsar, instance: 'pro' }),
    /interrupted update requires recovery/,
  );
  rmSync(txDir, { recursive: true, force: true });

  // 5. Status reports toolbarAdapterRecoverable only when backups exist and app.asar carries legacy marker
  mkdirSync(pro.backups, { recursive: true });
  assert.equal(statusDesktop({ sourceRoot, home, env: testEnv, appPath: appAsar, instance: 'pro' }).toolbarAdapterRecoverable, false);
  writeFileSync(appAsar, unknownPatchedAsar);
  assert.equal(statusDesktop({ sourceRoot, home, env: testEnv, appPath: appAsar, instance: 'pro' }).toolbarAdapterRecoverable, true);

  // 6. Refuse uninstall on unknown legacy marker changes without deleting the installed plugin dir
  assert.throws(
    () => uninstallDesktop({ sourceRoot, home, env: testEnv, appPath: appAsar, instance: 'pro' }),
    /Application changed since patching/,
  );
  assert.equal(existsSync(join(pro.pluginDir, 'plugin.json')), true);

  // Clean uninstall once app.asar is clean
  writeFileSync(appAsar, cleanAsar);
  uninstallDesktop({ sourceRoot, home, env: testEnv, appPath: appAsar, instance: 'pro' });
  assert.equal(existsSync(pro.pluginDir), false);
  assert.equal(JSON.parse(readFileSync(pro.pluginConfig, 'utf8')).other, 1);
});

test('dual-instance vertex targeting leaves Pro untouched and cross-platform install/uninstall leaves app.asar intact', async (t) => {
  const { installDesktop, setDesktopEnabled, statusDesktop, uninstallDesktop } = await import(
    pathToFileURL(join(ROOT, 'src', 'lifecycle', 'installer.ts')).href
  );
  const tmp = mkdtempSync(join(tmpdir(), 'ag-stage7-dual-plat-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const sourceRoot = join(tmp, 'source');
  mkdirSync(join(sourceRoot, 'assets'), { recursive: true });
  mkdirSync(join(sourceRoot, 'compat'), { recursive: true });
  mkdirSync(join(sourceRoot, 'sidecars', 'panel'), { recursive: true });
  mkdirSync(join(sourceRoot, '.data'), { recursive: true });
  writeFileSync(join(sourceRoot, 'plugin.json'), JSON.stringify({ name: 'antigravity-pulse', version: '0.12.9' }) + '\n');
  writeFileSync(join(sourceRoot, 'assets', 'logo.svg'), '<svg/>');
  writeFileSync(join(sourceRoot, 'sidecars', 'panel', 'main.mjs'), '// ok\n');
  writeFileSync(join(sourceRoot, '.data', 'usage-accounts.local.json'), '{"acct":{"email":"x@example.test"}}\n');

  // 1. Vertex-only lifecycle operations leave Pro untouched
  const dualHome = join(tmp, 'dual-home');
  const dualEnv = {
    ...process.env,
    HOME: dualHome,
    USERPROFILE: dualHome,
    LOCALAPPDATA: join(dualHome, 'AppData', 'Local'),
    APPDATA: join(dualHome, 'AppData', 'Roaming'),
    XDG_CONFIG_HOME: join(dualHome, '.config'),
    XDG_DATA_HOME: join(dualHome, '.local', 'share'),
  };
  mkdirSync(join(dualHome, '.antigravity-vertex', 'home'), { recursive: true });
  mkdirSync(join(dualHome, '.antigravity-vertex', 'user-data'), { recursive: true });
  const dualAsar = join(tmp, 'dual-app.asar');
  const cleanBytes = buildMinimalAsar(Buffer.from('console.log("ok");'), { preloadEntry: true });
  writeFileSync(dualAsar, cleanBytes);

  installDesktop({ sourceRoot, home: dualHome, env: dualEnv, appPath: dualAsar, instance: 'all' });
  assert.ok(existsSync(join(dualHome, '.gemini', 'config', 'plugins', 'antigravity-pulse', '.data', 'usage-accounts.local.json')));
  assert.ok(existsSync(join(dualHome, '.antigravity-vertex', 'home', '.gemini', 'config', 'plugins', 'antigravity-pulse', '.data', 'usage-accounts.local.json')));

  setDesktopEnabled(false, { sourceRoot, home: dualHome, env: dualEnv, appPath: dualAsar, instance: 'vertex' });
  let status = statusDesktop({ sourceRoot, home: dualHome, env: dualEnv, appPath: dualAsar, instance: 'all' });
  assert.equal(status.enabled, true);
  assert.equal(status.vertex.enabled, false);

  uninstallDesktop({ sourceRoot, home: dualHome, env: dualEnv, appPath: dualAsar, instance: 'vertex' });
  assert.equal(existsSync(join(dualHome, '.gemini', 'config', 'plugins', 'antigravity-pulse', 'plugin.json')), true);
  assert.equal(existsSync(join(dualHome, '.antigravity-vertex', 'home', '.gemini', 'config', 'plugins', 'antigravity-pulse')), false);

  // 2. Multi-platform install/uninstall (linux, darwin, win32) leaves app.asar byte-for-byte untouched
  for (const plat of ['linux', 'darwin', 'win32']) {
    const platHome = join(tmp, `home-${plat}`);
    const platEnv = {
      ...process.env,
      HOME: platHome,
      USERPROFILE: platHome,
      LOCALAPPDATA: join(platHome, 'AppData', 'Local'),
      APPDATA: join(platHome, 'AppData', 'Roaming'),
      XDG_CONFIG_HOME: join(platHome, '.config'),
      XDG_DATA_HOME: join(platHome, '.local', 'share'),
    };
    const platAsar = join(tmp, `app-${plat}.asar`);
    writeFileSync(platAsar, cleanBytes);

    installDesktop({ sourceRoot, home: platHome, env: platEnv, platform: plat, appPath: platAsar, instance: 'pro' });
    assert.deepEqual(readFileSync(platAsar), cleanBytes);
    uninstallDesktop({ sourceRoot, home: platHome, env: platEnv, platform: plat, appPath: platAsar, instance: 'pro' });
    assert.deepEqual(readFileSync(platAsar), cleanBytes);
    assert.equal(existsSync(join(platHome, '.gemini', 'config', 'plugins', 'antigravity-pulse')), false);
  }
});

test('CLI lifecycle quoting, validation, lock guard, and user-replaced statusLine preservation', async (t) => {
  const { buildCliStatusCommand, cliLifecyclePaths, installCli, uninstallCli } = await import(
    pathToFileURL(join(ROOT, 'src', 'lifecycle', 'cli-installer.ts')).href
  );

  // 1. POSIX quoting & Windows quote-free UTF-16LE -EncodedCommand + validation
  const posixCmd = buildCliStatusCommand('/usr/bin/node', "/tmp/it's a dir/statusline.mjs", 'zh-CN', 'linux');
  assert.equal(posixCmd, "/usr/bin/node '/tmp/it'\"'\"'s a dir/statusline.mjs' --language zh-CN");

  const winCmd = buildCliStatusCommand('C:\\Program Files\\node.exe', "C:\\Users\\O'Brien\\statusline.mjs", 'en', 'win32');
  assert.match(winCmd, /^powershell\.exe -NoProfile -NonInteractive -EncodedCommand [A-Za-z0-9+/=]+$/);
  const decodedWin = Buffer.from(winCmd.split(' ').pop(), 'base64').toString('utf16le');
  assert.match(decodedWin, /UTF8Encoding/);
  assert.ok(decodedWin.includes("C:\\Users\\O''Brien\\statusline.mjs"));
  assert.ok(decodedWin.includes('--language en'));

  assert.throws(() => buildCliStatusCommand('/usr/bin/node', '/tmp/s.mjs', 'fr', 'linux'), /en or zh-CN/);
  assert.throws(() => buildCliStatusCommand('C:\\node\n.exe', 'C:\\s.mjs', undefined, 'win32'), /control characters/);
  assert.throws(() => buildCliStatusCommand('C:\\node.exe', 'C:\\s\0.mjs', undefined, 'win32'), /control characters/);

  const home = mkdtempSync(join(tmpdir(), 'ag-stage7-cli-edge-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const paths = cliLifecyclePaths(home);

  // 2. Rejects foreign runtimeRoot without valid installation.json
  mkdirSync(paths.runtimeRoot, { recursive: true });
  writeFileSync(join(paths.runtimeRoot, 'installation.json'), JSON.stringify({ name: 'other-tool' }));
  assert.throws(() => installCli(ROOT, home, process.execPath), /not our installation/);
  rmSync(paths.runtimeRoot, { recursive: true, force: true });

  // 3. Rejects invalid non-object JSON (array) in settings.json
  mkdirSync(paths.base, { recursive: true });
  writeFileSync(paths.settings, '[]');
  assert.throws(() => installCli(ROOT, home, process.execPath), /JSON object/);
  rmSync(paths.settings, { force: true });

  // 4. Rejects operation while active .antigrative-dashboard.lock exists
  const lockFile = join(paths.base, '.antigrative-dashboard.lock');
  writeFileSync(lockFile, '');
  assert.throws(() => installCli(ROOT, home, process.execPath), /Another CLI lifecycle operation is active/);
  rmSync(lockFile, { force: true });

  // 5. Preserves user-replaced statusLine on uninstall
  installCli(ROOT, home, process.execPath, 'en');
  const userCustom = { type: 'command', command: 'echo user-replaced', enabled: true };
  writeFileSync(paths.settings, JSON.stringify({ statusLine: userCustom }));
  uninstallCli(home);
  assert.deepEqual(JSON.parse(readFileSync(paths.settings, 'utf8')).statusLine, userCustom);
  assert.equal(existsSync(paths.runtimeRoot), false);
});

test('IDE lifecycle validation, identity alignment, and temp-dir unpacked VSIX runtime smoke test', async (t) => {
  const { IDE_DEBUG_ARGS, resolveIdeApplication } = await import(
    pathToFileURL(join(ROOT, 'src', 'lifecycle', 'ide-installer.ts')).href
  );
  const { DEBUG_LAUNCH_FLAGS } = await import(
    pathToFileURL(join(ROOT, 'src', 'lifecycle', 'debug-launch.ts')).href
  );
  const { packageIdeVsix } = await import(
    pathToFileURL(join(ROOT, 'src', 'lifecycle', 'packager.ts')).href
  );
  const manifest = await import(pathToFileURL(join(ROOT, 'src', 'platform', 'manifest.ts')).href);

  assert.deepEqual(IDE_DEBUG_ARGS, DEBUG_LAUNCH_FLAGS);

  const idePkg = JSON.parse(readFileSync(join(ROOT, 'ide', 'package.json'), 'utf8'));
  const expectedId = `${idePkg.publisher}.${idePkg.name}`;
  assert.equal(expectedId, 'shzbz.antigrative-dashboard-ide');
  assert.equal(manifest.IDE_EXTENSION_ID, expectedId);
  assert.ok(readFileSync(join(ROOT, 'ide', 'main.mjs'), 'utf8').includes(expectedId));

  const tmp = mkdtempSync(join(tmpdir(), 'ag-stage7-ide-vsix-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  // 1. resolveIdeApplication guards
  const fakeDir = join(tmp, 'app-dir');
  mkdirSync(fakeDir, { recursive: true });
  assert.throws(() => resolveIdeApplication(fakeDir), /not its directory/);

  const wrongIdeExe = join(tmp, 'wrong-ide', 'code.exe');
  mkdirSync(join(dirname(wrongIdeExe), 'resources', 'app', 'out'), { recursive: true });
  writeFileSync(wrongIdeExe, '');
  writeFileSync(join(dirname(wrongIdeExe), 'resources', 'app', 'product.json'), JSON.stringify({ applicationName: 'vscode' }));
  writeFileSync(join(dirname(wrongIdeExe), 'resources', 'app', 'out', 'cli.js'), '');
  assert.throws(() => resolveIdeApplication(wrongIdeExe), /standalone Antigravity IDE only/);

  const validIdeExe = join(tmp, 'ag-ide', 'antigravity.exe');
  mkdirSync(join(dirname(validIdeExe), 'resources', 'app', 'out'), { recursive: true });
  writeFileSync(validIdeExe, '');
  writeFileSync(join(dirname(validIdeExe), 'resources', 'app', 'product.json'), JSON.stringify({ applicationName: 'antigravity-ide' }));
  writeFileSync(join(dirname(validIdeExe), 'resources', 'app', 'out', 'cli.js'), '');
  assert.equal(resolveIdeApplication(validIdeExe).executable, validIdeExe);

  // 2. Unpack freshly built VSIX into temp dir (never touching repo tree) and smoke-test all runtime imports
  const vsixPath = join(tmp, 'test.vsix');
  packageIdeVsix(ROOT, vsixPath);
  const entries = readZipArchive(readFileSync(vsixPath));
  const unpackDir = join(tmp, 'unpacked');
  for (const [entryName, entry] of entries) {
    const outPath = join(unpackDir, ...entryName.split('/'));
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, entry.readBytes());
  }

  const extRoot = join(unpackDir, 'extension');
  const importProbe = [
    "import { createRequire } from 'node:module';",
    "import { pathToFileURL } from 'node:url';",
    "import { join } from 'node:path';",
    'const extRoot = process.argv[1];',
    "for (const rel of ['sidecars/panel/store.mjs', 'sidecars/panel/usage.mjs', 'ide/client.mjs', 'ide/runtime.mjs']) {",
    '  await import(pathToFileURL(join(extRoot, rel)).href);',
    '}',
    'const require = createRequire(import.meta.url);',
    "const Module = require('node:module');",
    'const origLoad = Module._load;',
    "Module._load = (req, parent, isMain) => (req === 'vscode' ? {} : origLoad.call(Module, req, parent, isMain));",
    "const ext = require(join(extRoot, 'ide/extension.cjs'));",
    "if (typeof ext.activate !== 'function') throw new Error('activate export missing');",
    "console.log('VSIX_IMPORTS_OK');",
  ].join('\n');
  const probeOut = execFileSync(process.execPath, ['--input-type=module', '-e', importProbe, extRoot], {
    cwd: unpackDir,
    encoding: 'utf8',
  });
  assert.match(probeOut, /VSIX_IMPORTS_OK/);

  const launchRes = spawnSync(process.execPath, [join(extRoot, 'ide', 'launch.mjs')], {
    cwd: unpackDir,
    encoding: 'utf8',
  });
  assert.notEqual(launchRes.status, 0);
  assert.match(launchRes.stderr, /Usage: node ide\/launch\.mjs --exe/);
  assert.doesNotMatch(launchRes.stderr, /ERR_MODULE_NOT_FOUND/);

  const mainRes = spawnSync(process.execPath, [join(extRoot, 'ide', 'main.mjs')], {
    cwd: unpackDir,
    encoding: 'utf8',
    env: { ...process.env, AG_PULSE_IDE_PROFILE: '' },
  });
  assert.notEqual(mainRes.status, 0);
  assert.match(mainRes.stderr, /IDE profile is required/);
  assert.doesNotMatch(mainRes.stderr, /ERR_MODULE_NOT_FOUND/);
});
