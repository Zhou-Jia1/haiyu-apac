'use strict';
const {randomUUID,createHash}=require('node:crypto');
const {resolveStock}=require('./market-data-source');
const {createBook,advanceBook,applyProposal,stopBook,pauseBook}=require('./mandate-book');
const {freezeMarket,factsAt}=require('./mandate-model');
const zones={hk:'Asia/Hong_Kong',cn:'Asia/Shanghai',jp:'Asia/Tokyo',kr:'Asia/Seoul'};
const fmt=Object.fromEntries(Object.entries(zones).map(([m,timeZone])=>[m,new Intl.DateTimeFormat('sv-SE',{timeZone,year:'numeric',month:'2-digit',day:'2-digit'})]));
const DAY=86400000;
const today=(mode,t)=>fmt[mode].format(t);
const stamp=d=>Date.parse(d+'T00:00:00Z');
const validDay=d=>typeof d==='string'&&/^20\d\d-\d\d-\d\d$/.test(d)&&Number.isFinite(stamp(d))&&new Date(stamp(d)).toISOString().slice(0,10)===d;
const sha=s=>createHash('sha256').update(s).digest('hex');
const stable=v=>JSON.stringify(v,(_k,x)=>x&&typeof x==='object'&&!Array.isArray(x)?Object.fromEntries(Object.entries(x).sort(([a],[b])=>a.localeCompare(b))):x);
const json=v=>v==null?null:JSON.parse(v);
const codes={INVALID_ARGUMENT:[400,'任务参数无效。'],TASK_NOT_FOUND:[404,'没有这个模拟任务或轮次。'],
  MANDATE_CONFLICT:[409,'当前任务状态不允许此操作。'],AUTH_CHANGED:[409,'服务商配置或任务授权已变更。'],
  IDEMPOTENCY_CONFLICT:[409,'此操作标识已绑定其他请求。'],MANDATE_BUSY:[409,'任务当前有一轮尚未结束。'],
  SLOT_CLOSED:[409,'仅在北京时间 18:30 后生成当日日报与提案。'],DESK_CLOSING:[503,'服务正在关闭。']};
function fail(c){throw Object.assign(new Error(codes[c][1]),{code:c,httpStatus:codes[c][0]});}
function exact(o,ks){if(!o||typeof o!=='object'||Array.isArray(o)||Object.keys(o).length!==ks.length||ks.some(k=>!Object.hasOwn(o,k)))fail('INVALID_ARGUMENT');}
const safe=(n,min,max)=>typeof n==='number'&&Number.isFinite(n)&&n>=min&&n<=max;
function configOf(v,at){
  exact(v,['mode','symbols','capital','targetPct','lossPct','endDate','singlePct','grossPct','turnoverPct','feeBps','slippageBps']);
  if(!Object.hasOwn(zones,v.mode)||!Array.isArray(v.symbols)||!v.symbols.length||v.symbols.length>8)fail('INVALID_ARGUMENT');
  let instruments;try{instruments=v.symbols.map(s=>resolveStock(v.mode,s));}catch{fail('INVALID_ARGUMENT');}
  const symbols=instruments.map(i=>i.symbol).sort(), day=today(v.mode,at);
  if(new Set(symbols).size!==symbols.length||!validDay(v.endDate)||v.endDate<=day||stamp(v.endDate)-stamp(day)>3*366*DAY||
    !safe(v.capital,1,1e9)||!safe(v.targetPct,0.01,1000)||!safe(v.lossPct,0.01,99.99)||
    !safe(v.singlePct,0.01,100)||!safe(v.grossPct,v.singlePct,100)||!safe(v.turnoverPct,0.01,200)||
    !safe(v.feeBps,0,1000)||!safe(v.slippageBps,0,1000))fail('INVALID_ARGUMENT');
  return {...v,symbols,currency:instruments[0].currency};
}
const modelIdentity=p=>({host:p.host,model:p.model,protocol:p.protocol});
const same=(a,b)=>!!a&&!!b&&['host','model','protocol'].every(k=>typeof a[k]==='string'&&a[k]===b[k]);
const bjMinutes=t=>((Math.floor(t/60000)+480)%1440+1440)%1440;
const plainAuth=()=>({allowPaid:false,dailyLimit:0,totalLimit:0,scheduled:false,provider:null,version:0});
const issueCode=e=>typeof e?.code==='string'&&/^[A-Z][A-Z0-9_]{1,60}$/.test(e.code)?e.code:'INTERNAL_ERROR';
const failed=(status,reason)=>({status,reason});

function createMandateDesk({db,dataMode,sync,model,now=Date.now,autoTick=true}){
  if(!['live','demo'].includes(dataMode))fail('INVALID_ARGUMENT');
  // The DB is exclusively owned while the workbench is running: a second process
  // cannot recover another instance's still-running provider request.
  db.pragma('busy_timeout=350');db.pragma('locking_mode=EXCLUSIVE');
  db.transaction(()=>{
    const existing=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*'").all();
    if(existing.length&&!existing.some(x=>x.name==='mdt_meta'))throw Error('Unexpected mandate database');
    db.exec(`CREATE TABLE IF NOT EXISTS mdt_meta(mode TEXT NOT NULL,version INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS mdt_tasks(id TEXT PRIMARY KEY, created INTEGER NOT NULL, cfg TEXT NOT NULL, book TEXT, auth TEXT NOT NULL, ver INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS mdt_rounds(task TEXT NOT NULL, day TEXT NOT NULL, at INTEGER NOT NULL,
        status TEXT NOT NULL, reason TEXT, asof TEXT, evidence TEXT, proposal TEXT, receipt TEXT, PRIMARY KEY(task,day));
      CREATE TABLE IF NOT EXISTS mdt_slots(task TEXT NOT NULL, day TEXT NOT NULL, asof TEXT NOT NULL, version INTEGER NOT NULL,
        PRIMARY KEY(task,day),UNIQUE(task,asof));
      CREATE TABLE IF NOT EXISTS mdt_cmds(k TEXT PRIMARY KEY, sig TEXT NOT NULL,task TEXT NOT NULL, day TEXT);
      CREATE TABLE IF NOT EXISTS mdt_bars(task TEXT NOT NULL,symbol TEXT NOT NULL,day TEXT NOT NULL,digest TEXT NOT NULL,
        PRIMARY KEY(task,symbol,day));
      CREATE TABLE IF NOT EXISTS mdt_cooldowns(provider TEXT PRIMARY KEY,until_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS mdt_events(n INTEGER PRIMARY KEY,task TEXT NOT NULL,at INTEGER NOT NULL,kind TEXT NOT NULL,body TEXT NOT NULL);`);
    const row=db.prepare('SELECT * FROM mdt_meta').get();
    if(!row)db.prepare('INSERT INTO mdt_meta VALUES(?,1)').run(dataMode);
    else if(row.mode!==dataMode||row.version!==1)throw Error('Unexpected mandate data mode/version');
    db.prepare("UPDATE mdt_rounds SET reason='INTERRUPTED_NO_RESEND',status=CASE WHEN status='SENT' THEN 'UNKNOWN' ELSE 'INTERRUPTED' END WHERE status IN ('SYNCING','SENT')").run();
  }).exclusive();
  const q=s=>db.prepare(s);
  const tx=f=>db.transaction(f).immediate;
  const getRow=q('SELECT * FROM mdt_tasks WHERE id=?');
  const raw=id=>{const r=getRow.get(id);if(!r)fail('TASK_NOT_FOUND');return {id:r.id,createdAt:r.created,config:json(r.cfg),book:json(r.book),auth:json(r.auth),ver:r.ver};};
  const statusOf=t=>t.book?.state||'DRAFT';
  const save=q('UPDATE mdt_tasks SET book=?,auth=?,ver=? WHERE id=?');
  const persist=t=>save.run(JSON.stringify(t.book),JSON.stringify(t.auth),t.ver,t.id);
  const event=q('INSERT INTO mdt_events(task,at,kind,body) VALUES(?,?,?,?)');
  const log=(id,kind,b={})=>event.run(id,now(),kind,JSON.stringify(b));
  const rounds=q('SELECT day,at,status,reason,asof AS asOf,receipt FROM mdt_rounds WHERE task=? ORDER BY day DESC');
  const summary=r=>{const {receipt,...item}=r;return {...item,...json(receipt)};};
  const counts=(id,day)=>q('SELECT COUNT(*) AS total,COUNT(CASE WHEN day=? THEN 1 END) AS today FROM mdt_slots WHERE task=?').get(day,id);
  function task(id){
    const t=raw(id);return {...t,state:statusOf(t),used:counts(id,today(t.config.mode,now())),rounds:rounds.all(id).map(summary),
      events:q('SELECT at,kind,body FROM mdt_events WHERE task=? ORDER BY n DESC LIMIT 50').all(id).map(e=>({...e,body:json(e.body)}))};
  }
  function round(id,day){
    if(!validDay(day))fail('INVALID_ARGUMENT');
    const r=q('SELECT day,at,status,reason,asof AS asOf,receipt,evidence,proposal FROM mdt_rounds WHERE task=? AND day=?').get(id,day);
    if(!r)fail('TASK_NOT_FOUND');const {evidence,proposal,...basic}=r;return {...summary(basic),snapshot:json(evidence),proposal:json(proposal)};
  }
  const inFlight=new Map();let closing=false,timer,sweeping=null,providerInUse=false;
  function keyOf(key){if(typeof key!=='string'||!/^[\x21-\x7e]{8,128}$/.test(key))fail('INVALID_ARGUMENT');return sha(key);}
  function command(key,op,id,args,newId,day=null){
    const k=keyOf(key),sig=sha(stable([op,id,args])),r=q('SELECT * FROM mdt_cmds WHERE k=?').get(k);
    if(r){if(r.sig!==sig)fail('IDEMPOTENCY_CONFLICT');return {replay:true,...r};}
    q('INSERT INTO mdt_cmds VALUES(?,?,?,?)').run(k,sig,newId,day);return {replay:false,task:newId,day};
  }
  function open(){if(closing)fail('DESK_CLOSING');}
  const create=tx((v,key)=>{
    open();const id='mandate_'+randomUUID(),c=command(key,'create',null,v,id);
    if(c.replay)return task(c.task);
    const at=now(),cfg=configOf(v,at);
    q('INSERT INTO mdt_tasks VALUES(?,?,?,NULL,?,0)').run(id,at,JSON.stringify(cfg),JSON.stringify(plainAuth()));
    log(id,'CREATED');return task(id);
  });
  const change=tx((id,op,body,key)=>{
    open();const c=command(key,op,id,body,id);if(c.replay)return task(id);
    const t=raw(id),at=now(),day=today(t.config.mode,at),state=statusOf(t);
    if(op==='start'){
      exact(body,['allowPaid','dailyLimit','totalLimit','scheduled','provider']);
      if(!['DRAFT','PAUSED'].includes(state)||day>=t.config.endDate)fail('MANDATE_CONFLICT');
      if(typeof body.allowPaid!=='boolean'||typeof body.scheduled!=='boolean'||
        !Number.isInteger(body.totalLimit)||!Number.isInteger(body.dailyLimit))fail('INVALID_ARGUMENT');
      const p=model.status();
      if(body.provider!=null)exact(body.provider,['host','model','protocol']);
      if(body.allowPaid){
        if(dataMode!=='live'||!p.configured||!same(body.provider,p))fail('AUTH_CHANGED');
        if(body.dailyLimit!==1||!safe(body.totalLimit,1,1000)||body.totalLimit<counts(id,day).total)fail('INVALID_ARGUMENT');
      }else if(body.totalLimit!==0||body.dailyLimit!==0)fail('INVALID_ARGUMENT');
      t.ver++;t.auth={...body,provider:body.allowPaid?modelIdentity(p):null,version:t.ver};
      t.book=t.book?{...t.book,state:'RUNNING'}:createBook(t.config,at);
      log(id,'START',t.auth);
    }else{
      exact(body,[]);if(!['pause','end'].includes(op))fail('INVALID_ARGUMENT');
      if(op==='pause'&&state!=='RUNNING'||op==='end'&&!['RUNNING','PAUSED'].includes(state))fail('MANDATE_CONFLICT');
      t.ver++;t.auth={...t.auth,allowPaid:false,version:t.ver};
      t.book=op==='end'?stopBook(t.book,t.config,{at,day,reason:'MANUAL'}):pauseBook(t.book,t.config,{at,day});
      if(t.book.state==='SETTLED')t.auth.scheduled=false;
      log(id,op==='end'?'END':'PAUSE');
    }
    persist(t);return task(id);
  });
  const reserveRound=tx((id,key,trigger,sweepVersion)=>{
    const t=raw(id),at=now(),day=today(t.config.mode,at);
    if(trigger==='scheduled'&&(!t.auth.scheduled||t.ver!==sweepVersion))fail('AUTH_CHANGED');
    const c=command(key,'run',id,{},id,day);
    if(c.replay)return {day:c.day,newRound:false};
    // Tokyo/Seoul roll the exchange date at 23:00 Beijing. Never claim
    // tomorrow's 18:30 slot tonight; replay with the original key stays safe.
    if(day!==today('cn',at))fail('SLOT_CLOSED');
    if(q('SELECT 1 FROM mdt_rounds WHERE task=? AND day=?').get(id,day))return {day,newRound:false};
    if(['DRAFT','SETTLED'].includes(statusOf(t)))fail('MANDATE_CONFLICT');
    if(inFlight.size>=4)fail('MANDATE_BUSY');
    if(bjMinutes(at)<1110)fail('SLOT_CLOSED');
    q("INSERT INTO mdt_rounds(task,day,at,status) VALUES(?,?,?,'SYNCING')").run(id,day,at);
    log(id,'ROUND',{day,trigger});return {day,newRound:true,version:t.ver};
  });
  const finish=q('UPDATE mdt_rounds SET status=?,reason=?,proposal=?,receipt=? WHERE task=? AND day=?');
  function endRound(id,day,status,reason,proposal=null,receipt=null){
    finish.run(status,reason,proposal==null?null:JSON.stringify(proposal),receipt==null?null:JSON.stringify(receipt),id,day);
  }
  const priorPrices=q('SELECT day,digest FROM mdt_bars WHERE task=? AND symbol=? AND day>=? ORDER BY day');
  const pinBar=q('INSERT OR IGNORE INTO mdt_bars VALUES(?,?,?,?)');
  const newestBar=q('SELECT MAX(day) AS last FROM mdt_bars WHERE task=? AND symbol=?');
  function pinSeries(id,symbol,snap){
    const first=snap.bars[0].date,last=snap.bars.at(-1).date,old=newestBar.get(id,symbol).last;
    if(old&&(old<first||old>last))return 'NONOVERLAPPING_OR_OLDER_HISTORY';
    const known=priorPrices.all(id,symbol,first),existing=new Map(known.map(r=>[r.day,r.digest]));
    const batch=new Map(snap.bars.map(b=>[b.date,sha(JSON.stringify([b.open,b.high,b.low,b.close,b.volume]))]));
    if(known.some(r=>batch.get(r.day)!==r.digest)||
      known.length&&snap.bars.some(b=>b.date>=known[0].day&&b.date<=old&&!existing.has(b.date)))return 'MARKET_HISTORY_REVISED';
    for(const [day,digest] of batch)if(!existing.has(day))pinBar.run(id,symbol,day,digest);
    return null;
  }
  const accountView=t=>{
    const b=t.book,nav=b.nav;
    if(!b.complete||!Number.isFinite(nav)||nav<=0||!Number.isFinite(b.netReturnPct)||!Number.isFinite(b.drawdownPct))return null;
    return {cashPct:b.cash/nav*100,weights:Object.fromEntries(t.config.symbols.map(s=>[s,b.positions?.[s]?.weightPct??0])),
      returnPct:b.netReturnPct,drawdownPct:b.drawdownPct};
  };
  const prepare=tx((id,day,version,trigger,inputs,errors)=>{
    const t=raw(id),at=now(),syms=t.config.symbols;
    if(today(t.config.mode,at)!==day||closing){endRound(id,day,'SKIPPED','WINDOW_ENDED');return null;}
    const usable={};
    for(const s of syms)if(inputs[s]){
      const issue=pinSeries(id,s,inputs[s]);if(issue)errors[s]=issue;else usable[s]=inputs[s];
    }
    const bars=Object.fromEntries(syms.map(s=>[s,usable[s]?.bars||[]]));
    const prev=t.book.state;
    t.book=advanceBook(t.book,t.config,{at,day,bars});
    if(['SETTLED','EXIT_PENDING'].includes(t.book.state)&&t.auth.allowPaid){t.ver++;t.auth={...t.auth,allowPaid:false,version:t.ver};}
    if(t.book.state==='SETTLED')t.auth.scheduled=false;
    persist(t);if(prev!==t.book.state)log(id,'STATE',{from:prev,to:t.book.state});
    const all=syms.map(s=>usable[s]), last=all.every(Boolean)?all.map(x=>x.asOf).sort()[0]:null;
    const facts=last?all.map(x=>factsAt(x,last)):[],portfolio=accountView(t);
    const snap={at,inputs,errors,asOf:last,facts,portfolio,authorization:{...t.auth,used:counts(id,day)}};
    q('UPDATE mdt_rounds SET asof=?,evidence=? WHERE task=? AND day=?').run(last,JSON.stringify(snap),id,day);
    let why=null;
    if(t.book.state!=='RUNNING')why=t.book.state;
    else if(t.ver!==version||!t.auth.allowPaid||trigger==='scheduled'&&!t.auth.scheduled)why='NO_MODEL_AUTHORIZATION';
    else if(!last||all.some(x=>!x.fresh)||!portfolio||facts.some(f=>!f||!(f.observations>=2))||
      stamp(day)-stamp(last)>4*DAY||t.book.valuationDay!==last)why='INCOMPLETE_OR_STALE_MARKET';
    else if(!model.status().configured||!same(t.auth.provider,model.status()))why='PROVIDER_AUTH_CHANGED';
    else if((q('SELECT until_at FROM mdt_cooldowns WHERE provider=?').get(stable(t.auth.provider))?.until_at??0)>at)why='PROVIDER_RATE_LIMITED';
    else if(providerInUse)why='MODEL_BUSY_NO_CALL';
    else if(q('SELECT 1 FROM mdt_slots WHERE task=? AND asof=?').get(id,last))why='NO_NEW_MARKET_DAY';
    else if(counts(id,day).total>=t.auth.totalLimit||counts(id,day).today>=t.auth.dailyLimit)why='CALL_BUDGET_EXHAUSTED';
    if(why){endRound(id,day,'NO_PROPOSAL',why);return null;}
    q('INSERT INTO mdt_slots VALUES(?,?,?,?)').run(id,day,last,t.ver);
    q("UPDATE mdt_rounds SET status='SENT' WHERE task=? AND day=?").run(id,day);
    return {config:t.config,facts,portfolio,asOf:last,ver:t.ver};
  });
  const settle=tx((id,day,version,provider,response,error)=>{
    const t=raw(id),at=now(),receipt={model:provider.model,
      reportedModel:response?.reportedModel??error?.reportedModel??null,usage:response?.usage??error?.usage??null,cost:response?.cost??error?.cost??null};
    if(error){const code=issueCode(error);
      if(code==='AI_RATE_LIMITED'&&Number.isSafeInteger(error.retryAt)&&error.retryAt>at){
        receipt.retryAt=error.retryAt;q('INSERT INTO mdt_cooldowns VALUES(?,?) ON CONFLICT(provider) DO UPDATE SET until_at=max(until_at,excluded.until_at)').run(stable(provider),error.retryAt);
      }
      endRound(id,day,['AI_TIMEOUT','AI_RESULT_UNKNOWN'].includes(code)?'UNKNOWN':'REJECTED',code,null,receipt);return;}
    if (closing||t.ver!==version||t.book.state!=='RUNNING'||!t.auth.allowPaid||!same(t.auth.provider,model.status())||today(t.config.mode,at)!==day){
      endRound(id,day,'REJECTED','STALE_AUTHORIZATION_OR_DATE',response,receipt);return;}
    try{t.book=applyProposal(t.book,t.config,{at,day,targets:response.targets});}
    catch(e){endRound(id,day,'REJECTED',issueCode(e),response,receipt);return;}
    persist(t);endRound(id,day,'APPLIED',null,response,receipt);log(id,'PROPOSAL_APPLIED',{day});
  });
  async function execute(id,day,version,trigger){
    const t=raw(id),inputs={},errors={};
    try{
      for(const s of t.config.symbols){
        if(closing)break;
        try{const result=await sync(t.config.mode,s,'mandate:v1:'+day+':'+t.config.mode+':'+s);
          if(!result?.body?.ok){errors[s]=result?.body?.error?.code??'SYNC_FAILED';continue;}
          const x=freezeMarket(result.body.data,{mode:t.config.mode,symbol:s,at:now(),dataMode});
          if(x)inputs[s]=x;else errors[s]='NO_COMPLETED_HISTORY';
        }catch(e){errors[s]=issueCode(e);}
      }
      const payload=prepare(id,day,version,trigger,inputs,errors);if(!payload)return;
      const {ver,...request}=payload;
      let response,error;providerInUse=true;
      try{response=await model.propose(request);}catch(e){error=e;}finally{providerInUse=false;}
      settle(id,day,payload.ver,t.auth.provider,response,error);
    }catch(e){
      // A reserved slot must remain spent even if validation/storage fails.
      const r=q('SELECT status FROM mdt_rounds WHERE task=? AND day=?').get(id,day);
      if(r&&['SYNCING','SENT'].includes(r.status))endRound(id,day,r.status==='SENT'?'UNKNOWN':'FAILED',issueCode(e));
    }
  }
  async function run(id,key,trigger='manual',sweepVersion){
    open();const r=reserveRound(id,key,trigger,sweepVersion),k=id+':'+r.day;
    if(r.newRound){const p=Promise.resolve().then(()=>execute(id,r.day,r.version,trigger)).finally(()=>inFlight.delete(k));inFlight.set(k,p);}
    if(inFlight.has(k))await inFlight.get(k);return task(id);
  }
  const list=()=>q("SELECT id,cfg AS config,created AS createdAt,ver,coalesce(json_extract(book,'$.state'),'DRAFT') AS state,json_extract(auth,'$.scheduled') AS scheduled FROM mdt_tasks ORDER BY created DESC,rowid DESC")
    .all().map(t=>({...t,config:json(t.config),scheduled:!!t.scheduled}));
  const boot=now();
  function tick(){
    if(closing||sweeping)return sweeping;
    const at=now(),slot=Math.floor((at+480*60000)/DAY)*DAY-480*60000+1110*60000;
    if(at<slot||at-slot>=60000||boot>slot)return;
    const due=list().filter(t=>t.scheduled&&!['DRAFT','SETTLED'].includes(t.state));
    sweeping=(async()=>{for(const t of due){if(closing||today(t.config.mode,now())!==today(t.config.mode,at))break;
      try{await run(t.id,'scheduled:'+t.id+':'+today(t.config.mode,at),'scheduled',t.ver);}catch{/* no retry of a provider send */}}})().finally(()=>sweeping=null);
    return sweeping;
  }
  if(autoTick){timer=setInterval(()=>{Promise.resolve().then(tick).catch(()=>console.warn('[Mandate] clock unavailable'));},10000);timer.unref();}
  return {create,change,run,task,round,list,tick,status:()=>({enabled:true,dataMode,provider:model.status(),busy:inFlight.size>0}),
    async close(){closing=true;clearInterval(timer);await Promise.allSettled([...inFlight.values(),sweeping]);}};
}
module.exports={createMandateDesk,configOf};
