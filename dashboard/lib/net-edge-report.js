'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');

// Only study(validateData(...)) is historical input. Keep its full ledgers;
// never append the market object, filenames, provider responses or AI records.
const algorithmFiles = [
  'autopilot-calendar','autopilot-catalog','market-data-source','profit-data','profit-archive',
  'profit-quant','profit-layer-signals','net-edge-data','net-edge-cost','net-edge-book',
  'net-edge-path','net-edge-audit','net-edge-study','net-edge-ai','net-edge-report',
];
function algorithm() {
  const hash = createHash('sha256');
  for (const name of algorithmFiles) {
    const source = fs.readFileSync(path.join(__dirname,name+'.js'),'utf8').replace(/\r\n/g,'\n');
    hash.update(name+'\0'+source+'\0');
  }
  return {version:'7.0',signal:'V6.2 quantSeries → layerSeries.L4',calendar:'V6.3',
    files:[...algorithmFiles],sha256:hash.digest('hex')};
}

const rules = {
  currency:'HKD',dividends:false,fractional:true,warmupSessions:120,roundCalendarDays:30,
  reserveSessions:2,rebalanceSessions:5,targetPct:10,stopTriggerPct:-5,
  riskDrawdownPct:2.5,riskGrossPct:45,auditDelaySessions:5,
  fees:{slippageBps:5,stockStampPct:.1,etfStampPct:0,tradingPct:.00565,sfcPct:.0027,
    afrcPct:.00015,settlementPct:.0042,commissionPct:.03,minCommission:3,platform:5},
  minimumRounds:60,minimumActiveRounds:12,minimumProfitableOrigins:4,
};

// No spread or free-form values across the live-evidence boundary, even
// inside a matched pair. Null means "unknown", never a replacement zero.
const aiFields = [
  'goals','settledGoals','strategyOrders','strategyFills','benchmarkOrders','benchmarkFills',
  'marketClosedChecks','strategyExitOrders','strategyExitFills','benchmarkExitOrders','benchmarkExitFills',
  'attempted','applied','hold','rejected','unknown','timeouts','conflicts','modelCostHKD',
  'pairs','validPairs','incrementHKD','winPct','beatControlPct','knownCosts','usageReceipts',
  'matchedModelReceipts','receipts','missingCosts','effective','successPct',
];
const pairFields = ['aiNetHKD','modelCostHKD','controlNetHKD','incrementHKD'];
function numbers(row,keys) {
  return Object.fromEntries(keys.map(k=>[k,Number.isFinite(row[k])?row[k]:null]));
}
function makeReport(history, evidence = null) {
  let ai = null;
  if (evidence) {
    ai = numbers(evidence,aiFields);
    ai.pairResults = evidence.pairResults.map(r=>r ? numbers(r,pairFields) : null);
  }
  return {version:'7.0',algorithm:algorithm(),rules:structuredClone(rules),history,ai};
}

const groups = ['N','B','C','D'];
const unavailable = '不可算';
const fmt = (n,digits=2,unit='') => Number.isFinite(n) ? n.toFixed(digits)+unit : unavailable;
const money = n => fmt(n);
const pct = n => fmt(n,2,'%');
const pp = n => fmt(n,2,' 个百分点');
const yes = ok => ok?'是':'否';
const count = n => n ?? unavailable;
const ratio = (n,total) => total>0 && Number.isFinite(n) ? n+'/'+total+'（'+pct(100*n/total)+'）' : unavailable;
const sum = xs => xs.reduce((a,b)=>a+b,0);
const table = (header,rows) => [
  '| '+header+' |',
  '|'+header.split('|').map(()=>'---').join('|')+'|',
  ...rows.map(row=>'| '+row.join(' | ')+' |'),
].join('\n');

function outcome({main,verdict},targetPct) {
  const {groups:{N,B},difference:d,completedRounds} = main;
  const changes = main.rounds.filter(r=>r.complete).map(r=>r.difference.net).filter(Number.isFinite);
  const up = changes.filter(n=>n>0), down = changes.filter(n=>n<0);
  const how = up.length>down.length && sum(changes)<0 ?
    '领先的轮次更多，但领先金额没有抵消落后金额。' : '';
  const hit = ['N','B'].map(k=>{
    const g=main.groups[k];
    const returns=main.rounds.filter(r=>r.complete && r.groups[k].fillCount>0)
      .map(r=>r.groups[k].returnPct).filter(Number.isFinite);
    const best=returns.length?Math.max(...returns):null;
    return k+' 交易轮盈利 '+ratio(g.tradedWins,g.tradedRounds)+'，最好单轮 '+pct(best)+
      (best===null?'':'（相对 '+targetPct+'% 目标：'+pp(best-targetPct)+'）');
  });
  return [
    '## 同一笔本金持续结转后，低换手带来了什么？',
    '**历史诊断：'+verdict.status+'。** 低换手 N 净损益 '+money(N.net)+' 港元（'+pct(N.returnPct)+
      '），原权重调仓 B 为 '+money(B.net)+' 港元（'+pct(B.returnPct)+'）。N − B 净额 '+
      money(d.net)+' 港元，收益率差 '+pp(d.returnPp)+'。',
    '净额差 = 毛损益差 '+money(d.gross)+' + 节省的成本 '+money(d.savedCost)+'（费用 '+money(d.savedFee)+
      '，滑点 '+money(d.savedSlippage)+'）。节省按 B − N 计算，负数表示多花。'+
      'N 相对每轮等权 C、每轮持有 02800 的 D，分别相差 '+money(d.vsC.net)+' 和 '+money(d.vsD.net)+' 港元。',
    '共同结清 '+completedRounds+' 轮中，按每轮净损益金额相减（各自本金结转，不是收益率差）：N 领先 '+
      up.length+' 轮，合计 '+money(sum(up))+'；持平 '+(changes.length-up.length-down.length)+
      ' 轮；落后 '+down.length+' 轮，合计 '+money(sum(down))+'；无法比较 '+(completedRounds-changes.length)+' 轮。'+how,
    '只看共同结清且该组有成交的轮次：'+hit.join('；')+'。',
    '以上是已观察到的历史结果。主路径共启动 '+main.rounds.length+' 轮，本轮无缺口 '+main.cleanRounds+
      ' 轮，含累计证据约束的有效配对 '+main.pairedRounds+' 轮。'+
      (main.evidenceComplete?'':'证据有缺口，不据此确认相对优势。')+
      '历史计算未调用模型，没有付费推理；不代表真实 AI 业绩、未来收益或上线建议。',
  ];
}

function aiEvidence(ai) {
  const lines = ['## 真实 AI：请求有效不等于交易盈利'];
  if (!ai) return [...lines,'未提供真实 AI 证据，未读账户库。尝试数、有效率、费用与净增益均不可算。'];
  const n = key => count(ai[key]);
  lines.push(
    '按请求去重：有效决策 / 尝试 = '+n('effective')+' / '+n('attempted')+'，有效率 '+pct(ai.successPct)+
      '。有效含已应用 '+n('applied')+'、主动持有 '+n('hold')+'；拒绝 '+n('rejected')+'，未知 '+
      n('unknown')+'（含超时 '+n('timeouts')+'、冲突 '+n('conflicts')+'）。休市检查 '+n('marketClosedChecks')+' 次，不计尝试。',
    '回执 '+n('receipts')+'，模型匹配 '+n('matchedModelReceipts')+'，含用量 '+n('usageReceipts')+
      '；开销已知 '+n('knownCosts')+'，缺失 '+n('missingCosts')+'。模型费用合计（港元）：'+fmt(ai.modelCostHKD,6)+
      '。被拒请求如有已知开销也只扣一次；币种、换算或金额不明不按零处理。',
    table('记录 | 普通委托 | 普通成交 | 退出委托 | 退出成交',[
      ['策略',n('strategyOrders'),n('strategyFills'),n('strategyExitOrders'),n('strategyExitFills')],
      ['基准',n('benchmarkOrders'),n('benchmarkFills'),n('benchmarkExitOrders'),n('benchmarkExitFills')],
    ]),
    '已结清目标 / 全部目标：'+n('settledGoals')+' / '+n('goals')+'。基准单不算 AI 交易。'+
      '只接受事先冻结、同起点同本金、输入与约束和撮合一致、两边有策略成交、费用可核且已结清的真实无 AI 对照。历史 N/B 不替代对照。',
    '有效配对 / 提供配对：'+n('validPairs')+' / '+n('pairs')+'。'+
      (Number.isFinite(ai.incrementHKD)?
        '每笔模型费用只扣一次。配对净增益 '+fmt(ai.incrementHKD,6)+' 港元，AI 结清净盈利比例 '+pct(ai.winPct)+
          '，跑赢对照比例 '+pct(ai.beatControlPct)+'。':
        '缺少覆盖全部请求的合格配对或完整费用证据，净增益和交易胜率不可算。'));
  if (ai.pairResults.length) lines.push(table('配对序号 | 模型费 | AI 净额 | 对照净额 | 净增益',
    ai.pairResults.map((p,i)=>[i+1,...['modelCostHKD','aiNetHKD','controlNetHKD','incrementHKD'].map(k=>fmt(p?.[k],6))])));
  return lines;
}

function performance({groups:g,cash,completedRounds,tail,unfinished}) {
  const rows = fn=>groups.map(k=>[k,...fn(g[k],k)]);
  return [
    '## 主路径：四组连续账户与零息现金',
    '单位为港元，收益率按初始本金计算，不年化。每轮统计只含四组共同结清的 '+completedRounds+
      ' 轮（含空仓轮）。全程未结清时不填终值。表内金额显示到分，核算用未舍入值。',
    table('组 | 初始 | 终值 | 毛损益 | 费用及滑点 | 净损益 | 收益率 | 观察到的最大回撤 | 完整最大回撤',[
      ...rows(b=>[money(b.initial),money(b.final),money(b.gross),money(b.cost),money(b.net),pct(b.returnPct),
        pct(b.observedMaxDrawdownPct),pct(b.maxDrawdownPct)]),
      ['零息现金',money(cash.initial),money(cash.final),'0.00','0.00',money(cash.net),pct(cash.returnPct),
        pct(cash.maxDrawdownPct),pct(cash.maxDrawdownPct)],
    ]),
    table('组 | 盈 / 平 / 亏 | 最长连亏 | 轮净额中位数 | 轮收益率中位数 | 触及 +10% / −5% | 结清达标 / 共同结清',
      rows((b,k)=>[[b.wins,b.flat,b.losses].join(' / '),b.longestLosingStreak,money(b.medianNet),pct(b.medianReturnPct),
        ['N','B'].includes(k)?b.targetTriggers+' / '+b.lossTriggers:'不设触发线',ratio(b.targetsMet,completedRounds)])),
    table('组 | 有交易轮 | 其中盈 / 平 / 亏 | 交易轮净损益 | 毛盈净亏轮 | 成交笔数 | 双边成交额',
      rows(b=>[b.tradedRounds,[b.tradedWins,b.tradedFlat,b.tradedLosses].join(' / '),money(b.tradedNet),
        b.grossPositiveNetNegative,b.fillCount,money(b.turnover)])),
    '成交、成本和仓位含未结清尾轮已发生的记录。缺估值时只报观察到的回撤，不把缺失当作零。'+
      '均值和峰值按有效估值日计算；低暴露避跌不等于选股有效。',
    table('组 | 有效估值日 / 总日 | 缺估值日 | 持仓日 | 最多持仓只数 | 平均 / 峰值暴露 | 期末持仓只数 / 在途单',
      rows(b=>{
        const e = b.exposure;
        return [e.validDays+' / '+e.days,e.missingDays,e.investedDays,e.maxPositions,pct(e.meanPct)+' / '+pct(e.maxPct),
          Object.keys(b.positions).length+' / '+b.pending.length];
      })),
    table('组 | 无缺口轮 | 缺口事件数 | 其中阻断证据 | 有效检查 / 排期 | 有正目标检查 | 正目标只次',
      rows((b,k)=>[b.cleanRounds,b.gapCount,b.evidenceGapCount,...(['N','B'].includes(k)?
        [b.checkCount+' / '+b.scheduledChecks,b.positiveChecks,b.positiveTargets]:['—','—','—'])])),
    '缺口按证券、事件计，一天可有多条。已知预算或暴露不足的主动买单仍记录未成交，但不自动判为证据缺失。'+
      '无缺口仅看当轮；有效配对还要求累计估值、四组可比、清算及费用对账完整。'+
      (unfinished?'末轮未共同结清，剩余敞口见逐轮表。':
        '末尾不足一轮的交易日 '+tail.length+' 天'+(tail.length?'（'+tail[0]+' 至 '+tail.at(-1)+'）':'')+'。'),
  ];
}

function costs({input,main:{groups:g}}) {
  const names = [...input.symbols,input.proxy];
  return [
    '## 成本与逐股净贡献',
    table('组 | 印花税 | 交易费 | 证监会 | 会财局 | 结算费 | 佣金 | 平台费 | 费用合计 | 滑点 | 对账通过',
      groups.map(k=>{
        const b=g[k];
        return [k,...['stamp','trading','sfc','afrc','settlement','commission','platform'].map(key=>money(b.fees[key])),
          money(b.fee),money(b.slippage),yes(b.reconciled)];
      })),
    '毛损益按开盘原价计算。净损益 = 毛损益 − 费用 − 滑点；滑点已进成交价，不能再从现金流扣一次。'+
      '逐股贡献为结清后的买卖净现金流，未交易为零，未结清不估填。费用逐笔重算，核对余额和贡献，容差 0.01 港元。',
    table('证券 | N | B | C | D',names.map(s=>[s,...groups.map(k=>
      g[k].contributions ? money(g[k].contributions[s]??0) : unavailable)])),
  ];
}

function attribution({groups:g}) {
  const rows = [];
  for (const k of ['N','B']) {
    const {selection:s,timing:t} = g[k].attribution;
    for (const [label,x,unit] of [
      ['买入后价格收益',s.stock,'%'],['相对原池等权',s.pool,' 个百分点'],['相对 02800',s.proxy,' 个百分点'],
      ['买入时机',t.buy,' 港元'],['卖出时机',t.sell,' 港元'],['全部时机',t.all,' 港元'],
    ]) rows.push([k,label,x.valid+' / '+x.total,x.missing,[x.positive,x.flat,x.negative].join(' / '),fmt(x.mean,4,unit)]);
  }
  return [
    '## 主动买入的选股与逐笔时机',
    '选股比较实际买入开盘至第 5 个后续交易日开盘的价格收益；时机固定数量，将每一笔独立推迟 5 个交易日，'+
      '以原时点含费现金流减延迟现金流，正数为原时点较好。缺报价或越界计入缺失，均值只用有效笔数。'+
      '这些事后比较不拼接成可交易收益，不反馈给策略。',
    table('组 | 项目 | 有效 / 全部笔数 | 缺失笔数 | 正 / 平 / 负 | 有效均值',rows),
  ];
}

function diagnostics({main,origins,stress,excluded,removedSymbol,verdict:v},r) {
  const performance = path=>groups.map(k=>money(path.groups[k].net)+' / '+pct(path.groups[k].returnPct));
  const paths = [...origins.map(p=>['偏移 '+p.offset,p]),['双倍摩擦',stress]];
  if (excluded) paths.push(['剔除 '+removedSymbol,excluded]);
  return [
    '## 分段、重叠起点与压力测试',
    '按共同结清年份分段，本金不重置；各格为净损益 / 相对该段期初的收益率。',
    table('结清年份 | 轮数 | N | B | C | D',main.segments.map(s=>[s.label,s.rounds,...performance(s)])),
    '主起点及顺延 1–4 个交易日的 5 条路径高度重叠，不是独立样本。“同窗”仅统计与主路径起止日都相同的已结清轮。'+
      '各组列连续净损益 / 收益率；证据列按整条路径检查。',
    table('路径 | 起点 | 结清 / 配对 | 同窗 | N | B | C | D | 证据完整',
      paths.map(([label,p])=>[label,p.start??'无',p.completedRounds+' / '+p.pairedRounds,
        p.sharedWindowsWithMain??'—',...performance(p),yes(p.evidenceComplete)])),
    'N 起点盈利 '+v.profitableOrigins+' / 5，可计算 '+v.knownOrigins+' / 5。双倍摩擦只翻倍滑点、佣金及最低额、平台费，重新计算预算和交易。'+
      (removedSymbol?'剔除 N 最高正净贡献股 '+removedSymbol+'（并列取较小代码），从预热起重新训练、选股并重算。'+
        'D 仍按原规则持有 02800，按该路径的共同清算日滚动；清算日变化可能影响终值。':
        main.complete?'无正净贡献股可剔除，集中度条件不满足。':'未完成清算，无法确定最高正净贡献股。'),
    '### 预登记门槛：'+v.status,
    '主路径共同结清至少 '+r.minimumRounds+' 轮，N/B 各至少 '+r.minimumActiveRounds+
      ' 轮有交易，四组及必要压力路径须有完整估值、比较、清算与费用证据。'+
      'N 须连续费后盈利且严格超过 B/C/D，三段各盈利，至少 '+r.minimumProfitableOrigins+
      ' 个起点盈利，两项压力下仍盈利，全程最大回撤不高于 B。',
    '证据缺口优先判为“不足”，即使如此仍列出不利观察。证据齐全但有未满足条件则为“未通过”；全部满足也仅为“历史筛选通过”。',
    '缺少的证据：'+(v.missing.length?'\n\n- '+v.missing.join('\n- '):'无。'),
    '已观察到的未达条件：'+(v.failed.length?'\n\n- '+v.failed.join('\n- '):'无。'),
  ];
}

function rounds({rounds:books}) {
  const reasons = {TARGET:'达目标线',LOSS:'达亏损线',EXPIRY:'到期'};
  return [
    '## 逐轮核对',
    '同轮差是 N − B 净损益额。未共同结清的轮次单独列示，不计入结清分母。各组的触发日为作决定的晚上，估值来自前一交易日；滑点为该组本轮合计。',
    table('轮 | 开始 | 到期 | 共同结清 | N | B | C | D | 同轮差 | 无缺口 / 配对',
      books.map((b,i)=>[i+1,b.start,b.end,b.settledOn??'未结清',...groups.map(k=>money(b.groups[k].net)),
        money(b.difference.net),yes(b.clean)+' / '+yes(b.paired)])),
    '### 每轮退出与最终达标',
    table('轮 / 组 | 起始本金 | 触发日 / 原因 | 触发净值 | 实际结清日 | 终值 | 收益率 | 费用 / 滑点 | 最终达标 | 剩余持仓（份）',
      books.flatMap((r,i)=>groups.map(k=>{
        const b=r.groups[k],t=b.trigger;
        return [(i+1)+' / '+k,money(b.initial),t?t.day+' / '+reasons[t.reason]:'未触发',money(t?.nav),
          b.settledOn??'未结清',money(b.final),pct(b.returnPct),money(b.fee)+' / '+money(b.slippage),
          b.targetMet===null?'未结清':yes(b.targetMet),
          Object.entries(b.positions).map(([symbol,qty])=>symbol+' × '+qty).join('、')||'无'];
      }))),
  ];
}

function provenance({algorithm:a,history:{input,policy},rules:r}) {
  const {source:s,days,symbols,proxy}=input, f=r.fees;
  return [
    '## 研究输入与固定规则',
    s.name+'，'+s.start+' 至 '+s.end+'，'+days+' 个交易日，接收时间 '+new Date(s.receivedAt).toISOString()+
      '。原池覆盖 '+fmt(s.coverage*100,4,'%')+'，02800 覆盖 '+fmt(s.proxyCoverage*100,4,'%')+'。',
    table('代码 | 缺行 | 隔离行 | 日历外记录',[...symbols,proxy].map(symbol=>
      [symbol,...[s.missing,s.quarantine,s.offCalendar].map(record=>record[symbol]?.length??0)])),
    '原目录前 12 只普通股向过去投射，有选样偏差；所有年份均已看过。沿用 '+a.calendar+
      ' 港股日历和供应方价格，不含股息；拆并股和历史修订未独立核实。02800 是基金，不等于指数。异常或零量隔离，缺价不补。',
    '行情快照 SHA-256：'+input.digest+'。市场内容 SHA-256：'+input.marketDigest+'。摘要用于复核一致性，不能独立证明来源。',
    '算法 V'+a.version+'，'+a.signal+'。实现 SHA-256：'+a.sha256+
      '。按 JSON 的 algorithm.files 顺序，对每个库名、空字符、统一为 LF 的源码和空字符连续计算。',
    '各组从 '+policy.capital+' 港元起步。预热 '+r.warmupSessions+' 个交易日，跨年不重置。每轮满 '+r.roundCalendarDays+
      ' 个自然日后首个交易日到期，预留至少 '+r.reserveSessions+' 个交易日，所有组清算确认后才各自结转。'+
      '可分割份额，不代表整手可交易；不借款、不卖空。',
    'T 日晚仅用截至上一交易日已确认的资料，先确认成交，再检查风险和触发线。普通单仅次一交易日开盘有效；'+
      '成交在再下一交易日确认。普通单缺价不成交，强制退出等可信开盘，缺估值不触发盈亏线。',
    'N 与 B 共用纯量化信号，预测和影子组合仍按 '+policy.feeBps+' 基点费用、'+policy.slippageBps+
      ' 基点滑点计算。每轮首日及其后每 '+r.rebalanceSessions+' 个交易日检查；B 调至目标权重，N 保留仍有正目标的持股数量，'+
      '卖出落选者，只补新股。单股上限 '+policy.singlePct+'%，总仓 '+policy.grossPct+'%，普通双边换手上限 '+policy.turnoverPct+
      '%，按已确认估值先卖后买，受预算约束。证据不足不新增，高风险清仓不结束本轮，下行或本轮峰值回撤达 '+r.riskDrawdownPct+
      '% 时限仓 '+r.riskGrossPct+'%，必要减仓优先。',
    'N/B 相对本轮起始本金触及 +'+r.targetPct+'%、'+r.stopTriggerPct+
      '% 或到期时锁定退出，按后续可信开盘结算，可能跳空；亏损触发线不是损失上限。'+
      'C 每轮等权买入原池，D 每轮买入 02800，均以全额可用本金持有至共同到期，不是全期买入持有，不设主动风控；缺失份额留现金并标为不可比。',
    '统一假设费用（每笔单边）：不利滑点 '+f.slippageBps+' 基点。按实际成交额计普通股印花税 '+f.stockStampPct+
      '% 向上取整至港元，02800 免征；交易费 '+f.tradingPct+'%、证监会征费 '+f.sfcPct+'%、会财局征费 '+f.afrcPct+
      '%。假设转收结算费 '+f.settlementPct+'%，佣金 '+f.commissionPct+'%（最低 '+f.minCommission+' 港元），平台费 '+
      f.platform+' 港元，除印花税外各项取至分。这不是历年费表或个人报价。',
    '费用依据：[港交所费用表](https://www.hkex.com.hk/Services/Rules-and-Forms-and-Fees/Fees/Securities-%28Hong-Kong%29/Trading/Transaction?sc_lang=en)、'+
      '[ETF 豁免公告](https://www.hkex.com.hk/News/Market-Communications/2015/150204news?sc_lang=en)、'+
      '[结算费](https://www.hkex.com.hk/-/media/HKEX-Market/Services/Circulars-and-Notices/Participant-and-Members-Circulars/HKSCC/2025/ce_HKSCC_SET_022_2025.pdf)。',
  ];
}

function markdown(report) {
  const {history:h,ai,rules:r} = report;
  return [
    '# 港股低换手与费后持续盈利验证 · V'+report.version,
    ...outcome(h,r.targetPct),...aiEvidence(ai),...performance(h.main),...costs(h),...attribution(h.main),
    ...diagnostics(h,r),...provenance(report),
    '## 如何复核',
    '在 dashboard 目录执行。下列为示例文件名，首次联网需显式授权；已有冻结快照只执行第二条，输出默认进入唯一新目录。',
    '```text\nnpm run profit:edge -- --public --snapshot output/frozen.json\n'+
      'npm run profit:edge -- --input output/frozen.json\n```',
    '只有显式追加 `--ai-db <本地快照>` 才会读取真实 AI 证据；复核时需另备同一份只读证据。'+
      '没有行情原件不能重做撮合。核对 JSON 的 history.input 摘要、history.main.rounds 逐轮账本、'+
      '各组 fills 成交与 audit 归因、curve 估值、gaps 缺口，再核对 verdict。'+
      '可用 lib/net-edge-report.js 的 markdown(JSON.parse(报告内容)) 从同版 JSON 重建本文。',
    ...rounds(h.main),
  ].join('\n\n')+'\n';
}

module.exports = {makeReport,markdown};
