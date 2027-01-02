'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { archive } = require('../lib/fusion-archive');
const { review, csv, report } = require('../public/js/fusion/review');

const detail = archive.window('earlier', 24, '2019-03-21');
const state = { period: 'earlier', size: 24, start: detail.start, group: 'X', flip: true };
const sample = () => structuredClone(detail.groups.X);

test('review: the 2019-03-21 combination reconciles all five slices before filtering', () => {
  const result = review(detail.groups.X, state);
  assert.equal(result.status, 'ok');
  assert.equal(result.fillCount, 10);
  assert.equal(result.totals.trades, 5);
  assert.equal(result.totals.pricePnl.toFixed(2), '-32.77');
  assert.equal((result.totals.fees + result.totals.slippage).toFixed(2), '202.34');
  assert.equal(result.totals.netPnl.toFixed(2), '-235.11');
  assert.equal(result.flipCount, 1);
  assert.deepEqual(result.rows.map(l => l.symbol), ['00001']);
  assert.equal(result.subtotal.pricePnl.toFixed(2), '33.53');
  assert.equal((result.subtotal.fees + result.subtotal.slippage).toFixed(2), '45.04');
  assert.equal(result.subtotal.netPnl.toFixed(2), '-11.51');
  assert.match(csv(result, state), /00001/);
  assert.deepEqual(report(detail, state, '6.3').window, detail);

  const selected = review(sample(), { ...state, code: '00941' });
  assert.equal(selected.selectedNet.toFixed(2), '-295.85');
  assert.equal(selected.otherNet.toFixed(2), '60.74');
  assert.deepEqual(selected.totals, result.totals);
  assert.equal(selected.flipCount, 1);
  assert.deepEqual(selected.rows, []);
  assert.equal(selected.subtotal.trades, 0);
  assert.equal(csv(selected, { ...state, code: '00941' }), '');
});

test('review: summary codes are an unordered set, and disappearing codes cannot broaden a CSV', () => {
  const input = { ...state, code: '00941', flip: false };
  const expected = ['00941', '00101', '00016', '00001'];
  assert.equal(review(sample(), input, expected).status, 'ok');
  assert.equal(review(sample(), input, [...expected, '00002']).status, 'invalid');
  assert.equal(review(sample(), input, expected.slice(1)).status, 'invalid');
  assert.equal(review(sample(), input, ['00002', ...expected.slice(1)]).status, 'invalid');
  const copy = structuredClone(detail), group = copy.groups.X;
  group.audit.lots.at(-1).symbol = '00016';
  const diagnostic = report(copy, input, '6.3', expected);
  assert.equal(diagnostic.review.status, 'invalid');
  assert.match(diagnostic.review.reason, /代码.*不一致/);
  assert.equal(diagnostic.filters.code, '00941');
  assert.deepEqual(diagnostic.review.rows, []);
  assert.equal(csv(diagnostic.review, input), '');
  const unchecked = review(group, input);
  assert.equal(unchecked.status, 'ok');
  assert.equal(unchecked.filters.code, null);
  assert.equal(csv(unchecked, input), '');
  assert.equal(review({ ...group, gapCount: 1 }, input, expected).status, 'gap');
  assert.equal(review({ ...group, state: 'RUNNING' }, input, expected).status, 'unsettled');
  assert.equal(review({ ...group, audit: null }, input, expected).status, 'missing');
});

test('review: a zero-trade settlement may follow the window but cannot predate it', () => {
  const w = archive.window('earlier', 24, '2019-06-28');
  const input = { ...state, start: w.start };
  const group = w.groups.X;
  assert.equal(review({ ...group, settledOn: w.start }, input, []).status, 'empty');
  assert.equal(review({ ...group, settledOn: '2019-09-21' }, input, []).status, 'empty');
  const bad = review({ ...group, settledOn: '2019-06-27' }, input, []);
  assert.equal(bad.status, 'invalid');
  assert.match(bad.reason, /结算日期/);
  assert.equal(bad.totals, null);
  assert.equal(review(group, input, ['00941']).status, 'invalid');
});

test('review: opposing errors cannot cancel across slices or hide behind the filter', () => {
  const group = sample();
  group.audit.lots[0].netPnl += 1;
  group.audit.lots[2].netPnl -= 1;
  const result = review(group, state);
  assert.equal(result.status, 'invalid');
  assert.deepEqual(result.issues.map(i => i.item), ['lots[0].netPnl', 'lots[2].netPnl']);
  assert.ok(Math.abs(result.issues[0].delta + 1) < 1e-8);
  assert.ok(Math.abs(result.issues[1].delta - 1) < 1e-8);
  assert.deepEqual(result.rows, []);
  assert.equal(csv(result, state), '');
});

test('review: missing evidence, gaps, unsettled results and invalid values are distinct', () => {
  for (const [status, change] of [
    ['missing', g => { delete g.audit; }],
    ['missing', g => { delete g.audit.summary.fees; }],
    ['missing', g => { delete g.audit.lots[0].qty; }],
    ['missing', g => { g.complete = false; }],
    ['missing', g => { g.usable = false; }],
    ['gap', g => { g.gapCount = 1; g.usable = false; }],
    ['gap', g => { g.audit.lots[0].buyOpen = null; }],
    ['unsettled', g => { g.state = 'RUNNING'; g.audit = null; }],
    ['invalid', g => { g.audit.lots[0].fees = -0.001; }],
    ['invalid', g => { g.audit.lots[0].slippage = -1; }],
    ['invalid', g => { g.audit.lots[0].qty = NaN; }],
    ['invalid', g => { g.audit.lots = []; }],
    ['invalid', g => { g.fillCount = 0; }],
  ]) {
    const g = sample();
    change(g);
    const result = review(g, state);
    assert.equal(result.status, status, String(change));
    assert.ok(result.reason);
    assert.equal(result.totals, null);
    assert.deepEqual(result.rows, []);
    assert.equal(csv(result, state), '');
  }
  assert.equal(review(null, state).status, 'missing');
});

test('review: no trades requires actual zeros including both cost ledgers', () => {
  const group = {
    ...sample(), fillCount: 0, pnl: 0, fees: 0, slippage: 0,
    audit: { lots: [], summary: { trades: 0, pricePnl: 0, netPnl: 0, fees: 0, slippage: 0 } },
  };
  const result = review(group, state);
  assert.equal(result.status, 'empty');
  assert.deepEqual(result.totals, group.audit.summary);
  assert.equal(csv(result, state), '');
  for (const key of ['pnl', 'fees', 'slippage', 'fillCount']) {
    assert.equal(review({ ...group, [key]: 0.001 }, state).status, 'invalid');
  }
  for (const key of Object.keys(group.audit.summary)) {
    const g = structuredClone(group);
    g.audit.summary[key] = 0.001;
    assert.equal(review(g, state).status, 'invalid');
  }
});

test('review: a split sale can have three fills; flat net is not a flip', () => {
  const base = { ...sample().audit.lots[0], qty: 1, buyOpen: 10, sellOpen: 12, pricePnl: 2, fees: 1, slippage: 1, netPnl: 0 };
  const lots = [base, { ...base, fees: 2, netPnl: -1 }];
  const summary = { trades: 2, pricePnl: 4, fees: 3, slippage: 2, netPnl: -1 };
  const group = { ...sample(), audit: { lots, summary }, fillCount: 3, fees: 3, slippage: 2, pnl: -1 };
  const result = review(group, { ...state, code: base.symbol });
  assert.equal(result.status, 'ok');
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].netPnl, -1);
  assert.equal(result.subtotal.pricePnl, 2);
  assert.deepEqual(result.codes, [{ symbol: base.symbol, trades: 2, netPnl: -1 }]);
  assert.equal(result.selectedNet, -1);
  assert.equal(result.otherNet, 0);
  assert.deepEqual(result.totals, summary);
  assert.equal(review({ ...group, fillCount: 2 }, state).status, 'invalid');
});

test('review: an extra slice in one round-trip cannot share fills with a later round-trip', () => {
  const group = sample();
  const first = group.audit.lots[0];
  for (const key of ['qty', 'pricePnl', 'fees', 'slippage', 'netPnl']) first[key] /= 2;
  group.audit.lots.push({ ...first });
  group.audit.summary.trades++;
  assert.equal(review(group, state).status, 'invalid');
  for (const fillCount of [11, 12]) {
    assert.equal(review({ ...group, fillCount }, state).status, 'ok');
  }
});

test('review: FIFO date checks ignore input order and same-day ambiguity', () => {
  const group = sample();
  const first = group.audit.lots[0], later = group.audit.lots[2];
  group.audit.lots.reverse();
  assert.equal(review(group, state).status, 'ok');
  first.sellDay = later.sellDay;
  first.sellDate = later.sellDate;
  assert.equal(review(group, state).status, 'ok');
  first.sellDay = '2019-04-24';
  first.sellDate = '2019-04-25';
  const crossed = review(group, state);
  assert.equal(crossed.status, 'invalid');
  assert.match(crossed.reason, /00016/);
  assert.equal(csv(crossed, state), '');
  first.buyDate = later.buyDate;
  assert.equal(review(group, state).status, 'ok');
});

test('review: every cash check uses the same absolute tolerance, counts are exact', () => {
  for (const [section, keys] of [
    [g => g, ['fees', 'slippage', 'pnl']],
    [g => g.audit.summary, ['fees', 'slippage', 'pricePnl', 'netPnl']],
    [g => g.audit.lots[0], ['pricePnl', 'netPnl']],
  ]) {
    for (const key of keys) {
      const group = sample();
      section(group)[key] += 0.010000005;
      assert.equal(review(group, state).status, 'ok', key);
      section(group)[key] += 0.00000001;
      const result = review(group, state);
      assert.equal(result.status, 'invalid', key);
      assert.equal(result.issues.length, 1);
      assert.ok(result.issues[0].item.endsWith(key));
      assert.ok(result.issues[0].delta < -0.01000001);
    }
  }
  const group = sample();
  group.audit.summary.trades++;
  assert.equal(review(group, state).status, 'invalid');
});

test('review: dates and fill counts must be possible for a settled long-only FIFO ledger', () => {
  for (const change of [
    g => { g.fillCount = 1; },
    g => { g.fillCount = 7; },
    g => { g.fillCount = 8; },
    g => { g.fillCount = 9; },
    g => { g.fillCount = 999; },
    g => { g.audit.lots[0].buyDay = '2019-03-20'; },
    g => { g.audit.lots[0].sellDay = '2018-02-01'; },
    g => { g.settledOn = '2019-04-23'; },
  ]) {
    const group = sample();
    change(group);
    assert.equal(review(group, state).status, 'invalid', String(change));
  }
  const group = sample();
  group.audit.lots[0].sellDay = group.audit.lots[0].buyDate;
  group.settledOn = '2019-04-24';
  assert.equal(review(group, state).status, 'ok');
});

test('review: explicit passive or unknown groups cannot inherit active audit evidence', () => {
  assert.equal(review(sample()).status, 'ok');
  for (const group of ['C', 'D', 'unknown', null]) {
    assert.equal(review(sample(), { ...state, group }).status, 'missing');
  }
});

test('review: decimal break-even and real tiny losses differ even inside the floating-point noise band', () => {
  const input = { ...state, flip: false };
  for (const [fees, netPnl] of [[0.05, 0], [0.05000000000000001, -1e-17], [0.04999999999999999, 1e-17]]) {
    const lot = { ...sample().audit.lots[0], qty: 1, buyOpen: 10, sellOpen: 10.1,
      pricePnl: 0.1, fees, slippage: 0.05, netPnl };
    const summary = { trades: 1, pricePnl: 0.1, fees, slippage: lot.slippage, netPnl };
    const group = { ...sample(), fillCount: 2, fees, slippage: lot.slippage, pnl: netPnl, audit: { lots: [lot], summary } };
    const result = review(group, input);
    assert.equal(result.status, 'ok');
    assert.equal(result.rows[0].netPnl, netPnl);
    assert.equal(result.totals.netPnl, netPnl);
    assert.equal(result.flipCount, Number(netPnl < 0));
    assert.equal(review(group, state).rows.length, Number(netPnl < 0));
    assert.ok(csv(result, input).includes(',' + netPnl + ',STRATEGY,'));
  }
});

test('review: verified rows and their scope are immutable without freezing inputs', () => {
  const group = sample(), input = { ...state };
  const result = review(group, input);
  assert.throws(() => { result.rows[0].symbol = '00002'; }, TypeError);
  assert.throws(() => { result.rows[0].sellDate = '2019-04-25'; }, TypeError);
  assert.throws(() => { result.scope.group = 'B'; }, TypeError);
  assert.throws(() => { result.filters.flip = false; }, TypeError);
  assert.throws(() => { result.rows.pop(); }, TypeError);
  assert.throws(() => { result.rows = []; }, TypeError);
  group.audit.lots[1].symbol = '00002';
  input.group = 'T';
  assert.equal(result.rows[0].symbol, '00001');
  assert.equal(result.scope.group, 'X');
});

test('review: CSV rechecks the computed values in each row before download', () => {
  const original = review(sample(), state);
  for (const key of ['netPnl', 'pricePnl', 'qty', 'fees', 'slippage', 'buyOpen', 'sellOpen']) {
    const result = structuredClone(original);
    result.rows[0][key] += 1;
    assert.equal(csv(result, state), '', key);
  }
  const changed = structuredClone(original);
  changed.rows[0].fees += 1;
  changed.rows[0].netPnl = changed.rows[0].pricePnl - changed.rows[0].fees - changed.rows[0].slippage;
  assert.equal(csv(changed, state), '');
  const duplicate = structuredClone(original);
  duplicate.rows.push(duplicate.rows[0]);
  assert.equal(csv(duplicate, state), '');
});

test('review: diagnostics retain selected metadata but withhold unverified results', () => {
  const input = { ...state, code: '00001' };
  const copy = structuredClone(detail);
  const group = copy.groups.X;
  group.gapCount = 1;
  const gap = report(copy, input, '6.3');
  assert.equal(gap.review.status, 'gap');
  assert.deepEqual(gap.filters, { code: '00001', flip: true });
  assert.deepEqual(gap.review.rows, []);
  assert.equal(gap.review.selectedNet, null);
  assert.equal(gap.review.subtotal, null);
  assert.equal(report(copy, { ...input, code: '00002' }, '6.3').filters.code, null);
  group.gapCount = 0;
  group.audit.lots[0].fees = NaN;
  assert.equal(review(group, input).status, 'invalid');
  assert.deepEqual(report(copy, input, '6.3').review, review(group, input));
  assert.equal(report(copy, input, '6.3').window.groups.X.audit.lots[0].fees, null);
});

test('review: JSON exposes only the active synthetic window, including failure evidence', () => {
  const copy = structuredClone(detail);
  const input = { ...state, code: '99999', url: 'private' };
  copy.otherWindow = 'private';
  copy.groups.account = 'private';
  copy.groups.X.audit.lots[0].context = 'private';
  copy.groups.X.audit.summary.shifts.lateBuy.local = 'private';
  copy.groups.X.trigger.file = 'private';
  copy.decisions[0].targets.X.account = 'private';
  copy.decisions[0].fit.secret = 'private';
  const result = report(copy, input, '6.3');
  assert.deepEqual(result.window, detail);
  assert.deepEqual(result.filters, { code: null, flip: true });
  assert.doesNotMatch(JSON.stringify(result), /private/);
  copy.groups.X.audit.lots[0].pricePnl += 1;
  const failure = report(copy, state, '6.3');
  assert.equal(failure.review.status, 'invalid');
  assert.equal(failure.review.issues[0].delta, -1);
  assert.equal(failure.window.groups.X.audit.lots[0].pricePnl, copy.groups.X.audit.lots[0].pricePnl);
  assert.equal(report(null, state, '6.3'), null);
  assert.equal(report(detail, null, '6.3'), null);
  assert.equal(report({ ...detail, size: 12 }, state, '6.3'), null);
  assert.equal(report({ ...detail, period: 'diagnostic' }, state, '6.3'), null);
  assert.equal(report(detail, { ...state, start: '2019-03-22' }, '6.3'), null);
  assert.equal(report(detail, { ...state, group: 'C' }, '6.3'), null);
  assert.equal(report(detail, { ...state, period: 'unknown' }, '6.3'), null);
  assert.equal(report(detail, state, 'unknown'), null);
});

test('review: CSV is tied to its group and filters and rejects unsafe fields', () => {
  const group = sample();
  const result = review(group, state);
  for (const patch of [{ group: 'B' }, { size: 12 }, { flip: false }, { period: '=bad' }, { start: '2018-01-01' }]) {
    assert.equal(csv(result, { ...state, ...patch }), '');
  }
  for (const [key, value] of Object.entries({
    symbol: '+1000', buyDate: '2026-02-31', sellDay: '@bad', qty: 0, buyOpen: -1, sellOpen: Infinity,
  })) {
    const broken = sample();
    broken.audit.lots[1][key] = value;
    assert.equal(csv(review(broken, state), state), '', key);
  }
  group.audit.lots[1].exitKind = '  =cmd,"demo"';
  assert.equal(csv(review(group, state), state), '');
});

test('review: all 64 windows, four strategies and 3,459 FIFO slices round-trip at full precision', () => {
  let windows = 0, slices = 0, exported = 0;
  const count = { ok: 0, gap: 0, empty: 0 };
  const fields = ['symbol', 'buyDay', 'buyDate', 'sellDay', 'sellDate', 'qty', 'buyOpen',
    'sellOpen', 'pricePnl', 'fees', 'slippage', 'netPnl', 'exitKind'];
  for (const { id: period, pools } of archive.summary().periods) {
    for (const { size, windows: rows } of pools) {
      for (const { start, groups } of rows) {
        const w = archive.window(period, size, start);
        windows++;
        for (const group of ['B', 'S', 'T', 'X']) {
          const input = { period, size, start, group };
          const original = w.groups[group];
          const lots = original.audit.lots;
          // Check every archived slice, including those in incomplete groups forbidden to CSV.
          for (const lot of lots) {
            const price = (lot.sellOpen - lot.buyOpen) * lot.qty;
            assert.ok(Math.abs(price - lot.pricePnl) <= 0.01 + 1e-8);
            assert.ok(Math.abs(price - lot.fees - lot.slippage - lot.netPnl) <= 0.01 + 1e-8);
            slices++;
          }
          const result = review(original, input, groups[group].codes);
          const json = JSON.parse(JSON.stringify(report(w, input, '6.3', groups[group].codes)));
          assert.deepEqual(json.window, w);
          assert.deepEqual(json.review, result);
          assert.equal(json.synthetic, true);
          assert.equal(json.currency, 'HKD');
          assert.equal(result.status, original.gapCount ? 'gap' : lots.length ? 'ok' : 'empty');
          count[result.status]++;
          const text = csv(result, input);
          if (result.status !== 'ok') {
            assert.equal(text, '');
            continue;
          }
          assert.equal(text.charCodeAt(0), 0xfeff);
          const [heading, ...lines] = text.slice(1).trimEnd().split('\r\n');
          assert.equal(heading, ['synthetic', 'period', 'size', 'start', 'group', 'code', 'flip', ...fields, 'isFlip'].join(','));
          assert.equal(lines.length, lots.length);
          for (const [i, lot] of lots.entries()) {
            const price = (lot.sellOpen - lot.buyOpen) * lot.qty;
            const net = price - lot.fees - lot.slippage;
            const flip = price > 0 && net < 0;
            assert.deepEqual(result.rows[i], { ...lot, pricePnl: price, netPnl: net, flip });
            assert.equal(lines[i], [true, period, size, start, group, '', false,
              ...fields.map(k => json.review.rows[i][k]), flip].join(','));
            exported++;
          }
        }
      }
    }
  }
  assert.deepEqual({ windows, slices, exported, count },
    { windows: 64, slices: 3459, exported: 3423, count: { ok: 214, gap: 4, empty: 38 } });
});
