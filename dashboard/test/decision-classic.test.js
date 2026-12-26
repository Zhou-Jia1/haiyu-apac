"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const root = path.resolve(__dirname, "../public");
const body = name => fs.readFileSync(path.join(root, name), "utf8");

test("classic: native navigation and research archives use only local assets", () => {
  for (const file of ["workbench", "team-discuss", "knowledge-base"]) {
    const html = body(file + ".html");
    assert.ok(html.includes('/css/workspaces.css'), file);
    assert.ok(html.includes('defer src="/js/decision/shell.js"'), file);
    assert.doesNotMatch(html, /(?:href|src)="https?:|皮皮虾|class="sidebar/);
  }
});

const browserOptions = {timeout: 60000, skip: process.env.APAC_AUTOPILOT_BROWSER !== "1"};
const origin = "http://127.0.0.1:19853";
const features = ["market-data-center", "shadow-desk-v1", "goal-mandate-v1", "team", "knowledge"];
const instrument = {mode:"cn", symbol:"600000", name:"浦发银行", currency:"CNY", exchange:"SSE", origin:"seed"};
const bars = Array.from({length:45}, (_, i) => ({date:new Date(Date.UTC(2026,9,i+1)).toISOString().slice(0,10), close:10+i/10}));
const reads = {
  "/api/health": { dataMode:"live", features, bridge:{ workers:[] } },
  "/api/workbench/watchlist": { items:[{...instrument, id:"w"}] },
  "/api/paper/accounts/cn": {summary:{version:1, positions:[], orders:[], cash:75000}},
  "/api/decision/plans": {plans:[]},
  "/api/decision/analytics/weekly": {analytics:{closedCount:0, realizedPnlE6:0, feesE6:0, slippageE6:0}},
  "/api/decision-queue": {items:[], counts:{open:0,p0:0}},
  "/api/decision/manage/plans": {items:[]},
  "/api/decision/manage/risk-policy": {policy:{id:"risk:cn",version:1,policy:{}}},
  "/api/market-data/status": {enabled:true,dataMode:"live"},
  "/api/market-data/catalog": {items:[instrument],total:1,offset:0,dataMode:"live"},
  "/api/market-data/detail": {instrument, dataMode:"live", quote:{price:14.4,currency:"CNY",source:"mock",freshness:"STALE"},history:{bars}},
  "/api/workbench/journal": {notes:[],analytics:{closedCount:0}},
  "/api/workbench/jobs": {jobs:[]},
  "/api/workbench/recovery-report": {source:"mock"},
  "/api/ai/status": {configured:true},
  "/api/ai/research": {items:[]},
  "/api/fusion/summary": {periods:[]},
  "/api/v5/shadow/status": {enabled:false,dataMode:"live"},
  "/api/v5/mandates": {enabled:false,dataMode:"live",tasks:[]}
};

async function open(t, pathName, mocks = {}) {
  const browser = await require("playwright-core").chromium.launch({
    executablePath:process.env.APAC_BROWSER_EXE,headless:true,
    args:["--disable-background-networking","--disable-component-update","--disable-sync","--no-first-run"],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({serviceWorkers:"block",locale:"zh-CN"});
  page.setDefaultTimeout(4500);
  const errors = [], requests = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.route("**/*", route => {
    const req = route.request(), u = new URL(req.url()), p = u.pathname;
    if (u.origin === origin && typeof mocks[p] === "function") {
      requests.push(p);
      return mocks[p](route,req);
    }
    if (u.origin === origin && req.method() === "GET") {
      if (/^\/(?:css|js(?:\/decision)?)\/[\w.-]+$|^\/(workbench|knowledge-base|team-discuss)\.html$/.test(p))
        return route.fulfill({path:path.join(root,p.slice(1))});
      if (p === "/vendor/echarts.min.js") return route.fulfill({path:path.join(root,"../node_modules/echarts/dist/echarts.min.js")});
      if (p === "/api/events") return route.fulfill({status:204});
      requests.push(p);
      if (mocks[p]) return route.fulfill({json:mocks[p]});
      if (reads[p]) return route.fulfill({json:{ok:true,data:reads[p]}});
    }
    errors.push(req.method()+" "+p);
    return route.abort();
  });
  if (mocks["/api/events"]) await page.addInitScript(()=>{
    window.EventSource=class extends EventSource {
      constructor(...args) { super(...args); window.__queueSource=this; }
    };
  });
  await page.goto(origin+"/"+pathName);
  return {page, errors, requests};
}

const ok = data => ({json:{ok:true,data}});
const unavailable = {status:503,json:{ok:false,error:{message:"暂时不可用"}}};
function hold() {
  let release, started;
  const ready = new Promise(resolve => { started = resolve; });
  const pending = new Promise(resolve => { release = resolve; });
  return {ready, release, async intercept(route) { started(); return route.fulfill(await pending); }};
}

test("classic: a failed market switch cannot submit the old AI symbol and can be retried",browserOptions,async t=>{
  const hk = hold(), writes = [];
  let retry = false;
  const {page,errors} = await open(t,"workbench.html#openclaw",{
    "/api/paper/accounts/hk":route=>retry?route.fulfill(ok({summary:{positions:[],orders:[],cash:51000}})):hk.intercept(route),
    "/api/decision/session":{ok:true,data:{csrfToken:"fixture"}},
    "/api/ai/research":(route,req)=>{
      if (req.method()==="POST") writes.push(req.postDataJSON());
      return route.fulfill(ok({items:[]}));
    },
  });
  const ai = page.locator("#aiResearchForm");
  await ai.waitFor();
  assert.equal(await ai.locator("[name=symbol]").inputValue(),"600000");
  await page.locator('#modeSwitch [data-mode="hk"]').click();
  await hk.ready;
  const during = await page.evaluate(()=>[document.querySelectorAll("#aiResearchForm").length,document.querySelector("#accountStrip").innerText]);
  hk.release(unavailable);
  await page.locator("#pageError").waitFor();
  if (await ai.isVisible()) await ai.locator("[type=submit]").click();
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  assert.deepEqual(writes,[]);
  assert.deepEqual(during,[0,""]);
  assert.match(await page.locator("#pageError").innerText(),/港股.*刷新/);
  assert.equal(await ai.count(),0);
  assert.ok(await page.locator('[data-action="create-plan"]').isDisabled());
  retry=true;
  await page.locator('[data-action="refresh"]').click();
  await ai.waitFor();
  assert.equal(await ai.locator("[name=symbol]").inputValue(),"00700");
  assert.ok(await ai.locator("[type=submit]").isEnabled());
  await page.locator('[data-action="create-plan"]').click();
  assert.equal(await page.locator("#planForm [name=mode]").inputValue(),"hk");
  assert.equal(await page.locator("#planForm [name=symbol]").inputValue(),"00700");
  assert.deepEqual(errors,[]);
});

test("classic: stale forms and closed dialogs cannot initiate a session",browserOptions,async t=>{
  const {page,errors,requests}=await open(t,"workbench.html#lab",{
    "/api/decision/session":route=>route.fulfill(unavailable),
  });
  await page.locator("#backtestForm").waitFor();
  await page.evaluate(()=>{
    window.oldBacktest=document.querySelector("#backtestForm");
    location.hash="openclaw";
  });
  await page.locator("#aiResearchForm").waitFor();
  await page.evaluate(()=>{
    document.querySelector("#pageContent").append(window.oldBacktest);
    window.oldBacktest.requestSubmit();
  });
  await page.locator('[data-action="create-plan"]').click();
  await page.locator("#planForm [name=thesis]").fill("已放弃草稿");
  await page.keyboard.press("Escape");
  await page.locator("#planDialog").waitFor({state:"hidden"});
  await page.evaluate(()=>document.querySelector("#planForm").requestSubmit());
  await page.waitForLoadState("networkidle");
  assert.ok(!requests.includes("/api/decision/session"));
  assert.deepEqual(errors,[]);
});

test("classic: market-data keeps reads available but blocks writes before and after failed health",browserOptions,async t=>{
  const health=hold();
  let attempts=0;
  const {page,errors,requests}=await open(t,"workbench.html#market-data",{
    "/api/health":route=>++attempts===1?health.intercept(route):route.fulfill(ok(reads["/api/health"])),
  });
  await health.ready;
  const sync=page.locator('[data-md-action=sync]').first();
  await sync.waitFor();
  const pendingDisabled=await sync.isDisabled();
  health.release(unavailable);
  await page.waitForLoadState("networkidle");
  assert.ok(pendingDisabled);
  assert.ok(await sync.isDisabled());
  await page.locator("#pageError").getByText(/权限.*刷新/).waitFor();
  assert.ok(await page.locator("#mdSearch button").isEnabled());
  assert.ok(await page.locator("[data-md-action=select]").first().isEnabled());
  // Exercise the transport guard even if a control is re-enabled by a later redraw.
  await sync.evaluate(button=>{ button.disabled=false; button.click(); });
  await page.locator("#mdDetail").getByText(/同步失败.*权限/).waitFor();
  assert.ok(!requests.includes("/api/decision/session"));
  await page.locator('[data-action="refresh"]').click();
  await page.locator('[data-md-action=sync]:enabled').first().waitFor();
  assert.ok(!await page.locator("#pageError").isVisible());
  assert.deepEqual(errors,[]);
});

test("classic: a late response cannot restore an earlier visit, form or dialog",browserOptions,async t=>{
  const old=hold();
  let visit=0;
  const {page,errors}=await open(t,"workbench.html#lab",{
    "/api/workbench/recovery-report":route=>++visit===1?old.intercept(route):route.fulfill(ok({source:"new-visit"})),
  });
  const go=tab=>page.evaluate(tab=>{ location.hash=tab; },tab);
  await page.locator("#backtestForm").waitFor();
  await go("openclaw");
  await old.ready;
  const previous=await page.locator("#backtestForm").count();
  await go("lab");
  await page.locator("#backtestForm").waitFor();
  await page.locator('[data-action="create-plan"]').click();
  await page.locator("#planForm [name=symbol]").fill("600519");
  await go("openclaw");
  await page.locator("#pageContent").getByText("new-visit").waitFor();
  old.release(ok({source:"stale-visit"}));
  await page.waitForLoadState("networkidle");
  assert.doesNotMatch(await page.locator("#pageContent").innerText(),/stale-visit/);
  assert.equal(previous,0);
  assert.ok(!await page.locator("#planDialog").isVisible());
  await page.locator('[data-action="create-plan"]').click();
  assert.equal(await page.locator("#planForm [name=symbol]").inputValue(),"600000");
  assert.deepEqual(errors,[]);
});

test("classic: a pending session cannot authorize a write after switching away and back",browserOptions,async t=>{
  const session=hold(), writes=[];
  const {page,errors}=await open(t,"workbench.html#market-data",{
    "/api/decision/session":session.intercept,
    "/api/market-data/sync":(route,req)=>{writes.push(req.postDataJSON());return route.fulfill(ok(reads["/api/market-data/detail"]));},
  });
  const sync=page.locator('[data-md-action=sync]').first();
  await sync.click();
  await session.ready;
  await page.locator('#modeSwitch [data-mode="hk"]').click();
  await page.locator('#modeSwitch [data-mode="cn"]').click();
  await sync.waitFor();
  session.release(ok({csrfToken:"fixture"}));
  await page.waitForLoadState("networkidle");
  assert.deepEqual(writes,[]);
  await sync.click();
  await page.getByText(/同步成功/).first().waitFor();
  assert.deepEqual(writes,[{mode:"cn",symbol:"600000",kind:"quote"}]);
  assert.deepEqual(errors,[]);
});

test("classic: changing the local instrument during session setup cancels the previous sync",browserOptions,async t=>{
  const second={...instrument,symbol:"600519",name:"另一标的"};
  const session=hold(), writes=[];
  const {page,errors}=await open(t,"workbench.html#market-data",{
    "/api/market-data/catalog":{ok:true,data:{items:[instrument,second],total:2,offset:0,dataMode:"live"}},
    "/api/market-data/detail":(route,req)=>route.fulfill(ok({
      ...reads["/api/market-data/detail"],instrument:new URL(req.url()).searchParams.get("symbol")===second.symbol?second:instrument,
    })),
    "/api/decision/session":session.intercept,
    "/api/market-data/sync":(route,req)=>{writes.push(req.postDataJSON());return route.fulfill(ok(reads["/api/market-data/detail"]));},
  });
  await page.locator('[data-md-action=sync]').first().click();
  await session.ready;
  await page.locator('#mdCatalog [data-symbol="600519"]').click();
  await page.locator("#mdDetail h2").getByText("600519").waitFor();
  session.release(ok({csrfToken:"fixture"}));
  await page.waitForLoadState("networkidle");
  assert.deepEqual(writes,[]);
  assert.match(await page.locator("#mdDetail h2").innerText(),/600519/);
  assert.deepEqual(errors,[]);
});

test("classic: read-only health covers local desks and dynamically inserted instrument actions",browserOptions,async t=>{
  const {page,errors,requests}=await open(t,"workbench.html#market-data",{
    "/api/health":{ok:true,data:{features,dataMode:"demo",fusionPolicy:{readOnly:true}}},
    "/api/market-data/status":{ok:true,data:{enabled:true,dataMode:"demo"}},
    "/api/v5/instrument":{ok:true,data:{instrument,dataMode:"demo",plans:[],reviews:[],tasks:[]}},
    "/api/v5/shadow/status":{ok:true,data:{enabled:true,dataMode:"demo",schedule:{enabled:false}}},
    "/api/v5/shadow/reports":{ok:true,data:{reports:[]}},
    "/api/v5/mandates":{ok:true,data:{enabled:true,dataMode:"demo",tasks:[]}},
  });
  await page.locator("#previewNotice").waitFor();
  const disabled=async selector=>{
    const button=page.locator(selector).first();
    await button.waitFor({state:"attached"});
    assert.ok(await button.isDisabled(),selector);
  };
  await disabled("[data-md-action=sync]");
  await page.locator("[data-v5=book]").click();
  await disabled("[data-v5=draft]");
  await disabled("[data-research=experiment] button");
  await page.evaluate(()=>{ location.hash="shadow"; });
  await disabled("[data-shadow=scan]");
  await disabled("[data-shadow=consent]");
  assert.ok(await page.locator("[data-shadow=refresh]").isEnabled());
  await page.evaluate(()=>{ location.hash="mandates"; });
  await disabled("[data-mn=new]");
  assert.ok(await page.locator("[data-mn=refresh]").isEnabled());
  assert.ok(!requests.includes("/api/decision/session"));
  assert.deepEqual(errors,[]);
});

async function fit(page, widths = [320,375,768,1024,1280,1440]) {
  for (const width of widths) {
    await page.setViewportSize({width,height:840});
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, page.url()+" at "+width);
  }
}

test("classic: live browsing is local, shell selection, chart tools and symbol search are read-only", browserOptions, async t => {
  const {page,errors,requests} = await open(t,"workbench.html#market");
  const el = s => page.locator(s);
  assert.deepEqual(errors, []);
  await el("#focusChart canvas").first().waitFor();
  assert.match(await el("#pageContent").innerText(),/浦发银行/);
  assert.equal(await el("#nav [data-tab]").count(),12);
  assert.ok(await el("#nav [data-tab]:visible").count() <= 6);
  await el("#allTools").click();
  assert.equal(await el("#nav [data-tab]:visible").count(),12);
  await el("#allTools").click();
  assert.ok(await el('#nav a[href="/"]').isVisible());
  assert.ok(await el('[data-action=online]').isVisible());
  page.once("dialog",dialog=>dialog.dismiss());
  await el("[data-action=online]").click();
  await el("[data-action=refresh]").click();
  await el("#focusChart canvas").first().waitFor();
  await el('[data-action=range][data-days="20"]').click();
  const options = () => page.evaluate(() => {
    const o = window.echarts.getInstanceByDom(document.querySelector("#focusChart")).getOption();
    return [o.series[0].data.length,o.series[0].lineStyle.color];
  });
  const [count, dark] = await options();
  assert.equal(count,20);
  await el("[data-hy-theme]").click();
  const [count2, light] = await options();
  assert.equal(count2,20);
  assert.notEqual(light,dark);
  await fit(page);
  for (const [tab, zone, selector] of [
    ["watch","markets","#watchFilterForm"], ["macro","markets",".index-grid"], ["flow","markets","table"],
    ["now","spark",".panel"], ["daily","spark",".queue-full"], ["sim","layers","#decisionSteps"],
    ["risk","shield","#riskPolicyForm"], ["review","history",".result-metrics"],
    ["evolution","lab","#journalForm"], ["openclaw","spark","#aiResearchForm"], ["lab","lab","#backtestForm"],
  ]) {
    const button = el("#nav [data-tab="+tab+"]");
    if (!await button.isVisible()) await el("#allTools").click();
    await button.click();
    await el("#pageContent "+selector).first().waitFor();
    assert.equal(await el("[data-main-nav] [aria-current=page]").getAttribute("data-hy-zone"),zone);
    assert.equal(new URL(page.url()).hash, "#"+tab);
    if (tab==="flow") assert.doesNotMatch(await el("#pageContent").innerText(),/\+0\.00%|FRESH|有效快照/);
    if (tab === "openclaw") {
      assert.ok(await el("#aiResults").isVisible());
      assert.ok(!await el("[data-action=ai-check]").isVisible());
      await el("#modelInfo summary").click();
      assert.ok(await el("[data-action=ai-check]").isVisible());
    }
    await fit(page, [320,768,1280]);
  }
  await page.keyboard.press("Control+k");
  await el("#hy-input").fill("浦发银行");
  await el("#hy-hits [role=option]").first().click();
  await el("#hy-drawer").waitFor({state:"hidden"});
  await el("#focusChart canvas").first().waitFor();
  assert.equal(new URL(page.url()).hash,"#market");
  await el("#marketDataLink").click();
  await el("#mdCatalog [data-md-action=select]").waitFor();
  await page.keyboard.press("Control+k");
  await el("#hy-input").fill("600000");
  await el("#hy-hits [role=option]").first().click();
  await el("#hy-drawer").waitFor({state:"hidden"});
  await el("#mdCatalog [aria-pressed=true]").waitFor();
  await fit(page);
  for (const id of ["shadow","mandates"]) {
    if (!await el("#"+id+"Link").isVisible()) await el("#allTools").click();
    await el("#"+id+"Link").click();
    await el("#"+id+"Content .panel").first().waitFor();
    assert.equal(await el("[data-main-nav] [aria-current=page]").getAttribute("data-hy-zone"),"layers");
  }
  assert.deepEqual(errors,[]);
  assert.ok(!requests.includes("/api/workspace"));
});

test("classic: only an explicit market carries to the next desk in this tab",browserOptions,async t=>{
  const {page,errors}=await open(t,"workbench.html#market-data");
  await page.locator('#modeSwitch [data-mode="hk"]').click();
  await page.reload();
  const selected=page.locator('#modeSwitch [aria-pressed="true"]');
  assert.equal(await selected.getAttribute('data-mode'),'hk');
  await page.goto(origin+"/workbench.html#shadow?mode=jp");
  assert.equal(await selected.getAttribute('data-mode'),'jp');
  await page.goto(origin+"/workbench.html#market-data");
  // Hash-only navigation retains the viewed context. A fresh document
  // should restore the user's last market switch, not the incoming deep link.
  assert.equal(await selected.getAttribute('data-mode'),'jp');
  assert.equal(await page.evaluate(()=>sessionStorage.getItem("hy.market")),'hk');
  await page.reload();
  assert.equal(await selected.getAttribute('data-mode'),'hk');
  assert.deepEqual(errors,[]);
});

test("classic: a desk's body marker cannot intercept navigation capability changes",browserOptions,async t=>{
  const {page}=await open(t,"workbench.html#market-data");
  await page.locator('#mdCatalog [data-md-action=select]').first().waitFor();
  await page.evaluate(()=>{
    document.body.dataset.hyZone='layers';
    window.DecisionShell.setHealth({features:['autonomous-paper-v1']});
    window.DecisionShell.setHealth({features:[]});
  });
  assert.equal(await page.locator('[data-main-nav] [data-hy-zone=layers]').getAttribute('href'),'/workbench.html#sim');
  assert.equal(await page.evaluate(()=>Object.hasOwn(document.body,'href')),false);
});

test("classic: private legacy links select the intended mandate once, then remove its ID",browserOptions,async t=>{
  const make=(id,symbol)=>({id,state:"DRAFT",config:{mode:"hk",symbols:[symbol]},book:{},rounds:[]});
  const a=make("private-first","00005"),b=make("private-second","00700");
  const base="/api/v5/mandates";
  const {page,errors,requests}=await open(t,"workbench.html#mandates?id="+b.id+"&mode=hk&secret=private-key",{
    [base]:{ok:true,data:{enabled:true,dataMode:"live",tasks:[a,b]}},
    [base+"/"+a.id]:{ok:true,data:{task:a}}, [base+"/"+b.id]:{ok:true,data:{task:b}}
  });
  const desk=page.locator("#mandatesContent");
  await desk.locator(".mn-slip h2").getByText("00700",{exact:true}).first().waitFor();
  assert.equal(new URL(page.url()).hash,"#mandates?mode=hk");
  assert.doesNotMatch(await page.evaluate(()=>JSON.stringify([history.state,localStorage,sessionStorage])),/private-/);
  await page.goto(origin+"/workbench.html#mandates?mode=hk&id=private-removed");
  await desk.getByRole("alert").getByText(/目标不存在|找不到|未找到/).first().waitFor();
  assert.ok(!requests.includes(base+"/"+a.id));
  assert.equal(await desk.locator(".mn-slip").count(),0);
  assert.doesNotMatch(page.url(),/private-/);
  await desk.locator("[data-mn-pick]").selectOption(a.id);
  await desk.locator(".mn-slip h2").getByText("00005",{exact:true}).first().waitFor();
  assert.doesNotMatch(page.url(),/private-/);
  await page.reload();
  await desk.getByText(/请选择要查看的任务/).first().waitFor();
  assert.equal(await desk.locator(".mn-slip").count(),0);
  assert.deepEqual(errors,[]);
});

test("classic: a missing data mode never falls through to provider-backed overview",browserOptions,async t=>{
  const {page,errors,requests} = await open(t,"workbench.html#market",{"/api/health":{ok:true,data:{features}}});
  await page.locator("#pageError").waitFor();
  assert.equal(await page.locator("[data-action=online]").isVisible(),false);
  assert.ok(!requests.includes("/api/workspace"));
  assert.deepEqual(errors,[]);
});

test("classic: research archive tabs, escaped text and disabled writes respect local capabilities",browserOptions, async t => {
  const health = {ok:true,data:{...reads["/api/health"],fusionPolicy:{readOnly:true}}};
  const sample = {title:"本地记录",module:"cn",content:"<img src=x onerror=alert(1)>",impact_score:8};
  const {page,errors} = await open(t,"knowledge-base.html",{
    "/api/health":health, "/api/kb/overview":{ok:true,total:1},
    "/api/kb/modules":{ok:true,modules:[{module:"cn",total:1}],definitions:{cn:{label:"中国"}}},
    "/api/kb/search":{ok:true,articles:[sample]}, "/api/kb/thinking":{ok:true,recent:[{content:"既有思考"}]},
    "/api/team/roles":{ok:true,roles:[]}, "/api/team/discussions":{ok:true,discussions:[{id:1,topic:"既有讨论"}]},
    "/api/team/discussion/1":{ok:true,discussion:{topic:"既有讨论",messages:[{agent_id:"agent",round:1,content:sample.content}]}},
  });
  await page.locator("#tabContent .article").waitFor();
  assert.equal(await page.locator("#tabContent img").count(),0);
  assert.equal(await page.locator('[data-kb-write]:disabled').count(),2);
  await page.locator('[data-tab=thinking]').click();
  await page.getByText("既有思考").waitFor();
  await page.locator("#moduleGrid button").first().click();
  await page.locator("#tabContent .article").waitFor();
  assert.equal(await page.locator('[data-tab=articles]').getAttribute("aria-pressed"),"true");
  await fit(page);
  await page.locator('main a[href="/team-discuss.html"]').click();
  await page.locator('#discussList button').first().click();
  await page.locator("#chatFlow .msg-content").waitFor();
  assert.equal(await page.locator("#chatFlow img").count(),0);
  await fit(page);
  assert.deepEqual(errors,[]);
});

test("classic: permission to refresh prices or scan queue is limited to the requested action",browserOptions,async t=>{
  const {page,requests,errors}=await open(t,"workbench.html#market",{
    "/api/health":{ok:true,data:{dataMode:"demo",features,bridge:{workers:[]}}},
    "/api/research/quote":{ok:true,data:{...instrument,price:12.50,quality:"DEMO",source:"DEMO"}},
    "/api/research/history":{ok:true,data:{...instrument,bars,dataMode:"demo"}},
    "/api/workspace":{ok:true,data:{mode:"cn",dataMode:"demo",market:{markets:{},quotes:[],indexes:[]},account:null,
      queue:{counts:{open:0,p0:0},items:[]},analytics:{},plans:[],system:{bridge:{}}}},
    "/api/market-data/catalog":{ok:true,data:{items:[instrument],total:1,dataMode:"demo"}},
  });
  const calls = () => requests.filter(p => p === "/api/workspace" || p === "/api/decision-queue");
  const refresh = page.locator('[data-action="online"]');
  await page.locator("#focusChart canvas").first().waitFor();
  await page.getByText("队列快照暂不可用").first().waitFor();
  assert.deepEqual(calls(),[]);
  page.once("dialog",dialog => dialog.dismiss());
  await refresh.click();
  assert.deepEqual(calls(),[]);
  page.once("dialog",dialog => dialog.accept());
  await refresh.click();
  await page.waitForFunction(()=>document.querySelector("#pageContent .panel") && !document.querySelector("#focusChart canvas"));
  await page.locator("#allTools").click();
  await page.locator('#nav [data-tab="daily"]').click();
  await page.locator(".queue-full").waitFor();
  assert.deepEqual(calls(),["/api/workspace"]);
  await page.locator('[data-action="queue-history"]').click();
  await page.locator('[data-action="queue-history"].primary').waitFor();
  await page.locator("#allTools").click();
  await page.locator('#nav [data-tab="macro"]').click();
  await page.locator("#allTools").click();
  await page.locator('#nav [data-tab="daily"]').click();
  await page.locator('[data-action="queue-active"].primary').waitFor();
  assert.deepEqual(calls(),["/api/workspace","/api/decision-queue"]);
  assert.deepEqual(errors,[]);
});

test("classic: queue actions still open the matching plan after a server event replaces the list", browserOptions, async t=>{
  const stream=hold(), plan="/api/decision/plans/event-plan";
  const {page,requests,errors}=await open(t,"workbench.html#daily",{
    "/api/events":stream.intercept,
    [plan]:route=>route.fulfill(unavailable)
  });
  await stream.ready;
  await page.getByText("队列快照暂不可用").waitFor();
  const event={type:"queue",serverTime:1,items:[{id:"new",planId:"event-plan",priority:1,mode:"cn",version:1,
    status:"OPEN",observedAt:1,title:"更新后的一条事项",source:"测试",detail:"等待查看"}]};
  stream.release({contentType:"text/event-stream",body:`data: ${JSON.stringify(event)}\n\n`});
  await page.getByText("更新后的一条事项").waitFor();
  const received=page.waitForRequest(req=>new URL(req.url()).pathname===plan,{timeout:2200});
  await Promise.all([received,page.locator('[data-action="queue-open"]').click()]);
  assert.deepEqual(requests.filter(item=>item===plan),[plan]);
  assert.deepEqual(errors,[]);
});

test("classic: queue focus survives updates and disappears with the last entry in both views",browserOptions,async t=>{
  for(const tab of ["daily","market"]){
    const stream=hold();
    const {page,errors}=await open(t,"workbench.html#"+tab,{
      "/api/events":stream.intercept,
      "/api/health":{ok:true,data:{...reads["/api/health"],fusionPolicy:{readOnly:false}}}
    });
    const item={id:"match",planId:"event-plan",priority:1,mode:"cn",version:1,status:"OPEN",observedAt:1,title:"更新前的事项",source:"测试",detail:"等待查看"};
    await stream.ready;
    await page.locator(tab==="market"?"[data-decision-rail]":".queue-full").waitFor();
    const event={type:"queue",serverTime:1,items:[item]};
    stream.release({contentType:"text/event-stream",body:`data: ${JSON.stringify(event)}\n\n`});
    const action=page.locator('[data-action="queue-open"]');
    await action.focus();
    const push=items=>page.evaluate(items=>window.__queueSource.dispatchEvent(new MessageEvent("message",{data:JSON.stringify({type:"queue",items})})),items);
    await push([{...item,version:2,title:"更新后的事项"}]);
    await page.getByText("更新后的事项").waitFor();
    assert.equal(await action.evaluate(el=>el===document.activeElement),true);
    await push([]);
    assert.equal(await page.locator(".queue-item").count(),0);
    assert.equal(await page.locator("#queueCount").textContent(),"0");
    assert.deepEqual(errors,[]);
    await page.close();
  }
});
