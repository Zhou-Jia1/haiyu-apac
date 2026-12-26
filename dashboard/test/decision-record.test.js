'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {story,budget,clock,instructions}=require('../public/js/decision/record');
const day='2026-12-14';
const provider={configured:true,host:'example.test',model:'choice',protocol:'responses'};
const authority={scheduled:true,allowMarket:true,allowPaid:true,provider,dailyLimit:3,totalLimit:100};
const desk={provider,dataMode:'live',fusionPolicy:{scheduledDesks:['autopilot'],backgroundScheduling:true}};
const account={state:'RUNNING',policy:{mode:'hk'},auth:authority,used:{today:1,total:4},
  goal:{id:'g',frozenAuth:{...authority,dailyLimit:2,totalLimit:25},book:{orders:[],fills:[]}}};
const now=Date.parse('2026-12-14T10:40:00Z');
const tell=(r,a=account,s=desk)=>story(a,s,r?{day,...r}:null,now);
test('effective no-cap policy is different from zero remaining',()=>{
  const a={...account,auth:{...authority,quotaMode:'unlimited',dailyLimit:null,totalLimit:null},callPolicy:{mode:'unlimited',dailyLimit:null,totalLimit:null},used:{today:0,total:100}};
  const v=budget(a,desk);
  assert.equal(v.unlimited,true);
  assert.equal(v.total,null);
  assert.equal(v.enabled,true);
  assert.equal(v.today,null);
  assert.equal(v.usage,'不设次数上限 · 今日已用 0 次 · 累计已用 100 次');
  const paused=budget(a,{...desk,fusionPolicy:{backgroundScheduling:false}});
  assert.deepEqual([paused.scheduled,paused.enabled,paused.unlimited],[false,true,true]);
  const disabled=budget(a,{...desk,enabled:false});
  assert.deepEqual([disabled.scheduled,disabled.enabled,disabled.unlimited],[false,false,false]);
  assert.match(disabled.usage,/未启用/);
  assert.equal(budget({...a,used:{}},desk).usage,'不设次数上限 · 今日已用 待核验 · 累计已用 待核验');
  assert.match(tell(null,a,{...desk,fusionPolicy:{backgroundScheduling:false}}).title,/调度|定时/);
  const previous=tell({status:'NO_PROPOSAL',reason:'CALL_BUDGET_EXHAUSTED'},a);
  assert.match(previous.title,/当时.*额度已用尽/);
  assert.doesNotMatch(tell(null,a).title,/额度已用尽/);
});
test('nulls, missing policy, an invalid grant or a changed provider never confer unlimited authority',()=>{
  const auth={...authority,quotaMode:'unlimited',dailyLimit:null,totalLimit:null};
  const callPolicy={mode:'unlimited',dailyLimit:null,totalLimit:null};
  const a={...account,auth,callPolicy};
  for(const changes of [
    {callPolicy:undefined},{callPolicy:null},{callPolicy:{...callPolicy,mode:'invalid'}},
    {callPolicy:{...callPolicy,mode:'off',dailyLimit:0,totalLimit:0}},
    {callPolicy:{...callPolicy,dailyLimit:0}}, {auth:authority}, {auth:{...auth,allowPaid:false}},
    {auth:{...auth,quotaMode:undefined}}, {auth:{...auth,totalLimit:0}}, {auth:{...auth,provider:{...provider,protocol:'other'}}},
    {goal:{...a.goal,frozenAuth:{...authority,allowPaid:false}}}
  ]){
    const view=budget({...a,...changes},desk);
    assert.equal(view.unlimited,false);
    assert.equal(view.enabled,false);
    assert.doesNotMatch(view.usage,/不设次数上限/);
  }
  for(const s of [{...desk,dataMode:'demo'},{...desk,provider:null},{...desk,provider:{...provider,host:'changed.test'}}]){
    assert.equal(budget(a,s).unlimited,false);
    assert.equal(budget(a,s).enabled,false);
  }
  assert.match(tell(null,{...a,auth:{...auth,allowPaid:false}}).title,/未授权/);
  assert.match(tell(null,a,{...desk,provider:null}).title,/配置|模型/);
});
test('an explicit finite policy is authoritative and invalid policy cannot fall back to legacy numbers',()=>{
  const v=budget({...account,callPolicy:{mode:'limited',dailyLimit:1,totalLimit:5}},desk);
  assert.deepEqual([v.today,v.total,v.unlimited,v.enabled],[0,1,false,true]);
  const invalid=budget({...account,callPolicy:{mode:'invalid',dailyLimit:null,totalLimit:null}},desk);
  assert.deepEqual([invalid.today,invalid.total,invalid.enabled],[null,null,false]);
  assert.doesNotMatch(invalid.usage,/额度用尽|不设次数上限/);
});
test('an exiting goal keeps its exit status, not its provider restriction on a new account grant',()=>{
  const next={...provider,model:'next'},s={...desk,provider:next};
  const a={...account,state:'EXIT_PENDING',auth:{...authority,provider:next,quotaMode:'unlimited',dailyLimit:null,totalLimit:null},
    callPolicy:{mode:'unlimited',dailyLimit:null,totalLimit:null}};
  const v=budget(a,s);
  assert.equal(v.unlimited,true);
  assert.equal(v.enabled,true);
  assert.equal(v.usage,'不设次数上限 · 今日已用 1 次 · 累计已用 4 次');
  assert.match(tell({status:'APPLIED'},a,s).title,/正在退出.*等待平仓/);
  for (const state of ['RUNNING','PAUSED']) assert.equal(budget({...a,state},s).enabled,false);
  assert.equal(budget(a,desk).enabled,false);
});
test('a partial exit is the same instruction; ordinary unfilled quantities are not pending',()=>{
  const sell={kind:'EXIT',side:'SELL',symbol:'A',decisionDay:day};
  const root={...sell,id:'O1',qty:100,status:'FILLED',filledQty:30,reason:'PARTIAL_AVAILABLE_VOLUME'};
  const rest={...sell,id:'X2',parentOrderId:'O1',qty:70,status:'PENDING',afterFillDay:'2026-12-15'};
  const single=instructions([root,rest]);
  assert.equal(single.length,1);
  assert.deepEqual([single[0].qty,single[0].filledQty,single[0].pendingQty],[100,30,70]);
  assert.match(single[0].result,/部分成交.*70/);
  const end=instructions([root,{...rest,status:'FILLED',filledQty:10},
    {...rest,id:'X3',parentOrderId:'X2',status:'FILLED',qty:60,filledQty:60}]);
  assert.equal(end.length,1);
  assert.equal(end[0].filledQty,100);
  assert.equal(end[0].pendingQty,0);
  assert.equal(instructions([{...root,kind:'STRATEGY'}])[0].pendingQty,0);
  assert.equal(root.status,'FILLED');
  assert.equal(instructions(null),null);
});
test('account status distinguishes no decision, active hold, missing evidence and model rejection',()=>{
  for(const [status,reason,pattern] of [
    ['SKIPPED','MARKET_CLOSED',/休市/],['HOLD','CHOSE_NO_CHANGE',/不调仓/],
    ['REJECTED','AI_PROPOSAL_REJECTED',/未通过|拒绝/],['UNKNOWN','AI_TIMEOUT',/未知|超时/],
    ['REJECTED','AI_RATE_LIMITED',/限流/],['REJECTED','AI_AUTH_FAILED',/授权/],
    ['REJECTED','AI_MODEL_MISMATCH',/身份/],['REJECTED','STALE_AUTHORIZATION_OR_DATE',/失效|变更/],
    ['REJECTED','AI_INPUT_INVALID',/输入/],
    ['NO_PROPOSAL','INCOMPLETE_OR_STALE_MARKET',/行情/],['NO_PROPOSAL','CALL_BUDGET_EXHAUSTED',/额度/],
    ['NO_PROPOSAL','NO_ELIGIBLE_CANDIDATES',/候选/],['PROTECTION','PAUSED',/保护|暂停/]
  ])assert.match(tell({status,reason}).title,pattern);
  const timeout=tell({status:'UNKNOWN',reason:'AI_TIMEOUT'});
  assert.match(timeout.title,/超时.*结果未知/);
  assert.match(timeout.why,/未收到.*提案/);
  assert.equal(timeout.why.match(/重发|重复请求/g)?.length,1);
  assert.match(tell({day:'2026-12-13',status:'SKIPPED',reason:'MARKET_CLOSED'}).title,/等待|尚未/);
  assert.match(tell(null,{...account,state:'PAUSED'}).title,/暂停/);
  assert.match(tell(null,{...account,state:'EXIT_PENDING'}).title,/退出|平仓/);
  assert.match(tell(null,{...account,state:'SETTLED'}).title,/结算/);
  assert.match(tell({status:'APPLIED'},{...account,goal:{...account.goal,book:{orders:[{status:'PENDING'}]}}}).title,/委托|成交/);
  assert.match(tell(null,account,{...desk,fusionPolicy:{backgroundScheduling:false}}).title,/调度|定时/);
});
test('effective model limit uses both the live and frozen authorizations, not scheduling',()=>{
  const view=budget(account,desk);
  assert.deepEqual([view.today,view.total,view.enabled],[1,21,true]);
  assert.equal(budget({...account,auth:{...authority,allowPaid:false}},desk).today,0);
  assert.equal(budget(account,{...desk,provider:{...provider,model:'new'}}).enabled,false);
  assert.equal(budget({...account,used:{today:2,total:9}},desk).today,0);
  assert.equal(budget({...account,used:{today:0,total:25}},desk).today,0);
  assert.equal(budget(account,{...desk,fusionPolicy:{backgroundScheduling:false}}).scheduled,false);
  assert.equal(budget(account,{...desk,fusionPolicy:null}).scheduled,null);
  assert.equal(budget(account,{...desk,dataMode:'demo'}).enabled,false);
});
test('display window uses Beijing 18:30 and requires the same local market date',()=>{
  assert.equal(clock('hk',Date.parse(day+'T10:29:00Z')).inWindow,false);
  assert.equal(clock('hk',Date.parse(day+'T10:30:00Z')).inWindow,true);
  assert.equal(clock('jp',Date.parse(day+'T15:15:00Z')).inWindow,false);
});
