"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createDecisionLedger } = require("../lib/decision-ledger");
const { createDecisionQueue } = require("../lib/decision-queue");
function fixture() {
  let at = 1900000000000;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apac-queue-"));
  const dbPath = path.join(dir, "paper.db");
  const ledger = createDecisionLedger({ dbPath, now: () => at });
  const queue = createDecisionQueue({ dbPath, now: () => at });
  return {
    ledger,
    queue,
    advance: (ms) => (at += ms),
    now: () => at,
    close() {
      queue.close();
      ledger.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
test("price invalidation requires fresh quotes; stale/missing quotes cannot clear a triggered fact", () => {
  const f = fixture();
  try {
    f.ledger.createPlan({
      idempotencyKey: "queue-price-plan-001",
      mode: "cn",
      accountAlias: "market-hub:cn",
      market: "CN",
      symbol: "600000",
      side: "BUY",
      revision: {
        thesis: "触及失效条件检查",
        targetShares: 100,
        currency: "CNY",
        stopPrice: 9,
        maxSlippageBps: 20,
        evidenceIds: [],
      },
    });
    f.queue.updatePrices([
      {
        mode: "cn",
        symbol: "600000",
        price: 8,
        capturedAt: f.now(),
        stale: false,
      },
    ]);
    f.queue.scan();
    const item = f.queue.list().items.find((x) => x.kind === "PRICE_TRIGGER");
    assert.ok(item);
    f.advance(60001);
    f.queue.scan();
    assert.equal(f.queue.get(item.id).status, "OPEN");
    f.queue.updatePrices([
      {
        mode: "cn",
        symbol: "600000",
        price: 10,
        capturedAt: f.now(),
        stale: false,
      },
    ]);
    f.queue.scan();
    assert.equal(f.queue.get(item.id).status, "RESOLVED");
  } finally {
    f.close();
  }
});
test("queue deduplicates facts, keeps acknowledgement, supersedes revised facts and enforces CAS", () => {
  const f = fixture();
  try {
    const fact = {
      key: "evidence:plan:r1",
      planId: "plan",
      revisionId: "r1",
      mode: "cn",
      kind: "EVIDENCE_INVALID",
      priority: 1,
      title: "证据到期",
      detail: "更新证据",
    };
    f.queue.synchronize([fact], { plan: "r1" });
    f.queue.synchronize([fact], { plan: "r1" });
    const item = f.queue.list().items[0];
    assert.equal(f.queue.list().items.length, 1);
    const ack = f.queue.act({
      id: item.id,
      action: "ACKNOWLEDGE",
      expectedVersion: item.version,
      idempotencyKey: "queue-action-001",
    });
    f.queue.synchronize([fact], { plan: "r1" });
    assert.equal(f.queue.get(item.id).status, "ACKNOWLEDGED");
    assert.throws(
      () =>
        f.queue.act({
          id: item.id,
          action: "REOPEN",
          expectedVersion: item.version,
          idempotencyKey: "queue-action-002",
        }),
      (e) => e.code === "VERSION_CONFLICT",
    );
    f.queue.synchronize([], { plan: "r2" });
    assert.equal(f.queue.get(item.id).status, "SUPERSEDED");
    assert.equal(ack.version, 1);
  } finally {
    f.close();
  }
});
test("P0 cannot be snoozed; P1 snoozes durably and wakes once with replay-safe actions", () => {
  const f = fixture();
  try {
    const base = {
      planId: "p",
      revisionId: "r",
      mode: "cn",
      kind: "TEST",
      title: "待办",
      detail: "详情",
    };
    f.queue.synchronize([
      { ...base, key: "p0", priority: 0 },
      { ...base, key: "p1", priority: 1 },
    ]);
    const [critical, normal] = f.queue.list().items;
    assert.throws(
      () =>
        f.queue.act({
          id: critical.id,
          action: "SNOOZE",
          until: f.now() + 10000,
          expectedVersion: 0,
          idempotencyKey: "queue-p0-snooze",
        }),
      (e) => e.code === "QUEUE_CRITICAL_CANNOT_SNOOZE",
    );
    const command = {
      id: normal.id,
      action: "SNOOZE",
      until: f.now() + 10000,
      expectedVersion: 0,
      idempotencyKey: "queue-p1-snooze",
    };
    const first = f.queue.act(command);
    assert.deepEqual(f.queue.act(command), first);
    f.advance(10001);
    f.queue.synchronize([
      { ...base, key: "p0", priority: 0 },
      { ...base, key: "p1", priority: 1 },
    ]);
    assert.equal(f.queue.get(normal.id).status, "OPEN");
    assert.equal(f.queue.get(normal.id).version, 2);
  } finally {
    f.close();
  }
});
test("queue derives expiry from actual Decision facts without introducing manual Paper activity", () => {
  const f = fixture();
  try {
    const plan = f.ledger.createPlan({
      idempotencyKey: "queue-plan-0001",
      mode: "cn",
      accountAlias: "market-hub:cn",
      market: "CN",
      symbol: "600000",
      side: "BUY",
      validUntil: f.now() + 1000,
      revision: {
        thesis: "短期观点",
        targetShares: 100,
        currency: "CNY",
        maxSlippageBps: 20,
        evidenceIds: [],
      },
    });
    f.queue.scan();
    f.queue.scan();
    const result = f.queue.list();
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].planId, plan.id);
    assert.equal(result.items[0].kind, "PLAN_EXPIRY");
  } finally {
    f.close();
  }
});
