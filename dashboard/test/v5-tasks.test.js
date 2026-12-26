'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createResearchTasks } = require('../lib/v5-tasks');
const { resolveStock } = require('../lib/market-data-source');
const { createMarketDataStore } = require('../lib/market-data-store');

const at = Date.UTC(2026,10,18);
const instrument = resolveStock('hk','00700');
const bars = [{date:'2026-11-16',open:9,low:8,high:11,close:10,volume:null},
  {date:'2026-11-17',open:11,low:10,high:12,close:12,volume:100}];
function detail() {
  return {instrument, dataMode:'live', attempts:{}, quote:{source:'fixture', price:12,currency:'HKD',
    capturedAt:at-5000, receivedAt:at, freshness:'FRESH', returnedProviderSymbol:'0700.HK'}, history:{
    id:'history-original', source:'fixture',interval:'1d',priceBasis:'unspecified',receivedAt:at,
    count:2,startDate:bars[0].date,endDate:bars[1].date,bars:structuredClone(bars),missingVolumeCount:1}};
}
function request(kind='experiment',idempotencyKey='task-key-first',snapshots=[detail()]) {
  return {kind,idempotencyKey,mode:'hk',symbol:'00700',params:kind==='ai'?{question:'哪些风险待核查？'}:{seed:2},snapshots};
}
const analysis = {summary:'观察',recommendation:'OBSERVE',confidence:40,bullCase:['价格可能获得支撑'],
  bearCase:['样本短'],invalidation:['下一日核验'],citations:['history','quote']};
const answer = {analysis, model:'fixture',reportedModel:'upstream-model',generatedAt:at};
function setup(t, options={}) {
  const db = new Database(':memory:');
  const tasks = createResearchTasks({db,runExperiment:async snapshots=>({price:snapshots[0].quote.price}),
    ai:{analyze:async()=>answer},now:()=>at,...options});
  t.after(()=>{tasks.close();db.close();});
  return {db,tasks};
}

test('a task pins permanent atomic inputs even after market history rotation, and returns compact lists', async t => {
  const {tasks} = setup(t);
  const db = new Database(':memory:'); t.after(()=>db.close());
  const market = createMarketDataStore({db,dataMode:'live',now:()=>at});
  const write = n=>market.saveHistory(instrument,{...instrument,source:'fixture',interval:'1d',priceBasis:'unspecified',
    bars:[{...bars[0],high:15,close:n}],receivedAt:at},at);
  write(10);
  market.saveQuote(instrument,{...instrument,source:'fixture',price:11,capturedAt:at-20},at);
  const first = market.detail(instrument.id);
  const job = tasks.enqueue(request('experiment','rotation-key-1',[first]));
  assert.equal(job.status,'queued');
  write(12); write(13);
  assert.equal(db.prepare('SELECT 1 FROM md_history WHERE id=?').get(first.history.id),undefined);
  await tasks.drain();
  assert.equal(tasks.get(job.id).status,'succeeded');
  assert.equal(tasks.get(job.id).result.price,11);
  const [pinned] = tasks.getInputs(job.id);
  assert.equal(pinned.snapshotId,job.snapshotIds[0]); assert.equal(pinned.history.id,first.history.id);
  assert.equal(pinned.history.bars[0].close,10); assert.equal(pinned.quote.capturedAt,at-20);
  assert.equal(tasks.list({mode:'hk',symbol:'00700'})[0].result,undefined);
  assert.deepEqual(tasks.list({mode:'cn'}),[]);
});

test('same content is deduplicated, new quote is a new input; request fingerprints survive rotation', async t=>{
  const {tasks} = setup(t);
  const req = {...request(),requestFingerprint:'canonical-request'};
  const original = tasks.enqueue(req);
  const changed = detail(); changed.quote.price=13;
  const replay = tasks.enqueue({...req,snapshots:[changed]});
  assert.equal(replay.id,original.id);
  assert.throws(()=>tasks.enqueue({...req,params:{seed:4}}),{code:'IDEMPOTENCY_CONFLICT'});
  const stale = detail(); stale.quote.freshness='STALE'; stale.attempts.history={at:at+100};
  const again = tasks.enqueue(request('experiment','different-key',[stale]));
  assert.deepEqual(again.snapshotIds,original.snapshotIds);
  assert.notDeepEqual(tasks.enqueue(request('experiment','changed-key',[changed])).snapshotIds,original.snapshotIds);
  await tasks.drain();
});

test('AI only sees public allowlisted facts and question; citations prove which input and provider accounting is not invented',async t=>{
  let sent;
  const {tasks} = setup(t,{ai:{analyze:async(...args)=>{sent=args;return answer;}}});
  const data=detail(); data.quote.password='quote-secret';data.history.bars[0].account='private-account';data.instrument.account='private-instrument';
  data.attempts.history={message:'private-attempt'};
  const job=tasks.enqueue(request('ai','public-facts-key',[data]));
  await tasks.drain();
  const result=tasks.get(job.id).result;
  assert.doesNotMatch(JSON.stringify(sent),/quote-secret|private-|\b"open":/);
  assert.equal(sent[1],'哪些风险待核查？');assert.equal(sent[0].history.lastClose,12);
  assert.equal(result.missingFacts.length>0,true);assert.deepEqual(result.analysis.bearCase,analysis.bearCase);
  assert.deepEqual(result.citations.map(c=>[c.source,c.snapshotId]),analysis.citations.map(c=>[c,job.snapshotIds[0]]));
  assert.equal(result.citations[0].historyId,data.history.id);
  assert.equal(result.citations[1].capturedAt,data.quote.capturedAt);
  assert.equal(result.usage,null);assert.equal(result.cost,null);
  assert.equal(result.model,'fixture');assert.equal(result.reportedModel,'upstream-model');assert.equal(result.generatedAt,at);
});

test('demo, empty inputs and execution parameters never reach an AI; invented sources fail validation',async t=>{
  let calls=0;
  const {tasks}=setup(t,{ai:{analyze:async()=>{calls++;return answer;}}});
  const demo=detail(); demo.dataMode='demo';
  assert.throws(()=>tasks.enqueue(request('ai','demo-facts-key',[demo])),{code:'AI_CONTEXT_DEMO'});
  const empty={...detail(),quote:null,history:null};
  assert.throws(()=>tasks.enqueue(request('ai','empty-facts-key',[empty])),{code:'AI_CONTEXT_UNAVAILABLE'});
  assert.throws(()=>tasks.enqueue(request('experiment','empty-experiment',[empty])),{code:'HISTORY_REQUIRED'});
  assert.throws(()=>tasks.enqueue({...request('ai'),params:{question:'?',order:{side:'BUY'}}}),{code:'INVALID_ARGUMENT'});
  assert.equal(calls,0);
  const job=tasks.enqueue(request('ai','missing-bars-key',[{...detail(),history:null}]));
  await tasks.drain();assert.equal(tasks.get(job.id).status,'failed');
  assert.equal(tasks.get(job.id).error.code,'AI_INVALID_RESPONSE');
});
test('AI citation validation persists only the known reason and never provider text', async t=>{
  const reasons=['citation_not_in_snapshot','upstream-private-reason',undefined];
  const {tasks}=setup(t,{ai:{analyze:async()=>{
    throw Object.assign(new Error('upstream-private-output'), {code:'AI_INVALID_RESPONSE',validationReason:reasons.shift()});
  }}});
  const jobs=[1,2,3].map(i=>tasks.enqueue(request('ai','invalid-citation-'+i)));
  await tasks.drain();
  const [citation,other,plain]=jobs.map(j=>tasks.get(j.id).error);
  assert.equal(citation.validationReason,'citation_not_in_snapshot');
  assert.match(citation.message,/引用的来源不在冻结快照中/);
  assert.deepEqual(other,plain); assert.deepEqual(Object.keys(plain).sort(),['code','message']);
  assert.doesNotMatch(JSON.stringify(jobs.map(j=>tasks.get(j.id))),/upstream-private/);
});

test('queued cancellation is definitive; in-flight AI cancellation is unknown even after late success',async t=>{
  let started,release,calls=0;
  const begun=new Promise(r=>{started=r;}), gate=new Promise(r=>{release=r;});
  const {tasks}=setup(t,{ai:{analyze:async()=>{calls++;started();await gate;return answer;}}});
  const first=tasks.enqueue(request('ai','cancel-inflight'));
  const second=tasks.enqueue(request('ai','cancel-queued'));
  assert.equal(tasks.cancel(second.id).status,'cancelled');
  await begun;
  assert.equal(tasks.get(first.id).status,'running');
  assert.equal(tasks.cancel(first.id).status,'unknown'); assert.match(tasks.get(first.id).error.message,/撤回/);
  release(); await tasks.drain();
  assert.equal(tasks.get(first.id).status,'unknown');assert.equal(calls,1);
  assert.equal(tasks.enqueue(request('ai','cancel-inflight')).status,'unknown');
});

test('graceful shutdown records only the already dispatched research result', async t=>{
  const entered=Promise.withResolvers(), gate=Promise.withResolvers();
  let calls=0;
  const {tasks}=setup(t,{ai:{analyze:async()=>{
    calls++;entered.resolve();await gate.promise;return answer;
  }}});
  const first=tasks.enqueue(request('ai','graceful-sent'));
  const second=tasks.enqueue(request('ai','graceful-not-sent'));
  await entered.promise;
  const stopped=tasks.shutdown();
  assert.throws(()=>tasks.enqueue(request('ai','graceful-reject')),{code:'TASK_CLOSING'});
  gate.resolve();
  await stopped;
  assert.equal(tasks.get(first.id).status,'succeeded');
  assert.equal(tasks.get(second.id).status,'queued');
  assert.equal(calls,1);
});

test('restarting can only restart local work; AI that may have been sent is never reissued',async t=>{
  const db=new Database(':memory:');t.after(()=>db.close());
  let started,release,models=0,local=0;
  const began=new Promise(r=>{started=r;}),gate=new Promise(r=>{release=r;});
  const options={db,ai:{analyze:async()=>{models++;started();await gate;return answer;}},
    runExperiment:async()=>{local++;return {ok:true};},now:()=>at};
  const first=createResearchTasks(options);
  const sent=first.enqueue(request('ai','restart-sent'));
  const unsent=first.enqueue(request('ai','restart-unsent'));
  const experiment=first.enqueue(request('experiment','restart-experiment'));
  await began; first.close();
  const next=createResearchTasks(options);t.after(()=>next.close());
  release(); await next.drain();
  assert.equal(next.get(sent.id).status,'unknown');assert.equal(next.get(unsent.id).status,'cancelled');
  assert.equal(next.get(experiment.id).status,'succeeded');assert.equal(local,1);assert.equal(models,1);
});

test('bounded queue refuses excess work; timeout/network ambiguity and exceptions never leak upstream data',async t=>{
  const {tasks}=setup(t,{maxPending:2,ai:{analyze:async()=>{throw Object.assign(new Error('Bearer secret123'),{code:'AI_TIMEOUT'});}},
    runExperiment:async()=>{throw new Error('private diagnostic');}});
  const a=tasks.enqueue(request('ai','timeout-first-key'));
  const b=tasks.enqueue(request('experiment','failed-second-key'));
  assert.throws(()=>tasks.enqueue(request('ai','excess-third-key')),{httpStatus:429});
  await tasks.drain();
  assert.equal(tasks.get(a.id).status,'unknown');assert.equal(tasks.get(b.id).status,'failed');
  assert.doesNotMatch(JSON.stringify([tasks.get(a.id),tasks.get(b.id)]),/secret123|private diagnostic/);
});

test('mode lock survives a real cold reopen; aborting a failed transaction leaves neither task nor orphaned input',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'v5-research-'));
  t.after(()=>fs.rmSync(dir,{force:true,recursive:true}));
  const file=path.join(dir,'tasks.db');
  const db=new Database(file);
  const tasks=createResearchTasks({db,dataMode:'live',runExperiment:async()=>({}),now:()=>at});
  const job=tasks.enqueue(request());await tasks.drain();
  const changed=detail(); changed.quote.price=14;
  db.exec("CREATE TRIGGER reject_ref BEFORE INSERT ON v5_task_inputs BEGIN SELECT RAISE(ABORT,'upstream private response'); END");
  assert.throws(()=>tasks.enqueue(request('experiment','fail-ref-key',[changed])),{code:'STORAGE_ERROR'});
  assert.equal(db.prepare('SELECT COUNT(*) n FROM v5_inputs').get().n,1);
  assert.equal(tasks.list().length,1);
  tasks.close(); db.close();
  const copy=new Database(file);
  try {
    assert.throws(()=>createResearchTasks({db:copy,dataMode:'demo'}),{code:'DATA_MODE_MISMATCH'});
    const resumed=createResearchTasks({db:copy,dataMode:'live'});
    assert.equal(resumed.get(job.id).status,'succeeded');
    assert.equal(resumed.getInputs(job.id)[0].history.id,'history-original');
    const demo=detail(); demo.dataMode='demo';
    assert.throws(()=>resumed.enqueue(request('experiment','foreign-mode',[demo])),{code:'DATA_MODE_MISMATCH'});
    resumed.close();
  } finally { copy.close(); }
});
test('cancel a running local experiment aborts its worker and preserves terminal status',async t=>{
  let started;
  const begun=new Promise(resolve=>{started=resolve;});
  const {tasks}=setup(t,{runExperiment:(_snap,_params,{signal})=>new Promise((_,reject)=>{
    signal.addEventListener('abort',()=>reject(new Error('stop')),{once:true}); started();
  })});
  const job=tasks.enqueue(request()); await begun; tasks.cancel(job.id); await tasks.drain();
  assert.equal(tasks.get(job.id).status,'cancelled');
});
