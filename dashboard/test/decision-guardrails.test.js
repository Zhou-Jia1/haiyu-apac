"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { MARKETS } = require("../lib/market-service");

const enabled = process.env.APAC_AUTOPILOT_BROWSER === "1";
const browserTest = (name, fn) => test("guardrails: " + name, { skip: !enabled, timeout: 30000 }, fn);
const origin = "https://guardrails.invalid";
const root = path.resolve(__dirname, "../public");
const ok = data => ({ json: { ok:true, data } });
const failure = (status, message) => ({ status, json: { ok:false, error:{message} } });
const instrument = { mode:"cn", symbol:"600000", name:"浦发银行", currency:"CNY" };
const account = { version:1, cash:75000, positions:[], orders:[] };
const defaults = {
  "/api/health": { dataMode:"live", features:["market-data-center"], bridge:{workers:[]} },
  "/api/workbench/watchlist": { items:[] },
  "/api/decision/plans": { plans:[] },
  "/api/decision/analytics/weekly": { analytics:{closedCount:0,realizedPnlE6:0,feesE6:0,slippageE6:0} },
  "/api/decision/manage/risk-policy": { policy:{id:"risk:cn",version:1,policy:{}} },
  "/api/market-data/status": { enabled:true,dataMode:"live" },
  "/api/market-data/detail": { instrument, dataMode:"live",quote:{price:14.4,source:"mock",freshness:"STALE"} },
  "/api/workbench/jobs": { jobs:[] },
  "/api/workbench/recovery-report": { source:"mock" },
  "/api/ai/status": { configured:true },
  "/api/ai/research": { items:[] },
};

let browser;
before(async () => {
  if (enabled) browser = await require("playwright-core").chromium.launch({
    executablePath:process.env.APAC_BROWSER_EXE, headless:true,
    args:["--disable-background-networking","--disable-component-update","--disable-sync","--no-first-run"],
  });
});
after(async () => { await browser?.close(); });

// Every request terminates in the interceptor, including unexpected writes.
async function open(t, tab, routes = {}) {
  const page = await browser.newPage({serviceWorkers:"block",locale:"zh-CN"});
  page.setDefaultTimeout(5000);
  const errors = [];
  t.after(async () => {
    await page.close();
    assert.deepEqual(errors, [], "unexpected requests or browser errors");
  });
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*", route => {
    const req = route.request(), url = new URL(req.url()), p = url.pathname;
    if (url.origin === origin && req.method() === "GET") {
      if (p === "/workbench.html" || /^\/(?:css|js(?:\/decision)?)\/[\w.-]+$/.test(p))
        return route.fulfill({path:path.join(root,p.slice(1))});
      if (p === "/vendor/echarts.min.js")
        return route.fulfill({path:path.join(root,"../node_modules/echarts/dist/echarts.min.js")});
      if (routes[p]) return route.fulfill(routes[p](url.searchParams));
      if (p === "/api/events") return route.fulfill({status:204});
      if (p === "/api/market-data/catalog")
        return route.fulfill(ok({dataMode:"live",items:url.searchParams.get("mode")==="cn"?[instrument]:[]}));
      if (/^\/api\/paper\/accounts\/(cn|hk|jp|kr)$/.test(p)) return route.fulfill(ok({summary:account}));
      if (defaults[p]) return route.fulfill(ok(defaults[p]));
    }
    errors.push(req.method()+" "+url.href);
    return route.abort();
  });
  await page.goto(origin+"/workbench.html#"+tab);
  return page;
}

function plan(id, symbol) {
  return { id, symbol, mode:"cn",market:"CN",version:1,status:"DRAFT",currentRevisionNo:1,updatedAt:1,
    revisions:[{thesis:id,target_shares:100,currency:"CNY"}],
    allowedCommands:["ADD_PLAN_REVISION","TRANSITION_PLAN"] };
}

for (const [scenario,name] of [
  ["present","a queue target overrides an earlier filter in the same market"],
  ["missing","a missing queue target never selects another plan"],
  ["removed","a plan removed between the first read and cockpit refresh cannot fall back to the first row"],
]) {
  browserTest(name, async t => {
    const target = plan("plan-a","600000"), other = plan("plan-b","600519");
    const event = {type:"queue",serverTime:1,items:[{id:"new",planId:target.id,priority:1,mode:"cn",
      version:1,status:"OPEN",observedAt:1,title:"核对 600000",source:"模拟",detail:"等待查看"}]};
    let removed = false, opening = false;
    const page = await open(t,"sim",{
      "/api/events": () => ({contentType:"text/event-stream",body:"data: "+JSON.stringify(event)+"\n\n"}),
      "/api/decision/manage/plans": query => {
        const q = query.get("q") || "";
        const items = (removed ? [other] : [target,other]).filter(p=>p.id.includes(q) || p.symbol.includes(q));
        return ok({items,total:items.length,limit:100,offset:0,nextOffset:null});
      },
      "/api/decision/plans/plan-a": () => removed ? failure(404,"目标计划不存在") : ok({plan:target}),
      "/api/decision/plans/plan-b": () => ok({plan:other}),
      "/api/decision/cockpit": query => {
        const selectedPlan = query.get("planId") === target.id ? target : other;
        if (opening && scenario === "removed" && selectedPlan === target) removed = true;
        return ok({snapshot:{selectedPlan}});
      },
    });
    await page.locator("#planFilterForm [name=q]").fill(other.symbol);
    await page.locator("#planFilterForm button").click();
    await page.locator('.plan-choice.selected[data-id="plan-b"]').waitFor();
    await page.locator('#nav [data-tab="daily"]').click();
    const entry = page.locator(".queue-item").filter({hasText:"核对 600000"});
    await entry.waitFor();
    opening = true;
    removed = scenario === "missing";
    await entry.locator("[data-action=queue-open]").click();
    if (scenario !== "present") {
      const message = page.locator("#toasts, #pageError, #pageContent").filter({hasText:/不存在|找不到|未找到|无法打开|已失效/});
      await message.or(page.locator("#riskShares")).first().waitFor();
      assert.equal(await page.locator(".plan-choice.selected, #riskShares, [data-action=plan-cancel]").count(),0);
      assert.ok(await message.first().isVisible(),"the missing target is explained");
    } else {
      await page.locator("#riskShares").waitFor();
      assert.equal(await page.locator(".plan-choice.selected").getAttribute("data-id"),target.id);
      assert.equal(await page.locator(".thesis").innerText(),target.id);
      assert.ok(await page.locator("[data-action=plan-cancel]").isEnabled());
    }
  });
}

const symbols = {cn:"600000",hk:"00700",jp:"7203.T",kr:"005930.KS"};
function research(mode) {
  return {id:"report-"+mode,mode,symbol:symbols[mode],generatedAt:1000,model:"offline",
    analysis:{summary:"研究-"+mode,bullCase:[],bearCase:[],invalidation:[]},
    facts:{quote:{capturedAt:1000},history:{}}};
}

browserTest("local AI and manual drafts use the service's lot size in all four markets",async t => {
  let record = research("cn");
  const page = await open(t,"openclaw",{
    "/api/ai/research":()=>ok({items:[record]}),
    ...Object.fromEntries(Object.keys(symbols).map(mode=>["/api/ai/research/report-"+mode,()=>ok(research(mode))])),
  });
  for (const mode of Object.keys(symbols)) {
    record = research(mode);
    if (mode !== "cn") await page.locator('#modeSwitch [data-mode="'+mode+'"]').click();
    await page.locator("#aiResults").getByText(record.analysis.summary,{exact:true}).waitFor();
    await page.locator("[data-action=ai-draft]").click();
    await page.locator("#planDialog[open]").waitFor();
    const values = await page.locator("#planForm").evaluate(form =>
      ["mode","symbol","shares"].map(key=>form.elements[key].value));
    assert.deepEqual(values,[mode,record.symbol,String(MARKETS[mode].lot)],mode);
    await page.keyboard.press("Escape");
    await page.locator("#planDialog").waitFor({state:"hidden"});
  }
  // The last selected workspace is KR. Switching inside the form must also reset the lot.
  await page.locator("[data-action=create-plan]").click();
  await page.locator("#planDialog[open]").waitFor();
  const shares = page.locator("#planForm [name=shares]");
  assert.equal(await shares.inputValue(),String(MARKETS.kr.lot));
  for (const mode of Object.keys(symbols)) {
    await page.locator("#planForm [name=mode]").selectOption(mode);
    assert.equal(await shares.inputValue(),String(MARKETS[mode].lot),mode);
  }
});

browserTest("saved research cannot silently follow the previous market into a draft",async t => {
  const kr = research("kr"), cn = research("cn");
  const page = await open(t,"openclaw",{
    "/api/ai/research":()=>ok({items:[kr,cn]}),
    "/api/ai/research/report-cn":()=>ok(cn),
  });
  await page.locator("#aiResearchForm").waitFor();
  await page.locator("#modeSwitch [data-mode=kr]").click();
  await page.locator("#aiResults").getByText(kr.analysis.summary,{exact:true}).waitFor();
  await page.locator("#modeSwitch [data-mode=cn]").click();
  await page.locator("#aiResearchForm").waitFor();
  const shown = await page.locator("#aiResults").innerText();
  assert.ok(!shown.includes(kr.symbol),"Korean results must not remain active after returning to China");
  assert.ok(shown.includes(cn.symbol));
  await page.locator("[data-action=ai-draft]").click();
  await page.locator("#planDialog[open]").waitFor();
  assert.equal(await page.locator("#planForm [name=mode]").inputValue(),"cn");
  assert.equal(await page.locator("#planForm [name=symbol]").inputValue(),cn.symbol);
  await page.keyboard.press("Escape");
  await page.locator("#modeSwitch [data-mode=hk]").click();
  await page.locator("#aiResearchForm").waitFor();
  assert.equal(await page.locator("#aiResults [data-action=ai-draft]").count(),0,
    "without a local record for this market, no draft may be offered");
});

const unavailable = () => failure(503,"暂时不可用");
browserTest("weekly analytics failure preserves the local quote and marks the affected metric",async t => {
  const page = await open(t,"market",{"/api/decision/analytics/weekly":unavailable});
  await page.locator(".ws-price:visible, #pageError:visible").first().waitFor();
  assert.ok(await page.locator(".ws-price strong").isVisible(),"local quote remains visible");
  assert.equal(Number(await page.locator(".ws-price strong").innerText()),14.4);
  const metric = page.locator(".account-metric").filter({hasText:"已实现盈亏"});
  assert.match(await metric.innerText(),/—|不可用|读取失败|待核验/);
  assert.doesNotMatch(await metric.locator("strong").innerText(),/\d/);
});

browserTest("a failed recovery report does not discard saved AI research",async t => {
  const cn = research("cn");
  const page = await open(t,"openclaw",{
    "/api/workbench/recovery-report":unavailable,
    "/api/ai/research":()=>ok({items:[cn]}),
  });
  await page.locator("#aiResearchForm:visible, #pageError:visible").first().waitFor();
  assert.ok(await page.locator("#aiResearchForm").isVisible(),"research remains available");
  assert.match(await page.locator("#aiResults").innerText(),/研究-cn/);
  assert.match(await page.locator("#pageContent").innerText(),/恢复[^。]{0,50}(不可用|失败|未能|未知|待核验|暂无|—)/);
});

browserTest("unpriced positions are not zero exposure or an all-cash account",async t => {
  const summary = {...account, positions:[{symbol:"600000",market:"CN",shares:100,avgCost:250,tradeCurrency:"CNY"}],
    valuation:{accountVersion:1,status:"PARTIAL",cash:75000,marketValue:0,equity:75000,coveragePct:0}};
  const page = await open(t,"risk",{"/api/paper/accounts/cn":()=>ok({summary})});
  await page.locator("#riskPolicyForm").waitFor();
  const value = (selector, label) => page.locator(selector).filter({hasText:label}).locator("strong").innerText();
  assert.match(await value(".account-metric","可用现金"),/75,000/);
  assert.match(await page.locator(".ws-risk").innerText(),/600000/);
  assert.match(await page.locator(".ws-risk").innerText(),/待核验|估值不完整|缺价/);
  for (const label of ["模拟总权益","持仓市值"])
    assert.match(await value(".account-metric",label),/^(—|待核验)$/,label);
  for (const label of ["总权益","仓位市值","现金占比"])
    assert.match(await value(".ws-risk .fact-row",label),/^(—|待核验)$/,label);
});
