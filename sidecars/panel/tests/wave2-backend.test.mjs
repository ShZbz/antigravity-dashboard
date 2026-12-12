import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SidecarOwner, readActiveSidecarRecord } from '../../../src/platform/sidecar-owner.ts';
import { PulseIpcServer, PULSE_IPC_TOKEN_HEADER } from '../../../src/telemetry/runtime/pulse-ipc-server.ts';
import { HostLivenessWatchdog } from '../../../src/telemetry/host-watchdog.ts';
import { LazyVertexController } from '../../../src/telemetry/lazy-vertex.ts';
import { TranscriptReader } from '../../../src/telemetry/reader/transcript.ts';
import { TrajectoryJson } from '../../../src/telemetry/projector/trajectory-json.ts';
import { TrajectoryReader } from '../../../src/telemetry/reader/trajectory-reader.ts';
import { delegatedHints, delegatedIds } from '../../../src/telemetry/delegation/delegation.ts';
import { DelegatedUsage } from '../../../src/telemetry/delegation/delegated-usage.ts';
import { aggregateTaskUsage, extractTaskRecordsBundle, taskModelRecords, taskRecords } from '../../../src/telemetry/delegation/task-usage.ts';
import { trajectoryMetrics } from '../../../src/telemetry/metrics/trajectory.ts';
import { compactTimeline, compactTimelineWithJson, countTimelineNodes } from '../../../src/telemetry/timeline/compactor.ts';
import { TimelineStore } from '../../../src/telemetry/timeline/store.ts';
import { coalesceSwimlanesFallback } from '../../../src/telemetry/timeline/swimlane-coalesce.ts';
import { MetricsStore } from '../../../src/telemetry/store/metrics-store.ts';
import { SessionHistory } from '../../../src/telemetry/store/history.ts';
import { UsageLedger, queryProjectUsageOverview, queryProjectConversationDetail, trimProjectStatsCache } from '../../../src/telemetry/ledger/index.ts';

const SCOPE = 'a'.repeat(64);
const SCOPE_B = 'b'.repeat(64);
const CID = '11111111-1111-4111-8111-000000000001';
const CHILD = '22222222-2222-4222-8222-000000000002';

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'ag-wave2-'));
  return Promise.resolve().then(() => fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test('SidecarOwner persists ipcPort atomically and caches isOwner() within 1.5s TTL', async () => {
  await withTempDir(async (dir) => {
    let clock = 10_000;
    const owner = new SidecarOwner(dir, { pid: process.pid, startedAt: 100, token: 'tok-ipc', now: () => clock });
    assert.equal(await owner.claim(), true);
    assert.equal(await owner.setIpcPort(45678), true);
    const rec = await readActiveSidecarRecord(dir);
    assert.equal(rec?.ipcPort, 45678);
    assert.equal(rec?.token, 'tok-ipc');

    let reads = 0;
    const origRead = owner.read.bind(owner);
    owner.read = async () => { reads++; return origRead(); };

    assert.equal(await owner.isOwner(), true);
    assert.equal(reads, 1);
    clock += 1000;
    assert.equal(await owner.isOwner(), true);
    assert.equal(reads, 1, 'cached within 1.5s TTL');
    clock += 600;
    assert.equal(await owner.isOwner(), true);
    assert.equal(reads, 2, 'refreshes after 1.5s TTL');
    assert.equal(await owner.isOwner({ fresh: true }), true);
    assert.equal(reads, 3, 'fresh: true bypasses TTL');
    owner.stop();
  });
});

test('PulseIpcServer enforces x-pulse-token, body limits, and full usage/metrics/prefs route contract', async () => {
  const seen = [];
  const server = new PulseIpcServer({
    token: 'secret-token-123',
    startedAt: 12345,
    maxBodyBytes: 1024,
    handlers: {
      getMetrics: async (input) => { seen.push(['metrics', input]); return { connection: 'live', groups: [], speed: null, serverTime: 't' }; },
      getUsageSnapshot: async (input) => { seen.push(['snapshot', input]); return { usage: null, preferences: { language: 'en', revision: 1 }, theme: {} }; },
      getAccounts: async () => ({ active: 'all', activeAccount: SCOPE, accounts: [{ id: 'all', name: 'All', active: true }] }),
      switchAccount: async (input) => ({ success: true, active: input?.account || 'all', activeAccount: SCOPE }),
      getRecordingAccount: async () => ({ active: SCOPE, selected: SCOPE, localMode: false, accounts: [] }),
      setRecordingAccount: async (input) => ({ active: input?.scope ?? null, selected: input?.scope ?? null, localMode: false, accounts: [] }),
      addAccount: async (input) => ({ success: true, account: { id: SCOPE, name: input?.name || 'A', active: true }, active: SCOPE, selected: SCOPE, accounts: [] }),
      reassignConversation: async (input) => ({ success: true, reassigned: 1, targetScope: input.targetScope, conversationIds: [CID] }),
      addManualUsage: async (input) => ({ id: 'm1', hash: SCOPE, timestamp: 1, source: 'remote-manual', model: input?.model || 'm', tokens: { prompt: 1, candidates: 1, total: 2 }, projectName: 'p', note: '' }),
      deleteManualUsage: async () => true,
      getProjectOverview: async (input) => { seen.push(['overview', input]); return { accountKey: input?.scope || 'all', projects: [], days: [], from: '', to: '', totalTokens: 0, requests: 0, unknownTokens: 0, unknownRequests: 0, updatedAt: 't' }; },
      getProjectDetail: async (input) => { seen.push(['detail', input]); return { accountKey: input.scope || 'all', projectKey: input.projectKey, projectName: 'P', kind: 'project', from: '', to: '', totalTokens: 0, requests: 0, unknownTokens: 0, unknownRequests: 0, conversations: [], updatedAt: 't' }; },
      getPreferences: async () => ({ language: 'en', revision: 1 }),
      setPreferences: async (input) => ({ language: input.language || 'en', revision: 2 }),
    },
  });
  const port = await server.start();
  try {
    const base = `http://127.0.0.1:${port}`;
    const headers = { [PULSE_IPC_TOKEN_HEADER]: 'secret-token-123', 'Content-Type': 'application/json' };

    // 401 without token
    assert.equal((await fetch(`${base}/api/health`)).status, 401);
    assert.equal((await fetch(`${base}/api/health`, { headers: { [PULSE_IPC_TOKEN_HEADER]: 'wrong' } })).status, 401);

    // 200 health + metrics + usage snapshot
    const health = await (await fetch(`${base}/api/health`, { headers })).json();
    assert.equal(health.ok, true);
    assert.equal(health.startedAt, 12345);

    const snapRes = await fetch(`${base}/api/usage/snapshot?scope=${SCOPE}&force=1`, { headers });
    assert.equal(snapRes.status, 200);
    assert.deepEqual(seen.find(([k]) => k === 'snapshot')?.[1], { scope: SCOPE, force: true });

    // Invalid scope rejected with 400
    assert.equal((await fetch(`${base}/api/usage/snapshot?scope=bad`, { headers })).status, 400);

    // Wrapped accounts on both GET and POST
    const accGet = await (await fetch(`${base}/api/usage/accounts`, { headers })).json();
    assert.equal(accGet.active, 'all');
    assert.equal(accGet.activeAccount, SCOPE);
    assert.equal(Array.isArray(accGet.accounts), true);

    // Manual delete wraps { deleted }
    const delRes = await (await fetch(`${base}/api/usage/manual/delete`, { method: 'POST', headers, body: JSON.stringify({ id: 'm1' }) })).json();
    assert.deepEqual(delRes, { deleted: true });

    // Project overview & detail forward timeZone and require projectKey
    await fetch(`${base}/api/usage/project-overview`, { method: 'POST', headers, body: JSON.stringify({ scope: 'all', timeZone: 'UTC' }) });
    assert.equal(seen.find(([k]) => k === 'overview')?.[1]?.timeZone, 'UTC');
    assert.equal((await fetch(`${base}/api/usage/project-detail`, { method: 'POST', headers, body: JSON.stringify({}) })).status, 400);
    await fetch(`${base}/api/usage/project-detail`, { method: 'POST', headers, body: JSON.stringify({ projectKey: 'proj:a', timeZone: 'UTC' }) });
    assert.equal(seen.find(([k]) => k === 'detail')?.[1]?.timeZone, 'UTC');

    // Oversized body returns 413
    const bigRes = await fetch(`${base}/api/preferences`, { method: 'POST', headers, body: JSON.stringify({ pad: 'x'.repeat(2048) }) });
    assert.equal(bigRes.status, 413);
  } finally {
    await server.close();
  }
});

test('HostLivenessWatchdog checks isPidAlive first and LazyVertexController skips probe while active & backs off stale port', async () => {
  let aliveChecks = 0;
  const wd = new HostLivenessWatchdog({
    onShutdown: () => {},
    probeRendererCount: () => 0,
    getKnownHostPids: () => [99999],
    isAlive: (pid) => { aliveChecks++; return pid === 99999; },
  });
  await wd.tick();
  assert.equal(aliveChecks, 1);
  assert.equal(wd.getStatus().hasSeenHost, true);

  await withTempDir(async (dir) => {
    const portFile = join(dir, 'DevToolsActivePort');
    writeFileSync(portFile, '9222\n/devtools/browser/1', 'utf8');
    let clock = 100_000;
    let probes = 0;
    let probeReturn = false;
    const fakeSessionMap = new Map([['ws://1', {}]]);
    const ctrl = new LazyVertexController({
      portFile,
      stalePortBackoffMs: 60_000,
      probeIntervalMs: 0,
      idleTtlMs: 60_000,
      now: () => clock,
      probeActive: async () => { probes++; return probeReturn; },
      createInstance: () => ({ store: {}, usage: {}, integration: { sessions: fakeSessionMap } }),
    });
    assert.equal(await ctrl.probe(), false);
    assert.equal(probes, 1);
    clock += 10_000;
    assert.equal(await ctrl.probe(), false);
    assert.equal(probes, 1, 'stale unchanged DevToolsActivePort backs off for 60s');
    clock += 60_001;
    probeReturn = true;
    assert.equal(await ctrl.probe(), true);
    assert.equal(probes, 2);
    assert.equal(ctrl.getState(), 'active');
    // Active with open sessions skips probeActive completely
    assert.equal(await ctrl.probe(), true);
    assert.equal(probes, 2);
    await ctrl.dispose();
  });
});

test('TranscriptReader short-circuits sameRaw&&eof and skips open() when file unchanged at EOF', async () => {
  await withTempDir(async (dir) => {
    const logDir = join(dir, CID, '.system_generated', 'logs');
    mkdirSync(logDir, { recursive: true });
    const ts = '2026-10-14T00:00:00.000Z';
    writeFileSync(join(logDir, 'transcript_full.jsonl'), `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: ts, content: 'abcdefgh' })}\n`);
    const reader = new TranscriptReader({ root: dir });
    const raw = { trajectory: { steps: [{ type: 'USER_INPUT', metadata: { createdAt: ts } }] } };
    reader.request(SCOPE, CID, raw);
    await reader.drain();

    let locateCalls = 0;
    const origLocate = reader.locate.bind(reader);
    reader.locate = async (...args) => { locateCalls++; return origLocate(...args); };

    // Transition poll after EOF caches aggregated complete stats without re-scheduling read()
    const s1 = reader.request(SCOPE, CID, raw, { sameRaw: true });
    assert.equal(s1.complete, true);
    assert.equal(s1.totalTokens, 2);
    await reader.drain();
    assert.equal(locateCalls, 0, 'sameRaw at EOF with complete stats avoids disk I/O');

    const s2 = reader.request(SCOPE, CID, raw, { sameRaw: true });
    assert.equal(s2, s1, 'subsequent sameRaw poll returns cached stats object directly');
    assert.equal(locateCalls, 0);
  });
});

test('TrajectoryJson skips discarded payloads, delegation merges passes & direct-sum matches trajectoryMetrics, and timeline/store/ledger hygiene works', async () => {
  // 1. TrajectoryJson validates & discards huge string without retaining
  const p = new TrajectoryJson({ maxRetainedBytes: 4096 });
  p.write(`{"ignored":"${'a'.repeat(50_000)}","num":12345,"steps":[{"type":"USER_INPUT"}]}`);
  assert.deepEqual(p.end(), { steps: [{ type: 'USER_INPUT' }] });

  // 2. Delegation memo + bundle + direct-sum summarize parity
  const raw = {
    trajectory: {
      cascadeId: CID,
      steps: [
        { type: 'CORTEX_STEP_TYPE_USER_INPUT', metadata: { createdAt: '2026-10-01T00:00:00Z' } },
        { type: 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT', invokeSubagent: { results: [{ conversationId: CHILD }] } },
      ],
      generatorMetadata: [
        {
          stepIndices: [0],
          chatModel: {
            modelDisplayName: 'Gemini Flash',
            streamingDuration: '2s',
            usage: { responseId: 'r1', apiProvider: 'API_PROVIDER_GOOGLE_GEMINI', inputTokens: 100, cacheReadTokens: 20, cacheWriteTokens: 5, outputTokens: 30, responseOutputTokens: 30 },
          },
        },
      ],
    },
    status: 'CASCADE_RUN_STATUS_IDLE',
  };
  assert.deepEqual(delegatedIds(CID, raw, {}), [CHILD]);
  assert.deepEqual(delegatedIds(CID, raw, {}), [CHILD]);
  assert.equal(delegatedHints(CID, raw, {}, 0, [CHILD]).has(CHILD), true);

  const bundle = extractTaskRecordsBundle(raw, CID);
  assert.deepEqual(bundle.usageRows, taskRecords(raw, CID));
  assert.deepEqual(bundle.modelRows, taskModelRecords(raw, CID));
  const agg = aggregateTaskUsage(bundle.usageRows, [], { subagents: 0, loadedSubagents: 0, state: 'ready' });
  const tm = trajectoryMetrics(raw);
  assert.equal(agg.tokens.totalTokens, tm.tokens.totalTokens);
  assert.equal(agg.cache.hitRate, tm.cache.hitRate);
  assert.equal(tm.rounds, 1);

  // 3. TrajectoryReader estimates size without JSON.stringify
  const reader = new TrajectoryReader({
    server: { pid: 1, port: 1, csrf: 'x' },
    now: () => 1000,
    discover: async () => ({ pid: 1, port: 1, csrf: 'x' }),
    call: async (m) => m === 'GetCascadeTrajectorySteps' ? { steps: [{ type: 'USER_INPUT' }] } : { generatorMetadata: [] },
  }, { budgetBytes: 10 });
  await assert.rejects(() => reader.read(CID, { summary: { stepCount: 1, status: 'CASCADE_RUN_STATUS_IDLE' } }), /内存预算/);

  // 4. Timeline compactor + store reuse + swimlane coalescer
  const tl = compactTimeline({
    enabled: true, cascadeId: CID, durationMs: 100,
    nodes: Array.from({ length: 12 }, (_, i) => ({
      id: `turn-${i}`, kind: 'turn', time: '2026-10-01T00:00:00Z', durationMs: 10, event: `T${i}`,
      children: [{ id: `tg-${i}-1`, kind: 'tool_group', time: '2026-10-01T00:00:00Z', durationMs: 5, event: 'tool', children: [] }, { id: `tg-${i}-2`, kind: 'tool_group', time: '2026-10-01T00:00:00Z', durationMs: 5, event: 'tool', children: [] }],
    })),
    swimlanes: [],
  }, { maxNodes: 10 });
  assert.ok(tl && countTimelineNodes(tl.nodes) <= 10);
  const withJson = compactTimelineWithJson(tl, { maxNodes: 10 });
  assert.equal(withJson?.timeline, tl);
  const coalesced = coalesceSwimlanesFallback({
    lanes: [
      { kind: 'worker', model: 'A', phase: 'p1', startMs: 0, endMs: 10, calls: 1 },
      { kind: 'worker', model: 'A', phase: 'p1', startMs: 10, endMs: 20, calls: 2 },
      { kind: 'worker', model: 'A|1:p1', startMs: 20, endMs: 30, calls: 1 },
    ],
  });
  assert.equal(coalesced.lanes.length, 2);

  // 5. MetricsStore.dispose() calls resetTrajectories() & clears summaries/quota
  let resets = 0;
  const store = new MetricsStore({
    discover: async () => ({ pid: 1 }),
    call: async () => ({}),
    trajectory: async () => raw,
    resetTrajectories: () => { resets++; },
  }, { timelineStore: null, transcripts: null, delegated: null });
  store.rawSummaries = { [CID]: {} };
  store.summaries = [{ id: CID, title: 'x', modifiedAt: '', status: '', stepCount: 1 }];
  store.quota = [];
  store.dispose();
  assert.equal(resets, 1);
  assert.equal(store.rawSummaries, null);
  assert.equal(store.summaries.length, 0);
  assert.equal(store.quota, null);

  // 6. UsageLedger.clearCaches(), TS dirtyRelPaths drain, and single-account inspectOtherAccounts zero I/O
  await withTempDir(async (dir) => {
    const ledger = new UsageLedger(join(dir, 'usage'), { fs: {} });
    await ledger.ingestRows(SCOPE, CID, [{ id: '1'.repeat(64), at: Date.UTC(2026, 9, 1), model: 'Gemini Flash', uncached: 50, cacheRead: 10, cacheWrite: 0, output: 20, partial: false, timeBasis: 'request-start' }]);
    assert.equal(ledger.dirtyRelPaths.size, 1);
    const sum = await ledger.summary(SCOPE, Date.UTC(2026, 9, 1));
    assert.equal(sum?.totalTokens, 80);
    assert.equal(ledger.dirtyRelPaths.size, 0, 'TS fallback drains dirtyRelPaths on summary()');

    let readFileCalls = 0;
    const origReadFile = ledger.fs.readFile;
    ledger.fs.readFile = async (...args) => { readFileCalls++; return origReadFile(...args); };
    const inspected = await ledger.inspectOtherAccounts(SCOPE, CID);
    assert.equal(inspected.owners.length, 0);
    assert.equal(readFileCalls, 0, 'single-account inspectOtherAccounts performs zero file reads');
    ledger.fs.readFile = origReadFile;

    const overview = await queryProjectUsageOverview({ ledger, scope: SCOPE });
    assert.equal(overview.totalTokens, 80);
    const detail = await queryProjectConversationDetail({ ledger, scope: SCOPE, projectKey: 'conversations' });
    assert.equal(detail.totalTokens, 80);

    ledger.clearCaches();
    trimProjectStatsCache(ledger);
    assert.equal(ledger.cache, null);
    assert.equal(ledger.fileIndex.size, 0);
    assert.equal(ledger.keyVersions.size, 0);
    assert.equal(ledger.dirtyRelPaths.size, 0);
    assert.equal(ledger.projectDirtyRelPaths.size, 0);

    // SessionHistory cold write avoids double safeMetrics and TimelineStore deduplicates
    const hist = new SessionHistory(join(dir, 'hist'));
    const hSaved = await hist.save(SCOPE, CID, tm);
    assert.ok(hSaved);
    const tlStore = new TimelineStore(join(dir, 'tl'));
    const tlSaved1 = await tlStore.save(SCOPE, CID, tl);
    const tlSaved2 = await tlStore.save(SCOPE, CID, tl);
    assert.equal(tlSaved1?.savedAt, tlSaved2?.savedAt);
  });
});
