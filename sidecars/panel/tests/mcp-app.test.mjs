import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createPulseMcpHandler } from '../../../mcp/server.mjs';
import {
  App as Sep1865App,
  LATEST_PROTOCOL_VERSION,
  PostMessageTransport,
  Sep1865RpcError,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
  getDocumentTheme,
} from '../../../src/ui/mcp-usage-app/sep1865-client.ts';
import { UsageLedger } from '../usage.mjs';
import { createSidecarProxy } from '../../../src/mcp/sidecar-proxy.ts';
import { createPulseMcpBackend } from '../../../src/mcp/tools.ts';
import { PulseIpcServer } from '../../../src/telemetry/runtime/pulse-ipc-server.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SERVER_PATH = join(ROOT, 'mcp', 'server.mjs');
const USAGE_RESOURCE_URI = 'ui://antigravity-pulse/usage.html';
const MCP_APP_MIME = 'text/html;profile=mcp-app';

function createStdioMcpClient(t) {
  const tempRoot = mkdtempSync(join(tmpdir(), 'ag-mcp-app-test-'));
  const home = join(tempRoot, 'home');
  const dataDir = join(tempRoot, 'data');
  mkdirSync(home, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const child = spawn(process.execPath, [SERVER_PATH], {
    cwd: ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      LOCALAPPDATA: join(home, 'AppData', 'Local'),
      APPDATA: join(home, 'AppData', 'Roaming'),
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_DATA_HOME: join(home, '.local', 'share'),
      ANTIGRAVITY_EXECUTABLE_DATA_DIR: dataDir,
      ANTIGRAVITY_LS_ADDRESS: '',
      ANTIGRAVITY_CSRF_TOKEN: '',
    },
  });

  const pending = new Map();
  const stderrChunks = [];
  const invalidStdoutLines = [];
  let nextId = 1;

  child.stderr.on('data', (chunk) => {
    stderrChunks.push(chunk.toString('utf8'));
  });

  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      invalidStdoutLines.push(line);
      return;
    }
    if (msg && Object.prototype.hasOwnProperty.call(msg, 'id') && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      entry.resolve(msg);
    }
  });

  child.on('exit', (code, signal) => {
    for (const [, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(
        new Error(
          `MCP server exited prematurely (code=${code}, signal=${signal}). stderr:\n${stderrChunks.join('')}`,
        ),
      );
    }
    pending.clear();
  });

  t.after(async () => {
    rl.close();
    if (!child.killed) {
      child.stdin.end();
      await new Promise((resolveExit) => {
        const killTimer = setTimeout(() => {
          try {
            child.kill();
          } catch {}
          resolveExit();
        }, 1500);
        child.once('exit', () => {
          clearTimeout(killTimer);
          resolveExit();
        });
      });
    }
    rmSync(tempRoot, { recursive: true, force: true });
  });

  function sendRaw(payload) {
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  function request(method, params = undefined, timeoutMs = 15000) {
    const id = nextId++;
    const payload = { jsonrpc: '2.0', id, method };
    if (params !== undefined) payload.params = params;
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectReq(
          new Error(`Timed out waiting for ${method} (id=${id}). stderr:\n${stderrChunks.join('')}`),
        );
      }, timeoutMs);
      pending.set(id, { resolve: resolveReq, reject: rejectReq, timer });
      sendRaw(payload);
    });
  }

  function notify(method, params = undefined) {
    const payload = { jsonrpc: '2.0', method };
    if (params !== undefined) payload.params = params;
    sendRaw(payload);
  }

  return {
    request,
    notify,
    getInvalidStdoutLines: () => [...invalidStdoutLines],
    getStderr: () => stderrChunks.join(''),
  };
}

test('MCP server stdio handshake, tool metadata, UI resource, and actions work end-to-end', async (t) => {
  const client = createStdioMcpClient(t);

  // 1. initialize + notifications/initialized + ping
  const initRes = await client.request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {
      extensions: {
        'io.modelcontextprotocol/ui': { mimeTypes: [MCP_APP_MIME] },
        'com.google.antigravity/ui': {},
      },
    },
    clientInfo: { name: 'mcp-app-test', version: '1.0.0' },
  });
  assert.equal(initRes.error, undefined, `initialize failed: ${JSON.stringify(initRes.error)}`);
  assert.equal(initRes.result.protocolVersion, '2025-06-18');
  assert.ok(initRes.result.capabilities?.tools, 'initialize must advertise tools capability');
  assert.ok(initRes.result.capabilities?.resources, 'initialize must advertise resources capability');

  client.notify('notifications/initialized', {});
  client.notify('notifications/unknown_noop', { ignore: true });

  const pingRes = await client.request('ping');
  assert.equal(pingRes.error, undefined, `ping failed: ${JSON.stringify(pingRes.error)}`);
  assert.deepEqual(pingRes.result, {});

  // 2. tools/list surface and MCP App metadata
  const toolsRes = await client.request('tools/list');
  assert.equal(toolsRes.error, undefined);
  const tools = toolsRes.result?.tools ?? [];
  const toolNames = tools.map((item) => item.name).sort();
  assert.deepEqual(toolNames, [
    'get_quota_and_session',
    'open_usage_dashboard',
    'pulse_usage_action',
    'query_usage_stats',
  ]);

  const openTool = tools.find((item) => item.name === 'open_usage_dashboard');
  assert.equal(openTool._meta?.ui?.resourceUri, USAGE_RESOURCE_URI);
  const entrypoints = openTool._meta?.['com.google.antigravity/ui']?.entrypoints ?? [];
  assert.ok(
    entrypoints.some((ep) => ep && ep.type === 'global' && ep.title === 'Token Usage'),
    `Expected global Token Usage entrypoint, got ${JSON.stringify(entrypoints)}`,
  );
  assert.deepEqual(openTool.inputSchema?.required ?? [], []);

  const actionTool = tools.find((item) => item.name === 'pulse_usage_action');
  assert.deepEqual(actionTool._meta?.ui?.visibility, ['app']);

  // 3. resources/list and resources/read for single-file usage HTML
  const resourcesRes = await client.request('resources/list');
  assert.equal(resourcesRes.error, undefined);
  const usageResource = (resourcesRes.result?.resources ?? []).find(
    (item) => item.uri === USAGE_RESOURCE_URI,
  );
  assert.ok(usageResource, `Expected ${USAGE_RESOURCE_URI} in resources/list`);
  assert.equal(usageResource.mimeType, MCP_APP_MIME);

  const readRes = await client.request('resources/read', { uri: USAGE_RESOURCE_URI });
  assert.equal(readRes.error, undefined);
  const contentItem = readRes.result?.contents?.[0];
  assert.ok(contentItem, 'resources/read must return at least one content item');
  assert.equal(contentItem.uri, USAGE_RESOURCE_URI);
  assert.equal(contentItem.mimeType, MCP_APP_MIME);
  assert.equal(typeof contentItem.text, 'string');
  const htmlBytes = Buffer.byteLength(contentItem.text, 'utf8');
  assert.ok(htmlBytes > 0, 'usage.html must be non-empty');
  assert.ok(
    htmlBytes < 450 * 1024,
    `usage.html must stay compact (< 450 KiB after zero-dep SEP-1865 + minification), got ${htmlBytes} bytes`,
  );
  assert.match(contentItem.text, /<!doctype html>/i);
  assert.doesNotMatch(contentItem.text, /<script\b[^>]*\bsrc\s*=/i);
  assert.doesNotMatch(contentItem.text, /<link\b[^>]*\bhref\s*=/i);

  // 4. open_usage_dashboard with empty arguments {}
  const openRes = await client.request('tools/call', {
    name: 'open_usage_dashboard',
    arguments: {},
  });
  assert.equal(openRes.error, undefined);
  assert.notEqual(openRes.result?.isError, true);
  assert.ok(openRes.result?.content?.[0]?.text?.length > 0);
  assert.equal(openRes.result?.structuredContent?.ok, true);
  assert.ok(
    openRes.result.structuredContent.deferred === true ||
      Boolean(openRes.result.structuredContent.initial?.usage),
    'open_usage_dashboard must return initial payload or deferred: true',
  );

  // 5. query_usage_stats
  const statsRes = await client.request('tools/call', {
    name: 'query_usage_stats',
    arguments: { period: 'month', dimension: 'model' },
  });
  assert.equal(statsRes.error, undefined);
  assert.notEqual(statsRes.result?.isError, true);
  assert.ok(statsRes.result?.content?.[0]?.text?.length > 0);
  assert.equal(typeof statsRes.result?.structuredContent, 'object');

  // 6. get_quota_and_session
  const quotaRes = await client.request('tools/call', {
    name: 'get_quota_and_session',
    arguments: {},
  });
  assert.equal(quotaRes.error, undefined);
  assert.notEqual(quotaRes.result?.isError, true);
  assert.ok(quotaRes.result?.content?.[0]?.text?.length > 0);
  assert.equal(typeof quotaRes.result?.structuredContent, 'object');
  assert.ok('connection' in quotaRes.result.structuredContent);

  // 7. pulse_usage_action: get_snapshot, preferences round-trip, manual usage CRUD, get_accounts
  const snapRes = await client.request('tools/call', {
    name: 'pulse_usage_action',
    arguments: { action: 'get_snapshot', payload: {} },
  });
  assert.equal(snapRes.error, undefined);
  assert.notEqual(snapRes.result?.isError, true);
  assert.equal(snapRes.result?.structuredContent?.ok, true);
  assert.ok(snapRes.result?.structuredContent?.data?.usage);
  assert.ok(snapRes.result?.structuredContent?.data?.preferences);
  assert.ok(snapRes.result?.structuredContent?.data?.theme);

  const setPrefRes = await client.request('tools/call', {
    name: 'pulse_usage_action',
    arguments: {
      action: 'set_preferences',
      payload: { language: 'en', usageFontScale: 1.05 },
    },
  });
  assert.equal(setPrefRes.error, undefined);
  assert.notEqual(setPrefRes.result?.isError, true, JSON.stringify(setPrefRes.result));
  assert.equal(setPrefRes.result?.structuredContent?.ok, true);

  const getPrefRes = await client.request('tools/call', {
    name: 'pulse_usage_action',
    arguments: { action: 'get_preferences' },
  });
  assert.equal(getPrefRes.error, undefined);
  assert.notEqual(getPrefRes.result?.isError, true, JSON.stringify(getPrefRes.result));
  assert.equal(getPrefRes.result?.structuredContent?.ok, true);
  assert.equal(getPrefRes.result?.structuredContent?.data?.language, 'en');
  assert.equal(getPrefRes.result?.structuredContent?.data?.usageFontScale, 1.05);

  const accountsRes = await client.request('tools/call', {
    name: 'pulse_usage_action',
    arguments: { action: 'get_accounts' },
  });
  assert.equal(accountsRes.error, undefined);
  assert.notEqual(accountsRes.result?.isError, true);
  assert.equal(accountsRes.result?.structuredContent?.ok, true);

  const addManualRes = await client.request('tools/call', {
    name: 'pulse_usage_action',
    arguments: {
      action: 'add_manual_usage',
      payload: {
        model: 'Gemini 2.5 Pro',
        prompt: 1200,
        output: 300,
        projectName: 'mcp-test-project',
        note: 'automated-test',
        timestamp: Date.now(),
      },
    },
  });
  assert.equal(addManualRes.error, undefined);
  assert.notEqual(addManualRes.result?.isError, true);
  assert.equal(addManualRes.result?.structuredContent?.ok, true);

  const snapAfterAdd = await client.request('tools/call', {
    name: 'pulse_usage_action',
    arguments: { action: 'get_snapshot', payload: {} },
  });
  const manualEntries = snapAfterAdd.result?.structuredContent?.data?.usage?.manualEntries ?? [];
  const added = manualEntries.find((entry) => entry.note === 'automated-test');
  assert.ok(added?.id, `Expected manual usage entry in snapshot, got ${JSON.stringify(manualEntries)}`);

  const delManualRes = await client.request('tools/call', {
    name: 'pulse_usage_action',
    arguments: {
      action: 'delete_manual_usage',
      payload: { id: added.id, scope: added.account || '' },
    },
  });
  assert.equal(delManualRes.error, undefined);
  assert.notEqual(delManualRes.result?.isError, true);
  assert.equal(delManualRes.result?.structuredContent?.ok, true);

  const snapAfterDel = await client.request('tools/call', {
    name: 'pulse_usage_action',
    arguments: { action: 'get_snapshot', payload: {} },
  });
  const remaining = snapAfterDel.result?.structuredContent?.data?.usage?.manualEntries ?? [];
  assert.equal(
    remaining.some((entry) => entry.id === added.id),
    false,
    'Deleted manual usage entry should no longer appear in snapshot',
  );

  // Unknown action returns structured isError
  const badActionRes = await client.request('tools/call', {
    name: 'pulse_usage_action',
    arguments: { action: 'nonexistent_action_xyz' },
  });
  assert.equal(badActionRes.error, undefined);
  assert.equal(badActionRes.result?.isError, true);
  assert.equal(badActionRes.result?.structuredContent?.ok, false);

  // Strict stdout hygiene: zero non-JSON lines emitted to stdout
  assert.deepEqual(client.getInvalidStdoutLines(), []);
});

function createIsolatedPaths(rootDir) {
  const home = join(rootDir, 'home');
  const data = join(rootDir, 'data');
  const settings = join(rootDir, 'settings', 'settings.json');
  const pluginConfig = join(rootDir, 'plugin', 'config.json');
  mkdirSync(home, { recursive: true });
  mkdirSync(data, { recursive: true });
  mkdirSync(dirname(settings), { recursive: true });
  mkdirSync(dirname(pluginConfig), { recursive: true });
  return {
    home,
    local: data,
    config: dirname(settings),
    profile: join(rootDir, 'mcp-test-profile'),
    log: join(data, 'pulse.log'),
    logCandidates: [],
    settings,
    backups: join(data, 'backups'),
    appAsar: '',
    pluginDir: join(rootDir, 'plugin'),
    pluginConfig,
    data,
    isIsolatedVertex: false,
  };
}

test('initialize, tools/list, and resources/list load zero heavy modules; open_usage_dashboard & query_usage_stats avoid MetricsStore', async (t) => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'ag-mcp-lazy-'));
  t.after(() => rmSync(tempRoot, { recursive: true, force: true }));
  const paths = createIsolatedPaths(tempRoot);

  const script = `
    import { registerHooks } from 'node:module';
    const loadedUrls = [];
    registerHooks({
      resolve(specifier, context, nextResolve) {
        const res = nextResolve(specifier, context);
        if (!res.url.startsWith('node:')) loadedUrls.push(res.url);
        return res;
      },
    });
    const { createPulseMcpHandler } = await import(${JSON.stringify(pathToFileURL(SERVER_PATH).href)});
    const handler = createPulseMcpHandler({
      paths: ${JSON.stringify(paths)},
      readTheme: async () => ({}),
      idleDisposeMs: 0,
    });
    const initRes = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {} },
    });
    await handler.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const toolsRes = await handler.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const resourcesRes = await handler.handleMessage({ jsonrpc: '2.0', id: 3, method: 'resources/list' });
    const afterDiscovery = [...loadedUrls];

    const openRes = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'open_usage_dashboard', arguments: {} },
    });
    const statsModelRes = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'query_usage_stats', arguments: { period: 'month', dimension: 'model' } },
    });
    const statsProjectRes = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'query_usage_stats', arguments: { period: 'month', dimension: 'project' } },
    });
    const afterUsageCalls = [...loadedUrls];

    handler.dispose();
    console.log(JSON.stringify({
      initOk: !initRes.error,
      toolCount: toolsRes.result?.tools?.length ?? 0,
      resourceCount: resourcesRes.result?.resources?.length ?? 0,
      openOk: openRes.result?.structuredContent?.ok === true,
      statsModelOk: statsModelRes.result?.structuredContent?.ok === true,
      statsProjectOk: statsProjectRes.result?.structuredContent?.ok === true,
      afterDiscovery,
      afterUsageCalls,
    }));
  `;

  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT,
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: paths.home,
      USERPROFILE: paths.home,
      ANTIGRAVITY_EXECUTABLE_DATA_DIR: paths.data,
      PULSE_DISABLE_NATIVE_ACCEL: '1',
    },
  });
  assert.equal(res.status, 0, `Child failed: ${res.stderr}`);
  const summary = JSON.parse(res.stdout.trim().split(/\r?\n/).pop());
  assert.equal(summary.initOk, true);
  assert.equal(summary.toolCount, 4);
  assert.equal(summary.resourceCount, 1);
  assert.equal(summary.openOk, true);
  assert.equal(summary.statsModelOk, true);
  assert.equal(summary.statsProjectOk, true);

  const heavyOnDiscovery = summary.afterDiscovery.filter((u) =>
    /(?:usage|store|preferences|host-theme|local-conversations|platform)\.(?:mjs|ts)$/i.test(u),
  );
  assert.deepEqual(
    heavyOnDiscovery,
    [],
    `initialize/tools/list/resources/list must not load heavy modules, got: ${JSON.stringify(heavyOnDiscovery)}`,
  );

  const storeLoadedDuringUsage = summary.afterUsageCalls.filter((u) =>
    /(?:^|\/)store\.mjs$|telemetry\/store\/index\.ts$/i.test(u),
  );
  assert.deepEqual(
    storeLoadedDuringUsage,
    [],
    `open_usage_dashboard and query_usage_stats must not load/instantiate MetricsStore, got: ${JSON.stringify(storeLoadedDuringUsage)}`,
  );
});

test('open_usage_dashboard resolves active account from ledger without MetricsStore', async (t) => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'ag-mcp-account-'));
  t.after(() => rmSync(tempRoot, { recursive: true, force: true }));
  const paths = createIsolatedPaths(tempRoot);
  const ledger = new UsageLedger(join(paths.data, 'usage-v1'));
  const scopeHash = createHash('sha256').update('mcp-local-user@example.test').digest('hex');
  await ledger.registerAccount(scopeHash, { email: 'mcp-local-user@example.test', name: 'MCP Local', primary: true });
  await ledger.setActiveLocalAccount(scopeHash);

  const handler = createPulseMcpHandler({
    paths,
    ledger,
    readTheme: async () => ({}),
    idleDisposeMs: 0,
  });
  t.after(() => handler.dispose());

  const openRes = await handler.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'open_usage_dashboard', arguments: {} },
  });
  assert.equal(openRes.error, undefined);
  assert.equal(openRes.result?.structuredContent?.ok, true);
  const usageSnap = openRes.result?.structuredContent?.initial?.usage;
  assert.equal(usageSnap?.recordingAccount, scopeHash);
  assert.equal(usageSnap?.activeAccount, scopeHash);
});

test('idle teardown skips while in-flight, disposes caches after idleDisposeMs, and re-initializes cleanly on subsequent calls', async (t) => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'ag-mcp-idle-'));
  t.after(() => rmSync(tempRoot, { recursive: true, force: true }));
  const paths = createIsolatedPaths(tempRoot);

  // 1. In-flight guard & dispose verification using injected doubles
  let storeDisposes = 0;
  let usageDisposes = 0;
  let releaseSnapshot;
  const snapshotGate = new Promise((resolveGate) => {
    releaseSnapshot = resolveGate;
  });

  const fakeStore = {
    identity: null,
    epoch: 0,
    localFallbackActive: false,
    usagePersistenceError: false,
    rawSummaries: null,
    setModelTimelineEnabled() {},
    async snapshot() {
      await snapshotGate;
      return {
        connection: 'offline',
        source: 'test',
        error: null,
        sessionError: null,
        quotaUpdatedAt: null,
        serverTime: new Date().toISOString(),
        groups: [],
        speed: null,
        conversations: [],
        persistenceError: null,
      };
    },
    dispose() {
      storeDisposes += 1;
    },
  };
  const fakeUsage = {
    viewScope: 'all',
    dispose() {
      usageDisposes += 1;
    },
  };
  const fakeLedger = {
    timeZone: 'Asia/Shanghai',
    cache: { stale: true },
    fileIndex: new Map([['a', new Map()]]),
    metaCache: {},
    ownershipCache: {},
    dirtyRelPaths: new Set(),
    projectDirtyRelPaths: new Set(),
    keyVersions: new Map(),
    clearCaches() {
      this.cache = null;
      this.fileIndex.clear();
      this.metaCache = null;
      this.ownershipCache = null;
      this.dirtyRelPaths.clear();
      this.projectDirtyRelPaths.clear();
      this.keyVersions.clear();
    },
    async summary() {
      return {
        today: '2026-11-27',
        todayTokens: 0,
        weekTokens: 0,
        monthTokens: 0,
        totalTokens: 0,
        requests: 0,
        unknownTokens: 0,
        unknownRequests: 0,
        partialRequests: 0,
        unreadableFiles: 0,
        days: [],
        manualEntries: [],
        userMeta: {},
        updatedAt: new Date().toISOString(),
      };
    },
    async getAccounts() {
      return [];
    },
    async getActiveLocalAccount() {
      return null;
    },
  };

  const spyHandler = createPulseMcpHandler({
    paths,
    store: fakeStore,
    usage: fakeUsage,
    ledger: fakeLedger,
    readTheme: async () => ({}),
    idleDisposeMs: 40,
  });
  t.after(() => spyHandler.dispose());

  const inFlightReq = spyHandler.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'get_quota_and_session', arguments: {} },
  });

  await delay(90);
  assert.equal(storeDisposes, 0, 'Idle teardown must NOT fire while a tool call is in-flight');
  assert.equal(usageDisposes, 0, 'Idle teardown must NOT dispose usage while in-flight');

  releaseSnapshot();
  const inFlightRes = await inFlightReq;
  assert.equal(inFlightRes.error, undefined);
  assert.equal(inFlightRes.result?.structuredContent?.connection, 'offline');

  await delay(90);
  assert.equal(storeDisposes, 1, 'Idle teardown should dispose store after idleDisposeMs');
  assert.equal(usageDisposes, 1, 'Idle teardown should dispose usage after idleDisposeMs');
  assert.equal(fakeLedger.cache, null, 'Idle teardown should clear ledger in-memory cache');
  assert.equal(fakeLedger.fileIndex.size, 0, 'Idle teardown should clear ledger fileIndex');

  // 2. Real backend caches re-initialize transparently after idle teardown
  const realHandler = createPulseMcpHandler({
    paths,
    readTheme: async () => ({}),
    idleDisposeMs: 35,
  });
  t.after(() => realHandler.dispose());

  const firstOpen = await realHandler.handleMessage({
    jsonrpc: '2.0',
    id: 10,
    method: 'tools/call',
    params: { name: 'open_usage_dashboard', arguments: {} },
  });
  assert.equal(firstOpen.result?.structuredContent?.ok, true);

  await delay(85);

  const secondOpen = await realHandler.handleMessage({
    jsonrpc: '2.0',
    id: 11,
    method: 'tools/call',
    params: { name: 'open_usage_dashboard', arguments: {} },
  });
  assert.equal(secondOpen.error, undefined);
  assert.equal(secondOpen.result?.structuredContent?.ok, true);
  assert.ok(secondOpen.result?.structuredContent?.initial?.usage);

  const afterStats = await realHandler.handleMessage({
    jsonrpc: '2.0',
    id: 12,
    method: 'tools/call',
    params: { name: 'query_usage_stats', arguments: { period: 'month', dimension: 'model' } },
  });
  assert.equal(afterStats.error, undefined);
  assert.equal(afterStats.result?.structuredContent?.ok, true);

  realHandler.dispose();
  realHandler.dispose();
});

test('sep1865-client handles PostMessage handshake, tools/call correlation, notifications, ping/teardown, and close', async () => {
  const listeners = new Set();
  const sentMessages = [];
  const hostSource = { role: 'host-window' };
  const foreignSource = { role: 'other-window' };

  const listenerTarget = {
    addEventListener(type, fn) {
      if (type === 'message') listeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === 'message') listeners.delete(fn);
    },
  };

  const dispatchFromHost = (data, source = hostSource) => {
    for (const fn of [...listeners]) {
      fn({ data, source });
    }
  };

  const eventTarget = {
    postMessage(message, targetOrigin) {
      assert.equal(targetOrigin, '*');
      sentMessages.push(message);
      if (message.method === 'ui/initialize') {
        queueMicrotask(() => {
          dispatchFromHost({
            jsonrpc: '2.0',
            id: message.id,
            result: {
              protocolVersion: LATEST_PROTOCOL_VERSION,
              hostInfo: { name: 'TestHost', version: '1.0.0' },
              hostCapabilities: { serverTools: {} },
              hostContext: { theme: 'dark', locale: 'zh-CN' },
            },
          });
        });
      }
    },
  };

  const transport = new PostMessageTransport(eventTarget, hostSource, listenerTarget);
  const app = new Sep1865App({ name: 'Antigrative Dashboard', version: '0.12.9' }, {}, { autoResize: false });

  const events = [];
  let contextDuringCallback;
  app.ontoolinput = (params) => events.push(['input', params]);
  app.ontoolinputpartial = (params) => events.push(['partial', params]);
  app.ontoolresult = (result) => events.push(['result', result]);
  app.ontoolcancelled = (params) => events.push(['cancelled', params]);
  app.onhostcontextchanged = (ctx) => {
    contextDuringCallback = app.getHostContext();
    events.push(['context', ctx]);
  };
  app.onteardown = async (params) => {
    events.push(['teardown', params]);
    return { cleaned: true };
  };

  await app.connect(transport);
  assert.equal(listeners.size, 1);
  assert.equal(sentMessages[0].method, 'ui/initialize');
  assert.deepEqual(sentMessages[0].params, {
    appCapabilities: {},
    appInfo: { name: 'Antigrative Dashboard', version: '0.12.9' },
    protocolVersion: LATEST_PROTOCOL_VERSION,
  });
  assert.equal(sentMessages[1].method, 'ui/notifications/initialized');
  assert.equal(sentMessages[1].id, undefined);
  assert.deepEqual(app.getHostVersion(), { name: 'TestHost', version: '1.0.0' });
  assert.deepEqual(app.getHostCapabilities(), { serverTools: {} });
  assert.deepEqual(app.getHostContext(), { theme: 'dark', locale: 'zh-CN' });

  // Ignore messages from unknown sources or non-JSON-RPC payloads
  dispatchFromHost({ jsonrpc: '2.0', method: 'ui/notifications/tool-cancelled', params: { reason: 'spoof' } }, foreignSource);
  dispatchFromHost({ type: 'unrelated-postmessage' }, hostSource);
  assert.equal(events.length, 0);

  // Out-of-order concurrent tools/call correlation + JSON-RPC error rejection
  const callA = app.callServerTool({ name: 'pulse_usage_action', arguments: { action: 'get_preferences' } });
  const callB = app.callServerTool({ name: 'pulse_usage_action', arguments: { action: 'bad_action' } });
  const reqA = sentMessages[2];
  const reqB = sentMessages[3];
  assert.equal(reqA.method, 'tools/call');
  assert.equal(reqB.method, 'tools/call');
  assert.notEqual(reqA.id, reqB.id);

  // Resolve B with error first, then A with success
  dispatchFromHost({
    jsonrpc: '2.0',
    id: reqB.id,
    error: { code: -32602, message: 'Unknown action', data: { field: 'action' } },
  });
  dispatchFromHost({
    jsonrpc: '2.0',
    id: reqA.id,
    result: { structuredContent: { ok: true, data: { language: 'zh-CN' } } },
  });

  await assert.rejects(
    callB,
    (err) => err instanceof Sep1865RpcError && err.code === -32602 && err.message === 'Unknown action',
  );
  assert.deepEqual(await callA, { structuredContent: { ok: true, data: { language: 'zh-CN' } } });

  // Inbound notifications & hostContext merge before callback
  dispatchFromHost({ jsonrpc: '2.0', method: 'ui/notifications/tool-input', params: { arguments: { a: 1 } } });
  dispatchFromHost({ jsonrpc: '2.0', method: 'ui/notifications/tool-input-partial', params: { arguments: { a: 1 } } });
  dispatchFromHost({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { structuredContent: { ok: true } } });
  dispatchFromHost({ jsonrpc: '2.0', method: 'ui/notifications/tool-cancelled', params: { reason: 'user' } });
  dispatchFromHost({
    jsonrpc: '2.0',
    method: 'ui/notifications/host-context-changed',
    params: { theme: 'light' },
  });
  assert.deepEqual(contextDuringCallback, { theme: 'light', locale: 'zh-CN' });
  assert.deepEqual(app.getHostContext(), { theme: 'light', locale: 'zh-CN' });

  // Inbound ping and ui/resource-teardown requests
  const beforeReplies = sentMessages.length;
  dispatchFromHost({ jsonrpc: '2.0', id: 'host-ping-1', method: 'ping', params: {} });
  dispatchFromHost({ jsonrpc: '2.0', id: 'host-td-1', method: 'ui/resource-teardown', params: { reason: 'close' } });
  await delay(10);

  const replies = sentMessages.slice(beforeReplies);
  assert.deepEqual(
    replies.find((m) => m.id === 'host-ping-1'),
    { jsonrpc: '2.0', id: 'host-ping-1', result: {} },
  );
  assert.deepEqual(
    replies.find((m) => m.id === 'host-td-1'),
    { jsonrpc: '2.0', id: 'host-td-1', result: { cleaned: true } },
  );
  assert.deepEqual(
    events.map(([kind]) => kind),
    ['input', 'partial', 'result', 'cancelled', 'context', 'teardown'],
  );

  // Closing rejects in-flight requests and unregisters message listener
  const pendingCall = app.callServerTool({ name: 'pulse_usage_action', arguments: { action: 'get_snapshot' } });
  await app.close();
  assert.equal(listeners.size, 0);
  await assert.rejects(pendingCall, /transport closed/i);
});

test('sep1865-client theme helpers apply document theme, CSS variables, and idempotent host fonts', () => {
  const attrs = new Map();
  const props = new Map();
  const classes = new Set();
  const headChildren = [];

  const rootEl = {
    style: {
      colorScheme: '',
      setProperty(k, v) {
        props.set(k, v);
      },
    },
    setAttribute(k, v) {
      attrs.set(k, v);
    },
    getAttribute(k) {
      return attrs.get(k) ?? null;
    },
    classList: {
      contains(name) {
        return classes.has(name);
      },
    },
  };

  const doc = {
    documentElement: rootEl,
    head: {
      appendChild(node) {
        headChildren.push(node);
        return node;
      },
    },
    getElementById(id) {
      return headChildren.find((n) => n.id === id) ?? null;
    },
    createElement(tag) {
      return { tagName: tag.toUpperCase(), id: '', textContent: '' };
    },
  };

  assert.equal(getDocumentTheme(doc), 'light');
  classes.add('dark');
  assert.equal(getDocumentTheme(doc), 'dark');

  applyDocumentTheme('light', doc);
  assert.equal(attrs.get('data-theme'), 'light');
  assert.equal(rootEl.style.colorScheme, 'light');
  assert.equal(getDocumentTheme(doc), 'light');

  applyHostStyleVariables(
    {
      '--color-background-primary': '#111214',
      '--color-text-primary': '#f2f3f5',
      '--font-sans': undefined,
    },
    rootEl,
  );
  assert.equal(props.get('--color-background-primary'), '#111214');
  assert.equal(props.get('--color-text-primary'), '#f2f3f5');
  assert.equal(props.has('--font-sans'), false);

  applyHostFonts('@font-face { font-family: "HostSans"; }', doc);
  applyHostFonts('@font-face { font-family: "DuplicateIgnored"; }', doc);
  assert.equal(headChildren.length, 1);
  assert.equal(headChildren[0].id, '__mcp-host-fonts');
  assert.equal(headChildren[0].textContent, '@font-face { font-family: "HostSans"; }');
});

test('sidecar proxy routes MCP tools over loopback without loading ledger, store, or native-bridge, and propagates 400 domain errors', async (t) => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'ag-mcp-proxy-live-'));
  t.after(() => rmSync(tempRoot, { recursive: true, force: true }));
  const paths = createIsolatedPaths(tempRoot);
  const toolsUrl = pathToFileURL(join(ROOT, 'src', 'mcp', 'tools.ts')).href;
  const ipcUrl = pathToFileURL(join(ROOT, 'src', 'telemetry', 'runtime', 'pulse-ipc-server.ts')).href;

  const script = `
    import { writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { registerHooks } from 'node:module';
    const loadedUrls = [];
    registerHooks({
      resolve(specifier, context, nextResolve) {
        const res = nextResolve(specifier, context);
        if (!res.url.startsWith('node:')) loadedUrls.push(res.url);
        return res;
      },
    });
    const { PulseIpcServer } = await import(${JSON.stringify(ipcUrl)});
    const { createPulseMcpBackend } = await import(${JSON.stringify(toolsUrl)});

    const calls = [];
    const sampleUsage = {
      accountKey: 'all',
      viewScope: 'all',
      timeZone: 'Asia/Shanghai',
      today: '2026-12-12',
      todayHours: new Array(24).fill(0),
      days: [
        {
          date: '2026-12-12',
          models: {
            'Gemini 2.5 Pro': { uncached: 100, cacheRead: 50, cacheWrite: 0, output: 25, total: 175, requests: 1 },
          },
          users: {},
          hours: new Array(24).fill(0),
          legacyTokens: 0,
        },
      ],
      models: ['Gemini 2.5 Pro'],
      users: [],
      userMeta: {},
      usersSummary: {},
      legacyTokens: 0,
      todayTokens: 175,
      weekTokens: 175,
      monthTokens: 175,
      totalTokens: 175,
      unknownTokens: 0,
      unknownRequests: 0,
      partialRequests: 0,
      unreadableFiles: 0,
      manualEntries: [],
      requests: 1,
      firstDate: '2026-12-12',
      updatedAt: '2026-12-12T00:00:00.000Z',
      source: 'sidecar-ipc',
    };

    const token = 'test-live-sidecar-token-123';
    const ipc = new PulseIpcServer({
      token,
      handlers: {
        async getMetrics(input) {
          calls.push(['getMetrics', input]);
          return {
            connection: 'live',
            source: 'sidecar-ipc',
            error: null,
            sessionError: null,
            quotaUpdatedAt: '2026-12-12T00:00:00.000Z',
            serverTime: '2026-12-12T00:00:00.000Z',
            groups: [],
            speed: null,
          };
        },
        async getUsageSnapshot(input) {
          calls.push(['getUsageSnapshot', input]);
          return { usage: sampleUsage, preferences: { language: 'en', revision: 1 }, theme: {} };
        },
        async getAccounts() {
          calls.push(['getAccounts']);
          return { active: 'all', activeAccount: 'all', accounts: [{ id: 'all', name: 'All', active: true }] };
        },
        async switchAccount(input) {
          calls.push(['switchAccount', input]);
          return { success: true, active: 'all', activeAccount: 'all' };
        },
        async getRecordingAccount() {
          calls.push(['getRecordingAccount']);
          return { active: null, selected: null, localMode: true, accounts: [] };
        },
        async setRecordingAccount(input) {
          calls.push(['setRecordingAccount', input]);
          return { active: null, selected: null, localMode: true, accounts: [] };
        },
        async addAccount(input) {
          calls.push(['addAccount', input]);
          return { success: true, account: { id: 'a', name: 'Alice', active: true }, active: 'a', selected: 'a', accounts: [] };
        },
        async reassignConversation(input) {
          calls.push(['reassignConversation', input]);
          return { success: true, reassigned: 1, targetScope: 'all', conversationIds: ['c1'] };
        },
        async addManualUsage(input) {
          calls.push(['addManualUsage', input]);
          return { id: 'm1', hash: 'h1', timestamp: 1, source: 'manual', model: 'Gemini 2.5 Pro', tokens: { prompt: 10, candidates: 5, total: 15 }, projectName: 'p', note: '' };
        },
        async deleteManualUsage(input) {
          calls.push(['deleteManualUsage', input]);
          return true;
        },
        async getProjectOverview(input) {
          calls.push(['getProjectOverview', input]);
          return { accountKey: 'all', from: input?.from || '2026-12-01', to: input?.to || '2026-12-12', projects: [], days: [], totalTokens: 0, requests: 0, updatedAt: '2026-12-12T00:00:00.000Z' };
        },
        async getProjectDetail(input) {
          calls.push(['getProjectDetail', input]);
          return { accountKey: 'all', projectKey: input.projectKey, projectName: 'Demo', kind: 'project', from: '2026-12-01', to: '2026-12-12', totalTokens: 0, requests: 0, conversations: [], updatedAt: '2026-12-12T00:00:00.000Z' };
        },
        async getPreferences() {
          calls.push(['getPreferences']);
          return { language: 'en', revision: 1 };
        },
        async setPreferences(input) {
          calls.push(['setPreferences', input]);
          if (input?.usageFontScale === 99) throw new Error('Invalid font scale preference');
          return { language: input?.language || 'en', revision: 2 };
        },
      },
    });
    const ipcPort = await ipc.start();
    const paths = ${JSON.stringify(paths)};
    writeFileSync(
      join(paths.data, 'active-sidecar.json'),
      JSON.stringify({ pid: process.pid, startedAt: Date.now(), token, ipcPort }),
    );

    const backend = createPulseMcpBackend({ paths, idleDisposeMs: 0 });
    const openRes = await backend.callTool('open_usage_dashboard', {});
    const modelStats = await backend.callTool('query_usage_stats', { period: 'month', dimension: 'model' });
    const projStats = await backend.callTool('query_usage_stats', { period: 'month', dimension: 'project' });
    const quotaRes = await backend.callTool('get_quota_and_session', { force: true });
    const delRes = await backend.callTool('pulse_usage_action', { action: 'delete_manual_usage', payload: { id: 'm1' } });
    const badPrefRes = await backend.callTool('pulse_usage_action', { action: 'set_preferences', payload: { usageFontScale: 99 } });
    const badProjRes = await backend.callTool('pulse_usage_action', { action: 'get_project_detail', payload: { projectKey: '' } });

    backend.dispose();
    await ipc.close();
    console.log(JSON.stringify({
      calls,
      openOk: openRes.structuredContent?.ok === true && openRes.structuredContent?.initial?.usage?.source === 'sidecar-ipc',
      modelTotal: modelStats.structuredContent?.totals?.total,
      projOk: projStats.structuredContent?.ok === true,
      quotaSource: quotaRes.structuredContent?.source,
      delData: delRes.structuredContent?.data,
      badPrefErr: badPrefRes.isError ? badPrefRes.structuredContent?.error : null,
      badProjErr: badProjRes.isError ? badProjRes.structuredContent?.error : null,
      loadedUrls,
    }));
  `;

  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, HOME: paths.home, USERPROFILE: paths.home },
  });
  assert.equal(res.status, 0, `Child failed: ${res.stderr}`);
  const out = JSON.parse(res.stdout.trim().split(/\r?\n/).pop());
  assert.equal(out.openOk, true);
  assert.equal(out.modelTotal, 175);
  assert.equal(out.projOk, true);
  assert.equal(out.quotaSource, 'sidecar-ipc');
  assert.equal(out.delData, true);
  assert.equal(out.badPrefErr, 'Invalid font scale preference');
  assert.equal(out.badProjErr, 'projectKey is required');

  const metricsCall = out.calls.find(([name]) => name === 'getMetrics');
  assert.equal(metricsCall?.[1]?.includeUsage, false, 'get_quota_and_session must pass includeUsage=0');

  const heavyLoaded = out.loadedUrls.filter((u) =>
    /(?:telemetry\/ledger\/|telemetry\/store\/|native-bridge|preferences-store|host-theme|local-conversations)/i.test(u),
  );
  assert.deepEqual(
    heavyLoaded,
    [],
    `Live sidecar proxy must not load heavy in-process modules, got: ${JSON.stringify(heavyLoaded)}`,
  );
});

test('sidecar proxy retries once on stale 401 token/port rotation and falls back cleanly when sidecar is offline or isolated', async (t) => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'ag-mcp-proxy-fallback-'));
  t.after(() => rmSync(tempRoot, { recursive: true, force: true }));
  const paths = createIsolatedPaths(tempRoot);
  const otherPaths = createIsolatedPaths(join(tempRoot, 'vertex-isolated'));

  let serverHits = 0;
  const makeServer = (token, lang) =>
    new PulseIpcServer({
      token,
      handlers: {
        getMetrics: async () => { throw new Error('unused'); },
        getUsageSnapshot: async () => { throw new Error('unused'); },
        getAccounts: async () => ({ active: 'all', activeAccount: 'all', accounts: [] }),
        switchAccount: async () => ({ success: true, active: 'all', activeAccount: 'all' }),
        getRecordingAccount: async () => ({ active: null, selected: null, localMode: true, accounts: [] }),
        setRecordingAccount: async () => ({ active: null, selected: null, localMode: true, accounts: [] }),
        addAccount: async () => ({ success: true }),
        reassignConversation: async () => ({ success: true, reassigned: 0 }),
        addManualUsage: async () => ({ id: 'x' }),
        deleteManualUsage: async () => false,
        getProjectOverview: async () => ({ projects: [], days: [], totalTokens: 0, requests: 0, updatedAt: '' }),
        getProjectDetail: async () => ({ conversations: [], projectName: '' }),
        getPreferences: async () => {
          serverHits += 1;
          return { language: lang, revision: serverHits };
        },
        setPreferences: async () => ({ language: lang, revision: 1 }),
      },
    });

  // 1. Live sidecar rotates token/port -> proxy retries once on 401/ECONNREFUSED and succeeds
  const s1 = makeServer('token-v1', 'zh-CN');
  const p1 = await s1.start();
  t.after(() => s1.close());
  writeFileSync(
    join(paths.data, 'active-sidecar.json'),
    JSON.stringify({ pid: process.pid, startedAt: Date.now(), token: 'token-v1', ipcPort: p1 }),
  );

  const proxy = createSidecarProxy({ getDataDir: async () => paths.data, timeoutMs: 800 });
  const first = await proxy.getPreferences();
  assert.equal(first.ok, true);
  assert.equal(first.data.language, 'zh-CN');

  // Rotate to new server/port/token while proxy still caches p1/token-v1
  await s1.close();
  const s2 = makeServer('token-v2', 'en');
  const p2 = await s2.start();
  t.after(() => s2.close());
  writeFileSync(
    join(paths.data, 'active-sidecar.json'),
    JSON.stringify({ pid: process.pid, startedAt: Date.now() + 1, token: 'token-v2', ipcPort: p2 }),
  );
  const rotated = await proxy.getPreferences();
  assert.equal(rotated.ok, true);
  assert.equal(rotated.data.language, 'en');

  // Stale 401 token on same port: seed cache with wrong token, update disk with real token before retry
  let reads = 0;
  const staleProxy = createSidecarProxy({
    getDataDir: async () => paths.data,
    timeoutMs: 800,
    readRecord: async () => {
      reads += 1;
      return {
        pid: process.pid,
        startedAt: Date.now(),
        token: reads === 1 ? 'wrong-stale-token' : 'token-v2',
        ipcPort: p2,
      };
    },
  });
  const recovered = await staleProxy.getPreferences();
  assert.equal(reads, 2, '401 must re-read active-sidecar.json once');
  assert.equal(recovered.ok, true);
  assert.equal(recovered.data.language, 'en');

  // 2. Dead PID -> immediate fallback without hitting network
  const deadProxy = createSidecarProxy({
    getDataDir: async () => paths.data,
    isAlive: () => false,
  });
  const deadRes = await deadProxy.getPreferences();
  assert.equal(deadRes.ok, false);
  assert.equal(deadRes.fallback, true);

  // 3. Separate isolated instance directory (e.g. Vertex vs Pro) never cross-proxies
  const isolatedProxy = createSidecarProxy({ getDataDir: async () => otherPaths.data });
  const isolatedRes = await isolatedProxy.getPreferences();
  assert.equal(isolatedRes.ok, false);
  assert.equal(isolatedRes.fallback, true);

  // 4. End-to-end offline fallback on createPulseMcpBackend when server closes
  await s2.close();
  const backend = createPulseMcpBackend({
    paths,
    readTheme: async () => ({}),
    idleDisposeMs: 0,
  });
  t.after(() => backend.dispose());
  const prefFallback = await backend.callTool('pulse_usage_action', { action: 'get_preferences' });
  assert.notEqual(prefFallback.isError, true);
  assert.equal(prefFallback.structuredContent?.ok, true);
});

test('offline runIdleTeardown calls ledger.clearCaches() without eagerly loading native-bridge', async (t) => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'ag-mcp-idle-native-'));
  t.after(() => rmSync(tempRoot, { recursive: true, force: true }));
  const paths = createIsolatedPaths(tempRoot);
  const toolsUrl = pathToFileURL(join(ROOT, 'src', 'mcp', 'tools.ts')).href;

  const script = `
    import { registerHooks } from 'node:module';
    import { setTimeout as delay } from 'node:timers/promises';
    const loadedUrls = [];
    registerHooks({
      resolve(specifier, context, nextResolve) {
        const res = nextResolve(specifier, context);
        if (!res.url.startsWith('node:')) loadedUrls.push(res.url);
        return res;
      },
    });
    const { createPulseMcpBackend } = await import(${JSON.stringify(toolsUrl)});
    const paths = ${JSON.stringify(paths)};

    // 1. Offline preferences-only call + idle teardown must NOT load native-bridge
    const prefBackend = createPulseMcpBackend({ paths, idleDisposeMs: 25 });
    const prefRes = await prefBackend.callTool('pulse_usage_action', { action: 'get_preferences' });
    await delay(70);
    prefBackend.dispose();

    // 2. Injected ledger double: idle teardown invokes ledger.clearCaches() without loading native-bridge
    let clearCachesCalls = 0;
    const spyLedger = {
      timeZone: 'Asia/Shanghai',
      clearCaches() { clearCachesCalls += 1; },
      async summary() {
        return {
          today: '2026-12-12', todayTokens: 0, weekTokens: 0, monthTokens: 0, totalTokens: 0,
          requests: 0, unknownTokens: 0, unknownRequests: 0, partialRequests: 0, unreadableFiles: 0,
          days: [], manualEntries: [], userMeta: {}, updatedAt: new Date().toISOString(),
        };
      },
      async getAccounts() { return []; },
      async getActiveLocalAccount() { return null; },
    };
    const spyUsage = { viewScope: 'all', dispose() {} };
    const ledgerBackend = createPulseMcpBackend({
      paths,
      ledger: spyLedger,
      usage: spyUsage,
      readTheme: async () => ({}),
      idleDisposeMs: 25,
    });
    const openRes = await ledgerBackend.callTool('open_usage_dashboard', {});
    await delay(70);
    ledgerBackend.dispose();

    console.log(JSON.stringify({
      prefOk: prefRes.structuredContent?.ok === true,
      openOk: openRes.structuredContent?.ok === true,
      clearCachesCalls,
      nativeLoaded: loadedUrls.filter((u) => /native-bridge/i.test(u)),
    }));
  `;

  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, HOME: paths.home, USERPROFILE: paths.home },
  });
  assert.equal(res.status, 0, `Child failed: ${res.stderr}`);
  const out = JSON.parse(res.stdout.trim().split(/\r?\n/).pop());
  assert.equal(out.prefOk, true);
  assert.equal(out.openOk, true);
  assert.equal(out.clearCachesCalls, 1, 'Idle teardown must call ledger.clearCaches()');
  assert.deepEqual(out.nativeLoaded, [], 'Idle teardown must not eagerly load native-bridge');
});

test('MCP backend propagates host privacy via open_usage_dashboard & get_host_state while keeping query_usage_stats unredacted', async (t) => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'ag-mcp-privacy-'));
  t.after(() => rmSync(tempRoot, { recursive: true, force: true }));
  const paths = createIsolatedPaths(tempRoot);
  mkdirSync(paths.profile, { recursive: true });
  const appStorageFile = join(paths.profile, 'app_storage.json');
  writeFileSync(appStorageFile, JSON.stringify({ hideAccountInfo: 'true', 'agy.onboarding.lastLoginUsername': 'alice@example.com' }));

  const accountHash = createHash('sha256').update('alice@example.com').digest('hex');
  const fakeSummary = {
    accountKey: accountHash,
    viewScope: 'all',
    timeZone: 'UTC',
    today: '2026-12-14',
    todayHours: new Array(24).fill(0),
    days: [
      {
        date: '2026-12-14',
        models: { 'Gemini 3.8 Pro': { uncached: 100, cacheRead: 200, cacheWrite: 0, output: 50, total: 350, requests: 1 } },
        users: { [accountHash]: { name: 'Alice', userKey: accountHash, isLegacy: false, uncached: 100, cacheRead: 200, cacheWrite: 0, output: 50, total: 350, requests: 1 } },
        hours: new Array(24).fill(0),
        legacyTokens: 0,
      },
    ],
    models: ['Gemini 3.8 Pro'],
    users: [accountHash],
    userMeta: { [accountHash]: { name: 'Alice', email: 'alice@example.com', isLegacy: false } },
    usersSummary: { [accountHash]: { name: 'Alice', userKey: accountHash, isLegacy: false, uncached: 100, cacheRead: 200, cacheWrite: 0, output: 50, total: 350, requests: 1 } },
    legacyTokens: 0,
    todayTokens: 350,
    weekTokens: 350,
    monthTokens: 350,
    totalTokens: 350,
    unknownTokens: 0,
    unknownRequests: 0,
    partialRequests: 0,
    unreadableFiles: 0,
    manualEntries: [],
    requests: 1,
    firstDate: '2026-12-14',
    updatedAt: '2026-12-14T12:00:00Z',
    source: 'local',
  };
  const fakeLedger = {
    timeZone: 'UTC',
    clearCaches() {},
    async summary() { return fakeSummary; },
    async getAccounts() { return [{ id: 'all', name: 'All', active: true }, { id: accountHash, name: 'Alice', email: 'alice@example.com', primary: true, active: false }]; },
    async getActiveLocalAccount() { return accountHash; },
  };
  const fakeUsage = { viewScope: 'all', dispose() {} };

  const backend = createPulseMcpBackend({
    paths,
    ledger: fakeLedger,
    usage: fakeUsage,
    readTheme: async () => ({ mode: 'dark' }),
    idleDisposeMs: 0,
  });
  t.after(() => backend.dispose());

  // 1. open_usage_dashboard includes privacy.hideAccountInfo = true
  const openRes = await backend.callTool('open_usage_dashboard', {});
  assert.notEqual(openRes.isError, true);
  assert.deepEqual(openRes.structuredContent?.initial?.privacy, { hideAccountInfo: true });

  // 2. pulse_usage_action(get_host_state) reflects live app_storage.json toggles
  const hostState1 = await backend.callTool('pulse_usage_action', { action: 'get_host_state' });
  assert.notEqual(hostState1.isError, true);
  assert.deepEqual(hostState1.structuredContent?.data, { theme: { mode: 'dark' }, privacy: { hideAccountInfo: true } });

  writeFileSync(appStorageFile, JSON.stringify({ hideAccountInfo: 'false' }));
  const hostState2 = await backend.callTool('pulse_usage_action', { action: 'get_host_state' });
  assert.deepEqual(hostState2.structuredContent?.data, { theme: { mode: 'dark' }, privacy: { hideAccountInfo: false } });

  // 3. query_usage_stats stays unredacted for AI chat queries even when hideAccountInfo is true
  writeFileSync(appStorageFile, JSON.stringify({ hideAccountInfo: 'true' }));
  const userStats = await backend.callTool('query_usage_stats', { period: 'today', dimension: 'user' });
  assert.notEqual(userStats.isError, true);
  assert.match(userStats.content[0].text, /alice@example\.com/);

  // 4. Loopback PulseIpcServer /api/host-state + SidecarProxy round-trip
  let ipcHide = true;
  const ipcServer = new PulseIpcServer({
    token: 'tok-privacy-test',
    handlers: {
      getMetrics: async () => ({ connection: 'live', error: null, serverTime: '', groups: [], speed: null, privacy: { hideAccountInfo: ipcHide } }),
      getUsageSnapshot: async () => ({ usage: fakeSummary, preferences: { language: 'zh-CN', revision: 1 }, theme: { mode: 'dark' }, privacy: { hideAccountInfo: ipcHide } }),
      getAccounts: async () => ({ active: 'all', activeAccount: 'all', accounts: [] }),
      switchAccount: async () => ({}),
      getRecordingAccount: async () => ({}),
      setRecordingAccount: async () => ({}),
      addAccount: async () => ({}),
      reassignConversation: async () => ({}),
      addManualUsage: async () => ({}),
      deleteManualUsage: async () => false,
      getProjectOverview: async () => ({}),
      getProjectDetail: async () => ({}),
      getPreferences: async () => ({ language: 'zh-CN', revision: 1 }),
      setPreferences: async () => ({}),
      getHostState: async () => ({ theme: { mode: 'light' }, privacy: { hideAccountInfo: ipcHide } }),
    },
  });
  const port = await ipcServer.start();
  t.after(() => ipcServer.close());
  const proxy = createSidecarProxy({
    getDataDir: async () => paths.data,
    readRecord: async () => ({ pid: process.pid, token: 'tok-privacy-test', ipcPort: port, startedAt: Date.now() }),
  });
  const proxiedHost1 = await proxy.getHostState();
  assert.equal(proxiedHost1.ok, true);
  assert.deepEqual(proxiedHost1.data, { theme: { mode: 'light' }, privacy: { hideAccountInfo: true } });
  ipcHide = false;
  const proxiedHost2 = await proxy.getHostState();
  assert.equal(proxiedHost2.ok, true);
  assert.deepEqual(proxiedHost2.data, { theme: { mode: 'light' }, privacy: { hideAccountInfo: false } });
  proxy.reset();
});

test('MCP switch_account supports single-trip includeSnapshot (local & sidecar proxy) and Keep-Alive agent resets cleanly', async (t) => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'ag-mcp-switch-'));
  t.after(() => rmSync(tempRoot, { recursive: true, force: true }));
  const paths = createIsolatedPaths(tempRoot);
  mkdirSync(paths.data, { recursive: true });

  const scopeA = createHash('sha256').update('switch-a@example.test').digest('hex');
  const scopeB = createHash('sha256').update('switch-b@example.test').digest('hex');
  const makeSnap = (scope, totalTokens) => ({
    accountKey: scope,
    viewScope: scope,
    timeZone: 'UTC',
    today: '2026-12-15',
    todayHours: new Array(24).fill(0),
    days: [
      {
        date: '2026-11-15',
        models: { 'Gemini 3.8 Pro': { uncached: totalTokens, cacheRead: 0, cacheWrite: 0, output: 0, total: totalTokens, requests: 1 } },
        users: { [scope]: { name: scope, userKey: scope, isLegacy: false, uncached: totalTokens, cacheRead: 0, cacheWrite: 0, output: 0, total: totalTokens, requests: 1 } },
        hours: new Array(24).fill(0),
        legacyTokens: 0,
      },
    ],
    models: ['Gemini 3.8 Pro'],
    users: [scope],
    userMeta: { [scope]: { name: scope, email: scope, isLegacy: false } },
    usersSummary: { [scope]: { name: scope, userKey: scope, isLegacy: false, uncached: totalTokens, cacheRead: 0, cacheWrite: 0, output: 0, total: totalTokens, requests: 1 } },
    legacyTokens: 0,
    todayTokens: 0,
    weekTokens: 0,
    monthTokens: 0,
    totalTokens,
    unknownTokens: 0,
    unknownRequests: 0,
    partialRequests: 0,
    unreadableFiles: 0,
    manualEntries: [],
    requests: 1,
    firstDate: '2026-11-15',
    updatedAt: '2026-12-15T12:00:00Z',
    source: 'local',
  });

  // 1. Local fallback backend: switch_account with & without includeSnapshot
  let summaryCalls = 0;
  let currentScope = 'all';
  const fakeLedger = {
    timeZone: 'UTC',
    clearCaches() {},
    async summary(sc) {
      summaryCalls += 1;
      return makeSnap(sc, sc === scopeA ? 111 : sc === scopeB ? 222 : 333);
    },
    async getAccounts(sc) {
      return [
        { id: 'all', name: 'All', active: sc === 'all' },
        { id: scopeA, name: 'A', email: 'switch-a@example.test', primary: true, active: sc === scopeA },
        { id: scopeB, name: 'B', email: 'switch-b@example.test', primary: false, active: sc === scopeB },
      ];
    },
    async getActiveLocalAccount() {
      return scopeA;
    },
  };
  const fakeUsage = {
    get viewScope() {
      return currentScope;
    },
    set viewScope(v) {
      currentScope = v;
    },
    async switchAccount(input) {
      const next = typeof input === 'string' ? input : input?.account || 'all';
      currentScope = next;
      return { success: true, active: next, activeAccount: scopeA };
    },
    dispose() {},
  };

  const localBackend = createPulseMcpBackend({
    paths,
    ledger: fakeLedger,
    usage: fakeUsage,
    readTheme: async () => ({ mode: 'dark' }),
    readPrivacy: async () => ({ hideAccountInfo: false }),
    idleDisposeMs: 0,
  });
  t.after(() => localBackend.dispose());

  // Without includeSnapshot: preserves legacy compact shape & skips summary()
  const swPlain = await localBackend.callTool('pulse_usage_action', {
    action: 'switch_account',
    payload: { account: scopeA },
  });
  assert.notEqual(swPlain.isError, true);
  assert.equal(swPlain.structuredContent?.data?.active, scopeA);
  assert.equal(swPlain.structuredContent?.data?.usage, undefined);
  assert.equal(summaryCalls, 0);

  // With includeSnapshot: true: single call returns target usage snapshot directly
  const swWithSnap = await localBackend.callTool('pulse_usage_action', {
    action: 'switch_account',
    payload: { account: scopeB, includeSnapshot: true },
  });
  assert.notEqual(swWithSnap.isError, true);
  assert.equal(swWithSnap.structuredContent?.data?.active, scopeB);
  assert.equal(swWithSnap.structuredContent?.data?.usage?.viewScope, scopeB);
  assert.equal(swWithSnap.structuredContent?.data?.usage?.totalTokens, 222);
  assert.equal(summaryCalls, 1);

  // 2. SidecarProxy Keep-Alive + rawBytes + single-trip switchAccount
  const ipcCalls = [];
  const ipcServer = new PulseIpcServer({
    token: 'tok-switch-keepalive',
    handlers: {
      getMetrics: async () => ({ connection: 'live', error: null, serverTime: '', groups: [], speed: null }),
      getUsageSnapshot: async () => ({
        usage: makeSnap('all', 333),
        preferences: { language: 'zh-CN', revision: 1 },
        theme: { mode: 'dark' },
        privacy: { hideAccountInfo: false },
      }),
      getAccounts: async () => ({ active: 'all', activeAccount: 'all', accounts: [] }),
      switchAccount: async (input) => {
        ipcCalls.push(input);
        const next = typeof input === 'string' ? input : input?.account || 'all';
        const includeSnapshot = typeof input === 'object' && input !== null && input.includeSnapshot === true;
        return {
          success: true,
          active: next,
          activeAccount: scopeA,
          ...(includeSnapshot ? { usage: makeSnap(next, next === scopeB ? 222 : 111) } : {}),
        };
      },
      getRecordingAccount: async () => ({}),
      setRecordingAccount: async () => ({}),
      addAccount: async () => ({}),
      reassignConversation: async () => ({}),
      addManualUsage: async () => ({}),
      deleteManualUsage: async () => false,
      getProjectOverview: async () => ({}),
      getProjectDetail: async () => ({}),
      getPreferences: async () => ({ language: 'zh-CN', revision: 1 }),
      setPreferences: async () => ({}),
      getHostState: async () => ({ theme: { mode: 'dark' }, privacy: { hideAccountInfo: false } }),
    },
  });
  const port = await ipcServer.start();
  t.after(() => ipcServer.close());

  const proxy = createSidecarProxy({
    getDataDir: async () => paths.data,
    readRecord: async () => ({ pid: process.pid, token: 'tok-switch-keepalive', ipcPort: port, startedAt: Date.now() }),
  });
  t.after(() => proxy.reset());

  const snapRes = await proxy.getUsageSnapshot({});
  assert.equal(snapRes.ok, true);
  assert.ok(typeof snapRes.rawBytes === 'number' && snapRes.rawBytes > 50, 'SidecarProxy must report rawBytes');

  const swRes = await proxy.switchAccount({ account: scopeB, includeSnapshot: true });
  assert.equal(swRes.ok, true);
  assert.equal(swRes.data.active, scopeB);
  assert.equal(swRes.data.usage?.totalTokens, 222);
  assert.equal(ipcCalls.length, 1);
  assert.equal(ipcCalls[0]?.includeSnapshot, true);

  // Subsequent calls succeed after reset() destroys keep-alive agent sockets
  proxy.reset();
  const swAfterReset = await proxy.switchAccount({ account: scopeA, includeSnapshot: true });
  assert.equal(swAfterReset.ok, true);
  assert.equal(swAfterReset.data.usage?.totalTokens, 111);
  proxy.reset();
});
