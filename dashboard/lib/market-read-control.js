"use strict";

// One workbench, one provider. The shared object is only a read of the
// provider response. Each caller still verifies, authorizes and persists it.
const MAX_ACTIVE = 2, MAX_WAITING = 32, QUEUE_TIMEOUT_MS = 8000;
const messages = {
  CENTER_BUSY: "行情读取繁忙，请稍后重试。",
  CENTER_CLOSING: "工作台正在关闭。",
  PROVIDER_TIMEOUT: "等待行情读取超时。",
  RATE_LIMITED: "行情源限流，请稍后手动重试。",
};
function failure(code) {
  return Object.assign(new Error(messages[code]), {code});
}
function createMarketReadControl({ transport, now }) {
  const active = new Map(), waiting = new Map();
  let closing = false, cooldownUntil = 0, started = 0, coalesced = 0;

  function rejectWaiting(code) {
    for (const task of waiting.values()) {
      clearTimeout(task.timer);
      task.reject(failure(code));
    }
    waiting.clear();
  }
  async function run(task) {
    active.set(task.key, task);
    started++;
    try {
      task.resolve(await transport(...task.args));
    } catch (error) {
      if (error?.code === "RATE_LIMITED") {
        cooldownUntil = Math.max(cooldownUntil, error.retryAt ?? now() + 60000);
        rejectWaiting("RATE_LIMITED");
      }
      task.reject(error);
    } finally {
      active.delete(task.key);
      const next = waiting.values().next().value;
      if (next) {
        clearTimeout(next.timer);
        waiting.delete(next.key);
        void run(next);
      }
    }
  }
  function read(symbol, interval, range, allowQueue = false) {
    if (closing) throw failure("CENTER_CLOSING");
    if (now() < cooldownUntil) throw failure("RATE_LIMITED");
    const args = [symbol, interval, range], key = JSON.stringify(args);
    // A permission-sensitive research action may join a read already sent,
    // but must never wait to dispatch later under a potentially revoked grant.
    const existing = active.get(key) || (allowQueue && waiting.get(key));
    if (existing) {
      coalesced++;
      return existing.promise;
    }
    if (active.size >= MAX_ACTIVE && (!allowQueue || waiting.size >= MAX_WAITING))
      throw failure("CENTER_BUSY");
    const task = { ...Promise.withResolvers(), key, args };
    if (active.size < MAX_ACTIVE) void run(task);
    else {
      waiting.set(key, task);
      task.timer = setTimeout(() => {
        if (waiting.delete(key)) task.reject(failure("PROVIDER_TIMEOUT"));
      }, QUEUE_TIMEOUT_MS);
    }
    return task.promise;
  }
  async function close() {
    closing = true;
    rejectWaiting("CENTER_CLOSING");
    await Promise.allSettled([...active.values()].map(task => task.promise));
  }
  function status() {
    return { active:active.size, queued:waiting.size, started, coalesced,
      cooldownUntil:cooldownUntil > now() ? cooldownUntil : null };
  }
  return { read, close, status };
}

// Do not enqueue an entire plan list behind interactive reads. A failed
// symbol must not prevent the remaining independent prices from updating.
async function readPlanQuotes(plans, quote, closing) {
  const unique = new Map(plans.map(plan => [plan.mode + ":" + plan.symbol, plan]));
  const pending = unique.values(), quotes = [];
  async function worker() {
    while (!closing()) {
      const { value, done } = pending.next();
      if (done) return;
      try { quotes.push(await quote(value.mode, value.symbol)); }
      catch { /* leave the last recorded price untouched */ }
    }
  }
  await Promise.all(Array.from({length:MAX_ACTIVE}, worker));
  return quotes;
}
module.exports = { createMarketReadControl, readPlanQuotes };
