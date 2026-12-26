'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { createPaperTrading } = require('../lib/paper-trading');

function fixture() {
  let clock = 1_800_000_000_000;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paper-trading-'));
  const trading = createPaperTrading({
    dbPath: path.join(dir, 'paper.db'),
    now: () => clock,
    maxQuoteAgeMs: 5000
  });
  return {
    trading,
    now: () => clock,
    advance: (ms) => { clock += ms; },
    close() {
      trading.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

test('paper order atomically updates cash, position and idempotent order', () => {
  const item = fixture();
  try {
    const input = {
      accountId: 'market-hub:cn',
      initialCash: 1000,
      clientOrderId: 'paper-order-0001',
      market: 'cn',
      symbol: '600000',
      side: 'BUY',
      budget: 100,
      slippageModel: 'research-zero-v0',
      feeModelVersion: 'research-zero-v0',
      quote: { price: 10, capturedAt: item.now(), source: 'mock' }
    };
    const preview = item.trading.previewOrder(input);
    const order = item.trading.confirmOrder(preview.confirmationToken);
    assert.equal(order.status, 'FILLED');
    const lostResponseReplay = item.trading.confirmOrder(preview.confirmationToken);
    assert.equal(lostResponseReplay.id, order.id);
    assert.equal(lostResponseReplay.idempotencyReplayed, true);
    assert.equal(order.shares, 10);
    const summary = item.trading.getSummary('market-hub:cn');
    assert.equal(summary.cash, 900);
    assert.equal(summary.positions[0].shares, 10);
    const auditDb = new Database(item.trading.dbPath, { readonly: true });
    const fill = auditDb.prepare('SELECT reference_price_e6,slippage_e6,trade_currency,fx_rate_e9 FROM paper_fills WHERE order_id=?').get(order.id);
    auditDb.close();
    assert.deepEqual(fill, {
      reference_price_e6: 10_000_000,
      slippage_e6: 0,
      trade_currency: 'CNY',
      fx_rate_e9: 1_000_000_000
    });

    const replayPreview = item.trading.previewOrder(input);
    const replay = item.trading.confirmOrder(replayPreview.confirmationToken);
    assert.equal(replay.id, order.id);
    assert.equal(replay.idempotencyReplayed, true);

    const conflict = item.trading.previewOrder({ ...input, shares: 5, budget: undefined });
    assert.throws(
      () => item.trading.confirmOrder(conflict.confirmationToken),
      (error) => error.code === 'IDEMPOTENCY_CONFLICT'
    );
  } finally {
    item.close();
  }
});

test('preview freezes quote, FX, slippage and fee components into the confirmed order', () => {
  const item = fixture();
  try {
    assert.throws(
      () => item.trading.previewOrder({
        accountId: 'market-hub:hk', initialCash: 10_000, clientOrderId: 'paper-order-hk-no-fx',
        market: 'hk', symbol: '00700', side: 'BUY', shares: 100, tradeCurrency: 'HKD',
        quote: { price: 10, currency: 'HKD', capturedAt: item.now(), source: 'provider-a' }
      }),
      (error) => error.code === 'FX_RATE_MISSING'
    );
    const preview = item.trading.previewOrder({
      accountId: 'market-hub:hk',
      initialCash: 10_000,
      clientOrderId: 'paper-order-hk-0001',
      market: 'hk',
      symbol: '00700',
      side: 'BUY',
      shares: 100,
      tradeCurrency: 'HKD',
      slippageBps: 10,
      quote: { price: 10, currency: 'HKD', capturedAt: item.now(), source: 'provider-a' },
      fxQuote: { from: 'HKD', to: 'CNY', rate: 0.9, capturedAt: item.now(), source: 'fx-a' }
    });
    assert.equal(preview.order.referencePrice, 10);
    assert.equal(preview.order.executionPrice, 10.01);
    assert.equal(preview.order.tradeCurrency, 'HKD');
    assert.equal(preview.order.fx.rate, 0.9);
    assert.ok(preview.order.fees > 0);
    assert.ok(preview.order.feeComponents.length >= 2);
    const order = item.trading.confirmOrder({
      confirmationToken: preview.confirmationToken,
      expectedAccountVersion: preview.order.accountVersion
    });
    assert.equal(order.executionPrice, preview.order.executionPrice);
    assert.equal(order.fees, preview.order.fees);
    assert.equal(order.baseAmount, preview.order.baseAmount);
    assert.ok(order.quoteId);
    assert.ok(order.fxQuoteId);
    const reconciled = item.trading.getOrderByClientId('market-hub:hk','paper-order-hk-0001');
    assert.equal(reconciled.id,order.id);
    assert.equal(reconciled.idempotencyReplayed,true);
    const cachedFxPreview = item.trading.previewOrder({
      accountId: 'market-hub:hk-cache', initialCash: 10_000, clientOrderId: 'paper-order-hk-cached-fx',
      market: 'HK', symbol: '00700', side: 'BUY', shares: 100, tradeCurrency: 'HKD',
      quote: { price: 10, currency: 'HKD', capturedAt: item.now(), source: 'provider-a' },
      fxQuote: { from: 'HKD', to: 'CNY', rate: 0.92, capturedAt: item.now() - 30_000, source: 'provider-fx' }
    });
    assert.equal(cachedFxPreview.order.fx.rate,0.92);
  } finally {
    item.close();
  }
});

test('buy budget is a hard base-currency cash-impact ceiling including fees', () => {
  const item = fixture();
  try {
    const baseInput = {
      accountId: 'market-hub:cn', initialCash: 2000, market: 'CN', symbol: '600000',
      side: 'BUY', lotSize: 100, slippageModel: 'research-zero-v0',
      quote: { price: 9.96, currency: 'CNY', capturedAt: item.now(), source: 'mock' }
    };
    assert.throws(
      () => item.trading.previewOrder({ ...baseInput, clientOrderId: 'budget-cap-order-0001', budget: 1000 }),
      (error) => error.code === 'INVALID_ARGUMENT'
    );
    const preview = item.trading.previewOrder({ ...baseInput, clientOrderId: 'budget-cap-order-0002', budget: 1001 });
    assert.equal(preview.order.shares,100);
    assert.equal(preview.order.grossAmount,996);
    assert.equal(preview.order.fees,5);
    assert.equal(preview.order.baseAmount,1001);
    assert.ok(preview.order.baseAmount <= 1001);
  } finally {
    item.close();
  }
});

test('confirmation rejects a persisted frozen-cost payload that no longer matches its hash', () => {
  const item = fixture();
  try {
    const preview = item.trading.previewOrder({
      accountId: 'market-hub:cn', initialCash: 1000, clientOrderId: 'tamper-order-0001',
      market: 'cn', symbol: '600000', side: 'BUY', shares: 1,
      slippageModel: 'research-zero-v0', feeModelVersion: 'research-zero-v0',
      quote: { price: 10, capturedAt: item.now(), source: 'mock' }
    });
    const tamper = new Database(item.trading.dbPath);
    const row = tamper.prepare(`SELECT token_hash,request_json FROM paper_confirmations WHERE status='PREVIEWED'`).get();
    const payload = JSON.parse(row.request_json);
    payload.baseAmountE6 += 1;
    tamper.prepare('UPDATE paper_confirmations SET request_json=? WHERE token_hash=?').run(JSON.stringify(payload),row.token_hash);
    tamper.close();
    assert.throws(
      () => item.trading.confirmOrder(preview.confirmationToken),
      (error) => error.code === 'DATA_INTEGRITY_ERROR'
    );
  } finally {
    item.close();
  }
});

test('account version is bound to confirmation and reset is versioned and idempotent', () => {
  const item = fixture();
  try {
    const common = {
      accountId: 'market-hub:cn', initialCash: 1000, market: 'cn', symbol: '600000',
      side: 'BUY', shares: 1, slippageModel: 'research-zero-v0', feeModelVersion: 'research-zero-v0',
      quote: { price: 10, capturedAt: item.now(), source: 'mock' }
    };
    const first = item.trading.previewOrder({ ...common, clientOrderId: 'version-order-0001' });
    const second = item.trading.previewOrder({ ...common, clientOrderId: 'version-order-0002' });
    item.trading.confirmOrder(second.confirmationToken);
    assert.throws(
      () => item.trading.confirmOrder(first.confirmationToken),
      (error) => error.code === 'VERSION_CONFLICT'
    );
    const before = item.trading.getSummary('market-hub:cn');
    const resetInput = {
      accountId: 'market-hub:cn', expectedAccountId: before.accountEntityId,
      expectedVersion: before.version, initialCash: 2000, resetId: 'reset-order-0001'
    };
    const reset = item.trading.resetAccount(resetInput);
    assert.equal(reset.initialCash,2000);
    assert.notEqual(reset.accountEntityId,before.accountEntityId);
    const replay = item.trading.resetAccount(resetInput);
    assert.equal(replay.accountEntityId,reset.accountEntityId);
    assert.equal(replay.idempotencyReplayed,true);
    assert.throws(
      () => item.trading.resetAccount({ ...resetInput, resetId: 'reset-order-0002' }),
      (error) => error.code === 'VERSION_CONFLICT'
    );
  } finally {
    item.close();
  }
});

test('mark to market returns fresh, partial and stale coverage without using average cost as a quote', () => {
  const item = fixture();
  try {
    for (const [symbol,id] of [['600000','valuation-order-0001'],['000001','valuation-order-0002']]) {
      item.trading.executeOrder({
        accountId: 'market-hub:cn', initialCash: 1000, clientOrderId: id,
        market: 'cn', symbol, side: 'BUY', shares: 10,
        slippageModel: 'research-zero-v0', feeModelVersion: 'research-zero-v0',
        quote: { price: 10, capturedAt: item.now(), source: 'mock' }
      });
    }
    const partial = item.trading.valueAccount('market-hub:cn', {
      quotes: [{ market: 'CN', symbol: '600000', price: 12, currency: 'CNY', capturedAt: item.now(), source: 'provider-a' }]
    });
    assert.equal(partial.status,'PARTIAL');
    assert.equal(partial.coveragePct,50);
    assert.equal(partial.positions.length,1);
    assert.deepEqual(partial.missingSymbols,[{ market: 'CN', symbol: '000001', reason: 'QUOTE_MISSING' }]);
    const fresh = item.trading.valueAccount('market-hub:cn', {
      persist: true,
      quotes: [
        { market: 'CN', symbol: '600000', price: 12, currency: 'CNY', capturedAt: item.now(), source: 'provider-a' },
        { market: 'CN', symbol: '000001', price: 11, currency: 'CNY', capturedAt: item.now(), source: 'provider-a' }
      ]
    });
    assert.equal(fresh.status,'FRESH');
    assert.equal(fresh.marketValue,230);
    assert.equal(fresh.equity,1030);
    assert.equal(fresh.unrealizedPnl,30);
    assert.ok(fresh.snapshotId);
    assert.equal(item.trading.getSummary('market-hub:cn').valuation.status,'FRESH');
    item.trading.executeOrder({
      accountId: 'market-hub:cn', initialCash: 1000, clientOrderId: 'valuation-order-0003',
      market: 'cn', symbol: '600000', side: 'BUY', shares: 1,
      slippageModel: 'research-zero-v0', feeModelVersion: 'research-zero-v0',
      quote: { price: 10, capturedAt: item.now(), source: 'mock' }
    });
    assert.equal(item.trading.getSummary('market-hub:cn').valuation,null);
    item.advance(6000);
    const stale = item.trading.valueAccount('market-hub:cn', {
      quotes: [
        { market: 'CN', symbol: '600000', price: 12, currency: 'CNY', capturedAt: item.now() - 6000, source: 'provider-a' },
        { market: 'CN', symbol: '000001', price: 11, currency: 'CNY', capturedAt: item.now() - 6000, source: 'provider-a' }
      ]
    });
    assert.equal(stale.status,'STALE');
    const mixedFreshness = item.trading.valueAccount('market-hub:cn', {
      quotes: [
        { market: 'CN', symbol: '600000', price: 12, currency: 'CNY', capturedAt: item.now(), source: 'provider-a' },
        { market: 'CN', symbol: '000001', price: 11, currency: 'CNY', capturedAt: item.now() - 6000, source: 'provider-a' }
      ]
    });
    assert.equal(mixedFreshness.status,'STALE');
    assert.equal(mixedFreshness.coveragePct,100);
  } finally {
    item.close();
  }
});

test('incremental migration preserves legacy cash as the v3 base-currency balance', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'paper-trading-migration-'));
  const dbPath = path.join(dir,'paper.db');
  const legacy = new Database(dbPath);
  legacy.exec(`
    CREATE TABLE paper_accounts(
      id TEXT PRIMARY KEY,alias TEXT NOT NULL,base_currency TEXT NOT NULL,
      initial_cash_e6 INTEGER NOT NULL,cash_e6 INTEGER NOT NULL,version INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,archived_at INTEGER
    );
    CREATE TABLE paper_account_aliases(alias TEXT PRIMARY KEY,account_id TEXT NOT NULL REFERENCES paper_accounts(id));
    INSERT INTO paper_accounts VALUES('legacy@1','legacy','CNY',1000000000,750000000,2,1,1,NULL);
    INSERT INTO paper_account_aliases VALUES('legacy','legacy@1');
  `);
  legacy.close();
  const trading = createPaperTrading({ dbPath, now: () => 1_800_000_000_000 });
  try {
    const summary = trading.getSummary('legacy');
    assert.equal(summary.cash,750);
    assert.deepEqual(summary.balances.map(({ currency,available }) => ({ currency,available })),[{ currency: 'CNY', available: 750 }]);
    const verify = new Database(dbPath,{ readonly: true });
    assert.equal(verify.prepare(`SELECT COUNT(*) AS count FROM schema_migrations WHERE version='003-paper-ledger-v3'`).get().count,1);
    verify.close();
  } finally {
    trading.close();
    fs.rmSync(dir,{ recursive: true, force: true });
  }
});

test('paper confirmation expiry is persisted and cannot be replayed', () => {
  const item = fixture();
  try {
    const preview = item.trading.previewOrder({
      accountId: 'market-hub:cn',
      initialCash: 1000,
      clientOrderId: 'paper-order-0003',
      market: 'cn',
      symbol: '600000',
      side: 'BUY',
      budget: 100,
      quote: { price: 10, capturedAt: item.now(), source: 'mock' }
    });
    item.advance(31_000);
    assert.throws(
      () => item.trading.confirmOrder(preview.confirmationToken),
      (error) => error.code === 'CONFIRMATION_EXPIRED'
    );
    assert.throws(
      () => item.trading.confirmOrder(preview.confirmationToken),
      (error) => error.code === 'CONFIRMATION_EXPIRED'
    );
  } finally {
    item.close();
  }
});

test('paper trading rejects stale quotes and archives account on reset', () => {
  const item = fixture();
  try {
    item.advance(6000);
    assert.throws(
      () => item.trading.previewOrder({
        accountId: 'market-hub:hk',
        initialCash: 1000,
        clientOrderId: 'paper-order-0002',
        market: 'hk',
        symbol: '00700',
        side: 'BUY',
        budget: 100,
        quote: { price: 10, capturedAt: item.now() - 6000, source: 'mock' }
      }),
      (error) => error.code === 'QUOTE_STALE'
    );
    item.trading.ensureAccount({ accountId: 'market-hub:hk', initialCash: 1000 });
    const reset = item.trading.resetAccount({ accountId: 'market-hub:hk', initialCash: 2000 });
    assert.equal(reset.cash, 2000);
    assert.equal(reset.initialCash, 2000);
  } finally {
    item.close();
  }
});
