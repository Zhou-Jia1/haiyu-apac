(() => {
  'use strict';

  // Keep gaps in the time scale. Never turn an order, fill or starting balance into a valuation.
  function series({ points = [], fills = [], orders = [] }, limit = points.length) {
    const days = points.slice(-limit).map(({ day, nav, breakBefore }, index) => ({
      day, index, nav: Number.isFinite(nav) ? nav : null, breakBefore, buy: 0, sell: 0, orders: 0
    }));
    const byDay = new Map(days.map(d => [d.day, d]));
    for (const trade of fills) {
      const d = byDay.get(trade?.date);
      if (d && trade.side === 'BUY') d.buy++;
      if (d && trade.side === 'SELL') d.sell++;
    }
    for (const order of orders) {
      if (order?.parentOrderId) continue;
      const d = byDay.get(order?.decisionDay);
      if (d) d.orders++;
    }
    const segments = [];
    let active;
    for (const d of days) {
      if (d.nav === null || d.breakBefore) active = null;
      if (d.nav === null) continue;
      if (!active) {
        active = [];
        segments.push(active);
      }
      active.push(d);
    }
    return { days, segments };
  }

  function scale(days, capital) {
    let low = Number.isFinite(capital) ? capital : Infinity;
    let high = Number.isFinite(capital) ? capital : -Infinity;
    for (const { nav } of days) {
      if (nav === null) continue;
      low = Math.min(low, nav);
      high = Math.max(high, nav);
    }
    if (low === high) {
      const pad = Math.abs(high) * .01 || 1;
      low -= pad;
      high += pad;
    }
    const span = high - low;
    const unit = 10 ** Math.floor(Math.log10(span / 4));
    const step = Math.max(.01, [1, 2, 2.5, 5, 10].find(n => n * unit >= span / 5) * unit);
    const first = Math.floor(low / step) * step;
    const count = Math.max(1, Math.ceil((high - first) / step));
    const ticks = Array.from({ length: count + 1 }, (_, i) => first + i * step);
    return { ticks, min: first - step * .28, max: ticks.at(-1) + step * .28 };
  }

  let instance = 0;
  const periods = [[7, '7日'], [14, '14日'], [0, '本轮']];
  function mount(host, book) {
    const { number, esc, ic } = window.DecisionShell;
    const { capital, onDay } = book;
    const hasCapital = Number.isFinite(capital);
    const gradient = 'hy-asset-gradient-' + ++instance;
    const events = new AbortController();
    const options = { signal: events.signal };
    let range = 0, data = series(book);
    const title = '<h2>资产走势</h2>';
    const empty = () => `<div class="hy-asset-empty">${ic('clock', 28)}
      <strong>等待首个有效估值</strong>
      ${hasCapital ? `<span>本轮本金 <b>${number(capital)}</b></span>` : ''}
      <p>${data.days.length ? '行情缺价，暂时无法确认完整净值。' : '尚无估值记录，完成首次估值后显示。'}</p>
    </div>`;
    if (!data.segments.length) {
      host.innerHTML = `<div class="hy-asset"><div class="hy-asset-head">${title}</div>${empty()}</div>`;
      return () => {};
    }

    host.innerHTML = `<div class="hy-asset">
      <div class="hy-asset-head">${title}
        <div class="hy-asset-key"><span>账户</span>${hasCapital ? '<span>本金</span>' : ''}</div>
        <small aria-live="polite"></small>
        <div class="hy-asset-range" role="group" aria-label="图表范围">${periods.map(([value, label]) =>
          `<button type="button" data-plot-range="${value}">${label}</button>`).join('')}</div>
      </div>
      <div class="hy-asset-plot">
        <div class="hy-asset-art"></div>
        <div class="hy-asset-days" role="group" aria-label="左右方向键选择日期，回车查看当天记录"></div>
        <div class="hy-asset-tip" hidden></div>
      </div>
    </div>`;
    const find = s => host.querySelector(s);
    const plot = find('.hy-asset-plot'), art = find('.hy-asset-art'), keys = find('.hy-asset-days');
    const tip = find('.hy-asset-tip'), ranges = host.querySelectorAll('[data-plot-range]');
    const amount = v => number(v, Number.isInteger(v) ? 0 : 2);
    function describe(d) {
      return [d.day, d.nav === null ? '缺价' : '账户 ' + number(d.nav),
        d.buy && '买入 ' + d.buy, d.sell && '卖出 ' + d.sell, d.orders && '委托 ' + d.orders
      ].filter(Boolean);
    }

    let painted;
    function draw() {
      const w = plot.clientWidth, h = plot.clientHeight;
      if (!w || !h) return;
      // The observer reports the initial size too. Do not replace live hit markers twice.
      if (painted?.data === data && painted.w === w && painted.h === h) return;
      painted = { data, w, h };
      tip.hidden = true;
      const { days, segments } = data;
      if (!segments.length) {
        art.innerHTML = '<div class="hy-asset-empty"><strong>这段时间暂无有效估值</strong><p>可切换到本轮查看较早记录。</p></div>';
        return;
      }
      const { min, max, ticks } = scale(days, capital);
      const last = segments.at(-1).at(-1);
      const badge = amount(last.nav), stale = last !== days.at(-1);
      const axis = Math.max(57, Math.max(badge.length, ...ticks.map(n => amount(n).length)) * 7.1 + 14);
      const start = 13, end = Math.max(start + 1, w - axis - 9), top = 28, base = h - 32;
      const step = (end - start) / Math.max(1, days.length - 1);
      const x = i => days.length === 1 ? (start + end) / 2 : start + i * step;
      const y = v => top + (max - v) * (base - top) / (max - min);
      const tagY = y(last.nav);
      const line = (v, name) => `<path class="hy-asset-${name}" d="M${start} ${y(v)}H${end}"/>`;
      const grid = ticks.map(t => line(t, 'grid') + (Math.abs(y(t) - tagY) < (stale ? 27 : 17) ? '' :
        `<text x="${w - 5}" y="${y(t) + 4}" text-anchor="end">${amount(t)}</text>`)).join('');
      const crossYear = days[0].day.slice(0, 4) !== days.at(-1).day.slice(0, 4);
      const n = Math.min(days.length, 7, Math.max(2, Math.floor((end - start) / (crossYear ? 90 : 56))));
      const dates = Array.from({ length: n }, (_, j) => {
        const i = n === 1 ? 0 : Math.round(j * (days.length - 1) / (n - 1));
        const anchor = n === 1 ? 'middle' : j === 0 ? 'start' : j === n - 1 ? 'end' : 'middle';
        const d = days[i];
        return `<text x="${x(i)}" y="${h - 9}" text-anchor="${anchor}">${esc(d.day.slice(crossYear ? 2 : 5))}</text>`;
      }).join('');
      const spots = new Set([last]);
      const curves = segments.map(points => {
        const a = points[0], b = points.at(-1);
        if (a === b) {
          spots.add(a);
          return '';
        }
        const path = points.map(p => `${x(p.index).toFixed(2)} ${y(p.nav).toFixed(2)}`).join('L');
        return `<path fill="url(#${gradient})" d="M${path}V${base}H${x(a.index)}Z"/>
          <path data-nav-segment d="M${path}"/>`;
      }).join('');
      // Measure distance between trades, not between valuations: sparse trades keep their labels.
      const marked = days.filter(d => d.buy || d.sell);
      const pins = new Map();
      const markers = marked.map((d, i) => {
        const px = x(d.index);
        const close = [marked[i-1], marked[i+1]].some(p => p && Math.abs(x(p.index) - px) < 24);
        if (close || d.nav === null || (d.buy && d.sell)) {
          const size = Math.min(6, Math.max(.5, step * .7));
          return `<g transform="translate(${px},7)">
            ${d.buy ? `<path class="hy-asset-buy" d="M-${size/2} 3L0 -2L${size/2} 3Z"/>` : ''}
            ${d.sell ? `<path class="hy-asset-sell" d="M-${size/2} 7L0 12L${size/2} 7Z"/>` : ''}
          </g>`;
        }
        pins.set(d.index, y(d.nav) - 30);
        spots.add(d);
        return `<g class="hy-asset-flag hy-asset-${d.buy ? 'buy' : 'sell'}" transform="translate(${px},${y(d.nav)})">
          <path d="M0 -3V-11"/><rect x="-10" y="-30" width="20" height="19" rx="5"/>
          <text text-anchor="middle" y="-16">${d.buy ? '买' : '卖'}</text>
        </g>`;
      }).join('');
      art.innerHTML = `<svg viewBox="0 0 ${w} ${h}" role="img" aria-label="账户资产走势，末次有效估值 ${esc(last.day)}，${badge}">
        <defs><linearGradient id="${gradient}" x2="0" y2="1">
          <stop stop-color="var(--hy-blue)" stop-opacity=".21"/>
          <stop offset="1" stop-color="var(--hy-blue)" stop-opacity=".005"/>
        </linearGradient></defs>
        ${grid}${dates}${hasCapital ? line(capital, 'capital') : ''}${curves}${markers}
        <rect class="hy-asset-price" x="${w - axis}" y="${tagY - (stale ? 19 : 11)}" width="${axis}" height="${stale ? 38 : 22}" rx="5"/>
        <g class="hy-asset-last" text-anchor="middle" transform="translate(${w - axis / 2},${tagY})">
          ${stale ? `<text y="-3">${esc(last.day.slice(5))}</text>` : ''}
          <text y="${stale ? 11 : 4}">${badge}</text>
        </g>
        ${[...spots].map(d => `<circle class="hy-asset-spot" cx="${x(d.index)}" cy="${y(d.nav)}" r="${d === last ? 4.8 : 3.8}"/>`).join('')}
      </svg>`;
      keys.style.inset = `0 ${w - end - 10}px ${h - base}px ${start - 10}px`;
      for (const [i, button] of Array.from(keys.children).entries()) {
        const left = i ? x(i) - step / 2 : start - 10;
        const right = i === days.length - 1 ? end + 10 : x(i) + step / 2;
        button.style.left = (left - start + 10) + 'px';
        button.style.width = (right - left) + 'px';
        button.style.setProperty('--day-x', (x(i) - left) + 'px');
        button.classList.toggle('hy-asset-pin', pins.has(i));
        if (pins.has(i)) button.style.setProperty('--pin-y', pins.get(i) + 'px');
      }
    }

    function update() {
      for (const button of ranges) button.setAttribute('aria-pressed', +button.dataset.plotRange === range);
      const { days } = data;
      const gaps = days.filter(d => d.nav === null).length;
      find('.hy-asset-head small').textContent = '近 ' + days.length + ' 个估值日' +
        (gaps ? ' · ' + gaps + ' 日缺价' : '');
      keys.innerHTML = data.segments.length ? days.map(d =>
        `<button type="button" data-plot-day="${esc(d.day)}" data-plot-index="${d.index}" tabindex="${d.index === days.length - 1 ? 0 : -1}"
          aria-label="${esc(describe(d).join('，'))}"></button>`).join('') : '';
      draw();
    }
    function preview(event) {
      const button = event.target.closest('[data-plot-day]');
      if (!button) return;
      const day = data.days[button.dataset.plotIndex];
      tip.innerHTML = describe(day).map(esc).join('<br>');
      tip.hidden = false;
      const left = keys.offsetLeft + button.offsetLeft + parseFloat(button.style.getPropertyValue('--day-x'));
      tip.style.left = Math.max(0, Math.min(plot.clientWidth - tip.offsetWidth,
        left > plot.clientWidth / 2 ? left - tip.offsetWidth - 12 : left + 12)) + 'px';
    }
    function hide() { tip.hidden = true; }
    for (const button of ranges) {
      button.addEventListener('click', () => {
        range = +button.dataset.plotRange;
        data = series(book, range || undefined);
        update();
      }, options);
    }
    keys.addEventListener('pointerover', preview, options);
    keys.addEventListener('pointerleave', hide, options);
    keys.addEventListener('focusin', event => {
      keys.querySelector('[tabindex="0"]').tabIndex = -1;
      event.target.tabIndex = 0;
      preview(event);
    }, options);
    keys.addEventListener('focusout', hide, options);
    keys.addEventListener('click', event => {
      const button = event.target.closest('[data-plot-day]');
      if (button) onDay?.(button.dataset.plotDay);
    }, options);
    keys.addEventListener('keydown', event => {
      const button = event.target;
      const next = { ArrowLeft: button.previousElementSibling, ArrowRight: button.nextElementSibling,
        Home: keys.firstElementChild, End: keys.lastElementChild }[event.key];
      if (event.key === 'Escape') hide();
      if (!next) return;
      event.preventDefault();
      next.focus({ preventScroll: true });
    }, options);
    const observer = new ResizeObserver(draw);
    observer.observe(plot);
    update();
    return () => {
      events.abort();
      observer.disconnect();
    };
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = { series };
  if (typeof window !== 'undefined') window.DecisionChart = { mount };
})();
