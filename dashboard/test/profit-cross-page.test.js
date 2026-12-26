'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {crossPage}=require('../lib/profit-cross-page');
const data=require('../../examples/synthetic/cross.json');
const page=crossPage(data);
test('earlier period comes first, both denominators and exclusions stay visible',()=>{
  assert.match(page,/<!doctype html>/i);
  assert.ok(page.indexOf('id="earlier"')<page.indexOf('id="holdout"'));
  assert.match(page,/合成行情示例/);
  assert.match(page,/16 \/ 17/);
  assert.match(page,/980\.28/);
  assert.match(page,/2\.58/);
  assert.match(page,/双倍成本/);
  assert.match(page,/去掉最好一窗/);
  assert.match(page,/不计入主比较/);
  assert.match(page,/2020-07-16/);
  assert.doesNotMatch(page,/(NaN|Infinity|undefined|null|[+−-]0\.00%)/);
});
test('closed file, anchored audit pages and explicit missing or zero-cash cases',()=>{
  assert.doesNotMatch(page,/<(?:script|iframe|img|link|form|object|embed)\b/i);
  assert.match(page,/default-src 'none'/);
  const ids=Array.from(page.matchAll(/ id="([^"]+)"/g),r=>r[1]);
  assert.equal(new Set(ids).size,ids.length);
  for(const [,link] of page.matchAll(/ href="([^"]+)"/g))assert.ok(link.startsWith('#')&&ids.includes(link.slice(1)));
  assert.equal(page.match(/<details class="window"/g).length,64);
  assert.equal(page.match(/<tr class="lot"/g).length,3459);
  assert.match(page,/晚卖 5 日/);
  assert.match(page,/提前买入/);
  assert.match(page,/互不相加/);
  assert.match(page,/无成交/);
});
test('unavailable market breadth remains distinct from measured zero on each decision day',()=>{
  const sample=structuredClone(data);
  const first=sample.periods[0].pools[0].windows[0].decisions;
  first[0].breadth=null;
  first[1].breadth=0;
  const rendered=crossPage(sample);
  const found=[...rendered.matchAll(/<tr><th scope="row">(\d{4}-\d\d-\d\d)<\/th>(?:<td>[^<]*<\/td>){3}<td>([^<]+)<\/td>/g)];
  const days=sample.periods.flatMap(p=>p.pools.flatMap(pool=>pool.windows.flatMap(w=>w.decisions)));
  assert.equal(found.length,days.length);
  for(const [i,[,day,value]] of found.entries()){
    assert.equal(day,days[i].day);
    if(days[i].breadth===null)assert.equal(value,'—',day);
    if(days[i].breadth===0)assert.equal(value,'0.00%',day);
  }
});
test('model-backed buying is distinct from changing the target and from adding profit',()=>{
  assert.ok(page.includes('并列按股票代码'));
  assert.ok(page.includes('不算第二次独立检验'));
  assert.equal(/[ \t]+$/m.test(page),false);
  assert.ok(page.includes('换股改变目标 11 / 17 窗，其中 7 胜、0 平、4 负'));
  assert.ok(page.includes('换股改变目标 15 / 16 窗，其中 10 胜、0 平、5 负'));
  assert.ok(page.includes('到期结算'));
  assert.ok(page.includes('对照组合组与原版的费后表现'));
  assert.ok(!page.includes('>EXPIRY<'));
});
test('diagnostic text is inert and an empty sample never reports a measured zero',()=>{
  const sample=structuredClone(data);
  const p=sample.periods[0].pools[0];
  p.windows[0].issues.push('<img src="user" onerror="alert(1)">');
  p.windows[0].groups.X.audit.lots[0].symbol='<script>test</script>';
  const s=crossPage(sample);
  assert.doesNotMatch(s,/<(?:script|img)\b/i);
  assert.match(s,/&lt;img/);
  assert.match(s,/&lt;script&gt;/);
  const empty=structuredClone(p);
  empty.windows=[];
  empty.summary=require('../lib/profit-cross').summarizeCross([],8);
  const html=crossPage({...data,periods:[{...sample.periods[0],screen:'insufficient',pools:[empty]}]});
  assert.match(html,/证据不足/);
  assert.match(html,/无可比窗口/);
  assert.doesNotMatch(html,/NaN|Infinity|赚 0\.00/);
});
