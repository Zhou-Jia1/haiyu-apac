'use strict';

// Read-only replay. Workers receive market snapshots, never a DB handle, live
// quote service, trading account, credentials, or executable user strategies.
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { createHash } = require('node:crypto');
const VERSION = 'v5-exp-1';
const CAPITAL = 100000, MAX_BARS = 20000, MAX_POINTS = 500, MAX_FILLS = 50;
const STRATEGIES = ['sma','momentum'];
const ERROR = {
  INVALID_ARGUMENT: [400,'请核对标的、策略和实验参数。'],
  HISTORY_REQUIRED: [422,'缺少本地日线快照；请先手动同步日线。'],
  INVALID_HISTORY: [422,'日线身份、周期、日期或价格不完整，不能用于实验。'],
  CURRENCY_MISMATCH: [422,'组合需要同币种标的；本实验不进行汇率换算。'],
  PRICE_BASIS_MISMATCH: [422,'价格口径不一致，不能直接比较。'],
  DATA_MODE_MISMATCH: [422,'演示与真实来源不能混合回放。'],
  INSUFFICIENT_HISTORY: [422,'共同日期不足：需要最长窗口加 1 日预热，再有至少 2 日用于比较。'],
  NUMERIC_RANGE: [422,'输入价格序列超出可计算范围，未生成结果。'],
  EXPERIMENT_BUSY: [429,'已有两个实验正在执行，请稍后重试。'],
  EXPERIMENT_CANCELLED: [409,'实验已取消。'],
  EXPERIMENT_FAILED: [500,'实验未完成，没有生成可用结果。'],
};
function error(code) {
  const [status,message] = ERROR[code];
  return Object.assign(new Error(message), {code,status});
}
function fail(code) { throw error(code); }
function paramsOf(raw) {
  const defaults = {strategy:'sma',windows:[5,10,20],feeBps:5,slippageBps:5,seed:1};
  if (!raw || typeof raw !== 'object' || ![Object.prototype,null].includes(Object.getPrototypeOf(raw)) ||
    Object.keys(raw).some(key => !Object.hasOwn(defaults,key))) fail('INVALID_ARGUMENT');
  const p = {...defaults,...raw};
  if (!STRATEGIES.includes(p.strategy) || !Array.isArray(p.windows) || p.windows.length < 1 || p.windows.length > 8 ||
      !Array.from(p.windows).every(w => Number.isInteger(w) && w >= 2 && w <= 250) ||
      new Set(p.windows).size !== p.windows.length || ![p.feeBps,p.slippageBps].every(n => Number.isFinite(n) && n >= 0 && n <= 1000) ||
      !Number.isInteger(p.seed) || p.seed < 0 || p.seed > 0xffffffff) fail('INVALID_ARGUMENT');
  return {...p, windows:p.windows.slice().sort((a,b) => a-b)};
}
function validText(text) {
  return typeof text === 'string' && text.trim().length > 0 && text.length <= 160 && !/[\u0000-\u001f\u007f]/u.test(text);
}
function project(snapshots) {
  if (!Array.isArray(snapshots) || snapshots.length < 1 || snapshots.length > 4) fail('INVALID_ARGUMENT');
  const seen = new Set();
  return Array.from(snapshots,s => {
    const i = s?.instrument, h = s?.history;
    if (!i || ![i.id,i.symbol,i.mode].every(validText) || typeof i.currency !== 'string' ||
        !/^[A-Z]{3}$/.test(i.currency) || !['live','demo'].includes(s.dataMode) || seen.has(i.id) ||
        (s.snapshotId !== undefined && !validText(s.snapshotId))) fail('INVALID_ARGUMENT');
    seen.add(i.id);
    if (!h || !Array.isArray(h.bars) || !h.bars.length) fail('HISTORY_REQUIRED');
    if (h.bars.length > MAX_BARS || ![h.id,h.source,h.priceBasis].every(validText) || h.interval !== '1d') fail('INVALID_HISTORY');
    return {instrumentId:i.id,symbol:i.symbol,mode:i.mode,currency:i.currency,dataMode:s.dataMode,
      snapshotId:h.id,historyId:h.id,inputSnapshotId:s.snapshotId ?? null,
      source:h.source,interval:h.interval,priceBasis:h.priceBasis,bars:h.bars};
  }).sort((a,b) => a.instrumentId < b.instrumentId ? -1 : 1);
}
function number(v) {
  if (!Number.isFinite(v)) fail('NUMERIC_RANGE');
  // Only serialize rounded display values. No rounding feeds subsequent fills.
  return Number(v.toPrecision(15));
}
function prepare(inputs, params) {
  const first = inputs[0], indexes = [], snapshots = [];
  for (const a of inputs) {
    if (a.dataMode !== first.dataMode) fail('DATA_MODE_MISMATCH');
    if (a.currency !== first.currency) fail('CURRENCY_MISMATCH');
    if (a.priceBasis !== first.priceBasis) fail('PRICE_BASIS_MISMATCH');
    if ((a.source.toUpperCase() === 'DEMO') !== (a.dataMode === 'demo')) fail('DATA_MODE_MISMATCH');
    const index = new Map(), hash = createHash('sha256');
    let prev = '';
    for (const b of a.bars) {
      const date = b?.date, volume = b?.volume ?? null;
      if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || date <= prev) fail('INVALID_HISTORY');
      const ms = Date.parse(date+'T00:00:00Z');
      if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0,10) !== date ||
          ![b.open,b.high,b.low,b.close].every(p => Number.isFinite(p) && p > 0) ||
          b.low > Math.min(b.open,b.close) || b.high < Math.max(b.open,b.close) ||
          (volume !== null && (!Number.isFinite(volume) || volume < 0))) fail('INVALID_HISTORY');
      // Canonical field order; even a different sample with a stale caller ID
      // has different manifest evidence. Excludes mutable ingestion timestamps.
      hash.update(JSON.stringify([date,b.open,b.high,b.low,b.close,volume])+'\n');
      prev = date;
      index.set(date,b);
    }
    const {bars,...source} = a;
    snapshots.push({...source,count:bars.length,startDate:bars[0].date,endDate:prev,contentSha256:hash.digest('hex')});
    indexes.push(index);
  }
  const dates = [...indexes[0].keys()].filter(d => indexes.every(index => index.has(d)));
  // Momentum at today's open uses prior close and the close W intervals
  // before that. Give SMA and buy-and-hold exactly the same evaluation span.
  const start = params.windows.at(-1) + 1;
  if (dates.length < start + 2) fail('INSUFFICIENT_HISTORY');
  const samples = new Set(), sessions = dates.length - start;
  const pointCount = Math.min(MAX_POINTS,sessions);
  for (let i=0;i<pointCount;i++) samples.add(start + Math.round(i*(sessions-1)/(pointCount-1)));
  return {dates,start,samples,assets:indexes.map(index => dates.map(d => index.get(d))),
    manifest:{params,dataMode:first.dataMode,currency:first.currency,priceBasis:first.priceBasis,
      interval:'1d',commonDays:dates.length,warmupDays:start,evaluationDays:sessions,
      startDate:dates[start],endDate:dates.at(-1),
      snapshots:snapshots.map(s => ({...s,omittedDays:s.count-dates.length})),
      initialCapital:CAPITAL,seedUsage:'固定规则不抽样；种子仅用于记录与复现。',
      alignment:'只使用全部标的都有实测日线的日期；未填补缺失日。窗口长度按共同日计算。',
      execution:'用上一共同日收盘生成信号，下一共同日开盘模拟成交；当日收盘计值，最后不强制平仓。',
      costs:'每一笔买卖都按滑点后的实际成交金额收取 feeBps / 10000；买入开盘价上浮、卖出下浮 slippageBps / 10000。基准同费率。',
      allocation:'初始本金 100000，各标的初始等额、分别持仓或留存现金，不在标的间再平衡。',
      rules:{sma:'前收盘高于包含前收盘在内的 W 日收盘均值时持有，否则空仓。',
        momentum:'前收盘高于 W 个共同交易间隔之前的收盘时持有，否则空仓。',
        buyHold:'回放首日开盘等额买入各标的，持有至末日收盘计值。'}}};
}

function replay(ctx,params,strategy,window,detail) {
  const {dates,start,assets,samples,manifest} = ctx;
  const feeRate = params.feeBps/10000, slipRate = params.slippageBps/10000;
  const states = assets.map(() => ({cash:CAPITAL/assets.length,units:0,sum:0}));
  const recentTrades = [], equity = [];
  let fees = 0, slippage = 0, fills = 0, peak = CAPITAL, maxDrawdown = 0, finalValue = CAPITAL;
  for (let day = start; day < dates.length; day++) {
    finalValue = 0;
    for (let j = 0; j < assets.length; j++) {
      const bars = assets[j], state = states[j], prior = bars[day-1].close;
      const {open,close} = bars[day];
      let decision = true;
      if (strategy === 'sma') {
        // Re-anchor every 128 days to bound rolling floating-point drift.
        if ((day-start)%128 === 0) {
          state.sum = 0;
          for (let k = day-window; k < day; k++) state.sum += bars[k].close;
        } else state.sum += prior - bars[day-window-1].close;
        const avg = state.sum/window;
        if (!Number.isFinite(avg)) fail('NUMERIC_RANGE');
        decision = prior > avg + Math.max(prior,avg)*1e-12;
      } else if (strategy === 'momentum') decision = prior > bars[day-window-1].close;
      if (decision !== (state.units > 0)) {
        const fillPrice = open*(1+(decision ? slipRate : -slipRate));
        const quantity = decision ? (state.cash/fillPrice)/(1+feeRate) : state.units;
        const gross = quantity*fillPrice, fee = gross*feeRate, slip = quantity*open*slipRate;
        if (!(quantity > 0) || ![gross,fee,slip].every(Number.isFinite)) fail('NUMERIC_RANGE');
        state.cash = decision ? 0 : gross - fee;
        state.units = decision ? quantity : 0;
        fees += fee; slippage += slip; fills++;
        if (detail === 'primary') {
          if (recentTrades.length === MAX_FILLS) recentTrades.shift();
          recentTrades.push({symbol:manifest.snapshots[j].symbol,instrumentId:manifest.snapshots[j].instrumentId,
            date:dates[day],signalDate:dates[day-1],side:decision?'buy':'sell',
            fillPrice:number(fillPrice),quantity:number(quantity),fee:number(fee),slippage:number(slip)});
        }
      }
      finalValue += state.cash + state.units*close;
    }
    if (!Number.isFinite(finalValue) || !(finalValue > 0)) fail('NUMERIC_RANGE');
    peak = Math.max(peak,finalValue);
    maxDrawdown = Math.max(maxDrawdown,1-finalValue/peak);
    if (detail && samples.has(day)) equity.push({date:dates[day],value:number(finalValue)});
  }
  const row = {strategy,window,finalValue:number(finalValue),totalReturn:number(finalValue/CAPITAL-1),
    maxDrawdown:number(maxDrawdown),trades:fills,fees:number(fees),slippage:number(slippage)};
  const holdings = detail === 'primary' ? states.map((s,j) => ({
    instrumentId:manifest.snapshots[j].instrumentId,symbol:manifest.snapshots[j].symbol,
    initialWeight:1/states.length,units:number(s.units),cash:number(s.cash),
    finalValue:number(s.units*assets[j].at(-1).close + s.cash)})) : [];
  return {row,holdings,equity,recentTrades};
}
function stabilityOf(rows,strategy) {
  const tolerance = 0.02;
  const own = rows.filter(r => r.strategy === strategy);
  const best = Math.max(...own.map(r => r.totalReturn));
  const points = own.map(r => ({window:r.window,totalReturn:r.totalReturn,withinTolerance:best-r.totalReturn <= tolerance+1e-12}));
  const ranges = [];
  let run = [];
  function finish() {
    if (run.length >= 2) ranges.push({minWindow:run[0],maxWindow:run.at(-1),testedWindows:run});
    run = [];
  }
  for (const p of points) { if (p.withinTolerance) run.push(p.window); else finish(); }
  finish();
  return {strategy,tolerance,ranges,points,
    description:'仅比较所选策略的已测窗口：相邻的至少两个采样点均距本组最佳净收益不超过 2 个百分点。未测试的中间窗口不作推断，稳定不代表盈利。'};
}
function compute(inputs,params) {
  const ctx = prepare(inputs,params);
  // Choosing the lower median by configuration keeps the displayed replay
  // independent of observed performance (no ex-post best-window selection).
  const window = params.windows[Math.floor((params.windows.length-1)/2)];
  let chosen;
  const comparison = [];
  for (const strategy of STRATEGIES) for (const w of params.windows) {
    const selected = strategy === params.strategy && w === window;
    const result = replay(ctx,params,strategy,w,selected ? 'primary' : '');
    comparison.push(result.row);
    if (selected) chosen = result;
  }
  const baseline = replay(ctx,params,'buyHold',null,'baseline');
  comparison.push(baseline.row);
  for (const row of comparison) row.excessReturn = number(row.totalReturn-baseline.row.totalReturn);
  return {version:VERSION,manifest:ctx.manifest,comparison,stability:stabilityOf(comparison,params.strategy),
    portfolio:{strategy:params.strategy,window,initialCapital:CAPITAL,holdings:chosen.holdings,
      equity:chosen.equity.map((p,i) => ({...p,benchmark:baseline.equity[i].value})),recentTrades:chosen.recentTrades,
      totalTrades:chosen.row.trades,evaluationDays:ctx.manifest.evaluationDays,
      chartSampled:chosen.equity.length < ctx.manifest.evaluationDays},
    limitations:[
      ctx.manifest.dataMode === 'demo' ? '演示模式：价格序列为合成示例，不是真实交易业绩。' : '真实源的已保存历史快照；不是实时行情或可交易报价。',
      '使用日线及来源声明的价格口径（'+ctx.manifest.priceBasis+'）；不假定已复权，不额外计入现金分红、拆并股或分红再投资。',
      '冻结的是本次获取的历史版本，并非逐日当时可获得的数据版本；供应商可能事后修订，末根日线也可能尚未收盘。',
      '只在共同日模拟；无官方交易日历，不推断缺失日期的原因。买卖允许碎股；不模拟整手、税费细则、停牌、流动性、涨跌停或利息。',
      '总收益和最大回撤为比例，回撤为非负值、按收盘权益相对历史峰值计。持仓未强制卖出，不预扣期末卖出成本。',
      '组合默认展示所选策略与排序后居中的窗口（偶数取较小者），不按历史最佳结果选参。参数比较是样本内描述，不是盈利或样本外预测。',
      '交易次数按单边实际模拟成交计；仅展示最近 50 笔、最多 500 个共同日图表点，所有指标按完整评价期计算。SMA 相等判断使用 1e-12 相对容差。'
    ]};
}

let running = 0;
async function runExperiment(snapshots,raw = {},{signal} = {}) {
  const params = paramsOf(raw), inputs = project(snapshots);
  if (signal?.aborted) fail('EXPERIMENT_CANCELLED');
  if (running >= 2) fail('EXPERIMENT_BUSY');
  running++;
  try {
    return await new Promise((resolve,reject) => {
      const worker = new Worker(__filename,{workerData:{inputs,params},env:{},resourceLimits:{maxOldGenerationSizeMb:160}});
      let result, cancelled = false;
      const stop = () => { cancelled = true; void worker.terminate().catch(() => {}); };
      signal?.addEventListener('abort',stop,{once:true});
      worker.once('message',msg => { result = msg; });
      worker.once('error',() => { result = {code:'EXPERIMENT_FAILED'}; });
      worker.once('exit',code => {
        signal?.removeEventListener('abort',stop);
        if (cancelled) reject(error('EXPERIMENT_CANCELLED'));
        else if (code !== 0 || !result) reject(error('EXPERIMENT_FAILED'));
        else if (result.code) reject(error(result.code));
        else resolve(result.value);
      });
    });
  } finally { running--; }
}
if (!isMainThread && require.main === module) {
  try { parentPort.postMessage({value:compute(workerData.inputs,workerData.params)}); }
  catch (e) { parentPort.postMessage({code:Object.hasOwn(ERROR,e.code) ? e.code : 'EXPERIMENT_FAILED'}); }
}
module.exports = { runExperiment };
