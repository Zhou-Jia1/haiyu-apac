'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {reportPage} = require('../lib/profit-cadence-page');

function fixture() {
  const group = returnPct => ({
    returnPct, pnl:returnPct * 1000, drawdownPct:7.03, exposurePct:32, turnoverPct:131,
    fillCount:7, fees:131, slippage:65.5, holdingDays:2.05, stressReturnPct:-4.01,
    topSymbol:'00992', topPnl:755, restPnl:returnPct * 1000 - 755,
    state:'SETTLED', gapCount:0, complete:true,
  });
  const phases = [-1.27, -2, 6.79, -5.36, 1.83].map(group);
  const w = {
    start:'2026-08-06', end:'2026-12-04', asOf:'2026-12-11', days:85, comparable:true,
    issues:[], B:group(-3.31), B5:phases[0], C:group(-9.68), D:group(-13.64),
    phases, deltaPct:2.04, forecast:{n:123, brier:0.2531, maePct:3.12},
  };
  const source = {name:'公开日线', start:'2024-01-02', end:w.asOf, coverage:0.9876, notes:['非复权']};
  const summary = {
    total:1, paired:1, wins:1, positiveB:0, positiveB5:0, medianDeltaPct:2.04,
    worstDrawdownB:7.03, worstDrawdownB5:7.03, phaseWins:[1,1,1,0,1], phasePaired:[1,1,1,1,1],
  };
  return {
    version:'6.1', asOf:w.asOf,
    policy:{capital:100000, feeBps:10, slippageBps:5, targetPct:8, lossPct:10},
    short:{digest:'short-sha', source, windows:[w]},
    pools:[{size:12, digest:'archive-sha', source, tailDays:17, symbols:['00992'], windows:[{...w,days:60}], summary}],
  };
}

const words = html => html.replace(/<style[\s\S]*?<\/style>|<[^>]*>/g, ' ').replace(/\s+/g,' ').trim();

test('count the settled main phase only, not a high-water mark, alternate offset or incomplete window',()=>{
  const data=fixture();
  const w=data.pools[0].windows[0];
  w.B5.trigger={reason:'TARGET'};
  w.phases[2].returnPct=10;
  data.pools[0].windows.push({...w,comparable:false,B5:{...w.B5,returnPct:11}});
  assert.match(words(reportPage(data)),/B5 结算达标\s*（8\.00%） 0 \/ 1/);
  w.B5.returnPct=8;
  assert.match(words(reportPage(data)),/B5 结算达标\s*（8\.00%） 1 \/ 1/);
});

test('report is standalone, read-only and escapes the entire input, including source and issue text', () => {
  const data = fixture();
  const unsafe = '<img src=x onerror="bad()"> & </style><script>';
  data.short.source.notes.push(unsafe);
  data.short.windows[0].issues.push(unsafe);
  data.short.windows[0].B.topSymbol = unsafe;
  data.pools[0].digest = unsafe;
  const html = reportPage(data);
  assert.match(html, /^<!doctype html>[\s\S]*<html lang="zh-CN">[\s\S]*<\/html>\s*$/i);
  assert.match(html, /@media print/);
  assert.match(html, /<details[ >]/);
  assert.doesNotMatch(html, /<(?:script|img|iframe|form|input|button|link|a)\b|\bfetch\s*\(|url\s*\(/i);
  assert.ok(html.split('&lt;img src=x onerror=&quot;bad()&quot;&gt; &amp; &lt;/style&gt;&lt;script&gt;').length >= 5);
  assert.equal(reportPage(data), html);
});

test('primary phase compared net of costs; positive spread is not a profit or AI claim', () => {
  const report = words(reportPage(fixture()));
  assert.match(report, /B5.*跑赢 B.*1\s*\/\s*1/);
  assert.match(report, /B5 盈利.*0\s*\/\s*1/);
  assert.match(report, /-3\.31%.*-1\.27%.*\+2\.04/);
  assert.match(report, /-1,270\.00/);
  assert.match(report, /仍亏损/);
  assert.match(report, /不.*AI.*收益/);
  assert.match(report, /不复利/);
  for (const value of ['-9.68%', '-13.64%', '7.03%', '32.00%', '131.00%', '65.50', '2.05',
    '-4.01%', '00992', '-2,025.00', '123', '0.2531', '0.25', '3.12%', '98.76%', 'archive-sha']) {
    assert.ok(report.includes(value), 'missing ' + value);
  }
  assert.match(report, /尾部.*17.*不计/);
});

test('all five offsets, in preset order, with their own valid denominators', () => {
  const data = fixture();
  data.pools[0].summary.phasePaired = [1,1,1,0,1];
  const report = words(reportPage(data));
  assert.match(report, /主相位.*-1\.27%.*-2\.00%.*\+6\.79%.*-5\.36%.*\+1\.83%/);
  assert.match(report, /偏移 3.*0\s*\/\s*0/);
  assert.match(report, /不保证持有.*5/);
});

test('incomplete comparisons never show a winner; zero observations and absent references stay missing', () => {
  const data = fixture();
  data.pools = [];
  const w = data.short.windows[0];
  w.comparable = false;
  w.issues = ['结算缺价，无共同终点'];
  w.B5 = {...w.B5, state:'EXITING', complete:false, gapCount:2, exposurePct:null};
  w.phases[0] = w.B5;
  w.C = w.D = null;
  w.forecast = {n:0, brier:null, maePct:null};
  const report = words(reportPage(data));
  assert.match(report, /不可比/);
  assert.match(report, /未清算/);
  assert.match(report, /结算缺价，无共同终点/);
  assert.match(report, /无有效样本/);
  assert.doesNotMatch(report, /\+2\.04|NaN|Infinity|undefined|null|仍亏损/);
});

test('missing benchmark does not invalidate a comparable active pair', () => {
  const data = fixture();
  data.pools = [];
  const w = data.short.windows[0];
  w.C = {...w.C, complete:false, gapCount:1};
  w.issues = ['等权组有一天无估值'];
  const report = words(reportPage(data));
  assert.match(report, /等权组有一天无估值/);
  assert.match(report, /\+2\.04/);
});

test('short batch revisions, exits and missing symbols are disclosed', () => {
  const data = fixture();
  data.short.matchesOriginal = false;
  data.short.source.missing = {'00267':['2025-08-01','2025-08-02']};
  data.short.source.errors = {'00006':'NO_HISTORY'};
  Object.assign(data.short.windows[0].B, {
    trigger:{day:'2026-09-07', date:'2026-09-04', reason:'TARGET'},
    settledOn:'2026-09-08', earlySalePct:94.93,
  });
  const report = words(reportPage(data));
  for (const value of ['校验值不一致', '00267', '00006', '止盈触发', '2026-09-07', '2026-09-08', '94.93%'])
    assert.ok(report.includes(value), 'missing ' + value);
});

test('archive-only reports tolerate an absent original batch and zero comparable pairs', () => {
  const data = fixture();
  data.short = null;
  data.pools[0].windows = [];
  Object.assign(data.pools[0].summary, {paired:0,total:0,wins:0});
  const report = words(reportPage(data));
  assert.match(report, /没有完整窗口/);
  assert.match(report, /0\s*\/\s*0/);
  assert.doesNotMatch(report, /\+2\.04|NaN|Infinity|undefined|null/);
});

test('cash ties are not profitable trades and nominal pool size is not coverage', () => {
  const data = fixture();
  const pool = data.pools[0];
  pool.size = 24;
  pool.source = {...pool.source, availableSymbols:23, errors:{'00011':'INVALID_INSTRUMENT'}};
  Object.assign(pool.summary, {wins:0, ties:1, cashTies:1, medianDeltaPct:0});
  const w = pool.windows[0];
  w.B = w.B5 = {...w.B,fillCount:0,pnl:0,returnPct:0};
  w.deltaPct = 0;
  w.signalDays = 0;
  const report = words(reportPage(data));
  assert.match(report, /24 只.*可用 23 只/);
  assert.match(report, /00011.*证券类别未通过校验.*INVALID_INSTRUMENT/);
  assert.match(report, /其中双方全现金.*1 窗/);
  assert.match(report, /全现金平局.*不代表盈利.*交易机会/);
  assert.match(report, /本窗双方均未成交/);
  assert.match(report, /有效信号日 0/);
});
