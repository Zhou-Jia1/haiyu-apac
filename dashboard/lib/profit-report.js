'use strict';
const {sessions,dayAt}=require('./profit-data');

const names = ['A','B','C','D'];
const pct = (x,base) => x/base*100;

function history(b,startDay) {
  let peak = b.policy.capital, previous = peak, drawdownPct = 0;
  const returns = [];
  for (const point of b.curve) {
    if (startDay && point.date<startDay) continue;
    if (!Number.isFinite(point.netNav)) return {drawdownPct:null,sharpe:null};
    peak = Math.max(peak,point.netNav);
    drawdownPct = Math.max(drawdownPct,pct(peak-point.netNav,peak));
    if (previous>0) returns.push(point.netNav/previous-1);
    previous = point.netNav;
  }
  if (!Number.isFinite(b.netNav)) return {drawdownPct:null,sharpe:null};
  // A fee billed after the latest close is not backdated to that session.
  drawdownPct = Math.max(drawdownPct,pct(peak-b.netNav,peak));
  const n = returns.length;
  if (n<20 || returns.length!==b.curve.filter(p=>!startDay || p.date>=startDay).length || previous!==b.netNav) {
    return {drawdownPct,sharpe:null};
  }
  const mean = returns.reduce((s,x)=>s+x,0)/n;
  const variance = returns.reduce((s,x)=>s+(x-mean)**2,0)/(n-1);
  return {drawdownPct,sharpe:variance>1e-24 ? mean*Math.sqrt(252/variance) : null};
}

function attribution(b) {
  const rows=new Map();
  for(const f of b.fills){
    const row=rows.get(f.symbol)||{symbol:f.symbol,pricePnl:0,fees:0,slippage:0};
    row.pricePnl+=(f.side==='buy'?-1:1)*f.open*f.qty;
    row.fees+=f.fee;
    row.slippage+=f.slippage;
    rows.set(f.symbol,row);
  }
  for(const row of rows.values()){
    const held=b.positions[row.symbol];
    if(held?.marketValue===null)row.pricePnl=row.tradePnl=null;
    else{
      row.pricePnl+=held?.marketValue??0;
      row.tradePnl=row.pricePnl-row.fees-row.slippage;
    }
  }
  return [...rows.values()].sort((a,c)=>(a.tradePnl??Infinity)-(c.tradePnl??Infinity));
}
function summarize(b,startDay) {
  if (!b) return null;
  const {capital,targetPct} = b.policy;
  const {state,cash,marketValue,nav,netNav,fees,slippage,modelFees,turnover,stress} = b;
  const tradePnl = nav===null ? null : nav-capital;
  const pnl = netNav===null ? null : netNav-capital;
  const returnPct = pnl===null ? null : pct(pnl,capital);
  const targetMet = state==='SETTLED' && returnPct!==null && targetPct!==null ?
    returnPct+1e-9>=targetPct : null;
  return {state,cash,marketValue,nav,netNav,capital,tradePnl,pnl,returnPct,fees,slippage,modelFees,
    turnover,turnoverPct:pct(turnover,capital),targetMet,asOf:b.date,settledOn:b.settledOn,attribution:attribution(b),
    trigger:b.trigger && {...b.trigger},fillCount:b.fills.length,gapCount:b.gaps.length,...history(b,startDay),
    stressReturnPct:Number.isFinite(stress?.netNav) ? pct(stress.netNav-capital,capital) : null};
}

function comparable(a,b) {
  return a && b && !a.gaps.length && !b.gaps.length && a.policy.capital===b.policy.capital &&
    a.curve.length===b.curve.length &&
    a.curve.length>0 && a.curve.every((point,i)=>point.date===b.curve[i].date &&
      Number.isFinite(point.netNav) && Number.isFinite(b.curve[i].netNav));
}

function calendar(startDay,endDate) {
  if (!startDay || !endDate || startDay>endDate) return null;
  try { return sessions(startDay,endDate); }
  catch (e) { if (e.code==='CALENDAR_UNAVAILABLE') return null; throw e; }
}

// Expiry is a valuation day if the exchange is open, but never a new decision.
function forwardPlan(startDay,endDate,dates=calendar(startDay,endDate)) {
  if (!dates) return null;
  const slots = dates.filter(day=>day<endDate).length;
  return {days:dates.length,slots,requiredValid:Math.ceil(9*slots/10)};
}

function documentedProposal(proposal) {
  return Array.isArray(proposal?.targets) &&
    [proposal.summary,proposal.counterargument].every(v=>typeof v==='string' && v.trim());
}

function report({books,kind,scheduled=0,valid=0,issues=[],startDay,endDate,decisions=[],stopRequested}) {
  const groups = Object.fromEntries(names.map(k=>[k,summarize(books[k],startDay)]));
  const a = groups.A;
  const measured = Number.isSafeInteger(valid) && valid>0 && Number.isSafeInteger(scheduled) && scheduled>=valid;
  const coveragePct = scheduled>0 && Number.isSafeInteger(scheduled) && Number.isSafeInteger(valid) &&
    valid>=0 && valid<=scheduled ? pct(valid,scheduled) : null;
  const balanceDiff = {};
  for (const k of names.slice(1)) {
    const g = groups[k];
    const invested = k==='B' || g?.fillCount>0;
    balanceDiff[k] = invested && a?.modelFees!=null && a.pnl!=null && g?.pnl!=null && comparable(books.A,books[k]) ?
      {pnl:a.pnl-g.pnl,pct:a.returnPct-g.returnPct} : null;
  }
  const settled = names.every(k=>groups[k]?.state==='SETTLED');
  // The initial reference close and late liquidation confirmations are price
  // evidence, not additional days in the pre-registered observation window.
  const curve = books.A?.curve ?? books.B?.curve ?? [];
  const observed = curve.filter(p=>(!startDay || p.date>=startDay) && (!endDate || p.date<=endDate));
  const days = observed.length;
  const asOf = a?.asOf ?? groups.B?.asOf ?? null;
  const excess = {B:null,C:null,D:null};
  const result = {groups,excess,days,asOf,scheduled,valid,coveragePct,settled,targetMet:null};
  const reasons = [...new Set(issues)];
  if (kind!=='forward') {
    reasons.push(kind==='demo' ? '演示结果不计入前瞻验证' : '历史回放不能代替真实前瞻验证');
    return {...result,verdict:'unverified',reasons};
  }
  const dates = calendar(startDay,endDate);
  result.forwardPlan = forwardPlan(startDay,endDate,dates);
  result.balanceDiff = balanceDiff;
  if (stopRequested || names.some(k=>groups[k]?.trigger?.reason==='MANUAL'))
    reasons.push('手动结束的结果仅供描述');
  if (!dates || days!==dates.length || observed.some((p,i)=>p.date!==dates[i]) ||
      names.some(k=>groups[k]?.trigger?.reason==='EXPIRY' && groups[k].trigger.day<endDate))
    reasons.push('预登记窗口的交易日历不完整或尚未到期');

  // Include the day of an automatic risk lock, not the cash-only days after it.
  const lock = a?.trigger;
  const slots = new Set(dates?.filter(day=>day<endDate && (!lock || day<=lock.day)));
  const recorded = decisions.filter(d=>slots.has(d.day) && Number.isFinite(d.sentAt) &&
    Number.isFinite(d.receivedAt) && d.sentAt<=d.receivedAt &&
    dayAt(d.sentAt)===d.day && dayAt(d.receivedAt)===d.day &&
    documentedProposal(d.proposal) && d.aiStatus===(d.proposal.targets.length?'APPLIED':'HOLD'));
  if (valid!==recorded.length || new Set(recorded.map(d=>d.day)).size!==valid)
    reasons.push('有效 AI 决策缺少对应时点的提议记录');
  if (a?.state==='SETTLED' && slots.size!==scheduled)
    reasons.push('应决策时点与登记日历不一致');
  if (!a) reasons.push('无可验证的 AI 账本');
  if (days<60) reasons.push('连续前瞻交易日不足 60 日');
  if (!measured || coveragePct<90) reasons.push('有效 AI 决策覆盖不足 90% 或预定时点无效');
  // Keep the descriptive cash difference even when model evidence is absent.
  // An unavailable passive benchmark must not erase a verified A/B comparison.
  if (!reasons.length && a?.state==='SETTLED' && a.fillCount && a.modelFees!=null && !a.gapCount) {
    for (const k of names.slice(1)) {
      const g=groups[k];
      if (g?.state==='SETTLED' && g.fillCount) excess[k]=balanceDiff[k];
    }
  }
  if (!settled) reasons.push('四组尚未全部结算');
  for (const k of names) {
    const g = groups[k];
    if (!g) { reasons.push(k+' 组不可用'); continue; }
    if (!Number.isFinite(g.modelFees)) reasons.push(k+' 组费用未核清');
    if (g.gapCount || !Number.isFinite(g.pnl) || !comparable(books.A,books[k]))
      reasons.push(k+' 组成交或同期估值证据不完整');
    if (!g.fillCount) reasons.push(k+' 组没有实际模拟成交');
  }
  if (a?.stressReturnPct==null || books.A.stress.state!=='SETTLED' || books.A.stress.gaps.length) {
    reasons.push('双倍交易成本压力复算不完整');
  }
  if (reasons.length) {
    if (a) a.targetMet=null;
    return {...result,verdict:'insufficient',reasons};
  }
  result.targetMet=a.targetMet;
  if (a.pnl<=0) reasons.push('A 组结算净收益未达到正数');
  for (const k of names.slice(1)) if (excess[k].pnl<=0) reasons.push('A 组未跑赢 '+k+' 组');
  if (a.drawdownPct>books.A.policy.lossPct+1e-9) reasons.push('A 组最大回撤越限');
  if (a.stressReturnPct<=0) reasons.push('双倍交易成本下净收益不为正');
  return {...result,verdict:reasons.length ? 'failed' : 'passed',reasons};
}

module.exports = {report,forwardPlan,documentedProposal};
