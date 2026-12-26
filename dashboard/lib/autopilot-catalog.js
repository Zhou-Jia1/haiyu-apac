'use strict';

const {createHash}=require('node:crypto');
const {resolveStock}=require('./market-data-source');
const {createMarketService}=require('./market-service');
const {freezeMarket}=require('./mandate-model');
const {tradingSession}=require('./autopilot-calendar');

// Independently chosen identifiers of ordinary HKD shares, not a copy of the
// exchange's securities database or a list of option contracts. The stock-code
// column in HKEX circular OPS/CS/002/26, Appendix 1, verifies the underlying
// identities. No prices, option terms, classifications or exchange feed bundled.
const reference='https://www.hkex.com.hk/-/media/HKEX-Market/Services/Circulars-and-Notices/Participant-and-Members-Circulars/SEHK/2026/OPS_CS_002_26_e.pdf';
const stocks=[
  ['00001','长和'],['00002','中电控股'],['00003','香港中华煤气'],['00005','汇丰控股'],
  ['00388','香港交易所'],['00669','创科实业'],['00700','腾讯控股'],['00762','中国联通'],
  ['00883','中国海洋石油'],['00941','中国移动'],['00992','联想集团'],['01299','友邦保险'],
];
const synthetic=Array.from({length:12},(_,n)=>[String(9001+n).padStart(5,'0'),'模拟样本 '+(n+1)]);
const DAY=86400000, TTL=60000, MAX_CATALOG=64, MAX_READS=32, MAX_SHORTLIST=8;
const rule='hk-completed-21-close-return-20-sort-code-v1';
const dayAt=ms=>new Date(ms+8*3600000).toISOString().slice(0,10);
const stamp=x=>Number.isSafeInteger(x) && x>0 && x<8640000000000000-8*3600000;
const date=x=>typeof x==='string' && /^\d{4}-\d\d-\d\d$/.test(x) &&
  Number.isFinite(Date.parse(x+'T00:00:00Z')) && new Date(x+'T00:00:00Z').toISOString().slice(0,10)===x;
const failure=code=>Object.assign(new Error(code),{code});
const unique=a=>[...new Set(a)];
const lexical=(a,b)=>a<b?-1:a>b?1:0;

function getCatalog(mode,dataMode) {
  const demo=dataMode==='demo', supported=mode==='hk' && (demo || dataMode==='live');
  const members=(supported?(demo?synthetic:stocks):[]).map(([symbol,name])=>({symbol,name}));
  return {supported,mode,dataMode,currency:supported?'HKD':null,
    version:supported?(demo?'hk-demo-v1':'hk-ordinary-v1'):'unsupported',
    effectiveDate:supported?'2026-11-20':null,members,symbols:members.map(m=>m.symbol),
    source:supported?(demo?'DEMO · 本地确定性合成行情':'人工研究目录；身份参照港交所通告 OPS/CS/002/26 附录一正股代码'):null,
    sourceUrl:supported&&!demo?reference:null,
    scope:supported?(demo?'仅用于演示，模拟编号不代表对应上市证券':'香港主板 12 只港元普通股；非全市场，不含指数、基金及衍生品'):'本市场或数据模式未开放',
    changeLog:supported?[{date:'2026-11-20',change:demo?'新增 12 个本地模拟标的':'首版人工选入 12 个可向指定供应方核验的正股代码'}]:[]};
}

// Deliberately no dataMode argument and no dependency on environment settings.
// Calling this adapter cannot select a live backend. Reuse the service's actual
// demo OHLC generator: a date's price never depends on where the window starts.
async function demoDetail(mode,symbol,at) {
  if(mode!=='hk'||!synthetic.some(([s])=>s===symbol)||!stamp(at)) throw failure('INVALID_INSTRUMENT');
  const instrument={...resolveStock(mode,symbol),name:synthetic.find(([s])=>s===symbol)[1],origin:'demo'};
  const anchor=Date.parse(dayAt(at)+'T00:00:00Z');
  const market=createMarketService({dataMode:'demo', now:()=>anchor});
  const series=await market.history(mode,symbol);
  const bars=series.bars.filter(b=>tradingSession(mode,b.date)===true);
  if(!bars.length) throw failure('NO_COMPLETED_HISTORY');
  const source='DEMO',interval='1d',priceBasis='demo-synthetic';
  const id=createHash('sha256').update(JSON.stringify([instrument.id,source,interval,priceBasis,bars])).digest('hex');
  return {instrument,dataMode:'demo',quote:null,history:{id,source,interval,priceBasis,bars,
    receivedAt:at,returnedProviderSymbol:null,startDate:bars[0].date,endDate:bars.at(-1).date,
    count:bars.length,missingVolumeCount:0}};
}

// Scope cache and in-flight work to the supplied reader (thus its backing store
// and lifetime). At most two active reads and NO unbounded upstream wait queue.
const sources=new WeakMap();
function stateFor(read){
  if(!sources.has(read)) sources.set(read,{cache:new Map(),flights:new Map(),cooldown:new Map()});
  return sources.get(read);
}
const transient=new Set(['READ_NOT_AUTHORIZED','MARKET_READ_REVOKED','RATE_LIMITED','CENTER_BUSY','SCAN_LIMIT',
  'PROVIDER_TIMEOUT','PROVIDER_UNAVAILABLE','STORAGE_ERROR','CENTER_CLOSING','CENTER_DISABLED']);
const safeCodes=new Set([...transient,'INVALID_IDENTITY','HISTORY_VERSION_MISMATCH','SOURCE_TIME_INVALID','NO_COMPLETED_HISTORY',
  'MARKET_HISTORY_REVISED','NONOVERLAPPING_OR_OLDER_HISTORY',
  'DATA_MODE_MISMATCH','IDENTITY_MISMATCH','INVALID_ARGUMENT','INVALID_INSTRUMENT','INSTRUMENT_NOT_FOUND','HISTORY_INVALID',
  'INVALID_HISTORY','INVALID_QUOTE','QUOTE_UNTRUSTED','OUTDATED_QUOTE']);
function publicCode(e) {
  if(['MARKET_PERMISSION_REVOKED','MARKET_READ_REVOKED','NO_MARKET_AUTHORIZATION'].includes(e?.code)) return 'READ_NOT_AUTHORIZED';
  if(e?.status===429) return 'RATE_LIMITED';
  if(e?.status===403 || e?.status===401) return 'READ_NOT_AUTHORIZED';
  return safeCodes.has(e?.code)?e.code:'PROVIDER_UNAVAILABLE';
}
function immutable(s) {
  for(const b of s.bars) Object.freeze(b);
  Object.freeze(s.bars);Object.freeze(s.facts);if(s.incompleteBar)Object.freeze(s.incompleteBar);
  return Object.freeze(s);
}
async function load({read,canRead,mode,dataMode,symbol,at,now}){
  if(typeof read!=='function') throw failure('PROVIDER_UNAVAILABLE');
  const state=stateFor(read), scope=mode+':'+dataMode, key=scope+':'+symbol;
  const cached=state.cache.get(key);
  if(cached && at>=cached.at && at-cached.at<TTL && dayAt(at)===dayAt(cached.at)) return cached.snapshot;
  if(typeof canRead!=='function' || await canRead()!==true) throw failure('READ_NOT_AUTHORIZED');
  const cool=state.cooldown.get(scope);
  if(cool && at>=cool.at && at<cool.until) throw failure('RATE_LIMITED');
  if(state.flights.has(key)) return state.flights.get(key);
  if(state.flights.size>=2) throw failure('CENTER_BUSY');
  const flight=(async()=>{
    try {
      // Readers doing more than one upstream operation must repeat the same
      // live consent check between them (e.g. verify then fetch history).
      const detail=await read(mode,symbol,canRead);
      const t=now?now():at;
      if(!stamp(t)||t<at) throw failure('SOURCE_TIME_INVALID');
      const s=immutable(freezeMarket(detail,{mode,dataMode,symbol,at:t}));
      if(detail.attempts?.history?.ok===false) throw failure(publicCode(detail.attempts.history));
      if(state.cache.size>=MAX_CATALOG && !state.cache.has(key)) state.cache.delete(state.cache.keys().next().value);
      state.cache.set(key,{at:t,snapshot:s});
      return s;
    } catch(error) {
      const code=publicCode(error);
      if(code==='RATE_LIMITED') state.cooldown.set(scope,{at,until:Math.max(at+TTL,stamp(error?.retryAt)?error.retryAt:0)});
      throw failure(code);
    }
  })();
  state.flights.set(key,flight);
  try{return await flight;}finally{state.flights.delete(key);}
}

// The 20-session horizon is a shared date vector, not simply the last 21 rows
// of any length of calendar time. A missing session may mean a suspension.
function previousSessions(mode,before,calendar,n){
  if(!date(before)) return [];
  const result=[],end=Date.parse(before+'T00:00:00Z');
  for(let t=end-DAY;t>=end-90*DAY && result.length<n;t-=DAY){
    const d=new Date(t).toISOString().slice(0,10);
    let active;
    try{active=calendar(mode,d);}catch{break;}
    if(typeof active!=='boolean') break;
    if(active===true) result.unshift(d);
  }
  return result;
}
function scanSymbols(mode,values){
  if(!Array.isArray(values)) return [];
  return unique(values.slice(0,MAX_CATALOG).flatMap(s=>{
    try{return [resolveStock(mode,s).symbol];}catch{return [];}
  }));
}
function acceptedCatalog(c,mode,dataMode,symbols,at){
  return mode==='hk' && ['live','demo'].includes(dataMode) && c?.supported===true &&
    c.mode===mode && c.dataMode===dataMode && c.currency==='HKD' && typeof c.version==='string' && !!c.version &&
    date(c.effectiveDate) && c.effectiveDate<=dayAt(at) &&
    Array.isArray(c.symbols) && c.symbols.length>=9 && c.symbols.length<=MAX_CATALOG &&
    c.symbols.length===symbols.length && symbols.every((s,i)=>s===c.symbols[i]);
}
// Cached protection and live scans must agree on the validity of the whole
// directory, not just whether the symbol occurs in an unverified delivery.
function catalogMembership(c,mode,dataMode,at){
  const members=scanSymbols(mode,c?.symbols);
  return acceptedCatalog(c,mode,dataMode,members,at)?new Set(members):null;
}
async function scanCatalog({catalog,priority=[],required=[],read,mode,dataMode,at,canRead,now,
  maxChecks=MAX_READS,expectedAsOf,calendar=tradingSession}){
  if(!stamp(at)) throw failure('SOURCE_TIME_INVALID');
  const members=scanSymbols(mode,catalog?.symbols), mandatory=scanSymbols(mode,required);
  const valid=acceptedCatalog(catalog,mode,dataMode,members,at);
  // Retired holdings, pending orders and benchmark members are still observed.
  const queue=unique([...scanSymbols(mode,priority),...mandatory,...(valid?members:[])]);
  const limit=Number.isInteger(maxChecks)?Math.max(0,Math.min(MAX_READS,maxChecks)):0;
  const observations=new Map(), inputs={},errors={};
  let stopReason=null;
  for(let n=0;n<queue.length;n++){
    const symbol=queue[n];
    const stop=stopReason || (n>=limit?'SCAN_LIMIT':null);
    if(stop){observations.set(symbol,{status:'unchecked',reason:stop});errors[symbol]=stop;continue;}
    try {
      inputs[symbol]=await load({read,canRead,mode,dataMode,symbol,at,now});
      observations.set(symbol,{status:'checked'});
    }catch(err){
      const reason=publicCode(err);
      errors[symbol]=reason;
      observations.set(symbol,{status:transient.has(reason)?'unchecked':'rejected',reason});
      if(['READ_NOT_AUTHORIZED','MARKET_READ_REVOKED','RATE_LIMITED','CENTER_BUSY','CENTER_CLOSING','CENTER_DISABLED'].includes(reason)) stopReason=reason;
    }
  }
  const window=typeof calendar==='function'?previousSessions(mode,dayAt(at),calendar,21):[];
  const asOf=window.at(-1)??null, calendarOk=window.length===21 && (expectedAsOf===undefined || expectedAsOf===asOf);
  const hasMark=s=>!!s && s.fresh && !!asOf && s.asOf===asOf;
  const requiredUnavailable=mandatory.filter(s=>!hasMark(inputs[s]));
  const requiredInvalid=!Array.isArray(required) || required.some(s=>{
    try{return !mandatory.includes(resolveStock(mode,s).symbol);}catch{return true;}
  });
  const blockedReason=!valid?'CATALOG_UNAVAILABLE':!calendarOk?'CALENDAR_UNAVAILABLE':
    requiredInvalid?'INVALID_REQUIRED_SYMBOL':mandatory.length>MAX_SHORTLIST?'REQUIRED_OVERFLOW':null;
  const rejected=[],unchecked=[],ranking=[];
  // Keep coverage counts correct even for a malformed delivery (mixed venues,
  // duplicates). Such a list is never used for discovery; descriptions remain
  // bounded and inert, including when the input contains oversized garbage.
  const deliveredCount=Array.isArray(catalog?.symbols)?catalog.symbols.length:0;
  if(!valid && Array.isArray(catalog?.symbols)){
    for(const code of catalog.symbols.slice(0,MAX_CATALOG))
      unchecked.push({symbol:typeof code==='string' && /^[A-Za-z0-9.]{1,24}$/.test(code)?code:null,reason:'CATALOG_UNAVAILABLE'});
  }
  for(const symbol of members){
    const row=observations.get(symbol),s=inputs[symbol];
    if(!valid){errors[symbol]='CATALOG_UNAVAILABLE';continue;}
    if(!row || row.status==='unchecked'){
      const reason=row?.reason??'SCAN_LIMIT';
      unchecked.push({symbol,reason});errors[symbol]=reason;continue;
    }
    let reason=row.reason;
    if(!reason && !s) reason='NO_COMPLETED_HISTORY';
    if(!reason && !window.length) reason='CALENDAR_UNAVAILABLE';
    if(!reason && !s.fresh && s.bars.length>=2) reason='STALE_HISTORY';
    if(!reason && s.asOf!==asOf) reason='NOT_COMPARABLE';
    if(!reason && s.bars.length<21) reason='SHORT_HISTORY';
    if(!reason && !calendarOk) reason='CALENDAR_UNAVAILABLE';
    if(!reason && !window.every((d,n)=>s.bars[s.bars.length-21+n].date===d)) reason='NOT_COMPARABLE';
    if(!reason && s.bars.at(-1).volume===null) reason='MISSING_VOLUME';
    if(!reason && s.bars.at(-1).volume<=0) reason='ZERO_VOLUME';
    if(!reason && (!s.fresh || !Number.isFinite(s.facts.return20dPct))) reason='STALE_HISTORY';
    if(reason){rejected.push({symbol,reason});errors[symbol]=reason;}
    // Use the full ratio for ordering; the compact public model fact rounds
    // its displayed return and must not accidentally create a ranking tie.
    else ranking.push({symbol,return20dPct:(s.bars.at(-1).close/s.bars.at(-21).close-1)*100});
  }
  ranking.sort((a,b)=>b.return20dPct-a.return20dPct || lexical(a.symbol,b.symbol));
  ranking.forEach((r,i)=>{r.rank=i+1;});
  const eligible=ranking.map(r=>r.symbol);
  const selected=mandatory.length>MAX_SHORTLIST || requiredInvalid?[]:unique([...mandatory,...eligible]).slice(0,MAX_SHORTLIST);
  const selection=selected.map(symbol=>({symbol,reason:mandatory.includes(symbol)?'REQUIRED_POSITION_OR_ORDER':'TOP_20D_RETURN'}));
  const report={catalogVersion:catalog?.version??null,effectiveDate:catalog?.effectiveDate??null,
    catalogSymbols:members,mode,dataMode,ruleVersion:rule,asOf,window,blockedReason,stopReason,requiredUnavailable,
    catalogCount:deliveredCount,checkedCount:valid?members.length-unchecked.length:0,uncheckedCount:valid?unchecked.length:deliveredCount,
    eligibleCount:eligible.length,rejectedCount:rejected.length,selected,selection,ranking,unchecked,rejected,
    notSelected:ranking.filter(r=>!selected.includes(r.symbol)).map(r=>({...r,reason:blockedReason||'SHORTLIST_FULL'})),
    outsideCatalog:queue.filter(s=>!members.includes(s)).map(symbol=>({symbol,...observations.get(symbol)}))};
  return {inputs,errors,selected,eligible,report};
}

module.exports={getCatalog,scanCatalog,demoDetail,catalogMembership};
