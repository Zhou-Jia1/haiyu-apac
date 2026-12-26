'use strict';
const {createHash}=require('node:crypto');
const {resolveStock}=require('./market-data-source');
const {selectShadowSignal}=require('./shadow-signal');
const MARKETS=Object.freeze(['cn','hk','jp','kr']);
const DAY=86400000, BJ=8*3600000, SLOT=(18*60+30)*60000;
const bjDay=t=>new Date(t+BJ).toISOString().slice(0,10);
const nextSlot=t=>{const today=Math.floor((t+BJ)/DAY)*DAY-BJ+SLOT;return today>t?today:today+DAY;};
const messages={INVALID_ARGUMENT:[400,'影子盘参数无效。'],IDEMPOTENCY_CONFLICT:[409,'操作标识已绑定其他参数。'],
  SHADOW_BUSY:[409,'已有其他市场扫描运行中。'],SHADOW_CLOSING:[503,'服务正在关闭，未生成新决定。'],
  SCAN_WINDOW_ENDED:[409,'该日扫描时段已结束；不会补造过往决定。'],SCHEDULE_DISABLED:[409,'定时扫描已关闭。']};
function fail(code){const [status,msg]=messages[code];throw Object.assign(new Error(msg),{code,httpStatus:status});}
const digest=s=>createHash('sha256').update(s).digest('hex');
const reject=(reason)=>({kind:'ABSTAIN',reason});

// Deliberately no model, provider key, Paper, workflow or execution interfaces.
function createShadowDesk({db,dataMode,ledger,members,sync,candidates,getInputs,now=Date.now,autoTick=true}) {
  db.exec(`CREATE TABLE IF NOT EXISTS shadow_clock(id INTEGER PRIMARY KEY CHECK(id=1),enabled INTEGER NOT NULL,
    due INTEGER,missed TEXT,incident TEXT); INSERT OR IGNORE INTO shadow_clock(id,enabled) VALUES(1,0);
    CREATE TABLE IF NOT EXISTS shadow_request_v1(id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,day TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS shadow_sweeps_v1(day TEXT PRIMARY KEY,started INTEGER NOT NULL,done TEXT NOT NULL,state TEXT NOT NULL);`);
  const read=db.prepare('SELECT * FROM shadow_clock WHERE id=1'), clock=()=>read.get();
  const replay=db.prepare('SELECT * FROM shadow_request_v1 WHERE id=?');
  const add=db.prepare('INSERT INTO shadow_request_v1 VALUES(?,?,?)');
  let closing=false,active=null,sweep=null,timer=null;
  function cmd(key,fingerprint){
    if(typeof key!=='string'||!/^[\x21-\x7e]{8,128}$/.test(key))fail('INVALID_ARGUMENT');
    const id=digest(key),prior=replay.get(id);
    if(prior){if(prior.fingerprint!==fingerprint)fail('IDEMPOTENCY_CONFLICT');return {prior:true,day:prior.day};}
    const day=bjDay(now());add.run(id,fingerprint,day);return {prior:false,day};
  }
  function scheduleStatus(){
    const r=clock();
    const batch=db.prepare('SELECT * FROM shadow_sweeps_v1 ORDER BY day DESC LIMIT 1').get();
    return {enabled:!!r.enabled,time:'18:30',timezone:'Asia/Shanghai',nextAt:r.enabled?r.due:null,
      lastSweep:batch?{day:batch.day,startedAt:batch.started,completedMarkets:JSON.parse(batch.done),
        state:batch.state==='started'?(sweep?'running':'unconfirmed'):batch.state}:null,
      lastMissed:r.missed?JSON.parse(r.missed):null,lastIssue:r.incident?JSON.parse(r.incident):null};
  }
  const schedule=db.transaction((enabled,key)=>{
    if(typeof enabled!=='boolean')fail('INVALID_ARGUMENT');
    if(!cmd(key,'schedule:'+enabled).prior && !!clock().enabled!==enabled)
      db.prepare('UPDATE shadow_clock SET enabled=?,due=? WHERE id=1').run(+enabled,enabled?nextSlot(now()):null);
    return scheduleStatus();
  }).immediate;
  const reserve=db.transaction((mode,key)=>cmd(key,'scan:'+mode)).immediate;
  const advance=db.prepare('UPDATE shadow_clock SET due=? WHERE id=1 AND enabled=1 AND due=?');
  const claimSlot=db.transaction((t,due)=>{
    if(!advance.run(nextSlot(t),due).changes)return false;
    return !!db.prepare("INSERT OR IGNORE INTO shadow_sweeps_v1 VALUES(?,?,'[]','started')").run(bjDay(due),t).changes;
  }).immediate;
  const missed=db.prepare('UPDATE shadow_clock SET due=?,missed=? WHERE id=1 AND enabled=1 AND due=?');
  function skip(t,due){const next=nextSlot(t);missed.run(next,JSON.stringify({fromDay:bjDay(due),throughDay:bjDay(next-DAY),reason:'NOT_RUNNING_AT_SLOT'}),due);}
  // A restart never manufactures a historical decision, even if it occurs during the slot.
  const boot=now(),initial=clock();if(initial.enabled&&initial.due<=boot)skip(boot,initial.due);
  function allowed(mode){if(!MARKETS.includes(mode))fail('INVALID_ARGUMENT');}
  function canContinue(trigger,day){
    if(closing)fail('SHADOW_CLOSING');
    if(day!==bjDay(now()))fail('SCAN_WINDOW_ENDED');
    if(trigger==='scheduled'&&!clock().enabled)fail('SCHEDULE_DISABLED');
  }
  async function execute(mode,day,trigger) {
    const roster=new Map();
    // Freeze membership before the first await; never copy notes/tags into the report.
    for(const [items,member] of [[members(mode),true],[ledger.tracked(mode),false]])for(const item of items){
      let symbol=item.symbol,invalid=false;
      try{symbol=resolveStock(mode,symbol).symbol;}catch{invalid=true;}
      if(!roster.has(symbol))roster.set(symbol,{symbol,member,invalid});
    }
    const rows=[];
    for(const item of roster.values()){
      canContinue(trigger,day);
      const {symbol,member}=item;
      let detail=null,decision=null;
      if(item.invalid)decision=reject('INVALID_IDENTITY');
      else{
        try{
          const res=await sync(mode,symbol,'shadow:v1:'+dataMode+':'+mode+':'+day+':'+symbol);
          if(res?.body?.ok)detail=res.body.data;
          else decision=reject('SYNC_'+(res?.body?.error?.code||'UNAVAILABLE'));
        }catch(e){decision=reject(e.code==='INSTRUMENT_NOT_FOUND'?'SYNC_INSTRUMENT_NOT_FOUND':'SYNC_UNAVAILABLE');}
      }
      rows.push({symbol,member,detail,decision});
    }
    canContinue(trigger,day);
    // Perform as-of evidence selection after all asynchronous fetches. No I/O gap before commit.
    const asOf=now();
    for(const r of rows)if(!r.decision){
      r.decision=!r.member?reject('REMOVED_FROM_WATCHLIST'):selectShadowSignal({detail:r.detail,at:asOf,
        candidates:candidates(mode,r.symbol,asOf),getInputs});
    }
    canContinue(trigger,day);
    try {return ledger.record({mode,day,trigger,at:now(),rows,commitClock:now});}
    catch(e){if(['SHADOW_DAY_CHANGED','SHADOW_OUT_OF_ORDER'].includes(e.code))fail('SCAN_WINDOW_ENDED');throw e;}
  }
  async function scan(mode,key,trigger='manual',scheduledDay){
    allowed(mode);if(closing)fail('SHADOW_CLOSING');
    const day=trigger==='scheduled'?scheduledDay:reserve(mode,key).day;
    const saved=ledger.getDay(mode,day);if(saved)return saved;
    canContinue(trigger,day);
    if(active){
      if(active.mode===mode&&active.day===day)return active.promise;
      fail('SHADOW_BUSY');
    }
    const promise=Promise.resolve().then(()=>execute(mode,day,trigger)).finally(()=>{active=null;});
    active={mode,day,promise};return promise;
  }
  function tick(){
    if(closing||sweep)return sweep;
    const t=now(),r=clock();
    if(!r.enabled||r.due>t)return;
    if(t-r.due>=60000){skip(t,r.due);return;}
    if(!claimSlot(t,r.due))return;
    const day=bjDay(t);
    sweep=(async()=>{
      const done=[];
      for(const mode of MARKETS){
        if(closing||!clock().enabled)break;
        try{
          if(active)await active.promise.catch(()=>{});
          await scan(mode,null,'scheduled',day);
          done.push(mode);
          db.prepare('UPDATE shadow_sweeps_v1 SET done=? WHERE day=?').run(JSON.stringify(done),day);
        }catch(err){
          if(!closing)db.prepare('UPDATE shadow_clock SET incident=? WHERE id=1').run(JSON.stringify({mode,day,code:Object.hasOwn(messages,err.code)?err.code:'SCAN_FAILED'}));
        }
      }
      db.prepare('UPDATE shadow_sweeps_v1 SET state=? WHERE day=?').run(done.length===MARKETS.length?'completed':'incomplete',day);
    })().finally(()=>{sweep=null;});
    return sweep;
  }
  if(autoTick){timer=setInterval(()=>{Promise.resolve().then(tick).catch(()=>console.warn('[Shadow] scheduler unavailable'));},15000);timer.unref();}
  return {status:()=>({enabled:true,dataMode,busy:!!(active||sweep),activeMode:active?.mode||null,schedule:scheduleStatus()}),
    schedule,scan:(m,k)=>scan(m,k),tick,list:(m)=>ledger.list(m,30),report:(m,d)=>ledger.getDay(m,d),input:(m,d,s)=>ledger.frozen(m,d,s),
    async close(){closing=true;clearInterval(timer);await Promise.allSettled([active?.promise,sweep]);}};
}
module.exports={createShadowDesk,MARKETS};
