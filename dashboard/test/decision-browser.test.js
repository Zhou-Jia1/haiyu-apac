'use strict';

const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'decision-ui-'));
  const env = { APAC_DATA_MODE: 'demo', APAC_MCP_PROVIDER: 'mock' };
  for (const key of ['SystemRoot', 'WINDIR', 'PATH', 'TEMP', 'TMP', 'ComSpec', 'SystemDrive', 'PYTHON_EXE'])
    if (process.env[key]) env[key] = process.env[key];
  const child = fork(require.resolve("./fusion-browser.test.js"), ['--serve', dir], { env, execArgv: [], windowsHide: true });
  const exit = once(child, 'exit');
  t.after(async () => {
    if (child.connected) child.disconnect();
    const timer = setTimeout(() => child.kill(), 7000);
    const [code] = await exit;
    clearTimeout(timer);
    if (path.dirname(path.resolve(dir)) === path.resolve(os.tmpdir()) && /^decision-ui-[\w-]+$/.test(path.basename(dir)))
      fs.rmSync(dir, { recursive: true, force: true });
    assert.equal(code, 0, 'fixture must stop cleanly without upstream requests');
  });
  const [url] = await Promise.race([once(child, 'message', { signal: AbortSignal.timeout(15000) }),
    exit.then(() => { throw Error('isolated fixture stopped'); })]);
  return url;
}

const root = '/api/v5/autopilot';
const identity={model:'model-real',host:'fixture.invalid',protocol:'responses'};
const running = { id:'my-private-account', state:'RUNNING', policy:{ mode:'hk', currency:'HKD', capital:100000 },
  auth:{scheduled:true, allowMarket:true, allowPaid:true,provider:identity,dailyLimit:1, totalLimit:10}, used:{today:0,total:3} };
const idle = {...running,id:'idle-account', state:'IDLE', goal:null, rounds:[]};
const current = 'goal-2';
const day = '2026-12-14';
const stamp = Date.parse(day+'T10:36:00Z');
const points = [
  ['2026-12-07',100000],['2026-12-08',98000],['2026-12-09',null],['2026-12-10',102000],
  ['2026-12-11',103652],[day,104280]
].map(([day,nav],i)=>({at:stamp-(5-i)*86400000,day,marketDay:day,valuationDay:nav==null?null:day,complete:nav!==null,nav}));
const book = {
  state:'RUNNING',nav:104280,valuationDay:day,complete:true,valuations:points,
  positions:{'00700':{qty:100,marketValue:39500,close:395,weightPct:37.88}},fees:45,slippage:18,
  orders:[{id:'order-1',symbol:'00700',decisionDay:'2026-12-11',decisionAt:stamp-259200000,kind:'STRATEGY',side:'BUY',qty:100,status:'FILLED',filledQty:100}],
  fills:[{orderId:'order-1',symbol:'00700',date:day,side:'BUY',qty:100,price:394.5,fee:45,slippage:18,recordedAt:stamp}],
};
const round = {day,goalId:current,at:stamp,status:'HOLD',reason:'CHOSE_NO_CHANGE',asOf:day,
  selected:['00700'],report:{checkedCount:12,selected:['00700'],selection:[{symbol:'00700',reason:'TOP_20D_RETURN'}],rejected:[{symbol:'02318',reason:'SHORT_HISTORY'}],
    ranking:[{symbol:'01810',rank:9,return20dPct:2}],notSelected:[{symbol:'01810',reason:'SHORTLIST_FULL'}]},
  receipt:{model:'model-real',reportedModel:'model-real'},decisionAt:stamp,
  proposal:{summary:'维持组合 <img src=x onerror=alert(1)>',counterargument:'集中持有风险',targets:[]}};
const example = {...running, goal:{id:current,frozenAuth:running.auth,config:{...running.policy,targetPct:8,lossPct:10,endDate:'2027-02-01'},book},
  rounds:[{...round,goalId:'old',proposal:{summary:'旧目标绝不展示'}},round]};
const options = {timeout:90000,skip:process.env.APAC_AUTOPILOT_BROWSER!=='1'?'requires local playwright-core and a browser':false};
test('decision: real empty desk, isolated account view, accessible controls and no writes',options,async t=>{
  const url=await fixture(t);
  const browser=await require('playwright-core').chromium.launch({headless:true,executablePath:process.env.APAC_BROWSER_EXE});
  t.after(()=>browser.close());
  const page=await browser.newPage({locale:'zh-CN',serviceWorkers:'block',timezoneId:'Asia/Shanghai'});
  page.setDefaultTimeout(5000);
  await page.clock.setFixedTime(stamp+120000);
  const failures=[],reads=[];
  let account=null;
  const el=s=>page.locator(s);
  const main=el('[data-overview]');
  const dialog=el('dialog[open]');
  const home=async()=>{await page.goto(url+'/');await main.waitFor();};
  const respond=(route,data)=>route.fulfill({json:{ok:true,data}});
  page.on('pageerror',e=>failures.push(e.message));
  await page.route('**/*',route=>{
    const req=route.request(),u=new URL(req.url()),p=u.pathname;
    if(req.method()!=='GET'||u.origin!==url) {failures.push(req.method()+' '+p);return route.abort();}
    if(p.startsWith('/api/')) reads.push(p);
    if(account&&p==='/api/health')return respond(route,{dataMode:'live',features:['autonomous-paper-v1','research']});
    if(account&&p===root) return respond(route,{accounts:[{...idle,id:'broken',state:'INVALID',auth:null},idle,account],enabled:true,provider:{...identity,configured:true},
      dataMode:'live',fusionPolicy:{backgroundScheduling:false,readOnly:true}});
    if(account&&p===root+'/accounts/'+running.id) return respond(route,{account});
    if(account&&p===root+'/accounts/'+idle.id) return respond(route,{account:idle});
    return route.continue();
  });
  await home();
  assert.equal(await el('[data-main-nav] a').count(),8);
  await main.getByText(/还没有.*账户|尚无.*账户/).first().waitFor();
  assert.equal(await el('html').getAttribute('data-theme'),'dark');
  assert.ok(!reads.some(p=>p.includes('/fusion/')));
  assert.deepEqual(failures,[]);
  account={...example,auth:{...running.auth,quotaMode:'unlimited',dailyLimit:null,totalLimit:null},
    callPolicy:{mode:'unlimited',dailyLimit:null,totalLimit:null},used:{today:1,total:103}};
  await home();
  await el('[data-nav-value]').waitFor();
  const body=await main.innerText();
  for(const amount of ['104,280','4,280','3,720','53.5','628'])assert.ok(body.includes(amount),amount);
  assert.match(body,/不调仓|保持.*持仓/);
  const usage='不设次数上限 · 今日已用 1 次 · 累计已用 103 次';
  assert.ok(body.includes(usage));
  assert.match(body,/服务调度已关闭/);
  await el('[data-account-action=permission]').first().click();
  assert.ok((await dialog.innerText()).includes(usage));
  assert.doesNotMatch(await dialog.innerText(),/剩余次数|∞/);
  assert.match(await dialog.innerText(),/同一交易日.*日线/);
  assert.match(await dialog.innerText(),/可能计费/);
  assert.match(await dialog.innerText(),/未知.*不.*重发/);
  await page.keyboard.press('Escape');
  assert.doesNotMatch(body,/旧目标绝不展示/);
  assert.equal(await el('img[src="x"]').count(),0);
  assert.ok(!reads.some(p=>p.includes('/fusion/')));
  const reason=el('[data-account-action=reason]').first();
  await reason.click();
  await dialog.locator('summary').click();
  assert.match(await dialog.innerText(),/入围名额已满/);
  for(const pattern of [/集中持有风险/,/02318/,/00700/,/model-real/,/未报告|未回报/]) assert.match(await dialog.innerText(),pattern);
  assert.doesNotMatch(await dialog.innerText(),/旧目标绝不展示/);
  await page.keyboard.press('Escape');
  await dialog.waitFor({state:'hidden'});
  assert.ok(await reason.evaluate(b=>b===document.activeElement));
  assert.equal(await el('[data-nav-segment]').count(),2);
  await el('[data-plot-day="2026-12-14"]').first().click();
  assert.match(await dialog.innerText(),/394.50/);
  assert.match(await dialog.innerText(),/2026-12-11/);
  await page.keyboard.press('Escape');
  await el('[data-ledger="orders"]').click();
  assert.match(await el('[data-ledger-body]').innerText(),/00700/);
  for(const theme of ['dark','light']){
    if(theme==='light')await el('[data-hy-theme]').click();
    assert.equal(await el('html').getAttribute('data-theme'),theme);
    for(const width of [320,375,768,1024,1280,1440]){
      await page.setViewportSize({width,height:900});
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'overflow at '+width);
      assert.ok(await el('[data-nav-value]').evaluate(x=>x.scrollWidth<=x.clientWidth+1),'amount at '+width);
    }
  }
  await page.keyboard.press('Control+k');
  await dialog.locator('input').fill('00700');
  await dialog.getByText(/00700/).first().waitFor();
  await page.keyboard.press('Enter');
  assert.match(await dialog.innerText(),/00700/);
  await page.keyboard.press('Escape');
  assert.equal(page.url(),url+'/');
  await page.keyboard.press('Control+k');
  await dialog.locator('input').fill('01810');
  await dialog.getByText('本轮证券',{exact:true}).waitFor();
  await page.keyboard.press('Enter');
  assert.match(await dialog.innerText(),/2026-12-14/);
  await page.keyboard.press('Escape');
  assert.doesNotMatch(await page.evaluate(()=>JSON.stringify(localStorage)+JSON.stringify(sessionStorage)),/00700|my-private-account/);
  await el('[data-account-action=choose]').click();
  assert.equal(await dialog.locator('[data-value="broken"]').count(),0);
  await dialog.getByText(/未托管|未启动/).first().click();
  await main.getByText(/尚未启动|还没有启动/).first().waitFor();
  assert.doesNotMatch(await main.innerText(),/104,280/);
  account={...example,goal:{...example.goal,config:null}};
  await home();
  await main.getByRole('alert').waitFor();
  assert.doesNotMatch(await main.innerText(),/104,280/);

  account={...example,dataMode:'demo'};
  await home();
  await main.getByRole('alert').waitFor();
  assert.doesNotMatch(await main.innerText(),/104,280/);
  account={...example,goal:{...example.goal,book:{...book,complete:false,valuationDay:null}},
    rounds:[{...round,day:'2026-12-13',status:'SKIPPED',reason:'MARKET_CLOSED',proposal:null,receipt:null,report:null}]};
  await main.getByText('重试',{exact:true}).click();
  await el('[data-nav-value]').waitFor();
  assert.equal(await el('[data-nav-value]').innerText(),'待核验');
  assert.match(await main.innerText(),/上次 2026-12-13 · 交易所休市/);
  assert.doesNotMatch(await el('.do-thesis h2').innerText(),/今日休市/);
  await el('[data-main-nav] a[href="/#limits"]').click();
  await main.getByText('单票 / 总仓位上限',{exact:true}).waitFor();
  await el('[data-main-nav] a[href="/#journal"]').click();
  await el('[data-ledger=rounds][aria-pressed=true]').waitFor();
  await el('[data-main-nav] a[href="/#settings"]').click();
  await main.getByText('本机运行环境',{exact:true}).waitFor();
  assert.match(await main.innerText(),/只读/);
  await page.goBack();
  await el('[data-ledger=rounds][aria-pressed=true]').waitFor();
  await page.keyboard.press('Control+k');
  await dialog.locator('input').fill('2019-06-28');
  await dialog.getByText(/公开归档/).first().waitFor();
  await page.keyboard.press('Enter');
  await page.locator('body[data-mode=B] .tray').waitFor();
  assert.equal(new URL(page.url()).pathname,'/fusion.html');
  assert.doesNotMatch(page.url(),/private-account/);
  await page.goBack();
  await el('[data-ledger=rounds][aria-pressed=true]').waitFor();
  await page.setViewportSize({width:320,height:760});
  await el('[data-hy-more]').click();
  await dialog.getByRole('link',{name:'系统设置'}).click();
  await main.getByText('本机运行环境',{exact:true}).waitFor();
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.setViewportSize({width:1280,height:850});


  for(const [status,reason,title] of [
    ['REJECTED','AI_AUTH_FAILED','拒绝授权'],['REJECTED','AI_RATE_LIMITED','限流'],
    ['SKIPPED','MARKET_CLOSED','今日休市'],['NO_PROPOSAL','CALL_BUDGET_EXHAUSTED','额度已用尽'],
    ['NO_PROPOSAL','INCOMPLETE_OR_STALE_MARKET','行情待核验'],['UNKNOWN','AI_TIMEOUT','结果未知'],
    ['REJECTED','AI_PROPOSAL_REJECTED','提案未通过'],['APPLIED',null,'委托，等待成交']
  ]){
    account={...example,goal:{...example.goal,book:{...book,orders:[{...book.orders[0],decisionDay:day,status:'PENDING'}],fills:[]}},
      rounds:[{...round,status,reason,proposal:null,receipt:null}]};
    await home();
    await el('.do-thesis h2').waitFor();
    assert.ok((await el('.do-thesis h2').innerText()).includes(title),title);
    assert.doesNotMatch(await main.innerText(),/旧目标绝不展示/);
    if(reason==='AI_TIMEOUT'){
      const info=await el('.do-thesis').innerText();
      assert.equal(info.match(/重发|重复请求/g)?.length,1);
      assert.match(info,/未收到.*提案/);
      assert.doesNotMatch(await el('.do-trail').innerText(),/结果未知.*结果未知/);
    }
  }
  for(const [state,title] of [['PAUSED','暂停'],['EXIT_PENDING','等待平仓'],['SETTLED','已结算']]){
    const settlement=state==='SETTLED'?{nav:108500,at:stamp}:null;
    account={...example,state,goal:{...example.goal,book:{...book,state,settlement,trigger:{nav:108000,at:stamp-86400000,reasons:['TARGET']}}}};
    await home();
    await el('.do-thesis h2').waitFor();
    assert.ok((await el('.do-thesis h2').innerText()).includes(title),title);
    if(settlement){
      assert.match(await main.innerText(),/已超出目标/);
      await el('[data-account-action=risk]').click();
      assert.match(await dialog.innerText(),/108,000\.00/);
      assert.match(await dialog.innerText(),/108,500\.00/);
      await page.keyboard.press('Escape');
    }
  }

  // Explicit quote age and failed sync label must survive refresh even with no active account.
  account=null;
  await page.clock.setFixedTime(stamp+86400000);
  const simulated=(path,data)=>page.route('**'+path,route=>respond(route,data));
  const instrument={symbol:'00700',mode:'hk',name:'行情样本',currency:'HKD'};
  await simulated('/api/market-data/catalog?*',{dataMode:'demo',items:[instrument]});
  await simulated('/api/market-data/detail?*',{dataMode:'demo',instrument,
    quote:{capturedAt:stamp-86400000,price:333,source:'LOCAL',freshness:'STALE',currency:'HKD'},
    history:{source:'EOD',receivedAt:stamp+86400000,bars:[{date:day,close:366}]},attempts:{quote:{ok:false}}});
  await home();
  await el('#do-tape').getByText('366.00').waitFor();
  assert.match(await el('#do-tape').innerText(),/更新失败/);
  await el('[data-account-action=refresh]').click();
  await main.getByText(/还没有.*账户|尚无.*账户/).first().waitFor();
  await el('#do-tape').getByText('366.00').waitFor();
  await simulated('/api/market-data/detail?*',{dataMode:'demo',instrument,attempts:{quote:{ok:false}},
    quote:{capturedAt:stamp,price:333,source:'LOCAL',freshness:'STALE',currency:'HKD'}});
  await home();
  await el('#do-tape').getByText('333.00').waitFor();
  assert.match(await el('#do-tape').innerText(),/过期/);
  await simulated('/api/market-data/detail?*',{dataMode:'demo',instrument,
    history:{source:'EOD',receivedAt:Date.parse(day+'T02:00:00Z'),bars:[{date:'2026-12-11',close:123},{date:day,close:125}]}});
  await home();
  await el('#do-tape').getByText('123.00').waitFor();
  assert.doesNotMatch(await el('#do-tape').innerText(),/125\.00/);
  await page.route('**/api/market-data/detail?*',route=>route.fulfill({status:503,json:{ok:false}}));
  await home();
  await el('#do-tape').getByText(/读取失败/).waitFor();
  assert.deepEqual(failures,[]);
});

test('decision: polling crosses the time window with focus retained, and account selection survives insertion',options,async t=>{
  const url=await fixture(t);
  const browser=await require('playwright-core').chromium.launch({headless:true,executablePath:process.env.APAC_BROWSER_EXE});
  t.after(()=>browser.close());
  const page=await browser.newPage({serviceWorkers:'block'});
  await page.clock.install({time:new Date(day+'T10:29:00Z')});
  page.setDefaultTimeout(4500);
  const first={...example,rounds:[],goal:{...example.goal,book:{...book,orders:[],fills:[]}}};
  let accounts=[first,idle],gate,started;
  const calls=[];
  page.on('pageerror',e=>calls.push(e.message));
  await page.route('**/*',async route=>{
    const req=route.request(),u=new URL(req.url()),p=u.pathname;
    if(req.method()!=='GET'||u.origin!==url){calls.push(p);return route.abort();}
    const send=data=>route.fulfill({json:{ok:true,data}});
    if(p==='/api/health')return send({dataMode:'live',features:['autonomous-paper-v1']});
    if(p===root){
      if(gate){started();await gate;}
      return send({accounts,dataMode:'live',enabled:true,provider:{...identity,configured:true},fusionPolicy:{backgroundScheduling:true,scheduledDesks:['autopilot']}});
    }
    if(p.startsWith(root+'/accounts/'))return send({account:accounts.find(x=>p.endsWith('/'+x.id))});
    return route.continue();
  });
  await page.goto(url+'/');
  const heading=page.locator('.do-thesis h2');
  await heading.waitFor();
  assert.match(await heading.innerText(),/18:30/);
  const tab=page.locator('[data-ledger=orders]');
  await tab.click();
  await page.clock.fastForward(310000);
  await page.locator('.do-thesis').getByText(/进入检查时段/).waitFor();
  assert.ok(await tab.evaluate(node=>node===document.activeElement));
  let release;
  gate=new Promise(resolve=>{release=resolve;});
  const waiting=new Promise(resolve=>{started=resolve;});
  await page.evaluate(()=>document.activeElement.blur());
  await page.clock.fastForward(65000);
  await waiting;
  await page.locator('[data-account-action=choose]').click();
  accounts.unshift({...idle,id:'inserted-account'});
  const finished=page.waitForResponse(r=>r.url()===url+root);
  release();
  await finished;
  const picked=page.waitForRequest(req=>req.url()===url+root+'/accounts/'+idle.id);
  await page.locator('dialog[open]').getByText('未托管',{exact:true}).click();
  await picked;
  await page.locator('[data-overview]').getByText('尚未启动目标',{exact:true}).waitFor();
  await page.locator('[data-overview] a[href="/autopilot.html"]').first().click();
  await page.locator('#autopilot[aria-busy=false] [data-account]').waitFor();
  assert.equal(await page.locator('[data-account]').inputValue(),idle.id);
  assert.equal(page.url(),url+'/autopilot.html');
  assert.doesNotMatch(await page.evaluate(()=>JSON.stringify(localStorage)+JSON.stringify(sessionStorage)),/idle-account|my-private-account|hy\.handoff/);
  await page.goto(url+'/');
  await page.locator('[data-account-action=choose]').click();
  await page.locator('dialog[open] [data-value="idle-account"]').click();
  await page.locator('[data-overview]').getByText('尚未启动目标',{exact:true}).waitFor();
  accounts=[first];
  await page.locator('[data-main-nav] [data-hy-zone=layers]').click();
  await page.locator('#autopilot[aria-busy=false] [data-account]').waitFor();
  assert.equal(await page.locator('[data-account]').inputValue(),'');
  assert.equal(await page.locator('[data-action=pause],[data-action=end-review],form[data-form=start]').count(),0);
  await page.locator('[data-account]').selectOption(first.id);
  await page.locator('[data-action=pause]').waitFor();
  assert.deepEqual(calls,[]);
});

test('decision: all eight workspaces share theme and navigation without writes, including narrow screens',options,async t=>{
  const url=await fixture(t);
  const browser=await require('playwright-core').chromium.launch({headless:true,executablePath:process.env.APAC_BROWSER_EXE});
  t.after(()=>browser.close());
  const page=await browser.newPage({locale:'zh-CN',serviceWorkers:'block',timezoneId:'Asia/Shanghai',reducedMotion:'reduce'});
  page.setDefaultTimeout(6000);
  const failures=[],reads=[];
  const el=selector=>page.locator(selector);
  page.on('pageerror',e=>failures.push(e.message));
  page.on('response',r=>{
    if(r.status()>=400&&['document','script','stylesheet'].includes(r.request().resourceType()))
      failures.push(r.status()+' '+new URL(r.url()).pathname);
  });
  await page.route('**/*',r=>{
    const req=r.request(),u=new URL(req.url());
    if(u.origin!==url||req.method()!=='GET'){failures.push(req.method()+' '+u.pathname);return r.abort();}
    if(u.pathname.startsWith('/api/'))reads.push(u.pathname);
    return r.continue();
  });
  const nav='[data-main-nav]';
  const active=zone=>el(nav+' [aria-current=page][data-hy-zone='+zone+']');
  const bar='.hy-bar';
  const sizes=[320,375,768,1024,1280,1440];
  async function check(zone,ready){
    await el(ready).first().waitFor();
    await active(zone).waitFor({state:'attached'});
    assert.equal(await el(bar).count(),1,zone);
    assert.equal(await el(nav+' a').count(),8,zone);
    const toggle=el(bar+' [data-hy-theme]');
    assert.equal(await el('html').getAttribute('data-theme'),'dark',zone);
    for(const theme of ['dark','light']){
      if(theme==='light')await toggle.click();
      for(const width of sizes){
        await page.setViewportSize({width,height:810});
        const {themeName,overflow}=await page.evaluate(async()=>{
          await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
          return {themeName:document.documentElement.dataset.theme,overflow:document.documentElement.scrollWidth-innerWidth};
        });
        assert.equal(themeName,theme,zone);
        assert.ok(overflow<=0,zone+' '+page.url()+' '+theme+' '+width+' overflow '+overflow);
        if(width===320){
          assert.equal(await el(nav+' a:visible').count(),4,zone);
          assert.ok(await el('[data-hy-more]').isVisible());
        }
      }
    }
    await toggle.click();
    await el(bar+' [data-hy-search]').click();
    await el('#hy-input').fill('系统设置');
    await el('#hy-hits').getByText('系统设置',{exact:true}).first().waitFor();
    await page.keyboard.press('Escape');
    await el('#hy-drawer').waitFor({state:'hidden'});
    await page.waitForFunction(()=>document.activeElement?.matches('.hy-bar [data-hy-search]'));
  }
  await page.goto(url+'/');
  for(const [zone,ready] of [
    ['home','[data-overview] h1'],['markets','#focusChart canvas'],['spark','#aiResearchForm'],
    ['layers','#autopilot[aria-busy=false]'],['shield','[data-overview] h1'],['history','[data-overview] h1'],
    ['setting','[data-overview] h1'],['lab','.summary']
  ]){
    if(zone==='lab')assert.ok(!reads.includes('/api/fusion/summary'),'no archive prefetch');
    if(zone!=='home')await el(nav+' [data-hy-zone='+zone+']').click();
    await check(zone,ready);
  }
  await page.keyboard.press('Control+k');
  await el('#finder').fill('账户总览');
  await el('#results [role=option]').filter({hasText:'账户总览'}).first().waitFor();
  await page.keyboard.press('Enter');
  await el('[data-overview] h1').waitFor();
  assert.equal(page.url(),url+'/');
  await page.goto(url+'/profit.html');
  await check('lab','#empty');
  await el(bar+' [data-hy-theme]').click();
  await page.setViewportSize({width:320,height:720});
  await el('[data-hy-more]').click();
  await el('#hy-drawer a[href="/#settings"]').click();
  await active('setting').waitFor({state:'attached'});
  await el('[data-overview] h1').waitFor();
  assert.equal(await el('html').getAttribute('data-theme'),'light');
  assert.match(await el('[data-overview]').innerText(),/已停止|未启动|运行中|正在启动|已就绪/);
  // This fixture is an ordinary demo. The two legacy GETs can mark an account
  // or rescan the queue there, even though both are passive on port 3164.
  assert.deepEqual(reads.filter(p=>['/api/workspace','/api/decision-queue'].includes(p)),[]);
  assert.deepEqual(failures,[]);
  await page.close();
});
