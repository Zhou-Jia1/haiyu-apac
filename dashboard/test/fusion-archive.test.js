'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { start } = require('../server');
const snapshot = require('../../examples/synthetic/cross.json');

test('fusion: index and exact details reconcile every window, decision and FIFO slice', () => {
  const { archive } = require('../lib/fusion-archive');
  const summary = archive.summary();
  assert.deepEqual(Object.keys(summary).sort(), ['periods', 'version']);
  assert.equal(summary.version, snapshot.version);
  assert.equal(summary.periods.length, snapshot.periods.length);
  let windows = 0, plans = 0, slices = 0;
  for (const [i, period] of snapshot.periods.entries()) {
    const { pools, ...info } = summary.periods[i];
    assert.deepEqual(info, { id: period.id, days: period.days });
    assert.equal(pools.length, period.pools.length);
    for (const [j, pool] of period.pools.entries()) {
      const { windows: rows, ...poolInfo } = pools[j];
      assert.deepEqual(poolInfo, { size: pool.size, symbols: pool.symbols });
      assert.equal(rows.length, pool.windows.length);
      for (const [k, original] of pool.windows.entries()) {
        const detail = archive.window(period.id, pool.size, original.start);
        assert.deepEqual(detail, original);
        windows++;
        plans += detail.decisions.length;
        const { decisions, groups, ...fields } = original;
        const { groups: listed, ...row } = rows[k];
        assert.deepEqual(row, { ...fields, fallbackCount: decisions.filter(d => d.fallback).length });
        assert.deepEqual(Object.keys(listed), Object.keys(groups));
        for (const [name, group] of Object.entries(groups)) {
          const { audit, ...stats } = group;
          const lots = audit?.lots ?? [];
          slices += lots.length;
          assert.deepEqual(listed[name], {
            ...stats,
            codes: [...new Set(lots.map(l => l.symbol))].sort(),
            firstBuy: lots.map(l => l.buyDate).sort()[0] ?? null,
          });
        }
      }
    }
  }
  assert.deepEqual({ windows, plans, slices }, { windows: 64, plans: 768, slices: 3459 });
  assert.equal(archive.window('earlier', 24, '2017-05-18').decisions.length, 12);
  assert.equal(archive.window('earlier', 24, '2099-01-01'), undefined);
});

test('fusion: reject unrecognized versions, malformed rows and duplicate keys; preserve absent groups', () => {
  const { buildArchive } = require('../lib/fusion-archive');
  assert.throws(() => buildArchive({ ...snapshot, version: '6.4' }));
  assert.throws(() => buildArchive({ version: '6.3', periods: [] }));
  assert.throws(() => buildArchive({ ...snapshot, periods: [{ ...snapshot.periods[0], id: 'unknown' }] }));
  const copy = structuredClone(snapshot);
  const rows = copy.periods[0].pools[0].windows;
  delete rows[0].groups.C;
  rows[0].decisions[0].fallback = true;
  const row = buildArchive(copy).summary().periods[0].pools[0].windows[0];
  assert.equal(Object.hasOwn(row.groups, 'C'), false);
  assert.equal(row.fallbackCount, 1);
  rows.push(rows[0]);
  assert.throws(() => buildArchive(copy));
  rows.pop();
  rows[0].groups.X.audit.lots[0].symbol = 1;
  assert.throws(() => buildArchive(copy));
});

test('fusion: incomplete groups and legitimate nulls are distinct from malformed archive data', () => {
  const { buildArchive } = require('../lib/fusion-archive');
  const copy = structuredClone(snapshot);
  const rows = copy.periods[0].pools[0].windows;
  const original = rows[0];
  const pending = { ...original.groups.X, state: 'RUNNING', complete: false, usable: false,
    returnPct: null, pnl: null, settledOn: null, drawdownPct: null, stressReturnPct: null, audit: null };
  rows[0] = { ...original, groups: { X: pending }, comparable: false, deltaPct: null };
  const result = buildArchive(copy);
  assert.deepEqual(result.window('earlier', 12, original.start), rows[0]);
  const { audit, ...stats } = pending;
  assert.deepEqual(result.summary().periods[0].pools[0].windows[0].groups,
    { X: { ...stats, codes: [], firstBuy: null } });
  for (const damage of [
    row => { row.groups = {}; },
    row => { delete row.groups.X.audit; },
    row => { delete row.groups.X.returnPct; },
    row => { delete row.groups.X.stressReturnPct; },
    row => { row.decisions = []; },
    row => { row.decisions.pop(); },
    row => { delete row.decisions[0].eligible; },
    row => { row.decisions[0].targets.X = { '00001': 'invalid' }; },
    row => { row.decisions[0].stopped = [1]; },
    row => { row.decisions[0].fallback = 'false'; },
  ]) {
    rows[0] = structuredClone(original);
    damage(rows[0]);
    assert.throws(() => buildArchive(copy), String(damage));
  }
});

async function isolated(t) {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'apac-fusion-'));
  const system = await start({
    port: 0, legacy: false, dataMode: 'demo', dataRoot, warmBridge: false,
    aiConfig: { enabled: false }, shadowAutoTick: false, mandateAutoTick: false,
    autopilotAutoTick: false, profitAutoTick: false,
  });
  t.after(async () => {
    await system.stop();
    fs.rmSync(dataRoot, { recursive: true, force: true });
  });
  const base = 'http://127.0.0.1:' + system.server.address().port;
  const home = await fetch(base + '/');
  assert.equal(home.status, 200);
  const cookie = home.headers.get('set-cookie').split(';')[0];
  await home.arrayBuffer();
  return (url, headers = { cookie }) => fetch(base + url, { headers });
}

const summaryUrl = '/api/fusion/summary';
const detailUrl = '/api/fusion/window?period=earlier&size=24&start=2017-05-18';

test('fusion: only a local session can read the fixed snapshot with exact parameters', async t => {
  const get = await isolated(t);
  for (const url of [summaryUrl, detailUrl]) {
    assert.equal((await get(url, {})).status, 401);
    assert.equal((await get(url, { origin: 'https://other.invalid' })).status, 403);
  }
  const health = await (await get('/api/health')).json();
  assert.ok(health.data.features.includes('fusion-workbench-v1'));
  const response = await get(summaryUrl);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { ok: true, data: require('../lib/fusion-archive').archive.summary() });
  assert.deepEqual(await (await get(detailUrl)).json(), {
    ok: true, data: snapshot.periods[0].pools[1].windows[0],
  });
  for (const url of [
    summaryUrl + '?file=../../other.json', '/api/fusion/window', detailUrl + '&path=x',
    detailUrl + '&size=24', detailUrl + '&period=earlier', detailUrl + '&start=2017-05-18',
    detailUrl.replace('24', '24.0'), detailUrl.replace('24', '024'), detailUrl.replace('24', '24abc'),
    detailUrl.replace('earlier', '../docs'), detailUrl.replace('2017-05-18', '2017-02-30'),
  ]) {
    assert.equal((await get(url)).status, 400, url);
  }
  for (const url of [detailUrl.replace('earlier', 'unknown'), detailUrl.replace('2017', '2099')]) {
    assert.equal((await get(url)).status, 404, url);
  }
});

test('fusion: archive failure does not expose paths or break unrelated routes', async t => {
  const { archive } = require('../lib/fusion-archive');
  for (const method of ['summary', 'window']) {
    t.mock.method(archive, method, () => { throw new Error('ENOENT: ' + __filename); });
  }
  const get = await isolated(t);
  for (const url of [summaryUrl, detailUrl]) {
    const response = await get(url);
    assert.equal(response.status, 503);
    const body = await response.json();
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'ARCHIVE_UNAVAILABLE');
    assert.doesNotMatch(JSON.stringify(body), /ENOENT|fusion-archive|[/\\]/);
  }
  assert.equal((await get('/api/health')).status, 200);
});

test('fusion: even a valid decision API bearer cannot substitute for the desktop session',async t=>{
  const token=require('node:crypto').randomUUID();
  const prior=process.env.PIPIXIA_DECISION_API_TOKEN;
  process.env.PIPIXIA_DECISION_API_TOKEN=token;
  t.after(()=>{
    if (prior===undefined) delete process.env.PIPIXIA_DECISION_API_TOKEN;
    else process.env.PIPIXIA_DECISION_API_TOKEN=prior;
  });
  const get=await isolated(t);
  for (const path of [summaryUrl,detailUrl]) {
    const result=await get(path,{authorization:'Bearer '+token});
    assert.equal(result.status,403);
    assert.equal((await result.json()).error.code,'INTERACTIVE_SESSION_REQUIRED');
  }
});
