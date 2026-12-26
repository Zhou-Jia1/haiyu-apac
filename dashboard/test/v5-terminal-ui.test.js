"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const next = () => new Promise(r=>setImmediate(r));
const hk = {mode:"hk",symbol:"00700"}, cn = {mode:"cn",symbol:"00700"};
const task = {id:"t1",kind:"ai",...hk,status:"succeeded",result:{analysis:{summary:"<unsafe>",bearCase:["下行风险"]},citations:[{source:"quote",snapshotId:"q1"}],usage:null,cost:null}};
const book = {dataMode:"live",instrument:hk,plans:[{id:"p",...hk,status:"DRAFT",thesis:"同标的计划"},{id:"wrong",...cn,status:"DRAFT",thesis:"碰撞计划"}],positions:[],reviews:[],tasks:[task]};
function desk(respond) {
  const events = {}, requests = [], transfers = [];
  const root = {innerHTML:"",addEventListener(k,cb){events[k]=cb;},contains(){return true;}};
  const box = {window:{},URLSearchParams,FormData:class{constructor(form){this.f=form;}get(k){return this.f.values[k];}}};
  for (const f of ["research-result","instrument-desk"]) vm.runInNewContext(fs.readFileSync(path.join(__dirname,"../public/js",f+".js"),"utf8"),box);
  const esc = x => String(x ?? "").replace(/</g,"&lt;").replace(/>/g,"&gt;");
  const live = box.window.createInstrumentDesk({root,instrument:hk,dataMode:"live",esc,api:async(url,opts)=>{requests.push([url,opts]); if(respond){const x=await respond(url,opts);if(x!==undefined)return x;}
    if(url.includes("/instrument?"))return book;
    if(url === "/api/v5/tasks" && !opts)return {tasks:[task],bridgeJobs:[{action:"公告任务",id:"bridge1",status:"queued"}]};
    if(url.endsWith("/inputs")) return {snapshots:[{snapshotId:"old-frozen",instrument:hk,history:{id:"archived-bars",bars:[]}}]};
    if(url.endsWith("/evidence")) return {evidence:{id:"e1",...hk,qualityStatus:"AI_UNVERIFIED",title:"研究证据"}};
    return {task};},handoff:x=>transfers.push(x)});
  const click = async(action,id="")=>{events.click({target:{closest:()=>({dataset:{v5:action,id}})},stopPropagation(){}});await next();};
  const submit=async(kind,values)=>{events.submit({target:{dataset:{research:kind},values},preventDefault(){},stopPropagation(){}});await next();};
  return {root,requests,transfers,click,submit,live};
}
test("desk mounts without network and only explicit actions promote and hand off matching evidence",async()=>{
  const h=desk();assert.equal(h.requests.length,0);
  await h.click("book");assert.match(h.root.innerHTML,/同标的计划/);assert.doesNotMatch(h.root.innerHTML,/碰撞计划/);assert.match(h.root.innerHTML,/公告源未接入/);
  await h.click("detail","t1");assert.match(h.root.innerHTML,/&lt;unsafe&gt;/);assert.match(h.root.innerHTML,/下行风险/);assert.match(h.root.innerHTML,/服务方费用<\/dt><dd>未知/);assert.match(h.root.innerHTML,/q1/);
  await h.click("inputs","t1");assert.match(h.root.innerHTML,/old-frozen.*archived-bars/s);
  assert.ok(h.requests.every(([,opts])=>!opts));
  await h.click("promote","t1");assert.match(h.root.innerHTML,/携带此证据新建草稿/);
  await h.click("bind","wrong");assert.equal(h.transfers.length,0);
  await h.click("bind","p");assert.equal(h.transfers[0].evidence.id,"e1");assert.equal(h.transfers[0].plan.id,"p");
  await h.click("draft");assert.equal(h.transfers[1].instrument.symbol,"00700");
  assert.deepEqual(h.requests.filter(([,opts])=>opts?.method==="POST").map(([u])=>u),["/api/v5/tasks/t1/evidence"]);
});
test("a paid AI submission requires single-call opt-in, sends once and never retries an unknown outcome",async()=>{
  let fail;const wait=new Promise((_r,reject)=>{fail=reject;});
  const h=desk((u,o)=>o?.method==="POST"?wait:undefined);
  await h.click("book");
  await h.submit("ai",{question:"什么会使结论失效？"});assert.ok(h.requests.every(([,o])=>!o));
  const values={question:"什么会使结论失效？",allowPaid:"on"};await h.submit("ai",values);await h.submit("ai",values);
  const post=h.requests.filter(([,o])=>o?.method==="POST");assert.equal(post.length,1);assert.equal(post[0][1].data.allowPaid,true);
  fail(Error("timeout"));await next();assert.match(h.root.innerHTML,/未自动重试/);
});
test("late task reads cannot overwrite a different view or a detached instrument; cross-market reports cannot be promoted",async()=>{
  let finish;const wait=new Promise(r=>{finish=r;});
  const h=desk(u=>u.endsWith("/slow")?wait:u.endsWith("/other")?{task:{...task,...cn,id:"other"}}:undefined);
  await h.click("detail","slow");await h.click("feed");const newer=h.root.innerHTML;assert.match(newer,/bridge1/);
  finish({task:{...task,id:"slow"}});await next();assert.equal(h.root.innerHTML,newer);
  await h.click("detail","other");assert.doesNotMatch(h.root.innerHTML,/data-v5="promote"/);
  await h.click("promote","other");assert.ok(h.requests.every(([,o])=>!o));
  const h2=desk();await h2.click("book");h2.live.leave();const old=h2.root.innerHTML;await h2.click("feed");assert.equal(h2.root.innerHTML,old);
});
