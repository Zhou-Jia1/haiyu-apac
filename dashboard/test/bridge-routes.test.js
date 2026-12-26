'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { createBridgeJobStore } = require('../lib/bridge-job-store');
const { registerBridgeRoutes } = require('../server/routes/bridge');

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('bridge stop fences both recovery and deferred dispatch before the store closes', async () => {
  for (const beforeRecovery of [true, false]) {
    const calls = [];
    const jobStore = {
      listRunnableJobs() {
        calls.push('recover');
        return [{ id: 'queued-job', status: 'queued' }];
      },
      startJob() { calls.push('dispatch'); }
    };
    const routes = registerBridgeRoutes(express(), { jobStore, bridgeRuntime: {} });
    if (!beforeRecovery) await tick();
    routes.stop();
    routes.stop();
    await routes.drain();
    await tick();
    assert.deepEqual(calls, beforeRecovery ? [] : ['recover']);
  }
});

test('bridge drain waits for an interrupted job to be recorded before closing the store', async () => {
  const calls = [];
  let interrupt;
  const jobStore = {
    listRunnableJobs: () => [{ id: 'active-job', status: 'queued' }],
    startJob: (id) => ({ id, action: 'headlines', status: 'running', deadlineAt: Date.now() + 3000 }),
    failJob: (id, error) => calls.push([id, error.code])
  };
  const bridgeRuntime = {
    execute: () => new Promise((resolve, reject) => { interrupt = reject; })
  };
  const routes = registerBridgeRoutes(express(), { jobStore, bridgeRuntime });
  await tick();
  await tick();
  routes.stop();
  const drained = routes.drain().then(() => calls.push('drained'));
  await tick();
  assert.deepEqual(calls, []);
  interrupt(Object.assign(new Error('stopping'), { code: 'WORKER_UNAVAILABLE' }));
  await drained;
  assert.deepEqual(calls, [['active-job', 'WORKER_UNAVAILABLE'], 'drained']);
});

test('persisted jobs keep their original deadline through dispatch and completion', async (t) => {
  let now = 10000;
  t.mock.method(Date, 'now', () => now);
  const calls = [];
  const jobStore = {
    listRunnableJobs: () => ['expired', 'soon'].map((id) => ({ id, status: 'queued' })),
    startJob: (id) => ({
      id, action: 'headlines', status: 'running', deadlineAt: id === 'expired' ? 10000 : 10007
    }),
    completeJob: (id) => calls.push([id, 'completed']),
    failJob: (id, error) => calls.push([id, error.code])
  };
  const bridgeRuntime = {
    async execute(action, payload, options) {
      calls.push([options.traceId, options.deadlineAt]);
      now = 10007;
      return { ok: true };
    }
  };
  const routes = registerBridgeRoutes(express(), { jobStore, bridgeRuntime });
  await tick();
  await tick();
  routes.stop();
  await routes.drain();
  assert.deepEqual(calls, [
    ['expired', 'DEADLINE_EXCEEDED'],
    ['soon', 10007],
    ['soon', 'DEADLINE_EXCEEDED']
  ]);
});

test('bridge job route executes once and replays by idempotency key', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-routes-'));
  const jobStore = createBridgeJobStore({ dbPath: path.join(dir, 'bridge.db') });
  let calls = 0;
  const bridgeRuntime = {
    async execute(action, input) {
      calls += 1;
      return { ok: true, action, input };
    },
    snapshot() {
      return { started: true, completed: calls, failed: 0, queueRejected: 0, cacheHits: 0, singleFlightHits: 0, queueDepth: 0, workers: [] };
    }
  };
  const app = express();
  app.use(express.json());
  registerBridgeRoutes(app, { bridgeRuntime, jobStore });
  const server = await new Promise((resolve) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  try {
    const address = server.address();
    const url = `http://127.0.0.1:${address.port}`;
    const request = () => fetch(`${url}/api/bridge/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'route-test-0001' },
      body: JSON.stringify({ action: 'market_overview', input: { region: 'apac' } })
    });
    const created = await (await request()).json();
    assert.equal(created.ok, true);
    let job;
    for (let i = 0; i < 20; i += 1) {
      job = await (await fetch(`${url}${created.data.job.pollUrl}`)).json();
      if (job.data.job.status === 'succeeded') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(job.data.job.status, 'succeeded');
    const replayResponse = await request();
    const replay = await replayResponse.json();
    assert.equal(replayResponse.status, 200);
    assert.equal(replay.meta.idempotencyReplayed, true);
    assert.equal(calls, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    jobStore.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bridge routes recover persisted queued jobs on registration', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-routes-recovery-'));
  const dbPath = path.join(dir, 'bridge.db');
  const seededStore = createBridgeJobStore({ dbPath });
  const seeded = seededStore.createJob({
    action: 'headlines', input: { limit: 2 }, idempotencyKey: 'recovery-test-0001', deadlineMs: 5000
  }).job;
  seededStore.close();
  const jobStore = createBridgeJobStore({ dbPath });
  let calls = 0;
  const bridgeRuntime = {
    async execute(action, input) {
      calls += 1;
      return { ok: true, action, input };
    },
    snapshot() {
      return { started: true, completed: calls, failed: 0, queueRejected: 0, cacheHits: 0, singleFlightHits: 0, queueDepth: 0, workers: [] };
    }
  };
  const app = express();
  app.use(express.json());
  registerBridgeRoutes(app, { bridgeRuntime, jobStore });
  try {
    let recovered;
    for (let i = 0; i < 50; i += 1) {
      recovered = jobStore.getJob(seeded.id);
      if (recovered.status === 'succeeded') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(recovered.status, 'succeeded');
    assert.equal(calls, 1);
  } finally {
    jobStore.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bridge cancellation propagates to the active runtime request', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-routes-cancel-'));
  const jobStore = createBridgeJobStore({ dbPath: path.join(dir, 'bridge.db') });
  let rejectExecution;
  const cancelled = [];
  const bridgeRuntime = {
    execute() {
      return new Promise((resolve, reject) => { rejectExecution = reject; });
    },
    cancel(traceId) {
      cancelled.push(traceId);
      const error = new Error('cancelled');
      error.code = 'JOB_CANCELLED';
      rejectExecution?.(error);
      return 1;
    },
    snapshot() {
      return { started: true, completed: 0, failed: 0, queueRejected: 0, cacheHits: 0, singleFlightHits: 0, queueDepth: 0, workers: [] };
    }
  };
  const app = express();
  app.use(express.json());
  registerBridgeRoutes(app, { bridgeRuntime, jobStore });
  const server = await new Promise((resolve) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  try {
    const address = server.address();
    const url = `http://127.0.0.1:${address.port}`;
    const response = await fetch(`${url}/api/bridge/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'cancel-test-0001' },
      body: JSON.stringify({ action: 'headlines', input: {}, deadlineMs: 5000 })
    });
    const created = await response.json();
    let running;
    for (let i = 0; i < 50; i += 1) {
      running = jobStore.getJob(created.data.job.id);
      if (running.status === 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const cancelResponse = await fetch(`${url}/api/bridge/jobs/${running.id}/cancel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'if-match': `W/\"${running.version}\"` },
      body: JSON.stringify({ reason: 'test cancellation' })
    });
    const body = await cancelResponse.json();
    assert.equal(body.data.job.status, 'cancelled');
    assert.deepEqual(cancelled, [running.id]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    jobStore.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
