"use strict";
const Database = require("better-sqlite3");
const crypto = require("crypto");

function queueError(code, message) {
  return Object.assign(new Error(message), { code });
}
function createDecisionQueue({ dbPath, now = Date.now, db = new Database(dbPath) }) {
  const prices = new Map();
  function updatePrices(quotes) {
    for (const quote of quotes)
      prices.set(`${quote.mode}:${quote.symbol}`, quote);
  }
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  db.exec(`CREATE TABLE IF NOT EXISTS decision_queue_items (
    id TEXT PRIMARY KEY,event_key TEXT NOT NULL UNIQUE,plan_id TEXT NOT NULL,revision_id TEXT NOT NULL,mode TEXT NOT NULL,
    kind TEXT NOT NULL,priority INTEGER NOT NULL CHECK(priority BETWEEN 0 AND 2),title TEXT NOT NULL,detail TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('OPEN','ACKNOWLEDGED','SNOOZED','RESOLVED','SUPERSEDED')),
    resource_id TEXT,source TEXT NOT NULL,observed_at INTEGER NOT NULL,snoozed_until INTEGER,version INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS ix_decision_queue_active ON decision_queue_items(mode,status,priority,updated_at DESC);
    CREATE TABLE IF NOT EXISTS decision_queue_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,item_id TEXT NOT NULL REFERENCES decision_queue_items(id),action TEXT NOT NULL,
    actor TEXT NOT NULL,idempotency_key TEXT UNIQUE,request_sha256 TEXT,response_json TEXT,created_at INTEGER NOT NULL);
    CREATE TRIGGER IF NOT EXISTS trg_decision_queue_events_no_update BEFORE UPDATE ON decision_queue_events BEGIN SELECT RAISE(ABORT,'IMMUTABLE_QUEUE_AUDIT'); END;
    CREATE TRIGGER IF NOT EXISTS trg_decision_queue_events_no_delete BEFORE DELETE ON decision_queue_events BEGIN SELECT RAISE(ABORT,'IMMUTABLE_QUEUE_AUDIT'); END;`);
  const view = (row) =>
    row
      ? {
          ...row,
          planId: row.plan_id,
          revisionId: row.revision_id,
          resourceId: row.resource_id,
          observedAt: row.observed_at,
          snoozedUntil: row.snoozed_until,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        }
      : null;
  function get(id) {
    const item = db
      .prepare("SELECT * FROM decision_queue_items WHERE id=?")
      .get(String(id));
    if (!item) throw queueError("QUEUE_ITEM_NOT_FOUND", "决策事项不存在");
    return view(item);
  }
  function event(
    itemId,
    action,
    actor = "system",
    key = null,
    request = null,
    response = null,
  ) {
    db.prepare(
      "INSERT INTO decision_queue_events(item_id,action,actor,idempotency_key,request_sha256,response_json,created_at) VALUES(?,?,?,?,?,?,?)",
    ).run(itemId, action, actor, key, request, response, now());
  }
  // Time O(n log n), space O(n). One transaction publishes a complete fact scan.
  function synchronize(observations, revisionByPlan = {}, protectedKeys = []) {
    const protectedSet = new Set(protectedKeys);
    return db
      .transaction(() => {
        const seen = new Set();
        let created = 0;
        const waking = db
          .prepare(
            "SELECT id FROM decision_queue_items WHERE status='SNOOZED' AND snoozed_until<=?",
          )
          .all(now());
        for (const item of waking) {
          db.prepare(
            "UPDATE decision_queue_items SET status='OPEN',snoozed_until=NULL,version=version+1,updated_at=? WHERE id=?",
          ).run(now(), item.id);
          event(item.id, "SNOOZE_EXPIRED");
        }
        for (const fact of observations) {
          const key = String(fact.key);
          seen.add(key);
          const prior = db
            .prepare("SELECT * FROM decision_queue_items WHERE event_key=?")
            .get(key);
          if (prior) {
            if (
              ["RESOLVED", "SUPERSEDED"].includes(prior.status) ||
              fact.priority < prior.priority
            ) {
              db.prepare(
                "UPDATE decision_queue_items SET status='OPEN',priority=?,snoozed_until=NULL,version=version+1,observed_at=?,updated_at=? WHERE id=?",
              ).run(fact.priority, now(), now(), prior.id);
              event(prior.id, "REOPENED");
            }
            if (prior.title !== fact.title || prior.detail !== fact.detail) {
              db.prepare(
                "UPDATE decision_queue_items SET title=?,detail=?,version=version+1,updated_at=? WHERE id=?",
              ).run(fact.title, fact.detail, now(), prior.id);
              event(prior.id, "FACT_CHANGED");
            }
            continue;
          }
          const id = "dq_" + crypto.randomUUID();
          const at = now();
          db.prepare(
            "INSERT INTO decision_queue_items(id,event_key,plan_id,revision_id,mode,kind,priority,title,detail,status,resource_id,source,observed_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,'OPEN',?,?,?,?,?)",
          ).run(
            id,
            key,
            fact.planId,
            fact.revisionId,
            fact.mode,
            fact.kind,
            fact.priority,
            fact.title,
            fact.detail,
            fact.resourceId || null,
            fact.source || "DecisionLedger",
            at,
            at,
            at,
          );
          event(id, "DETECTED");
          created++;
        }
        const active = db
          .prepare(
            "SELECT * FROM decision_queue_items WHERE status IN ('OPEN','ACKNOWLEDGED','SNOOZED')",
          )
          .all();
        for (const item of active) {
          if (seen.has(item.event_key) || protectedSet.has(item.event_key))
            continue;
          const revised =
            revisionByPlan[item.plan_id] &&
            revisionByPlan[item.plan_id] !== item.revision_id;
          const status = revised ? "SUPERSEDED" : "RESOLVED";
          db.prepare(
            "UPDATE decision_queue_items SET status=?,version=version+1,updated_at=? WHERE id=?",
          ).run(status, now(), item.id);
          event(item.id, status);
        }
        return { created, observed: observations.length };
      })
      .immediate();
  }
  function collectFacts() {
    const plans = db
      .prepare(
        "SELECT p.*,r.id AS revision_id,r.stop_price_e6 FROM decision_plans p JOIN decision_plan_revisions r ON r.plan_id=p.id AND r.revision_no=p.current_revision_no WHERE p.deleted_at IS NULL",
      )
      .all();
    const observations = [];
    const protectedKeys = [];
    const revisionByPlan = {};
    const add = (p, kind, resourceId, priority, title, detail) =>
      observations.push({
        key: `${kind}:${p.id}:${p.revision_id}:${resourceId || ""}`,
        planId: p.id,
        revisionId: p.revision_id,
        mode: p.mode,
        kind,
        resourceId,
        priority,
        title: `${p.symbol} · ${title}`,
        detail,
      });
    for (const p of plans) {
      revisionByPlan[p.id] = p.revision_id;
      for (const e of db
        .prepare(
          "SELECT * FROM decision_execution_links WHERE plan_id=? AND status IN ('OUTCOME_UNKNOWN','RECONCILIATION_REQUIRED','CONFIRMING')",
        )
        .all(p.id))
        add(
          p,
          "EXECUTION_UNKNOWN",
          e.id,
          0,
          "成交结果待核验",
          "按已冻结的客户订单号核验；此事项持续保留到执行结果收敛。",
        );
      if (["CLOSED", "CANCELLED"].includes(p.status)) continue;
      if (p.stop_price_e6 && p.status !== "REVIEW_PENDING") {
        const key = `PRICE_TRIGGER:${p.id}:${p.revision_id}:${p.id}`;
        const quote = prices.get(`${p.mode}:${p.symbol}`);
        if (
          !quote ||
          !Number.isFinite(quote.price) ||
          quote.price <= 0 ||
          quote.stale ||
          !quote.capturedAt ||
          now() - quote.capturedAt > 60000 ||
          quote.capturedAt > now() + 5000
        ) {
          protectedKeys.push(key); // Missing/stale data cannot clear an existing alert.
        } else if (
          p.side === "BUY" &&
          quote.price * 1000000 <= p.stop_price_e6
        ) {
          add(
            p,
            "PRICE_TRIGGER",
            p.id,
            1,
            "价格触及失效参考",
            "当前来源价格已触及计划失效价；核对观点，不会自动卖出。",
          );
        }
      }
      if (p.valid_until && p.valid_until < now() + 86400000)
        add(
          p,
          "PLAN_EXPIRY",
          p.id,
          1,
          p.valid_until <= now() ? "计划已到期" : "计划将在 24 小时内到期",
          "检查观点是否仍然有效，并重新创建或修订计划。",
        );
      for (const e of db
        .prepare(
          "SELECT * FROM decision_execution_links WHERE plan_id=? AND plan_revision_id=? AND status IN ('PREVIEW_FAILED','EXPIRED')",
        )
        .all(p.id, p.revision_id)) {
        const newer = db
          .prepare(
            "SELECT 1 FROM decision_execution_links WHERE plan_id=? AND created_at>? LIMIT 1",
          )
          .get(p.id, e.created_at);
        if (!newer)
          add(
            p,
            "PREVIEW_EXPIRED",
            e.id,
            1,
            "预览已失效",
            "释放失效能力后重新运行风险预检，确认令牌不会被恢复。",
          );
      }
      const risk = db
        .prepare(
          "SELECT * FROM decision_risk_preflights WHERE plan_id=? AND plan_revision_id=? ORDER BY created_at DESC,id DESC LIMIT 1",
        )
        .get(p.id, p.revision_id);
      if (
        risk &&
        risk.expires_at <= now() &&
        ["DRAFT", "RISK_PENDING", "READY"].includes(p.status) &&
        !db
          .prepare(
            "SELECT 1 FROM decision_reservations WHERE risk_preflight_id=? LIMIT 1",
          )
          .get(risk.id)
      )
        add(
          p,
          "RISK_EXPIRED",
          risk.id,
          1,
          "风险预检已过期",
          "行情或账户快照已不再适合执行，请重新预检。",
        );
      const evidence = db
        .prepare(
          "SELECT e.* FROM decision_plan_evidence b JOIN decision_evidence e ON e.id=b.evidence_id WHERE b.plan_revision_id=? AND (e.revoked_at IS NOT NULL OR (e.valid_until IS NOT NULL AND e.valid_until<=?))",
        )
        .all(p.revision_id, now());
      for (const e of evidence)
        add(
          p,
          "EVIDENCE_INVALID",
          e.id,
          1,
          "关联证据需要更新",
          e.title + "：证据已过期或被撤销。",
        );
      for (const episode of db
        .prepare(
          "SELECT ep.* FROM decision_position_episodes ep WHERE ep.plan_id=? AND ep.status='CLOSED' AND NOT EXISTS (SELECT 1 FROM decision_close_reviews r WHERE r.episode_id=ep.id AND r.status='CLOSED')",
        )
        .all(p.id))
        add(
          p,
          "REVIEW_DUE",
          episode.id,
          2,
          "持仓周期等待复盘",
          "成交事实已完成，补充总结与归因后关闭复盘。",
        );
    }
    return { observations, revisionByPlan, protectedKeys };
  }
  function scan() {
    const facts = collectFacts();
    return synchronize(
      facts.observations,
      facts.revisionByPlan,
      facts.protectedKeys,
    );
  }
  function list({ mode = "fusion", includeClosed = false } = {}) {
    const rows = db
      .prepare(
        `SELECT * FROM decision_queue_items WHERE (?='fusion' OR mode=?) ${includeClosed ? "" : "AND status IN ('OPEN','ACKNOWLEDGED','SNOOZED')"} ORDER BY priority ASC,CASE status WHEN 'OPEN' THEN 0 WHEN 'ACKNOWLEDGED' THEN 1 ELSE 2 END,updated_at DESC LIMIT 200`,
      )
      .all(mode, mode)
      .map(view);
    return {
      items: rows,
      counts: {
        open: rows.filter((x) => x.status === "OPEN").length,
        p0: rows.filter(
          (x) =>
            x.priority === 0 && !["RESOLVED", "SUPERSEDED"].includes(x.status),
        ).length,
        snoozed: rows.filter((x) => x.status === "SNOOZED").length,
      },
      asOf: now(),
    };
  }
  function act({
    id,
    action,
    expectedVersion,
    until,
    idempotencyKey,
    actor = "desktop-user",
  }) {
    if (!["ACKNOWLEDGE", "SNOOZE", "REOPEN"].includes(action))
      throw queueError("INVALID_ARGUMENT", "不支持的事项操作");
    if (!/^[\x21-\x7e]{8,128}$/.test(String(idempotencyKey || "")))
      throw queueError("INVALID_ARGUMENT", "缺少有效幂等键");
    const digest = crypto
      .createHash("sha256")
      .update(
        JSON.stringify({
          id,
          action,
          expectedVersion,
          until: until || null,
          actor,
        }),
      )
      .digest("hex");
    return db
      .transaction(() => {
        const previous = db
          .prepare(
            "SELECT * FROM decision_queue_events WHERE idempotency_key=?",
          )
          .get(idempotencyKey);
        if (previous) {
          if (previous.request_sha256 !== digest)
            throw queueError("IDEMPOTENCY_CONFLICT", "幂等键与操作不一致");
          return JSON.parse(previous.response_json);
        }
        const item = get(id);
        if (item.version !== expectedVersion)
          throw queueError("VERSION_CONFLICT", "事项已变化，请刷新");
        if (["RESOLVED", "SUPERSEDED"].includes(item.status))
          throw queueError(
            "INVALID_STATE_TRANSITION",
            "事项已解除或被新版本替代",
          );
        if (action === "SNOOZE" && item.priority === 0)
          throw queueError(
            "QUEUE_CRITICAL_CANNOT_SNOOZE",
            "P0 事项可确认知晓，但必须持续可见",
          );
        if (
          action === "SNOOZE" &&
          (!Number.isSafeInteger(until) ||
            until <= now() ||
            until > now() + 7 * 86400000)
        )
          throw queueError("INVALID_ARGUMENT", "延后时间须在未来 7 天以内");
        const status = {
          ACKNOWLEDGE: "ACKNOWLEDGED",
          SNOOZE: "SNOOZED",
          REOPEN: "OPEN",
        }[action];
        db.prepare(
          "UPDATE decision_queue_items SET status=?,snoozed_until=?,version=version+1,updated_at=? WHERE id=? AND version=?",
        ).run(
          status,
          action === "SNOOZE" ? until : null,
          now(),
          id,
          expectedVersion,
        );
        const result = get(id);
        event(
          id,
          action,
          actor,
          idempotencyKey,
          digest,
          JSON.stringify(result),
        );
        return result;
      })
      .immediate();
  }
  return {
    scan,
    updatePrices,
    synchronize,
    collectFacts,
    list,
    get,
    act,
    close: () => db.close(),
  };
}
module.exports = { createDecisionQueue };
