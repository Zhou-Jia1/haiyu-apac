'use strict';
const { sendDecisionError } = require('./decision');

function reject(code, message) { const error = new Error(message); error.code = code; throw error; }
function exact(value, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some((key) => !fields.includes(key))) reject('INVALID_ARGUMENT', '请求包含不支持的字段');
  return value;
}
function managementIdempotencyKey(req) {
  const key = String(req.headers['idempotency-key'] || '');
  if (!/^[\x21-\x7e]{8,128}$/.test(key)) reject('INVALID_ARGUMENT', '需要 8–128 字符的 Idempotency-Key');
  return key;
}
function parseManagementIfMatch(req, id) {
  const match = String(req.headers['if-match'] || '').match(/^(?:W\/)?"([^"\s]+):(\d+)"$/);
  const version = match && Number(match[2]);
  if (!match || match[1] !== id || !Number.isSafeInteger(version)) reject('VERSION_CONFLICT', '版本已变化或缺少 If-Match，请刷新后比较');
  return version;
}
function registerDecisionManagementRoutes(app, { ledger, interactive }) {
  const prefix = '/api/decision/manage';
  app.use(prefix, interactive);
  const wrap = (handler) => (req, res) => {
    try { return handler(req, res); } catch (error) { return sendDecisionError(res, error, { requestId: req.decisionRequestId }); }
  };
  const mutation = (req, fields, id) => {
    exact(req.body, fields);
    return { ...req.body, actor: req.decisionActor.id, idempotencyKey: managementIdempotencyKey(req), expectedVersion: parseManagementIfMatch(req, id) };
  };
  const query = (req, fields) => {
    exact(req.query, fields);
    if (Object.values(req.query).some((value) => typeof value !== 'string')) reject('INVALID_ARGUMENT', '筛选参数必须是单值文本');
    return req.query;
  };
  app.get(`${prefix}/evidence`, wrap((req, res) => res.json({ ok: true, data: ledger.listEvidence(query(req, ['mode','q','sourceKind','state','limit','offset'])) })));
  app.get(`${prefix}/evidence/:id`, wrap((req, res) => {
    const evidence = ledger.getEvidence(req.params.id);
    res.setHeader('ETag', `W/"${evidence.id}:${evidence.version}"`);
    return res.json({ ok: true, data: { evidence } });
  }));
  app.post(`${prefix}/evidence/:id/revoke`, wrap((req, res) => res.json({ ok: true, data: ledger.revokeEvidence({ ...mutation(req, ['reason'], req.params.id), evidenceId: req.params.id }) })));
  app.get(`${prefix}/risk-policy`, wrap((req, res) => {
    query(req, ['mode']);
    const policy = ledger.getManagedRiskPolicy(req.query.mode || 'cn');
    res.setHeader('ETag', `W/"${policy.id}:${policy.version}"`);
    return res.json({ ok: true, data: { policy } });
  }));
  app.post(`${prefix}/risk-policy`, wrap((req, res) => {
    const input = mutation(req, ['mode','policy','reason'], `risk:${req.body?.mode}`);
    const result = ledger.saveManagedRiskPolicy(input);
    return res.status(result.idempotencyReplayed ? 200 : 201).json({ ok: true, data: result });
  }));
  app.get(`${prefix}/plans`, wrap((req, res) => res.json({ ok: true, data: ledger.listManagedPlans(query(req, ['mode','q','status','archived','limit','offset'])) })));
  app.get(`${prefix}/plans/:id/compare`, wrap((req, res) => res.json({ ok: true, data: ledger.comparePlanRevisions(req.params.id, query(req, ['from','to'])) })));
  app.post(`${prefix}/plans/:id/archive`, wrap((req, res) => res.json({ ok: true, data: ledger.setPlanArchived({ ...mutation(req, ['archived','reason'], req.params.id), planId: req.params.id }) })));
}
module.exports = { registerDecisionManagementRoutes, parseManagementIfMatch, managementIdempotencyKey };
