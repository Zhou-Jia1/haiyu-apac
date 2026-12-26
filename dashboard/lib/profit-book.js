'use strict';

// The adapter supplies confirmed sessions only. All amounts are simulated HKD;
// fractional units, not board lots. State (including the stress replay) is JSON.
const EPS = 1e-8;
const units = n => Math.floor(Math.max(0,n)*1e8)/1e8;
const positive = n => Number.isFinite(n) && n>0;
const sum = xs => xs.reduce((a,b)=>a+b,0);
const passive = b => b.group==='C' || b.group==='D';
const symbols = b => Object.keys(b.positions).sort();
const validDay = d => typeof d==='string' && /^\d{4}-\d{2}-\d{2}$/.test(d) &&
  Number.isFinite(Date.parse(d)) && new Date(d).toISOString().slice(0,10)===d;
const validSymbol = s => s.length>0 && !Object.hasOwn(Object.prototype,s);

function account(policy,group) {
  const {capital} = policy;
  return {group,policy,cash:capital,frozen:0,positions:{},marketValue:0,nav:capital,netNav:capital,
    peak:capital,fees:0,slippage:0,modelFees:0,knownModelFees:0,turnover:0,receipts:[],state:'RUNNING',
    date:null,lastDecision:null,trigger:null,settledOn:null,pendingThrough:null,pendingPlan:null,
    marks:{},curve:[],fills:[],
    orders:[],gaps:[],rejections:[],fractional:true};
}

function newBook(policy,group='A') {
  const p = {lossPct:10,targetPct:null,singlePct:100,grossPct:100,turnoverPct:100,
    feeBps:0,slippageBps:0,...policy};
  if (!['A','B','C','D'].includes(group) || !positive(p.capital) ||
      ![p.lossPct,p.singlePct,p.grossPct].every(x=>positive(x) && x<=100) ||
      !positive(p.turnoverPct) || p.turnoverPct>200 || (p.targetPct!==null && !positive(p.targetPct)) ||
      ![p.feeBps,p.slippageBps].every(x=>Number.isFinite(x) && x>=0 && x<=1000)) {
    throw new RangeError('INVALID_POLICY');
  }
  const book = account(p,group);
  book.stress = account({...p,feeBps:2*p.feeBps,slippageBps:2*p.slippageBps},group);
  return book;
}

function validQuote(q,date) {
  return q && (q.date===undefined || q.date===date) && !q.suspended &&
    [q.open,q.close,q.high,q.low,q.volume].every(positive) &&
    q.high>=Math.max(q.open,q.close) && q.low<=Math.min(q.open,q.close);
}

function reserve(b) {
  b.frozen = Math.min(b.cash,sum(b.orders.map(o=>o.budget || 0)));
}

function value(b,key) {
  let total = 0;
  for (const s of symbols(b)) {
    const price = b.marks[s]?.[key];
    if (!price) return null;
    total += b.positions[s].qty*price;
  }
  return total;
}

function settle(b,day) {
  if (b.state==='EXITING' && !b.pendingThrough && !symbols(b).length) {
    b.state = 'SETTLED';
    b.settledOn = day;
  }
}

function fill(b,o,open,qty) {
  const {symbol,side,day} = o;
  const sign = side==='buy' ? 1 : -1;
  const price = open*(1+sign*b.policy.slippageBps/10000);
  const gross = price*qty, fee = gross*b.policy.feeBps/10000;
  const slippage = qty*Math.abs(price-open);
  const left = (b.positions[symbol]?.qty || 0)+sign*qty;
  if (left>0) b.positions[symbol] = {qty:left};
  else delete b.positions[symbol];
  b.cash = Math.max(0,b.cash-sign*gross-fee);
  b.turnover += qty*open;
  b.fees += fee;
  b.slippage += slippage;
  b.fills.push({symbol,side,day,date:b.date,qty,open,price,gross,fee,slippage,kind:o.kind,
    requestedQty:o.qty,partial:o.qty!==null && qty+EPS<o.qty});
}

function match(b) {
  const p = b.policy, heldValue = value(b,'open');
  const base = heldValue===null ? null : heldValue+b.cash;
  // Missing marks cannot fund any addition; allow reducing known quantities.
  let capacity = passive(b) || base===null ? Infinity : base*p.turnoverPct/100;
  const remaining = [], buys = [];
  for (const o of b.orders) {
    const q = b.marks[o.symbol];
    if (o.day>=b.date || !q) {
      remaining.push(o);
      if (!q && o.day<b.date) b.gaps.push({date:b.date,symbol:o.symbol,reason:'NO_OPEN'});
      continue;
    }
    if (o.side==='buy') { buys.push(o); continue; }
    const held = b.positions[o.symbol]?.qty || 0;
    const limit = Math.min(o.qty,q.volume,o.kind==='EXIT' ? Infinity : capacity/q.open);
    const qty = limit>=held ? held : units(limit);
    if (qty>0) {
      fill(b,o,q.open,qty);
      capacity = Math.max(0,capacity-qty*q.open);
    }
    if (qty<Math.min(held,o.qty)) remaining.push({...o,qty:Math.min(held,o.qty)-qty});
  }

  // Freeze pro-rata cash before the first buy. Even an unavailable sibling
  // keeps its own allocation; no sale proceeds are spent until actually filled.
  const budgets = sum(b.orders.map(o=>o.budget || 0));
  const ratio = budgets>0 ? Math.min(1,b.cash/budgets) : 0;
  const multiplier = (1+p.slippageBps/10000)*(1+p.feeBps/10000);
  const maxCosts = sum(buys.map(o=>o.budget*ratio*(1-1/multiplier)));
  const shares = value(b,'open');
  const floor = shares===null ? 0 : shares+b.cash-maxCosts;
  const breached = base===null || symbols(b).some(s=>b.positions[s].qty*b.marks[s].open>floor*p.singlePct/100+EPS);
  for (const o of buys) {
    const {open,volume} = b.marks[o.symbol];
    let qty = Math.min(volume,o.qty ?? Infinity,Math.min(o.budget*ratio,b.cash)/(open*multiplier));
    if (!passive(b)) {
      const held = b.positions[o.symbol]?.qty || 0;
      qty = breached ? 0 : Math.min(qty,capacity/open,floor*o.weightPct/100/open-held,
        (floor*o.grossPct/100-value(b,'open'))/open);
    }
    qty = units(qty);
    if (!qty) {
      b.rejections.push({date:b.date,symbol:o.symbol,reason:'OPEN_LIMIT'});
      continue;
    }
    fill(b,o,open,qty);
    capacity = Math.max(0,capacity-qty*open);
  }
  b.orders = remaining;
  reserve(b);
}

function net(b) {
  b.netNav = b.nav===null || b.modelFees===null ? null : b.nav-b.modelFees;
  if (b.netNav!==null) b.peak = Math.max(b.peak,b.netNav);
}

function markDay(book,{date,quotes={}}) {
  if (!validDay(date)) throw new RangeError('INVALID_DATE');
  if (book.date && date<=book.date) return book;
  const marks = Object.fromEntries(Object.entries(quotes).filter(([s,q])=>validSymbol(s) && validQuote(q,date))
    .map(([s,q])=>[s,{open:q.open,close:q.close,volume:q.volume}]));
  for (const b of [book,book.stress]) {
    // A holiday/non-session can be skipped. The old order expired before
    // this open, so resolve the change before, not after, matching it.
    while (b.pendingThrough && date>b.pendingThrough) resolvePending(b);
    b.date = date;
    b.marks = {...marks};
    match(b);
    if (b.pendingThrough===date) resolvePending(b);
    for (const s of symbols(b)) {
      const pos = b.positions[s];
      pos.close = marks[s]?.close ?? null;
      pos.marketValue = pos.close===null ? null : pos.close*pos.qty;
      if (!marks[s]) b.gaps.push({date,symbol:s,reason:'NO_CLOSE'});
    }
    b.marketValue = value(b,'close');
    b.nav = b.marketValue===null ? null : b.marketValue+b.cash;
    net(b);
    settle(b,date);
    b.curve.push({date,nav:b.nav,netNav:b.netNav,cash:b.cash,marketValue:b.marketValue,modelFees:b.modelFees});
  }
  return book;
}

function liquidate(b,day) {
  b.orders = symbols(b).map(symbol=>({symbol,day,side:'sell',kind:'EXIT',qty:b.positions[symbol].qty,weightPct:0}));
  reserve(b);
  settle(b,day);
}

function lock(b,day,reason) {
  b.trigger = {day,reason,nav:b.nav,netNav:b.netNav,date:b.date};
  b.state = 'EXITING';
  // The new stop is queued at trigger.day. A prior change may already have
  // traded in the intervening sessions, even when their bars arrive later.
  if (b.pendingThrough && b.pendingThrough<day) return;
  b.orders = b.orders.filter(o=>o.day<day);
  b.pendingPlan = null;
  if (b.orders.length) {
    b.pendingThrough = day;
    reserve(b);
  } else liquidate(b,day);
}

// A decision is made in the evening with only the previous close confirmed.
// Earlier orders may already have traded this morning. Preserve those original
// instructions through today's open; defer changes until its bar is known.
function deferChanges(b,prior,day,targets,regime) {
  if (!prior.length) return;
  const changes = [];
  for (const o of b.orders) {
    if (o.day<day) changes.push(o);
    else if (o.side==='sell') changes.push({...o,keepQty:Math.max(0,(b.positions[o.symbol]?.qty || 0)-o.qty)});
    else b.rejections.push({day,symbol:o.symbol,reason:'AWAIT_OPEN'});
  }
  const flatten = prior.filter(o=>o.side==='buy' &&
    (regime==='highRisk' || (targets!==null && !targets[o.symbol]))).map(o=>o.symbol);
  b.pendingThrough = day;
  b.pendingPlan = {changes,flatten};
  b.orders = prior;
  reserve(b);
}

function resolvePending(b) {
  const day = b.pendingThrough, plan = b.pendingPlan;
  b.pendingThrough = b.pendingPlan = null;
  if (b.state==='EXITING') {
    if (day===b.trigger.day) return liquidate(b,day);
    b.pendingThrough = b.trigger.day;
  }
  const live = new Map(b.orders.map(o=>[o.symbol,o]));
  b.orders = [];
  for (const o of plan.changes) {
    if (plan.flatten.includes(o.symbol)) continue;
    if (o.day<day) {
      const prior = live.get(o.symbol);
      if (prior) b.orders.push({...prior,grossPct:o.grossPct});
    } else {
      const qty = (b.positions[o.symbol]?.qty || 0)-o.keepQty;
      if (qty>0) b.orders.push({...o,qty});
    }
  }
  for (const symbol of plan.flatten) {
    const qty = b.positions[symbol]?.qty;
    if (qty) b.orders.push({symbol,day,qty,weightPct:0,kind:'STRATEGY',side:'sell'});
  }
  reserve(b);
}

function passiveOrders(b,day,targets) {
  if (b.orders.length || b.fills.length || !targets) return;
  const total = sum(Object.values(targets));
  for (const symbol of Object.keys(targets).sort()) {
    const weightPct = targets[symbol];
    if (weightPct>0) b.orders.push({symbol,day,side:'buy',kind:'PASSIVE',weightPct,qty:null,
      budget:b.cash*weightPct/Math.max(100,total)});
  }
}

function strategyOrders(b,{day,targets,regime,eligible}) {
  const p = b.policy, dd = b.netNav===null ? null : 100*(b.peak-b.netNav)/b.peak;
  const cut = regime==='down' || (dd!==null && dd+EPS>=p.lossPct/2);
  const grossPct = regime==='highRisk' ? 0 : p.grossPct*(cut ? .5 : 1);
  const allowed = new Set(eligible || []);
  const recent = b.date && Date.parse(day)-Date.parse(b.date)<=4*86400000;
  const canAdd = recent && b.netNav!==null && ['up','down','range'].includes(regime);
  const old = new Map(b.orders.map(o=>[o.symbol,o]));
  const proposed = new Map();
  const names = [...new Set([...symbols(b),...old.keys(),...Object.keys(targets || {})])].sort();
  for (const s of names) {
    const held = b.positions[s], prior = old.get(s);
    const current = held && b.nav ? 100*held.marketValue/b.nav : 0;
    // No new instructions means retain eligible outstanding orders and shares,
    // subject to the current risk envelope, not a fresh mandatory rebalance.
    const want = targets===null ? (prior?.weightPct ?? current) : (targets[s] ?? 0);
    let weight = Math.min(want,p.singlePct);
    if (weight>current && (!canAdd || !allowed.has(s) || !b.marks[s])) {
      b.rejections.push({day,symbol:s,reason:canAdd ? 'INELIGIBLE_OR_UNPRICED' : 'RISK_LOCKED'});
      weight = current;
    }
    // Never infer zero holdings or a sell quantity from a missing valuation.
    if (held && b.nav===null && grossPct>0 && (targets===null || want>0)) {
      if (prior?.side==='sell') proposed.set(s,prior);
      continue;
    }
    proposed.set(s,weight);
  }
  const gross = sum([...proposed.values()].filter(Number.isFinite));
  const scale = gross>grossPct ? grossPct/gross : 1;
  const orders = [];
  for (const [symbol,proposal] of proposed) {
    if (typeof proposal==='object') { orders.push(proposal); continue; }
    const weightPct = proposal*scale, close = b.marks[symbol]?.close;
    const held = b.positions[symbol]?.qty || 0;
    const desired = weightPct>0 ? b.nav*weightPct/100/close : 0;
    const qty = desired===0 ? held : units(Math.abs(desired-held));
    if (!(qty>0)) continue;
    const side = desired>held ? 'buy' : 'sell';
    const prior = old.get(symbol);
    if (prior?.side===side && Math.abs(prior.weightPct-weightPct)<EPS) {
      orders.push({...prior,grossPct});
      continue;
    }
    const order = {day,symbol,side,qty,kind:'STRATEGY',weightPct,grossPct};
    if (side==='buy') order.budget = qty*close*(1+p.feeBps/10000)*(1+p.slippageBps/10000);
    orders.push(order);
  }
  b.orders = orders;
}

// Replay the frozen list, not an independent decision from a different NAV.
// A filled/cancelled shadow order cannot be resurrected by a reaffirmation.
function mirror(b,day) {
  const s = b.stress;
  const live = new Map(s.orders.map(o=>[o.symbol,o]));
  s.orders = [];
  for (const order of b.orders) {
    const prior = live.get(order.symbol);
    if (order.day===day) s.orders.push({...order});
    else if (prior?.day===order.day) s.orders.push({...prior,grossPct:order.grossPct ?? 100});
  }
  reserve(b);
  reserve(s);
}

function decide(book,{day,targets=null,regime='insufficient',exitReason=null,costHKD=0,receiptId,eligible}) {
  if (book.state!=='RUNNING') return book;
  if (!validDay(day) || (book.date && day<=book.date) || (book.lastDecision && day<book.lastDecision)) {
    throw new RangeError('INVALID_DECISION_DAY');
  }
  if (book.lastDecision===day && !exitReason) return book;
  if (!exitReason && targets!==null && (typeof targets!=='object' || Array.isArray(targets) ||
      Object.entries(targets).some(([s,w])=>!validSymbol(s) || !Number.isFinite(w) || w<0 || w>100))) {
    throw new RangeError('INVALID_TARGETS');
  }
  const receipt = receiptId ?? day;
  for (const b of [book,book.stress]) {
    if (b.lastDecision!==day && !b.receipts.includes(receipt) && costHKD!==0) {
      b.receipts.push(receipt);
      if (positive(costHKD)) b.knownModelFees += costHKD;
      b.modelFees = b.modelFees!==null && positive(costHKD) ? b.knownModelFees : null;
      net(b);
    }
    b.lastDecision = day;
  }
  const {capital,lossPct,targetPct} = book.policy;
  if (!passive(book) && !exitReason && book.nav!==null) {
    // Unpriced invoices can only make the net loss worse. They cannot prove a gain.
    if (book.nav-book.knownModelFees<=capital*(1-lossPct/100)+EPS) exitReason = 'LOSS';
    else if (targetPct!==null && book.netNav!==null && book.netNav+EPS>=capital*(1+targetPct/100)) exitReason = 'TARGET';
  }
  if (exitReason) {
    for (const b of [book,book.stress]) lock(b,day,exitReason);
  } else if (passive(book)) {
    passiveOrders(book,day,targets);
    mirror(book,day);
  } else {
    const prior = book.orders, priorStress = book.stress.orders;
    strategyOrders(book,{day,targets,regime,eligible});
    mirror(book,day);
    deferChanges(book,prior,day,targets,regime);
    deferChanges(book.stress,priorStress,day,targets,regime);
  }
  return book;
}

module.exports = {newBook,markDay,decide};
