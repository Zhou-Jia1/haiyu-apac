'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const path = require('path');
const { createBridgeRuntime } = require('../lib/bridge-runtime');
const { resolvePython } = require('../lib/runtime-paths');

const root = path.resolve(__dirname, '..', '..');
const workerOptions = {
  pythonExe: resolvePython(),
  cwd: root,
  buildEnv: () => ({
    SystemRoot: process.env.SystemRoot,
    PYTHONPATH: path.join(root, 'src'),
    PYTHON_DOTENV_DISABLED: '1',
    APAC_MCP_PROVIDER: 'mock'
  })
};

// Drive the NDJSON protocol at the process boundary, including delayed and lost replies.
async function controlledPool(t, options = {}) {
  const children = [];
  t.mock.method(childProcess, 'spawn', () => {
    const child = new EventEmitter();
    children.push(child);
    child.pid = children.length;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.sent = [];
    child.stdin.on('data', (chunk) => child.sent.push(JSON.parse(chunk)));
    child.reply = (message) => child.stdout.write(JSON.stringify(message) + '\n');
    child.kill = () => {
      child.killed = true;
      child.emit('close', 1);
    };
    child.stdin.once('finish', () => child.emit('close', 0));
    setImmediate(() => child.reply({ type: 'ready' }));
    return child;
  });
  const runtime = createBridgeRuntime({
    buildEnv: () => ({}), workerCount: 1, perWorkerConcurrency: 2, ...options
  });
  t.after(() => runtime.shutdown());
  await runtime.start();
  return { runtime, children };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('cancelling A holds its slot until acknowledged; B and queued C stay on the same worker', async (t) => {
  const { runtime, children: [worker] } = await controlledPool(t);
  const results = Promise.allSettled(['A', 'B', 'C'].map((traceId) =>
    runtime.execute('headlines', {}, { traceId, cache: false })));
  await tick();
  const [a, b] = worker.sent;
  assert.equal(runtime.cancel('A'), 1);
  assert.equal(runtime.cancel('A'), 0);
  assert.deepEqual(worker.sent.slice(2), [{ type: 'cancel', requestId: a.requestId }]);
  assert.equal(runtime.snapshot().active, 2);
  assert.equal(runtime.snapshot().queueDepth, 1);
  worker.reply({ requestId: a.requestId, ok: false, error: { code: 'JOB_CANCELLED' } });
  const c = worker.sent[3];
  assert.equal(c.traceId, 'C');
  worker.reply({ requestId: a.requestId, ok: true, data: 'late A' });
  worker.reply({ requestId: b.requestId, ok: true, data: 'B' });
  worker.reply({ requestId: c.requestId, ok: true, data: 'C' });
  const [cancelled, ...rest] = await results;
  assert.equal(cancelled.reason.code, 'JOB_CANCELLED');
  assert.deepEqual(rest.map((result) => result.value), ['B', 'C']);
  assert.equal(runtime.snapshot().completed, 2);
  assert.equal(runtime.snapshot().active, 0);
  assert.equal(runtime.snapshot().workers[0].ready, true);
});

test('a request expires in a full queue even when the active worker never replies', async (t) => {
  const { runtime, children: [worker] } = await controlledPool(t, { perWorkerConcurrency: 1, maxQueue: 1 });
  const active = runtime.execute('status', {}, { cache: false });
  const queued = runtime.execute('status', {}, { cache: false, timeoutMs: 100 });
  const results = Promise.allSettled([active, queued]);
  await new Promise((resolve) => setTimeout(resolve, 180));
  assert.equal(runtime.snapshot().queueDepth, 0);
  assert.equal(runtime.snapshot().timedOut, 1);
  assert.equal(worker.sent.length, 1);
  worker.reply({ requestId: worker.sent[0].requestId, ok: true, data: 'A' });
  assert.equal((await results)[1].reason.code, 'DEADLINE_EXCEEDED');
});

test('a late success cannot populate cache even when the deadline timer has not run yet', async (t) => {
  const { runtime, children: [worker] } = await controlledPool(t, { perWorkerConcurrency: 1 });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const first = runtime.execute('status', {}, { traceId: 'A', timeoutMs: 100 });
  now += 101;
  worker.reply({ requestId: worker.sent[0].requestId, ok: true, data: 'expired' });
  await assert.rejects(first, { code: 'DEADLINE_EXCEEDED' });
  assert.equal(runtime.snapshot().cacheEntries, 0);
  assert.equal(runtime.snapshot().active, 0);
  assert.equal(worker.sent.length, 1);
  const second = runtime.execute('status', {}, { traceId: 'B' });
  worker.reply({ requestId: worker.sent[1].requestId, ok: true, data: 'fresh' });
  assert.equal(await second, 'fresh');
});

test('a short single-flight waiter times out without cancelling the longer request', async (t) => {
  const { runtime, children: [worker] } = await controlledPool(t);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10000 });
  const owner = runtime.execute('status', {}, { timeoutMs: 5000 });
  const waiter = runtime.execute('status', {}, { timeoutMs: 100 });
  const results = Promise.allSettled([owner, waiter]);
  let error;
  waiter.catch((reason) => { error = reason; });
  t.mock.timers.tick(101);
  await tick();
  assert.equal(error?.code, 'DEADLINE_EXCEEDED');
  assert.equal(worker.sent.length, 1);
  assert.equal(runtime.snapshot().active, 1);
  worker.reply({ requestId: worker.sent[0].requestId, ok: true, data: 'original' });
  assert.equal((await results)[0].value, 'original');
  assert.equal(await runtime.execute('status'), 'original');
});

test('absolute deadlines cap dispatch and expiry even below the normal minimum timeout', async (t) => {
  const { runtime, children: [worker] } = await controlledPool(t);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10000 });
  const soon = runtime.execute('status', {}, { timeoutMs: 5000, deadlineAt: 10007, cache: false });
  const results = Promise.allSettled([soon]);
  assert.equal(worker.sent[0].deadlineMs, 7);
  assert.equal(worker.sent[0].deadlineAt, 10007);
  t.mock.timers.tick(7);
  assert.equal((await results)[0].reason.code, 'DEADLINE_EXCEEDED');
  assert.equal(worker.sent[1].type, 'cancel');
  worker.reply({ requestId: worker.sent[0].requestId, ok: true, data: 'late' });
  await assert.rejects(runtime.execute('status', {}, { deadlineAt: Date.now() }), { code: 'DEADLINE_EXCEEDED' });
  assert.equal(worker.sent.length, 2);
});

test('a timed-out worker that ignores cancel is replaced before queued work is dispatched', async (t) => {
  const { runtime, children } = await controlledPool(t, { perWorkerConcurrency: 1, cancelGraceMs: 30 });
  const expired = runtime.execute('close_package', {}, { timeoutMs: 100, traceId: 'A' });
  const waiting = runtime.execute('status', {}, { traceId: 'B' });
  const results = Promise.allSettled([expired, waiting]);
  await assert.rejects(expired, { code: 'DEADLINE_EXCEEDED' });
  const [old] = children;
  assert.deepEqual(old.sent.map((item) => item.type || item.traceId), ['A', 'cancel']);
  for (let attempt = 0; attempt < 60 && !children[1]?.sent.length; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(old.killed, true);
  assert.deepEqual(old.sent.map((item) => item.type || item.traceId), ['A', 'cancel']);
  const [, replacement] = children;
  assert.deepEqual(replacement.sent.map((item) => item.traceId), ['B']);
  old.reply({ requestId: old.sent[0].requestId, ok: true, data: 'stale' });
  replacement.reply({ requestId: replacement.sent[0].requestId, ok: true, data: 'B' });
  assert.equal((await results)[1].value, 'B');
  assert.equal(runtime.snapshot().timedOut, 1);
});

test('a traced request can be cancelled during startup without joining another caller', async (t) => {
  const { runtime, children } = await controlledPool(t);
  await runtime.shutdown();
  const a = runtime.execute('status', {}, { traceId: 'A' });
  const b = runtime.execute('status', {}, { traceId: 'B' });
  const results = Promise.allSettled([a, b]);
  assert.equal(runtime.cancel('A'), 1);
  await runtime.start();
  const worker = children[1];
  assert.deepEqual(worker.sent.map((item) => item.traceId), ['B']);
  worker.reply({ requestId: worker.sent[0].requestId, ok: true, data: 'B' });
  const [first, second] = await results;
  assert.equal(first.reason.code, 'JOB_CANCELLED');
  assert.equal(second.value, 'B');
});

test('shutdown fences late replies and concurrent submissions, then permits explicit restart', async (t) => {
  const { runtime, children } = await controlledPool(t);
  const [old] = children;
  const a = runtime.execute('status', {}, { traceId: 'A' });
  const rejected = assert.rejects(a, { code: 'WORKER_UNAVAILABLE' });
  const stopping = runtime.shutdown();
  assert.equal(runtime.shutdown(), stopping);
  old.reply({ requestId: old.sent[0].requestId, ok: true, data: 'late A' });
  await assert.rejects(runtime.execute('status'), { code: 'WORKER_UNAVAILABLE' });
  await Promise.all([stopping, rejected]);
  assert.equal(runtime.snapshot().cacheEntries, 0);
  assert.equal(runtime.snapshot().active, 0);
  await runtime.start();
  const b = runtime.execute('status', {}, { traceId: 'B' });
  const replacement = children[1];
  const id = replacement.sent[0].requestId;
  old.emit('error', new Error('stale pipe'));
  old.reply({ requestId: id, ok: true, data: 'stale B' });
  replacement.reply({ requestId: id, ok: true, data: 'B' });
  assert.equal(await b, 'B');
});

test('restart waits for close after forced termination before spawning the next worker', async (t) => {
  const { runtime, children } = await controlledPool(t);
  const [old] = children;
  old.stdin.removeAllListeners('finish');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  old.kill = () => setTimeout(() => old.emit('close', 1), 10);
  const restarted = Promise.allSettled([runtime.restart()]);
  t.mock.timers.tick(3000);
  await tick();
  assert.equal(children.length, 1);
  t.mock.timers.tick(10);
  const [result] = await restarted;
  assert.equal(result.status, 'fulfilled', result.reason?.message);
  assert.equal(children.length, 2);
  assert.equal(runtime.snapshot().workers[0].pid, children[1].pid);
});

test('shutdown fails within a bound and stays fenced if the killed worker never closes', async (t) => {
  const { runtime, children: [old] } = await controlledPool(t);
  old.stdin.removeAllListeners('finish');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  old.kill = () => true;
  try {
    const stopped = Promise.allSettled([runtime.shutdown()]);
    t.mock.timers.tick(3000);
    t.mock.timers.tick(3000);
    const [result] = await stopped;
    assert.equal(result.reason?.code, 'WORKER_STOP_TIMEOUT');
    assert.equal(runtime.snapshot().shuttingDown, true);
    assert.equal(runtime.snapshot().workers[0].ready, false);
    await assert.rejects(runtime.execute('status'), { code: 'WORKER_UNAVAILABLE' });
  } finally {
    old.emit('close', 1);
  }
});

function checkWorkerCancellation(runWorker) {
  const requests = [
    { requestId: 'A', action: 'headlines', payload: { wait: true }, deadlineMs: 500 },
    { requestId: 'B', action: 'headlines' },
    { requestId: 'A', type: 'cancel' },
    { requestId: 'expired', action: 'headlines', deadlineAt: 1 },
    { requestId: 'C', action: 'headlines', payload: { wait: true }, deadlineMs: 500 }
  ];
  const python = `
import asyncio
from apac_mcp import bridge_worker
async def dispatch(action, payload):
    if payload.get("wait"):
        await asyncio.Event().wait()
    return "finished"
bridge_worker.bridge._dispatch = dispatch
${runWorker}
`;
  const child = childProcess.spawnSync(workerOptions.pythonExe, ['-c', python], {
    cwd: root, env: workerOptions.buildEnv(), windowsHide: true, timeout: 15000, encoding: 'utf8',
    input: requests.map((request) => JSON.stringify(request) + '\n').join('')
  });
  assert.equal(child.status, 0, child.error?.message || child.stderr);
  const [ready, ...replies] = child.stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line));
  assert.equal(ready.type, 'ready');
  assert.equal(replies.length, 4);
  assert.deepEqual(Object.fromEntries(replies.map((r) => [r.requestId, r.data || r.error.code])), {
    A: 'JOB_CANCELLED', B: 'finished', C: 'JOB_CANCELLED', expired: 'DEADLINE_EXCEEDED'
  });
}

test('Python worker cancels only the named task and stops remaining work at EOF', () => {
  checkWorkerCancellation('bridge_worker.main()');
});

test('Python worker replies once per request even if buffered reads complete before awaiting', () => {
  checkWorkerCancellation(`
from concurrent.futures import ThreadPoolExecutor

class BufferedReaderPool(ThreadPoolExecutor):
    def submit(self, *args, **kwargs):
        future = super().submit(*args, **kwargs)
        # Force the real stdin read to finish before asyncio wraps the future.
        future.result(timeout=5)
        return future

async def run():
    asyncio.get_running_loop().set_default_executor(BufferedReaderPool())
    await bridge_worker._main()

asyncio.run(run())
`);
});

test('BridgeRuntime keeps two workers and reuses a warm cached result', { timeout: 20000 }, async () => {
  const runtime = createBridgeRuntime({
    ...workerOptions,
    workerCount: 2,
    readyTimeoutMs: 10000
  });
  try {
    await runtime.start();
    const results = await Promise.all(Array.from({ length: 5 }, () => runtime.run('status', {}, 5000)));
    assert.equal(results.length, 5);
    assert.ok(results.every((item) => item.ok));
    const snapshot = runtime.snapshot();
    assert.equal(snapshot.workers.length, 2);
    assert.ok(snapshot.workers.every((worker) => worker.ready && worker.pid));
    assert.equal(snapshot.completed, 1);
    assert.equal(snapshot.singleFlightHits + snapshot.cacheHits, 4);
  } finally {
    await runtime.shutdown('test complete');
  }
  assert.ok(runtime.snapshot().workers.every((worker) => worker.pid === null));
});

test('BridgeRuntime rejects actions outside the research allowlist', async () => {
  const runtime = createBridgeRuntime();
  await assert.rejects(
    () => runtime.execute('paper_order', {}),
    (error) => error.code === 'ACTION_NOT_ALLOWED'
  );
});

test('BridgeRuntime isolates a killed worker and restores the fixed pool', { timeout: 25000 }, async () => {
  const runtime = createBridgeRuntime({
    ...workerOptions,
    workerCount: 2,
    readyTimeoutMs: 10000
  });
  try {
    await runtime.start();
    const before = runtime.snapshot();
    const victim = before.workers[0];
    process.kill(victim.pid, 'SIGKILL');
    let restored;
    for (let i = 0; i < 100; i += 1) {
      restored = runtime.snapshot();
      const worker = restored.workers[0];
      if (worker.ready && worker.pid && worker.pid !== victim.pid && worker.generation > victim.generation) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(restored.workers[0].ready);
    assert.notEqual(restored.workers[0].pid, victim.pid);
    assert.ok(restored.workers[0].restarts >= 1);
    assert.equal((await runtime.run('status', {}, 5000)).ok, true);
  } finally {
    await runtime.shutdown('fault injection complete');
  }
});
