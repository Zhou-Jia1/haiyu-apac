'use strict';

// No filesystem, environment, account lookup or upstream market client. A caller
// supplies the already loaded private profile, public detail, and virtual weights.
const {createHash, randomUUID} = require('node:crypto');
const {resolveStock} = require('./market-data-source');

const astra=require('./astra-responses');
const BASE = 'https://opencode.ai/inference/go/v1';
const DAY = 86400000;
const sources = {live:['Yahoo','provider-ohlc'], demo:['DEMO','demo-synthetic']};
const zones = {cn:'Asia/Shanghai',hk:'Asia/Hong_Kong',jp:'Asia/Tokyo',kr:'Asia/Seoul'};
const clocks = Object.fromEntries(Object.entries(zones).map(([key,timeZone]) =>
  [key,new Intl.DateTimeFormat('sv-SE',{year:'numeric',month:'2-digit',day:'2-digit',timeZone})]));
const messages = {
  INVALID_IDENTITY:'行情来源、证券身份或币种不符。',
  HISTORY_VERSION_MISMATCH:'日线批次不完整、版本不符或价格无效。',
  SOURCE_TIME_INVALID:'日线接收时间或交易日期不可信。',
  NO_COMPLETED_HISTORY:'该批次尚无已证实完成的日线。',
  AI_NOT_CONFIGURED:'本机未配置已授权的模拟决策模型。',
  AI_INPUT_INVALID:'任务约束、共同估值或冻结行情不符合模型输入约定；未发出请求。',
  AI_TIMEOUT:'模型请求超时，结果未知；不会自动重发。',
  AI_RESULT_UNKNOWN:'模型响应未完整接收或无法确认完成，结果未知；不会自动重发。',
  AI_RATE_LIMITED:'模型服务限流；等待解除前不发送新请求。',
  AI_AUTH_FAILED:'模型服务拒绝本机凭据或模型权限。',
  AI_MODEL_MISMATCH:'服务未报告授权的模型身份，已拒绝提案。',
  AI_PROPOSAL_REJECTED:'模型提案的字段、依据或风险限制不符合约定，未采用。',
};
const fail = (code,meta) => { throw Object.assign(new Error(messages[code]),{code},meta); };
const plain = o => o != null && (Object.getPrototypeOf(o) === Object.prototype || Object.getPrototypeOf(o) === null) && typeof o === 'object';
const exactly = (o,keys) => plain(o) && Object.keys(o).length === keys.length && keys.every(k=>Object.hasOwn(o,k));
const inRange = (n,lo,hi) => Number.isFinite(n) && n >= lo && n <= hi;
const positive = n => Number.isFinite(n) && n > 0;
const timestamp = n => Number.isSafeInteger(n) && n > 0 && n <= 8640000000000000;
const dayValue = s => Date.parse(s+'T00:00:00Z');
const validDay = s => typeof s === 'string' && /^\d{4}-\d\d-\d\d$/.test(s) && Number.isFinite(dayValue(s)) &&
  new Date(dayValue(s)).toISOString().slice(0,10) === s;
const digest = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const sha = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
function canonical(mode,symbol,code) {
  try { return resolveStock(mode,symbol); } catch { fail(code); }
}
function availableAge(mode,asOf,at) {
  if (!timestamp(at) || !validDay(asOf)) return false;
  const age = (dayValue(clocks[mode].format(at))-dayValue(asOf))/DAY;
  return age >= 1 && age <= 4;
}

function freezeMarket(detail,{mode,symbol,dataMode,at}) {
  const i = canonical(mode,symbol,'INVALID_IDENTITY');
  if (!detail || !Object.hasOwn(sources,dataMode) || detail.dataMode !== dataMode ||
      !['id','mode','symbol','exchange','providerSymbol','currency','type'].every(k=>detail.instrument?.[k]===i[k]) ||
      !(dataMode === 'live' ? ['seed','verified'] : ['seed','demo']).includes(detail.instrument.origin)) fail('INVALID_IDENTITY');
  const h = detail.history;
  if (!h) fail('NO_COMPLETED_HISTORY');
  const [source,priceBasis] = sources[dataMode];
  const actual = h.returnedProviderSymbol;
  if (h.source !== source || h.interval !== '1d' || h.priceBasis !== priceBasis ||
      !(dataMode === 'demo' ? actual === null : (actual === i.providerSymbol ||
        i.mode === 'hk' && typeof actual === 'string' && /^\d{1,5}\.HK$/.test(actual) && Number(actual.split('.')[0])===Number(i.symbol)))) {
    fail('INVALID_IDENTITY');
  }
  if (!timestamp(h.receivedAt) || !timestamp(at) || h.receivedAt > at) fail('SOURCE_TIME_INVALID');
  if (!digest(h.id) || !Array.isArray(h.bars) || !h.bars.length || h.bars.length>20000 || h.count!==h.bars.length) fail('HISTORY_VERSION_MISMATCH');
  const raw = [];
  let previous = '', missing = 0;
  for (const b of h.bars) {
    if (!exactly(b,['date','open','high','low','close','volume'])) fail('HISTORY_VERSION_MISMATCH');
    const {date,open,high,low,close,volume} = b;
    if (!validDay(date) || date <= previous || ![open,high,low,close].every(positive) ||
        low>Math.min(open,close) || high<Math.max(open,close) ||
        !(volume===null || Number.isSafeInteger(volume) && volume >= 0)) fail('HISTORY_VERSION_MISMATCH');
    raw.push({date,open,high,low,close,volume});
    previous = date;
    if (volume===null) missing++;
  }
  if (h.startDate!==raw[0].date || h.endDate!==previous || h.missingVolumeCount!==missing ||
      sha([i.id,source,'1d',priceBasis,raw])!==h.id) fail('HISTORY_VERSION_MISMATCH');
  const receptionDay = clocks[mode].format(h.receivedAt);
  if (previous > receptionDay) fail('SOURCE_TIME_INVALID');
  // A matching batch fetched again tomorrow retains its FIRST receipt in md_history.
  // Today's incomplete bar therefore cannot become a confirmed close just by waiting.
  const incompleteBar = previous === receptionDay ? raw.pop() : null;
  if (!raw.length) fail('NO_COMPLETED_HISTORY');
  const asOf = raw.at(-1).date;
  const snap = {mode,symbol:i.symbol,currency:i.currency,exchange:i.exchange,instrumentId:i.id,
    providerSymbol:i.providerSymbol,returnedProviderSymbol:actual,dataMode,source,interval:'1d',priceBasis,
    historyId:h.id,receivedAt:h.receivedAt,asOf,bars:raw,
    // Audit-only: needed to reproduce the store's FULL original content hash; never a fill or model fact.
    incompleteBar};
  const facts = prefixFacts(snap,asOf);
  return {...snap,snapshotId:facts.snapshotId,facts,fresh:availableAge(mode,asOf,at) && usableStats(facts)};
}

// Only a prefix ending ON the requested common date is usable. In particular a
// holder missing that date cannot be priced using its previous close.
function factsAt(s,asOf) {
  if (!s || !Array.isArray(s.bars) || !validDay(asOf)) return null;
  // Round evidence can be serialized and reopened. Never mint a new citation
  // for altered bars under an old source version, or silently change the source
  // clock stored alongside the bars. Keep the original unconfirmed row audit-only.
  const raw=s.incompleteBar ? [...s.bars,s.incompleteBar] : s.bars;
  if (sha([s.instrumentId,s.source,s.interval,s.priceBasis,raw])!==s.historyId) fail('HISTORY_VERSION_MISMATCH');
  if (s.asOf!==s.bars.at(-1)?.date || prefixFacts(s,s.asOf)?.snapshotId!==s.snapshotId) fail('HISTORY_VERSION_MISMATCH');
  return prefixFacts(s,asOf);
}
function prefixFacts(s,asOf) {
  const n = s.bars.findIndex(b=>b.date===asOf)+1;
  if (!n) return null;
  const close = s.bars[n-1].close;
  const finiteOrNull = x=>Number.isFinite(x) ? Number(x.toPrecision(10)) : null;
  const change = periods => n>periods ? finiteOrNull((close/s.bars[n-1-periods].close-1)*100) : null;
  let volatility20dPct = null;
  if (n>=21) {
    const returns = [];
    for (let j=n-20;j<n;j++) returns.push((Math.log(s.bars[j].close)-Math.log(s.bars[j-1].close))*100);
    const mean=returns.reduce((a,b)=>a+b,0)/20;
    volatility20dPct=finiteOrNull(Math.sqrt(returns.reduce((v,r)=>v+(r-mean)**2,0)/19));
  }
  const facts = {symbol:s.symbol,asOf,mode:s.mode,currency:s.currency,source:s.source,historyId:s.historyId,receivedAt:s.receivedAt,close,
    observations:n,return1dPct:change(1),return5dPct:change(5),return20dPct:change(20),volatility20dPct};
  // Cite the original version, original reception and the exact as-of projection.
  return {...facts,snapshotId:factId(s.instrumentId,s.dataMode,facts)};
}

const constraintKeys = ['mode','currency','endDate','targetPct','lossPct','singlePct','grossPct','turnoverPct','feeBps','slippageBps'];
const factFields = ['symbol','asOf','mode','currency','source','historyId','receivedAt','close','observations','return1dPct','return5dPct','return20dPct','volatility20dPct'];
const factKeys = [...factFields,'snapshotId'];
function factId(instrumentId,dataMode,f) {
  return sha(['mandate-facts-v1',instrumentId,dataMode,...factFields.map(k=>f[k])]);
}
function usableStats(f) {
  return Number.isSafeInteger(f.observations) && inRange(f.observations,2,20000) && Number.isFinite(f.return1dPct) && f.return1dPct>=-100 &&
    [[5,'return5dPct'],[20,'return20dPct'],[20,'volatility20dPct']].every(([lag,k])=>
      f.observations<=lag ? f[k]===null : Number.isFinite(f[k]) && f[k]>=(k==='volatility20dPct'?0:-100));
}
const inputError = () => fail('AI_INPUT_INVALID');
function modelInput(input,at) {
  if (!exactly(input,['config','portfolio','facts','asOf'])) inputError();
  const {config:c,portfolio:p,facts,asOf} = input;
  if (!plain(c) || !Array.isArray(c.symbols) || !c.symbols.length || c.symbols.length>8 ||
      !Object.hasOwn(zones,c.mode) || !validDay(c.endDate) || !availableAge(c.mode,asOf,at) || c.endDate<=clocks[c.mode].format(at) ||
      !inRange(c.targetPct,0.01,1000) || !inRange(c.lossPct,0.01,99.99) ||
      !inRange(c.singlePct,0.01,100) || !inRange(c.grossPct,c.singlePct,100) || !inRange(c.turnoverPct,0.01,200) ||
      !['feeBps','slippageBps'].every(k=>inRange(c[k],0,1000))) inputError();
  const symbols=new Set(c.symbols);
  if (symbols.size!==c.symbols.length || !Array.isArray(facts) || facts.length!==symbols.size) inputError();
  const ids = new Set(), supplied = new Set(), cleanFacts=[];
  for (const f of facts) {
    if (!exactly(f,factKeys) || !symbols.has(f.symbol) || supplied.has(f.symbol) || !digest(f.snapshotId) || ids.has(f.snapshotId)) inputError();
    const i=canonical(c.mode,f.symbol,'AI_INPUT_INVALID');
    if (i.symbol!==f.symbol || i.currency!==c.currency || f.mode!==c.mode || f.currency!==i.currency ||
        f.source!=='Yahoo' || !digest(f.historyId) || !timestamp(f.receivedAt) || f.receivedAt>at ||
        !validDay(f.asOf) || f.asOf>=clocks[c.mode].format(f.receivedAt) || f.snapshotId!==factId(i.id,'live',f) ||
        f.asOf!==asOf || !positive(f.close) || !usableStats(f)) inputError();
    supplied.add(f.symbol); ids.add(f.snapshotId);
    cleanFacts.push(Object.fromEntries(factKeys.map(k=>[k,f[k]])));
  }
  if (!exactly(p,['cashPct','weights','returnPct','drawdownPct']) || !plain(p.weights) ||
      !inRange(p.cashPct,0,100) || !Number.isFinite(p.returnPct) || p.returnPct < -100 || !inRange(p.drawdownPct,0,100) ||
      Object.keys(p.weights).some(s=>!symbols.has(s) || !inRange(p.weights[s],0,100))) inputError();
  // Percentages may have been rounded for display, but a missing position is not cash.
  if (Math.abs(p.cashPct + Object.values(p.weights).reduce((a,b)=>a+b,0)-100)>0.05) inputError();
  return {asOf,constraints:Object.fromEntries(constraintKeys.map(k=>[k,c[k]])),
    portfolio:{cashPct:p.cashPct,weights:{...p.weights},returnPct:p.returnPct,drawdownPct:p.drawdownPct},facts:cleanFacts};
}

const instructions = [
  '你只为个人模拟组合提出按当前共同收盘日计算的目标权重。不可下单、调用工具、获取其他信息或保证收益。只依据本请求 facts；波动率是近20个逐日对数收益的样本标准差（百分比），null 是缺少数据。',
  '只输出一个 JSON 对象，无 Markdown 或额外字段：{"targets":[{"symbol":"本轮标的代码","weightPct":10,"citations":["此标的完整snapshotId"],"reason":"中文理由"}],"summary":"整体理由","counterargument":"具体风险或反向解释"}。',
  '不提及某标的表示保持原权重，空 targets 表示全部不动；每个调整只引用本标的的精确 snapshotId 一次。权重为0至100的百分数。不得超单票、总股票或当日换手限制；换手按权重变化的绝对值之和计。不可给出代码、链接、指令或额外资产。',
].join('\n');
const safeModel = x => typeof x==='string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9_.:-]*)?$/.test(x) &&
  x.length<=128 && !x.includes('..') && !/(?:^(?:[a-z]:|bearer)|(?:sk-|oc_sk_)[A-Za-z0-9_-]{12,})/i.test(x);
function accounting(envelope) {
  const u = envelope?.usage;
  const valid = n => Number.isSafeInteger(n) && n>=0 ? n : null;
  const counts={inputTokens:valid(u?.prompt_tokens ?? u?.input_tokens),outputTokens:valid(u?.completion_tokens ?? u?.output_tokens),totalTokens:valid(u?.total_tokens)};
  const costValue=u?.cost ?? envelope?.cost;
  const amount=plain(costValue)?costValue.amount:costValue, currency=costValue?.currency ?? u?.currency ?? envelope?.currency;
  return {usage:Object.values(counts).some(n=>n!==null)?counts:null,
    cost:Number.isFinite(amount) && amount>=0 ? {amount,currency:typeof currency==='string' && /^[A-Z]{3}$/.test(currency)?currency:null} : null};
}

function validateProposal(text,input,secret,meta) {
  const reject = () => fail('AI_PROPOSAL_REJECTED',meta);
  let v;
  try {v=JSON.parse(text);} catch {reject();}
  const refs = new Map(input.facts.map(f=>{
    const i=canonical(f.mode,f.symbol,'AI_PROPOSAL_REJECTED');
    return [f.symbol,new Set([i.symbol,i.providerSymbol,...i.aliases])];
  }));
  const allRefs=new Set([...refs.values()].flatMap(x=>[...x]));
  // All untrusted text is inert prose; no codes, URLs, markup, control chars or
  // quoted secrets are passed on to the UI/ledger. Nothing here is executable.
  const prose = (x,allowed=allRefs) => typeof x==='string' && x.trim().length>0 && x.length<=1200 &&
    !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069<>`{}\[\]\\=|&$;]/u.test(x) &&
    !/\b[a-f0-9]{64}\b/i.test(x) &&
    (x.toUpperCase().match(/(?<![A-Z0-9.])(?:\d{1,6}\.(?:HK|KS|KQ|SS|SH|SZ)|[0-9A-Z]{4}\.T|(?:SH|SZ)\d{6}|0\d{4}|\d{6})(?![A-Z0-9.])/g)??[]).every(code=>allowed.has(code)) &&
    !/(?:https?:\/\/|javascript:|data:text|\b(?:eval|fetch|require|execSync|Function)\s*\(|\bpowershell(?:\.exe)?\b|\bcurl\s|ignore (?:all |the )?(?:previous|prior) instructions|忽略(?:以上|之前|先前|所有)指令|(?:sk-|oc_sk_)[A-Za-z0-9_-]{12,})/i.test(x) &&
    !x.includes(secret);
  if (!exactly(v,['targets','summary','counterargument']) || !Array.isArray(v.targets) || v.targets.length>input.facts.length ||
      !prose(v.summary) || !prose(v.counterargument)) reject();
  const bySymbol = new Map(input.facts.map(f=>[f.symbol,f.snapshotId])), seen=new Set(), weights={...input.portfolio.weights};
  const before=Object.values(weights).reduce((a,b)=>a+b,0);
  let turnover=0;
  for (const t of v.targets) {
    if (!exactly(t,['symbol','weightPct','citations','reason']) || !bySymbol.has(t.symbol) || seen.has(t.symbol) ||
        !inRange(t.weightPct,0,100) || t.weightPct>Math.max(input.constraints.singlePct,weights[t.symbol]??0)+1e-8 || !prose(t.reason,refs.get(t.symbol)) ||
        !Array.isArray(t.citations) || t.citations.length!==1 || t.citations[0]!==bySymbol.get(t.symbol)) reject();
    seen.add(t.symbol);
    turnover+=Math.abs(t.weightPct-(weights[t.symbol]??0));
    weights[t.symbol]=t.weightPct;
  }
  const after=Object.values(weights).reduce((a,b)=>a+b,0);
  if (after>Math.max(before,input.constraints.grossPct)+1e-8 || turnover>input.constraints.turnoverPct+1e-8) reject();
  return v;
}

const responseLimit=64*1024;
async function readBounded(response) {
  const reader=response.body?.getReader();
  if (!reader) fail('AI_RESULT_UNKNOWN');
  let size=0;
  const parts=[];
  for (;;) {
    const {done,value}=await reader.read();
    if (done) break;
    size+=value.byteLength;
    if (size>responseLimit) { void reader.cancel().catch(()=>{}); fail('AI_RESULT_UNKNOWN'); }
    parts.push(Buffer.from(value));
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8'));
}

function createMandateModel({config,fetch:fetcher=globalThis.fetch,now=Date.now,timeoutMs=60000}={}) {
  // This capability is deliberately restricted to the two fixed private profiles;
  // no generic endpoint, URL in task input, environment fallback, or model discovery.
  const key = config?.apiKey;
  const model=safeModel(config?.model) && !(typeof key==='string' && key.length && config.model.includes(key)) ? config.model : null;
  const responses=astra.isAstra(config);
  const oldProfile=config?.baseUrl===BASE && model!==astra.ASTRA.model;
  const host = responses ? astra.ASTRA_HOST : oldProfile ? 'opencode.ai' : null;
  const protocol = responses ? astra.ASTRA.protocol : config?.protocol==='chat-completions' ? 'chat-completions' : null;
  const configured=!!(config?.enabled===true && host && model && protocol && typeof key==='string' && /^[\x21-\x7e]{1,4096}$/.test(key));
  const session=randomUUID();
  let retryAt=0;
  const status=()=>({configured,host,model,protocol});
  async function dispatch(body,signal) {
    let response;
    // Catch and collapse all network/stream exceptions (including their messages
    // and causes). Never trust a transport-provided error.code as a public error.
    try {
      const endpoint=responses ? astra.ASTRA.baseUrl+'/responses' : BASE+'/chat/completions';
      response=await fetcher(endpoint,{method:'POST',redirect:'error',signal,body,headers:{
        Authorization:'Bearer '+key,'Content-Type':'application/json','User-Agent':'APAC-Research-Workbench/5.0',...(responses?{}:{'x-opencode-session':session})}});
    } catch (e) {fail(signal.aborted || ['TimeoutError','AbortError'].includes(e?.name)?'AI_TIMEOUT':'AI_RESULT_UNKNOWN');}
    if (signal.aborted) fail('AI_TIMEOUT');
    if (!response?.ok) {
      if (response?.body) {try {void response.body.cancel().catch(()=>{});} catch {}}
      if (response?.status===429) {
        const header=response.headers?.get('retry-after')??'', num=/^\d{1,9}$/.test(header)?Number(header):NaN;
        const until=Number.isFinite(num)?now()+num*1000:Date.parse(header);
        retryAt=Math.max(now()+60000,Number.isFinite(until)?until:0);
        fail('AI_RATE_LIMITED',{retryAt});
      }
      fail([401,403].includes(response?.status)?'AI_AUTH_FAILED':'AI_RESULT_UNKNOWN');
    }
    try {return await readBounded(response);}
    catch (e) {fail(signal.aborted || ['TimeoutError','AbortError'].includes(e?.name)?'AI_TIMEOUT':'AI_RESULT_UNKNOWN');}
  }
  async function propose(input,overlay) {
    if (!configured) fail('AI_NOT_CONFIGURED');
    if (retryAt>now()) fail('AI_RATE_LIMITED',{retryAt});
    const context=modelInput(input,now());
    let system=instructions;
    if(overlay!==undefined){
      if(!exactly(overlay,['regime','rows'])||!['up','range','down'].includes(overlay.regime)||
        !Array.isArray(overlay.rows)||overlay.rows.length!==context.facts.length||
        overlay.rows.some((row,i)=>!exactly(row,['symbol','expectedNetPct','probability','basePct'])||
          row.symbol!==context.facts[i].symbol||!inRange(row.basePct,0,100)||
          !(row.expectedNetPct===null||inRange(row.expectedNetPct,-1000,1000))||
          !(row.probability===null||inRange(row.probability,0,1))))inputError();
      context.quant=overlay;
      system+=' 本轮还提供 quant：市场状态、五日预估费后收益百分数、正收益概率及量化基线目标权重百分数。估计有误差，不能当作保证。请反向检验量化基线，不向基线权重为零的股票加仓；引用仍只用对应 facts 的 snapshotId。';
    }
    const body=JSON.stringify(responses ? astra.requestBody(system,JSON.stringify(context),3200) : {model,stream:false,max_tokens:3200,
      messages:[{role:'system',content:system},{role:'user',content:JSON.stringify(context)}]});
    if (Buffer.byteLength(body)>32*1024) fail('AI_INPUT_INVALID');
    const controller=new AbortController();
    let timer,envelope;
    try {
      // Native fetch is aborted; the independent deadline also bounds an injected
      // transport (or stalled body reader) that fails to honor its signal.
      const deadline=new Promise((_,reject)=>{
        timer=setTimeout(()=>{controller.abort();reject(Object.assign(new Error(messages.AI_TIMEOUT),{code:'AI_TIMEOUT'}));},
          Number.isSafeInteger(timeoutMs) && inRange(timeoutMs,1,60000)?timeoutMs:60000);
      });
      envelope=await Promise.race([dispatch(body,controller.signal),deadline]);
    } finally {clearTimeout(timer);}
    const meta=accounting(envelope);
    if (!plain(envelope)) fail('AI_RESULT_UNKNOWN',meta);
    if (envelope.model!==model) fail('AI_MODEL_MISMATCH',{...meta,reportedModel:safeModel(envelope.model) && !envelope.model.includes(key) ? envelope.model : null});
    let text;
    if (responses) {
      text=astra.completedText(envelope);
      if (!text) fail('AI_RESULT_UNKNOWN',meta);
    } else {
      const choices=envelope.choices, choice=choices?.[0];
      if (!Array.isArray(choices) || choices.length!==1 || choice?.finish_reason!=='stop' ||
          choice.message?.role!=='assistant' || typeof choice.message.content!=='string' || !choice.message.content.trim()) fail('AI_RESULT_UNKNOWN',meta);
      if (choice.message.tool_calls || choice.message.function_call || choice.message.refusal) fail('AI_PROPOSAL_REJECTED',meta);
      text=choice.message.content;
    }
    const v=validateProposal(text,context,key,meta);
    return {...v,...meta,model,reportedModel:model,providerHost:host,protocol,generationStatus:'provider-response'};
  }
  return {status,propose:input=>propose(input),proposeProfit:(input,overlay)=>propose(input,overlay??null)};
}

module.exports={createMandateModel,freezeMarket,factsAt};
