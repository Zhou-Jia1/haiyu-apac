'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');

// A cold Windows runner needs the current user's profile and temp directories
// to initialise PowerShell. Never inherit credentials, user modules or PATH.
function profileEnvironment(env = process.env) {
  const output = {SystemRoot:env.SystemRoot, WINDIR:env.SystemRoot};
  for (const name of ['SystemDrive','USERPROFILE','APPDATA','LOCALAPPDATA','ProgramData','TEMP','TMP']) {
    if (env[name]) output[name] = env[name];
  }
  output.PSModulePath = path.win32.join(env.SystemRoot,'System32','WindowsPowerShell','v1.0','Modules');
  return output;
}
const shellTimeout = 45000;

function withKey(metadata,key,invalid) {
  if (typeof key !== 'string' || !key.length || key.length > 4096 || /[^\x21-\x7e]/.test(key)) throw invalid();
  // Known consumers access config.apiKey directly. JSON, spread and ordinary
  // inspection of the config expose the provider metadata only.
  return Object.freeze(Object.defineProperty({...metadata},'apiKey',{value:key}));
}
// Only constant code is on the child command line. stdin carries DPAPI
// ciphertext; stdout is a private pipe consumed by this loader and never logged.
const unprotect = [
  "$ErrorActionPreference='Stop'",
  '$secure=$null;$ptr=[IntPtr]::Zero;$chars=$null;$bytes=$null',
  'try {',
  '  $secure=ConvertTo-SecureString -String ([Console]::In.ReadToEnd())',
  '  $ptr=[Runtime.InteropServices.Marshal]::SecureStringToGlobalAllocUnicode($secure)',
  '  $chars=[char[]]::new($secure.Length)',
  '  [Runtime.InteropServices.Marshal]::Copy($ptr,$chars,0,$chars.Length)',
  '  $bytes=[Text.Encoding]::UTF8.GetBytes($chars)',
  '  [Console]::OpenStandardOutput().Write($bytes,0,$bytes.Length)',
  '} catch { exit 1 } finally {',
  '  if ($ptr -ne [IntPtr]::Zero){[Runtime.InteropServices.Marshal]::ZeroFreeGlobalAllocUnicode($ptr)}',
  '  if ($null -ne $chars){[Array]::Clear($chars,0,$chars.Length)}',
  '  if ($null -ne $bytes){[Array]::Clear($bytes,0,$bytes.Length)}',
  '  if ($null -ne $secure){$secure.Dispose()}',
  '}',
].join('\n');

function loadPrivateProfile({root,name,metadata,invalid,envKey}) {
  const activate = key => withKey(metadata,key,invalid);
  if (!['opencode-go','astra'].includes(name)) throw invalid();
  let stage = 'profile';
  try {
    const dir = path.join(root,'user-data'), file = path.join(dir,name+'.key');
    const directory = fs.lstatSync(dir,{throwIfNoEntry:false});
    if (directory && (!directory.isDirectory() || directory.isSymbolicLink())) throw invalid();
    const stored = directory && fs.lstatSync(file,{throwIfNoEntry:false});
    if (!stored) {
      return envKey === undefined || envKey === '' ? undefined : activate(envKey);
    }
    if (process.platform !== 'win32' || !stored.isFile() || stored.isSymbolicLink() ||
        stored.size < 40 || stored.size > 65536) throw invalid();
    const cipher = fs.readFileSync(file,'utf8').trim();
    // Windows ConvertFrom-SecureString without -Key produces hexadecimal
    // CurrentUser DPAPI data, not plaintext or a portable AES envelope.
    if (cipher.length%2 || !/^01000000d08c9ddf0115d1118c7a00c04fc297eb[\da-f]+$/i.test(cipher)) throw invalid();
    const systemRoot = process.env.SystemRoot;
    const powershell = path.join(systemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
    stage = 'start';
    const r = spawnSync(powershell,['-NoLogo','-NoProfile','-NonInteractive','-Command',unprotect],{
      env:profileEnvironment(),input:cipher,timeout:shellTimeout,maxBuffer:16384,windowsHide:true,
    });
    try {
      if (r.error?.code === 'ETIMEDOUT') stage = 'timeout';
      else if (!r.error) stage = 'unprotect';
      if (r.status !== 0 || r.error || !r.stdout) throw invalid();
      stage = 'validate';
      return activate(r.stdout.toString('utf8'));
    } finally {r.stdout?.fill(0);r.stderr?.fill(0);}
  } catch {
    // Only a fixed phase label is available to local diagnostics. Do not
    // forward paths, command lines, output, secrets or raw exceptions.
    throw Object.defineProperty(invalid(),'profileStage',{value:stage});
  }
}
module.exports={loadPrivateProfile,profileEnvironment,shellTimeout};
