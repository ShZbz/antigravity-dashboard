import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,writeFile,unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {UsageLedger,DesktopUsage,usageRecords,dateKey} from '../usage.mjs';
import {MetricsStore} from '../store.mjs';
import {extractRequestIdentity} from '../../../src/telemetry/identity.ts';
import {baseModelName} from '../../../src/ui/usage-modal/palette.ts';
const scope=s=>createHash('sha256').update(s).digest('hex'),account=scope('account A');
const id='11111111-1111-1111-1111-111111111111',other='22222222-2222-2222-2222-222222222222';
const raw=(options={})=>({trajectory:{steps:[{type:'CORTEX_STEP_TYPE_PLANNER_RESPONSE',metadata:{createdAt:'2026-10-10T16:05:00Z',...options.metadata}}],generatorMetadata:[{stepIndices:[0],chatModel:{modelDisplayName:options.model||'Gemini 3.8',...(options.start?{chatStartMetadata:{createdAt:options.start}}:{}),usage:{apiProvider:'API_PROVIDER_GOOGLE_GEMINI',responseId:'private-request-id',inputTokens:'100',cacheReadTokens:'900',cacheWriteTokens:'20',outputTokens:'80',thinkingOutputTokens:'30',...options.usage}}}]}});
async function fixture(t){const dir=await mkdtemp(join(tmpdir(),'ag-usage-'));t.after(()=>rm(dir,{recursive:true,force:true}));return new UsageLedger(dir);}
test('usage survives restart, upserts, and deduplicates across conversations',async t=>{
 const ledger=await fixture(t);await Promise.all([ledger.ingest(account,id,raw()),ledger.ingest(account,id,raw())]);
 await ledger.ingest(account,other,raw());let summary=await new UsageLedger(ledger.directory).summary(account,Date.parse('2026-10-11T02:00:00Z'));
 assert.equal(summary.totalTokens,1100);assert.equal(summary.requests,1);assert.equal(summary.todayTokens,1100);
 await ledger.ingest(account,id,raw({usage:{outputTokens:100}}));summary=await ledger.summary(account);assert.equal(summary.totalTokens,1120);
 await ledger.ingest(account,id,{trajectory:{generatorMetadata:[]}});assert.equal((await ledger.summary(account)).totalTokens,1120);
 const content=await readFile(ledger.file(account,id),'utf8');assert.equal(content.includes('private-request-id'),false);assert.equal(content.includes(id),false);
 assert.equal((await ledger.summary(scope('other'))).totalTokens,0);assert.throws(()=>ledger.file(account,'../escape'));
});
test('request time wins, planner-created is fallback, and unknown dates stay out of today',async t=>{
 assert.equal(dateKey(Date.parse('2026-10-10T16:05:00Z')),'2026-10-11');
 assert.equal(usageRecords(raw(),id)[0].timeBasis,'planner-created');
 const start=usageRecords(raw({start:'2026-10-10T15:59:59Z'}),id)[0];assert.equal(dateKey(start.at),'2026-10-10');assert.equal(start.timeBasis,'request-start');
 const ledger=await fixture(t);await ledger.ingest(account,id,raw({metadata:{createdAt:undefined}}));
 const summary=await ledger.summary(account,Date.parse('2026-10-11T02:00:00Z'));assert.equal(summary.unknownTokens,1100);assert.equal(summary.unknownRequests,1);assert.equal(summary.todayTokens,0);assert.equal(summary.totalTokens,1100);
 await ledger.ingest(account,id,raw());assert.equal((await ledger.summary(account)).unknownRequests,0);
});
test('thinking is included once, anomalous TPS is irrelevant, partial fields do not destroy known counts',async t=>{
 const r=usageRecords(raw(),id)[0];assert.equal(r.output,80);assert.equal(r.uncached+r.cacheRead+r.cacheWrite+r.output,1100);
 const ledger=await fixture(t);await ledger.ingest(account,id,raw());await ledger.ingest(account,id,raw({usage:{outputTokens:'invalid'}}));
 const summary=await ledger.summary(account);assert.equal(summary.totalTokens,1100);assert.equal(summary.partialRequests,0);
 await ledger.ingest(account,other,raw({usage:{responseId:'partial-only',outputTokens:'invalid'}}));
 assert.equal((await ledger.summary(account)).partialRequests,1);
 const invalid=raw({usage:{inputTokens:'bad',cacheReadTokens:'bad',outputTokens:'50'}});assert.equal(usageRecords(invalid,id)[0].partial,true);
});
test('weekly/monthly buckets use the configured calendar, unreadable records are reported',async t=>{
 const ledger=await fixture(t);await ledger.ingest(account,id,raw({start:'2026-09-30T16:00:00Z'}));
 await ledger.ingest(account,other,raw({usage:{responseId:'request-two'},start:'2026-10-11T00:00:00Z'}));
 let summary=await ledger.summary(account,Date.parse('2026-10-11T08:00:00Z'));assert.equal(summary.monthTokens,2200);assert.equal(summary.weekTokens,1100);
 await writeFile(ledger.file(account,other),'{broken');summary=await new UsageLedger(ledger.directory).summary(account);assert.equal(summary.unreadableFiles,1);
});
test('backfill refreshes changed trajectories and isolates an account change in flight',async t=>{
 const ledger=await fixture(t);let calls=0,release;const store={identity:account,epoch:1,listConversations:async()=>[{id,modifiedAt:'one',status:'DONE'}],client:{trajectory:async()=>{calls++;return raw();}}};
 const tracker=new DesktopUsage(store,ledger);await tracker.sync();await tracker.sync();assert.equal(calls,1);assert.equal((await tracker.snapshot()).totalTokens,1100);
 store.listConversations=async()=>[{id:other,modifiedAt:'two',status:'DONE'}];let started;const waitStart=new Promise(r=>{started=r;});store.client.trajectory=()=>{started();return new Promise(r=>{release=r;});};
 const pending=tracker.sync();await waitStart;store.identity=scope('B');store.epoch++;release(raw());await pending;
 assert.equal((await ledger.summary(store.identity)).totalTokens,0);
});
test('MetricsStore forwards authenticated raw records and preserves live speed on ledger failure',async()=>{
 const history={load:async()=>null,save:async()=>null};let scopeSeen=null;
 const client={discover:async()=>({pid:1}),call:async name=>name==='GetUserStatus'?{userStatus:{email:'fixture@example.test'}}:{},trajectory:async()=>raw()};
 const store=new MetricsStore(client,{history,onTrajectory:async s=>{scopeSeen=s;throw Error('disk unavailable');}});const result=await store.snapshot({conversationId:id});
 assert.equal(scopeSeen,scope('fixture@example.test'));assert.equal(store.usagePersistenceError,true);assert.equal(result.speed.counts.input,100);
 store.onTrajectory=async()=>{};await store.snapshot({conversationId:id,force:true});assert.equal(store.usagePersistenceError,false);
});
test('IDE usage keeps a separate ledger and source across collector restarts',async t=>{
 const desktop=await fixture(t),ide=new UsageLedger(join(desktop.directory,'ide'),{source:'ide-local'});
 const store={identity:account,epoch:1,listConversations:async()=>[{id,modifiedAt:'one',status:'DONE'}],client:{trajectory:async()=>raw()}};
 const tracker=new DesktopUsage(store,ide);await tracker.sync();assert.equal((await tracker.snapshot()).source,'ide-local');assert.equal((await tracker.snapshot()).totalTokens,1100);
 assert.equal((await desktop.summary(account)).totalTokens,0);
 const restarted=new DesktopUsage(store,new UsageLedger(ide.directory,{source:'ide-local'}));await restarted.sync();assert.equal((await restarted.snapshot()).totalTokens,1100);assert.equal((await restarted.snapshot()).requests,1);
});
test('MetricsStore retains WeakRefs in entry.rawWeak and ancestorRaws without entry.rawRef and hits sameRaw fast path',async()=>{
 const history={load:async()=>null,save:async()=>null};
 const currentRaw=raw();
 const ancestorRaw=raw({usage:{responseId:'ancestor-req',outputTokens:'120'}});
 const entries=new Map([[id,{data:currentRaw,rev:1}],[other,{data:ancestorRaw,rev:1}]]);
 let onTrajectoryCalls=0,trajectoryCalls=0;
 const client={
  discover:async()=>({pid:1}),
  call:async name=>name==='GetUserStatus'?{userStatus:{email:'weakref@example.test'}}:{},
  reader:{entries},
  trajectory:async tid=>{trajectoryCalls++;return tid===other?ancestorRaw:currentRaw;}
 };
 const store=new MetricsStore(client,{history,timelineStore:null,onTrajectory:async()=>{onTrajectoryCalls++;}});
 await store.snapshot({conversationId:id});
 const entry=store.sessions.get(id);
 assert.equal('rawRef' in entry,false);
 assert.equal(entry.rawWeak instanceof WeakRef,true);
 assert.equal(entry.rawWeak.deref(),currentRaw);
 assert.equal(onTrajectoryCalls,1);
 assert.equal(trajectoryCalls,1);

 entry.updatedAt=0;
 const fast=await store.session(id);
 assert.equal(trajectoryCalls,2);
 assert.equal(onTrajectoryCalls,1);
 assert.equal(fast.counts.input,100);

 await store.snapshot({conversationId:other});
 const ancestorEntry=store.sessions.get(other);
 assert.equal('rawRef' in ancestorEntry,false);
 assert.equal(ancestorEntry.rawWeak instanceof WeakRef,true);
 ancestorEntry.rawWeak=null;
 store.refreshAncestorUsage(store.identity,store.epoch,other,null,false);
 const pending=store.ancestorPending.get(`${store.identity}:${other}`);
 assert.ok(pending);
 await pending;
 const weakAncestor=store.ancestorRaws.get(`${store.identity}:${other}`);
 assert.equal(weakAncestor instanceof WeakRef,true);
 assert.equal(weakAncestor.deref(),ancestorRaw);
 assert.equal('rawRef' in ancestorEntry,false);
 assert.equal(ancestorEntry.rawWeak instanceof WeakRef,true);
 assert.equal(ancestorEntry.rawWeak.deref(),ancestorRaw);
});

test('incremental summary avoids re-reading unchanged files while detecting updates, deletions, corruptions, timezone/rollover, and ownership changes',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'ag-usage-inc-'));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const reads=[];
 const ledger=new UsageLedger(dir,{
  knownAccounts:{},
  fs:{
   readFile:async(p,...args)=>{reads.push(p);return await readFile(p,...args);}
  }
 });
 const accountB=scope('account B');
 const conv3='33333333-3333-3333-3333-333333333333';
 const day1=Date.parse('2026-10-11T02:00:00Z');
 const day2=Date.parse('2026-10-12T02:00:00Z');
 await ledger.ingest(account,id,raw({usage:{responseId:'r-1',inputTokens:'100',cacheReadTokens:'0',cacheWriteTokens:'0',outputTokens:'50'}}));
 await ledger.ingest(account,other,raw({usage:{responseId:'r-2',inputTokens:'200',cacheReadTokens:'0',cacheWriteTokens:'0',outputTokens:'50'}}));
 await ledger.ingest(accountB,conv3,raw({usage:{responseId:'r-3',inputTokens:'300',cacheReadTokens:'0',cacheWriteTokens:'0',outputTokens:'50'}}));

 reads.length=0;
 let sumA=await ledger.summary(account,day1);
 assert.equal(sumA.totalTokens,400);
 const ledgerReads=()=>reads.filter(p=>/[a-f0-9]{64}\.json$/.test(p));
 assert.equal(ledgerReads().length,0);

 // Cold ledger instance reads all 3 files once, then 0 on subsequent calls.
 const coldReads=[];
 const cold=new UsageLedger(dir,{
  knownAccounts:{},
  fs:{readFile:async(p,...args)=>{coldReads.push(p);return await readFile(p,...args);}}
 });
 const coldLedgerReads=()=>coldReads.filter(p=>/[a-f0-9]{64}\.json$/.test(p));
 assert.equal((await cold.summary(account,day1)).totalTokens,400);
 assert.equal(coldLedgerReads().length,3);

 coldReads.length=0;
 assert.equal((await cold.summary(account,day1)).totalTokens,400);
 assert.equal(coldLedgerReads().length,0);

 // Same-tick, same-size rewrite via ingestRows updates index directly without re-reading or re-parsing on summary().
 await ledger.ingest(account,id,raw({usage:{responseId:'r-1',inputTokens:'123',cacheReadTokens:'0',cacheWriteTokens:'0',outputTokens:'50'}}));
 reads.length=0;
 const origParse=JSON.parse;
 let parseCalls=0;
 JSON.parse=(...args)=>{parseCalls++;return origParse(...args);};
 t.after(()=>{JSON.parse=origParse;});
 try{
  sumA=await ledger.summary(account,day1);
  assert.equal(sumA.totalTokens,423);
  assert.equal(ledgerReads().length,0);
  assert.equal(parseCalls,0);
 }finally{
  JSON.parse=origParse;
 }

 // External file modification is detected and ONLY the changed file is re-read.
 const externalDoc=JSON.parse(await readFile(ledger.file(account,other),'utf8'));
 externalDoc.records[0].output=150;
 await new Promise(r=>setTimeout(r,20));
 await writeFile(ledger.file(account,other),JSON.stringify(externalDoc));
 reads.length=0;
 parseCalls=0;
 JSON.parse=(...args)=>{parseCalls++;return origParse(...args);};
 try{
  sumA=await ledger.summary(account,day1);
  assert.equal(sumA.totalTokens,523);
  assert.deepEqual(ledgerReads(),[ledger.file(account,other)]);
  assert.equal(parseCalls,1);
 }finally{
  JSON.parse=origParse;
 }

 // Corrupt file on disk is reported once and cached until repaired.
 await new Promise(r=>setTimeout(r,20));
 await writeFile(ledger.file(account,other),'{broken');
 reads.length=0;
 sumA=await ledger.summary(account,day1);
 assert.equal(sumA.unreadableFiles,1);
 assert.equal(sumA.totalTokens,173);
 assert.deepEqual(ledgerReads(),[ledger.file(account,other)]);
 reads.length=0;
 assert.equal((await ledger.summary(account,day1)).unreadableFiles,1);
 assert.equal(ledgerReads().length,0);

 // Repairing the file is detected without re-reading unchanged files.
 await new Promise(r=>setTimeout(r,20));
 await writeFile(ledger.file(account,other),JSON.stringify(externalDoc));
 reads.length=0;
 sumA=await ledger.summary(account,day1);
 assert.equal(sumA.unreadableFiles,0);
 assert.equal(sumA.totalTokens,523);
 assert.deepEqual(ledgerReads(),[ledger.file(account,other)]);

 // External deletion is detected without re-reading remaining files.
 await unlink(ledger.file(account,other));
 reads.length=0;
 sumA=await ledger.summary(account,day1);
 assert.equal(sumA.totalTokens,173);
 assert.equal(ledgerReads().length,0);

 // Manual usage add & delete invalidate/update incremental state cleanly.
 reads.length=0;
 const manual=await ledger.addManualUsage(account,{id:'manual-inc-1',timestamp:day1,prompt:80,output:20,model:'Manual'});
 assert.equal((await ledger.summary(account,day1)).totalTokens,273);
 assert.equal(ledgerReads().length,0);
 assert.equal(await ledger.deleteManualUsage(account,manual.id),true);
 assert.equal((await ledger.summary(account,day1)).totalTokens,173);
 assert.equal(ledgerReads().length,0);

 // Timezone & day rollover recompute buckets without re-reading <sha256>.json files.
 reads.length=0;
 const nextDay=await ledger.summary(account,day2);
 assert.equal(nextDay.today,'2026-10-12');
 assert.equal(nextDay.todayTokens,0);
 assert.equal(nextDay.totalTokens,173);
 ledger.timeZone='UTC';
 const utcDay=await ledger.summary(account,Date.parse('2026-10-10T23:30:00Z'));
 assert.equal(utcDay.today,'2026-10-10');
 assert.equal(utcDay.todayTokens,173);
 assert.equal(ledgerReads().length,0);

 // Cross-account duplicate + registerOwnership + registerAccount update without re-reading ledger files.
 await ledger.ingest(accountB,id,raw({usage:{responseId:'r-1',inputTokens:'123',cacheReadTokens:'0',cacheWriteTokens:'0',outputTokens:'50'}}));
 await ledger.registerOwnership(id,accountB,{overwrite:true});
 reads.length=0;
 assert.equal((await ledger.summary(account,day1)).totalTokens,0);
 assert.equal((await ledger.summary(accountB,day1)).totalTokens,523);
 await ledger.registerAccount(accountB,{email:'b@example.test',primary:true});
 const allAfter=await ledger.summary('all',day1);
 assert.equal(allAfter.userMeta[accountB].email,'b@example.test');
 assert.equal(ledgerReads().length,0);
});

test('read operations (summary/getAccounts) are not head-of-line blocked by in-flight writes while writes stay serialized',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'ag-usage-sched-'));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 let releaseWrite,enteredFirstWrite;
 const firstWriteEntered=new Promise(r=>{enteredFirstWrite=r;});
 const writeOrder=[];
 const ledger=new UsageLedger(dir,{
  knownAccounts:{},
  fs:{
   writeFile:async(p,data,...args)=>{
    writeOrder.push(p);
    if(writeOrder.length===1){
     enteredFirstWrite();
     await new Promise(r=>{releaseWrite=r;});
    }
    return await writeFile(p,data,...args);
   }
  }
 });

 const seed=new UsageLedger(dir,{knownAccounts:{}});
 await seed.ingest(account,id,raw());
 assert.equal((await ledger.summary(account)).totalTokens,1100);

 // Launch slow write (saveBackfillState) and second queued write (ingestRows).
 const firstWrite=ledger.saveBackfillState(account,'app',{});
 await firstWriteEntered;
 const secondWrite=ledger.ingest(account,other,raw({usage:{responseId:'queued-req',inputTokens:'50',cacheReadTokens:'0',cacheWriteTokens:'0',outputTokens:'50'}}));

 // summary() and getAccounts() must complete while firstWrite is still blocked.
 const readSummary=await Promise.race([
  ledger.summary(account),
  new Promise((_,rej)=>setTimeout(()=>rej(Error('summary head-of-line blocked')),500))
 ]);
 const readAccounts=await Promise.race([
  ledger.getAccounts(account),
  new Promise((_,rej)=>setTimeout(()=>rej(Error('getAccounts head-of-line blocked')),500))
 ]);
 assert.equal(readSummary.totalTokens,1100);
 assert.ok(readAccounts.some(a=>a.id===account));
 // Verify secondWrite did NOT run before firstWrite released.
 assert.equal(writeOrder.length,1);

 releaseWrite();
 await Promise.all([firstWrite,secondWrite]);
 assert.equal(writeOrder.length,2);
 assert.equal((await ledger.summary(account)).totalTokens,1200);
});

test('ingestRows merges monotonically, fills nulls, preserves document metadata, and recomputes partial',async t=>{
 const ledger=await fixture(t);
 const file=ledger.file(account,id);
 const recMono=scope('rec-mono');
 const recFill=scope('rec-fill');
 const recTie=scope('rec-tie');
 const recUnsupported=scope('rec-unsupported');
 const recStillNull=scope('rec-still-null');
 const t1=Date.parse('2026-10-10T16:05:00Z');
 const t2=Date.parse('2026-10-10T16:06:00Z');
 await ledger.ingestRows(account,id,[
  {id:recMono,at:null,model:'Gemini 4 Neon (High)',uncached:100,cacheRead:900,cacheWrite:20,output:2000,partial:false,timeBasis:'unknown'},
 ]);
 const seeded=JSON.parse(await readFile(file,'utf8'));
 seeded.metadata={source:'remote-manual',projectName:'keep-meta',note:'persist'};
 seeded.isLegacy=true;
 seeded.id=id;
 seeded.hash=scope(id);
 await writeFile(file,JSON.stringify(seeded));

 // Smaller regressed snapshot must not overwrite output: 2000, yet fills non-null at/timeBasis and preserves top-level doc keys.
 await ledger.ingestRows(account,id,[
  {id:recMono,at:t1,model:'Gemini 4 Neon (Low)',uncached:100,cacheRead:900,cacheWrite:20,output:100,partial:true,timeBasis:'request-start'},
  {id:recFill,at:t1,model:'Gemini 4 Neon (High)',uncached:100,cacheRead:null,cacheWrite:20,output:2000,partial:true,timeBasis:'request-start'},
  {id:recTie,at:t1,model:'Gemini 4 Neon (Medium)',uncached:100,cacheRead:200,cacheWrite:0,output:50,partial:false,timeBasis:'planner-created'},
  {id:recUnsupported,at:t1,model:'Custom Model',uncached:100,cacheRead:0,cacheWrite:0,output:50,partial:true,timeBasis:'request-start'},
  {id:recStillNull,at:t1,model:'Gemini 4 Neon (High)',uncached:100,cacheRead:0,cacheWrite:0,output:null,partial:false,timeBasis:'request-start'},
 ]);
 await ledger.ingestRows(account,id,[
  {id:recFill,at:null,model:'Gemini 4 Neon (Low)',uncached:100,cacheRead:900,cacheWrite:20,output:100,partial:false,timeBasis:'unknown'},
  {id:recTie,at:t2,model:'Gemini 4 Neon (High)',uncached:100,cacheRead:200,cacheWrite:0,output:50,partial:false,timeBasis:'request-start'},
  {id:recUnsupported,at:t1,model:'Custom Model',uncached:100,cacheRead:0,cacheWrite:0,output:80,partial:true,timeBasis:'request-start'},
 ]);

 const doc=JSON.parse(await readFile(file,'utf8'));
 assert.deepEqual(doc.metadata,{source:'remote-manual',projectName:'keep-meta',note:'persist'});
 assert.equal(doc.isLegacy,true);
 assert.equal(doc.id,id);
 assert.equal(doc.hash,scope(id));

 const byId=new Map(doc.records.map(r=>[r.id,r]));
 assert.equal(byId.get(recMono).output,2000);
 assert.equal(byId.get(recMono).model,'Gemini 4 Neon (High)');
 assert.equal(byId.get(recMono).at,t1);
 assert.equal(byId.get(recMono).timeBasis,'request-start');
 assert.equal(byId.get(recMono).partial,false);

 assert.equal(byId.get(recFill).output,2000);
 assert.equal(byId.get(recFill).cacheRead,900);
 assert.equal(byId.get(recFill).at,t1);
 assert.equal(byId.get(recFill).partial,false);

 assert.equal(byId.get(recTie).model,'Gemini 4 Neon (High)');
 assert.equal(byId.get(recTie).at,t2);
 assert.equal(byId.get(recTie).timeBasis,'request-start');

 assert.equal(byId.get(recUnsupported).output,80);
 assert.equal(byId.get(recUnsupported).partial,true);

 assert.equal(byId.get(recStillNull).output,null);
 assert.equal(byId.get(recStillNull).partial,true);
});

test('extractRequestIdentity and usageRecords do not collide on empty stepIndices: []',()=>{
 const first=extractRequestIdentity({stepIndices:[],chatModel:{usage:{}}}, {index:0,conversationId:id,fallback:'conversation'});
 const second=extractRequestIdentity({stepIndices:[],chatModel:{usage:{}}}, {index:1,conversationId:id,fallback:'conversation'});
 assert.equal(first.key,`fallback:${id}:[0]:undated`);
 assert.equal(second.key,`fallback:${id}:[1]:undated`);
 assert.notEqual(first.hash,second.hash);
 const populated=extractRequestIdentity({stepIndices:[3,4],chatModel:{usage:{}}}, {index:0,conversationId:id,fallback:'conversation'});
 assert.equal(populated.key,`fallback:${id}:[3,4]:undated`);

 const rows=usageRecords({
  trajectory:{
   steps:[],
   generatorMetadata:[
    {stepIndices:[],chatModel:{modelDisplayName:'Gemini 4 Neon (High)',usage:{apiProvider:'API_PROVIDER_GOOGLE_GEMINI',inputTokens:'10',outputTokens:'20'}}},
    {stepIndices:[],chatModel:{modelDisplayName:'Gemini 4 Neon (High)',usage:{apiProvider:'API_PROVIDER_GOOGLE_GEMINI',inputTokens:'30',outputTokens:'40'}}},
   ],
  },
 },id);
 assert.equal(rows.length,2);
 assert.notEqual(rows[0].id,rows[1].id);
});

test('usageRecords marks partial when uncached is 0 and cacheRead or cacheWrite > 0 on unsupported provider',()=>{
 const readUnsupported=usageRecords(raw({
  usage:{apiProvider:'API_PROVIDER_UNKNOWN',inputTokens:'0',cacheReadTokens:'500',cacheWriteTokens:'0',outputTokens:'50'},
 }),id);
 assert.equal(readUnsupported[0].partial,true);

 const writeUnsupported=usageRecords(raw({
  usage:{apiProvider:'API_PROVIDER_UNKNOWN',inputTokens:'0',cacheReadTokens:'0',cacheWriteTokens:'200',outputTokens:'50'},
 }),id);
 assert.equal(writeUnsupported[0].partial,true);

 const missingProvider=usageRecords(raw({
  usage:{apiProvider:undefined,inputTokens:'0',cacheReadTokens:'500',cacheWriteTokens:'0',outputTokens:'50'},
 }),id);
 assert.equal(missingProvider[0].partial,true);

 const supported=usageRecords(raw({
  usage:{apiProvider:'API_PROVIDER_GOOGLE_GEMINI',inputTokens:'0',cacheReadTokens:'500',cacheWriteTokens:'0',outputTokens:'50'},
 }),id);
 assert.equal(supported[0].partial,false);
});

test('addManualUsage rejects negative and invalid numeric token fields without writing corrupt rows',async t=>{
 const ledger=await fixture(t);
 const badPayloads=[
  {tokens:{prompt:-1}},
  {prompt:-1},
  {tokens:{prompt:100},prompt:-5},
  {tokens:{candidates:-1}},
  {candidates:-1},
  {output:-1},
  {tokens:{total:-1}},
  {total:-1},
  {cacheRead:-1},
  {cacheWrite:-1},
  {prompt:1.5},
  {output:Number.NaN},
  {total:Number.MAX_SAFE_INTEGER+1},
  {prompt:Number.MAX_SAFE_INTEGER,output:1},
 ];
 for(const payload of badPayloads){
  await assert.rejects(()=>ledger.addManualUsage(account,payload),/Invalid manual usage token count/);
 }
 const summary=await ledger.summary(account);
 assert.equal(summary.unreadableFiles,0);
 assert.equal(summary.totalTokens,0);

 const validZero=await ledger.addManualUsage(account,{id:'manual-zero',prompt:0,output:0,cacheRead:0,cacheWrite:0,model:'Manual'});
 assert.equal(validZero.tokens.total,0);
 assert.equal((await ledger.summary(account)).unreadableFiles,0);
});

test('baseModelName merges legacy Gemini 4 and current element models cleanly while preserving Orchestrator labels',()=>{
 assert.equal(baseModelName('gemini-4-neon'),'Gemini Neon');
 assert.equal(baseModelName('gemini-4-neon-high'),'Gemini Neon');
 assert.equal(baseModelName('gemini-4-neon-xhigh'),'Gemini Neon');
 assert.equal(baseModelName('Gemini 4 Neon (High)'),'Gemini Neon');
 assert.equal(baseModelName('Gemini Neon (Extra)'),'Gemini Neon');
 assert.equal(baseModelName('gemini-neon-s'),'Gemini Neon');
 assert.equal(baseModelName('gemini-4-carbon-c'),'Gemini Carbon');
 assert.equal(baseModelName('Gemini Helium (Minimal)'),'Gemini Helium');
 assert.equal(baseModelName('gemini-helium-minimal'),'Gemini Helium');
 assert.equal(baseModelName('gemini-helium-c'),'Gemini Helium');
 assert.equal(baseModelName('Gemini 4 Hydrogen (Orchestrator)'),'Gemini Hydrogen');
 assert.equal(baseModelName('Orchestrator (Argon)'),'Orchestrator (Argon)');
});

test('ingestRows skips disk write and JSON.stringify when unchanged, normalizes unsorted legacy files, and trimCaches bounds projectDirtyRelPaths',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'ag-usage-opt05-'));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 let writeCalls=0;
 const ledger=new UsageLedger(dir,{
  knownAccounts:{},
  fs:{
   writeFile:async(p,data,...args)=>{writeCalls++;return await writeFile(p,data,...args);}
  }
 });
 const recA={id:'1'.repeat(64),at:Date.parse('2026-10-10T16:05:00Z'),model:'Gemini 2.5 Pro',uncached:100,cacheRead:20,cacheWrite:0,output:50,partial:false,timeBasis:'request-start'};
 const recB={id:'2'.repeat(64),at:Date.parse('2026-10-10T16:06:00Z'),model:'Gemini 2.5 Pro',uncached:200,cacheRead:40,cacheWrite:0,output:80,partial:false,timeBasis:'request-start'};

 // Initial write creates sorted file and bumps revision.
 await ledger.ingestRows(account,id,[recB,recA]);
 assert.equal(writeCalls,1);
 assert.equal(ledger.revision,1);
 assert.equal(ledger.projectDirtyRelPaths.size,1);

 // (a) Identical and regressed-monotonic no-op ingest skips sort, JSON.stringify, disk write, and revision bump.
 ledger.dirtyRelPaths.clear();
 ledger.projectDirtyRelPaths.clear();
 writeCalls=0;
 let stringifyCalls=0;
 const origStringify=JSON.stringify;
 JSON.stringify=function(...args){stringifyCalls++;return origStringify.apply(this,args);};
 try{
  await ledger.ingestRows(account,id,[recA,recB]);
  await ledger.ingestRows(account,id,[{...recA,output:10,partial:true}]);
 }finally{
  JSON.stringify=origStringify;
 }
 assert.equal(writeCalls,0,'unchanged ingestRows must skip disk write');
 assert.equal(ledger.revision,1,'unchanged ingestRows must not bump revision');
 assert.equal(stringifyCalls,0,'unchanged ingestRows must skip JSON.stringify');
 assert.equal(ledger.dirtyRelPaths.size,0);
 assert.equal(ledger.projectDirtyRelPaths.size,0);

 // Genuine field update persists cleanly.
 await ledger.ingestRows(account,id,[{...recA,output:75}]);
 assert.equal(writeCalls,1);
 assert.equal(ledger.revision,2);

 // (b) Unsorted legacy file on disk still gets normalized to sorted order on ingest even when values match.
 const legacyFile=ledger.file(account,other);
 await writeFile(legacyFile,JSON.stringify({schema:1,account,records:[recB,recA]}));
 writeCalls=0;
 const revBeforeNormalize=ledger.revision;
 await ledger.ingestRows(account,other,[recA,recB]);
 assert.equal(writeCalls,1,'unsorted legacy file must be rewritten in sorted order');
 assert.equal(ledger.revision,revBeforeNormalize+1);
 const normalized=JSON.parse(await readFile(legacyFile,'utf8'));
 assert.deepEqual(normalized.records.map(r=>r.id),[recA.id,recB.id]);

 // Repeat ingest after normalization is a true no-op.
 writeCalls=0;
 await ledger.ingestRows(account,other,[recA,recB]);
 assert.equal(writeCalls,0);
 assert.equal(ledger.revision,revBeforeNormalize+1);

 // (c) trimCaches() bounds projectDirtyRelPaths above maxProjectDirtyPaths without breaking normal tracking.
 ledger.projectDirtyRelPaths.clear();
 ledger._markDirtyRelPath(account,'a'.repeat(64)+'.json');
 ledger._markDirtyRelPath(account,'b'.repeat(64)+'.json');
 ledger._markDirtyRelPath(account,'c'.repeat(64)+'.json');
 ledger.trimCaches({maxProjectDirtyPaths:3});
 assert.equal(ledger.projectDirtyRelPaths.size,3,'at-threshold dirty paths must be preserved');
 ledger._markDirtyRelPath(account,'d'.repeat(64)+'.json');
 ledger.trimCaches({maxProjectDirtyPaths:3});
 assert.equal(ledger.projectDirtyRelPaths.size,0,'over-threshold dirty paths must be cleared');
 ledger._markDirtyRelPath(account,'e'.repeat(64)+'.json');
 assert.equal(ledger.projectDirtyRelPaths.size,1,'normal dirty path tracking must continue after trim');

 // Default threshold (512) preserves 512 entries and clears at 513.
 ledger.projectDirtyRelPaths.clear();
 for(let i=0;i<512;i++) ledger._markDirtyRelPath(account,`${String(i).padStart(64,'0')}.json`);
 ledger.trimCaches();
 assert.equal(ledger.projectDirtyRelPaths.size,512);
 ledger._markDirtyRelPath(account,`${'9'.repeat(64)}.json`);
 ledger.trimCaches();
 assert.equal(ledger.projectDirtyRelPaths.size,0);
});
