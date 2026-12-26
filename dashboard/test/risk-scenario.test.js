'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateRiskScenario } = require('../lib/risk-scenario');

const base = {
  account: { accountEntityId: 'acct-1', version: 3, baseCurrency: 'CNY' },
  valuation: {
    accountEntityId: 'acct-1', accountVersion: 3, valuationVersion: 9,
    status: 'FRESH', coverageBps: 10000, equityE6: 100_000_000_000,
    cashE6: 60_000_000_000,
    marks: [{ market: 'HK', symbol: '0700.HK', currency: 'HKD', shares: 100, marketValueE6: 20_000_000_000, quoteStatus: 'FRESH' }]
  },
  planRevision: { stopPriceE6: 450_000_000 },
  order: {
    side: 'BUY', market: 'HK', symbol: '0700.HK', tradeCurrency: 'HKD', shares: 100,
    executionPriceE6: 500_000_000, fxRateE9: 920_000_000,
    baseCashImpactE6: 10_000_000_000, baseExposureE6: 9_900_000_000,
    baseFeeE6: 50_000_000, baseSlippageE6: 50_000_000
  },
  actionRole: 'ADD',
  policy: {
    id: 'risk-v1', limits: {
      maxGrossExposureBps: 9000, maxPositionBps: 4000, maxMarketBps: 7000,
      maxCurrencyBps: 7000, minCashBps: 1000, maxPlannedLossBps: 1000
    }
  }
};

test('risk scenario allows a fully covered bounded add', () => {
  const result = evaluateRiskScenario(base);
  assert.equal(result.result, 'ALLOW');
  assert.equal(result.coverageBps, 10000);
  assert.ok(result.metrics.projectedPositionBps > 0);
  assert.ok(result.metrics.plannedLossBps > 0);
});

test('risk scenario fails closed when an add uses partial valuation', () => {
  const result = evaluateRiskScenario({
    ...base,
    valuation: { ...base.valuation, status: 'PARTIAL', coverageBps: 5000 }
  });
  assert.equal(result.result, 'INCONCLUSIVE');
  assert.ok(result.reasons.some((reason) => reason.code === 'VALUATION_NOT_FRESH'));
});

test('risk scenario denies concentration and insufficient cash', () => {
  const result = evaluateRiskScenario({
    ...base,
    order: { ...base.order, baseCashImpactE6: 70_000_000_000, baseExposureE6: 60_000_000_000 }
  });
  assert.equal(result.result, 'DENY');
  assert.ok(result.reasons.some((reason) => reason.code === 'CASH_NOT_ENOUGH'));
  assert.ok(result.reasons.some((reason) => reason.code === 'POSITION_LIMIT'));
});

test('risk scenario permits a proven exposure-reducing exit under partial portfolio valuation', () => {
  const result = evaluateRiskScenario({
    ...base,
    valuation: { ...base.valuation, status: 'PARTIAL', coverageBps: 5000 },
    actionRole: 'EXIT',
    order: {
      ...base.order,
      side: 'SELL', shares: 100, baseCashImpactE6: 19_000_000_000,
      baseExposureE6: 20_000_000_000, baseFeeE6: 20_000_000,
      baseSlippageE6: 20_000_000
    }
  });
  assert.equal(result.result, 'ALLOW');
  assert.equal(result.metrics.projectedPositionBps, 0);
});

test('risk scenario rejects an exit that would oversell', () => {
  const result = evaluateRiskScenario({
    ...base,
    actionRole: 'EXIT',
    order: { ...base.order, side: 'SELL', shares: 200, baseCashImpactE6: 20_000_000_000, baseExposureE6: 20_000_000_000 }
  });
  assert.equal(result.result, 'DENY');
  assert.ok(result.reasons.some((reason) => reason.code === 'POSITION_NOT_ENOUGH'));
});
