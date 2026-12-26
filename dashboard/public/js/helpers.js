/* ═══════════════════════════════════════════════════════════════
   OpenClaw Terminal · Helpers v2.0
   Pure utility functions — no DOM, no state
   ═══════════════════════════════════════════════════════════════ */

/** Format a number to fixed decimals; return '-' for invalid */
function fmt(n, d = 2) {
  if (n == null || Number.isNaN(+n)) return '-';
  return Number(n).toFixed(d);
}

/** Locale-formatted number */
function cn(n) {
  if (n == null || Number.isNaN(+n)) return '-';
  return Number(n).toLocaleString();
}

/** Safe HTML escape */
function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])
  );
}

/** Escape + newline → <br> */
function nl2br(s) {
  return escapeHtml(s).replace(/\n/g, '<br>');
}

/** Seconds elapsed → human-readable age */
function formatAge(seconds) {
  if (seconds == null || Number.isNaN(Number(seconds))) return '-';
  const v = Number(seconds);
  if (v < 60) return `${v}s`;
  if (v < 3600) return `${Math.floor(v / 60)}m`;
  if (v < 86400) return `${Math.floor(v / 3600)}h`;
  return `${Math.floor(v / 86400)}d`;
}

/** ISO timestamp → ms elapsed or null */
function isoAgeMs(value) {
  if (!value) return null;
  const ts = Date.parse(value);
  if (Number.isNaN(ts)) return null;
  return Math.max(0, Date.now() - ts);
}

/** Clamp a value */
function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

/** Simple array average */
function avg(arr = []) {
  const nums = (arr || []).filter(v => Number.isFinite(v));
  if (!nums.length) return null;
  return nums.reduce((a, b) => a + b, 0) / nums.length;
}

/** Market mode → Chinese label */
function marketModeLabel(mode) {
  return { fusion: '融合大屏', cn: '沪深A', hk: '港股', jp: '日股', kr: '韩股' }[mode] || mode || '-';
}

/** Provider label */
function formatProviderLabel(provider) {
  const v = String(provider || '').trim().toLowerCase();
  if (v === 'live') return 'live（官方直连）';
  if (v === 'mock') return 'mock（演示）';
  return provider || '-';
}

/** Candidate tag → CSS class name */
function tagClass(tag) {
  if (tag === '可买') return 't-tag t-tag--buy';
  if (tag === '观察') return 't-tag t-tag--watch';
  if (tag === '回避') return 't-tag t-tag--avoid';
  return 't-tag t-tag--watch';
}

/** Normalize TongDaXin-like security input on the client side */
function normalizeTdxClientInput(raw = '') {
  const input = String(raw || '').trim().toUpperCase().replace(/\s+/g, '');
  if (!input) return { input: raw, normalized: '', market: 'fusion', accepted: false };

  let match = input.match(/^(SH|SZ|BJ)[.#]?(\d{6})$/);
  if (match) {
    return { input: raw, normalized: match[2], market: 'cn', accepted: true, exchange: match[1] };
  }
  match = input.match(/^HK[.#]?(\d{1,5})$/);
  if (match) {
    return { input: raw, normalized: `${match[1].padStart(4, '0')}.HK`, market: 'hk', accepted: true, exchange: 'HK' };
  }
  match = input.match(/^(JP|T)[.#]?(\d{4})$/);
  if (match) {
    return { input: raw, normalized: `${match[2]}.T`, market: 'jp', accepted: true, exchange: 'JP' };
  }
  match = input.match(/^(KR|KS|KQ)[.#]?(\d{6})$/);
  if (match) {
    const suffix = match[1] === 'KQ' ? 'KQ' : 'KS';
    return { input: raw, normalized: `${match[2]}.${suffix}`, market: 'kr', accepted: true, exchange: suffix };
  }
  if (/^\d{6}$/.test(input)) return { input: raw, normalized: input, market: 'cn', accepted: true };
  if (/^\d{1,5}\.HK$/.test(input) || input === '^HSI') return { input: raw, normalized: input, market: 'hk', accepted: true };
  if (/^\d{4}\.T$/.test(input) || input === '^N225') return { input: raw, normalized: input, market: 'jp', accepted: true };
  if (/^\d{6}\.(KS|KQ)$/.test(input) || input === '^KS11' || input === '^KQ11') return { input: raw, normalized: input, market: 'kr', accepted: true };
  return { input: raw, normalized: input, market: 'fusion', accepted: false };
}
