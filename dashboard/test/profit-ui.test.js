"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const read = file => fs.readFileSync(path.join(__dirname, "../public", file), "utf8");
const ui = () => require("../public/js/profit");
const base = "/api/v6/profit";
const status = {
  enabled:true, dataMode:"live", accounts:[{id:"paper", cash:100000, policy:{mode:"hk"}}],
  provider:{configured:true, model:"fixture"}, runs:[{id:"first"}, {id:"second"}],
};

test("profit page is local, shows the three measurements first and denies consent by default", () => {
  assert.match(read("autopilot.html"), /href="\/profit\.html"[^>]*>收益验证/);
  const html = read("profit.html"), js = read("js/profit.js");
  assert.match(html, /href="\/autopilot\.html"/);
  assert.doesNotMatch(html, /https?:\/\/|workbench\.js|\bchecked\b/);
  assert.doesNotMatch(js, /innerHTML|insertAdjacentHTML|localStorage|sessionStorage|setInterval/);
  for (const text of ["净盈亏", "A − B 账面差", "最大回撤", "四组对照", "净值曲线", "拒绝原因", "交易成本", "导出 JSON", "可能计费"])
    assert.ok(html.includes(text), text);
  assert.match(html,/href="\/profit-cadence\.html"[^>]*>调仓频率对照/);
  assert.doesNotMatch(html+js,/相对 B 增益|增益（港元）/);
  assert.match(js,/不代表 AI 贡献/);
  for(const note of ["未派发","无合格候选","已拒绝","费用未知","主动维持"]) assert.ok(js.includes(note),note);
  for (const field of ["allowMarket", "scheduled", "allowPaid"])
    assert.match(html, new RegExp('type="checkbox" name="' + field + '"'));
  assert.ok(html.indexOf("最大回撤") < html.indexOf("净值曲线"));
  assert.match(read("css/profit.css"), /@media/);
  const ids = Array.from(html.matchAll(/\bid="([^"]+)"/g), m => m[1]);
  assert.equal(ids.length,new Set(ids).size);
  for (const [,id] of js.matchAll(/(?:\$|set|table)\("([^"]+)"/g)) assert.ok(ids.includes(id),id);
  const download = js.slice(js.indexOf('$("export").onclick'), js.indexOf('$("import-form").onsubmit'));
  assert.match(download,/new Blob/);
  assert.doesNotMatch(download,/api\(|write\(|fetch\(/);
});

test("loading, refreshing or switching runs only reads the local ledger; a write alone gets a session", async () => {
  const {localApi, readRun} = ui(), requests = [];
  const api = localApi(async (url, opts) => {
    requests.push({url, opts});
    assert.equal(opts.credentials, "same-origin");
    assert.equal(opts.cache, "no-store");
    const data = url === base ? status : url.endsWith("/session") ? {csrfToken:"local-only"} :
      {id:url.split("/").at(-1), kind:"history", state:"SETTLED", report:{}};
    return {ok:true, json:async () => ({ok:true, data})};
  });
  const first = await readRun(api);
  assert.equal(first.run.id, "first");
  const second = await readRun(api, "second");
  assert.equal(second.run.id, "second");
  await readRun(api, second.run.id);
  assert.deepEqual(requests.map(({url, opts}) => [url, opts.method]), [
    [base,"GET"], [base+"/first","GET"], [base,"GET"], [base+"/second","GET"],
    [base,"GET"], [base+"/second","GET"],
  ]);
  await api(base+"/history", {targetPct:5, accountId:null});
  assert.equal(requests.at(-2).url, "/api/decision/session");
  const {opts} = requests.at(-1);
  assert.equal(opts.method, "POST");
  assert.equal(opts.headers["X-CSRF-Token"], "local-only");
  assert.match(opts.headers["Idempotency-Key"], /^profit-/);
  assert.deepEqual(JSON.parse(opts.body), {targetPct:5, accountId:null});
  await assert.rejects(readRun(async url => url === base ? status : {id:"unrelated"}), /轮次/);
  assert.equal((await readRun(async () => ({enabled:false}))).run, null);
});

test("history never sends permissions; forward requires fresh account, scheduling, market and model consent", () => {
  const {requestBody} = ui();
  const fields = {accountId:"paper", targetPct:"8", scheduled:true, allowMarket:true, allowPaid:true, callLimit:"3"};
  assert.deepEqual(requestBody(status, "history", {...fields, accountId:""}), {accountId:null,targetPct:8});
  assert.deepEqual(requestBody(status, "forward", fields), {
    accountId:"paper", targetPct:8, allowPaid:true, model:"fixture", scheduled:true, allowMarket:true, callLimit:3,
  });
  for (const bad of [{accountId:""}, {accountId:"other"}, {allowMarket:false}, {scheduled:false}, {allowPaid:false},
    {callLimit:"0"}, {callLimit:"101"}, {callLimit:"1.5"}, {targetPct:"0"}, {targetPct:"1001"}])
    assert.throws(() => requestBody(status, "forward", {...fields, ...bad}));
  assert.throws(() => requestBody({...status, provider:null}, "forward", fields));
  assert.throws(() => requestBody({...status, enabled:false}, "history", fields));
  assert.throws(() => requestBody({...status, dataMode:"unknown"}, "forward", fields));
  for (const state of ["RUNNING","EXIT_PENDING","PAUSED"])
    assert.throws(() => requestBody({...status,accounts:[{...status.accounts[0],state}]}, "forward", fields));
  const demo = requestBody({...status, dataMode:"demo", provider:null}, "forward", {...fields, allowPaid:false});
  assert.equal(demo.model, null);
  assert.equal(demo.allowPaid, false);
});

test("setup warns when the selected term or budget falls short without modifying it",()=>{
  const {planNotice}=ui();
  assert.match(planNotice({days:59,slots:59,requiredValid:54},60),/不足 60/);
  assert.match(planNotice({days:61,slots:60,requiredValid:54},53),/90%.*54.*不足/);
  assert.doesNotMatch(planNotice({days:61,slots:60,requiredValid:54},54),/不足/);
  assert.match(read("profit.html"),/name="callLimit"[^>]+value="1"/);
});

test("no substituted AI result or implied zero when history, missing bills, demo or pending settlement", () => {
  const {summary} = ui();
  const B = {pnl:-260, returnPct:-0.26, drawdownPct:2};
  const A = {pnl:-100, returnPct:-0.1, drawdownPct:3, modelFees:20};
  const report = {groups:{A,B}, balanceDiff:{B:{pnl:160,pct:0.16}}, targetMet:false, verdict:"failed", settled:true};
  const run = {kind:"forward", state:"SETTLED", report, valid:54, scheduled:60};
  assert.deepEqual(summary(run), {group:"A", pnl:-100, returnPct:-0.1, drawdownPct:3, gain:160, points:0.16, targetMet:false});
  const history = summary({...run, kind:"history", report:{...report, groups:{A:null,B}}});
  assert.equal(history.group,"B");
  assert.equal(history.pnl,-260);
  assert.equal(history.gain,null);
  assert.equal(history.targetMet,null);
  for (const valid of [0,1,53]) {
    const low=summary({...run,valid,report:{...report,verdict:"insufficient",targetMet:true}});
    assert.equal(low.gain,160);
    assert.equal(low.targetMet,null);
    assert.equal(summary({...run,valid,report:{...report,verdict:"passed",targetMet:true}}).targetMet,null);
  }
  for (const invalid of [{kind:"demo"}, {report:{...report, groups:{A:{...A, modelFees:null},B}}}]) {
    const result = summary({...run,...invalid});
    assert.equal(result.gain,null);
    assert.equal(result.targetMet,null);
  }
  assert.equal(summary({...run, state:"EXITING"}).targetMet, null);
  assert.equal(summary({...run, report:{groups:{}}}).pnl, null);
  const cold = summary({...run, kind:"demo", mode:"forward", state:"RUNNING", source:null, asOf:null,
    report:{days:0,groups:{A:{pnl:0,returnPct:0,drawdownPct:0,tradePnl:0},B}}});
  assert.equal(cold.pnl,null);
  assert.equal(cold.drawdownPct,null);
  assert.equal(cold.returnPct,null);
});

test("curve keeps gaps in the common timeline, including an explicit unknown net valuation", () => {
  const {series} = ui();
  const books = {
    A:null, B:{curve:[{date:"2026-12-01",nav:99,netNav:98}, {date:"2026-12-03",nav:100,netNav:null}]},
    C:{curve:[{date:"2026-12-02",nav:101}, {date:"2026-12-03",nav:0}]}, D:null,
  };
  const {dates, lines} = series(books);
  assert.deepEqual(dates, ["2026-12-01","2026-12-02","2026-12-03"]);
  assert.deepEqual(lines.B,[98,null,null]);
  assert.deepEqual(lines.C,[null,101,0]);
  assert.deepEqual(lines.D,[null,null,null]);
});
