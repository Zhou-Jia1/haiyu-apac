'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const TERMINAL_STATUSES = new Set(['succeeded', 'failed', 'cancelled', 'expired']);
const EVIDENCE_ACTIONS = new Set([
  'market_overview', 'headlines', 'company_news', 'filings', 'close_package'
]);

function jobError(code, message, retryable = false) {
  const error = new Error(message);
  error.code = code;
  error.retryable = retryable;
  return error;
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function hashRequest(value) {
  return crypto.createHash('sha256').update(canonicalJson(value)).digest('hex');
}

function safeJobId(value) {
  const id = String(value || '').trim();
  if (!/^[a-zA-Z0-9:_-]{8,128}$/.test(id)) throw jobError('INVALID_ARGUMENT', 'job id is invalid');
  return id;
}

function validateJsonShape(value, limits = {}) {
  const maxDepth = Math.max(1, Number(limits.maxDepth || 32));
  const maxNodes = Math.max(1, Number(limits.maxNodes || 10000));
  const maxStringBytes = Math.max(1, Number(limits.maxStringBytes || 64 * 1024));
  const stack = [{ value, depth: 0 }];
  let nodes = 0;
  while (stack.length) {
    const current = stack.pop();
    nodes += 1;
    if (nodes > maxNodes) throw jobError('RESULT_TOO_COMPLEX', 'Bridge result exceeds the JSON node limit');
    if (current.depth > maxDepth) throw jobError('RESULT_TOO_COMPLEX', 'Bridge result exceeds the JSON depth limit');
    if (typeof current.value === 'string' && Buffer.byteLength(current.value, 'utf8') > maxStringBytes) {
      throw jobError('RESULT_TOO_LARGE', 'Bridge result contains an oversized string');
    }
    if (Array.isArray(current.value)) {
      for (const item of current.value) stack.push({ value: item, depth: current.depth + 1 });
    } else if (current.value && typeof current.value === 'object') {
      for (const item of Object.values(current.value)) stack.push({ value: item, depth: current.depth + 1 });
    }
  }
}

function createBridgeJobStore(options = {}) {
  const dbPath = path.resolve(options.dbPath || path.join(process.cwd(), 'data', 'bridge_runtime.db'));
  const resultDir = path.resolve(options.resultDir || path.join(path.dirname(dbPath), 'bridge-results'));
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.mkdirSync(resultDir, { recursive: true });
  const db = options.db ?? new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.exec(`
    CREATE TABLE IF NOT EXISTS bridge_jobs (
      id TEXT PRIMARY KEY,
      action TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('queued','running','retry_wait','succeeded','failed','cancelled','expired')),
      priority INTEGER NOT NULL DEFAULT 3 CHECK(priority BETWEEN 0 AND 9),
      request_json TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      idempotency_key TEXT,
      deadline_at INTEGER NOT NULL,
      available_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      started_at INTEGER,
      finished_at INTEGER,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 1,
      worker_id TEXT,
      result_ref TEXT,
      result_sha256 TEXT,
      result_preview_json TEXT,
      error_code TEXT,
      error_message TEXT,
      queue_ms INTEGER,
      run_ms INTEGER,
      provider_ms INTEGER,
      version INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_bridge_jobs_idempotency
      ON bridge_jobs(action, idempotency_key) WHERE idempotency_key IS NOT NULL;
    CREATE INDEX IF NOT EXISTS ix_bridge_jobs_queue
      ON bridge_jobs(priority DESC, available_at ASC, created_at ASC)
      WHERE status IN ('queued','retry_wait');
    CREATE INDEX IF NOT EXISTS ix_bridge_jobs_cleanup
      ON bridge_jobs(finished_at)
      WHERE status IN ('succeeded','failed','cancelled','expired');

    CREATE TABLE IF NOT EXISTS bridge_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id TEXT NOT NULL REFERENCES bridge_jobs(id) ON DELETE CASCADE,
      attempt_no INTEGER NOT NULL,
      worker_id TEXT,
      provider TEXT,
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      outcome TEXT,
      error_code TEXT,
      run_ms INTEGER,
      provider_ms INTEGER,
      UNIQUE(job_id, attempt_no)
    );

    CREATE TABLE IF NOT EXISTS bridge_provider_health (
      provider TEXT NOT NULL,
      operation TEXT NOT NULL,
      state TEXT NOT NULL,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      opened_at INTEGER,
      retry_after_at INTEGER,
      last_success_at INTEGER,
      last_failure_at INTEGER,
      latency_ema_ms REAL,
      version INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(provider, operation)
    );

    CREATE TABLE IF NOT EXISTS bridge_metrics_minute (
      bucket_at INTEGER NOT NULL,
      action TEXT NOT NULL,
      calls INTEGER NOT NULL DEFAULT 0,
      ok INTEGER NOT NULL DEFAULT 0,
      error INTEGER NOT NULL DEFAULT 0,
      timeout INTEGER NOT NULL DEFAULT 0,
      queue_reject INTEGER NOT NULL DEFAULT 0,
      cache_hit INTEGER NOT NULL DEFAULT 0,
      queue_histogram_json TEXT NOT NULL DEFAULT '{}',
      run_histogram_json TEXT NOT NULL DEFAULT '{}',
      PRIMARY KEY(bucket_at, action)
    );
    CREATE INDEX IF NOT EXISTS ix_bridge_metrics_action_bucket
      ON bridge_metrics_minute(action, bucket_at DESC);
  `);

  const byId = db.prepare('SELECT * FROM bridge_jobs WHERE id = ?');
  const byIdempotency = db.prepare(
    'SELECT * FROM bridge_jobs WHERE action = ? AND idempotency_key = ?'
  );

  function parseJob(row) {
    if (!row) return null;
    return {
      id: row.id,
      action: row.action,
      status: row.status,
      priority: row.priority,
      input: JSON.parse(row.request_json || '{}'),
      idempotencyKey: row.idempotency_key,
      deadlineAt: row.deadline_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      attemptCount: row.attempt_count,
      maxAttempts: row.max_attempts,
      workerId: row.worker_id,
      resultRef: row.result_ref,
      resultSha256: row.result_sha256,
      resultPreview: row.result_preview_json ? JSON.parse(row.result_preview_json) : null,
      error: row.error_code ? { code: row.error_code, message: row.error_message } : null,
      timings: { queueMs: row.queue_ms, runMs: row.run_ms, providerMs: row.provider_ms },
      version: row.version
    };
  }

  // Time: O(1) indexed lookup/insert, Space: O(request size), capped at 64 KiB.
  const createTransaction = db.transaction((input) => {
    if (input.idempotencyKey) {
      const existing = byIdempotency.get(input.action, input.idempotencyKey);
      if (existing) {
        if (existing.request_hash !== input.requestHash) {
          throw jobError('IDEMPOTENCY_CONFLICT', 'idempotency key was used with different input');
        }
        return { job: parseJob(existing), idempotencyReplayed: true };
      }
    }
    db.prepare(`
      INSERT INTO bridge_jobs (
        id, action, status, priority, request_json, request_hash, idempotency_key,
        deadline_at, available_at, created_at, updated_at, max_attempts
      ) VALUES (?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.id, input.action, input.priority, input.requestJson, input.requestHash,
      input.idempotencyKey, input.deadlineAt, input.createdAt, input.createdAt,
      input.createdAt, input.maxAttempts
    );
    return { job: parseJob(byId.get(input.id)), idempotencyReplayed: false };
  });

  function createJob(input = {}) {
    const action = String(input.action || '').trim();
    if (!action) throw jobError('INVALID_ACTION', 'action is required');
    const idempotencyKey = input.idempotencyKey == null ? null : String(input.idempotencyKey).trim();
    if (idempotencyKey && (idempotencyKey.length < 8 || idempotencyKey.length > 128 || !/^[\x21-\x7E]+$/.test(idempotencyKey))) {
      throw jobError('INVALID_ARGUMENT', 'Idempotency-Key must be 8-128 visible ASCII characters');
    }
    const request = input.input && typeof input.input === 'object' && !Array.isArray(input.input)
      ? input.input : {};
    const requestJson = canonicalJson(request);
    if (Buffer.byteLength(requestJson, 'utf8') > 64 * 1024) {
      throw jobError('PAYLOAD_TOO_LARGE', 'job input exceeds 64 KiB');
    }
    const createdAt = now();
    const deadlineMs = Math.max(1000, Math.min(Number(input.deadlineMs || 22000), 180000));
    const values = {
      id: input.id ? safeJobId(input.id) : crypto.randomUUID(),
      action,
      priority: Math.max(0, Math.min(9, Number(input.priority || 3))),
      requestJson,
      requestHash: hashRequest(request),
      idempotencyKey,
      deadlineAt: createdAt + deadlineMs,
      createdAt,
      maxAttempts: Math.max(1, Math.min(2, Number(input.maxAttempts || 1)))
    };
    return createTransaction.immediate(values);
  }

  function getJob(id) {
    return parseJob(byId.get(String(id || '').trim()));
  }

  // Time: O(result bytes + JSON nodes), Space: O(result bytes + JSON depth).
  // Reads from the same opened file descriptor before hashing to keep the verified snapshot coherent.
  function getVerifiedResultSnapshot(id, options = {}) {
    const jobId = safeJobId(id);
    const row = byId.get(jobId);
    if (!row) throw jobError('JOB_NOT_FOUND', 'job not found');
    if (row.status !== 'succeeded') throw jobError('JOB_NOT_SUCCEEDED', 'Bridge job has not succeeded');
    const allowedActions = options.allowedActions instanceof Set ? options.allowedActions : EVIDENCE_ACTIONS;
    if (!allowedActions.has(row.action)) throw jobError('ACTION_NOT_ALLOWED', 'Bridge action cannot be promoted to Evidence');
    if (!/^[a-f0-9]{64}$/.test(String(row.request_hash || '')) || !/^[a-f0-9]{64}$/.test(String(row.result_sha256 || ''))) {
      throw jobError('DATA_INTEGRITY_ERROR', 'Bridge job hashes are missing or invalid');
    }
    const maxBytes = Math.max(1024, Math.min(Number(options.maxBytes || 2 * 1024 * 1024), 8 * 1024 * 1024));
    let raw;
    if (row.result_ref) {
      const ref = String(row.result_ref);
      if (path.isAbsolute(ref) || ref.startsWith('\\\\') || ref.split(/[\\/]+/).includes('..')) {
        throw jobError('RESULT_PATH_REJECTED', 'Bridge result path is not a safe relative path');
      }
      const rootReal = fs.realpathSync(resultDir);
      const candidate = path.resolve(path.dirname(dbPath), ref);
      let candidateReal;
      try { candidateReal = fs.realpathSync(candidate); }
      catch { throw jobError('RESULT_NOT_FOUND', 'Bridge result file is missing'); }
      const relative = path.relative(rootReal, candidateReal);
      if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
        throw jobError('RESULT_PATH_REJECTED', 'Bridge result escaped the controlled result directory');
      }
      const descriptor = fs.openSync(candidateReal, 'r');
      try {
        const stat = fs.fstatSync(descriptor);
        if (!stat.isFile()) throw jobError('RESULT_PATH_REJECTED', 'Bridge result is not a regular file');
        if (stat.size > maxBytes) throw jobError('RESULT_TOO_LARGE', 'Bridge result exceeds the size limit');
        raw = fs.readFileSync(descriptor, 'utf8');
      } finally {
        fs.closeSync(descriptor);
      }
    } else {
      raw = String(row.result_preview_json || '');
      if (!raw) throw jobError('RESULT_NOT_FOUND', 'Bridge inline result is missing');
      if (Buffer.byteLength(raw, 'utf8') > maxBytes) throw jobError('RESULT_TOO_LARGE', 'Bridge result exceeds the size limit');
    }
    const resultSha256 = crypto.createHash('sha256').update(raw).digest('hex');
    if (resultSha256 !== row.result_sha256) throw jobError('RESULT_HASH_MISMATCH', 'Bridge result hash does not match the job record');
    let payload;
    try { payload = JSON.parse(raw); }
    catch { throw jobError('DATA_INTEGRITY_ERROR', 'Bridge result is not valid JSON'); }
    validateJsonShape(payload, options);
    const request = JSON.parse(row.request_json || '{}');
    const expectedMode = options.expectedMode == null ? null : String(options.expectedMode).trim().toLowerCase();
    const requestMode = String(request.mode || request.region || '').trim().toLowerCase();
    if (expectedMode && requestMode && requestMode !== expectedMode && !(expectedMode === 'fusion' && requestMode === 'apac')) {
      throw jobError('MODE_MISMATCH', 'Bridge result mode does not match the Decision workflow');
    }
    return {
      jobId:row.id,action:row.action,version:row.version,requestSha256:row.request_hash,
      resultSha256,artifactSha256:resultSha256,artifactBytes:Buffer.byteLength(raw,'utf8'),
      finishedAt:row.finished_at,payload,raw
    };
  }

  function listSucceededJobs(limit = 50) {
    const bounded = Math.max(1, Math.min(200, Number(limit) || 50));
    return db.prepare(`SELECT id,action,status,finished_at,result_sha256,version FROM bridge_jobs WHERE status='succeeded' AND action IN ('market_overview','headlines','company_news','filings','close_package') ORDER BY finished_at DESC,id DESC LIMIT ?`)
      .all(bounded).map((row) => ({ id:row.id,action:row.action,status:row.status,finishedAt:row.finished_at,resultSha256:row.result_sha256,version:row.version }));
  }

  function listRecentJobs(limit = 50) {
    return db.prepare('SELECT id,action,status,version,created_at AS createdAt,updated_at AS updatedAt,finished_at AS finishedAt FROM bridge_jobs ORDER BY updated_at DESC,id DESC LIMIT ?')
      .all(Math.max(1, Math.min(100, Number(limit) || 50)));
  }

  const startTransaction = db.transaction((id, workerId) => {
    const job = byId.get(id);
    if (!job) throw jobError('JOB_NOT_FOUND', 'job not found');
    if (!['queued', 'retry_wait'].includes(job.status)) throw jobError('JOB_TERMINAL', 'job is not queued');
    const at = now();
    if (job.deadline_at <= at) {
      const expired = db.prepare(`
        UPDATE bridge_jobs SET status='expired', finished_at=?, updated_at=?,
          error_code='DEADLINE_EXCEEDED', error_message='job deadline expired',
          version=version+1
        WHERE id=? AND version=? AND status IN ('queued','retry_wait')
      `).run(at, at, id, job.version);
      if (!expired.changes) throw jobError('VERSION_CONFLICT', 'job version changed');
      return parseJob(byId.get(id));
    }
    const nextAttempt = job.attempt_count + 1;
    const changed = db.prepare(`
      UPDATE bridge_jobs SET status='running', started_at=?, updated_at=?, worker_id=?,
        attempt_count=?, version=version+1
      WHERE id=? AND version=? AND status IN ('queued','retry_wait')
    `).run(at, at, workerId || null, nextAttempt, id, job.version);
    if (!changed.changes) throw jobError('VERSION_CONFLICT', 'job version changed');
    db.prepare(`
      INSERT INTO bridge_attempts(job_id, attempt_no, worker_id, started_at)
      VALUES (?, ?, ?, ?)
    `).run(id, nextAttempt, workerId || null, at);
    return parseJob(byId.get(id));
  });

  function startJob(id, workerId = null) {
    return startTransaction.immediate(String(id || '').trim(), workerId);
  }

  function persistResult(id, result) {
    const raw = JSON.stringify(result ?? null);
    const sha256 = crypto.createHash('sha256').update(raw).digest('hex');
    if (Buffer.byteLength(raw, 'utf8') <= 64 * 1024) {
      return { resultRef: null, resultSha256: sha256, preview: raw };
    }
    const filePath = path.join(resultDir, `${id}.json`);
    const tempPath = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tempPath, raw, 'utf8');
    fs.renameSync(tempPath, filePath);
    return {
      resultRef: path.relative(path.dirname(dbPath), filePath).replace(/\\/g, '/'),
      resultSha256: sha256,
      preview: JSON.stringify({ truncated: true, bytes: Buffer.byteLength(raw, 'utf8') })
    };
  }

  const completeTransaction = db.transaction((id, result, metrics) => {
    const job = byId.get(id);
    if (!job) throw jobError('JOB_NOT_FOUND', 'job not found');
    if (job.status !== 'running') throw jobError('JOB_TERMINAL', 'job is not running');
    const saved = persistResult(id, result);
    const at = now();
    const changed = db.prepare(`
      UPDATE bridge_jobs SET status='succeeded', finished_at=?, updated_at=?,
        result_ref=?, result_sha256=?, result_preview_json=?, queue_ms=?, run_ms=?,
        provider_ms=?, version=version+1 WHERE id=? AND version=? AND status='running'
    `).run(
      at, at, saved.resultRef, saved.resultSha256, saved.preview,
      metrics?.queueMs ?? null, metrics?.runMs ?? null, metrics?.providerMs ?? null,
      id, job.version
    );
    if (!changed.changes) throw jobError('VERSION_CONFLICT', 'job version changed');
    db.prepare(`
      UPDATE bridge_attempts SET finished_at=?, outcome='succeeded', run_ms=?, provider_ms=?
      WHERE job_id=? AND attempt_no=?
    `).run(at, metrics?.runMs ?? null, metrics?.providerMs ?? null, id, job.attempt_count);
    return parseJob(byId.get(id));
  });

  function completeJob(id, result, metrics = {}) {
    return completeTransaction.immediate(String(id || '').trim(), result, metrics);
  }

  const failTransaction = db.transaction((id, error) => {
    const job = byId.get(id);
    if (!job) throw jobError('JOB_NOT_FOUND', 'job not found');
    if (job.status !== 'running') throw jobError('JOB_TERMINAL', 'job is not running');
    const at = now();
    db.prepare(`
      UPDATE bridge_jobs SET status='failed', finished_at=?, updated_at=?, error_code=?,
        error_message=?, version=version+1 WHERE id=? AND version=? AND status='running'
    `).run(at, at, error?.code || 'INTERNAL_ERROR', String(error?.message || error || 'job failed').slice(0, 1000), id, job.version);
    db.prepare(`
      UPDATE bridge_attempts SET finished_at=?, outcome='failed', error_code=?
      WHERE job_id=? AND attempt_no=?
    `).run(at, error?.code || 'INTERNAL_ERROR', id, job.attempt_count);
    return parseJob(byId.get(id));
  });

  function failJob(id, error) {
    return failTransaction.immediate(String(id || '').trim(), error);
  }

  const cancelTransaction = db.transaction((id, expectedVersion, reason) => {
    const job = byId.get(id);
    if (!job) throw jobError('JOB_NOT_FOUND', 'job not found');
    if (job.status === 'cancelled') return parseJob(job);
    if (TERMINAL_STATUSES.has(job.status)) throw jobError('JOB_TERMINAL', 'job is already terminal');
    if (expectedVersion != null && Number(expectedVersion) !== job.version) {
      throw jobError('VERSION_CONFLICT', 'job version changed');
    }
    const at = now();
    const changed = db.prepare(`
      UPDATE bridge_jobs SET status='cancelled', finished_at=?, updated_at=?,
        error_code='JOB_CANCELLED', error_message=?, version=version+1
      WHERE id=? AND version=? AND status IN ('queued','retry_wait','running')
    `).run(at, at, String(reason || 'cancel requested').slice(0, 500), id, job.version);
    if (!changed.changes) throw jobError('VERSION_CONFLICT', 'job version changed');
    if (job.status === 'running') {
      db.prepare(`
        UPDATE bridge_attempts SET finished_at=?, outcome='cancelled', error_code='JOB_CANCELLED'
        WHERE job_id=? AND attempt_no=?
      `).run(at, id, job.attempt_count);
    }
    return parseJob(byId.get(id));
  });

  function cancelJob(id, options = {}) {
    return cancelTransaction.immediate(
      String(id || '').trim(),
      options.expectedVersion == null ? null : Number(options.expectedVersion),
      options.reason
    );
  }

  const recoverTransaction = db.transaction(() => {
    const at = now();
    db.prepare(`
      UPDATE bridge_attempts SET finished_at=?, outcome='failed', error_code='RUNTIME_RESTARTED'
      WHERE finished_at IS NULL AND job_id IN (SELECT id FROM bridge_jobs WHERE status='running')
    `).run(at);
    db.prepare(`
      UPDATE bridge_jobs SET status='failed', finished_at=?, updated_at=?,
        error_code='RUNTIME_RESTARTED', error_message='runtime restarted while job was running',
        version=version+1 WHERE status='running'
    `).run(at, at);
    db.prepare(`
      UPDATE bridge_jobs SET status='expired', finished_at=?, updated_at=?,
        error_code='DEADLINE_EXCEEDED', error_message='job deadline expired', version=version+1
      WHERE status IN ('queued','retry_wait') AND deadline_at <= ?
    `).run(at, at, at);
  });

  function recoverInterrupted() {
    recoverTransaction.immediate();
  }

  function expireDueJobs() {
    const at = now();
    return db.prepare(`
      UPDATE bridge_jobs SET status='expired', finished_at=?, updated_at=?,
        error_code='DEADLINE_EXCEEDED', error_message='job deadline expired',
        version=version+1
      WHERE status IN ('queued','retry_wait') AND deadline_at <= ?
    `).run(at, at, at).changes;
  }

  // Time: O(log n + limit), backed by the runnable queue index.
  function listRunnableJobs(limit = 100) {
    expireDueJobs();
    const boundedLimit = Math.max(1, Math.min(1000, Number(limit) || 100));
    const at = now();
    return db.prepare(`
      SELECT * FROM bridge_jobs
      WHERE status IN ('queued','retry_wait') AND deadline_at > ?
        AND (available_at IS NULL OR available_at <= ?)
      ORDER BY priority DESC, created_at ASC
      LIMIT ?
    `).all(at, at, boundedLimit).map(parseJob);
  }

  function snapshot() {
    const counts = Object.fromEntries(
      db.prepare('SELECT status, COUNT(*) AS count FROM bridge_jobs GROUP BY status')
        .all().map((row) => [row.status, row.count])
    );
    return { dbPath, counts, total: Object.values(counts).reduce((sum, value) => sum + value, 0) };
  }

  function prune(retentionMs = 7 * 24 * 60 * 60 * 1000) {
    const cutoff = now() - Math.max(60 * 60 * 1000, Number(retentionMs));
    return db.prepare(`
      DELETE FROM bridge_jobs WHERE finished_at IS NOT NULL AND finished_at < ?
    `).run(cutoff).changes;
  }

  function close() {
    db.close();
  }

  recoverInterrupted();
  return {
    dbPath,
    createJob,
    getJob,
    getVerifiedResultSnapshot,
    listSucceededJobs,
    listRecentJobs,
    startJob,
    completeJob,
    failJob,
    cancelJob,
    recoverInterrupted,
    expireDueJobs,
    listRunnableJobs,
    snapshot,
    prune,
    close
  };
}

module.exports = {
  createBridgeJobStore,
  hashRequest
};
