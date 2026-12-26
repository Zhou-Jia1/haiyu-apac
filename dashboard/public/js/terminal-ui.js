/* ═══════════════════════════════════════════════════════════════
   OpenClaw Terminal · Component Library v2.0
   Reusable terminal UI primitives — returns HTML strings
   ═══════════════════════════════════════════════════════════════ */

const T = (() => {
  /* ── Status helpers ─────────────────────────────────────────── */
  function statusTone(status) {
    if (['ok', 'fresh', 'ready', 'configured', 'full', 'live'].includes(status))
      return { cls: 't-chip--ok', label: status };
    if (['slow', 'warm', 'watch', 'partial', 'mock'].includes(status))
      return { cls: 't-chip--warn', label: status };
    if (['error', 'down', 'stale', 'missing', 'none'].includes(status))
      return { cls: 't-chip--error', label: status };
    return { cls: 't-chip--info', label: status || 'idle' };
  }

  /* ── StatusChip ─────────────────────────────────────────────── */
  function chip(status) {
    const tone = statusTone(status);
    return `<span class="t-chip ${tone.cls}">${escapeHtml(tone.label)}</span>`;
  }

  /* ── Tag ─────────────────────────────────────────────────────── */
  function tag(label, variant = 'watch') {
    return `<span class="t-tag t-tag--${variant}">${escapeHtml(label)}</span>`;
  }

  /* ── Metric Card (stat card) ────────────────────────────────── */
  function stat(label, value, { variant = '', desc = '' } = {}) {
    const v = variant ? ` t-stat--${variant}` : '';
    return `<div class="t-stat${v}"><span class="t-stat__label">${escapeHtml(label)}</span><span class="t-stat__value">${value}</span>${desc ? `<span class="t-stat__desc">${escapeHtml(desc)}</span>` : ''}</div>`;
  }

  /* ── Metric Chip (small inline metric) ──────────────────────── */
  function metric(label, value, { cls = '' } = {}) {
    return `<div class="t-card--mini"><span class="t-label">${escapeHtml(label)}</span><div class="t-value ${cls}" style="font-size:17px;margin-top:4px">${value}</div></div>`;
  }

  /* ── Metric Grid ────────────────────────────────────────────── */
  function metricGrid(items = []) {
    if (!items.length) return '';
    return `<div class="g-4 mt-2">${items.map(i => metric(i.label, i.value, { cls: i.cls || '' })).join('')}</div>`;
  }

  /* ── Panel ──────────────────────────────────────────────────── */
  function panel(kicker, title, bodyHtml, { variant = '', copy = '' } = {}) {
    const v = variant ? ` t-panel--${variant}` : '';
    return `<div class="t-panel${v}">${kicker ? `<div class="t-kicker">${escapeHtml(kicker)}</div>` : ''}${title ? `<div class="t-title mt-1">${escapeHtml(title)}</div>` : ''}${copy ? `<div class="t-copy mt-1">${escapeHtml(copy)}</div>` : ''}<div class="mt-2">${bodyHtml}</div></div>`;
  }

  /* ── Hero card ──────────────────────────────────────────────── */
  function heroCard({ market = '', name = '', changePct = null, price = null, extra = '' } = {}) {
    const pct = changePct == null ? '-' : `${Number(changePct).toFixed(2)}%`;
    const cls = Number(changePct || 0) >= 0 ? 'up' : 'down';
    return `<div class="t-card"><div class="t-label">${escapeHtml(market)} ｜ ${escapeHtml(name)}</div><div class="t-big ${cls} mt-1">${pct}</div><div class="t-label mt-1">价格：${price == null ? '-' : cn(price)}${extra ? '<br>' + escapeHtml(extra) : ''}</div></div>`;
  }

  /* ── Heat Cell (sector heatmap) ─────────────────────────────── */
  function heatCell({ name = '', changePct = 0, leader = '', turnover = null, region = '' } = {}) {
    const pctRaw = Number(changePct);
    const hasPct = Number.isFinite(pctRaw);
    const pct = hasPct ? pctRaw : null;
    const cls = !hasPct ? 't-heat--flat' : (pct >= 0.6 ? 't-heat--pos' : pct <= -0.6 ? 't-heat--neg' : 't-heat--flat');
    const pctLabel = hasPct ? `${pct.toFixed(2)}%` : '-';
    const pctClass = !hasPct ? 't-label' : (pct >= 0 ? 'up' : 'down');
    const label = region ? `${region} · ${name}` : name;
    return `<div class="t-heat ${cls}"><div style="display:flex;justify-content:space-between;gap:8px"><b>${escapeHtml(label)}</b><span class="${pctClass}">${pctLabel}</span></div>${turnover != null ? `<div class="t-label mt-1">成交额 ${cn(turnover)} bn</div>` : ''}<div class="t-label mt-1">龙头：${escapeHtml(leader || '暂无')}</div></div>`;
  }

  /* ── News Block ─────────────────────────────────────────────── */
  function newsBlock({ sector = '', tone = '中性', summary = '', lead = '' } = {}) {
    const cls = tone === '利好' ? ' t-news--good' : tone === '利空' ? ' t-news--bad' : '';
    return `<div class="t-news${cls}"><div style="display:flex;justify-content:space-between;gap:8px"><b>${escapeHtml(sector)}</b>${chip(tone)}</div><div class="t-copy mt-1">${escapeHtml(summary || lead || '暂无摘要')}</div>${lead ? `<div class="t-label mt-1">代表：${escapeHtml(lead)}</div>` : ''}</div>`;
  }

  /* ── Report Point ───────────────────────────────────────────── */
  function reportPoint({ title = '', professional = '', punchline = '' } = {}) {
    return `<div class="t-report-point"><b>${escapeHtml(title)}</b>${professional ? `<div class="t-copy mt-1">${escapeHtml(professional)}</div>` : ''}${punchline ? `<div class="t-label mt-1">${escapeHtml(punchline)}</div>` : ''}</div>`;
  }

  /* ── Pick Item (candidate row) ──────────────────────────────── */
  function pickItem({ rank = 1, code = '', name = '', tag: tagLabel = '观察', score = 0, chgPct = 0, levels = {}, details = '', note = '', addIndex = null } = {}) {
    const cls = Number(chgPct || 0) >= 0 ? 'up' : 'down';
    const safeIndex = Number.isSafeInteger(Number(addIndex)) && Number(addIndex) >= 0 ? Number(addIndex) : null;
    return `<div class="t-card--mini mb-1"><div style="display:flex;justify-content:space-between;align-items:center"><b>#${rank} ${escapeHtml(code)} ${escapeHtml(name)}</b><span class="${cls}">${fmt(chgPct)}%</span></div><span class="${tagClass(tagLabel)}">${escapeHtml(tagLabel)}</span><div class="t-label mt-1">分数 ${fmt(score)} ｜ 进攻 ${fmt(levels.attack)} ｜ 防守 ${fmt(levels.defend)} ｜ 失效 ${fmt(levels.invalid)}</div>${details ? `<div class="t-label mt-1">${escapeHtml(details)}</div>` : ''}${note ? `<div class="t-copy mt-1">${escapeHtml(note)}</div>` : ''}${safeIndex != null ? `<div class="mt-1"><button class="btn-ghost" style="padding:2px 8px" data-sim-add-index="${safeIndex}">加入模拟计划</button></div>` : ''}</div>`;
  }

  /* ── Trade Row ──────────────────────────────────────────────── */
  function tradeRow({ asset = '', returnPct = null, entryDate = '', exitDate = '', holdDays = 0 } = {}) {
    const cls = Number(returnPct || 0) >= 0 ? 'up' : 'down';
    return `<div class="t-card--mini mb-1"><div style="display:flex;justify-content:space-between"><b>${escapeHtml(asset)}</b><span class="${cls}">${returnPct == null ? '-' : `${Number(returnPct).toFixed(2)}%`}</span></div><div class="t-label">${escapeHtml(entryDate)} → ${escapeHtml(exitDate)} ｜ ${cn(holdDays)} 天</div></div>`;
  }

  /* ── Factor Chip ────────────────────────────────────────────── */
  function factorChip(label, value) {
    return `<div class="t-card--mini" style="text-align:center"><span class="t-label">${escapeHtml(label)}</span><div style="font:700 15px/1.2 var(--font-display);margin-top:6px">${escapeHtml(String(value ?? '-'))}</div></div>`;
  }

  /* ── Workspace Chip ─────────────────────────────────────────── */
  function wsChip(title, desc) {
    return `<div class="t-card--mini"><b>${escapeHtml(title)}</b> ${escapeHtml(desc)}</div>`;
  }

  /* ── Board Item (key/value display) ─────────────────────────── */
  function boardItem(name, stat) {
    return `<div class="t-card--mini"><div class="t-heading" style="font-size:12px">${escapeHtml(name)}</div><div class="t-label mt-1">${stat}</div></div>`;
  }

  /* ── Server Status Row ──────────────────────────────────────── */
  function serverRow({ name = '', status = 'idle', latency = null, tools = '' } = {}) {
    return `<div class="mt-2"><b>${escapeHtml(name)}</b> ${chip(status)}<br><span class="t-label">latency ${latency != null ? `${fmt(latency, 1)}ms` : '-'} ｜ tools: ${escapeHtml(tools || '无')}</span></div>`;
  }

  /* ── Skeleton Loader ────────────────────────────────────────── */
  function skeleton(height = 40) {
    return `<div class="t-skeleton" style="height:${height}px"></div>`;
  }

  /* ── Empty State ────────────────────────────────────────────── */
  function empty(text = '暂无数据') {
    return `<div class="t-label" style="padding:12px 0;text-align:center">${escapeHtml(text)}</div>`;
  }

  /* ── Section Header ─────────────────────────────────────────── */
  function sectionHead(title, statusText = '') {
    return `<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px"><div class="t-heading">${escapeHtml(title)}</div>${statusText ? `<span class="t-label">${escapeHtml(statusText)}</span>` : ''}</div>`;
  }

  /* ── Public API ─────────────────────────────────────────────── */
  return {
    chip, tag, stat, metric, metricGrid, panel, heroCard,
    heatCell, newsBlock, reportPoint, pickItem, tradeRow,
    factorChip, wsChip, boardItem, serverRow,
    skeleton, empty, sectionHead, statusTone
  };
})();
