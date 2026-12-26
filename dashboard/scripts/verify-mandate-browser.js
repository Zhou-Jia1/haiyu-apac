"use strict";
// Opt-in offline UI acceptance. Supply a local Playwright install via NODE_PATH.
async function main() {
  const {chromium}=require("playwright");
  const assert=require("node:assert/strict"), fs=require("node:fs"), path=require("node:path");
  const publicDir=path.resolve(__dirname,"..","public");
  const browser=await chromium.launch({headless:true,...(process.env.APAC_BROWSER_EXE?{executablePath:process.env.APAC_BROWSER_EXE}:{})});
  const failures=[], traffic=[], writes=[];
  const runCase=async({width,policy})=>{
    // Every browser request is fulfilled locally. No server, DB, .env, gateway or upstream is opened.
    const context=await browser.newContext({viewport:{width,height:850},serviceWorkers:"block"});
    const page=await context.newPage(), origin="http://127.0.0.1:19048";
    const provider={configured:true,host:"fixture.invalid",model:"offline-browser",protocol:"openai"};
    const asOf="2026-11-16", day="2026-11-17", at=Date.parse(day+"T10:30:00Z");
    const routeBase="/api/v5/mandates";
    const round={day,at,asOf,status:"REJECTED",reason:"测试夹具：缺少反向论据",usage:null,cost:null,reportedModel:null,
      snapshot:{at,inputs:[{historyId:"frozen-fixture",endDate:asOf}],facts:[{source:"离线构造行情"}],portfolio:{cash:100000}},proposal:null};
    let items=[],holdRun=false,releaseRun;
    const writable=async (action,t,body)=>{
      if(action==="start"){
        assert.deepEqual(body,{allowPaid:policy==="paid",dailyLimit:policy==="paid"?1:0,totalLimit:policy==="paid"?3:0,scheduled:policy==="paid",provider:policy==="paid"?{host:provider.host,model:provider.model,protocol:provider.protocol}:null});
        t.state="RUNNING"; t.auth={...body,version:1};
      }else if(action==="run"){
        assert.deepEqual(body,{}); t.rounds=[{day,at,asOf,status:round.status,reason:round.reason}];t.book.latestDay=asOf;
      }else if(action==="pause"){
        assert.deepEqual(body,{});t.state="PAUSED";t.auth.allowPaid=false;
      }else if(action==="end"){
        assert.deepEqual(body,{});t.state="SETTLED";t.book.trigger={at,day,reasons:["MANUAL"],nav:null};
        t.book.settlement={at,nav:t.config.capital,netReturnPct:0,reason:"已无持仓"};
      }else throw Error("unexpected action: "+action);
      return {task:t};
    };
    const mime={".html":"text/html",".js":"application/javascript",".css":"text/css"};
    const staticPaths=["/css/decision.css","/css/workspaces.css","/js/decision/shell.js","/js/decision/reads.js",
      "/css/market-data-center.css","/css/instrument-desk.css","/css/shadow-desk.css","/css/mandate-desk.css",
      "/js/workbench.js","/js/research-result.js","/js/instrument-desk.js","/js/market-data-center.js","/js/shadow-desk.js","/js/mandate-desk.js"];
    await context.route("**/*",async r=>{
      const req=r.request(), u=new URL(req.url()), p=u.pathname, method=req.method();
      try {
        assert.equal(u.origin,origin,"off-origin request");
        if(p==="/" || p==="/vendor/echarts.min.js" || staticPaths.includes(p)) {
          const asset=p==="/"?path.join(publicDir,"workbench.html"):p==="/vendor/echarts.min.js"?require.resolve("echarts/dist/echarts.min.js"):path.join(publicDir,p.slice(1));
          return await r.fulfill({contentType:mime[path.extname(asset)],body:fs.readFileSync(asset)});
        }
        const headers=req.headers();
        traffic.push({method,p});
        if(method==="POST"){writes.push(p);assert.equal(headers["x-csrf-token"],"browser-fixture");assert.ok(headers["idempotency-key"]);}
        const body=method==="POST"?req.postDataJSON():null;
        let data;
        if(p==="/api/health" && method==="GET") data={dataMode:"live",features:["goal-mandate-v1"]};
        else if(p==="/api/decision/session" && method==="GET") data={csrfToken:"browser-fixture"};
        else if(p===routeBase && method==="GET") data={enabled:true,dataMode:"live",provider,tasks:items.map(({id,state,config})=>({id,state,config}))};
        else if(p===routeBase && method==="POST"){
          assert.deepEqual(body,{mode:"hk",symbols:["00700","09988"],endDate:"2027-01-31",capital:100000,targetPct:10,lossPct:5,singlePct:30,grossPct:90,turnoverPct:50,feeBps:5,slippageBps:5});
          const t={id:"fixture-mandate",state:"DRAFT",createdAt:at,config:{...body,currency:"HKD"},book:{cash:body.capital,availableCash:body.capital,reservedCash:0,complete:false,positions:{},orders:[],fills:[]},
            rounds:[],auth:null,used:{today:0,total:0}}; items.push(t); data={task:t};
        }else{
          assert.ok(p.startsWith(routeBase+"/"));const [id,action,rd]=p.slice(routeBase.length+1).split("/"), t=items.find(x=>x.id===id);
          assert.ok(t); if(method==="POST") {
            data=await writable(action,t,body);
            if(action==="run" && holdRun) {
              data=structuredClone(data); // Deliberately return a stale pre-exit view after the stop response.
              await new Promise(done=>{releaseRun=done;});
            }
          }
          else if(!action) data={task:t};
          else {assert.equal(action,"round");assert.equal(rd,day);data={round};}
        }
        await r.fulfill({json:{ok:true,data}});
      }catch(e){failures.push(e.message);await r.fulfill({status:500,json:{ok:false,error:{message:e.message}}});}
    });
    page.on("pageerror",e=>failures.push(e.message));
    const root=page.locator("#mandatesContent"), btn=k=>root.locator(`[data-mn="${k}"]`), inp=k=>root.locator(`[name="${k}"]`);
    const visible=txt=>root.getByText(txt,{exact:false}).first().waitFor();
    page.setDefaultTimeout(7000);
    const writesBefore=writes.length;
    try {
      await page.goto(origin+"/#mandates?mode=hk"); await visible("尚无目标模拟账户");
      assert.equal(await page.locator("#nav [data-tab]").count(),12);
      assert.equal(await page.locator("#accountStrip").isVisible(),false);
      await btn("refresh").click();await visible("尚无目标模拟账户");
      await btn("new").click(); await inp("symbols").fill("00700，09988"); await inp("endDate").fill("2027-01-31");
      assert.equal(writes.length,writesBefore);
      await root.getByRole("button",{name:"保存草稿"}).click();await visible("草稿已保存");
      await btn("authorize").click();await visible("启用前核对");
      assert.equal(await root.locator('[name="policy"]:checked').count(),0);
      assert.equal(await inp("scheduled").isChecked(),false);
      await root.getByRole("button",{name:"确认权限并启用"}).click();
      assert.equal(writes.length,writesBefore+1);
      await root.locator(`[name="policy"][value="${policy}"]`).check();
      if(policy==="paid"){await inp("totalLimit").fill("3");await inp("scheduled").check();}
      await root.getByRole("button",{name:"确认权限并启用"}).click();await visible("已按本次选择启用");
      await btn("run").click();await visible("已读取本轮结果");
      await root.locator(`[data-mn-round="${day}"]`).click();await visible("当轮证据");
      await root.getByText("冻结输入、行情来源与接收时间",{exact:true}).click(); await visible("frozen-fixture");
      assert.match(await root.locator(".mn-audit").innerText(),/已报告费用\s+未知/);
      assert.doesNotMatch(page.url(),/fixture-mandate|[?&]id=/);
      await page.reload();await visible("当轮证据");
      assert.match(await root.innerText(),/等待共同估值日/);
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),"horizontal overflow");
      await page.locator('#modeSwitch [data-mode="fusion"]').click();await visible("请选择一个市场");
      assert.equal(await root.locator("[data-mn=run]").count(),0);
      await page.locator('#modeSwitch [data-mode="cn"]').click();await visible("尚无目标模拟账户");
      await page.locator('#modeSwitch [data-mode="hk"]').click();await btn("pause").waitFor();
      await btn("pause").click();await visible("后续模型权限已撤销");
      await btn("end-review").click();await btn("cancel").click();
      assert.equal(writes.length,writesBefore+4);
      holdRun=true;
      await btn("run").click();await visible("正在运行本轮");
      await btn("end-review").click();await btn("end").click();await root.locator(".mn-slip .mn-tag").filter({hasText:"已结算"}).waitFor();
      const runFinished=page.waitForResponse(r=>r.url().endsWith("/run"));releaseRun();await runFinished;
      assert.match(await root.innerText(),/人工结束/);
      assert.equal(await btn("end-review").count(),0);
      await btn("copy").click(); assert.equal(await inp("symbols").inputValue(),"00700,09988");
      await btn("cancel").click();
      assert.deepEqual(writes.slice(writesBefore).map(p=>p.split("/").at(-1)),["mandates","start","run","pause","run","end"]);
      assert.deepEqual(failures,[]);
    }finally {await context.close();}
  };
  try {
    await runCase({width:1366,policy:"paid"});
    await runCase({width:375,policy:"hard"});
    const http=await realHttpSmoke(browser);
    console.log(JSON.stringify({passed:true,browser:browser.version(),viewports:[1366,375],scenarios:["explicit paid consent","hard cap blocks model access","freeze/reload","cross-market isolation","pause/end during run"],stubbedWrites:writes.length,http,unexpectedRequestsOrErrors:failures}));
  }finally{await browser.close();}
}
async function realHttpSmoke(browser) {
  const {fork}=require("node:child_process");
  const assert=require("node:assert/strict"), fs=require("node:fs"), os=require("node:os"), path=require("node:path");
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"apac-mandate-browser-"));
  // System paths only: do not pass user tokens, deployment switches or provider settings to the fixture.
  const env={};
  for(const k of ["SystemRoot","WINDIR","TEMP","TMP","PATH","ComSpec","SystemDrive"]) if(process.env[k])env[k]=process.env[k];
  const child=fork(__filename,["--http-fixture",dir],{env,windowsHide:true,silent:true,execArgv:[]});
  let startup, stopped;
  const exited=new Promise(resolve=>child.on("exit",(code,signal)=>resolve({code,signal})));
  const ready=new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error("isolated HTTP fixture did not start")),12000);
    child.on("error",e=>{clearTimeout(timer);reject(e);});
    child.on("message",m=>{if(m.origin){clearTimeout(timer);startup=true;resolve(m.origin);} if(m.stopped)stopped=m;});
    child.on("exit",code=>{clearTimeout(timer);if(!startup)reject(Error("isolated HTTP fixture exited: "+code));});
  });
  let context;
  const errors=[], writes=[];
  try{
    const origin=await ready;
    context=await browser.newContext({viewport:{width:1280,height:880},serviceWorkers:"block"});
    await context.route("**/*",r=>{
      if(new URL(r.request().url()).origin===origin)return r.continue();
      errors.push("off-origin browser request");return r.abort();
    });
    const page=await context.newPage();
    page.setDefaultTimeout(10000);
    page.on("pageerror",e=>errors.push(e.message));
    page.on("request",req=>{
      const p=new URL(req.url()).pathname;
      if(p.startsWith("/api/") && !p.startsWith("/api/v5/mandates") && p!=="/api/decision/session" &&
        !(p==="/api/health" && req.method()==="GET"))errors.push("unexpected local API: "+p);
      if(req.method()==="POST")writes.push({p,guarded:!!req.headers()["x-csrf-token"] && !!req.headers()["idempotency-key"]});
    });
    await page.goto(origin+"/#mandates?mode=hk");
    const root=page.locator("#mandatesContent"), btn=k=>root.locator(`[data-mn="${k}"]`), field=k=>root.locator(`[name="${k}"]`);
    await root.getByText("尚无目标模拟账户",{exact:true}).waitFor();
    await btn("new").click();await field("symbols").fill("00700 09988");await field("endDate").fill("2027-01-31");
    await root.getByRole("button",{name:"保存草稿"}).click();await btn("authorize").click();
    assert.equal(await root.locator('[name="policy"][value="paid"]').isDisabled(),true);
    await root.locator('[name="policy"][value="off"]').check();
    await root.getByRole("button",{name:"确认权限并启用"}).click();
    await root.locator(".mn-slip .mn-tag").filter({hasText:"运行中"}).waitFor();
    const cash=root.locator(".mn-facts div").filter({has:page.locator("dt",{hasText:"可用现金"})});
    assert.match(await cash.innerText(),/100,000 HKD/);
    await root.getByText("0 / 0",{exact:true}).first().waitFor(); // This task did not authorize a request.
    await btn("run").click();await root.getByText("已读取本轮结果。",{exact:true}).waitFor();
    await root.locator("[data-mn-round]").first().click();await root.locator(".mn-audit").waitFor();
    assert.ok((await root.locator(".mn-audit").innerText()).includes("未授权模型"));
    await btn("end-review").click();await btn("end").click();await root.locator(".mn-slip .mn-tag").filter({hasText:"已结算"}).waitFor();
    await page.reload();await root.locator(".mn-slip .mn-tag").filter({hasText:"已结算"}).waitFor();
    assert.deepEqual(writes.map(w=>w.p.split("/").at(-1)),["mandates","start","run","end"]);
    assert.ok(writes.every(w=>w.guarded));assert.deepEqual(errors,[]);
  }finally{
    await context?.close();
    if(child.connected)child.send("stop");
    const deadline=setTimeout(()=>child.kill(),10000);
    await exited;clearTimeout(deadline);
    if(path.dirname(dir)===fs.realpathSync(os.tmpdir()) || path.dirname(dir)===path.resolve(os.tmpdir())) {
      if(path.basename(dir).startsWith("apac-mandate-browser-"))fs.rmSync(dir,{recursive:true,force:true});
    }
  }
  assert.deepEqual(stopped,{stopped:true,upstream:0});
  return {mode:"demo",transport:"real loopback HTTP, guarded writes",upstreamRequests:0,isolatedTempDb:true};
}
async function fixtureServer() {
  const {start}=require("../server");
  let upstream=0;
  const deny=async ()=>{upstream++;throw Error("offline smoke blocks all upstream transports");};
  globalThis.fetch=deny;
  const sys=await start({port:0,dataRoot:process.argv[3],dataMode:"demo",warmBridge:false,legacy:false,
    marketDataEnabled:true,mandateEnabled:true,mandateAutoTick:false,shadowEnabled:false,shadowAutoTick:false,
    mandateNow:()=>Date.parse("2026-11-18T10:31:00Z"),marketDataNow:()=>Date.parse("2026-11-18T10:31:00Z"),
    aiConfig:{enabled:false,apiKey:"",baseUrl:"",model:""},aiFetch:deny,mandateFetch:deny,marketDataFetch:deny});
  let closing=false;
  async function stop(){
    if(closing)return;closing=true;
    await sys.stop();
    if(process.connected)process.send({stopped:true,upstream},()=>process.disconnect());
  }
  process.on("message",m=>{if(m==="stop")void stop();});
  process.on("disconnect",()=>void stop());
  process.send({origin:"http://127.0.0.1:"+sys.server.address().port});
}
(process.argv[2]==="--http-fixture"?fixtureServer():main()).catch(e=>{console.error(e);process.exitCode=1;});
