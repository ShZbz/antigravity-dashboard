import test from 'node:test';
import assert from 'node:assert/strict';
import { trajectoryMetrics, quotaMetrics, seconds } from '../metrics.mjs';
import { countdown } from '../../../src/shared/format.ts';
import { MetricsStore } from '../store.mjs';

const chat = (id, tokens, duration, thinking = '100') => ({ chatModel: { usage: { messageId: id, inputTokens:'1000', outputTokens:String(Number(tokens)+Number(thinking)), responseOutputTokens:String(tokens), thinkingOutputTokens:thinking }, streamingDuration:duration, timeToFirstToken:'2s' } });

test('TPS uses visible response tokens and weights by stream time, excluding TTFT and thinking', () => {
  const data = trajectoryMetrics({ trajectory:{ generatorMetadata:[chat('a',100,'1s'),chat('b',200,'4s')],steps:[] } });
  assert.equal(data.tps,60); assert.equal(data.latestTps,50);
  assert.equal(data.modelSeconds,9); assert.equal(data.ttftSeconds,2);
  assert.equal(data.counts.output,500); assert.equal(data.counts.responseOutput,300);
});
test('duplicate request metadata and missing/zero duration never inflate speed', () => {
  const a = chat('a',100,'2s');
  const data = trajectoryMetrics({ trajectory:{generatorMetadata:[a,a,chat('b',500,'0s'),chat('c',500,undefined)]} });
  assert.equal(data.requests,3); assert.equal(data.measuredRequests,1); assert.equal(data.tps,50); assert.equal(data.missingTiming,2);
  assert.equal(trajectoryMetrics({trajectory:{}}).tps,null);
});
test('overlapping tool execution is counted once, including tools without toolCall metadata', () => {
  const data = trajectoryMetrics({trajectory:{steps:[
    {type:'CORTEX_STEP_TYPE_SEARCH_WEB',metadata:{startedAt:'2026-10-06T08:00:00Z',completedAt:'2026-10-06T08:00:04Z'}},
    {type:'CORTEX_STEP_TYPE_RUN_COMMAND',metadata:{startedAt:'2026-10-06T08:00:02Z',completedAt:'2026-10-06T08:00:06Z'}},
    {type:'CORTEX_STEP_TYPE_PLANNER_RESPONSE',metadata:{startedAt:'2026-10-06T08:00:00Z',completedAt:'2026-10-06T08:00:20Z'}},
  ]}});
  assert.equal(data.toolSeconds,6);
});
test('quota zero is real, omitted/invalid balances stay unknown, model groups stay distinct', () => {
  const data = quotaMetrics({response:{groups:[
    {displayName:'Gemini',buckets:[{bucketId:'gemini-5h',window:'5h',remainingFraction:0,resetTime:'2026-10-06T12:00:00Z'}]},
    {displayName:'Claude',buckets:[{bucketId:'3p-weekly',window:'weekly',remainingFraction:1.5}]},
  ]}},Date.parse('2026-10-06T08:00:00Z'));
  assert.equal(data[0].id,'gemini'); assert.equal(data[0].windows['5h'].remaining,0);
  assert.equal(data[0].windows.weekly.available,false); assert.equal(data[1].windows.weekly.remaining,null);
});
test('countdown reaches waiting state, never asserts that an expired balance has refilled', () => {
  const now = Date.parse('2026-10-06T08:00:00Z');
  assert.equal(countdown('2026-10-06T08:00:01Z',now),'00:00:01');
  assert.equal(countdown('2026-10-06T08:00:00Z',now),'等待刷新');
  assert.equal(countdown('2026-10-13T09:02:03Z',now),'7天 01:02:03');
  assert.equal(countdown(null,now),'—');
  assert.equal(seconds({seconds:'2',nanos:500000000}),2.5);
});
test('account switch clears old quota before a new account fails to load', async () => {
  let email = 'a@example.test', broken = false;
  const client = { call:async name => {
    if(name === 'GetUserStatus') return {userStatus:{email}};
    if(broken) throw new Error('quota unavailable');
    return {response:{groups:[{displayName:'A',buckets:[]}]}};
  }};
  const store = new MetricsStore(client); await store.refreshQuota(true);
  assert.equal(store.quota[0].name,'A'); email = 'b@example.test'; broken = true;
  await assert.rejects(store.refreshQuota(true)); assert.equal(store.quota,null); assert.equal(store.quotaAt,0);
});
test('RPC errors do not replace a cached quota with made-up percentages', async () => {
  const client = {discover:async()=>{throw new Error('offline');}};
  const store = new MetricsStore(client);store.quota=[{id:'saved'}];store.quotaAt=1000;
  const snapshot = await store.snapshot();assert.equal(snapshot.connection,'stale');assert.equal(snapshot.groups[0].id,'saved');assert.equal(snapshot.speed,null);
});

test('trajectoryMetrics exposes planModel, activeModel, and multi-model breakdown while preserving speed.model', () => {
  const hybrid = {
    trajectory: {
      cascadeId: '11111111-1111-1111-1111-111111111111',
      steps: [
        { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { userConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M668' } } } },
        { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', plannerResponse: { response: '1' } },
        { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', plannerResponse: { response: '1' } },
      ],
      generatorMetadata: [
        { stepIndices: [1], chatModel: { model: 'MODEL_PLACEHOLDER_M668', modelDisplayName: 'Orchestrator (Argon)', streamingDuration: '2s', usage: { responseId: 'r1', apiProvider: 'API_PROVIDER_GOOGLE_GEMINI', inputTokens: '100', cacheReadTokens: '400', outputTokens: '50', thinkingOutputTokens: '20' } } },
        { stepIndices: [2], chatModel: { model: 'MODEL_PLACEHOLDER_M669', modelDisplayName: 'Gemini Flash', streamingDuration: '1s', usage: { responseId: 'r2', apiProvider: 'API_PROVIDER_GOOGLE_GEMINI', inputTokens: '200', cacheReadTokens: '800', outputTokens: '80', thinkingOutputTokens: '10' }, chatStartMetadata: { contextWindowMetadata: { estimatedTokensUsed: 1200, maxContextTokens: 1000000 } } } },
      ],
    },
  };
  const m = trajectoryMetrics(hybrid);
  assert.equal(m.model, 'Gemini Flash');
  assert.equal(m.context.model, 'Gemini Flash');
  assert.equal(m.planModel, 'Orchestrator (Argon)');
  assert.equal(m.activeModel, 'Gemini Flash');
  assert.equal(m.modelUsage.planModel, 'Orchestrator (Argon)');
  assert.equal(m.modelUsage.activeModel, 'Gemini Flash');
  assert.equal(m.modelUsage.totalRequests, 2);
  assert.equal(m.modelUsage.totalTokens, 1630);
  assert.equal(m.modelUsage.outputTokens, 130);
  assert.deepEqual(m.modelUsage.models.map(x => [x.id, x.role, x.requests, x.totalTokens]), [
    ['gemini-flash', 'worker', 1, 1080],
    ['orchestrator-argon', 'plan', 1, 550],
  ]);
});
