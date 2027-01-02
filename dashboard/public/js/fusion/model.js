(function () {
  'use strict';

  const groups = ['B', 'S', 'T', 'X'];
  const scope = ['period', 'size', 'start', 'group'];
  const average = xs => xs.length ? xs.reduce((sum, x) => sum + x, 0) / xs.length : null;

  function validGroup(g) {
    return g?.complete === true && g.state === 'SETTLED' &&
      (g.usable === undefined || g.usable === true) && (g.gapCount === undefined || g.gapCount === 0) &&
      Number.isFinite(g.returnPct) && Number.isFinite(g.drawdownPct);
  }

  function isMain(w) {
    return w?.comparable === true && validGroup(w.groups?.B) && validGroup(w.groups?.X);
  }

  function metrics(rows, key, against) {
    const books = rows.map(w => w.groups[key]);
    return {
      mean: average(books.map(g => g.returnPct)),
      drawdown: books.length ? Math.max(...books.map(g => g.drawdownPct)) : null,
      wins: books.filter(g => g.returnPct > 0).length,
      delta: average(rows.map(w => w.groups.X.returnPct - w.groups[against].returnPct)),
    };
  }

  function stats(windows) {
    const main = windows.filter(isMain);
    const common = main.filter(w => validGroup(w.groups.C) && validGroup(w.groups.D));
    const books = main.map(w => w.groups.X);
    const sorted = books.map(g => g.returnPct).sort((a, b) => b - a);
    const n = sorted.length;
    const pnl = books.map(g => g.pnl);
    const stress = books.map(g => g.stressReturnPct).filter(Number.isFinite);
    return {
      main, common, ...metrics(main, 'X', 'B'),
      net: pnl.every(Number.isFinite) ? average(pnl) : null,
      median: n ? (sorted[Math.floor((n - 1) / 2)] + sorted[Math.floor(n / 2)]) / 2 : null,
      hits: sorted.filter(value => value >= 8).length,
      stress: average(stress), stressCount: stress.length, trimmed: average(sorted.slice(1)),
      // Sample size permits comparisons only; it does not imply a stability verdict.
      canAssess: n >= 2, canAssessCommon: common.length >= 2,
      controls: Object.fromEntries(['X', 'C', 'D'].map(k => [k, metrics(common, k, k)])),
    };
  }

  function validDay(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const time = Date.parse(value);
    return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
  }

  function normalize(input) {
    const state = {
      view: input.view === 'terminal' ? 'terminal' : 'overview',
      period: ['holdout', 'diagnostic'].includes(input.period) ? input.period : 'earlier',
      size: input.size === 12 ? 12 : 24,
      start: validDay(input.start) ? input.start : null,
      plot: input.plot === 'delta' ? 'delta' : 'net',
      filter: ['gap', 'loss'].includes(input.filter) ? input.filter : 'all',
      detail: input.detail === true,
      group: groups.includes(input.group) ? input.group : 'X',
    };
    if (state.detail && scope.every(key => input[key] == null || input[key] === state[key])) {
      if (typeof input.code === 'string' && /^\d{5}$/.test(input.code)) state.code = input.code;
      if (input.flip === true) state.flip = true;
    }
    return state;
  }

  function parseHash(hash) {
    const params = new URLSearchParams(hash.startsWith('#desk?') ? hash.slice(6) : '');
    const get = key => params.getAll(key).length === 1 ? params.get(key) : null;
    const state = normalize({
      view: get('view'), period: get('period'), size: get('size') === '12' ? 12 : 24,
      start: get('start'), plot: get('plot'), filter: get('filter'),
      detail: get('detail') === '1', group: get('group'), code: get('code'), flip: get('flip') === '1',
    });
    // Omitted scope fields use the legacy defaults; malformed or repeated ones must not
    // carry a filter over to a different book just because it traded the same symbol.
    if (scope.some(key => params.has(key) && (state[key] === null || String(state[key]) !== get(key)))) {
      delete state.code;
      delete state.flip;
    }
    return state;
  }

  function toHash(input) {
    const state = normalize(input);
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(state)) {
      if (value !== null) params.set(key, typeof value === 'boolean' ? Number(value) : value);
    }
    return '#desk?' + params;
  }

  function derive(summary, input = {}, jump = false) {
    const state = normalize(input);
    const period = summary.periods.find(p => p.id === state.period) ?? summary.periods[0] ?? null;
    const pool = period?.pools.find(p => p.size === state.size) ?? period?.pools[0] ?? null;
    const samePool = period?.id === state.period && pool?.size === state.size;
    if (period) state.period = period.id;
    if (pool) state.size = pool.size;
    const windows = pool?.windows ?? [];
    const result = stats(windows);
    let list = windows;
    if (state.filter === 'loss') list = result.main.filter(w => w.groups.X.returnPct < 0);
    if (state.filter === 'gap') list = windows.filter(w => !isMain(w));
    const target = windows.find(w => w.start === state.start);
    const filterReset = jump && target !== undefined && !list.includes(target);
    if (filterReset) {
      state.filter = 'all';
      list = windows;
    }
    const current = list.includes(target) ? target : list[0] ?? null;
    if (!samePool || !current || (state.start && current !== target)) {
      delete state.code;
      delete state.flip;
    }
    const codes = current?.groups[state.group]?.codes;
    if (!Array.isArray(codes) || !codes.includes(state.code)) delete state.code;
    state.start = current?.start ?? null;
    if (!current) state.detail = false;
    return { state, period, pool, current, list, stats: result, filterReset };
  }

  function transition(summary, state, patch) {
    const next = { ...state, ...patch };
    if (scope.some(key => next[key] !== state[key])) {
      if (!Object.hasOwn(patch, 'code')) delete next.code;
      delete next.flip;
    }
    if (next.period !== state.period && !Object.hasOwn(patch, 'start')) next.start = null;
    return derive(summary, next, validDay(patch.start));
  }

  function search(summary, query) {
    const term = query.trim();
    if (!term) return [];
    const results = [];
    for (const { id: period, pools } of summary.periods) {
      for (const { size, windows } of pools) {
        for (const { start, end, groups: books } of windows) {
          if (start.includes(term) || end.includes(term)) {
            results.push({ period, size, start, end, group: 'X', code: null });
          }
          for (const group of groups) {
            for (const code of books[group]?.codes ?? []) {
              if (code.includes(term)) results.push({ period, size, start, end, group, code });
            }
          }
        }
      }
    }
    return results;
  }

  const model = { validGroup, isMain, stats, parseHash, toHash, derive, transition, search };
  if (typeof module !== 'undefined' && module.exports) module.exports = model;
  if (typeof window !== 'undefined') window.FusionModel = model;
})();
