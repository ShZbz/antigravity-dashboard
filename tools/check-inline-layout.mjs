// Exercise the production strip against hostile host geometry (issue #5).
import {createServer} from 'node:http';
import {readFile,mkdir} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
import {bindWindowFactory,invokeCjsFactory} from '../compat/runtime-ui.mjs';
import {trajectoryMetrics} from '../sidecars/panel/metrics.mjs';
import {isDirectEntry,launchTestBrowser} from './ui-runner.mjs';
const repo=join(dirname(fileURLToPath(import.meta.url)),'..');
const sources=await Promise.all(['i18n.cjs','theme.cjs','usage-ui.cjs','inline-widget.cjs'].map(f=>readFile(join(repo,'compat',f),'utf8')));
const install=bindWindowFactory('__agPulseI18nFactory',sources[0],'i18n')+bindWindowFactory('__agPulseThemeFactory',sources[1],'theme')+bindWindowFactory('__agPulseUsageFactory',sources[2],'usage-ui')+invokeCjsFactory(sources[3],'inline-widget');
const id='11111111-1111-1111-1111-111111111111';
const todayIso=new Date().toISOString().slice(0,10);
const usageSample={accountKey:'default',viewScope:'default',timeZone:'UTC',today:todayIso,todayHours:Array(24).fill(0),days:[{date:todayIso,models:{'Claude Sonnet':{uncached:162000,cacheRead:838000,cacheWrite:0,output:1381,total:1001381,requests:1}},users:{default:{name:'Local User',userKey:'default',isLegacy:false,uncached:162000,cacheRead:838000,cacheWrite:0,output:1381,total:1001381,requests:1}},hours:Array(24).fill(0),legacyTokens:0}],models:['Claude Sonnet'],users:['default'],userMeta:{default:{name:'Local User',email:'local@example.com',isLegacy:false}},usersSummary:{default:{name:'Local User',userKey:'default',isLegacy:false,uncached:162000,cacheRead:838000,cacheWrite:0,output:1381,total:1001381,requests:1}},legacyTokens:0,todayTokens:1001381,weekTokens:1001381,monthTokens:1001381,totalTokens:1001381,unknownTokens:0,unknownRequests:0,partialRequests:0,unreadableFiles:0,manualEntries:[],requests:1,firstDate:todayIso};
const metrics={connection:'live',serverTime:new Date().toISOString(),groups:[{id:'gemini',name:'Gemini',windows:{'5h':{available:true,remaining:.82,resetAt:new Date(Date.now()+3600000).toISOString()},weekly:{available:true,remaining:.74,resetAt:new Date(Date.now()+86400000).toISOString()}}},{id:'claude',name:'Claude / GPT',windows:{'5h':{available:true,remaining:.55,resetAt:new Date(Date.now()+7200000).toISOString()},weekly:{available:true,remaining:.91,resetAt:new Date(Date.now()+172800000).toISOString()}}}],usage:usageSample,speed:trajectoryMetrics({trajectory:{cascadeId:id,generatorMetadata:[{chatModel:{modelDisplayName:'Claude Sonnet',chatStartMetadata:{contextWindowMetadata:{estimatedTokensUsed:112000,maxContextTokens:256000}},usage:{inputTokens:162000,responseOutputTokens:1381,outputTokens:1381,cacheReadTokens:838000,apiProvider:'API_PROVIDER_GOOGLE_GEMINI'},streamingDuration:'2s'}}]}})};
const editor='<div class="editor" contenteditable="true" role="textbox"></div>';
const model='<div class="model-branch" style="flex:0 0 auto;min-width:123px"><button data-testid="model-selector-trigger">Claude Sonnet</button></div>';
const controls='<div class="controls"><button class="protected">＋</button><button class="protected">⛶</button><button class="protected">×</button></div>';
const fixtures={
  composer:`<section class="composer">${editor}<div class="actions">${model}${controls}</div></section>`,
  titlebar:`<section class="agent-shell"><header class="actions">${model}${controls}</header><main>${editor}</main></section>`,
  'adjacent-titlebar':`<section class="composer"><header class="actions">${model}${controls}</header>${editor}</section>`,
  'distant-toolbar':`<section class="agent-shell"><div class="actions">${model}${controls}</div><main>${editor}</main></section>`,
  'nonflex-toolbar':`<section class="composer">${editor}<div class="actions nonflex">${model}${controls}</div></section>`,
  // Real Subagent view has no model selector. Its auxiliary pane's git-filter
  // combobox must never become the model fallback or the strip's mount anchor.
  'subagent-auxiliary-combobox':`<div style="display:flex;height:600px"><main style="flex:1;display:flex;flex-direction:column;justify-content:flex-end">${editor}</main><aside style="display:flex;flex-direction:column;width:447px"><div class="actions">${controls}</div><div style="flex:1"><button role="combobox" aria-haspopup="listbox">Uncommitted</button></div></aside></div>`,
  'header-quota-toolbar':`<div style="position:fixed;top:30px;left:0;right:0;height:40px;display:flex;align-items:center;justify-content:space-between;padding:0 8px"><div style="flex:1">Breadcrumb</div><div data-testid="pane-titlebar-toolbar" style="display:flex;justify-content:flex-end;align-items:center;height:28px;padding-right:40px"><div style="display:flex;gap:4px;-webkit-app-region:no-drag"><button class="protected" data-testid="titlebar-more-actions">⋮</button><button class="protected" data-testid="toggle-overview-panel">◫</button></div></div></div><div style="position:fixed;top:30px;right:0;height:40px;display:flex;align-items:center"><div style="display:flex;align-items:center;gap:4px;padding-right:8px;-webkit-app-region:no-drag"><button class="protected" data-testid="toggle-aux-sidebar">◨</button></div></div><div data-testid="aux-pane-split" style="position:fixed;top:70px;right:0;width:360px;height:600px;pointer-events:none"><div id="slot-other" data-testid="sidecar-iframe-slot" data-sidecar-id="swarm/swarm_board" style="display:none;width:360px;height:600px"><iframe data-testid="sidecar-iframe" title="Swarm" style="width:360px;height:600px;border:0"></iframe></div><div id="slot-own" data-testid="sidecar-iframe-slot" data-sidecar-id="antigravity-pulse/panel" style="display:none;width:360px;height:600px"><iframe data-testid="sidecar-iframe" title="Antigrative Dashboard" style="width:360px;height:600px;border:0"></iframe></div></div><section class="composer" style="margin-top:120px">${editor}<div class="actions">${model}${controls}</div></section>`,
  'header-quota-aux-fallback':`<div style="position:fixed;top:30px;right:0;height:40px;display:flex;align-items:center"><div style="display:flex;align-items:center;gap:4px;padding-right:8px;-webkit-app-region:no-drag"><button class="protected" data-testid="toggle-aux-sidebar">◨</button></div></div><main style="padding:120px 24px">Home without composer</main>`,
};
const css=`body{margin:0;background:#15171c;color:#eee;font:14px sans-serif;padding:24px}.composer{margin:40px auto;max-width:880px;padding:12px;border:1px solid #444;border-radius:12px}.editor{height:64px;outline:none}.actions{display:flex;align-items:center;gap:8px;position:relative;height:32px}.model-branch{display:flex}.controls{display:flex;flex:none;margin-left:auto;gap:6px}.protected{width:28px;flex:none}.reserved{flex:1}.nonflex{display:block}.agent-shell{height:500px}.agent-shell main{padding-top:360px}button{height:28px;white-space:nowrap;background:#252932;border:0;color:inherit;border-radius:4px}`;
export async function runCheck() {
const server=createServer((req,res)=>{
  const url=new URL(req.url,'http://localhost');
  if(url.pathname==='/widget.js'){res.writeHead(200,{'Content-Type':'text/javascript'});res.end(install);return;}
  const key=url.pathname.slice(1);
  if(!fixtures[key]){res.writeHead(404);res.end();return;}
  res.writeHead(200,{'Content-Type':'text/html;charset=utf-8'});
  res.end(`<!doctype html><style>${css}</style>${fixtures[key]}<script>history.replaceState({},'', '/c/${id}');window.clicks=0;document.querySelectorAll('.protected').forEach(e=>e.onclick=()=>window.clicks++);window.agPulseHost={getMetrics:async()=>(${JSON.stringify(metrics)}),getPreferences:async()=>({language:'${url.searchParams.get('lang')==='en'?'en':'zh-CN'}',languageGuideDismissed:true,revision:1}),setPreferences:async x=>({...x,revision:2}),report:()=>{}};</script><script src="/widget.js"></script>`);
});
server.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
const browser=await launchTestBrowser();
const errors=[],results=[];
const base=`http://127.0.0.1:${server.address().port}`;
async function clickable(page){
  // Physical clicks and hit tests detect paint/interception, not only CSS claims.
  for(const control of await page.locator('.protected').all()){
    assert.equal(await control.evaluate(e=>{const r=e.getBoundingClientRect();return document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)===e;}),true,'Host control hit target must remain intact');
    await control.click({timeout:2000});
  }
}
try{
  for(const key of ['titlebar','adjacent-titlebar','distant-toolbar','nonflex-toolbar','subagent-auxiliary-combobox']){
    const page=await browser.newPage({viewport:{width:1100,height:800}});page.on('pageerror',e=>errors.push(e.message));
    try{await page.goto(`${base}/${key}`);await page.waitForTimeout(1150);assert.equal(await page.locator('#ag-pulse-status-bar').count(),0,`${key}: unsupported toolbar must decline mounting`);await clickable(page);results.push({case:key,rejected:true});}finally{await page.close();}
  }
  for(const lang of ['en','zh']){
    const page=await browser.newPage({viewport:{width:1100,height:800}});page.on('pageerror',e=>errors.push(e.message));
    try{
      await page.goto(`${base}/composer?lang=${lang}`);
      const strip=page.locator('#ag-pulse-status-bar');await strip.waitFor();
      await page.waitForFunction(()=>document.getElementById('ag-pulse-status-bar')?.shadowRoot.getElementById('tps').textContent!=='—');
      assert.match(await strip.locator('#cache-rate').textContent(),/83\.8%/,'Use real-size cached token statistics, not placeholder widths');
      const original='flex:0 0 auto;min-width:123px';
      assert.equal(await page.locator('.model-branch').getAttribute('style'),original,'Mount must preserve the original host styles');
      for(const width of [1100,700,450,300,1100]){
        await page.setViewportSize({width,height:800});
        await page.waitForTimeout(100);
        await clickable(page);
        const state=await strip.evaluate(e=>{const bar=e.shadowRoot.querySelector('.bar'),r=e.getBoundingClientRect();return {blocked:e.dataset.layout==='blocked',fits:bar.scrollWidth<=bar.clientWidth+2,contained:r.x>=0&&r.right<=innerWidth};});
        assert.ok(state.blocked||(state.fits&&state.contained),`No overflowing interactive strip at width ${width}`);
        if(width===1100)assert.equal(state.blocked,false,'Restore strip when space returns');
      }
      // All three icons remain interactive before the strip is allowed to
      // disappear. Pin its available space so host flex variations cannot make
      // this test accidentally exercise a different density.
      await strip.evaluate(e=>{e.style.flex='0 0 80px';e.style.maxWidth='80px'});
      await page.waitForFunction(()=>document.getElementById('ag-pulse-status-bar')?.dataset.density==='icons');
      assert.equal(await strip.getAttribute('data-layout'),'ready');
      assert.equal(await strip.locator('.chip:visible').count(),3);
      assert.equal(await strip.locator('#language-toggle').count(),0);
      assert.equal(await strip.locator('#tps').isVisible(),false);
      for(const name of ['speed','cache','context']){
        const chip=strip.locator(`[data-card=${name}]`);assert.ok(await chip.getAttribute('aria-label'));
        await chip.click();await strip.locator(`#${name}-card`).waitFor({state:'visible'});await page.keyboard.press('Escape');
      }
      await strip.locator('[data-card=context]').click();
      const oldLanguage=await strip.getAttribute('lang');
      await strip.locator(oldLanguage==='en'?'#card-language-zh':'#card-language-en').click();
      await page.waitForFunction(old=>document.getElementById('ag-pulse-status-bar')?.lang!==old,oldLanguage);
      // Translated chip widths can move the card away from the pointer. A
      // pointer-focused choice no longer pins it after leaving; reopen through
      // its actual chip before exercising the reverse language selection.
      await strip.locator('[data-card=context]').click();
      await strip.locator(oldLanguage==='en'?'#card-language-en':'#card-language-zh').click();
      await page.waitForFunction(old=>document.getElementById('ag-pulse-status-bar')?.lang===old,oldLanguage);
      await page.keyboard.press('Escape');
      await strip.evaluate(e=>{e.style.flex='0 0 40px';e.style.maxWidth='40px'});
      await page.waitForFunction(()=>document.getElementById('ag-pulse-status-bar')?.dataset.layout==='blocked');
      await clickable(page);
      await strip.evaluate(e=>{e.style.flex='0 1 auto';e.style.maxWidth='100%'});
      await page.waitForFunction(()=>document.getElementById('ag-pulse-status-bar')?.dataset.layout==='ready'&&document.getElementById('ag-pulse-status-bar')?.dataset.density==='full');
      // Message controls can scroll underneath a fixed composer. Their raw
      // rectangles overlap the strip, but the composer covers their paint.
      await page.evaluate(()=>{
        const section=document.querySelector('.composer');section.style.cssText='position:fixed;bottom:20px;left:24px;right:24px;margin:0;background:#15171c;z-index:2';
        const messages=document.createElement('div');messages.id='scroll-messages';messages.style.cssText='position:fixed;inset:0;overflow:auto;z-index:1';
        messages.innerHTML='<div style="height:2000px"></div><a id="covered-message-action" href="#" style="position:absolute;width:160px;height:28px">Message action</a>';
        document.body.prepend(messages);
        const r=document.getElementById('ag-pulse-status-bar').getBoundingClientRect(),a=messages.querySelector('a');a.style.left=r.left+'px';a.style.top=(r.top+80)+'px';
      });
      for(const scrollTop of [0,80,0,80,120,80]){
        await page.evaluate(y=>document.getElementById('scroll-messages').scrollTop=y,scrollTop);
        await page.waitForTimeout(80);
        assert.equal(await strip.getAttribute('data-layout'),'ready','Covered message buttons must not hide the strip during scroll');
      }
      // An actually painted external overlay must still trigger protection.
      await page.evaluate(()=>{
        const r=document.getElementById('ag-pulse-status-bar').getBoundingClientRect();const b=document.createElement('button');b.id='floating-host-action';
        b.style.cssText=`position:fixed;left:${r.left}px;top:${r.top}px;width:${Math.ceil(r.width)}px;height:28px;z-index:5`;b.textContent='Floating action';document.body.append(b);
      });
      await page.waitForFunction(()=>document.getElementById('ag-pulse-status-bar')?.dataset.layout==='blocked');
      await page.locator('#floating-host-action').click();
      await page.evaluate(()=>{document.getElementById('floating-host-action').remove();document.getElementById('scroll-messages').remove();document.querySelector('.composer').removeAttribute('style')});
      await page.waitForFunction(()=>document.getElementById('ag-pulse-status-bar')?.dataset.layout==='ready');
      // New absolutely positioned host controls must dismiss a currently open card.
      await strip.locator('[data-card=context]').hover();await strip.locator('#context-card').waitFor({state:'visible'});
      await page.evaluate(()=>{const controls=document.querySelector('.controls'),strip=document.getElementById('ag-pulse-status-bar');const r=strip.getBoundingClientRect(),row=strip.parentElement.getBoundingClientRect();controls.style.cssText=`position:absolute;left:${r.x-row.x}px;right:0;top:0;justify-content:space-between`;});
      await page.waitForFunction(()=>document.getElementById('ag-pulse-status-bar')?.dataset.layout==='blocked');
      assert.equal(await strip.locator('#context-card').isVisible(),false);await clickable(page);
      await page.evaluate(()=>document.querySelector('.controls').removeAttribute('style'));
      await page.waitForFunction(()=>document.getElementById('ag-pulse-status-bar')?.dataset.layout==='ready');
      assert.equal(await page.locator('.model-branch').getAttribute('style'),original,'Never mutate host model branch styles');
      // Independent bottom-bar card toggles: hiding Context leaves Speed + Cache,
      // hiding all 3 collapses the host to zero layout space while keeping Usage modal usable.
      await strip.locator('[data-card=context]').click();
      await strip.locator('#context-card').waitFor({state:'visible'});
      await page.evaluate(()=>window.__agPulseSyncPreferences({inlineShowSpeed:true,inlineShowCache:true,inlineShowContext:false,revision:3}));
      assert.equal(await strip.locator('[data-card=context]').isVisible(),false,'Disabling context hides context chip immediately');
      assert.equal(await strip.locator('#context-card').isVisible(),false,'Disabling active card closes its popover');
      assert.equal(await strip.locator('[data-card=speed]').isVisible(),true);
      assert.equal(await strip.locator('[data-card=cache]').isVisible(),true);
      assert.equal(await strip.locator('.chip:visible').count(),2);
      // No redundant "Cache hit" / "缓存命中" text in the bottom capsule
      assert.doesNotMatch(await strip.locator('[data-card=cache]').textContent()||'',/cache\s*hit|缓存命中/i,'Bottom bar cache chip omits redundant hit text');
      // 1-chip visibility (for each chip individually) must never show a dangling hairline divider
      for(const only of ['speed','cache','context']){
        await page.evaluate(o=>window.__agPulseSyncPreferences({inlineShowSpeed:o==='speed',inlineShowCache:o==='cache',inlineShowContext:o==='context',revision:4+(['speed','cache','context'].indexOf(o))}),only);
        assert.equal(await strip.locator('.chip:visible').count(),1,`Single-chip mode (${only}) shows exactly 1 chip`);
        const dividerLeft=await strip.locator(`[data-card=${only}]`).evaluate(el=>getComputedStyle(el).borderLeftWidth);
        assert.equal(dividerLeft,'0px',`Single-chip mode (${only}) has no dangling left divider`);
      }
      await page.evaluate(()=>window.__agPulseSyncPreferences({inlineShowSpeed:false,inlineShowCache:false,inlineShowContext:false,revision:9}));
      assert.equal(await strip.getAttribute('data-layout'),'hidden','Disabling all 3 cards hides bottom bar cleanly');
      const hiddenBox=await strip.evaluate(e=>{const r=e.getBoundingClientRect();return {w:r.width,h:r.height,inert:e.inert,cls:e.classList.contains('cards-all-hidden')};});
      assert.equal(hiddenBox.cls,true);
      assert.equal(hiddenBox.w,0,'Collapsed bottom bar occupies zero width');
      assert.equal(hiddenBox.inert,false,'Collapsed bottom bar remains non-inert for usage modal');
      await clickable(page);
      assert.equal(await page.evaluate(()=>window.__agPulseOpenUsage()),true,'Usage modal opens even when all bottom-bar cards are off');
      await strip.locator('#usage-dashboard:popover-open').waitFor({state:'visible'});
      await strip.locator('#usage-dashboard #close').click();
      await strip.locator('#usage-dashboard').waitFor({state:'hidden'});
      await page.evaluate(()=>window.__agPulseSyncPreferences({inlineShowSpeed:true,inlineShowCache:true,inlineShowContext:true,revision:10}));
      await page.waitForFunction(()=>document.getElementById('ag-pulse-status-bar')?.dataset.layout==='ready');
      assert.equal(await strip.locator('.chip:visible').count(),3,'Re-enabling cards restores all 3 chips');
      // Reparent into a header, then recover in a valid composer without duplicates.
      await page.evaluate(()=>{const section=document.querySelector('.composer');section.className='agent-shell';section.querySelector('.editor').style.marginTop='360px';});
      await strip.waitFor({state:'detached'});
      await page.evaluate(()=>{const section=document.querySelector('.agent-shell');section.className='composer';section.querySelector('.editor').style.marginTop='';});
      await strip.waitFor();assert.equal(await strip.count(),1);await clickable(page);
      if(process.env.AG_PULSE_LAYOUT_SCREENSHOTS){const dir=join(repo,'.data','issue5');await mkdir(dir,{recursive:true});await page.screenshot({path:join(dir,`composer-${lang}.png`)});}
      await page.evaluate(()=>window.__agPulseDispose());assert.equal(await strip.count(),0);assert.equal(await page.locator('.model-branch').getAttribute('style'),original);
      results.push({case:`responsive-${lang}`,widths:[1100,700,450,300],threeIconFallback:true,iconsInteractive:true,languageAccessible:true,coveredScrollControlsIgnored:true,paintedOverlayProtected:true,collisionRecovery:true,hostStylesPreserved:true});
    }finally{await page.close();}
  }
  // Desktop top-right header quota: toolbar mount, brand icons, popover, selective own-sidebar auto-hide, preference toggle, and aux fallback
  {
    const page=await browser.newPage({viewport:{width:1200,height:800}});page.on('pageerror',e=>errors.push(e.message));
    try{
      await page.goto(`${base}/header-quota-toolbar?lang=zh`);
      const hq=page.locator('#ag-pulse-header-quota');
      await hq.waitFor({state:'attached'});
      await page.waitForFunction(()=>document.getElementById('ag-pulse-header-quota')?.shadowRoot?.querySelectorAll('.quota-ring-item').length===2);
      assert.equal(await hq.getAttribute('data-anchor'),'toolbar');
      assert.equal(await hq.getAttribute('data-hidden'),'false');
      assert.equal(await hq.locator('.quota-ring-icon-svg[data-family="gemini"]').count(),1,'Header quota renders Gemini icon');
      assert.equal(await hq.locator('.quota-ring-icon-svg[data-family="claude"]').count(),1,'Header quota renders Claude icon');
      const noDrag=await hq.evaluate(el=>getComputedStyle(el).getPropertyValue('-webkit-app-region').trim());
      assert.equal(noDrag,'no-drag','Header quota opts out of Electron titlebar drag');
      await clickable(page);
      await hq.locator('#header-quota-pill').hover();
      await hq.locator('#header-quota-popover').waitFor({state:'visible'});
      const popText=await hq.locator('#header-quota-popover').textContent();
      assert.ok(popText.includes('82.0%')&&popText.includes('55.0%'),`Header quota popover shows live balances: ${popText}`);
      await page.keyboard.press('Escape');
      await hq.locator('#header-quota-popover').waitFor({state:'hidden'});
      // Opening a DIFFERENT plugin's sidebar must NOT hide the header quota
      await page.evaluate(()=>{document.getElementById('slot-other').style.display='block';});
      await page.waitForTimeout(120);
      assert.equal(await hq.getAttribute('data-hidden'),'false','Other sidecar panels must keep header quota visible');
      // Opening THIS plugin's sidebar MUST auto-hide the header quota
      await page.evaluate(()=>{document.getElementById('slot-other').style.display='none';document.getElementById('slot-own').style.display='block';});
      await page.waitForFunction(()=>document.getElementById('ag-pulse-header-quota')?.getAttribute('data-hidden')==='true');
      assert.equal(await hq.getAttribute('data-hidden-reason'),'sidebar');
      // Closing THIS plugin's sidebar restores header quota immediately
      await page.evaluate(()=>{document.getElementById('slot-own').style.display='none';});
      await page.waitForFunction(()=>document.getElementById('ag-pulse-header-quota')?.getAttribute('data-hidden')==='false');
      // Independent preference toggle hides/shows header quota without affecting bottom bar
      await page.evaluate(()=>window.__agPulseSyncPreferences({inlineShowHeaderQuota:false,revision:11}));
      await page.waitForFunction(()=>document.getElementById('ag-pulse-header-quota')?.getAttribute('data-hidden')==='true');
      assert.equal(await hq.getAttribute('data-hidden-reason'),'preference');
      assert.equal(await page.locator('#ag-pulse-status-bar').getAttribute('data-layout'),'ready','Hiding header quota keeps bottom bar intact');
      await page.evaluate(()=>window.__agPulseSyncPreferences({inlineShowHeaderQuota:true,revision:12}));
      await page.waitForFunction(()=>document.getElementById('ag-pulse-header-quota')?.getAttribute('data-hidden')==='false');
      await page.evaluate(()=>window.__agPulseDispose());
      assert.equal(await hq.count(),0,'Dispose removes header quota cleanly');
      results.push({case:'header-quota-toolbar',passed:true});
    }finally{await page.close();}
  }
  {
    const page=await browser.newPage({viewport:{width:1200,height:800}});page.on('pageerror',e=>errors.push(e.message));
    try{
      await page.goto(`${base}/header-quota-aux-fallback?lang=zh`);
      const hq=page.locator('#ag-pulse-header-quota');
      await hq.waitFor({state:'attached'});
      await page.waitForFunction(()=>document.getElementById('ag-pulse-header-quota')?.shadowRoot?.querySelectorAll('.quota-ring-item').length===2);
      assert.equal(await hq.getAttribute('data-anchor'),'aux','Composer-less page falls back to toggle-aux-sidebar container');
      assert.equal(await page.locator('#ag-pulse-status-bar').count(),0,'No composer means no bottom bar, yet header quota still mounts and polls');
      await clickable(page);
      results.push({case:'header-quota-aux-fallback',passed:true});
    }finally{await page.close();}
  }
  assert.deepEqual(errors,[]);console.log(JSON.stringify({cases:results,pageErrors:errors},null,2));
}finally{await browser.close();await new Promise(resolve=>server.close(resolve));}
}
if (isDirectEntry(import.meta.url)) await runCheck();
