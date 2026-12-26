"use strict";
// Optional real-browser acceptance. Supply Playwright via NODE_PATH if not installed locally.
// Uses an ephemeral loopback port/database and no live model, provider or trading endpoint.
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const {chromium} = require("playwright");
const {start} = require("../server");
async function main() {
  const testDir = fs.mkdtempSync(path.join(os.tmpdir(),"apac-v5-browser-"));
  let system, browser;
  try {
    system = await start({dataRoot:testDir,dataMode:"demo",port:0,warmBridge:false,legacy:false,marketDataEnabled:true,aiConfig:{apiKey:"",baseUrl:"",model:""}});
    const origin = "http://127.0.0.1:"+system.server.address().port;
    browser = await chromium.launch({headless:true,...(process.env.APAC_BROWSER_EXE ? {executablePath:process.env.APAC_BROWSER_EXE} : {})});
    const context = await browser.newContext({viewport:{width:1280,height:900}});
    await context.route("**/*",r=>new URL(r.request().url()).origin === origin ? r.continue() : r.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const traffic=[], errors=[];
    page.on("pageerror",e=>errors.push(e.message));
    page.on("request",r=>{const url=new URL(r.url()); if(url.pathname.startsWith("/api/")) traffic.push([r.method(),url.pathname,r.postData()]);});
    const click = async(v,id) => page.locator('#instrumentDesk [data-v5="'+v+'"]'+(id ? '[data-id="'+id+'"]' : "")).first().click();
    const ready = async(selector,text) => page.locator(selector).filter({hasText:text}).first().waitFor();
    const select = async (symbol) => {
      await page.locator('[data-md-action="select"][data-symbol="'+symbol+'"]').click();
      await ready("#mdDetail .md-symbol",symbol);
    };
    const sync = async(kind) => { await page.locator('[data-md-action="sync"][data-kind="'+kind+'"]').click(); await ready(".md-feedback","同步成功"); };
    const debug = () => page.locator("#instrumentDesk").innerText().catch(()=>"");
    await page.goto(origin+"/#market-data");
    await page.locator('#modeSwitch [data-mode="hk"]').click();
    await select("00700"); await click("book"); await ready("#instrumentDesk","公告源未接入");
    assert.ok(traffic.every(r=>r[0]==="GET"));
    const before = system.paper.getSummary("market-hub:hk");
    await sync("quote"); await sync("history");
    await select("09988"); await sync("history"); await select("00700"); await click("book");
    const exp = page.locator('[data-research="experiment"]');
    await page.getByText("运行本地策略实验",{exact:true}).click();
    await exp.locator('[name="peers"]').fill("09988");
    await exp.locator('[type="submit"]').click();
    await page.locator('#instrumentDesk [data-v5="inputs"]').waitFor();
    for(let n=0;n<12;n++) {
      await click("detail");
      await page.locator('#instrumentDesk [data-v5="inputs"]').waitFor();
      const s = await debug(); if(s.includes("同一输入和成本下的策略对比")) break;
      assert.doesNotMatch(s,/失败|结果未知/); await new Promise(r=>setTimeout(r,100));
    }
    await ready("#instrumentDesk","参数稳定性");
    await click("reference"); await ready("#instrumentDesk","当时使用的输入");
    assert.equal(await page.evaluate(()=>document.activeElement.hasAttribute("data-frozen-id")),true);
    assert.equal(await page.locator(".v5-snapshot").count(),2);
    await click("promote"); await ready("#instrumentDesk","已选择证据");
    assert.deepEqual(system.paper.getSummary("market-hub:hk"),before,"research, frozen inputs and evidence must not touch any account state");
    await click("draft"); await page.locator("#planDialog[open]").waitFor();
    assert.equal(await page.locator('#planForm [name="symbol"]').inputValue(),"00700");
    assert.ok(await page.locator('#planForm [name="mode"]').isDisabled());
    await page.locator('#planForm [name="thesis"]').fill("来自本次冻结输入的浏览器草稿");
    await page.locator('#planForm [type="submit"]').click();
    await ready("#pageContent","来自本次冻结输入的浏览器草稿");
    assert.equal(new URL(page.url()).hash,"#sim");
    const cq=traffic.filter(r=>r[1]==="/api/decision/cockpit/commands").map(r=>JSON.parse(r[2]));
    assert.deepEqual(cq.map(c=>c.type),["CREATE_PLAN"]);
    const e1=cq[0].payload.revision.evidenceIds[0]; assert.ok(e1);
    const planId=await page.locator("#decisionPlanList button.selected").getAttribute("data-id");
    assert.ok(planId);
    await page.goto(origin+"/#market-data");
    await select("00700");await click("book");
    await page.locator('[data-v5="cockpit"][data-id="'+planId+'"]').waitFor();
    await click("cockpit",planId); await ready("#pageContent","来自本次冻结输入的浏览器草稿");
    assert.equal(await page.locator("#decisionPlanList button.selected").getAttribute("data-id"),planId);
    await page.goto(origin+"/#market-data"); await select("00700");await click("book");
    await page.getByText("运行本地策略实验",{exact:true}).click();
    await exp.locator('[name="windows"]').fill("3,7");
    await exp.locator('[type="submit"]').click();await page.locator('#instrumentDesk [data-v5="inputs"]').waitFor();
    for(let n=0;n<12&&!await page.locator('[data-v5="promote"]').count();n++){
      await click("detail"); await page.locator('#instrumentDesk [data-v5="inputs"]').waitFor(); await new Promise(r=>setTimeout(r,100));
    }
    await click("promote");await click("bind",planId);
    await page.locator("#managementDialog[open]").waitFor();
    await page.locator("#managementSave").click();
    await ready("#pageContent","来自本次冻结输入的浏览器草稿");
    assert.equal(new URL(page.url()).hash,"#sim");
    const commands=traffic.filter(r=>r[1]==="/api/decision/cockpit/commands").map(r=>JSON.parse(r[2]));
    assert.deepEqual(commands.map(c=>c.type),["CREATE_PLAN","ADD_PLAN_REVISION"]);
    assert.equal(commands[1].targetId,planId);assert.equal(commands[1].payload.revision.evidenceIds.length,2);
    await page.waitForFunction(()=>!document.querySelector('#nav [data-tab="sim"]').disabled);
    await page.goto(origin+"/#market-data"); await select("09988");await click("book");
    assert.equal(await page.locator('[data-v5="cockpit"][data-id="'+planId+'"]').count(),0);
    await page.setViewportSize({width:375,height:812});await click("feed");await ready("#instrumentDesk","Bridge 作业");
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth),"mobile layout overflows viewport");
    assert.equal(await page.locator("#nav [data-tab]").count(),12);
    assert.ok(!traffic.some(r=>r[1].startsWith("/api/ai/") || (r[0]==="POST" && r[1].startsWith("/api/paper"))));
    // The pre-existing cockpit's workspace refresh records a valuation observation.
    // Cash, balances, orders, positions and economic/account version must not change.
    const economics = ({valuation,valuationVersion,...rest})=>rest;
    assert.deepEqual(economics(system.paper.getSummary("market-hub:hk")),economics(before));
    assert.deepEqual(errors,[]);
    console.log(JSON.stringify({passed:true,browser:browser.version(),market:"HK",symbol:"00700",planId,frozenInputs:2,evidenceInRevision:2,
      initialView:"GET only",commands:commands.map(c=>c.type),mobile:"375×812",navItems:12,researchAccountUnchanged:true,cockpitEconomicsUnchanged:true,pageErrors:errors.length}));
  } finally {
    await browser?.close(); await system?.stop();
    // Only our own uniquely allocated sibling of other temporary directories.
    if (path.dirname(testDir) === os.tmpdir() && path.basename(testDir).startsWith("apac-v5-browser-"))
      fs.rmSync(testDir,{recursive:true,force:true});
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});
