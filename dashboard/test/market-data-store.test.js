'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, rmdirSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createMarketDataStore } = require('../lib/market-data-store');
const { resolveStock } = require('../lib/market-data-source');

const time = Date.UTC(2026, 10, 18, 5);
const stock = () => resolveStock('hk', '00700');
const quote = (instrument, overrides = {}) => ({
  mode: instrument.mode, symbol: instrument.symbol, providerSymbol: instrument.providerSymbol,
  currency: instrument.currency, price: 408, source: 'Yahoo', capturedAt: time, ...overrides,
});
const bar = (date, close, volume = null) => ({ date, open: close, high: close + 1, low: close - 1, close, volume });
const history = (instrument, bars, extra = {}) => ({
  mode: instrument.mode, symbol: instrument.symbol, providerSymbol: instrument.providerSymbol,
  currency: instrument.currency, source: 'Yahoo', interval: '1d', priceBasis: 'provider-ohlc', bars, ...extra,
});
function fixture(t, dataMode = 'live') {
  const db = new Database(':memory:');
  t.after(() => db.close());
  let tick = time;
  const store = createMarketDataStore({ db, dataMode, now: () => tick });
  return { db, store, clock: (v) => { tick = v; } };
}

test('directory seeds four markets without quotes; search aliases and names, page deterministically', (t) => {
  const { store } = fixture(t);
  const all = store.list();
  assert.equal(all.total, 16);
  assert.equal(all.dataMode, 'live');
  assert.ok(all.items.every(i => i.origin === 'seed' && i.type === 'stock'));
  for (const mode of ['cn', 'hk', 'jp', 'kr']) assert.equal(store.list({ mode }).total, 4);
  for (const q of ['0700.hk', '700', '00700.HK', '腾讯']) {
    assert.deepEqual(store.list({ mode: 'hk', q }).items.map(i => i.id), [stock().id], q);
  }
  assert.equal(store.list({ q: '%' }).total, 0);
  const one = store.list({ limit: 9, offset: 0 });
  const two = store.list({ limit: 9, offset: 9 });
  assert.deepEqual(one.items.concat(two.items), all.items);
  assert.equal(one.limit, 9);
  assert.equal(two.offset, 9);
  assert.equal(two.total, 16);
  assert.equal(store.list({ mode: 'fusion' }).total, 16);
  assert.throws(() => store.list({ limit: 1000 }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => store.list({ offset: -1 }), { code: 'INVALID_ARGUMENT' });
  assert.deepEqual(store.detail(stock().id), {
    instrument: store.list({ q: '腾讯' }).items[0], quote: null, history: null,
    attempts: { quote: null, history: null }, dataMode: 'live',
  });
  assert.equal(store.detail('not-in-catalog'), null);
});

test('verification alone enrolls a new local stock; mode, exchange and currency must match', (t) => {
  const { store } = fixture(t);
  const kospi = resolveStock('kr', '247540.KS');
  const kosdaq = resolveStock('kr', '247540.KQ');
  for (const i of [kospi, kosdaq]) {
    assert.throws(() => store.saveQuote(i, quote(i), time), { code: 'INSTRUMENT_NOT_FOUND' });
    store.recordFailure(i, 'quote', { code: 'PROVIDER_TIMEOUT', message: '超时' }, time);
    assert.equal(store.detail(i.id), null);
    assert.throws(() => store.saveQuote(i, quote(i, { currency: 'HKD' }), time, { allowInsert: true }), { code: 'IDENTITY_MISMATCH' });
    assert.throws(() => store.saveQuote(i, quote(i, { providerSymbol: '000660.KS' }), time, { allowInsert: true }), { code: 'IDENTITY_MISMATCH' });
    assert.throws(() => store.saveQuote(i, quote(i, { providerSymbol: undefined }), time, { allowInsert: true }), { code: 'IDENTITY_MISMATCH' });
    assert.equal(store.detail(i.id), null);
    store.saveQuote(i, quote(i, { name: '新标的' }), time, { allowInsert: true });
    assert.equal(store.detail(i.id).instrument.origin, 'verified');
    assert.equal(store.detail(i.id).instrument.name, '新标的');
  }
  assert.equal(store.list({ mode: 'kr', q: '247540' }).total, 2);
  assert.equal(store.list().total, 18);
  for (const i of [resolveStock('cn', '000001.SZ'), resolveStock('kr', '000001.KS')]) {
    store.saveQuote(i, quote(i), time, { allowInsert: true });
  }
  assert.equal(store.list({ q: '000001' }).total, 2, 'same numeric code does not merge across markets');
  assert.throws(() => store.list({ mode: 'unknown' }), { code: 'INVALID_ARGUMENT' });
});

test('quote timestamps never roll back, freshness is read-time, and failures do not erase a good quote', (t) => {
  const { store, clock } = fixture(t);
  const i = stock();
  store.saveQuote(i, quote(i, { receivedAt: time + 2, returnedProviderSymbol: '00700.HK' }), time + 5);
  clock(time + 60_000);
  const expected = { source: 'Yahoo', currency: 'HKD', price: 408, capturedAt: time, receivedAt: time + 2, freshness: 'FRESH', returnedProviderSymbol: '00700.HK' };
  assert.deepEqual(store.detail(i.id).quote, expected);
  assert.equal(store.detail(i.id).attempts.quote.at, time + 5);
  clock(time - 1);
  assert.equal(store.detail(i.id).quote.freshness, 'STALE', 'local clock rollback cannot make a future timestamp fresh');
  clock(time + 60_001);
  store.saveQuote(i, quote(i, { receivedAt: time + 59_000, returnedProviderSymbol: '0700.HK' }), time + 60_001);
  assert.deepEqual(store.detail(i.id).quote, { ...expected, freshness: 'STALE' });
  assert.deepEqual(store.detail(i.id).attempts.quote, { ok: true, at: time + 60_001, lastSuccessAt: time + 60_001 });
  for (const [patch, code] of [
    [{ capturedAt: time - 1 }, 'OUTDATED_QUOTE'], [{ price: 409 }, 'OUTDATED_QUOTE'],
    [{ capturedAt: time + 90_000 }, 'INVALID_QUOTE'], [{ price: 0 }, 'INVALID_QUOTE'],
    [{ receivedAt: time - 1 }, 'INVALID_QUOTE'], [{ receivedAt: time + 60_002 }, 'INVALID_QUOTE'],
    [{ returnedProviderSymbol: '00005.HK' }, 'IDENTITY_MISMATCH'],
  ]) assert.throws(() => store.saveQuote(i, quote(i, patch), time + 60_001), { code });
  store.recordFailure(i, 'quote', { code: 'PROVIDER_TIMEOUT', message: '稍后重试' }, time + 70_000);
  store.recordFailure(i, 'quote', { code: 'EARLIER', message: 'earlier' }, time + 65_000);
  assert.deepEqual(store.detail(i.id).attempts.quote, { ok: false, at: time + 70_000, lastSuccessAt: time + 60_001, code: 'PROVIDER_TIMEOUT', message: '稍后重试' });
  assert.deepEqual(store.detail(i.id).quote, { ...expected, freshness: 'STALE' });
});

test('history hashes normalized rows, rotates A → B → A → C and retains two versions per series', (t) => {
  const { db, store } = fixture(t);
  const i = stock();
  const a = bar('2026-11-16', 400), b = bar('2026-11-17', 403, 0), c = bar('2026-11-18', 401);
  const save = (rows, at, extra) => {
    store.saveHistory(i, history(i, rows, extra), time + at);
    return store.detail(i.id).history;
  };
  const A = save([b, a, a], 1, { returnedProviderSymbol: '700.HK', receivedAt: time });
  assert.deepEqual(A, {
    id: A.id, source: 'Yahoo', interval: '1d', priceBasis: 'provider-ohlc',
    bars: [a, b], receivedAt: time, returnedProviderSymbol: '700.HK', startDate: a.date, endDate: b.date, count: 2, missingVolumeCount: 1,
  });
  assert.equal(store.detail(i.id).attempts.history.at, time + 1);
  const B = save([c], 2);
  assert.notEqual(A.id, B.id);
  assert.deepEqual(save([a, b], 3, { returnedProviderSymbol: '0700.HK', receivedAt: time + 2 }), A);
  assert.equal(store.detail(i.id).attempts.history.at, time + 3);
  const C = save([a, c], 4);
  assert.deepEqual(db.prepare('SELECT id FROM md_history ORDER BY id').all().map(r => r.id), [A.id, C.id].sort());
  const other = save([a, b], 5, { priceBasis: 'separate-basis' });
  assert.notEqual(other.id, A.id);
  assert.equal(db.prepare('SELECT count(*) AS n FROM md_history').get().n, 3);
  for (const rows of [[], [a, { ...a, high: 407 }], [a, { ...c, low: 0 }], [a, { ...c, high: 399 }]]) {
    assert.throws(() => save(rows, 6), { code: 'INVALID_HISTORY' });
    assert.deepEqual(store.detail(i.id).history, other);
  }
  store.recordFailure(i, 'history', { code: 'RATE_LIMITED', message: '稍后重试' }, time + 7);
  assert.equal(store.detail(i.id).history.id, other.id);
  assert.equal(store.detail(i.id).attempts.history.ok, false);
  assert.equal(store.detail(i.id).attempts.history.lastSuccessAt, time + 5);
  save([a, b], 8, { priceBasis: 'separate-basis' });
  store.recordFailure(i, 'history', { code: 'RATE_LIMITED', message: '稍后重试' }, time + 9);
  assert.equal(store.detail(i.id).history.receivedAt, time + 5);
  assert.equal(store.detail(i.id).attempts.history.lastSuccessAt, time + 8);
});

test('early development databases backfill provable successes without inventing lost times', (t) => {
  const { db, store } = fixture(t);
  const i = stock(), failedOnly = resolveStock('jp', '7203.T');
  const failure = { code: 'RATE_LIMITED', message: '稍后重试' };
  store.saveQuote(i, quote(i), time);
  store.saveQuote(i, quote(i), time + 1);
  store.recordFailure(i, 'quote', failure, time + 2);
  store.saveHistory(i, history(i, [bar('2026-11-17', 400)]), time);
  store.saveHistory(i, history(i, [bar('2026-11-17', 400)]), time + 1);
  store.recordFailure(failedOnly, 'history', failure, time);
  db.exec('ALTER TABLE md_attempts DROP COLUMN last_success_at');
  db.exec('ALTER TABLE md_quotes DROP COLUMN returned_provider_symbol; ALTER TABLE md_history DROP COLUMN returned_provider_symbol');
  for (let attempt = 0; attempt < 2; attempt++) {
    const migrated = createMarketDataStore({ db, dataMode: 'live', now: () => time });
    assert.equal(migrated.detail(i.id).attempts.quote.lastSuccessAt, time, 'only the first reception remains provable');
    assert.equal(migrated.detail(i.id).attempts.history.lastSuccessAt, time + 1, 'latest attempt succeeded');
    assert.equal(migrated.detail(failedOnly.id).attempts.history.lastSuccessAt, null);
    assert.equal(migrated.detail(i.id).quote.returnedProviderSymbol, null);
    assert.equal(migrated.detail(i.id).history.returnedProviderSymbol, null);
  }
});

test('an attempt-write failure rolls quote, verification, and history back with it', (t) => {
  const { db, store } = fixture(t);
  const i = stock(), newStock = resolveStock('hk', '00005');
  db.exec("CREATE TRIGGER simulate_full_disk BEFORE INSERT ON md_attempts BEGIN SELECT RAISE(ABORT,'fixture disk error'); END");
  assert.throws(() => store.saveQuote(i, quote(i), time), /fixture disk error/);
  assert.throws(() => store.saveQuote(newStock, quote(newStock), time, { allowInsert: true }), /fixture disk error/);
  assert.throws(() => store.saveHistory(i, history(i, [bar('2026-11-16', 400)]), time), /fixture disk error/);
  assert.equal(store.detail(i.id).quote, null);
  assert.equal(store.detail(i.id).history, null);
  assert.equal(store.detail(newStock.id), null);
});

test('mode marker rejects accidental cross-open; demo never writes a live success', (t) => {
  const { db, store } = fixture(t, 'demo');
  const live = fixture(t).store, i = stock();
  assert.throws(() => createMarketDataStore({ db, dataMode: 'live' }), { code: 'DATA_MODE_MISMATCH' });
  assert.throws(() => store.saveQuote(i, quote(i), time), { code: 'DATA_MODE_MISMATCH' });
  const demoQuote = quote(i, { source: 'DEMO', returnedProviderSymbol: i.providerSymbol });
  assert.throws(() => live.saveQuote(i, demoQuote, time), { code: 'DATA_MODE_MISMATCH' });
  store.saveQuote(i, demoQuote, time, { allowInsert: true });
  assert.equal(store.detail(i.id).quote.freshness, 'DEMO');
  assert.equal(store.detail(i.id).quote.returnedProviderSymbol, null);
  assert.equal(store.detail(i.id).instrument.origin, 'seed');
  assert.equal(live.detail(i.id).quote, null);

  // Even a directly supplied synthetic fixture can only be labelled demo, never verified.
  const added = resolveStock('hk', '00005');
  store.saveQuote(added, quote(added, { source: 'DEMO' }), time, { allowInsert: true });
  assert.equal(store.detail(added.id).instrument.origin, 'demo');
  assert.equal(live.detail(added.id), null);
});

test('restart and backup/restore retain successes, failures and first idempotency receipt offline', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'md-store-test-'));
  const database = path.join(dir, 'market_data.db'), backup = path.join(dir, 'restored.db');
  t.after(() => { for (const f of [database, backup]) rmSync(f, { force: true }); rmdirSync(dir); });
  const i = stock(), receipt = { status: 200, body: { instrumentId: i.id, kind: 'quote' } };
  const failure = { code: 'RATE_LIMITED', message: '稍后重试' };
  let expected;
  const db = new Database(database);
  try {
    const store = createMarketDataStore({ db, dataMode: 'live', now: () => time });
    store.saveQuote(i, quote(i), time);
    store.saveHistory(i, history(i, [bar('2026-11-16', 400)]), time);
    store.recordFailure(i, 'history', failure, time + 1);
    expected = store.detail(i.id);
    assert.equal(store.replay('action-1', 'fingerprint'), null);
    store.remember('action-1', 'fingerprint', receipt);
    store.remember('action-1', 'fingerprint', { status: 404, body: { error: 'must not replace' } });
    assert.throws(() => store.remember('action-1', 'different', receipt), { code: 'IDEMPOTENCY_CONFLICT' });
    assert.throws(() => store.remember('oversize', 'fingerprint', { status: 200, body: { bars: 'x'.repeat(5000) } }), { code: 'INVALID_ARGUMENT' });
    await db.backup(backup);
  } finally { db.close(); }
  for (const file of [database, backup]) {
    const reopened = new Database(file, { fileMustExist: true });
    try {
      const s = createMarketDataStore({ db: reopened, dataMode: 'live', now: () => time });
      assert.deepEqual(s.detail(i.id), expected);
      assert.deepEqual(s.replay('action-1', 'fingerprint'), receipt);
      assert.throws(() => s.replay('action-1', 'different'), { code: 'IDEMPOTENCY_CONFLICT' });
    } finally { reopened.close(); }
  }
});
