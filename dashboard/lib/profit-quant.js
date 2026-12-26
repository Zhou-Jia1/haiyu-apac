'use strict';

// D close is decided on D+1 evening. The first executable open is D+2,
// and the open five sessions after that is D+7. Never index by calendar days.
const ENTRY = 2, EXIT = ENTRY + 5, WINDOW = 120, LOOKBACK = 20, COMPETE = 60;
const STRATEGIES = ['trend', 'reversal', 'lowVol'];
const EXTERNAL = ['fundamentals', 'news', 'filing', 'flow'];
const FEATURES = ['return5Pct', 'return20Pct', 'volatilityPct', 'drawdownPct',
  'volumeLogRatio', 'sectorMomentumPct', ...EXTERNAL];
const positive = n => Number.isFinite(n) && n > 0;
const average = values => values.reduce((a, b) => a + b, 0) / values.length;
const byCode = (a, b) => a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0;
const forStrategies = fn => Object.fromEntries(STRATEGIES.map(name => [name, fn(name)]));
const atClose = day => Date.parse(day + 'T16:00:00+08:00');
const liquid = b => positive(b?.open) && positive(b.volume);

function indexBars(rows) {
  const index = new Map();
  for (const b of rows) {
    const valid = [b.open,b.low,b.high,b.close].every(positive) && b.high >= Math.max(b.open,b.close)
      && b.low <= Math.min(b.open,b.close);
    // The adapter normally rejects duplicate versions; never choose one by accident.
    index.set(b.date, valid && !index.has(b.date) ? b : null);
  }
  return index;
}

function eventReader(events, symbols) {
  const evidence = new Map(symbols.map(s => [s, {}]));
  const timeline = events.filter(e => e && evidence.has(e.symbol) &&
    typeof e.source === 'string' && e.source.trim() &&
    [e.receivedAt,e.publishedAt].every(t => Number.isSafeInteger(t) && t > 0) &&
    (e.kind === 'sector' ? typeof e.value === 'string' && e.value.trim() && e.value.length <= 80 :
      EXTERNAL.includes(e.kind) && Number.isFinite(e.value) && Math.abs(e.value) <= 1)
  ).sort((a, b) => Math.max(a.receivedAt,a.publishedAt) - Math.max(b.receivedAt,b.publishedAt));
  let cursor = 0;
  return cutoff => {
    while (cursor < timeline.length) {
      const e = timeline[cursor];
      if (e.receivedAt > cutoff || e.publishedAt > cutoff) break;
      const record = evidence.get(e.symbol), prior = record[e.kind];
      // A delayed older release cannot supersede a more recent publication.
      if (!prior || e.publishedAt > prior.publishedAt ||
          e.publishedAt === prior.publishedAt && e.receivedAt >= prior.receivedAt) {
        record[e.kind] = {value:e.value, source:e.source, publishedAt:e.publishedAt, receivedAt:e.receivedAt};
      }
      cursor++;
    }
    return evidence;
  };
}

function technical(history, i) {
  if (i < LOOKBACK || !liquid(history[i])) return null;
  const window = history.slice(i-LOOKBACK, i+1);
  if (!window.every(Boolean)) return null;
  let peak = window[0].close, drawdownPct = 0;
  const moves = [];
  for (let j = 1; j < window.length; j++) {
    const close = window[j].close;
    peak = Math.max(peak, close);
    drawdownPct = Math.min(drawdownPct, 100 * (close / peak - 1));
    moves.push(100 * (close / window[j-1].close - 1));
  }
  const mean = average(moves);
  const volatilityPct = Math.sqrt(moves.reduce((ss, x) => ss + (x-mean)**2, 0) / (LOOKBACK-1));
  const volumes = window.slice(0,-1).map(b => b.volume);
  return {
    return5Pct:100 * (history[i].close / history[i-5].close - 1),
    return20Pct:100 * (history[i].close / window[0].close - 1),
    volatilityPct:volatilityPct < 1e-10 ? 0 : volatilityPct,
    drawdownPct,
    volumeLogRatio:volumes.every(positive) ? Math.log(history[i].volume / average(volumes)) : null
  };
}

function crossSection(symbols, history, i, evidence, medians) {
  const candidates = [], sectors = new Map();
  const covered = {price:0, volume:0, sector:0, fundamentals:0, news:0, filing:0, flow:0};
  for (const symbol of symbols) {
    const bar = history[symbol][i], record = evidence.get(symbol);
    if (bar) covered.price++;
    if (positive(bar?.volume)) covered.volume++;
    for (const key of ['sector',...EXTERNAL]) if (record[key]) covered[key]++;
    const stats = technical(history[symbol], i);
    if (!stats) continue;
    const factors = {sector:record.sector?.value ?? null, sectorMomentumPct:null};
    for (const key of EXTERNAL) factors[key] = record[key]?.value ?? null;
    if (factors.sector) {
      if (!sectors.has(factors.sector)) sectors.set(factors.sector, []);
      sectors.get(factors.sector).push(stats.return20Pct);
    }
    candidates.push({symbol,...stats,factors,evidence:{...record}});
  }
  const n = candidates.length, coverage = n / (symbols.length || 1);
  const factorCoverage = Object.fromEntries(Object.entries(covered).map(([k,v]) => [k, v / (symbols.length || 1)]));
  const breadth = n ? candidates.filter(c => c.return20Pct > 0).length / n : null;
  const baseline = n ? average(candidates.map(c => c.return20Pct)) : null;
  const vols = candidates.map(c => c.volatilityPct).sort((a,b) => a-b);
  const median = coverage < 0.8 ? null : (vols[(n-1)>>1] + vols[n>>1]) / 2;
  const prior = medians.slice(-COMPETE);
  const threshold = prior.length === COMPETE && prior.every(Number.isFinite)
    ? prior.sort((a,b) => a-b)[Math.ceil(0.9*COMPETE)-1] : null;
  medians.push(median);
  const regime = median === null || threshold === null ? 'insufficient' :
    median > threshold ? 'highRisk' : breadth >= 0.6 ? 'up' : breadth <= 0.4 ? 'down' : 'range';
  for (const c of candidates) {
    const peers = sectors.get(c.factors.sector);
    if (peers?.length >= 3) c.factors.sectorMomentumPct = average(peers) - baseline;
  }
  return {candidates, coverage, factorCoverage, breadth, medianVolatilityPct:median, riskThresholdPct:threshold, regime};
}

const vector = c => FEATURES.map(name => c[name] ?? c.factors[name] ?? null);
const sigmoid = z => 1 / (1 + Math.exp(-Math.max(-35, Math.min(35, z))));
function dot(a, b) {
  let v = 0;
  for (let i = 0; i < a.length; i++) v += a[i] * b[i];
  return v;
}

// Solve the regularized symmetric positive definite normal equations.
// The intercept is unpenalized. In the logistic step solve for a Newton delta.
function solve(rows, X, beta) {
  const p = X[0].length, penalty = rows.length * 0.01;
  const a = Array.from({length:p}, () => new Float64Array(p)), rhs = new Float64Array(p);
  for (let i = 0; i < rows.length; i++) {
    const x = X[i], prob = beta ? sigmoid(dot(x, beta)) : 0;
    const w = beta ? prob * (1-prob) : 1, y = beta ? rows[i].won - prob : rows[i].gross;
    for (let j = 0; j < p; j++) {
      rhs[j] += x[j] * y;
      const wx = w * x[j], aj = a[j];
      for (let k = 0; k <= j; k++) aj[k] += wx * x[k];
    }
  }
  // Cholesky factorization and forward substitution.
  for (let j = 0; j < p; j++) {
    if (j) {
      a[j][j] += penalty;
      if (beta) rhs[j] -= penalty * beta[j];
    }
    for (let k = 0; k <= j; k++) {
      let v = a[j][k];
      for (let l = 0; l < k; l++) v -= a[j][l] * a[k][l];
      a[j][k] = j === k ? Math.sqrt(v) : v / a[k][k];
    }
    for (let k = 0; k < j; k++) rhs[j] -= a[j][k] * rhs[k];
    rhs[j] /= a[j][j];
  }
  for (let j = p-1; j >= 0; j--) {
    for (let k = j+1; k < p; k++) rhs[j] -= a[k][j] * rhs[k];
    rhs[j] /= a[j][j];
  }
  return rhs;
}

function fit(rows, positives) {
  // Estimate scaling solely from known labels; disabled/missing factors make
  // zero centered contribution. Do not learn a surrogate source from volume.
  const columns = [];
  for (let j = 0; j < FEATURES.length; j++) {
    const values = rows.map(r => r.x[j]).filter(Number.isFinite);
    if (values.length < 2) continue;
    const mean = average(values), sd = Math.sqrt(average(values.map(v => (v-mean)**2)));
    if (sd > 1e-9) columns.push({j, mean, sd});
  }
  const scale = x => [1, ...columns.map(({j,mean,sd}) => x[j] === null ? 0 : (x[j]-mean)/sd)];
  const X = rows.map(r => scale(r.x)), ridge = solve(rows, X);
  const beta = new Float64Array(ridge.length);
  beta[0] = Math.log(positives / (rows.length-positives));
  for (let iter = 0; iter < 10; iter++) {
    const delta = solve(rows, X, beta);
    // A rare class can otherwise send the intercept to saturation in one step.
    const damping = Math.max(1, ...delta.map(v => Math.abs(v)/2));
    for (let j = 0; j < beta.length; j++) beta[j] += delta[j]/damping;
    if (dot(delta,delta) < 1e-12) break;
  }
  return c => {
    const x = scale(vector(c)), contributions = {intercept:ridge[0]};
    columns.forEach(({j},k) => { contributions[FEATURES[j]] = x[k+1] * ridge[k+1]; });
    return {expectedPct:dot(x,ridge), logit:dot(x,beta), contributions};
  };
}

function diagnostics(rows) {
  const tested = rows.filter(r => r.forecast.probability !== null);
  const evaluated = tested.length;
  if (!evaluated) return {evaluated, maePct:null, brier:null, ece:null, calibrationOffset:0};
  const bins = new Float64Array(10);
  let abs = 0, square = 0, positives = 0;
  for (const {forecast, gross, won} of tested) {
    const error = forecast.probability - won;
    abs += Math.abs(forecast.expectedPct - gross);
    square += error**2;
    bins[Math.min(9, Math.floor(forecast.probability*10))] += error;
    positives += won;
  }
  // Intercept-only recalibration on *past out-of-sample* logits. Retain raw
  // probabilities until there are enough known forecasts in both classes.
  let offset = 0;
  if (evaluated >= 300 && positives > 0 && positives < evaluated) {
    for (let iter = 0; iter < 6; iter++) {
      let g = -10*offset, h = 10;
      for (const r of tested) {
        const p = sigmoid(r.forecast.logit + offset);
        g += r.won - p;
        h += p*(1-p);
      }
      offset += g/h;
      if (Math.abs(g/h) < 1e-7) break;
    }
  }
  return {evaluated, maePct:abs/evaluated, brier:square/evaluated,
    ece:bins.reduce((v,e) => v + Math.abs(e), 0)/evaluated, calibrationOffset:offset};
}

function train(i, days, history, past, section, window, ratio) {
  const signal = past[i-EXIT];
  if (signal?.coverage >= 0.8 && positive(ratio)) {
    for (const forecast of signal.candidates) {
      const bars = history[forecast.symbol], entry = bars[i-EXIT+ENTRY], exit = bars[i];
      if (!liquid(entry) || !liquid(exit)) continue;
      const growth = exit.open/entry.open;
      window.push({i, forecast, x:vector(forecast), gross:100*(growth-1), won:Number(growth*ratio > 1)});
    }
  }
  while (window.length && window[0].i <= i-WINDOW) window.shift();
  const samples = window.length, dates = new Set(window.map(r => r.i)).size;
  const positives = window.reduce((n,r) => n+r.won, 0);
  const ready = dates >= 60 && samples >= 300 && positives > 0 && positives < samples;
  const model = ready ? fit(window, positives) : null, stats = diagnostics(window);
  for (const c of section.candidates) {
    const prediction = model?.(c);
    if (!prediction || !Number.isFinite(prediction.expectedPct) || !Number.isFinite(prediction.logit)) {
      Object.assign(c, {expectedPct:null, expectedNetPct:null, probability:null, contributions:null});
    } else {
      Object.assign(c, prediction, {
        expectedNetPct:100*((1+prediction.expectedPct/100)*ratio-1),
        probability:sigmoid(prediction.logit+stats.calibrationOffset)
      });
    }
  }
  const last = window.at(-1)?.i;
  return {samples, dates, positives, ready, lastSignalDate:days[last-EXIT] ?? null,
    lastExitDate:days[last] ?? null, ...stats};
}

function newShadow(capital) {
  return {cash:capital, shares:new Map(), navs:[], fees:0, slippage:0};
}

function valueAt(book, bars, field) {
  let nav = book.cash;
  for (const [symbol, shares] of book.shares) {
    if (!bars[symbol]) return null;
    nav += shares * bars[symbol][field];
  }
  return nav;
}

function execute(book, bars, order, {fee, slip, turnoverPct}) {
  const nav = valueAt(book, bars, 'open');
  if (!order || !positive(nav)) return;
  let remaining = nav * turnoverPct/100;
  const changes = [];
  for (const symbol of new Set([...book.shares.keys(), ...Object.keys(order)])) {
    const b = bars[symbol];
    if (!liquid(b)) continue;
    const held = book.shares.get(symbol) ?? 0;
    const change = nav * (order[symbol] ?? 0) / (100*b.open) - held;
    changes.push({symbol, held, change, b});
  }
  // Sell first. Do not finance new purchases with an unfilled sale.
  // A negative balance matters: sales must first repair the existing excess.
  let room = nav * Object.values(order).reduce((n,v) => n+v,0)/100 - (nav-book.cash);
  changes.sort((a,b) => Math.sign(a.change)-Math.sign(b.change) || byCode(a,b));
  for (const {symbol, held, change, b} of changes) {
    const side = Math.sign(change), price = b.open*(1+side*slip);
    const shares = Math.min(Math.abs(change), b.volume, remaining/b.open,
      side > 0 ? Math.min(room/b.open, book.cash/(price*(1+fee))) : held);
    if (!(shares > 1e-10)) continue;
    const amount = shares*price;
    book.cash -= amount*(side+fee);
    book.fees += amount*fee;
    book.slippage += shares * b.open * slip;
    remaining -= shares*b.open;
    room -= side * shares*b.open;
    const left = held + side*shares;
    if (left > 1e-10) book.shares.set(symbol, left);
    else book.shares.delete(symbol);
  }
}

function competition(book) {
  // Sixty returns require 61 closing marks, ending strictly before this frame.
  const values = book.navs.slice(-COMPETE-1);
  if (values.length <= COMPETE || !values.every(positive)) {
    return {returnPct:null, drawdownPct:null, score:null};
  }
  let peak = values[0], drawdownPct = 0;
  for (const v of values) {
    peak = Math.max(peak,v);
    drawdownPct = Math.max(drawdownPct, 100*(1-v/peak));
  }
  const returnPct = 100*(values.at(-1)/values[0]-1);
  return {returnPct, drawdownPct, score:returnPct-drawdownPct};
}

function compete(scores) {
  if (!STRATEGIES.every(name => Number.isFinite(scores[name].score))) return forStrategies(() => 0);
  const total = STRATEGIES.reduce((v,name) => v + Math.max(scores[name].score,0), 0);
  return forStrategies(name => total ? Math.min(50, 100*Math.max(scores[name].score,0)/total) : 0);
}

function rank(section, weights, limits) {
  const {candidates, regime} = section;
  const budget = Math.min(limits.grossPct * (regime === 'down' ? 0.5 : 1), limits.turnoverPct);
  const ready = regime !== 'highRisk' && regime !== 'insufficient' && budget > 0 &&
    limits.singlePct > 0 && STRATEGIES.some(s => weights[s] > 0);
  for (const c of candidates) {
    c.signals = {trend:c.return20Pct + 0.5*c.return5Pct, reversal:-c.return5Pct, lowVol:-c.volatilityPct};
    c.eligible = ready && c.expectedNetPct > 0 && c.probability > 0.5;
    c.score = 0;
  }
  const ranked = forStrategies(name => {
    const list = [...candidates].sort((a,b) => b.signals[name]-a.signals[name] || byCode(a,b));
    let rank = 0;
    for (const [j,c] of list.entries()) {
      if (j && c.signals[name] !== list[j-1].signals[name]) rank = j;
      c.score += weights[name] * (1-rank/list.length);
    }
    return list;
  });
  candidates.sort((a,b) => b.score-a.score || byCode(a,b));
  const targets = {};
  const allowed = new Set(candidates.filter(c => c.eligible).slice(0,8));
  for (const name of STRATEGIES) {
    if (!weights[name]) continue;
    const picks = ranked[name].filter(c => allowed.has(c)).slice(0,3);
    for (const {symbol} of picks) {
      const amount = budget * weights[name]/(100*picks.length);
      targets[symbol] = Math.min(limits.singlePct, (targets[symbol] ?? 0) + amount);
    }
  }
  // Shadow rankings do not use the allocator or forecast veto. This permits
  // genuine forward-only warm-up before the first trained prediction.
  const orders = forStrategies(name => {
    const picks = ranked[name].slice(0,3);
    return Object.fromEntries(picks.map(c => [c.symbol, Math.min(limits.singlePct, budget/picks.length)]));
  });
  return {targets, orders};
}

function quantSeries({days, symbols, bars, policy, events = []}) {
  const names = [...new Set(symbols)].sort();
  const history = Object.fromEntries(names.map(symbol => {
    const index = indexBars(bars[symbol] ?? []);
    return [symbol, days.map(d => index.get(d) ?? null)];
  }));
  const fee = policy.feeBps/10000, slip = policy.slippageBps/10000;
  const validCosts = [policy.feeBps,policy.slippageBps].every(v => Number.isFinite(v) && v >= 0 && v < 10000);
  const ratio = validCosts ? (1-fee)*(1-slip)/((1+fee)*(1+slip)) : null;
  const limit = (n,max) => positive(n) && validCosts ? Math.min(max,n) : 0;
  const limits = {fee, slip, singlePct:limit(policy.singlePct,100), grossPct:limit(policy.grossPct,100),
    turnoverPct:limit(policy.turnoverPct,200)};
  const books = forStrategies(() => newShadow(positive(policy.capital) ? policy.capital : 100000));
  const read = eventReader(events, names);
  const frames = [], medians = [], window = [], pending = [];
  let weights = forStrategies(() => 0);
  for (const [i,date] of days.entries()) {
    const section = crossSection(names, history, i, read(atClose(date)), medians);
    const training = train(i, days, history, frames, section, window, ratio);
    const today = Object.fromEntries(names.map(s => [s,history[s][i]]));
    const shadows = forStrategies(name => {
      const book = books[name], score = competition(book);
      execute(book, today, pending[i]?.[name], limits);
      const nav = valueAt(book,today,'close');
      if (i >= LOOKBACK+ENTRY-1) book.navs.push(nav);
      return {...score, nav, fees:book.fees, slippage:book.slippage};
    });
    if (i % 5 === 0) weights = compete(shadows);
    const {targets, orders} = rank(section, weights, limits);
    const warmup = i < LOOKBACK+COMPETE;
    if (section.regime === 'highRisk' || section.coverage < 0.8 || !warmup && section.regime === 'insufficient') {
      pending[i+ENTRY] = forStrategies(() => ({}));
    } else if (i % 5 === 0) {
      pending[i+ENTRY] = orders;
    }
    frames.push({date, ...section, targets, weights:{...weights}, shadows, training, warmup});
  }
  return frames;
}

module.exports = {quantSeries};
