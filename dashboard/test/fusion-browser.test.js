'use strict';

const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const { archive } = require('../lib/fusion-archive');
const { parseHash, search } = require('../public/js/fusion/model');
const day = '2019-09-30'; // Window 10 of 17, a net loss after fees.
const initialDay = '2017-05-18';
const reviewDay = '2019-03-21';
const reviewHash = '#desk?view=terminal&period=earlier&size=24&start=' + reviewDay +
  '&plot=net&filter=all&detail=1&group=X';
const state = page => parseHash(new URL(page.url()).hash);
const act = (page, name) => page.locator('[data-act="' + name + '"]:visible').first();
const chart = (page, start) => page.locator('.col[data-start="' + start + '"]');
const ready = page => page.locator('body[data-mode=A] .summary').first().waitFor();

async function review(page) {
  const click = selector => page.locator(selector).first().click();
  const pick = start => chart(page, start).click();
  await pick(day);
  assert.equal(state(page).start, day);
  await click('[data-plot=delta]');
  await act(page, 'terminal').click();
  await page.locator('body[data-mode=B] .tray').waitFor();
  assert.deepEqual(state(page), { view: 'terminal', period: 'earlier', size: 24, start: day, plot: 'delta',
    filter: 'all', detail: false, group: 'X' });
  await click('[data-filter=loss]');
  assert.equal(state(page).start, day);
  assert.equal(await page.locator('.tray [data-start]').count(), 5);
  await act(page, 'prev').click();
  assert.equal(state(page).start, '2019-03-21');
  for (const area of ['.focusBox', '.plan', '.chipline']) {
    const opener = area === '.plan' ? page.locator('.plan').getByRole('button', { name: '全部计划' }) :
      page.locator(area + ' [data-act=detail]');
    await opener.click();
    await page.locator('#drawer #plans').waitFor();
    if (area === '.plan') await page.goBack();
    else await page.keyboard.press('Escape');
    await page.locator('#drawer').waitFor({ state: 'hidden' });
    assert.equal(await opener.evaluate(el => el === document.activeElement), true, 'return focus to ' + area);
    assert.equal(state(page).detail, false);
  }
  await act(page, 'detail').click();
  await page.locator('#drawer #plans').waitFor();
  await page.locator('#drawer #lots').waitFor();
  for (const text of ['235.11', '00941', '2019-04-15', '10 笔', '5 段'])
    assert.ok((await page.locator('#drawer').innerText()).includes(text), text);
  await click('#drawer [data-group=S]');
  assert.equal(state(page).group, 'S');
  await page.reload();
  await page.locator('#drawer #lots').waitFor();
  assert.equal(state(page).group, 'S');
  await page.keyboard.press('Escape');
  await act(page, 'next').click();
  assert.equal(state(page).start, day);
  await act(page, 'overview').click();
  await ready(page);
  assert.equal(state(page).filter, 'loss');
  assert.equal(state(page).start, day);
  await page.goBack();
  await page.locator('body[data-mode=B] .tray').waitFor();
  assert.equal(state(page).start, day);
  await page.goForward();
  await ready(page);
  await act(page, 'terminal').click();
  await click('[data-filter=gap]');
  assert.equal(await page.locator('.tray [data-start]').count(), 1);
  assert.equal(state(page).start, '2020-07-16');
  await click('[data-pool="12"]');
  assert.equal(state(page).start, null);
  assert.match(await page.locator('#frame').innerText(), /无匹配窗口/);
  assert.equal(await page.locator('#lots, #plans').count(), 0);
  await click('[data-pool="24"]');
  await pick(day);
  assert.equal(state(page).filter, 'all');
  assert.match(await page.locator('#notice').innerText(), /全部/);
  await click('[data-pool="12"]');
  assert.equal(state(page).start, day);
  await page.locator('#period').selectOption('holdout');
  assert.equal(state(page).start, archive.summary().periods[1].pools[0].windows[0].start);
  await act(page, 'overview').click();
}

async function keyboard(page) {
  await act(page, 'find').click();
  await page.locator('#finder').fill('研究终端');
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => document.activeElement.dataset.act), 'find');
  await page.keyboard.press('Control+k');
  const box = page.locator('#finder');
  await box.fill('2019-09-30');
  await box.press('ArrowDown');
  assert.equal(await box.getAttribute('aria-activedescendant'), 'result-1');
  await box.press('ArrowUp');
  await box.press('Enter');
  assert.equal(state(page).start, day);
  // Derive a symbol outside the five largest contributors from the frozen FIFO lots.
  const lots = archive.window('earlier', 24, initialDay).groups.X.audit.lots;
  const pnl = new Map();
  for (const lot of lots) pnl.set(lot.symbol, (pnl.get(lot.symbol) ?? 0) + lot.netPnl);
  const code = [...pnl].sort((a, b) => b[1] - a[1])[5][0];
  const i = search(archive.summary(), code).findIndex(row =>
    row.size === 24 && row.group === 'X' && row.start === initialDay);
  assert.ok(i >= 0);
  await page.keyboard.press('Meta+k');
  await box.fill(code);
  const result = page.locator('[data-result="' + i + '"]');
  assert.match(await result.innerText(), /2017-05-18/);
  await result.click();
  await page.locator('#drawer #lots').waitFor();
  assert.equal(state(page).group, 'X');
  assert.equal(state(page).start, initialDay);
  assert.equal(state(page).detail, true);
  const filtered = lots.filter(lot => lot.symbol === code);
  assert.deepEqual(await page.locator('#lots tbody tr td:first-child').allInnerTexts(), filtered.map(lot => lot.symbol));
  assert.ok(await page.locator('#lots').evaluate(node => node.getBoundingClientRect().top < window.innerHeight));
  await page.locator('#lots [data-code=""]').click();
  assert.equal(await page.locator('#lots tbody tr').count(), lots.length);
  assert.ok(!page.url().includes(code));
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#drawer[open]').count(), 0);
  const values = await page.evaluate(() => Object.values(localStorage));
  assert.ok(values.every(v => ['overview', 'terminal', 'light', 'dark'].includes(v)));
}

async function previewGroup(page, url) {
  await page.goto(url + '/fusion.html#desk?view=terminal&size=24&start=' + initialDay);
  await page.locator('.plan tbody').waitFor();
  await page.locator('.focusBox [data-act=detail]').click();
  await page.locator('#drawer [data-group=B]').click();
  await page.keyboard.press('Escape');
  await page.locator('.chipline [data-act=detail]').click();
  assert.equal(state(page).group, 'B', 'a general detail entry retains the last reviewed group');
  assert.match(await page.locator('#plans tbody tr').first().innerText(), /无买入目标/);
  await page.keyboard.press('Escape');
  const allPlans = page.locator('.plan').getByRole('button', { name: '全部计划' });
  await allPlans.click();
  assert.equal(state(page).group, 'X', 'the full plans must match the combination preview');
  assert.match(await page.locator('#plans h3').innerText(), /组合策略/);
  assert.equal(await page.locator('#plans tbody tr').count(), 12);
  assert.match(await page.locator('#plans tbody tr').nth(1).innerText(), /00002/);
  await page.keyboard.press('Escape');
  assert.equal(await allPlans.evaluate(el => el === document.activeElement), true);
}

async function mobileFilterReset(page, url) {
  await page.setViewportSize({ width: 375, height: 740 });
  await page.goto(url + '/fusion.html#desk?view=terminal&filter=loss&start=' + day);
  await page.locator('.plan tbody').waitFor();
  assert.equal(state(page).filter, 'loss');
  await act(page, 'find').click();
  await page.locator('#finder').fill('00002');
  const notice = page.locator('#drawer[open] [role=status][aria-live=polite]').filter({ hasText: /已恢复.*全部/ });
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  await page.route('**/api/fusion/window?*', async route => {
    await blocked;
    await route.continue();
  }, { times: 1 });
  try {
    await page.locator('[data-result]').filter({ hasText: /2017-05-18.*24 只.*X 组合策略/ }).click();
    assert.equal(state(page).filter, 'all');
    assert.equal(await notice.count(), 1, 'announce reset inside the modal while trades are loading');
  } finally { release(); }
  await page.locator('#lots tbody').waitFor();
  assert.equal(await notice.count(), 1, 'keep the reset visible after loading and scrolling to the trades');
  assert.ok(await notice.evaluate(async node => {
    await Promise.all(node.closest('dialog').getAnimations().map(animation => animation.finished));
    const rect = node.getBoundingClientRect();
    return rect.top >= 0 && rect.bottom <= innerHeight && rect.right <= innerWidth &&
      node.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
  }));
  await page.keyboard.press('Escape');
  await act(page, 'detail').click();
  await page.locator('#lots tbody').waitFor();
  assert.equal(await notice.count(), 0, 'a new detail must not inherit the previous reset message');
  await page.keyboard.press('Escape');
  await act(page, 'overview').click();
  await page.setViewportSize({ width: 1280, height: 850 });
}

async function layouts(page, url) {
  const fits = async (label) => {
    const problems = await page.evaluate(() => {
      const bad = [];
      if (document.documentElement.scrollWidth > innerWidth) bad.push('document');
      for (const node of document.querySelectorAll('.summary dd,.focusamt,.tape b,#drawer[open],#drawer[open] .body')) {
        if (node.clientWidth && node.scrollWidth > node.clientWidth + 1) bad.push(node.className + ': ' + node.textContent.slice(0, 50));
      }
      return bad;
    });
    assert.deepEqual(problems, [], label);
  };
  await page.goto(url + '/fusion.html#desk?view=overview');
  await ready(page);
  for (const width of [320, 375, 768, 1024, 1280, 1440]) {
    await page.setViewportSize({ width, height: 850 });
    for (const theme of ['light', 'dark']) {
      if (await page.locator('html').getAttribute('data-theme') !== theme) await act(page, 'theme').click();
      const label = theme + ' ' + width;
      assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
      assert.match(await page.locator('.summary').innerText(), /980\.28/);
      await fits(label + ' overview');
      await chart(page, day).click();
      await act(page, 'terminal').click();
      await page.locator('.plan tbody').waitFor();
      await fits(label + ' terminal');
      if (width === 1024) {
        const grid = await page.locator('.frameGrid').boundingBox();
        const focus = await page.locator('.focusBox').boundingBox();
        const chartBox = await page.locator('.chartBox').boundingBox();
        assert.ok(Math.abs(grid.x + grid.width - focus.x - focus.width) <= 2, label + ' no unused final column');
        assert.ok(Math.abs(chartBox.y - focus.y) <= 2, label + ' chart and current window align');
      }
      if (width <= 375) {
        assert.equal(await page.locator('.tray').evaluate(node => node.open), false);
        await page.locator('.tray summary').click();
        await page.locator('.tray [data-filter=loss]').click();
        assert.equal(await page.locator('.tray').evaluate(node => node.open), true);
        await page.locator('.tray [data-filter=all]').click();
        await act(page, 'menu').click();
        await page.locator('#drawer [data-nav=common]').click();
        assert.match(await page.locator('#panelTitle').innerText(), /共同可比/);
        await page.keyboard.press('Escape');
      }
      await page.locator('.cta[data-act=detail]').click();
      await page.locator('#lots tbody').waitFor();
      assert.equal(await page.locator('#plans tbody tr').count(), 12);
      await fits(label + ' drawer');
      await page.keyboard.press('Escape');
      assert.equal(state(page).start, day);
      await act(page, 'overview').click();
      await ready(page);
    }
  }
  await page.reload();
  await ready(page);
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
}

async function compatibility(page, url) {
  const accountReady = async () => {
    await page.locator('[data-overview] h1').waitFor();
    assert.equal(await page.locator('[data-main-nav] a').count(), 8);
    assert.equal(await page.locator('.summary').count(), 0);
  };
  await page.goto(url + '/#desk?view=overview&token=private&start=2019-02-30');
  await ready(page);
  assert.doesNotMatch(page.url(), /private|token|2019-02-30/);
  await page.locator('[data-nav=profit]').click();
  await page.locator('[data-hy-zone=home]').click();
  await accountReady();
  await page.goto(url + '/autopilot.html');
  await page.locator('[data-hy-zone=home]').click();
  await accountReady();
  await page.locator('[data-hy-zone=lab]').click();
  await ready(page);
  await page.locator('[data-nav=classic]').click();
  await page.locator('#nav a[href="/"]').click();
  await accountReady();
  await page.goto(url + '/#market-data');
  await page.locator('#marketDataContent:not([hidden])').waitFor();
  assert.equal(page.url(), url + '/workbench.html#market-data');

  // Observe the other deep links on arrival, before the classic dashboard fetches any workspace.
  await page.route('**/api/workspace?*', route => route.fulfill({ status: 503, json: { ok: false } }));
  const tabs = ['market', 'macro', 'flow', 'watch', 'now', 'daily', 'sim', 'risk', 'review', 'lab',
    'evolution', 'openclaw', 'shadow?mode=hk&symbol=00700&day=2026-12-03', 'mandates?id=mandate_01&mode=hk'];
  for (const tab of tabs) {
    await page.goto(url + '/#' + tab + (tab.includes('?') ? '&next=https://other.invalid&secret=x' : ''));
    const destination = tab.startsWith('mandates?') ? 'mandates?mode=hk' : tab;
    await page.waitForURL(url + '/workbench.html#' + destination);
    assert.doesNotMatch(page.url(), /mandate_01|secret=|other\.invalid/);
    assert.equal(await page.locator('#nav [data-tab]').count(), 12);
    assert.equal(await page.locator('script[src]').count(), 9);
    assert.equal(await page.locator('script[src="/js/decision/reads.js"]').count(), 1);
    assert.equal(await page.locator('script[src="/js/decision/shell.js"]').count(), 1);
  }
  await page.unroute('**/api/workspace?*');
  await page.goto(url + '/#https://other.invalid');
  await accountReady();
  assert.equal(new URL(page.url()).origin, url);
  assert.doesNotMatch(page.url(), /other\.invalid/);
}

async function download(page, kind, filename) {
  const [file] = await Promise.all([page.waitForEvent('download'), act(page, kind).click()]);
  assert.equal(file.suggestedFilename(), 'haiyu-synthetic-earlier-24-' + filename + '.' + kind);
  const bytes = fs.readFileSync(await file.path());
  assert.match(await page.locator('#exportNotice').innerText(), new RegExp(kind.toUpperCase()));
  return bytes;
}

async function downloadJson(page, filename) {
  const bytes = await download(page, 'json', filename);
  return JSON.parse(bytes.toString('utf8'));
}

async function verifyDownloads(page, code = null) {
  const raw = archive.window('earlier', 24, reviewDay);
  const lot = raw.groups.X.audit.lots.find(row => row.symbol === '00001');
  const filename = reviewDay + '-X-' + (code ? code + '-' : '') + 'flip';
  const csv = await download(page, 'csv', filename);
  assert.deepEqual([...csv.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  const fields = ['symbol', 'buyDay', 'buyDate', 'sellDay', 'sellDate', 'qty', 'buyOpen', 'sellOpen',
    'pricePnl', 'fees', 'slippage', 'netPnl', 'exitKind'];
  assert.deepEqual(csv.subarray(3).toString('utf8').split('\r\n'), [
    ['synthetic', 'period', 'size', 'start', 'group', 'code', 'flip', ...fields, 'isFlip'].join(','),
    [true, 'earlier', 24, reviewDay, 'X', code ?? '', true, ...fields.map(key => lot[key]), true].join(','), '',
  ], 'one matching slice at full precision, not the two-decimal display values');
  const data = await downloadJson(page, filename);
  assert.deepEqual([data.synthetic, data.version, data.currency, data.period, data.size, data.start, data.group],
    [true, '6.3', 'HKD', 'earlier', 24, reviewDay, 'X']);
  assert.deepEqual(data.filters, { code, flip: true });
  assert.deepEqual(data.review.rows.map(row => row.symbol), ['00001']);
  assert.equal(data.review.subtotal.netPnl, lot.netPnl);
  assert.equal(data.review.totals.trades, 5);
  assert.equal(data.window.start, reviewDay);
  assert.deepEqual(Object.keys(data.window.groups).sort(), ['B', 'C', 'D', 'S', 'T', 'X']);
  assert.equal(data.window.decisions.length, 12);
  assert.deepEqual(data.window, raw, 'the JSON window contains all original lots, groups and decisions');
}

async function reviewLink(page, base, hash) {
  const expected = (base.startsWith('file:') ? '' : base) + hash;
  const field = page.locator('#copyText');
  // Never touch the OS clipboard. Exercise both permission outcomes on the same page.
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true,
      value: { writeText: async text => { window.reviewLink = text; } } });
  });
  await act(page, 'copy').click();
  assert.equal(await page.evaluate(() => window.reviewLink), expected);
  assert.match(await page.locator('#exportNotice').innerText(), /已复制/);
  await page.evaluate(() => {
    navigator.clipboard.writeText = async () => { throw new DOMException('Denied', 'NotAllowedError'); };
  });
  await act(page, 'copy').click();
  await field.waitFor();
  assert.match(await page.locator('#exportNotice').innerText(), /手动复制/);
  assert.equal(await field.inputValue(), expected);
  assert.ok(await field.evaluate(el => el.readOnly && el === document.activeElement &&
    el.selectionStart === 0 && el.selectionEnd === el.value.length));
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 850 });
    const overflow = await page.evaluate(() => {
      const nodes = document.querySelectorAll('html, #drawer[open], #drawer .body, #lots, .reviewTop');
      return [...nodes].filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.id || el.className || el.tagName);
    });
    assert.deepEqual(overflow, [], base + ' review and manual copy at ' + width);
  }
}

async function tradeReview(page, base) {
  const top = page.locator('.reviewTop[data-review=ok]');
  const codes = page.locator('#lots tbody td:first-child');
  const flip = act(page, 'flip');
  const selected = page.locator('#lots [data-code="00941"]');
  const focused = control => control.evaluate(el => el === document.activeElement);
  const whole = async () => {
    assert.deepEqual(await top.locator('dd').allInnerTexts(), ['-32.77', '134.89', '67.45', '-235.11']);
    assert.match(await top.innerText(), /10 笔成交 · 5 段配对 · 1 段费后转亏/);
  };
  await page.goto(base + '?unused=ignored' + reviewHash + '&code=99999&flip=0&extra=ignored');
  await top.waitFor();
  assert.equal(new URL(page.url()).hash, reviewHash, 'ignore stale symbols, invalid flags and unknown fields');
  await whole();
  await act(page, 'lots').press('Enter');
  assert.ok(await focused(page.locator('#lots')));
  await selected.press('Enter');
  assert.ok(await focused(selected));
  assert.deepEqual(await codes.allInnerTexts(), ['00941']);
  const contribution = page.locator('.reviewContribution > span');
  const values = ['00941 全部配对 -295.85', '其他代码 +60.74'];
  assert.deepEqual(await contribution.allInnerTexts(), values);
  await flip.press('Space');
  assert.ok(await focused(flip));
  assert.equal(new URL(page.url()).hash, reviewHash + '&code=00941&flip=1');
  assert.deepEqual(await codes.allInnerTexts(), []);
  assert.match(await page.locator('#csvReason').innerText(), /没有匹配/);
  assert.ok(await act(page, 'csv').isDisabled());
  assert.deepEqual(await contribution.allInnerTexts(), values);
  await whole();
  await act(page, 'clearLots').click();
  assert.equal(new URL(page.url()).hash, reviewHash);
  assert.equal(await codes.count(), 5);
  assert.ok(await act(page, 'csv').isEnabled());
  await page.goBack();
  await page.locator('#csvReason').waitFor();
  assert.equal(new URL(page.url()).hash, reviewHash + '&code=00941&flip=1');
  await page.goForward();
  await codes.first().waitFor();
  assert.equal(await codes.count(), 5);
  await flip.click();
  for (const code of [null, '00001']) {
    if (code) await page.locator('#lots [data-code="00001"]').click();
    const hash = reviewHash + (code ? '&code=00001&flip=1' : '&flip=1');
    assert.equal(new URL(page.url()).hash, hash);
    assert.deepEqual(await codes.allInnerTexts(), ['00001']);
    await page.reload();
    await codes.first().waitFor();
    assert.ok(await focused(page.locator('#lots')), 'a restored lot filter focuses the matching section');
    assert.equal(new URL(page.url()).hash, hash);
    assert.equal(await flip.getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('#lots [data-code][aria-pressed=true]').getAttribute('data-code'), code ?? '');
    assert.deepEqual(await codes.allInnerTexts(), ['00001']);
    assert.deepEqual(await page.locator('#lots .reviewAmounts dd').allInnerTexts(), ['+33.53', '30.03', '15.01', '-11.51']);
    assert.match(await page.locator('#lots').innerText(), /交易成本 45\.04 港元/);
    await whole();
    await verifyDownloads(page, code);
    await reviewLink(page, base, hash);
  }

  await page.locator('#drawer [data-group=S]').click();
  assert.equal(new URL(page.url()).hash, reviewHash.replace('group=X', 'group=S'));
  const switched = await downloadJson(page, reviewDay + '-S');
  assert.equal(switched.group, 'S');
  assert.deepEqual(switched.filters, { code: null, flip: false });
  assert.equal(switched.review.totals.trades, switched.window.groups.S.audit.lots.length);
  await page.keyboard.press('Escape');
  await chart(page, '2020-07-16').click();
  await page.locator('.focusBox [data-act=detail]').click();
  await page.locator('#drawer [data-group=X]').click();
  await page.locator('.reviewTop[data-review=gap]').waitFor();
  assert.ok(await act(page, 'csv').isDisabled());
  assert.match(await page.locator('#csvReason').innerText(), /报价缺口/);
  assert.match(await act(page, 'json').innerText(), /诊断/);
  const diagnostic = await downloadJson(page, '2020-07-16-X');
  assert.equal(diagnostic.window.start, '2020-07-16');
  assert.equal(diagnostic.review.status, 'gap');
  assert.equal(diagnostic.review.totals, null);
  assert.ok(diagnostic.window.groups.X.gapCount > 0);
  await page.keyboard.press('Escape');
  await act(page, 'overview').click();
  await ready(page);
}

async function failures(page, url) {
  const summary = url + '/api/fusion/summary';
  const windows = '**/api/fusion/window?*';
  const fail = route => route.fulfill({ status: 503, json: { ok: false, error: { message: '<img src=/not-allowed>' } } });
  await page.route(summary, fail, { times: 1 });
  await page.goto(url + '/fusion.html');
  await page.locator('#frame [role=alert] a[href="/profit-cross.html"]').waitFor();
  await act(page, 'retry').click();
  await ready(page);
  await page.route(windows, fail, { times: 1 });
  await act(page, 'terminal').click();
  await page.locator('.plan [role=alert] a[href="/profit-cross.html"]').waitFor();
  await act(page, 'retry').click();
  await page.locator('.plan tbody').waitFor();
  assert.equal(await page.locator('img').count(), 0);
  const list = page.locator('.tray .scroll');
  const position = await list.evaluate(node => { node.scrollTop = 250; return node.scrollTop; });
  assert.ok(position > 0);
  await page.locator('[data-plot=delta]').click();
  assert.equal(await list.evaluate(node => node.scrollTop), position);

  // Deliver an older window only after the newer one has rendered.
  // Simulate a transport that ignores cancellation for this one request. Wait for
  // its parsed body below so the test cannot pass just because Chromium aborted it.
  await page.evaluate(() => {
    const original = window.fetch;
    window.fetch = async (path, options) => {
      window.fetch = original;
      const response = await original(path, { ...options, signal: undefined });
      const json = response.json.bind(response);
      response.json = async () => {
        const body = await json();
        window.lateWindow = body.data.start;
        return body;
      };
      return response;
    };
  });
  let release, started;
  const blocked = new Promise(resolve => { release = resolve; });
  const seen = new Promise(resolve => { started = resolve; });
  await page.route(windows, async route => {
    started();
    await blocked;
    await route.fulfill({ json: { ok: true, data: archive.window('earlier', 24, day) } });
  }, { times: 1 });
  try {
    await chart(page, day).click();
    await seen;
    assert.equal(await page.locator('.plan tbody').count(), 0);
    await act(page, 'detail').click();
    assert.equal(await page.locator('#drawer [data-act=csv], #drawer [data-act=json], #drawer [data-act=copy]').count(), 0);
    await page.keyboard.press('Escape');
    await chart(page, '2019-03-21').click();
    await page.locator('.plan tbody').waitFor();
  } finally { release(); }
  await page.waitForFunction(start => window.lateWindow === start, day);
  await act(page, 'detail').click();
  await page.locator('#plans tbody').waitFor();
  assert.match(await page.locator('#panelTitle').innerText(), /2019-03-21/);
  assert.match(await page.locator('#drawer').innerText(), /235\.11/);
  await act(page, 'flip').click();
  await verifyDownloads(page);
  await page.keyboard.press('Escape');
  await act(page, 'overview').click();
}

async function offline(page, url, reads) {
  const doc = fs.readFileSync(path.join(__dirname, '../public/fusion.html'), 'utf8');
  const data = { summary: archive.summary(), windows: { ['earlier/24/' + initialDay]: archive.window('earlier', 24, initialDay) } };
  const html = doc.replace('id="fusion-data">', () => 'id="fusion-data">' + JSON.stringify(data).replaceAll('<', '\\u003c'));
  const before = reads.length;
  await page.route(url + '/embedded-fixture', route => route.fulfill({ body: html, contentType: 'text/html; charset=utf-8' }));
  await page.goto(url + '/embedded-fixture#market-data');
  await ready(page);
  assert.match(await page.locator('#frame').innerText(), /离线/);
  assert.equal(await page.locator('#frame a[href]').count(), 0);
  await act(page, 'detail').click();
  await page.locator('#drawer #lots tbody').waitFor();
  await page.keyboard.press('Escape');
  await chart(page, day).click();
  await act(page, 'detail').click();
  await page.locator('#drawer [role=alert]').waitFor();
  assert.equal(await page.locator('#drawer a[href]').count(), 0);
  assert.equal(reads.length, before, 'embedded data must never fall through to local APIs, even on an archive miss');
}

// A separate process keeps inherited providers, credentials and data roots out of this check.
async function serve() {
  let upstream = 0;
  const deny = async () => { upstream++; throw Error('blocked upstream'); };
  globalThis.fetch = deny;
  const { start } = require('../server');
  const system = await start({
    port: 0, dataRoot: process.argv[3], dataMode: 'demo', legacy: false, warmBridge: false,
    shadowAutoTick: false, mandateAutoTick: false, autopilotAutoTick: false, profitAutoTick: false,
    marketDataFetch: deny, aiFetch: deny, mandateFetch: deny, autopilotFetch: deny, aiConfig: { enabled: false },
  });
  process.once('disconnect', async () => {
    await system.stop();
    if (upstream) process.exitCode = 1;
  });
  process.send('http://127.0.0.1:' + system.server.address().port);
}

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fusion-ui-'));
  const env = { APAC_DATA_MODE: 'demo', APAC_MCP_PROVIDER: 'mock' };
  for (const key of ['SystemRoot', 'WINDIR', 'PATH', 'TEMP', 'TMP', 'ComSpec', 'SystemDrive', 'PYTHON_EXE'])
    if (process.env[key]) env[key] = process.env[key];
  const child = fork(__filename, ['--serve', dir], { env, execArgv: [], windowsHide: true });
  const exit = once(child, 'exit');
  t.after(async () => {
    if (child.connected) child.disconnect();
    const timer = setTimeout(() => child.kill(), 7000);
    const [code] = await exit;
    clearTimeout(timer);
    if (path.dirname(path.resolve(dir)) === path.resolve(os.tmpdir()) && /^fusion-ui-[\w-]+$/.test(path.basename(dir)))
      fs.rmSync(dir, { recursive: true, force: true });
    assert.equal(code, 0, 'fixture must stop cleanly without upstream requests');
  });
  const [url] = await Promise.race([once(child, 'message', { signal: AbortSignal.timeout(15000) }),
    exit.then(() => { throw Error('isolated fixture stopped'); })]);
  return url;
}

async function check(t) {
  const { chromium } = require('playwright-core');
  let browser;
  t.after(async () => browser?.close());
  const url = await fixture(t);
  browser = await chromium.launch({ headless: true, executablePath: process.env.APAC_BROWSER_EXE,
    args: ['--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-first-run'] });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 850 }, serviceWorkers: 'block' });
  const errors = [], reads = [];
  await ctx.route('**/*', route => {
    const req = route.request(), u = new URL(req.url());
    if (u.origin !== url || req.method() !== 'GET') {
      errors.push(req.method() + ' ' + u.pathname);
      return route.abort();
    }
    if (u.pathname.startsWith('/api/')) reads.push(u.pathname + u.search);
    return route.continue();
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(6000);
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(url + '/fusion.html');
  assert.equal(await page.locator('#frame').count(), 1, 'the isolated archive must serve the fusion shell');
  await ready(page);
  assert.equal(await page.locator('.archive-links [data-nav=terminal]').count(), 1);
  assert.equal(await page.locator('[data-main-nav] [aria-current=page]').getAttribute('data-hy-zone'), 'lab');
  assert.deepEqual(reads.sort(), ['/api/fusion/summary', '/api/health']);
  await review(page);
  await keyboard(page);
  await previewGroup(page, url);
  await mobileFilterReset(page, url);
  const beforeReview = reads.length;
  await tradeReview(page, url + '/fusion.html');
  const detail = '/api/fusion/window?period=earlier&size=24&start=';
  const pageReads = ['/api/fusion/summary', '/api/health', detail + reviewDay];
  assert.deepEqual(reads.slice(beforeReview).sort(), [...pageReads, ...pageReads, ...pageReads, detail + '2020-07-16'].sort(),
    'only page loads and a change of window read data');
  assert.ok(reads.every(endpoint => ['/api/fusion/summary', '/api/health'].includes(endpoint) ||
    /^\/api\/fusion\/window\?period=\w+&size=(12|24)&start=\d{4}-\d{2}-\d{2}$/.test(endpoint)));
  await failures(page, url);
  await compatibility(page, url);
  assert.deepEqual(errors, []);
  await layouts(page, url);
  await offline(page, url, reads);
  const file = pathToFileURL(path.join(__dirname, '../public/fusion-offline.html')).href;
  const disconnected = await browser.newContext({ offline: true, serviceWorkers: 'block' });
  const local = await disconnected.newPage();
  local.setDefaultTimeout(6000);
  local.on('pageerror', error => errors.push(error.message));
  local.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  local.on('request', req => {
    if (req.resourceType() !== 'document' || req.url().split(/[?#]/)[0] !== file) errors.push(req.url());
  });
  await tradeReview(local, file);
  await disconnected.close();
  assert.deepEqual(errors, []);
}

if (process.argv[2] === '--serve') {
  serve().catch(error => { console.error(error.message); process.exit(1); });
} else {
  test('fusion: isolated research navigation, keyboard, layout, legacy bookmarks and web/file trade exports', {
    timeout: 90000,
    skip: process.env.APAC_AUTOPILOT_BROWSER !== '1' ? 'requires local playwright-core and a browser' : false,
  }, check);
}
