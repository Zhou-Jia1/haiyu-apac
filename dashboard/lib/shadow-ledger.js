'use strict';

// Dedicated, borrowed SQLite connection. No network, model, broker, or Paper dependency.
const { createHash } = require('node:crypto');
const { resolveStock } = require('./market-data-source');
const INITIAL_CAPITAL = 100000, FEE = 0.001, SLIP = 0.0005, DAY_MS = 86400000;
const ZONES = {hk:'Asia/Hong_Kong',cn:'Asia/Shanghai',jp:'Asia/Tokyo',kr:'Asia/Seoul'};
const calendars = Object.fromEntries(Object.entries(ZONES).map(([mode,timeZone])=>[mode,
  new Intl.DateTimeFormat('sv-SE',{timeZone,year:'numeric',month:'2-digit',day:'2-digit'})]));
const moneyTime = n=>Number.isSafeInteger(n) && n>0 && n<8640000000000000;
const sha = body=>createHash('sha256').update(body).digest('hex');
const ymd = d=>typeof d==='string' && /^\d{4}-\d\d-\d\d$/.test(d) &&
  Number.isFinite(Date.parse(d)) && new Date(d).toISOString().slice(0,10)===d;
const take = (obj,keys)=>Object.fromEntries(keys.filter(k=>Object.hasOwn(obj,k)).map(k=>[k,obj[k]]));
function fail(code) {throw Object.assign(new Error(code),{code});}
function requireMode(mode) {if (!Object.hasOwn(ZONES,mode)) fail('INVALID_ARGUMENT');}
const identityKeys=['id','mode','exchange','type','symbol','providerSymbol','currency'];
const barKeys=['date','open','high','low','close','volume'];

// Limit the frozen record to local market facts. No watchlist notes or account fields.
function freezeDetail(input) {
  if (!input || typeof input!=='object') return null;
  const {instrument:i,quote:q,history:h}=input;
  const result={instrument:i?take(i,[...identityKeys,'origin','name']):null,dataMode:input.dataMode,
    quote:q?take(q,['source','currency','capturedAt','receivedAt','price','returnedProviderSymbol','freshness']):null,
    history:h?{...take(h,['id','source','interval','priceBasis','receivedAt','returnedProviderSymbol',
      'startDate','endDate','count','missingVolumeCount']),bars:Array.isArray(h.bars)&&h.bars.length<=20000
        ?h.bars.map(b=>b&&{...take(b,barKeys),volume:b.volume??null}):null}:null};
  if (input.attempts) result.attempts=Object.fromEntries(['quote','history'].map(k=>[k,input.attempts[k]
    ?take(input.attempts[k],['ok','at','lastSuccessAt','code','message']):null]));
  return result;
}
function verify(detail,mode,symbol,dataMode,at) {
  const i=detail?.instrument, h=detail?.history;
  if (!i) return 'UNVERIFIED_HISTORY';
  if (detail.dataMode!==dataMode) return 'DATA_MODE_MISMATCH';
  let expected;
  try {expected=resolveStock(mode,symbol);} catch {return 'IDENTITY_MISMATCH';}
  if (expected.symbol!==symbol || identityKeys.some(k=>i[k]!==expected[k])) return 'IDENTITY_MISMATCH';
  if (!h || h.interval!=='1d' || !Array.isArray(h.bars) || !h.bars.length ||
      !moneyTime(h.receivedAt)) return 'UNVERIFIED_HISTORY';
  if (h.receivedAt>at) return 'HISTORY_FROM_FUTURE';
  // Presently only the local store's verified Yahoo adapter or labelled demo seed is supported.
  if (dataMode==='live') {
    const returned=h.returnedProviderSymbol;
    if (i.origin==='demo' || h.source!=='Yahoo' || h.priceBasis!=='provider-ohlc' ||
      !(returned===expected.providerSymbol || (mode==='hk' && typeof returned==='string' &&
        /^\d{1,5}\.HK$/.test(returned) && Number(returned.split('.')[0])===Number(symbol)))) return 'UNVERIFIED_HISTORY';
  } else if (h.source!=='DEMO' || h.priceBasis!=='demo-synthetic') return 'DATA_MODE_MISMATCH';
  const localReceived=calendars[mode].format(h.receivedAt);
  let last='';
  for (const b of h.bars) {
    if (!b || !ymd(b.date) || b.date<=last || ![b.open,b.high,b.low,b.close].every(n=>
      Number.isFinite(n)&&n>=1e-8&&n<=1e12) || b.low>Math.min(b.open,b.close) || b.high<Math.max(b.open,b.close) ||
      !(b.volume===null || (Number.isFinite(b.volume)&&b.volume>=0))) return 'UNVERIFIED_HISTORY';
    if (b.date>localReceived) return 'HISTORY_FROM_FUTURE';
    last=b.date;
  }
  if (h.endDate!==last || h.startDate!==h.bars[0].date ||
      h.id!==sha(JSON.stringify([i.id,h.source,h.interval,h.priceBasis,h.bars]))) return 'UNVERIFIED_HISTORY';
  if ((Date.parse(calendars[mode].format(at))-Date.parse(last))/DAY_MS>7) return 'OUTDATED_HISTORY';
  if (detail.attempts?.history?.ok===false) return 'SYNC_FAILED';
  return null;
}

function newAccount() {
  return {cash:INITIAL_CAPITAL,quantity:0,peak:INITIAL_CAPITAL,drawdown:0,nav:null,sampleCount:0,lastDate:null,pending:null};
}
function mark(book,bar,historyId) {
  let fill=null;
  if (book.pending && bar.date>book.pending.exchangeDate) {
    const {side,at,day}=book.pending;
    const buy=side==='BUY', price=bar.open*(buy?1+SLIP:1-SLIP);
    // Fractional shadow units (not a broker lot); leave no negative cash from rounding.
    const quantity=buy?(book.cash/(1+FEE))/price:book.quantity;
    const gross=quantity*price, fee=gross*FEE;
    book.cash=buy?0:gross-fee;book.quantity=buy?quantity:0;
    fill={side,date:bar.date,open:bar.open,price,quantity,fee,slippage:Math.abs(price-bar.open)*quantity,
      historyId,decisionAt:at,decisionDay:day};
    book.pending=null;
  }
  book.nav=book.cash+book.quantity*bar.close;
  book.peak=Math.max(book.peak,book.nav);
  book.drawdown=Math.max(book.drawdown,(1-book.nav/book.peak)*100);
  book.sampleCount++;book.lastDate=bar.date;
  return fill;
}
function publicBook(book,fill) {
  if (!book) return null;
  return {status:book.pending?(book.pending.side==='BUY'?'PENDING_ENTRY':'PENDING_EXIT'):(book.quantity>0?'LONG':'FLAT'),
    initialCapital:INITIAL_CAPITAL,cash:book.cash,quantity:book.quantity,pending:book.pending,fill,
    nav:book.nav,sampleCount:book.sampleCount,lastDate:book.lastDate,
    maxDrawdownPct:book.sampleCount?book.drawdown:null,returnPct:book.sampleCount?(book.nav/INITIAL_CAPITAL-1)*100:null};
}

const schema = `
  CREATE TABLE IF NOT EXISTS shadow_database(singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    data_mode TEXT NOT NULL CHECK(data_mode IN ('live','demo')),version INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS shadow_days(mode TEXT NOT NULL,day TEXT NOT NULL,at INTEGER NOT NULL,
    trigger TEXT NOT NULL,summary TEXT NOT NULL,report TEXT NOT NULL,PRIMARY KEY(mode,day));
  CREATE TABLE IF NOT EXISTS shadow_accounts(mode TEXT NOT NULL,symbol TEXT NOT NULL,state TEXT,
    scans INTEGER NOT NULL,qualified INTEGER NOT NULL,PRIMARY KEY(mode,symbol));
  CREATE TABLE IF NOT EXISTS shadow_bars(mode TEXT NOT NULL,symbol TEXT NOT NULL,date TEXT NOT NULL,
    body TEXT NOT NULL,PRIMARY KEY(mode,symbol,date));
  CREATE TABLE IF NOT EXISTS shadow_inputs(id TEXT PRIMARY KEY,body TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS shadow_frozen(mode TEXT NOT NULL,day TEXT NOT NULL,symbol TEXT NOT NULL,
    input_id TEXT REFERENCES shadow_inputs(id),audit TEXT NOT NULL,PRIMARY KEY(mode,day,symbol));
`;

function createShadowLedger({db,dataMode}) {
  if (!['demo','live'].includes(dataMode)) fail('INVALID_ARGUMENT');
  db.pragma('foreign_keys=ON');
  db.transaction(()=>{
    const tables=db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'").all();
    if (tables.length && !tables.some(r=>r.name==='shadow_database')) fail('DATA_MODE_MISMATCH');
    db.exec(schema);
    const meta=db.prepare('SELECT data_mode,version FROM shadow_database WHERE singleton=1').get();
    if (meta && (meta.data_mode!==dataMode || meta.version!==1)) fail('DATA_MODE_MISMATCH');
    if (!meta) db.prepare('INSERT INTO shadow_database VALUES(1,?,1)').run(dataMode);
  }).immediate();
  const dayById=db.prepare('SELECT report FROM shadow_days WHERE mode=? AND day=?');
  const recent=db.prepare('SELECT mode,day,at,trigger,summary FROM shadow_days WHERE mode=? ORDER BY day DESC LIMIT ?');
  const latest=db.prepare('SELECT day,at FROM shadow_days WHERE mode=? ORDER BY day DESC LIMIT 1');
  const getAccount=db.prepare('SELECT state,scans,qualified FROM shadow_accounts WHERE mode=? AND symbol=?');
  const known=db.prepare('SELECT symbol FROM shadow_accounts WHERE mode=? AND state IS NOT NULL ORDER BY symbol');
  const saveAccount=db.prepare(`INSERT INTO shadow_accounts VALUES(?,?,?,?,?) ON CONFLICT(mode,symbol)
    DO UPDATE SET state=excluded.state,scans=excluded.scans,qualified=excluded.qualified`);
  const priorBars=db.prepare('SELECT date,body FROM shadow_bars WHERE mode=? AND symbol=? AND date BETWEEN ? AND ? ORDER BY date');
  const saveBar=db.prepare('INSERT INTO shadow_bars VALUES(?,?,?,?)');
  const saveReport=db.prepare('INSERT INTO shadow_days VALUES(?,?,?,?,?,?)');
  const saveInput=db.prepare('INSERT OR IGNORE INTO shadow_inputs VALUES(?,?)');
  const saveAudit=db.prepare('INSERT INTO shadow_frozen VALUES(?,?,?,?,?)');
  const readInput=db.prepare(`SELECT i.body,f.audit FROM shadow_frozen f LEFT JOIN shadow_inputs i ON i.id=f.input_id
    WHERE f.mode=? AND f.day=? AND f.symbol=?`);
  const tracked=mode=>{requireMode(mode);return known.all(mode);};
  const getDay=(mode,day)=>{requireMode(mode);return JSON.parse(dayById.get(mode,day)?.report??'null');};
  const list=(mode,limit=30)=>{
    requireMode(mode);
    if (!Number.isSafeInteger(limit)||limit<1||limit>100) fail('INVALID_ARGUMENT');
    return recent.all(mode,limit).map(r=>({...r,summary:JSON.parse(r.summary)}));
  };
  function frozen(mode,day,symbol) {
    requireMode(mode);
    const r=readInput.get(mode,day,symbol);
    return r?{...JSON.parse(r.audit),detail:JSON.parse(r.body)}:null;
  }
  function recordSymbol({mode,day,at},row) {
    const {symbol,member}=row;
    let detail=freezeDetail(row.detail);
    const proposed=row.decision;
    if (!['ENTRY','EXIT','OBSERVE','ABSTAIN','BLOCKED'].includes(proposed?.kind) ||
        typeof proposed.reason!=='string') fail('INVALID_ARGUMENT');
    const old=getAccount.get(mode,symbol);
    let state=JSON.parse(old?.state??'null'),scans=old?.scans??0,qualifiedCount=old?.qualified??0;
    const local=calendars[mode].format(at), h=detail?.history;
    let issue=verify(detail,mode,symbol,dataMode,at), fresh=false, code=issue;
    let fill=null,benchFill=null;
    const revisions=[];
    if (!issue) {
      const receivedDate=calendars[mode].format(h.receivedAt);
      const proved=h.bars.filter(b=>b.date<receivedDate);
      if (state && h.endDate<state.cutoff) issue='OUTDATED_HISTORY';
      else if (state && h.startDate>(state.cursor??state.cutoff)) issue='HISTORY_GAP';
      else if (state) {
        // Compare overlapping proven bars; do not mix split/revised numbers into the old series.
        const stored=new Map(priorBars.all(mode,symbol,h.startDate,h.endDate).map(r=>[r.date,r.body]));
        const incoming=new Map(h.bars.map(b=>[b.date,b]));
        for (const [date,body] of stored) {
          const b=incoming.get(date);
          if (!b || JSON.stringify(b)!==body) revisions.push({date,before:JSON.parse(body),after:b??null});
        }
        for (const b of proved) if (state.firstDate && b.date>=state.firstDate &&
          b.date<=state.cursor && !stored.has(b.date)) revisions.push({date:b.date,before:null,after:b});
        if (revisions.length) issue='HISTORY_REVISION';
      }
      if (!issue && (member || state)) {
        const start=!state;
        if (!state) state={instrument:detail.instrument,startedAt:at,startDate:local,firstDate:null,cursor:null,cutoff:null,
          position:newAccount(),benchmark:{...newAccount(),pending:{side:'BUY',at,day,exchangeDate:local}}};
        fresh=!state.cutoff || h.endDate>state.cutoff;
        let marked=false;
        for (const b of proved) {
          if (state.cursor && b.date<=state.cursor) continue;
          saveBar.run(mode,symbol,b.date,JSON.stringify(b));
          state.firstDate??=b.date;state.cursor=b.date;
          if (b.date<=state.startDate) continue;
          fill=mark(state.position,b,h.id)??fill;
          benchFill=mark(state.benchmark,b,h.id)??benchFill;
          marked=true;
        }
        state.cutoff=h.endDate;
        code=start?'STARTED':(marked?'VALUED':(fresh?'AWAITING_CLOSE':'NO_NEW_BAR'));
      }
      code=issue??code;
    }
    // STALE_QUOTE means the complete AI research was verified, but execution was vetoed.
    const signal=['ENTRY','EXIT','OBSERVE'].includes(proposed.kind) ||
      (proposed.kind==='BLOCKED' && proposed.reason==='STALE_QUOTE');
    const researchAsOf=!(proposed.availableAt>at || issue==='DATA_MODE_MISMATCH');
    const auditProposed=researchAsOf?proposed:null;
    let decision=auditProposed?{...proposed}:{kind:'ABSTAIN',reason:'SOURCE_TIME_INVALID'}, qualified=false;
    const gate=(reason,kind='BLOCKED')=>{decision=auditProposed
      ?{...proposed,kind,reason,researchKind:proposed.kind,researchReason:proposed.reason}:{kind,reason};};
    if (!member) gate('WATCHLIST_REMOVED','ABSTAIN');
    else if (signal) {
      if (dataMode!=='live') gate('DEMO_MODE','ABSTAIN');
      else if (issue || !fresh) gate(issue??'NO_NEW_BAR');
      else if (!proposed.taskId || !proposed.snapshotId || !moneyTime(proposed.availableAt) ||
          proposed.availableAt>at || proposed.historyId!==h.id) gate('UNVERIFIED_RESEARCH');
      else {
        qualified=true;
        if (proposed.kind==='ENTRY' || proposed.kind==='EXIT') {
          const buy=proposed.kind==='ENTRY',book=state.position;
          if (book.pending || (buy?book.quantity>0:book.quantity===0)) gate('POSITION_CONFLICT');
          else book.pending={side:buy?'BUY':'SELL',at,day,exchangeDate:local,taskId:proposed.taskId,snapshotId:proposed.snapshotId};
        }
      }
    }
    if (member) {scans++;if (qualified) qualifiedCount++;}
    saveAccount.run(mode,symbol,state?JSON.stringify(state):null,scans,qualifiedCount);
    const position=publicBook(state?.position,fill), benchmark=publicBook(state?.benchmark,benchFill);
    // Rejection can explain that future/foreign data was presented without leaking that data in a past report.
    if (issue==='DATA_MODE_MISMATCH') detail=null;
    if (issue==='HISTORY_FROM_FUTURE') detail.history=null;
    if (detail?.quote && (detail.quote.receivedAt>at || detail.quote.capturedAt>at)) detail.quote=null;
    if (detail?.attempts) for (const k of ['quote','history']) if (detail.attempts[k]?.at>at) detail.attempts[k]=null;
    const valuation={code,lastDate:state?.cursor??null,historyId:detail?.history?.id??null,receivedAt:detail?.history?.receivedAt??null,
      revisionCount:revisions.length};
    const performance={sampleCount:position?.sampleCount??0,relativePct:position?.sampleCount
      ?position.returnPct-benchmark.returnPct:null,decisionCount:scans,qualifiedCount,coveragePct:scans?qualifiedCount/scans*100:null};
    const inputBody=detail?JSON.stringify(detail):null, inputId=inputBody?sha(inputBody):null;
    if (inputId) saveInput.run(inputId,inputBody);
    saveAudit.run(mode,day,symbol,inputId,JSON.stringify({mode,day,symbol,at,member,decision,
      proposed:auditProposed,valuation:{...valuation,revisions}}));
    return {symbol,member,instrument:state?.instrument??(issue?null:detail?.instrument)??null,currency:state?.instrument.currency??null,
      decision,qualified,position,benchmark,performance,valuation};
  }
  const record=db.transaction(({mode,day,at,trigger,rows,commitClock})=>{
    requireMode(mode);
    if (!ymd(day)||!moneyTime(at)||typeof trigger!=='string'||!trigger.length||trigger.length>32) fail('INVALID_ARGUMENT');
    const saved=dayById.get(mode,day);
    if (saved) return saved.report;
    const prev=latest.get(mode);
    if (prev && (day<prev.day || at<prev.at)) fail('SHADOW_OUT_OF_ORDER');
    if (!Array.isArray(rows)) fail('INVALID_ARGUMENT');
    const seen=new Set();
    for (const r of rows) {
      if (!r || typeof r.symbol!=='string' || !r.symbol || r.symbol.length>64 ||
          typeof r.member!=='boolean' || seen.has(r.symbol)) fail('INVALID_ARGUMENT');
      seen.add(r.symbol);
    }
    // Even an omitted/failed refresh cannot hide a formerly observed position.
    const missing=tracked(mode).filter(r=>!seen.has(r.symbol)).map(r=>({...r,member:false,detail:null,
      decision:{kind:'ABSTAIN',reason:'WATCHLIST_REMOVED'}}));
    const result=[...rows,...missing].map(row=>recordSymbol({mode,day,at},row));
    const members=result.filter(r=>r.member);
    const summary={scanned:members.length,qualified:members.filter(r=>r.qualified).length,
      observed:members.filter(r=>r.decision.kind==='OBSERVE').length,blocked:members.filter(r=>r.decision.kind==='BLOCKED').length,
      abstained:members.filter(r=>r.decision.kind==='ABSTAIN').length,
      pending:result.filter(r=>r.position?.pending || r.benchmark?.pending || !r.position?.sampleCount ||
        !['STARTED','VALUED','NO_NEW_BAR','AWAITING_CLOSE'].includes(r.valuation.code)).length};
    const report={mode,dataMode,day,at,trigger,summary,rows:result,
      assumptions:{initialCapital:INITIAL_CAPITAL,feeBps:FEE*10000,slippageBps:SLIP*10000,units:'fractional'}};
    const body=JSON.stringify(report);
    saveReport.run(mode,day,at,trigger,JSON.stringify(summary),body);
    // The caller's local clock is checked after writing the potentially large audit and immediately
    // before committing. If the exchange or scan day rolled over, all inserts are rolled back.
    if (commitClock) {
      const end=commitClock();
      if (!moneyTime(end) || end<at || calendars[mode].format(end)!==calendars[mode].format(at) ||
          calendars.cn.format(end)!==day) fail('SHADOW_DAY_CHANGED');
    }
    return body;
  });
  return {tracked,getDay,list,frozen,record:args=>JSON.parse(record.immediate(args))};
}
module.exports={createShadowLedger};
