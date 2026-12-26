'use strict';

const ALLOWED_JOB_ACTIONS = new Set([
  'market_overview', 'headlines', 'company_news', 'filings',
  'close_package', 'ops_health', 'system_health'
]);

const HTTP_BY_CODE = {
  INVALID_ARGUMENT: 400,
  INVALID_ACTION: 400,
  DEADLINE_OUT_OF_RANGE: 400,
  ACTION_NOT_ALLOWED: 403,
  JOB_NOT_FOUND: 404,
  IDEMPOTENCY_CONFLICT: 409,
  VERSION_CONFLICT: 409,
  JOB_TERMINAL: 409,
  PAYLOAD_TOO_LARGE: 413,
  BRIDGE_QUEUE_FULL: 429,
  PROVIDER_RATE_LIMITED: 429,
  WORKER_UNAVAILABLE: 503,
  PROVIDER_UNAVAILABLE: 503,
  CIRCUIT_OPEN: 503,
  DEADLINE_EXCEEDED: 504
};

function requestId(req) {
  return String(req.headers['x-request-id'] || `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`);
}

function sendError(res, error, id) {
  const code = String(error?.code || 'INTERNAL_ERROR');
  return res.status(HTTP_BY_CODE[code] || 500).json({
    ok: false,
    error: {
      code,
      message: String(error?.message || 'internal error').slice(0, 500),
      retryable: Boolean(error?.retryable),
      requestId: id
    }
  });
}

function parseEtagVersion(value) {
  const match = String(value || '').match(/^(?:W\/)?"?(\d+)"?$/);
  return match ? Number(match[1]) : null;
}

function registerBridgeRoutes(app, context = {}) {
  const { bridgeRuntime, jobStore } = context;
  if (!bridgeRuntime || !jobStore) throw new Error('bridge routes require runtime and job store');
  let stopped = false;
  const scheduledJobs = new Map();
  const runningJobs = new Set();

  app.use('/api/bridge', (req, res, next) => {
    if (!stopped) return next();
    return sendError(res, {
      code: 'WORKER_UNAVAILABLE', message: 'bridge is stopping', retryable: true
    }, requestId(req));
  });

  function scheduleJob(job) {
    if (stopped || !job || !['queued', 'retry_wait'].includes(job.status) || scheduledJobs.has(job.id)) return;
    scheduledJobs.set(job.id, setImmediate(() => {
      scheduledJobs.delete(job.id);
      if (stopped) return;
      const execution = executeJob(job).finally(() => runningJobs.delete(execution));
      runningJobs.add(execution);
    }));
  }

  async function executeJob(job) {
    let running;
    try {
      running = jobStore.startJob(job.id, 'bridge-runtime');
      if (running.status !== 'running') return;
      const startedAt = checkDeadline(running);
      const result = await bridgeRuntime.execute(running.action, running.input, {
        timeoutMs: running.deadlineAt - startedAt,
        deadlineAt: running.deadlineAt,
        priority: running.priority,
        cache: false,
        traceId: running.id
      });
      const finishedAt = checkDeadline(running);
      jobStore.completeJob(running.id, result, { runMs: finishedAt - startedAt });
    } catch (error) {
      if (!running) return;
      try { jobStore.failJob(running.id, error); } catch {}
    }
  }

  function checkDeadline(job) {
    const now = Date.now();
    if (job.deadlineAt <= now) {
      const error = new Error('bridge job deadline expired');
      error.code = 'DEADLINE_EXCEEDED';
      throw error;
    }
    return now;
  }

  app.post('/api/bridge/jobs', (req, res) => {
    const id = requestId(req);
    try {
      const action = String(req.body?.action || '').trim();
      if (!ALLOWED_JOB_ACTIONS.has(action)) {
        const error = new Error(`action is not allowed for jobs: ${action}`);
        error.code = 'ACTION_NOT_ALLOWED';
        throw error;
      }
      const key = String(req.headers['idempotency-key'] || '').trim();
      if (!key) {
        const error = new Error('Idempotency-Key header is required');
        error.code = 'INVALID_ARGUMENT';
        throw error;
      }
      const created = jobStore.createJob({
        action,
        input: req.body?.input || {},
        priority: req.body?.priority,
        deadlineMs: req.body?.deadlineMs,
        idempotencyKey: key,
        maxAttempts: 1
      });
      scheduleJob(created.job);
      const status = created.idempotencyReplayed && ['succeeded', 'failed', 'cancelled', 'expired'].includes(created.job.status)
        ? 200 : 202;
      return res.status(status).json({
        ok: true,
        data: {
          job: {
            ...created.job,
            pollUrl: `/api/bridge/jobs/${created.job.id}`
          }
        },
        meta: { requestId: id, idempotencyReplayed: created.idempotencyReplayed }
      });
    } catch (error) {
      return sendError(res, error, id);
    }
  });

  app.get('/api/bridge/jobs/:id', (req, res) => {
    const id = requestId(req);
    try {
      const job = jobStore.getJob(req.params.id);
      if (!job) {
        const error = new Error('job not found');
        error.code = 'JOB_NOT_FOUND';
        throw error;
      }
      res.setHeader('ETag', `W/"${job.version}"`);
      return res.json({ ok: true, data: { job }, meta: { requestId: id } });
    } catch (error) {
      return sendError(res, error, id);
    }
  });

  app.post('/api/bridge/jobs/:id/cancel', (req, res) => {
    const id = requestId(req);
    try {
      const expectedVersion = parseEtagVersion(req.headers['if-match']);
      if (expectedVersion == null) {
        const error = new Error('If-Match with the current job version is required');
        error.code = 'INVALID_ARGUMENT';
        throw error;
      }
      const job = jobStore.cancelJob(req.params.id, {
        expectedVersion,
        reason: req.body?.reason
      });
      bridgeRuntime.cancel?.(job.id);
      res.setHeader('ETag', `W/"${job.version}"`);
      return res.json({ ok: true, data: { job }, meta: { requestId: id } });
    } catch (error) {
      return sendError(res, error, id);
    }
  });

  app.get('/api/bridge/status', (req, res) => {
    const id = requestId(req);
    return res.json({
      ok: true,
      data: {
        runtime: bridgeRuntime.snapshot(),
        jobs: jobStore.snapshot()
      },
      meta: { requestId: id }
    });
  });

  app.get('/api/bridge/metrics', (req, res) => {
    const id = requestId(req);
    const runtime = bridgeRuntime.snapshot();
    return res.json({
      ok: true,
      data: {
        window: String(req.query?.window || '5m'),
        action: req.query?.action || null,
        counters: {
          completed: runtime.completed,
          failed: runtime.failed,
          queueRejected: runtime.queueRejected,
          cacheHits: runtime.cacheHits,
          singleFlightHits: runtime.singleFlightHits
        },
        queueDepth: runtime.queueDepth,
        workers: runtime.workers
      },
      meta: { requestId: id }
    });
  });

  const recovery = setImmediate(() => {
    if (stopped) return;
    try {
      for (const job of jobStore.listRunnableJobs?.(100) || []) scheduleJob(job);
    } catch {}
  });

  // Stop scheduling before runtime shutdown. Drain the resulting job writes before closing SQLite.
  return {
    stop() {
      stopped = true;
      clearImmediate(recovery);
      for (const handle of scheduledJobs.values()) clearImmediate(handle);
      scheduledJobs.clear();
    },
    async drain() {
      await Promise.all(runningJobs);
    }
  };
}

module.exports = {
  registerBridgeRoutes,
  parseEtagVersion
};
