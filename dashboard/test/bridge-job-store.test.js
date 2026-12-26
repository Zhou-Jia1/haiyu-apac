'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createBridgeJobStore } = require('../lib/bridge-job-store');

function fixture(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-job-store-'));
  const store = createBridgeJobStore({ dbPath: path.join(dir, 'bridge.db'), ...options });
  return {
    store,
    close() {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

test('job creation is idempotent and detects payload conflicts', () => {
  const item = fixture();
  try {
    const first = item.store.createJob({
      action: 'headlines', input: { limit: 3 }, idempotencyKey: 'test-key-0001'
    });
    const replay = item.store.createJob({
      action: 'headlines', input: { limit: 3 }, idempotencyKey: 'test-key-0001'
    });
    assert.equal(replay.job.id, first.job.id);
    assert.equal(replay.idempotencyReplayed, true);
    assert.throws(
      () => item.store.createJob({
        action: 'headlines', input: { limit: 4 }, idempotencyKey: 'test-key-0001'
      }),
      (error) => error.code === 'IDEMPOTENCY_CONFLICT'
    );
  } finally {
    item.close();
  }
});

test('job start atomically expires overdue work and lists persisted runnable work', () => {
  let clock = 1_900_000_000_000;
  const item = fixture({ now: () => clock });
  try {
    const overdue = item.store.createJob({
      action: 'headlines', input: {}, idempotencyKey: 'test-key-expired', deadlineMs: 1000
    }).job;
    const runnable = item.store.createJob({
      action: 'filings', input: { exchange: 'HKEX' }, idempotencyKey: 'test-key-runnable', deadlineMs: 5000
    }).job;
    clock += 1500;
    assert.equal(item.store.startJob(overdue.id, 'worker-1').status, 'expired');
    assert.deepEqual(item.store.listRunnableJobs().map((job) => job.id), [runnable.id]);
  } finally {
    item.close();
  }
});

test('job lifecycle uses optimistic versions', () => {
  const item = fixture();
  try {
    const created = item.store.createJob({
      action: 'market_overview', input: {}, idempotencyKey: 'test-key-0002'
    }).job;
    const running = item.store.startJob(created.id, 'worker-1');
    assert.equal(running.status, 'running');
    const completed = item.store.completeJob(created.id, { ok: true }, { runMs: 12 });
    assert.equal(completed.status, 'succeeded');
    assert.equal(completed.timings.runMs, 12);

    const cancellable = item.store.createJob({
      action: 'filings', input: { exchange: 'HKEX' }, idempotencyKey: 'test-key-0003'
    }).job;
    assert.throws(
      () => item.store.cancelJob(cancellable.id, { expectedVersion: cancellable.version + 1 }),
      (error) => error.code === 'VERSION_CONFLICT'
    );
    const cancelled = item.store.cancelJob(cancellable.id, { expectedVersion: cancellable.version });
    assert.equal(cancelled.status, 'cancelled');
  } finally {
    item.close();
  }
});

test('verified result snapshots enforce terminal status, action allowlist, size and SHA integrity', () => {
  const item = fixture();
  try {
    const queued = item.store.createJob({
      action: 'headlines', input: { mode:'cn' }, idempotencyKey: 'verified-queued-0001'
    }).job;
    assert.throws(
      () => item.store.getVerifiedResultSnapshot(queued.id),
      (error) => error.code === 'JOB_NOT_SUCCEEDED'
    );
    item.store.startJob(queued.id,'worker-verified');
    item.store.completeJob(queued.id,{ items:[{ title:'verified' }] });
    const verified=item.store.getVerifiedResultSnapshot(queued.id,{ expectedMode:'cn' });
    assert.equal(verified.jobId,queued.id);
    assert.equal(verified.requestSha256.length,64);
    assert.equal(verified.resultSha256,verified.artifactSha256);
    assert.deepEqual(verified.payload,{ items:[{ title:'verified' }] });

    const db=new (require('better-sqlite3'))(item.store.dbPath);
    db.prepare('UPDATE bridge_jobs SET result_sha256=? WHERE id=?').run('0'.repeat(64),queued.id);
    db.close();
    assert.throws(
      () => item.store.getVerifiedResultSnapshot(queued.id),
      (error) => error.code === 'RESULT_HASH_MISMATCH'
    );
  } finally {
    item.close();
  }
});
