'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { validateAnalysis } = require('./ai-provider');

// All public failures are allowlisted. Never retain a provider body, transport
// exception or storage error in the research archive, even when no redactor is supplied.
const failures = Object.freeze({
  INVALID_ARGUMENT:[400,'研究参数、标的或输入快照无效。'],
  IDEMPOTENCY_CONFLICT:[409,'此幂等键已用于不同的研究请求。'],
  TASK_BUSY:[429,'研究队列已满；请等待当前任务完成。'],
  TASK_CLOSING:[503,'任务中心正在关闭，不再接受新任务。'],
  STORAGE_ERROR:[503,'研究任务库写入或读取失败；请检查数据目录和磁盘。'],
  DATA_MODE_MISMATCH:[409,'研究库与任务必须采用相同数据模式，不能混用演示和真实输入。'],
  AI_CONTEXT_DEMO:[422,'演示数据不会发送给真实模型。'],
  AI_CONTEXT_UNAVAILABLE:[422,'没有可核验的报价或日线，未调用模型。'],
  AI_INVALID_RESPONSE:[502,'模型结构、反向论据或引用校验失败，未生成可用分析。'],
  AI_NOT_CONFIGURED:[503,'模型服务未配置，未生成分析。'],
  AI_AUTH_FAILED:[502,'模型服务拒绝认证或模型权限，请检查本机配置。'],
  AI_RATE_LIMITED:[429,'模型服务限流，请稍后手动重试。'],
  AI_BUSY:[409,'模型服务已有在途请求，未重复发送。'],
  AI_UPSTREAM_FAILED:[502,'模型服务未返回可用结果；未自动重试。'],
  AI_OUTCOME_UNKNOWN:[502,'模型请求可能已发送，结果及费用未知；不能撤回已发送的请求，不会自动重发。'],
  AI_RESTART_CANCELLED:[409,'重启前仍在排队，未调用模型；如需运行请手动新建任务。'],
  TASK_CANCELLED:[409,'已停止此任务，不再保存后续结果。'],
  EXPERIMENT_FAILED:[422,'本地实验未完成。请核对数据覆盖、成本和参数。'],
  HISTORY_REQUIRED:[422,'实验标的缺少日线。请先同步历史数据。'],
  INVALID_HISTORY:[422,'日线数据无效，请核验原始输入。'],
  CURRENCY_MISMATCH:[422,'跨币种组合缺少汇率，无法按同一计价币回放。'],
  PRICE_BASIS_MISMATCH:[422,'标的之间的价格口径不一致，无法公平比较。'],
  INSUFFICIENT_HISTORY:[422,'可用的共同交易日不足，请扩大数据覆盖或调整回看窗口。'],
  NUMERIC_RANGE:[422,'参数或行情超出支持的数值范围。'],
  EXPERIMENT_BUSY:[429,'实验计算资源繁忙，请稍后人工重试。'],
  EXPERIMENT_CANCELLED:[409,'实验计算已停止。'],
});
function issue(code) {
  const [httpStatus,message] = failures[code];
  return Object.assign(new Error(message),{code,httpStatus});
}
function fail(code) { throw issue(code); }
function note(code) { return {code,message:failures[code][1]}; }
const digest = s => createHash('sha256').update(s).digest('hex');
const finitePos = n=>Number.isFinite(n)&&n>0;
const time = n=>Number.isSafeInteger(n)&&n>0;
const label = (s,len=128)=>typeof s==='string' && s.trim().length>0 && s.length<=len;
const isObject = x=>x!=null && typeof x==='object' && !Array.isArray(x);
const marketMode = s=>['hk','cn','jp','kr'].includes(s);
const take = (obj,keys)=>Object.fromEntries(keys.filter(k=>Object.hasOwn(obj,k)).map(k=>[k,obj[k]]));
const stable = value=>JSON.stringify(value,(_key,v)=>isObject(v)
  ? Object.fromEntries(Object.entries(v).sort(([a],[b])=>a<b?-1:a>b?1:0)) : v);

// Pin only source facts, not access-time freshness, last sync attempts, any
// caller-supplied account metadata, or the mutable market database itself.
function pin(detail) {
  const i=detail?.instrument;
  if (!i || !marketMode(i.mode) || !label(i.id) || !label(i.symbol,32) ||
      !['demo','live'].includes(detail.dataMode)) fail('INVALID_ARGUMENT');
  const instrument=take(i,['id','mode','exchange','type','symbol','providerSymbol','currency','name','origin']);
  let quote=null,history=null;
  const q=detail.quote,h=detail.history;
  if (q) {
    if (!label(q.source) || !finitePos(q.price) || !time(q.capturedAt) || !label(q.currency,8)) fail('INVALID_ARGUMENT');
    quote=take(q,['source','price','currency','capturedAt','receivedAt','returnedProviderSymbol']);
  }
  if (h) {
    if (!label(h.id) || !label(h.source) || !label(h.interval) || !label(h.priceBasis) ||
      !Array.isArray(h.bars) || !h.bars.length || h.bars.length>20000) fail('INVALID_ARGUMENT');
    let lastDate='';
    const bars=h.bars.map(b=>{
      if (!b || typeof b.date!=='string' || !/^\d{4}-\d\d-\d\d$/.test(b.date) || b.date<=lastDate ||
        ![b.open,b.high,b.low,b.close].every(finitePos) || b.low>Math.min(b.open,b.close) ||
        b.high<Math.max(b.open,b.close) || (b.volume!=null && !(Number.isFinite(b.volume)&&b.volume>=0))) fail('INVALID_ARGUMENT');
      lastDate=b.date;
      return {date:b.date,open:b.open,high:b.high,low:b.low,close:b.close,volume:b.volume??null};
    });
    history={...take(h,['id','source','interval','priceBasis','receivedAt','returnedProviderSymbol']),
      bars,startDate:bars[0].date,endDate:lastDate,count:bars.length,missingVolumeCount:bars.filter(b=>b.volume===null).length};
  }
  return {instrument,dataMode:detail.dataMode,quote,history};
}
function publicFacts(input,at) {
  const {instrument, dataMode, quote, history}=input;
  const facts={mode:instrument.mode,symbol:instrument.symbol,dataMode,quote:null,history:null};
  if (quote) facts.quote={...quote, quality:at>=quote.capturedAt&&at-quote.capturedAt<=60000?'FRESH':'STALE',
    ageMs:Math.max(0,at-quote.capturedAt)};
  if (history) {
    const recent=history.bars.slice(-60), first=recent[0], last=recent.at(-1);
    facts.history={id:history.id,source:history.source,interval:history.interval,priceBasis:history.priceBasis,
      count:history.count,startDate:history.startDate,endDate:history.endDate,
      windowBars:recent.length,firstDate:first.date,lastDate:last.date,firstClose:first.close,lastClose:last.close,
      low:Math.min(...recent.map(b=>b.low)),high:Math.max(...recent.map(b=>b.high)),
      changePct:(last.close/first.close-1)*100,missingVolumeCount:history.missingVolumeCount};
  }
  return facts;
}
async function analyze(ai,input,params,createdAt,now,redact) {
  if (typeof ai?.analyze !== 'function') fail('AI_NOT_CONFIGURED');
  const facts=publicFacts(input,createdAt), question=redact(params.question);
  const generated=await ai.analyze(facts,question);
  const analysis=validateAnalysis(JSON.stringify(redact(generated?.analysis)));
  const citations=[...new Set(analysis.citations)].map(source=>{
    if (!facts[source]) fail('AI_INVALID_RESPONSE');
    const ref={source,snapshotId:input.snapshotId,provider:facts[source].source};
    return source==='quote' ? {...ref,capturedAt:facts.quote.capturedAt} : {...ref,historyId:facts.history.id};
  });
  const missingFacts=['未提供可核验的公告、财报、公司基本面或交易日历。'];
  if (!facts.quote) missingFacts.push('无可核验的报价快照。');
  if (facts.quote?.quality==='STALE') missingFacts.push('报价在创建任务时已陈旧，不能证明最新成交价。');
  if (!facts.history) missingFacts.push('没有可核验的日线，无法判断历史走势。');
  if (facts.history?.missingVolumeCount) missingFacts.push('部分日线成交量未知。');
  if (facts.history) missingFacts.push('历史走势不能确认未来表现。价格口径以快照记录为准。');
  return redact({analysis,citations,question,facts,missingFacts:[...new Set([...missingFacts,...(analysis.missingFacts||[])])],
    model:generated.model??null,reportedModel:generated.reportedModel??null,
    generatedAt:time(generated.generatedAt)?generated.generatedAt:now(),
    generatedAtSource:generated.generatedAtSource==='provider'?'provider':'local-completion',
    responseId:generated.responseId??null,providerHost:generated.providerHost??null,protocol:generated.protocol??null,
    generationStatus:generated.generationStatus==='provider-response'?'provider-response':'adapter-response',
    usage:generated.usage??null,cost:generated.cost??null,
    evidenceQuality:'AI_UNVERIFIED'});
}

const schema=`
  CREATE TABLE IF NOT EXISTS v5_database(singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    data_mode TEXT NOT NULL CHECK(data_mode IN ('live','demo')));
  CREATE TABLE IF NOT EXISTS v5_tasks(
    id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('ai','experiment')),
    mode TEXT NOT NULL,symbol TEXT NOT NULL, params_json TEXT NOT NULL,
    idem TEXT NOT NULL UNIQUE, fingerprint TEXT NOT NULL, status TEXT NOT NULL
      CHECK(status IN ('queued','running','succeeded','failed','cancelled','unknown')),
    progress INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    result_json TEXT, error_json TEXT);
  CREATE INDEX IF NOT EXISTS v5_task_fifo ON v5_tasks(status,created_at);
  CREATE INDEX IF NOT EXISTS v5_task_symbol ON v5_tasks(mode,symbol,created_at DESC);
  CREATE TABLE IF NOT EXISTS v5_inputs(id TEXT PRIMARY KEY,body TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS v5_task_inputs(
    task_id TEXT NOT NULL REFERENCES v5_tasks(id), ordinal INTEGER NOT NULL,
    snapshot_id TEXT NOT NULL REFERENCES v5_inputs(id), PRIMARY KEY(task_id,ordinal));`;

// Single local scheduler; db belongs to the server. close() invalidates this
// scheduler synchronously, so callers may close their connection immediately.
function createResearchTasks({db,dataMode,ai,runExperiment,now=Date.now,redact=x=>x,maxPending=16}) {
  if (!Number.isSafeInteger(maxPending) || maxPending<1 || maxPending>128) fail('INVALID_ARGUMENT');
  if (dataMode!==undefined && !['demo','live'].includes(dataMode)) fail('INVALID_ARGUMENT');
  function lockMode(mode) {
    const saved=db.prepare('SELECT data_mode FROM v5_database WHERE singleton=1').get();
    if (saved && saved.data_mode!==mode) fail('DATA_MODE_MISMATCH');
    if (!saved) db.prepare('INSERT INTO v5_database(singleton,data_mode) VALUES(1,?)').run(mode);
  }
  db.pragma('foreign_keys = ON');
  db.transaction(()=>{
    const names=db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
    if (names.length && !names.some(r=>r.name==='v5_tasks')) fail('STORAGE_ERROR');
    db.exec(schema);
    if (dataMode!==undefined) lockMode(dataMode);
    const recover=db.prepare(`UPDATE v5_tasks SET status=?,progress=?,updated_at=?,error_json=?
      WHERE status=? AND kind=?`);
    const at=now();
    recover.run('unknown',100,at,JSON.stringify(note('AI_OUTCOME_UNKNOWN')),'running','ai');
    recover.run('cancelled',100,at,JSON.stringify(note('AI_RESTART_CANCELLED')),'queued','ai');
    recover.run('queued',0,at,null,'running','experiment');
  }).immediate();
  const fields='id,kind,mode,symbol,status,progress,created_at AS createdAt,updated_at AS updatedAt,error_json';
  const one=db.prepare('SELECT '+fields+',result_json,params_json FROM v5_tasks WHERE id=?');
  const inputIds=db.prepare('SELECT snapshot_id FROM v5_task_inputs WHERE task_id=? ORDER BY ordinal');
  const inputs=db.prepare(`SELECT s.id,s.body FROM v5_task_inputs r JOIN v5_inputs s ON s.id=r.snapshot_id
    WHERE r.task_id=? ORDER BY r.ordinal`);
  const byKey=db.prepare('SELECT id,fingerprint FROM v5_tasks WHERE idem=?');
  const active=db.prepare("SELECT COUNT(*) AS n FROM v5_tasks WHERE status IN ('queued','running')");
  const next=db.prepare("SELECT id FROM v5_tasks WHERE status='queued' ORDER BY created_at,rowid LIMIT 1");
  const claim=db.prepare("UPDATE v5_tasks SET status='running',progress=10,updated_at=? WHERE id=? AND status='queued'");
  const finish=db.prepare(`UPDATE v5_tasks SET status=?,progress=100,updated_at=?,result_json=?,error_json=?
    WHERE id=? AND status=?`);
  const add=db.prepare(`INSERT INTO v5_tasks(id,kind,mode,symbol,params_json,idem,fingerprint,status,progress,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,'queued',0,?,?)`);
  const saveInput=db.prepare('INSERT INTO v5_inputs(id,body) VALUES(?,?) ON CONFLICT(id) DO NOTHING');
  const reference=db.prepare('INSERT INTO v5_task_inputs(task_id,ordinal,snapshot_id) VALUES(?,?,?)');
  function present(row,full=false) {
    if (!row) return null;
    const {result_json,error_json,params_json,...record}=row;
    return {...record,snapshotIds:inputIds.all(record.id).map(r=>r.snapshot_id),
      ...(full&&{params:JSON.parse(params_json)}),...(full&&result_json&&{result:JSON.parse(result_json)}),
      ...(error_json&&{error:JSON.parse(error_json)})};
  }
  const get=id=>present(one.get(id),true);
  const getInputs=(id,{verifyHash=false}={})=>inputs.all(id).map(r=>{
    // Shadow auditing checks the exact stored bytes, before parsing can hide a changed encoding.
    if (verifyHash && digest(r.body)!==r.id) fail('STORAGE_ERROR');
    return {snapshotId:r.id,...JSON.parse(r.body)};
  });
  // Sort small metadata only. Do not put an entire symbol's result payloads in
  // SQLite's temporary ORDER BY buffer before the consumer even sees row one.
  const shadowRows=db.prepare('SELECT id,kind,mode,symbol,status,created_at AS createdAt,updated_at AS updatedAt FROM v5_tasks '+
    "WHERE mode=? AND symbol=? AND kind='ai' AND status='succeeded' AND updated_at<=? "+
    'ORDER BY updated_at DESC,rowid DESC');
  const shadowOther=db.prepare('SELECT id,CASE WHEN updated_at>@at THEN \'pending\' ELSE status END AS status '+
    "FROM v5_tasks WHERE mode=@mode AND symbol=@symbol AND kind='ai' AND created_at<=@at "+
    'ORDER BY CASE WHEN updated_at>@at THEN created_at ELSE updated_at END DESC,rowid DESC LIMIT 1');
  function* shadowSuccesses(mode,symbol,at) {
    // No list cap or enqueue side effects. A consumer that finds a qualified result stops reading.
    for (const row of shadowRows.iterate(mode,symbol,at)) {
      let task;
      try { task=get(row.id); }
      catch (e) {
        if (!(e instanceof SyntaxError)) throw e;
        // Corrupt legacy JSON is not a result and must not hide other qualified rows.
        task=row;
      }
      yield task;
    }
  }
  function shadowCandidates(mode,symbol,at) {
    if (!marketMode(mode)||!label(symbol,32)||!time(at)) fail('INVALID_ARGUMENT');
    const it=shadowSuccesses(mode,symbol,at);
    // Consulted only when there was no successful candidate. Never expose
    // an outcome that was still unknown at the as-of cutoff.
    it.unavailableReason=()=>{
      const row=shadowOther.get({mode,symbol,at});
      if (!row) return null;
      const reason={unknown:'RESEARCH_OUTCOME_UNKNOWN',failed:'RESEARCH_FAILED',cancelled:'RESEARCH_CANCELLED',
        queued:'RESEARCH_NOT_READY',running:'RESEARCH_NOT_READY',pending:'RESEARCH_NOT_READY'}[row.status];
      return reason?{reason,taskId:row.id}:null;
    };
    return it;
  }
  function list({mode,symbol,limit=50}={}) {
    if (mode!==undefined&&!marketMode(mode) || symbol!==undefined&&!label(symbol,32) ||
        !Number.isSafeInteger(limit)||limit<1||limit>100) fail('INVALID_ARGUMENT');
    const where=[], args=[];
    if (mode!==undefined) {where.push('mode=?');args.push(mode);}
    if (symbol!==undefined) {where.push('symbol=?');args.push(symbol);}
    return db.prepare('SELECT '+fields+' FROM v5_tasks'+(where.length?' WHERE '+where.join(' AND '):'')+
      ' ORDER BY created_at DESC,rowid DESC LIMIT ?').all(...args,limit).map(row=>present(row));
  }
  const insert=db.transaction(({kind,mode,symbol,snapshots,params,idempotencyKey,requestFingerprint})=>{
    if (!['ai','experiment'].includes(kind)||!marketMode(mode)||!label(symbol,32)||
      !isObject(params)||!Array.isArray(snapshots)||!label(idempotencyKey,128)||
      (requestFingerprint!==undefined && !label(requestFingerprint,8192))) fail('INVALID_ARGUMENT');
    if (kind==='ai') {
      if(Object.keys(params).some(k=>k!=='question')) fail('INVALID_ARGUMENT');
      const question=params.question??'分析公开行情的支持与反向论据、缺失事实及失效条件。';
      if (!label(question,2000)) fail('INVALID_ARGUMENT');
      params={question:question.trim()};
    }
    if (snapshots.length>4 || stable(params).length>8192) fail('INVALID_ARGUMENT');
    // Computed by the route from the logical request (without today's data).
    // Never trust a client-provided fingerprint to override a change of params.
    const compact=stable([kind,mode,symbol,params,requestFingerprint]);
    const previous=byKey.get(digest(idempotencyKey));
    const replay=fingerprint=>{
      if (previous.fingerprint!==fingerprint) fail('IDEMPOTENCY_CONFLICT');
      return get(previous.id);
    };
    if (previous && requestFingerprint!==undefined) return replay(digest(compact));
    if (!snapshots.length || kind==='ai' && snapshots.length!==1) fail('INVALID_ARGUMENT');
    const pinned=snapshots.map(pin);
    if (pinned[0].instrument.mode!==mode || pinned[0].instrument.symbol!==symbol ||
        new Set(pinned.map(s=>s.instrument.id)).size!==pinned.length) fail('INVALID_ARGUMENT');
    if (new Set(pinned.map(s=>s.dataMode)).size!==1) fail('DATA_MODE_MISMATCH');
    const first=pinned[0];
    if (kind==='ai' && (first.dataMode==='demo' || [first.quote,first.history].some(s=>s?.source?.toUpperCase()==='DEMO'))) fail('AI_CONTEXT_DEMO');
    if (kind==='ai' && !first.quote && !first.history) fail('AI_CONTEXT_UNAVAILABLE');
    lockMode(first.dataMode);
    if (kind==='experiment' && pinned.some(s=>!s.history)) fail('HISTORY_REQUIRED');
    const rows=pinned.map(p=>{const body=JSON.stringify(p);return {id:digest(body),body};});
    const signature=requestFingerprint!==undefined?digest(compact):digest(stable([compact,rows.map(r=>r.id)]));
    if (previous) return replay(signature);
    if (active.get().n>=maxPending) fail('TASK_BUSY');
    const at=now(),id='research_'+randomUUID();
    add.run(id,kind,mode,symbol,JSON.stringify(redact(params)),digest(idempotencyKey),signature,at,at);
    rows.forEach((r,index)=>{saveInput.run(r.id,r.body);reference.run(id,index,r.id);});
    return get(id);
  }).immediate;
  let closed=false,stopping=false,pumping=false,scheduled=null,storageFault=false,localWorker=null;
  const waiters=new Set();
  function settle(error) {
    for(const {resolve,reject} of waiters) error?reject(error):resolve();
    waiters.clear();
  }
  function schedule() {
    if (closed || stopping || scheduled || pumping || storageFault) return;
    scheduled=setImmediate(()=>{scheduled=null;void pump();});
  }
  function enqueue(input) {
    if (closed || stopping) fail('TASK_CLOSING');
    if (storageFault) fail('STORAGE_ERROR');
    try {const job=insert(input);schedule();return job;}
    catch(e) {if (Object.hasOwn(failures,e.code)) throw e;fail('STORAGE_ERROR');}
  }
  const terminal=(id,from,status,error=null,result=null)=>finish.run(status,now(),result===null?null:JSON.stringify(result),
    error===null?null:JSON.stringify(error),id,from);
  async function run(id) {
    const job=get(id), snapshots=getInputs(id);
    let result;
    try {
      if (job.kind==='ai') result=await analyze(ai,snapshots[0],job.params,job.createdAt,now,redact);
      else {
        const abort=new AbortController();
        localWorker={id,abort};
        result=await runExperiment(snapshots,job.params,{signal:abort.signal});
      }
      if (result==null) fail(job.kind==='ai'?'AI_INVALID_RESPONSE':'EXPERIMENT_FAILED');
    } catch (e) {
      if (closed) return;
      const uncertain=job.kind==='ai' && (e?.code==='AI_TIMEOUT' || ['TimeoutError','AbortError'].includes(e?.name) ||
        !Object.hasOwn(failures,e?.code) || (e?.code==='AI_UPSTREAM_FAILED' && (!e.httpStatus||e.httpStatus===408||e.httpStatus>=500)));
      const code=uncertain?'AI_OUTCOME_UNKNOWN':(Object.hasOwn(failures,e?.code)?e.code:
        (job.kind==='ai'?'AI_UPSTREAM_FAILED':'EXPERIMENT_FAILED'));
      const error=note(code);
      if (job.kind==='ai' && code==='AI_INVALID_RESPONSE' && e.validationReason==='citation_not_in_snapshot') {
        error.validationReason='citation_not_in_snapshot';
        error.message+='引用的来源不在冻结快照中。';
      }
      terminal(id,'running',uncertain?'unknown':'failed',error);
      return;
    } finally { localWorker=null; }
    if (!closed) terminal(id,'running','succeeded',null,result);
  }
  async function pump() {
    if (pumping || closed || stopping) return;
    pumping=true;
    try {
      const row=next.get();
      if (row && claim.run(now(),row.id).changes) await run(row.id);
    } catch {
      // Leave a failed persistence transition recoverable at next startup. A
      // provider request is never repeated to compensate for a storage error.
      storageFault=true;settle(issue('STORAGE_ERROR'));
    } finally {
      pumping=false;
      if (stopping) close();
      else if (!closed && !storageFault) {
        try {if(next.get()) schedule(); else settle();}
        catch {storageFault=true;settle(issue('STORAGE_ERROR'));}
      }
    }
  }
  function cancel(id) {
    const job=get(id);
    if (job && ['running','queued'].includes(job.status)) {
      const unknown=job.kind==='ai' && job.status==='running';
      terminal(id,job.status,unknown?'unknown':'cancelled',note(unknown?'AI_OUTCOME_UNKNOWN':'TASK_CANCELLED'));
      if (localWorker?.id===id) localWorker.abort.abort();
    }
    return get(id);
  }
  function drain() {
    if(storageFault) return Promise.reject(issue('STORAGE_ERROR'));
    if(closed || !pumping&&!scheduled&&!next.get()) return Promise.resolve();
    return new Promise((resolve,reject)=>{waiters.add({resolve,reject});schedule();});
  }
  function close() {
    closed=true;if(scheduled){clearImmediate(scheduled);scheduled=null;}
    localWorker?.abort.abort();settle();
  }
  // Unlike crash-style close(), normal shutdown gives a dispatched job its
  // chance to record a terminal outcome, but never starts the next one.
  function shutdown() {
    stopping=true;
    if(!pumping) close();
    return drain();
  }
  if (next.get()) schedule();
  return {enqueue,list,get,getInputs,shadowCandidates,cancel,drain,close,shutdown};
}
module.exports={createResearchTasks,publicFacts};
