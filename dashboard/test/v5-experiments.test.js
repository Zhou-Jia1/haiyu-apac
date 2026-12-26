'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { runExperiment } = require('../lib/v5-experiments');

// Small, hand-computable local test snapshots, never saved as market history.
const dates = Array.from({length: 40}, (_, i) =>
  new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10));
function snapshot(symbol, prices, days = dates) {
  return {
    dataMode: 'demo',
    instrument: { id: 'hk:HKEX:stock:' + symbol, mode:'hk', symbol, currency:'HKD' },
    history: { id:'revision-' + symbol, source:'DEMO', interval:'1d', priceBasis:'demo-synthetic',
      bars: prices.map((pair, i) => {
        const [open, close] = Array.isArray(pair) ? pair : [pair, pair];
        return {date:days[i], open, high:Math.max(open, close), low:Math.min(open, close), close, volume:null};
      }) }
  };
}
const base = {strategy:'sma', windows:[2], feeBps:0, slippageBps:0, seed:1};
const near = (a,b) => assert.ok(Math.abs(a-b) < 0.000001, a + ' differs from ' + b);

test('lag close signals to next open; adverse gap is not a free overnight return; compare only identical evaluation dates', async () => {
  const row = snapshot('00700', [8, 10, 12, [20, 10], [5, 6], [10, 30]]);
  const r = await runExperiment([row], base);
  assert.deepEqual(r.comparison.map(x => [x.strategy,x.window]), [['sma',2],['momentum',2],['buyHold',null]]);
  assert.deepEqual(r.portfolio.equity.map(x => x.date), dates.slice(3,6));
  assert.deepEqual(r.portfolio.equity.map(x => x.value), [50000,25000,25000]);
  assert.deepEqual(r.portfolio.equity.map(x => x.benchmark), [50000,30000,150000]);
  const sma = r.comparison[0];
  near(sma.totalReturn,-0.75);
  near(sma.maxDrawdown,0.75);
  assert.equal(sma.trades,2);
  assert.deepEqual(r.portfolio.recentTrades.map(x => [x.side,x.signalDate,x.date,x.fillPrice]),
    [['buy',dates[2],dates[3],20],['sell',dates[3],dates[4],5]]);
  const changed = await runExperiment([snapshot('00700',[8,10,12,[20,10],[5,6],[500,3000]])],base);
  assert.deepEqual(changed.portfolio.equity.slice(0,-1), r.portfolio.equity.slice(0,-1));
  assert.notEqual(changed.manifest.snapshots[0].contentSha256,r.manifest.snapshots[0].contentSha256);
});

test('buy/sell charge fees on executed notional; benchmark pays entry, no synthetic final exit', async () => {
  const r = await runExperiment([snapshot('00700',[8,10,12,[20,10],[5,6]])],{...base,feeBps:100,slippageBps:200});
  const q = 100000 / (20*1.02*1.01);
  const final = q * 5*0.98*0.99;
  near(r.comparison[0].finalValue,final);
  near(r.comparison[0].fees,q*(20*1.02+5*0.98)*0.01);
  near(r.comparison[0].slippage,q*(20+5)*0.02);
  const bench = r.comparison.find(x => x.strategy === 'buyHold');
  near(bench.finalValue,q*6);
  near(bench.fees,q*20*1.02*0.01);
  assert.equal(bench.trades,1);
});

test('multi-asset replay uses only observed common dates and initial equal sleeves; manifest/results are deterministic', async () => {
  const a = snapshot('00700',[8,10,12,20,25,30,40]);
  const bDays = [dates[0],dates[1],dates[2],dates[4],dates[5],dates[6]];
  const b = snapshot('00941',[100,90,80,70,60,50],bDays);
  const r = await runExperiment([a,b],base);
  assert.deepEqual(r,await runExperiment([b,a],base));
  assert.deepEqual(r,JSON.parse(JSON.stringify(r)));
  assert.equal(r.manifest.commonDays,6);
  assert.equal(r.manifest.warmupDays,3);
  assert.deepEqual(r.portfolio.equity.map(x=>x.date),bDays.slice(3));
  assert.deepEqual(r.portfolio.equity.map(x=>x.value),[100000,110000,130000]);
  assert.equal(r.manifest.snapshots[0].omittedDays,1);
  assert.equal(r.portfolio.holdings.length,2);
  assert.deepEqual(r.stability.ranges,[]);
});

test('stability covers observed grid points only; default seed/window rule, demo and price basis are declared', async () => {
  const r = await runExperiment([snapshot('00700',Array(30).fill(20))]);
  assert.deepEqual(r.manifest.params,{strategy:'sma',windows:[5,10,20],feeBps:5,slippageBps:5,seed:1});
  assert.equal(r.portfolio.window,10);
  assert.equal(r.manifest.dataMode,'demo');
  assert.equal(r.manifest.priceBasis,'demo-synthetic');
  assert.equal(r.comparison.length,7);
  assert.deepEqual(r.stability.ranges.map(x => x.testedWindows),[[5,10,20]]);
  assert.equal(r.comparison[0].trades,0);
  assert.ok(r.limitations.length >= 3);
  const alt = await runExperiment([snapshot('00700',Array(30).fill(20))],{strategy:'momentum'});
  assert.equal(alt.portfolio.strategy,'momentum');
});

test('reject incompatible/missing snapshots, malformed histories, duplicates, thin overlap and unbounded or unknown options', async () => {
  const a = snapshot('00700',[8,10,12,20,25,30,40]);
  const b = snapshot('00941',[8,10,12,20,25,30,40]);
  async function rejects(rows, params, code) { await assert.rejects(runExperiment(rows,params), {code}); }
  await rejects([],base,'INVALID_ARGUMENT');
  await rejects(new Array(1),base,'INVALID_ARGUMENT');
  await rejects([a],new Date(),'INVALID_ARGUMENT');
  await rejects([{...a,instrument:{...a.instrument,currency:['HKD']}}],base,'INVALID_ARGUMENT');
  await rejects([a,a],base,'INVALID_ARGUMENT');
  await rejects([{...a,history:null}],base,'HISTORY_REQUIRED');
  await rejects([a,{...b,instrument:{...b.instrument,currency:'JPY'}}],base,'CURRENCY_MISMATCH');
  await rejects([a,{...b,dataMode:'live'}],base,'DATA_MODE_MISMATCH');
  await rejects([a,{...b,history:{...b.history,priceBasis:'alternate'}}],base,'PRICE_BASIS_MISMATCH');
  await rejects([{...a,history:{...a.history,interval:'1wk'}}],base,'INVALID_HISTORY');
  for (const change of [{low:100},{open:null},{close:Infinity},{date:'2025-02-29'},{date:dates[1]},{volume:-1}]) {
    const c = structuredClone(a);
    Object.assign(c.history.bars[0],change);
    await rejects([c],base,'INVALID_HISTORY');
  }
  await rejects([a,snapshot('00941',[1,2,3,4,5,6],dates.slice(12))],base,'INSUFFICIENT_HISTORY');
  for (const change of [{windows:[2,2]}, {windows:[]}, {windows:['5']}, {windows:[251]}, {feeBps:-1}, {slippageBps:null},
    {seed:1.1}, {seed:-1}, {strategy:'unregistered'}, {leverage:30}]) {
    await rejects([a],{...base,...change},'INVALID_ARGUMENT');
  }
});

test('long samples use every day for fills and final metrics but bound the public plot and fill log', async () => {
  const days = Array.from({length:752}, (_,i)=>new Date(Date.UTC(2021,0,1+i)).toISOString().slice(0,10));
  const prices = days.map((_,i)=>[20,i%2?19:21]);
  const r = await runExperiment([snapshot('00700',prices,days)], base);
  assert.equal(r.portfolio.equity.length,500);
  assert.equal(r.portfolio.chartSampled,true);
  assert.equal(r.portfolio.recentTrades.length,50);
  assert.equal(r.portfolio.totalTrades,days.length-3);
  assert.equal(r.portfolio.equity[0].date,days[3]);
  assert.equal(r.portfolio.equity.at(-1).date,days.at(-1));
  near(r.portfolio.equity.at(-1).value,95000);
});

test('accepts a real store.detail shape and keeps source version distinct from immutable task-input identity', async t => {
  const Database = require('better-sqlite3');
  const {createMarketDataStore} = require('../lib/market-data-store');
  const {createMarketService} = require('../lib/market-service');
  const {resolveStock} = require('../lib/market-data-source');
  const now = () => Date.UTC(2026,10,18,9);
  const market = createMarketService({dataMode:'demo',now,fetch:()=>assert.fail('network not allowed')});
  const db = new Database(':memory:');
  t.after(()=>db.close());
  const store = createMarketDataStore({db,dataMode:'demo',now});
  const instrument = resolveStock('hk','00700');
  store.saveHistory(instrument,await market.researchHistory(instrument),now());
  const input = {...store.detail(instrument.id),snapshotId:'pinned-task-input'};
  const r = await runExperiment([input]);
  assert.equal(r.manifest.snapshots[0].inputSnapshotId,input.snapshotId);
  assert.equal(r.manifest.snapshots[0].historyId,input.history.id);
  assert.equal(r.manifest.interval,input.history.interval);
  assert.equal(r.manifest.commonDays,input.history.count);
  assert.equal(r.manifest.snapshots[0].omittedDays,0);
  assert.ok(r.portfolio.totalTrades>0);
  assert.deepEqual(store.detail(instrument.id).history,input.history);
});

test('busy engine refuses a third worker without a queue; abort releases its slot', async () => {
  const row = snapshot('00700',Array(30).fill(20));
  const c = new AbortController();
  const first = runExperiment([row],base,{signal:c.signal});
  const second = runExperiment([row],base);
  await assert.rejects(runExperiment([row],base), {code:'EXPERIMENT_BUSY'});
  const aborted = assert.rejects(first,{code:'EXPERIMENT_CANCELLED'});
  c.abort();
  await Promise.all([aborted,second]);
  await assert.rejects(runExperiment([row],base,{signal:c.signal}),{code:'EXPERIMENT_CANCELLED'});
  assert.equal((await runExperiment([row],base)).version,'v5-exp-1');
});
