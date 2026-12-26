'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { mkdtempSync, unlinkSync, rmdirSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const Database = require('better-sqlite3');
const { resolveStock } = require('../lib/market-data-source');
const { createShadowLedger } = require('../lib/shadow-ledger');

const time = day => Date.parse(day + 'T10:30:00Z');
const bar = (date, open, close=open) => ({date,open,high:Math.max(open,close),low:Math.min(open,close),close,volume:123});
const hk = resolveStock('hk','00700');
function detail(receivedAt,bars,instrument=hk) {
  const source='Yahoo', interval='1d', priceBasis='provider-ohlc';
  const id=createHash('sha256').update(JSON.stringify([instrument.id,source,interval,priceBasis,bars])).digest('hex');
  return {instrument,dataMode:'live',quote:null,history:{id,source,interval,priceBasis,bars,
    receivedAt,returnedProviderSymbol:instrument.providerSymbol,startDate:bars[0].date,endDate:bars.at(-1).date}};
}
function dbFixture(t) {
  const db=new Database(':memory:');
  t.after(()=>db.close());
  return createShadowLedger({db,dataMode:'live'});
}
function run(ledger, day, detail, kind='ABSTAIN', extra={}) {
  const at=extra.at??time(day), instrument=detail?.instrument??hk;
  const decision={kind,reason:kind==='ABSTAIN'?'NO_RESEARCH':'RESEARCH_'+kind,...(kind!=='ABSTAIN' &&
    {taskId:'task-'+day,snapshotId:'s-'+day,availableAt:at-1,historyId:detail?.history?.id})};
  return ledger.record({mode:instrument.mode,day,at,trigger:'manual',rows:[
    {symbol:instrument.symbol,member:true,detail,decision,...extra.row}]});
}
const dates=['2026-11-12','2026-11-13','2026-11-16','2026-11-17','2026-11-18','2026-11-19','2026-11-20'];
const series=dates.map((d,i)=>bar(d,[800,700,100,110,150,70,1][i],[800,700,105,110,150,65,1][i]));
const d=i=>detail(time(dates[i]),series.slice(0,i+1));
const near=(a,b)=>assert.ok(Math.abs(a-b)<1e-6, a+' != '+b);

test('next proven open, fees, drawdown, identical benchmark and removed symbols retain their losses',t=>{
  const ledger=dbFixture(t);
  const first=run(ledger,dates[1],d(1),'ENTRY').rows[0];
  assert.equal(first.position.status,'PENDING_ENTRY');
  assert.equal(first.benchmark.status,'PENDING_ENTRY');
  assert.equal(first.position.nav,null);
  assert.equal(first.performance.relativePct,null);
  const mon=run(ledger,dates[2],d(2),'OBSERVE').rows[0];
  assert.equal(mon.position.status,'PENDING_ENTRY');
  assert.equal(mon.decision.kind,'OBSERVE');
  assert.equal(mon.performance.sampleCount,0);
  const tue=run(ledger,dates[3],d(3),'OBSERVE').rows[0];
  assert.equal(tue.position.fill.date,dates[2]);
  assert.equal(tue.position.fill.open,100);
  assert.ok(tue.position.fill.price>100 && tue.position.fill.fee>0 && tue.position.fill.slippage>0);
  near(tue.position.fill.price*tue.position.quantity+tue.position.fill.fee,tue.position.initialCapital);
  near(tue.position.nav,tue.position.quantity*105);
  assert.deepEqual(tue.position.fill,tue.benchmark.fill);
  near(tue.performance.relativePct,0);
  const wed=run(ledger,dates[4],d(4),'EXIT').rows[0];
  assert.equal(wed.position.status,'PENDING_EXIT');
  const thu=run(ledger,dates[5],d(5),'ENTRY',{row:{member:false}});
  assert.equal(thu.summary.scanned,0);
  assert.equal(thu.rows[0].position.status,'PENDING_EXIT');
  assert.equal(thu.rows[0].decision.reason,'WATCHLIST_REMOVED');
  const fri=run(ledger,dates[6],d(6),'ENTRY',{row:{member:false}}).rows[0];
  assert.equal(fri.position.status,'FLAT');
  assert.equal(fri.position.fill.date,dates[5]);
  assert.ok(fri.position.fill.price<70 && fri.position.fill.fee>0);
  assert.equal(fri.position.quantity,0);
  assert.ok(fri.position.returnPct<0 && fri.position.maxDrawdownPct>40);
  assert.ok(fri.performance.relativePct>0);
  assert.equal(fri.performance.sampleCount,4);
  assert.equal(fri.performance.decisionCount,4);
  assert.equal(fri.performance.qualifiedCount,4);
  assert.equal(fri.performance.coveragePct,100);
  assert.deepEqual(ledger.tracked('hk').map(x=>x.symbol),['00700']);
  assert.equal(ledger.getDay('hk',dates[1]).rows[0].position.status,'PENDING_ENTRY');
});

test('cache received on Friday cannot prove its Friday bar on Monday; duplicates, missing days and frozen audit',t=>{
  const ledger=dbFixture(t);
  const thursday=run(ledger,dates[0],d(0),'ENTRY');
  assert.equal(thursday.summary.pending,1);
  const friday=d(1);
  const monday=run(ledger,dates[2],friday,'OBSERVE');
  assert.equal(monday.rows[0].position.fill,null);
  assert.equal(monday.rows[0].position.status,'PENDING_ENTRY');
  assert.equal(ledger.getDay('hk',dates[1]),null);
  const duplicate=run(ledger,dates[2],null);
  assert.deepEqual(duplicate,monday);
  const tuesday=run(ledger,dates[3],friday,'ENTRY');
  assert.equal(tuesday.summary.qualified,0);
  assert.equal(tuesday.rows[0].decision.reason,'NO_NEW_BAR');
  assert.equal(tuesday.rows[0].position.fill,null);
  const wednesday=run(ledger,dates[4],d(4),'OBSERVE');
  assert.equal(wednesday.rows[0].position.fill.date,dates[1]);
  assert.equal(wednesday.rows[0].position.fill.open,700);
  assert.equal(ledger.frozen('hk',dates[2],'00700').detail.history.id,friday.history.id);
  assert.deepEqual(ledger.frozen('hk',dates[2],'00700').detail.history.bars,friday.history.bars);
  assert.equal(ledger.frozen('hk',dates[1],'00700'),null);
  assert.equal('bars' in monday.rows[0].valuation,false);
  assert.deepEqual(ledger.list('hk',2).map(r=>r.day),[dates[4],dates[3]]);
  assert.equal('rows' in ledger.list('hk',1)[0],false);
});

test('a revision preserves both versions, never changes an old fill or splices split prices into NAV',t=>{
  const ledger=dbFixture(t);
  run(ledger,dates[0],d(0),'ENTRY');
  const old=run(ledger,dates[2],d(2),'OBSERVE').rows[0];
  const changed=[series[0],bar(dates[1],70),...series.slice(2,4)];
  const newVersion=detail(time(dates[3]),changed);
  const revised=run(ledger,dates[3],newVersion,'EXIT').rows[0];
  assert.equal(revised.decision.reason,'HISTORY_REVISION');
  assert.equal(revised.valuation.revisionCount,1);
  assert.equal(revised.position.nav,old.position.nav);
  assert.equal(revised.position.fill,null);
  assert.equal(ledger.getDay('hk',dates[2]).rows[0].position.fill.open,700);
  const diff=ledger.frozen('hk',dates[3],'00700').valuation.revisions[0];
  assert.equal(diff.date,dates[1]);assert.equal(diff.before.open,700);assert.equal(diff.after.open,70);
  assert.equal(ledger.frozen('hk',dates[3],'00700').detail.history.id,newVersion.history.id);
});

test('no unverified/future/ancient bars or false directional decisions; failed batches rollback',t=>{
  const ledger=dbFixture(t), no=run(ledger,dates[0],null);
  assert.equal(no.summary.qualified,0);assert.equal(no.summary.observed,0);
  assert.equal(no.rows[0].position,null);
  const unverified=d(1);unverified.history.returnedProviderSymbol=null;
  assert.equal(run(ledger,dates[1],unverified,'ENTRY').rows[0].decision.reason,'UNVERIFIED_HISTORY');
  assert.equal(run(ledger,dates[2],d(3),'ENTRY').rows[0].decision.reason,'HISTORY_FROM_FUTURE');
  const stale=run(ledger,'2026-12-01',d(1),'OBSERVE').rows[0];
  assert.equal(stale.decision.reason,'OUTDATED_HISTORY');
  assert.deepEqual(ledger.tracked('hk'),[]);
  assert.throws(()=>run(ledger,dates[4],d(4)),{code:'SHADOW_OUT_OF_ORDER'});
  const row={symbol:'00700',member:true,decision:{kind:'ABSTAIN',reason:'NO_RESEARCH'},detail:d(4)};
  assert.throws(()=>ledger.record({mode:'hk',day:'2026-12-02',at:time('2026-12-02'),trigger:'manual',rows:[row,row]}));
  assert.equal(ledger.getDay('hk','2026-12-02'),null);
});

test('decision uses actual Tokyo write date; no backdating to Beijing run day during midnight rollover',t=>{
  const ledger=dbFixture(t), jp=resolveStock('jp','7203');
  const at=Date.parse('2026-11-12T15:05:00Z');
  const first=run(ledger,dates[0],detail(at,series.slice(0,1),jp),'ENTRY',{at}).rows[0];
  assert.equal(first.position.pending.exchangeDate,dates[1]);
  const mon=run(ledger,dates[2],detail(time(dates[2]),series.slice(0,3),jp)).rows[0];
  assert.equal(mon.position.fill,null);
  const tue=run(ledger,dates[3],detail(time(dates[3]),series.slice(0,4),jp)).rows[0];
  assert.equal(tue.position.fill.date,dates[2]);assert.equal(tue.currency,'JPY');
});

test('mode guard rejects foreign databases; persisted daily decision and account survive reopening',t=>{
  const wrong=new Database(':memory:');t.after(()=>wrong.close());
  wrong.exec('CREATE TABLE paper_cash(amount REAL)');
  assert.throws(()=>createShadowLedger({db:wrong,dataMode:'live'}),{code:'DATA_MODE_MISMATCH'});
  assert.deepEqual(wrong.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all(),[{name:'paper_cash'}]);
  const dir=mkdtempSync(join(tmpdir(),'shadow-ledger-')), file=join(dir,'test.sqlite');
  t.after(()=>{unlinkSync(file);rmdirSync(dir);});
  let db=new Database(file);
  try {
    let ledger=createShadowLedger({db,dataMode:'live'});
    const run1=run(ledger,dates[0],d(0),'ENTRY');db.close();db=new Database(file);
    assert.throws(()=>createShadowLedger({db,dataMode:'demo'}),{code:'DATA_MODE_MISMATCH'});
    ledger=createShadowLedger({db,dataMode:'live'});
    assert.deepEqual(run(ledger,dates[0],null),run1);
    assert.equal(run(ledger,dates[2],d(2)).rows[0].position.status,'LONG');
  } finally {db.close();}
});

test('a verified stale-quote block counts as research but never sends an order; no re-use of that version',t=>{
  const ledger=dbFixture(t);
  function blocked(day) {
    const market=d(1), at=time(day);
    return run(ledger,day,market,'ENTRY',{row:{decision:{kind:'BLOCKED',reason:'STALE_QUOTE',historyId:market.history.id,
      taskId:'task',snapshotId:'snap',availableAt:at-1}}});
  }
  const first=blocked(dates[1]);
  assert.equal(first.summary.qualified,1);assert.equal(first.summary.blocked,1);
  assert.equal(first.rows[0].position.status,'FLAT');
  assert.equal(first.rows[0].performance.coveragePct,100);
  const replay=blocked(dates[2]);
  assert.equal(replay.summary.qualified,0);assert.equal(replay.rows[0].performance.coveragePct,50);
  assert.equal(replay.rows[0].decision.reason,'NO_NEW_BAR');
});

test('crossing exchange midnight DURING the transaction rolls back even inserted accounts, bars and inputs',t=>{
  const ledger=dbFixture(t), jp=resolveStock('jp','7203');
  const at=Date.parse('2026-11-12T14:59:59.999Z'), day=dates[0], market=detail(at,[series[0]],jp);
  const args={mode:'jp',day,at,trigger:'manual',rows:[{symbol:jp.symbol,member:true,detail:market,
    decision:{kind:'ABSTAIN',reason:'NO_RESEARCH'}}]};
  assert.throws(()=>ledger.record({...args,commitClock:()=>at+2}),{code:'SHADOW_DAY_CHANGED'});
  assert.deepEqual(ledger.tracked('jp'),[]);assert.equal(ledger.getDay('jp',day),null);
  assert.equal(ledger.frozen('jp',day,jp.symbol),null);
  assert.equal(ledger.record({...args,at:at+3,commitClock:()=>at+4}).rows[0].benchmark.pending.exchangeDate,dates[1]);
});

test('same day provisional bar may change on finalization; a break in series still holds the pending fill',t=>{
  const ledger=dbFixture(t);
  run(ledger,dates[0],d(0),'ENTRY');
  const gap=detail(time(dates[2]),series.slice(1,3));
  assert.equal(run(ledger,dates[2],gap,'OBSERVE').rows[0].valuation.code,'HISTORY_GAP');
  const corrected=detail(time(dates[3]),[bar(dates[0],99),...series.slice(1,4)]);
  const row=run(ledger,dates[3],corrected,'OBSERVE').rows[0];
  assert.equal(row.valuation.code,'VALUED');assert.equal(row.valuation.revisionCount,0);
  assert.equal(row.position.fill.date,dates[1]);assert.equal(row.position.fill.open,700);
});

test('foreign-mode or future facts are not uploaded into an earlier frozen record, even on rejection',t=>{
  const ledger=dbFixture(t), foreign={...d(0),dataMode:'demo'};
  assert.equal(run(ledger,dates[0],foreign,'ENTRY').rows[0].decision.reason,'DATA_MODE_MISMATCH');
  assert.equal(ledger.frozen('hk',dates[0],hk.symbol).detail,null);
  const at=time(dates[1]), future=d(2);
  const rejected=run(ledger,dates[1],future,'ENTRY',{row:{decision:{kind:'ENTRY',reason:'RESEARCH_ENTRY',
    summary:'future conclusion',taskId:'future-task',snapshotId:'future-snapshot',availableAt:at+1,historyId:future.history.id}}});
  assert.equal(rejected.rows[0].decision.reason,'HISTORY_FROM_FUTURE');
  assert.equal(rejected.rows[0].decision.summary,undefined);
  const frozen=ledger.frozen('hk',dates[1],hk.symbol);
  assert.equal(frozen.detail.history,null);assert.equal(frozen.proposed,null);
});

test('the first receipt and the stored replay have the same canonical JSON shape',t=>{
  const ledger=dbFixture(t);
  const first=run(ledger,dates[0],null,'ABSTAIN',{row:{decision:{kind:'ABSTAIN',reason:'NO_RESEARCH',taskId:undefined}}});
  assert.deepEqual(first,ledger.getDay('hk',dates[0]));
});
