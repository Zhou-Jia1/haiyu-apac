'use strict';

// Run with node scripts/benchmark-market-data.js. Never opens a configured data path.
const { mkdtempSync, statSync, rmSync, rmdirSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { createMarketDataStore } = require('../lib/market-data-store');
const { resolveStock } = require('../lib/market-data-source');

const target = 10_000, limit = 50, pages = 100;
const rounded = value => Number(value.toFixed(3));
function measured(action) {
  const start = performance.now(), result = action();
  return [performance.now() - start, result];
}

function main() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'md-benchmark-'));
  const file = path.join(dir, 'market_data.db');
  let db;
  try {
    db = new Database(file);
    const store = createMarketDataStore({ db, dataMode: 'live' });
    const needed = target - store.list().total, at = Date.now();
    db.transaction(() => {
      for (let n = 0; n < needed; n++) {
        const i = resolveStock('kr', String(120000 + n) + '.KQ');
        store.saveQuote(i, {
          currency: i.currency, mode: i.mode, symbol: i.symbol, providerSymbol: i.providerSymbol,
          source: 'BENCHMARK_FIXTURE', capturedAt: at, price: 100, name: '压测样本 ' + n,
        }, at, { allowInsert: true });
      }
    })();
    db.close();
    const databaseBytes = statSync(file).size;
    db = new Database(file, { fileMustExist: true });
    const reopened = createMarketDataStore({ db, dataMode: 'live' });
    const [firstMs, first] = measured(() => reopened.list({ limit, offset: 0 }));
    assert.equal(first.total, target);
    assert.equal(first.items.length, limit);
    const latencies = [];
    for (let j = 0; j < pages; j++) {
      const offset = ((j * 37) % (target / limit)) * limit;
      const [ms, result] = measured(() => reopened.list({ limit, offset }));
      assert.equal(result.total, target);
      assert.equal(result.items.length, limit);
      latencies.push(ms);
    }
    latencies.sort((a, b) => a - b);
    const p = quantile => latencies[Math.ceil(quantile * pages) - 1];
    const pass = p(0.95) <= 100;
    process.stdout.write(JSON.stringify({
      environment: {
        os: os.type() + ' ' + os.release(), arch: process.arch, node: process.version,
        cpu: os.cpus()[0].model, logicalCpuCount: os.cpus().length, ramGiB: rounded(os.totalmem() / 2 ** 30),
        sqlite: db.prepare('SELECT sqlite_version() AS version').get().version,
      },
      workload: { directoryRows: target, pageSize: limit, warmPages: pages, filter: 'all markets', source: 'synthetic temporary SQLite database' },
      databaseBytes, firstQueryAfterReopenMs: rounded(firstMs), osFileCacheCleared: false,
      warm: { p50Ms: rounded(p(0.50)), p95Ms: rounded(p(0.95)), maxMs: rounded(p(1)) },
      upstream: { requests: 0, merged: 0, waitMs: null, note: 'catalog-only workload; no network requests timed' },
      thresholdP95Ms: 100, pass,
    }, null, 2) + '\n');
    if (!pass) process.exitCode = 1;
  } finally {
    if (db?.open) db.close();
    rmSync(file, { force: true });
    rmdirSync(dir);
  }
}

main();
