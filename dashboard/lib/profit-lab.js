'use strict';
const {randomUUID}=require('node:crypto');
const {readUniverse,cleanEvents,dayAt,shift,hash,appendHistory}=require('./profit-data');
const {getCatalog}=require('./autopilot-catalog');
const {tradingSession}=require('./autopilot-calendar');
const {initialize,prepareDay,requestFor,finishDay,summarize,liquidate,missDay,replay,defaultPolicy}=require('./profit-engine');
const {forwardPlan}=require('./profit-report');
const json=JSON.stringify;
const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).sort().join()===keys.split(' ').sort().join();
const fail=code=>{throw Object.assign(new Error(code),{code});};
const isActive=r=>r.mode==='forward'&&['RUNNING','EXITING'].includes(r.state);
const windowOpen=at=>tradingSession('hk',dayAt(at))===true&&(at+28800000)%86400000>=66600000;
function createProfitLab({db,dataMode,market,model,accounts=()=>[],now=Date.now,autoTick=false}){
  if(!['live','demo'].includes(dataMode))fail('INVALID_MODE');
  const demo=dataMode==='demo',q=sql=>db.prepare(sql);
  db.exec(`
    CREATE TABLE IF NOT EXISTS pl_meta(mode TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS pl_runs(id TEXT PRIMARY KEY,created INTEGER,state TEXT,body TEXT);
    CREATE TABLE IF NOT EXISTS pl_inputs(id TEXT,day TEXT,digest TEXT,body TEXT,PRIMARY KEY(id,day));
    CREATE TABLE IF NOT EXISTS pl_cmd(k TEXT PRIMARY KEY,sig TEXT,id TEXT);
    CREATE TABLE IF NOT EXISTS pl_calls(account TEXT,day TEXT,id TEXT,payload TEXT,PRIMARY KEY(account,day));
    CREATE TABLE IF NOT EXISTS pl_events(digest TEXT PRIMARY KEY,body TEXT);
  `);
  if(!q('SELECT 1 FROM pl_meta').get())q('INSERT INTO pl_meta VALUES (?)').run(dataMode);
  if(q('SELECT mode FROM pl_meta').get().mode!==dataMode)fail('DATA_MODE_MISMATCH');
  const transaction=fn=>db.transaction(fn).immediate();
  const list=()=>accounts().filter(a=>a.policy.mode==='hk').map(({id,cash,policy,state})=>({id,cash,policy,state}));
  const provider=()=>demo?null:model?.status?.()??null;
  const save=r=>q('INSERT OR REPLACE INTO pl_runs VALUES (?,?,?,?)').run(r.id,r.createdAt,r.state,json(r));
  const get=id=>{
    const row=q('SELECT body FROM pl_runs WHERE id=?').get(id);
    if(!row)fail('NOT_FOUND');
    const r=JSON.parse(row.body);
    // Re-evaluate legacy verdicts on read without changing their orders or inputs.
    if(r.kind==='forward'&&!r.report?.balanceDiff)summarize(r);
    return r;
  };
  const events=()=>q('SELECT body FROM pl_events ORDER BY rowid').all().map(e=>JSON.parse(e.body));
  const active=()=>q("SELECT id FROM pl_runs WHERE state IN ('RUNNING','EXITING') ORDER BY created").all().map(row=>get(row.id)).filter(isActive);
  function preview(){
    const day=dayAt(now());
    return list().map(a=>({...a,forwardPlan:Number.isInteger(a.policy.maxDays)?
      forwardPlan(day,shift(day,a.policy.maxDays)):null}));
  }
  const status=()=>({enabled:true,dataMode,accounts:preview(),provider:provider(),runs:q(`
    SELECT id,created AS createdAt,state,json_extract(body,'$.kind') AS kind,json_extract(body,'$.mode') AS mode,
    json_extract(body,'$.asOf') AS asOf,json_extract(body,'$.targetPct') AS targetPct
    FROM pl_runs ORDER BY created DESC,rowid DESC LIMIT 100`).all()});
  const record=(r,day,data,evidence)=>q('INSERT INTO pl_inputs VALUES(?,?,?,?)').run(r.id,day,data.digest,json({data,evidence}));
  let busy=false,closing=false,task,timer;
  function token(op,body,key){
    if(closing)fail('STOPPED');
    if(typeof key!=='string'||!/^[-a-zA-Z0-9_.:]{8,128}$/.test(key))fail('INVALID_ARGUMENT');
    const k=hash(key),sig=hash([op,body]),row=q('SELECT * FROM pl_cmd WHERE k=?').get(k);
    if(row&&row.sig!==sig)fail('KEY_CONFLICT');
    return {id:row?.id,commit:id=>q('INSERT INTO pl_cmd VALUES (?,?,?)').run(k,sig,id)};
  }
  function ingest(body,key){
    const cmd=token('events',body,key);
    if(cmd.id)return {count:Number(cmd.id)};
    if(!exact(body,'events'))fail('INVALID_ARGUMENT');
    const rows=cleanEvents(body.events,getCatalog('hk',dataMode).symbols,now());
    return transaction(()=>{
      let count=0;
      for(const e of rows)count+=q('INSERT OR IGNORE INTO pl_events VALUES (?,?)').run(
        hash([e.symbol,e.kind,e.source,e.value,e.publishedAt]),json(e)).changes;
      cmd.commit(String(count));return {count};
    });
  }
  function exclusive(fn){
    if(busy)fail('BUSY');
    busy=true;task=Promise.resolve().then(fn).finally(()=>{busy=false;});
    return task;
  }

  async function create(mode,body,key){
    const cmd=token(mode,body,key);
    if(cmd.id)return get(cmd.id);
    const forward=mode==='forward';
    if(!['forward','history'].includes(mode)||!exact(body,'accountId targetPct'+
      (forward?' allowMarket scheduled allowPaid model callLimit':''))||
      !Number.isFinite(body.targetPct)||body.targetPct<0.01||body.targetPct>1000)fail('INVALID_ARGUMENT');
    const a=list().find(v=>v.id===body.accountId);
    if(!a&&(forward||body.accountId!==null))fail('ACCOUNT_REQUIRED');
    const policy={...(a?.policy??defaultPolicy),capital:a?.cash??defaultPolicy.capital,
      currency:'HKD',targetPct:body.targetPct};
    if(!(policy.capital>0)||a?.state&&!['IDLE','SETTLED'].includes(a.state))fail('ACCOUNT_BUSY');
    return exclusive(async()=>{
      const at=now(),day=dayAt(at),id=randomUUID();
      if(closing)fail('STOPPED');
      let r,data,records;
      if(forward){
        if(body.scheduled!==true||body.allowMarket!==true||body.allowPaid!==!demo||
          !Number.isInteger(body.callLimit)||body.callLimit<1||body.callLimit>100||
          (demo?body.model!==null:!provider()?.configured||body.model!==provider().model))fail('CONSENT_REQUIRED');
        if(active().some(x=>x.accountId===a.id))fail('ACCOUNT_BUSY');
        const endDate=shift(day,policy.maxDays);
        if(tradingSession('hk',shift(endDate,7))==null)fail('CALENDAR_UNAVAILABLE');
        r=initialize(policy,demo?'demo':'forward',mode);
        Object.assign(r,{startDay:day,endDate,model:body.model,callLimit:body.callLimit,authorizedAt:at});
        summarize(r);
      }else{
        records=events();
        data=await readUniverse({dataMode,market,now,allowed:()=>!closing});
        r=replay(data,policy,records);
      }
      Object.assign(r,{id,createdAt:at,accountId:body.accountId});
      transaction(()=>{if(data)record(r,day,data,records);save(r);cmd.commit(id);});
      schedule();
      return r;
    });
  }
  function stop(id,key){
    const cmd=token('stop',id,key);
    if(cmd.id)return get(cmd.id);
    const r=get(id);
    if(r.mode!=='forward')fail('INVALID_ARGUMENT');
    transaction(()=>{
      if(isActive(r)){
        r.stopRequested=true;
        if(!r.pending)liquidate(r,dayAt(now()),'MANUAL');
        save(r);
      }
      cmd.commit(id);
    });
    return r;
  }
  const cost=receipt=>{
    const c=receipt?.cost;
    return Number.isFinite(c?.amount)&&c.amount>=0&&(c.currency==='HKD'||c.amount===0)?c.amount:null;
  };
  function settle(r,d,result){
    const stopped=get(r.id).stopRequested;
    if(stopped){r.stopRequested=true;result.reply=null;result.status='STOPPED';}
    finishDay(r,d,result);
    delete r.pending;
    if(stopped)liquidate(r,dayAt(now()),'MANUAL');
    save(r);
  }
  // A durable slot must survive provider errors and uncertain process exits.
  // Unknown charges prohibit new exposure; no retry or fabricated zero invoice.
  for(const r of active())if(r.pending){
    settle(r,r.decisions.at(-1),{status:'UNKNOWN',costHKD:null});
  }

  async function visit(id,key){
    const cmd=key!==undefined?token('advance',id,key):null;
    if(cmd?.id)return get(cmd.id);
    const r=get(id),at=now(),day=dayAt(at);
    if(!isActive(r)||closing)fail('STOPPED');
    if(!windowOpen(at))fail('WINDOW_CLOSED');
    if(r.pending)fail('PENDING');
    if(r.checkedDay===day){cmd?.commit(id);return r;}
    let data=await readUniverse({dataMode,market,now,allowed:()=>!closing&&(!get(id).stopRequested||r.stopRequested)});
    if(closing||dayAt(now())!==day||get(id).stopRequested!==r.stopRequested)fail('STOPPED');
    if(!r.source&&data.days.at(-1)<data.source.effectiveDate&&!demo)fail('STALE_HISTORY');
    const records=events();
    if(r.asOf){
      const prior=q('SELECT body FROM pl_inputs WHERE id=? ORDER BY day DESC LIMIT 1').get(id);
      const old=JSON.parse(prior.body).data;
      data=appendHistory(old,data);
      if(data.revised&&!r.issues.includes('历史行情已修订，须核对公司行动及价格口径'))
        r.issues.push('历史行情已修订，须核对公司行动及价格口径');
    }
    r.checkedDay=day;
    const d=prepareDay(r,data,day,records);
    const request=d&&!demo&&!r.issues.length?requestFor(r,data,d):null;
    const dispatched=q('SELECT 1 FROM pl_calls WHERE account=? AND day=?').get(r.accountId,day);
    const authorized=!demo&&provider()?.configured&&provider().model===r.model;
    const call=request&&authorized&&!dispatched&&r.attempts<r.callLimit;
    transaction(()=>{
      record(r,day,data,records);
      if(call){
        r.attempts++;r.pending=d.decisionId;d.aiStatus='SENT';d.sentAt=now();
        if(dayAt(d.sentAt)!==day||!windowOpen(d.sentAt))fail('WINDOW_CLOSED');
        q('INSERT INTO pl_calls VALUES (?,?,?,?)').run(r.accountId,day,id,json(request));
      }else if(d){
        const status=demo?'DEMO_NO_MODEL':!authorized?'MODEL_CHANGED':!request?d.skipReason||'RISK_OR_DATA':dispatched?'DAILY_LIMIT':'BUDGET_EXHAUSTED';
        finishDay(r,d,{status});
      }
      save(r);cmd?.commit(id);
    });
    if(!call)return r;
    let reply,error;
    const dispatchAt=now();
    if(closing||dayAt(dispatchAt)!==day||!windowOpen(dispatchAt)||provider()?.model!==r.model){
      transaction(()=>settle(r,d,{status:'STALE',costHKD:0}));
      return r;
    }
    try{reply=await model.proposeProfit(request.input,request.overlay);}catch(e){error=e;}
    d.receivedAt=now();
    const valid=!closing&&dayAt(now())===day&&provider()?.model===r.model&&provider()?.configured;
    const receipt=reply??error;
    d.receipt={model:r.model,usage:receipt?.usage??null,cost:receipt?.cost??null};
    const status=valid?(error?.code==='AI_TIMEOUT'?'UNKNOWN':'REJECTED'):'STALE';
    transaction(()=>settle(r,d,{request,reply:valid?reply:null,status,costHKD:cost(receipt)}));
    return r;
  }
  function tick(){
    if(closing||busy||!windowOpen(now()))return;
    return exclusive(async()=>{
      for(const r of active()){
        if(closing)break;
        const day=dayAt(now());
        if(r.checkedDay===day)continue;
        try{await visit(r.id);}
        catch(e){
          transaction(()=>{
            const latest=get(r.id);
            if(!isActive(latest)||latest.pending||closing||latest.checkedDay===day||dayAt(now())!==day)return;
            const code=['RATE_LIMITED','NO_HISTORY','STALE_HISTORY','HISTORY_GAP'].includes(e.code)?e.code:'DATA_UNAVAILABLE';
            save(missDay(latest,day,code));
          });
        }
      }
      if(!active().length){clearInterval(timer);timer=null;}
    });
  }
  function schedule(){
    if(autoTick&&!timer&&active().length){
      timer=setInterval(()=>{Promise.resolve(tick()).catch(()=>console.warn('[Profit lab] tick interrupted'));},60000);
      timer.unref();
    }
  }
  schedule();
  return {status,create,get,stop,ingest,tick,advance:(id,key)=>exclusive(()=>visit(id,key)),
    async close(){closing=true;clearInterval(timer);if(task)await Promise.allSettled([task]);}};
}
module.exports={createProfitLab};
