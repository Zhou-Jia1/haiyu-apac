'use strict';

const crypto = require('crypto');
const { parseCookies, safeEqual } = require('./local-session-guard');

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function reject(res, status, code, message, requestId) {
  return res.status(status).json({
    ok: false,
    error: { code, message, retryable: false, requestId }
  });
}

function sessionProof(options, req, allowSameOriginReferer = false) {
  const host = String(options.host || '127.0.0.1');
  const port = Number(options.port || 0);
  const expectedHost = port ? `${host}:${port}` : host;
  const expectedOrigin = port ? `http://${host}:${port}` : `http://${host}`;
  if (String(req.headers.host || '').trim().toLowerCase() !== expectedHost.toLowerCase()) return 'HOST_REJECTED';
  const origin = String(req.headers.origin || '').trim();
  let refererOrigin = '';
  if (allowSameOriginReferer) {
    try { refererOrigin = new URL(String(req.headers.referer || '')).origin; } catch {}
  }
  if (origin !== expectedOrigin && refererOrigin !== expectedOrigin) return 'ORIGIN_REJECTED';
  const cookies = parseCookies(req.headers.cookie);
  if (!String(options.sessionToken || '') || !safeEqual(cookies[String(options.cookieName || 'pipixia_session')], options.sessionToken)) {
    return 'SESSION_REQUIRED';
  }
  return null;
}

function createDecisionSessionBootstrap(options = {}) {
  const csrfToken = String(options.csrfToken || '');
  return function decisionSessionBootstrap(req, res) {
    const requestId = String(req.headers['x-request-id'] || crypto.randomUUID()).slice(0, 128);
    const failure = sessionProof(options, req, true);
    if (failure === 'HOST_REJECTED') return reject(res, 403, failure, 'request host is not the desktop loopback origin', requestId);
    if (failure === 'ORIGIN_REJECTED') return reject(res, 403, failure, 'exact desktop origin is required', requestId);
    if (failure === 'SESSION_REQUIRED') return reject(res, 401, failure, 'valid desktop session is required', requestId);
    if (!csrfToken) return reject(res, 503, 'SESSION_UNAVAILABLE', 'decision mutation session is unavailable', requestId);
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ ok: true, data: { csrfToken } });
  };
}

function createDecisionMutationGuard(options = {}) {
  const host = String(options.host || '127.0.0.1');
  const port = Number(options.port || 0);
  const expectedHost = port ? `${host}:${port}` : host;
  const expectedOrigin = port ? `http://${host}:${port}` : `http://${host}`;
  const sessionToken = String(options.sessionToken || '');
  const csrfToken = String(options.csrfToken || '');
  const bearerToken = String(options.bearerToken || '');
  const bearerScopes = Array.isArray(options.bearerScopes)
    ? options.bearerScopes.map((scope) => String(scope))
    : ['decision:read','decision:evidence:promote','decision:draft:write'];
  const cookieName = String(options.cookieName || 'pipixia_session');

  return function decisionMutationGuard(req, res, next) {
    const safeMethod = SAFE_METHODS.has(String(req.method || 'GET').toUpperCase());
    if (safeMethod && !options.protectReads) return next();
    const requestId = String(req.headers['x-request-id'] || crypto.randomUUID()).slice(0, 128);
    const requestHost = String(req.headers.host || '').trim().toLowerCase();
    if (requestHost !== expectedHost.toLowerCase()) {
      return reject(res, 403, 'HOST_REJECTED', 'request host is not the desktop loopback origin', requestId);
    }

    const authorization = String(req.headers.authorization || '').trim();
    const bearerMatch = authorization.match(/^Bearer\s+([^\s]+)$/i);
    if (bearerMatch && bearerToken && safeEqual(bearerMatch[1], bearerToken)) {
      req.decisionActor = Object.freeze({ id: 'local-api-user', type: 'USER', auth: 'BEARER', scopes:Object.freeze([...bearerScopes]) });
      req.decisionRequestId = requestId;
      return next();
    }

    const origin = String(req.headers.origin || '').trim();
    if ((!safeMethod && origin !== expectedOrigin) || (safeMethod && origin && origin !== expectedOrigin)) {
      return reject(res, 403, 'ORIGIN_REJECTED', 'decision mutations require the exact desktop origin', requestId);
    }
    if (!sessionToken || (!safeMethod && !csrfToken)) {
      return reject(res, 503, 'SESSION_UNAVAILABLE', 'decision mutation session is unavailable', requestId);
    }
    const cookies = parseCookies(req.headers.cookie);
    if (!safeEqual(cookies[cookieName], sessionToken)) {
      return reject(res, 401, 'SESSION_REQUIRED', 'valid desktop session is required', requestId);
    }
    if (!safeMethod && !safeEqual(req.headers['x-csrf-token'], csrfToken)) {
      return reject(res, 403, 'CSRF_REJECTED', 'valid decision CSRF token is required', requestId);
    }
    req.decisionActor = Object.freeze({ id: 'desktop-user', type: 'USER', auth: 'SESSION' });
    req.decisionRequestId = requestId;
    return next();
  };
}

module.exports = {
  createDecisionMutationGuard,
  createDecisionSessionBootstrap
};
