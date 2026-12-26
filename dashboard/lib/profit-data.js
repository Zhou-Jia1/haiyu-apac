'use strict';
const {createHash}=require('node:crypto');
const {getCatalog,demoDetail}=require('./autopilot-catalog');
const {resolveStock,yahooBars,verifyMeta}=require('./market-data-source');
const {freezeMarket}=require('./mandate-model');
const {tradingSession}=require('./autopilot-calendar');

const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const dayAt=ms=>new Date(ms+28800000).toISOString().slice(0,10);
const shift=(date,n)=>new Date(Date.parse(date)+n*86400000).toISOString().slice(0,10);
const fail=code=>{throw Object.assign(new Error(code),{code});};
function sessions(first,last){
  if(tradingSession('hk',first)==null||tradingSession('hk',last)==null)fail('CALENDAR_UNAVAILABLE');
  const out=[];
  for(let d=first;d<=last;d=shift(d,1))if(tradingSession('hk',d))out.push(d);
  return out;
}
function verifyProxy(chart){
  const meta=chart?.meta;
  if(meta?.symbol!=='2800.HK'||meta.instrumentType!=='ETF'||meta.currency!=='HKD'||
     !['HKG','HKEX'].includes(meta.exchangeName))fail('PROXY_IDENTITY');
}
function proxyBars(chart){verifyProxy(chart);return yahooBars({exchange:'HKEX'},chart);}
// Identity, ordering and column defects invalidate the whole batch. Only an
// unambiguous date with an unusable quote may be quarantined in the lab.
function screenChart(symbol,chart){
  if(symbol==='02800')verifyProxy(chart);else verifyMeta(resolveStock('hk',symbol),chart?.meta);
  const q=chart?.indicators?.quote?.[0],ts=chart?.timestamp;
  if(chart.meta.dataGranularity!=='1d'||!Array.isArray(ts)||!ts.length||ts.length>500||
     ['open','close','high','low','volume'].some(k=>!Array.isArray(q?.[k])||q[k].length!==ts.length))fail('HISTORY_INVALID');
  let last='';
  const gaps=[],bars=[];
  for(const [i,t] of ts.entries()){
    if(!Number.isSafeInteger(t)||t<1||t>8640000000000)fail('HISTORY_INVALID');
    const d=dayAt(t*1000);
    if(d<=last)fail('HISTORY_INVALID');
    last=d;
    const row=Object.fromEntries(['open','high','low','close','volume'].map(k=>[k,[q[k][i]]]));
    try{
      bars.push(...yahooBars({exchange:'HKEX'},{meta:chart.meta,timestamp:[t],indicators:{quote:[row]}}));
    }catch(e){if(e.code!=='HISTORY_INVALID')throw e;gaps.push(d);}
  }
  if(!bars.length)fail('NO_HISTORY');
  return {bars,gaps};
}
function cleanEvents(events,symbols,at){
  if(!Array.isArray(events)||events.length<1||events.length>200)fail('INVALID_ARGUMENT');
  return events.map(e=>{
    if(!e||Object.keys(e).sort().join()!=='kind,publishedAt,source,symbol,value'||
       !symbols.includes(e.symbol)||typeof e.source!=='string'||!/^[\p{L}\d _.-]{1,64}$/u.test(e.source)||
       !e.source.trim()||!Number.isSafeInteger(e.publishedAt)||e.publishedAt<=0||e.publishedAt>at||
       !['sector','fundamentals','news','flow','filing'].includes(e.kind)||
       (e.kind==='sector'?typeof e.value!=='string'||!/^[\p{L}\d]{1,24}$/u.test(e.value):
        !Number.isFinite(e.value)||Math.abs(e.value)>1))fail('INVALID_ARGUMENT');
    return {...e,receivedAt:at};
  });
}
async function fetchStock(symbol,market,now,quarantine){
  const instrument={...resolveStock('hk',symbol),origin:'verified'};
  const chart=await market.profitChart(instrument.providerSymbol);
  const screened=screenChart(symbol,chart);
  if(screened.gaps.length)quarantine[symbol]=screened.gaps;
  const h={bars:screened.bars,source:'Yahoo',interval:'1d',priceBasis:'provider-ohlc',
    receivedAt:now(),returnedProviderSymbol:chart.meta.symbol};
  const {source,interval,priceBasis,bars}=h;
  return {dataMode:'live',instrument,history:{...h,
    id:hash([instrument.id,source,interval,priceBasis,bars]),count:bars.length,
    startDate:bars[0].date,endDate:bars.at(-1).date,missingVolumeCount:bars.filter(b=>b.volume==null).length}};
}
async function readUniverse({dataMode,market,now=Date.now,allowed=()=>true}){
  const catalog=getCatalog('hk',dataMode),{symbols}=catalog;
  if(!catalog.supported)fail('INVALID_MODE');
  const demo=dataMode==='demo',at=now(),today=dayAt(at);
  const snapshots={},errors={},bars={},quarantine={};
  // Keep the order independent of network completion. No roster selection by future availability.
  for(const symbol of symbols){
    if(!allowed())fail('STOPPED');
    try{
      const detail=demo?await demoDetail('hk',symbol,at):await fetchStock(symbol,market,now,quarantine);
      const snap=freezeMarket(detail,{mode:'hk',symbol,dataMode,at:now()});
      snapshots[symbol]=snap;bars[symbol]=snap.bars;
    }catch(e){
      if(e.code==='RATE_LIMITED')throw e;
      errors[symbol]=e.code||'NO_HISTORY';bars[symbol]=[];
    }
  }
  if(!Object.keys(snapshots).length)fail('NO_HISTORY');
  let proxy=null;
  if(!demo&&allowed()){
    try{
      const {bars:raw,gaps}=screenChart('02800',await market.profitChart('2800.HK'));
      if(gaps.length)quarantine['02800']=gaps;
      if(raw.at(-1).date>today)fail('SOURCE_TIME_INVALID');
      bars['02800']=raw.filter(b=>b.date<today);
      if(bars['02800'].length)proxy='02800';
    }catch(e){
      if(e.code==='RATE_LIMITED')throw e;
      errors['02800']='PROXY_UNAVAILABLE';
    }
  }
  const start=Object.values(snapshots).map(s=>s.bars[0].date).sort()[0];
  const days=sessions(start<'2026-01-01'?'2026-01-01':start,shift(today,-1));
  if(days.length<2)fail('NO_HISTORY');
  const dates=new Set(days);
  let count=0;
  for(const s of Object.keys(bars)){
    bars[s]=bars[s].filter(b=>dates.has(b.date));
    if(s!==proxy)count+=bars[s].length;
  }
  const coverage=count/(symbols.length*days.length);
  const source={name:demo?'DEMO · 合成日线':'Yahoo · 港股日线（价格口径）',
    start:days[0],end:days.at(-1),proxy:proxy?'02800 盈富基金（非指数）':null,
    coverage,errors,quarantine,catalog:catalog.version,effectiveDate:catalog.effectiveDate,
    notes:[catalog.scope,'价格口径，不含分红；分数股模拟，费用为假设值。',
      ...Object.entries(quarantine).map(([s,dates])=>s+' 异常行情已隔离：'+dates.join('、')),
      ...(!proxy?['没有可验证的市场代理，D 组不参与。']:['跟踪基金表现可能偏离恒生指数。'])]};
  return {symbols,days,bars,snapshots,source,proxy,receivedAt:now(),digest:hash([source,symbols,bars])};
}
function appendHistory(prior,next){
  const through=prior.days.at(-1),end=next.days.at(-1);
  if(end<=through)fail('NO_NEW_SESSION');
  const extra=sessions(shift(through,1),end);
  if(extra[0]<next.days[0])fail('HISTORY_GAP');
  let revised=false;
  const days=prior.days.concat(extra),bars={};
  for(const symbol of new Set([...Object.keys(prior.bars),...Object.keys(next.bars)])){
    const old=prior.bars[symbol]||[],fresh=next.bars[symbol]||[];
    const byDate=new Map(fresh.map(b=>[b.date,b]));
    if(old.some(b=>byDate.has(b.date)&&hash(byDate.get(b.date))!==hash(b)))revised=true;
    bars[symbol]=old.concat(fresh.filter(b=>b.date>through));
  }
  return {...next,bars,days,revised,digest:hash([prior.digest,next.digest,days,bars])};
}
module.exports={readUniverse,sessions,cleanEvents,dayAt,shift,hash,proxyBars,screenChart,appendHistory};
