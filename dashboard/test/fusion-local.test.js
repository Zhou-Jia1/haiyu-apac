'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { archive } = require('../lib/fusion-archive');

const publicDir = path.join(__dirname, '../public');
const localPath = path.join(publicDir, 'js/fusion/local.js');
const features = ['market-data-center', 'research', 'evidence', 'autonomous-paper-v1', 'goal-mandate-v1'];
const health = { dataMode: 'live', features, bridge: { lifecycle: 'running', workers: [{ ready: true }] } };
const root = '/api/v5/autopilot';
const mandates = '/api/v5/mandates';
const provider = { host: 'gateway.example', model: 'your-responses-model', protocol: 'responses' };
const at = Date.UTC(2026, 8, 1, 9, 30);
const hostile = '<img src=x onerror="window.injected=true">';

test('本机入口仅接受本机能力声明，离线没有入口', () => {
  const window = {};
  vm.runInNewContext(fs.readFileSync(localPath, 'utf8'), { window });
  const items = ctx => Array.from(window.FusionLocal.navItems(ctx), item => item[1]);
  assert.deepEqual(items({ health, offline: true }), []);
  for (const title of ['行情质量', '情报与 AI', '模拟账户', '系统状态']) assert.ok(items({ health }).includes(title));
  for (const value of [null, { features: [] }]) assert.deepEqual(items({ health: value }), ['系统状态']);
  for (const feature of ['goal-mandate-v1', 'autonomous-paper-v1'])
    assert.deepEqual(items({ health: { features: [feature] } }), ['模拟账户', '系统状态']);
});

function account(id, targetPct) {
  const auth = { scheduled: true, allowMarket: true, allowPaid: true, provider, dailyLimit: 1, totalLimit: 50 };
  return {
    id, dataMode: 'live', state: 'RUNNING', policy: { mode: 'hk', currency: 'HKD', lossPct: 5 },
    cash: 10250.5, auth, used: { today: 0, total: 7 },
    goal: {
      id: 'goal_' + id, config: { targetPct, endDate: '2026-09-30' }, frozenAuth: { ...auth, totalLimit: 8 },
      book: { orders: [{ symbol: '00700', status: 'PENDING', side: 'BUY', qty: 70, filledQty: 0, reason: 'RISK_LOCKED' }] },
    },
    rounds: [{ goalId: 'goal_' + id, day: '2026-09-01', status: 'NO_PROPOSAL', reason: 'CALL_BUDGET_EXHAUSTED' }],
  };
}

// Intercept the entire origin, including the HTML. No service, server environment or user ledger is needed.
async function fixture(t, capabilities = features) {
  const { chromium } = require('playwright-core');
  const browser = await chromium.launch({ headless: true, executablePath: process.env.APAC_BROWSER_EXE,
    args: ['--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-first-run'] });
  t.after(() => browser.close());
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 840 }, serviceWorkers: 'block' });
  const base = 'http://127.0.0.1:49189';
  const fixtures = new Map([['/api/health', { ...health, features: capabilities }], ['/api/fusion/summary', archive.summary()]]);
  const errors = [], requests = [];
  await ctx.route('**/*', async route => {
    const req = route.request(), u = new URL(req.url());
    if (req.method() === 'GET' && u.origin === base) {
      if (/^\/(fusion\.html|css\/(fusion|decision|overview|asset-chart)\.css|js\/fusion\/(model|review|ui|research|app|local)\.js|js\/decision\/(shell|account|record|evidence|chart|overview)\.js)$/.test(u.pathname))
        return route.fulfill({ path: path.join(publicDir, u.pathname) });
      if (fixtures.has(u.pathname)) {
        requests.push(u.pathname + u.search);
        const result = fixtures.get(u.pathname);
        const data = typeof result === 'function' ? await result(u.searchParams) : result;
        if (!data) return route.fulfill({ status: 503, json: { ok: false } });
        return route.fulfill({ json: { ok: true, data } });
      }
    }
    errors.push(req.method() + ' ' + req.url());
    return route.abort();
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(5000);
  page.on('pageerror', error => errors.push(error.message));
  const panel = page.getByRole('dialog');
  const open = async name => {
    if (await panel.isVisible()) await page.keyboard.press('Escape');
    if (page.viewportSize().width <= 1000) await page.getByRole('button', { name: '导航', exact: true }).click();
    await page.getByRole('button', { name, exact: true }).click();
    await panel.getByRole('heading', { name, exact: true }).waitFor();
  };
  const check = async (...terms) => {
    for (const term of terms) await panel.getByText(term).first().waitFor();
    assert.equal(await panel.locator('img,script,iframe').count(), 0);
    assert.equal(await page.evaluate(() => window.injected), undefined);
    assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth && document.documentElement.scrollWidth <= innerWidth));
    assert.deepEqual(errors, []);
  };
  await page.goto(base + '/fusion.html');
  await page.locator('.summary').waitFor();
  assert.deepEqual(requests.slice().sort(), ['/api/fusion/summary', '/api/health']);
  return { fixtures, page, panel, requests, open, check };
}

const browser = { timeout: 60000, skip: process.env.APAC_AUTOPILOT_BROWSER !== '1' ? 'requires Playwright and Edge' : false };

test('本机模拟账户按需只读：冻结额度、委托与风控，拒绝乱序和串户', browser, async t => {
  const { fixtures, page, panel, requests, open, check } = await fixture(t, ['autonomous-paper-v1']);
  const first = account('auto_first', 19), second = account('auto_second', 8);
  const desk = { enabled: true, dataMode: 'live', provider: { ...provider, configured: true }, accounts: [first, second] };
  fixtures.set(root, desk);
  let release;
  const slow = new Promise(resolve => { release = resolve; });
  // Deliberately allow a late fetch to finish: cancellation alone must not be the only guard.
  await page.evaluate(() => {
    const original = window.fetch;
    window.fetch = (url, opts) => {
      if (!url.endsWith('/auto_first')) return original(url, opts);
      window.delayed = original(url, { ...opts, signal: undefined });
      return window.delayed;
    };
  });
  fixtures.set(root + '/accounts/auto_first', () => slow);
  fixtures.set(root + '/accounts/auto_second', { account: second });
  await open('模拟账户');
  await panel.getByRole('button', { name: /auto_first/ }).click();
  await page.waitForFunction(() => document.querySelector('dialog').innerText.includes('正在读取'));
  await panel.getByRole('button', { name: /auto_second/ }).click();
  await check(/8\.00%/, /7 \/ 8/, /0 \/ 1/, /已授权/, /待成交/, /禁止新增风险/, /模型调用额度用尽/);
  release({ account: first });
  await page.evaluate(async () => {
    await window.delayed;
    await new Promise(resolve => requestAnimationFrame(resolve));
  });
  assert.doesNotMatch(await panel.innerText(), /19\.00%/);
  assert.ok(requests.includes(root + '/accounts/auto_first'));
  assert.equal(await panel.locator('a[href="/autopilot.html"]').count(), 1);
  assert.ok(!page.url().includes('auto_second'));
  assert.doesNotMatch(await page.evaluate(() => JSON.stringify(localStorage)), /auto_second/);
  fixtures.set(root + '/accounts/auto_first', { account: second });
  await panel.getByRole('button', { name: /auto_first/ }).click();
  await check(/账户.*不匹配/);
  assert.doesNotMatch(await panel.innerText(), /8\.00%/);
  second.auth = { ...second.auth, quotaMode: 'unlimited', dailyLimit: null, totalLimit: null };
  second.callPolicy = { mode: 'unlimited', dailyLimit: null, totalLimit: null };
  second.used = { today: 1, total: 103 };
  await panel.getByRole('button', { name: /auto_second/ }).click();
  const usage = /不设次数上限 · 今日已用 1 次 · 累计已用 103 次/;
  await check(usage, /同一交易日.*日线/, /模型调用额度用尽/);
  assert.doesNotMatch(await panel.innerText(), /有效限额|剩余次数|∞/);
  await page.setViewportSize({ width: 320, height: 760 });
  await check(usage);
  second.state = 'EXIT_PENDING';
  second.goal.frozenAuth.provider = { ...provider, model: 'previous-model' };
  await panel.getByRole('button', { name: /auto_second/ }).click();
  await panel.locator('#local-account').getByText(/退出中/).waitFor();
  const exiting = await panel.locator('#local-account').innerText();
  assert.match(exiting, usage);
  assert.doesNotMatch(exiting, /身份.*不一致/);
  second.state = 'RUNNING';
  second.goal.frozenAuth.provider = provider;
  second.callPolicy = { mode: 'invalid', dailyLimit: null, totalLimit: null };
  await panel.getByRole('button', { name: /auto_second/ }).click();
  await check(/待核对|待核验|授权无效/);
  assert.doesNotMatch(await panel.innerText(), /不设次数上限/);
  delete second.callPolicy;
  second.used = { today: 0, total: 7 };
  second.auth = { ...first.auth };
  second.auth.allowPaid = false;
  second.auth.totalLimit = 0;
  second.auth.dailyLimit = 0;
  await panel.getByRole('button', { name: /auto_second/ }).click();
  await check(/7 \/ 0/, /未授权/);
  second.state = 'SETTLED';
  second.auth = { ...first.auth };
  await panel.getByRole('button', { name: /auto_second/ }).click();
  await check(/7 \/ 50/);
  for (const width of [320, 375, 768, 1024, 1280, 1440]) {
    await page.setViewportSize({ width, height: 760 });
    await check(/7 \/ 50/);
  }
  fixtures.set(root, { ...desk, accounts: [] });
  await open('模拟账户');
  await check(/暂无模拟账户/);
  assert.doesNotMatch(await panel.innerText(), /10,250|100,000/);
  fixtures.set(root, { enabled: false });
  await open('模拟账户');
  await check(/未启用/);
});

function mandate(id, symbol, targetPct) {
  const config = { mode: 'hk', symbols: [symbol], currency: 'HKD', capital: 40000, endDate: '2027-11-30', targetPct, lossPct: 4 };
  const item = { id, config, state: 'RUNNING', scheduled: true };
  const task = { ...item, auth: { allowPaid: true, dailyLimit: 1, totalLimit: 12, scheduled: true, provider },
    used: { today: 1, total: 6 }, rounds: [{ day: '2026-11-27', at, status: 'NO_PROPOSAL', reason: 'NO_NEW_MARKET_DAY' }],
    book: { orders: [{ symbol, side: 'SELL', qty: 10, filledQty: 0, status: 'PENDING', reason: 'OPEN_TURNOVER_LIMIT' }] } };
  return { item, task };
}

test('只启用独立目标时可核对本任务的授权、轮次、未成交与拒绝原因', browser, async t => {
  const { fixtures, page, panel, requests, open, check } = await fixture(t, ['goal-mandate-v1']);
  const { item, task } = mandate('mandate_live', '09988', 11);
  const path = mandates + '/' + item.id;
  fixtures.set(mandates, { enabled: true, dataMode: 'live', tasks: [item], provider: { ...provider, configured: true } });
  fixtures.set(path, { task });
  fixtures.set(path + '/round/2026-11-27', { round: { ...task.rounds[0], reportedModel: hostile } });
  await page.setViewportSize({ width: 320, height: 720 });
  await open('模拟账户');
  await check(/独立目标任务/, /11\.00%/, /2027-11-30/, /运行中/);
  assert.deepEqual(requests.slice(2), [mandates]);
  assert.equal(await panel.locator('a[href="/autopilot.html"]').count(), 0);
  assert.equal(await panel.locator('a[href="/workbench.html#mandates"]').count(), 1);
  await panel.getByRole('button', { name: /09988/ }).click();
  await check(/6 \/ 12/, /1 \/ 1/, /已授权/, /待成交/, /受换手限制/, /没有新交易日/);
  assert.deepEqual(requests.slice(2), [mandates, path]);
  await panel.getByRole('button', { name: /2026-11-27/ }).click();
  await check(hostile);
  assert.deepEqual(requests.slice(2), [mandates, path, path + '/round/2026-11-27']);
  assert.ok(!page.url().includes(item.id));
  assert.doesNotMatch(await page.evaluate(() => JSON.stringify(localStorage)), /mandate_live/);
  task.auth.allowPaid = false;
  task.state = 'PAUSED';
  await panel.getByRole('button', { name: /09988/ }).click();
  await check(/未授权/, /6 \/ 0/, /已暂停/);
  assert.match(await panel.getByRole('button', { name: /09988/ }).innerText(), /已暂停/);
  assert.ok(!(await panel.innerText()).includes(hostile));
});

test('独立目标和自动托管分区降级，切换任务时抛弃旧轮次、拒绝错配', browser, async t => {
  const { fixtures, page, panel, requests, open, check } = await fixture(t);
  const a = mandate('mandate_a', '09988', 11), b = mandate('mandate_b', '01299', 7);
  const desk = { enabled: true, dataMode: 'live', tasks: [a.item, b.item], provider: { ...provider, configured: true } };
  const auto = account('auto_other', 8);
  fixtures.set(root, { enabled: true, dataMode: 'live', accounts: [auto] });
  fixtures.set(root + '/accounts/auto_other', { account: auto });
  fixtures.set(mandates, null);
  await open('模拟账户');
  await check(/独立目标任务读取失败/, /auto_other/);
  await panel.getByRole('button', { name: /auto_other/ }).click();
  await check(/7 \/ 8/);
  fixtures.set(root, null);
  fixtures.set(mandates, desk);
  fixtures.set(mandates + '/mandate_a', { task: a.task });
  fixtures.set(mandates + '/mandate_b', { task: b.task });
  const delayedPath = mandates + '/mandate_a/round/2026-11-27';
  let release;
  const slow = new Promise(resolve => { release = resolve; });
  fixtures.set(delayedPath, () => slow);
  await open('模拟账户');
  await check(/模拟账户读取失败/, /09988/);
  await panel.getByRole('button', { name: /09988/ }).click();
  const sent = page.waitForRequest(req => req.url().endsWith(delayedPath));
  try {
    await panel.getByRole('button', { name: /2026-11-27/ }).click();
    await sent;
    await panel.getByRole('button', { name: /01299/ }).click();
    await check(/mandate_b/, /6 \/ 12/);
  } finally { release({ round: { ...a.task.rounds[0], reportedModel: 'OBSOLETE' } }); }
  fixtures.set(mandates + '/mandate_b/round/2026-11-27', { round: { day: '2026-11-28', reportedModel: 'WRONG' } });
  await panel.getByRole('button', { name: /2026-11-27/ }).click();
  await check(/轮次.*不匹配/);
  assert.doesNotMatch(await panel.innerText(), /OBSOLETE|WRONG/);
  fixtures.set(mandates + '/mandate_a', { task: b.task });
  await panel.getByRole('button', { name: /09988/ }).click();
  await check(/任务.*不匹配/);
  assert.doesNotMatch(await panel.innerText(), /6 \/ 12/);
  fixtures.set(mandates, { ...desk, tasks: [] });
  await open('模拟账户');
  await check(/暂无独立目标任务/);
  assert.ok(requests.includes(delayedPath));
});

test('行情质量：归档和本地快照分开，只有选择标的才读详情', browser, async t => {
  const { fixtures, page, panel, requests, open, check } = await fixture(t);
  const market = '/api/market-data/';
  const instrument = { mode: 'hk', symbol: '00700', name: hostile };
  fixtures.set(market + 'status', { enabled: true, dataMode: 'live', metrics: { inFlight: 0 } });
  fixtures.set(market + 'catalog', { items: [instrument], total: 1, offset: 0 });
  fixtures.set(market + 'detail', params => {
    assert.equal(params.get('mode'), 'hk');
    assert.equal(params.get('symbol'), '00700');
    return { instrument, quote: { price: 12.75, currency: 'HKD', freshness: 'STALE', source: '样本行情', capturedAt: at },
      attempts: { history: { ok: false, code: 'HISTORY_INVALID', message: hostile } } };
  });
  await page.setViewportSize({ width: 320, height: 730 });
  await open('行情质量');
  await check(/16 \/ 17/, /15 \/ 17/, hostile);
  assert.ok(!requests.some(path => path.startsWith(market + 'detail')));
  await panel.getByRole('button', { name: /00700/ }).click();
  await check(/12\.75/, /过期/, /样本行情/, /HISTORY_INVALID/);
  assert.equal(await panel.locator('a[href="/workbench.html#market-data"]').count(), 1);
  fixtures.set(market + 'status', null);
  await open('行情质量');
  await check(/读取失败/, hostile);
  await panel.getByRole('button', { name: /缺口/ }).click();
  await check(/窗口覆盖与缺口/, /2017-05-18/);
});

test('AI 情报：核对研究与证据身份、过期、失败和无记录，证据独立降级', browser, async t => {
  const { fixtures, panel, open, check } = await fixture(t);
  const entry = {
    id: 'analysis_1', mode: 'hk', symbol: '00700', model: provider.model, generatedAt: at, evidenceId: 'e_1',
    analysis: { summary: hostile, invalidation: ['样本失效条件'] },
    facts: { quote: { source: '来源甲', quality: 'DELAYED', capturedAt: at, stale: true }, history: { asOf: '2026-08-31' } },
  };
  const evidence = { id: 'e_1', sourceRef: 'ai:analysis_1', sourceKind: 'MODEL', mode: 'hk',
    state: 'EXPIRED', validUntil: at, capturedAt: at - 3600000, qualityStatus: 'AI_UNVERIFIED', coverageBps: 5000 };
  const ledger = '/api/decision/manage/evidence';
  fixtures.set('/api/ai/research', { items: [entry] });
  fixtures.set(ledger, { items: [evidence] });
  await open('情报与 AI');
  await check(hostile, /观点不是事实/, /来源甲/, /DELAYED/, /已过期/, /AI_UNVERIFIED/, /50\.00%/, /样本失效条件/);
  assert.equal(await panel.locator('a[href="/workbench.html#openclaw"]').count(), 1);
  fixtures.set(ledger, { items: [{ ...evidence, sourceRef: 'ai:other', qualityStatus: 'WRONG_RECORD' }] });
  await open('情报与 AI');
  await check(hostile, /未匹配/);
  assert.doesNotMatch(await panel.innerText(), /WRONG_RECORD/);
  fixtures.set(ledger, { items: [], nextOffset: 100 });
  fixtures.set(ledger + '/e_1', { evidence: { ...evidence, state: 'REVOKED' } });
  await open('情报与 AI');
  await panel.getByRole('button', { name: /单独核对/ }).click();
  await check(/已撤销/);
  fixtures.set(ledger, null);
  await open('情报与 AI');
  await check(hostile, /证据.*读取失败/);
  fixtures.set('/api/ai/research', { items: [] });
  await open('情报与 AI');
  await check(/暂无.*研究/);
});

test('系统状态：功能入口、预览写入限制、后台调度与模型授权互不混淆', browser, async t => {
  const { fixtures, page, panel, open, check } = await fixture(t, ['autonomous-paper-v1', 'goal-mandate-v1']);
  await open('系统状态');
  assert.doesNotMatch(await panel.innerText(), /后台定时推进|独立演示只读|按任务授权调用/);
  for (const readOnly of [true, false]) {
    fixtures.set('/api/health', {
      ...health, dataMode: readOnly ? 'demo' : 'live', features: ['autonomous-paper-v1', 'goal-mandate-v1'],
      fusionPolicy: { readOnly, backgroundScheduling: false },
    });
    await page.reload();
    await page.locator('.summary').waitFor();
    await open('系统状态');
    await check(/自动托管入口/, /独立目标任务入口/, /后台定时推进/);
    const body = await panel.innerText();
    assert.match(body, /后台定时推进\s*已关闭/);
    assert.match(body, readOnly ? /独立演示只读/ : /按任务授权调用/);
    assert.doesNotMatch(body, readOnly ? /按任务授权调用/ : /独立演示只读/);
  }
});

test('只开启托管调度时，标明适用范围、休市和下一检查条件，不混淆独立任务', browser, async t => {
  const { fixtures, page, panel, open, check } = await fixture(t, ['autonomous-paper-v1']);
  const fusionPolicy = { readOnly: false, backgroundScheduling: true, scheduledDesks: ['autopilot'] };
  fixtures.set('/api/health', { ...health, features: ['autonomous-paper-v1'], fusionPolicy });
  const entry = account('auto_fixture', 8);
  entry.rounds = [{ goalId: entry.goal.id, day: '2026-12-13', status: 'SKIPPED', reason: 'MARKET_CLOSED' }];
  fixtures.set(root, { enabled: true, accounts: [entry], provider: { ...provider, configured: true }, fusionPolicy });
  fixtures.set(root + '/accounts/' + entry.id, { account: entry });
  await page.reload();
  await page.locator('.summary').waitFor();
  await page.setViewportSize({ width: 375, height: 812 });
  await open('系统状态');
  await check(/仅模拟托管/, /交易日.*18:30/, /独立目标.*收益验证.*关闭/);
  await open('模拟账户');
  await panel.getByRole('button', { name: /auto_fixture/ }).click();
  await check(/仅模拟托管/, /休市/, /未派发/);
  assert.doesNotMatch(await panel.innerText(), /MARKET_CLOSED/);
});

test('系统状态：目录、配置与当前实例推理独立，失联及未启用不发探测请求', browser, async t => {
  const { fixtures, page, panel, requests, open, check } = await fixture(t);
  const status = '/api/ai/status';
  const config = { enabled: true, configured: true, endpointHost: provider.host, model: provider.model,
    protocol: provider.protocol, availableModels: [provider.model], modelsCheckedAt: at, verified: false };
  fixtures.set(status, config);
  await open('系统状态');
  await check(/Bridge/, /运行中/, /第三方网关/, /无法独立核实上游版本/, /your-responses-model/, /Responses/, /已列出/, /未验证/);
  assert.match(await panel.innerText(), /Bridge（页面载入时）/);
  fixtures.set(status, { ...config, availableModels: Array(100).fill('another'), configuredModelListed: true });
  await open('系统状态');
  await check(/已列出/, /未验证/);
  fixtures.set(status, { ...config, lastAttemptAt: at, lastError: { httpStatus: 502, message: hostile } });
  await open('系统状态');
  await check(/HTTP 502/, /失败/, hostile);
  fixtures.set(status, { ...config, verified: true, lastAttemptAt: at, lastSuccessAt: at + 350 });
  await open('系统状态');
  await check(/推理.*已验证|已验证.*推理/);
  fixtures.set(status, { enabled: true, configured: false });
  await open('系统状态');
  await check(/未配置/);
  fixtures.set(status, null);
  await open('系统状态');
  await check(/读取失败/, /运行中/);
  for (const value of [{ ...health, features: [] }, null]) {
    fixtures.set('/api/health', value);
    const before = requests.length;
    await page.reload();
    await page.locator('.summary').waitFor();
    assert.equal(await page.getByRole('button', { name: '模拟账户' }).count(), 0);
    await open('系统状态');
    await check(value ? /未启用/ : /未连接/);
    assert.deepEqual(requests.slice(before).sort(), ['/api/fusion/summary', '/api/health']);
  }
});
