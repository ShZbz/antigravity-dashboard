import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contextMetrics, safeContext, formatModelName, normalizeModelId, isOrchestratorModel, modelContextReference, modelContextCapacity, modelCompressionLimit } from '../context.mjs';
import { trajectoryMetrics } from '../metrics.mjs';
import { SessionHistory, safeMetrics } from '../history.mjs';
import { MetricsStore } from '../store.mjs';

const id='11111111-1111-1111-1111-111111111111',scope='a'.repeat(64);
const raw=(used,max=256000,n=1)=>({trajectory:{cascadeId:id,generatorMetadata:Array.from({length:n},(_,i)=>({chatModel:{modelDisplayName:'Model A',usage:{messageId:String(i),inputTokens:'100',responseOutputTokens:'100',apiProvider:'API_PROVIDER_GOOGLE_GEMINI'},streamingDuration:'2s',chatStartMetadata:{contextWindowMetadata:{estimatedTokensUsed:used,maxContextTokens:max,tokenBreakdown:{prompt:'DO NOT SAVE'}}}}}))}});

test('context is latest request estimate, never accumulated tokens; 0 and over-capacity remain honest',()=>{
  const result=trajectoryMetrics(raw(112000,256000,3));
  assert.equal(result.context.usedTokens,112000);assert.equal(result.context.usedFraction,.4375);
  assert.equal(result.context.remainingTokens,144000);
  assert.equal(contextMetrics({estimatedTokensUsed:0,maxContextTokens:100}).usedFraction,0);
  const over=contextMetrics({estimatedTokensUsed:120,maxContextTokens:100});
  assert.equal(over.usedFraction,1.2);assert.equal(over.remainingTokens,0);
});
test('missing, invalid and unsafe counters cannot produce invented capacities or percentages',()=>{
  for(const estimatedTokensUsed of [-1,Infinity,'wrong',true,{},Number.MAX_SAFE_INTEGER+1])assert.equal(contextMetrics({estimatedTokensUsed,maxContextTokens:100}),null);
  assert.equal(contextMetrics({maxContextTokens:100}),null);
  for(const maxContextTokens of [undefined,0,-1,Infinity,'',true]){
    const value=contextMetrics({estimatedTokensUsed:20,maxContextTokens});
    assert.equal(value.usedTokens,20);assert.equal(value.maxTokens,null);assert.equal(value.usedFraction,null);
  }
});
test('latest model with absent context cannot inherit prior-model capacity',()=>{
  const first=raw(40,100).trajectory.generatorMetadata[0];
  const data=trajectoryMetrics({trajectory:{generatorMetadata:[first,{chatModel:{modelDisplayName:'Model B'}}]}});
  assert.equal(data.context,null);
});
test('only numeric context and sampled model/time enter history; lower usage survives compaction and restart',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'ag-context-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const history=new SessionHistory(directory);
  await history.save(scope,id,trajectoryMetrics(raw(80000,100000,3)));
  await history.save(scope,id,trajectoryMetrics(raw(20000,100000,1)));
  const restored=await new SessionHistory(directory).load(scope,id);
  assert.equal(restored.metrics.context.usedTokens,20000);assert.equal(restored.metrics.requests,3);
  const text=await readFile(history.file(scope,id),'utf8');assert.ok(!text.includes('DO NOT SAVE'));assert.ok(!text.includes('tokenBreakdown'));
  const clean=safeMetrics({...trajectoryMetrics(raw(20,100)),context:{usedTokens:20,maxTokens:100,usedFraction:999,credential:'secret'}},id);
  assert.equal(clean.context.usedFraction,.2);assert.ok(!JSON.stringify(clean).includes('secret'));
});
test('context-only records can persist while old v0.4 records without context still load',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'ag-context-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const history=new SessionHistory(directory);
  const data=trajectoryMetrics({trajectory:{generatorMetadata:[{chatModel:{chatStartMetadata:{contextWindowMetadata:{estimatedTokensUsed:0,maxContextTokens:100}}}}]}});
  await history.save(scope,id,data);assert.equal((await history.load(scope,id)).metrics.context.usedFraction,0);
  const old=trajectoryMetrics(raw(20));delete old.context;await history.save(scope,id,old);
  assert.equal((await history.load(scope,id)).metrics.tps,50);
});
test('live lower context updates even when cumulative TPS history is protected',async()=>{
  let n=3,used=80;
  const history={load:async()=>null,save:async()=>({savedAt:'2026-10-09T00:00:00Z'})};
  const store=new MetricsStore({trajectory:async()=>raw(used,100,n)},{history});store.identity=scope;
  await store.session(id,true);n=1;used=20;
  const current=await store.session(id,true);
  assert.equal(current.requests,3);assert.equal(current.context.usedFraction,.2);assert.equal(current.contextRestored,false);
});

test('provider references never override a valid host capacity or infer compaction', () => {
  assert.equal(modelContextCapacity('gemini-3.8-flash-n'), 1048576);
  assert.equal(modelContextCapacity('Gemini 3.8 Flash (High)'), 1048576);
  assert.equal(modelContextReference('Claude Sonnet 5.5 (Thinking)').label, '1M');
  assert.equal(modelContextReference('Claude Sonnet 4.6 (Thinking)').label, '1M');
  assert.equal(modelContextCapacity('Claude Sonnet 5.5 (Thinking)'), null,'Do not invent an exact number from the inspected 1M label');
  assert.equal(modelContextCapacity('GPT-OSS 120B (Medium)'), 131072);
  assert.equal(modelContextCapacity('unknown-model'), null);

  for(const model of ['gemini-3.8-flash-n','MODEL_PLACEHOLDER_M318','claude-sonnet-5.5','claude-sonnet-4-6','gpt-oss-120b'])assert.equal(modelCompressionLimit(model),null);

  assert.equal(formatModelName('gemini-3.8-flash-n'), 'Gemini 3.8 Flash');
  assert.equal(formatModelName('MODEL_PLACEHOLDER_M318'), 'Gemini 3.8 Flash (High)');
  assert.equal(formatModelName('MODEL_PLACEHOLDER_M319'), 'Gemini 3.8 Flash (Medium)');
  assert.equal(formatModelName('MODEL_PLACEHOLDER_M320'), 'Gemini 3.8 Flash (Low)');
  assert.equal(formatModelName('MODEL_PLACEHOLDER_M317'), 'MODEL_PLACEHOLDER_M317');

  const result = contextMetrics(
    { estimatedTokensUsed: 128000, maxContextTokens: 256000 },
    { model: 'gemini-3.8-flash-n' }
  );
  assert.equal(result.usedTokens, 128000);
  assert.equal(result.maxTokens, 256000);
  assert.equal(result.providerMaxTokens,1048576);
  assert.equal(result.capacitySource,'host-reported');
  assert.equal(result.compressionLimit,null);
  assert.equal(result.usedFraction,.5);
  assert.equal(result.compressionFraction,null);
  assert.equal(result.model, 'Gemini 3.8 Flash');
});
test('80% host occupancy stays 80% while the larger provider input reference is displayed separately',()=>{
 const result=contextMetrics({estimatedTokensUsed:80000,maxContextTokens:100000},{model:'Gemini 3.8 Flash (High)'});
 assert.equal(result.usedFraction,.8);assert.equal(result.remainingTokens,20000);assert.equal(result.providerMaxTokens,1048576);
});
test('equivalent model IDs normalize identically without changing versions or inventing effort',()=>{
 for(const family of ['sonnet','opus'])for(const version of ['4.6','5.5']){
  const dot=`claude-${family}-${version}`,dash=dot.replace('.', '-');
  assert.equal(formatModelName(dot),formatModelName(dash));assert.deepEqual(modelContextReference(dot),modelContextReference(dash));
  assert.equal(modelContextReference(dot).label,'1M');assert.ok(!formatModelName(dot).includes('Thinking'));
  assert.match(formatModelName(`Claude ${family} ${version} (Thinking)`),/\(Thinking\)$/);
 }
 assert.equal(formatModelName('MODEL_PLACEHOLDER_M35'),'Claude Sonnet 4.6 (Thinking)');
 assert.equal(formatModelName('MODEL_PLACEHOLDER_M26'),'Claude Opus 4.6 (Thinking)');
 assert.equal(formatModelName('MODEL_OPENAI_GPT_OSS_120B_MEDIUM'),'GPT-OSS 120B (Medium)');
});
test('unknown/family/specialized model names never inherit another model reference',()=>{
 for(const model of ['Gemini','gemini-3.8-flash-tts','gemini-3.8-flash-lite','Claude','claude-sonnet-4-5','claude-sonnet-4','claude-sonnet-5-5-custom','gpt-oss','gpt-oss-20b','MODEL_PLACEHOLDER_M317','MODEL_PLACEHOLDER_M421','user-gemini-3.8-flash-custom']){
  assert.equal(modelContextReference(model),null,model);assert.equal(formatModelName(model),model);
 }
 for(const model of [undefined,null,123,'',' \n\t'])assert.equal(modelContextReference(model),null);
});
test('known provider capacity cannot fabricate a missing, zero or invalid host denominator',()=>{
 for(const maxContextTokens of [undefined,0,-1,Infinity,'',true,{},Number.MAX_SAFE_INTEGER+1]){
  const value=contextMetrics({estimatedTokensUsed:20,maxContextTokens},{model:'Gemini 3.8 Flash (High)'});
  assert.equal(value.maxTokens,null);assert.equal(value.usedFraction,null);assert.equal(value.providerMaxTokens,1048576);
 }
});
test('saved derived fields and arbitrary reference/threshold data are never trusted',()=>{
 const value=safeContext({usedTokens:80000,maxTokens:100000,model:'Gemini 3.8 Flash (High)',usedFraction:.01,remainingTokens:999999,
  providerMaxTokens:999999999,providerCapacityLabel:'PRIVATE',providerCapacitySource:'https://example.com/private',compressionLimit:200000,compressionFraction:4,credential:'secret',breakdown:{private:'PRIVATE'}});
 assert.equal(value.usedFraction,.8);assert.equal(value.remainingTokens,20000);assert.equal(value.providerMaxTokens,1048576);
 assert.equal(value.compressionLimit,null);assert.equal(value.compressionFraction,null);assert.ok(!JSON.stringify(value).includes('PRIVATE'));assert.ok(!JSON.stringify(value).includes('secret'));
 assert.equal(safeContext({usedTokens:Infinity,maxTokens:100}),null);
});
test('provider reference and unknown threshold survive numeric history round trips',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'ag-context-reference-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 const history=new SessionHistory(directory),response=raw(128000,256000);
 response.trajectory.generatorMetadata[0].chatModel.modelDisplayName='Gemini 3.8 Flash (High)';
 await history.save(scope,id,trajectoryMetrics(response));const restored=(await history.load(scope,id)).metrics.context;
 assert.equal(restored.usedFraction,.5);assert.equal(restored.maxTokens,256000);assert.equal(restored.providerMaxTokens,1048576);assert.equal(restored.compressionLimit,null);
 const saved=JSON.parse(await readFile(history.file(scope,id),'utf8'));assert.equal(saved.metrics.context.providerCapacitySource,'https://ai.google.dev/gemini-api/docs/models/gemini-3.8-flash');
});
test('orchestrator, flash worker, and gemini element/claude 5.5 host placeholders format cleanly',()=>{
 assert.equal(formatModelName('MODEL_PLACEHOLDER_M668'),'Orchestrator (Argon)');
 assert.equal(formatModelName('MODEL_PLACEHOLDER_M669'),'Gemini Flash');
 assert.equal(formatModelName('gemini-pro-orchestrator-g1-pro'),'Orchestrator (Argon)');
 assert.equal(formatModelName('gemini-flash-worker-agy'),'Gemini Flash');
 assert.equal(formatModelName('MODEL_PLACEHOLDER_M417'),'Gemini Argon (High)');
 assert.equal(formatModelName('MODEL_PLACEHOLDER_M525'),'Gemini Hydrogen (High)');
 assert.equal(formatModelName('MODEL_PLACEHOLDER_M528'),'Gemini Hydrogen (XHigh)');
 assert.equal(formatModelName('MODEL_PLACEHOLDER_M530'),'Gemini Hydrogen (High)');
 assert.equal(formatModelName('MODEL_PLACEHOLDER_M532'),'Gemini Neon (High)');
 assert.equal(formatModelName('MODEL_PLACEHOLDER_M535'),'Gemini Neon (XHigh)');
 assert.equal(formatModelName('MODEL_PLACEHOLDER_M437'),'Gemini Carbon (Medium)');
 assert.equal(formatModelName('MODEL_PLACEHOLDER_M402'),'Claude Opus 5.5 (High)');
 assert.equal(formatModelName('MODEL_PLACEHOLDER_M405'),'Claude Sonnet 5.5 (High)');
 assert.equal(formatModelName('MODEL_PLACEHOLDER_M670'),'Gemini Carbon');
 assert.equal(normalizeModelId('MODEL_PLACEHOLDER_M668'),'orchestrator-argon');
 assert.equal(normalizeModelId('Orchestrator (Argon)'),'orchestrator-argon');
 assert.equal(normalizeModelId('MODEL_PLACEHOLDER_M669'),'gemini-flash');
 assert.equal(isOrchestratorModel('MODEL_PLACEHOLDER_M668'),true);
 assert.equal(isOrchestratorModel('MODEL_PLACEHOLDER_M669'),false);
});
test('context breakdown strictly whitelists numeric categories and survives history round trips',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'ag-context-bd-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 const history=new SessionHistory(directory);
 const dirtyBreakdown={
  instructionsAndToolsTokens:31000,
  conversationTokens:215567,
  totalTokens:246567,
  secret:'DO_NOT_LEAK',
  overheadSections:[
   {key:'tools',tokens:18200,itemCount:24,name:'secret_tool'},
   {key:'skills',tokens:8400,itemCount:42},
   {key:'system_prompt',tokens:4400},
   {key:'hacked_section',tokens:99999},
  ],
  conversation:{
   userTokens:12400,assistantTokens:45200,toolTokens:148000,
   systemTokens:3200,checkpointTokens:6767,errorTokens:0,
   messageCount:42,checkpointCount:1,rawText:'NEVER_SAVE',
  },
 };
 const payload=raw(246567,512000);
 payload.trajectory.generatorMetadata[0].chatModel.modelDisplayName='MODEL_PLACEHOLDER_M535';
 payload.trajectory.generatorMetadata[0].chatModel.chatStartMetadata.contextWindowMetadata.breakdown=dirtyBreakdown;
 const metrics=trajectoryMetrics(payload);
 assert.equal(metrics.context.model,'Gemini Neon (XHigh)');
 assert.equal(metrics.context.breakdown.instructionsAndToolsTokens,31000);
 assert.equal(metrics.context.breakdown.conversationTokens,215567);
 assert.equal(metrics.context.breakdown.overheadSections.length,3);
 assert.equal(metrics.context.breakdown.conversation.checkpointCount,1);
 assert.ok(!JSON.stringify(metrics).includes('DO_NOT_LEAK'));
 assert.ok(!JSON.stringify(metrics).includes('secret_tool'));
 assert.ok(!JSON.stringify(metrics).includes('hacked_section'));
 assert.ok(!JSON.stringify(metrics).includes('NEVER_SAVE'));
 await history.save(scope,id,metrics);
 const restored=(await history.load(scope,id)).metrics.context;
 assert.deepEqual(restored.breakdown,metrics.context.breakdown);
 const savedText=await readFile(history.file(scope,id),'utf8');
 assert.ok(!savedText.includes('DO_NOT_LEAK'));
 assert.ok(!savedText.includes('NEVER_SAVE'));
});
test('context sampledAt falls back to associated step timestamp preferring PLANNER_RESPONSE',()=>{
 const withPlanner=trajectoryMetrics({trajectory:{
  steps:[
   {type:'CORTEX_STEP_TYPE_RUN_COMMAND',metadata:{createdAt:'2026-12-07T10:00:00Z'}},
   {type:'CORTEX_STEP_TYPE_PLANNER_RESPONSE',metadata:{startedAt:'2026-12-07T10:01:00Z',completedAt:'2026-12-07T10:02:00Z'}},
  ],
  generatorMetadata:[{
   stepIndices:[0,1],
   chatModel:{modelDisplayName:'Model A',chatStartMetadata:{contextWindowMetadata:{estimatedTokensUsed:1000,maxContextTokens:10000}}},
  }],
 }});
 assert.equal(withPlanner.context.sampledAt,'2026-12-07T10:01:00.000Z');

 const withOtherStep=trajectoryMetrics({trajectory:{
  steps:[{type:'CORTEX_STEP_TYPE_RUN_COMMAND',metadata:{completedAt:'2026-12-07T10:05:00Z'}}],
  generatorMetadata:[{
   stepIndices:[0],
   chatModel:{modelDisplayName:'Model A',chatStartMetadata:{contextWindowMetadata:{estimatedTokensUsed:1000,maxContextTokens:10000}}},
  }],
 }});
 assert.equal(withOtherStep.context.sampledAt,'2026-12-07T10:05:00.000Z');

 const explicitWins=trajectoryMetrics({trajectory:{
  steps:[{type:'CORTEX_STEP_TYPE_PLANNER_RESPONSE',metadata:{createdAt:'2026-12-07T10:01:00Z'}}],
  generatorMetadata:[{
   stepIndices:[0],
   chatModel:{modelDisplayName:'Model A',chatStartMetadata:{createdAt:'2026-12-07T09:59:00Z',contextWindowMetadata:{estimatedTokensUsed:1000,maxContextTokens:10000}}},
  }],
 }});
 assert.equal(explicitWins.context.sampledAt,'2026-12-07T09:59:00.000Z');

 const absentCtx=trajectoryMetrics({trajectory:{
  steps:[{type:'CORTEX_STEP_TYPE_PLANNER_RESPONSE',metadata:{createdAt:'2026-12-07T10:01:00Z'}}],
  generatorMetadata:[
   raw(40,100).trajectory.generatorMetadata[0],
   {stepIndices:[0],chatModel:{modelDisplayName:'Model B'}},
  ],
 }});
 assert.equal(absentCtx.context,null);
});
test('m299, m427, gemini-3.7-flash, orchestrator variants, helium, and element host suffixes format cleanly',()=>{
 assert.equal(formatModelName('MODEL_PLACEHOLDER_M299'),'Gemini 3.7 Flash (Medium)');
 assert.equal(formatModelName('MODEL_PLACEHOLDER_M427'),'Gemini Carbon (High)');
 assert.equal(formatModelName('gemini-3.7-flash'),'Gemini 3.7 Flash');
 assert.equal(formatModelName('gemini-3-7-flash'),'Gemini 3.7 Flash');
 assert.equal(formatModelName('gemini-3.7-flash-high'),'Gemini 3.7 Flash (High)');
 assert.equal(modelContextReference('gemini-3.7-flash'),null);
 assert.equal(modelContextReference('MODEL_PLACEHOLDER_M299'),null);
 assert.equal(formatModelName('orchestrator-neon'),'Orchestrator (Neon)');
 assert.equal(formatModelName('gemini-pro-orchestrator-neon'),'Orchestrator (Neon)');
 assert.equal(formatModelName('Orchestrator (Helium)'),'Orchestrator (Helium)');
 assert.equal(formatModelName('gemini-pro-orchestrator-helium'),'Orchestrator (Helium)');
 assert.equal(formatModelName('gemini-pro-orchestrator-carbon'),'Orchestrator (Carbon)');
 assert.equal(formatModelName('gemini-pro-orchestrator-hydrogen'),'Orchestrator (Hydrogen)');
 assert.equal(formatModelName('gemini-pro-orchestrator'),'Orchestrator');
 assert.equal(normalizeModelId('gemini-pro-orchestrator-neon'),'orchestrator-neon');
 assert.equal(normalizeModelId('gemini-pro-orchestrator-helium'),'orchestrator-helium');
 assert.equal(isOrchestratorModel('orchestrator-neon'),true);
 assert.equal(isOrchestratorModel('gemini-pro-orchestrator-neon'),true);
 assert.equal(isOrchestratorModel('gemini-pro-orchestrator-helium'),true);
 assert.equal(isOrchestratorModel('gemini-pro-orchestrator'),true);
 assert.equal(formatModelName('gemini-4-neon-s'),'Gemini Neon');
 assert.equal(formatModelName('gemini-neon-s'),'Gemini Neon');
 assert.equal(formatModelName('gemini-neon-extra'),'Gemini Neon (Extra)');
 assert.equal(formatModelName('gemini-helium-minimal'),'Gemini Helium (Minimal)');
 assert.equal(formatModelName('Gemini Helium (Minimal)'),'Gemini Helium (Minimal)');
 assert.equal(formatModelName('gemini-helium-c'),'Gemini Helium');
 assert.equal(formatModelName('gemini-4-hydrogen-tiered-high'),'Gemini Hydrogen (High)');
 assert.equal(formatModelName('gemini-4-argon-c'),'Gemini Argon');
 assert.equal(formatModelName('gemini-4-argon-trial'),'Gemini Argon');
 assert.equal(formatModelName('gemini-4-neon-custom'),'gemini-4-neon-custom');
 assert.equal(formatModelName('MODEL_PLACEHOLDER_M461'),'Gemini Hydrogen (High)');
 assert.equal(formatModelName('MODEL_PLACEHOLDER_M463'),'Gemini Hydrogen (Low)');
 assert.equal(formatModelName('MODEL_PLACEHOLDER_M533'),'Gemini Neon (Medium)');
 assert.equal(formatModelName('MODEL_PLACEHOLDER_M537'),'Orchestrator (Neon)');
 assert.equal(isOrchestratorModel('MODEL_PLACEHOLDER_M537'),true);
 for(const [sample,expectedKey] of [
  ['Gemini Carbon (High)','gemini-carbon'],
  ['Gemini 4 Carbon (High)','gemini-carbon'],
  ['Gemini Argon (High)','gemini-argon'],
  ['Gemini Neon (Extra)','gemini-neon'],
  ['Gemini Helium (Minimal)','gemini-helium'],
  ['Gemini Hydrogen (High)','gemini-hydrogen'],
 ]){
  const ref=modelContextReference(sample);
  assert.equal(ref?.tokens,1048576,sample);
  assert.equal(ref?.label,'1,048,576',sample);
  assert.equal(ref?.kind,'provider-input-limit',sample);
  assert.equal(ref?.checkedAt,'2026-12-21',sample);
  assert.equal(ref?.source,`https://ai.google.dev/gemini-api/docs/models/${expectedKey}`,sample);
 }
 assert.equal(formatModelName('MODEL_PLACEHOLDER_M322'),'Gemini 3.8 Flash');
 assert.equal(formatModelName('gemini-3.8-flash-tiered'),'Gemini 3.8 Flash');
 assert.equal(formatModelName('gemini-3.8-flash-tiered-high'),'Gemini 3.8 Flash (High)');
 assert.equal(modelContextReference('MODEL_PLACEHOLDER_M322')?.tokens,1048576);
 assert.equal(formatModelName('MODEL_PLACEHOLDER_M198'),'Gemini 3.5 Flash Lite');
 assert.equal(formatModelName('gemini-3.5-flash-lite'),'Gemini 3.5 Flash Lite');
 assert.equal(modelContextReference('MODEL_PLACEHOLDER_M198'),null);
 assert.equal(modelContextReference('gemini-3.5-flash-lite'),null);
});
