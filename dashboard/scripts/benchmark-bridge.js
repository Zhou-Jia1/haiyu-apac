'use strict';

const path = require('path');
const { performance } = require('perf_hooks');
const { createBridgeRuntime } = require('../lib/bridge-runtime');

function percentile(values, ratio) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * ratio))];
}

async function main() {
  const root = path.resolve(__dirname, '..', '..');
  const runtime = createBridgeRuntime({
    pythonExe: require('../lib/runtime-paths').resolvePython(),
    cwd: root,
    buildEnv: () => ({ ...process.env, PYTHONPATH: path.join(root, 'src'), APAC_MCP_PROVIDER: 'mock' }),
    workerCount: 2,
    perWorkerConcurrency: 4
  });
  try {
    await runtime.start();
    await runtime.execute('status', {}, { cache: false, timeoutMs: 5000 });
    const samples = [];
    for (let i = 0; i < 500; i += 1) {
      const startedAt = performance.now();
      await runtime.execute('status', {}, { cache: false, timeoutMs: 5000 });
      samples.push(performance.now() - startedAt);
    }
    const quoteStartedAt = performance.now();
    const quoteResults = await Promise.all(
      Array.from({ length: 20 }, (_, index) => runtime.execute(
        'quote',
        { symbol: ['N225', 'HSI', 'SHCOMP', 'STI', 'XJO'][index % 5] },
        { cache: false, timeoutMs: 5000 }
      ))
    );
    const quoteTotalMs = performance.now() - quoteStartedAt;
    const snapshot = runtime.snapshot();
    process.stdout.write(`${JSON.stringify({
      protocol: snapshot.protocol,
      workers: snapshot.workers.map(({ pid, ready, generation, restarts }) => ({ pid, ready, generation, restarts })),
      sequentialStatus500: {
        p50Ms: Number(percentile(samples, 0.50).toFixed(3)),
        p95Ms: Number(percentile(samples, 0.95).toFixed(3)),
        p99Ms: Number(percentile(samples, 0.99).toFixed(3))
      },
      concurrentQuote20: {
        totalMs: Number(quoteTotalMs.toFixed(3)),
        succeeded: quoteResults.filter((item) => item?.ok !== false).length
      },
      counters: {
        completed: snapshot.completed,
        failed: snapshot.failed,
        queueRejected: snapshot.queueRejected
      }
    }, null, 2)}\n`);
  } finally {
    await runtime.shutdown('benchmark complete');
  }
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error.message}\n`);
  process.exitCode = 1;
});
