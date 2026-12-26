'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const path=require('node:path'),fs=require('node:fs');
const d=require('../../examples/synthetic/cross.json');
const old=require('../../examples/synthetic/layers.json');
const {earlierDays,archiveDays,holdoutDays,extendedSymbols}=require('../lib/profit-archive');
const {summarizeCross,screenResearch,verifyCrossBaseline}=require('../lib/profit-cross');
const {summarizeLots}=require('../lib/profit-lots');
const {windows}=require('../lib/profit-cadence');
const calendars={earlier:earlierDays,holdout:holdoutDays,diagnostic:archiveDays};
const near=(a,b)=>assert.ok(Number.isFinite(a)&&Number.isFinite(b)&&Math.abs(a-b)<1e-5,a+' vs '+b);
const keys=['B','S','T','X'];
test('release uses locked pools, all original windows and one independent historical screen',()=>{
  assert.equal(d.version,'6.3');
  assert.deepEqual(d.policy,old.policy);
  assert.deepEqual(d.periods.map(t=>t.id),Object.keys(calendars));
  for(const t of d.periods){
    const days=calendars[t.id](),ranges=windows(days.length);
    const prior=old.periods.find(row=>row.id===t.id);
    assert.equal(t.days,days.length);
    assert.deepEqual(t.pools.map(p=>p.size),[12,24]);
    assert.equal(t.screen,prior?undefined:screenResearch(t.pools));
    if(prior)assert.equal(t.archiveDigest,prior.archiveDigest);
    for(const [pi,p] of t.pools.entries()){
      assert.deepEqual(p.symbols,extendedSymbols.slice(0,p.size));
      assert.equal(p.matchesOriginal,prior?true:null);
      if(prior)assert.equal(verifyCrossBaseline(p,prior.pools[pi]),true);
      assert.equal(p.windows.length,ranges.length);
      assert.equal(p.tailDays,days.length-90-ranges.length*65);
      assert.deepEqual(p.summary,summarizeCross(p.windows,d.policy.targetPct));
      for(const [i,w] of p.windows.entries()){
        const {start,end}=ranges[i];
        assert.equal(w.start,days[start]);
        assert.equal(w.end,days[end]);
        assert.equal(w.comparable,w.groups.X.usable&&w.groups.B.usable);
        assert.equal(w.deltaPct,w.comparable?w.groups.X.returnPct-w.groups.B.returnPct:null);
        assert.equal(w.decisions.length,12);
        for(const [j,a] of w.decisions.entries()){
          assert.equal(a.asOf,days[start+j*5-1]);
          assert.equal(a.day,days[start+j*5]);
          const {B,T}=a.targets;
          const original=Object.keys(B).sort((x,y)=>B[y]-B[x]||x.localeCompare(y));
          const timed=Object.keys(T);
          assert.deepEqual(timed.slice(0,original.length),original.slice(0,timed.length),a.day);
          if(!a.fallback){
            assert.ok(a.fit.lastExitDate<=a.asOf);
            assert.equal(days.indexOf(a.fit.lastExitDate)-days.indexOf(a.fit.lastSignalDate),7);
            assert.ok(a.fit.dates>=60&&a.fit.samples>=300);
          }
          for(const [k,u] of [['B','S'],['T','X']]){
            assert.deepEqual(Object.values(a.targets[k]).sort(),Object.values(a.targets[u]).sort());
          }
          for(const k of keys){
            const weights=Object.values(a.targets[k]);
            assert.ok(weights.every(v=>v>0&&v<=25));
            assert.ok(weights.reduce((s,x)=>s+x,0)<=80+1e-8);
            assert.ok(Object.keys(a.targets[k]).every(s=>p.symbols.includes(s)));
          }
        }
      }
    }
  }
});
test('independently reconcile open prices, fees and slippage for every FIFO slice',()=>{
  let inspected=0;
  const fee=d.policy.feeBps/10000,slip=d.policy.slippageBps/10000;
  for(const t of d.periods)for(const p of t.pools)for(const w of p.windows)for(const k of keys){
    const g=w.groups[k];
    assert.equal(g.usable,g.signalDays>0&&g.complete);
    if(g.state!=='SETTLED'){assert.equal(g.audit,null);continue;}
    const {lots,summary}=g.audit;
    const {entryLag,missedProxyPct,firstBuy,...recomputed}=summary;
    assert.deepEqual(recomputed,summarizeLots(lots));
    assert.equal(firstBuy,lots.map(l=>l.buyDate).sort()[0]??null);
    near(summary.netPnl,g.pnl);
    near(summary.slippage,g.slippage);
    near(summary.fees,g.fees);
    for(const l of lots){
      inspected++;
      assert.ok(l.qty>0&&l.buyDay<l.buyDate&&l.sellDay<l.sellDate&&l.buyDate<l.sellDate);
      assert.ok(l.buyDay>=w.start&&l.sellDate<=w.asOf);
      near(l.pricePnl,(l.sellOpen-l.buyOpen)*l.qty);
      near(l.slippage,(l.sellOpen+l.buyOpen)*slip*l.qty);
      near(l.fees,(l.buyOpen*(1+slip)+l.sellOpen*(1-slip))*l.qty*fee);
      near(l.netPnl,l.pricePnl-l.slippage-l.fees);
      if(l.proxyPnl!==null)near(l.proxyPnl+l.relativePnl,l.pricePnl);
      else assert.equal(l.relativePnl,null);
    }
    if(g.modelBuys>0)assert.ok(lots.some(l=>w.decisions.some(a=>a.day===l.buyDay&&
      !a.stopped.includes(k)&&!a.fallback&&a.targets[k][l.symbol]>0)));
  }
  assert.equal(inspected,3459);
});
test('workbench entry and offline page match the released data',()=>{
  const load=f=>fs.readFileSync(path.join(__dirname,'../public',f),'utf8').replaceAll('\r','').trim();
  assert.match(load('profit.html'),/href="\/profit-cross\.html">选股与时机/);
  assert.ok(load('profit-cross.html')===require('../lib/profit-cross-page').crossPage(d).trim());
});
