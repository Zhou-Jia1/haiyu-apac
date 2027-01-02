(function () {
  'use strict';

  const strategies = ['B', 'S', 'T', 'X'];
  const amounts = ['pricePnl', 'fees', 'slippage', 'netPnl'];
  const lotFields = ['symbol', 'buyDay', 'buyDate', 'sellDay', 'sellDate', 'qty', 'buyOpen', 'sellOpen', ...amounts, 'exitKind'];
  const tolerance = 0.01 + 1e-8;
  const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  const symbol = v => typeof v === 'string' && /^\d{5}$/.test(v);
  const count = v => Number.isSafeInteger(v) && v >= 0;
  const day = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) &&
    Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v;

  function scope(state) {
    if (!record(state)) return null;
    const { period, size, start, group } = state;
    if (!['earlier', 'holdout', 'diagnostic'].includes(period) || ![12, 24].includes(size) ||
        !day(start) || !strategies.includes(group)) return null;
    return { period, size, start, group };
  }

  function sum(rows) {
    const totals = { trades: rows.length, pricePnl: 0, fees: 0, slippage: 0, netPnl: 0 };
    for (const row of rows) {
      for (const key of amounts) totals[key] += row[key];
    }
    return totals;
  }

  // Near break-even the subtraction of two similar opens can swamp the true sign.
  // Align the archive decimals (including scientific notation) without rounding to cents.
  function decimalNet(lot) {
    const parts = [lot.sellOpen, lot.buyOpen, lot.qty, lot.fees, lot.slippage].map(value => {
      const [mantissa, exponent = '0'] = String(value).split('e');
      const [whole, fraction = ''] = mantissa.split('.');
      return { digits: BigInt(whole + fraction), places: fraction.length - Number(exponent) };
    });
    const scale = Math.max(0, ...parts.map(p => p.places));
    const [sell, buy, qty, fees, slippage] = parts.map(p => p.digits * 10n ** BigInt(scale - p.places));
    const net = (sell - buy) * qty - (fees + slippage) * 10n ** BigInt(scale);
    return Number(net + 'e-' + (2 * scale));
  }

  function calculate(lot) {
    const pricePnl = (lot.sellOpen - lot.buyOpen) * lot.qty;
    const raw = pricePnl - lot.fees - lot.slippage;
    const noise = 4 * Number.EPSILON * Math.max(lot.buyOpen, lot.sellOpen) * lot.qty;
    const netPnl = Number.isFinite(raw) && Math.abs(raw) <= noise ? decimalNet(lot) : raw;
    return { pricePnl, netPnl, flip: pricePnl > 0 && netPnl < 0 };
  }

  function lotError(lot, start, settledOn) {
    if (!record(lot)) return ['missing', '缺少配对记录'];
    if (lot.buyOpen == null || lot.sellOpen == null) return ['gap', '缺少买入或卖出开盘参考价'];
    const absent = lotFields.find(key => lot[key] == null);
    if (absent) return ['missing', '缺少配对字段 ' + absent];
    if (!symbol(lot.symbol)) return ['invalid', '股票代码应为五位数字'];
    if (![lot.buyDay, lot.buyDate, lot.sellDay, lot.sellDate].every(day) ||
        lot.buyDay >= lot.buyDate || lot.buyDate > lot.sellDay || lot.sellDay >= lot.sellDate ||
        (day(start) && lot.buyDay < start) || (settledOn && lot.sellDate > settledOn))
      return ['invalid', '计划日或实际成交日异常'];
    if (![lot.qty, lot.buyOpen, lot.sellOpen].every(n => Number.isFinite(n) && n > 0))
      return ['invalid', '数量和开盘参考价必须为正数'];
    if (!amounts.every(k => Number.isFinite(lot[k])) || lot.fees < 0 || lot.slippage < 0)
      return ['invalid', '金额无效或交易费、滑点为负'];
    if (!['STRATEGY', 'EXIT'].includes(lot.exitKind)) return ['invalid', '未知退出原因'];
    return null;
  }

  function contributions(rows) {
    const codes = new Map();
    for (const { symbol, netPnl } of rows) {
      const item = codes.get(symbol) || { symbol, trades: 0, netPnl: 0 };
      item.netPnl += netPnl;
      item.trades++;
      codes.set(symbol, item);
    }
    return [...codes.values()].sort((a, b) => Math.abs(b.netPnl) - Math.abs(a.netPnl));
  }

  function fifoError(rows, fills) {
    const previous = new Map();
    let minimum = 0;
    // Sort only a copy. Equal buy dates carry no intraday ordering evidence.
    const ordered = [...rows].sort((a, b) =>
      a.buyDate.localeCompare(b.buyDate) || a.sellDate.localeCompare(b.sellDate));
    for (const row of ordered) {
      const last = previous.get(row.symbol);
      if (last && row.sellDate < last.sellDate) return [row.symbol + ' 的买卖日期与先进先出顺序冲突', 'audit.lots'];
      // Adjacent FIFO slices can share at most one fill, on the same side and date.
      minimum += last?.buyDate === row.buyDate || last?.sellDate === row.sellDate ? 1 : 2;
      previous.set(row.symbol, row);
    }
    return fills < minimum ? ['成交笔数少于各股票配对所需的 ' + minimum + ' 笔', 'group.fillCount'] : null;
  }

  function freezeResult(value) {
    if (value === null || typeof value !== 'object') return value;
    for (const child of Object.values(value)) freezeResult(child);
    return Object.freeze(value);
  }

  function review(group, state = {}, summaryCodes) {
    const issues = [];
    const { lots, summary } = group?.audit ?? {};
    const symbols = new Set(Array.isArray(lots) ? lots.map(lot => lot?.symbol).filter(symbol) : []);
    const expected = Array.isArray(summaryCodes) ? new Set(summaryCodes) : null;
    const filters = { code: symbol(state?.code) && (expected ?? symbols).has(state.code) ? state.code : null,
      flip: state?.flip === true };
    const fillCount = count(group?.fillCount) ? group.fillCount : null;
    const result = { scope: scope(state), filters, issues, fillCount, totals: null, flipCount: null,
      rows: [], subtotal: null, codes: [], selectedNet: null, otherNet: null };
    function fail(status, reason, item = 'group') {
      if (!issues.length) issues.push({ item, reason, delta: null });
      return { ...result, status, reason };
    }
    if (state && Object.hasOwn(state, 'group') && !strategies.includes(state.group))
      return fail('missing', '仅主动策略提供可核对的买卖配对');
    if (!record(group) || !group.state) return fail('missing', '缺少该组记录或结算状态');
    if (group.state !== 'SETTLED') return fail('unsettled', '本组尚未结算');
    if (group.gapCount > 0 && count(group.gapCount)) return fail('gap', '存在 ' + group.gapCount + ' 项报价缺口');
    if (group.complete !== true || group.usable !== true || group.gapCount == null || !group.settledOn)
      return fail('missing', '本组记录不完整或缺少可用结算证据');
    if (!day(group.settledOn) || group.gapCount !== 0) return fail('invalid', '结算日期或报价缺口数异常');
    if (day(state?.start) && group.settledOn < state.start)
      return fail('invalid', '结算日期早于窗口起始日', 'group.settledOn');
    if (!Array.isArray(lots) || !record(summary)) return fail('missing', '缺少配对明细或归档汇总', 'audit');
    for (const [name, data, keys] of [
      ['summary', summary, ['trades', ...amounts]],
      ['group', group, ['fillCount', 'fees', 'slippage', 'pnl']],
    ]) {
      for (const key of keys) {
        const value = data[key], item = name + '.' + key;
        if (value == null) return fail('missing', '缺少字段 ' + item, item);
        if (!Number.isFinite(value) || (['fees', 'slippage'].includes(key) && value < 0))
          return fail('invalid', item + ' 金额无效', item);
      }
    }
    if (fillCount === null || fillCount > 2 * lots.length)
      return fail('invalid', '成交笔数与配对记录不符', 'group.fillCount');
    if (!count(summary.trades)) return fail('invalid', '配对段数异常', 'summary.trades');

    // Difference = recomputed minus archived. An empty ledger must be exactly zero.
    function compare(item, actual, stored, limit = lots.length ? tolerance : 0) {
      const delta = actual - stored;
      if (!Number.isFinite(delta) || Math.abs(delta) > limit) {
        issues.push({ item, reason: '复算与归档不符', delta: Number.isFinite(delta) ? delta : null });
      }
    }
    const all = [];
    for (const [index, lot] of lots.entries()) {
      const name = 'lots[' + index + ']';
      const error = lotError(lot, state?.start, group.settledOn);
      if (error) {
        issues.push({ item: name, reason: error[1], delta: null });
        return fail(error[0], '第 ' + (index + 1) + ' 段：' + error[1]);
      }
      const measured = calculate(lot);
      compare(name + '.pricePnl', measured.pricePnl, lot.pricePnl);
      compare(name + '.netPnl', measured.netPnl, lot.netPnl);
      all.push({ ...publicLot(lot), ...measured });
    }
    const conflict = fifoError(all, fillCount);
    if (conflict) return fail('invalid', ...conflict);
    const totals = sum(all);
    compare('summary.trades', totals.trades, summary.trades, 0);
    for (const key of amounts) compare('summary.' + key, totals[key], summary[key]);
    compare('group.pnl', totals.netPnl, group.pnl);
    compare('group.fees', totals.fees, group.fees);
    compare('group.slippage', totals.slippage, group.slippage);
    if (issues.length) return fail('invalid', '有 ' + issues.length + ' 项复算与归档不符');
    if (expected && (symbols.size !== expected.size || [...symbols].some(code => !expected.has(code))))
      return fail('invalid', '窗口摘要与配对明细的股票代码不一致', 'audit.lots');
    if (!lots.length) return { ...result, status: 'empty', reason: '本组无成交', totals, flipCount: 0 };

    const codes = contributions(all);
    const selected = codes.find(entry => entry.symbol === filters.code);
    const rows = all.filter(lot => (!selected || lot.symbol === filters.code) && (!filters.flip || lot.flip));
    return freezeResult({
      ...result, status: 'ok', reason: '整窗配对金额与结算一致', totals, codes, rows,
      flipCount: all.filter(lot => lot.flip).length, subtotal: sum(rows),
      selectedNet: selected?.netPnl ?? null,
      otherNet: selected ? sum(all.filter(lot => lot.symbol !== filters.code)).netPnl : null,
    });
  }

  function cell(value) {
    if (typeof value !== 'string') return String(value);
    const text = /^\s*[=+@-]|^[\t\r\n]/.test(value) ? "'" + value : value;
    return /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
  }

  function csv(result, state = {}) {
    const context = scope(state);
    if (!context || result?.status !== 'ok' || !Array.isArray(result.rows) || !result.rows.length ||
        !Array.isArray(result.codes) || !record(result.filters) ||
        Object.keys(context).some(key => context[key] !== result.scope?.[key])) return '';
    const { code, flip } = result.filters;
    const current = symbol(state.code) ? state.code : null;
    if (current && !result.codes.some(entry => entry.symbol === current)) return '';
    if (current !== code || flip !== (state.flip === true)) return '';
    const labels = ['synthetic', 'period', 'size', 'start', 'group', 'code', 'flip', ...lotFields, 'isFlip'];
    const prefix = [true, context.period, context.size, context.start, context.group, code ?? '', flip];
    const lines = [labels.join(',')];
    for (const lot of result.rows) {
      if (lotError(lot, context.start) || (code && lot.symbol !== code) || (flip && !lot.flip)) return '';
      const checked = calculate(lot);
      if (lot.pricePnl !== checked.pricePnl || lot.netPnl !== checked.netPnl || lot.flip !== checked.flip) return '';
      lines.push([...prefix, ...lotFields.map(key => lot[key]), lot.flip].map(cell).join(','));
    }
    const subtotal = sum(result.rows);
    if (Object.keys(subtotal).some(key => subtotal[key] !== result.subtotal?.[key])) return '';
    return '\ufeff' + lines.join('\r\n') + '\r\n';
  }

  // Project the public V6.3 schema at every level. Never serialize the surrounding app context.
  function pick(source, fields, children = {}) {
    if (!record(source)) return null;
    const output = {};
    for (const key of fields) {
      if (!Object.hasOwn(source, key)) continue;
      const v = source[key];
      output[key] = typeof v === 'string' || typeof v === 'boolean' || Number.isFinite(v) ? v : null;
    }
    for (const [key, project] of Object.entries(children)) {
      if (Object.hasOwn(source, key)) output[key] = project(source[key]);
    }
    return output;
  }

  const list = project => values => Array.isArray(values) ? values.map(project) : null;
  const only = test => values => Array.isArray(values) ? values.filter(test) : null;
  const named = (keys, project) => source => pick(source, [], Object.fromEntries(keys.map(k => [k, project])));
  const shifts = ['earlyBuy', 'lateBuy', 'lateSell'];
  const publicLot = lot => pick(lot, [...lotFields, 'proxyPnl', 'relativePnl', ...shifts]);
  const publicSummary = value => pick(value, [
    'trades', ...amounts, 'proxyLots', 'proxyPnl', 'relativePnl', 'firstBuy', 'entryLag', 'missedProxyPct',
  ], { shifts: named(shifts, shift => pick(shift, ['measured', 'better', 'delta'])) });
  const publicGroup = value => pick(value, [
    'state', 'complete', 'settledOn', 'returnPct', 'pnl', 'drawdownPct', 'gapCount', 'exposurePct',
    'turnoverPct', 'fillCount', 'fees', 'slippage', 'holdingDays', 'earlySalePct', 'stressReturnPct',
    'topSymbol', 'topPnl', 'restPnl', 'signalDays', 'usable', 'modelBuys',
  ], {
    trigger: t => pick(t, ['day', 'reason', 'nav', 'netNav', 'date']),
    audit: audit => pick(audit, [], { lots: list(publicLot), summary: publicSummary }),
  });
  const publicDecision = value => pick(value, [
    'day', 'asOf', 'regime', 'timingRegime', 'breadth', 'proxyClose', 'proxyMean', 'eligible', 'fallback',
  ], {
    weights: w => pick(w, ['trend', 'reversal', 'lowVol']),
    fit: f => pick(f, ['dates', 'samples', 'firstExitDate', 'lastExitDate', 'lastSignalDate']),
    extraT: only(symbol), extraX: only(symbol), stopped: only(v => strategies.includes(v)),
    targets: named(strategies, map => pick(map, Object.keys(map ?? {}).filter(symbol))),
  });

  function report(detail, state = {}, version, summaryCodes) {
    const context = scope(state);
    if (!context || version !== '6.3' || detail?.start !== context.start || !day(detail.end) ||
        detail.end < detail.start || !record(detail.groups) || !Array.isArray(detail.decisions) ||
        detail.decisions.length !== 12 || (detail.period != null && detail.period !== context.period) ||
        (detail.size != null && detail.size !== context.size)) return null;
    const window = pick(detail, ['start', 'end', 'days', 'asOf', 'comparable', 'deltaPct'], {
      issues: only(v => typeof v === 'string'),
      groups: named([...strategies, 'C', 'D'], publicGroup),
      decisions: list(publicDecision),
    });
    const result = review(detail.groups[context.group], state, summaryCodes);
    return { synthetic: true, version, ...context, currency: 'HKD', filters: result.filters, review: result, window };
  }

  const api = { review, csv, report };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') window.FusionReview = api;
})();
