'use strict';
const crypto = require('crypto');
const { resolveStock } = require('./market-data-source');

const DEFAULT_POLICY = Object.freeze({
  maxGrossExposureBps: 8000, maxPositionBps: 2500, maxMarketBps: 6000,
  maxCurrencyBps: 6000, minCashBps: 1000, maxPlannedLossBps: 200,
});
const POLICY_NAME = 'desktop-balanced';
const MODES = new Set(['cn', 'hk', 'jp', 'kr', 'fusion']);
const STATES = new Set(['DRAFT','RISK_PENDING','READY','PREVIEWED','ACTIVE','COMPLETED','REVIEW_PENDING','CLOSED','CANCELLED','EXPIRED']);
const TERMINAL = new Set(['CLOSED', 'CANCELLED', 'EXPIRED']);
const DIFFERENCE_FIELDS = ['thesis','target_shares','budget_e6','currency','entry_min_e6','entry_max_e6','stop_price_e6','take_price_e6','max_slippage_bps','change_reason'];
function fail(code, message) { const error = new Error(message); error.code = code; throw error; }
function string(value, field, max = 200, required = false) {
  if (value != null && typeof value !== 'string') fail('INVALID_ARGUMENT', `${field} must be text`);
  const out = (value || '').trim();
  if (out.length > max || (required && !out)) fail('INVALID_ARGUMENT', `${field} is required and must not exceed ${max} characters`);
  return out;
}
function mode(value) { if (!MODES.has(value)) fail('INVALID_ARGUMENT', 'invalid market mode'); return value; }
function integer(value, field, max = 1_000_000) {
  if (value === '' || value == null || typeof value === 'boolean' || !Number.isSafeInteger(Number(value)) || Number(value) < 0 || Number(value) > max) fail('INVALID_ARGUMENT', `${field} must be a non-negative integer <= ${max}`);
  return Number(value);
}
function page(input) {
  const limit = integer(input.limit ?? 100, 'limit', 200);
  if (!limit) fail('INVALID_ARGUMENT', 'limit must be positive');
  return { limit, offset: integer(input.offset ?? 0, 'offset') };
}
function search(value) { return `%${string(value, 'q').replace(/[\\%_]/g, '\\$&')}%`; }
function validatePolicy(policy) {
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) fail('INVALID_ARGUMENT', 'policy must be an object');
  const fields = Object.keys(DEFAULT_POLICY);
  if (Object.keys(policy).length !== fields.length || Object.keys(policy).some((key) => !fields.includes(key))) fail('INVALID_ARGUMENT', 'policy must contain exactly six supported thresholds');
  const out = {};
  for (const key of fields) {
    if (typeof policy[key] !== 'number') fail('INVALID_ARGUMENT', `${key} must be numeric basis points`);
    out[key] = integer(policy[key], key, 10000);
  }
  return out;
}

// Called inside the same IMMEDIATE transaction as preview/confirmation, not only at HTTP boundaries.
function assertCurrentRiskPolicy(db, preflight) {
  const policy = db.prepare('SELECT * FROM decision_risk_policy_versions WHERE id=?').get(preflight.risk_policy_version_id);
  const latest = policy && db.prepare('SELECT id FROM decision_risk_policy_versions WHERE mode=? AND policy_name=? AND retired_at IS NULL ORDER BY version_no DESC LIMIT 1').get(policy.mode, policy.policy_name);
  if (!policy || policy.retired_at != null || latest?.id !== policy.id) fail('RISK_POLICY_STALE', '风控配置已更新，请释放旧预览并重新预检');
}

// The reserved prefix is evidence provenance, not a generic symbol tag on a
// market-wide note. A malformed reserved record must never become unscoped.
function v5Target(e) {
  if (!e.source_ref?.startsWith('v5-task:')) return null;
  try {
    const p=JSON.parse(e.payload_json);
    if (!p || typeof p.taskId!=='string' || !p.taskId || e.source_ref!=='v5-task:'+p.taskId ||
      e.mode!==p.mode || !(e.source_kind==='MODEL' && e.quality_status==='AI_UNVERIFIED' ||
      e.source_kind==='EXPERIMENT' && e.quality_status==='SIMULATED')) return {valid:false};
    const {mode,symbol}=resolveStock(p.mode,p.symbol);
    return {valid:true,mode,symbol};
  } catch { return {valid:false}; }
}
function assertV5EvidenceTarget(e,plan) {
  const target=v5Target(e);
  if (!target) return;
  if (target.valid && target.mode===plan.mode && target.mode===plan.market?.toLowerCase()) {
    try { if (resolveStock(plan.mode,plan.symbol).symbol===target.symbol) return; }
    catch { /* ambiguous or invalid exchange/symbol does not establish identity */ }
  }
  fail('EVIDENCE_INACTIVE','V5 研究证据与计划的市场或规范代码不符，或证据缺少可核验的标的身份。');
}
function assertExecutionEvidenceActive(db, preflight, at) {
  // 证据撤销只阻止增加风险；已有持仓即使来源失效，仍应允许按原协议减仓/退出。
  if (!['ENTRY','ADD'].includes(preflight.action_role)) return;
  const invalid = db.prepare(`SELECT e.id FROM decision_plan_evidence pe
    JOIN decision_evidence e ON e.id=pe.evidence_id JOIN decision_plan_revisions r ON r.id=pe.plan_revision_id
    JOIN decision_plans p ON p.id=r.plan_id WHERE r.id=? AND (
      e.revoked_at IS NOT NULL OR (e.valid_until IS NOT NULL AND e.valid_until<=?) OR
      (e.mode<>p.mode AND e.mode<>'fusion' AND p.mode<>'fusion')) LIMIT 1`).get(preflight.plan_revision_id, at);
  if (invalid) fail('EVIDENCE_INACTIVE', `证据 ${invalid.id} 已撤销、过期或市场不匹配；请修订引用后重新预检。减仓/退出不受此限制`);
  const linked=db.prepare(`SELECT e.mode,e.quality_status,e.source_ref,e.source_kind,e.payload_json,
    p.mode AS planMode,p.market,p.symbol FROM decision_plan_evidence pe
    JOIN decision_evidence e ON e.id=pe.evidence_id JOIN decision_plan_revisions r ON r.id=pe.plan_revision_id
    JOIN decision_plans p ON p.id=r.plan_id WHERE r.id=? AND e.source_ref GLOB 'v5-task:*'`).all(preflight.plan_revision_id);
  for (const e of linked) assertV5EvidenceTarget(e,{mode:e.planMode,market:e.market,symbol:e.symbol});
}

function createDecisionManagement({ db, now, transaction, audit, getPlan, planView }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS decision_plan_management (
      plan_id TEXT PRIMARY KEY REFERENCES decision_plans(id), archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0,1)),
      version INTEGER NOT NULL DEFAULT 0, reason TEXT NOT NULL, updated_by TEXT NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ix_decision_plan_management_archive ON decision_plan_management(archived,plan_id);
    CREATE TABLE IF NOT EXISTS decision_risk_policy_notes (
      policy_id TEXT PRIMARY KEY REFERENCES decision_risk_policy_versions(id), reason TEXT NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS trg_risk_notes_no_update BEFORE UPDATE ON decision_risk_policy_notes BEGIN SELECT RAISE(ABORT,'IMMUTABLE_RISK_POLICY_NOTE'); END;
    CREATE TRIGGER IF NOT EXISTS trg_risk_notes_no_delete BEFORE DELETE ON decision_risk_policy_notes BEGIN SELECT RAISE(ABORT,'IMMUTABLE_RISK_POLICY_NOTE'); END;
  `);
  function identity(input) {
    return { expectedVersion: integer(input.expectedVersion, 'expectedVersion'), reason: string(input.reason, 'reason', 1000, true), actor: string(input.actor || 'local-user', 'actor', 128, true) };
  }
  function expireOrphanReservations(field, value, actor) {
    // 调用方处于 IMMEDIATE 事务；只收敛到期、无任何执行且无未决命令的旧孤儿。
    const scope = field === 'mode' ? 'p.mode=?' : 'p.id=?';
    const orphans = db.prepare(`SELECT r.* FROM decision_reservations r JOIN decision_plans p ON p.id=r.plan_id
      WHERE ${scope} AND r.status='ACTIVE' AND r.expires_at<=?
      AND NOT EXISTS(SELECT 1 FROM decision_execution_links e WHERE e.reservation_id=r.id)
      AND NOT EXISTS(SELECT 1 FROM decision_workflow_commands c WHERE c.plan_id=p.id AND c.status IN ('STARTED','OUTCOME_UNKNOWN'))`).all(value, now());
    for (const reservation of orphans) {
      db.prepare("UPDATE decision_reservations SET status='EXPIRED',version=version+1,updated_at=? WHERE id=? AND version=? AND status='ACTIVE'").run(now(), reservation.id, reservation.version);
      audit({ aggregateType: 'reservation', aggregateId: reservation.id, aggregateVersion: reservation.version + 1, eventType: 'RESERVATION_EXPIRED', actor, reason: 'expired execution-free orphan recovered during management' });
    }
  }
  function evidenceView(row) {
    const target=v5Target(row);
    return {
      id: row.id, mode: row.mode, evidenceType: row.evidence_type, sourceKind: row.source_kind,
      ...(target && {symbol:target.valid?target.symbol:null}),
      sourceRef: row.source_ref, title: row.title, summary: row.summary, qualityStatus: row.quality_status,
      coverageBps: row.coverage_bps, capturedAt: row.captured_at, validUntil: row.valid_until,
      revokedAt: row.revoked_at, version: row.version,
      state: row.revoked_at != null ? 'REVOKED' : row.valid_until != null && row.valid_until <= now() ? 'EXPIRED' : 'ACTIVE',
    };
  }
  function listEvidence(input = {}) {
    const clauses = ['1=1']; const values = [];
    if (input.mode && mode(input.mode) !== 'fusion') { clauses.push('mode=?'); values.push(input.mode); }
    if (input.q) { clauses.push("(title LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR source_ref LIKE ? ESCAPE '\\' OR id LIKE ? ESCAPE '\\')"); values.push(...Array(4).fill(search(input.q))); }
    if (input.sourceKind) { clauses.push('source_kind=?'); values.push(string(input.sourceKind, 'sourceKind', 64, true)); }
    const state = input.state || 'ALL';
    if (!['ALL','ACTIVE','EXPIRED','REVOKED'].includes(state)) fail('INVALID_ARGUMENT', 'invalid evidence state');
    if (state === 'REVOKED') clauses.push('revoked_at IS NOT NULL');
    if (state === 'EXPIRED') { clauses.push('revoked_at IS NULL AND valid_until IS NOT NULL AND valid_until<=?'); values.push(now()); }
    if (state === 'ACTIVE') { clauses.push('revoked_at IS NULL AND (valid_until IS NULL OR valid_until>?)'); values.push(now()); }
    const { limit, offset } = page(input); const where = clauses.join(' AND ');
    const total = db.prepare(`SELECT COUNT(*) AS n FROM decision_evidence WHERE ${where}`).get(...values).n;
    const items = db.prepare(`SELECT * FROM decision_evidence WHERE ${where} ORDER BY captured_at DESC,id DESC LIMIT ? OFFSET ?`).all(...values, limit, offset).map(evidenceView);
    return { items, total, limit, offset, nextOffset: offset + items.length < total ? offset + items.length : null };
  }
  function getEvidence(id) {
    const row = db.prepare('SELECT * FROM decision_evidence WHERE id=?').get(string(id, 'evidenceId', 128, true));
    if (!row) fail('EVIDENCE_NOT_FOUND', '证据不存在');
    const links = db.prepare(`SELECT p.id,p.symbol,p.status,r.revision_no AS revisionNo FROM decision_plan_evidence pe JOIN decision_plan_revisions r ON pe.plan_revision_id=r.id JOIN decision_plans p ON p.id=r.plan_id WHERE pe.evidence_id=? ORDER BY p.updated_at DESC,r.revision_no DESC LIMIT 201`).all(id);
    return { ...evidenceView(row), contentSha256: row.content_sha256, payload: row.payload_json == null ? null : JSON.parse(row.payload_json), linkedPlans: links.slice(0, 200), linksTruncated: links.length > 200 };
  }
  function revokeEvidence(input) {
    const normalized = { ...identity(input), evidenceId: string(input.evidenceId, 'evidenceId', 128, true) };
    return transaction(`revoke-evidence:${normalized.evidenceId}`, input.idempotencyKey, normalized, 'evidence', () => {
      const evidence = getEvidence(normalized.evidenceId);
      if (evidence.version !== normalized.expectedVersion || evidence.revokedAt != null) fail('VERSION_CONFLICT', '证据已变更，请刷新');
      db.prepare('UPDATE decision_evidence SET revoked_at=?,version=version+1 WHERE id=? AND version=? AND revoked_at IS NULL').run(now(), evidence.id, evidence.version);
      audit({ aggregateType: 'evidence', aggregateId: evidence.id, aggregateVersion: evidence.version + 1, eventType: 'EVIDENCE_REVOKED', actor: normalized.actor, reason: normalized.reason });
      return { id: evidence.id, evidence: getEvidence(evidence.id) };
    });
  }
  function getManagedRiskPolicy(modeValue) {
    const selectedMode = mode(modeValue);
    const history = db.prepare(`SELECT p.*,n.reason FROM decision_risk_policy_versions p LEFT JOIN decision_risk_policy_notes n ON n.policy_id=p.id WHERE p.mode=? AND p.policy_name=? AND p.retired_at IS NULL ORDER BY p.version_no DESC LIMIT 50`).all(selectedMode, POLICY_NAME)
      .map((row) => {
        const raw = JSON.parse(row.policy_json);
        const policy = Object.fromEntries(Object.entries(DEFAULT_POLICY).map(([key, fallback]) => [key, raw[key] ?? fallback]));
        return { id: row.id, version: row.version_no, policy, createdAt: row.created_at, createdBy: row.created_by, reason: row.reason || '系统初始配置' };
      });
    return { id: `risk:${selectedMode}`, version: history[0]?.version || 0, policy: history[0]?.policy || { ...DEFAULT_POLICY }, history };
  }
  function saveManagedRiskPolicy(input) {
    const normalized = { ...identity(input), mode: mode(input.mode), policy: validatePolicy(input.policy) };
    return transaction(`manage-risk-policy:${normalized.mode}`, input.idempotencyKey, normalized, 'risk-policy', () => {
      const current = getManagedRiskPolicy(normalized.mode);
      if (current.version !== normalized.expectedVersion) fail('VERSION_CONFLICT', '风控配置已变更，请刷新后比较');
      expireOrphanReservations('mode', normalized.mode, normalized.actor);
      const pending = db.prepare(`SELECT 1 FROM decision_plans p WHERE p.mode=? AND (
        EXISTS(SELECT 1 FROM decision_reservations r WHERE r.plan_id=p.id AND r.status='ACTIVE') OR
        EXISTS(SELECT 1 FROM decision_execution_links e WHERE e.plan_id=p.id AND e.status NOT IN ('BOUND','EXPIRED','PREVIEW_FAILED')) OR
        EXISTS(SELECT 1 FROM decision_workflow_commands c WHERE c.plan_id=p.id AND c.status IN ('STARTED','OUTCOME_UNKNOWN'))
      ) LIMIT 1`).get(normalized.mode);
      if (pending) fail('POLICY_CHANGE_BLOCKED', '存在未释放的预览或待核验执行，请先释放预览或核验结果，再修改风控');
      const id = `rp_${crypto.randomUUID()}`;
      // 旧表按内容哈希去重；将修订号纳入不可变内容，允许阈值 A→B→A 而不重建外键账本。
      // 风控计算仅读取六个阈值；公开编辑协议也只返回六项，不暴露内部修订字段。
      const raw = JSON.stringify({ ...normalized.policy, configurationRevision: current.version + 1 });
      db.prepare('INSERT INTO decision_risk_policy_versions(id,mode,policy_name,version_no,policy_json,policy_sha256,created_by,created_at) VALUES(?,?,?,?,?,?,?,?)').run(id, normalized.mode, POLICY_NAME, current.version + 1, raw, crypto.createHash('sha256').update(raw).digest('hex'), normalized.actor, now());
      db.prepare('INSERT INTO decision_risk_policy_notes(policy_id,reason) VALUES(?,?)').run(id, normalized.reason);
      audit({ aggregateType: 'risk-policy', aggregateId: id, aggregateVersion: 0, eventType: 'RISK_POLICY_CREATED', actor: normalized.actor, reason: normalized.reason, payload: { previousVersion: current.version, version: current.version + 1 } });
      return { id, policy: getManagedRiskPolicy(normalized.mode) };
    });
  }
  function managedPlanView(row) {
    return { ...planView(row), thesis: row.thesis, archived: Boolean(row.archived), managementVersion: row.management_version || 0 };
  }
  function listManagedPlans(input = {}) {
    const clauses = ['p.deleted_at IS NULL']; const values = [];
    if (input.mode && mode(input.mode) !== 'fusion') { clauses.push('p.mode=?'); values.push(input.mode); }
    if (input.q) { clauses.push("(p.id LIKE ? ESCAPE '\\' OR p.symbol LIKE ? ESCAPE '\\' OR r.thesis LIKE ? ESCAPE '\\')"); values.push(...Array(3).fill(search(input.q))); }
    if (input.status) { if (!STATES.has(input.status)) fail('INVALID_ARGUMENT', 'invalid plan status'); clauses.push('p.status=?'); values.push(input.status); }
    const archived = String(input.archived ?? 'false');
    if (!['false','true','all'].includes(archived)) fail('INVALID_ARGUMENT', 'invalid archived filter');
    if (archived !== 'all') { clauses.push('COALESCE(m.archived,0)=?'); values.push(archived === 'true' ? 1 : 0); }
    const { limit, offset } = page(input);
    const from = `FROM decision_plans p JOIN decision_plan_revisions r ON r.plan_id=p.id AND r.revision_no=p.current_revision_no LEFT JOIN decision_plan_management m ON m.plan_id=p.id WHERE ${clauses.join(' AND ')}`;
    const total = db.prepare(`SELECT COUNT(*) AS n ${from}`).get(...values).n;
    const items = db.prepare(`SELECT p.*,r.thesis,m.archived,m.version AS management_version ${from} ORDER BY p.updated_at DESC,p.id DESC LIMIT ? OFFSET ?`).all(...values, limit, offset).map(managedPlanView);
    return { items, total, limit, offset, nextOffset: offset + items.length < total ? offset + items.length : null };
  }
  function instrumentDecisions(instrument) {
    const symbols = [...new Set([instrument.symbol,instrument.providerSymbol,...(instrument.aliases || [])])];
    const marks = symbols.map(() => '?').join(',');
    const where = `p.deleted_at IS NULL AND p.market=? AND p.mode IN (?,'fusion') AND p.symbol IN (${marks})`;
    const args = [instrument.mode.toUpperCase(),instrument.mode,...symbols];
    const plans = db.prepare(`SELECT p.*,r.thesis,m.archived,m.version AS management_version FROM decision_plans p JOIN decision_plan_revisions r ON r.plan_id=p.id AND r.revision_no=p.current_revision_no LEFT JOIN decision_plan_management m ON m.plan_id=p.id WHERE ${where} ORDER BY p.updated_at DESC,p.id LIMIT 101`).all(...args);
    const reviews = db.prepare(`SELECT r.id,r.plan_id AS planId,r.status,r.outcome,r.realized_pnl_e6/1000000.0 AS realizedPnl,r.fees_e6/1000000.0 AS fees,r.closed_at AS closedAt,r.updated_at AS updatedAt FROM decision_close_reviews r JOIN decision_plans p ON p.id=r.plan_id WHERE r.deleted_at IS NULL AND ${where} ORDER BY r.updated_at DESC,r.id LIMIT 101`).all(...args);
    return {plans:plans.slice(0,100).map(managedPlanView), reviews:reviews.slice(0,100), plansTruncated:plans.length>100,reviewsTruncated:reviews.length>100};
  }
  function comparePlanRevisions(planId, input) {
    const plan = getPlan(planId);
    const from = plan.revisions.find((r) => r.revision_no === integer(input.from, 'from'));
    const to = plan.revisions.find((r) => r.revision_no === integer(input.to, 'to'));
    if (!from || !to) fail('REVISION_NOT_FOUND', '指定修订不存在');
    return { from: from.revision_no, to: to.revision_no, changes: DIFFERENCE_FIELDS.filter((key) => from[key] !== to[key]).map((field) => ({ field, before: from[field], after: to[field] })), evidenceAdded: to.evidenceIds.filter((id) => !from.evidenceIds.includes(id)), evidenceRemoved: from.evidenceIds.filter((id) => !to.evidenceIds.includes(id)) };
  }
  function setPlanArchived(input) {
    if (typeof input.archived !== 'boolean') fail('INVALID_ARGUMENT', 'archived must be a boolean');
    const normalized = { ...identity(input), planId: string(input.planId, 'planId', 128, true), archived: input.archived };
    return transaction(`archive-plan:${normalized.planId}`, input.idempotencyKey, normalized, 'plan-management', () => {
      const plan = getPlan(normalized.planId);
      const meta = db.prepare('SELECT * FROM decision_plan_management WHERE plan_id=?').get(plan.id);
      if ((meta?.version || 0) !== normalized.expectedVersion) fail('VERSION_CONFLICT', '归档状态已变更，请刷新');
      if (normalized.archived) {
        expireOrphanReservations('plan', plan.id, normalized.actor);
        const unresolved = db.prepare("SELECT 1 FROM decision_execution_links WHERE plan_id=? AND status NOT IN ('BOUND','EXPIRED','PREVIEW_FAILED') LIMIT 1").get(plan.id);
        const reservation = db.prepare("SELECT 1 FROM decision_reservations WHERE plan_id=? AND status='ACTIVE' LIMIT 1").get(plan.id);
        const command = db.prepare("SELECT 1 FROM decision_workflow_commands WHERE plan_id=? AND status IN ('STARTED','OUTCOME_UNKNOWN') LIMIT 1").get(plan.id);
        const holding = plan.episodes.some((episode) => episode.status !== 'CLOSED' || episode.net_shares !== 0);
        const hasPaper = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='paper_positions'").get();
        const paperHolding = hasPaper && db.prepare('SELECT 1 FROM paper_positions pos JOIN paper_account_aliases a ON a.account_id=pos.account_id WHERE a.alias=? AND pos.market=? AND pos.symbol=? AND pos.shares>0 LIMIT 1').get(plan.accountAlias, plan.market, plan.symbol);
        if (!TERMINAL.has(plan.status) || unresolved || reservation || command || holding || paperHolding) fail('ARCHIVE_BLOCKED', '仅无持仓、无待核验执行的已关闭/取消/过期计划可归档');
      }
      const version = (meta?.version || 0) + 1;
      db.prepare('INSERT INTO decision_plan_management(plan_id,archived,version,reason,updated_by,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(plan_id) DO UPDATE SET archived=excluded.archived,version=excluded.version,reason=excluded.reason,updated_by=excluded.updated_by,updated_at=excluded.updated_at').run(plan.id, normalized.archived ? 1 : 0, version, normalized.reason, normalized.actor, now());
      audit({ aggregateType: 'plan-management', aggregateId: plan.id, aggregateVersion: version, eventType: normalized.archived ? 'PLAN_ARCHIVED' : 'PLAN_RESTORED', actor: normalized.actor, reason: normalized.reason });
      return { id: plan.id, plan: { ...plan, archived: normalized.archived, managementVersion: version } };
    });
  }
  return { listEvidence, getEvidence, revokeEvidence, getManagedRiskPolicy, saveManagedRiskPolicy, listManagedPlans, instrumentDecisions, comparePlanRevisions, setPlanArchived };
}
module.exports = { createDecisionManagement, assertCurrentRiskPolicy, assertExecutionEvidenceActive, assertV5EvidenceTarget, DEFAULT_POLICY };
