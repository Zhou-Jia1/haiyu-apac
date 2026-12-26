'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { performance } = require('perf_hooks');
const { createDecisionLedger } = require('../lib/decision-ledger');
const { evaluateRiskScenario } = require('../lib/risk-scenario');

function percentile(values, quantile) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * quantile))];
}

function stats(values) {
  return {
    count: values.length,
    p50Ms: Number(percentile(values, 0.50).toFixed(3)),
    p95Ms: Number(percentile(values, 0.95).toFixed(3)),
    p99Ms: Number(percentile(values, 0.99).toFixed(3)),
    maxMs: Number(Math.max(...values).toFixed(3))
  };
}

function benchmark() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'decision-benchmark-'));
  const ledger = createDecisionLedger({ dbPath: path.join(dir, 'paper.db') });
  try {
    const writes = [];
    for (let index = 0; index < 500; index += 1) {
      const started = performance.now();
      ledger.createPlan({
        idempotencyKey: `benchmark-plan-${String(index).padStart(6, '0')}`,
        mode: 'cn',
        accountAlias: 'market-hub:cn',
        market: 'CN',
        symbol: String(600000 + index),
        side: 'BUY',
        revision: { thesis: `benchmark plan ${index}`, targetShares: 100, currency: 'CNY', stopPrice: 9, maxSlippageBps: 20, evidenceIds: [] }
      });
      writes.push(performance.now() - started);
    }

    const reads = [];
    for (let index = 0; index < 500; index += 1) {
      const started = performance.now();
      ledger.listPlans({ mode: 'cn', limit: 50 });
      reads.push(performance.now() - started);
    }

    const marks = Array.from({ length: 50 }, (_, index) => ({
      market: 'CN',
      symbol: String(600000 + index),
      currency: 'CNY',
      marketValueE6: 1_000_000_000,
      shares: 100,
      quoteStatus: 'FRESH'
    }));
    const riskInput = {
      account: { accountEntityId: 'benchmark-account', version: 5, baseCurrency: 'CNY' },
      valuation: {
        accountEntityId: 'benchmark-account', accountVersion: 5, valuationVersion: 8,
        equityE6: 100_000_000_000, cashE6: 50_000_000_000,
        coverageBps: 10000, status: 'FRESH', marks
      },
      order: {
        side: 'BUY', market: 'CN', symbol: '600050', shares: 100, tradeCurrency: 'CNY',
        executionPriceE6: 10_000_000, fxRateE9: 1_000_000_000,
        baseCashImpactE6: 1_006_000_000, baseExposureE6: 1_001_000_000,
        baseFeeE6: 5_000_000, baseSlippageE6: 1_000_000
      },
      planRevision: { stopPriceE6: 9_000_000 },
      policy: {
        id: 'benchmark-policy', maxGrossExposureBps: 8000, maxPositionBps: 2500,
        maxMarketBps: 6000, maxCurrencyBps: 6000, minCashBps: 1000, maxPlannedLossBps: 200
      },
      actionRole: 'ENTRY'
    };
    const riskRuns = [];
    for (let index = 0; index < 5000; index += 1) {
      const started = performance.now();
      evaluateRiskScenario(riskInput);
      riskRuns.push(performance.now() - started);
    }

    const result = {
      environment: { platform: process.platform, arch: process.arch, node: process.version },
      workload: { plans: 500, listPageSize: 50, markedPositions: 50, riskIterations: 5000 },
      createPlan: stats(writes),
      listPlans: stats(reads),
      evaluateRiskScenario: stats(riskRuns),
      thresholds: { createPlanP95Ms: 25, listPlansP95Ms: 10, evaluateRiskScenarioP95Ms: 3 }
    };
    result.pass = result.createPlan.p95Ms <= result.thresholds.createPlanP95Ms
      && result.listPlans.p95Ms <= result.thresholds.listPlansP95Ms
      && result.evaluateRiskScenario.p95Ms <= result.thresholds.evaluateRiskScenarioP95Ms;
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (!result.pass) process.exitCode = 1;
  } finally {
    ledger.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

benchmark();
