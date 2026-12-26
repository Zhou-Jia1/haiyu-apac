(function () {
  'use strict';

  const esc = value => String(value ?? '').replace(/[&<>"']/g, c =>
    ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c]);
  const finite = Number.isFinite;
  const fmt = (v, digits = 2) => finite(v)
    ? v.toLocaleString('zh-CN', { minimumFractionDigits:digits, maximumFractionDigits:digits }) : '—';
  const pct = (v, digits = 2) => finite(v) ? fmt(v, digits) + '%' : '—';
  const signed = (v, digits = 2, suffix = '%') => {
    if (!finite(v)) return '—';
    const tone = v > 0 ? 'positive' : v < 0 ? 'negative' : '';
    return '<span class="num ' + tone + '">' + (v > 0 ? '+' : '') + fmt(v, digits) + suffix + '</span>';
  };
  const money = n => signed(n, 2, '');
  const no = idx => String(idx + 1).padStart(2, '0');
  const pressed = on => ' aria-pressed="' + Boolean(on) + '"' + (on ? ' class="active"' : '');
  const names = { X:'组合策略', B:'原版策略', S:'只改选股', T:'只改时机', C:'等权持有', D:'02800 盈富基金' };
  const years = { earlier:'2017–2021', holdout:'2022–2023', diagnostic:'2024–2026' };

  const glyph={
   brand:'M4 17 10 8l4 6 5-9M5 21l5-8 3 5h5l3-5M4 12l4-7',
   home:'M3 4h7v6H3zM14 4h7v12h-7zM3 14h7v6H3zM14 20h7',
   market:'M3 18V6m0 12h18M5 14l5-5 4 3 7-8',
   research:'M3 5h7l2 2h9v12H3zM7 11h10M7 15h7',
   lab:'M9 3h6M10 4v6L4 19l1 2h14l1-2-6-9V4M7 15h10',
   decision:'M12 3v2M12 19v2M3 12h2M19 12h2M12 5a7 7 0 1 0 .001 0M12 10a2 2 0 1 0 .001 0',
   play:'M6 3 20 12 6 21z',
   review:'M3 12a9 9 0 1 1 3 6M3 5v7h6m3-5v5l4 2',
   gear:'M3 7h9m4 0h5M3 17h3m4 0h11M14 5a2 2 0 1 0 .001 0M8 15a2 2 0 1 0 .001 0',
   shield:'M12 2 4 5v6c0 6 4 9 8 11 4-2 8-5 8-11V5zM8 12l3 3 5-6',
   search:'M11 3a8 8 0 1 0 .001 0M17 17l5 5',sun:'M12 7a5 5 0 1 0 .001 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1',
   moon:'M20 15A9 9 0 0 1 9 3a9 9 0 1 0 11 12Z',right:'m9 5 7 7-7 7',left:'m15 5-7 7 7 7',
   close:'m5 5 14 14M19 5 5 19',more:'M3 6h18M3 12h18M3 18h18',arrow:'M4 12h15m-6-6 6 6-6 6',info:'M12 3a9 9 0 1 0 .001 0M12 11v5M12 7v.5'
  };
  function icon(n,size=17){return '<svg width="'+size+'" height="'+size+'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="'+glyph[n]+'"/></svg>'}

  const action = (key, label, symbol = 'right') =>
    `<button class="ic subtle" data-act="${key}">${esc(label)}${icon(symbol, 14)}</button>`;
  const ctl = (key, label, symbol, disabled = false) =>
    `<button class="ctl" data-act="${key}" title="${esc(label)}" aria-label="${esc(label)}" ${disabled ? 'disabled' : ''}>${icon(symbol)}</button>`;
  const head = (title, extra = '') =>
    `<div class="boxhead"><h2>${esc(title)}</h2>${extra}</div>`;
  // Cells contain formatted markup. Escape data at the boundary where each cell is built.
  const row = (cells, attrs = '') =>
    `<tr ${attrs}>${cells.map(cell => `<td>${cell}</td>`).join('')}</tr>`;
  const grid = (headers, rows, label) =>
    `<div class="scroll" tabindex="0" role="region" aria-label="${esc(label)}"><table class="tbl">
      <thead><tr>${headers.map(name => `<th scope="col">${esc(name)}</th>`).join('')}</tr></thead>
      <tbody>${rows.join('')}</tbody></table></div>`;
  const fact = (label, value) =>
    `<div><dt>${esc(label)}</dt><dd>${value}</dd></div>`;
  const modal = (title, html) =>
    `<div class="boxhead"><h2 id="panelTitle">${esc(title)}</h2>${ctl('close','关闭','close')}</div><div class="body">${html}</div>`;

  function navItems(ctx) {
    const links = [
      ['overview','收益总览','总览','home','组合表现与稳定性','研究工作区'],
      ['terminal','研究终端','复盘','review','逐窗复盘、调仓计划与逐笔成交'],
      ['common','基准对照','对照','decision','共同窗口、等权持有、02800'],
      ['gaps','数据缺口','缺口','market','归档覆盖与拒收原因'],
    ];
    const features = ctx.health?.features || [];
    if (!ctx.offline) {
      const local = window.FusionLocal?.navItems(ctx) || [];
      links.push(...local);
      if (features.includes('adaptive-profit-lab-v1')) {
        links.push(['profit','收益实验室','实验','lab','在独立实验室验证策略','研究工具','/profit.html']);
      }
      links.push(['cross','原始报告','报告','research','V6.3 选股与时机','','/profit-cross.html'],
        ['classic','市场与策略工具','工具','brand','市场总览与决策工具','','/workbench.html']);
    }
    links.push(['help','口径说明','说明','info','本金、费用、结算与数据边界']);
    return links.map(([key,title,short,symbol,hint,section,href]) =>
      ({key,title,short,symbol,hint,section,href}));
  }

  function nav(ctx, compact = false, isMenu = false) {
    return navItems(ctx).map(item => {
      const { key, title, short, symbol, section, href } = item;
      const current = key === ctx.state.view;
      const part = section && !compact ? `<div class="group">${esc(section)}</div>` : '';
      const attrs = `class="navitem${current ? ' current' : ''}" title="${esc(title)}" aria-label="${esc(title)}"
        ${current ? 'aria-current="page"' : ''} data-nav="${esc(key)}"`;
      const content = icon(symbol, 18) + esc(compact ? short : title) +
        (isMenu ? `<small>${esc(item.hint)}</small>` : '');
      return part + (href ? `<a ${attrs} href="${esc(href)}">${content}</a>`
        : `<button ${attrs}>${content}</button>`);
    }).join('');
  }


  function rail(ctx) {
    const label=ctx.offline?'离线归档':ctx.health?.dataMode==='demo'?'演示模式':ctx.health?'本机归档':'未连接';
    return `<div class="archive-band"><div class="archive-inner">
      <nav class="archive-links" aria-label="历史实验工具">${nav(ctx)}</nav>
      <span class="archive-source">${esc(label)}</span>
    </div></div>`;
  }
  function top(ctx) {
    const offline=ctx.offline;
    return `<header class="head">
      <div class="position"><button class="onlySmall" data-act="menu" aria-label="导航">${icon('more',21)}</button>
        <span class="archive-key">${offline?'海隅 · 离线研究':'策略实验'}</span><span class="slash">/</span>
        <b>历史归档</b><span class="pill flat">港股 · HKD</span></div>
      <div class="row"><button class="ic search" data-act="find" aria-label="搜索历史窗口">${icon('search')}
        <span>${offline?'在归档中查股票、日期或窗口':'搜索股票、日期或功能'}</span><kbd>Ctrl K</kbd></button>
        <div class="pill">${icon('shield',14)}${offline?'离线历史':'历史模拟'}</div>
        ${ctl('help','数据口径','info')}${offline?ctl('theme','切换主题',ctx.theme==='dark'?'sun':'moon'):''}
      </div></header>`;
  }

  const menu = ctx => `<nav aria-label="工作区导航" class="mobileNav">${nav(ctx,false,true)}</nav>`;
  const searchBox = () => `<input id="finder" type="search" autocomplete="off" autofocus
      placeholder="股票代码、窗口日期或功能" aria-label="股票代码、窗口日期或功能"
      role="combobox" aria-controls="results" aria-expanded="true" aria-autocomplete="list">
    <div id="results" role="listbox" aria-label="搜索结果"></div>
    <p class="searchHint">↑ ↓ 选择　Enter 打开　Esc 关闭</p>`;
  const searchResults = (items, index) => items.length
    ? items.map((item, i) => `<button class="cmdrow" id="result-${i}" role="option" data-result="${i}"
        aria-selected="${i === index}" tabindex="-1">${esc(item.title)}<small>${esc(item.meta)}</small></button>`).join('')
    : '<p class="note">找不到匹配结果。试试五位股票代码或窗口日期。</p>';

  window.FusionUI = { esc, fmt, pct, signed, money, no, pressed, names, years, icon, action,
    ctl, head, row, grid, fact, modal, rail, top, menu, navItems, searchBox, searchResults };
})();
