'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { archive } = require('../lib/fusion-archive');
const summary = archive.summary();

function load() {
  const window = {};
  const sandbox = vm.createContext({ window, URLSearchParams });
  for (const file of ['model', 'review', 'ui', 'research']) {
    const src = path.resolve(__dirname, '../public/js/fusion', file + '.js');
    assert.ok(fs.existsSync(src), file + ' browser view is required');
    vm.runInContext(fs.readFileSync(src, 'utf8'), sandbox, { filename: src });
  }
  const ctx = (state = {}, extra = {}) => {
    const s = window.FusionModel.derive(summary, state);
    return { ...s, summary, offline: false, health: { dataMode: 'demo', features: [] },
      detail: s.current && archive.window(s.period.id, s.pool.size, s.current.start), ...extra };
  };
  return { ctx, ...window.FusionResearch, ui: window.FusionUI };
}

test('overview keeps the main and three-way comparison populations distinct', () => {
  const { ctx, render, popup } = load();
  const html = render(ctx());
  for (const part of ['980.28', '0.980%', '2.58%', '1.046%', '2.399%', '2.105%', '深入复盘', '0.426%', '0.726%', '合成行情']) {
    assert.ok(html.includes(part), part);
  }
  assert.match(html, /16\s*\/\s*17/);
  assert.match(html, /15\s*\/\s*17/);
  assert.equal((html.match(/class="col /g) || []).length, 17);
  const single = ctx({ period: 'diagnostic' });
  single.stats.common = single.stats.common.slice(0,1);
  single.stats.canAssessCommon = false;
  assert.match(popup('common', single).html, /单例|仅有 1 窗/);
});

test('filtered navigation is explained and resettable outside any collapsed window list', () => {
  const { ctx, render } = load();
  for (const view of ['overview','terminal']) {
    for (const [filter,title] of [['loss','亏损'],['gap','缺口']]) {
      const visible = render(ctx({view, filter})).replace(/<details[\s\S]*?<\/details>/g,'');
      assert.ok(visible.includes('仅浏览' + title));
      assert.match(visible, /筛选不改变统计/);
      assert.match(visible, /data-filter="all"[^>]*>清除筛选/);
    }
    assert.doesNotMatch(render(ctx({view, filter:'all'})), /清除筛选/);
  }
});

test('show settled amounts separately from triggers and distinguish no trades from an unavailable sample', () => {
  const { ctx, render, popup } = load();
  const target = popup('detail', ctx({ start: '2017-05-18' })).html;
  for (const value of ['104,787.44', '104,801.71', '2017-08-11', '未达标']) assert.ok(target.includes(value), value);
  assert.match(render(ctx({ start: '2019-06-28' })), /0\.00/);
  const empty = ctx({ view: 'terminal', filter: 'gap', size: 12 });
  assert.match(render(empty), /无匹配窗口/);
  assert.doesNotMatch(render(empty), /NaN|undefined|Infinity/);
  const gap = ctx({ start: '2020-07-16' });
  assert.match(popup('detail', gap).html, /缺口/);
  assert.doesNotMatch(render(gap), /18\.55/);
  const missing = structuredClone(ctx());
  Object.assign(missing.detail.groups.X, { state:'RUNNING', complete:false, audit:null });
  const html = popup('detail', missing).html;
  assert.match(html, /未结算/);
  assert.doesNotMatch(html, /4,801\.71|104,801\.71/);
});

test('detail joins actual targets and FIFO slices by group; never replaces a decision with a fill', () => {
  const { ctx, popup } = load();
  const trade = ctx({ start: '2019-03-21', view: 'terminal', detail:true, code:'00941' });
  const html = popup('detail', trade).html;
  for (const part of ['235.11', '2019-03-28', '2019-03-29', '2019-04-15', '2019-04-23', '2019-04-24',
    '00941', '295.85', '29.70', '价格盈亏', '滑点', '交易费', '10 笔', '5 段']) assert.ok(html.includes(part), part);
  assert.match(html,/显示 1 段/);
  assert.doesNotMatch(html,/2019-04-08/);
  assert.match(popup('detail', ctx({ group:'S' })).html, /只改选股/);
  assert.match(popup('detail', ctx({}, { detail:null, error:'读取失败' })).html, /重试/);
});

test('detail separates whole-window amounts and all code contributions from the filtered subtotal', () => {
  const { ctx, popup } = load();
  const details = filters => popup('detail', ctx({ start:'2019-03-21', detail:true, ...filters })).html;
  const selected = details({ code:'00941' });
  assert.match(details({ size:12 }), /\+12\.21/);
  const top = selected.split('id="plans"')[0];
  for (const part of ['整窗', '核对一致', '港元', '-32.77', '134.89', '67.45', '-235.11',
    '10 笔成交', '5 段配对', '1 段费后转亏', 'data-act="lots"']) assert.ok(top.includes(part), part);
  const lots = selected.split('id="lots"')[1];
  for (const part of ['00941', '-295.85', '其他代码', '+60.74', '筛选小计', 'data-act="flip"',
    'data-act="csv"', 'data-act="json"', 'data-act="copy"']) assert.ok(lots.includes(part), part);
  const flipped = details({ flip:true }).split('id="lots"')[1];
  assert.match(flipped, /data-act="flip"[^>]*aria-pressed="true"/);
  for (const part of ['费后转亏', '+33.53', '30.03', '15.01', '45.04', '-11.51']) assert.ok(flipped.includes(part), part);
  assert.deepEqual([...flipped.matchAll(/<tr[^>]*><td>(\d{5})<\/td>/g)].map(m => m[1]), ['00001']);
  assert.doesNotMatch(flipped, /data-act="csv"[^>]*disabled/);
  const none = details({ flip:true, code:'00941' }).split('id="lots"')[1];
  assert.match(none, /没有匹配/);
  assert.match(none, /data-act="clearLots"/);
  assert.match(none, /data-act="csv"[^>]*disabled/);
  assert.match(none, /其他代码[\s\S]*\+60\.74/);
  assert.doesNotMatch(none, /<tbody>|本组无成交/);
});

test('detail explains discrepancies, unavailable evidence and zero fills; only gaps retain unverified raw rows', () => {
  const { ctx, popup } = load();
  for (const [status, modify, explanation] of [
    ['invalid', g => { g.audit.lots[0].netPnl += 3; }, /第 1 段 · 净损益[\s\S]*lots\[0\]\.netPnl[\s\S]*-3\.00/],
    ['invalid', g => { g.pnl -= 2; }, /整组结算 · 净额[\s\S]*group\.pnl[\s\S]*\+2\.00/],
    ['missing', g => { delete g.audit.lots[0].qty; }, /第 1 段：缺少配对字段 数量/],
    ['missing', g => { delete g.audit.summary; }, /缺少/],
    ['unsettled', g => { g.state = 'RUNNING'; }, /未结算/],
    ['gap', g => { g.audit.lots[0].buyOpen = null; }, /缺少买入或卖出开盘参考价/],
    ['empty', () => {}, /本组无成交/],
  ]) {
    const c = structuredClone(ctx({ detail:true, start:status === 'empty' ? '2019-06-28' : '2019-03-21' }));
    modify(c.detail.groups.X);
    const html = popup('detail', c).html;
    assert.match(html, explanation);
    assert.match(html, /data-act="csv"[^>]*disabled/);
    assert.match(html, /data-act="json"/);
    assert.doesNotMatch(html, /核对一致|data-act="json"[^>]*disabled|data-act="flip"|NaN|undefined|qty/);
    if (status === 'unsettled') assert.equal(html.match(/本组尚未结算/g).length, 1);
    if (status !== 'gap') assert.doesNotMatch(html.split('id="lots"')[1], /<tbody>/);
  }
  const gap = ctx({ detail:true, start:'2020-07-16' });
  const html = popup('detail', gap).html.split('id="lots"')[1];
  assert.match(html, /原始.*未核验|未核验.*原始/);
  assert.equal(html.match(/<tr[^>]*><td>/g).length, gap.detail.groups.X.audit.lots.length);
  assert.doesNotMatch(html, /data-code=|筛选小计/);
  const loading = popup('detail', ctx({ detail:true }, { detail:null })).html;
  assert.doesNotMatch(loading, /data-act="(csv|json|copy)"/);
});

test('comparison keeps failed active groups unverified when another tab is selected', () => {
  const { ctx, popup } = load();
  const c = structuredClone(ctx({ detail:true, start:'2019-03-21', group:'S' }));
  c.detail.groups.X.audit.lots[0].netPnl += 2;
  c.detail.groups.B.audit.summary.fees += 1;
  const html = popup('detail',c).html;
  for (const name of ['组合策略','原版策略']) {
    const cells = html.split('<td>' + name + '</td>')[1].split('</tr>')[0];
    assert.match(cells, /<td>—<\/td><td>—<\/td>.*<td>核对异常<\/td>/);
  }
  for (const name of ['只改选股','只改时机','等权持有','02800 盈富基金']) {
    const cells = html.split('<td>' + name + '</td>')[1].split('</tr>')[0];
    assert.match(cells,/<td>完整<\/td>/);
  }
});

test('missing plan evidence and issues do not hide verified trades or break the terminal preview', () => {
  const { ctx, popup, render } = load();
  for (const damage of [
    rows => { rows[0] = null; },
    rows => { delete rows[0].targets.X; },
    rows => { delete rows[0].stopped; },
  ]) {
    const c = structuredClone(ctx({ detail:true, view:'terminal', start:'2019-03-21' }));
    damage(c.detail.decisions);
    c.detail.comparable = false;
    delete c.detail.issues;
    delete c.current.issues;
    assert.match(render(c),/调仓计划证据不足/);
    assert.doesNotThrow(() => popup('gaps',c));
    const html = popup('detail',c).html;
    assert.match(html,/调仓计划证据不足/);
    assert.match(html,/核对一致[\s\S]*-235\.11[\s\S]*data-act="json"/);
    assert.doesNotMatch(html,/data-act="csv"[^>]*disabled/);
  }
});

function embeddedPage(url, row, size = 24, pageSummary = summary, filters = { code:'00001', flip:true }) {
  const start = row.start, key = 'earlier/' + size + '/' + start;
  const data = JSON.stringify({ summary:pageSummary, windows:{ [key]:row } });
  const hash = require('../public/js/fusion/model').toHash({ detail:true, size, start, ...filters });
  const location = new URL(url + '?private=ignore' + hash);
  const hosted = location.protocol !== 'file:';
  if (hosted) { location.username = 'reader'; location.password = 'demo'; }
  const handlers = {}, notice = {}, field = { isConnected:true };
  const control = { focus() {}, scrollIntoView() {} };
  const downloads = [];
  const drawer = {
    append() {},
    addEventListener() {}, removeAttribute() {}, showModal() { this.open = true; },
    querySelector: selector => selector === '#exportNotice' ? notice : control,
  };
  const nodes = { '#fusion-data':{ textContent:data }, '#frame':{ contains:() => false },
    '#drawer':drawer, '#copyText':field };
  const document = { body:{dataset:{}}, documentElement:{dataset:{}},
    createElement:() => ({ click() { downloads.push({ name:this.download, blob:this.href }); }, remove() {} }),
    querySelector:selector => nodes[selector], addEventListener:(type,fn) => { handlers[type] = fn; } };
  const window = { location, addEventListener() {} };
  let copied;
  const clipboard = { writeText:async value => { copied = value; } };
  const browser = vm.createContext({ window, document, location, navigator:{clipboard}, URLSearchParams, AbortController,
    Blob, URL:{ createObjectURL:blob => blob, revokeObjectURL() {} }, setTimeout:fn => fn() });
  for (const file of ['model','review','ui','research','app']) {
    const src = path.resolve(__dirname, '../public/js/fusion', file + '.js');
    vm.runInContext(fs.readFileSync(src, 'utf8'), browser, {filename:src});
  }
  return { handlers, drawer, notice, hosted, hash, downloads, get copied() { return copied; } };
}

test('embedded reviews block inconsistent codes and early empty settlements, retaining diagnostic JSON', async () => {
  for (const [start, code, change, reason] of [
    ['2019-03-21', '00941', g => { g.audit.lots.at(-1).symbol = '00016'; }, /代码.*不一致/],
    ['2019-03-21', '00941', g => { g.audit.lots[1].symbol = '00012'; }, /代码.*不一致/],
    ['2019-06-28', null, g => { g.settledOn = '2019-06-27'; }, /结算日期/],
  ]) {
    const row = structuredClone(archive.window('earlier',24,start));
    change(row.groups.X);
    const { drawer, handlers, downloads, notice } = embeddedPage('file:///demo/fusion-offline.html',row,24,summary,{code});
    const html = drawer.innerHTML;
    assert.match(html, reason);
    assert.match(html, /data-act="csv"[^>]*disabled/);
    assert.match(html, /诊断 JSON/);
    assert.doesNotMatch(html.split('id="lots"')[1], /<tbody>|筛选小计/);
    for (const name of ['只改选股','只改时机','原版策略']) {
      assert.match(html.split('<td>' + name + '</td>')[1].split('</tr>')[0], /<td>完整<\/td>/);
    }
    const click = act => handlers.click({target:{closest:() => ({dataset:{act}, matches:() => false})}});
    click('csv');
    assert.equal(downloads.length, 0);
    assert.match(notice.textContent, /无法导出 CSV/);
    click('json');
    assert.equal(downloads.length, 1);
    const diagnostic = JSON.parse(await downloads[0].blob.text());
    assert.equal(diagnostic.filters.code, code);
    assert.equal(diagnostic.review.status, 'invalid');
    assert.match(diagnostic.review.reason, reason);
    assert.deepEqual(diagnostic.review.rows, []);
  }
});

test('embedded data stays offline while the clipboard follows the page protocol, not the data source', async () => {
  for (const url of ['file:///demo/fusion-offline.html', 'http://localhost:8010/demo/view.html',
    'https://example.invalid/demo/view.html']) {
    const browser = embeddedPage(url, archive.window('earlier',24,'2019-03-21'));
    const { handlers, drawer, notice, hosted, hash } = browser;
    const button = { dataset:{act:'copy'}, matches:() => false };
    handlers.click({target:{closest:() => button}});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(browser.copied, (hosted ? url : '') + hash);
    assert.ok(drawer.innerHTML.includes(hosted ? '复制链接' : '复制片段'));
    assert.equal(drawer.innerHTML.includes('同一文件'), !hosted);
    assert.equal(notice.textContent, hosted ? '已复制复盘链接。' : '已复制离线片段。');
  }
});

test('reject a matching date from the opposite pool, but keep diagnostics for an altered active group', () => {
  const open = (row,size) => embeddedPage('file:///demo/fusion-offline.html', row, size).drawer.innerHTML;
  for (const [size,other] of [[12,24],[24,12]]) {
    const stale = archive.window('earlier',other,'2019-03-21');
    const rejected = open(stale,size);
    assert.match(rejected, /窗口详情读取失败/);
    assert.doesNotMatch(rejected, /data-act="(csv|json|copy)"|id="lots"/);
    const row = structuredClone(archive.window('earlier',size,'2019-03-21'));
    row.groups.X.pnl += 1;
    assert.match(open(row,size), /核对异常[\s\S]*诊断 JSON/);
    const { fillCount } = row.groups.C;
    delete row.groups.C.fillCount;
    assert.match(open(row,size), /核对异常[\s\S]*诊断 JSON/);
    row.groups.C.fillCount = fillCount;
    row.groups.C.pnl += 1;
    assert.match(open(row,size), /核对异常[\s\S]*诊断 JSON/);
    delete row.groups.C.pnl;
    assert.match(open(row,size), /核对异常[\s\S]*诊断 JSON/);
  }
});

for (const [scenario, change] of [
  ['missing control pnl', row => { delete row.groups.C.pnl; }],
  ['null control pnl', row => { row.groups.C.pnl = null; }],
  ['control pnl matching the requested pool', (row, current) => { row.groups.C.pnl = current.pnl; }],
  ['control fills matching the requested pool', (row, current) => { row.groups.C.fillCount = current.fillCount; }],
  ['equal control pnl in both summaries', (row, current) => { current.pnl = row.groups.C.pnl; }],
  ['missing control', row => { delete row.groups.C; }],
  ['no distinguishing control values', (row, current) => {
    current.pnl = row.groups.C.pnl;
    delete row.groups.C.fillCount;
  }],
]) {
  test('reject same-date cross-pool details with ' + scenario, () => {
    for (const [size,other] of [[12,24],[24,12]]) {
      const pageSummary = structuredClone(summary);
      const pools = pageSummary.periods.find(p => p.id === 'earlier').pools;
      const row = structuredClone(archive.window('earlier',other,'2019-03-21'));
      const current = pools.find(p => p.size === size).windows.find(w => w.start === row.start);
      change(row, current.groups.C);
      const html = embeddedPage('file:///demo/fusion-offline.html', row, size, pageSummary).drawer.innerHTML;
      assert.match(html, /窗口详情读取失败/, scenario);
      assert.doesNotMatch(html, /data-act="(csv|json|copy)"|id="lots"/);
    }
  });
}

test('avoid executable data, fake live labels or links in a standalone file', () => {
  const { ctx, render, popup, ui } = load();
  const hostile = '"><img src=x onerror=alert(1)>';
  const snapshot = structuredClone(ctx({}, {offline:true}));
  snapshot.current.issues.push(hostile);
  const html = render(snapshot) + popup('gaps', snapshot).html +
    ui.modal(hostile, ui.searchResults([{title:hostile, meta:hostile}],0));
  assert.doesNotMatch(html, /<img|href="\/|实时行情|data-nav="classic"/);
  assert.match(html, /&lt;img/);
  assert.match(html, /离线/);
  assert.ok(!ui.navItems(ctx()).some(item=>item.href==='/profit.html'));
  assert.ok(ui.navItems(ctx({}, {health:{features:['adaptive-profit-lab-v1']}})).some(item=>item.href==='/profit.html'));
});
