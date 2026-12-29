'use strict';
// Release guard, not a replacement for manual review. Never log matched values.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const root = path.resolve(__dirname, '../..');
const manifest = require('../../public-files.json');
const sensitive = [
  /01000000d08c9ddf0115d1118c7a00c04fc297eb[a-f0-9]{96,}/i,
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/,
  /\b(?:oc_sk_|sk-|gh[pousr]_|github_pat_|xox[baprs]-)[a-z0-9_-]{15,}/i,
  /(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[\w-]{35}/,
  /https?:\/\/[^\s/:@]{1,80}:[^\s/@]{4,120}@/i,
  /(?:^|[\s"'=])(?:[A-Z]:[\\/]+Users[\\/]+(?!Public\b)|\/(?:Users|home)\/)[^<>\s/\\]+[/\\]/i,
  /(?:[?&](?:api[_-]?key|token|access_token)=)[A-Za-z0-9_.+-]{15,}/i
];
const assignment = /(?:[\w-]*api[_-]?key|[\w-]*(?:access|api|service)[_-]?token|password|secret)\b['"]?\s*[:=]\s*['"]([A-Za-z0-9._+/@=-]{12,})['"]|\bBearer[ \t]+[A-Za-z0-9._+/=-]{20,}/gi;
const digest = x => createHash('sha256').update(x).digest('hex');
// Review each frame from a disposable synthetic session before updating pins.
const reviewedMedia = Object.freeze({
  "docs/screenshots/overview.png": "d2d6748b7743dfa3dcf19155949cd82abf0e0e6f3a19578b0db78c804d92d1ee",
  "docs/screenshots/paper.png": "2a47d059ebf9143d34ddee51d7647c5783c33ed97f12a0a11a8d0865eea60fdc",
  "docs/screenshots/profit.png": "e7c38a1d3a2e854ef5dff7db72593421536c317d6c06ee74377d3d8e4db258d8",
  "docs/screenshots/walkthrough.gif": "67bfa1635636915fe18811b81609c505751a763f720b77ecbdbf4878f3a5f48c"
});
function isReviewed(name, bytes) {
  return Object.hasOwn(reviewedMedia, name) && Buffer.isBuffer(bytes) &&
    bytes.length <= 2 * 1024 * 1024 && digest(bytes) === reviewedMedia[name];
}
// Explicit mock literals inherited from the upstream unit tests, scoped by path and digest.
const testDigests = {
  "dashboard/test/ai-provider.test.js": [
    "6614250c6e4fa41e848a0a714a072d23e540750443a8cbdf23ee410a6c132405"
  ],
  "dashboard/test/ai-research.test.js": [
    "ecbb802fa1efbd2c87bc3611ee12285034e30c5275dde521fcbad5410459935b"
  ],
  "dashboard/test/decision-routes.test.js": [
    "2fd1b3daea57134b314c89802a3398749bc655b8ad46a52f3f0a800606812be6"
  ],
  "dashboard/test/market-data-source.test.js": [
    "0dd050464e292b48a4270cae59ea4ba2dcb20a39c5e920870a8bcf158fb0ec3f"
  ],
  "dashboard/test/opencode-go-profile.test.js": [
    "abdef433f32a4e84390dc22a3d44778eca38447b658e933e17a336e7cb399268"
  ],
  "dashboard/test/v5-tasks.test.js": [
    "eb202f32851f6823e0964716a028688f32f0b0ffdf7433ed19255cfa84d2b2a0"
  ]
};

function inspect(name, text) {
  const issues = [];
  if (text.includes('\0') || text.includes('\uFFFD')) issues.push('non-text');
  if (sensitive.some(r => r.test(text))) issues.push('private-material');
  for (const m of text.matchAll(assignment)) {
    if (!testDigests[name]?.includes(digest(m[0]))) issues.push('credential-assignment');
  }
  if (name === '.env.example' && /^[ \t]*[A-Z0-9_]*(?:KEY|TOKEN|PASSWORD|SECRET)[ \t]*=[ \t]*\S/m.test(text))
    issues.push('nonempty-template');
  if (name.startsWith('examples/synthetic/') && JSON.parse(text).synthetic !== true)
    issues.push('not-synthetic');
  if (name === 'dashboard/lib/astra-responses.js' &&
      (!text.includes("baseUrl:'https://responses.example.invalid/v1'") || !text.includes("model:'your-responses-model'")))
    issues.push('private-provider');
  return [...new Set(issues)];
}

function validName(name) {
  if (typeof name === 'string' && Object.hasOwn(reviewedMedia, name)) return true;
  if (name === 'packaging/windows/requirements.txt') return true;
  return typeof name === 'string' && /^[\w./-]+$/.test(name) &&
    !name.split('/').some(p => !p || p.endsWith('.') || ['.','..','.git','output','node_modules','data','user-data','.venv','recovery','logs','.cache','dist','build','__pycache__'].includes(p.toLowerCase())) &&
    (/^(?:\.env\.example|\.gitignore|\.gitattributes|\.dockerignore|Dockerfile|LICENSE)$/.test(name) ||
      /\.(?:html|js|md|py|json|css|toml|ps1|cmd|yml)$/.test(name)) &&
    (name === '.env.example' || !/(?:^|\/)\.env|\.(?:key|pem|db|sqlite|p12|bundle|csv|zip|log|dpapi|bak|exe|png|dll)(?:[.-]|$)/i.test(name));
}

function check() {
  if (!Array.isArray(manifest) || new Set(manifest.map(p => p.toLowerCase())).size !== manifest.length ||
      !manifest.every(validName)) throw Error('Invalid public-files.json');
  const problems = [];
  // ZIPs have no Git index. When inside this project's own repository, reject
  // an unexpected tracked path even if a .gitignore rule was bypassed.
  if (fs.existsSync(path.join(root, '.git'))) {
    const git = spawnSync('git',['ls-files','--cached','-z'],{cwd:root,encoding:'utf8',windowsHide:true});
    if (git.status !== 0) throw Error('Cannot read release index');
    const tracked = git.stdout.split('\0').filter(Boolean).sort();
    const clean = spawnSync('git',['diff','--no-ext-diff','--quiet','--'],{cwd:root,windowsHide:true});
    if (clean.status !== 0) problems.push('Unstaged changes: review exactly what the index will publish.');
    if (JSON.stringify(tracked) !== JSON.stringify([...manifest].sort()))
      problems.push('Index differs from public-files.json. Review added/removed files.');
  }
  for (const name of manifest) {
    try {
      let file = root;
      for (const part of name.split('/')) {
        file = path.join(file, part);
        if (fs.lstatSync(file).isSymbolicLink()) throw Error('link');
      }
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.size > 12 * 1024 * 1024) throw Error('unexpected file');
      const bytes = fs.readFileSync(file);
      if (Object.hasOwn(reviewedMedia, name)) {
        if (!isReviewed(name, bytes)) problems.push(name+': unreviewed media');
        continue;
      }
      const text = new TextDecoder('utf-8',{fatal:true}).decode(bytes);
      for (const reason of inspect(name, text)) problems.push(name+': '+reason);
    } catch {
      problems.push(name+': missing or invalid');
    }
  }
  if (problems.length) throw Error(problems.join('\n'));
  return manifest.length;
}

if (require.main === module) {
  try { console.log('Community source checks passed: '+check()+' allowlisted files.'); }
  catch (err) { console.error(err.message); process.exitCode=1; }
}
module.exports={inspect,validName,isReviewed,check};
