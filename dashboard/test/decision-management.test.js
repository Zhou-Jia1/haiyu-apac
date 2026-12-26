'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { createDecisionLedger } = require('../lib/decision-ledger');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'decision-management-'));
  const dbPath = path.join(dir, 'ledger.db');
  let at = 1_800_000_000_000;
  const ledger = createDecisionLedger({ dbPath, now: () => at });
  const db = new Database(dbPath);
  t.after(() => { db.close(); ledger.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const evidence = (key, extra = {}) => ledger.registerEvidence({
    idempotencyKey: key, mode: 'cn', evidenceType: 'RESEARCH', sourceKind: 'MODEL',
    sourceRef: key, title: '现金流观察', summary: '未验证模型观点',
    qualityStatus: 'AI_UNVERIFIED', coverageBps: 7000, capturedAt: at, ...extra,
  });
  const plan = (ids = []) => ledger.createPlan({
    idempotencyKey: `create-${Math.random()}`, mode: 'cn', accountAlias: 'market-hub:cn',
    market: 'CN', symbol: '600000', side: 'BUY',
    revision: { thesis: '初始观察', targetShares: 100, currency: 'CNY', stopPrice: 9, evidenceIds: ids },
  });
  const risk = (p, policyId) => ledger.createRiskPreflight({
    idempotencyKey: `risk-${Math.random()}`, planId: p.id, planRevisionId: p.revision.id,
    riskPolicyVersionId: policyId, accountAlias: 'market-hub:cn', accountEntityId: 'account:cn',
    accountVersion: 0, valuationVersion: 0, actionRole: 'ENTRY', orderIntentSha256: 'a'.repeat(64),
    status: 'PASS', coverageBps: 10000, equity: 100000, cash: 100000, projectedCash: 99000,
    projectedExposureBps: 100, projectedPositionBps: 100, estimatedFee: 0, estimatedSlippage: 0,
    quotedAt: at, expiresAt: at + 5000, result: {},
  });
  return { ledger, db, evidence, plan, risk, now: () => at, advance: (ms) => { at += ms; } };
}

test('evidence library filters literal search and immutable revocation preserves quality and links', (t) => {
  const f = fixture(t);
  const a = f.evidence('evidence-one');
  f.evidence('evidence-two', { mode: 'hk', title: '百分号%研究', validUntil: f.now() - 1 });
  const p = f.plan([a.id]);
  assert.equal(f.ledger.listEvidence({ mode: 'cn', q: '现金流' }).items.length, 1);
  assert.equal(f.ledger.listEvidence({ q: '%' }).items.length, 1);
  assert.equal(f.ledger.listEvidence({ state: 'EXPIRED' }).items.length, 1);
  assert.equal(f.ledger.getEvidence(a.id).linkedPlans[0].id, p.id);
  const request = { evidenceId: a.id, expectedVersion: 0, reason: '来源需要重新核验', idempotencyKey: 'revoke-one' };
  const changed = f.ledger.revokeEvidence(request);
  assert.equal(changed.evidence.qualityStatus, 'AI_UNVERIFIED');
  assert.equal(changed.evidence.state, 'REVOKED');
  assert.equal(changed.evidence.version, 1);
  assert.equal(f.ledger.revokeEvidence(request).idempotencyReplayed, true);
  assert.throws(() => f.ledger.revokeEvidence({ ...request, idempotencyKey: 'revoke-two' }), { code: 'VERSION_CONFLICT' });
  assert.equal(f.ledger.listEvidence({ state: 'ACTIVE', mode: 'cn' }).items.length, 0);
  assert.equal(f.ledger.getPlan(p.id).revisions[0].evidenceIds[0], a.id);
  assert.equal(f.db.prepare("SELECT reason FROM decision_audit_events WHERE event_type='EVIDENCE_REVOKED'").get().reason, request.reason);
});

test('managed risk policy uses immutable versions, validates complete bps values and invalidates old preflights', (t) => {
  const f = fixture(t);
  const initial = f.ledger.getManagedRiskPolicy('cn');
  assert.equal(initial.version, 0);
  const request = { mode: 'cn', policy: initial.policy, expectedVersion: 0, reason: '本机测试约束', idempotencyKey: 'policy-one' };
  const saved = f.ledger.saveManagedRiskPolicy(request);
  assert.equal(saved.policy.version, 1);
  assert.equal(f.ledger.saveManagedRiskPolicy(request).idempotencyReplayed, true);
  assert.throws(() => f.ledger.saveManagedRiskPolicy({ ...request, idempotencyKey: 'policy-stale' }), { code: 'VERSION_CONFLICT' });
  for (const policy of [{ ...initial.policy, maxPositionBps: 10001 }, { ...initial.policy, minCashBps: 1.5 }, { maxPositionBps: 200 }, { ...initial.policy, unknown: 1 }]) {
    assert.throws(() => f.ledger.saveManagedRiskPolicy({ ...request, policy, expectedVersion: 1, idempotencyKey: 'invalid-policy' }), { code: 'INVALID_ARGUMENT' });
  }
  const p = f.plan();
  const preflight = f.risk(p, saved.policy.history[0].id);
  f.ledger.saveManagedRiskPolicy({ ...request, expectedVersion: 1, policy: { ...initial.policy, maxPositionBps: 2000 }, idempotencyKey: 'policy-two' });
  assert.throws(() => f.ledger.reservePreflight({ riskPreflightId: preflight.id, reservedCash: 1000, expiresAt: f.now() + 4000, idempotencyKey: 'reserve-old' }), { code: 'RISK_POLICY_STALE' });
  assert.throws(() => f.risk(p, saved.policy.history[0].id), { code: 'RISK_POLICY_STALE' });
  const current = f.ledger.getManagedRiskPolicy('cn');
  assert.equal(current.history.length, 2);
  assert.equal(current.history[0].reason, request.reason);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM decision_risk_preflights').get().n, 1);
});

test('policy edits require release of outstanding preview or unresolved execution', (t) => {
  const f = fixture(t);
  const initial = f.ledger.getManagedRiskPolicy('cn');
  const saved = f.ledger.saveManagedRiskPolicy({ mode: 'cn', policy: initial.policy, expectedVersion: 0, reason: '初始配置', idempotencyKey: 'policy-one' });
  const p = f.plan(); const r = f.risk(p, saved.policy.history[0].id);
  f.ledger.reservePreflight({ riskPreflightId: r.id, reservedCash: 1000, expiresAt: f.now() + 4000, idempotencyKey: 'reserve-one' });
  assert.throws(() => f.ledger.saveManagedRiskPolicy({ mode: 'cn', policy: initial.policy, expectedVersion: 1, reason: '不可覆盖未决预览', idempotencyKey: 'policy-two' }), { code: 'POLICY_CHANGE_BLOCKED' });
  assert.equal(f.ledger.getManagedRiskPolicy('cn').version, 1);
});

test('increasing risk rejects expired or mismatched evidence but accepts explicitly unverified active research', (t) => {
  const f = fixture(t);
  const policy = f.ledger.createRiskPolicyVersion({ mode: 'cn', policyName: 'evidence-rules', policy: {}, idempotencyKey: 'evidence-risk-policy' });
  for (const [key, extra] of [['expired', { validUntil: f.now() - 1 }], ['mismatched', { mode: 'hk' }]]) {
    const ev = f.evidence(`evidence-${key}`, extra);
    assert.throws(() => f.risk(f.plan([ev.id]), policy.id), { code: 'EVIDENCE_INACTIVE' });
  }
  const ev = f.evidence('active-unverified');
  assert.equal(f.risk(f.plan([ev.id]), policy.id).riskPreflight.status, 'PASS');
  assert.equal(f.ledger.getEvidence(ev.id).qualityStatus, 'AI_UNVERIFIED');
});

test('policy revision can restore earlier limits or keep the same limits with a new reason', (t) => {
  const f = fixture(t); const a = f.ledger.getManagedRiskPolicy('cn').policy;
  const save = (version, policy) => f.ledger.saveManagedRiskPolicy({ mode: 'cn', expectedVersion: version, policy, reason: `配置修订 ${version + 1}`, idempotencyKey: `restore-policy-${version}` });
  save(0, a);
  save(1, { ...a, maxPositionBps: 1500 });
  assert.equal(save(2, a).policy.version, 3);
  assert.equal(save(3, a).policy.version, 4);
  assert.deepEqual(f.ledger.getManagedRiskPolicy('cn').policy, a);
  assert.deepEqual(f.ledger.getManagedRiskPolicy('cn').history.map((row) => row.version), [4,3,2,1]);
});

test('expired orphan reservation without an execution does not permanently lock policy editing', (t) => {
  const f = fixture(t); const policy = f.ledger.getManagedRiskPolicy('cn').policy;
  const initial = f.ledger.saveManagedRiskPolicy({ mode: 'cn', policy, expectedVersion: 0, reason: '初始配置', idempotencyKey: 'orphan-policy-1' });
  const p = f.plan(); const risk = f.risk(p, initial.policy.history[0].id);
  const reservation = f.ledger.reservePreflight({ riskPreflightId: risk.id, reservedCash: 1000, expiresAt: f.now() + 4000, idempotencyKey: 'orphan-reserve' });
  f.advance(4001);
  const saved = f.ledger.saveManagedRiskPolicy({ mode: 'cn', policy, expectedVersion: 1, reason: '已到期孤儿安全释放', idempotencyKey: 'orphan-policy-2' });
  assert.equal(saved.policy.version, 2);
  assert.equal(f.db.prepare('SELECT status FROM decision_reservations WHERE id=?').get(reservation.id).status, 'EXPIRED');
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM decision_audit_events WHERE aggregate_id=? AND event_type='RESERVATION_EXPIRED'").get(reservation.id).n, 1);
});

test('plan management compares revisions and archives only safe terminal plans without deleting facts', (t) => {
  const f = fixture(t); const ev = f.evidence('evidence-one'); const p = f.plan();
  const revised = f.ledger.addPlanRevision({ planId: p.id, expectedVersion: p.plan.version, idempotencyKey: 'revision-one', revision: { thesis: '现金流假设修订', targetShares: 200, currency: 'CNY', stopPrice: 8, evidenceIds: [ev.id], changeReason: '新增论据' } });
  const diff = f.ledger.comparePlanRevisions(p.id, { from: 1, to: 2 });
  assert.ok(diff.changes.some((x) => x.field === 'thesis' && x.after === '现金流假设修订'));
  assert.deepEqual(diff.evidenceAdded, [ev.id]);
  assert.equal(f.ledger.listManagedPlans({ q: '现金流' }).items.length, 1);
  const archive = { planId: p.id, expectedVersion: 0, archived: true, reason: '研究结束', idempotencyKey: 'archive-one' };
  assert.throws(() => f.ledger.setPlanArchived(archive), { code: 'ARCHIVE_BLOCKED' });
  f.ledger.transitionPlan({ planId: p.id, expectedVersion: revised.plan.version, toState: 'CANCELLED', reason: '取消观察', idempotencyKey: 'cancel-one' });
  const archived = f.ledger.setPlanArchived(archive);
  assert.equal(archived.plan.archived, true);
  assert.equal(f.ledger.setPlanArchived(archive).idempotencyReplayed, true);
  assert.equal(f.ledger.listManagedPlans().items.length, 0);
  assert.equal(f.ledger.listManagedPlans({ archived: 'true' }).items.length, 1);
  assert.equal(f.ledger.getPlan(p.id).revisions.length, 2);
  f.ledger.setPlanArchived({ ...archive, archived: false, expectedVersion: 1, idempotencyKey: 'restore-one' });
  assert.equal(f.ledger.listManagedPlans().items[0].managementVersion, 2);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM decision_plans').get().n, 1);
});

test('archive blocks an inconsistent terminal plan with an open position episode', (t) => {
  const f = fixture(t); const p = f.plan();
  f.ledger.transitionPlan({ planId: p.id, expectedVersion: 0, toState: 'CANCELLED', reason: '取消', idempotencyKey: 'cancel-one' });
  f.db.prepare("INSERT INTO decision_position_episodes(id,plan_id,account_entity_id,market,symbol,status,opened_at,net_shares,cost_basis_e6,updated_at) VALUES('ep-test',?,'account:cn','CN','600000','OPEN',?,100,1000000,?)").run(p.id, f.now(), f.now());
  assert.throws(() => f.ledger.setPlanArchived({ planId: p.id, expectedVersion: 0, archived: true, reason: '不能隐藏持仓', idempotencyKey: 'archive-one' }), { code: 'ARCHIVE_BLOCKED' });
});

test('terminal plan can archive after an execution-free orphan reservation expires', (t) => {
  const f = fixture(t); const p = f.plan();
  const policy = f.ledger.createRiskPolicyVersion({ mode: 'cn', policyName: 'orphan-archive', policy: {}, idempotencyKey: 'orphan-risk-policy' });
  const r = f.risk(p, policy.id);
  f.ledger.reservePreflight({ riskPreflightId: r.id, reservedCash: 1000, expiresAt: f.now() + 4000, idempotencyKey: 'orphan-reserve' });
  const current = f.ledger.getPlan(p.id);
  f.ledger.transitionPlan({ planId: p.id, expectedVersion: current.version, toState: 'CANCELLED', reason: '取消旧研究', idempotencyKey: 'cancel-orphan' });
  f.advance(4001);
  assert.equal(f.ledger.setPlanArchived({ planId: p.id, expectedVersion: 0, archived: true, reason: '过期后归档', idempotencyKey: 'archive-orphan' }).plan.archived, true);
});
