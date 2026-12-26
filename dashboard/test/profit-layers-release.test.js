'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const data=require('../../examples/synthetic/layers.json');
const old=require('../../examples/synthetic/cadence.json');
const {archiveDays,holdoutDays,extendedSymbols}=require('../lib/profit-archive');
const {verifyBaseline,summarizeLayers}=require('../lib/profit-layers');
const {layersPage}=require('../lib/profit-layers-page');

test('offline report reproduces the reviewed JSON without browser requests',()=>{
  const lab=fs.readFileSync(path.join(__dirname,'../public/profit.html'),'utf8');
  assert.match(lab,/href="\/profit-layers\.html">五层收益验证<\/a>/);
  const page=fs.readFileSync(path.join(__dirname,'../public/profit-layers.html'),'utf8');
  assert.ok(page.replace(/\r\n/g,'\n').trim()===layersPage(data).trim());
  assert.equal(data.version,'6.2');
  assert.deepEqual(data.policy,old.policy);
  assert.doesNotMatch(page,/<(?:script|link|form|iframe|img)\b/i);
});
test('both periods use the registered calendar, roster and verified original where applicable',()=>{
  assert.deepEqual(data.periods.map(x=>x.id),['diagnostic','holdout']);
  for(const period of data.periods){
    const check=period.id==='diagnostic';
    const dates=check?archiveDays():holdoutDays();
    assert.equal(period.days,dates.length);
    assert.deepEqual(period.pools.map(p=>p.size),[12,24]);
    for(const [j,p] of period.pools.entries()){
      assert.deepEqual(p.symbols,extendedSymbols.slice(0,p.size));
      assert.equal(p.matchesOriginal,check?verifyBaseline(p,old.pools[j]):null);
      assert.equal(p.windows.length,check?9:6);
      assert.equal(p.tailDays,check?51:9);
      assert.equal(p.source.start,dates[0]);
      assert.equal(p.source.end,dates.at(-1));
      assert.deepEqual(p.summary,summarizeLayers(p.windows,data.policy.targetPct));
      for(const [i,w] of p.windows.entries()){
        const start=90+65*i;
        assert.equal(w.start,dates[start]);
        assert.equal(w.end,dates[start+59]);
        assert.ok(w.asOf>=w.end&&w.asOf<=dates[start+64]);
        for(const k of ['L0','L1','L2','L3','L4']){
          const g=w.groups[k];
          assert.equal(g.usable,g.complete&&g.signalDays>0);
          assert.ok(g.signalDays>=0&&g.signalDays<60);
          if(!g.usable)continue;
          assert.equal(g.state,'SETTLED');
          assert.equal(g.gapCount,0);
          assert.ok(Number.isFinite(g.exposurePct));
          if(g.fillCount)assert.ok(Math.abs(g.topPnl+g.restPnl-g.pnl)<1e-6);
        }
        const {L0,L4}=w.groups;
        for(const key of ['L0','L4']){
          if(w.groups[key].fillCount)assert.equal(w.idle[key],undefined);
          else assert.equal(Object.values(w.idle[key]).reduce((a,b)=>a+b,0),12);
        }
        assert.equal(w.comparable,L0.usable&&L4.usable);
        assert.equal(w.deltaPct,w.comparable?L4.returnPct-L0.returnPct:null);
      }
    }
  }
});
