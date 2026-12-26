'use strict';
const {createHash} = require('node:crypto');
const {resolveStock} = require('../../lib/market-data-source');
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function fail(code,httpStatus,message) { throw Object.assign(new Error(message),{code,httpStatus}); }
function invalid() { fail('INVALID_ARGUMENT',400,'请核对标的、实验参数和单次模型调用确认。'); }
function exact(value,fields) {
  if (!value || typeof value!=='object' || Array.isArray(value) || Object.keys(value).some(k=>!fields.includes(k))) invalid();
  return value;
}
function key(req) {
  const k=req.get('Idempotency-Key') || '';
  if (!/^[\x21-\x7e]{8,128}$/.test(k)) invalid();
  return k;
}
function registerV5Routes(app,{marketData,tasks,ledger,paper,jobStore,interactive,dataMode}) {
  const root='/api/v5';
  app.use(root,interactive);
  const wrap=(fn,status=200)=>async(req,res)=>{
    try {
      if (!tasks) fail('CENTER_DISABLED',404,'V5 研究中心已关闭。');
      return res.status(status).json({ok:true,data:await fn(req)});
    } catch(e) {
      const fallback={INVALID_ARGUMENT:400,INSTRUMENT_NOT_FOUND:404,IDEMPOTENCY_CONFLICT:409};
      const known=Number.isInteger(e.httpStatus)&&e.httpStatus>=400&&e.httpStatus<=599;
      const s=known?e.httpStatus:fallback[e.code]||500;
      return res.status(s).json({ok:false,error:s===500?{code:'RESEARCH_UNAVAILABLE',message:'本地研究服务无法完成操作。'}:{code:e.code,message:e.message}});
    }
  };
  const taskById=id=>{
    if(typeof id!=='string'||id.length>128)invalid();
    const t=tasks.get(id);
    if(!t)fail('TASK_NOT_FOUND',404,'没有这项研究任务。');
    return t;
  };
  const noQuery=req=>exact(req.query,[]);
  app.get(root+'/instrument',wrap(req=>{
    const {mode,symbol}=exact(req.query,['mode','symbol']);
    const {instrument}=marketData.detail(mode,symbol);
    const ids=new Set([instrument.symbol,instrument.providerSymbol,...(instrument.aliases||[])]);
    const positions=(paper.getSummary('market-hub:'+mode)?.positions||[]).filter(p=>p.market===mode.toUpperCase()&&ids.has(p.symbol));
    return {instrument,...ledger.instrumentDecisions(instrument),positions,tasks:tasks.list({mode,symbol:instrument.symbol,limit:50}),
      announcements:{status:'unavailable',items:[],reason:'尚无可核验并精确关联该证券的公告源；不将交易所新闻当作个股公告。'},dataMode};
  }));
  app.get(root+'/tasks',wrap(req=>{noQuery(req);return {tasks:tasks.list({limit:100}),bridgeJobs:jobStore.listRecentJobs(100),limit:100,dataMode};}));
  app.get(root+'/tasks/:id',wrap(req=>{noQuery(req);return {task:taskById(req.params.id)};}));
  app.get(root+'/tasks/:id/inputs',wrap(req=>{noQuery(req);return {snapshots:tasks.getInputs(taskById(req.params.id).id)};}));
  app.post(root+'/tasks',wrap(req=>{
    noQuery(req);
    const idempotencyKey=key(req),b=req.body;
    if (!b||!['ai','experiment'].includes(b.kind)) invalid();
    const paid=b.kind==='ai';
    exact(b,paid?['kind','mode','symbol','question','allowPaid']:['kind','mode','symbol','peers','params']);
    const item=resolveStock(b.mode,b.symbol);
    let params,peers=[];
    if(paid) {
      if(b.allowPaid!==true || typeof b.question!=='string' || !b.question.trim() || b.question.length>1000)invalid();
      if(dataMode!=='live')fail('AI_CONTEXT_DEMO',422,'演示数据不会发送到真实模型。');
      params={question:b.question.trim()};
    } else {
      if(b.peers!==undefined && (!Array.isArray(b.peers)||b.peers.length>3))invalid();
      peers=(b.peers||[]).map(s=>resolveStock(item.mode,s).symbol).sort();
      if(new Set([item.symbol,...peers]).size!==1+peers.length)invalid();
      const raw=exact(b.params===undefined?{}:b.params,['strategy','windows','feeBps','slippageBps','seed']);
      params={strategy:'sma',windows:[5,10,20],feeBps:5,slippageBps:5,seed:1,...raw};
      if(!['sma','momentum'].includes(params.strategy)||!Array.isArray(params.windows)||!params.windows.length||params.windows.length>8||
        params.windows.some(n=>!Number.isInteger(n)||n<2||n>250)||new Set(params.windows).size!==params.windows.length||
        ![params.feeBps,params.slippageBps].every(n=>Number.isFinite(n)&&n>=0&&n<=1000)||
        !Number.isInteger(params.seed)||params.seed<0||params.seed>0xffffffff)invalid();
      params.windows=params.windows.slice().sort((a,b)=>a-b);
    }
    const symbols=[item.symbol,...peers];
    const snapshots=symbols.map(s=>marketData.detail(item.mode,s));
    const task=tasks.enqueue({kind:b.kind,mode:item.mode,symbol:item.symbol,snapshots,params,idempotencyKey,
      requestFingerprint:hash([dataMode,b.kind,item.mode,symbols,params])});
    return {task};
  },202));
  app.post(root+'/tasks/:id/cancel',wrap(req=>{noQuery(req);key(req);exact(req.body,[]);return {task:tasks.cancel(taskById(req.params.id).id)};}));
  app.post(root+'/tasks/:id/evidence',wrap(req=>{
    noQuery(req);key(req);exact(req.body,[]);
    const task=taskById(req.params.id);
    if(task.status!=='succeeded')fail('TASK_NOT_SUCCEEDED',409,'仅可提升已成功且保留输入的任务。');
    const ai=task.kind==='ai', result=task.result, sourceRef='v5-task:'+task.id;
    // One evidence per immutable terminal result, including when different clients click twice.
    const ev=ledger.registerEvidence({idempotencyKey:'v5-promote:'+task.id,mode:task.mode,evidenceType:'RESEARCH',
      sourceKind:ai?'MODEL':'EXPERIMENT',sourceRef,actor:'v5-research',qualityStatus:ai?'AI_UNVERIFIED':'SIMULATED',
      coverageBps:0,capturedAt:task.updatedAt,title:task.symbol+(ai?' · AI 研究':' · 策略实验'),
      summary:ai?result.analysis.summary:'冻结日线的历史策略比较与组合同期回放，不是实时信号。',
      payload:{taskId:task.id,mode:task.mode,symbol:task.symbol,dataMode,snapshotIds:task.snapshotIds,resultSha256:hash(result),
        ...(ai?{model:result.model,generatedAt:result.generatedAt,citations:result.citations}:{engine:result.version})}});
    return {evidence:{...ledger.getEvidence(ev.id),symbol:task.symbol}};
  }));
}
module.exports={registerV5Routes};
