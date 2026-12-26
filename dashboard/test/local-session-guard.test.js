'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createLocalSessionGuard } = require('../lib/local-session-guard');

function invoke(guard, overrides = {}) {
  const req = {
    path: '/api/bridge/status',
    url: '/api/bridge/status',
    headers: { host: '127.0.0.1:3134', ...(overrides.headers || {}) },
    ...overrides
  };
  let nextCalled = false;
  const response = { statusCode: 200, body: null };
  const res = {
    status(code) { response.statusCode = code; return this; },
    json(body) { response.body = body; return this; }
  };
  guard(req, res, () => { nextCalled = true; });
  return { nextCalled, response };
}

test('session guard accepts the exact loopback cookie', () => {
  const guard = createLocalSessionGuard({ host: '127.0.0.1', port: 3134, token: 'secret', required: true });
  const result = invoke(guard, { headers: { host: '127.0.0.1:3134', cookie: 'pipixia_session=secret' } });
  assert.equal(result.nextCalled, true);
});

test('session guard rejects hostile origin and missing token', () => {
  const guard = createLocalSessionGuard({ host: '127.0.0.1', port: 3134, token: 'secret', required: true });
  const hostile = invoke(guard, {
    headers: { host: '127.0.0.1:3134', origin: 'https://evil.example', cookie: 'pipixia_session=secret' }
  });
  assert.equal(hostile.response.statusCode, 403);
  assert.equal(hostile.response.body.error.code, 'ORIGIN_REJECTED');
  const missing = invoke(guard);
  assert.equal(missing.response.statusCode, 401);
  assert.equal(missing.response.body.error.code, 'SESSION_REQUIRED');
});
