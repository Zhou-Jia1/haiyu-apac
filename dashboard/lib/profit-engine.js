'use strict';
const {quantSeries}=require('./profit-quant');
const {newBook,markDay,decide}=require('./profit-book');
const {report,documentedProposal}=require('./profit-report');
const {factsAt}=require('./mandate-model');
const {hash,shift,sessions}=require('./profit-data');

const defaultPolicy=Object.freeze({mode:'hk',currency:'HKD',capital:100000,maxDays:120,lossPct:10,
  singlePct:25,grossPct:80,turnoverPct:100,feeBps:10,slippageBps:5,targetPct:8});
const active=r=>Object.values(r.books).filter(Boolean);
const fail=code=>{throw Object.assign(new Error(code),{code});};
function initialize(policy,kind,mode){
  return {version:'adaptive-hk-1',policy,kind,mode,targetPct:policy.targetPct,state:'RUNNING',
    scheduled:0,valid:0,attempts:0,decisions:[],issues:[],asOf:null,source:null,
    books:{A:mode==='forward'?newBook(policy,'A'):null,B:newBook(policy,'B'),C:newBook(policy,'C'),D:null}};
}
function summarize(r){
  const books=active(r);
  if(books.every(b=>b.state==='SETTLED'))r.state='SETTLED';
  else if(books.every(b=>b.state!=='RUNNING'))r.state='EXITING';
  r.report=report(r);
  return r;
}
function bind(r,data){
  if(!r.source){
    r.source=structuredClone(data.source);
    if(data.proxy)r.books.D=newBook(r.policy,'D');
    r.roster=data.symbols;
    r.proxy=data.proxy;
    if(r.kind==='history')r.source.notes.push('当前固定名单的历史探索，存在选样偏差。没有当时的 AI 决策。');
  }else if(r.source.catalog!==data.source.catalog||hash(r.roster)!==hash(data.symbols)){
    fail('ROSTER_CHANGED');
  }
  r.digest=data.digest;
  r.source.end=data.source.end;
  r.source.coverage=data.source.coverage;
  r.source.notes=[...new Set([...r.source.notes,...data.source.notes])];
}
function mark(r,data,date){
  const quotes={};
  for(const [s,bars] of Object.entries(data.bars)){
    const q=bars.find(b=>b.date===date);
    if(q)quotes[s]=q;
  }
  for(const b of active(r))markDay(b,{date,quotes});
  r.asOf=date;
}
function simpleDecision(r,frame,day,exitReason=null){
  const {B,C,D}=r.books;
  const {regime,targets,weights,training,coverage,factorCoverage,shadows}=frame;
  const eligible=Object.keys(targets).filter(s=>targets[s]>0);
  if(!r.baseline){
    r.baseline=r.roster.filter(s=>C.marks[s]?.volume>0);
    if(!r.baseline.length)fail('NO_HISTORY');
    if(D&&!(D.marks[r.proxy]?.volume>0)){
      r.books.D=null;r.source.proxy=null;r.source.notes.push('开局代理行情不可用。');
    }
  }
  const equal=Object.fromEntries(r.baseline.map(s=>[s,100/r.baseline.length]));
  decide(C,{day,targets:equal,exitReason});
  if(r.books.D)decide(D,{day,targets:{[r.proxy]:100},exitReason});
  decide(B,{day,targets:regime==='insufficient'?null:targets,regime,eligible,exitReason});
  const reason=exitReason||(!eligible.length?'无满足费后优势和风险约束的新增配置':'量化目标已提交风控');
  const record={day,asOf:r.asOf,regime,targets,weights,training,coverage,factorCoverage,shadows,
    breadth:frame.breadth,warmup:frame.warmup,medianVolatilityPct:frame.medianVolatilityPct,
    riskThresholdPct:frame.riskThresholdPct,candidates:frame.candidates,reason,aiStatus:'NO_AI',ordersB:structuredClone(B.orders)};
  r.decisions.push(record);
  return record;
}

// Predeclared default: 120 calendar days ending five exchange sessions before
// the last bar. The trailing buffer is for confirmation and liquidation only.
function replay(data,policy=defaultPolicy,events=[]){
  const {days}=data;
  if(days.length<100)fail('SHORT_HISTORY');
  const kind=data.source.name.startsWith('DEMO')?'demo':'history';
  const r=initialize(policy,kind,'history');
  bind(r,data);
  const frames=quantSeries({...data,policy,events});
  const end=days.length-6,from=shift(days[end],-policy.maxDays);
  const start=Math.max(85,days.findIndex(d=>d>=from));
  if(start>=end)fail('SHORT_HISTORY');
  r.startDay=days[start];r.endDate=days[end];
  r.source.notes.push('前 '+start+' 个交易日用于预热；末段留出 5 个交易日供平仓确认。');
  for(let i=start;i<days.length;i++){
    mark(r,data,days[i-1]);
    if(i<=end)simpleDecision(r,frames[i-1],days[i],i===end?'EXPIRY':null);
    if(active(r).every(b=>b.state==='SETTLED'))break;
  }
  if(active(r).some(b=>b.state!=='SETTLED'))mark(r,data,days.at(-1));
  summarize(r);
  if(r.state!=='SETTLED')r.state='INCOMPLETE';
  return r;
}

function due(r,day){
  if(r.books.A?.state!=='RUNNING')return;
  const first=r.lastDay?shift(r.lastDay,1):r.startDay;
  const last=day<r.endDate?day:shift(r.endDate,-1);
  if(first<=last){
    r.scheduled+=sessions(first,last).length;
    r.lastDay=last;
  }
}
function liquidate(r,day,reason){
  due(r,shift(day,-1));
  for(const b of active(r))decide(b,{day,exitReason:reason});
  return summarize(r);
}
function missDay(r,day,code){
  r.checkedDay=day;
  r.lastError={day,code};
  due(r,day);
  return day>=r.endDate?liquidate(r,day,'EXPIRY'):summarize(r);
}
function prepareDay(r,data,day,events){
  bind(r,data);
  const {days}=data,end=days.at(-1);
  if(day<=end||r.asOf>=end)fail('NO_NEW_SESSION');
  const expected=sessions(shift(day,-14),shift(day,-1)).at(-1);
  if(expected!==end)fail('STALE_HISTORY');
  const previous=r.asOf;
  if(previous&&days[0]>shift(previous,1)&&sessions(shift(previous,1),shift(days[0],-1)).length)
    fail('HISTORY_GAP');
  for(const date of days)if(previous?date>previous:date===end)mark(r,data,date);
  if(r.state==='EXITING'||day>=r.endDate){
    liquidate(r,day,'EXPIRY');
    return null;
  }
  const a=r.books.A;
  due(r,day);
  const frame=quantSeries({...data,policy:r.policy,events}).at(-1);
  if(r.issues.length){
    frame.regime='insufficient';
    frame.targets={};
  }
  const d=simpleDecision(r,frame,day);
  d.snapshot=data.digest;
  d.decisionId=hash([r.id,day,d.snapshot,a.positions,a.cash,a.orders,frame.targets,r.version,r.model]);
  return d;
}

function requestFor(r,data,d){
  const a=r.books.A,p=r.policy;
  if(a.state!=='RUNNING'||a.nav==null||a.netNav==null||a.pendingThrough||
     a.netNav<=p.capital*(1-p.lossPct/100)||a.netNav>=p.capital*(1+p.targetPct/100)||
     !['up','range','down'].includes(d.regime)||!d.training.ready||d.asOf<data.source.effectiveDate)return null;
  const symbols=[...new Set([...Object.keys(a.positions),...a.orders.map(o=>o.symbol),...Object.keys(d.targets)])];
  if(!symbols.length){d.skipReason='NO_CANDIDATE';return null;}
  if(symbols.length>8||symbols.some(s=>!(a.marks[s]?.volume>0)||!data.snapshots[s]?.fresh))return null;
  const facts=symbols.map(s=>factsAt(data.snapshots[s],d.asOf));
  if(facts.some(x=>!x))return null;
  const weights=Object.fromEntries(Object.entries(a.positions).map(([s,v])=>[s,100*v.marketValue/a.nav]));
  const portfolio={weights,cashPct:100*a.cash/a.nav,returnPct:(a.netNav/p.capital-1)*100,
    drawdownPct:Math.max(0,(1-a.netNav/a.peak)*100)};
  const input={config:{...p,endDate:r.endDate,symbols},portfolio,facts,asOf:d.asOf};
  const rows=symbols.map(symbol=>{
    const c=d.candidates.find(x=>x.symbol===symbol);
    return {symbol,basePct:d.targets[symbol]||0,expectedNetPct:c?.expectedNetPct??null,probability:c?.probability??null};
  });
  return {input,overlay:{regime:d.regime,rows}};
}

function finishDay(r,d,{status,reply,request,costHKD=0}){
  const a=r.books.A;
  let targets=null;
  if(reply&&request&&reply.model===r.model&&reply.reportedModel===r.model&&reply.generationStatus==='provider-response'){
    const refs=new Map(request.input.facts.map(f=>[f.symbol,f.snapshotId]));
    const weights={...request.input.portfolio.weights},seen=new Set();
    const good=documentedProposal(reply)&&reply.targets.every(t=>{
      if(!t||seen.has(t.symbol)||!refs.has(t.symbol)||t.citations?.length!==1||
         t.citations[0]!==refs.get(t.symbol)||!Number.isFinite(t.weightPct)||t.weightPct<0||
         t.weightPct>100||(!(d.targets[t.symbol]>0)&&t.weightPct>(weights[t.symbol]||0)))return false;
      seen.add(t.symbol);weights[t.symbol]=t.weightPct;return true;
    });
    const sum=map=>Object.values(map).reduce((n,w)=>n+w,0);
    const before=request.input.portfolio.weights;
    const adding=Object.entries(weights).some(([s,w])=>w>(before[s]||0)+1e-8);
    if(good&&(!adding||sum(weights)<=sum(d.targets)+1e-8)){
      r.valid++;status=reply.targets.length?'APPLIED':'HOLD';
      targets=reply.targets.length?weights:null;
      d.proposal={summary:reply.summary,counterargument:reply.counterargument,targets:reply.targets};
    }else status='REJECTED';
  }else if(reply)status='MISMATCH';
  d.aiStatus=status;d.costHKD=costHKD;
  decide(a,{day:d.day,targets,regime:d.regime,eligible:Object.keys(d.targets),costHKD,receiptId:d.decisionId});
  d.ordersA=structuredClone(a.orders);
  return summarize(r);
}
module.exports={initialize,prepareDay,requestFor,finishDay,summarize,liquidate,missDay,replay,defaultPolicy};
