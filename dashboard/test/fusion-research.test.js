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
  for (const file of ['model', 'ui', 'research']) {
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
  const trade = ctx({ start: '2019-03-21', view: 'terminal' }, { code: '00941' });
  const html = popup('detail', trade).html;
  for (const part of ['235.11', '2019-03-28', '2019-03-29', '2019-04-15', '2019-04-23', '2019-04-24',
    '00941', '295.85', '29.70', '价格盈亏', '滑点', '交易费', '10 笔', '5 段']) assert.ok(html.includes(part), part);
  assert.match(html,/显示 1 段/);
  assert.doesNotMatch(html,/2019-04-08/);
  assert.match(popup('detail', ctx({ group:'S' })).html, /只改选股/);
  assert.match(popup('detail', ctx({}, { detail:null, error:'读取失败' })).html, /重试/);
});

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
