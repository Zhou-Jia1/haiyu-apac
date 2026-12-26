'use strict';
const test=require('node:test'), assert=require('node:assert/strict');
const Database=require('better-sqlite3');
const {createMarketDataStore}=require('../lib/market-data-store');
const {resolveStock}=require('../lib/market-data-source');
const {createResearchTasks}=require('../lib/v5-tasks');
const {selectShadowSignal}=require('../lib/shadow-signal');

const at=Date.parse('2026-11-18T10:30:00Z');
function setup(t) {
  const md=new Database(':memory:'), db=new Database(':memory:');
  const i=resolveStock('hk','00700'), mark=createMarketDataStore({db:md,dataMode:'live',now:()=>at});
  let clock=at, calls=0, recommendation='RESEARCH_ENTRY', cited=['history'];
  const archive=createResearchTasks({db,dataMode:'live',now:()=>clock,maxPending:128,
    ai:{analyze:async()=>{
      calls++;
      return {generationStatus:'provider-response',providerHost:'test.invalid',protocol:'responses',
        model:'offline-fixture',generatedAt:clock,analysis:{summary:'冻结行情未证明趋势能持续。',recommendation,
          confidence:42,bullCase:['观察到上行'],bearCase:['样本有限'],invalidation:['走势发生变化'],citations:cited}};
    }}});
  t.after(()=>{archive.close();db.close();md.close();});
  let key=0;
  function history(date='2026-11-17',close=11) {
    mark.saveHistory(i,{...i,source:'Yahoo',returnedProviderSymbol:'700.HK',interval:'1d',priceBasis:'provider-ohlc',
      receivedAt:clock,bars:[{date,open:10,low:9,high:15,close,volume:30}]},clock);
  }
  history();
  mark.saveQuote(i,{...i,source:'Yahoo',returnedProviderSymbol:'0700.HK',price:11,
    capturedAt:at-1000,receivedAt:at},at);
  const detail=()=>mark.detail(i.id);
  function enqueue(){return archive.enqueue({kind:'ai',mode:i.mode,symbol:i.symbol,params:{},snapshots:[detail()],
    idempotencyKey:'offline-'+(++key)}).id;}
  async function record(kind='RESEARCH_ENTRY',sources=['history']) {
    recommendation=kind;cited=sources;
    const id=enqueue();await archive.drain();return archive.get(id);
  }
  function select(candidates,extra={}) {
    const count=calls;
    const r=selectShadowSignal({detail:detail(),at:clock,candidates,getInputs:archive.getInputs,...extra});
    assert.equal(calls,count,'shadow reader must not generate any research');
    return r;
  }
  return {db,archive,record,enqueue,select,detail,history,setClock:v=>{clock=v;}};
}

test('accepts only archived provider research: entry, explicit observation, exit and intact provenance',async t=>{
  const f=setup(t);
  for(const [rec,kind] of [['RESEARCH_ENTRY','ENTRY'],['OBSERVE','OBSERVE'],['RESEARCH_EXIT','EXIT']]){
    const task=await f.record(rec), s=f.select([task]);
    assert.equal(s.kind,kind); assert.equal(s.availableAt,at); assert.equal(s.taskId,task.id);
    assert.equal(s.snapshotId,task.snapshotIds[0]);assert.equal(s.historyId,f.detail().history.id);
    assert.equal(s.summary,task.result.analysis.summary);assert.equal(s.providerHost,'test.invalid');
    assert.equal(s.model,'offline-fixture');assert.deepEqual(s.warnings,[]);
  }
  assert.deepEqual(f.select([]),{kind:'ABSTAIN',reason:'NO_RESEARCH'});
  assert.equal(f.select([],{detail:{...f.detail(),dataMode:'demo'}}).reason,'DEMO_MODE');
});

test('rejects incomplete/adapter output, future completions, forged facts and unbound citations, never converts them to OBSERVE',async t=>{
  const f=setup(t), obs=await f.record('OBSERVE',['history','quote']);
  for (const [change,reason] of [
    [a=>a.status='unknown','TASK_NOT_ELIGIBLE'],
    [a=>a.result=null,'TASK_NOT_ELIGIBLE'],
    [a=>a.result.generationStatus='adapter-response','UNVERIFIED_PROVIDER'],
    [a=>a.result.providerHost=null,'UNVERIFIED_PROVIDER'],
    [a=>a.updatedAt=at+1,'SOURCE_TIME_INVALID'],
    [a=>a.result.generatedAt=at+1,'SOURCE_TIME_INVALID'],
    [a=>a.symbol='09988','INVALID_IDENTITY'],
    [a=>a.result.facts.history.lastClose+=1,'CITATION_MISMATCH'],
    [a=>a.result.facts.quote.quality='STALE','CITATION_MISMATCH'],
    [a=>a.result.citations[0].historyId='another-version','CITATION_MISMATCH'],
    [a=>a.result.citations[1].provider='other-source','CITATION_MISMATCH'],
    [a=>a.result.citations.pop(),'CITATION_MISMATCH'],
    [a=>a.result.analysis.citations=['invented'],'CITATION_MISMATCH'],
  ]) {
    const a=structuredClone(obs);change(a);const s=f.select([a]);
    assert.equal(s.reason,reason);assert.equal(s.kind,'ABSTAIN');
  }
  const input=f.archive.getInputs(obs.id);
  input[0].history.bars[0].open-=0.2;
  assert.equal(f.select([obs],{getInputs:()=>input}).reason,'SNAPSHOT_MISMATCH');
  const bad=f.detail();bad.instrument.currency='USD';
  assert.equal(f.select([obs],{detail:bad}).reason,'INVALID_IDENTITY');
});

test('same date or same stored id does not authorize a different history; latest matching prior result wins',async t=>{
  const f=setup(t), original=await f.record();
  f.setClock(at+300);f.history('2026-11-17',13);
  const revised=await f.record('OBSERVE');
  assert.equal(f.select([original]).reason,'HISTORY_VERSION_MISMATCH');
  f.history('2026-11-17',11);
  assert.equal(f.select([revised,original]).taskId,original.id);
  const corrupt=f.detail();corrupt.history.bars[0].close=12;
  assert.equal(f.select([original],{detail:corrupt}).reason,'HISTORY_VERSION_MISMATCH');
});

test('bars without a close marker stay observational on their reception day; future bars and stale history do not qualify',async t=>{
  const f=setup(t); f.history('2026-11-18');
  const sameDay=await f.record();const s=f.select([sameDay]);
  assert.equal(s.kind,'ENTRY');assert.ok(s.warnings.includes('INTRADAY_BAR_UNCONFIRMED'));
  f.history('2026-11-19');const future=await f.record();
  assert.equal(f.select([future]).reason,'SOURCE_TIME_INVALID');
  f.history('2026-11-10');const old=await f.record();
  assert.equal(f.select([old]).reason,'STALE_HISTORY');
  f.history('2026-11-18');f.setClock(at+5*86400000);
  assert.equal(f.select([sameDay]).kind,'ABSTAIN');
});

test('stale cited quote blocks direction at decision time; uncited quote and explicit observation remain distinct',async t=>{
  const f=setup(t), entry=await f.record('RESEARCH_ENTRY',['quote']);
  const exit=await f.record('RESEARCH_EXIT',['quote','history']);
  const observe=await f.record('OBSERVE',['quote']), barsOnly=await f.record();
  f.setClock(at+60000);
  for(const task of [entry,exit]){
    const s=f.select([task]);assert.equal(s.kind,'BLOCKED');assert.equal(s.reason,'STALE_QUOTE');
  }
  const obs=f.select([observe]); assert.equal(obs.kind,'OBSERVE');assert.ok(obs.warnings.includes('STALE_QUOTE'));
  assert.equal(f.select([barsOnly]).kind,'ENTRY');
  // A later verified EXIT that fails its quote-risk gate cannot be replaced by
  // an older ENTRY on the same bars. Invalid/unrelated archives are different.
  const guarded=f.select([exit,barsOnly]);assert.equal(guarded.kind,'BLOCKED');assert.equal(guarded.taskId,exit.id);
});

test('candidate reader is lazy, ordered by persisted completion, read-only, and does not hide a valid result past 100',async t=>{
  const f=setup(t), eligible=await f.record();
  f.setClock(at+200);f.history('2026-11-17',12);
  for(let n=0;n<102;n++)f.enqueue();
  await f.archive.drain();f.history();
  const count=()=>f.db.prepare('SELECT total_changes() n').get().n;
  const before=count(), candidates=f.archive.shadowCandidates('hk','00700',at+200);
  assert.equal(Array.isArray(candidates),false);
  assert.equal(f.select(candidates).taskId,eligible.id);
  assert.equal([...f.archive.shadowCandidates('hk','00700',at+200)].length,103);
  assert.deepEqual([...f.archive.shadowCandidates('hk','09988',at+200)],[]);
  assert.deepEqual([...f.archive.shadowCandidates('hk','00700',at)].map(a=>a.id),[eligible.id]);
  assert.deepEqual([...f.archive.shadowCandidates('cn','00700',at+200)],[]);
  assert.equal(count(),before);
});

test('an empty successful archive distinguishes an unknown/failed/cancelled result from one not available yet as of scan',async t=>{
  const f=setup(t), task=await f.record();
  const candidates=()=>f.archive.shadowCandidates('hk','00700',at);
  for(const [status,reason] of [['unknown','RESEARCH_OUTCOME_UNKNOWN'],['failed','RESEARCH_FAILED'],
    ['cancelled','RESEARCH_CANCELLED'],['queued','RESEARCH_NOT_READY']]){
    f.db.prepare('UPDATE v5_tasks SET status=? WHERE id=?').run(status,task.id);
    const c=candidates();assert.deepEqual([...c],[]);
    const r=f.select(candidates());assert.equal(r.reason,reason);assert.equal(r.taskId,task.id);
  }
  // As of the scan, only submission was known. Never disclose a later outcome.
  f.db.prepare("UPDATE v5_tasks SET status='unknown',updated_at=? WHERE id=?").run(at+10,task.id);
  assert.equal(f.select(candidates()).reason,'RESEARCH_NOT_READY');
  assert.equal(f.select(f.archive.shadowCandidates('hk','00700',at-1)).reason,'NO_RESEARCH');
});

test('shadow rejects stored bytes that no longer match even when JSON meaning is unchanged',async t=>{
  const f=setup(t), task=await f.record();
  f.db.prepare("UPDATE v5_inputs SET body=body||' ' WHERE id=?").run(task.snapshotIds[0]);
  assert.equal(f.select([task]).reason,'SNAPSHOT_MISMATCH');
});

test('once a completion is beyond the allowed age no older completion can qualify',async t=>{
  const f=setup(t), stale=await f.record();
  stale.createdAt=stale.updatedAt=at-5*86400000;
  function* candidates(){yield stale;assert.fail('must not materialize irrelevant older research');}
  assert.equal(f.select(candidates()).reason,'STALE_RESEARCH');
});
