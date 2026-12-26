'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createDecisionMutationGuard,
  createDecisionSessionBootstrap
} = require('../lib/decision-mutation-guard');

function invoke(guard, overrides = {}) {
  const req = {
    method: 'POST',
    path: '/api/decision/plans',
    headers: { host: '127.0.0.1:3134', ...(overrides.headers || {}) },
    ...overrides
  };
  let nextCalled = false;
  const response = { statusCode: 200, body: null };
  const res = {
    status(code) { response.statusCode = code; return this; },
    setHeader() { return this; },
    json(body) { response.body = body; return this; }
  };
  guard(req, res, () => { nextCalled = true; });
  return { req, nextCalled, response };
}

const options = {
  host: '127.0.0.1', port: 3134, sessionToken: 'session-secret', csrfToken: 'csrf-secret',
  bearerToken: 'bearer-secret', cookieName: 'pipixia_session'
};

test('decision mutation guard requires exact origin, session and CSRF', () => {
  const guard = createDecisionMutationGuard(options);
  const accepted = invoke(guard, { headers: {
    host: '127.0.0.1:3134', origin: 'http://127.0.0.1:3134',
    cookie: 'pipixia_session=session-secret', 'x-csrf-token': 'csrf-secret'
  } });
  assert.equal(accepted.nextCalled, true);
  assert.equal(accepted.req.decisionActor.type, 'USER');

  const missingCsrf = invoke(guard, { headers: {
    host: '127.0.0.1:3134', origin: 'http://127.0.0.1:3134', cookie: 'pipixia_session=session-secret'
  } });
  assert.equal(missingCsrf.response.statusCode, 403);
  assert.equal(missingCsrf.response.body.error.code, 'CSRF_REJECTED');
});

test('decision mutation guard permits only an explicitly configured bearer token without Origin', () => {
  const guard = createDecisionMutationGuard(options);
  const accepted = invoke(guard, { headers: { host: '127.0.0.1:3134', authorization: 'Bearer bearer-secret' } });
  assert.equal(accepted.nextCalled, true);
  assert.equal(accepted.req.decisionActor.auth, 'BEARER');

  const rejected = invoke(guard, { headers: { host: '127.0.0.1:3134', authorization: 'Bearer wrong' } });
  assert.equal(rejected.response.statusCode, 403);
  assert.equal(rejected.response.body.error.code, 'ORIGIN_REJECTED');
});

test('decision mutation guard fails closed when no mutation credentials are configured', () => {
  const guard = createDecisionMutationGuard({ host: '127.0.0.1', port: 3134 });
  const result = invoke(guard, { headers: { host: '127.0.0.1:3134', origin: 'http://127.0.0.1:3134' } });
  assert.equal(result.response.statusCode, 503);
  assert.equal(result.response.body.error.code, 'SESSION_UNAVAILABLE');
});

test('decision mutation guard leaves read-only requests untouched', () => {
  const guard = createDecisionMutationGuard({ host: '127.0.0.1', port: 3134 });
  const result = invoke(guard, { method: 'GET' });
  assert.equal(result.nextCalled, true);
});

test('decision session bootstrap discloses CSRF only to the authenticated exact origin', () => {
  const handler = createDecisionSessionBootstrap(options);
  const accepted = invoke(handler, {
    method: 'GET',
    headers: {
      host: '127.0.0.1:3134',
      origin: 'http://127.0.0.1:3134',
      cookie: 'pipixia_session=session-secret'
    }
  });
  assert.equal(accepted.response.statusCode, 200);
  assert.equal(accepted.response.body.data.csrfToken, 'csrf-secret');

  const browserGet = invoke(handler, {
    method: 'GET',
    headers: {
      host: '127.0.0.1:3134',
      referer: 'http://127.0.0.1:3134/workspace.html',
      cookie: 'pipixia_session=session-secret'
    }
  });
  assert.equal(browserGet.response.statusCode, 200);

  const rejected = invoke(handler, {
    method: 'GET',
    headers: {
      host: '127.0.0.1:3134',
      origin: 'http://evil.invalid',
      cookie: 'pipixia_session=session-secret'
    }
  });
  assert.equal(rejected.response.statusCode, 403);
  assert.equal(rejected.response.body.error.code, 'ORIGIN_REJECTED');
});
