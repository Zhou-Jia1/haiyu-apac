'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const Database = require('better-sqlite3');
const {getCatalog} = require('../lib/autopilot-catalog');
const {resolveStock} = require('../lib/market-data-source');
const {sessions,dayAt} = require('../lib/profit-data');
const {createProfitLab} = require('../lib/profit-lab');
const {defaultPolicy} = require('../lib/profit-engine');

// Exercise the live validation and ledger paths without reading a profile,
// requesting a real chart, starting a timer, or dispatching to a real model.
const calendar = sessions('2026-01-01','2026-12-31');
const directory = getCatalog('hk','live').symbols.map(s => resolveStock('hk',s).providerSymbol);
const identity = {configured:true, model:'fixture-1', host:'opencode.ai', protocol:'chat-completions'};
const consent = {accountId:'paper-fixture', targetPct:8, scheduled:true, allowMarket:true,
  allowPaid:true, model:identity.model, callLimit:5};
const clock = (day,time='18:30:00') => Date.parse(day+'T'+time+'+08:00');

function chart(symbol,day) {
  const index = directory.indexOf(symbol), proxy = symbol === '2800.HK';
  if (!proxy && index < 0) throw new Error('Unexpected instrument');
  const quote = {open:[],high:[],low:[],close:[],volume:[]}, timestamp = [];
  // Mixed profitable and losing labels, with sufficient positive strategy
  // history. The same session is identical on every subsequent fetch.
  const rate = proxy ? 0.001 : (index < 8 ? 0.004 : -0.003) + index*0.0001;
  let price = 100;
  for (const date of calendar) {
    if (date > day) break;
    const open = price;
    price *= 1+rate;
    timestamp.push(clock(date,'09:30:00')/1000);
    quote.open.push(open);
    quote.high.push(Math.max(price,open));
    quote.low.push(Math.min(price,open));
    quote.close.push(price);
    quote.volume.push(500000);
  }
  return {meta:{symbol, exchangeName:'HKG', currency:'HKD', dataGranularity:'1d',
    instrumentType:proxy ? 'ETF' : 'EQUITY'}, timestamp, indicators:{quote:[quote]}};
}

function approval(input,overlay) {
  const row = overlay.rows.find(r => r.basePct > 0);
  const fact = input.facts.find(f => f.symbol === row.symbol);
  return {model:identity.model, reportedModel:identity.model, generationStatus:'provider-response',
    providerHost:identity.host, protocol:identity.protocol, usage:{inputTokens:70,outputTokens:30,totalTokens:100},
    cost:{amount:1.25,currency:'HKD'}, summary:'保留部分量化配置。', counterargument:'短期可能回撤。',
    targets:[{symbol:row.symbol,weightPct:Math.min(5,row.basePct),
      citations:[fact.snapshotId],reason:'预期费后优势为正，限制仓位。'}]};
}

function fixture(t,{respond,changeChart,serialized} = {}) {
  const db = new Database(serialized ?? ':memory:');
  const account = {id:consent.accountId,cash:100000,policy:defaultPolicy,state:'IDLE',
    auth:{enabled:true,totalLimit:100,model:identity.model,allowPaid:true}};
  const calls = [], reads = [], provider = {...identity};
  let at = clock('2026-12-08');
  const options = {db, dataMode:'live', autoTick:false, now:() => at, accounts:() => [account],
    market:{profitChart:async symbol => {
      reads.push(symbol);
      const data = chart(symbol,dayAt(at));
      changeChart?.(data);
      return data;
    }},
    model:{status:() => ({...provider}), proposeProfit:async (input,overlay) => {
      calls.push(structuredClone({input,overlay}));
      const result = approval(input,overlay);
      return respond ? respond(result,db) : result;
    }}};
  let lab = createProfitLab(options);
  t.after(async () => { await lab.close(); db.close(); });
  return {calls,reads,provider,db,get lab(){return lab;},
    set(day,time){at=clock(day,time);},
    create:(extra={}) => lab.create('forward',{...consent,...extra},randomUUID()),
    async restart(){await lab.close();lab=createProfitLab(options);}};
}

test('forward: authorized decision uses the preceding close, survives restart and fills only at a later open', async t => {
  const h = fixture(t), {id} = await h.create({callLimit:1});
  assert.equal(h.calls.length+h.reads.length,0);
  h.set('2026-12-08','18:29:59');
  await h.lab.tick();
  assert.equal(h.reads.length,0);
  h.set('2026-12-08');
  const key = randomUUID(), initial = await h.lab.advance(id,key);
  assert.equal(h.calls.length,1);
  assert.deepEqual(h.reads,[...directory,'2800.HK']);
  const {input,overlay} = h.calls[0], d = initial.decisions[0];
  assert.equal(input.asOf,'2026-12-07');
  assert.ok(input.facts.every(f => f.asOf === input.asOf && f.source === 'Yahoo' && f.currency === 'HKD'));
  assert.ok(overlay.rows.every(r => r.basePct > 0 && r.probability > 0.5 && r.expectedNetPct > 0));
  assert.equal(d.aiStatus,'APPLIED');
  assert.equal(initial.valid,1);
  assert.equal(initial.books.A.orders.length,1);
  assert.equal(initial.books.A.fills.length,0);
  assert.equal(initial.books.A.modelFees,1.25);
  await h.restart();
  await h.lab.advance(id,key);
  await h.lab.advance(id,randomUUID());
  await h.lab.tick();
  assert.equal(h.reads.length,directory.length+1);
  assert.equal(h.calls.length,1);
  h.set('2026-12-09');
  const next = await h.lab.advance(id,randomUUID());
  assert.equal(next.decisions.at(-1).aiStatus,'BUDGET_EXHAUSTED');
  assert.equal(next.books.A.fills.length,0);
  h.set('2026-12-10');
  const filled = await h.lab.advance(id,randomUUID());
  assert.equal(filled.books.A.fills.length,1);
  const [fill] = filled.books.A.fills;
  assert.equal(fill.symbol,d.proposal.targets[0].symbol);
  assert.equal(fill.day,'2026-12-08');
  assert.equal(fill.date,'2026-12-09');
  assert.ok(fill.qty > 0 && fill.fee > 0 && fill.slippage > 0);
  assert.ok(filled.books.B.fills.length > 0 && filled.books.C.fills.length > 0 && filled.books.D.fills.length > 0);
  assert.equal(filled.books.A.nav-filled.books.A.netNav,1.25);
  assert.equal(filled.attempts,1);
  assert.equal(h.calls.length,1);
  assert.equal(filled.scheduled,3);
});

test('forward: old account consent cannot authorize a new run or a changed provider', async t => {
  const h = fixture(t);
  for (const denied of [{allowPaid:false},{allowMarket:false},{scheduled:false},{model:'old-model'},{callLimit:0}]) {
    await assert.rejects(h.create(denied),{code:'CONSENT_REQUIRED'});
  }
  assert.equal(h.lab.status().runs.length,0);
  assert.equal(h.calls.length+h.reads.length,0);
  const {id} = await h.create();
  h.provider.model = 'other-model';
  const r = await h.lab.advance(id,randomUUID());
  assert.equal(r.decisions[0].aiStatus,'MODEL_CHANGED');
  assert.equal(r.valid,0);
  assert.equal(h.calls.length,0);
  assert.equal(r.books.A.orders.length,0);
});

test('forward: failed scheduled reads immediately count once, including after restart and recovery',async t=>{
  let unavailable=false;
  const h=fixture(t,{changeChart:()=>{
    if(unavailable) throw Object.assign(new Error(),{code:'RATE_LIMITED'});
  }});
  const {id}=await h.create();
  await h.lab.tick();
  assert.equal(h.lab.get(id).report.coveragePct,100);
  unavailable=true;
  h.set('2026-12-09');
  await h.lab.tick();
  const reads=h.reads.length;
  for(const restart of [false,true]){
    if(restart) await h.restart();
    await h.lab.tick();
    const r=h.lab.get(id);
    assert.deepEqual(r.lastError,{day:'2026-12-09',code:'RATE_LIMITED'});
    assert.equal(r.checkedDay,'2026-12-09');
    assert.equal(r.scheduled,2);
    assert.equal(r.report.scheduled,2);
    assert.equal(r.report.valid,1);
    assert.equal(r.report.coveragePct,50);
    assert.equal(r.decisions.length,1);
    assert.equal(h.reads.length,reads);
    assert.equal(h.calls.length,1);
  }
  unavailable=false;
  h.set('2026-12-10');
  await h.lab.tick();
  assert.equal(h.lab.get(id).scheduled,3);
  assert.equal(h.calls.length,2);
});

test('forward: all cash on a missed proposal is not an AI improvement, even when B loses',async t=>{
  const h=fixture(t,{changeChart:data=>{
    const q=data.indicators.quote[0];
    const i=data.timestamp.indexOf(clock('2026-12-09','09:30:00')/1000);
    if(i>=0) q.low[i]=q.close[i]=q.open[i]*.95;
  }});
  const {id}=await h.create({callLimit:1});
  h.provider.model='other-model';
  for (const day of ['2026-12-08','2026-12-09','2026-12-10']){
    h.set(day);
    await h.lab.tick();
  }
  const r=h.lab.get(id);
  assert.equal(h.calls.length,0);
  assert.equal(r.books.A.fills.length,0);
  assert.ok(r.books.B.fills.length>0);
  assert.equal(r.report.excess.B,null);
  assert.equal(r.report.targetMet,null);
  assert.ok(r.report.balanceDiff.B.pnl>0);
  assert.equal(r.report.verdict,'insufficient');
});

test('forward: no reply or an unexplained empty target list is not a verified hold',async t=>{
  for (const respond of [()=>null,result=>({...result,targets:[],summary:' '})]) {
    const h=fixture(t,{respond});
    const {id}=await h.create({callLimit:1});
    await h.lab.tick();
    const r=h.lab.get(id);
    assert.equal(r.decisions[0].aiStatus,'REJECTED');
    assert.equal(r.valid,0);
    assert.equal(r.report.coveragePct,0);
    assert.equal(r.books.A.orders.length,0);
    assert.ok(r.books.B.orders.length>0);
    assert.equal(r.report.targetMet,null);
    await h.restart();
    await h.lab.tick();
    assert.equal(h.calls.length,1);
  }
});

test('forward: preview uses the same session calendar as the new run and never increases consent',async t=>{
  const h=fixture(t),account=h.lab.status().accounts[0];
  const r=await h.create({callLimit:1});
  const days=sessions(r.startDay,r.endDate);
  const slots=days.filter(day=>day<r.endDate).length;
  assert.deepEqual(account.forwardPlan,{days:days.length,slots,requiredValid:Math.ceil(.9*slots)});
  assert.deepEqual(r.report.forwardPlan,account.forwardPlan);
  assert.equal(r.callLimit,1);
  assert.equal(h.reads.length+h.calls.length,0);
});

test('forward: an inconsistent model identity cannot place orders, but a billed reply still costs money', async t => {
  const h = fixture(t,{respond:result => ({...result,reportedModel:'different-identity'})});
  const {id} = await h.create();
  const r = await h.lab.advance(id,randomUUID());
  assert.equal(h.calls.length,1);
  assert.equal(r.decisions[0].aiStatus,'MISMATCH');
  assert.equal(r.valid,0);
  assert.equal(r.books.A.orders.length,0);
  assert.equal(r.books.A.modelFees,1.25);
  assert.equal(r.report.excess.B,null);
});

test('forward: a foreign currency receipt with no conversion blocks additional paid requests and exposure', async t => {
  const h = fixture(t,{respond:result => ({...result,cost:{amount:1,currency:'USD'}})});
  const {id} = await h.create();
  const first = await h.lab.advance(id,randomUUID());
  assert.equal(h.calls.length,1);
  assert.equal(first.books.A.modelFees,null);
  assert.equal(first.books.A.orders.length,0);
  assert.equal(first.report.groups.A.pnl,null);
  assert.equal(first.report.excess.B,null);
  assert.equal(first.report.targetMet,null);
  await h.restart();
  h.set('2026-12-09');
  const next = await h.lab.advance(id,randomUUID());
  assert.equal(next.decisions.at(-1).aiStatus,'RISK_OR_DATA');
  assert.equal(next.attempts,1);
  assert.equal(h.calls.length,1);
  assert.equal(next.books.A.orders.length,0);
});

test('forward: interrupt after durable dispatch, before receipt, never reissue or assume a free request', async t => {
  let image;
  const h = fixture(t,{respond:(result,db) => {
    // Capture exactly the persisted state a new process would find after a crash.
    image = db.serialize();
    return result;
  }});
  const {id} = await h.create();
  const key = randomUUID();
  await h.lab.advance(id,key);
  assert.ok(image);
  const recovered = fixture(t,{serialized:image});
  const r = recovered.lab.get(id);
  assert.equal(r.decisions[0].aiStatus,'UNKNOWN');
  assert.equal(r.books.A.modelFees,null);
  assert.equal(r.attempts,1);
  assert.equal(r.valid,0);
  assert.equal(r.books.A.orders.length,0);
  await recovered.lab.advance(id,key);
  await recovered.lab.tick();
  assert.equal(recovered.reads.length,0);
  recovered.set('2026-12-09');
  await recovered.lab.advance(id,randomUUID());
  assert.equal(recovered.calls.length,0);
  assert.equal(recovered.db.prepare('SELECT COUNT(*) AS n FROM pl_calls').get().n,1);
});

test('forward: a mismatched stock and a non-HKD ETF cannot enter either baseline', async t => {
  const h = fixture(t,{changeChart:data => {
    if (data.meta.symbol === directory[0]) data.meta.symbol = directory[1];
    if (data.meta.symbol === '2800.HK') data.meta.currency = 'USD';
  }});
  const {id} = await h.create();
  const r = await h.lab.advance(id,randomUUID());
  const invalid = getCatalog('hk','live').symbols[0];
  assert.ok(r.source.errors[invalid]);
  assert.equal(r.baseline.length,directory.length-1);
  assert.ok(!r.baseline.includes(invalid));
  assert.ok(!r.decisions[0].candidates.some(c => c.symbol === invalid));
  assert.equal(r.books.D,null);
  assert.equal(r.report.excess.D,null);
});

test('forward: a stale citation is rejected; verified HOLD receives the actual filled portfolio', async t => {
  let count = 0;
  const h = fixture(t,{respond:result => {
    count++;
    if (count === 1) result.targets[0].citations = ['0'.repeat(64)];
    if (count >= 3) result.targets = [];
    return result;
  }});
  const {id} = await h.create();
  const rejected = await h.lab.advance(id,randomUUID());
  assert.equal(rejected.decisions[0].aiStatus,'REJECTED');
  assert.equal(rejected.valid,0);
  assert.equal(rejected.books.A.orders.length,0);
  for (const day of ['2026-12-09','2026-12-10','2026-12-11']) {
    h.set(day);
    await h.lab.advance(id,randomUUID());
  }
  const r = h.lab.get(id), a = r.books.A;
  assert.deepEqual(r.decisions.map(d => d.aiStatus),['REJECTED','APPLIED','HOLD','HOLD']);
  assert.equal(r.valid,3);
  assert.equal(a.fills.length,1);
  assert.equal(a.modelFees,5);
  const {symbol} = a.fills[0], {portfolio} = h.calls.at(-1).input;
  assert.ok(portfolio.weights[symbol] > 0);
  assert.ok(Math.abs(portfolio.weights[symbol] - 100*a.positions[symbol].marketValue/a.nav) < 1e-8);
  assert.ok(Math.abs(portfolio.cashPct + portfolio.weights[symbol] - 100) < 1e-8);
});
