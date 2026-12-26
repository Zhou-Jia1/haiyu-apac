'use strict';

// Pure admission of already completed V5 research. No market client, model client,
// account, or write capability is passed to the selector.
const {createHash}=require('node:crypto');
const {isDeepStrictEqual}=require('node:util');
const {resolveStock}=require('./market-data-source');
const {validateAnalysis}=require('./ai-provider');
const {publicFacts}=require('./v5-tasks');

const DAY=86400000, MAX_DAYS=4, QUOTE_MS=60000;
const timestamp=n=>Number.isSafeInteger(n)&&n>0&&n<=8640000000000000;
const positive=n=>Number.isFinite(n)&&n>0;
const label=(s,max)=>typeof s==='string'&&s.trim().length>0&&s.length<=max&&!/[\x00-\x1f\x7f]/.test(s);
const sha=body=>createHash('sha256').update(JSON.stringify(body)).digest('hex');
const digest=id=>typeof id==='string'&&/^[0-9a-f]{64}$/.test(id);
const zones={cn:'Asia/Shanghai',hk:'Asia/Hong_Kong',jp:'Asia/Tokyo',kr:'Asia/Seoul'};
const formatters=Object.fromEntries(Object.entries(zones).map(([k,timeZone])=>[k,
  new Intl.DateTimeFormat('sv-SE',{timeZone,year:'numeric',month:'2-digit',day:'2-digit'})]));
const dateAt=(i,at)=>formatters[i.mode].format(at);
const day=s=>Date.parse(s+'T00:00:00Z');
const abstain=(reason,trace={})=>({kind:'ABSTAIN',reason,...trace});
function sameInstrument(i,expected) {
  return !!i && ['id','mode','symbol','providerSymbol','type','exchange','currency'].every(k=>i[k]===expected[k]) &&
    i.origin!=='demo';
}
function actualSymbol(s,i) {
  return s===i.providerSymbol || (i.mode==='hk' && typeof s==='string' && /^\d{1,5}\.HK$/.test(s) &&
    Number(s.split('.')[0])===Number(i.symbol));
}
function providerResult(r) {
  return r?.generationStatus==='provider-response' && label(r.model,256) &&
    label(r.providerHost,255) && !/[\/\\@?#\s]/.test(r.providerHost) &&
    ['responses','chat-completions'].includes(r.protocol);
}

// Mirrors the market store's content address (not just endDate, and not
// receivedAt). A later re-fetch of identical content does not change its id.
function inspectHistory(i,h,at) {
  if (!h || !digest(h.id) || !Array.isArray(h.bars) || !h.bars.length ||
      h.bars.length>20000 || h.count!==h.bars.length) return 'HISTORY_VERSION_MISMATCH';
  if (h.source!=='Yahoo' || h.interval!=='1d' || h.priceBasis!=='provider-ohlc' ||
      !actualSymbol(h.returnedProviderSymbol,i)) return 'INVALID_IDENTITY';
  let prev='',missing=0;
  const bars=[];
  for (const b of h.bars) {
    if (!b || typeof b.date!=='string' || !/^\d{4}-\d\d-\d\d$/.test(b.date) || !Number.isFinite(day(b.date)) ||
        new Date(day(b.date)).toISOString().slice(0,10)!==b.date || b.date<=prev ||
        ![b.open,b.high,b.low,b.close].every(positive) || b.low>Math.min(b.open,b.close) ||
        b.high<Math.max(b.open,b.close) || !(b.volume===null || Number.isFinite(b.volume)&&b.volume>=0))
      return 'HISTORY_VERSION_MISMATCH';
    const {date,open,high,low,close,volume}=b;
    bars.push({date,open,high,low,close,volume});
    if (volume===null) missing++;
    prev=date;
  }
  if (h.startDate!==bars[0].date || h.endDate!==prev || h.missingVolumeCount!==missing ||
      sha([i.id,h.source,h.interval,h.priceBasis,bars])!==h.id) return 'HISTORY_VERSION_MISMATCH';
  if (!timestamp(h.receivedAt)||h.receivedAt>at||prev>dateAt(i,h.receivedAt)) return 'SOURCE_TIME_INVALID';
  if (day(dateAt(i,at))-day(prev)>MAX_DAYS*DAY || at-h.receivedAt>MAX_DAYS*DAY) return 'STALE_HISTORY';
  return null;
}
function inspectQuote(i,q,at) {
  if (q===null) return null;
  if (!q || q.source!=='Yahoo' || !positive(q.price) || q.currency!==i.currency ||
      !actualSymbol(q.returnedProviderSymbol,i)) return 'INVALID_IDENTITY';
  if (!timestamp(q.capturedAt) || !timestamp(q.receivedAt) || q.capturedAt>q.receivedAt ||
      q.receivedAt>at) return 'SOURCE_TIME_INVALID';
  return null;
}
function inspectCandidate(i,h,task,at,getInputs) {
  if (!task || task.kind!=='ai' || task.status!=='succeeded' || !label(task.id,128)) return abstain('TASK_NOT_ELIGIBLE');
  if (task.mode!==i.mode || task.symbol!==i.symbol) return abstain('INVALID_IDENTITY');
  if (!timestamp(task.createdAt) || !timestamp(task.updatedAt) || task.createdAt>task.updatedAt ||
      task.updatedAt>at) return abstain('SOURCE_TIME_INVALID');
  const trace={taskId:task.id,availableAt:task.updatedAt}, reject=reason=>abstain(reason,trace);
  if (at-task.createdAt>MAX_DAYS*DAY) return reject('STALE_RESEARCH');
  const r=task.result;
  if (!r) return reject('TASK_NOT_ELIGIBLE');
  if (!providerResult(r)) return reject('UNVERIFIED_PROVIDER');
  // Some providers report request time in whole seconds.
  if (!['provider','local-completion'].includes(r.generatedAtSource) || !timestamp(r.generatedAt) ||
      r.generatedAt<task.createdAt-(r.generatedAtSource==='provider'?999:0) ||
      r.generatedAt>task.updatedAt) return reject('SOURCE_TIME_INVALID');
  const ids=task.snapshotIds;
  if (!Array.isArray(ids) || ids.length!==1 || !digest(ids[0])) return reject('SNAPSHOT_MISMATCH');
  trace.snapshotId=ids[0];
  let inputs;
  try { inputs=getInputs(task.id,{verifyHash:true}); }
  catch { return reject('SNAPSHOT_MISMATCH'); }
  if (!Array.isArray(inputs)||inputs.length!==1||!inputs[0]) return reject('SNAPSHOT_MISMATCH');
  const {snapshotId,...body}=inputs[0];
  if (snapshotId!==ids[0] || sha(body)!==ids[0]) return reject('SNAPSHOT_MISMATCH');
  if (body.dataMode!=='live' || !sameInstrument(body.instrument,i)) return reject('INVALID_IDENTITY');
  const hist=body.history, q=body.quote;
  if (!hist || hist.id!==h.id) return reject('HISTORY_VERSION_MISMATCH');
  // Both copies must substantiate their claimed id. Each source must already
  // have been received when the model's immutable inputs were captured.
  const invalid=inspectHistory(i,hist,task.createdAt) || inspectQuote(i,q,task.createdAt);
  if (invalid) return reject(invalid);
  if (!isDeepStrictEqual(publicFacts(body,task.createdAt),r.facts)) return reject('CITATION_MISMATCH');
  let a;
  try { a=validateAnalysis(JSON.stringify(r.analysis)); }
  catch { return reject('CITATION_MISMATCH'); }
  const sources=[...new Set(a.citations)];
  if (!Array.isArray(r.citations) || r.citations.length!==sources.length ||
      sources.some(s=>{
        const c=r.citations.filter(ref=>ref?.source===s);
        return !body[s] || c.length!==1 || c[0].snapshotId!==snapshotId || c[0].provider!==body[s].source ||
          (s==='history'?c[0].historyId!==hist.id:c[0].capturedAt!==q.capturedAt);
      })) return reject('CITATION_MISMATCH');
  const warnings=[];
  if (hist.endDate===dateAt(i,hist.receivedAt) || h.endDate===dateAt(i,h.receivedAt))
    warnings.push('INTRADAY_BAR_UNCONFIRMED');
  const stale=sources.includes('quote') && at-q.capturedAt>QUOTE_MS;
  if (stale) warnings.push('STALE_QUOTE');
  const provenance={...trace,historyId:hist.id,historyEndDate:hist.endDate,model:r.model,providerHost:r.providerHost,
    summary:a.summary,warnings};
  if (stale && a.recommendation!=='OBSERVE') return {kind:'BLOCKED',reason:'STALE_QUOTE',...provenance};
  const kind={OBSERVE:'OBSERVE',RESEARCH_ENTRY:'ENTRY',RESEARCH_EXIT:'EXIT'}[a.recommendation];
  return {kind,reason:kind==='OBSERVE'?'VERIFIED_OBSERVE':a.recommendation,...provenance};
}

function selectShadowSignal({detail,at,candidates,getInputs}) {
  if (detail?.dataMode==='demo') return abstain('DEMO_MODE');
  if (detail?.dataMode!=='live' || !timestamp(at)) return abstain('INVALID_IDENTITY');
  let i;
  try {i=resolveStock(detail.instrument.mode,detail.instrument.symbol);}
  catch {return abstain('INVALID_IDENTITY');}
  if (!sameInstrument(detail.instrument,i)) return abstain('INVALID_IDENTITY');
  const invalid=inspectHistory(i,detail.history,at);
  if (invalid) return abstain(invalid);
  let newestRejection;
  // Input iterator is filtered by identity and ordered by completion DESC.
  for (const task of candidates) {
    const result=inspectCandidate(i,detail.history,task,at,getInputs);
    // BLOCKED is a verified current opinion with a risk veto, not an
    // inapplicable archive. Never substitute an older opinion after a veto.
    if (result.kind!=='ABSTAIN') return result;
    newestRejection??=result;
    if (timestamp(task?.updatedAt) && at-task.updatedAt>MAX_DAYS*DAY) break;
  }
  if (newestRejection) return newestRejection;
  const missing=candidates.unavailableReason?.();
  return missing?abstain(missing.reason,{taskId:missing.taskId}):abstain('NO_RESEARCH');
}
module.exports={selectShadowSignal};
