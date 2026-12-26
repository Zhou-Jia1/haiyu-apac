'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {reportPage}=require('../lib/profit-cadence-page');
const {archiveDays,extendedSymbols}=require('../lib/profit-archive');
const {statistics,windows}=require('../lib/profit-cadence');
const data=require('../../examples/synthetic/cadence.json');
const previous=require('../../examples/synthetic/history.json');

test('published page is exactly the escaped, offline rendering of the reviewed data',()=>{
  const disk=fs.readFileSync(path.join(__dirname,'../public/profit-cadence.html'),'utf8');
  assert.ok(disk.replace(/\r\n/g,'\n').trim()===reportPage(data).trim());
  assert.equal(data.short.digest,previous.digest);
  assert.equal(data.short.windows[1].B.pnl,previous.report.groups.B.pnl);
  assert.equal(data.short.windows[1].days,85);
  assert.equal(data.policy.capital,100000);
});
test('published cohorts, settlements, decisions and phase denominators stay aligned',()=>{
  const days=archiveDays(),schedule=windows(days.length);
  assert.deepEqual(data.pools.map(p=>p.size),[12,24]);
  for(const p of data.pools){
    assert.deepEqual(p.symbols,extendedSymbols.slice(0,p.size));
    assert.equal(p.source.availableSymbols,p.size-Object.keys(p.source.errors).filter(s=>p.symbols.includes(s)).length);
    assert.equal(p.windows.length,9);
    assert.equal(p.tailDays,51);
    assert.deepEqual(p.summary,statistics(p.windows));
    for(const [i,w] of p.windows.entries()){
      const {start,end}=schedule[i];
      assert.equal(w.start,days[start]);
      assert.equal(w.end,days[end]);
      assert.ok(w.asOf>=w.end&&w.asOf<=days[end+5]);
      assert.equal(w.phases.length,5);
      assert.deepEqual(w.B5,w.phases[0]);
      assert.equal(w.comparable,w.signalDays>0&&w.B.complete&&w.B5.complete);
      assert.equal(w.deltaPct,w.comparable?w.B5.returnPct-w.B.returnPct:null);
      for(const g of [w.B,...w.phases]){
        if(!g.complete)continue;
        assert.equal(g.gapCount,0);
        assert.equal(g.state,'SETTLED');
        if(g.fillCount)assert.ok(Math.abs(g.topPnl+g.restPnl-g.pnl)<1e-6);
      }
    }
  }
});
