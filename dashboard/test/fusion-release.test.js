'use strict';
const assert = require('node:assert/strict');
const { spawn, execFile } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');
const fs = require('node:fs');
const { once } = require('node:events');
const net = require('node:net');
const { randomUUID } = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const { archive } = require('../lib/fusion-archive');
const offline = path.resolve(__dirname, '../public/fusion-offline.html');
const python = require('../lib/runtime-paths').resolvePython(path.resolve(__dirname, '../..'));

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fusion-release-'));
  t.after(() => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.match(path.basename(root), /^fusion-release-[\w-]+$/);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

async function freePort() {
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return String(port);
}

async function withService(t, options, verify) {
  const { start } = require('../server');
  const dataRoot = temporary(t);
  let calls = 0;
  const deny = async () => { calls++; throw Error('unexpected upstream'); };
  const system = await start({ port: 0, dataRoot, dataMode: 'demo', fusionSession: true, legacy: false,
    warmBridge: false, marketDataEnabled: true, autopilotEnabled: true, shadowAutoTick: false, mandateAutoTick: false,
    autopilotAutoTick: false, profitAutoTick: false, aiConfig: { enabled: false }, marketDataFetch: deny,
    aiFetch: deny, autopilotFetch: deny, profitFetch: deny, mandateFetch: deny, ...options });
  const base = 'http://127.0.0.1:' + system.server.address().port;
  try {
    const home = await fetch(base + '/');
    const cookie = home.headers.get('set-cookie').split(';')[0];
    await home.arrayBuffer();
    const session = await fetch(base + '/api/decision/session', { headers: { cookie, Referer: base + '/' } });
    const headers = { cookie, Origin: base, 'Content-Type': 'application/json',
      'X-CSRF-Token': (await session.json()).data.csrfToken };
    const read = async endpoint => {
      const res = await fetch(base + endpoint, { headers });
      assert.equal(res.status, 200, endpoint);
      return (await res.json()).data;
    };
    const write = (endpoint, method = 'POST', body = {}) => fetch(base + endpoint, {
      method, headers: { ...headers, 'Idempotency-Key': randomUUID() }, body: JSON.stringify(body),
    });
    await verify({ system, base, read, write, headers, dataRoot });
    assert.equal(calls, 0, 'no automatic upstream requests');
  } finally {
    await system.stop();
  }
}

test('fusion demo starts empty and all desk reads leave business databases unchanged', async t => {
  // The mandate and autopilot stores have exclusive locks. Probe actual connections
  // instead of opening second handles which cannot inspect their transactions.
  const Database = require('better-sqlite3'), connections = new Set();
  const prepare = Database.prototype.prepare;
  t.mock.method(Database.prototype, 'prepare', function (...args) {
    connections.add(this);
    return prepare.apply(this, args);
  });
  await withService(t, {}, async ({ system, base, read, headers }) => {
    assert.equal(system.ledger.listPlans({ limit: 10 }).length, 0);
    assert.equal(system.paper.getSummary('market-hub:cn'), null);
    assert.deepEqual((await read('/api/health')).fusionPolicy, { readOnly: true, backgroundScheduling: false });
    assert.equal((await read('/api/decision/manage/evidence')).items.length, 0);
    const scan = t.mock.method(system.queue, 'scan');
    const changes = () => [...connections].reduce((n, db) => n + db.prepare('SELECT total_changes()').pluck().get(), 0);
    assert.ok(connections.size >= 10);
    const initial = changes();
    for (const mode of ['cn', 'hk', 'jp', 'kr', 'fusion']) {
      const desk = await read('/api/workspace?mode=' + mode);
      assert.equal(desk.account, null);
      assert.equal(desk.fusionPolicy.readOnly, true);
      assert.equal(desk.plans.length, 0);
    }
    for (const endpoint of ['/api/health', '/api/fusion/summary', '/api/market-data/status', '/api/market-data/catalog?mode=hk',
      '/api/decision-queue', '/api/decision/cockpit?mode=hk', '/api/decision/manage/risk-policy?mode=hk',
      '/api/decision/manage/evidence', '/api/v5/shadow/status', '/api/v5/mandates', '/api/v5/autopilot',
      '/api/v6/profit', '/api/v5/tasks', '/api/bridge/status', '/api/ai/status', '/api/ai/research',
      '/api/workbench/journal', '/api/workbench/watchlist']) await read(endpoint);
    assert.equal((await fetch(base + '/api/workspace?mode=hk', { method: 'HEAD', headers })).status, 200);
    assert.equal(scan.mock.callCount(), 0);
    assert.equal(changes(), initial);
  });
});

test('fusion demo rejects business writes after authentication without bypassing shutdown protection', t =>
  withService(t, {}, async ({ base, headers, read, write }) => {
    for (const [path, method] of [['/api/workbench/journal', 'POST'], ['/api/workbench/watchlist/cn/600000', 'PUT'],
      ['/api/workbench/watchlist/cn/600000', 'DELETE'], ['/api/decision/cockpit/workflows/id/checkpoint', 'PATCH'],
      ['/api/ai/research'], ['/api/market-data/sync'], ['/api/v5/autopilot/accounts'], ['/api/v6/profit'],
      ['/api/paper/orders/confirm'], ['/api/bridge/jobs'], ['/api/system/shutdown', 'DELETE']]) {
      const res = await write(path, method, { content: 'fixture' });
      assert.equal(res.status, 403, path);
      assert.equal((await res.json()).error.code, 'FUSION_READ_ONLY');
    }
    const stopped = await fetch(base + '/api/system/shutdown', { method: 'POST', headers: { ...headers, 'X-CSRF-Token': '' } });
    assert.equal((await stopped.json()).error.code, 'CSRF_REJECTED');
    assert.deepEqual((await read('/api/workbench/journal')).notes, []);
  }));

test('regular demo keeps seeds and writes; authorized isolated live reads never create accounts', async t => {
  await withService(t, { fusionSession: false }, async ({ read, write }) => {
    const desk = await read('/api/workspace?mode=cn');
    assert.equal((await read('/api/health')).fusionPolicy, undefined);
    assert.ok(desk.account && desk.plans.length);
    assert.ok((await read('/api/workspace?mode=jp')).account.valuation);
    assert.equal((await write('/api/workbench/journal', 'POST', { content: 'demo' })).status, 201);
  });
  const aiConfig = { ...require('../lib/astra-responses').ASTRA, apiKey: randomUUID() };
  await withService(t, { dataMode: 'live', aiConfig, marketService: {
    overview: async () => ({ quotes: [] }), quote: async () => { throw Error('unexpected quote'); },
  } },
    async ({ read, write, system }) => {
      const desk = await read('/api/workspace?mode=hk');
      assert.equal(desk.account, null);
      assert.deepEqual((await read('/api/health')).fusionPolicy, { readOnly: false, backgroundScheduling: false });
      assert.equal(system.paper.getSummary('market-hub:hk'), null);
      system.paper.ensureAccount({ accountId: 'market-hub:hk', currency: 'CNY', initialCash: 73500 });
      const existing = system.paper.getSummary('market-hub:hk');
      const valuation = t.mock.method(system.paper, 'valueAccount');
      const restored = await read('/api/workspace?mode=hk');
      assert.equal(restored.account.accountEntityId, existing.accountEntityId);
      assert.equal(restored.account.cash, 73500);
      assert.equal(valuation.mock.callCount(), 0);
      assert.deepEqual(system.paper.getSummary('market-hub:hk'), existing);
      assert.equal((await write('/api/workbench/journal', 'POST', { content: 'live' })).status, 201);
    });
});

test('non-fusion keeps its original account and queue switches independently of fusionAutopilot', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const intervals = t.mock.method(globalThis, 'setInterval');
  for (const enabled of [false, true]) {
    intervals.mock.resetCalls();
    await withService(t, { fusionSession: false, fusionAutopilot: !enabled, autopilotAutoTick: enabled }, async ({ read }) => {
      assert.equal((await read('/api/health')).fusionPolicy, undefined);
      assert.deepEqual(intervals.mock.calls.map(c => c.arguments[1]), enabled ? [10000, 15000] : [15000]);
    });
  }
});

test('Bridge config skips even older dotenv implementations only when explicitly disabled', async t => {
  const env = { PYTHONPATH: path.resolve(__dirname, '../../src'), PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' };
  for (const key of ['SystemRoot', 'PATH', 'TEMP', 'TMP']) if (process.env[key]) env[key] = process.env[key];
  const script = [
    'import os, sys, types',
    'from pathlib import Path',
    'calls = []',
    'sys.modules["dotenv"] = types.SimpleNamespace(load_dotenv=calls.append)',
    'from apac_mcp.shared.config import get_settings',
    'os.environ["PYTHON_DOTENV_DISABLED"] = "1"',
    'get_settings()',
    'assert calls == [], "disabled profile must not access .env"',
    'del os.environ["PYTHON_DOTENV_DISABLED"]',
    'get_settings.cache_clear()',
    'get_settings()',
    'assert calls == [Path.cwd() / ".env"], "legacy profile must still read .env"',
  ].join('\n');
  await promisify(execFile)(python, ['-c', script], { env, cwd: temporary(t), timeout: 10000, windowsHide: true });
});

test('preview accepts autopilot only as an explicit suffix of a dedicated Astra session', async t => {
  const { previewOptions } = require('../scripts/preview-fusion');
  const root = temporary(t), port = await freePort();
  const spy = t.mock.method(require('../lib/astra-profile'), 'loadAstraProfile', () => undefined);
  for (const value of ['', '0', '1023', '65536', '3134', '3135', '3146', '3147', '3151', '03169', '1e4', '0x1234',
    '127.0.0.1', port + '\n', ' ' + port, '+' + port, port + '.0'])
    assert.throws(() => previewOptions([value], root), /端口/);
  for (const args of [[], ['--astra'], ['--astra', port], [port, '--live'], [port, '--astra', '--astra'],
    [port, '--astra', '--data-root'], [port, '--host=0.0.0.0'], [port, '--autopilot'],
    [port, '--autopilot', '--astra'], [port, '--astra', '--autopilot=true'],
    [port, '--astra', '--autopilot', '--autopilot'], ['3134', '--astra', '--autopilot']])
    assert.throws(() => previewOptions(args, root), /端口/);
  assert.equal(spy.mock.callCount(), 0);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('only explicit fusion:auto shares the live root and opts in with a valid private Responses profile', async t => {
  const { previewOptions } = require('../scripts/preview-fusion');
  const { ASTRA } = require('../lib/astra-responses');
  t.mock.method(require('../lib/astra-responses'),'endpointConfigured',()=>true);
  const root = temporary(t), port = await freePort();
  fs.mkdirSync(path.join(root, 'dashboard'));
  const loader = require('../lib/astra-profile');
  const spy = t.mock.method(loader, 'loadAstraProfile', () => undefined);
  const demo = previewOptions([port], root);
  assert.equal(spy.mock.callCount(), 0);
  assert.deepEqual(demo.aiConfig, { enabled: false });
  assert.equal(demo.dataMode, 'demo');
  assert.equal(demo.dataRoot, path.join(root, 'dashboard/output/fusion-preview-' + port));
  const args = [port, '--astra'];
  const autoArgs = [...args, '--autopilot'];
  assert.throws(() => previewOptions(args, root), /Astra/);
  assert.throws(() => previewOptions(autoArgs, root), /Astra/);
  assert.deepEqual(spy.mock.calls[0].arguments, [{ root }]);
  const fake = { ...ASTRA, apiKey: require('node:crypto').randomUUID() };
  for (const invalid of [{ ...fake, model: 'old' }, { ...fake, protocol: 'other' }, { ...fake, baseUrl: 'https://invalid.invalid' },
    { ...fake, enabled: false }, ASTRA, { ...fake, apiKey: ' ' }, { ...fake, apiKey: 42 }]) {
    spy.mock.mockImplementation(() => invalid);
    assert.throws(() => previewOptions(args, root), /Astra/);
    assert.throws(() => previewOptions(autoArgs, root), /Astra/);
  }
  spy.mock.mockImplementation(() => fake);
  const live = previewOptions(args, root);
  assert.equal(live.aiConfig, fake);
  assert.equal(live.dataMode, 'live');
  assert.equal(live.dataRoot, path.join(root, 'dashboard/output/fusion-live-' + port));
  const auto = previewOptions(autoArgs, root);
  assert.deepEqual(auto, { ...live, fusionAutopilot: true });
  assert.equal(require('../package.json').scripts['fusion:auto'], 'node scripts/preview-fusion.js 3189 --astra --autopilot');
  for (const config of [demo, live, auto]) {
    assert.equal(config.fusionAutopilot, config === auto);
    assert.equal(config.port, Number(port));
    for (const name of ['fusionSession', 'warmBridge', 'marketDataEnabled', 'autopilotEnabled']) assert.equal(config[name], true, name);
    for (const name of ['legacy', 'shadowAutoTick', 'mandateAutoTick', 'autopilotAutoTick', 'profitAutoTick'])
      assert.equal(config[name], false, name);
  }
});

test('preview refuses linked output directories and linked database files', async t => {
  const { previewOptions } = require('../scripts/preview-fusion');
  const root = temporary(t), port = await freePort();
  const output = path.join(root, 'dashboard/output');
  const dir = path.join(output, 'fusion-preview-' + port);
  const outside = path.join(root, 'separate');
  fs.mkdirSync(outside);
  fs.mkdirSync(path.join(root, 'dashboard'));
  for (const link of [output, dir, path.join(dir, 'paper_trading.db')]) {
    fs.symlinkSync(outside, link, 'junction');
    assert.throws(() => previewOptions([port], root), /目录/);
    assert.deepEqual(fs.readdirSync(outside), []);
    fs.unlinkSync(link);
    if (link !== path.join(dir, 'paper_trading.db')) fs.mkdirSync(link);
  }
  fs.writeFileSync(path.join(outside, 'sample'), 'fixture');
  fs.linkSync(path.join(outside, 'sample'), path.join(dir, 'paper_trading.db'));
  assert.throws(() => previewOptions([port], root), /目录/);
});

test('only ordinary files are allowed inside the two generated artifact directories', async t => {
  const { previewOptions } = require('../scripts/preview-fusion');
  const root = temporary(t), port = await freePort();
  fs.mkdirSync(path.join(root, 'dashboard'));
  const { dataRoot } = previewOptions([port], root);
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'sample'), 'fixture');
  for (const name of ['decision-evidence', 'bridge-results']) {
    const dir = path.join(dataRoot, name);
    fs.symlinkSync(outside, dir, 'junction');
    assert.throws(() => previewOptions([port], root), /目录/);
    fs.unlinkSync(dir);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'item.json'), '{}');
    assert.equal(previewOptions([port], root).dataRoot, dataRoot);
    const link = path.join(dir, 'linked');
    fs.symlinkSync(outside, link, 'junction');
    assert.throws(() => previewOptions([port], root), /目录/);
    fs.unlinkSync(link);
    fs.linkSync(path.join(outside, 'sample'), link);
    assert.throws(() => previewOptions([port], root), /目录/);
    fs.unlinkSync(link);
  }
  fs.mkdirSync(path.join(dataRoot, 'other'));
  assert.throws(() => previewOptions([port], root), /目录/);
});

test('Windows demo CLI warms the mock Bridge and restarts on the same dedicated root after stop-dashboard', {
  skip: process.platform !== 'win32' || process.env.APAC_AUTOPILOT_BROWSER !== '1', timeout: 100000,
}, async t => {
  const root = temporary(t), port = await freePort(), base = 'http://127.0.0.1:' + port;
  const cwd = path.join(root, 'dashboard');
  // Copy sources only. Never copy a local profile, database, previous output or .env.
  for (const name of ['dashboard/lib', 'dashboard/server', 'dashboard/server.js', 'dashboard/package.json',
    'dashboard/scripts/preview-fusion.js', 'dashboard/public/fusion.html', 'dashboard/stop-dashboard.ps1',
    'examples/synthetic/cross.json', 'src/apac_mcp']) {
    fs.cpSync(path.resolve(__dirname, '../..', name), path.join(root, name), { recursive: true,
      filter: src => fs.lstatSync(src).isDirectory() || /\.(js|py|html|json|ps1)$/.test(src) });
  }
  const env = { NODE_PATH: path.resolve(__dirname, '../node_modules'), APAC_DATA_MODE: 'live',
    APAC_DATA_ROOT: path.join(root, 'forbidden'), PIPIXIA_SESSION_TOKEN: require('node:crypto').randomUUID(),
    PYTHON_EXE: python, PSModulePath: '' };
  for (const key of ['SystemRoot', 'WINDIR', 'PATH', 'TEMP', 'TMP', 'ComSpec', 'SystemDrive', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'])
    if (process.env[key]) env[key] = process.env[key];
  const powershell = path.join(env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const stop = () => promisify(execFile)(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy',
    'Bypass', '-File', path.join(cwd, 'stop-dashboard.ps1'), '-Port', port], { cwd, env, windowsHide: true, timeout: 20000 });
  let previous;
  for (let run = 1; run <= 2; run++) {
    const child = spawn(process.execPath, ['-e', [
      "global.fetch = async () => { process.exitCode = 2; throw Error('upstream disabled'); };",
      "const cp = require('node:child_process'), spawn = cp.spawn;",
      "cp.spawn = (exe, args, opts) => {",
      "  if (args.includes('apac_mcp.bridge_worker') && opts.env.PYTHON_DOTENV_DISABLED !== '1') process.exitCode = 3;",
      "  return spawn(exe, args, opts);",
      "}; require('node:module').runMain();",
    ].join('\n'),
      path.join(cwd, 'scripts/preview-fusion.js'), port], { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const closed = once(child, 'close');
    let logs = '';
    child.stderr.on('data', data => { logs += data; });
    try {
      const ready = once(child.stdout, 'data', { signal: AbortSignal.timeout(12000) });
      const [first] = await Promise.race([ready, closed.then(() => { throw Error('Start ' + run + ': ' + logs); })]);
      assert.ok(first.toString().includes('APAC_WORKBENCH_URL=' + base));
      const home = await fetch(base + '/');
      assert.match(await home.text(), /fusion-data/);
      const cookie = home.headers.get('set-cookie').split(';')[0];
      assert.equal(cookie.split('=')[0], 'apac_fusion_session_' + port);
      assert.ok(!cookie.includes(env.PIPIXIA_SESSION_TOKEN));
      assert.notEqual(cookie, previous);
      previous = cookie;
      const read = async endpoint => (await (await fetch(base + endpoint, { headers: { cookie } })).json()).data;
      assert.equal((await read('/api/ai/status')).configured, false);
      assert.equal((await read('/api/fusion/summary')).version, '6.3');
      let health = await read('/api/health');
      const deadline = Date.now() + 22000;
      while (!health.bridge.started && Date.now() < deadline) {
        await delay(200);
        health = await read('/api/health');
      }
      assert.equal(health.dataMode, 'demo');
      assert.equal(health.bridge.started, true);
      assert.equal(health.bridge.active, 0);
      assert.equal(fs.existsSync(env.APAC_DATA_ROOT), false);
      assert.ok(fs.existsSync(path.join(cwd, 'output/fusion-preview-' + port, 'paper_trading.db')));
      await stop();
      assert.deepEqual(await closed, [0, null]);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    }
  }
});

test('offline build is reproducible and contains every original window, with no external assets', () => {
  const { build } = require('../scripts/build-fusion');
  const html = build();
  assert.ok(html.includes('2017-05-18'));
  assert.ok(!/<script\b[^>]*\bsrc\s*=|<link\b[^>]*rel="stylesheet"|@import\b/i.test(html));
  assert.ok(html.includes("default-src 'none'") && html.includes("connect-src 'none'"));
  assert.ok(!html.includes('/api/v5/autopilot') && !html.includes('/api/ai/research'));
  assert.ok(html === build(), 'builder must not inject timestamps or random values');
  assert.ok(html === fs.readFileSync(offline, 'utf8'), 'regenerate fusion-offline.html');
  const data = JSON.parse(html.match(/<script type="application\/json" id="fusion-data">([\s\S]*?)<\/script>/)[1]);
  assert.deepEqual(data.summary, archive.summary());
  assert.equal(Object.keys(data.windows).length, 64);
  let plans = 0, lots = 0;
  for (const { id, pools } of data.summary.periods) {
    for (const { size, windows } of pools) {
      for (const { start } of windows) {
        const row = data.windows[[id, size, start].join('/')];
        assert.deepEqual(row, archive.window(id, size, start));
        plans += row.decisions.length;
        for (const group of Object.values(row.groups)) lots += group.audit?.lots.length ?? 0;
      }
    }
  }
  assert.deepEqual([plans, lots], [768, 3459]);
});

test('embedded JSON is inert even for malformed markup and literal replacement tokens', t => {
  const { build } = require('../scripts/build-fusion');
  const original = archive.window;
  const issue = '</sCrIpT><script>alert(1)</script>&\u2028\u2029$&$1';
  t.mock.method(archive, 'window', (...args) => ({ ...original(...args), issues: [issue] }));
  const html = build();
  const raw = html.match(/<script type="application\/json" id="fusion-data">([\s\S]*?)<\/script>/)[1];
  assert.ok(!/[<>&\u2028\u2029]/.test(raw));
  assert.deepEqual(JSON.parse(raw).windows['earlier/24/2017-05-18'].issues, [issue]);
});

async function checkValuations(page, base) {
  const held = { version: 2, cash: 73500, positions: [{ market: 'CN', symbol: '600000', shares: 100 }], valuation: null };
  const mark = { accountVersion: 2, equity: 76000, marketValue: 2500, coveragePct: 100, status: 'FRESH' };
  const cases = [
    [held, '—', '—', '—', '—'],
    [{ ...held, positions: [] }, '73,500.00', '0.00', '—', '100.00%'],
    [{ ...held, valuation: mark }, '76,000.00', '2,500.00', '100.00%', '96.71%'],
    [{ ...held, valuation: { ...mark, accountVersion: 1 } }, '—', '—', '—', '—'],
    [{ ...held, cash: null, valuation: mark }, '76,000.00', '2,500.00', '100.00%', '—'],
    [{ ...held, cash: null, valuation: { ...mark, coveragePct: 0 } }, '—', '—', '0.00%', '—'],
    [{ ...held, valuation: { ...mark, status:'PARTIAL', equity:73500, marketValue:0, coveragePct:0 } }, '—', '—', '0.00%', '—'],
    [{ ...held, valuation: { ...mark, status:'PARTIAL', coveragePct:50 } }, '—', '—', '50.00%', '—'],
    [{ ...held, valuation: { ...mark, status:'STALE' } }, '76,000.00', '2,500.00', '100.00%', '96.71%'],
    [{ ...held, cash: null, positions: [] }, '—', '0.00', '—', '—'],
    [{ ...held, positions: null }, '—', '—', '—', '—'],
    [{ ...held, cash: 0, positions: [] }, '0.00', '0.00', '—', '—'],
  ];
  for (const [index, [account, equity, market, coverage, cashShare]] of cases.entries()) {
    await page.route(base + '/api/workspace?*', async route => {
      const response = await route.fetch();
      const json = await response.json();
      json.data.account = account;
      await route.fulfill({ response, json });
    }, { times: 1 });
    await page.goto(base + '/workbench.html?mock=' + index + '#risk', { waitUntil: 'domcontentloaded' });
    await page.locator('#riskPolicyForm').waitFor();
    const metrics = await page.locator('#accountStrip .account-metric, #pageContent .fact-row').evaluateAll(rows =>
      Object.fromEntries(rows.map(row => [row.firstElementChild.innerText, row.querySelector('strong').innerText])));
    const cny = value => value === '—' ? value : value + ' CNY';
    assert.equal(metrics['总权益'], cny(equity), 'risk equity ' + index);
    assert.equal(metrics['仓位市值'], cny(market), 'risk market value ' + index);
    assert.equal(metrics['模拟总权益'], equity);
    assert.equal(metrics['持仓市值'], market);
    assert.equal(metrics['可用现金'], account.cash == null ? '—' : account.cash === 0 ? '0.00' : '73,500.00');
    assert.equal(metrics['估值覆盖率'], coverage);
    assert.equal(metrics['现金占比'], cashShare);
    if (equity === '—' && market === '—') assert.match(metrics['估值状态'], coverage === '—' ? /暂无本版本估值/ : /待核验/);
  }
}

test('classic demo renders missing accounts and missing valuations without inventing balances', {
  timeout: 45000, skip: process.env.APAC_AUTOPILOT_BROWSER !== '1',
}, async t => withService(t, {}, async ({ base }) => {
  const { chromium } = require('playwright-core');
  const browser = await chromium.launch({ executablePath: process.env.APAC_BROWSER_EXE, headless: true,
    args: ['--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-first-run'] });
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    page.setDefaultTimeout(6000);
    const problems = [];
    page.on('pageerror', err => problems.push(err.message));
    await page.route('**/*', route => {
      const req = route.request();
      if (new URL(req.url()).origin === base && req.method() === 'GET') return route.continue();
      problems.push(req.method() + ' ' + req.url());
      return route.abort();
    });
    await page.goto(base + '/workbench.html', { waitUntil: 'domcontentloaded' });
    await page.locator('#accountStrip').getByText('未创建模拟账户').first().waitFor();
    assert.match(await page.locator('#dataStatus').innerText(), /只读/);
    assert.match(await page.locator('#previewNotice').innerText(), /只读.*关闭后台定时/);
    assert.equal(await page.locator('.heading-actions [data-action=create-plan]').isDisabled(), true);
    if (!await page.locator('#nav [data-tab=risk]').isVisible()) await page.locator('#allTools').click();
    await page.locator('#nav [data-tab=risk]').click();
    await page.locator('#riskPolicyForm').waitFor();
    assert.match(await page.locator('#pageContent').innerText(), /未创建模拟账户/);
    assert.equal(await page.locator('#riskPolicyForm button[type=submit]').isDisabled(), true);
    await page.locator('#nav [data-tab=review]').click();
    await page.getByText('暂无模拟成交').first().waitFor();
    assert.equal(await page.locator('#pageError').isVisible(), false);
    await checkValuations(page, base);
    await page.route(base+'/api/workspace?*',async route=>{
      const response=await route.fetch();
      const json=await response.json();
      const order={market:'HK',symbol:'00700',tradeCurrency:'HKD',executionPrice:321.80,side:'BUY',
        shares:100,createdAt:Date.parse('2026-11-17T16:02:00Z')};
      json.data.account={cash:10000,positions:[],orders:[{...order,fees:8.19,fee:4},{...order,fees:0},
        {...order,fee:1.7},{...order,createdAt:null}]};
      await route.fulfill({response,json});
    },{times:1});
    await page.goto(base+'/workbench.html?mock=cost#review');
    const rows=page.locator('.ws-review tbody tr');
    await rows.nth(3).waitFor();
    assert.match(await rows.nth(0).innerText(),/8\.19/);
    assert.match(await rows.nth(0).innerText(),/HKD/);
    assert.match(await rows.nth(0).innerText(),/2026[-\/]11[-\/]18/);
    assert.match(await rows.nth(1).innerText(),/0\.00/);
    assert.match(await rows.nth(2).innerText(),/1\.70/);
    assert.equal(await rows.nth(3).locator('td').last().innerText(),'—');
    assert.deepEqual(problems, []);
  } finally { await browser.close(); }
}));

test('disconnected file: opens both views and renders all 64 windows and all four strategies', {
  timeout: 60000, skip: process.env.APAC_AUTOPILOT_BROWSER !== '1' && 'requires playwright-core and local browser',
}, async t => {
  const { chromium } = require('playwright-core');
  const browser = await chromium.launch({ executablePath: process.env.APAC_BROWSER_EXE, headless: true,
    args: ['--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-first-run'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ offline: true, serviceWorkers: 'block' });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const problems = [];
  page.on('pageerror', err => problems.push(err.message));
  page.on('console', msg => { if (msg.type() === 'error') problems.push(msg.text()); });
  page.on('request', req => {
    if (req.resourceType() !== 'document' || !req.url().startsWith('file:')) problems.push(req.url());
  });
  await page.goto(pathToFileURL(offline).href + '#market-data');
  await page.locator('.summary').waitFor();
  assert.match(await page.locator('#frame').innerText(), /离线历史/);
  assert.match(await page.locator('.summary').innerText(), /980\.28/);
  assert.equal(await page.locator('a[href], script[src], link[rel=stylesheet]').count(), 0);
  assert.equal(await page.evaluate(() => typeof window.FusionLocal), 'undefined');
  await page.locator('[data-act=terminal]:visible').first().click();
  await page.locator('.focusBox [data-act=detail]').click();
  await page.locator('#lots tbody').waitFor();
  await page.reload();
  await page.locator('#plans tbody').waitFor();
  await page.keyboard.press('Escape');
  const counts = await page.evaluate(() => {
    const { summary } = JSON.parse(document.querySelector('#fusion-data').textContent);
    const n = { windows: 0, plans: 0, lots: 0 };
    for (const { id: period, pools } of summary.periods) {
      for (const { size, windows } of pools) {
        for (const { start } of windows) {
          const query = new URLSearchParams({ period, size, start, detail: 1, view: 'terminal' });
          history.replaceState(null, '', '#desk?' + query);
          window.dispatchEvent(new HashChangeEvent('hashchange'));
          if (!document.querySelector('#panelTitle').innerText.includes(start)) throw Error('wrong window ' + start);
          n.windows++;
          n.plans += document.querySelectorAll('#plans tbody tr').length;
          for (const group of ['B', 'S', 'T', 'X']) {
            document.querySelector('#drawer [data-group=' + group + ']').click();
            n.lots += document.querySelectorAll('#lots tbody tr').length;
          }
        }
      }
    }
    return n;
  });
  assert.deepEqual(counts, { windows: 64, plans: 768, lots: 3459 });
  assert.deepEqual(problems, []);
});
