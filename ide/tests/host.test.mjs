import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import supportedIde from '../host.cjs';
import {
  createIdeProjectHandlers,
  createIdeRendererSourceCache,
  createIdeShutdownHandler,
  startIdeHousekeepingLoop,
} from '../main.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

test('IDE adapter activates only in the native Antigravity IDE desktop host', () => {
  assert.equal(supportedIde({ appName: 'Antigravity IDE', uiKind: 1 }), true);
  for (const appName of ['Visual Studio Code', 'Code - OSS', 'Antigravity', 'Cursor', '']) {
    assert.equal(supportedIde({ appName, uiKind: 1 }), false);
  }
  assert.equal(supportedIde({ appName: 'Antigravity IDE', uiKind: 2 }), false);
});

test('IDE renderer source cache builds on demand and evicts after TTL', async () => {
  let reads = 0;
  const cache = createIdeRendererSourceCache({
    root: REPO,
    owner: 'owner-tok',
    startedAt: 12345,
    ttlMs: 40,
    readFileText: (filePath) => {
      reads += 1;
      return `module.exports = function () { return ${JSON.stringify(filePath)}; };`;
    },
  });

  try {
    assert.equal(reads, 0, 'source files must not be read until build() is called');
    assert.equal(cache.hasCached(), false);

    const first = cache.build();
    assert.equal(reads, 4);
    assert.equal(cache.hasCached(), true);
    assert.ok(first.startsWith('window.__agPulseSurface='));

    const second = cache.build();
    assert.equal(second, first);
    assert.equal(reads, 4, 'cached source must be reused within TTL');

    await delay(90);
    assert.equal(cache.hasCached(), false, 'cached source must evict after TTL');

    const third = cache.build();
    assert.equal(third, first);
    assert.equal(reads, 8, 'source must rebuild cleanly after TTL eviction');

    cache.clear();
    assert.equal(cache.hasCached(), false);
  } finally {
    cache.clear();
  }
});

test('IDE project handlers forward timeZone and touch usage activity', async () => {
  let touched = 0;
  const overviewCalls = [];
  const detailCalls = [];
  const ledger = { touchUsageActivity: () => { touched += 1; } };
  const store = {};
  const handlers = createIdeProjectHandlers({
    ledger,
    store,
    profileDir: '/fake/ide',
    queryOverview: async (opts) => {
      overviewCalls.push(opts);
      return { projects: [] };
    },
    queryDetail: async (opts) => {
      detailCalls.push(opts);
      return { projectKey: opts.projectKey, conversations: [] };
    },
  });

  await handlers.getProjectUsage({
    scope: 'all',
    from: '2026-06-01',
    to: '2026-06-07',
    timeZone: 'America/New_York',
  });
  await handlers.getProjectDetail({
    projectKey: 'proj-1',
    scope: 'all',
    from: '2026-06-01',
    to: '2026-06-07',
    timeZone: 'Europe/London',
  });

  assert.equal(touched, 2);
  assert.equal(overviewCalls[0].timeZone, 'America/New_York');
  assert.equal(overviewCalls[0].from, '2026-06-01');
  assert.equal(detailCalls[0].timeZone, 'Europe/London');
  assert.equal(detailCalls[0].projectKey, 'proj-1');
});

test('IDE housekeeping trims store/usage/native caches and shutdown calls store.dispose()', async () => {
  const calls = [];
  let clock = 1_000_000;
  const store = {
    lastActiveConversationId: '11111111-1111-4111-8111-111111111111',
    runningSessionIds: new Set(),
    sessions: new Map(),
    client: { reader: { trimIdle: () => { calls.push('reader.trimIdle'); return 0; } } },
    delegated: { tasks: new Map(), trimIdle: () => { calls.push('delegated.trimIdle'); return 0; } },
    transcripts: { trimIdle: () => { calls.push('transcripts.trimIdle'); return 0; } },
    history: { trimIdle: () => { calls.push('history.trimIdle'); return 0; } },
    timelineStore: { trimIdle: () => { calls.push('timelineStore.trimIdle'); return 0; } },
    dispose: () => { calls.push('store.dispose'); },
  };
  const usage = {
    ledger: {
      lastUsageActivityAt: clock - 150_000,
      lastNativeReadAt: 0,
      trimCaches: () => { calls.push('ledger.trimCaches'); },
    },
    trimIdle: () => { calls.push('usage.trimIdle'); },
    dispose: () => { calls.push('usage.dispose'); },
  };

  const housekeeping = startIdeHousekeepingLoop({
    store,
    usage,
    intervalMs: 60_000,
    idleSoftReleaseMs: 120_000,
    now: () => clock,
    trimProjectCache: () => { calls.push('trimProjectStatsCache'); },
    releaseNative: (mode) => { calls.push(`releaseNative:${mode}`); },
  });
  housekeeping.runNow();
  assert.deepEqual(calls, [
    'reader.trimIdle',
    'delegated.trimIdle',
    'transcripts.trimIdle',
    'history.trimIdle',
    'timelineStore.trimIdle',
    'ledger.trimCaches',
    'usage.trimIdle',
    'trimProjectStatsCache',
    'releaseNative:soft',
  ]);

  const stopCalls = [];
  const keepAlive = setInterval(() => {}, 60_000);
  keepAlive.unref?.();
  const stop = createIdeShutdownHandler({
    housekeeping: { stop: () => { housekeeping.stop(); stopCalls.push('housekeeping.stop'); } },
    rendererSource: { clear: () => { stopCalls.push('rendererSource.clear'); } },
    usage: { dispose: () => { stopCalls.push('usage.dispose'); } },
    store: { dispose: () => { stopCalls.push('store.dispose'); } },
    ui: { stop: async () => { stopCalls.push('ui.stop'); } },
    ownership: { stop: () => { stopCalls.push('ownership.stop'); } },
    keepAlive,
    exit: (code) => { stopCalls.push(`exit:${code}`); },
  });

  await stop();
  await stop(); // idempotent guard
  assert.deepEqual(stopCalls, [
    'housekeeping.stop',
    'rendererSource.clear',
    'usage.dispose',
    'store.dispose',
    'ui.stop',
    'ownership.stop',
    'exit:0',
  ]);
});
