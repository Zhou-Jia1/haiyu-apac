'use strict';

const childProcess = require('node:child_process');
const crypto = require('crypto');
const readline = require('readline');

const ALLOWED_ACTIONS = new Set([
  'status', 'market_snapshot', 'market_overview', 'quote', 'fx', 'headlines',
  'company_news', 'filings', 'close_package', 'ops_health', 'system_health'
]);

const DEFAULT_CACHE_TTL_MS = {
  status: 30000,
  market_snapshot: 3000,
  market_overview: 10000,
  quote: 3000,
  fx: 30000,
  headlines: 60000,
  company_news: 60000,
  filings: 300000,
  ops_health: 30000,
  system_health: 30000
};

function errorWithCode(code, message, retryable = false) {
  const error = new Error(message);
  error.code = code;
  error.retryable = retryable;
  return error;
}

function deadlineError(action) {
  return errorWithCode('DEADLINE_EXCEEDED', `${action} exceeded its end-to-end deadline`, true);
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== 'object') return value;
  const output = {};
  for (const key of Object.keys(value).sort()) output[key] = stableValue(value[key]);
  return output;
}

function cacheKey(action, payload) {
  return crypto.createHash('sha256')
    .update(`${action}:${JSON.stringify(stableValue(payload))}`)
    .digest('hex');
}

function createBridgeRuntime(options = {}) {
  const pythonExe = options.pythonExe || 'python';
  const cwd = options.cwd || process.cwd();
  const buildEnv = typeof options.buildEnv === 'function' ? options.buildEnv : () => ({ ...process.env });
  const workerCount = Math.max(1, Math.min(4, Number(options.workerCount || 2)));
  const perWorkerConcurrency = Math.max(1, Math.min(8, Number(options.perWorkerConcurrency || 4)));
  const maxQueue = Math.max(1, Number(options.maxQueue || 40));
  const maxCacheEntries = Math.max(1, Number(options.maxCacheEntries || 1000));
  const readyTimeoutMs = Math.max(1000, Number(options.readyTimeoutMs || 10000));
  const cancelGraceMs = Math.max(25, Math.min(1000, Number(options.cancelGraceMs || 150)));
  const cacheTtlMs = { ...DEFAULT_CACHE_TTL_MS, ...(options.cacheTtlMs || {}) };

  let sequence = 0;
  let lifecycle = 'stopped';
  let lifecycleEpoch = 0;
  let startingPromise = null;
  let stoppingPromise = null;
  let cacheSweepTimer = null;
  const workers = Array.from({ length: workerCount }, (_, index) => createWorker(index));
  const queue = [];
  const requests = new Map();
  const singleFlights = new Map();
  const cache = new Map();
  const state = {
    startedAt: null,
    completed: 0,
    failed: 0,
    cancelled: 0,
    timedOut: 0,
    queueRejected: 0,
    cacheHits: 0,
    singleFlightHits: 0,
    lastError: null,
    lastDurationMs: null
  };

  function createWorker(index) {
    return {
      index,
      generation: 0,
      child: null,
      ready: false,
      active: 0,
      cancelling: 0,
      quarantined: false,
      restarts: 0,
      failureStreak: 0,
      stderr: '',
      readyResolve: null,
      readyReject: null,
      restartTimer: null
    };
  }

  function ensureCacheSweep() {
    if (cacheSweepTimer) return;
    cacheSweepTimer = setInterval(() => {
      const at = Date.now();
      for (const [key, entry] of cache) {
        if (entry.expiresAt <= at) cache.delete(key);
      }
    }, 60000);
    cacheSweepTimer.unref?.();
  }

  function readCache(key) {
    const entry = cache.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      cache.delete(key);
      return undefined;
    }
    cache.delete(key);
    cache.set(key, entry);
    return entry.data;
  }

  // Time: amortized O(1), Space: O(maxCacheEntries).
  function writeCache(key, data, ttlMs) {
    cache.delete(key);
    cache.set(key, { data, expiresAt: Date.now() + ttlMs });
    while (cache.size > maxCacheEntries) cache.delete(cache.keys().next().value);
  }

  function requestPayload(request) {
    const remainingMs = request.deadlineAt - Date.now();
    if (remainingMs <= 0) throw deadlineError(request.action);
    const raw = `${JSON.stringify({
      requestId: request.id,
      action: request.action,
      payload: request.payload,
      deadlineMs: remainingMs,
      deadlineAt: request.deadlineAt,
      priority: request.priority,
      traceId: request.traceId
    })}\n`;
    if (Buffer.byteLength(raw, 'utf8') > 1024 * 1024) {
      throw errorWithCode('PAYLOAD_TOO_LARGE', 'bridge request exceeds 1 MiB');
    }
    if (request.deadlineAt <= Date.now()) throw deadlineError(request.action);
    return raw;
  }

  function writeRaw(worker, raw) {
    return new Promise((resolve, reject) => {
      const child = worker.child;
      if (!child || child.killed || !child.stdin || !child.stdin.writable || child.stdin.destroyed) {
        reject(errorWithCode('WORKER_UNAVAILABLE', 'bridge worker input is unavailable', true));
        return;
      }
      try {
        child.stdin.write(raw, 'utf8', (error) => {
          if (error) reject(errorWithCode('WORKER_UNAVAILABLE', error.message, true));
          else resolve();
        });
      } catch (error) {
        reject(errorWithCode('WORKER_UNAVAILABLE', error.message, true));
      }
    });
  }

  function finishCaller(request, error, data) {
    clearTimeout(request.timer);
    state.lastDurationMs = Date.now() - (request.startedAt || request.queuedAt);
    if (error) {
      state.failed += 1;
      if (error.code === 'JOB_CANCELLED') state.cancelled += 1;
      if (error.code === 'DEADLINE_EXCEEDED') state.timedOut += 1;
      state.lastError = error.message;
      request.reject(error);
    } else {
      state.completed += 1;
      state.lastError = null;
      request.resolve(data);
    }
  }

  function settleRequest(request, error, data) {
    if (!requests.delete(request.id)) return;
    const worker = workers[request.workerIndex];
    worker.active -= 1;
    if (request.cancelTimer) {
      // Any terminal reply confirms the slot is free. Its result can no longer reach the caller.
      clearTimeout(request.cancelTimer);
      worker.cancelling -= 1;
    } else {
      finishCaller(request, error, data);
    }
    schedule();
  }

  function rejectWorkerRequests(worker, code, message) {
    for (const request of Array.from(requests.values())) {
      if (request.workerIndex !== worker.index || request.workerGeneration !== worker.generation) continue;
      settleRequest(request, errorWithCode(code, message, true));
    }
  }

  function quarantineWorker(worker, error) {
    if (!worker.child || worker.quarantined) return;
    // Fence this generation before releasing any slot. Never replay dispatched work.
    worker.quarantined = true;
    worker.ready = false;
    state.lastError = String(error?.message || error || 'bridge worker quarantined');
    rejectWorkerRequests(worker, 'WORKER_UNAVAILABLE', state.lastError);
    try { worker.child.kill('SIGKILL'); } catch {}
  }

  function sendRequestFrame(request, raw) {
    const worker = workers[request.workerIndex];
    void writeRaw(worker, raw).catch((error) => {
      if (requests.get(request.id) === request) quarantineWorker(worker, error);
    });
  }

  function cancelActive(request, error) {
    const worker = workers[request.workerIndex];
    worker.cancelling += 1;
    finishCaller(request, error);
    request.cancelTimer = setTimeout(() => {
      if (requests.get(request.id) !== request) return;
      quarantineWorker(worker, new Error('bridge worker did not acknowledge cancellation'));
    }, cancelGraceMs);
    sendRequestFrame(request, `${JSON.stringify({ type: 'cancel', requestId: request.id })}\n`);
  }

  function handleWorkerMessage(worker, message) {
    if (message?.type === 'ready') {
      worker.ready = true;
      worker.failureStreak = 0;
      worker.readyResolve?.(worker);
      worker.readyResolve = null;
      worker.readyReject = null;
      schedule();
      return;
    }
    const id = String(message?.requestId || '');
    const request = requests.get(id);
    if (!request || request.workerIndex !== worker.index || request.workerGeneration !== worker.generation) return;
    // A readable pipe can run before an overdue timer. The reply already proves the slot is free.
    if (request.deadlineAt <= Date.now()) {
      settleRequest(request, deadlineError(request.action));
      return;
    }
    if (!message.ok) {
      const detail = message.error || {};
      settleRequest(
        request,
        errorWithCode(detail.code || 'WORKER_ERROR', detail.message || 'bridge worker failed', Boolean(detail.retryable))
      );
      return;
    }
    settleRequest(request, null, message.data);
  }

  function spawnWorker(worker, epoch) {
    if (worker.child) {
      if (worker.ready) return Promise.resolve(worker);
      return Promise.reject(errorWithCode('WORKER_UNAVAILABLE', 'bridge worker is already starting', true));
    }
    worker.generation += 1;
    worker.ready = false;
    worker.quarantined = false;
    worker.stderr = '';
    const generation = worker.generation;
    const child = childProcess.spawn(pythonExe, ['-m', 'apac_mcp.bridge_worker'], {
      cwd,
      env: buildEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });
    worker.child = child;
    const isCurrent = () => worker.child === child && worker.generation === generation &&
      !worker.quarantined && lifecycleEpoch === epoch && (lifecycle === 'running' || lifecycle === 'starting');
    const readyPromise = new Promise((resolve, reject) => {
      worker.readyResolve = resolve;
      worker.readyReject = reject;
    });
    const readyTimer = setTimeout(() => {
      if (!isCurrent() || worker.ready) return;
      const error = errorWithCode('WORKER_START_TIMEOUT', 'bridge worker did not become ready', true);
      worker.readyReject?.(error);
      quarantineWorker(worker, error);
    }, readyTimeoutMs);

    const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', (line) => {
      if (!isCurrent() || !line.trim()) return;
      try {
        handleWorkerMessage(worker, JSON.parse(line));
      } catch {
        quarantineWorker(worker, errorWithCode('WORKER_PROTOCOL_ERROR', 'bridge worker returned invalid NDJSON', true));
      }
    });
    child.stderr.on('data', (chunk) => {
      if (!isCurrent()) return;
      worker.stderr = `${worker.stderr}${chunk.toString()}`.slice(-8192);
    });
    child.stdin.on('error', (error) => {
      if (isCurrent()) quarantineWorker(worker, error);
    });
    child.on('error', (error) => {
      if (!isCurrent()) return;
      state.lastError = error.message;
      worker.readyReject?.(error);
      quarantineWorker(worker, error);
    });
    child.on('close', (code) => {
      clearTimeout(readyTimer);
      lines.close();
      if (worker.generation !== generation || worker.child !== child) return;
      worker.ready = false;
      worker.child = null;
      worker.readyReject?.(errorWithCode('WORKER_UNAVAILABLE', `bridge worker exited (${code})`, true));
      worker.readyResolve = null;
      worker.readyReject = null;
      rejectWorkerRequests(worker, 'WORKER_UNAVAILABLE', `bridge worker exited (${code})`);
      if ((lifecycle === 'running' || lifecycle === 'starting') && lifecycleEpoch === epoch) {
        worker.restarts += 1;
        worker.failureStreak += 1;
        const delay = Math.min(30000, 500 * (2 ** Math.min(worker.failureStreak - 1, 6)));
        worker.restartTimer = setTimeout(() => {
          if (!worker.child && (lifecycle === 'running' || lifecycle === 'starting') && lifecycleEpoch === epoch) {
            void spawnWorker(worker, epoch).catch((error) => { state.lastError = error.message; });
          }
        }, delay);
        worker.restartTimer.unref?.();
      }
    });
    return readyPromise.finally(() => clearTimeout(readyTimer));
  }

  async function terminateWorkers(reason) {
    for (const worker of workers) {
      clearTimeout(worker.restartTimer);
      worker.restartTimer = null;
      if (!worker.child) continue;
      worker.ready = false;
      worker.readyReject?.(errorWithCode('WORKER_UNAVAILABLE', reason, true));
      try { worker.child.stdin.end(); } catch {}
    }
    await Promise.all(workers.map((worker) => new Promise((resolve, reject) => {
      if (!worker.child) return resolve();
      const child = worker.child;
      let closeTimer;
      const killTimer = setTimeout(() => {
        // Sending SIGKILL is not proof of exit. Do not reuse this worker until close.
        worker.quarantined = true;
        closeTimer = setTimeout(() => {
          child.removeListener('close', onClose);
          state.lastError = `bridge worker ${worker.index} did not close after forced termination`;
          reject(errorWithCode('WORKER_STOP_TIMEOUT', state.lastError, true));
        }, 1000);
        try { child.kill('SIGKILL'); } catch {}
      }, 3000);
      function onClose() {
        clearTimeout(killTimer);
        clearTimeout(closeTimer);
        resolve();
      }
      child.once('close', onClose);
    })));
    state.lastError = reason || state.lastError;
  }

  async function start() {
    if (lifecycle === 'running') return snapshot();
    if (lifecycle === 'stopping') throw errorWithCode('WORKER_UNAVAILABLE', 'bridge is stopping', true);
    if (startingPromise) return startingPromise;
    const epoch = ++lifecycleEpoch;
    lifecycle = 'starting';
    ensureCacheSweep();
    startingPromise = (async () => {
      try {
        await Promise.all(workers.map((worker) => spawnWorker(worker, epoch)));
        if (lifecycleEpoch !== epoch || lifecycle !== 'starting') {
          throw errorWithCode('WORKER_UNAVAILABLE', 'bridge startup was superseded', true);
        }
        lifecycle = 'running';
        state.startedAt = new Date().toISOString();
        schedule();
        return snapshot();
      } catch (error) {
        if (lifecycleEpoch === epoch) {
          while (queue.length) finishCaller(queue.shift(), error);
          await shutdown(error.message);
        }
        throw error;
      }
    })();
    try {
      return await startingPromise;
    } finally {
      startingPromise = null;
    }
  }

  function chooseWorker() {
    return workers
      .filter((worker) => worker.ready && !worker.cancelling && worker.child && worker.active < perWorkerConcurrency)
      .sort((a, b) => a.active - b.active || a.index - b.index)[0] || null;
  }

  function expireRequest(request) {
    const error = deadlineError(request.action);
    if (request.workerIndex < 0) {
      const index = queue.indexOf(request);
      if (index < 0) return;
      queue.splice(index, 1);
      finishCaller(request, error);
    } else if (requests.has(request.id) && !request.cancelTimer) {
      cancelActive(request, error);
    }
  }

  // Time: O(q log q), auxiliary Space: O(q) worst case, q <= maxQueue (40 by default).
  function schedule() {
    if (lifecycle !== 'running' || !queue.length) return;
    queue.sort((a, b) => b.priority - a.priority || a.queuedAt - b.queuedAt);
    while (queue.length) {
      const request = queue[0];
      if (request.deadlineAt <= Date.now()) {
        expireRequest(request);
        continue;
      }
      const worker = chooseWorker();
      if (!worker) break;
      queue.shift();
      let raw;
      try {
        raw = requestPayload(request);
      } catch (error) {
        finishCaller(request, error);
        continue;
      }
      request.workerIndex = worker.index;
      request.workerGeneration = worker.generation;
      request.startedAt = Date.now();
      worker.active += 1;
      requests.set(request.id, request);
      sendRequestFrame(request, raw);
    }
  }

  function enqueue(action, payload, options, deadlineAt) {
    const queuedAt = Date.now();
    if (deadlineAt <= queuedAt) return Promise.reject(deadlineError(action));
    if (queue.length >= maxQueue) {
      state.queueRejected += 1;
      return Promise.reject(errorWithCode('BRIDGE_QUEUE_FULL', 'bridge queue is full', true));
    }
    const priority = Math.max(0, Math.min(9, Number(options.priority || 3)));
    return new Promise((resolve, reject) => {
      const request = {
        id: `bridge_${queuedAt.toString(36)}_${(++sequence).toString(36)}`,
        action,
        payload,
        deadlineAt,
        priority,
        traceId: String(options.traceId || '').trim() || null,
        queuedAt,
        resolve,
        reject,
        timer: null,
        cancelTimer: null,
        workerIndex: -1,
        workerGeneration: -1,
        startedAt: 0
      };
      request.timer = setTimeout(() => expireRequest(request), deadlineAt - queuedAt);
      queue.push(request);
      // Queue before cold start so cancellation and deadlines also apply while Python is loading.
      if (lifecycle === 'stopped') void start().catch(() => { /* start rejects the pending queue */ });
      else schedule();
    });
  }

  async function waitForFlight(flight, action, deadlineAt) {
    // This caller owns only its wait, not the underlying request or cache fill.
    let timer;
    const timeout = deadlineError(action);
    try {
      const result = await Promise.race([
        flight,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(timeout), deadlineAt - Date.now());
        })
      ]);
      if (Date.now() >= deadlineAt) throw timeout;
      return result;
    } catch (error) {
      if (error === timeout) {
        state.timedOut += 1;
        state.failed += 1;
        state.lastError = error.message;
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async function execute(action, payload = {}, options = {}) {
    const normalizedAction = String(action || '').trim();
    if (!ALLOWED_ACTIONS.has(normalizedAction)) {
      throw errorWithCode('ACTION_NOT_ALLOWED', `unsupported bridge action: ${normalizedAction}`);
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw errorWithCode('INVALID_ARGUMENT', 'bridge payload must be an object');
    }
    if (lifecycle === 'stopping') throw errorWithCode('WORKER_UNAVAILABLE', 'bridge is stopping', true);
    const timeoutMs = Math.max(100, Math.min(Number(options.timeoutMs || 22000), 180000));
    const deadlineAt = Math.min(Date.now() + timeoutMs, options.deadlineAt ?? Infinity);
    if (!Number.isFinite(deadlineAt)) throw errorWithCode('INVALID_ARGUMENT', 'invalid bridge deadline');
    if (deadlineAt <= Date.now()) throw deadlineError(normalizedAction);
    const ttlMs = options.cache === false ? 0 : Math.max(0, Number(cacheTtlMs[normalizedAction] || 0));
    if (!ttlMs) return enqueue(normalizedAction, payload, options, deadlineAt);
    const key = cacheKey(normalizedAction, payload);
    const cached = readCache(key);
    if (cached !== undefined) {
      state.cacheHits += 1;
      return cached;
    }
    // Jobs with independent cancellation identities must not share an in-flight promise.
    if (!options.traceId && singleFlights.has(key)) {
      state.singleFlightHits += 1;
      return waitForFlight(singleFlights.get(key), normalizedAction, deadlineAt);
    }
    const execution = enqueue(normalizedAction, payload, options, deadlineAt);
    const epoch = lifecycleEpoch;
    const result = execution.then((data) => {
      if (lifecycleEpoch === epoch && lifecycle === 'running') writeCache(key, data, ttlMs);
      return data;
    });
    if (options.traceId) return result;
    const promise = result.finally(() => {
      if (singleFlights.get(key) === promise) singleFlights.delete(key);
    });
    singleFlights.set(key, promise);
    return promise;
  }

  function run(action, payload = {}, timeoutOrOptions = {}) {
    const runOptions = typeof timeoutOrOptions === 'number'
      ? { timeoutMs: timeoutOrOptions }
      : timeoutOrOptions;
    return execute(action, payload, runOptions);
  }

  function cancel(traceId) {
    const normalizedTraceId = String(traceId || '').trim();
    if (!normalizedTraceId) return 0;
    const error = errorWithCode('JOB_CANCELLED', 'bridge request was cancelled', false);
    let count = 0;
    for (let index = queue.length - 1; index >= 0; index -= 1) {
      if (String(queue[index].traceId || '') !== normalizedTraceId) continue;
      const [request] = queue.splice(index, 1);
      finishCaller(request, error);
      count += 1;
    }
    for (const request of Array.from(requests.values())) {
      if (request.traceId !== normalizedTraceId || request.cancelTimer) continue;
      cancelActive(request, error);
      count += 1;
    }
    schedule();
    return count;
  }

  function snapshot() {
    return {
      protocol: 'bridge.v1',
      lifecycle,
      started: lifecycle === 'running',
      shuttingDown: lifecycle === 'stopping',
      queueDepth: queue.length,
      active: requests.size,
      cacheEntries: cache.size,
      maxCacheEntries,
      ...state,
      workers: workers.map((worker) => ({
        index: worker.index,
        pid: worker.child?.pid || null,
        ready: worker.ready,
        active: worker.active,
        generation: worker.generation,
        restarts: worker.restarts,
        lastStderr: worker.stderr || null
      }))
    };
  }

  function shutdown(reason = 'bridge runtime shutdown') {
    if (stoppingPromise) return stoppingPromise;
    if (lifecycle === 'stopped' && !startingPromise) return Promise.resolve();
    ++lifecycleEpoch;
    lifecycle = 'stopping';
    clearInterval(cacheSweepTimer);
    cacheSweepTimer = null;
    while (queue.length) finishCaller(queue.shift(), errorWithCode('WORKER_UNAVAILABLE', reason, true));
    for (const request of Array.from(requests.values())) {
      settleRequest(request, errorWithCode('WORKER_UNAVAILABLE', reason, true));
    }
    singleFlights.clear();
    cache.clear();
    stoppingPromise = terminateWorkers(reason).then(() => {
      lifecycle = 'stopped';
    }).finally(() => {
      stoppingPromise = null;
    });
    return stoppingPromise;
  }

  async function restart(reason = 'bridge runtime restart') {
    await shutdown(reason);
    return start();
  }

  return { start, execute, run, cancel, snapshot, shutdown, restart, killAll: shutdown };
}

module.exports = {
  ALLOWED_ACTIONS,
  createBridgeRuntime
};
