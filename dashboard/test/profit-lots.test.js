'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {sessions}=require('../lib/profit-data');
const {defaultPolicy:policy}=require('../lib/profit-engine');
const {runWindow,prices}=require('../lib/profit-cadence');
const {auditLots}=require('../lib/profit-lots');

const days=sessions('2026-05-04','2026-06-30');
const close=(a,b)=>assert.ok(Math.abs(a-b)<1e-8,a+' != '+b);
const bar=(date,open)=>({date,open,low:open,high:open,close:open,volume:1000000});
const data={days,symbols:['00001'],proxy:'02800',bars:{
  '00001':days.map((d,i)=>bar(d,10+i)),
  '02800':days.map((d,i)=>bar(d,50+i)),
}};
const range={start:1,end:22};
const context=()=>({...range,days,quotes:prices(data),proxy:data.proxy});
function fill(i,qty,side){
  const open=10+i,slippage=qty*open*0.0005;
  return {symbol:'00001',date:days[i],day:days[i-1],side,kind:'STRATEGY',open,qty,slippage,
    fee:(qty*open+(side==='buy'?slippage:-slippage))*0.001};
}
function book(fills){
  const sum=k=>fills.reduce((s,f)=>s+f[k],0);
  const fees=sum('fee'),slippage=sum('slippage');
  const gross=fills.reduce((p,f)=>p+(f.side==='buy'?-1:1)*f.open*f.qty,0);
  return {policy,state:'SETTLED',fills,fees,slippage,netNav:policy.capital+gross-fees-slippage};
}
test('partial fills split both costs by quantity and reconcile to the original book',()=>{
  const b=book([fill(2,6,'buy'),fill(8,4,'buy'),fill(9,7,'sell'),fill(20,3,'sell')]);
  const original=structuredClone(b);
  const {lots,summary:s}=auditLots(b,context());
  assert.deepEqual(b,original);
  assert.deepEqual(lots.map(l=>[l.buyDate,l.sellDate,l.qty]),[
    [days[2],days[9],6],[days[8],days[9],1],[days[8],days[20],3]]);
  close(lots[1].fees,b.fills[1].fee/4+b.fills[2].fee/7);
  close(lots[1].slippage,b.fills[1].slippage/4+b.fills[2].slippage/7);
  close(s.pricePnl,79);
  close(s.netPnl,b.netNav-policy.capital);
  close(s.fees,b.fees);
  close(s.slippage,b.slippage);
  close(lots[0].proxyPnl,72*(59/52-1));
  close(s.proxyPnl+s.relativePnl,s.pricePnl);
  assert.equal(s.firstBuy,days[2]);
  assert.equal(s.entryLag,0);
  assert.equal(s.missedProxyPct,0);
});
test('three independent five-session price shifts use both costs and never cross entry/exit bounds',()=>{
  const b=book([fill(8,10,'buy'),fill(20,10,'sell')]);
  const {lots:[l],summary:s}=auditLots(b,context());
  close(l.earlyBuy,50*1.0005*1.001);
  close(l.lateBuy,-50*1.0005*1.001);
  close(l.lateSell,50*0.9995*0.999);
  close(s.missedProxyPct,100*(58/52-1));
  assert.equal(s.entryLag,6);
  const {lots:[x]}=auditLots(book([fill(2,10,'buy'),fill(7,10,'sell')]),context());
  assert.equal(x.earlyBuy,null);
  assert.equal(x.lateBuy,null);
  const {lots:[y]}=auditLots(book([fill(10,10,'buy'),fill(23,10,'sell')]),context());
  assert.equal(y.lateSell,null);
});
test('missing proxy and shifted opens do not become zeroes or nearest available prices',()=>{
  const c=context();
  delete c.quotes[8]['02800'];
  delete c.quotes[3]['00001'];
  c.quotes[25]['00001'].volume=0;
  const {lots:[l],summary:s}=auditLots(book([fill(8,10,'buy'),fill(20,10,'sell')]),c);
  for(const v of [l.earlyBuy,l.lateSell,l.proxyPnl,l.relativePnl,s.proxyPnl,s.relativePnl,s.missedProxyPct])assert.equal(v,null);
  assert.equal(s.shifts.earlyBuy.measured,0);
  assert.equal(s.shifts.earlyBuy.delta,null);
  assert.equal(s.shifts.lateBuy.measured,1);
});
test('open, empty and invalid books are distinguished',()=>{
  assert.equal(auditLots({state:'EXITING'},{}),null);
  const flat=auditLots(book([]),context());
  assert.deepEqual(flat.lots,[]);
  assert.equal(flat.summary.firstBuy,null);
  assert.equal(flat.summary.netPnl,0);
  assert.throws(()=>auditLots(book([fill(3,1,'sell')]),context()),/UNMATCHED/);
  assert.throws(()=>auditLots(book([fill(3,1,'buy')]),context()),/UNMATCHED/);
  assert.throws(()=>auditLots({...book([]),netNav:99990},context()),/MISMATCH/);
});
test('optional trace uses the existing book and does not change the default replay',()=>{
  const f=days.map((date,i)=>({date,regime:'up',targets:i?{}:{'00001':10}}));
  const args=[data,[{frames:f,phase:0}],range,policy,prices(data)];
  const original=runWindow(...args);
  const trace=runWindow(...args,{trace:true});
  const {book:b,...run}=trace.runs[0];
  assert.ok(b.fills.length);
  assert.deepEqual(run,original.runs[0]);
  close(auditLots(b,context()).summary.netPnl,run.result.pnl);
});
