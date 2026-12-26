'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const Database = require('better-sqlite3');
const { start } = require('../server');

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apac-v5-http-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
async function serve(t, options) {
  const system = await start({ port: 0, legacy: false, warmBridge: false, dataMode: 'live', ...options });
  let stopped = false;
  async function stop() { if (!stopped) { stopped = true; await system.stop(); } }
  const base = 'http://127.0.0.1:' + system.server.address().port;
  const cookie = (await fetch(base)).headers.get('set-cookie').split(';')[0];
  const csrf = (await (await fetch(base + '/api/decision/session', { headers: { Cookie: cookie, Referer: base + '/' } })).json()).data.csrfToken;
  async function send(route, body, key = randomUUID(), headers = {}) {
    const res = await fetch(base + '/api/market-data/' + route, {
      method: body ? 'POST' : 'GET',
      headers: { Cookie: cookie, Origin: base, 'Content-Type': 'application/json', 'X-CSRF-Token': csrf, 'Idempotency-Key': key, ...headers },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, ...(await res.json()) };
  }
  return { base, send, stop };
}
function economicSnapshot(root) {
  const db = new Database(path.join(root, 'paper_trading.db'), { readonly: true });
  try {
    return ['paper_cash_balances','paper_accounts','paper_orders','paper_fills','paper_positions','paper_ledger','decision_audit_events']
      .map(table => db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all());
  } finally { db.close(); }
}
const hk = { mode: 'hk', symbol: '00700' };
const chart = (symbol, currency, now, range) => ({ chart: { result: [{
  meta: { symbol, currency, instrumentType: 'EQUITY', exchangeName: 'HKG', exchangeTimezoneName: 'Asia/Hong_Kong', regularMarketTime: Math.floor(now / 1000), regularMarketPrice: 360, shortName: 'Tencent', dataGranularity: range },
  timestamp: [Math.floor(now / 1000) - 86400, Math.floor(now / 1000)],
  indicators: { quote: [{ open: [355,356], high: [360,362], low: [350,351], close: [355,360], volume: [0,null] }] },
}], error: null } });

test('data-center HTTP reads stay local, protected writes do not change the paper ledger, restore stays offline', async t => {
  const root = temp(t);
  let requests = 0, offline = false;
  const now = Date.UTC(2026, 10, 18, 6, 5, 0);
  const fetcher = async url => {
    requests++;
    if (offline) return new Response('', { status: 429 });
    return Response.json(chart('0700.HK', 'HKD', now - 5000, new URL(url).searchParams.get('interval')));
  };
  const opts = { dataRoot: root, marketDataNow: () => now, marketDataFetch: fetcher };
  const run = await serve(t, opts);
  let restored;
  try {
    const before = economicSnapshot(root);
    assert.equal((await fetch(run.base + '/api/market-data/catalog')).status, 401);
    assert.equal((await run.send('status')).data?.enabled, true);
    assert.equal((await run.send('catalog?mode=hk&q=00700')).data?.total, 1);
    const page = await run.send('catalog?mode=fusion&limit=2&offset=1');
    assert.equal(page.status,200,JSON.stringify(page));
    assert.equal(page.data.items.length,2);
    assert.equal((await run.send('detail?mode=hk&symbol=00700')).data?.quote, null);
    assert.equal(requests, 0);
    const sync = { ...hk, kind:'quote' };
    assert.equal((await run.send('sync', sync, randomUUID(), { 'X-CSRF-Token': '' })).status, 403);
    assert.equal((await run.send('sync', sync, '')).status, 400);
    assert.equal((await run.send('sync', { ...sync, price: 1 })).status, 400);
    assert.equal((await run.send('sync', { ...hk, kind: 'order' })).status, 400);
    assert.equal((await run.send('catalog?limit=10000')).status, 400);
    assert.equal((await run.send('catalog?mode=cn&mode=hk')).status, 400);
    assert.equal(requests, 0);
    const key = randomUUID();
    const written = await run.send('sync', sync, key);
    assert.equal(written.status, 200, JSON.stringify(written));
    assert.equal(written.data.quote.capturedAt, now - 5000);
    assert.equal(written.data.quote.freshness, 'FRESH');
    const h = await run.send('sync', { ...hk, kind:'history' });
    assert.equal(h.status, 200, JSON.stringify(h));
    assert.equal(h.data.history.count, 2);
    assert.equal(h.data.history.missingVolumeCount, 1);
    assert.equal(requests, 2);
    assert.equal((await run.send('sync', { ...hk, kind:'history' }, key)).status, 409);
    offline = true;
    const failure = await run.send('sync', { ...hk, kind:'history' });
    assert.equal(failure.status, 429, JSON.stringify(failure));
    const failedDetail = (await run.send('detail?mode=hk&symbol=00700')).data;
    assert.equal(failedDetail.history.id, h.data.history.id);
    assert.equal(failedDetail.attempts.history.ok, false);
    assert.deepEqual(economicSnapshot(root), before);
    await run.stop();
    // Restore a cold copy in a new location, never over the original.
    const dest = temp(t);
    fs.cpSync(root, dest, { recursive:true });
    restored = await serve(t, { ...opts, dataRoot:dest, marketDataNow: () => now + 61000 });
    const detail = await restored.send('detail?mode=hk&symbol=00700');
    assert.equal(detail.data.quote.freshness, 'STALE');
    assert.equal(detail.data.history.id, h.data.history.id);
    assert.equal((await restored.send('sync', sync, key)).status, 200);
    assert.equal(requests, 3);
    assert.deepEqual(economicSnapshot(dest), before);
  } finally { await run.stop(); await restored?.stop(); }
});

test('unknown stock requires identity-verified admission, never an implicit catalog addition', async t => {
  const root = temp(t);
  let symbol = '0700.HK', requests = 0;
  const time = Date.now() - 3000;
  const run = await serve(t, { dataRoot: root, marketDataFetch: async () => {
    requests++;
    return Response.json(chart(symbol,'HKD',time,'1m'));
  } });
  try {
    const target = { mode:'hk',symbol:'00005' };
    assert.equal((await run.send('sync',{ ...target,kind:'quote' })).status,404);
    assert.equal(requests,0);
    assert.equal((await run.send('verify',target)).ok,false);
    assert.equal((await run.send('catalog?q=00005')).data.total,0);
    symbol = '0005.HK';
    const added = await run.send('verify',target);
    assert.equal(added.status,200, JSON.stringify(added));
    assert.equal(added.data.instrument.origin,'verified');
    assert.equal(added.data.instrument.symbol,'00005');
    assert.equal((await run.send('catalog?q=0005.HK')).data.total,1);
    assert.equal(requests,2);
  } finally { await run.stop(); }
});

test('two upstream slots, same-work coalescing, in-flight keys bound to request, no retry on replay', async t => {
  const root = temp(t);
  let requests = 0, openGate, notifyBoth;
  const both = new Promise(resolve => { notifyBoth = resolve; });
  const gate = new Promise(resolve => { openGate = resolve; });
  const run = await serve(t, { dataRoot: root, marketDataFetch: async url => {
    requests++;
    if (requests === 2) notifyBoth();
    await gate;
    return Response.json(chart(decodeURIComponent(new URL(url).pathname.split('/').pop()),'HKD',Date.now()-3000,'1m'));
  } });
  try {
    const firstKey = randomUUID();
    const a = run.send('sync',{...hk,kind:'quote'},firstKey);
    const b = run.send('sync',{mode:'hk',symbol:'09988',kind:'quote'});
    const timeout = AbortSignal.timeout(2500);
    await Promise.race([both,new Promise((_,reject) => timeout.addEventListener('abort', () => reject(new Error('two concurrent upstreams never started')), {once:true}))]);
    const c = run.send('sync',{...hk,kind:'quote'});
    assert.equal((await run.send('sync',{mode:'hk',symbol:'03690',kind:'quote'},firstKey)).status,409);
    assert.equal((await run.send('sync',{mode:'hk',symbol:'03690',kind:'quote'})).status,429);
    openGate();
    for (const result of await Promise.all([a,b,c])) assert.equal(result.status,200,JSON.stringify(result));
    assert.equal(requests,2);
    assert.equal((await run.send('sync',{...hk,kind:'quote'},firstKey)).status,200);
    assert.equal(requests,2);
    const stats = (await run.send('status')).data.metrics;
    assert.equal(stats.upstreamRequests,2);
    assert.ok(stats.coalescedRequests >= 1);
    assert.ok(stats.upstreamWaitMs >= 0);
  } finally { openGate(); await run.stop(); }
});

test('feature disabled does not create a research DB, old workbench is reachable', async t => {
  const root = temp(t);
  const run = await serve(t,{ dataRoot:root,marketDataEnabled:false });
  try {
    assert.equal((await run.send('status')).data?.enabled,false);
    assert.equal((await run.send('catalog')).status,404);
    assert.equal(fs.existsSync(path.join(root,'market_data.db')),false);
    assert.equal((await fetch(run.base)).status,200);
  } finally { await run.stop(); }
});

test('failed snapshot writes retain previous quote and publish a sanitized failed attempt when DB permits', async t => {
  const root = temp(t);
  let now = Date.now();
  const run = await serve(t,{dataRoot:root,marketDataNow:()=>now,marketDataFetch:async()=>Response.json(chart('0700.HK','HKD',now-1000,'1m'))});
  try {
    const initial = await run.send('sync',{...hk,kind:'quote'});
    assert.equal(initial.status,200);
    const db = new Database(path.join(root,'market_data.db'));
    try {
      db.exec("CREATE TRIGGER test_quote_write_fault BEFORE INSERT ON md_quotes BEGIN SELECT RAISE(ABORT,'private diagnostic detail'); END");
    } finally { db.close(); }
    now += 5000;
    const error = await run.send('sync',{...hk,kind:'quote'});
    assert.equal(error.status,503);
    assert.doesNotMatch(JSON.stringify(error),/private diagnostic/);
    const read = await run.send('detail?mode=hk&symbol=00700');
    assert.equal(read.data.quote.capturedAt,initial.data.quote.capturedAt);
    assert.equal(read.data.attempts.quote.code,'STORAGE_ERROR');
    assert.equal(read.data.attempts.quote.lastSuccessAt,initial.data.attempts.quote.at);
  } finally { await run.stop(); }
});
test('demo generation is not measured as external provider traffic', async t => {
  const root = temp(t);
  const run = await serve(t,{dataRoot:root,dataMode:'demo'});
  try {
    assert.equal((await run.send('sync',{...hk,kind:'quote'})).status,200);
    const {metrics} = (await run.send('status')).data;
    assert.equal(metrics.upstreamRequests,0);
    assert.equal(metrics.upstreamWaitMs,0);
  } finally { await run.stop(); }
});
