'use strict';
const {isDeepStrictEqual:equal}=require('node:util');
const {earlierDays,holdoutDays,archiveDays,extendedSymbols}=require('./profit-archive');
const {dayAt,screenChart,hash}=require('./profit-data');
const {readYahooChart,resolveStock}=require('./market-data-source');
const days=[...earlierDays(),...holdoutDays(),...archiveDays()];
const symbols=extendedSymbols.slice(0,12),proxy='02800',roster=[...symbols,proxy];
const sessions=new Set(days),columns=['open','high','low','close','volume'];
const lastSecond=Date.parse('9999-12-31T23:59:59+08:00')/1000;
const fail=code=>{throw Object.assign(new Error(code),{code});};
const inPeriod=d=>d>='2017-01-01'&&d<=days.at(-1);

function screen(symbol,{meta,timestamp,indicators}){
  if(meta?.currency!=='HKD')fail('CURRENCY_MISMATCH');
  if(!meta.exchangeName)fail(symbol===proxy?'PROXY_IDENTITY':'IDENTITY_MISMATCH');
  const quote=indicators?.quote?.[0];
  if(!Array.isArray(timestamp)||!timestamp.length||timestamp.length>3660||
     columns.some(k=>!Array.isArray(quote?.[k])||quote[k].length!==timestamp.length))fail('HISTORY_INVALID');
  // Check the *whole* response, including rows outside the study and across
  // chunk boundaries, before delegating identity and OHLC checks to V6.
  const bars=[],gaps=[],off=[];
  let last='';
  for(const t of timestamp){
    if(!Number.isSafeInteger(t)||t<=0||t>lastSecond)fail('HISTORY_INVALID');
    const date=dayAt(t*1000);
    if(date<=last)fail('HISTORY_INVALID');
    if(inPeriod(date)&&!sessions.has(date))off.push(date);
    last=date;
  }
  for(let i=0;i<timestamp.length;i+=500){
    const times=timestamp.slice(i,i+500);
    const part=Object.fromEntries(columns.map(k=>[k,quote[k].slice(i,i+500)]));
    let chunk;
    try{
      chunk=screenChart(symbol,{meta,timestamp:times,indicators:{quote:[part]}});
    }catch(e){
      if(e.code!=='NO_HISTORY')throw e;
      // A fully bad chunk must not erase good observations in the next one.
      chunk={bars:[],gaps:times.map(t=>dayAt(t*1000))};
    }
    for(const date of chunk.gaps)if(sessions.has(date))gaps.push(date);
    for(const bar of chunk.bars){
      if(!sessions.has(bar.date))continue;
      if(bar.volume>0)bars.push(bar);
      else gaps.push(bar.date);
    }
  }
  if(!bars.length)fail('NO_HISTORY');
  return {bars,gaps:gaps.sort(),off};
}

function sourceFor(bars,quarantine,offCalendar,receivedAt){
  const missing={};
  for(const symbol of roster){
    const present=new Set([...bars[symbol].map(b=>b.date),...(quarantine[symbol]||[])]);
    const absent=days.filter(d=>!present.has(d));
    if(absent.length)missing[symbol]=absent;
  }
  const count=symbols.reduce((sum,s)=>sum+bars[s].length,0);
  return {
    name:'Yahoo · 港股日线（价格口径）',currency:'HKD',interval:'1d',range:'10y',priceBasis:'provider-ohlc',
    start:days[0],end:days.at(-1),receivedAt,proxy:'02800 盈富基金（非指数）',
    coverage:count/(days.length*symbols.length),proxyCoverage:bars[proxy].length/days.length,
    missing,quarantine,offCalendar,
    notes:[
      '原目录前 12 只普通股向过去投射，有选样偏差。全部年份均已看过，仅用于历史诊断。',
      '沿用 V6.3 港股日历，保留半日市。缺价不补；量价异常及无有效成交量的日线隔离。',
      '采用供应方价格口径，不计股息，未独立核实拆并股及历史修订。基金表现可能偏离指数。',
    ],
  };
}

function freeze(value){
  if(value&&typeof value==='object'){
    for(const v of Object.values(value))freeze(v);
    Object.freeze(value);
  }
  return value;
}

async function readData({fetcher=globalThis.fetch,now=Date.now}={}){
  const bars={},quarantine={},offCalendar={};
  // One outstanding public read at most. Any failure, including a 429 on
  // the ETF, aborts the run without retries, substitutions or partial data.
  for(const symbol of roster){
    const provider=resolveStock('hk',symbol).providerSymbol;
    const result=screen(symbol,await readYahooChart(fetcher,provider,'1d','10y',now));
    bars[symbol]=result.bars;
    if(result.gaps.length)quarantine[symbol]=result.gaps;
    if(result.off.length)offCalendar[symbol]=result.off;
  }
  const source=sourceFor(bars,quarantine,offCalendar,now());
  return validateData({days,symbols,bars,proxy,source,digest:hash([source,days,symbols,bars,proxy])});
}

const record=v=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype;
const keysAre=(obj,keys)=>record(obj)&&Object.keys(obj).length===keys.length&&keys.every(k=>Object.hasOwn(obj,k));
const check=ok=>{if(!ok)fail('SNAPSHOT_INVALID');};
function checkExceptions(entries,offCalendar){
  check(record(entries));
  for(const [symbol,dates] of Object.entries(entries)){
    check(roster.includes(symbol)&&Array.isArray(dates)&&dates.length>0&&dates.length<=3660);
    let last='';
    for(const d of dates){
      check(typeof d==='string'&&d>last);
      if(offCalendar){
        check(/^\d{4}-\d\d-\d\d$/.test(d)&&inPeriod(d)&&!sessions.has(d));
        const time=Date.parse(d+'T00:00Z');
        check(Number.isFinite(time)&&dayAt(time)===d);
      }else check(sessions.has(d));
      last=d;
    }
  }
}

// The digest detects accidental edits, not provenance. Independently enforce
// the fixed schema and reconstruct the coverage and gaps from the actual rows.
function validateData(data){
  check(keysAre(data,['days','symbols','bars','proxy','source','digest']));
  const {bars,source,digest}=data;
  check(equal(data.days,days)&&equal(data.symbols,symbols)&&data.proxy===proxy);
  check(keysAre(bars,roster)&&record(source));
  const {quarantine,offCalendar,receivedAt}=source;
  check(Number.isSafeInteger(receivedAt)&&receivedAt>0&&receivedAt<=lastSecond*1000&&dayAt(receivedAt)>days.at(-1));
  checkExceptions(quarantine,false);
  checkExceptions(offCalendar,true);
  const fields=['date',...columns];
  for(const s of roster){
    const rows=bars[s],excluded=new Set(quarantine[s]);
    check(Array.isArray(rows)&&rows.length>0&&rows.length<=days.length);
    let last='';
    for(const b of rows){
      check(keysAre(b,fields)&&sessions.has(b.date)&&b.date>last&&!excluded.has(b.date));
      check([b.open,b.high,b.low,b.close].every(n=>Number.isFinite(n)&&n>0));
      check(b.low<=Math.min(b.open,b.close)&&b.high>=Math.max(b.open,b.close));
      check(Number.isSafeInteger(b.volume)&&b.volume>0);
      last=b.date;
    }
  }
  check(equal(source,sourceFor(bars,quarantine,offCalendar,receivedAt)));
  if(digest!==hash([source,days,symbols,bars,proxy]))fail('DIGEST_MISMATCH');
  return freeze(data);
}
module.exports={readData,validateData};
