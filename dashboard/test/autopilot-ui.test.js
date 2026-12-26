"use strict";
const test=require("node:test"), assert=require("node:assert/strict"), fs=require("node:fs"), path=require("node:path");
const {createDesk,localApi,command,journal,ledger,limits}=require("../public/js/autopilot");
const base="/api/v5/autopilot", publicDir=path.resolve(__dirname,"../public"), origin="http://127.0.0.1:19682";
const source={configured:true,host:"fixture.invalid",model:"synthetic",protocol:"test"};
const policy={mode:"hk",capital:100000,maxDays:30,lossPct:5,singlePct:25,grossPct:90,turnoverPct:50,feeBps:5,slippageBps:5,currency:"HKD"};
const off={scheduled:false,allowMarket:false,allowPaid:false,dailyLimit:0,totalLimit:0,provider:null};
const marketOnly=(expectedVersion,expectedGoalId)=>({...off,scheduled:true,allowMarket:true,expectedVersion,expectedGoalId});
const on={scheduled:true,allowMarket:true,allowPaid:true,dailyLimit:1,totalLimit:3,provider:{host:source.host,model:source.model,protocol:source.protocol}};
const unlimited={mode:"unlimited",dailyLimit:null,totalLimit:null};
const paid={...on,quotaMode:"unlimited",dailyLimit:null,totalLimit:null};
const idle=()=>({id:"fixture-account",cash:100000,policy,auth:off,used:{today:0,total:0},state:"IDLE",goal:null,goals:[],rounds:[]});
const status=()=>({enabled:true,dataMode:"live",provider:source,markets:[{mode:"hk",supported:true,currency:"HKD",catalogVersion:"fixture-v1"},{mode:"jp",supported:false,currency:"JPY",reason:"CATALOG_UNAVAILABLE"}],accounts:[]});
const at=Date.parse("2026-11-20T11:32:00Z"), date="2026-11-19";
function active(a=idle()) {
  return {...a,auth:on,state:"RUNNING",goal:{id:"g2",createdAt:at,config:{...policy,targetPct:8,endDate:"2026-12-20"},frozenAuth:on,baselineSymbols:["symbolA","symbolB"],
    book:{cash:93100,complete:true,valuationDay:date,nav:102300,netReturnPct:2.3,availableCash:93100,reservedCash:0,benchmark:{complete:true,valuationDay:date,netReturnPct:1},
      positions:{symbolA:{qty:12,close:43.5,weightPct:12.3,marketValue:522}},orders:[{symbol:"symbolB",side:"BUY",kind:"STRATEGY",qty:45,status:"PENDING",decisionAt:at}],
      fills:[{symbol:"symbolA",qty:12,price:43.5,fee:2,slippage:3,side:"BUY",date,recordedAt:at}]}},
    rounds:[{goalId:"g2",day:"2026-11-20",asOf:date,at,decisionAt:at+800,status:"APPLIED",report:{
      catalogCount:12,checkedCount:10,rejectedCount:2,uncheckedCount:2,eligibleCount:8,asOf:date,selected:["symbolA","symbolB"],
      ranking:[{symbol:"symbolA",rank:1,return20dPct:6.4}],rejected:[{symbol:"停牌样本",reason:"ZERO_VOLUME"}],unchecked:[{symbol:"待扫样本",reason:"RATE_LIMITED"}]},
      proposal:{summary:"组合倾向防守 <unsafe>",counterargument:"增长可能逆转",targets:[{symbol:"symbolA",weightPct:12,reason:"选股理由"}]},
      receipt:{model:"sandbox",cost:null}},
      {day:"2026-11-16",goalId:"g1",at:at-86400000,status:"UNKNOWN",reason:"AI_TIMEOUT"}]};
}
test("read-only entry, guarded writes and isolated navigation",async()=>{
  const nav=fs.readFileSync(path.join(publicDir,"workbench.html"),"utf8"), page=fs.readFileSync(path.join(publicDir,"autopilot.html"),"utf8");
  assert.match(nav,/<a [^>]*href="\/autopilot.html"/);assert.doesNotMatch(page,/workbench\.js|https?:\/\//);
  const a=idle(),s=status();s.accounts=[a];const requests=[];
  const api=localApi(async(url,opts)=>{
    requests.push({url,opts});assert.equal(opts.credentials,"same-origin");
    const data=url===base?s:url.endsWith("/session")?{csrfToken:"fixture-csrf"}:{account:a};
    return {ok:true,json:async()=>({ok:true,data})};
  });
  const root={addEventListener(){},setAttribute(){},querySelector(){return null;}}, notice={setAttribute(){}};
  await createDesk({root,api,notice}).load();assert.deepEqual(requests.map(r=>[r.url,r.opts.method]),[[base,"GET"],[`${base}/accounts/${a.id}`,"GET"]]);
  assert.match(root.innerHTML,/开始前还需处理/);assert.match(root.innerHTML,/未授权定时读取行情/);
  await api(`${base}/accounts/${a.id}/start`,{method:"POST",data:{targetPct:8}});
  const r=requests.at(-1);assert.match(r.opts.headers["Idempotency-Key"],/^autopilot-/);assert.equal(r.opts.headers["X-CSRF-Token"],"fixture-csrf");
  assert.deepEqual(JSON.parse(r.opts.body),{targetPct:8}); assert.equal(requests.at(-2).url,"/api/decision/session");
});
test("daily journal separates incomplete coverage, evidence, actions, old goals and demo rules",()=>{
  const a=active();
  let html=journal(a,-1);
  for(const t of ["目录 12 只，已检查 10 只，合格 8 只","检查后排除 2 只；另有 2 只未检查","行情源限流","最新交易日成交量为零","symbolA、symbolB","反向论据","选股理由","模型费用","实际决定时间","&lt;unsafe&gt;"]) assert.ok(html.includes(t),t);
  assert.doesNotMatch(html,/<unsafe>/);assert.match(journal(a,1),/模型超时，结果未知，不会重发/);
  a.rounds[0].proposal.generationStatus="demo-local-rule";assert.match(journal(a,-1),/本地演示规则判断（非 AI）/);
  a.rounds[0].proposal.targets=[];assert.match(journal(a,-1),/没有要求调整任何标的/);
  a.goal.id="next-goal";assert.doesNotMatch(journal(a,-1),/选股理由|&lt;unsafe&gt;/);
});
test("missing marks stay unknown, progress uses percentage points, and a trigger is not settlement",()=>{
  const a=active();let html=ledger(a);
  assert.match(html,/5.7 个百分点/);assert.match(html,/7.3 个百分点/);assert.match(html,/领先 1.3 个百分点/);
  assert.match(html,/symbolA、symbolB/);
  a.goal.book.benchmark.valuationDay=null;assert.match(ledger(a),/暂不可比/);
  a.state="EXIT_PENDING";a.goal.book.trigger={at,reasons:["TARGET"],netReturnPct:8.01};
  html=ledger(a);assert.match(html,/触发时收益<\/dt><dd>8.01%/);assert.match(html,/尚未结算，等待平仓/);
  a.goal.book.settlement={at,nav:105000,netReturnPct:5,differencePct:-3.01,reason:"OPEN_GAP_AND_EXECUTION_COSTS"};
  html=ledger(a);assert.match(html,/最终净收益<\/dt><dd>5%/);assert.match(html,/-3.01 个百分点/);
  a.goal.book.trigger.netReturnPct=null;assert.match(ledger(a),/当时缺少可信估值/);
});
test("account authority is explicit and frozen caps cannot be silently widened for an active goal",()=>{
  const a=active(),s=status();s.accounts=[a];
  assert.deepEqual(limits(s,a),[]);a.auth={...on,totalLimit:100};a.used.total=3;
  assert.match(limits(s,a).join(""),/额度用尽/);assert.match(command(s,a,""),/账户累计 3 \/ 3/);
  a.auth={...on,provider:{...on.provider,model:"another"}};assert.match(limits(s,a).join(""),/模型不一致/);
  assert.match(command(s,a,""),/结束并平仓/);assert.doesNotMatch(command(s,a,""),/name="targetPct"|name="symbols"/);
  assert.deepEqual(limits({...s,dataMode:"demo",provider:null},{...idle(),auth:{...off,allowMarket:true,scheduled:true}}),[]);
});
test("current grant overrides frozen counts only with explicit policy, keeps history and permits resume",()=>{
  const a={...active(),auth:{...paid,version:4},state:"PAUSED",callPolicy:unlimited,used:{today:1,total:103}};
  const s={...status(),accounts:[a],fusionPolicy:{backgroundScheduling:false}};
  assert.deepEqual(limits(s,a),[]);
  const html=command(s,a,"");
  assert.equal(html.split("不设次数上限 · 今日已用 1 次 · 累计已用 103 次").length-1,2);
  assert.match(html,/服务调度<\/dt><dd>已关闭/);
  assert.doesNotMatch(html,/今日剩余|累计剩余|额度用尽|∞|data-action="resume" disabled/);
  assert.match(command(s,a,""),/data-action="resume"/);
  const invalid={...a,callPolicy:{...unlimited,mode:"invalid"}};
  for(const b of [invalid,{...a,callPolicy:undefined},{...a,auth:{...paid,quotaMode:undefined}},{...a,auth:off}]){
    assert.ok(limits(s,b).length);
    assert.match(command(s,b,""),/data-action="resume" disabled/);
    assert.doesNotMatch(command(s,b,""),/不设次数上限|额度用尽/);
  }
  assert.match(limits({...s,provider:{...source,host:"wrong.test"}},a).join(""),/不一致/);
  assert.doesNotMatch(command({...s,provider:{...source,host:"wrong.test"}},a,""),/不设次数上限/);
  a.rounds[0].reason="CALL_BUDGET_EXHAUSTED";
  assert.match(journal(a,0),/额度已用尽|额度用尽/);
});
test("broken account bindings are not selected and do not block a healthy account",async()=>{
  const broken={...idle(),id:"broken",state:"INVALID",auth:null},a=idle(),s={...status(),accounts:[broken]},reads=[];
  const root={addEventListener(){},setAttribute(){},querySelector(){return null;}},notice={setAttribute(){}};
  const desk=createDesk({root,notice,api:async path=>{reads.push(path);return path===base?s:{account:a};}});
  await desk.load();
  assert.deepEqual(reads,[base]);
  assert.match(root.innerHTML,/关联.*异常|无法核对/);
  assert.doesNotMatch(root.innerHTML,/data-action="auth"|data-form="start"/);
  s.accounts=[broken,a];
  await desk.load();
  assert.deepEqual(reads,[base,base,base+"/accounts/"+a.id]);
  assert.match(root.innerHTML,/data-action="auth"/);
  assert.doesNotMatch(root.innerHTML,/<option value="broken"\s*>/);
});
test("desk: current goal distinguishes permission, scheduler, quota and a verified mark",()=>{
  const a=active(),s={...status(),accounts:[a],fusionPolicy:{backgroundScheduling:true,scheduledDesks:["profit"]}};
  const current=command(s,a,"");
  assert.match(current,/本轮目标[\s\S]*8%/);
  assert.match(current,/下一步/);
  assert.match(current,/定时授权<\/dt><dd>已授权/);
  assert.match(current,/服务调度<\/dt><dd>已关闭/);
  assert.match(current,/今日剩余<\/dt><dd>1 次/);
  assert.match(current,/累计剩余<\/dt><dd>3 次/);
  assert.match(command({...s,fusionPolicy:{readOnly:true,backgroundScheduling:false}},a,""),/服务调度<\/dt><dd>已关闭/);
  assert.match(current,/距目标还差[\s\S]*5,700 HKD/);
  a.goal.book.valuationDay=null;
  assert.doesNotMatch(ledger(a),/102,300|2\.3%|领先/);
  assert.match(command(s,a,""),/当前净值<\/dt><dd>待核验/);
  a.goal.book.valuationDay=date;
  a.goal.book.nav=110000;
  assert.match(command(s,a,""),/已超出目标[\s\S]*2,000 HKD/);
  assert.match(command({...s,fusionPolicy:undefined},a,""),/服务调度<\/dt><dd>待核验/);
  assert.doesNotMatch(command({...s,fusionPolicy:{readOnly:true}},a,""),/data-action="(?:auth|new|pause|end-review)"/);
});
test("desk: active goal wins on entry, child exits count once and older responses never replace a selection",async()=>{
  const a=active(),b={...idle(),id:"another"},s={...status(),accounts:[b,a]};
  const o={id:"root",symbol:"00700",decisionDay:a.rounds[0].day,side:"SELL",kind:"EXIT",qty:10,filledQty:4,status:"FILLED"};
  a.goal.book.orders=[o,{...o,id:"next",parentOrderId:o.id,qty:6,filledQty:0,status:"PENDING"}];
  a.goal.book.fills=[{orderId:o.id,symbol:"00700",qty:4,side:"SELL",date}];
  const root={addEventListener(){},setAttribute(){},querySelector(){return null;}},notice={setAttribute(){}};
  let delay=false,release;
  const api=async url=>{
    if(url===base)return s;
    if(url.endsWith("/"+b.id))return {account:b};
    if(delay)await new Promise(resolve=>{release=resolve;});
    return {account:a};
  };
  const desk=createDesk({root,notice,api});
  await desk.load();
  assert.match(root.innerHTML,/10 \/ 4/);
  assert.match(root.innerHTML,/部分成交 · 待成交 6/);
  assert.match(journal(a,-1),/部分成交 · 待成交 6/);
  delay=true;
  const older=desk.load(a.id,false);
  await desk.load(b.id,false);
  release();await older;
  assert.doesNotMatch(root.innerHTML,/部分成交|symbolA/);
  assert.match(root.innerHTML,/尚未启动目标/);
});
test("isolated browser: default-deny consent, account + target, read-only inspection and exit",{
  skip:process.env.APAC_AUTOPILOT_BROWSER!=="1"?"set APAC_AUTOPILOT_BROWSER=1 with local playwright-core to run":false
},async()=>{
  const {chromium}=require("playwright-core");
  const browser=await chromium.launch({headless:true,...(process.env.APAC_BROWSER_EXE?{executablePath:process.env.APAC_BROWSER_EXE}:{})});
  try {
    for (const width of [1280,375,320]) {
      const s=status(), writes=[], errors=[], calls=[];let a=null;
      const context=await browser.newContext({viewport:{width,height:850},serviceWorkers:"block"});
      try {
        await context.route("**/*",async r=>{
          const req=r.request(),u=new URL(req.url()),p=u.pathname;
          try {
            assert.equal(u.origin,origin);
            if (["/autopilot.html","/css/workbench.css","/css/autopilot.css","/css/desks.css","/css/decision.css",
              "/js/decision/shell.js","/js/decision/account.js","/js/decision/record.js","/js/autopilot.js"].includes(p)) {
              const ext=path.extname(p),ct={".html":"text/html",".css":"text/css",".js":"application/javascript"}[ext];
              return await r.fulfill({contentType:ct,body:fs.readFileSync(path.join(publicDir,p.slice(1)))});
            }
            calls.push(p);
            let data;
            if (req.method()==="GET") {
              if (p==="/api/health") data={features:["autonomous-paper-v1","goal-mandate-v1"]};
              else if (p===base) data={...s,accounts:a?[a]:[]};
              else if (p==="/api/decision/session") data={csrfToken:"local-test"};
              else {assert.equal(p,`${base}/accounts/${a.id}`);data={account:a};}
            } else {
              assert.equal(req.method(),"POST");assert.equal(req.headers()["x-csrf-token"],"local-test");assert.ok(req.headers()["idempotency-key"]);
              const b=req.postDataJSON();writes.push([p,b]);
              if (p===base+"/accounts") {
                const {currency,...expected}=policy;assert.deepEqual(b,expected);
                a={...idle(),auth:{...off,version:0},callPolicy:{mode:"off",dailyLimit:0,totalLimit:0}};
              } else {
                const action=p.split("/").at(-1);
                assert.equal(p,`${base}/accounts/${a.id}/${action}`);
                if (action==="authorize") {
                  const {expectedVersion,expectedGoalId,...auth}=b;
                  if (expectedVersion!==undefined && (expectedVersion!==a.auth.version ||
                      expectedGoalId!==(["RUNNING","PAUSED"].includes(a.state)?a.goal.id:null)))
                    return await r.fulfill({status:409,json:{ok:false,error:{code:"AUTH_CHANGED",message:"授权已变更"}}});
                  if (auth.quotaMode==="preserve") {
                    if (!a.auth.allowPaid)
                      return await r.fulfill({status:409,json:{ok:false,error:{code:"AUTH_CHANGED",message:"授权已变更"}}});
                    a.auth={...a.auth,scheduled:b.scheduled,allowMarket:b.allowMarket,version:a.auth.version+1};
                  } else {
                    a.auth={...auth,version:a.auth.version+1};
                    if (auth.quotaMode==="unlimited") a.auth.unlimitedGoalId=expectedGoalId;
                    a.callPolicy={mode:auth.quotaMode||(b.allowPaid?"limited":"off"),dailyLimit:b.dailyLimit,totalLimit:b.totalLimit};
                  }
                  if (a.state==="RUNNING" && !b.allowPaid) a.state="PAUSED";
                }
                if (action==="start") {
                  assert.deepEqual(b,{targetPct:8});
                  const {auth}=a;
                  a={...active(a),auth};a.goal.frozenAuth=auth;
                }
                if (action==="pause") a.state="PAUSED";
                if (action==="resume") a.state="RUNNING";
                if (["pause","resume","end"].includes(action)) a.auth={...a.auth,version:a.auth.version+1};
                if (action==="end") {a.state="EXIT_PENDING";a.goal.book.trigger={at,reasons:["MANUAL"],netReturnPct:2.3};}
              }
              data={account:a};
            }
            await r.fulfill({json:{ok:true,data}});
          }catch(e){errors.push(e.message);await r.fulfill({status:500,json:{ok:false,error:{message:"fixture refused request"}}});}
        });
        const page=await context.newPage();page.setDefaultTimeout(6000);page.on("pageerror",e=>errors.push(e.message));
        const btn=n=>page.getByRole("button",{name:n,exact:true}), input=n=>page.locator(`[name="${n}"]`);
        const waitText=t=>page.getByText(t,{exact:false}).first().waitFor();
        await page.goto(origin+"/autopilot.html");await btn("首次设置账户").click();
        await btn("保存模拟账户").click();await input("scheduled").waitFor();
        assert.deepEqual(a.auth,{...off,version:0});for(const n of ["scheduled","allowMarket","allowPaid"])assert.equal(await input(n).isChecked(),false);
        assert.equal(await btn("开始托管").isDisabled(),true);
        const form=page.locator('[data-form="authorize"]');
        await form.evaluate(current=>{
          const stale=current.cloneNode(true);
          stale.elements.allowPaid.checked=true;
          current.before(stale);
          stale.requestSubmit();
          stale.remove();
        });
        assert.match(await page.locator("#notice").innerText(),/表单已失效/);
        assert.equal(writes.length,1);
        assert.equal(await input("allowPaid").locator("..").innerText(),"允许调用指定模型，不设次数上限（可能计费）");
        assert.match(await form.innerText(),/可能计费/);
        assert.match(await form.innerText(),/18:30/);
        assert.match(await form.innerText(),/同一交易日.*日线/);
        assert.match(await form.innerText(),/未知.*不.*重发/);
        assert.equal(await form.locator('[name="totalLimit"],[name="dailyLimit"],[name=upgradeUnlimited]').count(),0);
        await input("allowPaid").check();await btn("取消更改").click();await btn("管理授权").click();
        assert.equal(writes.length,1);assert.equal(await input("allowPaid").isChecked(),false);
        await input("scheduled").check();await input("allowMarket").check();await input("allowPaid").check();
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),"consent overflow");
        await btn("保存授权").click();await waitText("已保存账户授权");
        assert.deepEqual(writes.at(-1)[1],{...paid,expectedVersion:0,expectedGoalId:null});
        assert.match(await page.locator(".desk-conditions").innerText(),/不设次数上限 · 今日已用 0 次 · 累计已用 0 次/);
        await input("targetPct").fill("8");await btn("开始托管").click();await btn("暂停新增风险").waitFor();
        assert.equal(await input("symbols").count(),0);assert.deepEqual(writes.map(x=>x[0].split("/").at(-1)),["accounts","authorize","start"]);
        await page.reload();await waitText("组合倾向防守 <unsafe>");assert.equal(writes.length,3);
        await page.locator('.desk-nav a[href="/workbench.html#mandates"]').waitFor();
        assert.equal(await page.locator('.desk-nav a[href="/workbench.html#shadow"]').isVisible(),false);
        assert.equal(await page.locator('.desk-nav a[href="/profit.html"]').isVisible(),false);
        assert.equal(await page.locator("unsafe").count(),0);
        if (width===1280) {
          for (const theme of ["dark","light"]) {
            for (const size of [320,375,768,1024,1280,1440]) {
              await page.setViewportSize({width:size,height:850});
              assert.equal(await page.locator("html").getAttribute("data-theme"),theme);
              assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),"account overflow "+size+" "+theme);
            }
            await page.locator("[data-hy-theme]").click();
          }
          await page.setViewportSize({width,height:850});
        }
        if (process.env.APAC_AUTOPILOT_SCREENSHOTS==="1") {
          const out=fs.mkdtempSync(path.join(require("node:os").tmpdir(),"autopilot-preview-"));
          const file=path.join(out,`desk-${width}.png`);
          await page.screenshot({path:file,fullPage:true});
          console.log(file);
        }
        await page.keyboard.press("Control+k");
        await page.locator("#hy-input").fill("symbolA");
        await page.locator("#hy-hits").getByText("本轮决策",{exact:true}).click();
        await page.locator("#hy-drawer").waitFor({state:"hidden"});
        assert.equal(page.url(),origin+"/autopilot.html");
        assert.equal(await page.locator("[data-round]").inputValue(),"0");
        assert.doesNotMatch(await page.evaluate(()=>JSON.stringify([localStorage,sessionStorage])),/symbolA|fixture-account/);
        assert.equal(writes.length,3);
        await page.getByText("查看排名、排除与未检查原因",{exact:true}).click();await waitText("停牌样本");await waitText("待扫样本");
        await waitText("领先 1.3 个百分点");await page.locator("[data-round]").selectOption("1");await waitText("模型超时，结果未知，不会重发");
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),"viewport overflow");
        await btn("暂停新增风险").click();await btn("恢复托管").click();await btn("管理授权").click();
        await input("allowPaid").uncheck();await btn("保存授权").click();await btn("恢复托管").waitFor();
        assert.equal(await btn("恢复托管").isDisabled(),true);assert.deepEqual(writes.at(-1)[1],marketOnly(3,"g2"));
        assert.doesNotMatch(await page.locator(".desk-conditions").innerText(),/不设次数上限/);
        await btn("结束并平仓").click();await btn("暂不结束").click();assert.equal(a.state,"PAUSED");
        await btn("结束并平仓").click();await btn("确认结束并平仓").click();await waitText("尚未结算，等待平仓");
        const exiting=a;
        await page.route("**/api/health",r=>r.fulfill({status:503,json:{ok:false}}));
        await page.reload();
        await waitText("尚未结算，等待平仓");
        assert.equal(await page.locator(".desk-nav [data-feature]:visible").count(),0);
        assert.deepEqual(writes.map(x=>x[0].split("/").at(-1)),["accounts","authorize","start","pause","resume","authorize","end"]);
        a={...active(),state:"PAUSED",auth:{...on,version:7},used:{today:1,total:3},callPolicy:{mode:"limited",dailyLimit:1,totalLimit:3}};
        await page.reload();await btn("管理授权").click();
        assert.equal(await btn("恢复托管").isDisabled(),true);
        assert.equal(await input("allowPaid").isChecked(),true);
        assert.equal(await input("upgradeUnlimited").isChecked(),false);
        assert.equal(await input("upgradeUnlimited").locator("..").innerText(),"同意升级为不设次数上限（可能计费）");
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),"legacy consent overflow");
        await input("upgradeUnlimited").check();await input("allowPaid").uncheck();
        assert.equal(await input("upgradeUnlimited").isDisabled(),true);
        await input("allowPaid").check();assert.equal(await input("upgradeUnlimited").isChecked(),false);
        await btn("保存授权").click();await form.waitFor({state:"hidden"});
        const preserve={scheduled:true,allowMarket:true,allowPaid:true,provider:on.provider,quotaMode:"preserve",expectedVersion:7,expectedGoalId:"g2"};
        assert.deepEqual(writes.at(-1)[1],preserve);
        assert.equal(await btn("恢复托管").isDisabled(),true);
        await btn("管理授权").click();await input("upgradeUnlimited").check();
        await btn("取消更改").click();await btn("管理授权").click();
        assert.equal(writes.length,8);assert.equal(await input("upgradeUnlimited").isChecked(),false);
        await input("upgradeUnlimited").check();
        const originalForm=await form.elementHandle();
        await page.locator("[data-round]").selectOption("1");await waitText("模型超时，结果未知，不会重发");
        assert.equal(await input("upgradeUnlimited").isChecked(),true);
        await page.keyboard.press("Control+k");await page.locator("#hy-input").fill("symbolA");
        await page.locator("#hy-hits").getByText("本轮决策",{exact:true}).click();
        assert.equal(await page.locator("[data-round]").inputValue(),"0");
        assert.equal(await originalForm.evaluate(node=>node.isConnected),true);
        assert.equal(await input("upgradeUnlimited").isChecked(),true);
        assert.equal(writes.length,8);
        await btn("保存授权").click();await form.waitFor({state:"hidden"});
        assert.deepEqual(writes.at(-1)[1],{...paid,expectedVersion:8,expectedGoalId:"g2"});
        assert.equal(await btn("恢复托管").isDisabled(),false);
        assert.match(await page.locator(".desk-conditions").innerText(),/不设次数上限 · 今日已用 1 次 · 累计已用 3 次/);
        s.fusionPolicy={readOnly:true,backgroundScheduling:false};
        await page.reload();await waitText("只读查看本机记录");
        assert.equal(await page.locator('[data-action="auth"],[data-action="resume"],form').count(),0);
        assert.equal(writes.length,9);
        s.fusionPolicy={readOnly:false,backgroundScheduling:false};s.provider={...source,model:"changed"};
        await page.reload();await btn("管理授权").click();
        assert.match(await form.innerText(),/不符/);
        assert.doesNotMatch(await page.locator(".desk-conditions").innerText(),/不设次数上限/);
        await btn("保存授权").click();
        assert.match(await page.locator("#notice").innerText(),/无法核对/);
        assert.equal(writes.length,9);
        await input("allowPaid").uncheck();await btn("保存授权").click();await form.waitFor({state:"hidden"});
        assert.deepEqual(writes.at(-1)[1],marketOnly(9,"g2"));
        // A second session revokes a legacy grant after this form is open.
        s.provider=source;
        a={...idle(),auth:{...on,version:12},callPolicy:{mode:"limited",dailyLimit:1,totalLimit:3}};
        await page.reload();await btn("管理授权").click();await input("allowMarket").uncheck();
        a.auth={...off,version:13};a.callPolicy={mode:"off",dailyLimit:0,totalLimit:0};
        await btn("保存授权").click();await page.locator("#notice[role=alert]").waitFor();
        assert.match(await page.locator("#notice").innerText(),/拒绝.*重新读取.*核对/);
        assert.deepEqual(writes.slice(10),[[base+"/accounts/"+a.id+"/authorize",{...preserve,allowMarket:false,expectedVersion:12,expectedGoalId:null}]]);
        assert.equal(await form.count(),0);
        await btn("重新读取").click();await btn("管理授权").click();
        assert.equal(await input("allowPaid").isChecked(),false);
        assert.equal(await input("upgradeUnlimited").count(),0);
        // Revoking only paid access from an older tab must not re-enable the
        // scheduler and market permissions that another session just removed.
        a={...active(),auth:{...on,version:7},callPolicy:{mode:"limited",dailyLimit:1,totalLimit:3}};
        await page.reload();await btn("管理授权").click();await input("allowPaid").uncheck();
        await page.locator("[data-round]").selectOption("1");
        assert.equal(await input("allowPaid").isChecked(),false);
        a.auth={...off,version:8};a.callPolicy={mode:"off",dailyLimit:0,totalLimit:0};a.state="PAUSED";
        await btn("保存授权").click();await form.waitFor({state:"hidden"});
        assert.deepEqual(writes.slice(11),[[base+"/accounts/"+a.id+"/authorize",marketOnly(7,"g2")]]);
        assert.match(await page.locator("#notice").innerText(),/拒绝.*重新读取.*核对/);
        await btn("重新读取").click();await btn("管理授权").click();
        for (const name of ["scheduled","allowMarket","allowPaid"]) assert.equal(await input(name).isChecked(),false);
        s.provider=null;
        a={...idle(),auth:{...on,version:16},callPolicy:{mode:"limited",dailyLimit:1,totalLimit:3}};
        await page.reload();await btn("管理授权").click();await input("allowPaid").uncheck();
        await btn("保存授权").click();await form.waitFor({state:"hidden"});
        assert.deepEqual(writes.at(-1)[1],marketOnly(16,null));
        a=idle(); // Legacy response without an authorization version.
        await page.reload();await btn("管理授权").click();await btn("保存授权").click();
        assert.match(await page.locator("#notice").innerText(),/版本.*核对|表单已失效/);
        assert.equal(writes.length,13);
        // The exiting goal still holds its original provider snapshot. A new
        // account grant may change model, but cannot resume the exiting goal.
        a=exiting;s.provider={...source,model:"replacement"};
        const nextGrant={...paid,provider:{...on.provider,model:"replacement"},expectedGoalId:null};
        await page.reload();await btn("管理授权").click();
        assert.equal(await input("allowPaid").isChecked(),false);
        await input("allowPaid").check();await btn("刷新本地记录").click();
        await btn("管理授权").click();assert.equal(await input("allowPaid").isChecked(),false);
        await input("allowPaid").check();await btn("保存授权").click();await form.waitFor({state:"hidden"});
        assert.deepEqual(writes.at(-1)[1],{...nextGrant,expectedVersion:5});
        assert.match(await page.locator(".desk-conditions").innerText(),/不设次数上限/);
        assert.doesNotMatch(await page.locator("#autopilot").innerText(),/身份.*不一致/);
        await btn("管理授权").click();await input("allowMarket").uncheck();await input("scheduled").uncheck();
        await btn("保存授权").click();await form.waitFor({state:"hidden"});
        assert.deepEqual(writes.at(-1)[1],{...nextGrant,expectedVersion:6,scheduled:false,allowMarket:false});
        await waitText("正在退出，等待平仓");await waitText("已锁定退出");
        assert.equal(await page.locator('[data-action="resume"],[data-action="pause"],form[data-form="start"]').count(),0);
        s.enabled=false;await page.reload();await waitText("自主模拟账户未启用");
        assert.equal(await page.locator("form").count(),0);assert.equal(writes.length,15);
        assert.ok(calls.every(u=>u==="/api/decision/session" || u==="/api/health" || u.startsWith(base)));assert.deepEqual(errors,[]);
      }finally{await context.close();}
    }
  }finally{await browser.close();}
});
// Run the production HTTP guard and actual offline engine in a clean child; do not inherit
// user's provider/session environment or load .env. Browser requests cannot leave loopback.
test("isolated browser and real loopback: cold demo account to a persisted daily report",{
  skip:process.env.APAC_AUTOPILOT_BROWSER!=="1"?"requires local playwright-core":false,
},async t=>{
  const {chromium}=require("playwright-core"), {spawn}=require("node:child_process"),os=require("node:os");
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"auto-ui-browser-")), env={};
  for (const k of ["SystemRoot","WINDIR","TEMP","TMP","PATH","ComSpec","SystemDrive"]) if (process.env[k]) env[k]=process.env[k];
  const child=spawn(process.execPath,["-e",`
    const deny=async()=>{throw Error("upstream blocked");}; globalThis.fetch=deny;
    (async()=>{
      const {start}=require("./server");
      const sys=await start({port:0,dataRoot:process.argv[1],dataMode:"demo",autopilotNow:()=>Date.parse("2026-11-23T11:01:00Z"),
        legacy:false,warmBridge:false,autopilotEnabled:true,autopilotAutoTick:false,mandateEnabled:false,shadowEnabled:false,marketDataEnabled:true,
        aiConfig:{enabled:false},marketDataFetch:deny,autopilotFetch:deny,aiFetch:deny});
      process.on("message",async op=>{try{
        if(op==="tick"){await sys.autopilotDesk.tick();process.send("ticked");}
        if(op==="stop"){await sys.stop();process.disconnect();}
      }catch{process.exitCode=1;process.disconnect();}});
      process.send("http://127.0.0.1:"+sys.server.address().port);
    })().catch(()=>process.exit(1));`,tmp],{cwd:path.resolve(publicDir,".."),env,windowsHide:true,stdio:["ignore","ignore","ignore","ipc"]});
  const exit=new Promise(resolve=>child.once("exit",resolve));
  function message(){
    return new Promise((ok,fail)=>{
      const cleanup=()=>{clearTimeout(timer);child.off("exit",closed);child.off("message",got);};
      const got=m=>{cleanup();ok(m);},closed=()=>{cleanup();fail(Error("temporary server stopped"));};
      const timer=setTimeout(()=>{cleanup();fail(Error("temporary server timed out"));},10000);
      child.once("message",got);child.once("exit",closed);
    });
  }
  t.after(async()=>{
    if (child.connected) child.send("stop");
    const timer=setTimeout(()=>child.kill(),7000);await exit;clearTimeout(timer);
    // Remove only our uniquely named fixture under the resolved OS temporary directory.
    if (path.dirname(path.resolve(tmp))===path.resolve(os.tmpdir()) && /^auto-ui-browser-[\w-]+$/.test(path.basename(tmp))) fs.rmSync(tmp,{recursive:true,force:true});
  });
  const url=await message();
  const browser=await chromium.launch({headless:true,...(process.env.APAC_BROWSER_EXE?{executablePath:process.env.APAC_BROWSER_EXE}:{})});
  t.after(()=>browser.close());
  const ctx=await browser.newContext({serviceWorkers:"block"}), traffic=[], errors=[], grants=[];
  await ctx.route("**/*",r=>{
    const req=r.request(),u=new URL(req.url());
    if(u.origin!==url){errors.push("off-origin");return r.abort();}
    if(u.pathname.startsWith("/api/")) traffic.push([req.method(),u.pathname]);
    if(req.method()==="POST" && u.pathname.endsWith("/authorize")) grants.push(req.postDataJSON());
    return r.continue();
  });
  const page=await ctx.newPage();page.setDefaultTimeout(6000);page.on("pageerror",e=>errors.push(e.message));
  const btn=n=>page.getByRole("button",{name:n,exact:true}), input=n=>page.locator(`[name="${n}"]`);
  await page.goto(url+"/autopilot.html");await btn("首次设置账户").click();await btn("保存模拟账户").click();
  await input("scheduled").check();await input("allowMarket").check();assert.equal(await input("allowPaid").isDisabled(),true);
  await btn("保存授权").click();await input("targetPct").fill("8");await btn("开始托管").click();await btn("暂停新增风险").waitFor();
  const advance=message();child.send("tick");assert.equal(await advance,"ticked");await page.reload();
  await page.getByText("本地演示规则判断（非 AI）",{exact:true}).waitFor();
  assert.match(await page.locator("#autopilot").innerText(),/目录 12 只，已检查 12 只/);
  assert.equal(traffic.filter(([method])=>method==="POST").length,3);
  assert.deepEqual(grants,[marketOnly(0,null)]);
  assert.ok(traffic.every(([m,p])=>p===base || p.startsWith(base+"/accounts") || p==="/api/decision/session" || (m==="GET" && p==="/api/health")));assert.deepEqual(errors,[]);
});
