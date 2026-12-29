'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { select } = require('../../packaging/windows/launcher');

test('Windows ZIP selects only two isolated, credential-free demo modes', t => {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'haiyu-zip-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  fs.mkdirSync(path.join(root, 'dashboard'));
  const study = select('research', root);
  const paper = select('paper', root);
  assert.equal(study.url, 'http://127.0.0.1:3188/#desk?view=overview');
  assert.equal(paper.url, 'http://127.0.0.1:3191/autopilot.html');
  assert.equal(study.options.fusionSession, true);
  assert.equal(study.options.fusionAutopilot, false);
  assert.equal(paper.options.autopilotPreviewSession, true);
  assert.notEqual(study.options.dataRoot, paper.options.dataRoot);
  for (const { options } of [study, paper]) {
    assert.equal(options.dataMode, 'demo');
    assert.deepEqual(options.aiConfig, {enabled: false});
    for (const flag of ['legacy', 'autopilotAutoTick', 'shadowAutoTick', 'mandateAutoTick', 'profitAutoTick'])
      assert.equal(options[flag], false);
  }
  for (const other of [undefined, '3189', 'live', '--astra', '--autopilot'])
    assert.throws(() => select(other, root));
});

test('portable shortcuts launch the bundled runtime, not an installer', () => {
  for (const [name, mode] of [['Haiyu', 'research'], ['Paper', 'paper']]) {
    const cmd = fs.readFileSync(path.join(__dirname, '../../packaging/windows/Start-' + name + '.cmd'), 'utf8');
    assert.ok(cmd.includes('"runtime\\node\\node.exe" "packaging\\windows\\launcher.js" ' + mode));
    assert.doesNotMatch(cmd, /npm|powershell|--astra|curl|pip install|taskkill/i);
    assert.ok(cmd.includes('set "NODE_OPTIONS="'));
  }
});
