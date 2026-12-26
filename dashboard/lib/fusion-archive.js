'use strict';

const fs = require('node:fs');
const path = require('node:path');

const source = path.resolve(__dirname, '../../examples/synthetic/cross.json');
const strategies = ['B', 'S', 'T', 'X'];
const key = (period, size, start) => [period, size, start].join('/');
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = value => Array.isArray(value) && value.length > 0;
const symbol = value => typeof value === 'string' && /^\d{5}$/.test(value);
const metric = value => value === null || Number.isFinite(value);

function isDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const stamp = Date.parse(value);
  return Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0, 10) === value;
}

function check(valid) {
  if (!valid) throw new Error('Invalid V6.3 research archive');
}

function summarizeGroup(name, group) {
  check((strategies.includes(name) || name === 'C' || name === 'D') && record(group));
  const { audit, ...stats } = group;
  check(typeof stats.complete === 'boolean' && typeof stats.state === 'string' && stats.state &&
    metric(stats.returnPct) && metric(stats.pnl) && metric(stats.drawdownPct) && metric(stats.stressReturnPct));
  // Passive controls omit the audit; unsettled strategy runs explicitly store null.
  if (strategies.includes(name)) {
    check(typeof stats.usable === 'boolean' && (stats.state === 'SETTLED' ? record(audit) : audit === null));
  }
  if (audit != null) check(record(audit) && Array.isArray(audit.lots));
  const codes = new Set();
  let firstBuy = null;
  for (const lot of audit?.lots ?? []) {
    check(symbol(lot?.symbol) && isDay(lot.buyDate) && isDay(lot.sellDate) &&
      [lot.qty, lot.buyOpen, lot.sellOpen, lot.pricePnl, lot.fees, lot.slippage, lot.netPnl].every(Number.isFinite));
    codes.add(lot.symbol);
    if (!firstBuy || lot.buyDate < firstBuy) firstBuy = lot.buyDate;
  }
  return { ...stats, codes: [...codes].sort(), firstBuy };
}

function checkDecision(d) {
  check(isDay(d?.day) && isDay(d.asOf) && typeof d.fallback === 'boolean' &&
    typeof d.regime === 'string' && typeof d.timingRegime === 'string' &&
    Number.isInteger(d.eligible) && d.eligible >= 0 && record(d.targets) &&
    Array.isArray(d.stopped) && d.stopped.every(name => strategies.includes(name)));
  for (const name of strategies) {
    const targets = d.targets[name];
    check(record(targets) && Object.entries(targets).every(([code, weight]) => symbol(code) && Number.isFinite(weight)));
  }
}

function summarizeWindow(row) {
  const { start, end, days, asOf, issues, comparable, deltaPct, groups, decisions } = row;
  check(isDay(start) && isDay(end) && isDay(asOf) && Number.isInteger(days) && days > 0 &&
    Array.isArray(issues) && issues.every(s => typeof s === 'string') &&
    typeof comparable === 'boolean' && metric(deltaPct) && record(groups) && Object.keys(groups).length > 0 &&
    Array.isArray(decisions) && decisions.length === 12);
  let fallbackCount = 0;
  for (const decision of decisions) {
    checkDecision(decision);
    if (decision.fallback) fallbackCount++;
  }
  return {
    start, end, days, asOf, issues, comparable, deltaPct, fallbackCount,
    groups: Object.fromEntries(Object.entries(groups).map(([name, group]) => [name, summarizeGroup(name, group)])),
  };
}

function buildArchive(snapshot) {
  check(snapshot?.version === '6.3' && nonempty(snapshot.periods));
  const index = new Map();
  const seen = new Set();
  const periods = snapshot.periods.map(({ id, days, pools }) => {
    check(['earlier', 'holdout', 'diagnostic'].includes(id) && !seen.has(id) &&
      Number.isInteger(days) && days > 0 && nonempty(pools));
    seen.add(id);
    const sizes = new Set();
    return {
      id, days,
      pools: pools.map(({ size, symbols, windows }) => {
        check([12, 24].includes(size) && !sizes.has(size) && Array.isArray(symbols) &&
          symbols.length === size && symbols.every(symbol) && new Set(symbols).size === size && nonempty(windows));
        sizes.add(size);
        return {
          size, symbols,
          windows: windows.map(row => {
            const lookup = key(id, size, row.start);
            check(!index.has(lookup));
            index.set(lookup, row);
            return summarizeWindow(row);
          }),
        };
      }),
    };
  });
  const summary = { version: snapshot.version, periods };
  return {
    summary: () => summary,
    window: (period, size, start) => index.get(key(period, size, start)),
  };
}

// Do not read the snapshot when booting the classic workbench. Only cache successful reads.
let loaded;
function load() {
  return loaded ??= buildArchive(JSON.parse(fs.readFileSync(source, 'utf8')));
}
const archive = {
  summary: () => load().summary(),
  window: (period, size, start) => load().window(period, size, start),
};

module.exports = { archive, buildArchive, isDay };
