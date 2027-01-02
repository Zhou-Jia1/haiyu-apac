'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { archive } = require('../lib/fusion-archive');
const model = require('../public/js/fusion/model');
const { stats, isMain, validGroup, derive, transition, parseHash, toHash, search } = model;
const summary = archive.summary();
const windows = summary.periods[0].pools[1].windows;

function sample(value, extra = {}) {
  const base = { complete: true, state: 'SETTLED', returnPct: 0, drawdownPct: 0, gapCount: 0 };
  const X = { ...base, returnPct: value, pnl: value * 1000, stressReturnPct: null, ...extra };
  return { comparable: true, groups: { B: base, X, C: base, D: base } };
}

test('fusion: reconcile V6.3 metrics without rounding, and compare passive controls on identical dates', () => {
  const s = stats(windows);
  assert.equal(s.main.length, 16);
  assert.equal(s.common.length, 15);
  assert.equal(s.net.toFixed(2), '980.28');
  assert.equal(s.drawdown.toFixed(2), '2.58');
  assert.equal(s.hits, 0);
  assert.ok(s.canAssess && s.canAssessCommon);
  for (const [name, mean, drawdown, wins, delta] of [
    ['X', '1.046', '2.58', 10, '0.000'],
    ['C', '2.399', '6.29', 11, '-1.353'],
    ['D', '2.105', '7.81', 10, '-1.059'],
  ]) {
    const c = s.controls[name];
    assert.deepEqual([c.mean.toFixed(3), c.drawdown.toFixed(2), c.wins, c.delta.toFixed(3)],
      [mean, drawdown, wins, delta]);
  }
  const snapshot = require('../../examples/synthetic/cross.json');
  for (const [i, period] of summary.periods.entries()) {
    for (const [j, pool] of period.pools.entries()) {
      const actual = stats(pool.windows);
      const original = snapshot.periods[i].pools[j].summary.main;
      const x = original.candidate;
      assert.deepEqual(
        [actual.main.length, actual.net, actual.mean, actual.median, actual.drawdown,
          actual.wins, actual.hits, actual.delta, actual.stress, actual.stressCount, actual.trimmed],
        [original.paired, x.meanPnl, x.meanReturnPct, x.medianReturnPct, x.worstDrawdownPct,
          x.positive, x.met, original.meanDeltaPct, x.stressMeanPct, x.stressPaired, x.withoutBestPct],
      );
    }
  }
});

test('fusion: disjoint control coverage cannot inflate either same-window denominator', () => {
  const a = sample(-2), b = sample(3), c = sample(1);
  delete a.groups.C;
  delete b.groups.D;
  const s = stats([a, b, c]);
  assert.deepEqual(s.common, [c]);
  assert.equal(s.controls.X.mean, 1);
  assert.equal(s.controls.D.delta, 1);
  assert.equal(s.canAssess, true);
  assert.equal(s.canAssessCommon, false);
  assert.equal(s.stressCount, 0);
  assert.equal(s.stress, null);
});

test('fusion: reject gaps, missing groups, unsettled books and non-numeric values only where relevant', () => {
  const row = sample(0, { usable: true });
  assert.equal(isMain(row), true);
  for (const comparable of [false, 1, 'true', undefined]) {
    assert.equal(isMain({ ...row, comparable }), false);
  }
  for (const invalid of [null, { complete: 1 }, { complete: false }, { usable: false },
    { state: 'RUNNING' }, { gapCount: 1 }, { returnPct: null }, { returnPct: '0' },
    { returnPct: Infinity }, { drawdownPct: NaN }, { drawdownPct: null }]) {
    const bad = invalid && { ...row.groups.X, ...invalid };
    assert.equal(validGroup(bad), false);
    for (const key of ['B', 'X', 'C', 'D']) {
      const changed = { ...row, groups: { ...row.groups, [key]: bad } };
      assert.equal(isMain(changed), ['C', 'D'].includes(key));
      assert.equal(stats([changed]).common.length, 0);
    }
  }
});

test('fusion: distinguish no observations, zero, a single observation and missing stress tests', () => {
  const empty = stats([]);
  for (const field of ['net', 'mean', 'median', 'drawdown', 'stress', 'trimmed', 'delta']) {
    assert.equal(empty[field], null);
  }
  assert.equal(empty.stressCount, 0);
  assert.equal(empty.controls.C.mean, null);
  assert.equal(empty.controls.D.delta, null);
  const zero = stats([sample(0, { stressReturnPct: 0 })]);
  for (const field of ['net', 'mean', 'median', 'drawdown', 'stress', 'delta', 'wins', 'hits']) {
    assert.equal(zero[field], 0);
  }
  assert.equal(zero.stressCount, 1);
  assert.equal(zero.trimmed, null);
  assert.equal(zero.canAssess, false);
  assert.equal(zero.canAssessCommon, false);
  const below = sample(7.99999, { trigger: { reason: 'TARGET', netNav: 108001 }, stressReturnPct: 0 });
  const rows = [below, sample(8), sample(8, { stressReturnPct: -4 }), sample(-1, { stressReturnPct: NaN })];
  const s = stats(rows);
  assert.equal(s.hits, 2);
  assert.equal(s.wins, 3);
  assert.equal(s.median, (8 + 7.99999) / 2);
  assert.equal(s.trimmed, (8 + 7.99999 - 1) / 3);
  assert.equal(s.stressCount, 2);
  assert.equal(s.stress, -2);
  assert.equal(stats([sample(1, { pnl: null })]).net, null);
});

test('fusion: default, pool, period and view transitions preserve only applicable selections', () => {
  const initial = derive(summary);
  assert.deepEqual(initial.state, { view: 'overview', period: 'earlier', size: 24, start: windows[0].start,
    plot: 'net', filter: 'all', detail: false, group: 'X' });
  assert.equal(initial.current, windows[0]);
  assert.equal(initial.period.id, 'earlier');
  assert.equal(initial.pool.size, 24);
  const next = transition(summary, initial.state, { start: windows[2].start, view: 'terminal', group: 'B' });
  const pool = transition(summary, next.state, { size: 12 });
  assert.equal(pool.current.start, windows[2].start);
  assert.equal(pool.state.view, 'terminal');
  assert.equal(pool.state.group, 'B');
  const changed = transition(summary, pool.state, { period: 'holdout', view: 'overview' });
  assert.equal(changed.current, summary.periods[1].pools[0].windows[0]);
  assert.equal(initial.current, windows[0]);
});

test('fusion: filters do not alter statistics; empty results clear detail and explicit jumps reset filters', () => {
  const loss = derive(summary, { filter: 'loss', start: windows[0].start });
  assert.deepEqual(loss.list, windows.filter(w => w.comparable && w.groups.X.returnPct < 0));
  assert.equal(loss.current, loss.list[0]);
  assert.equal(loss.stats.main.length, 16);
  const gap = transition(summary, loss.state, { filter: 'gap', detail: true });
  assert.deepEqual(gap.list, windows.filter(w => !w.comparable));
  assert.equal(gap.filterReset, false);
  const empty = transition(summary, gap.state, { size: 12 });
  assert.deepEqual(empty.list, []);
  assert.equal(empty.current, null);
  assert.equal(empty.state.start, null);
  assert.equal(empty.state.detail, false);
  assert.equal(transition(summary, empty.state, { filter: 'all' }).current, empty.pool.windows[0]);
  const jump = transition(summary, gap.state, { start: windows[1].start });
  assert.equal(jump.current, windows[1]);
  assert.equal(jump.state.filter, 'all');
  assert.equal(jump.filterReset, true);
  const missing = transition(summary, gap.state, { start: '2099-01-01' });
  assert.equal(missing.current, gap.list[0]);
  assert.equal(missing.filterReset, false);
});

test('fusion: round-trip only public research state, without retaining unknown or injected fields', () => {
  const state = { view: 'terminal', period: 'diagnostic', size: 12, start: '2025-06-09',
    plot: 'delta', filter: 'loss', detail: true, group: 'T' };
  const hash = toHash({ ...state, query: 'private', account: 'secret' });
  assert.match(hash, /^#desk\?view=terminal&/);
  assert.doesNotMatch(hash, /query|private|account|secret/);
  assert.deepEqual(parseHash(hash), state);
  assert.deepEqual(derive(summary, parseHash(hash)).state, state);
  const attack = '#desk?view=%3Csvg%3E&period=constructor&size=012&start=2025-02-30' +
    '&plot=bad&filter=__proto__&group=D&detail=false&token=secret';
  const defaults = { ...derive(summary).state, start: null };
  assert.deepEqual(parseHash(attack), defaults);
  assert.deepEqual(parseHash('#market-data?view=terminal'), defaults);
  assert.deepEqual(parseHash('#desk?view=terminal&view=overview'), defaults);
  assert.equal(derive(summary, parseHash('#desk?start=2099-01-01')).current, windows[0]);
  assert.equal(toHash({ start: '2025-01-01&token=secret', group: '<script>' }), toHash(defaults));
});

test('fusion: optional trade filters survive history only within the same detail scope', () => {
  const s = derive(archive.summary(), parseHash('#desk?detail=1&group=X&start=2019-03-21&code=00001&flip=1')).state;
  assert.equal(s.code, '00001');
  assert.equal(s.flip, true);
  assert.deepEqual(parseHash(toHash(s)), s);
  assert.equal(transition(archive.summary(), s, { group:'B' }).state.code, undefined);
  assert.deepEqual(transition(summary, s, { plot:'delta' }).state, { ...s, plot:'delta' });
  for (const patch of [{group:'B'}, {detail:false}, {period:'holdout'}, {size:12},
    {start:windows[0].start}, {filter:'gap'}, {code:null, flip:false}]) {
    const next = transition(summary, s, patch).state;
    assert.ok(!('code' in next) && !('flip' in next), JSON.stringify(patch));
    assert.doesNotMatch(toHash(next), /code=|flip=/);
  }
  const hit = transition(summary, s, {start:windows[0].start, detail:true, code:'00002'}).state;
  assert.equal(hit.code, '00002');
  assert.ok(!('flip' in hit));
});

test('fusion: reject repeated, out-of-scope and malformed trade filters without contaminating a fallback', () => {
  const prefix = '#desk?detail=1&start=2019-03-21&';
  const clean = derive(summary, parseHash(prefix)).state;
  for (const input of ['code=1', 'code=99999', 'code=00001%0A', 'code=00001&code=00001',
    'flip=true', 'flip=0', 'flip=1&flip=1', 'flip=1&flip=0']) {
    assert.deepEqual(derive(summary, parseHash(prefix + input)).state, clean, input);
  }
  for (const bad of ['start=2099-01-01', 'start=2019-02-29', 'start=2019-03-21&start=2019-03-21',
    'group=Z', 'size=012', 'period=no', 'group=X&group=B', 'start=2019-03-21&filter=gap']) {
    const s = derive(summary, parseHash('#desk?detail=1&code=00001&flip=1&' + bad)).state;
    assert.ok(!('code' in s) && !('flip' in s), bad);
  }
  assert.doesNotMatch(toHash({ ...clean, detail:false, code:'00001', flip:true }), /code=|flip=/);
  assert.doesNotMatch(toHash({ ...clean, code:12345, flip:1 }), /code=|flip=/);
});

test('fusion: search all traded symbols, not just the five largest, plus start and end dates', () => {
  const { start, end } = windows[0];
  const lots = archive.window('earlier', 24, start).groups.X.audit.lots;
  const totals = new Map();
  for (const lot of lots) totals.set(lot.symbol, (totals.get(lot.symbol) ?? 0) + lot.netPnl);
  const code = [...totals].sort((a, b) => b[1] - a[1])[5][0];
  const item = { period: 'earlier', size: 24, start, end, group: 'X', code };
  const matches = search(summary, ' ' + code + ' ');
  assert.deepEqual(matches.filter(row => row.size === 24 && row.start === start && row.group === 'X'), [item]);
  for (const group of ['B', 'S', 'T', 'X']) {
    const traded = windows.find(w => w.groups[group].codes.length);
    const target = traded.groups[group].codes.at(-1);
    assert.ok(search(summary, target).some(row => row.group === group && row.size === 24 && row.start === traded.start));
  }
  for (const day of [start, end]) {
    assert.deepEqual(search(summary, day).find(row => row.size === 24), { ...item, code: null });
  }
  assert.deepEqual(search(summary, '  '), []);
  assert.deepEqual(search(summary, '<script>.*'), []);
});

test('fusion: the same plain script works in a browser without CommonJS globals', () => {
  const sandbox = { window: {}, URLSearchParams };
  vm.runInNewContext(fs.readFileSync(require.resolve('../public/js/fusion/model'), 'utf8'), sandbox);
  assert.deepEqual(Object.keys(sandbox.window.FusionModel).sort(), Object.keys(model).sort());
  assert.equal(sandbox.window.FusionModel.stats(windows).net, stats(windows).net);
});
