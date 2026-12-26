'use strict';
const {randomUUID,createHash}=require('node:crypto');
const {getCatalog,scanCatalog,catalogMembership}=require('./autopilot-catalog');
const {freezeMarket}=require('./mandate-model');
const {authorize,callPolicy:resolvePolicy,brokenPaidGrant,safeModel,same,supportedProvider}=require('./autopilot-quota');
const {stopBook}=require('./mandate-book');
const book=require('./auto-engine-book');
const DAY=86400000,offsets={hk:8,cn:8,jp:9,kr:9},currencies={hk:'HKD',cn:'CNY',jp:'JPY',kr:'KRW'};
const dateAt=(mode,t)=>new Date(t+offsets[mode]*3600000).toISOString().slice(0,10);
const shift=(day,n)=>new Date(Date.parse(day)+n*DAY).toISOString().slice(0,10);
const slot=(m,t)=>dateAt(m,t)===dateAt('cn',t)&&(Math.floor(t/60000)+480)%1440>=1110;
const number=(x,min,max)=>Number.isFinite(x)&&x>=min&&x<=max;
const string=JSON.stringify,parse=JSON.parse;
const stable=v=>JSON.stringify(v,(_k,x)=>x&&typeof x==='object'&&!Array.isArray(x)?Object.fromEntries(Object.keys(x).sort().map(k=>[k,x[k]])):x);
const hash=x=>createHash('sha256').update(x).digest('hex');
const messages={INVALID_ARGUMENT:'模拟账户参数无效。',ACCOUNT_NOT_FOUND:'找不到该模拟账户。',AUTOPILOT_CONFLICT:'当前状态不允许该操作。',MARKET_UNAVAILABLE:'该市场目录或交易日历未开放。',AUTH_CHANGED:'缺少有效授权，或本机模型身份已变化。',IDEMPOTENCY_CONFLICT:'操作标识已用于另一请求。',DESK_CLOSING:'服务正在关闭。'};
function fail(code){throw Object.assign(new Error(messages[code]||code),{code,httpStatus:{INVALID_ARGUMENT:400,ACCOUNT_NOT_FOUND:404,DESK_CLOSING:503}[code]||409});}
function exact(o,keys){if(!o||typeof o!=='object'||Array.isArray(o)||Object.keys(o).length!==keys.length||keys.some(k=>!Object.hasOwn(o,k)))fail('INVALID_ARGUMENT');}
const blankAuth=()=>({scheduled:false,allowMarket:false,allowPaid:false,dailyLimit:0,totalLimit:0,provider:null,version:0});
const issue=e=>typeof e?.code==='string'&&/^[A-Z][A-Z0-9_]{1,60}$/.test(e.code)?e.code:'INTERNAL_ERROR';
function policy(v){
  exact(v,['mode','capital','lossPct','maxDays','singlePct','grossPct','turnoverPct','feeBps','slippageBps']);
  if(!Object.hasOwn(offsets,v.mode)||!number(v.capital,1,1e9)||!number(v.lossPct,0.01,99.99)||!Number.isInteger(v.maxDays)||!number(v.maxDays,1,1095)||
    !number(v.singlePct,0.01,100)||!number(v.grossPct,v.singlePct,100)||!number(v.turnoverPct,0.01,200)||!number(v.feeBps,0,1000)||!number(v.slippageBps,0,1000))fail('INVALID_ARGUMENT');
  return {...v,currency:currencies[v.mode],version:1};
}
// All persistence below is in the new, mode-bound DB. Exclusive ownership also
// prevents a second process mistaking a live reservation for a crashed sender.
function createAutopilotDesk({db,dataMode,read,readCached,calendar,model,catalogFor=getCatalog,now=Date.now,autoTick=true}){
  if(!['live','demo'].includes(dataMode)||typeof read!=='function'||typeof calendar!=='function')fail('INVALID_ARGUMENT');
  db.pragma('busy_timeout=350');db.pragma('locking_mode=EXCLUSIVE');
  const q=sql=>db.prepare(sql),tx=fn=>db.transaction(fn).immediate;
  db.transaction(()=>{
    const tables=q("SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*'").all();
    if(tables.length&&!tables.some(r=>r.name==='ap_meta'))throw Error('Unexpected autonomous account database');
    db.exec(`CREATE TABLE IF NOT EXISTS ap_meta(mode TEXT NOT NULL,version INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS ap_accounts(id TEXT PRIMARY KEY,created INTEGER NOT NULL,policy TEXT NOT NULL,auth TEXT NOT NULL,cash REAL NOT NULL,latest TEXT);
      CREATE TABLE IF NOT EXISTS ap_goals(id TEXT PRIMARY KEY,account TEXT NOT NULL,created INTEGER NOT NULL,state TEXT NOT NULL,body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ap_commands(k TEXT PRIMARY KEY,sig TEXT NOT NULL,account TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ap_rounds(goal TEXT NOT NULL,account TEXT NOT NULL,day TEXT NOT NULL,at INTEGER NOT NULL,status TEXT NOT NULL,reason TEXT,body TEXT NOT NULL DEFAULT '{}',evidence TEXT,PRIMARY KEY(goal,day));
      CREATE TABLE IF NOT EXISTS ap_slots(account TEXT NOT NULL,day TEXT NOT NULL,asof TEXT NOT NULL,goal TEXT NOT NULL,paid INTEGER NOT NULL,PRIMARY KEY(account,day),UNIQUE(account,asof));
      CREATE TABLE IF NOT EXISTS ap_history(account TEXT NOT NULL,symbol TEXT NOT NULL,day TEXT NOT NULL,digest TEXT NOT NULL,PRIMARY KEY(account,symbol,day));
      CREATE TABLE IF NOT EXISTS ap_cache(account TEXT NOT NULL,symbol TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(account,symbol));
      CREATE TABLE IF NOT EXISTS ap_cooldown(provider TEXT PRIMARY KEY,until_at INTEGER NOT NULL);`);
    const meta=q('SELECT * FROM ap_meta').get();
    if(!meta)q('INSERT INTO ap_meta VALUES(?,1)').run(dataMode);
    else if(meta.mode!==dataMode||meta.version!==1)throw Error('Unexpected autonomous database mode/version');
    q("UPDATE ap_rounds SET status='UNKNOWN',reason='INTERRUPTED_NO_RESEND' WHERE status='SENT'").run();
    // SYNCING has not reserved a request. It is safe to rescan inside its original window.
    q("UPDATE ap_rounds SET status='INTERRUPTED',reason='RESTART_BEFORE_DISPATCH' WHERE status='SYNCING'").run();
  }).exclusive();
  let closing=false,sweeping=null,timer;
  const localChecks=new Map(),readers=new Map();
  function provider(){
    const p=dataMode==='live'?model?.status?.():null;
    const valid=supportedProvider(p);
    return {configured:!!(valid&&p.configured===true),host:valid?p.host:null,model:valid?p.model:null,protocol:valid?p.protocol:null};
  }
  function session(m,d){try{return calendar(m,d);}catch{return null;}}
  function catalogOf(mode){try{return catalogFor(mode,dataMode);}catch{return null;}}
  const membersAt=(mode,at)=>catalogMembership(catalogOf(mode),mode,dataMode,at);
  function replaceBook(a,g,next){
    // Evaluate the old active grant before any manual or automatic transition
    // can drop its goal constraint or increment the authorization version.
    if(dataMode==='live'&&next.state!==g.book.state&&['RUNNING','PAUSED'].includes(g.book.state)&&
      brokenPaidGrant(a,g,readGrant))a.auth.quotaMode='invalid';
    g.book=next;
  }
  function advanceGoal(a,g,inputs,at,day){
    // A read may have spanned a catalog update. Use current membership at
    // the actual write, both for matching and for authorizing new exposure.
    const members=membersAt(g.config.mode,at);
    replaceBook(a,g,book.advance(g,inputs,at,day,session,members));
    return members;
  }
  function previous(m,d){for(let i=1;i<=14;i++){const day=shift(d,-i),v=session(m,day);if(v===true)return day;if(v!==false)return null;}return null;}
  function markets(){return Object.keys(offsets).map(mode=>{
    const at=now(),day=dateAt(mode,at),c=catalogOf(mode),cal=session(mode,day),ready=!!catalogMembership(c,mode,dataMode,at),supported=ready&&[true,false].includes(cal);
    return {mode,currency:currencies[mode],supported,reason:supported?null:!ready?'CATALOG_UNAVAILABLE':'CALENDAR_UNAVAILABLE',catalogCount:c?.symbols?.length||0,catalogVersion:c?.version||null,scope:c?.scope||null,source:c?.source||null,sourceUrl:c?.sourceUrl||null,changeLog:c?.changeLog||[],effectiveDate:c?.effectiveDate||null};
  });}
  function raw(id){const a=q('SELECT * FROM ap_accounts WHERE id=?').get(id);if(!a)fail('ACCOUNT_NOT_FOUND');
    return {id,createdAt:a.created,policy:parse(a.policy),auth:parse(a.auth),cash:a.cash,latest:a.latest};}
  // A bad pointer must neither expose a different goal nor abort the other
  // accounts' sweep. Only a NULL pointer with no prior goals means IDLE.
  const matchingId="CASE WHEN json_valid(g.body) THEN json_extract(g.body,'$.id')=g.id ELSE 0 END";
  const latestLink=`g.id=a.latest AND g.account=a.id AND ${matchingId}`;
  const goalLink=q(`SELECT g.body, g.id IS NULL AND (a.latest IS NOT NULL OR
      EXISTS(SELECT 1 FROM ap_goals prior WHERE prior.account=a.id)) AS broken
    FROM ap_accounts a LEFT JOIN ap_goals g ON ${latestLink} WHERE a.id=?`);
  function latest(a){
    const row=goalLink.get(a.id);
    if(row.broken)fail('AUTH_CHANGED');
    return row.body===null?null:parse(row.body);
  }
  const grantQuery=q(`SELECT json_extract(body,'$.authorization') AS grant FROM ap_goals
    WHERE account=? AND id=? AND json_valid(body) AND json_extract(body,'$.id')=id AND json_type(body,'$.authorization')='object'`);
  function readGrant(accountId,goalId){
    const row=grantQuery.get(accountId,goalId);
    return row&&parse(row.grant);
  }
  const callPolicy=(a,g)=>resolvePolicy(a,g,readGrant);
  const counts=(id,d)=>q('SELECT COUNT(*) AS total,COUNT(CASE WHEN day=? THEN 1 END) AS today FROM ap_slots WHERE account=? AND paid=1').get(d,id);
  const saveA=a=>q('UPDATE ap_accounts SET auth=?,cash=?,latest=? WHERE id=?').run(string(a.auth),a.cash,a.latest,a.id);
  function saveGoal(a,g){
    q('UPDATE ap_goals SET state=?,body=? WHERE id=?').run(g.book.state,string(g),g.id);
    a.cash=g.book.cash;saveA(a);
  }
  function view(a,g){return {id:a.id,createdAt:a.createdAt,policy:a.policy,auth:a.auth,callPolicy:callPolicy(a,g),cash:a.cash,state:g?.book.state||'IDLE',used:counts(a.id,dateAt(a.policy.mode,now()))};}
  function account(id){const a=raw(id),g=latest(a);
    const goals=q("SELECT id,created AS createdAt,state,json_extract(body,'$.config.targetPct') AS targetPct,json_extract(body,'$.config.capital') AS capital,json_extract(body,'$.book.settlement.netReturnPct') AS finalReturnPct FROM ap_goals WHERE account=? ORDER BY created DESC,rowid DESC").all(id);
    const rounds=q('SELECT goal AS goalId,day,at,status,reason,body FROM ap_rounds WHERE account=? ORDER BY day DESC,rowid DESC LIMIT 120').all(id)
      .map(({body,...r})=>({...r,...parse(body)}));
    const summary=view(a,g);
    if(g){g.frozenAuth=g.authorization;delete g.authorization;}
    return {...summary,dataMode,goal:g,goals,rounds};
  }
  function list(){
    const healthy=[],invalid=[];
    for(const {id} of q('SELECT id FROM ap_accounts ORDER BY created DESC,rowid DESC').all()){
      const a=raw(id),row=goalLink.get(id);
      if(row.broken)invalid.push({...view({...a,auth:null},null),state:'INVALID'});
      else healthy.push(view(a,row.body===null?null:parse(row.body)));
    }
    return healthy.concat(invalid);
  }
  function cmd(op,id,v,key,newId){
    if(closing)fail('DESK_CLOSING');
    if(typeof key!=='string'||!/^[\x21-\x7e]{8,128}$/.test(key))fail('INVALID_ARGUMENT');
    const k=hash(key),sig=hash(stable([op,id,v])),r=q('SELECT * FROM ap_commands WHERE k=?').get(k);
    if(r){if(r.sig!==sig)fail('IDEMPOTENCY_CONFLICT');return r.account;}
    q('INSERT INTO ap_commands VALUES(?,?,?)').run(k,sig,newId);return null;
  }
  // cmd() has already inserted this request in the same transaction. An
  // untouched account has only its creation and this pending authorization.
  const firstAuthorization=id=>q('SELECT COUNT(*) FROM (SELECT 1 FROM ap_commands WHERE account=? LIMIT 3)').pluck().get(id)===2;
  const create=tx((body,key)=>{
    const id='auto_'+randomUUID(),replay=cmd('create',null,body,key,id);if(replay)return account(replay);
    const p=policy(body);if(!markets().find(m=>m.mode===p.mode)?.supported)fail('MARKET_UNAVAILABLE');
    q('INSERT INTO ap_accounts VALUES(?,?,?,?,?,NULL)').run(id,now(),string(p),string(blankAuth()),p.capital);return account(id);
  });
  const authorized=a=>a.auth.scheduled&&a.auth.allowMarket&&(dataMode==='demo'||a.auth.allowPaid&&provider().configured&&same(provider(),a.auth.provider));
  const canRun=(a,g)=>authorized(a)&&(dataMode==='demo'||['limited','unlimited'].includes(callPolicy(a,g).mode));
  const change=tx((id,op,body,key)=>{
    if(cmd(op,id,body,key,id))return account(id);
    const a=raw(id),g=latest(a),at=now(),day=dateAt(a.policy.mode,at);
    if(op==='authorize'){
      a.auth=authorize(a,g,body,{provider,fail,readGrant,firstAuthorization});
      if(g&&g.book.state==='RUNNING'&&(!authorized(a)||(dataMode==='live'&&!same(g.authorization?.provider,a.auth.provider))))replaceBook(a,g,book.pause(g.book,g.config,at,day));
      if(g)saveGoal(a,g);else saveA(a);
    }else if(op==='start'){
      exact(body,['targetPct']);if(!number(body.targetPct,0.01,1000))fail('INVALID_ARGUMENT');
      if(g&&g.book.state!=='SETTLED')fail('AUTOPILOT_CONFLICT');
      if(!canRun(a,g))fail('AUTH_CHANGED');
      if(!markets().find(m=>m.mode===a.policy.mode)?.supported)fail('MARKET_UNAVAILABLE');
      const gid='goal_'+randomUUID(),config={...a.policy,capital:a.cash,targetPct:body.targetPct,endDate:shift(day,a.policy.maxDays),symbols:[]};
      const goal={id:gid,createdAt:at,createdDay:day,observedDay:day,authorization:a.auth,config,baselineSymbols:[],baselineAt:null,book:book.initial(config,at)};
      a.latest=gid;saveA(a);
      q('INSERT INTO ap_goals VALUES(?,?,?,?,?)').run(gid,id,at,'RUNNING',string(goal));
    }else{
      exact(body,[]);if(!['pause','resume','end'].includes(op))fail('INVALID_ARGUMENT');
      if(!g||!['RUNNING','PAUSED'].includes(g.book.state))fail('AUTOPILOT_CONFLICT');
      if(op==='end')replaceBook(a,g,stopBook(g.book,g.config,{at,day,reason:'MANUAL'}));
      if(op==='pause'){if(g.book.state!=='RUNNING')fail('AUTOPILOT_CONFLICT');replaceBook(a,g,book.pause(g.book,g.config,at,day));}
      if(op==='resume'){
        if(g.book.state!=='PAUSED'||day>=g.config.endDate)fail('AUTOPILOT_CONFLICT');
        if(!canRun(a,g))fail('AUTH_CHANGED');
        g.book.state='RUNNING';
      }
      a.auth={...a.auth,version:a.auth.version+1};saveGoal(a,g);
    }
    return account(id);
  });
  const pin=tx((id,s,x)=>{
    const rows=q('SELECT day,digest FROM ap_history WHERE account=? AND symbol=? AND day>=? ORDER BY day').all(id,s,x.bars[0].date);
    const last=q('SELECT MAX(day) AS last FROM ap_history WHERE account=? AND symbol=?').get(id,s).last;
    if(last&&(last<x.bars[0].date||last>x.asOf))fail('NONOVERLAPPING_OR_OLDER_HISTORY');
    const prior=new Map(rows.map(r=>[r.day,r.digest]));
    const batch=new Map(x.bars.map(b=>[b.date,hash(string([b.open,b.high,b.low,b.close,b.volume]))]));
    if(rows.some(r=>batch.get(r.day)!==r.digest)||rows.length&&x.bars.some(b=>b.date>=rows[0].day&&b.date<=last&&!prior.has(b.date)))fail('MARKET_HISTORY_REVISED');
    const insert=q('INSERT INTO ap_history VALUES(?,?,?,?)');
    for(const [day,digest] of batch)if(!prior.has(day))insert.run(id,s,day,digest);
    q('INSERT OR REPLACE INTO ap_cache VALUES(?,?,?)').run(id,s,string(x));
  });
  function verify(a,s,d){
    const x=freezeMarket(d,{mode:a.policy.mode,symbol:s,dataMode,at:now()});
    pin(a.id,s,x);return x;
  }
  function guardedReader(a){
    // Stable reader identity gives the scanner a bounded per-account cache and
    // cooldown across visits/goals; the permission check belongs to THIS scan.
    if(!readers.has(a.id))readers.set(a.id,async(m,s,permit)=>{
      if(typeof permit!=='function'||!permit())fail('MARKET_PERMISSION_REVOKED');
      const detail=await read(m,s,permit);verify(a,s,detail);return detail;
    });
    return readers.get(a.id);
  }
  function stored(id,syms){
    const z={},st=q('SELECT body FROM ap_cache WHERE account=? AND symbol=?');
    for(const s of syms){const row=st.get(id,s);if(row)z[s]=parse(row.body);}return z;
  }
  const markMissed=tx((id)=>{
    const a=raw(id),g=latest(a);if(!g||g.book.state==='SETTLED')return;
    const at=now(),day=dateAt(a.policy.mode,at);
    if(at<g.book.updatedAt)return;
    const old=g.observedDay;
    for(let d=old;d<day&&d<=g.config.endDate;d=shift(d,1)){
      if(session(a.policy.mode,d)!==true)continue;
      q("INSERT OR IGNORE INTO ap_rounds(goal,account,day,at,status,reason) VALUES(?,?,?,?,'MISSED','MISSED_WINDOW')").run(g.id,id,d,at);
      q("UPDATE ap_rounds SET status='MISSED',reason='MISSED_WINDOW' WHERE goal=? AND day=? AND status='INTERRUPTED'").run(g.id,d);
    }
    g.observedDay=day;
    if(day>=g.config.endDate&&!g.book.trigger){
      // No strategy order may remain eligible merely because the process was offline.
      replaceBook(a,g,stopBook(g.book,g.config,{at,day,reason:'EXPIRY'}));
    }
    if(old!==day||g.book.updatedAt===at)saveGoal(a,g);
  });
  const setRound=(gid,day,status,reason)=>q('UPDATE ap_rounds SET status=?,reason=? WHERE goal=? AND day=?').run(status,reason,gid,day);
  const priorRound=(gid,day)=>q("SELECT status,json_extract(body,'$.marketCheckVersion') AS marketCheckVersion FROM ap_rounds WHERE goal=? AND day=?").get(gid,day);
  const roundData=(gid,day,body)=>q('UPDATE ap_rounds SET body=? WHERE goal=? AND day=?').run(string(body),gid,day);
  function portfolio(b,selected){
    if(!b.complete||!(b.nav>0)||!Number.isFinite(b.netReturnPct)||!Number.isFinite(b.drawdownPct)||Object.keys(b.positions).some(s=>!selected.includes(s)))return null;
    return {cashPct:b.cash/b.nav*100,weights:Object.fromEntries(selected.map(s=>[s,b.positions[s]?.weightPct||0])),returnPct:b.netReturnPct,drawdownPct:b.drawdownPct};
  }
  // Local deterministic demo is intentionally not a provider, callback or paid request.
  function demo(input,eligible,hasPending){
    const pick=input.config.symbols.find(s=>eligible.includes(s));
    const target=Math.min(20,input.config.singlePct,input.config.grossPct,input.config.turnoverPct);
    const targets=!hasPending&&!Object.values(input.portfolio.weights).some(Boolean)&&pick?[{symbol:pick,weightPct:target,citations:[input.facts.find(f=>f.symbol===pick).snapshotId],reason:'离线演示：用小额仓位展示模拟执行。'}]:[];
    return {targets,summary:targets.length?'离线规则选择一只合格样例。':hasPending?'已有在途模拟委托，等待后续可核验的开盘。':'离线规则保持当前组合。',counterargument:'演示规则不预测未来收益，也不是 AI 意见。',generationStatus:'demo-local-rule'};
  }
  function checkedProposal(response,payload,members){
    const {input,eligible}=payload,r=response;
    if(!r||!Array.isArray(r.targets)||r.targets.length>input.facts.length||[r.summary,r.counterargument].some(s=>typeof s!=='string'||!s.trim()||s.length>1200))fail('AI_PROPOSAL_REJECTED');
    const seen=new Set(),targets=[];
    for(const t of r.targets){
      const fact=input.facts.find(f=>f.symbol===t?.symbol);
      if(!fact||seen.has(t.symbol)||!number(t.weightPct,0,100)||typeof t.reason!=='string'||!t.reason.trim()||t.reason.length>1200||
        !Array.isArray(t.citations)||t.citations.length!==1||t.citations[0]!==fact.snapshotId)fail('AI_PROPOSAL_REJECTED');
      if(t.weightPct>(input.portfolio.weights[t.symbol]||0)&&(!eligible.includes(t.symbol)||!members?.has(t.symbol)))fail('INELIGIBLE_NEW_EXPOSURE');
      seen.add(t.symbol);targets.push({symbol:t.symbol,weightPct:t.weightPct,reason:t.reason,citations:[fact.snapshotId]});
    }
    return {targets,summary:r.summary,counterargument:r.counterargument,generationStatus:dataMode==='live'?'provider-response':'demo-local-rule'};
  }
  const prepare=tx((id,gid,day,ver,catalog,scan,expectedAsOf)=>{
    const a=raw(id),g=latest(a),at=now(),{selected,report,inputs,errors}=scan;
    if(closing||g?.id!==gid||g.book.state==='SETTLED'||!slot(a.policy.mode,at)||dateAt(a.policy.mode,at)!==day){
      setRound(gid,day,'SKIPPED','WINDOW_OR_GOAL_CHANGED');return;
    }
    const asOf=report.asOf;
    const approved=a.auth.version===ver&&authorized(a)&&g.book.state==='RUNNING';
    const members=advanceGoal(a,g,inputs,at,day);
    const eligible=scan.eligible.filter(s=>members?.has(s));
    const facts=selected.map(s=>inputs[s]?.facts),p=portfolio(g.book,selected);
    const detail={asOf,selected,eligible,report,proposal:null,receipt:null};
    let why=null;
    const budget=counts(id,day),receiptDay=q('SELECT day,asof FROM ap_slots WHERE account=? AND (day=? OR asof=?) LIMIT 1').get(id,day,asOf||'');
    if(g.book.state!=='RUNNING')why=g.book.state;
    else if(a.auth.version!==ver)why='STALE_AUTHORIZATION';
    else if(!a.auth.allowMarket||!a.auth.scheduled)why='NO_MARKET_AUTHORIZATION';
    else if(!members)why='CATALOG_UNAVAILABLE';
    else if(session(a.policy.mode,day)!==true||!expectedAsOf)why='CALENDAR_UNAVAILABLE';
    else if(report.blockedReason||report.requiredUnavailable?.length)why=report.blockedReason||'UNPRICED_REQUIRED_POSITION';
    else if(!selected.length)why='NO_ELIGIBLE_CANDIDATES';
    else if(!p||!asOf||asOf!==expectedAsOf||g.book.latestDay!==asOf||facts.some(f=>!f||f.asOf!==asOf)||Object.keys(g.book.positions).some(s=>!inputs[s]?.bars.at(-1)?.volume))why='INCOMPLETE_OR_STALE_MARKET';
    if(!why&&approved&&!g.baselineSymbols.length)book.bindBaseline(g,selected.filter(s=>eligible.includes(s)),at);
    if(!why&&dataMode==='live'&&(!same(g.authorization?.provider,a.auth.provider)||!same(provider(),a.auth.provider)))why='PROVIDER_AUTH_CHANGED';
    if(!why&&!approved)why='NO_MODEL_AUTHORIZATION';
    if(!why&&dataMode==='live'&&(q('SELECT until_at FROM ap_cooldown WHERE provider=?').get(stable(a.auth.provider))?.until_at||0)>at)why='PROVIDER_RATE_LIMITED';
    if(!why&&receiptDay)why=receiptDay.day===day?'ACCOUNT_DAY_ALREADY_USED':'NO_NEW_MARKET_DAY';
    if(!why&&dataMode==='live'){
      const policy=callPolicy(a,g);
      if(policy.mode!=='unlimited'){
        if(policy.mode!=='limited')why='NO_MODEL_AUTHORIZATION';
        else if(budget.total>=policy.totalLimit||budget.today>=policy.dailyLimit)why='CALL_BUDGET_EXHAUSTED';
      }
    }
    g.config.symbols=book.unique([...book.priority(g.book),...selected]);saveGoal(a,g);
    roundData(gid,day,detail);
    q('UPDATE ap_rounds SET evidence=? WHERE goal=? AND day=?').run(string({catalog,inputs,errors,facts,portfolio:p,authorization:a.auth}),gid,day);
    if(why){setRound(gid,day,'NO_PROPOSAL',why);return;}
    q('INSERT INTO ap_slots VALUES(?,?,?,?,?)').run(id,day,asOf,gid,dataMode==='live'?1:0);
    setRound(gid,day,'SENT',null);
    return {input:{config:{...g.config,symbols:selected},facts,portfolio:p,asOf},eligible,detail,identity:a.auth.provider,hasPending:g.book.orders.some(o=>o.kind==='STRATEGY'&&o.status==='PENDING')};
  });
  const settle=tx((id,gid,day,ver,payload,response,err)=>{
    const a=raw(id),g=latest(a),at=now(),r=payload.detail;
    if(dataMode==='live'){
      r.receipt={model:payload.identity.model,reportedModel:safeModel(response?.reportedModel??err?.reportedModel)?(response?.reportedModel??err.reportedModel):null,
        usage:response?.usage??err?.usage??null,cost:response?.cost??err?.cost??null};
    }
    let status='REJECTED',reason=null;
    if(err){
      reason=issue(err);if(['AI_TIMEOUT','AI_RESULT_UNKNOWN','INTERNAL_ERROR'].includes(reason))status='UNKNOWN';
      if(reason==='AI_RATE_LIMITED'&&Number.isSafeInteger(err.retryAt)&&err.retryAt>at)
        q('INSERT INTO ap_cooldown VALUES(?,?) ON CONFLICT(provider) DO UPDATE SET until_at=MAX(until_at,excluded.until_at)').run(stable(payload.identity),err.retryAt);
    }else if(closing||g?.id!==gid||g.book.state!=='RUNNING'||a.auth.version!==ver||!authorized(a)||dateAt(a.policy.mode,at)!==day||!slot(a.policy.mode,at)||day>=g.config.endDate)reason='STALE_AUTHORIZATION_OR_DATE';
    else if(dataMode==='live'&&(response?.reportedModel!==payload.identity.model||response?.model!==payload.identity.model))reason='AI_MODEL_MISMATCH';
    else {
      const members=membersAt(a.policy.mode,at);
      let applied;
      try{
        r.proposal=checkedProposal(response,payload,members);
        applied=book.applyTargets(g.book,g.config,{at,day,targets:r.proposal.targets});
      }catch(e){reason=issue(e);}
      // Only a proposal/calculation can be rejected. Let storage failures
      // roll back this entire transaction; the earlier SENT slot survives.
      if(applied){
        replaceBook(a,g,applied.book);saveGoal(a,g);
        r.retainedOrders=applied.retainedOrders;r.decisionAt=at;status=applied.changes?'APPLIED':'HOLD';
        if(!applied.changes)reason=applied.retainedOrders.length?'PENDING_ORDER_RETAINED':'CHOSE_NO_CHANGE';
      }
    }
    roundData(gid,day,r);setRound(gid,day,status,reason);
  });
  function access(id,gid,ver,day){
    if(closing)return false;
    const a=raw(id);
    return a.latest===gid&&a.auth.version===ver&&a.auth.scheduled&&a.auth.allowMarket&&dateAt(a.policy.mode,now())===day&&slot(a.policy.mode,now())&&session(a.policy.mode,day)===true;
  }
  async function protect(id,gid,ver,day,online){
    // No user read/view endpoint ever calls this. Off-window and after market
    // permission withdrawal only the local adapter or frozen archive is used.
    const a=raw(id),g=latest(a),syms=book.priority(g.book);
    const inputs=stored(id,syms),errors={};
    const canRead=()=>access(id,gid,ver,day);
    for(const s of syms){
      if(closing)break;
      try{
        let d;
        if(online&&canRead())d=await read(a.policy.mode,s,canRead);
        else if(readCached)d=await readCached(a.policy.mode,s);
        if(d)inputs[s]=verify(a,s,d);
      }catch(e){errors[s]=issue(e);if(['MARKET_HISTORY_REVISED','INVALID_IDENTITY','HISTORY_VERSION_MISMATCH'].includes(errors[s]))delete inputs[s];}
    }
    tx(()=>{
      const fresh=raw(id),goal=latest(fresh);if(goal?.id!==gid||goal.book.state==='SETTLED'||closing)return;
      const at=now(),actualDay=dateAt(fresh.policy.mode,at);if(at<goal.book.updatedAt)return;
      advanceGoal(fresh,goal,inputs,at,actualDay);saveGoal(fresh,goal);
      if(!slot(fresh.policy.mode,at))return;
      const prior=priorRound(gid,actualDay);
      const reason=goal.book.state==='SETTLED'?'SETTLED':!fresh.auth.allowMarket?'WAITING_FOR_MARKET_PERMISSION':goal.book.state;
      const body={asOf:goal.book.latestDay,selected:[],eligible:[],errors,marketCheckVersion:online?ver:prior?.marketCheckVersion??null};
      if(!prior)q('INSERT INTO ap_rounds(goal,account,day,at,status,reason,body) VALUES(?,?,?,?,?,?,?)').run(gid,id,actualDay,at,'PROTECTION',reason,string(body));
      else if(prior.status==='PROTECTION')q('UPDATE ap_rounds SET reason=?,body=? WHERE goal=? AND day=?').run(reason,string(body),gid,actualDay);
    })();
  }
  async function visit(id){
    const at=now(),a=raw(id),g=latest(a);if(closing||!g||g.book.state==='SETTLED'||at<g.book.updatedAt)return;
    const mode=a.policy.mode,day=dateAt(mode,at),gid=g.id,ver=a.auth.version;
    const inSlot=slot(mode,at),marketDay=session(mode,day),old=priorRound(gid,day);
    const allow=a.auth.allowMarket&&a.auth.scheduled,online=inSlot&&marketDay===true&&allow;
    if(!inSlot||old&&!['INTERRUPTED','PROTECTION'].includes(old.status)||g.book.state!=='RUNNING'||!online){
      if(inSlot&&!old&&g.book.state==='RUNNING'&&marketDay!==true){
        q('INSERT OR IGNORE INTO ap_rounds(goal,account,day,at,status,reason) VALUES(?,?,?,?,?,?)').run(gid,id,day,at,'SKIPPED',marketDay===false?'MARKET_CLOSED':'CALENDAR_UNAVAILABLE');
      }
      const stamp=gid+'|'+g.book.state+'|'+ver+'|'+day+'|'+inSlot;
      const last=localChecks.get(id);if(last?.stamp===stamp&&last.at>at-15*60000)return;
      localChecks.set(id,{stamp,at});
      await protect(id,gid,ver,day,online&&g.book.state!=='RUNNING'&&(!old||old.status==='PROTECTION'&&old.marketCheckVersion!==ver));
      return;
    }
    q("INSERT INTO ap_rounds(goal,account,day,at,status) VALUES(?,?,?,?,'SYNCING') ON CONFLICT(goal,day) DO UPDATE SET at=excluded.at,status='SYNCING',reason=NULL").run(gid,id,day,at);
    const canRead=()=>access(id,gid,ver,day),catalog=catalogOf(mode),expectedAsOf=previous(mode,day);
    try{
      const members=catalogMembership(catalog,mode,dataMode,at);
      if(!expectedAsOf||!members){
        setRound(gid,day,'SKIPPED',!expectedAsOf?'CALENDAR_UNAVAILABLE':'CATALOG_UNAVAILABLE');
        await protect(id,gid,ver,day,online);return;
      }
      const scan=await scanCatalog({catalog,priority:book.priority(g.book,members),required:book.required(g.book,members),mode,dataMode,at,now,calendar:session,canRead,expectedAsOf,
        read:guardedReader(a)});
      // No proposal from a partial local queue. The next scheduled visit will
      // recheck the window, authorization and daily slot before any dispatch.
      if(['CENTER_BUSY','CENTER_CLOSING'].includes(scan.report.stopReason)){
        setRound(gid,day,'INTERRUPTED',scan.report.stopReason);
        if(!closing)await protect(id,gid,ver,day,false);
        return;
      }
      const payload=prepare(id,gid,day,ver,catalog,scan,expectedAsOf);if(!payload)return;
      // No asynchronous work between durable reservation and dispatch. Every
      // subsequent outcome (even a crash) spends this account/day/as-of slot.
      let response,err;
      try{response=dataMode==='demo'?demo(payload.input,payload.eligible,payload.hasPending):await model.propose(payload.input);}catch(e){err=e;}
      settle(id,gid,day,ver,payload,response,err);
    }catch(e){
      const r=priorRound(gid,day);if(r&&['SYNCING','SENT'].includes(r.status))setRound(gid,day,r.status==='SENT'?'UNKNOWN':'FAILED',issue(e));
    }
  }
  function tick(){
    if(closing||sweeping)return sweeping;
    sweeping=Promise.resolve().then(async()=>{
      const ids=q(`SELECT a.id FROM ap_accounts a JOIN ap_goals g ON ${latestLink}
        WHERE g.state<>'SETTLED' ORDER BY CASE g.state WHEN 'EXIT_PENDING' THEN 0 ELSE 1 END,a.created,a.rowid`).all().map(r=>r.id);
      for(const id of ids)markMissed(id);
      for(const id of ids){if(closing)break;await visit(id);}
    }).finally(()=>{sweeping=null;});
    return sweeping;
  }
  if(autoTick){
    const poll=()=>{Promise.resolve(tick()).catch(()=>console.warn('[Autopilot] local scheduler unavailable'));};
    timer=setInterval(poll,10000);timer.unref();queueMicrotask(poll);
  }
  return {create,change,account,list,tick,status:()=>({enabled:true,dataMode,provider:provider(),markets:markets(),busy:!!sweeping}),
    async close(){closing=true;clearInterval(timer);await Promise.allSettled(sweeping?[sweeping]:[]);}};
}
module.exports={createAutopilotDesk};
