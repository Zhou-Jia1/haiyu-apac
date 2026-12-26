"use strict";
// Opt-in Playwright acceptance. Supply Playwright on NODE_PATH and optionally
// APAC_BROWSER_EXE for Chromium. Two disposable DB roots; no real provider.
const assert=require("node:assert/strict"),fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {createHash}=require("node:crypto"),{chromium}=require("playwright"),Database=require("better-sqlite3");
const {start}=require("../server"),{createShadowLedger}=require("../lib/shadow-ledger"),{resolveStock}=require("../lib/market-data-source");
const hash=v=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
const symbol="00700", dates=["2026-11-12","2026-11-13","2026-11-16"], label="浏览器夹具：原研究仅作审计。";
function seedHistory(dir) {
  // Deterministic archive for real HTTP reads of past decisions, tasks and inputs.
  const ldb=new Database(path.join(dir,"shadow_v1.db"),{fileMustExist:true});
  const tdb=new Database(path.join(dir,"research_tasks.db"),{fileMustExist:true});
  try {
    const ledger=createShadowLedger({db:ldb,dataMode:"live"}), instrument=resolveStock("hk",symbol), bars=[];
    for(const [i,day] of dates.entries()) {
      const at=Date.parse(day+"T10:30:00Z"), p=100+10*i;
      bars.push({date:day,open:p,high:p+4,low:p-3,close:p+1,volume:100});
      const id=hash([instrument.id,"Yahoo","1d","provider-ohlc",bars]);
      const detail={instrument,dataMode:"live",quote:null,history:{id,source:"Yahoo",interval:"1d",priceBasis:"provider-ohlc",
        receivedAt:at-1000,returnedProviderSymbol:instrument.providerSymbol,startDate:bars[0].date,endDate:day,count:bars.length,bars}};
      const taskId="browser-fixture-"+day, snapshotId=hash(detail);
      const result={analysis:{summary:label},model:"offline-fixture",citations:[{snapshotId,historyId:id}]};
      tdb.prepare(`INSERT INTO v5_tasks(id,kind,mode,symbol,params_json,idem,fingerprint,status,progress,created_at,updated_at,result_json)
        VALUES(?,'ai','hk',?,'{}',?,?,'succeeded',100,?,?,?)`).run(taskId,symbol,taskId,taskId,at-900,at-1,JSON.stringify(result));
      tdb.prepare("INSERT INTO v5_inputs VALUES(?,?)").run(snapshotId,JSON.stringify(detail));
      tdb.prepare("INSERT INTO v5_task_inputs VALUES(?,0,?)").run(taskId,snapshotId);
      ledger.record({mode:"hk",day,at,trigger:"manual",rows:[{symbol,member:true,detail,
        decision:{kind:i===0?"ENTRY":"OBSERVE",reason:i===0?"RESEARCH_ENTRY":"VERIFIED_OBSERVE",summary:"当日复核夹具",taskId,snapshotId,availableAt:at-1,historyId:id}},
        {symbol:"09988",member:true,detail:null,decision:{kind:"BLOCKED",reason:"STALE_QUOTE"}}]});
    }
  } finally {tdb.close();ldb.close();}
}
async function main() {
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),"apac-shadow-browser-")), dir=type=>path.join(temp,type);
  let browser,server,context,origin,page,aiCalls=0,upstreamCalls=0;
  const traffic=[], errors=[];
  async function open(type) {
    server=await start({dataRoot:dir(type),dataMode:type,port:0,warmBridge:false,legacy:false,
      shadowEnabled:true,marketDataEnabled:true,shadowAutoTick:false,aiConfig:{enabled:false,apiKey:"",baseUrl:"",model:""},
      aiFetch:()=>{aiCalls++;throw Error("unexpected model traffic");},
      marketDataFetch:()=>{upstreamCalls++;throw Error("unexpected upstream price request");}});
    origin="http://127.0.0.1:"+server.server.address().port;
    context=await browser.newContext({viewport:{width:1280,height:900}});
    await context.route(()=>true,r=>new URL(r.request().url()).origin===origin?r.continue():r.abort());
    page=await context.newPage(); page.setDefaultTimeout(10000);
    page.on("pageerror",e=>errors.push(e.message));
    page.on("request",r=>{const u=new URL(r.url());if(u.pathname.startsWith("/api/")) traffic.push({method:r.method(),path:u.pathname,headers:r.headers()});});
  }
  const desk=()=>page.locator("#shadowContent"), btn=a=>desk().locator('[data-shadow="'+a+'"]');
  const ready=(selector,text)=>desk().locator(selector).filter({hasText:text}).first().waitFor();
  const writes=()=>traffic.filter(r=>r.method!=="GET");
  try {
    browser=await chromium.launch({headless:true,...(process.env.APAC_BROWSER_EXE?{executablePath:process.env.APAC_BROWSER_EXE}:{})});
    await open("demo"); await page.goto(origin+"/#shadow");
    await ready(".sh-empty","尚无影子盘日报");
    assert.ok(traffic.every(r=>r.method==="GET" && (r.path==="/api/health" || r.path.startsWith("/api/v5/shadow/"))));
    assert.equal(await page.locator("#nav [data-tab]").count(),12);
    assert.equal(await page.locator("#accountStrip").isVisible(),false);
    await btn("consent").click(); await ready(".sh-consent","不会产生模型费用");
    await btn("cancel").click(); assert.equal(writes().length,0);
    await btn("consent").click(); await btn("enable").click(); await ready(".sh-notice","已开启定时扫描");
    await btn("disable").click(); await ready(".sh-notice","已关闭定时扫描");
    await page.route(u=>u.pathname==="/api/v5/shadow/scan",r=>r.fulfill({status:409,json:{ok:false,error:{code:"SHADOW_BUSY",message:"已有扫描运行中。"}}}),{times:1});
    await btn("scan").click(); await ready("[role=alert]","未自动重试");
    const n=writes().length;
    await btn("refresh").click(); await ready(".sh-empty","尚无影子盘日报"); assert.equal(writes().length,n);
    await btn("scan").click(); await ready(".sh-empty","本期没有跟踪标的");
    await btn("scan").click(); await ready(".sh-notice","未重复记账");
    assert.equal(await desk().locator("[data-shadow-date] option").count(),1);
    assert.deepEqual(writes().map(r=>r.path.split("/").pop()),["schedule","schedule","scan","scan","scan"]);
    assert.ok(writes().every(r=>r.headers["x-csrf-token"] && r.headers["idempotency-key"]));
    // Seed just one demo watch membership, then follow its real hand-off.
    const session=await page.request.get(origin+"/api/decision/session",{headers:{referer:origin+"/"}});
    const token=(await session.json()).data.csrfToken;
    const add=await page.request.post(origin+"/api/workbench/watchlist",{data:{mode:"hk",symbol},headers:{
      origin,"X-CSRF-Token":token,"Idempotency-Key":"shadow-browser-watch"}});
    assert.equal(add.status(),201);
    await page.goto(origin+"/#watch"); await page.locator('#modeSwitch [data-mode="hk"]').click();
    await page.locator('#pageContent a[href*="symbol=00700"]').click();
    await ready(".sh-empty","尚无影子盘日报"); assert.ok(page.url().includes("mode=hk"));
    await btn("scan").click(); await ready(".sh-detail","尚无可比较结果"); assert.match(await desk().innerText(),/演示账本/);
    await context.close(); context=null; await server.stop(); server=null;
    await open("live"); seedHistory(dir("live")); traffic.length=0;
    await page.goto(origin+"/#shadow?mode=hk&symbol=00700");
    await ready(".sh-detail","相对基准差异");
    await desk().locator(".sh-fill summary").first().click(); await ready(".sh-fill","滑点成本");
    await desk().locator("[data-shadow-date]").selectOption(dates[0]); await ready(".sh-detail","尚无可比较结果");
    await ready(".sh-verdict","采纳买入"); await btn("research").click(); await ready(".sh-source",label);
    await btn("research-input").click(); await ready(".sh-source","冻结输入 ID");
    await btn("frozen").click(); await ready(".sh-source","当日冻结快照");
    await desk().locator(".sh-source summary").click(); await ready(".sh-raw pre","returnedProviderSymbol");
    await desk().locator('[data-shadow-symbol="09988"]').click(); await ready(".sh-verdict","未取得可信日线");
    await page.reload(); await ready(".sh-verdict","未取得可信日线");
    await page.setViewportSize({width:375,height:812}); await desk().locator('[data-shadow-symbol="00700"]').click();
    await btn("research-input").click(); await ready(".sh-source","冻结输入 ID"); await desk().locator(".sh-source summary").click();
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),"mobile viewport overflows");
    assert.ok(traffic.every(r=>r.method==="GET" && (r.path==="/api/health" || r.path.startsWith("/api/v5/shadow/") || r.path.startsWith("/api/v5/tasks/"))));
    assert.deepEqual([aiCalls,upstreamCalls,errors],[0,0,[]]);
    console.log(JSON.stringify({passed:true,browser:browser.version(),mobile:"375x812",history:[dates[0],dates.at(-1)],
      modes:["demo","live (isolated fixture)"],repeat:"same report",sources:["original AI task","AI frozen input","shadow frozen input"],
      schedule:"explicit enable, then disabled",aiCalls,upstreamCalls,pageErrors:errors.length}));
  } finally {
    await context?.close();await browser?.close();await server?.stop();
    if(path.dirname(temp)===os.tmpdir() && path.basename(temp).startsWith("apac-shadow-browser-")) fs.rmSync(temp,{recursive:true,force:true});
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});
