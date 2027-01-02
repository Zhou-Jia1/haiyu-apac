(function () {
  'use strict';

  const model = window.FusionModel, ui = window.FusionUI, research = window.FusionResearch;
  const $ = selector => document.querySelector(selector);
  const filterNotice = '已恢复「全部」，定位到所选窗口。';
  const classic = new Set(['market', 'macro', 'flow', 'watch', 'now', 'daily', 'sim', 'risk', 'review',
    'lab', 'evolution', 'openclaw', 'market-data', 'shadow', 'mandates']);
  const prefs = {
    get(key) {
      try { return localStorage.getItem('fusion.' + key); } catch { return null; }
    },
    save(key, value) {
      try { localStorage.setItem('fusion.' + key, value); } catch { /* Private or read-only browser. */ }
    },
  };
  let frame, drawer, raw, archive, ctx, panel, returnFocus, timer, local;
  let pending, loadedKey, results = [], index = 0;
  let jumpLots = false, copyAttempt = 0;

  function redirectClassic() {
    const [tab, query] = location.hash.slice(1).split('?');
    if (raw || location.protocol === 'file:' || !classic.has(tab)) return false;
    const params = new URLSearchParams(query), allowed = new URLSearchParams();
    if (tab === 'shadow' || tab === 'mandates') {
      const rules = {
        mode: /^(cn|hk|jp|kr|fusion)$/, day: /^\d{4}-\d{2}-\d{2}$/,
        symbol: /^[\w.:-]{1,32}$/, id: /^[\w.:-]{1,128}$/,
      };
      for (const [name, value] of params) {
        if (!Object.hasOwn(rules, name) || params.getAll(name).length !== 1 || !rules[name].test(value)) continue;
        if (name === 'day' && model.parseHash('#desk?start=' + value).start !== value) continue;
        allowed.set(name, value);
      }
    }
    location.replace('/workbench.html#' + tab + (allowed.size ? '?' + allowed : ''));
    return true;
  }

  async function read(path, signal) {
    const response = await fetch(path, { mode: 'same-origin', credentials: 'same-origin', redirect: 'error',
      cache: 'no-store', signal: signal ?? AbortSignal.timeout(10000) });
    if (!response.ok) throw Error('读取失败');
    const payload = await response.json();
    if (payload.ok !== true || !payload.data) throw Error('数据不可用');
    return payload.data;
  }

  function inform(message) {
    clearTimeout(timer);
    $('#notice').textContent = message;
    timer = setTimeout(() => { $('#notice').textContent = ''; }, 3500);
  }

  async function load() {
    const offline = Boolean(raw) || location.protocol === 'file:';
    // A self-contained archive can also be hosted. Its data source stays offline
    // even when the public page has a shareable HTTP(S) address.
    const fragmentOnly = !['http:', 'https:'].includes(location.protocol);
    const theme = prefs.get('theme') === 'light' ? 'light' : 'dark';
    document.documentElement.dataset.theme = theme;
    frame.innerHTML = '<main class="failure" role="status">正在读取历史研究…</main>';
    try {
      if (offline) archive = JSON.parse(raw);
      const [summary, health] = offline ? [archive.summary, null] : await Promise.all([
        read('/api/fusion/summary'), read('/api/health').catch(() => null),
      ]);
      if (summary?.version !== '6.3' || !summary.periods?.length) throw Error('无法识别归档');
      ctx = { summary, health: Array.isArray(health?.features) ? health : null,
        theme, offline, fragmentOnly, detail: null, error: null };
      if (!offline) {
        window.DecisionShell?.setHealth(ctx.health);
        document.body.dataset.hyArchive = 'true';
      }
      local = offline ? null : window.FusionLocal?.create(ctx, read, drawer);
      restore();
    } catch {
      ctx = null;
      delete document.body.dataset.hyArchive;
      frame.innerHTML = '<main class="failure" role="alert"><h1>历史归档读取失败</h1>' +
        '<p>请检查归档是否完整，或稍后重试。</p><button data-act="retry">重试</button> ' +
        (offline ? '' : '<a href="/profit-cross.html">打开原始报告</a>') + '</main>';
    }
  }

  function restore() {
    if (redirectClassic() || !ctx) return;
    if (!ctx.offline && location.pathname === '/' && !location.hash.startsWith('#desk?')) return location.reload();
    const input = location.hash.startsWith('#desk?') ? model.parseHash(location.hash) : { view: prefs.get('view') };
    apply(model.derive(ctx.summary, input), true);
  }

  function change(patch) {
    apply(model.transition(ctx.summary, ctx.state, patch), false);
  }

  function apply(next, replace) {
    const old = ctx.state;
    Object.assign(ctx, next);
    const { state } = ctx;
    jumpLots = Boolean((replace || panel !== 'detail') && (state.code || state.flip));
    const hash = model.toHash(state);
    if (location.hash !== hash) history[replace ? 'replaceState' : 'pushState'](null, '', hash);
    prefs.save('view', state.view);
    if (next.filterReset && !state.detail) inform(filterNotice);
    else if (!state.detail && old && (old.period !== state.period || old.size !== state.size && old.start !== state.start) && state.start)
      inform('当前窗口：' + state.start);
    if (!state.detail || panel !== 'detail') dismiss();
    syncWindow();
    if (old && old.view !== state.view) window.scrollTo(0, 0);
  }

  const windowKey = ({ period, size, start }) => [period, size, start].join('/');
  function matchesWindow(row) {
    const { period, size, start } = ctx.state;
    if (!row?.groups || row.start !== start || row.end !== ctx.current?.end ||
        (row.period != null && row.period !== period) || (row.size != null && row.size !== size) ||
        !Array.isArray(row.decisions) || row.decisions.length !== 12) return false;
    // V6.3 omits size. Require a distinguishing equal-weight control match
    // for ambiguous dates, and reject conflicting evidence even if one field agrees.
    const control = row.groups.C, expected = ctx.current.groups.C;
    for (const pool of ctx.period.pools) {
      if (pool.size === size) continue;
      const other = pool.windows.find(w => w.start === start && w.end === row.end);
      if (!other) continue;
      let identified = row.size != null;
      for (const field of ['fillCount', 'pnl']) {
        const own = expected?.[field], alt = other.groups.C?.[field];
        if (!Number.isFinite(own) || !Number.isFinite(alt) || own === alt) continue;
        if (control?.[field] === alt) return false;
        if (control?.[field] === own) identified = true;
      }
      if (!identified) return false;
    }
    return true;
  }

  // Keep at most the current window. A late reply cannot update a different selection.
  function syncWindow(retry = false) {
    const { period, size, start, view, detail } = ctx.state;
    const key = start && (view === 'terminal' || detail) ? windowKey(ctx.state) : null;
    if (key !== loadedKey || retry) {
      pending?.abort();
      loadedKey = key;
      ctx.detail = ctx.error = null;
      if (key) {
        pending = new AbortController();
        const query = new URLSearchParams({ period, size, start });
        fetchWindow(key, query, pending.signal);
      }
    }
    render();
  }

  async function fetchWindow(key, query, signal) {
    const stale = () => signal.aborted || key !== loadedKey || key !== windowKey(ctx.state);
    try {
      const row = ctx.offline ? archive.windows[key] :
        await read('/api/fusion/window?' + query, AbortSignal.any([signal, AbortSignal.timeout(10000)]));
      if (stale()) return;
      if (!matchesWindow(row)) throw Error('窗口不匹配');
      ctx.detail = row;
    } catch {
      if (stale()) return;
      ctx.error = '窗口读取失败，请重试。';
    }
    if (!ctx.offline) render();
  }

  const actions = ['act', 'nav', 'filter', 'plot', 'pool', 'group', 'code', 'start', 'result'];
  const actionable = actions.map(key => '[data-' + key + ']').join(',');
  const areas = ['.head', '.tray', '.chartBox', '.focusBox', '.audit', '.plan', '.passive'];

  // Replacing a card must not strand keyboard focus or reset the scrollable window list.
  function focusKey(el) {
    if (!el) return null;
    if (el.id) return '#' + CSS.escape(el.id);
    if (el.matches('.tray [data-start] button')) return focusKey(el.closest('[data-start]')) + ' button';
    const key = actions.find(k => Object.hasOwn(el.dataset, k));
    if (!key) return null;
    const area = areas.find(selector => el.closest(selector));
    const scope = area ? area + ' ' : '';
    return scope + '[data-' + key + '="' + CSS.escape(el.dataset[key]) + '"]';
  }

  function render() {
    const terminal = ctx.state.view === 'terminal';
    document.body.dataset.mode = terminal ? 'B' : 'A';
    document.title = (terminal ? '研究终端' : '历史收益总览') + ' · 海隅亚太交易台';
    const tray = $('.tray'), list = $('.tray .scroll');
    const expanded = tray?.open ?? window.innerWidth > 1000;
    const scroll = list?.scrollTop ?? 0;
    const focus = frame.contains(document.activeElement) && focusKey(document.activeElement);
    frame.innerHTML = research.render(ctx);
    if ($('.tray')) $('.tray').open = expanded;
    if ($('.tray .scroll')) $('.tray .scroll').scrollTop = scroll;
    if (focus) $(focus)?.focus({ preventScroll: true });
    if (ctx.state.detail && (!panel || panel === 'detail')) show('detail');
  }

  function show(name) {
    local?.leave();
    const same = name === panel;
    if (!drawer.open) returnFocus = focusKey(document.activeElement) ??
      (name === 'detail' ? '.chartBox [data-act=detail]' : '.head [data-act=find]');
    const focus = same && focusKey(document.activeElement);
    const scroll = same ? drawer.scrollTop : 0;
    const innerScroll = same ? (drawer.querySelector('.body')?.scrollTop ?? 0) : 0;
    panel = name;
    const center = name === 'find';
    const content = center ? { title: '全局搜索', html: ui.searchBox() } :
      name === 'menu' ? { title: '工作区导航', html: '<button class="ic" data-act="find">全局搜索</button>' + ui.menu(ctx) } :
        local?.popup(name) ?? research.popup(name, ctx);
    drawer.className = center ? '' : 'drawer';
    drawer.innerHTML = ui.modal(content.title, content.html, center);
    local?.mount(name);
    // The modal makes the page's live region inert. Keep the notice beside the sticky
    // title through the asynchronous refresh and the jump down to the matching lots.
    if (name === 'detail' && ctx.filterReset) {
      const title = $('#panelTitle'), heading = document.createElement('div');
      title.replaceWith(heading);
      heading.append(title);
      heading.insertAdjacentHTML('beforeend', '<div class="mute" id="filterNotice" role="status" aria-live="polite"></div>');
      $('#filterNotice').textContent = filterNotice;
      drawer.setAttribute('aria-describedby', 'filterNotice');
    } else drawer.removeAttribute('aria-describedby');
    if (!drawer.open) drawer.showModal();
    if (focus) drawer.querySelector(focus)?.focus({ preventScroll: true });
    if (!same && !center) drawer.querySelector('[data-act=close]').focus({ preventScroll: true });
    drawer.scrollTop = scroll;
    drawer.querySelector('.body').scrollTop = innerScroll;
    if (center) {
      $('#finder').focus();
      find('');
    } else if (name === 'detail' && jumpLots && ctx.detail) {
      jumpLots = false;
      goToLots();
    }
  }

  function dismiss() {
    if (!drawer.open) return;
    local?.leave();
    drawer.close();
    drawer.removeAttribute('aria-describedby');
    drawer.replaceChildren();
    if (returnFocus) $(returnFocus)?.focus({ preventScroll: true });
    panel = returnFocus = null;
    results = [];
  }

  function close() {
    if (panel === 'detail') change({ detail: false });
    else {
      dismiss();
      if (ctx.state.detail) show('detail');
    }
  }

  function find(value) {
    const term = value.trim().toLowerCase();
    results = ui.navItems(ctx).filter(item =>
      [item.title, item.hint, item.short].some(name => name.toLowerCase().includes(term))
    ).map(item => ({ title: item.title, meta: item.hint, nav: item }));
    if (!ctx.offline && term) {
      for (const item of window.DecisionShell?.destinations() || []) {
        if (item.title.toLowerCase().includes(term) && !results.some(r => r.nav?.href === item.href))
          results.push({title:item.title, meta:item.meta, nav:item});
      }
    }
    for (const hit of model.search(ctx.summary, term)) {
      const title = (hit.code ? hit.code + ' · ' : '') + hit.start + ' 至 ' + hit.end;
      const meta = [ui.years[hit.period], hit.size + ' 只', hit.group + ' ' + ui.names[hit.group]].join(' · ');
      results.push({ title, meta, hit });
    }
    index = 0;
    $('#results').innerHTML = ui.searchResults(results, index);
    selectResult(index);
  }

  function selectResult(i) {
    if (!results.length) return $('#finder').removeAttribute('aria-activedescendant');
    $('#result-' + index).setAttribute('aria-selected', 'false');
    index = i;
    const active = $('#result-' + index);
    active.setAttribute('aria-selected', 'true');
    $('#finder').setAttribute('aria-activedescendant', active.id);
    active.scrollIntoView({ block: 'nearest' });
  }

  function choose(i) {
    const item = results[i];
    if (!item) return;
    dismiss();
    if (item.nav) {
      if (item.nav.href) location.assign(item.nav.href);
      else act(item.nav.key);
    } else {
      const { period, size, start, group, code } = item.hit;
      change({ period, size, start, group, detail: Boolean(code), code, flip: false });
    }
  }

  function goToLots() {
    const lots = drawer.querySelector('#lots');
    lots?.focus({ preventScroll: true });
    lots?.scrollIntoView({ block: 'start' });
  }

  function download(text, type, filename) {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([text], { type }));
    link.download = filename;
    try {
      drawer.append(link);
      link.click();
    } finally {
      link.remove();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    }
  }

  async function copyReview(hash, notice, attempt) {
    const { fragmentOnly } = ctx;
    const value = fragmentOnly ? hash : location.origin + location.pathname + hash;
    const field = $('#copyText');
    const current = () => attempt === copyAttempt && field.isConnected && location.hash === hash;
    field.hidden = true;
    notice.textContent = '';
    try {
      await navigator.clipboard.writeText(value);
      if (current()) notice.textContent = fragmentOnly ? '已复制离线片段。' : '已复制复盘链接。';
    } catch {
      if (!current()) return;
      notice.textContent = '剪贴板不可用，请手动复制下方已选中的文本。';
      field.value = value;
      field.hidden = false;
      field.focus();
      field.select();
    }
  }

  function exportReview(kind) {
    const { detail, state } = ctx;
    const notice = drawer.querySelector('#exportNotice');
    if (!notice || panel !== 'detail' || !state.detail || !detail || ctx.error ||
        loadedKey !== windowKey(state) || !matchesWindow(detail)) return;
    const hash = model.toHash(state);
    if (location.hash !== hash) return;
    const attempt = ++copyAttempt;
    if (kind === 'copy') return copyReview(hash, notice, attempt);
    const { review, csv, report } = window.FusionReview;
    const summaryCodes = ctx.current.groups[state.group]?.codes;
    const filename = ['haiyu', 'synthetic', state.period, state.size, state.start, state.group,
      state.code, state.flip && 'flip'].filter(Boolean).join('-');
    try {
      if (kind === 'csv') {
        const text = csv(review(detail.groups[state.group], state, summaryCodes), state);
        if (!text) {
          notice.textContent = '当前筛选没有已核验的配对，无法导出 CSV。';
          return;
        }
        download(text, 'text/csv;charset=utf-8', filename + '.csv');
      } else {
        const data = report(detail, state, ctx.summary.version, summaryCodes);
        if (!data) throw Error('窗口不匹配');
        download(JSON.stringify(data, null, 2), 'application/json;charset=utf-8', filename + '.json');
      }
      notice.textContent = '已请求下载 ' + kind.toUpperCase() + '。';
    } catch {
      notice.textContent = '导出失败，请确认归档完整并允许浏览器下载。';
    }
  }

  function act(name) {
    if (name === 'retry') return ctx ? syncWindow(true) : load();
    if (!ctx) return;
    if (local?.supports(name)) return show(name);
    switch (name) {
      case 'close': return close();
      case 'find': case 'help': case 'menu': case 'common': case 'gaps': return show(name);
      case 'detail': return change({ detail: true });
      case 'lots': return goToLots();
      case 'flip': return change({ flip: !ctx.state.flip });
      case 'clearLots': return change({ code: null, flip: false });
      case 'copy': case 'csv': case 'json': return exportReview(name);
      case 'combinationPlans': return change({ detail: true, group: 'X' });
      case 'terminal': case 'overview': return change({ view: name, detail: false });
      case 'prev': case 'next': {
        const count = ctx.list.length;
        const i = ctx.list.indexOf(ctx.current) + (name === 'prev' ? -1 : 1);
        if (count) change({ start: ctx.list[(i + count) % count].start });
        return;
      }
      case 'theme':
        ctx.theme = ctx.theme === 'dark' ? 'light' : 'dark';
        document.documentElement.dataset.theme = ctx.theme;
        prefs.save('theme', ctx.theme);
        window.DecisionShell?.paintTheme(ctx.theme);
        render();
    }
  }

  function click(event) {
    const control = event.target.closest(actionable);
    if (!control || control.matches('a[href], :disabled, [data-hy-theme]')) return;
    const d = control.dataset;
    if (d.result !== undefined) choose(Number(d.result));
    else if (d.act || d.nav) act(d.act || d.nav);
    else if (d.start) change({ start: d.start, detail: false });
    else if (d.group) change({ group: d.group });
    else if (d.code !== undefined) change({ code: d.code || null });
    else if (d.pool) change({ size: Number(d.pool) });
    else if (d.filter) change({ filter: d.filter });
    else if (d.plot) change({ plot: d.plot });
  }

  function keys(event) {
    if (!ctx || event.isComposing || event.defaultPrevented || document.querySelector('#hy-drawer[open]')) return;
    if (event.key === 'Escape' && drawer.open) {
      // The native search input normally consumes the first Escape to clear its text.
      event.preventDefault();
      close();
    } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      show('find');
    } else if (event.target.id === 'finder' && ['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)) {
      event.preventDefault();
      if (event.key === 'Enter') choose(index);
      else if (results.length) selectResult((index + (event.key === 'ArrowUp' ? -1 : 1) + results.length) % results.length);
    }
  }

  function init() {
    raw = $('#fusion-data').textContent.trim();
    if (redirectClassic()) return;
    frame = $('#frame');
    if (!raw && location.protocol !== 'file:') {
      if (location.pathname === '/' && !location.hash.startsWith('#desk?')) {
        return window.DecisionOverview.start(frame, redirectClassic);
      }
      window.DecisionShell?.mount('lab');
      const toggle = $('[data-hy-theme]');
      if (toggle) toggle.dataset.act = 'theme';
      document.addEventListener('hy-theme', event => {
        if (ctx) { ctx.theme = event.detail; render(); }
      });
    }
    drawer = $('#drawer');
    drawer.addEventListener('cancel', event => { event.preventDefault(); close(); });
    document.addEventListener('click', click);
    document.addEventListener('keydown', keys);
    document.addEventListener('input', event => {
      if (event.target.id === 'finder') find(event.target.value);
    });
    document.addEventListener('change', event => {
      if (event.target.id === 'period') change({ period: event.target.value });
    });
    window.addEventListener('hashchange', restore);
    load();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
