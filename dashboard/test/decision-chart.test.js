'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { series } = require('../public/js/decision/chart');

const points = [100000, 99500, null, 102500, 101900, 104280.12].map((nav, i) =>
  ({ day: '2026-12-' + ['07', '08', '09', '10', '11', '14'][i], nav }));
const book = {
  capital: 100000, points,
  fills: [{ date: points[1].day, side: 'BUY' }, { date: points[1].day, side: 'SELL' },
    { date: points[5].day, side: 'BUY' }],
  orders: [{ decisionDay: points[4].day, side: 'SELL' }]
};

test('only valuation records set the timeline; a missing price breaks both line and area', () => {
  const { days, segments } = series(book);
  assert.deepEqual(days.map(d => d.nav), points.map(p => p.nav));
  assert.deepEqual(segments.map(s => s.map(p => p.nav)), [[100000, 99500], [102500, 101900, 104280.12]]);
  assert.equal(days[1].buy, 1);
  assert.equal(days[1].sell, 1);
  assert.equal(days[4].orders, 1);
  assert.equal(series({ ...book, orders: [...book.orders, { decisionDay: points[4].day, parentOrderId: 'O1' }] }).days[4].orders, 1);
  assert.equal(days[4].sell, 0);
  assert.equal(days[5].buy, 1);
  assert.deepEqual(series({ ...book, points: [] }).segments, []);
});

test('undated gaps split before the next valid quote without dropping that quote', () => {
  const history = [points[0], points[1], { ...points[3], breakBefore: true }, points[4]];
  const { segments } = series({ points: history });
  assert.deepEqual(segments.map(s => s.map(p => p.nav)), [[100000, 99500], [102500, 101900]]);
});

test('range counts actual records, including gaps; zero is a valuation', () => {
  const history = Array.from({ length: 16 }, (_, i) =>
    ({ day: new Date(Date.UTC(2026, 10, i + 1)).toISOString().slice(0, 10), nav: i % 2 ? null : 0 }));
  for (const n of [7, 14, 16]) {
    const { days, segments } = series({ points: history }, n);
    assert.deepEqual(days.map(d => d.day), history.slice(-n).map(p => p.day));
    assert.equal(segments.length, Math.floor(n / 2));
    assert.ok(segments.every(s => s.length === 1 && s[0].nav === 0));
  }
});

test('asset chart: isolated DOM, real keyboard, hover, date selection and responsive SVG', {
  skip: process.env.APAC_AUTOPILOT_BROWSER !== '1' && 'requires local playwright-core and a browser',
  timeout: 30000
}, async t => {
  const browser = await require('playwright-core').chromium.launch({
    headless: true, executablePath: process.env.APAC_BROWSER_EXE
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'zh-CN', offline: true });
  page.setDefaultTimeout(3000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setContent('<!doctype html><html class="hy"><body><main data-overview><section style="width:735px;border:1px solid var(--hy-line);background:var(--hy-paper)"></section></main></body></html>');
  const asset = file => path.join(__dirname, '../public', file);
  for (const file of ['decision', 'asset-chart']) await page.addStyleTag({ path: asset('css/' + file + '.css') });
  for (const file of ['shell', 'chart']) await page.addScriptTag({ path: asset('js/decision/' + file + '.js') });
  const mount = data => page.evaluate(data => {
    window.cleanup?.();
    window.chosen = [];
    window.cleanup = DecisionChart.mount(document.querySelector('section'), {
      ...data, onDay: day => chosen.push(day)
    });
  }, data);
  const section = page.locator('section');
  const buttons = section.locator('button[data-plot-day]');
  const paths = section.locator('path[data-nav-segment]');
  await mount(book);
  assert.equal(await paths.count(), 2);
  assert.equal(await buttons.count(), 6);
  await buttons.nth(2).hover();
  assert.match(await section.innerText(), /2026-12-09.*缺价/s);
  await buttons.nth(4).hover();
  assert.match(await section.innerText(), /委托 1/);
  await buttons.nth(4).focus();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Enter');
  await buttons.nth(1).click();
  assert.deepEqual(await page.evaluate(() => chosen), [points[5].day, points[1].day]);
  assert.deepEqual(await section.locator('.hy-asset-flag text').allTextContents(), ['买']);
  await mount({ ...book, points: [...points, { day: '2026-12-15', nav: null }] });
  assert.match(await section.locator('.hy-asset-last').textContent(), /12-14.*104,280\.12/s);
  await mount({ ...book, points: [points[0], points[1], { ...points[3], breakBefore: true }, points[4]] });
  assert.equal(await paths.count(), 2);
  assert.equal(await section.locator('path[fill^="url"]').count(), 2);

  await mount({ ...book, points: points.slice(2, 3) });
  assert.match(await section.innerText(), /等待首个有效估值.*100,000/s);
  assert.equal(await paths.count(), 0);
  await mount({ ...book, points: points.slice(-1) });
  assert.equal(await paths.count(), 0);
  assert.equal(await buttons.count(), 1);
  assert.equal(await section.locator('circle.hy-asset-spot').count(), 1);
  assert.match(await section.textContent(), /104,280\.12/);
  const many = Array.from({ length: 200 }, (_, i) =>
    ({ day: new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10), nav: 1234567890.21 + i }));
  await mount({ points: many, fills: many.map(p => ({ date: p.day, side: 'BUY' })) });
  for (const [label, count] of [['7日', 7], ['14日', 14], ['本轮', 200]]) {
    await section.getByRole('button', { name: label, exact: true }).click();
    assert.equal(await buttons.count(), count);
    assert.equal(await paths.count(), 1);
  }
  await section.evaluate(el => { el.style.width = '294px'; });
  await page.waitForFunction(() => document.querySelector('section svg[role=img]').viewBox.baseVal.width <= 294);
  assert.ok(await section.evaluate(el => el.scrollWidth <= el.clientWidth));
  assert.doesNotMatch(await section.innerHTML(), /NaN|Infinity/);
  await buttons.last().focus();
  await page.keyboard.press('Home');
  await page.keyboard.press('Enter');
  assert.deepEqual(await page.evaluate(() => chosen), [many[0].day]);

  const history = many.slice(0, 30);
  await mount({ points: history, fills: [{ date: history[15].day, side: 'BUY' }] });
  const mark = await section.evaluate(el=>{
    const { x,y,width,height }=el.querySelector('.hy-asset-flag rect').getBoundingClientRect();
    return {x,y,width,height};
  });
  assert.ok(mark.width>0 && mark.height>0);
  await page.mouse.click(mark.x + 2, mark.y + 5);
  assert.deepEqual(await page.evaluate(() => chosen), [history[15].day]);
  await page.evaluate(() => cleanup());
  await buttons.last().click();
  assert.deepEqual(await page.evaluate(() => chosen), [history[15].day]);
  assert.deepEqual(errors, []);
});
