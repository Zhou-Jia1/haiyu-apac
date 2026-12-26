'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { createDecisionManagement, assertCurrentRiskPolicy, assertExecutionEvidenceActive, assertV5EvidenceTarget } = require('./decision-management');

const SCALE = 1_000_000;
const MAX_JSON_BYTES = 256 * 1024;
const MODES = new Set(['cn', 'hk', 'jp', 'kr', 'fusion']);
const STRATEGY_STATES = new Set([
  'DRAFT', 'VALIDATING', 'VALIDATED', 'PAPER_OBSERVING', 'APPROVAL_REQUIRED',
  'APPROVED', 'REJECTED', 'SUSPENDED', 'RETIRED'
]);
const STRATEGY_TRANSITIONS = Object.freeze({
  DRAFT: ['VALIDATING', 'RETIRED'],
  VALIDATING: ['VALIDATED', 'REJECTED', 'DRAFT'],
  VALIDATED: ['PAPER_OBSERVING', 'REJECTED', 'SUSPENDED'],
  PAPER_OBSERVING: ['APPROVAL_REQUIRED', 'REJECTED', 'SUSPENDED'],
  APPROVAL_REQUIRED: ['APPROVED', 'REJECTED', 'SUSPENDED'],
  APPROVED: ['SUSPENDED', 'RETIRED'],
  REJECTED: ['DRAFT', 'RETIRED'],
  SUSPENDED: ['VALIDATING', 'PAPER_OBSERVING', 'APPROVAL_REQUIRED', 'APPROVED', 'RETIRED'],
  RETIRED: []
});
const PLAN_STATES = new Set([
  'DRAFT', 'RISK_PENDING', 'READY', 'PREVIEWED', 'ACTIVE', 'COMPLETED',
  'REVIEW_PENDING', 'CLOSED', 'CANCELLED', 'EXPIRED'
]);
const PLAN_TRANSITIONS = Object.freeze({
  DRAFT: ['RISK_PENDING', 'CANCELLED', 'EXPIRED'],
  RISK_PENDING: ['READY', 'DRAFT', 'CANCELLED', 'EXPIRED'],
  READY: ['PREVIEWED', 'RISK_PENDING', 'CANCELLED', 'EXPIRED'],
  PREVIEWED: ['ACTIVE', 'READY', 'CANCELLED', 'EXPIRED'],
  ACTIVE: ['COMPLETED', 'CANCELLED'],
  COMPLETED: ['REVIEW_PENDING'],
  REVIEW_PENDING: ['CLOSED', 'COMPLETED'],
  CLOSED: [], CANCELLED: [], EXPIRED: []
});
const WORKFLOW_STAGES = new Set([
  'EVIDENCE', 'PLAN', 'RISK', 'PREVIEW', 'CONFIRM', 'POSITION', 'REVIEW', 'DONE'
]);
const WORKFLOW_COMMANDS = new Set([
  'PROMOTE_BRIDGE_EVIDENCE', 'CREATE_PLAN', 'ADD_PLAN_REVISION', 'TRANSITION_PLAN',
  'RUN_RISK_PREFLIGHT', 'CREATE_PAPER_PREVIEW', 'CONFIRM_EXECUTION',
  'RECONCILE_EXECUTION', 'RELEASE_STALE_EXECUTION', 'CREATE_CLOSE_REVIEW',
  'ADD_REVIEW_REVISION', 'FINALIZE_CLOSE_REVIEW'
]);
const RECONCILE_ONLY_COMMANDS = new Set(['CONFIRM_EXECUTION', 'RECONCILE_EXECUTION']);
const SENSITIVE_RECOVERY_KEYS = new Set([
  'authorization', 'bearer', 'bearertoken', 'cookie', 'csrf', 'csrftoken',
  'confirmationtoken', 'password', 'providertoken', 'session', 'sessiontoken'
]);

function ledgerError(code, message, retryable = false) {
  const error = new Error(message);
  error.code = code;
  error.retryable = retryable;
  return error;
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).filter((key) => value[key] !== undefined).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  if (value === undefined) return 'null';
  return JSON.stringify(value);
}

function sha256(value) {
  return crypto.createHash('sha256').update(typeof value === 'string' ? value : canonicalJson(value)).digest('hex');
}

function assertObject(value, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw ledgerError('INVALID_ARGUMENT', `${field} must be an object`);
  }
  return value;
}

function text(value, field, max = 500, required = true) {
  const result = String(value ?? '').trim();
  if (required && !result) throw ledgerError('INVALID_ARGUMENT', `${field} is required`);
  if (result.length > max) throw ledgerError('INVALID_ARGUMENT', `${field} exceeds ${max} characters`);
  return result || null;
}

function identifier(value, field = 'id', required = true) {
  const result = text(value, field, 128, required);
  if (result && !/^[a-zA-Z0-9:_@.\-]+$/.test(result)) throw ledgerError('INVALID_ARGUMENT', `${field} is invalid`);
  return result;
}

function integer(value, field, { min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER, nullable = false } = {}) {
  if (nullable && (value === null || value === undefined || value === '')) return null;
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < min || result > max) {
    throw ledgerError('INVALID_ARGUMENT', `${field} must be a safe integer between ${min} and ${max}`);
  }
  return result;
}

function timestamp(value, field, nullable = false) {
  return integer(value, field, { min: 0, nullable });
}

function amountE6(value, field, nullable = false, allowNegative = false) {
  if (nullable && (value === null || value === undefined || value === '')) return null;
  const number = Number(value);
  if (!Number.isFinite(number) || (!allowNegative && number < 0)) {
    throw ledgerError('INVALID_ARGUMENT', `${field} must be a finite ${allowNegative ? '' : 'non-negative '}amount`);
  }
  const scaled = Math.round(number * SCALE);
  if (!Number.isSafeInteger(scaled)) throw ledgerError('INVALID_ARGUMENT', `${field} exceeds safe integer storage`);
  return scaled;
}

function bps(value, field, nullable = false) {
  return integer(value, field, { min: 0, max: 10000, nullable });
}

function mode(value) {
  const result = String(value || '').trim().toLowerCase();
  if (!MODES.has(result)) throw ledgerError('INVALID_ARGUMENT', 'mode must be cn, hk, jp, kr, or fusion');
  return result;
}

function json(value, field, fallback = {}) {
  const normalized = value === undefined ? fallback : value;
  const raw = canonicalJson(normalized);
  if (raw === undefined || Buffer.byteLength(raw, 'utf8') > MAX_JSON_BYTES) {
    throw ledgerError('INVALID_ARGUMENT', `${field} exceeds ${MAX_JSON_BYTES} bytes`);
  }
  return raw;
}

function parseJson(value, fallback = null) {
  if (value == null) return fallback;
  try { return JSON.parse(value); } catch { throw ledgerError('DATA_INTEGRITY_ERROR', 'stored JSON is invalid'); }
}

function assertSafeRecoveryValue(value, field, depth = 0) {
  if (depth > 16) throw ledgerError('INVALID_ARGUMENT', `${field} exceeds maximum nesting depth`);
  if (Array.isArray(value)) {
    for (const item of value) assertSafeRecoveryValue(item, field, depth + 1);
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, item] of Object.entries(value)) {
    const normalizedKey = key.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (SENSITIVE_RECOVERY_KEYS.has(normalizedKey)) {
      throw ledgerError('SENSITIVE_DATA_REJECTED', `${field} contains a forbidden sensitive field`);
    }
    assertSafeRecoveryValue(item, field, depth + 1);
  }
}

function recoveryJson(value, field, maxBytes = 32 * 1024) {
  const normalized = value == null ? {} : value;
  assertSafeRecoveryValue(normalized, field);
  const raw = canonicalJson(normalized);
  if (Buffer.byteLength(raw, 'utf8') > maxBytes) {
    throw ledgerError('INVALID_ARGUMENT', `${field} exceeds ${maxBytes} bytes`);
  }
  return raw;
}

function idempotencyKey(value) {
  const key = String(value || '').trim();
  if (key.length < 8 || key.length > 128 || !/^[\x21-\x7E]+$/.test(key)) {
    throw ledgerError('INVALID_ARGUMENT', 'idempotencyKey must be 8-128 visible ASCII characters');
  }
  return key;
}

function enumValue(value, allowed, field) {
  const result = String(value || '').trim().toUpperCase();
  if (!allowed.has(result)) throw ledgerError('INVALID_ARGUMENT', `${field} is invalid`);
  return result;
}

function createId(prefix) {
  return `${prefix}_${crypto.randomUUID()}`;
}

const MIGRATIONS = [{
  version: '001-decision-closed-loop-v1',
  checksum: sha256('decision-closed-loop-v1:2026-08-13'),
  sql: `
    CREATE TABLE IF NOT EXISTS decision_evidence (
      id TEXT PRIMARY KEY, mode TEXT NOT NULL, evidence_type TEXT NOT NULL,
      source_kind TEXT NOT NULL, source_ref TEXT NOT NULL, bridge_job_id TEXT,
      title TEXT NOT NULL, summary TEXT, content_sha256 TEXT NOT NULL,
      payload_json TEXT, payload_ref TEXT, quality_status TEXT NOT NULL,
      coverage_bps INTEGER NOT NULL CHECK(coverage_bps BETWEEN 0 AND 10000),
      captured_at INTEGER NOT NULL, valid_until INTEGER, created_at INTEGER NOT NULL,
      revoked_at INTEGER, version INTEGER NOT NULL DEFAULT 0,
      UNIQUE(source_kind,source_ref,content_sha256)
    );
    CREATE INDEX IF NOT EXISTS ix_decision_evidence_mode_type_time
      ON decision_evidence(mode,evidence_type,captured_at DESC);
    CREATE INDEX IF NOT EXISTS ix_decision_evidence_quality_expiry
      ON decision_evidence(quality_status,valid_until);

    CREATE TABLE IF NOT EXISTS decision_strategies (
      id TEXT PRIMARY KEY, mode TEXT NOT NULL, name TEXT NOT NULL, description TEXT,
      status TEXT NOT NULL CHECK(status IN ('ACTIVE','SUSPENDED','RETIRED')),
      current_version_id TEXT, current_state TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL, deleted_at INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_decision_strategy_name
      ON decision_strategies(mode,name) WHERE deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS ix_decision_strategies_mode_status
      ON decision_strategies(mode,status,updated_at DESC);

    CREATE TABLE IF NOT EXISTS decision_strategy_versions (
      id TEXT PRIMARY KEY, strategy_id TEXT NOT NULL REFERENCES decision_strategies(id),
      version_no INTEGER NOT NULL CHECK(version_no > 0), previous_version_id TEXT REFERENCES decision_strategy_versions(id),
      parameters_json TEXT NOT NULL, formula_text TEXT, spec_sha256 TEXT NOT NULL,
      dataset_as_of INTEGER, validation_report_json TEXT, validation_sha256 TEXT,
      created_by TEXT NOT NULL, created_at INTEGER NOT NULL,
      UNIQUE(strategy_id,version_no), UNIQUE(strategy_id,spec_sha256)
    );
    CREATE INDEX IF NOT EXISTS ix_decision_strategy_versions_strategy
      ON decision_strategy_versions(strategy_id,version_no DESC);

    CREATE TABLE IF NOT EXISTS decision_strategy_states (
      id INTEGER PRIMARY KEY AUTOINCREMENT, strategy_id TEXT NOT NULL REFERENCES decision_strategies(id),
      strategy_version_id TEXT NOT NULL REFERENCES decision_strategy_versions(id),
      from_state TEXT, to_state TEXT NOT NULL, reason TEXT, actor TEXT NOT NULL,
      aggregate_version INTEGER NOT NULL, created_at INTEGER NOT NULL,
      UNIQUE(strategy_id,aggregate_version)
    );

    CREATE TABLE IF NOT EXISTS decision_strategy_evidence (
      strategy_version_id TEXT NOT NULL REFERENCES decision_strategy_versions(id),
      evidence_id TEXT NOT NULL REFERENCES decision_evidence(id),
      role TEXT NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY(strategy_version_id,evidence_id,role)
    );

    CREATE TABLE IF NOT EXISTS decision_risk_policy_versions (
      id TEXT PRIMARY KEY, mode TEXT NOT NULL, policy_name TEXT NOT NULL,
      version_no INTEGER NOT NULL CHECK(version_no > 0), policy_json TEXT NOT NULL,
      policy_sha256 TEXT NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL,
      retired_at INTEGER, UNIQUE(mode,policy_name,version_no), UNIQUE(mode,policy_name,policy_sha256)
    );
    CREATE INDEX IF NOT EXISTS ix_decision_risk_policy_active
      ON decision_risk_policy_versions(mode,policy_name,version_no DESC);

    CREATE TABLE IF NOT EXISTS decision_plans (
      id TEXT PRIMARY KEY, mode TEXT NOT NULL, account_alias TEXT NOT NULL,
      market TEXT NOT NULL, symbol TEXT NOT NULL, side TEXT NOT NULL CHECK(side IN ('BUY','SELL')),
      strategy_version_id TEXT REFERENCES decision_strategy_versions(id),
      status TEXT NOT NULL, current_revision_no INTEGER NOT NULL,
      valid_until INTEGER, version INTEGER NOT NULL DEFAULT 0, created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER,
      cancelled_at INTEGER, deleted_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS ix_decision_plans_mode_status
      ON decision_plans(mode,status,updated_at DESC);
    CREATE INDEX IF NOT EXISTS ix_decision_plans_account_status
      ON decision_plans(account_alias,status);
    CREATE INDEX IF NOT EXISTS ix_decision_plans_strategy_status
      ON decision_plans(strategy_version_id,status);
    CREATE INDEX IF NOT EXISTS ix_decision_plans_symbol_time
      ON decision_plans(market,symbol,updated_at DESC);

    CREATE TABLE IF NOT EXISTS decision_plan_revisions (
      id TEXT PRIMARY KEY, plan_id TEXT NOT NULL REFERENCES decision_plans(id),
      revision_no INTEGER NOT NULL CHECK(revision_no > 0), parent_revision_id TEXT REFERENCES decision_plan_revisions(id),
      thesis TEXT NOT NULL, target_shares INTEGER, budget_e6 INTEGER, currency TEXT NOT NULL,
      entry_min_e6 INTEGER, entry_max_e6 INTEGER, stop_price_e6 INTEGER, take_price_e6 INTEGER,
      max_slippage_bps INTEGER NOT NULL CHECK(max_slippage_bps BETWEEN 0 AND 10000),
      evidence_set_sha256 TEXT NOT NULL, change_reason TEXT, created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL, UNIQUE(plan_id,revision_no),
      CHECK(target_shares > 0 OR budget_e6 > 0),
      CHECK(entry_min_e6 IS NULL OR entry_max_e6 IS NULL OR entry_min_e6 <= entry_max_e6)
    );
    CREATE INDEX IF NOT EXISTS ix_decision_plan_revisions_plan
      ON decision_plan_revisions(plan_id,revision_no DESC);

    CREATE TABLE IF NOT EXISTS decision_plan_evidence (
      plan_revision_id TEXT NOT NULL REFERENCES decision_plan_revisions(id),
      evidence_id TEXT NOT NULL REFERENCES decision_evidence(id), role TEXT NOT NULL,
      created_at INTEGER NOT NULL, PRIMARY KEY(plan_revision_id,evidence_id,role)
    );

    CREATE TABLE IF NOT EXISTS decision_risk_preflights (
      id TEXT PRIMARY KEY, plan_id TEXT NOT NULL REFERENCES decision_plans(id),
      plan_revision_id TEXT NOT NULL REFERENCES decision_plan_revisions(id),
      risk_policy_version_id TEXT NOT NULL REFERENCES decision_risk_policy_versions(id),
      account_alias TEXT NOT NULL, account_entity_id TEXT NOT NULL,
      account_version INTEGER NOT NULL, valuation_version INTEGER NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('PASS','WARN','BLOCK','PARTIAL','EXPIRED')),
      coverage_bps INTEGER NOT NULL CHECK(coverage_bps BETWEEN 0 AND 10000),
      equity_e6 INTEGER NOT NULL, cash_e6 INTEGER NOT NULL, projected_cash_e6 INTEGER NOT NULL,
      projected_exposure_bps INTEGER NOT NULL, projected_position_bps INTEGER NOT NULL,
      estimated_fee_e6 INTEGER NOT NULL, estimated_slippage_e6 INTEGER NOT NULL,
      input_sha256 TEXT NOT NULL, result_json TEXT NOT NULL, quoted_at INTEGER,
      expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
      UNIQUE(plan_revision_id,account_entity_id,account_version,input_sha256)
    );
    CREATE INDEX IF NOT EXISTS ix_decision_preflights_plan_time
      ON decision_risk_preflights(plan_id,created_at DESC);
    CREATE INDEX IF NOT EXISTS ix_decision_preflights_status_expiry
      ON decision_risk_preflights(status,expires_at);

    CREATE TABLE IF NOT EXISTS decision_reservations (
      id TEXT PRIMARY KEY, risk_preflight_id TEXT NOT NULL REFERENCES decision_risk_preflights(id),
      plan_id TEXT NOT NULL REFERENCES decision_plans(id), plan_revision_id TEXT NOT NULL REFERENCES decision_plan_revisions(id),
      account_entity_id TEXT NOT NULL, account_version INTEGER NOT NULL,
      reserved_cash_e6 INTEGER NOT NULL, reserved_position_shares INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL CHECK(status IN ('ACTIVE','CONSUMED','RELEASED','EXPIRED')),
      expires_at INTEGER NOT NULL, consumed_at INTEGER, released_at INTEGER,
      version INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_decision_active_reservation
      ON decision_reservations(risk_preflight_id) WHERE status='ACTIVE';
    CREATE INDEX IF NOT EXISTS ix_decision_reservations_account
      ON decision_reservations(account_entity_id,status,expires_at);

    CREATE TABLE IF NOT EXISTS decision_execution_links (
      id TEXT PRIMARY KEY, plan_id TEXT NOT NULL REFERENCES decision_plans(id),
      plan_revision_id TEXT NOT NULL REFERENCES decision_plan_revisions(id),
      risk_preflight_id TEXT NOT NULL REFERENCES decision_risk_preflights(id),
      reservation_id TEXT NOT NULL REFERENCES decision_reservations(id),
      account_alias TEXT NOT NULL, account_entity_id TEXT NOT NULL,
      expected_account_version INTEGER NOT NULL, client_order_id TEXT NOT NULL,
      status TEXT NOT NULL, side TEXT NOT NULL CHECK(side IN ('BUY','SELL')),
      requested_shares INTEGER, requested_budget_e6 INTEGER, paper_request_sha256 TEXT NOT NULL,
      preview_expires_at INTEGER, error_code TEXT, error_message TEXT,
      version INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      bound_at INTEGER, UNIQUE(account_entity_id,client_order_id)
    );
    CREATE INDEX IF NOT EXISTS ix_decision_executions_plan_status
      ON decision_execution_links(plan_id,status,created_at DESC);
    CREATE INDEX IF NOT EXISTS ix_decision_executions_status_time
      ON decision_execution_links(status,updated_at);

    CREATE TABLE IF NOT EXISTS decision_confirmation_bindings (
      id TEXT PRIMARY KEY, execution_id TEXT NOT NULL REFERENCES decision_execution_links(id),
      token_sha256 TEXT NOT NULL, confirmation_request_sha256 TEXT NOT NULL,
      paper_quote_id TEXT, paper_fx_quote_id TEXT, fee_model_version TEXT,
      expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
      UNIQUE(execution_id,token_sha256)
    );

    CREATE TABLE IF NOT EXISTS decision_order_bindings (
      id TEXT PRIMARY KEY, execution_id TEXT NOT NULL REFERENCES decision_execution_links(id),
      paper_order_id TEXT NOT NULL UNIQUE, client_order_id TEXT NOT NULL,
      account_entity_id TEXT NOT NULL, paper_order_version INTEGER NOT NULL DEFAULT 0,
      order_snapshot_sha256 TEXT NOT NULL, bound_at INTEGER NOT NULL,
      UNIQUE(execution_id,paper_order_id)
    );

    CREATE TABLE IF NOT EXISTS decision_position_episodes (
      id TEXT PRIMARY KEY, plan_id TEXT NOT NULL REFERENCES decision_plans(id),
      account_entity_id TEXT NOT NULL, market TEXT NOT NULL, symbol TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('OPEN','CLOSING','CLOSED')),
      opened_at INTEGER NOT NULL, closed_at INTEGER, net_shares INTEGER NOT NULL,
      cost_basis_e6 INTEGER NOT NULL, realized_pnl_e6 INTEGER NOT NULL DEFAULT 0,
      version INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_decision_open_episode
      ON decision_position_episodes(plan_id,account_entity_id,market,symbol) WHERE status IN ('OPEN','CLOSING');

    CREATE TABLE IF NOT EXISTS decision_episode_orders (
      episode_id TEXT NOT NULL REFERENCES decision_position_episodes(id),
      order_binding_id TEXT NOT NULL REFERENCES decision_order_bindings(id),
      role TEXT NOT NULL CHECK(role IN ('OPEN','ADD','REDUCE','CLOSE')),
      shares INTEGER NOT NULL, amount_e6 INTEGER NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY(episode_id,order_binding_id)
    );

    CREATE TABLE IF NOT EXISTS decision_close_reviews (
      id TEXT PRIMARY KEY, plan_id TEXT NOT NULL REFERENCES decision_plans(id),
      episode_id TEXT REFERENCES decision_position_episodes(id), review_no INTEGER NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('DRAFT','PENDING','CLOSED','REOPENED')),
      outcome TEXT NOT NULL CHECK(outcome IN ('WIN','LOSS','FLAT','OPEN','UNKNOWN')),
      current_revision_no INTEGER NOT NULL DEFAULT 0, account_entity_id TEXT NOT NULL,
      account_version INTEGER NOT NULL, valuation_version INTEGER,
      realized_pnl_e6 INTEGER NOT NULL DEFAULT 0, fees_e6 INTEGER NOT NULL DEFAULT 0,
      slippage_e6 INTEGER NOT NULL DEFAULT 0, holding_ms INTEGER,
      calculation_sha256 TEXT, version INTEGER NOT NULL DEFAULT 0,
      created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      closed_at INTEGER, deleted_at INTEGER, UNIQUE(plan_id,review_no)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_decision_open_review
      ON decision_close_reviews(plan_id) WHERE status IN ('DRAFT','PENDING','REOPENED') AND deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS ix_decision_reviews_status_time
      ON decision_close_reviews(status,updated_at DESC);

    CREATE TABLE IF NOT EXISTS decision_review_revisions (
      id TEXT PRIMARY KEY, review_id TEXT NOT NULL REFERENCES decision_close_reviews(id),
      revision_no INTEGER NOT NULL, parent_revision_id TEXT REFERENCES decision_review_revisions(id),
      summary TEXT NOT NULL, lessons TEXT NOT NULL, content_sha256 TEXT NOT NULL,
      created_by TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(review_id,revision_no)
    );

    CREATE TABLE IF NOT EXISTS decision_attributions (
      id TEXT PRIMARY KEY, review_id TEXT NOT NULL REFERENCES decision_close_reviews(id),
      review_revision_id TEXT NOT NULL REFERENCES decision_review_revisions(id),
      dimension TEXT NOT NULL, effect TEXT NOT NULL CHECK(effect IN ('POSITIVE','NEGATIVE','NEUTRAL','UNKNOWN')),
      contribution_e6 INTEGER, confidence_bps INTEGER NOT NULL CHECK(confidence_bps BETWEEN 0 AND 10000),
      detail TEXT, evidence_id TEXT REFERENCES decision_evidence(id), created_at INTEGER NOT NULL,
      UNIQUE(review_revision_id,dimension,evidence_id)
    );

    CREATE TABLE IF NOT EXISTS decision_idempotency (
      scope TEXT NOT NULL, idempotency_key TEXT NOT NULL, request_sha256 TEXT NOT NULL,
      resource_type TEXT NOT NULL, resource_id TEXT NOT NULL, response_json TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER, PRIMARY KEY(scope,idempotency_key)
    );

    CREATE TABLE IF NOT EXISTS decision_audit_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, aggregate_type TEXT NOT NULL,
      aggregate_id TEXT NOT NULL, aggregate_version INTEGER NOT NULL,
      event_type TEXT NOT NULL, from_status TEXT, to_status TEXT, actor TEXT NOT NULL,
      reason TEXT, payload_json TEXT, created_at INTEGER NOT NULL,
      UNIQUE(aggregate_type,aggregate_id,aggregate_version,event_type)
    );
    CREATE INDEX IF NOT EXISTS ix_decision_audit_aggregate
      ON decision_audit_events(aggregate_type,aggregate_id,created_at);

    CREATE TRIGGER IF NOT EXISTS trg_decision_strategy_versions_no_update
      BEFORE UPDATE ON decision_strategy_versions BEGIN SELECT RAISE(ABORT,'IMMUTABLE_STRATEGY_VERSION'); END;
    CREATE TRIGGER IF NOT EXISTS trg_decision_strategy_versions_no_delete
      BEFORE DELETE ON decision_strategy_versions BEGIN SELECT RAISE(ABORT,'IMMUTABLE_STRATEGY_VERSION'); END;
    CREATE TRIGGER IF NOT EXISTS trg_decision_plan_revisions_no_update
      BEFORE UPDATE ON decision_plan_revisions BEGIN SELECT RAISE(ABORT,'IMMUTABLE_PLAN_REVISION'); END;
    CREATE TRIGGER IF NOT EXISTS trg_decision_plan_revisions_no_delete
      BEFORE DELETE ON decision_plan_revisions BEGIN SELECT RAISE(ABORT,'IMMUTABLE_PLAN_REVISION'); END;
    CREATE TRIGGER IF NOT EXISTS trg_decision_risk_policy_no_update
      BEFORE UPDATE ON decision_risk_policy_versions BEGIN SELECT RAISE(ABORT,'IMMUTABLE_RISK_POLICY'); END;
    CREATE TRIGGER IF NOT EXISTS trg_decision_preflights_no_update
      BEFORE UPDATE ON decision_risk_preflights BEGIN SELECT RAISE(ABORT,'IMMUTABLE_RISK_PREFLIGHT'); END;
    CREATE TRIGGER IF NOT EXISTS trg_decision_preflights_no_delete
      BEFORE DELETE ON decision_risk_preflights BEGIN SELECT RAISE(ABORT,'IMMUTABLE_RISK_PREFLIGHT'); END;
    CREATE TRIGGER IF NOT EXISTS trg_decision_review_revisions_no_update
      BEFORE UPDATE ON decision_review_revisions BEGIN SELECT RAISE(ABORT,'IMMUTABLE_REVIEW_REVISION'); END;
    CREATE TRIGGER IF NOT EXISTS trg_decision_attributions_no_update
      BEFORE UPDATE ON decision_attributions BEGIN SELECT RAISE(ABORT,'IMMUTABLE_ATTRIBUTION'); END;
    CREATE TRIGGER IF NOT EXISTS trg_decision_order_bindings_no_update
      BEFORE UPDATE ON decision_order_bindings BEGIN SELECT RAISE(ABORT,'IMMUTABLE_ORDER_BINDING'); END;
    CREATE TRIGGER IF NOT EXISTS trg_decision_audit_no_update
      BEFORE UPDATE ON decision_audit_events BEGIN SELECT RAISE(ABORT,'APPEND_ONLY_AUDIT'); END;
    CREATE TRIGGER IF NOT EXISTS trg_decision_audit_no_delete
      BEFORE DELETE ON decision_audit_events BEGIN SELECT RAISE(ABORT,'APPEND_ONLY_AUDIT'); END;
  `
}, {
  version: '002-paper-participant-binding-v1',
  checksum: sha256('paper-participant-binding-v1:2026-08-13'),
  sql: `
    ALTER TABLE decision_confirmation_bindings
      ADD COLUMN reservation_id TEXT REFERENCES decision_reservations(id);
    CREATE INDEX IF NOT EXISTS ix_decision_confirmations_execution_expiry
      ON decision_confirmation_bindings(execution_id,expires_at);
  `
}, {
  version: '003-preflight-intent-binding-v1',
  checksum: sha256('preflight-intent-binding-v1:2026-08-13'),
  sql: `
    ALTER TABLE decision_risk_preflights ADD COLUMN action_role TEXT;
    ALTER TABLE decision_risk_preflights ADD COLUMN order_intent_sha256 TEXT;
    CREATE INDEX IF NOT EXISTS ix_decision_preflight_intent
      ON decision_risk_preflights(plan_id,plan_revision_id,order_intent_sha256);
  `
}, {
  version: '004-decision-cockpit-v2',
  checksum: sha256('decision-cockpit-v2:2026-08-15'),
  sql: `
    CREATE TABLE IF NOT EXISTS decision_workflow_runs (
      id TEXT PRIMARY KEY,
      actor_id TEXT NOT NULL,
      mode TEXT NOT NULL CHECK(mode IN ('cn','hk','jp','kr','fusion')),
      plan_id TEXT REFERENCES decision_plans(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
      status TEXT NOT NULL CHECK(status IN ('ACTIVE','COMPLETED','ABANDONED','EXPIRED')),
      current_stage TEXT NOT NULL CHECK(current_stage IN (
        'EVIDENCE','PLAN','RISK','PREVIEW','CONFIRM','POSITION','REVIEW','DONE'
      )),
      checkpoint_json TEXT,
      checkpoint_sha256 TEXT CHECK(
        checkpoint_sha256 IS NULL OR (
          length(checkpoint_sha256)=64 AND checkpoint_sha256 NOT GLOB '*[^0-9a-f]*'
        )
      ),
      version INTEGER NOT NULL DEFAULT 0 CHECK(version >= 0),
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      completed_at INTEGER,
      abandoned_at INTEGER,
      deleted_at INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_decision_workflow_active_plan
      ON decision_workflow_runs(plan_id)
      WHERE plan_id IS NOT NULL AND status='ACTIVE' AND deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS ix_decision_workflow_actor_recovery
      ON decision_workflow_runs(actor_id,status,updated_at DESC)
      WHERE deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS ix_decision_workflow_expiry
      ON decision_workflow_runs(expires_at,id)
      WHERE status='ACTIVE' AND deleted_at IS NULL;

    CREATE TABLE IF NOT EXISTS decision_workflow_commands (
      id TEXT PRIMARY KEY,
      workflow_id TEXT NOT NULL REFERENCES decision_workflow_runs(id)
        ON UPDATE RESTRICT ON DELETE RESTRICT,
      actor_id TEXT NOT NULL,
      command_type TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      request_sha256 TEXT NOT NULL CHECK(
        length(request_sha256)=64 AND request_sha256 NOT GLOB '*[^0-9a-f]*'
      ),
      recovery_policy TEXT NOT NULL CHECK(recovery_policy IN ('REPLAY_SAFE','RECONCILE_ONLY')),
      status TEXT NOT NULL CHECK(status IN (
        'STARTED','SUCCEEDED','FAILED','OUTCOME_UNKNOWN','EXPIRED'
      )),
      plan_id TEXT REFERENCES decision_plans(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
      execution_id TEXT REFERENCES decision_execution_links(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
      evidence_id TEXT REFERENCES decision_evidence(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
      recovery_json TEXT,
      result_sha256 TEXT CHECK(
        result_sha256 IS NULL OR (
          length(result_sha256)=64 AND result_sha256 NOT GLOB '*[^0-9a-f]*'
        )
      ),
      error_code TEXT,
      error_message TEXT,
      recovery_after_at INTEGER,
      attempt_count INTEGER NOT NULL DEFAULT 0 CHECK(attempt_count >= 0),
      version INTEGER NOT NULL DEFAULT 0 CHECK(version >= 0),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      completed_at INTEGER,
      expires_at INTEGER NOT NULL,
      UNIQUE(actor_id,idempotency_key)
    );
    CREATE INDEX IF NOT EXISTS ix_decision_workflow_command_recovery
      ON decision_workflow_commands(status,recovery_after_at,id)
      WHERE status IN ('STARTED','OUTCOME_UNKNOWN');
    CREATE INDEX IF NOT EXISTS ix_decision_workflow_command_execution
      ON decision_workflow_commands(execution_id,created_at DESC)
      WHERE execution_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS ux_decision_confirm_command_execution
      ON decision_workflow_commands(execution_id)
      WHERE command_type='CONFIRM_EXECUTION'
        AND execution_id IS NOT NULL
        AND status IN ('STARTED','OUTCOME_UNKNOWN','SUCCEEDED');
    CREATE TRIGGER IF NOT EXISTS trg_workflow_command_actor_matches
      BEFORE INSERT ON decision_workflow_commands
      WHEN NOT EXISTS (
        SELECT 1 FROM decision_workflow_runs
        WHERE id=NEW.workflow_id AND actor_id=NEW.actor_id AND deleted_at IS NULL
      )
      BEGIN SELECT RAISE(ABORT,'WORKFLOW_ACTOR_MISMATCH'); END;
    CREATE TRIGGER IF NOT EXISTS trg_workflow_command_identity_immutable
      BEFORE UPDATE ON decision_workflow_commands
      WHEN NEW.workflow_id IS NOT OLD.workflow_id
        OR NEW.actor_id IS NOT OLD.actor_id
        OR NEW.command_type IS NOT OLD.command_type
        OR NEW.idempotency_key IS NOT OLD.idempotency_key
        OR NEW.request_sha256 IS NOT OLD.request_sha256
        OR NEW.recovery_policy IS NOT OLD.recovery_policy
      BEGIN SELECT RAISE(ABORT,'IMMUTABLE_WORKFLOW_COMMAND_IDENTITY'); END;

    CREATE TABLE IF NOT EXISTS decision_evidence_promotions (
      id TEXT PRIMARY KEY,
      evidence_id TEXT NOT NULL UNIQUE REFERENCES decision_evidence(id)
        ON UPDATE RESTRICT ON DELETE RESTRICT,
      bridge_job_id TEXT NOT NULL,
      artifact_key TEXT NOT NULL,
      bridge_action TEXT NOT NULL,
      bridge_job_version INTEGER NOT NULL CHECK(bridge_job_version >= 0),
      bridge_request_sha256 TEXT NOT NULL CHECK(
        length(bridge_request_sha256)=64 AND bridge_request_sha256 NOT GLOB '*[^0-9a-f]*'
      ),
      bridge_result_sha256 TEXT NOT NULL CHECK(
        length(bridge_result_sha256)=64 AND bridge_result_sha256 NOT GLOB '*[^0-9a-f]*'
      ),
      artifact_sha256 TEXT NOT NULL CHECK(
        length(artifact_sha256)=64 AND artifact_sha256 NOT GLOB '*[^0-9a-f]*'
      ),
      artifact_bytes INTEGER NOT NULL CHECK(artifact_bytes >= 0),
      bridge_finished_at INTEGER NOT NULL,
      verified_at INTEGER NOT NULL,
      promoted_at INTEGER NOT NULL,
      actor TEXT NOT NULL,
      UNIQUE(bridge_job_id,artifact_key)
    );
    CREATE INDEX IF NOT EXISTS ix_decision_evidence_promotion_job
      ON decision_evidence_promotions(bridge_job_id,promoted_at);
    CREATE TRIGGER IF NOT EXISTS trg_evidence_promotion_validate
      BEFORE INSERT ON decision_evidence_promotions
      WHEN NOT EXISTS (
        SELECT 1 FROM decision_evidence e
        WHERE e.id=NEW.evidence_id
          AND e.source_kind='BRIDGE'
          AND e.bridge_job_id=NEW.bridge_job_id
          AND e.content_sha256=NEW.artifact_sha256
      )
      BEGIN SELECT RAISE(ABORT,'EVIDENCE_PROMOTION_MISMATCH'); END;
    CREATE TRIGGER IF NOT EXISTS trg_evidence_promotion_no_update
      BEFORE UPDATE ON decision_evidence_promotions
      BEGIN SELECT RAISE(ABORT,'IMMUTABLE_EVIDENCE_PROMOTION'); END;
    CREATE TRIGGER IF NOT EXISTS trg_evidence_promotion_no_delete
      BEFORE DELETE ON decision_evidence_promotions
      BEGIN SELECT RAISE(ABORT,'IMMUTABLE_EVIDENCE_PROMOTION'); END;

    CREATE INDEX IF NOT EXISTS ix_decision_reservation_expiry_active
      ON decision_reservations(expires_at,id) WHERE status='ACTIVE';
    CREATE INDEX IF NOT EXISTS ix_decision_execution_preview_expiry
      ON decision_execution_links(preview_expires_at,id) WHERE status='PREVIEWED';
    CREATE INDEX IF NOT EXISTS ix_decision_plan_expiry_live
      ON decision_plans(valid_until,id)
      WHERE deleted_at IS NULL AND status IN ('DRAFT','RISK_PENDING','READY','PREVIEWED');
    CREATE INDEX IF NOT EXISTS ix_decision_idempotency_expiry
      ON decision_idempotency(expires_at) WHERE expires_at IS NOT NULL;
    CREATE INDEX IF NOT EXISTS ix_decision_evidence_validity
      ON decision_evidence(valid_until,id)
      WHERE revoked_at IS NULL AND valid_until IS NOT NULL;

    CREATE TRIGGER IF NOT EXISTS trg_decision_evidence_no_delete
      BEFORE DELETE ON decision_evidence
      BEGIN SELECT RAISE(ABORT,'IMMUTABLE_EVIDENCE'); END;
    CREATE TRIGGER IF NOT EXISTS trg_decision_evidence_revoke_only
      BEFORE UPDATE ON decision_evidence
      WHEN NOT (
        OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
        AND NEW.revoked_at >= OLD.created_at AND NEW.version=OLD.version+1
        AND NEW.id IS OLD.id AND NEW.mode IS OLD.mode
        AND NEW.evidence_type IS OLD.evidence_type AND NEW.source_kind IS OLD.source_kind
        AND NEW.source_ref IS OLD.source_ref AND NEW.bridge_job_id IS OLD.bridge_job_id
        AND NEW.title IS OLD.title AND NEW.summary IS OLD.summary
        AND NEW.content_sha256 IS OLD.content_sha256 AND NEW.payload_json IS OLD.payload_json
        AND NEW.payload_ref IS OLD.payload_ref AND NEW.quality_status IS OLD.quality_status
        AND NEW.coverage_bps IS OLD.coverage_bps AND NEW.captured_at IS OLD.captured_at
        AND NEW.valid_until IS OLD.valid_until AND NEW.created_at IS OLD.created_at
      )
      BEGIN SELECT RAISE(ABORT,'IMMUTABLE_EVIDENCE'); END;
    CREATE TRIGGER IF NOT EXISTS trg_decision_risk_policy_no_delete
      BEFORE DELETE ON decision_risk_policy_versions
      BEGIN SELECT RAISE(ABORT,'IMMUTABLE_RISK_POLICY'); END;
    CREATE TRIGGER IF NOT EXISTS trg_decision_review_revisions_no_delete
      BEFORE DELETE ON decision_review_revisions
      BEGIN SELECT RAISE(ABORT,'IMMUTABLE_REVIEW_REVISION'); END;
    CREATE TRIGGER IF NOT EXISTS trg_decision_attributions_no_delete
      BEFORE DELETE ON decision_attributions
      BEGIN SELECT RAISE(ABORT,'IMMUTABLE_ATTRIBUTION'); END;
    CREATE TRIGGER IF NOT EXISTS trg_decision_order_bindings_no_delete
      BEFORE DELETE ON decision_order_bindings
      BEGIN SELECT RAISE(ABORT,'IMMUTABLE_ORDER_BINDING'); END;
  `
}];

function installSchema(db, now) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS decision_schema_migrations (
      version TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at INTEGER NOT NULL
    );
  `);
  for (const migration of MIGRATIONS) {
    const existing = db.prepare('SELECT checksum FROM decision_schema_migrations WHERE version=?').get(migration.version);
    if (existing) {
      if (existing.checksum !== migration.checksum) throw ledgerError('DATA_INTEGRITY_ERROR', `migration checksum mismatch: ${migration.version}`);
      continue;
    }
    db.transaction(() => {
      db.exec(migration.sql);
      db.prepare('INSERT INTO decision_schema_migrations(version,checksum,applied_at) VALUES(?,?,?)')
        .run(migration.version,migration.checksum,now());
    }).immediate();
  }
}

// An expired quote says nothing about an earlier execution's outcome. Keep
// new trading on this plan locked until its persisted outcome is reconciled.
function assertPlanReconciled(db,planId) {
  if(db.prepare(`SELECT 1 FROM decision_execution_links WHERE plan_id=?
    AND status IN ('OUTCOME_UNKNOWN','RECONCILIATION_REQUIRED','CONFIRMING') LIMIT 1`).get(planId)) {
    throw ledgerError('PLAN_NOT_EXECUTABLE','请先核验当前计划的成交结果');
  }
}

function createCore(db, options = {}) {
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  installSchema(db,now);

  function audit(input) {
    db.prepare(`
      INSERT INTO decision_audit_events(
        aggregate_type,aggregate_id,aggregate_version,event_type,from_status,to_status,
        actor,reason,payload_json,created_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?)
    `).run(
      input.aggregateType,input.aggregateId,input.aggregateVersion,input.eventType,
      input.fromStatus || null,input.toStatus || null,input.actor,input.reason || null,
      input.payload === undefined ? null : json(input.payload,'audit.payload'),now()
    );
  }

  function withIdempotency(scope,keyValue,request,resourceType,mutate) {
    const key = idempotencyKey(keyValue);
    const requestSha = sha256(request);
    const existing = db.prepare(`
      SELECT * FROM decision_idempotency WHERE scope=? AND idempotency_key=?
    `).get(scope,key);
    if (existing) {
      if (existing.request_sha256 !== requestSha) throw ledgerError('IDEMPOTENCY_CONFLICT','idempotency key was used with different input');
      return { ...parseJson(existing.response_json,{}), idempotencyReplayed: true };
    }
    const response = mutate();
    db.prepare(`
      INSERT INTO decision_idempotency(
        scope,idempotency_key,request_sha256,resource_type,resource_id,response_json,created_at
      ) VALUES(?,?,?,?,?,?,?)
    `).run(scope,key,requestSha,resourceType,response.id,json(response,'idempotency.response'),now());
    return { ...response, idempotencyReplayed: false };
  }

  function transaction(scope,key,request,resourceType,mutate) {
    return db.transaction(() => withIdempotency(scope,key,request,resourceType,mutate)).immediate();
  }

  function rowOrError(table,id,code) {
    const row = db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id);
    if (!row) throw ledgerError(code,`${id} was not found`);
    return row;
  }

  function strategyView(row) {
    return {
      id: row.id, mode: row.mode, name: row.name, description: row.description,
      status: row.status, currentVersionId: row.current_version_id,
      currentState: row.current_state, version: row.version,
      createdAt: row.created_at, updatedAt: row.updated_at
    };
  }

  function planView(row) {
    return {
      id: row.id, mode: row.mode, accountAlias: row.account_alias, market: row.market,
      symbol: row.symbol, side: row.side, strategyVersionId: row.strategy_version_id,
      status: row.status, currentRevisionNo: row.current_revision_no,
      validUntil: row.valid_until, version: row.version, createdBy: row.created_by,
      createdAt: row.created_at, updatedAt: row.updated_at
    };
  }

  function executionView(row) {
    return {
      id: row.id, planId: row.plan_id, planRevisionId: row.plan_revision_id,
      riskPreflightId: row.risk_preflight_id, reservationId: row.reservation_id,
      accountAlias: row.account_alias, accountEntityId: row.account_entity_id,
      expectedAccountVersion: row.expected_account_version, clientOrderId: row.client_order_id,
      status: row.status, side: row.side, requestedShares: row.requested_shares,
      requestedBudgetE6: row.requested_budget_e6, paperRequestSha256:row.paper_request_sha256,
      previewExpiresAt: row.preview_expires_at,
      error: row.error_code ? { code: row.error_code, message: row.error_message } : null,
      version: row.version, createdAt: row.created_at, updatedAt: row.updated_at, boundAt: row.bound_at
    };
  }

  function workflowView(row) {
    if (!row) return null;
    return {
      id:row.id,actorId:row.actor_id,mode:row.mode,planId:row.plan_id,status:row.status,
      currentStage:row.current_stage,checkpoint:parseJson(row.checkpoint_json,{}),
      version:row.version,expiresAt:row.expires_at,createdAt:row.created_at,
      updatedAt:row.updated_at,completedAt:row.completed_at,abandonedAt:row.abandoned_at
    };
  }

  function workflowCommandView(row) {
    if (!row) return null;
    return {
      id:row.id,workflowId:row.workflow_id,actorId:row.actor_id,type:row.command_type,
      recoveryPolicy:row.recovery_policy,status:row.status,planId:row.plan_id,
      executionId:row.execution_id,evidenceId:row.evidence_id,
      recovery:parseJson(row.recovery_json,{}),error:row.error_code?{
        code:row.error_code,message:row.error_message
      }:null,recoveryAfterAt:row.recovery_after_at,attemptCount:row.attempt_count,
      version:row.version,createdAt:row.created_at,updatedAt:row.updated_at,
      completedAt:row.completed_at,expiresAt:row.expires_at
    };
  }

  function normalizeRevision(input, evidenceIds) {
    const shares = integer(input.targetShares,'revision.targetShares',{ min: 1, nullable: true });
    const budget = amountE6(input.budget,'revision.budget',true);
    if (shares == null && !(budget > 0)) throw ledgerError('INVALID_ARGUMENT','targetShares or budget must be positive');
    const currency = String(input.currency || '').trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) throw ledgerError('INVALID_ARGUMENT','revision.currency is invalid');
    const entryMin = amountE6(input.entryMin,'revision.entryMin',true);
    const entryMax = amountE6(input.entryMax,'revision.entryMax',true);
    if (entryMin != null && entryMax != null && entryMin > entryMax) throw ledgerError('INVALID_ARGUMENT','entryMin exceeds entryMax');
    return {
      thesis: text(input.thesis,'revision.thesis',4000), targetShares: shares,
      budgetE6: budget, currency, entryMinE6: entryMin, entryMaxE6: entryMax,
      stopPriceE6: amountE6(input.stopPrice,'revision.stopPrice',true),
      takePriceE6: amountE6(input.takePrice,'revision.takePrice',true),
      maxSlippageBps: bps(input.maxSlippageBps ?? 0,'revision.maxSlippageBps'),
      evidenceSetSha256: sha256([...evidenceIds].sort()),
      changeReason: text(input.changeReason,'revision.changeReason',1000,false),
      createdBy: text(input.createdBy || 'local-user','revision.createdBy',128)
    };
  }

  function attachPlanEvidence(plan,revisionId,evidenceIds,roles = {}) {
    const unique = [...new Set(evidenceIds.map((id) => identifier(id,'evidenceId')))];
    for (const evidenceId of unique) {
      assertV5EvidenceTarget(rowOrError('decision_evidence',evidenceId,'EVIDENCE_NOT_FOUND'),plan);
      db.prepare(`
        INSERT INTO decision_plan_evidence(plan_revision_id,evidence_id,role,created_at)
        VALUES(?,?,?,?)
      `).run(revisionId,evidenceId,text(roles[evidenceId] || 'THESIS','evidence.role',32),now());
    }
  }

  function registerEvidence(input = {}) {
    assertObject(input,'evidence');
    const normalized = {
      mode: mode(input.mode), evidenceType: text(input.evidenceType,'evidenceType',64),
      sourceKind: text(input.sourceKind,'sourceKind',64), sourceRef: text(input.sourceRef,'sourceRef',500),
      bridgeJobId: identifier(input.bridgeJobId,'bridgeJobId',false), title: text(input.title,'title',500),
      summary: text(input.summary,'summary',4000,false), qualityStatus: text(input.qualityStatus,'qualityStatus',32),
      coverageBps: bps(input.coverageBps ?? 0,'coverageBps'), capturedAt: timestamp(input.capturedAt,'capturedAt'),
      validUntil: timestamp(input.validUntil,'validUntil',true), payloadJson: input.payload === undefined ? null : json(input.payload,'payload'),
      payloadRef: text(input.payloadRef,'payloadRef',1000,false), actor: text(input.actor || 'local-user','actor',128)
    };
    normalized.contentSha256 = String(input.contentSha256 || sha256(normalized.payloadJson || normalized.summary || normalized.title)).toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(normalized.contentSha256)) throw ledgerError('INVALID_ARGUMENT','contentSha256 is invalid');
    return transaction('register-evidence',input.idempotencyKey,normalized,'evidence',() => {
      const id = createId('ev');
      db.prepare(`
        INSERT INTO decision_evidence(
          id,mode,evidence_type,source_kind,source_ref,bridge_job_id,title,summary,content_sha256,
          payload_json,payload_ref,quality_status,coverage_bps,captured_at,valid_until,created_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(id,normalized.mode,normalized.evidenceType,normalized.sourceKind,normalized.sourceRef,
        normalized.bridgeJobId,normalized.title,normalized.summary,normalized.contentSha256,
        normalized.payloadJson,normalized.payloadRef,normalized.qualityStatus,normalized.coverageBps,
        normalized.capturedAt,normalized.validUntil,now());
      audit({ aggregateType:'evidence',aggregateId:id,aggregateVersion:0,eventType:'EVIDENCE_REGISTERED',actor:normalized.actor,payload:{ contentSha256:normalized.contentSha256 } });
      return { id, evidence: db.prepare('SELECT * FROM decision_evidence WHERE id=?').get(id) };
    });
  }

  function createStrategy(input = {}) {
    const normalized = { mode:mode(input.mode),name:text(input.name,'name',200),description:text(input.description,'description',2000,false),actor:text(input.actor || 'local-user','actor',128) };
    return transaction('create-strategy',input.idempotencyKey,normalized,'strategy',() => {
      const id = createId('strategy');
      db.prepare(`
        INSERT INTO decision_strategies(id,mode,name,description,status,current_state,created_at,updated_at)
        VALUES(?,?,?,?,'ACTIVE','DRAFT',?,?)
      `).run(id,normalized.mode,normalized.name,normalized.description,now(),now());
      audit({ aggregateType:'strategy',aggregateId:id,aggregateVersion:0,eventType:'STRATEGY_CREATED',toStatus:'DRAFT',actor:normalized.actor });
      return { id,strategy:strategyView(rowOrError('decision_strategies',id,'STRATEGY_NOT_FOUND')) };
    });
  }

  function createStrategyVersion(input = {}) {
    const strategyId = identifier(input.strategyId,'strategyId');
    const evidenceIds = Array.isArray(input.evidenceIds) ? input.evidenceIds : [];
    const normalized = {
      strategyId, parametersJson:json(assertObject(input.parameters || {},'parameters'),'parameters'),
      formulaText:text(input.formulaText,'formulaText',100000,false),
      datasetAsOf:timestamp(input.datasetAsOf,'datasetAsOf',true),
      validationReportJson:input.validationReport === undefined ? null : json(input.validationReport,'validationReport'),
      actor:text(input.actor || 'local-user','actor',128), evidenceIds:[...new Set(evidenceIds.map((id) => identifier(id,'evidenceId')))]
    };
    normalized.specSha256=sha256({ parameters:parseJson(normalized.parametersJson),formulaText:normalized.formulaText,datasetAsOf:normalized.datasetAsOf });
    normalized.validationSha256=normalized.validationReportJson ? sha256(normalized.validationReportJson) : null;
    return transaction(`create-strategy-version:${strategyId}`,input.idempotencyKey,normalized,'strategy-version',() => {
      const strategy=rowOrError('decision_strategies',strategyId,'STRATEGY_NOT_FOUND');
      if (strategy.status==='RETIRED') throw ledgerError('RESOURCE_ARCHIVED','strategy is retired');
      if (input.expectedVersion !== undefined && integer(input.expectedVersion,'expectedVersion',{min:0})!==strategy.version) throw ledgerError('VERSION_CONFLICT','strategy version changed');
      const last=db.prepare('SELECT * FROM decision_strategy_versions WHERE strategy_id=? ORDER BY version_no DESC LIMIT 1').get(strategyId);
      const id=createId('sv');
      db.prepare(`
        INSERT INTO decision_strategy_versions(
          id,strategy_id,version_no,previous_version_id,parameters_json,formula_text,spec_sha256,
          dataset_as_of,validation_report_json,validation_sha256,created_by,created_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(id,strategyId,(last?.version_no || 0)+1,last?.id || null,normalized.parametersJson,normalized.formulaText,
        normalized.specSha256,normalized.datasetAsOf,normalized.validationReportJson,normalized.validationSha256,normalized.actor,now());
      for (const evidenceId of normalized.evidenceIds) {
        rowOrError('decision_evidence',evidenceId,'EVIDENCE_NOT_FOUND');
        db.prepare('INSERT INTO decision_strategy_evidence(strategy_version_id,evidence_id,role,created_at) VALUES(?,?,?,?)')
          .run(id,evidenceId,'VALIDATION',now());
      }
      const changed=db.prepare(`UPDATE decision_strategies SET current_version_id=?,current_state='DRAFT',version=version+1,updated_at=? WHERE id=? AND version=?`)
        .run(id,now(),strategyId,strategy.version);
      if(!changed.changes) throw ledgerError('VERSION_CONFLICT','strategy version changed');
      audit({ aggregateType:'strategy',aggregateId:strategyId,aggregateVersion:strategy.version+1,eventType:'STRATEGY_VERSION_CREATED',fromStatus:strategy.current_state,toStatus:'DRAFT',actor:normalized.actor,payload:{ strategyVersionId:id,specSha256:normalized.specSha256 } });
      return { id,strategyVersion:db.prepare('SELECT * FROM decision_strategy_versions WHERE id=?').get(id),strategy:strategyView(rowOrError('decision_strategies',strategyId,'STRATEGY_NOT_FOUND')) };
    });
  }

  function transitionStrategy(input = {}) {
    const strategyId=identifier(input.strategyId,'strategyId');
    const toState=enumValue(input.toState,STRATEGY_STATES,'toState');
    const normalized={ strategyId,toState,expectedVersion:integer(input.expectedVersion,'expectedVersion',{min:0}),reason:text(input.reason,'reason',1000),actor:text(input.actor || 'local-user','actor',128) };
    return transaction(`transition-strategy:${strategyId}`,input.idempotencyKey,normalized,'strategy',() => {
      const strategy=rowOrError('decision_strategies',strategyId,'STRATEGY_NOT_FOUND');
      if(strategy.version!==normalized.expectedVersion) throw ledgerError('VERSION_CONFLICT','strategy version changed');
      if(!strategy.current_version_id) throw ledgerError('INVALID_STATE_TRANSITION','strategy has no version');
      if(!(STRATEGY_TRANSITIONS[strategy.current_state] || []).includes(toState)) throw ledgerError('INVALID_STATE_TRANSITION',`${strategy.current_state} cannot transition to ${toState}`);
      const status=toState==='RETIRED'?'RETIRED':(toState==='SUSPENDED'?'SUSPENDED':'ACTIVE');
      const changed=db.prepare(`UPDATE decision_strategies SET current_state=?,status=?,version=version+1,updated_at=? WHERE id=? AND version=?`)
        .run(toState,status,now(),strategyId,strategy.version);
      if(!changed.changes) throw ledgerError('VERSION_CONFLICT','strategy version changed');
      db.prepare(`INSERT INTO decision_strategy_states(strategy_id,strategy_version_id,from_state,to_state,reason,actor,aggregate_version,created_at) VALUES(?,?,?,?,?,?,?,?)`)
        .run(strategyId,strategy.current_version_id,strategy.current_state,toState,normalized.reason,normalized.actor,strategy.version+1,now());
      audit({ aggregateType:'strategy',aggregateId:strategyId,aggregateVersion:strategy.version+1,eventType:'STRATEGY_TRANSITIONED',fromStatus:strategy.current_state,toStatus:toState,actor:normalized.actor,reason:normalized.reason });
      return { id:strategyId,strategy:strategyView(rowOrError('decision_strategies',strategyId,'STRATEGY_NOT_FOUND')) };
    });
  }

  function createRiskPolicyVersion(input = {}) {
    const normalized={ mode:mode(input.mode),policyName:text(input.policyName,'policyName',128),policyJson:json(assertObject(input.policy || {},'policy'),'policy'),actor:text(input.actor || 'local-user','actor',128) };
    normalized.policySha256=sha256(normalized.policyJson);
    return transaction(`create-risk-policy:${normalized.mode}:${normalized.policyName}`,input.idempotencyKey,normalized,'risk-policy',() => {
      const last=db.prepare(`SELECT version_no FROM decision_risk_policy_versions WHERE mode=? AND policy_name=? ORDER BY version_no DESC LIMIT 1`).get(normalized.mode,normalized.policyName);
      const id=createId('rp');
      db.prepare(`INSERT INTO decision_risk_policy_versions(id,mode,policy_name,version_no,policy_json,policy_sha256,created_by,created_at) VALUES(?,?,?,?,?,?,?,?)`)
        .run(id,normalized.mode,normalized.policyName,(last?.version_no||0)+1,normalized.policyJson,normalized.policySha256,normalized.actor,now());
      audit({ aggregateType:'risk-policy',aggregateId:id,aggregateVersion:0,eventType:'RISK_POLICY_CREATED',actor:normalized.actor,payload:{ policySha256:normalized.policySha256 } });
      return { id,riskPolicy:db.prepare('SELECT * FROM decision_risk_policy_versions WHERE id=?').get(id) };
    });
  }

  function getRiskPolicyVersion(riskPolicyVersionId) {
    return rowOrError('decision_risk_policy_versions',identifier(riskPolicyVersionId,'riskPolicyVersionId'),'RISK_POLICY_NOT_FOUND');
  }

  function getLatestRiskPolicy(modeValue,policyNameValue) {
    const normalizedMode=mode(modeValue); const policyName=text(policyNameValue,'policyName',128);
    return db.prepare(`SELECT * FROM decision_risk_policy_versions WHERE mode=? AND policy_name=? AND retired_at IS NULL ORDER BY version_no DESC LIMIT 1`).get(normalizedMode,policyName) || null;
  }

  function createPlan(input = {}) {
    const revisionInput=assertObject(input.revision,'revision');
    const evidenceIds=Array.isArray(revisionInput.evidenceIds)?revisionInput.evidenceIds:[];
    const normalized={ mode:mode(input.mode),accountAlias:identifier(input.accountAlias,'accountAlias'),market:text(input.market,'market',16).toUpperCase(),symbol:text(input.symbol,'symbol',32).toUpperCase(),side:enumValue(input.side,new Set(['BUY','SELL']),'side'),strategyVersionId:identifier(input.strategyVersionId,'strategyVersionId',false),validUntil:timestamp(input.validUntil,'validUntil',true),createdBy:text(input.createdBy || 'local-user','createdBy',128),evidenceIds:[...new Set(evidenceIds.map((id)=>identifier(id,'evidenceId')))] };
    if(normalized.side!=='BUY') throw ledgerError('INVALID_ARGUMENT','decision v1 supports long-position plans opened with BUY only');
    normalized.revision=normalizeRevision({ ...revisionInput,createdBy:normalized.createdBy },normalized.evidenceIds);
    return transaction('create-plan',input.idempotencyKey,normalized,'plan',() => {
      if(normalized.strategyVersionId) rowOrError('decision_strategy_versions',normalized.strategyVersionId,'STRATEGY_VERSION_NOT_FOUND');
      const id=createId('plan'); const revisionId=createId('pr');
      db.prepare(`INSERT INTO decision_plans(id,mode,account_alias,market,symbol,side,strategy_version_id,status,current_revision_no,valid_until,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'DRAFT',1,?,?,?,?)`)
        .run(id,normalized.mode,normalized.accountAlias,normalized.market,normalized.symbol,normalized.side,normalized.strategyVersionId,normalized.validUntil,normalized.createdBy,now(),now());
      const r=normalized.revision;
      db.prepare(`INSERT INTO decision_plan_revisions(id,plan_id,revision_no,thesis,target_shares,budget_e6,currency,entry_min_e6,entry_max_e6,stop_price_e6,take_price_e6,max_slippage_bps,evidence_set_sha256,change_reason,created_by,created_at) VALUES(?,?,1,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(revisionId,id,r.thesis,r.targetShares,r.budgetE6,r.currency,r.entryMinE6,r.entryMaxE6,r.stopPriceE6,r.takePriceE6,r.maxSlippageBps,r.evidenceSetSha256,r.changeReason,r.createdBy,now());
      attachPlanEvidence(normalized,revisionId,normalized.evidenceIds,revisionInput.evidenceRoles || {});
      audit({ aggregateType:'plan',aggregateId:id,aggregateVersion:0,eventType:'PLAN_CREATED',toStatus:'DRAFT',actor:normalized.createdBy,payload:{ revisionId } });
      return { id,plan:planView(rowOrError('decision_plans',id,'PLAN_NOT_FOUND')),revision:db.prepare('SELECT * FROM decision_plan_revisions WHERE id=?').get(revisionId) };
    });
  }

  function addPlanRevision(input = {}) {
    const planId=identifier(input.planId,'planId'); const revisionInput=assertObject(input.revision,'revision');
    const evidenceIds=Array.isArray(revisionInput.evidenceIds)?revisionInput.evidenceIds:[];
    const normalized={ planId,expectedVersion:integer(input.expectedVersion,'expectedVersion',{min:0}),evidenceIds:[...new Set(evidenceIds.map((id)=>identifier(id,'evidenceId')))] };
    normalized.revision=normalizeRevision(revisionInput,normalized.evidenceIds);
    return transaction(`add-plan-revision:${planId}`,input.idempotencyKey,normalized,'plan-revision',() => {
      const plan=rowOrError('decision_plans',planId,'PLAN_NOT_FOUND');
      if(plan.version!==normalized.expectedVersion) throw ledgerError('VERSION_CONFLICT','plan version changed');
      if(!['DRAFT','RISK_PENDING','READY'].includes(plan.status)) throw ledgerError('INVALID_STATE_TRANSITION','plan cannot be revised in its current state');
      const parent=db.prepare('SELECT * FROM decision_plan_revisions WHERE plan_id=? AND revision_no=?').get(planId,plan.current_revision_no);
      const revisionId=createId('pr'); const revisionNo=plan.current_revision_no+1; const r=normalized.revision;
      db.prepare(`INSERT INTO decision_plan_revisions(id,plan_id,revision_no,parent_revision_id,thesis,target_shares,budget_e6,currency,entry_min_e6,entry_max_e6,stop_price_e6,take_price_e6,max_slippage_bps,evidence_set_sha256,change_reason,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(revisionId,planId,revisionNo,parent.id,r.thesis,r.targetShares,r.budgetE6,r.currency,r.entryMinE6,r.entryMaxE6,r.stopPriceE6,r.takePriceE6,r.maxSlippageBps,r.evidenceSetSha256,r.changeReason,r.createdBy,now());
      attachPlanEvidence(plan,revisionId,normalized.evidenceIds,revisionInput.evidenceRoles || {});
      db.prepare(`UPDATE decision_reservations SET status='RELEASED',released_at=?,updated_at=?,version=version+1 WHERE plan_id=? AND status='ACTIVE'`).run(now(),now(),planId);
      const changed=db.prepare(`UPDATE decision_plans SET current_revision_no=?,status='DRAFT',version=version+1,updated_at=? WHERE id=? AND version=?`).run(revisionNo,now(),planId,plan.version);
      if(!changed.changes) throw ledgerError('VERSION_CONFLICT','plan version changed');
      audit({ aggregateType:'plan',aggregateId:planId,aggregateVersion:plan.version+1,eventType:'PLAN_REVISED',fromStatus:plan.status,toStatus:'DRAFT',actor:r.createdBy,reason:r.changeReason,payload:{ revisionId } });
      return { id:revisionId,plan:planView(rowOrError('decision_plans',planId,'PLAN_NOT_FOUND')),revision:db.prepare('SELECT * FROM decision_plan_revisions WHERE id=?').get(revisionId) };
    });
  }

  function transitionPlan(input = {}) {
    const planId=identifier(input.planId,'planId'); const toState=enumValue(input.toState,PLAN_STATES,'toState');
    const normalized={ planId,toState,expectedVersion:integer(input.expectedVersion,'expectedVersion',{min:0}),reason:text(input.reason,'reason',1000),actor:text(input.actor || 'local-user','actor',128) };
    return transaction(`transition-plan:${planId}`,input.idempotencyKey,normalized,'plan',() => {
      const plan=rowOrError('decision_plans',planId,'PLAN_NOT_FOUND');
      if(plan.version!==normalized.expectedVersion) throw ledgerError('VERSION_CONFLICT','plan version changed');
      if(!(PLAN_TRANSITIONS[plan.status]||[]).includes(toState)) throw ledgerError('INVALID_STATE_TRANSITION',`${plan.status} cannot transition to ${toState}`);
      const changed=db.prepare(`UPDATE decision_plans SET status=?,version=version+1,updated_at=?,completed_at=CASE WHEN ?='COMPLETED' THEN ? ELSE completed_at END,cancelled_at=CASE WHEN ?='CANCELLED' THEN ? ELSE cancelled_at END WHERE id=? AND version=?`)
        .run(toState,now(),toState,now(),toState,now(),planId,plan.version);
      if(!changed.changes) throw ledgerError('VERSION_CONFLICT','plan version changed');
      audit({ aggregateType:'plan',aggregateId:planId,aggregateVersion:plan.version+1,eventType:'PLAN_TRANSITIONED',fromStatus:plan.status,toStatus:toState,actor:normalized.actor,reason:normalized.reason });
      return { id:planId,plan:planView(rowOrError('decision_plans',planId,'PLAN_NOT_FOUND')) };
    });
  }

  function createRiskPreflight(input = {}) {
    const normalized={ planId:identifier(input.planId,'planId'),planRevisionId:identifier(input.planRevisionId,'planRevisionId'),riskPolicyVersionId:identifier(input.riskPolicyVersionId,'riskPolicyVersionId'),accountAlias:identifier(input.accountAlias,'accountAlias'),accountEntityId:identifier(input.accountEntityId,'accountEntityId'),accountVersion:integer(input.accountVersion,'accountVersion',{min:0}),valuationVersion:integer(input.valuationVersion,'valuationVersion',{min:0}),actionRole:enumValue(input.actionRole,new Set(['ENTRY','ADD','REDUCE','EXIT']),'actionRole'),orderIntentSha256:String(input.orderIntentSha256 || '').trim().toLowerCase(),status:enumValue(input.status,new Set(['PASS','WARN','BLOCK','PARTIAL']),'status'),coverageBps:bps(input.coverageBps,'coverageBps'),equityE6:amountE6(input.equity,'equity'),cashE6:amountE6(input.cash,'cash'),projectedCashE6:amountE6(input.projectedCash,'projectedCash',false,true),projectedExposureBps:integer(input.projectedExposureBps,'projectedExposureBps',{min:0,max:1000000}),projectedPositionBps:integer(input.projectedPositionBps,'projectedPositionBps',{min:0,max:1000000}),estimatedFeeE6:amountE6(input.estimatedFee,'estimatedFee'),estimatedSlippageE6:amountE6(input.estimatedSlippage,'estimatedSlippage'),quotedAt:timestamp(input.quotedAt,'quotedAt',true),expiresAt:timestamp(input.expiresAt,'expiresAt'),resultJson:json(assertObject(input.result || {},'result'),'result'),actor:text(input.actor || 'local-user','actor',128) };
    if(!/^[a-f0-9]{64}$/.test(normalized.orderIntentSha256)) throw ledgerError('INVALID_ARGUMENT','orderIntentSha256 is invalid');
    normalized.inputSha256=sha256(input.inputs || normalized);
    const idempotencyRequest=input.idempotencyRequest===undefined
      ? normalized
      : assertObject(input.idempotencyRequest,'idempotencyRequest');
    return transaction(`risk-preflight:${normalized.planId}`,input.idempotencyKey,idempotencyRequest,'risk-preflight',() => {
      const plan=rowOrError('decision_plans',normalized.planId,'PLAN_NOT_FOUND');
      assertPlanReconciled(db,plan.id);
      const revision=rowOrError('decision_plan_revisions',normalized.planRevisionId,'REVISION_NOT_FOUND');
      if(revision.plan_id!==plan.id || revision.revision_no!==plan.current_revision_no) throw ledgerError('PLAN_REVISION_STALE','risk preflight must use current plan revision');
      if(normalized.accountAlias!==plan.account_alias) throw ledgerError('BINDING_MISMATCH','risk preflight account alias does not match the plan');
      const riskPolicy=rowOrError('decision_risk_policy_versions',normalized.riskPolicyVersionId,'RISK_POLICY_NOT_FOUND');
      assertCurrentRiskPolicy(db,{ risk_policy_version_id:riskPolicy.id });
      assertExecutionEvidenceActive(db,{ plan_revision_id:revision.id,action_role:normalized.actionRole },now());
      if(riskPolicy.mode!==plan.mode || riskPolicy.retired_at!=null) throw ledgerError('BINDING_MISMATCH','risk policy is not active for the plan mode');
      if(plan.status==='ACTIVE') {
        if(!['ADD','REDUCE','EXIT'].includes(normalized.actionRole)) throw ledgerError('BINDING_MISMATCH','an active plan only allows ADD, REDUCE, or EXIT');
      } else if(normalized.actionRole!=='ENTRY') {
        throw ledgerError('BINDING_MISMATCH','a decision plan must open its episode with ENTRY');
      }
      if(normalized.expiresAt<=now()) throw ledgerError('RISK_PREFLIGHT_STALE','risk preflight is already expired');
      if(input.expectedPlanVersion!==undefined && integer(input.expectedPlanVersion,'expectedPlanVersion',{min:0})!==plan.version) throw ledgerError('VERSION_CONFLICT','plan version changed');
      const id=createId('risk');
      db.prepare(`INSERT INTO decision_risk_preflights(id,plan_id,plan_revision_id,risk_policy_version_id,account_alias,account_entity_id,account_version,valuation_version,action_role,order_intent_sha256,status,coverage_bps,equity_e6,cash_e6,projected_cash_e6,projected_exposure_bps,projected_position_bps,estimated_fee_e6,estimated_slippage_e6,input_sha256,result_json,quoted_at,expires_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id,plan.id,revision.id,normalized.riskPolicyVersionId,normalized.accountAlias,normalized.accountEntityId,normalized.accountVersion,normalized.valuationVersion,normalized.actionRole,normalized.orderIntentSha256,normalized.status,normalized.coverageBps,normalized.equityE6,normalized.cashE6,normalized.projectedCashE6,normalized.projectedExposureBps,normalized.projectedPositionBps,normalized.estimatedFeeE6,normalized.estimatedSlippageE6,normalized.inputSha256,normalized.resultJson,normalized.quotedAt,normalized.expiresAt,now());
      let version=plan.version;
      if(plan.status==='DRAFT') { db.prepare(`UPDATE decision_plans SET status='RISK_PENDING',version=version+1,updated_at=? WHERE id=? AND version=?`).run(now(),plan.id,plan.version); version+=1; }
      audit({ aggregateType:'risk-preflight',aggregateId:id,aggregateVersion:0,eventType:'RISK_PREFLIGHT_CREATED',toStatus:normalized.status,actor:normalized.actor,payload:{ accountVersion:normalized.accountVersion,valuationVersion:normalized.valuationVersion } });
      return { id,riskPreflight:db.prepare('SELECT * FROM decision_risk_preflights WHERE id=?').get(id),plan:planView(rowOrError('decision_plans',plan.id,'PLAN_NOT_FOUND')) };
    });
  }

  function reservePreflight(input = {}) {
    const normalized={ riskPreflightId:identifier(input.riskPreflightId,'riskPreflightId'),reservedCashE6:amountE6(input.reservedCash,'reservedCash'),reservedPositionShares:integer(input.reservedPositionShares ?? 0,'reservedPositionShares',{min:0}),expiresAt:timestamp(input.expiresAt,'expiresAt'),actor:text(input.actor || 'local-user','actor',128) };
    return transaction(`reserve-preflight:${normalized.riskPreflightId}`,input.idempotencyKey,normalized,'reservation',() => {
      const preflight=rowOrError('decision_risk_preflights',normalized.riskPreflightId,'RISK_PREFLIGHT_NOT_FOUND');
      assertPlanReconciled(db,preflight.plan_id);
      assertCurrentRiskPolicy(db,preflight);
      assertExecutionEvidenceActive(db,preflight,now());
      if(!['PASS','WARN'].includes(preflight.status)) throw ledgerError('RISK_BLOCKED','risk preflight does not allow execution');
      if(preflight.expires_at<=now() || normalized.expiresAt>preflight.expires_at || normalized.expiresAt<=now()) throw ledgerError('RISK_PREFLIGHT_STALE','risk preflight is expired');
      if(db.prepare('SELECT 1 FROM decision_reservations WHERE risk_preflight_id=? LIMIT 1').get(preflight.id)) throw ledgerError('RISK_PREFLIGHT_STALE','risk preflight was already reserved');
      const id=createId('reservation');
      db.prepare(`INSERT INTO decision_reservations(id,risk_preflight_id,plan_id,plan_revision_id,account_entity_id,account_version,reserved_cash_e6,reserved_position_shares,status,expires_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,'ACTIVE',?,?,?)`)
        .run(id,preflight.id,preflight.plan_id,preflight.plan_revision_id,preflight.account_entity_id,preflight.account_version,normalized.reservedCashE6,normalized.reservedPositionShares,normalized.expiresAt,now(),now());
      const plan=rowOrError('decision_plans',preflight.plan_id,'PLAN_NOT_FOUND');
      if(plan.status==='RISK_PENDING') db.prepare(`UPDATE decision_plans SET status='READY',version=version+1,updated_at=? WHERE id=? AND version=?`).run(now(),plan.id,plan.version);
      audit({ aggregateType:'reservation',aggregateId:id,aggregateVersion:0,eventType:'PREFLIGHT_RESERVED',toStatus:'ACTIVE',actor:normalized.actor,payload:{ riskPreflightId:preflight.id } });
      return { id,reservation:db.prepare('SELECT * FROM decision_reservations WHERE id=?').get(id),plan:planView(rowOrError('decision_plans',plan.id,'PLAN_NOT_FOUND')) };
    });
  }

  function getRiskPreflight(riskPreflightId) {
    const row=rowOrError('decision_risk_preflights',identifier(riskPreflightId,'riskPreflightId'),'RISK_PREFLIGHT_NOT_FOUND');
    return { ...row,result:parseJson(row.result_json,{}) };
  }

  function createExecutionIntent(input = {}) {
    const normalized={ planId:identifier(input.planId,'planId'),planRevisionId:identifier(input.planRevisionId,'planRevisionId'),riskPreflightId:identifier(input.riskPreflightId,'riskPreflightId'),reservationId:identifier(input.reservationId,'reservationId'),accountAlias:identifier(input.accountAlias,'accountAlias'),accountEntityId:identifier(input.accountEntityId,'accountEntityId'),expectedAccountVersion:integer(input.expectedAccountVersion,'expectedAccountVersion',{min:0}),clientOrderId:identifier(input.clientOrderId,'clientOrderId'),side:enumValue(input.side,new Set(['BUY','SELL']),'side'),requestedShares:integer(input.requestedShares,'requestedShares',{min:1,nullable:true}),requestedBudgetE6:amountE6(input.requestedBudget,'requestedBudget',true),paperRequestJson:json(assertObject(input.paperRequest || {},'paperRequest'),'paperRequest'),intentSha256:input.intentSha256?String(input.intentSha256).trim().toLowerCase():null,actor:text(input.actor || 'local-user','actor',128) };
    if(normalized.requestedShares==null && !(normalized.requestedBudgetE6>0)) throw ledgerError('INVALID_ARGUMENT','requestedShares or requestedBudget must be positive');
    if(normalized.intentSha256 && !/^[a-f0-9]{64}$/.test(normalized.intentSha256)) throw ledgerError('INVALID_ARGUMENT','intentSha256 is invalid');
    normalized.paperRequestSha256=normalized.intentSha256 || sha256(normalized.paperRequestJson);
    return transaction(`create-execution:${normalized.planId}`,input.idempotencyKey,normalized,'execution',() => {
      const plan=rowOrError('decision_plans',normalized.planId,'PLAN_NOT_FOUND');
      assertPlanReconciled(db,plan.id);
      if(!['READY','PREVIEWED','ACTIVE'].includes(plan.status)) throw ledgerError('PLAN_NOT_EXECUTABLE','plan is not ready');
      const revision=rowOrError('decision_plan_revisions',normalized.planRevisionId,'REVISION_NOT_FOUND');
      const preflight=rowOrError('decision_risk_preflights',normalized.riskPreflightId,'RISK_PREFLIGHT_NOT_FOUND');
      const reservation=rowOrError('decision_reservations',normalized.reservationId,'RESERVATION_NOT_FOUND');
      assertCurrentRiskPolicy(db,preflight);
      assertExecutionEvidenceActive(db,preflight,now());
      if(revision.plan_id!==plan.id || revision.revision_no!==plan.current_revision_no || preflight.plan_revision_id!==revision.id || reservation.risk_preflight_id!==preflight.id) throw ledgerError('PLAN_REVISION_STALE','execution references do not match the current plan revision');
      if(preflight.order_intent_sha256!==normalized.paperRequestSha256) throw ledgerError('BINDING_MISMATCH','execution intent was not authorized by the risk preflight');
      if((normalized.side==='BUY' && !['ENTRY','ADD'].includes(preflight.action_role)) || (normalized.side==='SELL' && !['REDUCE','EXIT'].includes(preflight.action_role))) throw ledgerError('BINDING_MISMATCH','execution side does not match preflight actionRole');
      if(reservation.status!=='ACTIVE' || reservation.expires_at<=now()) throw ledgerError('RISK_PREFLIGHT_STALE','reservation is not active');
      if(reservation.account_entity_id!==normalized.accountEntityId || reservation.account_version!==normalized.expectedAccountVersion) throw ledgerError('VERSION_CONFLICT','reserved account version does not match');
      if(db.prepare('SELECT 1 FROM decision_execution_links WHERE reservation_id=? LIMIT 1').get(reservation.id)) throw ledgerError('INVALID_STATE_TRANSITION','reservation already has an execution intent');
      const id=createId('execution');
      db.prepare(`INSERT INTO decision_execution_links(id,plan_id,plan_revision_id,risk_preflight_id,reservation_id,account_alias,account_entity_id,expected_account_version,client_order_id,status,side,requested_shares,requested_budget_e6,paper_request_sha256,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,'INTENT_CREATED',?,?,?,?,?,?)`)
        .run(id,plan.id,revision.id,preflight.id,reservation.id,normalized.accountAlias,normalized.accountEntityId,normalized.expectedAccountVersion,normalized.clientOrderId,normalized.side,normalized.requestedShares,normalized.requestedBudgetE6,normalized.paperRequestSha256,now(),now());
      audit({ aggregateType:'execution',aggregateId:id,aggregateVersion:0,eventType:'EXECUTION_INTENT_CREATED',toStatus:'INTENT_CREATED',actor:normalized.actor,payload:{ clientOrderId:normalized.clientOrderId } });
      return { id,execution:executionView(rowOrError('decision_execution_links',id,'EXECUTION_NOT_FOUND')) };
    });
  }

  function recordPaperPreview(input = {}) {
    const normalized={ executionId:identifier(input.executionId,'executionId'),expectedVersion:integer(input.expectedVersion,'expectedVersion',{min:0}),confirmationToken:text(input.confirmationToken,'confirmationToken',512),confirmationRequestSha256:String(input.confirmationRequestSha256 || '').toLowerCase(),paperQuoteId:identifier(input.paperQuoteId,'paperQuoteId',false),paperFxQuoteId:identifier(input.paperFxQuoteId,'paperFxQuoteId',false),feeModelVersion:text(input.feeModelVersion,'feeModelVersion',128,false),expiresAt:timestamp(input.expiresAt,'expiresAt'),actor:text(input.actor || 'local-user','actor',128) };
    if(!/^[a-f0-9]{64}$/.test(normalized.confirmationRequestSha256)) throw ledgerError('INVALID_ARGUMENT','confirmationRequestSha256 is invalid');
    return transaction(`record-paper-preview:${normalized.executionId}`,input.idempotencyKey,{ ...normalized,confirmationToken:sha256(normalized.confirmationToken) },'execution',() => {
      const execution=rowOrError('decision_execution_links',normalized.executionId,'EXECUTION_NOT_FOUND');
      if(execution.version!==normalized.expectedVersion) throw ledgerError('VERSION_CONFLICT','execution version changed');
      if(execution.status!=='INTENT_CREATED') throw ledgerError('INVALID_STATE_TRANSITION','execution is not awaiting preview');
      if(normalized.expiresAt<=now()) throw ledgerError('CONFIRMATION_EXPIRED','paper preview is already expired');
      const bindingId=createId('confirmation');
      db.prepare(`INSERT INTO decision_confirmation_bindings(id,execution_id,token_sha256,confirmation_request_sha256,paper_quote_id,paper_fx_quote_id,fee_model_version,expires_at,created_at) VALUES(?,?,?,?,?,?,?,?,?)`)
        .run(bindingId,execution.id,sha256(normalized.confirmationToken),normalized.confirmationRequestSha256,normalized.paperQuoteId,normalized.paperFxQuoteId,normalized.feeModelVersion,normalized.expiresAt,now());
      db.prepare(`UPDATE decision_execution_links SET status='PREVIEWED',preview_expires_at=?,version=version+1,updated_at=? WHERE id=? AND version=?`).run(normalized.expiresAt,now(),execution.id,execution.version);
      const plan=rowOrError('decision_plans',execution.plan_id,'PLAN_NOT_FOUND');
      if(plan.status==='READY') db.prepare(`UPDATE decision_plans SET status='PREVIEWED',version=version+1,updated_at=? WHERE id=? AND version=?`).run(now(),plan.id,plan.version);
      audit({ aggregateType:'execution',aggregateId:execution.id,aggregateVersion:execution.version+1,eventType:'PAPER_PREVIEW_RECORDED',fromStatus:execution.status,toStatus:'PREVIEWED',actor:normalized.actor,payload:{ confirmationBindingId:bindingId,expiresAt:normalized.expiresAt } });
      return { id:execution.id,execution:executionView(rowOrError('decision_execution_links',execution.id,'EXECUTION_NOT_FOUND')),confirmationBindingId:bindingId };
    });
  }

  function bindOrderInCurrentTransaction(input = {}) {
    const executionId=identifier(input.executionId,'executionId');
    const paperOrderId=identifier(input.paperOrderId,'paperOrderId');
    const actor=text(input.actor || 'paper-trading','actor',128);
    const execution=rowOrError('decision_execution_links',executionId,'EXECUTION_NOT_FOUND');
    const expectedVersion=integer(input.expectedVersion,'expectedVersion',{min:0});
    if(execution.version!==expectedVersion) throw ledgerError('VERSION_CONFLICT','execution version changed');
    if(execution.status==='BOUND') {
      const prior=db.prepare('SELECT * FROM decision_order_bindings WHERE execution_id=?').get(execution.id);
      if(prior?.paper_order_id!==paperOrderId) throw ledgerError('EXECUTION_ALREADY_BOUND','execution is bound to a different order');
      return { id:execution.id,execution:executionView(execution),orderBinding:prior,idempotencyReplayed:true };
    }
    if(!['PREVIEWED','CONFIRMING','OUTCOME_UNKNOWN','RECONCILIATION_REQUIRED'].includes(execution.status)) throw ledgerError('INVALID_STATE_TRANSITION','execution cannot bind an order');
    const orderSnapshot=assertObject(input.orderSnapshot || {},'orderSnapshot');
    if(execution.client_order_id!==String(input.clientOrderId || '').trim()
      || execution.account_entity_id!==String(input.accountEntityId || '').trim()
      || String(orderSnapshot.decisionIntentSha256 || '').trim().toLowerCase()!==execution.paper_request_sha256) {
      throw ledgerError('DATA_INTEGRITY_ERROR','paper order identity or intent does not match execution intent');
    }
    const orderSnapshotJson=json(orderSnapshot,'orderSnapshot');
    const bindingId=createId('order-binding');
    db.prepare(`INSERT INTO decision_order_bindings(id,execution_id,paper_order_id,client_order_id,account_entity_id,paper_order_version,order_snapshot_sha256,bound_at) VALUES(?,?,?,?,?,?,?,?)`)
      .run(bindingId,execution.id,paperOrderId,execution.client_order_id,execution.account_entity_id,integer(input.paperOrderVersion ?? 0,'paperOrderVersion',{min:0}),sha256(orderSnapshotJson),now());
    const changed=db.prepare(`UPDATE decision_execution_links SET status='BOUND',bound_at=?,version=version+1,updated_at=?,error_code=NULL,error_message=NULL WHERE id=? AND version=?`).run(now(),now(),execution.id,execution.version);
    if(!changed.changes) throw ledgerError('VERSION_CONFLICT','execution version changed');
    const reservation=rowOrError('decision_reservations',execution.reservation_id,'RESERVATION_NOT_FOUND');
    if(reservation.status==='ACTIVE') db.prepare(`UPDATE decision_reservations SET status='CONSUMED',consumed_at=?,version=version+1,updated_at=? WHERE id=? AND version=?`).run(now(),now(),reservation.id,reservation.version);
    const plan=rowOrError('decision_plans',execution.plan_id,'PLAN_NOT_FOUND');
    if(['READY','PREVIEWED'].includes(plan.status)) db.prepare(`UPDATE decision_plans SET status='ACTIVE',version=version+1,updated_at=? WHERE id=? AND version=?`).run(now(),plan.id,plan.version);
    audit({ aggregateType:'execution',aggregateId:execution.id,aggregateVersion:execution.version+1,eventType:'PAPER_ORDER_BOUND',fromStatus:execution.status,toStatus:'BOUND',actor,payload:{ paperOrderId,bindingId } });
    return { id:execution.id,execution:executionView(rowOrError('decision_execution_links',execution.id,'EXECUTION_NOT_FOUND')),orderBinding:db.prepare('SELECT * FROM decision_order_bindings WHERE id=?').get(bindingId),idempotencyReplayed:false };
  }

  function bindOrder(input = {}) {
    const request={ ...input,orderSnapshotSha256:sha256(input.orderSnapshot || {}),orderSnapshot:undefined };
    return transaction(`bind-order:${identifier(input.executionId,'executionId')}`,input.idempotencyKey,request,'execution',() => bindOrderInCurrentTransaction(input));
  }

  function reconcile(input = {}) {
    const executionId=identifier(input.executionId,'executionId');
    if(input.paperOrderId) return bindOrder(input);
    const normalized={ executionId,expectedVersion:integer(input.expectedVersion,'expectedVersion',{min:0}),errorCode:text(input.errorCode || 'PAPER_OUTCOME_UNKNOWN','errorCode',64),errorMessage:text(input.errorMessage || 'paper outcome remains unknown','errorMessage',1000),actor:text(input.actor || 'reconciler','actor',128) };
    return transaction(`reconcile-execution:${executionId}`,input.idempotencyKey,normalized,'execution',() => {
      const execution=rowOrError('decision_execution_links',executionId,'EXECUTION_NOT_FOUND');
      if(execution.version!==normalized.expectedVersion) throw ledgerError('VERSION_CONFLICT','execution version changed');
      if(!['PREVIEWED','CONFIRMING','OUTCOME_UNKNOWN','RECONCILIATION_REQUIRED'].includes(execution.status)) throw ledgerError('INVALID_STATE_TRANSITION','execution cannot be reconciled');
      const nextStatus=normalized.errorCode==='PAPER_ORDER_NOT_FOUND'?'RECONCILIATION_REQUIRED':'OUTCOME_UNKNOWN';
      db.prepare(`UPDATE decision_execution_links SET status=?,error_code=?,error_message=?,version=version+1,updated_at=? WHERE id=? AND version=?`)
        .run(nextStatus,normalized.errorCode,normalized.errorMessage,now(),execution.id,execution.version);
      audit({ aggregateType:'execution',aggregateId:execution.id,aggregateVersion:execution.version+1,eventType:'EXECUTION_OUTCOME_UNKNOWN',fromStatus:execution.status,toStatus:nextStatus,actor:normalized.actor,reason:normalized.errorMessage });
      return { id:execution.id,execution:executionView(rowOrError('decision_execution_links',execution.id,'EXECUTION_NOT_FOUND')) };
    });
  }

  function getExecution(executionId) {
    const row=rowOrError('decision_execution_links',identifier(executionId,'executionId'),'EXECUTION_NOT_FOUND');
    return { ...executionView(row),orderBindings:db.prepare('SELECT * FROM decision_order_bindings WHERE execution_id=? ORDER BY bound_at').all(row.id) };
  }

  function createOrUpdateEpisodeInCurrentTransaction(input = {}) {
    const planId=identifier(input.planId,'planId'); const accountEntityId=identifier(input.accountEntityId,'accountEntityId');
    const market=text(input.market,'market',16).toUpperCase(); const symbol=text(input.symbol,'symbol',32).toUpperCase();
    const orderBindingId=identifier(input.orderBindingId,'orderBindingId'); const role=enumValue(input.role,new Set(['OPEN','ADD','REDUCE','CLOSE']),'role');
    const shares=integer(input.shares,'shares',{min:1}); const amount=amountE6(input.amount,'amount');
    rowOrError('decision_plans',planId,'PLAN_NOT_FOUND'); rowOrError('decision_order_bindings',orderBindingId,'ORDER_BINDING_NOT_FOUND');
    let episode=db.prepare(`SELECT * FROM decision_position_episodes WHERE plan_id=? AND account_entity_id=? AND market=? AND symbol=? AND status IN ('OPEN','CLOSING')`).get(planId,accountEntityId,market,symbol);
    if(!episode) {
      if(!['OPEN','ADD'].includes(role)) throw ledgerError('INVALID_STATE_TRANSITION','cannot reduce a missing episode');
      const id=createId('episode');
      db.prepare(`INSERT INTO decision_position_episodes(id,plan_id,account_entity_id,market,symbol,status,opened_at,net_shares,cost_basis_e6,updated_at) VALUES(?,?,?,?,?,'OPEN',?,?,?,?)`)
        .run(id,planId,accountEntityId,market,symbol,now(),shares,amount,now());
      episode=rowOrError('decision_position_episodes',id,'EPISODE_NOT_FOUND');
      audit({ aggregateType:'episode',aggregateId:id,aggregateVersion:0,eventType:'EPISODE_OPENED',toStatus:'OPEN',actor:text(input.actor || 'paper-trading','actor',128) });
    } else {
      const expectedVersion=input.expectedVersion===undefined?episode.version:integer(input.expectedVersion,'expectedVersion',{min:0});
      if(expectedVersion!==episode.version) throw ledgerError('VERSION_CONFLICT','episode version changed');
      const isIncrease=['OPEN','ADD'].includes(role); const nextShares=isIncrease?episode.net_shares+shares:episode.net_shares-shares;
      if(nextShares<0) throw ledgerError('DATA_INTEGRITY_ERROR','episode shares would become negative');
      const nextCost=isIncrease?episode.cost_basis_e6+amount:Math.max(0,episode.cost_basis_e6-amount);
      const nextStatus=nextShares===0?'CLOSED':(role==='CLOSE'?'CLOSING':'OPEN');
      db.prepare(`UPDATE decision_position_episodes SET status=?,net_shares=?,cost_basis_e6=?,closed_at=CASE WHEN ?='CLOSED' THEN ? ELSE closed_at END,version=version+1,updated_at=? WHERE id=? AND version=?`)
        .run(nextStatus,nextShares,nextCost,nextStatus,now(),now(),episode.id,episode.version);
      audit({ aggregateType:'episode',aggregateId:episode.id,aggregateVersion:episode.version+1,eventType:'EPISODE_UPDATED',fromStatus:episode.status,toStatus:nextStatus,actor:text(input.actor || 'paper-trading','actor',128),payload:{ role,shares } });
      episode=rowOrError('decision_position_episodes',episode.id,'EPISODE_NOT_FOUND');
    }
    db.prepare(`INSERT INTO decision_episode_orders(episode_id,order_binding_id,role,shares,amount_e6,created_at) VALUES(?,?,?,?,?,?)`)
      .run(episode.id,orderBindingId,role,shares,amount,now());
    return { id:episode.id,episode };
  }

  function createOrUpdateEpisode(input = {}) {
    const request={ ...input };
    return transaction(`episode-order:${identifier(input.orderBindingId,'orderBindingId')}`,input.idempotencyKey,request,'episode',() => createOrUpdateEpisodeInCurrentTransaction(input));
  }

  function createCloseReview(input = {}) {
    const normalized={ planId:identifier(input.planId,'planId'),episodeId:identifier(input.episodeId,'episodeId',false),accountEntityId:identifier(input.accountEntityId,'accountEntityId'),accountVersion:integer(input.accountVersion,'accountVersion',{min:0}),valuationVersion:integer(input.valuationVersion,'valuationVersion',{min:0,nullable:true}),expectedPlanVersion:integer(input.expectedPlanVersion,'expectedPlanVersion',{min:0,nullable:true}),actor:text(input.actor || 'local-user','actor',128) };
    return transaction(`create-close-review:${normalized.planId}`,input.idempotencyKey,normalized,'review',() => {
      const plan=rowOrError('decision_plans',normalized.planId,'PLAN_NOT_FOUND');
      if(normalized.expectedPlanVersion!=null && plan.version!==normalized.expectedPlanVersion) throw ledgerError('VERSION_CONFLICT','plan version changed');
      if(!['ACTIVE','COMPLETED','REVIEW_PENDING'].includes(plan.status)) throw ledgerError('INVALID_STATE_TRANSITION','plan is not ready for review');
      if(normalized.episodeId) {
        const episode=rowOrError('decision_position_episodes',normalized.episodeId,'EPISODE_NOT_FOUND');
        if(episode.plan_id!==plan.id || episode.account_entity_id!==normalized.accountEntityId) throw ledgerError('BINDING_MISMATCH','review episode does not belong to the plan and account');
        if(episode.status!=='CLOSED') throw ledgerError('REVIEW_FACTS_UNAVAILABLE','review episode is not closed');
        if(db.prepare('SELECT 1 FROM decision_close_reviews WHERE episode_id=? LIMIT 1').get(episode.id)) throw ledgerError('INVALID_STATE_TRANSITION','position episode already has a close review');
      }
      const last=db.prepare('SELECT review_no FROM decision_close_reviews WHERE plan_id=? ORDER BY review_no DESC LIMIT 1').get(plan.id);
      const id=createId('review');
      db.prepare(`INSERT INTO decision_close_reviews(id,plan_id,episode_id,review_no,status,outcome,account_entity_id,account_version,valuation_version,created_by,created_at,updated_at) VALUES(?,?,?,?,'PENDING','OPEN',?,?,?,?,?,?)`)
        .run(id,plan.id,normalized.episodeId,(last?.review_no||0)+1,normalized.accountEntityId,normalized.accountVersion,normalized.valuationVersion,normalized.actor,now(),now());
      if(plan.status!=='REVIEW_PENDING') db.prepare(`UPDATE decision_plans SET status='REVIEW_PENDING',version=version+1,updated_at=? WHERE id=? AND version=?`).run(now(),plan.id,plan.version);
      audit({ aggregateType:'review',aggregateId:id,aggregateVersion:0,eventType:'REVIEW_CREATED',toStatus:'PENDING',actor:normalized.actor });
      return { id,review:db.prepare('SELECT * FROM decision_close_reviews WHERE id=?').get(id) };
    });
  }

  function addReviewRevision(input = {}) {
    const reviewId=identifier(input.reviewId,'reviewId');
    const normalized={ reviewId,expectedVersion:integer(input.expectedVersion,'expectedVersion',{min:0}),summary:text(input.summary,'summary',8000),lessons:text(input.lessons,'lessons',8000),actor:text(input.actor || 'local-user','actor',128) };
    normalized.contentSha256=sha256({ summary:normalized.summary,lessons:normalized.lessons });
    return transaction(`add-review-revision:${reviewId}`,input.idempotencyKey,normalized,'review-revision',() => {
      const review=rowOrError('decision_close_reviews',reviewId,'REVIEW_NOT_FOUND');
      if(review.version!==normalized.expectedVersion) throw ledgerError('VERSION_CONFLICT','review version changed');
      if(review.status==='CLOSED') throw ledgerError('INVALID_STATE_TRANSITION','closed review cannot be edited');
      const parent=review.current_revision_no?db.prepare('SELECT * FROM decision_review_revisions WHERE review_id=? AND revision_no=?').get(review.id,review.current_revision_no):null;
      const id=createId('rr'); const revisionNo=review.current_revision_no+1;
      db.prepare(`INSERT INTO decision_review_revisions(id,review_id,revision_no,parent_revision_id,summary,lessons,content_sha256,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?)`)
        .run(id,review.id,revisionNo,parent?.id || null,normalized.summary,normalized.lessons,normalized.contentSha256,normalized.actor,now());
      db.prepare(`UPDATE decision_close_reviews SET current_revision_no=?,version=version+1,updated_at=? WHERE id=? AND version=?`).run(revisionNo,now(),review.id,review.version);
      audit({ aggregateType:'review',aggregateId:review.id,aggregateVersion:review.version+1,eventType:'REVIEW_REVISED',fromStatus:review.status,toStatus:review.status,actor:normalized.actor,payload:{ reviewRevisionId:id } });
      return { id,reviewRevision:db.prepare('SELECT * FROM decision_review_revisions WHERE id=?').get(id),review:db.prepare('SELECT * FROM decision_close_reviews WHERE id=?').get(review.id) };
    });
  }

  function getCloseReview(reviewId) {
    const review=rowOrError('decision_close_reviews',identifier(reviewId,'reviewId'),'REVIEW_NOT_FOUND');
    return {
      ...review,
      revisions:db.prepare('SELECT * FROM decision_review_revisions WHERE review_id=? ORDER BY revision_no').all(review.id),
      attributions:db.prepare('SELECT * FROM decision_attributions WHERE review_id=? ORDER BY created_at,id').all(review.id)
    };
  }

  // Time: O(o), Space: O(o), where o is the bounded order count in one closed episode.
  // Financial facts are derived from immutable Paper fills; callers cannot supply them.
  function deriveCloseReviewFacts(reviewId) {
    const review=rowOrError('decision_close_reviews',identifier(reviewId,'reviewId'),'REVIEW_NOT_FOUND');
    if(!review.episode_id) throw ledgerError('REVIEW_FACTS_UNAVAILABLE','review is not linked to a position episode');
    const episode=rowOrError('decision_position_episodes',review.episode_id,'EPISODE_NOT_FOUND');
    if(episode.status!=='CLOSED' || episode.closed_at==null) throw ledgerError('REVIEW_FACTS_UNAVAILABLE','position episode is not closed');
    const rows=db.prepare(`
      SELECT o.id AS order_id,f.fee_e6,f.slippage_e6,COALESCE(f.fx_rate_e9,1000000000) AS fx_rate_e9
      FROM decision_episode_orders eo
      JOIN decision_order_bindings b ON b.id=eo.order_binding_id
      JOIN paper_orders o ON o.id=b.paper_order_id
      JOIN paper_fills f ON f.order_id=o.id
      WHERE eo.episode_id=? ORDER BY f.filled_at,o.id,f.sequence_no
    `).all(episode.id);
    if(!rows.length) throw ledgerError('REVIEW_FACTS_UNAVAILABLE','position episode has no immutable Paper fills');
    let fees=0n; let slippage=0n;
    for(const row of rows) {
      const fx=BigInt(integer(row.fx_rate_e9,'fill.fxRateE9',{min:1}));
      fees+=(BigInt(integer(row.fee_e6,'fill.feeE6',{min:0}))*fx+999999999n)/1000000000n;
      slippage+=(BigInt(integer(row.slippage_e6,'fill.slippageE6',{min:0}))*fx+999999999n)/1000000000n;
    }
    if(fees>BigInt(Number.MAX_SAFE_INTEGER) || slippage>BigInt(Number.MAX_SAFE_INTEGER)) {
      throw ledgerError('DATA_INTEGRITY_ERROR','review financial facts exceed safe integer storage');
    }
    const realizedPnlE6=integer(episode.realized_pnl_e6,'episode.realizedPnlE6');
    return {
      reviewId:review.id,planId:review.plan_id,episodeId:episode.id,
      accountEntityId:episode.account_entity_id,realizedPnlE6,
      feesE6:Number(fees),slippageE6:Number(slippage),
      holdingMs:episode.closed_at-episode.opened_at,
      outcome:realizedPnlE6>0?'WIN':(realizedPnlE6<0?'LOSS':'FLAT'),
      paperOrderIds:[...new Set(rows.map((row)=>row.order_id))]
    };
  }

  function finalizeReview(input = {}) {
    const reviewId=identifier(input.reviewId,'reviewId'); const attributes=Array.isArray(input.attributions)?input.attributions:[];
    const normalized={ reviewId,expectedVersion:integer(input.expectedVersion,'expectedVersion',{min:0}),outcome:enumValue(input.outcome,new Set(['WIN','LOSS','FLAT']),'outcome'),realizedPnlE6:amountE6(input.realizedPnl,'realizedPnl',false,true),feesE6:amountE6(input.fees,'fees'),slippageE6:amountE6(input.slippage,'slippage'),holdingMs:integer(input.holdingMs,'holdingMs',{min:0,nullable:true}),accountVersion:integer(input.accountVersion,'accountVersion',{min:0}),valuationVersion:integer(input.valuationVersion,'valuationVersion',{min:0,nullable:true}),actor:text(input.actor || 'local-user','actor',128),attributes };
    normalized.calculationSha256=sha256(input.calculation || normalized);
    return transaction(`finalize-review:${reviewId}`,input.idempotencyKey,{ ...normalized,attributes },'review',() => {
      const review=rowOrError('decision_close_reviews',reviewId,'REVIEW_NOT_FOUND');
      if(review.version!==normalized.expectedVersion) throw ledgerError('VERSION_CONFLICT','review version changed');
      if(!['PENDING','REOPENED'].includes(review.status)) throw ledgerError('INVALID_STATE_TRANSITION','review cannot be finalized');
      if(!review.current_revision_no) throw ledgerError('REVIEW_REVISION_REQUIRED','review requires a revision before closing');
      const revision=db.prepare('SELECT * FROM decision_review_revisions WHERE review_id=? AND revision_no=?').get(review.id,review.current_revision_no);
      db.prepare(`UPDATE decision_close_reviews SET status='CLOSED',outcome=?,account_version=?,valuation_version=?,realized_pnl_e6=?,fees_e6=?,slippage_e6=?,holding_ms=?,calculation_sha256=?,closed_at=?,version=version+1,updated_at=? WHERE id=? AND version=?`)
        .run(normalized.outcome,normalized.accountVersion,normalized.valuationVersion,normalized.realizedPnlE6,normalized.feesE6,normalized.slippageE6,normalized.holdingMs,normalized.calculationSha256,now(),now(),review.id,review.version);
      for(const item of attributes) {
        const dimension=text(item.dimension,'attribution.dimension',64); const effect=enumValue(item.effect,new Set(['POSITIVE','NEGATIVE','NEUTRAL','UNKNOWN']),'attribution.effect');
        const evidenceId=identifier(item.evidenceId,'attribution.evidenceId',false); if(evidenceId) rowOrError('decision_evidence',evidenceId,'EVIDENCE_NOT_FOUND');
        db.prepare(`INSERT INTO decision_attributions(id,review_id,review_revision_id,dimension,effect,contribution_e6,confidence_bps,detail,evidence_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)`)
          .run(createId('attr'),review.id,revision.id,dimension,effect,amountE6(item.contribution,'attribution.contribution',true,true),bps(item.confidenceBps ?? 0,'attribution.confidenceBps'),text(item.detail,'attribution.detail',2000,false),evidenceId,now());
      }
      const plan=rowOrError('decision_plans',review.plan_id,'PLAN_NOT_FOUND');
      if(plan.status==='REVIEW_PENDING') db.prepare(`UPDATE decision_plans SET status='CLOSED',version=version+1,updated_at=? WHERE id=? AND version=?`).run(now(),plan.id,plan.version);
      audit({ aggregateType:'review',aggregateId:review.id,aggregateVersion:review.version+1,eventType:'REVIEW_FINALIZED',fromStatus:review.status,toStatus:'CLOSED',actor:normalized.actor,payload:{ outcome:normalized.outcome,calculationSha256:normalized.calculationSha256 } });
      return { id:review.id,review:db.prepare('SELECT * FROM decision_close_reviews WHERE id=?').get(review.id),plan:planView(rowOrError('decision_plans',plan.id,'PLAN_NOT_FOUND')) };
    });
  }

  function createWorkflowRun(input = {}) {
    const actorId=text(input.actorId || 'desktop-user','actorId',128);
    const normalized={
      actorId,mode:mode(input.mode),planId:identifier(input.planId,'planId',false),
      currentStage:enumValue(input.currentStage || (input.planId?'PLAN':'EVIDENCE'),WORKFLOW_STAGES,'currentStage'),
      checkpoint:input.checkpoint || {},expiresAt:timestamp(input.expiresAt ?? now()+24*60*60*1000,'expiresAt')
    };
    if(normalized.expiresAt<=now()) throw ledgerError('INVALID_ARGUMENT','workflow expiresAt must be in the future');
    const checkpointRaw=recoveryJson(normalized.checkpoint,'checkpoint');
    return transaction(`create-workflow:${actorId}`,input.idempotencyKey,{ ...normalized,checkpointSha256:sha256(checkpointRaw),checkpoint:undefined },'workflow',() => {
      if(normalized.planId) {
        const plan=rowOrError('decision_plans',normalized.planId,'PLAN_NOT_FOUND');
        if(plan.mode!==normalized.mode || plan.deleted_at) throw ledgerError('BINDING_MISMATCH','workflow plan does not match mode');
        const existing=db.prepare(`SELECT * FROM decision_workflow_runs WHERE plan_id=? AND status='ACTIVE' AND deleted_at IS NULL`).get(plan.id);
          if(existing && existing.expires_at<=now()) {
            const at=now();
            db.prepare("UPDATE decision_workflow_runs SET status='EXPIRED',version=version+1,updated_at=? WHERE id=?").run(at,existing.id);
            audit({aggregateType:'workflow',aggregateId:existing.id,aggregateVersion:existing.version+1,eventType:'WORKFLOW_EXPIRED',fromStatus:'ACTIVE',toStatus:'EXPIRED',actor:actorId});
          } else if(existing) {
          if(existing.actor_id!==actorId) throw ledgerError('VERSION_CONFLICT','plan already has an active workflow');
          return { id:existing.id,workflow:workflowView(existing),attached:true };
        }
      }
      const id=createId('workflow'); const at=now();
      db.prepare(`INSERT INTO decision_workflow_runs(id,actor_id,mode,plan_id,status,current_stage,checkpoint_json,checkpoint_sha256,expires_at,created_at,updated_at) VALUES(?,?,?,?,'ACTIVE',?,?,?,?,?,?)`)
        .run(id,actorId,normalized.mode,normalized.planId,normalized.currentStage,checkpointRaw,sha256(checkpointRaw),normalized.expiresAt,at,at);
      audit({ aggregateType:'workflow',aggregateId:id,aggregateVersion:0,eventType:'WORKFLOW_STARTED',toStatus:'ACTIVE',actor:actorId,payload:{ planId:normalized.planId,currentStage:normalized.currentStage } });
      return { id,workflow:workflowView(rowOrError('decision_workflow_runs',id,'WORKFLOW_NOT_FOUND')),attached:false };
    });
  }

  function getWorkflowRun(workflowId, actorId = null) {
    const row=rowOrError('decision_workflow_runs',identifier(workflowId,'workflowId'),'WORKFLOW_NOT_FOUND');
    if(row.deleted_at) throw ledgerError('WORKFLOW_NOT_FOUND','workflow was not found');
    if(actorId && row.actor_id!==text(actorId,'actorId',128)) throw ledgerError('WORKFLOW_FORBIDDEN','workflow belongs to another actor');
    return workflowView(row);
  }

  function findWorkflowRun(input = {}) {
    const actorId=text(input.actorId || 'desktop-user','actorId',128);
    let row=null;
    if(input.workflowId) row=db.prepare(`SELECT * FROM decision_workflow_runs WHERE id=? AND actor_id=? AND deleted_at IS NULL`).get(identifier(input.workflowId,'workflowId'),actorId);
    else if(input.planId) row=db.prepare(`SELECT * FROM decision_workflow_runs WHERE plan_id=? AND actor_id=? AND status='ACTIVE' AND deleted_at IS NULL`).get(identifier(input.planId,'planId'),actorId);
    else row=db.prepare(`SELECT * FROM decision_workflow_runs WHERE actor_id=? AND mode=? AND status='ACTIVE' AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 1`).get(actorId,mode(input.mode));
    return workflowView(row);
  }

  function checkpointWorkflowRun(input = {}) {
    const workflowId=identifier(input.workflowId,'workflowId'); const actorId=text(input.actorId,'actorId',128);
    const expectedVersion=integer(input.expectedVersion,'expectedVersion',{min:0});
    const currentStage=enumValue(input.currentStage,WORKFLOW_STAGES,'currentStage');
    const checkpointRaw=recoveryJson(input.checkpoint || {},'checkpoint');
    return transaction(`checkpoint-workflow:${workflowId}`,input.idempotencyKey,{ workflowId,actorId,expectedVersion,currentStage,checkpointSha256:sha256(checkpointRaw) },'workflow',() => {
      const workflow=rowOrError('decision_workflow_runs',workflowId,'WORKFLOW_NOT_FOUND');
      if(workflow.actor_id!==actorId) throw ledgerError('WORKFLOW_FORBIDDEN','workflow belongs to another actor');
      if(workflow.status!=='ACTIVE') throw ledgerError('INVALID_STATE_TRANSITION','workflow is not active');
      const changed=db.prepare(`UPDATE decision_workflow_runs SET current_stage=?,checkpoint_json=?,checkpoint_sha256=?,version=version+1,updated_at=? WHERE id=? AND version=? AND status='ACTIVE'`)
        .run(currentStage,checkpointRaw,sha256(checkpointRaw),now(),workflow.id,expectedVersion);
      if(changed.changes!==1) throw ledgerError('VERSION_CONFLICT','workflow version changed');
      audit({ aggregateType:'workflow',aggregateId:workflow.id,aggregateVersion:workflow.version+1,eventType:'WORKFLOW_CHECKPOINTED',fromStatus:workflow.current_stage,toStatus:currentStage,actor:actorId });
      return { id:workflow.id,workflow:workflowView(rowOrError('decision_workflow_runs',workflow.id,'WORKFLOW_NOT_FOUND')) };
    });
  }

  function beginWorkflowCommand(input = {}) {
    const workflowId=identifier(input.workflowId,'workflowId'); const actorId=text(input.actorId,'actorId',128);
    const commandType=enumValue(input.commandType,WORKFLOW_COMMANDS,'commandType');
    const key=idempotencyKey(input.idempotencyKey); const safeRequest=input.request || {};
    assertSafeRecoveryValue(safeRequest,'command.request');
    const requestSha256=sha256({ commandType,targetId:input.targetId || null,payload:safeRequest });
    const recoveryPolicy=RECONCILE_ONLY_COMMANDS.has(commandType)?'RECONCILE_ONLY':'REPLAY_SAFE';
    return db.transaction(() => {
      const workflow=rowOrError('decision_workflow_runs',workflowId,'WORKFLOW_NOT_FOUND');
      if(workflow.actor_id!==actorId) throw ledgerError('WORKFLOW_FORBIDDEN','workflow belongs to another actor');
      if(workflow.status!=='ACTIVE' || workflow.expires_at<=now()) throw ledgerError('WORKFLOW_EXPIRED','workflow is not active');
      const existing=db.prepare('SELECT * FROM decision_workflow_commands WHERE actor_id=? AND idempotency_key=?').get(actorId,key);
      if(existing) {
        if(existing.workflow_id!==workflowId || existing.command_type!==commandType || existing.request_sha256!==requestSha256) {
          throw ledgerError('IDEMPOTENCY_CONFLICT','idempotency key was used with different command input');
        }
        if(['FAILED','EXPIRED'].includes(existing.status) && existing.recovery_policy==='REPLAY_SAFE') {
          db.prepare(`UPDATE decision_workflow_commands SET status='STARTED',error_code=NULL,error_message=NULL,recovery_json=NULL,recovery_after_at=NULL,attempt_count=attempt_count+1,version=version+1,updated_at=?,completed_at=NULL,expires_at=? WHERE id=? AND version=?`)
            .run(now(),timestamp(input.expiresAt ?? now()+5*60*1000,'expiresAt'),existing.id,existing.version);
          return { id:existing.id,command:workflowCommandView(rowOrError('decision_workflow_commands',existing.id,'WORKFLOW_COMMAND_NOT_FOUND')),idempotencyReplayed:false,resumed:true };
        }
        return { id:existing.id,command:workflowCommandView(existing),idempotencyReplayed:true,resumed:false };
      }
      const planId=identifier(input.planId,'planId',false); const executionId=identifier(input.executionId,'executionId',false);
      const evidenceId=identifier(input.evidenceId,'evidenceId',false);
      if(commandType==='CONFIRM_EXECUTION' && executionId) {
        const prior=db.prepare(`SELECT * FROM decision_workflow_commands WHERE execution_id=? AND command_type='CONFIRM_EXECUTION' AND status IN ('STARTED','OUTCOME_UNKNOWN','SUCCEEDED')`).get(executionId);
        if(prior) throw ledgerError('IDEMPOTENCY_CONFLICT','execution already has a confirmation command');
      }
      const id=identifier(input.commandId || createId('command'),'commandId'); const at=now();
      db.prepare(`INSERT INTO decision_workflow_commands(id,workflow_id,actor_id,command_type,idempotency_key,request_sha256,recovery_policy,status,plan_id,execution_id,evidence_id,attempt_count,created_at,updated_at,expires_at) VALUES(?,?,?,?,?,?,?,'STARTED',?,?,?,1,?,?,?)`)
        .run(id,workflowId,actorId,commandType,key,requestSha256,recoveryPolicy,planId,executionId,evidenceId,at,at,timestamp(input.expiresAt ?? at+5*60*1000,'expiresAt'));
      return { id,command:workflowCommandView(rowOrError('decision_workflow_commands',id,'WORKFLOW_COMMAND_NOT_FOUND')),idempotencyReplayed:false,resumed:false };
    }).immediate();
  }

  function resolveWorkflowCommand(input = {}) {
    const commandId=identifier(input.commandId,'commandId'); const actorId=text(input.actorId,'actorId',128);
    const status=enumValue(input.status,new Set(['SUCCEEDED','FAILED','OUTCOME_UNKNOWN','EXPIRED']),'status');
    const recoveryRaw=recoveryJson(input.recovery || {},'command.recovery');
    return db.transaction(() => {
      const command=rowOrError('decision_workflow_commands',commandId,'WORKFLOW_COMMAND_NOT_FOUND');
      if(command.actor_id!==actorId) throw ledgerError('WORKFLOW_FORBIDDEN','command belongs to another actor');
      if(command.status===status) return { id:command.id,command:workflowCommandView(command),idempotencyReplayed:true };
      if(command.status!=='STARTED' && !(command.status==='OUTCOME_UNKNOWN' && status==='SUCCEEDED')) {
        throw ledgerError('INVALID_STATE_TRANSITION','workflow command is not resolvable');
      }
      const changed=db.prepare(`UPDATE decision_workflow_commands SET status=?,plan_id=COALESCE(?,plan_id),execution_id=COALESCE(?,execution_id),evidence_id=COALESCE(?,evidence_id),recovery_json=?,result_sha256=?,error_code=?,error_message=?,recovery_after_at=?,version=version+1,updated_at=?,completed_at=? WHERE id=? AND version=?`)
        .run(status,identifier(input.planId,'planId',false),identifier(input.executionId,'executionId',false),identifier(input.evidenceId,'evidenceId',false),recoveryRaw,sha256(recoveryRaw),text(input.errorCode,'errorCode',64,false),text(input.errorMessage,'errorMessage',500,false),timestamp(input.recoveryAfterAt,'recoveryAfterAt',true),now(),now(),command.id,command.version);
      if(changed.changes!==1) throw ledgerError('VERSION_CONFLICT','workflow command version changed');
      return { id:command.id,command:workflowCommandView(rowOrError('decision_workflow_commands',command.id,'WORKFLOW_COMMAND_NOT_FOUND')),idempotencyReplayed:false };
    }).immediate();
  }

  function getWorkflowCommand(commandId, actorId = null) {
    const row=rowOrError('decision_workflow_commands',identifier(commandId,'commandId'),'WORKFLOW_COMMAND_NOT_FOUND');
    if(actorId && row.actor_id!==text(actorId,'actorId',128)) throw ledgerError('WORKFLOW_FORBIDDEN','command belongs to another actor');
    return workflowCommandView(row);
  }

  function attachWorkflowPlan(input = {}) {
    const workflowId=identifier(input.workflowId,'workflowId'); const planId=identifier(input.planId,'planId');
    const actorId=text(input.actorId,'actorId',128); const workflow=rowOrError('decision_workflow_runs',workflowId,'WORKFLOW_NOT_FOUND');
    if(workflow.actor_id!==actorId) throw ledgerError('WORKFLOW_FORBIDDEN','workflow belongs to another actor');
    const plan=rowOrError('decision_plans',planId,'PLAN_NOT_FOUND');
    const changed=db.prepare(`UPDATE decision_workflow_runs SET plan_id=?,current_stage='PLAN',version=version+1,updated_at=? WHERE id=? AND version=? AND status='ACTIVE'`)
      .run(plan.id,now(),workflow.id,workflow.version);
    if(changed.changes!==1) throw ledgerError('VERSION_CONFLICT','workflow version changed');
    return workflowView(rowOrError('decision_workflow_runs',workflow.id,'WORKFLOW_NOT_FOUND'));
  }

  function promoteVerifiedEvidence(input = {}) {
    const verified=assertObject(input.verified,'verified');
    const normalized={
      mode:mode(input.mode),evidenceType:text(input.evidenceType,'evidenceType',64),title:text(input.title,'title',500),
      summary:text(input.summary,'summary',4000,false),coverageBps:bps(input.coverageBps ?? 10000,'coverageBps'),
      validUntil:timestamp(input.validUntil,'validUntil',true),actor:text(input.actor,'actor',128),
      bridgeJobId:identifier(verified.jobId,'verified.jobId'),artifactKey:identifier(input.artifactKey || 'result','artifactKey'),
      bridgeAction:text(verified.action,'verified.action',64),bridgeJobVersion:integer(verified.version,'verified.version',{min:0}),
      bridgeRequestSha256:String(verified.requestSha256 || '').toLowerCase(),bridgeResultSha256:String(verified.resultSha256 || '').toLowerCase(),
      artifactSha256:String(verified.artifactSha256 || '').toLowerCase(),artifactBytes:integer(verified.artifactBytes,'verified.artifactBytes',{min:0,max:2*1024*1024}),
      bridgeFinishedAt:timestamp(verified.finishedAt,'verified.finishedAt'),payloadRef:text(verified.payloadRef,'verified.payloadRef',1000,false),
      payloadJson:verified.payload === undefined || verified.payloadRef ? null : json(verified.payload,'verified.payload')
    };
    for(const field of ['bridgeRequestSha256','bridgeResultSha256','artifactSha256']) if(!/^[a-f0-9]{64}$/.test(normalized[field])) throw ledgerError('INVALID_ARGUMENT',`${field} is invalid`);
    const request={ ...normalized,payloadJson:normalized.payloadJson?sha256(normalized.payloadJson):null };
    return transaction('promote-bridge-evidence',input.idempotencyKey,request,'evidence',() => {
      const prior=db.prepare('SELECT * FROM decision_evidence_promotions WHERE bridge_job_id=? AND artifact_key=?').get(normalized.bridgeJobId,normalized.artifactKey);
      if(prior) {
        if(prior.artifact_sha256!==normalized.artifactSha256) throw ledgerError('DATA_INTEGRITY_ERROR','Bridge artifact identity changed after promotion');
        return { id:prior.evidence_id,evidence:rowOrError('decision_evidence',prior.evidence_id,'EVIDENCE_NOT_FOUND'),promotion:prior };
      }
      const evidenceId=createId('ev'); const promotionId=createId('promotion'); const at=now();
      const sourceRef=`bridge:${normalized.bridgeJobId}:${normalized.artifactKey}`;
      db.prepare(`INSERT INTO decision_evidence(id,mode,evidence_type,source_kind,source_ref,bridge_job_id,title,summary,content_sha256,payload_json,payload_ref,quality_status,coverage_bps,captured_at,valid_until,created_at) VALUES(?,?,?,'BRIDGE',?,?,?,?,?,?,?,'VERIFIED',?,?,?,?)`)
        .run(evidenceId,normalized.mode,normalized.evidenceType,sourceRef,normalized.bridgeJobId,normalized.title,normalized.summary,normalized.artifactSha256,normalized.payloadJson,normalized.payloadRef,normalized.coverageBps,normalized.bridgeFinishedAt,normalized.validUntil,at);
      db.prepare(`INSERT INTO decision_evidence_promotions(id,evidence_id,bridge_job_id,artifact_key,bridge_action,bridge_job_version,bridge_request_sha256,bridge_result_sha256,artifact_sha256,artifact_bytes,bridge_finished_at,verified_at,promoted_at,actor) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(promotionId,evidenceId,normalized.bridgeJobId,normalized.artifactKey,normalized.bridgeAction,normalized.bridgeJobVersion,normalized.bridgeRequestSha256,normalized.bridgeResultSha256,normalized.artifactSha256,normalized.artifactBytes,normalized.bridgeFinishedAt,at,at,normalized.actor);
      audit({ aggregateType:'evidence',aggregateId:evidenceId,aggregateVersion:0,eventType:'BRIDGE_EVIDENCE_PROMOTED',toStatus:'VERIFIED',actor:normalized.actor,payload:{ bridgeJobId:normalized.bridgeJobId,artifactKey:normalized.artifactKey,artifactSha256:normalized.artifactSha256 } });
      return { id:evidenceId,evidence:rowOrError('decision_evidence',evidenceId,'EVIDENCE_NOT_FOUND'),promotion:rowOrError('decision_evidence_promotions',promotionId,'PROMOTION_NOT_FOUND') };
    });
  }

  function releaseStaleExecution(input = {}) {
    const executionId=identifier(input.executionId,'executionId'); const actor=text(input.actor || 'system-recovery','actor',128);
    const expectedVersion=integer(input.expectedVersion,'expectedVersion',{min:0});
    return transaction(`release-execution:${executionId}`,input.idempotencyKey,{ executionId,expectedVersion },'execution',() => {
      const execution=rowOrError('decision_execution_links',executionId,'EXECUTION_NOT_FOUND');
      if(execution.version!==expectedVersion) throw ledgerError('VERSION_CONFLICT','execution version changed');
      if(execution.status==='BOUND' || db.prepare('SELECT 1 FROM decision_order_bindings WHERE execution_id=?').get(execution.id)) throw ledgerError('INVALID_STATE_TRANSITION','bound execution cannot be released');
      if(!['INTENT_CREATED','PREVIEWED','PREVIEW_FAILED','EXPIRED'].includes(execution.status)) throw ledgerError('INVALID_STATE_TRANSITION','execution is not safely releasable');
      const at=now();
      db.prepare(`UPDATE paper_confirmations SET status='EXPIRED' WHERE status='PREVIEWED' AND token_hash IN (SELECT token_sha256 FROM decision_confirmation_bindings WHERE execution_id=?)`).run(execution.id);
      db.prepare(`UPDATE decision_reservations SET status='RELEASED',released_at=?,version=version+1,updated_at=? WHERE id=? AND status='ACTIVE'`).run(at,at,execution.reservation_id);
      db.prepare(`UPDATE decision_execution_links SET status='EXPIRED',error_code='CAPABILITY_LOST',error_message='preview capability was released',version=version+1,updated_at=? WHERE id=? AND version=?`).run(at,execution.id,execution.version);
      const plan=rowOrError('decision_plans',execution.plan_id,'PLAN_NOT_FOUND');
      if(['READY','PREVIEWED'].includes(plan.status)) db.prepare(`UPDATE decision_plans SET status='RISK_PENDING',version=version+1,updated_at=? WHERE id=? AND version=?`).run(at,plan.id,plan.version);
      audit({ aggregateType:'execution',aggregateId:execution.id,aggregateVersion:execution.version+1,eventType:'EXECUTION_RELEASED',fromStatus:execution.status,toStatus:'EXPIRED',actor,reason:'release and re-preflight requested' });
      return { id:execution.id,execution:executionView(rowOrError('decision_execution_links',execution.id,'EXECUTION_NOT_FOUND')) };
    });
  }

  // Time: O(limit log n), Space: O(limit). The caller must keep limit bounded.
  function recoverDecisionOrphans(input = {}) {
    const limit=integer(input.limit ?? 100,'limit',{min:1,max:1000}); const actor=text(input.actor || 'system-recovery','actor',128);
    return db.transaction(() => {
      const at=now(); let recovered=0; const items=[];
      const intentCutoff=at-integer(input.intentTimeoutMs ?? 30000,'intentTimeoutMs',{min:1000,max:10*60*1000});
      // An interrupted confirmation becomes unknown once. Subsequent sweeps
      // must not turn it or a manual reconciliation into an expired preview.
      const executions=db.prepare(`SELECT e.* FROM decision_execution_links e
        JOIN decision_reservations r ON r.id=e.reservation_id
        WHERE e.status IN ('INTENT_CREATED','PREVIEWED','PREVIEW_FAILED','CONFIRMING')
          AND ((r.status='ACTIVE' AND r.expires_at<=?) OR (e.status='PREVIEWED' AND e.preview_expires_at<=?)
            OR (e.status='INTENT_CREATED' AND e.updated_at<=?) OR e.status='CONFIRMING')
        ORDER BY e.updated_at,e.id LIMIT ?`).all(at,at,intentCutoff,limit);
      for(const execution of executions) {
        if(db.prepare('SELECT 1 FROM decision_order_bindings WHERE execution_id=?').get(execution.id)) continue;
        const nextStatus=execution.status==='CONFIRMING'?'OUTCOME_UNKNOWN':'EXPIRED';
        const errorCode=nextStatus==='OUTCOME_UNKNOWN'?'PAPER_OUTCOME_UNKNOWN':'CAPABILITY_EXPIRED';
        if(nextStatus==='EXPIRED') {
          db.prepare(`UPDATE paper_confirmations SET status='EXPIRED' WHERE status='PREVIEWED' AND token_hash IN (SELECT token_sha256 FROM decision_confirmation_bindings WHERE execution_id=?)`).run(execution.id);
          db.prepare(`UPDATE decision_reservations SET status='EXPIRED',version=version+1,updated_at=? WHERE id=? AND status='ACTIVE'`).run(at,execution.reservation_id);
          const plan=rowOrError('decision_plans',execution.plan_id,'PLAN_NOT_FOUND');
          if(['READY','PREVIEWED'].includes(plan.status)) db.prepare(`UPDATE decision_plans SET status='RISK_PENDING',version=version+1,updated_at=? WHERE id=? AND version=?`).run(at,plan.id,plan.version);
        }
        const changed=db.prepare(`UPDATE decision_execution_links SET status=?,error_code=?,error_message=?,version=version+1,updated_at=? WHERE id=? AND version=?`).run(nextStatus,errorCode,nextStatus==='OUTCOME_UNKNOWN'?'confirmation outcome requires reconciliation':'preview capability expired',at,execution.id,execution.version);
        if(changed.changes) {
          audit({ aggregateType:'execution',aggregateId:execution.id,aggregateVersion:execution.version+1,eventType:nextStatus==='OUTCOME_UNKNOWN'?'EXECUTION_RECONCILIATION_REQUIRED':'EXECUTION_EXPIRED',fromStatus:execution.status,toStatus:nextStatus,actor });
          recovered+=1; items.push({ type:'EXECUTION',id:execution.id,status:nextStatus });
        }
      }
      const remaining=Math.max(0,limit-recovered);
      if(remaining) {
        const staleCommands=db.prepare(`SELECT * FROM decision_workflow_commands WHERE status='STARTED' AND expires_at<=? ORDER BY updated_at,id LIMIT ?`).all(at,remaining);
        for(const command of staleCommands) {
          const status=command.recovery_policy==='RECONCILE_ONLY'?'OUTCOME_UNKNOWN':'FAILED';
          const code=status==='OUTCOME_UNKNOWN'?'COMMAND_OUTCOME_UNKNOWN':'COMMAND_INTERRUPTED';
          db.prepare(`UPDATE decision_workflow_commands SET status=?,error_code=?,error_message=?,recovery_json=?,recovery_after_at=?,version=version+1,updated_at=?,completed_at=? WHERE id=? AND version=?`).run(status,code,status==='OUTCOME_UNKNOWN'?'reconcile facts before continuing':'retry with the same idempotency key',recoveryJson({ remediation:status==='OUTCOME_UNKNOWN'?'RECONCILE_EXECUTION':'RETRY_SAME_IDEMPOTENCY_KEY' },'command.recovery'),at,at,at,command.id,command.version);
          recovered+=1; items.push({ type:'COMMAND',id:command.id,status });
        }
      }
      db.prepare(`UPDATE decision_workflow_runs SET status='EXPIRED',version=version+1,updated_at=? WHERE status='ACTIVE' AND expires_at<=?`).run(at,at);
      db.prepare(`UPDATE decision_plans SET status='EXPIRED',version=version+1,updated_at=?
        WHERE deleted_at IS NULL AND valid_until IS NOT NULL AND valid_until<=?
          AND status IN ('DRAFT','RISK_PENDING','READY','PREVIEWED')
          AND NOT EXISTS (SELECT 1 FROM decision_position_episodes ep WHERE ep.plan_id=decision_plans.id AND ep.status IN ('OPEN','CLOSING'))
          AND NOT EXISTS (SELECT 1 FROM decision_execution_links e WHERE e.plan_id=decision_plans.id
            AND e.status IN ('OUTCOME_UNKNOWN','RECONCILIATION_REQUIRED','CONFIRMING'))`).run(at,at);
      return { recovered,items };
    }).immediate();
  }

  function listRecoveryItems(input = {}) {
    const limit=integer(input.limit ?? 50,'limit',{min:1,max:200});
    const executions=db.prepare(`SELECT * FROM decision_execution_links WHERE status IN ('INTENT_CREATED','PREVIEWED','OUTCOME_UNKNOWN','RECONCILIATION_REQUIRED','PREVIEW_FAILED','EXPIRED') ORDER BY updated_at DESC,id DESC LIMIT ?`).all(limit).map(executionView);
    const commands=db.prepare(`SELECT * FROM decision_workflow_commands WHERE status IN ('STARTED','OUTCOME_UNKNOWN','FAILED') ORDER BY updated_at DESC,id DESC LIMIT ?`).all(limit).map(workflowCommandView);
    return { executions,commands };
  }

  // Time: O(r + e + x), Space: O(r + e + x), bounded by one plan's local history.
  function getPlan(planId) {
    const plan=rowOrError('decision_plans',identifier(planId,'planId'),'PLAN_NOT_FOUND');
    return {
      ...planView(plan),
      revisions:db.prepare('SELECT * FROM decision_plan_revisions WHERE plan_id=? ORDER BY revision_no').all(plan.id).map(revision=>({...revision,evidenceIds:db.prepare('SELECT evidence_id FROM decision_plan_evidence WHERE plan_revision_id=?').all(revision.id).map(row=>row.evidence_id)})),
      riskPreflights:db.prepare('SELECT * FROM decision_risk_preflights WHERE plan_id=? ORDER BY created_at DESC').all(plan.id).map(row=>({...row,result:parseJson(row.result_json,{})})),
      executions:db.prepare('SELECT * FROM decision_execution_links WHERE plan_id=? ORDER BY created_at DESC').all(plan.id).map(executionView),
      episodes:db.prepare('SELECT * FROM decision_position_episodes WHERE plan_id=? ORDER BY opened_at DESC').all(plan.id),
      reviews:db.prepare('SELECT * FROM decision_close_reviews WHERE plan_id=? ORDER BY review_no').all(plan.id)
    };
  }

  // Time: O(log n + limit), Space: O(limit), backed by mode/status index.
  function listPlans(options = {}) {
    const clauses=['deleted_at IS NULL']; const values=[];
    if(options.mode){clauses.push('mode=?');values.push(mode(options.mode));}
    if(options.status){clauses.push('status=?');values.push(enumValue(options.status,PLAN_STATES,'status'));}
    if(options.before){clauses.push('updated_at<?');values.push(timestamp(options.before,'before'));}
    const limit=integer(options.limit ?? 50,'limit',{min:1,max:200}); values.push(limit);
    return db.prepare(`SELECT * FROM decision_plans WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC,id DESC LIMIT ?`).all(...values).map(planView);
  }

  // Time: O(log n + k), Space: O(d), where k is closed reviews in the window and d is attribution dimensions.
  function getWeeklyAnalytics(options = {}) {
    const endAt=timestamp(options.endAt ?? now(),'endAt'); const startAt=timestamp(options.startAt ?? endAt-7*24*60*60*1000,'startAt');
    if(startAt>=endAt) throw ledgerError('INVALID_ARGUMENT','startAt must be earlier than endAt');
    const modeFilter=options.mode?mode(options.mode):null;
    const params=modeFilter?[startAt,endAt,modeFilter]:[startAt,endAt];
    const condition=modeFilter?' AND p.mode=?':'';
    const totals=db.prepare(`SELECT COUNT(*) AS closed_count,COALESCE(SUM(CASE WHEN r.outcome='WIN' THEN 1 ELSE 0 END),0) AS wins,COALESCE(SUM(r.realized_pnl_e6),0) AS realized_pnl_e6,COALESCE(SUM(r.fees_e6),0) AS fees_e6,COALESCE(SUM(r.slippage_e6),0) AS slippage_e6 FROM decision_close_reviews r JOIN decision_plans p ON p.id=r.plan_id WHERE r.status='CLOSED' AND r.closed_at>=? AND r.closed_at<?${condition}`).get(...params);
    const dimensions=db.prepare(`SELECT a.dimension,a.effect,COUNT(*) AS count,COALESCE(SUM(a.contribution_e6),0) AS contribution_e6,AVG(a.confidence_bps) AS avg_confidence_bps FROM decision_attributions a JOIN decision_close_reviews r ON r.id=a.review_id JOIN decision_plans p ON p.id=r.plan_id WHERE r.status='CLOSED' AND r.closed_at>=? AND r.closed_at<?${condition} GROUP BY a.dimension,a.effect ORDER BY count DESC,a.dimension`).all(...params);
    return { startAt,endAt,mode:modeFilter,closedCount:totals.closed_count,wins:totals.wins,winRateBps:totals.closed_count?Math.round(totals.wins/totals.closed_count*10000):0,realizedPnlE6:totals.realized_pnl_e6,feesE6:totals.fees_e6,slippageE6:totals.slippage_e6,dimensions };
  }

  const management=createDecisionManagement({ db,now,transaction,audit,getPlan,planView });
  return { ...management,now,registerEvidence,createStrategy,createStrategyVersion,transitionStrategy,createRiskPolicyVersion,getRiskPolicyVersion,getLatestRiskPolicy,createPlan,addPlanRevision,transitionPlan,createRiskPreflight,getRiskPreflight,reservePreflight,createExecutionIntent,recordPaperPreview,getExecution,reconcile,bindOrder,bindOrderInCurrentTransaction,createOrUpdateEpisode,createOrUpdateEpisodeInCurrentTransaction,createCloseReview,addReviewRevision,getCloseReview,deriveCloseReviewFacts,finalizeReview,getPlan,listPlans,getWeeklyAnalytics,createWorkflowRun,getWorkflowRun,findWorkflowRun,checkpointWorkflowRun,beginWorkflowCommand,resolveWorkflowCommand,getWorkflowCommand,attachWorkflowPlan,promoteVerifiedEvidence,releaseStaleExecution,recoverDecisionOrphans,listRecoveryItems };
}

function createPaperParticipant() {
  function requirePaperTransaction(db) {
    if(!db || typeof db.prepare!=='function') throw ledgerError('DECISION_BINDING_UNAVAILABLE','paper transaction database is unavailable');
    if(!db.inTransaction) throw ledgerError('TRANSACTION_REQUIRED','Paper decision hooks require the active BEGIN IMMEDIATE transaction');
  }

  function paperValue(order, camel, snake) {
    return order?.[camel] ?? order?.[snake];
  }

  function paperAudit(db,input,at) {
    db.prepare(`INSERT INTO decision_audit_events(aggregate_type,aggregate_id,aggregate_version,event_type,from_status,to_status,actor,reason,payload_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)`)
      .run(input.aggregateType,input.aggregateId,input.aggregateVersion,input.eventType,input.fromStatus || null,input.toStatus || null,input.actor || 'paper-trading',input.reason || null,input.payload===undefined?null:json(input.payload,'audit.payload'),at);
  }

  function validateContext(context) {
    assertObject(context,'decision context');
    const normalized={
      executionId:identifier(context.executionId,'executionId'),
      planId:identifier(context.planId,'planId'),
      planRevisionId:identifier(context.planRevisionId,'planRevisionId'),
      strategyVersionId:identifier(context.strategyVersionId,'strategyVersionId',false),
      riskPreflightId:identifier(context.riskPreflightId,'riskPreflightId'),
      actionRole:enumValue(context.actionRole,new Set(['ENTRY','ADD','REDUCE','EXIT']),'actionRole'),
      intentSha256:String(context.intentSha256 || '').trim().toLowerCase()
    };
    if(!/^[a-f0-9]{64}$/.test(normalized.intentSha256)) throw ledgerError('BINDING_MISMATCH','decision intent hash is invalid');
    return normalized;
  }

  // Re-read both versions on Paper's writer connection. A persisted mark
  // advances valuation_version even when cash and account version do not move.
  function assertCurrentPaperPreflight(db,preflight) {
    assertPlanReconciled(db,preflight.plan_id);
    const account=db.prepare(`SELECT a.version,a.valuation_version FROM paper_accounts a
      JOIN paper_account_aliases x ON x.account_id=a.id
      WHERE x.alias=? AND a.id=? AND a.archived_at IS NULL`).get(preflight.account_alias,preflight.account_entity_id);
    if(!account || account.version!==preflight.account_version || account.valuation_version!==preflight.valuation_version) {
      throw ledgerError('RISK_PREFLIGHT_STALE','模拟账户或估值已更新，请重新预检');
    }
  }

  function loadGraph(db,context,order,at,{ requireReservationActive=true }={}) {
    const execution=db.prepare('SELECT * FROM decision_execution_links WHERE id=?').get(context.executionId);
    const plan=db.prepare('SELECT * FROM decision_plans WHERE id=?').get(context.planId);
    const revision=db.prepare('SELECT * FROM decision_plan_revisions WHERE id=?').get(context.planRevisionId);
    const preflight=db.prepare('SELECT * FROM decision_risk_preflights WHERE id=?').get(context.riskPreflightId);
    if(!execution || !plan || !revision || !preflight) throw ledgerError('BINDING_MISMATCH','decision execution graph is incomplete');
    assertCurrentRiskPolicy(db,preflight);
    assertExecutionEvidenceActive(db,preflight,at);
    const reservation=db.prepare('SELECT * FROM decision_reservations WHERE id=?').get(execution.reservation_id);
    if(!reservation) throw ledgerError('BINDING_MISMATCH','decision reservation is missing');
    if(execution.plan_id!==plan.id || execution.plan_revision_id!==revision.id || execution.risk_preflight_id!==preflight.id
      || revision.plan_id!==plan.id || preflight.plan_id!==plan.id || preflight.plan_revision_id!==revision.id
      || reservation.plan_id!==plan.id || reservation.plan_revision_id!==revision.id || reservation.risk_preflight_id!==preflight.id) {
      throw ledgerError('BINDING_MISMATCH','decision graph identifiers do not agree');
    }
    if(plan.current_revision_no!==revision.revision_no) throw ledgerError('PLAN_REVISION_STALE','plan revision changed');
    if(plan.deleted_at || ['CANCELLED','EXPIRED','CLOSED'].includes(plan.status)) throw ledgerError('PLAN_NOT_EXECUTABLE','plan is no longer executable');
    if(plan.valid_until!=null && plan.valid_until<=at) throw ledgerError('PLAN_EXPIRED','plan has expired');
    if(!['PASS','WARN'].includes(preflight.status) || preflight.expires_at<=at) throw ledgerError('RISK_PREFLIGHT_STALE','risk preflight is not ALLOW or has expired');
    if(preflight.action_role!==context.actionRole || preflight.order_intent_sha256!==context.intentSha256) {
      throw ledgerError('BINDING_MISMATCH','risk preflight does not authorize this action role and order intent');
    }
    if(requireReservationActive && (reservation.status!=='ACTIVE' || reservation.expires_at<=at)) throw ledgerError('RISK_PREFLIGHT_STALE','reservation is not active');
    // afterConfirm verifies the committed transition (version + 1) instead.
    if(requireReservationActive) assertCurrentPaperPreflight(db,preflight);
    if(preflight.account_entity_id!==execution.account_entity_id || preflight.account_version!==execution.expected_account_version
      || reservation.account_entity_id!==execution.account_entity_id || reservation.account_version!==execution.expected_account_version) {
      throw ledgerError('VERSION_CONFLICT','decision account binding changed');
    }
    const orderAccountId=String(paperValue(order,'accountId','account_id') || '');
    const orderClientId=String(paperValue(order,'clientOrderId','client_order_id') || '');
    const orderIntent=String(paperValue(order,'decisionIntentSha256','decision_intent_sha256') || '');
    const orderSide=String(paperValue(order,'side','side') || '').toUpperCase();
    const orderMarket=String(paperValue(order,'market','market') || '').toUpperCase();
    const orderSymbol=String(paperValue(order,'symbol','symbol') || '').toUpperCase();
    const orderAccountVersion=Number(paperValue(order,'accountVersion','account_version'));
    if(execution.account_entity_id!==orderAccountId || execution.client_order_id!==orderClientId
      || execution.side!==orderSide || plan.market!==orderMarket || plan.symbol!==orderSymbol
      || execution.expected_account_version!==orderAccountVersion
      || execution.paper_request_sha256!==context.intentSha256 || orderIntent!==context.intentSha256) {
      throw ledgerError('BINDING_MISMATCH','Paper order does not match the frozen decision intent');
    }
    if(plan.strategy_version_id!==context.strategyVersionId) throw ledgerError('BINDING_MISMATCH','strategy version does not match the plan');
    if(context.strategyVersionId) {
      const strategy=db.prepare(`SELECT s.* FROM decision_strategies s JOIN decision_strategy_versions v ON v.strategy_id=s.id WHERE v.id=?`).get(context.strategyVersionId);
      if(!strategy || strategy.current_version_id!==context.strategyVersionId || !['PAPER_OBSERVING','APPROVED'].includes(strategy.current_state) || strategy.status!=='ACTIVE') {
        throw ledgerError('STRATEGY_NOT_EXECUTABLE','strategy version is not in an executable state');
      }
    }
    return { execution,plan,revision,preflight,reservation };
  }

  function finishWorkflowCommand(db,commandId,status,recovery,at) {
    if(!commandId) return null;
    const command=db.prepare('SELECT * FROM decision_workflow_commands WHERE id=?').get(commandId);
    if(!command) throw ledgerError('WORKFLOW_COMMAND_NOT_FOUND','workflow command is missing');
    if(command.status===status) return command;
    if(command.status!=='STARTED') throw ledgerError('INVALID_STATE_TRANSITION','workflow command is not active');
    const recoveryRaw=recoveryJson(recovery || {},'command.recovery');
    const changed=db.prepare(`UPDATE decision_workflow_commands SET status=?,recovery_json=?,result_sha256=?,version=version+1,updated_at=?,completed_at=? WHERE id=? AND version=? AND status='STARTED'`)
      .run(status,recoveryRaw,sha256(recoveryRaw),at,at,command.id,command.version);
    if(changed.changes!==1) throw ledgerError('VERSION_CONFLICT','workflow command changed during Paper transaction');
    return db.prepare('SELECT * FROM decision_workflow_commands WHERE id=?').get(command.id);
  }

  // Time: O(1) indexed fact checks and inserts; Space: O(1).
  // Reservation and Execution are intentionally created inside Paper's IMMEDIATE transaction.
  function preparePreview({ db,order,preparation,expiresAt,at }) {
    requirePaperTransaction(db);
    const input=assertObject(preparation,'decisionPreparation'); const time=timestamp(at,'at');
    const commandId=identifier(input.workflowCommandId,'workflowCommandId');
    const command=db.prepare('SELECT * FROM decision_workflow_commands WHERE id=?').get(commandId);
    if(!command || command.command_type!=='CREATE_PAPER_PREVIEW' || command.status!=='STARTED') {
      throw ledgerError('WORKFLOW_COMMAND_NOT_FOUND','active Paper preview command is required');
    }
    const actor=text(input.actor,'actor',128);
    if(command.actor_id!==actor) throw ledgerError('WORKFLOW_FORBIDDEN','preview command belongs to another actor');
    const preflight=rowOrErrorFrom(db,'decision_risk_preflights',identifier(input.riskPreflightId,'riskPreflightId'),'RISK_PREFLIGHT_NOT_FOUND');
    assertCurrentRiskPolicy(db,preflight);
    assertExecutionEvidenceActive(db,preflight,time);
    const plan=rowOrErrorFrom(db,'decision_plans',preflight.plan_id,'PLAN_NOT_FOUND');
    const revision=rowOrErrorFrom(db,'decision_plan_revisions',preflight.plan_revision_id,'PLAN_REVISION_NOT_FOUND');
    const expectedPlanVersion=integer(input.expectedPlanVersion,'expectedPlanVersion',{min:0});
    if(plan.version!==expectedPlanVersion) throw ledgerError('VERSION_CONFLICT','plan version changed before preview');
    if(plan.current_revision_no!==revision.revision_no) throw ledgerError('PLAN_REVISION_STALE','plan revision changed before preview');
    if(!['RISK_PENDING','READY','ACTIVE'].includes(plan.status) || plan.deleted_at) throw ledgerError('PLAN_NOT_EXECUTABLE','plan is not ready for preview');
    if(plan.valid_until!=null && plan.valid_until<=time) throw ledgerError('PLAN_EXPIRED','plan expired before preview');
    if(!['PASS','WARN'].includes(preflight.status) || preflight.expires_at<=time) throw ledgerError('RISK_PREFLIGHT_STALE','risk preflight is stale');
    assertCurrentPaperPreflight(db,preflight);
    if(preflight.account_entity_id!==order.accountId || preflight.account_version!==order.accountVersion
      || preflight.account_alias!==order.accountAlias || preflight.order_intent_sha256!==order.economicIntentSha256) {
      throw ledgerError('BINDING_MISMATCH','Paper order does not match the risk preflight');
    }
    if(db.prepare('SELECT 1 FROM decision_reservations WHERE risk_preflight_id=? LIMIT 1').get(preflight.id)) {
      throw ledgerError('RISK_PREFLIGHT_STALE','risk preflight was already reserved');
    }
    const expectedSide=['ENTRY','ADD'].includes(preflight.action_role)?'BUY':'SELL';
    if(expectedSide!==order.side || plan.market!==order.market || plan.symbol!==order.symbol) {
      throw ledgerError('BINDING_MISMATCH','Paper order side or instrument is not authorized');
    }
    const expiry=Math.min(timestamp(expiresAt,'expiresAt'),preflight.expires_at);
    if(expiry<=time) throw ledgerError('RISK_PREFLIGHT_STALE','preview capability is already stale');
    const reservationId=createId('reservation'); const executionId=createId('execution');
    db.prepare(`INSERT INTO decision_reservations(id,risk_preflight_id,plan_id,plan_revision_id,account_entity_id,account_version,reserved_cash_e6,reserved_position_shares,status,expires_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,'ACTIVE',?,?,?)`)
      .run(reservationId,preflight.id,plan.id,revision.id,order.accountId,order.accountVersion,order.side==='BUY'?order.baseAmountE6:0,order.side==='SELL'?order.shares:0,expiry,time,time);
    if(plan.status==='RISK_PENDING') {
      const planChanged=db.prepare(`UPDATE decision_plans SET status='READY',version=version+1,updated_at=? WHERE id=? AND version=? AND status='RISK_PENDING'`).run(time,plan.id,plan.version);
      if(planChanged.changes!==1) throw ledgerError('VERSION_CONFLICT','plan changed while reserving preview');
    }
    db.prepare(`INSERT INTO decision_execution_links(id,plan_id,plan_revision_id,risk_preflight_id,reservation_id,account_alias,account_entity_id,expected_account_version,client_order_id,status,side,requested_shares,requested_budget_e6,paper_request_sha256,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,'INTENT_CREATED',?,?,?,?,?,?)`)
      .run(executionId,plan.id,revision.id,preflight.id,reservationId,order.accountAlias,order.accountId,order.accountVersion,order.clientOrderId,order.side,order.shares,order.side==='BUY'?order.baseAmountE6:null,order.economicIntentSha256,time,time);
    const commandChanged=db.prepare(`UPDATE decision_workflow_commands SET plan_id=?,execution_id=?,version=version+1,updated_at=? WHERE id=? AND version=? AND status='STARTED'`)
      .run(plan.id,executionId,time,command.id,command.version);
    if(commandChanged.changes!==1) throw ledgerError('VERSION_CONFLICT','preview command changed');
    paperAudit(db,{ aggregateType:'execution',aggregateId:executionId,aggregateVersion:0,eventType:'EXECUTION_INTENT_CREATED',toStatus:'INTENT_CREATED',payload:{ clientOrderId:order.clientOrderId,workflowCommandId:command.id } },time);
    paperAudit(db,{ aggregateType:'reservation',aggregateId:reservationId,aggregateVersion:0,eventType:'PREFLIGHT_RESERVED',toStatus:'ACTIVE',payload:{ riskPreflightId:preflight.id,workflowCommandId:command.id } },time);
    return {
      context:{ executionId,planId:plan.id,planRevisionId:revision.id,strategyVersionId:plan.strategy_version_id,riskPreflightId:preflight.id,actionRole:preflight.action_role,intentSha256:preflight.order_intent_sha256 },
      workflowCommandId:command.id
    };
  }

  function rowOrErrorFrom(db,table,id,code) {
    const row=db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id);
    if(!row) throw ledgerError(code,`${id} was not found`);
    return row;
  }

  function bindPreview({ db,tokenHash,order,context,expiresAt,at,preparation }) {
    requirePaperTransaction(db); const ctx=validateContext(context); const time=timestamp(at,'at');
    const token=String(tokenHash || '').trim().toLowerCase();
    if(!/^[a-f0-9]{64}$/.test(token)) throw ledgerError('BINDING_MISMATCH','paper token hash is invalid');
    const expiry=timestamp(expiresAt,'expiresAt'); if(expiry<=time) throw ledgerError('CONFIRMATION_EXPIRED','paper preview is already expired');
    const graph=loadGraph(db,ctx,order,time);
    if(graph.execution.status!=='INTENT_CREATED') throw ledgerError('INVALID_STATE_TRANSITION','execution is not awaiting a Paper preview');
    if(!['READY','PREVIEWED','ACTIVE'].includes(graph.plan.status)) throw ledgerError('PLAN_NOT_EXECUTABLE','plan is not ready for preview');
    const paperConfirmation=db.prepare('SELECT * FROM paper_confirmations WHERE token_hash=?').get(token);
    if(!paperConfirmation || paperConfirmation.account_id!==graph.execution.account_entity_id
      || paperConfirmation.client_order_id!==graph.execution.client_order_id
      || paperConfirmation.decision_intent_sha256!==ctx.intentSha256) {
      throw ledgerError('BINDING_MISMATCH','Paper confirmation does not match the decision intent');
    }
    const existing=db.prepare('SELECT * FROM decision_confirmation_bindings WHERE token_sha256=?').get(token);
    if(existing) {
      if(existing.execution_id!==graph.execution.id || existing.reservation_id!==graph.reservation.id) throw ledgerError('BINDING_MISMATCH','confirmation token is bound elsewhere');
      return { executionId:graph.execution.id,confirmationBindingId:existing.id,idempotencyReplayed:true };
    }
    const bindingId=createId('confirmation');
    db.prepare(`INSERT INTO decision_confirmation_bindings(id,execution_id,token_sha256,confirmation_request_sha256,paper_quote_id,paper_fx_quote_id,fee_model_version,expires_at,created_at,reservation_id) VALUES(?,?,?,?,?,?,?,?,?,?)`)
      .run(bindingId,graph.execution.id,token,paperConfirmation.request_hash,paperConfirmation.quote_id,paperConfirmation.fx_quote_id,paperConfirmation.fee_model_version,expiry,time,graph.reservation.id);
    const executionChanged=db.prepare(`UPDATE decision_execution_links SET status='PREVIEWED',preview_expires_at=?,version=version+1,updated_at=? WHERE id=? AND version=? AND status='INTENT_CREATED'`)
      .run(expiry,time,graph.execution.id,graph.execution.version);
    if(executionChanged.changes!==1) throw ledgerError('VERSION_CONFLICT','execution changed while binding preview');
    if(graph.plan.status==='READY') {
      const planChanged=db.prepare(`UPDATE decision_plans SET status='PREVIEWED',version=version+1,updated_at=? WHERE id=? AND version=? AND status='READY'`).run(time,graph.plan.id,graph.plan.version);
      if(planChanged.changes!==1) throw ledgerError('VERSION_CONFLICT','plan changed while binding preview');
    }
    paperAudit(db,{ aggregateType:'execution',aggregateId:graph.execution.id,aggregateVersion:graph.execution.version+1,eventType:'PAPER_PREVIEW_BOUND',fromStatus:'INTENT_CREATED',toStatus:'PREVIEWED',payload:{ confirmationBindingId:bindingId,reservationId:graph.reservation.id } },time);
    finishWorkflowCommand(db,preparation?.workflowCommandId,'SUCCEEDED',{
      remediation:'CONFIRM_EXECUTION',executionId:graph.execution.id,planId:graph.plan.id
    },time);
    return { executionId:graph.execution.id,confirmationBindingId:bindingId,idempotencyReplayed:false };
  }

  // Run before any Paper branch, including expiry and both replay paths.
  // The token identifies the preview, not the caller's intended execution.
  function verifyConfirmationTarget({ db,tokenHash,confirmation,expectedExecutionId,workflowCommandId }) {
    requirePaperTransaction(db);
    const binding=db.prepare(`SELECT b.execution_id,e.plan_id FROM decision_confirmation_bindings b
      JOIN decision_execution_links e ON e.id=b.execution_id
      WHERE b.execution_id=? AND b.token_sha256=? AND e.account_entity_id=? AND e.client_order_id=?`)
      .get(expectedExecutionId,tokenHash,confirmation.account_id,confirmation.client_order_id);
    if(!binding) {
      throw ledgerError('BINDING_MISMATCH','确认令牌与当前执行不匹配');
    }
    if(workflowCommandId!==undefined) {
      const command=db.prepare(`SELECT execution_id,plan_id FROM decision_workflow_commands
        WHERE id=? AND command_type='CONFIRM_EXECUTION' AND status='STARTED'`).get(workflowCommandId);
      if(!command || command.execution_id!==binding.execution_id || (command.plan_id && command.plan_id!==binding.plan_id)) {
        throw ledgerError('BINDING_MISMATCH','当前执行没有匹配的确认命令');
      }
    }
  }

  function beforeConfirm({ db,tokenHash,confirmation,order,context,at }) {
    requirePaperTransaction(db); const ctx=validateContext(context); const time=timestamp(at,'at');
    const token=String(tokenHash || '').trim().toLowerCase();
    const graph=loadGraph(db,ctx,order,time);
    if(graph.execution.status!=='PREVIEWED' || !['PREVIEWED','ACTIVE'].includes(graph.plan.status)) throw ledgerError('INVALID_STATE_TRANSITION','decision execution is not awaiting confirmation');
    const binding=db.prepare('SELECT * FROM decision_confirmation_bindings WHERE token_sha256=? AND execution_id=?').get(token,graph.execution.id);
    if(!binding || binding.reservation_id!==graph.reservation.id || binding.expires_at<=time
      || binding.confirmation_request_sha256!==confirmation.request_hash
      || confirmation.decision_intent_sha256!==ctx.intentSha256) throw ledgerError('BINDING_MISMATCH','confirmation binding failed final verification');
    const reservationChanged=db.prepare(`UPDATE decision_reservations SET status='CONSUMED',consumed_at=?,version=version+1,updated_at=? WHERE id=? AND version=? AND status='ACTIVE'`)
      .run(time,time,graph.reservation.id,graph.reservation.version);
    if(reservationChanged.changes!==1) throw ledgerError('VERSION_CONFLICT','risk reservation was consumed concurrently');
    const executionChanged=db.prepare(`UPDATE decision_execution_links SET status='CONFIRMING',version=version+1,updated_at=? WHERE id=? AND version=? AND status='PREVIEWED'`)
      .run(time,graph.execution.id,graph.execution.version);
    if(executionChanged.changes!==1) throw ledgerError('VERSION_CONFLICT','execution changed before confirmation');
    paperAudit(db,{ aggregateType:'execution',aggregateId:graph.execution.id,aggregateVersion:graph.execution.version+1,eventType:'PAPER_CONFIRMATION_AUTHORIZED',fromStatus:'PREVIEWED',toStatus:'CONFIRMING',payload:{ reservationId:graph.reservation.id } },time);
    return { executionId:graph.execution.id,reservationId:graph.reservation.id };
  }

  function afterConfirm({ db,tokenHash,confirmation,order,context,orderId,previousShares,nextShares,accountVersionAfter,at,workflowCommandId }) {
    requirePaperTransaction(db); const ctx=validateContext(context); const time=timestamp(at,'at');
    const graph=loadGraph(db,ctx,order,time,{ requireReservationActive:false });
    const execution=db.prepare('SELECT * FROM decision_execution_links WHERE id=?').get(graph.execution.id);
    const reservation=db.prepare('SELECT * FROM decision_reservations WHERE id=?').get(graph.reservation.id);
    if(execution.status!=='CONFIRMING' || reservation.status!=='CONSUMED') throw ledgerError('INVALID_STATE_TRANSITION','decision confirmation was not authorized');
    const binding=db.prepare('SELECT * FROM decision_confirmation_bindings WHERE token_sha256=? AND execution_id=?').get(String(tokenHash || '').trim().toLowerCase(),execution.id);
    if(!binding || confirmation.order_id!==orderId) throw ledgerError('BINDING_MISMATCH','Paper confirmation/order binding mismatch');
    const paperOrder=db.prepare('SELECT * FROM paper_orders WHERE id=?').get(orderId);
    if(!paperOrder || paperOrder.account_id!==execution.account_entity_id || paperOrder.client_order_id!==execution.client_order_id
      || paperOrder.decision_intent_sha256!==ctx.intentSha256 || Number(accountVersionAfter)!==execution.expected_account_version+1) {
      throw ledgerError('BINDING_MISMATCH','committed Paper order does not match the decision execution');
    }
    const orderBindingId=createId('order-binding');
    db.prepare(`INSERT INTO decision_order_bindings(id,execution_id,paper_order_id,client_order_id,account_entity_id,paper_order_version,order_snapshot_sha256,bound_at) VALUES(?,?,?,?,?,?,?,?)`)
      .run(orderBindingId,execution.id,orderId,execution.client_order_id,execution.account_entity_id,paperOrder.version || 0,sha256({ id:orderId,requestHash:paperOrder.request_hash,intent:paperOrder.decision_intent_sha256 }),time);
    const executionChanged=db.prepare(`UPDATE decision_execution_links SET status='BOUND',bound_at=?,version=version+1,updated_at=?,error_code=NULL,error_message=NULL WHERE id=? AND version=? AND status='CONFIRMING'`)
      .run(time,time,execution.id,execution.version);
    if(executionChanged.changes!==1) throw ledgerError('VERSION_CONFLICT','execution changed while binding order');
    const currentPlan=db.prepare('SELECT * FROM decision_plans WHERE id=?').get(graph.plan.id);
    if(currentPlan.status==='PREVIEWED') {
      const planChanged=db.prepare(`UPDATE decision_plans SET status='ACTIVE',version=version+1,updated_at=? WHERE id=? AND version=? AND status='PREVIEWED'`).run(time,currentPlan.id,currentPlan.version);
      if(planChanged.changes!==1) throw ledgerError('VERSION_CONFLICT','plan changed while binding order');
    }
    const prev=integer(previousShares,'previousShares',{min:0}); const next=integer(nextShares,'nextShares',{min:0});
    const roleMap={ ENTRY:'OPEN',ADD:'ADD',REDUCE:'REDUCE',EXIT:'CLOSE' }; const episodeRole=roleMap[ctx.actionRole];
    if((ctx.actionRole==='ENTRY' && prev!==0) || (ctx.actionRole==='ADD' && prev<=0)
      || (ctx.actionRole==='REDUCE' && !(next>0 && next<prev)) || (ctx.actionRole==='EXIT' && next!==0)) {
      throw ledgerError('BINDING_MISMATCH','decision actionRole does not match the Paper position transition');
    }
    let episode=db.prepare(`SELECT * FROM decision_position_episodes WHERE plan_id=? AND account_entity_id=? AND market=? AND symbol=? AND status IN ('OPEN','CLOSING')`).get(graph.plan.id,execution.account_entity_id,paperOrder.market,paperOrder.symbol);
    const orderShares=integer(paperOrder.shares,'paperOrder.shares',{min:1}); const baseAmount=integer(paperOrder.base_amount_e6,'paperOrder.baseAmountE6',{min:0});
    if(!episode) {
      if(ctx.actionRole!=='ENTRY') throw ledgerError('BINDING_MISMATCH','non-entry order has no open position episode');
      const episodeId=createId('episode');
      db.prepare(`INSERT INTO decision_position_episodes(id,plan_id,account_entity_id,market,symbol,status,opened_at,net_shares,cost_basis_e6,updated_at) VALUES(?,?,?,?,?,'OPEN',?,?,?,?)`)
        .run(episodeId,graph.plan.id,execution.account_entity_id,paperOrder.market,paperOrder.symbol,time,next,baseAmount,time);
      episode=db.prepare('SELECT * FROM decision_position_episodes WHERE id=?').get(episodeId);
      paperAudit(db,{ aggregateType:'episode',aggregateId:episode.id,aggregateVersion:0,eventType:'EPISODE_OPENED',toStatus:'OPEN',payload:{ orderId } },time);
    } else {
      let nextCost=episode.cost_basis_e6; let nextRealized=episode.realized_pnl_e6;
      if(['ENTRY','ADD'].includes(ctx.actionRole)) nextCost+=baseAmount;
      else {
        const released=prev>0?Math.round(episode.cost_basis_e6*orderShares/prev):0;
        nextCost=Math.max(0,episode.cost_basis_e6-released);
        nextRealized+=baseAmount-released;
      }
      const nextStatus=next===0?'CLOSED':'OPEN';
      const changed=db.prepare(`UPDATE decision_position_episodes SET status=?,closed_at=CASE WHEN ?='CLOSED' THEN ? ELSE closed_at END,net_shares=?,cost_basis_e6=?,realized_pnl_e6=?,version=version+1,updated_at=? WHERE id=? AND version=?`)
        .run(nextStatus,nextStatus,time,next,nextCost,nextRealized,time,episode.id,episode.version);
      if(changed.changes!==1) throw ledgerError('VERSION_CONFLICT','position episode changed');
      paperAudit(db,{ aggregateType:'episode',aggregateId:episode.id,aggregateVersion:episode.version+1,eventType:'EPISODE_ORDER_BOUND',fromStatus:episode.status,toStatus:nextStatus,payload:{ orderId,actionRole:ctx.actionRole } },time);
      episode=db.prepare('SELECT * FROM decision_position_episodes WHERE id=?').get(episode.id);
    }
    db.prepare(`INSERT INTO decision_episode_orders(episode_id,order_binding_id,role,shares,amount_e6,created_at) VALUES(?,?,?,?,?,?)`)
      .run(episode.id,orderBindingId,episodeRole,orderShares,baseAmount,time);
    paperAudit(db,{ aggregateType:'execution',aggregateId:execution.id,aggregateVersion:execution.version+1,eventType:'PAPER_ORDER_BOUND',fromStatus:'CONFIRMING',toStatus:'BOUND',payload:{ paperOrderId:orderId,orderBindingId,episodeId:episode.id } },time);
    const commandId=workflowCommandId ?? db.prepare(`SELECT id FROM decision_workflow_commands WHERE execution_id=? AND command_type='CONFIRM_EXECUTION' AND status='STARTED' ORDER BY created_at DESC LIMIT 1`).pluck().get(execution.id);
    finishWorkflowCommand(db,commandId,'SUCCEEDED',{
      remediation:'NONE',executionId:execution.id,paperOrderId:orderId,episodeId:episode.id
    },time);
    return { executionId:execution.id,orderBindingId,episodeId:episode.id };
  }

  function verifyReplay({ db,tokenHash,confirmation,order,workflowCommandId,at }) {
    requirePaperTransaction(db);
    const token=String(tokenHash || '').trim().toLowerCase();
    const binding=db.prepare(`SELECT c.*,e.status AS execution_status,e.client_order_id,e.account_entity_id,e.paper_request_sha256 FROM decision_confirmation_bindings c JOIN decision_execution_links e ON e.id=c.execution_id WHERE c.token_sha256=?`).get(token);
    if(!binding || binding.execution_status!=='BOUND') throw ledgerError('BINDING_MISMATCH','decision replay has no completed execution binding');
    const orderBinding=db.prepare('SELECT * FROM decision_order_bindings WHERE execution_id=?').get(binding.execution_id);
    const paperOrderId=String(paperValue(order,'id','id') || confirmation?.order_id || '');
    const clientOrderId=String(paperValue(order,'clientOrderId','client_order_id') || '');
    const accountEntityId=String(paperValue(order,'accountId','account_id') || '');
    const intent=String(paperValue(order,'decisionIntentSha256','decision_intent_sha256') || '');
    if(!orderBinding || orderBinding.paper_order_id!==paperOrderId || binding.client_order_id!==clientOrderId
      || binding.account_entity_id!==accountEntityId || binding.paper_request_sha256!==intent
      || confirmation?.decision_intent_sha256!==intent) throw ledgerError('BINDING_MISMATCH','decision replay binding verification failed');
    if(workflowCommandId) finishWorkflowCommand(db,workflowCommandId,'SUCCEEDED',{
      remediation:'NONE',executionId:binding.execution_id,paperOrderId
    },at);
    return { executionId:binding.execution_id,paperOrderId };
  }

  return { preparePreview,bindPreview,verifyConfirmationTarget,beforeConfirm,afterConfirm,verifyReplay };
}

function createDecisionLedger(options = {}) {
  const dbPath=path.resolve(options.dbPath || path.join(process.cwd(),'data','paper_trading.db'));
  fs.mkdirSync(path.dirname(dbPath),{ recursive:true });
  const db=options.db ?? new Database(dbPath);
  db.pragma('journal_mode = WAL'); db.pragma('synchronous = NORMAL'); db.pragma('foreign_keys = ON'); db.pragma('busy_timeout = 5000');
  const core=createCore(db,options);
  return { dbPath,...core,createPaperParticipant,close(){db.close();} };
}

function createDecisionTransactionParticipant(db, options = {}) {
  if(!db || typeof db.prepare!=='function') throw ledgerError('INVALID_ARGUMENT','a better-sqlite3 connection is required');
  db.pragma('foreign_keys = ON');
  const core=createCore(db,options);
  function requireTransaction() {
    if(!db.inTransaction) throw ledgerError('TRANSACTION_REQUIRED','decision participant must be called inside the Paper IMMEDIATE transaction');
  }
  return {
    bindOrder(input){requireTransaction();return core.bindOrderInCurrentTransaction(input);},
    createOrUpdateEpisode(input){requireTransaction();return core.createOrUpdateEpisodeInCurrentTransaction(input);}
  };
}

module.exports={ SCALE,createDecisionLedger,createDecisionTransactionParticipant,createPaperParticipant,ledgerError };
