'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { profileEnvironment, shellTimeout } = require('../lib/windows-ai-key');
const { loadAstraProfile } = require('../lib/astra-profile');
const fakeKey = require('node:crypto').randomUUID();
const otherKey = require('node:crypto').randomUUID();
test('Windows profile subprocess keeps system/user paths, not keys, sessions or custom modules', () => {
  const safe = profileEnvironment({
    SystemRoot:'C:\\Windows',USERPROFILE:'fixture-user',TEMP:'fixture-temp',APPDATA:'fixture-appdata',
    PATH:'untrusted',PSModulePath:'untrusted',APAC_OPENCODE_GO_API_KEY:fakeKey,SESSION:otherKey
  });
  assert.deepEqual(safe,{
    SystemRoot:'C:\\Windows',WINDIR:'C:\\Windows',USERPROFILE:'fixture-user',
    TEMP:'fixture-temp',APPDATA:'fixture-appdata',
    PSModulePath:'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules'
  });
  assert.ok(shellTimeout>8000 && shellTimeout<=60000);
});
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'apac-astra-profile-test-'));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  return {root, load: (env={}) => loadAstraProfile({root,env}), key:path.join(root,'user-data','astra.key')};
}
test('Astra uses only its private profile; missing never switches to another provider', t => {
  const f=fixture(t);
  const env={APAC_OPENCODE_GO_API_KEY:fakeKey,OPENCLAW_BRAIN_API_KEY:fakeKey};
  assert.equal(f.load(env),undefined);
  fs.mkdirSync(path.dirname(f.key));
  fs.writeFileSync(path.join(f.root,'user-data','opencode-go.key'),fakeKey);
  assert.equal(f.load(env),undefined);
  fs.writeFileSync(f.key,fakeKey);
  assert.throws(()=>f.load(env), e=>e.code==='ASTRA_PROFILE_INVALID' && e.profileStage==='profile' &&
    !Object.keys(e).includes('profileStage') && !e.message.includes(fakeKey));
});
test('Windows Astra initializer securely prompts, creates and rotates a current-user DPAPI file that actually round-trips', {skip:process.platform!=='win32'}, t => {
  const f=fixture(t), tempScripts=path.join(f.root,'dashboard','scripts');
  fs.mkdirSync(tempScripts,{recursive:true});
  const installer=path.join(tempScripts,'set-opencode-go.ps1');
  fs.copyFileSync(path.resolve(__dirname,'../scripts/set-opencode-go.ps1'),installer);
  const exe = path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const ps = [
    '$ErrorActionPreference="Stop"',
    // The only noninteractive stand-in is inside this test, not in the installer.
    'function global:Read-Host { param([string]$Prompt,[switch]$AsSecureString); if(!$AsSecureString){throw "unsafe prompt"}; return (ConvertTo-SecureString -String ([Console]::In.ReadToEnd()) -AsPlainText -Force) }',
    '& $env:APAC_FIXTURE_INSTALLER -Provider astra'
  ].join(';');
  for(const key of [fakeKey,fakeKey+'-rotated']) {
    const res=spawnSync(exe,['-NoProfile','-NoLogo','-NonInteractive','-ExecutionPolicy','Bypass','-Command',ps],
      {env:{...profileEnvironment(),APAC_FIXTURE_INSTALLER:installer},input:key,encoding:'utf8',timeout:shellTimeout,windowsHide:true});
    assert.ok(!((res.stdout||'')+(res.stderr||'')).includes(key));
    assert.equal(res.status,0,res.error?.code==='ETIMEDOUT'?'fixture initializer timed out':'fixture initializer failed');
    assert.ok(!fs.readFileSync(f.key,'utf8').includes(fakeKey));
    let profile;
    try { profile=f.load({APAC_OPENCODE_GO_API_KEY:otherKey}); }
    catch(e) { t.diagnostic('Astra round-trip: '+e.profileStage); throw e; }
    assert.deepEqual({...profile},{enabled:true,baseUrl:'https://responses.example.invalid/v1',model:'your-responses-model',protocol:'responses'});
    assert.equal(profile.apiKey,key);
    assert.ok(Object.isFrozen(profile));
    assert.ok(!JSON.stringify(profile).includes(key));
  }
  assert.deepEqual(fs.readdirSync(path.dirname(f.key)),['astra.key']);
  // Intact magic and length, but a damaged DPAPI integrity check: even a
  // second usable key must not silently redirect this configured profile.
  const sealed=fs.readFileSync(f.key,'ascii');
  fs.writeFileSync(f.key,sealed.slice(0,-1)+(sealed.endsWith('0')?'1':'0'));
  assert.throws(()=>f.load({APAC_OPENCODE_GO_API_KEY:otherKey}),
    e=>e.code==='ASTRA_PROFILE_INVALID' && e.profileStage==='unprotect' &&
      !e.message.includes(fakeKey) && !e.message.includes(otherKey));
});
