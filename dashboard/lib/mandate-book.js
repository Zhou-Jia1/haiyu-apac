'use strict';

// A pure JSON state machine. The caller verifies bar identity, source and actual
// confirmation, serializes transitions, and commits the decision time atomically.
// Simulated fractional units (8 decimals); no board lots, credit or FX.
const calendar = {cn: [8, '09:30'], hk: [8, '09:30'], jp: [9, '09:00'], kr: [9, '09:00']};
const floorQty = n => Math.floor(Math.max(0, n) * 1e8) / 1e8;
const pct = (n, base) => (n / base - 1) * 100;
const EPS = 1e-8;
const copy = x => structuredClone(x);
const pending = a => a.orders.filter(o => o.status === 'PENDING');
const symbols = c => [...c.symbols].sort();
const holdings = a => Object.entries(a.positions).filter(([, p]) => p.qty > 0);
const sum = xs => xs.reduce((s, x) => s + x, 0);
const fail = code => { throw Object.assign(new Error(code), {code}); };
function localDay(c, at) {
  if (!calendar[c.mode] || !Number.isSafeInteger(at) || at <= 0) fail('INVALID_CLOCK');
  return new Date(at + calendar[c.mode][0] * 3600000).toISOString().slice(0, 10);
}
function checkClock(b, c, {at, day}) {
  if (localDay(c, at) !== day || at < b.updatedAt) fail('INVALID_CLOCK');
}
function openAt(c, date) {
  const [offset, time] = calendar[c.mode];
  return Date.parse(date + 'T' + time + ':00+0' + offset + ':00');
}
function account(c) {
  return {cash:c.capital, reservedCash:0, availableCash:c.capital, cashPct:100,
    positions:{}, nav:c.capital, netReturnPct:0, lossFromCapitalPct:0, peakNav:c.capital,
    drawdownPct:0, maxDrawdownPct:0, complete:true, valuationDay:null, lastKnownValuationDay:null,
    orders:[], fills:[], valuations:[], fees:0, slippage:0, turnovers:{}, settlement:null};
}
function reserve(a) {
  a.reservedCash = Math.min(a.cash, sum(pending(a).filter(o => o.side === 'BUY').map(o => o.budget)));
  a.availableCash = a.cash - a.reservedCash;
}
function queue(a, data) {
  const order = {id:(data.kind === 'BENCHMARK' ? 'B' : 'O') + (a.orders.length + 1),
    status:'PENDING', reason:null, ...data};
  a.orders.push(order);
  return order;
}
function cancel(a, test, at, reason) {
  for (const o of pending(a).filter(test)) Object.assign(o, {status:'CANCELLED', reason, resolvedAt:at});
  reserve(a);
}
function createBook(c, at) {
  const day = localDay(c, at), list = symbols(c);
  if (!Number.isFinite(c.capital) || c.capital <= 0 || !list.length ||
      list.some(s => typeof s !== 'string' || Object.hasOwn(Object.prototype,s)) ||
      new Set(list).size !== list.length) fail('INVALID_CONFIG');
  const b = {...account(c), state:'RUNNING', createdAt:at, updatedAt:at, latestDay:null,
    cursor:null, latestBars:{}, lastScanDay:null, trigger:null, benchmark:account(c)};
  // Equal notional sleeves exist from activation, not from a cherry-picked first signal.
  for (const symbol of list) queue(b.benchmark, {kind:'BENCHMARK', side:'BUY', symbol,
    qty:null, budget:c.capital/list.length, decisionAt:at, decisionDay:day, weightPct:100/list.length});
  reserve(b.benchmark);
  return b;
}
const validDate = d => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) &&
  Number.isFinite(Date.parse(d)) && new Date(d).toISOString().slice(0,10) === d;
function groupedBars(b, c, bars, day, at) {
  const dates = new Map();
  // After an exit lock these independent sales cannot finance any new strategy.
  // If a suspended symbol reports its first eligible bar late, it may still be
  // credited as a late-confirmed sale without rewriting any earlier valuation.
  const exiting = new Map(pending(b).concat(pending(b.benchmark))
    .filter(o => o.kind === 'EXIT').map(o => [o.symbol,o.decisionDay]));
  for (const symbol of symbols(c)) for (const r of bars?.[symbol] || []) {
    if (!r || !validDate(r.date) || r.date > day || openAt(c,r.date) > at ||
        ![r.open,r.close,r.high,r.low].every(n => Number.isFinite(n) && n > 0) ||
        r.low > Math.min(r.open,r.close) || r.high < Math.max(r.open,r.close) ||
        !(r.volume === null || (Number.isFinite(r.volume) && r.volume >= 0))) continue;
    if (b.cursor && r.date < b.cursor &&
        !(exiting.has(symbol) && r.date > exiting.get(symbol))) continue;
    if (!dates.has(r.date)) dates.set(r.date, {});
    const snapshot = dates.get(r.date);
    if (!snapshot[symbol]) snapshot[symbol] = b.latestBars[symbol]?.date === r.date
      ? b.latestBars[symbol] : {date:r.date, open:r.open, close:r.close, traded:r.volume !== 0};
  }
  if (dates.has(b.cursor)) for (const [s,r] of Object.entries(b.latestBars))
    if (r.date === b.cursor) dates.get(b.cursor)[s] = r;
  return dates;
}
function mark(a, c, date, quotes) {
  const ps = holdings(a);
  a.complete = ps.every(([s]) => !!date && quotes[s]?.date === date && quotes[s].traded);
  let nav = a.cash;
  for (const [s,p] of ps) {
    const current = !!date && quotes[s]?.date === date && quotes[s].traded;
    p.close = current ? quotes[s].close : null;
    p.marketValue = current ? p.qty * p.close : null;
    if (current) nav += p.marketValue;
  }
  a.valuationDay = a.complete ? date : null;
  if (ps.length && a.complete && date) a.lastKnownValuationDay = date;
  a.nav = a.complete ? nav : null;
  a.netReturnPct = a.complete ? pct(nav,c.capital) : null;
  a.lossFromCapitalPct = a.complete ? Math.max(0,-a.netReturnPct) : null;
  if (a.complete) a.peakNav = Math.max(a.peakNav,nav);
  a.drawdownPct = a.complete ? Math.max(0,-pct(nav,a.peakNav)) : null;
  if (a.complete) a.maxDrawdownPct = Math.max(a.maxDrawdownPct,a.drawdownPct);
  a.cashPct = a.complete && nav > 0 ? a.cash/nav*100 : null;
  for (const [,p] of ps) p.weightPct = a.complete && nav > 0 ? p.marketValue/nav*100 : null;
  return a;
}
function recentDate(date, day) {
  if (!date) return false;
  const age = Date.parse(day) - Date.parse(date);
  return age >= 0 && age <= 4*86400000;
}
function currentValue(a, day) {
  // Cash needs no price feed. Holdings need a recent, jointly confirmed mark.
  return a.complete && (!holdings(a).length || recentDate(a.valuationDay,day));
}
function hideStaleMark(a, c, day) {
  if (a.complete && !currentValue(a,day)) mark(a,c,null,{});
}
function recordValuation(a, at, day, marketDay) {
  const v = {at,day,marketDay,valuationDay:a.valuationDay,complete:a.complete,
    cash:a.cash,nav:a.nav,netReturnPct:a.netReturnPct,drawdownPct:a.drawdownPct};
  const last = a.valuations.at(-1);
  if (!last || ['day','marketDay','valuationDay','complete','cash','nav'].some(k => last[k] !== v[k])) a.valuations.push(v);
}
function openValues(a, quotes) {
  let shares = 0, complete = true;
  for (const [s,p] of holdings(a)) {
    if (!quotes[s]?.traded) { complete = false; continue; }
    shares += p.qty * quotes[s].open;
  }
  return {nav:a.cash + shares, shares, complete};
}
function processOpen(a, c, quotes, date, at, canBuy, isBenchmark, eligible) {
  const due = pending(a).filter(o => (!eligible || eligible(o)) && quotes[o.symbol]?.traded && date > o.decisionDay &&
    openAt(c,date) > o.decisionAt && openAt(c,date) <= at)
    .sort((l,r) => Number(l.side === 'BUY') - Number(r.side === 'BUY') ||
      l.decisionAt - r.decisionAt || (l.symbol < r.symbol ? -1 : l.symbol > r.symbol ? 1 : 0));
  if (!due.length) return;
  const base = openValues(a,quotes);
  const daily = a.turnovers[date] ??= {baseNav:base.nav,used:0};
  const fees = c.feeBps/10000, slip = c.slippageBps/10000;
  // Freeze every sleeve's share of cash *after* all prior sells and before any buy.
  // Missing symbols keep their allocations; cheaper fills do not increase another order.
  let buyRatio = null, afterCostsFloor = null, otherAboveLimit = null;
  for (const o of due) {
    const buy = o.side === 'BUY', forced = o.kind === 'EXIT', open = quotes[o.symbol].open;
    const v = openValues(a,quotes), held = a.positions[o.symbol]?.qty || 0;
    const price = open*(1+(buy?slip:-slip));
    let limit = o.qty === null ? Infinity : o.qty, reason = null;
    function cap(n, why) {
      n = Math.max(0,n);
      if (n < limit) { limit = n; reason = why; }
    }
    if (buy) {
      if (buyRatio === null) {
        const total = sum(pending(a).filter(x => x.side === 'BUY').map(x => x.budget));
        buyRatio = total > 0 ? Math.min(1,a.cash/total) : 0;
        // A later sibling's fees must not push an earlier fill above its cap.
        // Bound total opening costs before allocating the first buy.
        afterCostsFloor = v.nav - sum(due.filter(x => x.side === 'BUY').map(x => {
          const raw = quotes[x.symbol].open, unitCost = raw*(1+slip)*(1+fees);
          return (unitCost-raw)*Math.min(x.qty ?? Infinity,x.budget*buyRatio/unitCost);
        }));
        otherAboveLimit = holdings(a).some(([s,p]) =>
          quotes[s] && p.qty*quotes[s].open > afterCostsFloor*c.singlePct/100+EPS);
      }
      cap(Math.min(a.cash,o.budget*buyRatio)/(price*(1+fees)),'CASH_BUDGET');
      if (!isBenchmark) {
        const single = Math.min(o.weightPct,c.singlePct)/100, gross = c.grossPct/100;
        cap((single*afterCostsFloor-held*open)/open,'OPEN_WEIGHT_LIMIT');
        cap((gross*afterCostsFloor-v.shares)/open,'OPEN_GROSS_LIMIT');
        if (otherAboveLimit) cap(0,'OPEN_WEIGHT_LIMIT');
        if (!v.complete || !base.complete) { limit = 0; reason = 'INCOMPLETE_OPEN_VALUATION'; }
        if (!canBuy) { limit = 0; reason = 'RISK_LOCKED'; }
      } else if (!canBuy) cap(0,'RISK_LOCKED');
    } else {
      cap(held,'POSITION_LIMIT');
    }
    if (!forced && !isBenchmark) cap((daily.baseNav*c.turnoverPct/100-daily.used)/open,'OPEN_TURNOVER_LIMIT');
    // Exact removal of a whole holding avoids leaving a sub-unit residual at exit.
    const qty = !buy && limit >= held ? held : floorQty(limit);
    if (!(qty > 0)) {
      Object.assign(o,{status:'REJECTED',reason:reason || 'BELOW_UNIT',resolvedAt:at,filledQty:0});
      continue;
    }
    const gross = qty*price, fee = gross*fees, slippage = qty*Math.abs(price-open);
    a.cash = Math.max(0,a.cash+(buy ? -gross-fee : gross-fee));
    const remaining = buy ? held+qty : held-qty;
    if (remaining > 0) a.positions[o.symbol] = {qty:remaining};
    else delete a.positions[o.symbol];
    const reduced = o.qty !== null && qty + 1e-9 < o.qty;
    Object.assign(o,{status:'FILLED',filledQty:qty,reason:reduced ? reason || 'BELOW_UNIT' : null,resolvedAt:at});
    a.fills.push({orderId:o.id,kind:o.kind,symbol:o.symbol,side:o.side,date,open,price,qty,
      requestedQty:o.qty,fee,slippage,gross,decisionAt:o.decisionAt,decisionDay:o.decisionDay,recordedAt:at,reason:o.reason});
    a.fees += fee; a.slippage += slippage; daily.used += qty*open;
  }
  reserve(a);
}
function exitOrders(a, at, day) {
  cancel(a, () => true, at, 'EXIT_LOCKED');
  for (const [symbol,p] of holdings(a).sort(([s],[t]) => s < t ? -1 : s > t ? 1 : 0)) {
    queue(a,{kind:'EXIT',symbol,side:'SELL',qty:p.qty,weightPct:0,decisionAt:at,decisionDay:day});
  }
}
function settleStrategy(b, c, at) {
  const ret = pct(b.cash,c.capital), fills = b.fills.filter(f => f.kind === 'EXIT');
  const exitFees = sum(fills.map(f => f.fee)), exitSlippage = sum(fills.map(f => f.slippage));
  const gap = b.trigger.nav === null ? null :
    sum(fills.map(f => (f.open-b.trigger.marks[f.symbol].close)*f.qty));
  b.settlement = {at,cash:b.cash,nav:b.cash,netReturnPct:ret,fees:b.fees,slippage:b.slippage,
    exitFees,exitSlippage,openGapPnl:gap,differenceAmount:b.trigger.nav === null ? null : b.cash-b.trigger.nav,
    differencePct:b.trigger.netReturnPct === null ? null : ret-b.trigger.netReturnPct,
    reason:gap === null ? 'TRIGGER_UNPRICED' : Math.abs(gap)>EPS ?
      (exitFees+exitSlippage>0?'OPEN_GAP_AND_EXECUTION_COSTS':'OPEN_GAP_ONLY') :
      (exitFees+exitSlippage>0?'EXECUTION_COSTS_ONLY':'NO_DIFFERENCE')};
}
function finish(b, c, at) {
  if (b.state !== 'EXIT_PENDING') return;
  if (!b.settlement && !holdings(b).length) settleStrategy(b,c,at);
  const ref = b.benchmark;
  if (!ref.settlement && !holdings(ref).length) {
    ref.settlement = {at,cash:ref.cash,nav:ref.cash,netReturnPct:pct(ref.cash,c.capital),
      fees:ref.fees,slippage:ref.slippage};
  }
  // A final strategy result is immutable, but the desk must keep scanning
  // while the same-cost buy-and-hold reference still has unsold positions.
  if (b.settlement && ref.settlement) b.state = 'SETTLED';
}
function lock(b,c,at,day,reasons,triggerKnown) {
  if (b.trigger) return;
  triggerKnown = triggerKnown && currentValue(b,day);
  b.state = 'EXIT_PENDING';
  b.trigger = {at,day,reasons,valuationDay:triggerKnown ? b.valuationDay : null,
    lastKnownValuationDay:b.lastKnownValuationDay,
    marks:Object.fromEntries(holdings(b).map(([s,p]) => [s,{qty:p.qty,close:triggerKnown ? p.close : null}])),
    nav:triggerKnown ? b.nav : null, netReturnPct:triggerKnown ? b.netReturnPct : null};
  exitOrders(b,at,day); exitOrders(b.benchmark,at,day);
  finish(b,c,at);
}
function protection(b,c,at,day,checkExpiry,known) {
  if (b.trigger) return;
  const reasons = [];
  if (known && currentValue(b,day) && b.netReturnPct !== null) {
    if (b.netReturnPct + EPS >= c.targetPct) reasons.push('TARGET');
    if (b.netReturnPct - EPS <= -c.lossPct) reasons.push('LOSS');
  }
  if ((checkExpiry || reasons.length) && day >= c.endDate) reasons.push('EXPIRY');
  if (reasons.length) lock(b,c,at,day,reasons,known);
}
function advanceBook(prev,c,{at,day,bars}) {
  checkClock(prev,c,{at,day});
  if (prev.state === 'SETTLED') return copy(prev);
  const b = copy(prev), groups = groupedBars(b,c,bars,day,at);
  const dates = [...groups.keys()].sort();
  const newest = dates.filter(date => !b.cursor || date >= b.cursor).at(-1) || null;
  for (const date of dates) {
    const quotes = groups.get(date), historical = b.cursor && date < b.cursor;
    const eligible = historical ? o => o.kind === 'EXIT'
      : date === b.cursor ? o => b.latestBars[o.symbol]?.date !== date : null;
    // Later evidence for an already seen date may execute a previously missing
    // symbol, never a previously processed open. Cross-watermark replay is
    // reserved for forced exits: cash cannot be reused for any earlier buys.
    if (date <= c.endDate || b.trigger) {
      processOpen(b,c,quotes,date,at,b.state === 'RUNNING',false,eligible);
      processOpen(b.benchmark,c,quotes,date,at,!b.trigger,true,eligible);
    }
    if (historical) continue;
    Object.assign(b.latestBars,quotes);
    b.cursor = date;
    // History before the account existed may price a present decision but is not
    // portfolio performance. Replay past eligible opens only for already-filed orders.
    mark(b,c,date,quotes); mark(b.benchmark,c,date,quotes);
    // Frozen old bars remain historical evidence. Re-fetching them today
    // does not grant fresh NAV, goal/loss evidence or entry authority.
    hideStaleMark(b,c,day); hideStaleMark(b.benchmark,c,day);
    if (date >= localDay(c,b.createdAt) || date === newest) {
      recordValuation(b,at,day,date); recordValuation(b.benchmark,at,day,date);
      protection(b,c,at,day,date === newest || day >= c.endDate && date >= c.endDate,b.complete);
    }
    finish(b,c,at);
  }
  if (!newest) {
    mark(b,c,null,{}); mark(b.benchmark,c,null,{});
    recordValuation(b,at,day,null); recordValuation(b.benchmark,at,day,null);
  }
  b.latestDay = newest; b.lastScanDay = day; b.updatedAt = at;
  protection(b,c,at,day,true,b.complete);
  finish(b,c,at);
  return b;
}
function stopBook(prev,c,{at,day,reason='MANUAL'}) {
  checkClock(prev,c,{at,day});
  const b = copy(prev);
  if (!b.trigger) {
    hideStaleMark(b,c,day); hideStaleMark(b.benchmark,c,day);
    const reasons = [reason];
    if (day >= c.endDate && reason !== 'EXPIRY') reasons.push('EXPIRY');
    lock(b,c,at,day,reasons,b.complete && (b.lastScanDay === day || !holdings(b).length));
    b.updatedAt = at;
  }
  return b;
}
function pauseBook(prev,c,{at,day}) {
  checkClock(prev,c,{at,day});
  const b = copy(prev);
  if (!b.trigger) {
    hideStaleMark(b,c,day); hideStaleMark(b.benchmark,c,day);
    b.state = 'PAUSED'; b.updatedAt = at;
    cancel(b, o => o.side === 'BUY',at,'PAUSED');
    protection(b,c,at,day,true,b.complete && (b.lastScanDay === day || !holdings(b).length));
  }
  return b;
}
function applyProposal(prev,c,{at,day,targets}) {
  checkClock(prev,c,{at,day});
  if (prev.state !== 'RUNNING' || prev.trigger || day >= c.endDate) fail('RISK_LOCKED');
  if (!Array.isArray(targets)) fail('INVALID_TARGETS');
  const list = symbols(c), specified = new Map();
  for (const t of targets) {
    if (!t || !list.includes(t.symbol)) fail('UNKNOWN_SYMBOL');
    if (specified.has(t.symbol)) fail('DUPLICATE_TARGET');
    if (!Number.isFinite(t.weightPct) || t.weightPct < 0 || t.weightPct > 100) fail('INVALID_WEIGHT');
    specified.set(t.symbol,t.weightPct);
  }
  const b = copy(prev);
  if (!specified.size) return b;
  // Every positive target needs a current, common valuation. Explicitly flattening
  // a known position can still be decided without inventing an execution price.
  if ((!currentValue(b,day) || !recentDate(b.latestDay,day) || b.lastScanDay !== day) &&
      [...specified.values()].some(w => w > 0)) fail('INCOMPLETE_VALUATION');
  const otherPending = pending(b).filter(o => !specified.has(o.symbol));
  const intended = new Map(otherPending.map(o => [o.symbol,o.weightPct]));
  const current = s => b.positions[s]?.weightPct || 0;
  const proposed = s => specified.get(s) ?? intended.get(s) ?? current(s);
  const gross = sum(list.map(proposed)), oldGross = sum(list.map(current));
  if (b.complete && gross > c.grossPct+EPS && gross > oldGross+EPS) fail('GROSS_LIMIT');
  const additions = [];
  let turnover = 0;
  for (const symbol of list) {
    const weight = proposed(symbol), weightNow = current(symbol);
    if (specified.has(symbol) && weight > c.singlePct+EPS && weight > weightNow+EPS) fail('SINGLE_LIMIT');
    if (b.complete) turnover += Math.abs(weight-weightNow);
    if (!specified.has(symbol)) continue;
    const q = b.latestBars[symbol], held = b.positions[symbol]?.qty || 0;
    if (weight > 0 && (!q?.traded || q.date !== b.latestDay)) fail('UNPRICED_TARGET');
    if (weight === 0 && !held) continue;
    const desired = weight === 0 ? 0 : b.nav*weight/100/q.close;
    if (weight > 0 && Math.abs(weight-weightNow) < EPS) continue;
    const qty = desired === 0 ? held : floorQty(Math.abs(desired-held));
    if (!qty) continue;
    const buy = desired > held;
    additions.push({symbol,kind:'STRATEGY',side:buy?'BUY':'SELL',qty,weightPct:weight,
      decisionAt:at,decisionDay:day,referenceClose:q?.close ?? null,
      ...(buy ? {budget:qty*q.close*(1+c.slippageBps/10000)*(1+c.feeBps/10000)} : {})});
  }
  if (b.complete && turnover > c.turnoverPct+EPS) fail('TURNOVER_LIMIT');
  cancel(b,o => specified.has(o.symbol),at,'SUPERSEDED');
  // Freeze each buy's maximum expenditure. Sale proceeds are contingent until
  // actually filled. On insufficient cash the deterministic pro-rata rule applies.
  for (const o of additions) queue(b,o);
  reserve(b); b.updatedAt = at;
  return b;
}
module.exports = {createBook,advanceBook,applyProposal,stopBook,pauseBook,cancelPending:cancel};
