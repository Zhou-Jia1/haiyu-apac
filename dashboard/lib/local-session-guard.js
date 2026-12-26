'use strict';

const crypto = require('crypto');

function parseCookies(header = '') {
  const output = {};
  for (const part of String(header || '').split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (key) output[key] = decodeURIComponent(value);
  }
  return output;
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left || ''));
  const b = Buffer.from(String(right || ''));
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

function createLocalSessionGuard(options = {}) {
  const host = String(options.host || '127.0.0.1');
  const port = Number(options.port || 0);
  const expectedHost = port ? `${host}:${port}` : host;
  const expectedOrigin = port ? `http://${host}:${port}` : `http://${host}`;
  const token = String(options.token || '');
  const cookieName = String(options.cookieName || 'pipixia_session');
  const required = Boolean(options.required);
  const healthPaths = new Set(options.healthPaths || ['/api/health']);

  function reject(res, status, code, message, requestId) {
    return res.status(status).json({
      ok: false,
      error: { code, message, retryable: false, requestId }
    });
  }

  return function localSessionGuard(req, res, next) {
    if (!String(req.path || req.url || '').startsWith('/api/')) return next();
    const id = String(req.headers['x-request-id'] || `req_${Date.now().toString(36)}`);
    const requestHost = String(req.headers.host || '').toLowerCase();
    if (requestHost !== expectedHost.toLowerCase()) {
      return reject(res, 403, 'HOST_REJECTED', 'request host is not the desktop loopback origin', id);
    }
    const origin = String(req.headers.origin || '').trim();
    if (origin && origin !== expectedOrigin) {
      return reject(res, 403, 'ORIGIN_REJECTED', 'request origin is not allowed', id);
    }
    if (healthPaths.has(req.path)) return next();
    if (!required) return next();
    if (!token) {
      return reject(res, 503, 'SESSION_UNAVAILABLE', 'desktop session is unavailable', id);
    }
    const cookies = parseCookies(req.headers.cookie);
    const supplied = cookies[cookieName] || req.headers['x-pipixia-session'];
    if (!safeEqual(supplied, token)) {
      return reject(res, 401, 'SESSION_REQUIRED', 'valid desktop session is required', id);
    }
    return next();
  };
}

module.exports = {
  createLocalSessionGuard,
  parseCookies,
  safeEqual
};
