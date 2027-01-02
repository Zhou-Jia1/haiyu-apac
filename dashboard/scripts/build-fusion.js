'use strict';
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { archive } = require('../lib/fusion-archive');

const publicDir = path.resolve(__dirname, '../public');
const source = name => fs.readFileSync(path.join(publicDir, name), 'utf8').replace(/\r\n?/g, '\n');

function embeddedData() {
  const summary = archive.summary(), windows = {};
  for (const { id, pools } of summary.periods) {
    for (const { size, windows: rows } of pools) {
      for (const { start } of rows) {
        const row = archive.window(id, size, start);
        if (!row) throw Error('历史窗口不完整。');
        windows[[id, size, start].join('/')] = row;
      }
    }
  }
  return JSON.stringify({ summary, windows }).replace(/[<>&\u2028\u2029]/g,
    char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
}

function build() {
  let html = source('fusion.html').replace(/    <!-- online-only -->[\s\S]*?    <!-- \/online-only -->\n/, '');
  if (html.includes('online-only') || html.includes('/js/decision/')) throw Error('线上资源未完全隔离。');
  function inline(slot, value) {
    if (!html.includes(slot) || html.indexOf(slot) !== html.lastIndexOf(slot))
      throw Error('离线页模板已更改，请检查嵌入位置。');
    html = html.replace(slot, () => value);
  }
  const hashes = [];
  for (const name of ['model', 'review', 'ui', 'research', 'local', 'app']) {
    const slot = '<script defer src="/js/fusion/' + name + '.js"></script>';
    if (name === 'local') {
      inline('    ' + slot + '\n', '');
      continue;
    }
    const js = source('js/fusion/' + name + '.js');
    if (/<\/script/i.test(js)) throw Error('浏览器脚本不可安全内嵌。');
    hashes.push("'sha256-" + createHash('sha256').update(js).digest('base64') + "'");
    inline(slot, '<script>' + js + '</script>');
  }
  // Dynamic chart positions need inline styles; only the hashed scripts may execute.
  const policy = "default-src 'none'; connect-src 'none'; base-uri 'none'; form-action 'none'; " +
    "img-src data:; style-src 'unsafe-inline'; script-src " + hashes.join(' ');
  inline('<meta charset="utf-8">', '<meta charset="utf-8">\n    ' +
    '<meta http-equiv="Content-Security-Policy" content="' + policy + '">');
  inline('<link rel="stylesheet" href="/css/fusion.css">', '<style>' + source('css/fusion.css') + '</style>');
  const data = '<script type="application/json" id="fusion-data">';
  inline(data + '</script>', data + embeddedData() + '</script>');
  return html;
}

if (require.main === module) fs.writeFileSync(path.join(publicDir, 'fusion-offline.html'), build(), 'utf8');
module.exports = { build };
