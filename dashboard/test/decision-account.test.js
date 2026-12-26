'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { snapshot } = require('../public/js/decision/account');
const engine = require('../lib/auto-engine-book');

const first = '2026-12-09', second = '2026-12-10', third = '2026-12-11';
const time = Date.parse('2026-12-14T10:30:00Z');
function mark(day, nav, at = time) {
  return { day: '2026-12-14', marketDay: day, valuationDay: nav === null ? null : day,
    at, complete: nav !== null, nav };
}
function account(book, config = {}) {
  return {
    cash: 1700, policy: { capital: 60000 },
    goal: { id: 'current', createdDay: first,
      config: { mode: 'hk', capital: 100000, targetPct: 8, lossPct: 5, ...config }, book },
    rounds: []
  };
}

test('no goal: no inferred balance or history, also usable without CommonJS', () => {
  const empty = { capital: null, nav: null, profit: null, returnPct: null, target: null,
    remaining: null, progress: null, day: null, delta: null, previousDay: null,
    points: [], rounds: [], settled: false };
  assert.deepEqual(snapshot(), empty);
  assert.deepEqual(snapshot({ goal: null, cash: 100000, rounds: [{ day: first }] }), empty);
  const window = {};
  vm.runInNewContext(fs.readFileSync(require.resolve('../public/js/decision/account'), 'utf8'), { window });
  assert.equal(window.DecisionAccount.snapshot(account(mark(third, 104280))).profit, 4280);
});

test('a single verified mark uses the current goal capital and returns amounts and percentage points', () => {
  const v = mark(third, 104280);
  assert.deepEqual(snapshot(account({ ...v, netReturnPct: 88, valuations: [v] })), {
    capital: 100000, nav: 104280, profit: 4280, returnPct: 4.28, target: 8000,
    remaining: 3720, progress: 53.5, day: third, delta: null, previousDay: null,
    points: [{ day: third, nav: 104280 }], rounds: [], settled: false
  });
});

test('loss, zero NAV and overshoot keep their signs and are not clamped', () => {
  const loss = snapshot(account(mark(first, 98000)));
  assert.deepEqual([loss.profit, loss.returnPct, loss.remaining, loss.progress], [-2000, -2, 10000, -25]);
  assert.equal(snapshot(account(mark(first, 0))).returnPct, -100);
  const over = snapshot(account(mark(first, 110000)));
  assert.deepEqual([over.remaining, over.progress], [-2000, 125]);
  assert.equal(snapshot(account(mark(first, 100000), { targetPct: 0 })).progress, null);
});

test('a prior mark, initial cash or a malformed value never supplies an unverified current NAV', () => {
  for (const fields of [
    { complete: true, nav: 100000, valuationDay: null },
    { complete: true, nav: 100000, valuationDay: '2026-02-30' },
    { complete: false, nav: 104500, valuationDay: second },
    { complete: true, nav: '104500', valuationDay: second },
    { complete: true, nav: Infinity, valuationDay: second }
  ]) {
    const s = snapshot(account({ ...fields, lastKnownValuationDay: first, valuations: [mark(first, 101000)] }));
    assert.deepEqual([s.day, s.nav, s.profit, s.returnPct, s.remaining, s.progress, s.delta, s.previousDay],
      Array(8).fill(null));
    assert.equal(s.target, 8000);
  }
});

test('the pre-activation Friday close may price a Monday decision but is not this goal’s performance', () => {
  const a = account(null, { endDate: '2027-01-14', symbols: [] });
  const goal = a.goal;
  goal.createdDay = '2026-12-14';
  goal.book = engine.initial(goal.config, time - 1000);
  const bar = { date: third, open: 10, high: 11, low: 9, close: 10, volume: 1000 };
  goal.book = engine.advance(goal, { A: { bars: [bar] } }, time, goal.createdDay,
    (_mode, day) => day === third, new Set(['A']));
  assert.deepEqual([goal.book.complete, goal.book.valuationDay, goal.book.nav], [true, third, 100000]);
  const s = snapshot(a);
  assert.deepEqual([s.capital, s.target, s.points], [100000, 8000, []]);
  assert.deepEqual([s.day, s.nav, s.profit, s.returnPct, s.remaining, s.progress, s.delta, s.previousDay],
    Array(8).fill(null));
});

test('a more recent price or a same-day correction contradicts an old summary; settlement still wins', () => {
  const summary = mark(first, 101000, time - 1);
  for (const newer of [mark(second, 102000), mark(first, 103000)]) {
    const book = { ...summary, valuations: [newer, summary] };
    const s = snapshot(account(book));
    assert.deepEqual([s.nav, s.profit, s.day, s.delta], [null, null, null, null]);
    assert.equal(s.points.at(-1).nav, newer.nav);
    const final = snapshot(account({ ...book, settlement: { nav: 104000, at: time } }));
    assert.deepEqual([final.settled, final.nav, final.profit], [true, 104000, 4000]);
  }
  const summaryOnly = snapshot(account({ ...summary, valuations: [] }));
  assert.deepEqual([summaryOnly.nav, summaryOnly.day, summaryOnly.points], [101000, first, []]);
});

test('trading day, not scan day: deduplicate by latest valid timestamp, preserve gaps and compare usable marks', () => {
  const valuations = [
    mark(third, 104280), mark(first, 101000, time - 1), mark(second, null),
    mark(first, 90000, time - 2), mark(first, 80000, null), mark(second, 103000, time - 3)
  ];
  const a = account({ ...mark(third, 104280), valuations });
  const original = structuredClone(a);
  const s = snapshot(a);
  assert.deepEqual(s.points, [
    { day: first, nav: 101000 }, { day: second, nav: null }, { day: third, nav: 104280 }
  ]);
  assert.equal(s.delta, 3280);
  assert.equal(s.previousDay, first);
  assert.deepEqual(a, original);
});

test('a missing latest quote does not roll back to the last valid amount', () => {
  const valuations = [mark(first, 104000), mark(second, null)];
  const s = snapshot(account({ ...mark(second, null), valuations }));
  assert.deepEqual(s.points, [{ day: first, nav: 104000 }, { day: second, nav: null }]);
  assert.deepEqual([s.nav, s.day, s.delta, s.previousDay], [null, null, null, null]);
});

test('a later missing mark invalidates a stale summary, including a same-day correction', () => {
  const prior = mark(first, 101000, time - 1);
  for (const gap of [mark(first, null), mark(second, null), mark(null, null)]) {
    const s = snapshot(account({ ...prior, valuations: [gap, prior] }));
    assert.deepEqual([s.nav, s.profit, s.day, s.delta], [null, null, null, null]);
    assert.deepEqual(s.points.at(-1), { day: gap.marketDay ?? gap.day, nav: null });
  }
});

function replayFailedScan(recovered, { before = [], failed = '11', resumed = '14' } = {}) {
  const config = { mode: 'hk', capital: 100000, targetPct: 8, lossPct: 5, endDate: '2027-01-01',
    feeBps: 0, slippageBps: 0, grossPct: 100, singlePct: 100, turnoverPct: 100, symbols: ['A'] };
  const date = d => '2026-12-' + d, at = d => Date.parse(date(d) + 'T10:30Z');
  const goal = { id: 'q', createdDay: date('07'), createdAt: at('07'), config,
    book: engine.initial(config, at('07')) };
  const calendar = (_, day) => ![0, 6].includes(new Date(day).getUTCDay());
  function run(scan, days) {
    const bars = days.map(d => ({ date: date(d), open: 10, high: 10, low: 10, close: 10, volume: 100000 }));
    goal.book = engine.advance(goal, { A: { bars } }, at(scan), date(scan), calendar, new Set(['A']));
  }
  run('08', ['07']);
  goal.book = engine.applyTargets(goal.book, config, { at: at('08'), day: date('08'),
    targets: [{ symbol: 'A', weightPct: 10 }] }).book;
  run('10', ['08', '09']);
  for (const [scan, days] of before) run(scan, days);
  run(failed, []);
  assert.equal(goal.book.complete, false);
  assert.equal(goal.book.valuations.at(-1).marketDay, null);
  run(resumed, recovered);
  return snapshot({ goal });
}

test('an unpriced scan and a later trade sharing the scan date retain both the price and the break', () => {
  const s = replayFailedScan(['11']);
  assert.deepEqual([s.nav, s.day, s.previousDay], [100000, third, first]);
  assert.deepEqual(s.points.slice(-2), [
    { day: first, nav: 100000 }, { day: third, nav: 100000, breakBefore: true }
  ]);
});

test('a full backfill between the scan and the previous mark restores the continuous line', () => {
  assert.deepEqual(replayFailedScan(['10', '11']).points.slice(-3), [
    { day: first, nav: 100000 }, { day: second, nav: 100000 }, { day: third, nav: 100000 }
  ]);
});

test('replaying an already priced day does not count as filling the missing session', () => {
  const scans = { before: [['16', ['15']]], failed: '17', resumed: '18' };
  const prior = { day: '2026-12-15', nav: 100000 };
  const last = { day: '2026-12-17', nav: 100000 };
  const partial = replayFailedScan(['15', '17'], scans);
  assert.deepEqual(partial.points.slice(-2), [prior, { ...last, breakBefore: true }]);
  const full = replayFailedScan(['15', '16', '17'], scans);
  assert.deepEqual(full.points.slice(-3), [prior, { day: '2026-12-16', nav: 100000 }, last]);
});

test('settlements earlier than the goal date or creation instant cannot override its verified price', () => {
  const createdAt = Date.parse(first + 'T10:30Z');
  for (const start of [{ createdDay: first }, { createdDay: first, createdAt }]) {
    const at = start.createdAt ? createdAt - 1 : createdAt - 86400000;
    const a = account({ ...mark(third, 104000), settlement: { at, nav: 80000 } });
    Object.assign(a.goal, start);
    const s = snapshot(a);
    assert.deepEqual([s.settled, s.day, s.nav, s.profit], [false, third, 104000, 4000]);
  }
});

test('only this goal contributes marks and rounds; reverse chronological order is independent of input order', () => {
  const a = account({ ...mark(third, 105000), valuations: [
    mark('2026-12-08', 60000), mark(third, 105000), { ...mark(first, 70000), goalId: 'old' }
  ] });
  a.goals = [{ id: 'old', capital: 60000, finalReturnPct: 99 }];
  a.rounds = [{ goalId: 'current', day: first, at: time - 2 }, { goalId: 'old', day: third, at: time },
    { goalId: 'current', day: second, at: time - 1 }, { day: third, at: time }];
  const s = snapshot(a);
  assert.deepEqual(s.points, [{ day: third, nav: 105000 }]);
  assert.deepEqual(s.rounds, [a.rounds[2], a.rounds[0]]);
  assert.equal(s.previousDay, null);
});

test('a trigger is not settlement; final strategy NAV can be confirmed ahead of benchmark settlement', () => {
  const trigger = { at: time, nav: 109000, valuationDay: third, reasons: ['TARGET'] };
  const book = { state: 'EXIT_PENDING', trigger, complete: false, nav: null, valuations: [mark(third, 109000)] };
  const pending = snapshot(account(book));
  assert.deepEqual([pending.settled, pending.nav, pending.profit], [false, null, null]);
  const settlement = { at: Date.parse('2026-12-14T15:30:00Z'), nav: 106500 };
  const final = snapshot(account({ ...book, settlement }, { mode: 'jp' }));
  assert.deepEqual([final.settled, final.nav, final.profit, final.day, final.delta, final.previousDay],
    [true, 106500, 6500, '2026-12-15', -2500, third]);
  assert.deepEqual(final.points, [{ day: third, nav: 109000 }]);
  assert.equal(snapshot(account({ ...book, settlement })).day, '2026-12-14');
  for (const invalid of [{ nav: 106500 }, { at: time, nav: null }, { at: Infinity, nav: 106500 }]) {
    const s = snapshot(account({ ...book, settlement: invalid }));
    assert.deepEqual([s.settled, s.nav], [false, null]);
  }
});
