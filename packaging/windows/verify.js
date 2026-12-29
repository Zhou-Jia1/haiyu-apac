'use strict';
// Test a freshly extracted ZIP, not a running installation. Do not use on an
// account directory. The test leaves disposable demo ledgers in the test copy.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { randomUUID } = require('node:crypto');
const assert = require('node:assert/strict');

function isolatedEnv(root) {
  const env = {};
  for (const k of ['SystemRoot', 'WINDIR', 'SystemDrive', 'TEMP', 'TMP', 'COMSPEC', 'USERPROFILE',
    'APPDATA', 'LOCALAPPDATA', 'PATHEXT']) env[k] = process.env[k];
  return { ...env, PATH: env.SystemRoot + '\\System32', APAC_DATA_MODE: 'live',
    APAC_DATA_ROOT: path.join(root, 'must-not-exist'), PYTHON_EXE: 'absent.exe',
    NODE_OPTIONS: '--require=missing-module' };
}

async function run(root, research, savedId) {
  const base = 'http://127.0.0.1:' + (research ? '3188' : '3191');
  const cmd = research ? 'Start-Haiyu.cmd' : 'Start-Paper.cmd';
  const child = spawn(process.env.COMSPEC, ['/d', '/c', cmd, '--no-browser'],
    { cwd: root, env: isolatedEnv(root), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = once(child, 'close');
  let ready = '', shutdown;
  child.stdout.on('data', buf => { ready += buf; });
  child.stderr.on('data', buf => process.stderr.write(buf));
  try {
    const deadline = Date.now() + 30000;
    while (child.exitCode === null && Date.now() < deadline && !ready.includes('Open ' + base + '/')) await delay(100);
    assert.ok(ready.includes('Open ' + base + '/'), 'Not our session, refusing further requests');
    const address = base + (research ? '/' : '/autopilot.html');
    const home = await fetch(address);
    assert.equal(home.status, 200);
    await home.arrayBuffer();
    const cookie = home.headers.get('set-cookie').split(';')[0];
    const session = await fetch(base + '/api/decision/session', { headers: { cookie, Referer: address } });
    const headers = { cookie, Origin: base, 'Content-Type': 'application/json',
      'X-CSRF-Token': (await session.json()).data.csrfToken };
    const read = async endpoint => {
      const response = await fetch(base + endpoint, { headers });
      assert.equal(response.status, 200, endpoint);
      return (await response.json()).data;
    };
    const post = (endpoint, body = {}) => fetch(base + endpoint, { method: 'POST', body: JSON.stringify(body),
      headers: { ...headers, 'Idempotency-Key': randomUUID() } });
    shutdown = async () => {
      const res = await post('/api/system/shutdown');
      assert.equal(res.status, 200);
      await res.arrayBuffer();
    };
    const health = await read('/api/health');
    assert.equal(health.dataMode, 'demo');
    assert.equal((await read('/api/ai/status')).configured, false);
    const create = '/api/v5/autopilot/accounts';
    const policy = {mode:'hk',capital:100000,lossPct:5,maxDays:30,singlePct:50,grossPct:90,
      turnoverPct:120,feeBps:5,slippageBps:5};
    if (research) {
      assert.equal(health.fusionPolicy.readOnly, true);
      assert.equal(health.fusionPolicy.backgroundScheduling, false);
      const denied = await post(create, policy);
      assert.equal(denied.status, 403);
      assert.equal((await denied.json()).error.code, 'FUSION_READ_ONLY');
      const expiry = Date.now() + 30000;
      let bridge = health.bridge;
      while (!bridge.started && Date.now() < expiry) {
        await delay(200);
        bridge = (await read('/api/health')).bridge;
      }
      assert.equal(bridge.started, true, 'Bundled Python Bridge must start');
      assert.equal(bridge.active, 0);
      console.log('Research: local mock Bridge ready, scheduling off, write rejected.');
    } else {
      const { accounts } = await read('/api/v5/autopilot');
      if (savedId) {
        assert.equal(accounts.length, 1);
        assert.equal(accounts[0].id, savedId);
        console.log('Paper: saved account survived restart.');
      } else {
        assert.equal(accounts.length, 0);
        const created = await (await post(create, policy)).json();
        assert.ok(created.ok);
        assert.ok(created.data.account.id);
        console.log('Paper: created a disposable simulation account.');
        return created.data.account.id;
      }
    }
  } finally {
    if (shutdown && child.exitCode === null) await shutdown();
    const [code] = await Promise.race([closed, delay(10000, undefined, {ref:false}).then(() => {
      throw Error('Preview did not stop. Check your disposable test copy.');
    })]);
    assert.equal(code, 0);
  }
}

async function verify(root) {
  if (!root || !fs.existsSync(path.join(root, 'VERSION.txt')) ||
      fs.existsSync(path.join(root, 'dashboard/output'))) throw Error('Provide a freshly extracted Windows ZIP directory.');
  await run(root, true);
  const id = await run(root, false);
  await run(root, false, id);
  assert.equal(fs.existsSync(path.join(root, 'must-not-exist')), false);
  console.log('Portable checks passed. Do not redistribute this used copy.');
}
if (require.main === module) verify(process.argv[2]).catch(err => {
  console.error(err.message);
  process.exitCode = 1;
});
