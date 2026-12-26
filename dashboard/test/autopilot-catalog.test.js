'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {resolveStock}=require('../lib/market-data-source');
const {getCatalog,scanCatalog,demoDetail}=require('../lib/autopilot-catalog');

const at=Date.parse('2026-11-25T10:31:00Z');
const catalog=getCatalog('hk','demo');
const [a,b,c,d,e,f,g,h,i,j,k,l]=catalog.symbols;
const outside='08888';
const days=[];
for(let t=at-50*86400000;t<at;t+=86400000){
  const date=new Date(t);
  if (![0,6].includes(date.getUTCDay())) days.push(date.toISOString().slice(0,10));
}
const asOf=days.at(-1);
function raw(symbol,{rate=0.01,dates=days.slice(-22),volume=500,dataMode='demo'}={}) {
  const item=resolveStock('hk',symbol);
  const bars=dates.map((date,n)=>{
    const close=Number((50*(1+n*rate)).toFixed(8));
    return {date,open:close,high:close,low:close,close,volume:n===dates.length-1?volume:500};
  });
  const [origin,source,priceBasis,returnedProviderSymbol]=dataMode==='live'?
    ['verified','Yahoo','provider-ohlc',item.providerSymbol]:['demo','DEMO','demo-synthetic',null];
  const id=createHash('sha256').update(JSON.stringify([item.id,source,'1d',priceBasis,bars])).digest('hex');
  return {dataMode,instrument:{...item,origin},history:{id,bars,source,priceBasis,returnedProviderSymbol,
    interval:'1d',receivedAt:at,startDate:dates[0],endDate:dates.at(-1),count:dates.length,
    missingVolumeCount:bars.filter(x=>x.volume===null).length}};
}
const scan=(over={})=>scanCatalog({catalog,mode:'hk',dataMode:'demo',priority:[],required:[],
  canRead:()=>true,read:(_,s)=>raw(s),at,...over});

test('live research list is versioned, source-verifiable, distinct from demo, and not an all-exchange claim',()=>{
  const live=getCatalog('hk','live');
  for(const x of [live,catalog]){
    assert.ok(x.supported && x.symbols.length>8 && x.version && x.effectiveDate && x.changeLog.length);
    assert.equal(new Set(x.symbols).size,x.symbols.length);
    assert.ok(x.members.every((m,n)=>m.name && m.symbol===x.symbols[n] && resolveStock('hk',m.symbol).currency==='HKD'));
  }
  assert.match(live.sourceUrl,/^https:\/\/www\.hkex\.com\.hk\//);
  assert.match(catalog.source,/DEMO/i);assert.notEqual(live.version,catalog.version);
  assert.ok(!live.symbols.some(s=>catalog.symbols.includes(s)));
  for(const mode of ['cn','jp','kr','fusion']) assert.equal(getCatalog(mode,'live').supported,false);
  assert.equal(getCatalog('hk','other').supported,false);
});

test('local demo fixture reuses stable daily bars, identifies simulation only and never impersonates live equities',async()=>{
  const one=await demoDetail('hk',a,at);
  const two=await demoDetail('hk',a,at+86400000);
  assert.equal(one.history.source,'DEMO');assert.equal(one.history.returnedProviderSymbol,null);
  const common=one.history.bars.at(-2);
  assert.deepEqual(common,two.history.bars.find(x=>x.date===common.date));
  await assert.rejects(async()=>demoDetail('hk','00700',at));
  const real=getCatalog('hk','live');
  const result=await scan({catalog:real,dataMode:'live',read:()=>one});
  assert.equal(result.eligible.length,0);
  assert.ok(result.report.rejected.every(r=>r.reason==='INVALID_IDENTITY'));
  const cold=await scan({read:(m,s)=>demoDetail(m,s,at)});
  assert.equal(cold.eligible.length,12);assert.equal(cold.selected.length,8);
  assert.equal(cold.report.asOf,asOf);
});

test('rank on 21 completed closes at a common window; deterministic ties; required always occupy first slots',async()=>{
  const calls=[];
  const opts={
    [a]:{rate:0.04},[b]:{rate:0.04},[c]:{rate:0.05},[d]:{volume:0},
    [e]:{volume:null},[f]:{dates:days.slice(-20)},[g]:{dates:days.slice(-23,-1)},
    [h]:{dates:[...days.slice(-23,-10),...days.slice(-9)]}
  };
  const read=(_,s)=>{calls.push(s);return raw(s,opts[s]);};
  const x=await scan({read,priority:[d,outside,l],required:[d,outside],expectedAsOf:asOf});
  assert.deepEqual(calls.slice(0,3),[d,outside,l]);assert.equal(calls.length,13);
  assert.deepEqual(x.eligible,[c,a,b,i,j,k,l]);assert.deepEqual(x.selected,[d,outside,c,a,b,i,j,k]);
  assert.equal(x.inputs[outside].asOf,asOf);assert.equal(x.inputs[d].bars.at(-1).volume,0);
  assert.deepEqual(x.report.requiredUnavailable,[]);
  assert.deepEqual([x.report.catalogCount,x.report.checkedCount,x.report.eligibleCount,x.report.rejectedCount,x.report.uncheckedCount],[12,12,7,5,0]);
  assert.equal(x.errors[d],'ZERO_VOLUME');assert.equal(x.errors[e],'MISSING_VOLUME');
  assert.equal(x.errors[f],'SHORT_HISTORY');assert.equal(x.errors[g],'NOT_COMPARABLE');assert.equal(x.errors[h],'NOT_COMPARABLE');
  assert.deepEqual(x.report.selection.slice(0,3).map(r=>r.reason),['REQUIRED_POSITION_OR_ORDER','REQUIRED_POSITION_OR_ORDER','TOP_20D_RETURN']);
});

test('missing, stale and conflicting histories are not tradeable; forced slot with no mark is flagged',async()=>{
  const bogus=raw(b);bogus.history.bars[0].volume=999;
  const curr=raw(c);curr.instrument.currency='USD';
  const bad=raw(e);bad.instrument.mode='jp';
  const results=await scan({required:[a,f],read:(_,s)=>{
    if(s===a) return {...raw(s),history:null};
    if(s===b) return bogus;if(s===c) return curr;if(s===e) return bad;
    if(s===f) return raw(s,{dates:days.slice(-30,-8)});
    return raw(s);
  }});
  assert.equal(results.errors[a],'NO_COMPLETED_HISTORY');assert.equal(results.errors[b],'HISTORY_VERSION_MISMATCH');
  assert.equal(results.errors[c],'INVALID_IDENTITY');assert.equal(results.errors[e],'INVALID_IDENTITY');
  assert.equal(results.errors[f],'STALE_HISTORY');
  assert.deepEqual(results.report.requiredUnavailable,[a,f]);
  assert.deepEqual(results.selected.slice(0,2),[a,f]);assert.ok(!results.eligible.includes(f));
  assert.ok(!results.inputs[a] && !results.inputs[b]);assert.ok(results.inputs[f]);
});

test('bounded serial scan distinguishes rate limited and unchecked from examined and rejected; consent is checked per request',async()=>{
  let n=0;
  const read=async(_,s)=>{n++;if(n===2) throw Object.assign(new Error('private transport details'),{code:'RATE_LIMITED'});return raw(s);};
  const x=await scan({read});assert.equal(n,2);
  assert.equal(x.report.checkedCount,1);assert.equal(x.report.uncheckedCount,11);assert.equal(x.report.rejectedCount,0);
  assert.equal(x.report.unchecked[0].reason,'RATE_LIMITED');
  const again=await scan({read});assert.equal(n,2);assert.equal(again.report.uncheckedCount,11);
  let m=0;const auth=await scan({read:(_,s)=>{m++;return raw(s);},canRead:()=>m<2});
  assert.equal(m,2);assert.equal(auth.report.uncheckedCount,10);assert.equal(auth.report.unchecked[0].reason,'READ_NOT_AUTHORIZED');
  const limited=await scan({maxChecks:2});assert.equal(limited.report.checkedCount,2);
  assert.ok(limited.report.unchecked.every(r=>r.reason==='SCAN_LIMIT'));
});

test('whole catalog invalidation never prevents refreshing an old holding, but admits no new candidates',async()=>{
  for(const wrong of [{...catalog,dataMode:'live'},null,{...catalog,symbols:[...catalog.symbols,'7203.T']},
    {...catalog,effectiveDate:'2026-11-26'},{...catalog,effectiveDate:null}]){
    const seen=[];const out=await scan({catalog:wrong,required:[outside],priority:[outside],read:(_,s)=>{seen.push(s);return raw(s);}});
    assert.deepEqual(seen,[outside]);assert.deepEqual(out.eligible,[]);
    assert.equal(out.inputs[outside].symbol,outside);assert.equal(out.report.blockedReason,'CATALOG_UNAVAILABLE');
    assert.equal(out.report.uncheckedCount,wrong?.symbols?.length??0);
  }
  const overflow=await scan({required:catalog.symbols.slice(0,9)});
  assert.deepEqual(overflow.selected,[]);assert.equal(overflow.report.blockedReason,'REQUIRED_OVERFLOW');
});

test('current unconfirmed bar never enters ranking; immutable snapshots survive revision and cache expiry',async()=>{
  const today='2026-11-25', dates=[...days,today];
  let captures=0, rev=0,clock=at;
  const read=(_,s)=>{
    captures++;const detail=raw(s,{dates,rate:rev?0.03:0.01});detail.history.receivedAt=clock;return detail;
  };
  const run=(options={})=>scan({read,at:clock,now:()=>clock+1,maxChecks:1,...options});
  const first=await run();assert.deepEqual(first.eligible,[a]);assert.equal(first.report.asOf,asOf);
  const one=first.inputs[a],id=one.historyId;
  assert.equal(one.incompleteBar.date,today);assert.equal(one.bars.at(-1).date,asOf);
  assert.throws(()=>{one.bars[0].close=0;},TypeError);
  clock+=30000;rev++;
  const cached=await run({canRead:()=>false});
  assert.equal(captures,1);assert.equal(cached.inputs[a].historyId,id);
  clock+=60000;const updated=await run();
  assert.equal(captures,2);assert.notEqual(updated.inputs[a].historyId,id);assert.equal(one.historyId,id);
  const flagged=await scan({read:()=>{throw Object.assign(new Error('private'),{code:'MARKET_HISTORY_REVISED'});},maxChecks:1});
  assert.equal(flagged.report.rejected[0].reason,'MARKET_HISTORY_REVISED');assert.equal(flagged.inputs[a],undefined);
});

test('concurrent reader coalesces same symbol, bounds different flights and passes live consent to multistep adapters',async()=>{
  let release,n=0,max=0,active=0;const hold=new Promise(r=>{release=r;});
  const read=async(_,s,allowed)=>{
    assert.equal(allowed(),true);n++;active++;max=Math.max(active,max);
    await hold;active--;return raw(s);
  };
  const pending=[a,a,b,c].map(s=>scan({read,priority:[s],maxChecks:1}));
  await new Promise(resolve=>setImmediate(resolve));assert.equal(n,2);
  release();const [one,same,two,busy]=await Promise.all(pending);
  assert.equal(max,2);assert.equal(same.inputs[a],one.inputs[a]);assert.ok(two.inputs[b]);
  assert.equal(busy.report.unchecked.find(r=>r.symbol===c).reason,'CENTER_BUSY');
  const revoked=await scan({read:()=>{throw Object.assign(new Error('private'),{code:'MARKET_PERMISSION_REVOKED'});}});
  assert.equal(revoked.report.uncheckedCount,12);assert.equal(revoked.report.stopReason,'READ_NOT_AUTHORIZED');
});

test('known HK holidays excluded from DEMO; no ranking on unknown or conflicting exchange calendars',async()=>{
  const detail=await demoDetail('hk',a,at);
  assert.ok(!detail.history.bars.some(b=>b.date==='2026-10-19'));
  for(const calendar of [()=>null,()=>{throw new Error('no calendar');}]){
    const x=await scan({calendar});assert.equal(x.report.blockedReason,'CALENDAR_UNAVAILABLE');assert.deepEqual(x.eligible,[]);
  }
  const wrong=await scan({expectedAsOf:days.at(-2)});
  assert.equal(wrong.report.blockedReason,'CALENDAR_UNAVAILABLE');assert.deepEqual(wrong.eligible,[]);
});
