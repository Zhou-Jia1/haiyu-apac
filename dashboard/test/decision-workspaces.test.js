'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const page = name => fs.readFileSync(path.resolve(__dirname,'../public',name+'.html'),'utf8');
test('passive workspace: only demo can load demo prices; live quotes require matching stored identity',async()=>{
  const {quote}=require('../public/js/decision/reads');
  const item={mode:'hk',symbol:'00700',currency:'HKD'};
  const calls=[];
  const api=async p=>{
    calls.push(p.split('?')[0]);
    if(p.startsWith('/api/research/quote'))return {...item,price:10,changePct:5,quality:'DEMO'};
    return {dataMode:'live',instrument:item,quote:{price:18,source:'snapshot',freshness:'STALE'}};
  };
  assert.equal((await quote(item,'demo',api)).changePct,5);
  const saved=await quote(item,'live',api);
  assert.equal(saved.price,18);
  assert.equal(saved.changePct,null);
  await assert.rejects(quote(item,undefined,api));
  await assert.rejects(quote(item,'live',async()=>({dataMode:'live',instrument:{...item,symbol:'00005'}})));
  await assert.rejects(quote(item,'demo',async()=>({...item,quality:'FRESH'})));
  assert.deepEqual(calls,['/api/research/quote','/api/market-data/detail']);
});
test('passive workspace: event counts are scoped to the chosen market, no event is not an empty queue',()=>{
  const {queueFor}=require('../public/js/decision/reads');
  const update={serverTime:123,items:[{mode:'hk',priority:0,status:'OPEN'},{mode:'cn',priority:1,status:'OPEN'},
    {mode:'hk',priority:1,status:'SNOOZED'},{mode:'hk',priority:0,status:'RESOLVED'}]};
  assert.deepEqual(queueFor('hk',update).counts,{open:1,p0:1,snoozed:1});
  assert.equal(queueFor('fusion',update).counts.open,2);
  assert.equal(queueFor('hk',null).unavailable,true);
  assert.equal(queueFor('hk',{items:[]}).counts.open,0);
});
for(const [report,count] of [['cadence',20],['layers',30],['cross',64]]){
  test('report: '+report+' is visually integrated, scriptless and complete',()=>{
    const html=page('profit-'+report);
    assert.equal((html.match(/<details class="window">/g)||[]).length,count);
    assert.doesNotMatch(html,/<(?:iframe|link|script|form)\b/i);
    assert.ok(html.includes('class="report-theme"'));
    assert.ok(html.includes('海隅'));
  });
}
for(const name of ['workbench','autopilot','profit','fusion','team-discuss','knowledge-base']){
  test('workspace: '+name+' uses one shared shell and a local stylesheet',()=>{
    const html = page(name);
    assert.equal((html.match(/src="\/js\/decision\/shell\.js"/g)||[]).length,1,name);
    assert.ok(html.includes('/css/decision.css'),name);
    assert.doesNotMatch(html,/<iframe\b/i);
  });
}
test('workspace: offline build stays self-contained and never imports the local account entry',()=>{
  const html=require('../scripts/build-fusion').build();
  assert.doesNotMatch(html,/\/js\/decision\/|\/css\/decision\.css|\/api\/v5\/autopilot|\/api\/market-data/);
  assert.match(html,/connect-src 'none'/);
});
