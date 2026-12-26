'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {layersPage} = require('../lib/profit-layers-page');

const words = html => html.replace(/<style[\s\S]*?<\/style>|<[^>]*>/g,' ').replace(/\s+/g,' ').trim();
function fixture() {
  const group = returnPct => ({
    state:'SETTLED', complete:true, usable:true, signalDays:37, gapCount:0,
    returnPct, pnl:returnPct*1000, drawdownPct:6.79, exposurePct:22.51, turnoverPct:171.5,
    fillCount:9, fees:171.5, slippage:85.75, stressReturnPct:-3.07,
    topSymbol:'00992', topPnl:755, restPnl:returnPct*1000-755,
    trigger:{reason:'TARGET', date:'2022-07-08', day:'2022-07-11'}, settledOn:'2022-07-12',
  });
  const groups = {L0:group(-4.12), L1:group(-3.41), L2:group(1.21), L3:group(1.56),
    L4:group(-2.34), C:group(-7.66), D:group(-5.89)};
  const window = {start:'2022-05-16', end:'2022-08-09', asOf:'2022-08-10', days:60, groups,
    comparable:true, deltaPct:1.78, issues:[]};
  const base = {positive:0, met:0, medianReturnPct:-4.12, worstDrawdownPct:6.79, stressPositive:0, stressPaired:1};
  const candidate = {...base, medianReturnPct:-2.34};
  const main = {from:'L0', to:'L4', paired:1, wins:1, ties:0, losses:0, cashTies:0, medianDeltaPct:1.78, base, candidate};
  const steps = [1,2,3,4].map(i=>({...main, from:'L'+(i-1), to:'L'+i,
    medianDeltaPct:groups['L'+i].returnPct - groups['L'+(i-1)].returnPct}));
  const source = {name:'公开日线', start:'2022-01-03', end:'2023-12-29', coverage:.9783, availableSymbols:11,
    errors:{'00011':'INVALID_INSTRUMENT'}, missing:{'00006':['2022-01-03','2023-12-29']},
    quarantine:{'00003':['2022-04-01']}, offCalendar:{'00005':['2022-02-01']}, notes:['日线核验说明']};
  const pool = {size:12, source, symbols:['00992'], digest:'sample-hash', tailDays:9, matchesOriginal:null,
    summary:{total:1, common:1, main, steps}, windows:[window]};
  return {version:'6.2', policy:{capital:85000, feeBps:9, slippageBps:3, targetPct:7, lossPct:12},
    periods:[{id:'holdout', days:489, pools:[pool]}]};
}

test('holdout leads without mutating input; pools and adjacent comparisons retain their own denominators',()=>{
  const data = fixture(), pool = data.periods[0].pools[0], s = pool.summary;
  s.total = 6;
  Object.assign(s.steps[1], {paired:5, wins:2, ties:2, losses:1, cashTies:1,
    candidate:{...s.main.candidate, positive:3, met:2, stressPositive:2, stressPaired:4}});
  data.periods[0].pools.push({...pool, size:24, source:{...pool.source, availableSymbols:23}});
  data.periods.unshift({id:'diagnostic', days:726, pools:[{...pool, matchesOriginal:false}]});
  const before = structuredClone(data), html = layersPage(data), report = words(html);
  assert.deepEqual(data,before);
  assert.equal(html,layersPage(data));
  assert.match(report,/留出期.*489.*12 只.*可用 11 只.*24 只.*可用 23 只.*诊断期.*726/);
  assert.match(report,/主比较.*L4 − L0.*1 \/ 6.*\+1\.78.*百分点/);
  assert.match(report,/五组共同可比.*1 \/ 6/);
  assert.match(report,/L1 − L0.*L2 − L1.*5 \/ 6.*\+4\.62.*2 胜.*2 平.*1 负.*现金平局 1.*盈利.*3 \/ 5.*达标.*2 \/ 5.*双倍成本.*2 \/ 4.*L3 − L2.*L4 − L3/);
  assert.match(report,/校验值不一致/);
  assert.equal(html.match(/<details class="window">/g).length,3);
});

test('window audit separates net gain, relative outperformance and settlement, with both references',()=>{
  const report = words(layersPage(fixture()));
  assert.match(report,/-4\.12%.*-2\.34%.*\+1\.78.*仍亏损/);
  assert.match(report,/结算达标.*0 \/ 1/);
  for (const value of ['有效信号日','37','-3.41%','+1.21%','+1.56%','C 等权','D 02800','-7.66%','-5.89%',
    '-2,340.00','6.79%','22.51%','171.50%','171.50','85.75','-3.07%','00992','-3,095.00',
    '止盈触发','2022-07-08','2022-07-11','2022-07-12','2022-08-10',
    '85,000.00','9 个基点','3 个基点','7.00%','12.00%','每日风控','不复利','不代表未来收益','选样偏差',
    '97.83%','日线核验说明','00011','证券类别未通过校验','INVALID_INSTRUMENT','00006','00003','00005','sample-hash']) {
    assert.ok(report.includes(value),'missing '+value);
  }
  assert.match(report,/尾部.*9.*不计/);
  assert.match(report,/00006.*2022-01-03.*2023-12-29/);
});

test('no-signal, missing and unsettled data are not zeroes or wins; empty samples do not rank',()=>{
  const data = fixture(), pool = data.periods[0].pools[0], w = pool.windows[0];
  w.comparable = false;
  w.groups.C = w.groups.D = null;
  Object.assign(w.groups.L0,{usable:false, signalDays:0});
  Object.assign(w.groups.L4,{state:'EXITING', complete:false, usable:false, gapCount:2, exposurePct:null});
  w.issues = ['结算缺价，暂无共同终点'];
  for (const c of [pool.summary.main,...pool.summary.steps]) c.paired = 0;
  const report = words(layersPage(data));
  assert.match(report,/无可比窗口.*不可比.*结算缺价，暂无共同终点/);
  assert.match(report,/无信号/);
  assert.match(report,/未清算/);
  assert.doesNotMatch(report,/\+1\.78|\+4\.62|NaN|Infinity|undefined|null|仍亏损|0 \/ 0/);
  pool.windows = [];
  pool.summary.total = 0;
  assert.match(words(layersPage(data)),/没有完整窗口/);
  const blank = layersPage({version:'6.2', policy:{}, periods:[]});
  assert.match(blank,/^<!doctype html>/i);
  assert.match(words(blank),/暂无.*样本/);
});

test('both sides holding cash is not a profitable trade; a missing reference does not break a valid pair',()=>{
  const data = fixture(), pool = data.periods[0].pools[0], w = pool.windows[0];
  w.groups.D = null;
  w.issues = ['缺市场代理'];
  assert.match(words(layersPage(data)),/\+1\.78.*缺市场代理/);
  w.deltaPct = 0;
  for (const g of [w.groups.L0,w.groups.L4]) Object.assign(g,{fillCount:0,returnPct:0,pnl:0});
  Object.assign(pool.summary.main,{wins:0,ties:1,cashTies:1,medianDeltaPct:0});
  assert.match(words(layersPage(data)),/0 胜.*1 平.*0 负.*现金平局 1.*双方均未成交/);
});

test('idle windows explain the scheduled rebalances separately for each inactive group',()=>{
  const data = fixture(), w = data.periods[0].pools[0].windows[0];
  assert.doesNotMatch(words(layersPage(data)),/零成交原因/);
  w.groups.L0.fillCount = w.groups.L4.fillCount = 0;
  w.idle = {
    L0:{insufficient:1, highRisk:2, noWeight:3, noForecast:4, proposed:0, other:2},
    L4:{insufficient:0, highRisk:0, noWeight:0, noForecast:9, proposed:3, other:0},
  };
  const report = words(layersPage(data));
  assert.match(report,/零成交原因.*L0.*状态不足 1 次.*高风险 2 次.*无正权重 3 次.*无过线预测 4 次.*其他 2 次/);
  assert.match(report,/零成交原因.*L4.*无过线预测 9 次.*有目标但无成交 3 次/);
  assert.doesNotMatch(report,/其他 0 次|有目标但无成交 0 次/);
});

test('preserve the sign of tiny returns without showing sub-cent cash residue as a gain or loss',()=>{
  const data = fixture(), g = data.periods[0].pools[0].windows[0].groups.L3;
  Object.assign(g,{returnPct:0.000476, stressReturnPct:-0.001257, restPnl:-2.08e-11});
  const report = words(layersPage(data));
  assert.match(report,/\+0\.00048%/);
  assert.match(report,/-0\.0013%/);
  assert.doesNotMatch(report,/[-+]0\.00(?!\d)|e-11/);
});

test('only static markup, with a default-deny CSP and escaped audit text',()=>{
  const data = fixture(), pool = data.periods[0].pools[0], w = pool.windows[0];
  const unsafe = '<img src=x onerror="bad()"> & </style><script>';
  data.version = w.groups.L2.topSymbol = pool.digest = pool.source.name = unsafe;
  w.issues.push(unsafe);
  pool.source.notes.push(unsafe);
  pool.source.missing[unsafe] = [unsafe];
  const html = layersPage(data);
  assert.match(html,/Content-Security-Policy.*default-src 'none'/);
  assert.match(html,/@media print/);
  assert.doesNotMatch(html,/<(?:script|img|iframe|form|input|button|link|a)\b|\bfetch\s*\(|url\s*\(/i);
  assert.ok(html.split('&lt;img src=x onerror=&quot;bad()&quot;&gt; &amp; &lt;/style&gt;&lt;script&gt;').length>=9);
});
