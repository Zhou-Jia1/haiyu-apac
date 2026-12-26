"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {fork} = require("node:child_process");
const {once} = require("node:events");
const test = require("node:test");
const root = "/api/v6/profit";

// Run the production server in a process with no inherited account, provider or .env configuration.
async function serve() {
  let upstream = 0;
  const deny = async () => { upstream++; throw Error("blocked upstream"); };
  globalThis.fetch = deny;
  const {start} = require("../server");
  const system = await start({
    port:0, dataRoot:process.argv[3], dataMode:"demo", legacy:false, warmBridge:false,
    marketDataEnabled:true, autopilotEnabled:true, profitEnabled:true, shadowEnabled:false, mandateEnabled:false,
    autopilotAutoTick:false, profitAutoTick:false, autopilotNow:() => Date.parse("2026-12-11T11:00Z"),
    aiConfig:{enabled:false}, marketDataFetch:deny, aiFetch:deny, autopilotFetch:deny,
    profitModel:{status:() => ({configured:false}), proposeProfit:deny},
  });
  process.once("disconnect",async () => {
    await system.stop();
    if (upstream) process.exitCode = 1;
  });
  process.send("http://127.0.0.1:" + system.server.address().port);
}

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"profit-ui-"));
  const env = {APAC_DATA_MODE:"demo",APAC_MCP_PROVIDER:"mock"};
  for (const key of ["SystemRoot","WINDIR","PATH","TEMP","TMP","ComSpec","SystemDrive","PYTHON_EXE"])
    if (process.env[key]) env[key] = process.env[key];
  const child = fork(__filename,["--serve",dir],{env,execArgv:[],windowsHide:true});
  const exit = once(child,"exit");
  t.after(async () => {
    if (child.connected) child.disconnect();
    const timer = setTimeout(() => child.kill(),7000);
    const [code] = await exit;
    clearTimeout(timer);
    if (path.dirname(path.resolve(dir)) === path.resolve(os.tmpdir()) && /^profit-ui-[\w-]+$/.test(path.basename(dir)))
      fs.rmSync(dir,{recursive:true,force:true});
    assert.equal(code,0,"fixture must stop cleanly and never request upstream data");
  });
  const [url] = await Promise.race([once(child,"message",{signal:AbortSignal.timeout(15000)}),
    exit.then(() => { throw Error("isolated fixture stopped"); })]);
  return url;
}

async function check(t,width) {
  const {chromium} = require("playwright-core");
  // Node runs after-hooks in registration order. Close idle HTTP connections
  // before draining the server, even if a page assertion fails.
  let browser;
  t.after(async()=>{await browser?.close();});
  const url = await fixture(t), writes = [], errors = [];
  browser = await chromium.launch({headless:true,executablePath:process.env.APAC_BROWSER_EXE,
    args:["--disable-background-networking","--disable-component-update","--disable-sync","--no-first-run"]});
  const ctx = await browser.newContext({viewport:{width,height:850},serviceWorkers:"block",acceptDownloads:true});
  await ctx.route("**/*",route => {
    const req = route.request(), u = new URL(req.url());
    if (u.origin !== url) {
      errors.push("off-origin");
      return route.abort();
    }
    if (req.method() === "POST") {
      writes.push(u.pathname);
      if (!req.headers()["x-csrf-token"] || !req.headers()["idempotency-key"]) errors.push("missing guard");
    }
    return route.continue();
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(9000);
  page.on("pageerror",error => errors.push(error.message));
  const el = selector => page.locator(selector), field = name => el(`[name="${name}"]`);
  const button = name => page.getByRole("button",{name,exact:true});
  const settled = () => el('#desk[aria-busy="false"]').waitFor();
  const fits = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    "page must fit the viewport; long tables have their own scroll regions");
  async function post(endpoint,trigger) {
    const response = page.waitForResponse(r => r.url() === url + root + endpoint && r.request().method() === "POST");
    await trigger();
    const result = await (await response).json();
    assert.equal(result.ok,true,result.error?.message);
    await settled();
    return result.data;
  }
  await page.goto(url + "/autopilot.html");
  await button("首次设置账户").click();
  await button("保存模拟账户").click();
  await field("scheduled").waitFor();
  await page.getByRole("link",{name:"收益验证"}).click();
  await button("运行历史回放").waitFor();
  await fits();
  assert.equal(writes.length,1);
  const history = await post("/history",() => button("运行历史回放").click());
  assert.equal(history.kind,"demo");
  assert.equal(history.books.A,null);
  assert.match(await el("#report").innerText(),/A 无可验证决策/);
  assert.equal(await el("#gain").innerText(),"—");
  assert.equal(await el("#verdict").innerText(),"未验证");
  assert.equal(await el("#comparison tbody tr").count(),4);
  assert.ok(await el("#comparison").isVisible(),"the four groups must be visible without opening the audit");
  assert.ok(await page.evaluate(()=>["#report","#comparison","#audit","#setup","#imports"].every((s,i,all)=>
    !i||document.querySelector(all[i-1]).compareDocumentPosition(document.querySelector(s))&Node.DOCUMENT_POSITION_FOLLOWING)));
  assert.equal(await el("#setup").evaluate(view=>view.open),false);
  assert.equal(await el("#imports").evaluate(view=>view.open),false);
  assert.equal(await el('[data-main-nav] [aria-current="page"]').getAttribute("data-hy-zone"),"lab");
  await page.getByText("四组对照与净值曲线",{exact:true}).click();
  await el("#paths path.group-B").waitFor({state:"attached"});
  await el("#cursor").press("Home");
  assert.equal(await el("#cursor-date").innerText(),history.books.B.curve[0].date);
  await el("#cursor").press("End");
  await el("#cursor").blur();
  assert.equal(await el("#cursor-date").innerText(),history.asOf);
  assert.ok(await el("#scale span").evaluateAll(ticks => ticks.length === 5 && ticks.every(t =>
    t.getBoundingClientRect().height <= 18 && t.getBoundingClientRect().left >= 0)),"axis values fit on a single line");
  assert.equal((await el("#refresh").boundingBox()).y,(await el("#export").boundingBox()).y);
  await fits();
  if (process.env.APAC_PROFIT_SCREENSHOTS === "1") {
    const out = fs.mkdtempSync(path.join(os.tmpdir(),"profit-preview-"));
    const file = path.join(out,`report-${width}.png`);
    await page.evaluate(()=>scrollTo(0,0));
    await page.screenshot({path:file,fullPage:true});
    t.diagnostic(file);
  }
  for (const summary of (await el("#audit summary").all()).slice(1)) await summary.click();
  assert.ok(await el("#fills tbody tr").count());
  assert.ok(await el("#decisions tbody tr").count());
  const attribution = Object.values(history.report.groups).flatMap(g => g?.attribution || []);
  assert.ok(attribution.length);
  assert.equal(await el("#attribution tbody tr").count(),attribution.length);
  assert.equal(await el("#attribution tbody tr").first().locator("td").nth(1).innerText(),attribution[0].symbol);
  await fits();
  if (width===1280) {
    for (const theme of ["dark","light"]) {
      for (const size of [320,375,768,1024,1280,1440]) {
        await page.setViewportSize({width:size,height:850});
        assert.equal(await el("html").getAttribute("data-theme"),theme);
        await fits();
      }
      await el("[data-hy-theme]").click();
    }
    await page.setViewportSize({width,height:850});
  }
  const day=history.decisions[0].day;
  await page.keyboard.press("Control+k");
  await el("#hy-input").fill(day);
  await el("#hy-hits").getByText("本轮验证决策",{exact:true}).first().click();
  await el("#hy-drawer").waitFor({state:"hidden"});
  assert.equal(await el("#day option:checked").innerText(),day);
  assert.equal(page.url(),url+"/profit.html");
  assert.equal(await page.evaluate(value=>JSON.stringify([localStorage,sessionStorage]).includes(value),day),false);
  assert.equal(writes.length,2);
  const download = page.waitForEvent("download");
  await button("导出 JSON").click();
  const saved = await download;
  assert.deepEqual(JSON.parse(fs.readFileSync(await saved.path(),"utf8")),history);
  await button("刷新").click();
  await settled();
  await page.reload();
  await el("#report").waitFor();
  assert.equal(await el("#runs").inputValue(),history.id);
  assert.equal(writes.length,2);
  await el("#setup > summary").click();
  await el('[name="method"][value="forward"]').check();
  assert.equal(await button("启动前瞻模拟").isDisabled(),true);
  await field("accountId").selectOption({index:1});
  for (const name of ["scheduled","allowMarket","allowPaid"]) assert.equal(await field(name).isChecked(),false);
  assert.equal(await field("allowPaid").isDisabled(),true);
  await field("scheduled").check();
  await field("callLimit").fill("3");
  assert.equal(await field("scheduled").isChecked(),false);
  await field("scheduled").check();
  await field("allowMarket").check();
  await fits();
  const forward = await post("/forward",() => button("启动前瞻模拟").click());
  assert.equal(forward.mode,"forward");
  assert.equal(forward.callLimit,3);
  assert.equal(await el("#pnl").innerText(),"—");
  const advanced = await post(`/${forward.id}/advance`,() => button("推进一轮").click());
  assert.equal(advanced.attempts,0);
  assert.equal(advanced.decisions.length,1);
  assert.equal(await el("#gain").innerText(),"—");
  page.once("dialog",dialog => dialog.dismiss());
  await button("结束并平仓").click();
  assert.equal(writes.length,4);
  page.once("dialog",dialog => dialog.accept());
  const stopped = await post(`/${forward.id}/stop`,() => button("结束并平仓").click());
  assert.ok(["EXITING","SETTLED"].includes(stopped.state));
  await el("#runs").selectOption(history.id);
  await settled();
  assert.match(await el("#evidence").innerText(),/演示回放/);
  await el("#runs").selectOption(forward.id);
  await settled();
  assert.match(await el("#evidence").innerText(),/演示前瞻/);
  await page.getByRole("link",{name:"调仓频率对照"}).click();
  await el(".overview").waitFor();
  await page.waitForLoadState("domcontentloaded");
  assert.equal(await el("details.window").count(),20);
  assert.match(await el(".overview").innerText(),/B5 结算达标/);
  await el("details.window summary").nth(1).click();
  assert.match(await el("details.window[open]").innerText(),/1,339\.81/);
  await fits();
  await page.goto(url + "/profit.html");
  await page.getByRole("link",{name:"五层收益验证"}).click();
  await el("#holdout .overview").waitFor();
  await page.waitForLoadState("domcontentloaded");
  assert.equal(await el("#holdout details.window").count(),12);
  assert.equal(await el("#diagnostic details.window").count(),18);
  await el("#holdout details.window > summary").first().click();
  assert.match(await el("#holdout details.window[open]").innerText(),/零成交原因/);
  await fits();
  await page.goto(url + "/profit.html");
  await page.getByRole("link",{name:"选股与时机"}).click();
  await el("#earlier .pair").waitFor();
  // The first pair is visible while the browser is still parsing later windows.
  await page.waitForLoadState("domcontentloaded");
  assert.equal(await el("#earlier .bar").count(),34);
  assert.equal(await el("#earlier .gap").count(),1);
  assert.equal(await el("details.window").count(),64);
  await fits();
  await el("#earlier-pool-24 .bar").nth(1).click();
  await el("#earlier-24-2").waitFor();
  await el("#earlier-24-2 .trades summary").first().click();
  assert.ok(await el("#earlier-24-2 .trades[open] .lot").count()>0);
  assert.match(await el("#earlier-24-2 .trades[open]").innerText(),/晚卖 5 日/);
  await fits();
  assert.deepEqual(writes,["/api/v5/autopilot/accounts",root+"/history",root+"/forward",
    root+"/"+forward.id+"/advance",root+"/"+forward.id+"/stop"]);
  assert.deepEqual(errors,[]);
}

if (process.argv[2] === "--serve") {
  serve().catch(error => { console.error(error.message); process.exit(1); });
} else {
  for (const width of [1280,375]) test("profit: isolated replay, export, explicit forward consent and stop at " + width,{
    skip:process.env.APAC_AUTOPILOT_BROWSER !== "1" ? "requires local playwright-core and a browser" : false,
  },t => check(t,width));
}
