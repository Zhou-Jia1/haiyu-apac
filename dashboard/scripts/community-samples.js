'use strict';

// This build target never loads a market feed, an account or a model profile.
// Synthetic prices are integer cents. The same seed, roster and calendar are
// replayed through the actual research engines, including their cost models.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { hash, sessions } = require('../lib/profit-data');
const { archiveDays, holdoutDays, earlierDays, extendedSymbols } = require('../lib/profit-archive');
const { replay, defaultPolicy: policy } = require('../lib/profit-engine');
const { shortStudy, poolStudy } = require('../lib/profit-cadence');
const { studyLayers, verifyBaseline } = require('../lib/profit-layers');
const { studyCross, verifyCrossBaseline, screenResearch } = require('../lib/profit-cross');
const { buildArchive } = require('../lib/fusion-archive');

const label = 'DEMO · 合成行情，非真实历史收益';
const proxy = '02800';
const sizes = [12, 24];

function synthetic(days, seed, count = 24) {
  const symbols = extendedSymbols.slice(0, count);
  const bars = {};
  let state = seed;
  function random(n) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 4294967296 * n);
  }
  const market = days.map((_, i) => {
    const drift = [12, -9, 3, 5, -4, 11, -8][Math.floor(i / 43) % 7];
    return drift + random(151) - 75;
  });
  for (const [j, symbol] of [...symbols, proxy].entries()) {
    let price = 3200 + j * 340;
    bars[symbol] = days.map((date, i) => {
      const rotation = ((Math.floor(i / 36) + j * 3) % 9 - 4) * 5;
      const move = market[i] + (symbol === proxy ? 0 : rotation + random(301) - 150);
      const open = Math.max(100, Math.round(price * (10000 + random(61) - 30) / 10000));
      price = Math.max(100, Math.round(open * (10000 + move) / 10000));
      return { date, open: open / 100, high: (Math.max(open, price) + 15) / 100,
        low: (Math.min(open, price) - 15) / 100, close: price / 100, volume: 1000000 + random(9000000) };
    });
  }
  // Two intentional missing marks exercise portfolio vs benchmark exclusions.
  const missing = {};
  for (const [symbol, day] of [['00006','2020-07-27'], ['00288','2019-07-05']]) {
    if (!bars[symbol] || !days.includes(day)) continue;
    bars[symbol] = bars[symbol].filter(b => b.date !== day);
    missing[symbol] = [day];
  }
  const source = { name: label, start: days[0], end: days.at(-1), coverage: 1 - Object.keys(missing).length / (count * days.length), proxy: '02800 · 合成对照',
    errors: {}, quarantine: {}, missing, offCalendar: {}, calendarSources: [],
    notes: ['股票代码和交易日只用于确定模拟场景。所有价格和成交量均为程序生成。'] };
  return { days, symbols, bars, proxy, source, digest: hash([source, symbols, days, bars]) };
}

function build() {
  const short = synthetic(sessions('2026-01-02', '2026-12-11'), 7314, 12);
  const result = replay(short, policy);
  const history = { synthetic: true, kind: result.kind, source: result.source, digest: result.digest,
    policy, start: result.startDay, end: result.endDate, asOf: result.asOf, observations: result.decisions.length,
    model: result.decisions.at(-1).training, report: result.report };
  const sets = { diagnostic: synthetic(archiveDays(), 1777),
    holdout: synthetic(holdoutDays(), 4099), earlier: synthetic(earlierDays(), 811) };
  const cadence = { version: '6.1', synthetic: true, asOf: short.days.at(-1), policy,
    short: shortStudy(short), archiveDigest: sets.diagnostic.digest,
    pools: sizes.map(n => poolStudy(sets.diagnostic, sets.diagnostic.symbols.slice(0, n))) };
  assert.equal(cadence.short.windows[1].B.pnl, history.report.groups.B.pnl);
  cadence.short.matchesOriginal = true;
  function period(id, calc, previous, verify) {
    const data = sets[id];
    const pools = sizes.map((n, i) => {
      const study = calc(data, data.symbols.slice(0, n), policy);
      const matchesOriginal = previous ? verify(study, previous[i]) : null;
      if (previous) assert.equal(matchesOriginal, true);
      return { ...study, matchesOriginal };
    });
    return { id, pools, days: data.days.length, archiveDigest: data.digest };
  }
  const layers = { version: '6.2', synthetic: true, policy, periods: [
    period('diagnostic', studyLayers, cadence.pools, verifyBaseline),
    period('holdout', studyLayers)
  ] };
  const earlier = period('earlier', studyCross);
  earlier.screen = screenResearch(earlier.pools);
  const cross = { version: '6.3', synthetic: true, policy, periods: [earlier, ...['holdout', 'diagnostic'].map(id =>
    period(id, studyCross, layers.periods.find(t => t.id === id).pools, verifyCrossBaseline))] };
  buildArchive(cross);
  return { history, cadence, layers, cross };
}

if (require.main === module) {
  const dir = path.resolve(__dirname, '../../examples/synthetic');
  const samples = build();
  fs.mkdirSync(dir, {recursive:true});
  for (const [name, data] of Object.entries(samples)) {
    fs.writeFileSync(path.join(dir, name + '.json'), JSON.stringify(data) + '\n');
    console.log(label, name);
  }
}
module.exports = { synthetic, build };
