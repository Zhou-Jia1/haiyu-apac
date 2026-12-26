'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {earlierDays,archiveDays,holdoutDays,readEarlier,readPeriods}=require('../lib/profit-archive');
const {tradingSession}=require('../lib/autopilot-calendar');
const {windows}=require('../lib/profit-cadence');
function fake(days,urls,change=()=>{}){
  const timestamp=days.map(d=>Date.parse(d+'T09:30:00+08:00')/1000);
  return async url=>{
    urls.push(url);
    const symbol=new URL(url).pathname.split('/').at(-1);
    const meta={symbol,instrumentType:symbol==='2800.HK'?'ETF':'EQUITY',
      currency:'HKD',exchangeName:'HKG',dataGranularity:'1d'};
    const quote={open:days.map(()=>10),high:days.map(()=>12),low:days.map(()=>9),
      close:days.map(()=>11),volume:days.map(()=>500)};
    const chart={meta,timestamp:[...timestamp],indicators:{quote:[quote]}};
    const status=change(symbol,chart);
    if(status)return {ok:false,status};
    return {ok:true,json:async()=>({chart:{result:[chart]}})};
  };
}
test('historical trading days match HKEX annual totals and do not extend the live clock',()=>{
  const dates=earlierDays();
  assert.equal(dates.length,1233);
  assert.deepEqual(['2017','2018','2019','2020','2021'].map(y=>dates.filter(d=>d.startsWith(y)).length),
    [246,246,246,248,247]);
  assert.deepEqual(dates,[...new Set(dates)].sort());
  assert.equal(dates[0],'2017-01-03');
  assert.equal(dates.at(-1),'2021-12-31');
  assert.equal(windows(dates.length).length,17);
  for(const day of ['2017-08-23','2018-02-19','2019-05-13','2020-10-13','2021-10-13'])
    assert.ok(!dates.includes(day),day);
  for(const day of ['2017-01-27','2018-09-17','2019-07-31','2020-08-19','2021-12-24'])
    assert.ok(dates.includes(day),day);
  assert.equal(tradingSession('hk',dates[0]),null);
});
test('one bounded 10y batch is isolated: late revisions, missing edge dates and rejected instruments',async()=>{
  const d=earlierDays(),urls=[];
  const days=[...d.slice(1,-1),...holdoutDays(),...archiveDays()];
  const data=await readEarlier({fetcher:fake(days,urls,(s,c)=>{
    if(s==='0002.HK')c.meta.currency='JPY';
    if(s==='0003.HK')c.meta.symbol='0002.HK';
    if(s==='0005.HK')c.indicators.quote[0].volume[0]=0;
    if(s==='0006.HK')c.timestamp[500]=c.timestamp[499];
    if(s==='2800.HK')c.meta.instrumentType='EQUITY';
    c.indicators.quote[0].open[days.length-1]=null;
  })});
  assert.equal(urls.length,25);
  assert.equal(new Set(urls).size,25);
  assert.ok(urls.every(u=>u.endsWith('?interval=1d&range=10y')));
  assert.equal(data.proxy,null);
  assert.equal(data.source.errors['00002'],'CURRENCY_MISMATCH');
  assert.equal(data.source.errors['00003'],'IDENTITY_MISMATCH');
  assert.equal(data.source.errors['00006'],'HISTORY_INVALID');
  assert.deepEqual(data.source.missing['00001'],[d[0],d.at(-1)]);
  assert.deepEqual(data.source.quarantine['00005'],[d[1]]);
  assert.deepEqual(data.bars['00001'].map(b=>b.date),d.slice(1,-1));
  await assert.rejects(readPeriods({fetcher:fake(days,[])}),{code:'NO_HISTORY',period:'diagnostic'});
});
test('no implicit retries on rate limiting and no synthetic fill for unavailable earlier prices',async()=>{
  const urls=[];
  await assert.rejects(readEarlier({fetcher:fake(['2020-01-02'],urls,()=>urls.length===2?429:0)}),{code:'RATE_LIMITED'});
  assert.equal(urls.length,2);
  await assert.rejects(readEarlier({fetcher:fake(['2022-01-03'],[])}),{code:'NO_HISTORY',period:'earlier'});
});
