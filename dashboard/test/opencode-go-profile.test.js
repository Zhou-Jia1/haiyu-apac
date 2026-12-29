'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { profileEnvironment, shellTimeout } = require('../lib/windows-ai-key');
const { loadOpenCodeGoProfile } = require('../lib/opencode-go-profile');
const fakeKey = 'fixture-only-NOT-a-provider-token-123';
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'apac-go-profile-test-'));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  return {root, load: (env={}) => loadOpenCodeGoProfile({root,env}), key:path.join(root,'user-data','opencode-go.key')};
}
test('optional profile ignores legacy keys; env key selects only fixed native provider and never serializes its secret', t => {
  const f = fixture(t);
  assert.equal(f.load({OPENCLAW_BRAIN_API_KEY:fakeKey}),undefined);
  const profile = f.load({APAC_OPENCODE_GO_API_KEY:fakeKey,OPENCLAW_BRAIN_BASE_URL:'https://invalid.invalid'});
  assert.deepEqual({...profile},{enabled:true,baseUrl:'https://opencode.ai/inference/go/v1',
    model:'deepseek-v4.1-flash',protocol:'chat-completions'});
  assert.equal(profile.apiKey,fakeKey);
  assert.ok(!JSON.stringify(profile).includes(fakeKey));
  assert.ok(!fs.existsSync(f.key));
  for(const bad of [fakeKey+'\r\nother',' ',fakeKey+'\u0000']) {
    assert.throws(()=>f.load({APAC_OPENCODE_GO_API_KEY:bad}),e=>e.code==='OPENCODE_GO_PROFILE_INVALID'&&!e.message.includes(fakeKey));
  }
});
test('present but damaged profile never falls through to another key or provider; diagnostics are sanitized', t => {
  const f = fixture(t);
  fs.mkdirSync(path.dirname(f.key));
  for (const text of ['',fakeKey,'a'.repeat(128*1024),'01000000'.repeat(60)]) {
    fs.writeFileSync(f.key,text);
    assert.throws(()=>f.load({APAC_OPENCODE_GO_API_KEY:fakeKey}),e=>e.code==='OPENCODE_GO_PROFILE_INVALID' && !e.message.includes(fakeKey));
  }
});
test('Windows initializer securely prompts, creates and rotates a current-user DPAPI file that actually round-trips', {skip:process.platform!=='win32'}, t => {
  const f=fixture(t), tempScripts=path.join(f.root,'dashboard','scripts');
  fs.mkdirSync(tempScripts,{recursive:true});
  const installer=path.join(tempScripts,'set-opencode-go.ps1');
  fs.copyFileSync(path.resolve(__dirname,'../scripts/set-opencode-go.ps1'),installer);
  const exe = path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const ps = [
    '$ErrorActionPreference="Stop"',
    // The only noninteractive stand-in is inside this test, not in the installer.
    'function global:Read-Host { param([string]$Prompt,[switch]$AsSecureString); if(!$AsSecureString){throw "unsafe prompt"}; return (ConvertTo-SecureString -String ([Console]::In.ReadToEnd()) -AsPlainText -Force) }',
    '& $env:APAC_FIXTURE_INSTALLER'
  ].join(';');
  for(const key of [fakeKey,fakeKey+'-rotated']) {
    const res=spawnSync(exe,['-NoProfile','-NoLogo','-NonInteractive','-ExecutionPolicy','Bypass','-Command',ps],
      {env:{...profileEnvironment(),APAC_FIXTURE_INSTALLER:installer},input:key,encoding:'utf8',timeout:shellTimeout,windowsHide:true});
    assert.ok(!((res.stdout||'')+(res.stderr||'')).includes(key));
    assert.equal(res.status,0,res.error?.code==='ETIMEDOUT'?'fixture initializer timed out':'fixture initializer failed');
    assert.ok(!fs.readFileSync(f.key,'utf8').includes(fakeKey));
    let profile;
    try { profile=f.load({APAC_OPENCODE_GO_API_KEY:'another-fake'}); }
    catch(e) { t.diagnostic('OpenCode round-trip: '+e.profileStage); throw e; }
    assert.equal(profile.apiKey,key);
  }
  assert.deepEqual(fs.readdirSync(path.dirname(f.key)),['opencode-go.key']);
  // Intact magic and length, but a damaged DPAPI integrity check: even a
  // second usable key must not silently redirect this configured profile.
  const sealed=fs.readFileSync(f.key,'ascii');
  fs.writeFileSync(f.key,sealed.slice(0,-1)+(sealed.endsWith('0')?'1':'0'));
  assert.throws(()=>f.load({APAC_OPENCODE_GO_API_KEY:'another-fake'}),
    e=>e.code==='OPENCODE_GO_PROFILE_INVALID' && e.profileStage==='unprotect' &&
      !e.message.includes(fakeKey) && !e.message.includes('another-fake'));
});
