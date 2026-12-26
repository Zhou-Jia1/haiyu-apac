'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { createPaperTrading } = require('../lib/paper-trading');
const { registerPaperTradingRoutes } = require('../server/routes/paper');

test('paper v3 routes freeze costs, reconcile unknown outcomes, value, and reset with CAS', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paper-routes-'));
  const paperTrading = createPaperTrading({ dbPath: path.join(dir, 'paper.db'), maxQuoteAgeMs: 5000 });
  const app = express();
  app.use(express.json());
  registerPaperTradingRoutes(app, {
    paperTrading,
    quoteProvider: async (mode, symbol) => {
      const explicitMarket = symbol.endsWith('.HK') ? 'HK'
        : symbol.endsWith('.T') ? 'JP'
          : /\.(?:KS|KQ)$/.test(symbol) ? 'KR'
            : mode.toUpperCase();
      const currency = symbol === '00005' ? null
        : symbol === '00941' ? 'JPY'
          : ({ CN: 'CNY', HK: 'HKD', JP: 'JPY', KR: 'KRW' }[explicitMarket] || null);
      const providerSymbol = symbol === '00066'
        ? '0700.HK'
        : explicitMarket === 'HK' && /^\d+$/.test(symbol)
          ? `${String(Number(symbol)).padStart(4, '0')}.HK`
          : symbol;
      return {
        symbol,
        providerSymbol,
        market: explicitMarket,
        exchange: { CN: 'SSE', HK: 'HKG', JP: 'JPX', KR: 'KSC' }[explicitMarket],
        currency,
        price: 10,
        provider: 'route-test-quote',
        capturedAt: Date.now(),
        stale: false
      };
    },
    fxProvider: async (from, to) => ({ from, to, rate: 0.92, capturedAt: Date.now(), source: 'route-test-fx' }),
    instrumentProvider: (mode, symbol) => {
      const resolved = mode === 'fusion'
        ? (symbol.endsWith('.HK') ? 'hk' : symbol.endsWith('.T') ? 'jp' : /\.(?:KS|KQ)$/.test(symbol) ? 'kr' : 'cn')
        : mode;
      return {
        market: resolved.toUpperCase(),
        tradeCurrency: { cn: 'CNY', hk: 'HKD', jp: 'JPY', kr: 'KRW' }[resolved],
        lotSize: resolved === 'kr' ? 1 : 100,
        tickSize: ['jp', 'kr'].includes(resolved) ? 1 : resolved === 'cn' ? 0.01 : 0.001
      };
    }
  });
  const server = await new Promise((resolve) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    const rejectedQuotes = [
      { key: 'route-cross-market-hk-0001', body: { mode: 'hk', symbol: '7203.T', side: 'BUY', budget: 2000 } },
      { key: 'route-cross-market-jp-0001', body: { mode: 'jp', symbol: '0700.HK', side: 'BUY', budget: 2000 } },
      { key: 'route-missing-currency-0001', body: { mode: 'hk', symbol: '00005', side: 'BUY', budget: 2000 } },
      { key: 'route-wrong-currency-0001', body: { mode: 'hk', symbol: '00941', side: 'BUY', budget: 2000 } },
      { key: 'route-wrong-provider-symbol-0001', body: { mode: 'hk', symbol: '00066', side: 'BUY', budget: 2000 } }
    ];
    for (const sample of rejectedQuotes) {
      const response = await fetch(`${baseUrl}/api/paper/orders/preview`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': sample.key },
        body: JSON.stringify(sample.body)
      });
      const payload = await response.json();
      assert.equal(response.status, 422);
      assert.equal(payload.error.code, 'QUOTE_UNTRUSTED');
    }

    const previewResponse = await fetch(`${baseUrl}/api/paper/orders/preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'route-paper-order-0001' },
      body: JSON.stringify({ mode: 'hk', symbol: '00700', side: 'BUY', budget: 2000, shares: 0 })
    });
    const preview = await previewResponse.json();
    assert.equal(previewResponse.status, 200);
    assert.equal(preview.data.order.tradeCurrency, 'HKD');
    assert.equal(preview.data.order.baseCurrency, 'CNY');
    assert.equal(preview.data.order.fx.rate, 0.92);
    assert.ok(preview.data.order.executionPrice > preview.data.order.referencePrice);
    assert.ok(preview.data.order.fees > 0);

    const confirmResponse = await fetch(`${baseUrl}/api/paper/orders/confirm`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        confirmationToken: preview.data.confirmationToken,
        expectedAccountVersion: preview.data.order.accountVersion
      })
    });
    const confirmed = await confirmResponse.json();
    assert.equal(confirmResponse.status, 200);
    assert.equal(confirmed.data.order.status, 'FILLED');
    assert.ok(confirmResponse.headers.get('etag'));

    const reconcileResponse = await fetch(`${baseUrl}/api/paper/orders/by-client-id/route-paper-order-0001?mode=hk`);
    const reconciled = await reconcileResponse.json();
    assert.equal(reconcileResponse.status, 200);
    assert.equal(reconciled.data.order.id, confirmed.data.order.id);

    const valuationResponse = await fetch(`${baseUrl}/api/paper/accounts/hk/valuations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}'
    });
    const valued = await valuationResponse.json();
    assert.equal(valuationResponse.status, 200);
    assert.equal(valued.data.valuation.status, 'FRESH');
    assert.equal(valued.data.valuation.coveragePct, 100);

    const accountResponse = await fetch(`${baseUrl}/api/paper/accounts/hk`);
    const account = await accountResponse.json();
    const etag = accountResponse.headers.get('etag');
    assert.equal(accountResponse.status, 200);
    assert.equal(account.data.summary.valuation.status, 'FRESH');

    const unsafeReset = await fetch(`${baseUrl}/api/paper/accounts/hk/reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'route-paper-reset-0001' },
      body: '{}'
    });
    assert.equal(unsafeReset.status, 409);

    const resetResponse = await fetch(`${baseUrl}/api/paper/accounts/hk/reset`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'idempotency-key': 'route-paper-reset-0001',
        'if-match': etag
      },
      body: '{}'
    });
    const reset = await resetResponse.json();
    assert.equal(resetResponse.status, 200);
    assert.notEqual(reset.data.summary.accountEntityId, account.data.summary.accountEntityId);
    assert.equal(reset.data.summary.cash, 100000);

    const resetReplayResponse = await fetch(`${baseUrl}/api/paper/accounts/hk/reset`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'idempotency-key': 'route-paper-reset-0001',
        'if-match': etag
      },
      body: '{}'
    });
    const resetReplay = await resetReplayResponse.json();
    assert.equal(resetReplayResponse.status, 200);
    assert.equal(resetReplay.data.summary.accountEntityId, reset.data.summary.accountEntityId);
    assert.equal(resetReplay.data.summary.idempotencyReplayed, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    paperTrading.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
