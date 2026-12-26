'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { start } = require('../server');
const { ASTRA, ASTRA_HOST } = require('../lib/astra-responses');

async function fixture(t,config={...ASTRA,apiKey:randomUUID()},dataMode='live',options={}) {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(),'fusion-astra-'));
  const calls=[], secret=typeof config?.apiKey==='string' && config.apiKey.length>=8 ? config.apiKey : randomUUID();
  const aiFetch=async (url,options)=>{
    calls.push({url,method:options.method,body:options.body});
    if (options.method==='GET') return Response.json({data:[{id:ASTRA.model}]});
    return new Response('Bad gateway '+secret,{status:502});
  };
  const marketService={
    dataMode:'live',
    overview:async()=>({quotes:[]}),
    researchQuote:async()=>{calls.push('researchQuote');throw Error('unexpected quote');},
    researchHistory:async()=>{calls.push('researchHistory');throw Error('unexpected history');},
    quote:async()=>({price:100,source:'Yahoo',stale:true,quality:'STALE',capturedAt:Date.now()-1e7}),
    history:async()=>({source:'Yahoo',bars:Array.from({length:50},(_,i)=>({
      date:new Date(Date.UTC(2026,4,1+i)).toISOString().slice(0,10),close:100,low:90,high:104,
    }))}),
  };
  const s=await start({port:0,dataRoot,dataMode,marketService,legacy:false,warmBridge:false,
    fusionSession:true,shadowAutoTick:false,mandateAutoTick:false,profitAutoTick:false,autopilotAutoTick:false,
    aiConfig:config,aiFetch,autopilotFetch:aiFetch,mandateFetch:aiFetch,...options});
  t.after(async()=>{await s.stop();fs.rmSync(dataRoot,{recursive:true,force:true});});
  const port=s.server.address().port, base='http://127.0.0.1:'+port;
  const home=await fetch(base+'/');
  const cookie=home.headers.get('set-cookie').split(';')[0];
  await home.arrayBuffer();
  const read=async (url,headers={cookie})=>{
    const result=await fetch(base+url,{headers});
    assert.equal(result.status,200,url);
    const body=await result.json();
    assert.ok(!JSON.stringify(body).includes(secret));
    return body.data;
  };
  const session=await read('/api/decision/session',{cookie,Referer:base+'/'});
  const post=async(url,body)=>fetch(base+url,{method:'POST',headers:{
    cookie,Origin:base,'X-CSRF-Token':session.csrfToken,'Content-Type':'application/json',
    'Idempotency-Key':'test-astra-fixed-key',
  },body:JSON.stringify(body)});
  return {read,post,port,base,cookie,calls,secret,system:s};
}

const allSchedulers={legacy:true,shadowAutoTick:true,mandateAutoTick:true,profitAutoTick:true,autopilotAutoTick:true};

test('fusion auto runs only the original account clock, pins Astra and leaves active profit experiments idle',async t=>{
  t.mock.timers.enable({apis:['setInterval']});
  const intervals=t.mock.method(globalThis,'setInterval');
  const oldModel={status:()=>({configured:true,host:'opencode.ai',model:'old',protocol:'chat-completions'})};
  const profile=Object.freeze(Object.defineProperty({...ASTRA},'apiKey',{value:randomUUID()}));
  const {read,system,calls,cookie,port}=await fixture(t,profile,'live',{
    ...allSchedulers,fusionAutopilot:true,autopilotModel:oldModel,profitModel:oldModel,
    autopilotNow:()=>Date.parse('2026-11-23T11:03Z'),
  });
  assert.equal(cookie.split('=')[0],'apac_fusion_session_'+port);
  const policy={readOnly:false,backgroundScheduling:true,scheduledDesks:['autopilot']};
  for(const url of ['/api/health','/api/workspace?mode=hk','/api/v5/autopilot','/api/v6/profit'])
    assert.deepEqual((await read(url)).fusionPolicy,policy,url);
  const {features}=await read('/api/health');
  assert.ok(!features.includes('legacy-research'));
  for(const url of ['/api/v5/mandates','/api/v5/autopilot','/api/v6/profit'])
    assert.deepEqual((await read(url)).provider,{configured:true,host:ASTRA_HOST,model:ASTRA.model,protocol:ASTRA.protocol},url);
  const {autopilotDesk,profitLab}=system;
  const account=autopilotDesk.create({mode:'hk',capital:100000,lossPct:5,maxDays:30,singlePct:50,
    grossPct:90,turnoverPct:120,feeBps:5,slippageBps:5},randomUUID());
  const run=await profitLab.create('forward',{accountId:account.id,targetPct:8,scheduled:true,allowMarket:true,
    allowPaid:true,model:ASTRA.model,callLimit:2},randomUUID());
  assert.equal(run.state,'RUNNING');
  assert.deepEqual(intervals.mock.calls.map(c=>c.arguments[1]),[10000]);
  const before=profitLab.get(run.id);
  t.mock.timers.tick(60000);
  assert.equal(autopilotDesk.status().busy,true);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(autopilotDesk.status().busy,false);
  assert.deepEqual(profitLab.get(run.id),before);
  assert.deepEqual(autopilotDesk.account(account.id),account);
  assert.deepEqual(calls,[]);
});

test('fusion live session isolates the profile, does not pay on read and never stores a failed generation as evidence',async t=>{
  const {read,post,port,base,cookie,calls,secret}=await fixture(t);
  assert.equal(cookie.split('=')[0],'apac_fusion_session_'+port);
  const original=cookie.replace(/^.*?=/,'pipixia_session=');
  assert.equal((await fetch(base+'/api/ai/status',{headers:{cookie:original}})).status,401);
  const status=await read('/api/ai/status');
  assert.equal(status.model,ASTRA.model);
  assert.equal(status.verified,false);
  for(const path of ['/api/v5/autopilot','/api/v5/mandates','/api/v6/profit']){
    const result=await read(path);
    assert.equal(result.provider?.host,ASTRA_HOST,path);
    assert.equal(result.provider?.protocol,'responses');
    assert.equal(result.provider?.configured,true);
  }
  assert.equal(calls.length,0);
  const checked=await post('/api/ai/check',{});
  assert.deepEqual((await checked.json()).data.availableModels,[ASTRA.model]);
  const body={mode:'hk',symbol:'00700',question:'核验过期风险'};
  for(let i=0;i<2;i++){
    const res=await post('/api/ai/research',body);
    assert.equal(res.status,502);
    const data=await res.json();
    assert.equal(data.error.code,'AI_UPSTREAM_FAILED');
    assert.ok(!JSON.stringify(data).includes(secret));
  }
  assert.deepEqual(calls.map(x=>x.method),['GET','POST']);
  assert.equal(calls[1].url,ASTRA.baseUrl+'/responses');
  assert.equal(JSON.parse(JSON.parse(calls[1].body).input).facts.quote.stale,true);
  const failed=await read('/api/ai/status');
  assert.equal(failed.lastError.httpStatus,502);
  assert.equal(failed.verified,false);
  assert.deepEqual((await read('/api/ai/research')).items,[]);
});

test('Windows stop script recognizes this package and stops just the isolated fusion session',{skip:process.platform!=='win32'},async t=>{
  const {base,port,calls}=await fixture(t);
  const run=require('node:util').promisify(require('node:child_process').execFile);
  const exe=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const args=['-NoLogo','-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass',
    '-File',path.resolve(__dirname,'../stop-dashboard.ps1'),'-Port',String(port)];
  const {stdout}=await run(exe,args,{timeout:25000,windowsHide:true,env:{...process.env,PSModulePath:''}});
  assert.ok(stdout.includes('Shutdown requested'));
  await assert.rejects(fetch(base+'/api/health',{signal:AbortSignal.timeout(2500)}));
  assert.equal(calls.length,0);
});

test('fusion session never selects an old configured model or ambient research gateway',async t=>{
  const old={enabled:true,baseUrl:'https://opencode.ai/inference/go/v1',
    protocol:'chat-completions',model:'isolated-legacy',apiKey:randomUUID()};
  const {read,calls}=await fixture(t,old);
  assert.equal((await read('/api/ai/status')).configured,false);
  for(const route of ['/api/v5/autopilot','/api/v5/mandates','/api/v6/profit']){
    assert.equal((await read(route)).provider.configured,false);
  }
  assert.equal(calls.length,0);
});

test('dedicated portfolio and profit pages clearly distinguish live authorization from demo read-only and scheduling', {
  timeout:45000, skip:process.env.APAC_AUTOPILOT_BROWSER!=='1',
}, async t=>{
  const { chromium } = require('playwright-core');
  const browser = await chromium.launch({headless:true,executablePath:process.env.APAC_BROWSER_EXE,
    args:['--disable-background-networking','--disable-component-update','--disable-sync','--no-first-run']});
  t.after(()=>browser.close());
  for (const [mode,auto] of [['live',false],['demo',false],['live',true]]) {
    const {base,calls,read} = await fixture(t,undefined,mode,{fusionAutopilot:auto});
    const policy=auto?{readOnly:false,backgroundScheduling:true,scheduledDesks:['autopilot']}
      :{readOnly:mode==='demo',backgroundScheduling:false};
    for (const url of ['/api/health','/api/v5/autopilot','/api/v6/profit'])
      assert.deepEqual((await read(url)).fusionPolicy,policy,url);
    const page=await browser.newPage({viewport:{width:375,height:810},serviceWorkers:'block'});
    const errors=[];
    page.on('pageerror',e=>errors.push(e.name));
    await page.route('**/*',route=>{
      const r=route.request();
      if(new URL(r.url()).origin===base && r.method()==='GET') return route.continue();
      errors.push(r.method()); return route.abort();
    });
    for (const p of ['autopilot','profit']) {
      await page.goto(base+'/'+p+'.html');
      const banner=page.locator('#fusion-policy');
      await banner.waitFor({timeout:4000});
      const text=await banner.innerText();
      if(auto)assert.match(text,p==='autopilot'?/仅模拟托管已开启定时检查/:/收益验证的后台定时推进已关闭/);
      else assert.match(text,mode==='demo'?/演示只读/:/后台定时推进已关闭/);
      assert.equal(await page.locator(p==='autopilot'?'[data-action=new]':'#create').isVisible(),mode==='live');
      assert.ok(await banner.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    }
    assert.deepEqual(errors,[]);
    assert.equal(calls.length,0);
    await page.close();
  }
});

test('fusion rejects ambient scheduler flags and fails closed without a valid live account and pinned credentials',async t=>{
  t.mock.timers.enable({apis:['setInterval']});
  const intervals=t.mock.method(globalThis,'setInterval');
  const fake={...ASTRA,apiKey:randomUUID()};
  for(const [mode,config,overrides] of [
    ['live',fake,{fusionAutopilot:undefined}],['live',fake,{fusionAutopilot:'true'}],['demo',fake],
    ['live',fake,{autopilotEnabled:false}],['live',fake,{marketDataEnabled:false}],
    ['live',null],['live',ASTRA],['live',{...fake,enabled:false}],['live',{...fake,model:'old'}],
    ['live',{...fake,protocol:'chat-completions'}],['live',{...fake,baseUrl:'https://invalid.invalid'}],
    ['live',{...fake,apiKey:' '}],['live',{...fake,apiKey:42}],
  ]){
    const {read,calls,system}=await fixture(t,config,mode,{...allSchedulers,fusionAutopilot:true,...overrides});
    assert.deepEqual((await read('/api/health')).fusionPolicy,{readOnly:mode==='demo',backgroundScheduling:false});
    if(config!==fake || mode==='demo'){
      assert.equal((await read('/api/ai/status')).configured,false);
      assert.equal((await read('/api/v5/autopilot')).provider.configured,false);
    }
    t.mock.timers.tick(60000);
    assert.equal(intervals.mock.callCount(),0);
    assert.deepEqual(calls,[]);
    await system.stop();
  }
});
