'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {quantSeries} = require('../lib/profit-quant');

const policy = {capital:100000, singlePct:25, grossPct:80, turnoverPct:100, feeBps:10, slippageBps:5};
const closeAt = day => Date.parse(day + 'T16:00:00+08:00');
const sum = weights => Object.values(weights).reduce((a, b) => a + b, 0);
function market(count = 110, rate = s => (s < 8 ? 0.004 : -0.003) + s * 0.0001, size = 12) {
  const days = Array.from({length:count}, (_, i) => new Date(Date.UTC(2026, 0, 1+i)).toISOString().slice(0, 10));
  const symbols = Array.from({length:size}, (_, i) => String(i+1).padStart(5, '0'));
  const bars = Object.fromEntries(symbols.map((symbol, s) => {
    let last = 100;
    return [symbol, days.map((date, i) => {
      const open = last, close = last *= 1 + rate(s, i);
      return {date, open, high:Math.max(open, close), low:Math.min(open, close), close, volume:500000};
    })];
  }));
  return {days, symbols, bars, policy:{...policy}};
}

test('empty input has no decisions', () => {
  assert.deepEqual(quantSeries({days:[], symbols:[], bars:{}, policy:{feeBps:10, slippageBps:5}}), []);
});

test('walk forward: D+2 open to D+7 open, whole matured dates only; predictions evaluated out of sample', () => {
  const input = market(), frames = quantSeries(input);
  assert.deepEqual(frames.map(f => f.date), input.days);
  assert.equal(frames[26].training.samples, 0);
  assert.equal(frames[27].training.samples, 12);
  assert.equal(frames[85].training.dates, 59);
  assert.equal(frames[85].candidates[0].probability, null);
  assert.deepEqual(frames[85].targets, {});
  const ready = frames[86];
  assert.equal(ready.training.ready, true);
  assert.equal(ready.training.samples, 720);
  assert.equal(ready.training.lastSignalDate, input.days[79]);
  assert.equal(ready.training.lastExitDate, input.days[86]);
  assert.equal(frames[92].training.evaluated, 0);
  assert.equal(frames[92].training.maePct, null);
  assert.equal(frames[93].training.evaluated, 12);
  for (const key of ['maePct', 'brier', 'ece']) {
    assert.ok(Number.isFinite(frames[93].training[key]) && frames[93].training[key] >= 0);
  }
  const winner = ready.candidates.find(c => c.symbol === '00008');
  assert.ok(winner.expectedPct > 0 && winner.expectedNetPct < winner.expectedPct && winner.probability > 0.5);
  assert.ok(Math.abs(sum(winner.contributions) - winner.expectedPct) < 1e-8);
  assert.ok(sum(ready.targets) > 0);
  assert.ok(ready.candidates.every(c => !c.eligible || c.expectedNetPct > 0 && c.probability > 0.5));
});

test('insufficient samples or one net class: no fitted probabilities, even if most stocks rose', () => {
  const small = quantSeries(market(87, s => s ? 0.01 : -0.01, 4)).at(-1);
  assert.equal(small.training.dates, 60);
  assert.equal(small.training.samples, 240);
  const costly = market(100);
  costly.policy.feeBps = 300;
  for (const frame of [small, quantSeries(market(100, () => 0.01)).at(-1), quantSeries(costly).at(-1)]) {
    assert.equal(frame.training.ready, false);
    assert.ok(frame.candidates.every(c => c.probability === null && c.expectedPct === null && !c.eligible));
    assert.deepEqual(frame.targets, {});
  }
});

test('changing future prices, lengths and unreceived revisions never changes a past frame', () => {
  const input = market(130, (s, i) => 0.001 + Math.sin(i / 10 + s) / 100);
  const end = 103;
  const expected = quantSeries({...input, days:input.days.slice(0, end)});
  for (const rows of Object.values(input.bars)) {
    for (const b of rows.slice(end)) for (const field of ['open','high','low','close']) b[field] *= 2;
  }
  input.events = [{symbol:'00001', kind:'news', source:'demo', value:-1,
    publishedAt:closeAt(input.days[80]), receivedAt:closeAt(input.days[end])}];
  assert.deepEqual(quantSeries(input).slice(0, end), expected);
});

test('event coverage uses publication AND receipt, revisions and at least three usable sector members', () => {
  const input = market(26);
  const event = (symbol, kind, value, d) => ({symbol, kind, value, source:'fixture',
    publishedAt:closeAt(input.days[20]), receivedAt:closeAt(input.days[d])});
  input.events = [
    event('00001','news',0.5,21), event('00001','news',-0.5,23),
    event('00002','flow','buy',20), {...event('00001','filing',1,20),source:''},
    {...event('00001','fundamentals',1,20),publishedAt:closeAt(input.days[23])},
    event('00001','sector','Tech',20), event('00002','sector','Tech',20), event('00003','sector','Tech',22)
  ];
  const frames = quantSeries(input), first = i => frames[i].candidates.find(c => c.symbol === '00001');
  assert.equal(frames[20].factorCoverage.news, 0);
  assert.equal(frames[21].factorCoverage.news, 1/12);
  assert.equal(first(21).factors.news, 0.5);
  assert.equal(first(23).factors.news, -0.5);
  assert.equal(first(21).factors.sectorMomentumPct, null);
  assert.ok(first(22).factors.sectorMomentumPct > 0);
  assert.equal(frames[22].factorCoverage.sector, 3/12);
  assert.equal(frames[22].factorCoverage.fundamentals, 0);
  assert.equal(frames[22].factorCoverage.flow, 0);
  assert.equal(frames[22].factorCoverage.filing, 0);
});

test('coverage, halts, missing opens and volatility veto cannot be bypassed', () => {
  const input = market(102);
  input.bars['00001'][22].volume = 0;
  input.bars['00002'][27].volume = 0;
  for (const symbol of input.symbols.slice(0, 3)) input.bars[symbol][99].volume = 0;
  input.bars['00003'].splice(27, 1);
  const frames = quantSeries(input);
  assert.equal(frames[22].coverage, 11/12);
  assert.equal(frames[27].training.samples, 9);
  assert.equal(frames[99].coverage, 9/12);
  assert.equal(frames[99].regime, 'insufficient');
  assert.deepEqual(frames[99].targets, {});
  const spike = quantSeries(market(101, (s, i) => i === 100 ? 0.14 : s < 8 ? 0.003 : -0.002));
  assert.equal(spike[79].regime, 'insufficient');
  assert.equal(spike[99].regime, 'up');
  assert.equal(spike[100].regime, 'highRisk');
  assert.ok(spike[100].candidates.every(c => !c.eligible));
  assert.deepEqual(spike[100].targets, {});
});

test('shadow books incur friction only at executable opens and compete on 60 prior days, never today', () => {
  const input = market(120);
  const frames = quantSeries(input);
  assert.equal(frames[21].shadows.trend.fees, 0);
  assert.ok(frames[22].shadows.trend.fees > 0);
  assert.ok(frames[22].shadows.trend.nav > frames[22].shadows.reversal.nav);
  assert.ok(frames[90].weights.trend > frames[90].weights.reversal);
  const changed = structuredClone(input);
  for (const rows of Object.values(changed.bars)) rows[90].low = rows[90].close = rows[90].open * 0.5;
  assert.deepEqual(quantSeries(changed)[90].weights, frames[90].weights);
  for (const [i, frame] of frames.entries()) {
    if (i % 5) assert.deepEqual(frame.weights, frames[i-1].weights);
    assert.ok(Object.values(frame.weights).every(w => w >= 0 && w <= 50));
    assert.ok(sum(frame.weights) <= 100 + 1e-9);
    assert.ok(sum(frame.targets) <= policy.grossPct * sum(frame.weights)/100 + 1e-9);
    assert.ok(Object.keys(frame.targets).length <= 8);
    assert.ok(Object.values(frame.targets).every(w => w > 0 && w <= policy.singlePct));
  }
});

test('declines, net-negative shadows or zero turnover leave cash; stable ties break by code', () => {
  const bear = quantSeries(market(110, () => -0.005)).at(-1);
  assert.equal(bear.regime, 'down');
  assert.ok(Object.values(bear.shadows).every(s => s.score < 0));
  assert.equal(sum(bear.weights), 0);
  assert.deepEqual(bear.targets, {});
  const flat = market(100, () => 0);
  flat.symbols.reverse();
  const last = quantSeries(flat).at(-1);
  assert.deepEqual(last.candidates.map(c => c.symbol), [...flat.symbols].sort());
  assert.equal(sum(last.weights), 0);
  const idle = market(100);
  idle.policy.turnoverPct = 0;
  assert.deepEqual(quantSeries(idle).at(-1).targets, {});
});

test('rolling labels disappear by whole dates; a regime shift cannot keep a stale one-class model or old allocation', () => {
  const frames = quantSeries(market(231, (s,i) => i < 95 ? (s < 7 ? 0.005 : -0.003) : -0.004));
  assert.equal(frames[94].training.ready, true);
  assert.ok(sum(frames[94].weights) > 0);
  const last = frames.at(-1);
  assert.equal(last.training.dates, 120);
  assert.equal(last.training.samples, 120*12);
  assert.equal(last.training.positives, 0);
  assert.equal(last.training.ready, false);
  assert.ok(last.candidates.every(c => c.probability === null));
  assert.equal(sum(last.weights), 0);
  assert.deepEqual(last.targets, {});
});

test('down regime uses at most half gross, targets do not expand when return goals change', () => {
  const input = market(95, s => s < 4 ? 0.005 : -0.003);
  const frame = quantSeries(input).at(-1);
  assert.equal(frame.regime, 'down');
  assert.ok(sum(frame.targets) > 0);
  assert.ok(sum(frame.targets) <= policy.grossPct * 0.5 * sum(frame.weights)/100 + 1e-10);
  input.policy.targetPct = 500;
  assert.deepEqual(quantSeries(input).at(-1), frame);
  assert.equal(quantSeries(market(95, s => s < 6 ? 0.005 : -0.003)).at(-1).regime, 'range');
});

test('shadow NAV includes fee and slippage exactly once and never substitutes cash for a missing held quote', () => {
  const input = market(26, () => 0);
  input.bars['00001'].splice(23,1);
  const frames = quantSeries(input), shadow = frames[22].shadows.trend;
  assert.ok(Math.abs(shadow.fees - 75000*1.0005*0.001) < 1e-8);
  assert.ok(Math.abs(shadow.slippage - 75000*0.0005) < 1e-8);
  assert.ok(Math.abs(shadow.nav - (policy.capital-shadow.fees-shadow.slippage)) < 1e-8);
  assert.equal(frames[23].shadows.trend.nav, null);
  assert.equal(frames[24].shadows.trend.nav, shadow.nav);
});

test('only D+2 and D+7 opens determine label positivity, never D+1 or D+7 closes', () => {
  const input = market(28, () => 0);
  const rows = input.bars['00001'];
  rows[21].low = rows[21].open = 50;
  rows[27].high = rows[27].close = 150;
  assert.equal(quantSeries(input).at(-1).training.positives, 0);
  rows[22].low = rows[22].open = 99;
  assert.equal(quantSeries(input).at(-1).training.positives, 1);
  rows[27].low = rows[27].open = 99;
  assert.equal(quantSeries(input).at(-1).training.positives, 0);
});

test('known structured factors enter the fitted attribution; absent provenance and unknown costs cannot create it', () => {
  const input = market(124);
  const timestamp = closeAt(input.days[20]);
  input.events = input.symbols.map((symbol,i) => ({symbol, source:'fixture', kind:'flow',
    publishedAt:timestamp, receivedAt:timestamp, value:i < 8 ? 1 : -1}));
  input.events.push({...input.events[0], source:' ', value:-1, receivedAt:closeAt(input.days[119])});
  const frame = quantSeries(input).at(-1), c = frame.candidates.find(c => c.symbol === '00001');
  assert.equal(frame.factorCoverage.flow, 1);
  assert.equal(c.evidence.flow.source, 'fixture');
  assert.ok(c.contributions.flow > 0);
  assert.ok(Math.abs(sum(c.contributions)-c.expectedPct) < 1e-8);
  assert.ok(frame.training.evaluated >= 300);
  assert.ok(Number.isFinite(frame.training.calibrationOffset));
  input.policy.feeBps = null;
  const invalid = quantSeries(input).at(-1);
  assert.equal(invalid.training.ready, false);
  assert.deepEqual(invalid.targets, {});
});

test('turnover cap measures shares at unadjusted open, before friction', () => {
  const input = market(23, () => 0);
  input.policy.turnoverPct = 15;
  const s = quantSeries(input).at(-1).shadows.trend;
  assert.ok(Math.abs(s.slippage - policy.capital*0.15*policy.slippageBps/10000) < 1e-8);
});
