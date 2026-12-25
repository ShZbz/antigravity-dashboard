import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdtemp,readFile,writeFile,mkdir,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {PreferencesStore} from '../../../compat/preferences.mjs';
const REPO=resolve(dirname(fileURLToPath(import.meta.url)),'..','..','..');
const create=createRequire(import.meta.url)('../../../compat/i18n.cjs');
async function fixture(t) {
  const directory=await mkdtemp(join(tmpdir(),'pulse-preferences-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const file=join(directory,'preferences.json');return {directory,file,store:new PreferencesStore({file})};
}
const connect=(language,store,extra={})=>language.connectPreferences({read:()=>store.get(),write:input=>store.set(input),...extra});

test('guide dismissal survives a fresh backend without selecting a language; older preference files migrate',async t=>{
  const {file,store}=await fixture(t);
  await store.set({languageGuideDismissed:true});
  assert.deepEqual((await new PreferencesStore({file}).get()).language,null);
  assert.equal((await store.get()).languageGuideDismissed,true);
  await writeFile(file,JSON.stringify({schema:1,language:'zh-CN',revision:1}));
  assert.equal((await store.get()).languageGuideDismissed,false);
  await Promise.all([store.set({languageGuideDismissed:true}),store.set({language:'en'})]);
  assert.equal((await store.get()).language,'en');assert.equal((await store.get()).languageGuideDismissed,true);
  await assert.rejects(store.set({languageGuideDismissed:false}));
});

test('Chinese and English survive a new backend and a renderer with empty origin storage',async t=>{
  const {file,store}=await fixture(t);assert.deepEqual(await store.get(),{language:null,languageGuideDismissed:false,usageGuideDismissed:false,modelTimelineEnabled:false,debugLaunchEnabled:false,usageFontScale:1,sidebarFontScale:1,inlineFontScale:1,inlineShowSpeed:true,inlineShowCache:true,inlineShowContext:true,inlineShowHeaderQuota:true,costCurrency:'USD',costExchangeRate:7.2,customModelPrices:{},themeStyle:'spectrum',revision:0});
  const first=create(null),controller=connect(first,store);await controller.ready;await controller.toggle();
  assert.equal(first.language,'zh-CN');controller.dispose();
  const afterRestart=create(null),restored=connect(afterRestart,new PreferencesStore({file}));await restored.ready;
  assert.equal(afterRestart.language,'zh-CN');await restored.toggle();restored.dispose();
  const again=create(null);await connect(again,new PreferencesStore({file})).ready;assert.equal(again.language,'en');
  const json=JSON.parse(await readFile(file,'utf8'));assert.deepEqual(Object.keys(json).sort(),['costCurrency','costExchangeRate','customModelPrices','debugLaunchEnabled','inlineFontScale','inlineShowCache','inlineShowContext','inlineShowHeaderQuota','inlineShowSpeed','language','languageGuideDismissed','modelTimelineEnabled','revision','schema','sidebarFontScale','themeStyle','usageFontScale','usageGuideDismissed']);
});

test('usage onboarding completion persists independently of language and language onboarding',async t=>{
  const {file,store}=await fixture(t);
  await writeFile(file,JSON.stringify({schema:1,language:'zh-CN',languageGuideDismissed:true,revision:1}));
  assert.equal((await store.get()).usageGuideDismissed,false,'Existing users also receive the new usage explanation');
  await store.set({usageGuideDismissed:true});await store.set({language:'en'});
  const saved=await new PreferencesStore({file}).get();assert.equal(saved.usageGuideDismissed,true);assert.equal(saved.languageGuideDismissed,true);assert.equal(saved.language,'en');
  await assert.rejects(store.set({usageGuideDismissed:false}));await assert.rejects(store.set({usageGuideDismissed:'true'}));
  const fresh=await fixture(t);await fresh.store.set({usageGuideDismissed:true});const first=await fresh.store.get();assert.equal(first.language,null);assert.equal(first.languageGuideDismissed,false);
});

test('existing browser choice migrates once; durable preference overrides stale browser storage',async t=>{
  const {store}=await fixture(t);const old=create('zh-CN');await connect(old,store).ready;
  assert.equal((await store.get()).language,'zh-CN');await store.set({language:'en'});
  const stale=create('zh-CN');await connect(stale,store).ready;assert.equal(stale.language,'en');
});

test('atomic rapid writes persist the final choice and reject unrecognized values/keys',async t=>{
  const {store,directory}=await fixture(t);
  const values=await Promise.all(['zh-CN','en','zh-CN'].map(language=>store.set({language})));
  assert.ok(values[0].revision<values[1].revision&&values[1].revision<values[2].revision);
  for(const input of [{language:'zh'},{language:'../../other'},{language:'en',file:'other'},null,[]])await assert.rejects(store.set(input));
  assert.equal((await store.get()).language,'zh-CN');assert.deepEqual(await readdir(directory),['preferences.json']);
});

test('invalid files surface errors; failed replacement leaves the existing target intact',async t=>{
  const {store,file,directory}=await fixture(t);await writeFile(file,'not JSON');await assert.rejects(store.get());
  assert.ok((await store.snapshot()).error);assert.equal(await readFile(file,'utf8'),'not JSON');
  await store.set({language:'zh-CN'});assert.equal((await store.get()).language,'zh-CN');
  const blocked=join(directory,'blocked.json');await mkdir(blocked);const failed=new PreferencesStore({file:blocked});
  await assert.rejects(failed.set({language:'en'}));assert.deepEqual(await readdir(blocked),[]);
  assert.equal((await readdir(directory)).some(name=>name.endsWith('.tmp')),false);
});

test('a delayed startup read and stale polling response cannot undo a newer selection',async()=>{
  let resolve;const language=create(null);const pending=new Promise(done=>resolve=done);
  const controller=language.connectPreferences({read:()=>pending,write:async()=>({language:'zh-CN',revision:20})});
  await controller.choose('zh-CN');resolve({language:'en',revision:1});await controller.ready;
  controller.sync({language:'en',revision:1});assert.equal(language.language,'zh-CN');
  controller.sync({language:'en',revision:21});assert.equal(language.language,'en');controller.dispose();
});

test('rapid renderer toggles serialize writes; failed save is visible and can be retried',async()=>{
  let saved=null,revision=0,fail=false;const writes=[];const language=create(null);
  const controller=language.connectPreferences({read:async()=>({language:saved,revision}),cache:()=>{throw new Error('Storage blocked');},write:async input=>{
    await new Promise(resolve=>setTimeout(resolve,5));if(fail)throw new Error('Disk unavailable');
    saved=input.language;writes.push(saved);return {language:saved,revision:++revision};
  }});await controller.ready;
  const first=controller.toggle(),second=controller.toggle(),third=controller.toggle();
  controller.sync({language:'en',revision:100});await Promise.all([first,second,third]);
  assert.deepEqual(writes,['zh-CN','en','zh-CN']);assert.equal(saved,'zh-CN');assert.equal(language.language,'zh-CN');
  fail=true;await controller.choose('en');assert.equal(language.language,'en');assert.equal(controller.error,true);assert.equal(saved,'zh-CN');
  controller.sync({language:saved,revision});assert.equal(language.language,'en');assert.equal(controller.error,true);
  fail=false;await controller.choose('en');assert.equal(controller.error,false);assert.equal(saved,'en');
});

test('modelTimelineEnabled defaults false, toggles boolean cleanly, and rejects non-boolean values',async t=>{
  const {file,store}=await fixture(t);
  await writeFile(file,JSON.stringify({schema:1,language:'zh-CN',languageGuideDismissed:true,usageGuideDismissed:true,revision:1}));
  const migrated=await store.get();
  assert.equal(migrated.modelTimelineEnabled,false);
  const enabled=await store.set({modelTimelineEnabled:true});
  assert.deepEqual({language:enabled.language,languageGuideDismissed:enabled.languageGuideDismissed,usageGuideDismissed:enabled.usageGuideDismissed,modelTimelineEnabled:enabled.modelTimelineEnabled},
    {language:'zh-CN',languageGuideDismissed:true,usageGuideDismissed:true,modelTimelineEnabled:true});
  const langUpdate=await store.set({language:'en'});
  assert.equal(langUpdate.modelTimelineEnabled,true);
  const disabled=await store.set({modelTimelineEnabled:false});
  assert.equal(disabled.modelTimelineEnabled,false);
  assert.equal(disabled.language,'en');
  assert.equal(disabled.languageGuideDismissed,true);
  assert.equal(disabled.usageGuideDismissed,true);
  for(const bad of ['true',1,0,null,{}]) {
    await assert.rejects(store.set({modelTimelineEnabled:bad}),{message:'Invalid timeline preference'});
  }
  assert.equal((await store.get()).modelTimelineEnabled,false);
});

test('independent font scale preferences default to 1, round cleanly, persist across updates, and reject out-of-range inputs',async t=>{
  const {file,store}=await fixture(t);
  await writeFile(file,JSON.stringify({schema:1,language:'zh-CN',revision:2,usageFontScale:0.5,sidebarFontScale:'bad',inlineFontScale:2.4}));
  const migrated=await store.get();
  assert.equal(migrated.usageFontScale,0.8);
  assert.equal(migrated.sidebarFontScale,1);
  assert.equal(migrated.inlineFontScale,1.5);

  const updated=await store.set({usageFontScale:1.153,sidebarFontScale:1.2,inlineFontScale:0.9});
  assert.equal(updated.usageFontScale,1.15);
  assert.equal(updated.sidebarFontScale,1.2);
  assert.equal(updated.inlineFontScale,0.9);
  const reread=await new PreferencesStore({file}).get();
  assert.equal(reread.usageFontScale,1.15);
  assert.equal(reread.sidebarFontScale,1.2);
  assert.equal(reread.inlineFontScale,0.9);

  for(const bad of [0.79,1.51,'1.1',null,Number.NaN,Infinity]) {
    await assert.rejects(store.set({usageFontScale:bad}),{message:'Invalid font scale preference'});
    await assert.rejects(store.set({sidebarFontScale:bad}),{message:'Invalid font scale preference'});
    await assert.rejects(store.set({inlineFontScale:bad}),{message:'Invalid font scale preference'});
  }
  const unchanged=await store.get();
  assert.equal(unchanged.usageFontScale,1.15);
  assert.equal(unchanged.sidebarFontScale,1.2);
  assert.equal(unchanged.inlineFontScale,0.9);
});

test('debugLaunchEnabled defaults false, toggles cleanly, and rejects non-boolean inputs',async t=>{
  const {file,store}=await fixture(t);
  await writeFile(file,JSON.stringify({schema:1,language:'en',revision:1}));
  assert.equal((await store.get()).debugLaunchEnabled,false);
  const on=await store.set({debugLaunchEnabled:true});
  assert.equal(on.debugLaunchEnabled,true);
  assert.equal((await new PreferencesStore({file}).get()).debugLaunchEnabled,true);
  const off=await store.set({debugLaunchEnabled:false});
  assert.equal(off.debugLaunchEnabled,false);
  for(const bad of ['true',1,0,null,{}]) {
    await assert.rejects(store.set({debugLaunchEnabled:bad}),{message:'Invalid debug launch preference'});
  }
  assert.equal((await store.get()).debugLaunchEnabled,false);
});

test('inline card visibility flags default true, migrate legacy files, toggle independently, and reject non-booleans',async t=>{
  const {file,store}=await fixture(t);
  await writeFile(file,JSON.stringify({schema:1,language:'zh-CN',revision:1}));
  const migrated=await store.get();
  assert.equal(migrated.inlineShowSpeed,true);
  assert.equal(migrated.inlineShowCache,true);
  assert.equal(migrated.inlineShowContext,true);

  const hideCtx=await store.set({inlineShowContext:false});
  assert.equal(hideCtx.inlineShowSpeed,true);
  assert.equal(hideCtx.inlineShowCache,true);
  assert.equal(hideCtx.inlineShowContext,false);

  const [afterSpeed,afterCache]=await Promise.all([
    store.set({inlineShowSpeed:false}),
    store.set({inlineShowCache:false}),
  ]);
  assert.equal(afterSpeed.inlineShowSpeed,false);
  assert.equal(afterCache.inlineShowSpeed,false);
  assert.equal(afterCache.inlineShowCache,false);
  assert.equal(afterCache.inlineShowContext,false);

  const afterLang=await store.set({language:'en'});
  assert.equal(afterLang.inlineShowSpeed,false);
  assert.equal(afterLang.inlineShowCache,false);
  assert.equal(afterLang.inlineShowContext,false);

  const reopened=await new PreferencesStore({file}).get();
  assert.equal(reopened.inlineShowSpeed,false);
  assert.equal(reopened.inlineShowCache,false);
  assert.equal(reopened.inlineShowContext,false);

  for(const key of ['inlineShowSpeed','inlineShowCache','inlineShowContext']){
    for(const bad of ['false',1,0,null,{}]){
      await assert.rejects(store.set({[key]:bad}),{message:'Invalid inline card preference'});
    }
  }
  const restored=await store.set({inlineShowSpeed:true,inlineShowCache:true,inlineShowContext:true});
  assert.equal(restored.inlineShowSpeed,true);
  assert.equal(restored.inlineShowCache,true);
  assert.equal(restored.inlineShowContext,true);
});

test('inlineShowHeaderQuota defaults true, migrates legacy files, toggles independently, and rejects non-booleans',async t=>{
  const {file,store}=await fixture(t);
  await writeFile(file,JSON.stringify({schema:1,language:'zh-CN',revision:1}));
  assert.equal((await store.get()).inlineShowHeaderQuota,true);
  const off=await store.set({inlineShowHeaderQuota:false});
  assert.equal(off.inlineShowHeaderQuota,false);
  assert.equal(off.inlineShowSpeed,true);
  assert.equal((await new PreferencesStore({file}).get()).inlineShowHeaderQuota,false);
  for(const bad of ['false',1,0,null,{}]){
    await assert.rejects(store.set({inlineShowHeaderQuota:bad}),{message:'Invalid header quota preference'});
  }
  const on=await store.set({inlineShowHeaderQuota:true});
  assert.equal(on.inlineShowHeaderQuota,true);
});

test('cost preferences default cleanly, migrate legacy schema-1 files, and persist partial updates',async t=>{
  const {file,store}=await fixture(t);
  await writeFile(file,JSON.stringify({schema:1,language:'zh-CN',revision:3}));
  const migrated=await store.get();
  assert.equal(migrated.costCurrency,'USD');
  assert.equal(migrated.costExchangeRate,7.2);
  assert.deepEqual(migrated.customModelPrices,{});

  // Corrupted or out-of-range disk values sanitize gracefully on read
  await writeFile(file,JSON.stringify({
    schema:1,
    language:'en',
    revision:4,
    costCurrency:'EUR',
    costExchangeRate:0.001,
    customModelPrices:{
      '  Gemini 4 Carbon  ':{input:3.5,cacheRead:0.15,cacheWrite:3.5,output:18},
      'bad-missing':{input:1,cacheRead:0.1,output:5},
      'bad-negative':{input:-1,cacheRead:0,cacheWrite:0,output:1},
      '   ':{input:1,cacheRead:0,cacheWrite:0,output:1},
    },
  }));
  const sanitized=await new PreferencesStore({file}).get();
  assert.equal(sanitized.costCurrency,'USD');
  assert.equal(sanitized.costExchangeRate,0.01);
  assert.deepEqual(sanitized.customModelPrices,{
    'Gemini 4 Carbon':{input:3.5,cacheRead:0.15,cacheWrite:3.5,output:18},
  });

  // Valid update rounds FX to 4 decimals, trims custom keys, and preserves existing fields across partial updates
  const saved=await store.set({
    costCurrency:'CNY',
    costExchangeRate:7.123456,
    customModelPrices:{
      '  Custom Pro  ':{input:2.5,cacheRead:0.25,cacheWrite:3.125,output:12.5},
    },
  });
  assert.equal(saved.costCurrency,'CNY');
  assert.equal(saved.costExchangeRate,7.1235);
  assert.deepEqual(saved.customModelPrices,{
    'Custom Pro':{input:2.5,cacheRead:0.25,cacheWrite:3.125,output:12.5},
  });

  // Mutating returned state must not corrupt internal store cache
  saved.customModelPrices['Custom Pro'].input=999;
  const cachedRead=await store.get();
  assert.equal(cachedRead.customModelPrices['Custom Pro'].input,2.5);

  const afterLang=await store.set({language:'zh-CN'});
  assert.equal(afterLang.costCurrency,'CNY');
  assert.equal(afterLang.costExchangeRate,7.1235);
  assert.deepEqual(afterLang.customModelPrices,{
    'Custom Pro':{input:2.5,cacheRead:0.25,cacheWrite:3.125,output:12.5},
  });

  const reopened=await new PreferencesStore({file}).get();
  assert.equal(reopened.costCurrency,'CNY');
  assert.equal(reopened.costExchangeRate,7.1235);
  assert.deepEqual(reopened.customModelPrices,{
    'Custom Pro':{input:2.5,cacheRead:0.25,cacheWrite:3.125,output:12.5},
  });

  // Clearing customModelPrices persists empty map cleanly
  const reset=await store.set({costCurrency:'USD',costExchangeRate:7.2,customModelPrices:{}});
  assert.equal(reset.costCurrency,'USD');
  assert.equal(reset.costExchangeRate,7.2);
  assert.deepEqual(reset.customModelPrices,{});
});

test('cost preference validation rejects invalid currency, exchange rate, and custom model prices',async t=>{
  const {store}=await fixture(t);
  await store.set({costCurrency:'USD',costExchangeRate:7.2,customModelPrices:{}});

  for(const bad of ['EUR','usd','cny','',null,123,{}]){
    await assert.rejects(store.set({costCurrency:bad}),{message:'Invalid cost currency preference'});
  }

  for(const bad of [0,0.009,-1,1000.01,'7.2',null,Number.NaN,Infinity,-Infinity]){
    await assert.rejects(store.set({costExchangeRate:bad}),{message:'Invalid cost exchange rate preference'});
  }

  const tooMany={};
  for(let i=0;i<129;i++) tooMany[`Model ${i}`]={input:1,cacheRead:0.1,cacheWrite:1,output:5};

  const badPricePayloads=[
    null,
    [],
    'invalid',
    {'':{input:1,cacheRead:0.1,cacheWrite:1,output:5}},
    {'   ':{input:1,cacheRead:0.1,cacheWrite:1,output:5}},
    {['M'.repeat(121)]:{input:1,cacheRead:0.1,cacheWrite:1,output:5}},
    {constructor:{input:1,cacheRead:0.1,cacheWrite:1,output:5}},
    {prototype:{input:1,cacheRead:0.1,cacheWrite:1,output:5}},
    JSON.parse('{"__proto__":{"input":1,"cacheRead":0.1,"cacheWrite":1,"output":5}}'),
    tooMany,
    {Good:{input:1,cacheRead:0.1,output:5}},
    {Good:{input:-0.01,cacheRead:0.1,cacheWrite:1,output:5}},
    {Good:{input:10000.01,cacheRead:0.1,cacheWrite:1,output:5}},
    {Good:{input:Number.NaN,cacheRead:0.1,cacheWrite:1,output:5}},
    {Good:{input:Infinity,cacheRead:0.1,cacheWrite:1,output:5}},
    {Good:{input:'1',cacheRead:0.1,cacheWrite:1,output:5}},
    {Good:null},
    {Good:[]},
  ];
  for(const bad of badPricePayloads){
    await assert.rejects(store.set({customModelPrices:bad}),{message:'Invalid custom model prices preference'});
  }

  const unchanged=await store.get();
  assert.equal(unchanged.costCurrency,'USD');
  assert.equal(unchanged.costExchangeRate,7.2);
  assert.deepEqual(unchanged.customModelPrices,{});
});

test('themeStyle defaults to spectrum, migrates legacy files, toggles cleanly, and rejects invalid inputs',async t=>{
  const {file,store}=await fixture(t);
  await writeFile(file,JSON.stringify({schema:1,language:'zh-CN',revision:3}));
  const migrated=await store.get();
  assert.equal(migrated.themeStyle,'spectrum');

  const nativeSaved=await store.set({themeStyle:'native'});
  assert.equal(nativeSaved.themeStyle,'native');
  assert.equal((await new PreferencesStore({file}).get()).themeStyle,'native');

  const afterLang=await store.set({language:'en'});
  assert.equal(afterLang.themeStyle,'native');

  const spectrumSaved=await store.set({themeStyle:'spectrum'});
  assert.equal(spectrumSaved.themeStyle,'spectrum');

  for(const bad of ['dark','light','SPECTRUM','',null,123,{}]){
    await assert.rejects(store.set({themeStyle:bad}),{message:'Invalid theme style preference'});
  }
  assert.equal((await store.get()).themeStyle,'spectrum');
});

test('validatePreferencesUpdateInput and inlineCardsSignature unify contract and runtime-ui validation including themeStyle',async t=>{
  const prefsContract=join(REPO,'src','contracts','preferences.ts');
  const dispatchSrc=join(REPO,'src','ui','runtime-ui','binding-dispatch.ts');
  if(!existsSync(prefsContract)||!existsSync(dispatchSrc)){
    t.skip('src/ is absent in this environment');
    return;
  }
  const {validatePreferencesUpdateInput,inlineCardsSignature}=await import(pathToFileURL(prefsContract).href);
  const {dispatchBindingCall}=await import(pathToFileURL(dispatchSrc).href);

  assert.equal(inlineCardsSignature({inlineShowSpeed:true,inlineShowCache:false,inlineShowContext:true}),'101');
  assert.equal(inlineCardsSignature({inlineShowSpeed:false,inlineShowCache:false,inlineShowContext:false}),'000');

  assert.throws(()=>validatePreferencesUpdateInput({}),{message:'Invalid preferences request'});
  assert.deepEqual(validatePreferencesUpdateInput({},{allowEmpty:true}),{});
  assert.throws(()=>validatePreferencesUpdateInput({themeStyle:'invalid'}),{message:'Invalid theme style preference'});
  assert.deepEqual(validatePreferencesUpdateInput({themeStyle:'native'}),{themeStyle:'native'});

  let setCalls=0;
  const host={
    enabled:()=>true,
    preferences:{
      get:async()=>({language:'en',revision:1}),
      set:async(val)=>{setCalls++;return val;},
    },
  };
  await assert.rejects(
    dispatchBindingCall(host,{mounted:false},{id:1,type:'preferences',input:{themeStyle:'bogus'}}),
    {message:'Invalid theme style preference'},
  );
  assert.equal(setCalls,0,'binding-dispatch must reject invalid themeStyle before invoking preferences.set');
  const readRes=await dispatchBindingCall(host,{mounted:false},{id:2,type:'preferences',input:{}});
  assert.equal(readRes.handled,true);
  assert.deepEqual(readRes.result,{language:'en',revision:1});
});
