'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { version } = require('../package.json');
const files = require('../../public-files.json');
const root = path.resolve(__dirname, '../..');
const text = name => fs.readFileSync(path.join(root, name), 'utf8');
const web = 'https://haiyu-apac-demo.dewy-tang-4925.chatgpt.site/';
const download = 'https://github.com/Zhou-Jia1/haiyu-apac/releases/download/v' + version + '/';

test('project pages link to shipped assets, working guide anchors and matching releases', () => {
  const guides = files.filter(p => /^(?:docs\/|packaging\/|[^/]+$).*\.md$/.test(p));
  for (const document of guides) {
    const body = text(document);
    for (const [, href] of body.matchAll(/\]\(([^()\s]+)\)/g)) {
      if (/^https?:/.test(href)) continue;
      const [target, anchor] = href.split('#');
      const name = target ? path.posix.join(path.posix.dirname(document), target) : document;
      assert.ok(files.includes(name) || files.some(n => n.startsWith(name + '/')), document + ': ' + href);
      if (anchor) {
        const titles = [...text(name).matchAll(/^#+ (.+)$/gm)].map(([, value]) =>
          value.trim().toLowerCase().replace(/[^\w -]/g, '').replace(/ /g, '-'));
        assert.ok(titles.includes(anchor), 'Missing section in ' + href);
      }
    }
  }
  for (const file of ['README.md', 'README.en.md']) {
    const page = text(file);
    for (const target of [web, download + 'Haiyu-APAC-' + version + '-windows-x64.zip',
      download + 'Haiyu-APAC-' + version + '-offline.html', 'docs/screenshots/walkthrough.gif']) {
      assert.ok(page.includes('](' + target + ')'), file + ' needs ' + target);
    }
  }
});

test('walkthrough links select the documented data without installing a backend', () => {
  const { archive } = require('../lib/fusion-archive');
  const { parseHash } = require('../public/js/fusion/model');
  const summary = archive.summary();
  const pools = summary.periods.flatMap(p => p.pools);
  assert.equal(pools.reduce((n, p) => n + p.windows.length, 0), 64);
  for (const file of ['README.md', 'README.en.md']) {
    const hashes = [...text(file).matchAll(/\]\((https:\/\/[^)\s]+#desk\?[^)\s]+)\)/g)].map(m => m[1]);
    assert.ok(hashes.length >= 3);
    for (const link of hashes) {
      assert.ok(link.startsWith(web));
      const s = parseHash(new URL(link).hash);
      const w = archive.window(s.period, s.size, s.start);
      assert.equal(s.view, 'terminal');
      if (s.filter === 'gap') assert.equal(w.comparable, false);
      else {
        assert.equal(s.filter, 'loss');
        assert.ok(w.groups[s.group].pnl < 0);
      }
    }
  }
});
