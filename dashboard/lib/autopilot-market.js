'use strict';
const {createMarketDataCenter}=require('./market-data-center');
const {createMarketDataStore}=require('./market-data-store');
const {demoDetail}=require('./autopilot-catalog');
const err=code=>Object.assign(new Error(code),{code});

// The cache belongs to autonomous accounts only. A scan must never enroll
// instruments in, or change receipts/history in, the user's research database.
function createAutopilotMarket({db,dataMode,market,now=Date.now}) {
  const center=createMarketDataCenter({dataMode,market,now,store:createMarketDataStore({db,dataMode,now}),
    atomic:fn=>db.transaction(fn).immediate()});
  db.exec('CREATE TABLE IF NOT EXISTS ap_demo_cache (mode TEXT,symbol TEXT,detail TEXT NOT NULL, PRIMARY KEY(mode,symbol)); CREATE TABLE IF NOT EXISTS ap_feed_guard (id INTEGER PRIMARY KEY, until_ms INTEGER NOT NULL)');
  function cached(mode,symbol){
    if(dataMode==='demo'){
      const row=db.prepare('SELECT detail FROM ap_demo_cache WHERE mode=? AND symbol=?').get(mode,symbol);
      if(!row)throw err('INSTRUMENT_NOT_FOUND'); return JSON.parse(row.detail);
    }
    return center.detail(mode,symbol);
  }
  async function read(mode,symbol,allowed){
    function check(){if(typeof allowed!=='function'||allowed()!==true)throw err('MARKET_PERMISSION_REVOKED');}
    check();
    const at=now(), day=new Date(at+8*3600000).toISOString().slice(0,10);
    if(dataMode==='demo'){
      const detail=await demoDetail(mode,symbol,at);
      db.prepare('INSERT OR REPLACE INTO ap_demo_cache VALUES(?,?,?)').run(mode,symbol,JSON.stringify(detail));return detail;
    }
    const mutate=async(op,body)=>{
      check();
      if((db.prepare('SELECT until_ms FROM ap_feed_guard WHERE id=1').get()?.until_ms??0)>now())throw err('RATE_LIMITED');
      const r=await center.mutate(op,body,['autopilot',day,mode,symbol,op].join(':'));
      if(!r.body.ok){
        const code=r.body.error?.code||'PROVIDER_UNAVAILABLE';
        if(code==='RATE_LIMITED')db.prepare('INSERT OR REPLACE INTO ap_feed_guard VALUES(1,?)').run(now()+3600000);
        throw err(code);
      }
      return r.body.data;
    };
    try { cached(mode,symbol); } catch(e){if(e.code!=='INSTRUMENT_NOT_FOUND')throw e;await mutate('verify',{mode,symbol});}
    return mutate('sync',{mode,symbol,kind:'history'});
  }
  return {read,cached,close:center.drain};
}
module.exports={createAutopilotMarket};
