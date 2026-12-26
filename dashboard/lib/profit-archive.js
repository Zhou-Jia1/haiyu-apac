'use strict';
// Bounded retrospective research only. Do not extend the workbench calendar
// or change the live catalog when replaying the pre-registered comparison.
const {dayAt,shift,hash,screenChart}=require('./profit-data');
const {readYahooChart,resolveStock,verifyMeta}=require('./market-data-source');
const {createMarketReadControl}=require('./market-read-control');

const PROXY='02800';
const extendedSymbols=Object.freeze([
  // Snapshot hk-ordinary-v1 too: a later live-catalog update must not rewrite this experiment.
  '00001','00002','00003','00005','00388','00669','00700','00762','00883','00941','00992','01299',
  '00006','00011','00012','00016','00017','00019','00027','00066','00101','00175','00267','00288',
]);
const circulars='https://www.hkex.com.hk/-/media/HKEX-Market/Services/Circulars-and-Notices/Participant-and-Members-Circulars/SEHK/';
const weather='https://www.hkex.com.hk/News/Market-Communications/';
const diagnostic={
  start:'2024-01-01',end:'2026-12-11',
  calendarSources:[
    circulars+'2023/cc_SEHK_CT_079_2023.pdf',
    circulars+'2024/cc_SEHK_CT_063_2024.pdf',
    circulars+'2025/cc_SEHK_CT_075_2025.pdf',
    weather+'2024/2409062news?sc_lang=en',
  ],
  note:'按港交所证券市场假期表保留半日市，另扣除 2024-09-06 台风全天停市。缺价不补。',
};
const holdout={
  start:'2022-01-01',end:'2023-12-31',
  calendarSources:[
    'https://www.hkex.com.hk/eng/prod/dataprod/Documents/21-06-04%20Hong%20Kong%20Securities%20and%20Derivatives%20Markets%20Holiday%20Schedule%20for%20Year%202022.pdf',
    circulars+'2022/ce_SEHK_CT_058_2022.pdf',
    weather+'2023/2307172news?sc_lang=en',
    weather+'2023/2309012news?sc_lang=en',
    weather+'2023/2309083news?sc_lang=en',
  ],
  note:'按港交所证券市场假期表保留半日市，另扣除 2023-07-17、2023-09-01、2023-09-08 恶劣天气全天停市。缺价不补。',
};
const earlier={
  start:'2017-01-01',end:'2021-12-31',
  calendarSources:[
    circulars+'2016/ct01716e',
    'https://www.info.gov.hk/gia/general/201705/05/P2017050500287p.htm',
    'https://www.info.gov.hk/gia/general/201805/11/P2018050800722.htm',
    'https://www.info.gov.hk/gia/general/201905/17/P2019050800693.htm',
    'https://www.hkex.com.hk/eng/prod/dataprod/Documents/HKEX%20Trading%20Calendar%202021.pdf',
    weather+'2017/1708232news?sc_lang=en',weather+'2020/2010132news?sc_lang=en',
    weather+'2021/2110132news?sc_lang=en',
    'https://www.hkex.com.hk/-/media/HKEX-Market/Market-Data/Statistics/Consolidated-Reports/HKEX-Fact-Book/HKEX-Fact-Book-2021/FB_2021.pdf#page=32',
  ],
  note:'保留半日市，扣除 2017-08-23、2020-10-13、2021-10-13 全天停市，缺价不补。',
};
const closures={
  '2017':new Set('01-02 01-30 01-31 04-04 04-14 04-17 05-01 05-03 05-30 08-23 10-02 10-05 12-25 12-26'.split(' ')),
  '2018':new Set('01-01 02-16 02-19 03-30 04-02 04-05 05-01 05-22 06-18 07-02 09-25 10-01 10-17 12-25 12-26'.split(' ')),
  '2019':new Set('01-01 02-05 02-06 02-07 04-05 04-19 04-22 05-01 05-13 06-07 07-01 10-01 10-07 12-25 12-26'.split(' ')),
  '2020':new Set('01-01 01-27 01-28 04-10 04-13 04-30 05-01 06-25 07-01 10-01 10-02 10-13 10-26 12-25'.split(' ')),
  '2021':new Set('01-01 02-12 02-15 04-02 04-05 04-06 05-19 06-14 07-01 09-22 10-01 10-13 10-14 12-27'.split(' ')),
  '2022':new Set('02-01 02-02 02-03 04-05 04-15 04-18 05-02 05-09 06-03 07-01 09-12 10-04 12-26 12-27'.split(' ')),
  '2023':new Set('01-02 01-23 01-24 01-25 04-05 04-07 04-10 05-01 05-26 06-22 07-17 09-01 09-08 10-02 10-23 12-25 12-26'.split(' ')),
  '2024':new Set('01-01 02-12 02-13 03-29 04-01 04-04 05-01 05-15 06-10 07-01 09-06 09-18 10-01 10-11 12-25 12-26'.split(' ')),
  '2025':new Set('01-01 01-29 01-30 01-31 04-04 04-18 04-21 05-01 05-05 07-01 10-01 10-07 10-29 12-25 12-26'.split(' ')),
  '2026':new Set('01-01 02-17 02-18 02-19 04-03 04-06 04-07 05-01 05-25 06-19 07-01 10-01 10-19 12-25'.split(' ')),
};
function tradingDays({start,end}){
  const days=[];
  for(let day=start;day<=end;day=shift(day,1)){
    const weekday=new Date(day).getUTCDay();
    if(weekday!==0&&weekday!==6&&!closures[day.slice(0,4)].has(day.slice(5)))days.push(day);
  }
  return days;
}
const archiveDays=()=>tradingDays(diagnostic);
const holdoutDays=()=>tradingDays(holdout);
const earlierDays=()=>tradingDays(earlier);

const fail=code=>{throw Object.assign(new Error(code),{code});};
const columns=['open','high','low','close','volume'];
const CHUNK=500, LAST_SECOND=Date.parse('9999-12-31T23:59:59+08:00')/1000;
function screenArchive(symbol,chart,sessions,period,isolated){
  const {meta,timestamp,indicators}=chart;
  if(meta&&meta.currency!=='HKD')fail('CURRENCY_MISMATCH');
  if(symbol!==PROXY){
    verifyMeta(resolveStock('hk',symbol),meta);
    if(!meta.exchangeName)fail('IDENTITY_MISMATCH');
  }else if(meta?.symbol!=='2800.HK'||meta.instrumentType!=='ETF'||!['HKG','HKEX'].includes(meta.exchangeName)){
    fail('PROXY_IDENTITY');
  }
  const quote=indicators?.quote?.[0];
  const maxRows=(period===earlier?10:5)*366;
  if(meta.dataGranularity!=='1d'||!Array.isArray(timestamp)||!timestamp.length||timestamp.length>maxRows||
     columns.some(k=>!Array.isArray(quote?.[k])||quote[k].length!==timestamp.length))fail('HISTORY_INVALID');

  // Timestamps and column alignment must be unambiguous before selecting rows.
  // V6.1 checked order across the whole response; V6.2 checks each period alone.
  const bars=[],gaps=[],offCalendar=[],rows=[];
  let last='';
  for(const [i,t] of timestamp.entries()){
    if(!Number.isSafeInteger(t)||t<=0||t>LAST_SECOND)fail('HISTORY_INVALID');
    const day=dayAt(t*1000);
    if(day>=period.start&&day<=period.end&&!sessions.has(day))offCalendar.push(day);
    if(isolated&&!sessions.has(day))continue;
    if(day<=last)fail('HISTORY_INVALID');
    last=day;
    rows.push(i);
  }
  for(let i=0;i<rows.length;i+=CHUNK){
    const indices=rows.slice(i,i+CHUNK);
    const times=indices.map(j=>timestamp[j]);
    const part=Object.fromEntries(columns.map(k=>[k,indices.map(j=>quote[k][j])]));
    let screened;
    try{
      screened=screenChart(symbol,{meta,timestamp:times,indicators:{quote:[part]}});
    }catch(e){
      if(e.code!=='NO_HISTORY')throw e;
      // All rows in just this chunk were unusable; other chunks may be valid.
      screened={bars:[],gaps:times.map(t=>dayAt(t*1000))};
    }
    for(const d of screened.gaps)if(sessions.has(d))gaps.push(d);
    for(const bar of screened.bars){
      if(!sessions.has(bar.date))continue;
      if(!(bar.volume>0))gaps.push(bar.date);
      else bars.push(bar);
    }
  }
  return {bars,gaps:gaps.sort(),offCalendar};
}

async function readBatch({fetcher=globalThis.fetch,now=Date.now}={},range='5y'){
  const reads=createMarketReadControl({
    now,transport:(s,interval,range)=>readYahooChart(fetcher,s,interval,range,now),
  });
  const batch=[];
  // Serial reads ensure a 429 never leaves another symbol queued or in flight.
  try{
    for(const symbol of [...extendedSymbols,PROXY]){
      const provider=symbol===PROXY?'2800.HK':resolveStock('hk',symbol).providerSymbol;
      try{
        batch.push({symbol,chart:await reads.read(provider,'1d',range)});
      }catch(e){
        if(!e.code||e.code==='RATE_LIMITED')throw e;
        batch.push({symbol,error:e.code});
      }
    }
  }finally{await reads.close();}
  return batch;
}
function buildArchive(batch,period,periodName){
  const days=tradingDays(period),sessions=new Set(days),symbols=[...extendedSymbols];
  const bars={},errors={},missing={},quarantine={},offCalendar={};
  for(const {symbol,chart,error} of batch){
    bars[symbol]=[];
    if(error){errors[symbol]=error;continue;}
    try{
      const result=screenArchive(symbol,chart,sessions,period,!!periodName);
      bars[symbol]=result.bars;
      if(result.gaps.length)quarantine[symbol]=result.gaps;
      if(result.offCalendar.length)offCalendar[symbol]=result.offCalendar;
      if(!result.bars.length)errors[symbol]='NO_HISTORY';
      const present=new Set([...result.gaps,...result.bars.map(b=>b.date)]);
      const absent=days.filter(d=>!present.has(d));
      if(absent.length)missing[symbol]=absent;
    }catch(e){
      if(!e.code)throw e;
      errors[symbol]=e.code;
    }
  }
  const count=symbols.reduce((n,s)=>n+bars[s].length,0);
  if(!count){
    if(!periodName)fail('NO_HISTORY');
    throw Object.assign(new Error('NO_HISTORY'),{code:'NO_HISTORY',period:periodName});
  }
  const proxy=bars[PROXY].length?PROXY:null;
  const source={
    name:'Yahoo · 港股日线（价格口径）',start:days[0],end:days.at(-1),calendarSources:[...period.calendarSources],
    proxy:proxy?'02800 盈富基金（非指数）':null,
    coverage:count/(symbols.length*days.length),errors,missing,quarantine,offCalendar,
    notes:[
      '固定的港元普通股目录向过去投射，不代表当时成分，存在选样偏差。缺失代码不递补。',
      period.note,
      '采用供应方日线开高低收，不计分红，未独立核实拆并股及历史修订。',
      '覆盖率按本池登记股数及全部交易日计算，不含代理；异常价格或无有效成交量的行已隔离。',
      proxy?'市场参照为 02800 盈富基金，不等同恒生指数。':'没有可验证的市场代理，D 组不参与。',
    ],
  };
  return {days,symbols,bars,proxy,source,digest:hash([source,days,symbols,bars])};
}
async function readArchive(options){
  return buildArchive(await readBatch(options),diagnostic);
}
async function readPeriods(options){
  const batch=await readBatch(options);
  return {
    diagnostic:buildArchive(batch,diagnostic,'diagnostic'),
    holdout:buildArchive(batch,holdout,'holdout'),
  };
}
async function readEarlier(options){
  return buildArchive(await readBatch(options,'10y'),earlier,'earlier');
}
module.exports={archiveDays,holdoutDays,earlierDays,extendedSymbols,readArchive,readPeriods,readEarlier};
