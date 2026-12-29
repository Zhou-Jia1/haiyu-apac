'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const pkg=require('../package.json');
const lock=require('../package-lock.json');
const source=relative=>fs.readFileSync(path.join(__dirname,'..',relative),'utf8');

const manifest = require('../../public-files.json');
const {validName, inspect, isReviewed} = require('../scripts/check-community');
test('the documented synthetic walkthrough agrees with the FIFO ledger', () => {
  const { reconcile } = require('../../examples/reconcile');
  assert.deepEqual(reconcile(), {
    synthetic: true, fills: 10, fifoLots: 5, grossHKD: -32.77,
    costsHKD: 202.34, netHKD: -235.11, symbol00941HKD: -295.85
  });
});
test('only the reviewed screenshots and animation can enter the community package', () => {
  for (const name of ['overview.png', 'paper.png', 'profit.png', 'walkthrough.gif']) {
    const file = 'docs/screenshots/' + name;
    const data = fs.readFileSync(path.join(__dirname, '../..', file));
    assert.equal(validName(file), true);
    assert.equal(isReviewed(file, data), true);
    assert.equal(isReviewed(file, Buffer.concat([data, Buffer.from('extra')])), false);
    assert.equal(validName('docs/unreviewed/' + name), false);
  }
  assert.equal(validName('docs/screenshots/private.png'), false);
  assert.equal(validName('docs/screenshots/new.gif'), false);
  assert.equal(validName('packaging/windows/other.txt'), false);
});
test('community distribution: defaults to an offline demo, live adapters need explicit configuration',()=>{
  assert.equal(pkg.name,lock.name);
  assert.equal(pkg.license,'ISC');
  assert.equal(pkg.version,lock.packages[''].version);
  assert.equal(pkg.scripts.start,'node scripts/preview-fusion.js 3188');
  assert.equal(pkg.scripts['fusion:demo'],pkg.scripts.start);
  assert.equal(pkg.scripts['fusion:auto'],'node scripts/preview-fusion.js 3189 --astra --autopilot');
  assert.equal(pkg.scripts['fusion:live'],'node scripts/preview-fusion.js 3189 --astra');
  assert.equal(pkg.scripts['fusion:build'],'node scripts/build-fusion.js');
  assert.match(source('../README.md'),/合成行情/);
  assert.match(source('../LICENSE'),/ISC License/);
  const {ASTRA,endpointConfigured} = require('../lib/astra-responses');
  if (ASTRA.baseUrl.endsWith('.invalid/v1')) {
    assert.equal(endpointConfigured(),false);
    assert.throws(()=>require('../scripts/preview-fusion').previewOptions(['3189','--astra'],'unused'),/未配置/);
  }
});
test('public archive includes all workspaces and reproducible demo reports',()=>{
  const files=['LICENSE','README.md','SECURITY.md','CONTRIBUTING.md','THIRD_PARTY.md','docs/research.md',
    'dashboard/scripts/community-samples.js','dashboard/scripts/build-reports.js','dashboard/scripts/check-community.js',
    'dashboard/lib/autopilot-quota.js','dashboard/lib/fusion-archive.js','dashboard/public/fusion-offline.html',
    ...['history','cadence','layers','cross'].map(name=>'examples/synthetic/'+name+'.json'),
    ...['overview','asset-chart','decision','workspaces','desks'].map(name=>'dashboard/public/css/'+name+'.css'),
    ...fs.readdirSync(path.join(__dirname,'../public/js/decision')).map(name=>'dashboard/public/js/decision/'+name),
    ...['account','browser','chart','classic','guardrails','record','workspaces'].map(name=>'dashboard/test/decision-'+name+'.test.js')];
  assert.ok(manifest.every(validName));
  for (const file of files) {
    assert.ok(manifest.includes(file),file);
    assert.ok(fs.statSync(path.resolve(__dirname,'../..',file)).isFile(),file);
  }
  for(const name of ['cadence','layers','cross','history'])assert.equal(require('../../examples/synthetic/'+name+'.json').synthetic,true);
});
test('release guard rejects private files, raw data, nonempty key templates and secret-like strings',()=>{
  for(const name of ['.env','dashboard/.env.local','user-data/x.key','dashboard/data/sample.db','a/../x','C:/x','logs/secret.log','DaTa/history.json','private.xlsx','demo.zip','raw.parquet'])assert.equal(validName(name),false,name);
  assert.ok(inspect('foo.js','sk-'+'x'.repeat(40)).length);
  assert.ok(inspect('foo.js','oc_'+'sk_'+'z'.repeat(40)).length);
  assert.ok(inspect('.env.example','API_KEY='+'x'.repeat(7)).length);
  assert.ok(inspect('examples/synthetic/cross.json','{}').length);
  assert.deepEqual(inspect('.env.example','API_KEY=\n'),[]);
});

test('Windows shortcuts use the community port and the same read-only entry as npm start',()=>{
  const launch=source('start-dashboard.cmd'),stop=source('stop-dashboard.cmd');
  assert.match(launch,/call npm\.cmd start/);
  assert.match(stop,/-Port 3188/);
  assert.doesNotMatch(launch+stop,/start-dashboard\.ps1|Bypass|3134|--astra/i);
  assert.match(source('stop-dashboard.ps1'),/fusionPolicy\.readOnly/);
});

test('paper demo uses a separate writable directory and does not enable any scheduled desks',t=>{
  const base=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'haiyu-paper-'));
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
  fs.mkdirSync(path.join(base,'dashboard'));
  const {paperOptions}=require('../scripts/preview-autopilot');
  const p=paperOptions('3191',base);
  assert.equal(pkg.scripts['paper:demo'],'node scripts/preview-autopilot.js 3191');
  assert.equal(p.dataRoot,path.join(base,'dashboard','output','autopilot-preview-3191'));
  assert.equal(p.dataMode,'demo');
  assert.equal(p.autopilotPreviewSession,true);
  assert.equal(p.aiConfig.enabled,false);
  for(const key of ['legacy','warmBridge','autopilotAutoTick','profitAutoTick','shadowAutoTick','mandateAutoTick'])
    assert.equal(p[key],false,key);
  assert.throws(()=>paperOptions('3134',base));
});
