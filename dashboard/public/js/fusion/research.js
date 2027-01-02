(function () {
  'use strict';
  const { esc, fmt, pct, signed, money, no, pressed, names, years, icon, ctl,
    action, head, row, grid, fact, rail, top } = window.FusionUI;
  const { isMain, validGroup } = window.FusionModel;
  const { review } = window.FusionReview;
  const groups = ['X','B','S','T'];
  const refs = ['X','C','D'];
  const regimes = { up:'上行', range:'震荡', down:'下行', highRisk:'风险退出', insufficient:'数据不足' };
  const reasons = { TARGET:'触及收益目标', LOSS:'触及亏损线', EXPIRY:'期限届满' };
  const label = (map, key) => Object.hasOwn(map,key) ? map[key] : '—';
  const historyLabel = id => id === 'earlier' ? 'V6.3 复验' : '旧期诊断';
  const selectedNo = c => c.current ? no(c.pool.windows.indexOf(c.current)) : '—';
  const duration = w => esc(w.start) + ' — ' + esc(w.end);
  const issue = w => Array.isArray(w.issues) && w.issues.length ? w.issues.map(esc).join('；') : '缺少完整的可比记录';
  const num = (n, digits = 0) => fmt(n, digits);
  const note = text => `<div class="note">${text}</div>`;
  const groupNames = () => groups.map(k => names[k]).join('、');

  function filters(c) {
    const options = c.summary.periods.map(p => `<option value="${esc(p.id)}" ${c.period.id === p.id ? 'selected' : ''}>${years[p.id]} ${p.id === 'earlier' ? '复验' : '诊断'}</option>`);
    const pools = c.period.pools.map(p => `<button data-pool="${p.size}"${pressed(c.pool.size === p.size)}>${p.size === 12 ? '原池' : '扩展池'} ${p.size}</button>`);
    return `<div class="row ctrl"><select aria-label="切换历史时期" class="ctl" id="period">${options.join('')}</select>
      <div class="seg" role="group" aria-label="股票池">${pools.join('')}</div></div>`;
  }

  function title(c, terminal) {
    const caption = terminal ? `港股 · ${years[c.period.id]} · ${c.stats.main.length} 个可比窗口`
      : '港股组合策略 · 每窗 10 万港元 · 60 个交易日，另设 5 日结算';
    const tag = '合成行情 · 非真实历史收益';
    return `<div class="flex pageTitle"><div><div class="row wrap">
      <h1>${terminal ? '研究终端' : '策略收益总览'}</h1>
      <span class="pill ${c.period.id === 'earlier' ? 'warn' : 'flat'}">${tag}</span>
      ${terminal ? action('overview','返回总览','left') : ''}</div>
      <p>${caption}</p></div>${filters(c)}</div>`;
  }

  function summary(c, terminal) {
    const s = c.stats, n = s.main.length;
    const list = [
      ['平均每窗净盈亏',money(s.net) + '<em>港元</em>',`${n} / ${c.pool.windows.length} 窗可比`],
      ['平均费后收益',signed(s.mean,3),`较原版 ${signed(s.delta,3,'')} 个百分点`],
      ['最差回撤',pct(s.drawdown),'亏损触发线 10%'],
      ['结算达标',n ? `${s.hits}<em>/ ${n} 窗</em>` : '—',`${n ? s.wins+' 窗盈利 · ' : ''}目标 8%`]
    ];
    if (terminal) {
      list.push(['每窗本金','100,000 HKD']);
      return `<div class="tape">${list.map(([name,value]) => `<span>${name}<b>${value}</b></span>`).join('')}</div>`;
    }
    return `<dl class="box summary">${list.map(([name,value,tip],i) => `<div class="${i ? '' : 'large'}">
      <dt>${name}</dt><dd>${value}</dd><dd class="hint">${tip}</dd></div>`).join('')}</dl>`;
  }

  function valueFor(w, delta) {
    if (!isMain(w)) return null;
    return w.groups.X.returnPct - (delta ? w.groups.B.returnPct : 0);
  }

  function chart(c) {
    const all = c.pool.windows, delta = c.state.plot === 'delta';
    const unit = delta ? ' 个百分点' : '%';
    const scale = Math.max(8, Math.ceil(Math.max(...all.map(w => Math.abs(valueFor(w,delta) ?? 0))) / 2) * 2);
    const lines = [0,25,50,75,100];
    const bars = all.map((w,i) => {
      const v = valueFor(w,delta), picked = w === c.current;
      const h = Math.abs(v ?? 0) * 50 / scale;
      const kind = v === null ? 'hatch' : v > 0 ? 'up' : v < 0 ? 'down' : 'zero';
      const style = v === null ? '' : `style="top:${50 - (v > 0 ? h : 0)}%;height:max(2px,${h}%)"`;
      const text = `窗口 ${no(i)} · ${esc(w.start)} · ${v === null ? '不可比' : fmt(v,3) + unit}`;
      return `<button class="col ${picked ? 'selected' : ''}" data-start="${esc(w.start)}" data-no="${no(i)}"
        title="${text}" aria-label="${text}" aria-pressed="${picked}"><i class="${kind}" ${style}></i></button>`;
    });
    const toggle = `<div class="seg"><button data-plot="net"${pressed(!delta)}>净收益</button>
      <button data-plot="delta"${pressed(delta)}>较原版</button></div>`;
    const w = c.current;
    const line = w ? `<span>窗口 ${selectedNo(c)}　<b class="num">${duration(w)}</b></span>
      <span>${isMain(w) ? (delta ? '较原版 ' : '费后 ') + signed(valueFor(w,delta),3,unit) : '不可比'}</span>
      ${action('detail','看明细')}` : '<span>无匹配窗口</span>' + action('gaps','查看缺口');
    return `<article class="box chartBox">${head('逐窗表现',toggle)}
      <div class="chart"><div class="flex chartText"><div class="row">
      <span class="legend"><i class="swatch up"></i>正值</span><span class="legend"><i class="swatch down"></i>负值</span>
      <span class="legend"><i class="swatch hatch"></i>不可比</span></div><span>单位：${unit.trim()}</span></div>
      <div class="plotWrap"><div class="axis" aria-hidden="true">${lines.map(t =>
        `<span style="top:${t}%">${(50-t)*scale/50}</span>`).join('')}</div>
      <div class="plot">${lines.map(t => `<i class="line ${t === 50 ? 'zero' : ''}" style="top:${t}%"></i>`).join('')}
      <div class="columns">${bars.join('')}</div></div></div>
      <div class="flex chartFoot"><span>${esc(all[0].start.slice(0,7))}</span>
      <span>各窗独立 · 点柱选窗</span><span>${esc(all.at(-1).end.slice(0,7))}</span></div></div>
      <div class="chipline" aria-live="polite">${line}</div></article>`;
  }

  function passive(c) {
    const { common, controls, canAssessCommon } = c.stats, n = common.length;
    const body = refs.map(k => {
      const v = controls[k];
      return row([names[k], signed(v.mean,3), pct(v.drawdown),
        n ? `${v.wins} / ${n}` : '—',k === 'X' ? '自身' : signed(v.delta,3,'')]);
    });
    const status = n === 0 ? '三方没有共同可比窗口。' : !canAssessCommon ? '仅有 1 窗，属单例，不判断稳定性。'
      : '仅统计三方同时可比的窗口，样本与上方总览不同。';
    return `<article class="box passive">${head('被动持有对照',action('common',`共同可比 ${n} / ${c.pool.windows.length} 窗`))}
      ${grid(['策略','平均收益','最差回撤','盈利窗','组合领先 / 百分点'],body,'组合与被动持有对照')}
      <p class="fine">${n === c.stats.main.length && canAssessCommon ? '三方使用同一批可比窗口。' : status}</p></article>`;
  }

  function activeWindow(c, terminal) {
    const w = c.current, g = w?.groups.X;
    const prev = ctl('prev','上一窗口','left',c.list.length < 2);
    const next = ctl('next','下一窗口','right',c.list.length < 2);
    const heading = head(w ? `窗口 ${selectedNo(c)} · 复盘` : '窗口复盘',`<div class="row">${prev}${next}</div>`);
    if (!w) return `<article class="box focusBox">${heading}<div class="sidebox">无匹配窗口。
      <button class="subtle" data-filter="all">显示全部</button></div></article>`;
    const canCompare = isMain(w);
    const fill = g && Number.isInteger(g.fillCount) ? g.fillCount + ' 笔' : '—';
    const cost = Number.isFinite(g?.fees) && Number.isFinite(g?.slippage)
      ? fmt(g.fees+g.slippage) + ' 港元' : '—';
    const facts = [
      fact('平均仓位',pct(g?.exposurePct)),fact('本窗回撤',pct(g?.drawdownPct)),
      fact('交易费与滑点',cost),fact('模拟成交',fill)
    ];
    if (terminal) {
      facts.push(fact('首次买入',esc(g?.firstBuy || (g?.fillCount === 0 ? '未买入' : '—'))),
        fact('模型回退',num(w.fallbackCount) + ' 次'));
    }
    const trigger = g?.trigger?.reason === 'TARGET' && validGroup(g) && g.returnPct < 8
      ? '<p class="note warn">曾触及目标，结算未达标。</p>' : '';
    return `<article class="box focusBox">${heading}<div class="sidebox">
      <div class="mute num">${duration(w)}</div>
      <div class="focusamt num">${canCompare ? money(g.pnl) : '—'}</div>
      <p class="mute">${canCompare ? '组合净盈亏 · 港元' : '主比较不可用'}</p>
      ${canCompare ? trigger : note(issue(w))}
      <dl>${facts.join('')}</dl>
      <button class="ic cta" data-act="${terminal ? 'detail' : 'terminal'}">${terminal ? '决策与成交' : '深入复盘'}${icon('arrow')}</button>
      </div></article>`;
  }

  function stability(c) {
    const s = c.stats, n = s.main.length;
    const fallback = c.pool.windows.reduce((count,w)=>count+w.fallbackCount,0);
    return `<article class="box audit">${head('稳定性检查',action('help','看口径','info'))}
      <div class="sidebox"><dl>
      ${fact('费后中位数',signed(s.median,3))}
      ${fact('双倍成本均值 · '+s.stressCount+' 窗',signed(s.stress,3))}
      ${fact('去掉最好一窗',signed(s.trimmed,3))}
      ${fact('模型回退 · 全池',fallback+' 次')}
      </dl><div class="coverage"><span>主比较覆盖</span>${action('gaps',`${n} / ${c.pool.windows.length} 窗`)}</div>
      <div class="track"><i style="width:${n*100/c.pool.windows.length}%"></i></div>
      <small>${s.canAssess ? '每窗独立结算，不是连续账户曲线。' : '可比窗口不足，不判断稳定性。'}</small></div></article>`;
  }

  function activeFilter(c) {
    if (c.state.filter === 'all') return '';
    const scope = c.state.filter === 'loss' ? '亏损' : '缺口';
    return `<div class="activeFilter"><span>仅浏览${scope}窗口 · ${c.list.length} 窗，筛选不改变统计。</span>
      <button class="subtle" data-filter="all">清除筛选</button></div>`;
  }

  function tray(c) {
    const choices = [['all','全部'],['loss','亏损'],['gap','缺口']];
    const rows = c.list.map(w => {
      const idx = c.pool.windows.indexOf(w), on = c.current === w;
      const btn = `<button aria-pressed="${on}">${no(idx)}　${esc(w.start.slice(2))}</button>`;
      return row([btn,signed(valueFor(w,false)),isMain(w) ? pct(w.groups.X.drawdownPct,1) : '—'],
        `class="selectable ${on ? 'selected' : ''}" data-start="${esc(w.start)}"`);
    });
    return `<details class="box tray"><summary>窗口列表 <span>${c.list.length} 窗</span></summary>
      <div class="selection"><div class="seg">${choices.map(([key,name]) =>
        `<button data-filter="${key}"${pressed(c.state.filter===key)}>${name}</button>`).join('')}</div></div>
      <p class="filterNote">亏损仅看可比窗，缺口指主比较不可用。筛选不改变统计。</p>
      ${rows.length ? grid(['编号　开始日','净收益','回撤'],rows,'筛选窗口') : '<p class="sidebox mute">无匹配窗口</p>'}</details>`;
  }

  function loading(c) {
    if (!c.error) return '<p role="status" class="note">正在读取该窗口的决策与成交…</p>';
    return `<div role="alert" class="note warn">该窗口详情读取失败。
      ${c.offline ? '请重新打开完整离线页。' : action('retry','重试')+' <a href="/profit-cross.html">查看原报告</a>'}</div>`;
  }

  function plan(c, full) {
    if (!c.current) return '';
    if (!c.detail) return loading(c);
    const k = full ? c.state.group : 'X';
    const decisions = c.detail.decisions;
    if (!Array.isArray(decisions) || decisions.length !== 12 || decisions.some(d => {
      const targets = d?.targets?.[k];
      return !Array.isArray(d?.stopped) || !targets || typeof targets !== 'object' || Array.isArray(targets);
    })) return note('调仓计划证据不足。');
    const rows = decisions.slice(0, full ? undefined : 5).map(d => {
      const targets = Object.entries(d.targets[k]);
      const regime = label(regimes, ['T','X'].includes(k) ? d.timingRegime : d.regime);
      const allocation = targets.length ? targets.map(([code,weight]) =>
        `<span class="allocation">${esc(code)} <b>${pct(weight)}</b></span>`).join(' ') : '无买入目标';
      const flags = [d.stopped.includes(k) ? '已触线' : '',d.fallback && ['S','X'].includes(k) ? '模型回退' : ''].filter(Boolean);
      const cells = [esc(d.day),regime,num(d.eligible),d.stopped.includes(k) ? '已触线' : targets.length + ' 只',
        Number.isFinite(d.breadth) ? pct(d.breadth*100,1) : '—'];
      if (full) {
        cells.splice(1,0,esc(d.asOf));
        cells[4] = allocation;
        cells.push(flags.join(' · ') || '—');
      }
      return row(cells);
    });
    const columns = full ? ['计划日','依据日','市况','过线','目标仓位','上涨占比','风控 / 模型']
      : ['计划日','市况','过线','目标数','上涨占比'];
    return grid(columns,rows,'调仓计划');
  }

  function render(c) {
    const terminal = c.state.view === 'terminal';
    const preview = terminal && c.current ? `<article class="box plan">
      ${head('调仓计划 · 窗口 '+selectedNo(c),action('combinationPlans','全部计划'))}
      ${plan(c,false)}<p class="fine">组合策略 · 计划日不等于成交日</p></article>` : '';
    const disclosure = c.offline ? '离线历史页，不读取本机账户' :
      c.health?.dataMode === 'demo' ? '本机账户为演示模式' : c.health ? '账户与历史研究分开记录' : '本机服务未连接';
    return `${rail(c)}<main class="main">${top(c)}${terminal ? summary(c,true) : ''}
      <div class="page">${title(c,terminal)}${activeFilter(c)}${terminal ? '' : summary(c,false)}
        <div class="frameGrid">${terminal ? tray(c) : ''}
          ${chart(c)}${activeWindow(c,terminal)}${passive(c)}${stability(c)}${preview}
        </div>
        <footer class="foot">V6.3 合成示例 · 已扣交易费与滑点，不含分红 · ${disclosure} · 非实盘收益</footer>
      </div></main>`;
  }

  function comparison(c) {
    const s = c.stats;
    const rows = s.common.map(w => row([
      `<button class="subtle" data-start="${esc(w.start)}">${esc(w.start)}</button>`,
      ...refs.map(k => signed(w.groups[k].returnPct,3)),
      signed(w.groups.X.returnPct - w.groups.C.returnPct,3,''),
      signed(w.groups.X.returnPct - w.groups.D.returnPct,3,'')
    ]));
    const status = !s.common.length ? '本期没有三方共同可比的窗口。'
      : !s.canAssessCommon ? '仅有 1 窗，属单例，不能判断稳定性。' : '点开始日可返回该窗。';
    return `<p>主比较 ${s.main.length} 窗，三方共同可比 ${s.common.length} 窗。${status}</p>
      ${rows.length ? grid(['开始日','组合','等权','02800','较等权','较 02800'],rows,'相同窗口逐一对照') : ''}
      ${note('两列相对差的单位为百分点。只在原版和组合可比，且等权、02800 都有完整结算数据时纳入。')}
      ${action('gaps','核对未纳入的日期')}`;
  }

  function gaps(c) {
    return `<p>主比较 ${c.stats.main.length} / ${c.pool.windows.length} 窗，三方共同可比 ${c.stats.common.length} 窗。</p>
      ${note('窗口可比性根据各组价格和市场状态判断。等权开局未全买入等提示不一定导致整窗排除。')}
      ${c.pool.windows.map((w,i) => `<button class="gapLine" data-start="${esc(w.start)}">
        <span><b>${no(i)}　${esc(w.start)}</b><small>${!isMain(w) ? '主比较缺口' :
          c.stats.common.includes(w) ? '共同可比' : '被动对照缺口'}</small></span>
        ${w.issues?.length ? `<small>${issue(w)}</small>` : ''}</button>`).join('')}`;
  }

  function groupGrid(w,k,reviews) {
    const rows = [...groups,'C','D'].map(key => {
      const g = w.groups[key], checked = reviews[key];
      const valid = validGroup(g) && (!checked || checked.totals);
      const status = !g ? '无记录' : g.state !== 'SETTLED' ? '未结算' : valid ? '完整' :
        checked?.status === 'invalid' ? '核对异常' : '证据不足';
      return row([names[key],valid ? signed(g.returnPct,3) : '—',valid ? pct(g.drawdownPct) : '—',
        num(g?.fillCount),status],key === k ? 'class="selected"' : '');
    });
    return grid(['同窗对照','费后收益','回撤','成交笔数','记录'],rows,'四组策略与两项被动对照');
  }

  function book(g, verified) {
    if (!g) return note('本窗没有该组记录。');
    const valid = validGroup(g) && verified, settled = g.state === 'SETTLED';
    const trigger = g.trigger, outcome = !settled ? '未结算' : !valid ? '结算未经核验' :
      g.returnPct >= 8 ? '结算达标' : '结算未达标';
    const final = valid && Number.isFinite(g.pnl) ? fmt(100000 + g.pnl) : '—';
    return `<div class="bookTop"><h3>触发与结算 · 港元</h3><b class="pill flat">${outcome}</b></div>
      <div class="bookSteps"><div><small>${label(reasons,trigger?.reason)} · ${esc(trigger?.day || '—')}</small>
        <b>${fmt(trigger?.nav)}</b><small>触发时净值</small></div>
        ${icon('arrow')}<div><small>结算 · ${valid ? esc(g.settledOn || '—') : '—'}</small>
        <b>${final}</b><small>结算净值</small></div></div>`;
  }

  function amounts(values) {
    return `<dl class="reviewAmounts">
      ${fact('价格盈亏',money(values.pricePnl))}
      ${fact('− 交易费',fmt(values.fees))}
      ${fact('− 滑点',fmt(values.slippage))}
      ${fact('= 费后净盈亏',money(values.netPnl))}
    </dl>`;
  }

  const reviewStates = { ok:'核对一致', empty:'本组无成交', unsettled:'未结算',
    missing:'证据不足', gap:'报价缺口', invalid:'核对异常' };
  const section = { group:'整组结算', summary:'归档汇总', audit:'配对记录' };
  const fields = { pricePnl:'价格盈亏', netPnl:'净损益', pnl:'净额', fees:'交易费',
    slippage:'滑点', fillCount:'成交笔数', trades:'配对段数', lots:'买卖配对', symbol:'股票代码',
    buyDay:'计划买入日', sellDay:'计划卖出日', buyDate:'买入日', sellDate:'卖出日', qty:'数量',
    buyOpen:'买入开盘价', sellOpen:'卖出开盘价', exitKind:'退出原因' };

  function explanation(reason) {
    return esc(reason.replace(/\b(?:(group|summary)\.)?([A-Za-z]+)\b/g, (word,source,field) =>
      Object.hasOwn(fields,field) ? (source ? section[source] + ' · ' : '') + fields[field] : word));
  }

  function reviewIssue({item,reason,delta}) {
    const [source, field] = item.split('.');
    const slice = /^lots\[(\d+)\]$/.exec(source);
    const title = slice ? '第 ' + (Number(slice[1]) + 1) + ' 段' : label(section,source);
    const value = delta === null ? explanation(reason) : field === 'trades' ? signed(delta,0,' 段') : money(delta) + ' 港元';
    return `<li><span>${title}${field ? ' · ' + label(fields,field) : ''}
      <small>${esc(item)}</small></span><b>${value}</b></li>`;
  }

  function reviewTop(g,r) {
    const entries = g?.audit?.lots;
    const count = Array.isArray(entries) ? entries.length : '—';
    const deltas = r.issues.some(i => i.delta !== null);
    const warning = r.totals ? '' : `<div class="note warn" role="alert">${explanation(r.reason)}
      ${deltas ? '。差额 = 复算值 − 归档值。' : ''}
      ${deltas || r.issues.length > 1 ? `<ul>${r.issues.map(reviewIssue).join('')}</ul>` : ''}</div>`;
    return `<section class="reviewTop" data-review="${r.status}">
      <div class="flex flow"><h3>本组整窗核对 · 港元</h3>
        <span class="pill ${r.totals ? 'flat' : 'warn'}">${reviewStates[r.status]}</span></div>
      ${r.totals ? amounts(r.totals) : warning}
      <div class="flex flow"><small>${num(r.fillCount)} 笔成交 · ${count} 段配对${r.flipCount === null ? '' : ' · ' + r.flipCount + ' 段费后转亏'}</small>
        ${action('lots','查看买卖配对')}</div>
    </section>`;
  }

  function lotGrid(entries,raw = false) {
    const rows = entries.map(l => row([
      esc(l?.symbol),money(l?.netPnl),money(l?.pricePnl),fmt(l?.fees),fmt(l?.slippage),
      esc(l?.buyDate),esc(l?.sellDate),fmt(l?.qty,8),fmt(l?.buyOpen,4),fmt(l?.sellOpen,4),
      esc(l?.buyDay),esc(l?.sellDay),label({ EXIT:'强制退出', STRATEGY:'策略调仓' },l?.exitKind)
    ]));
    return grid(['代码','净盈亏','价格盈亏','交易费','滑点','买入日','卖出日','数量',
      '买入开盘价','卖出开盘价','计划买入','计划卖出','原因'],rows,raw ? '原始配对 · 未核验' : '逐笔买卖配对');
  }

  function lotActions(c,r) {
    const blocked = r.status !== 'ok' ? reviewStates[r.status] : !r.rows.length ? '没有匹配的配对' : '';
    return `<div class="reviewTools">
      <button data-act="csv"${blocked ? ' disabled aria-describedby="csvReason"' : ''}>筛选 CSV</button>
      <button data-act="json">${r.totals ? '整窗' : '诊断'} JSON</button>
      <button data-act="copy">复制${c.fragmentOnly ? '片段' : '链接'}</button>
    </div>
    ${blocked ? `<small id="csvReason">${esc(blocked)}，无法导出 CSV。</small>` : ''}
    ${c.fragmentOnly ? '<small>离线片段仅适用于同一文件。打开文件，将地址栏中从 # 开始的内容替换为片段并回车。</small>' : ''}
    <div id="exportNotice" role="status" aria-live="polite"></div>
    <input id="copyText" aria-label="手动复制复盘地址" type="text" readonly hidden>`;
  }

  function lots(c,g,r) {
    const { code, flip } = r.filters;
    const clear = `<button class="subtle" data-act="clearLots">清空筛选</button>`;
    const actions = lotActions(c,r);
    if (r.status !== 'ok') {
      const raw = g?.audit?.lots;
      const gap = r.status === 'gap' && Array.isArray(raw) && raw.length;
      return `<h3>买卖配对${gap ? ' · 原始记录（未核验）' : ''}</h3>
        ${gap ? '<small>报价缺口尚未补齐。仅展示整组原始记录，不作贡献归因或筛选。</small>' : ''}
        ${c.state.code || c.state.flip ? clear : ''}${actions}${gap ? lotGrid(raw,true) : ''}`;
    }
    const chips = r.codes.map(item => `<button data-code="${esc(item.symbol)}"${pressed(code === item.symbol)}>
      ${esc(item.symbol)} ${money(item.netPnl)} <small>${item.trades} 段</small></button>`);
    const contribution = code ? `<p class="reviewContribution">
      <span>${esc(code)} 全部配对 ${money(r.selectedNet)}</span>
      <span>其他代码 ${money(r.otherNet)}</span></p>` : '';
    return `<div class="flex flow"><h3>买卖配对 · 港元</h3>
      <small>首次买入 ${esc(g.audit.summary.firstBuy || '—')}</small></div>
      <small>各代码整窗净贡献 · 不受转亏筛选影响</small>
      <div class="lotCodes" role="group" aria-label="按股票代码筛选">
        <button data-code=""${pressed(!code)}>全部代码</button>${chips.join('')}</div>
      ${contribution}
      <div class="reviewFilter"><button data-act="flip"${pressed(flip)}>费后转亏 · 全组 ${r.flipCount} 段</button>
        <small>价格盈利，扣除交易费和滑点后亏损</small>${clear}</div>
      <div aria-live="polite">
        <div class="flex flow"><h3>筛选小计 · 显示 ${r.subtotal.trades} 段</h3>
          <small>交易成本 ${fmt(r.subtotal.fees + r.subtotal.slippage)} 港元</small></div>
        ${amounts(r.subtotal)}
        ${r.rows.length ? '' : note('没有匹配的配对。请更换代码、关闭费后转亏或清空筛选。')}
      </div>
      ${actions}
      ${r.rows.length ? lotGrid(r.rows) : ''}
      ${note('净盈亏 = 价格盈亏 − 交易费 − 滑点。金额按原值汇总后舍入。买卖按先进先出配对，同一笔成交可能拆成多段。横向滑动查看日期、价格和退出原因。')}`;
  }

  function details(c) {
    const w = c.detail;
    if (!w) return loading(c);
    const k = c.state.group, g = w.groups[k];
    const reviews = Object.fromEntries(groups.map(group =>
      [group,review(w.groups[group],{ ...c.state, group },c.current.groups[group]?.codes)]));
    const r = reviews[k];
    const tabs = groups.map(key => `<button data-group="${key}"${pressed(key === k)}>${names[key]}</button>`);
    return `<div class="seg strategy" role="group" aria-label="复盘策略">${tabs.join('')}</div>
      ${reviewTop(g,r)}
      ${book(g,r.totals)}${!isMain(w) ? note('本窗不进入主比较：'+issue(w)) : ''}
      ${groupGrid(w,k,reviews)}
      <div id="plans"><h3>${names[k]} · 调仓计划</h3>
        <small>按依据日可见的数据决策。目标是计划仓位，不等于实际成交。</small>${plan(c,true)}</div>
      <div id="lots" tabindex="-1">${lots(c,g,r)}</div>`;
  }

  function help(c) {
    return `<h3>港股合成示例，不是账户余额</h3>
      <p>${years[c.period.id]} · ${historyLabel(c.period.id)} · ${c.pool.size} 只股票。每个窗口独立从 10 万港元开始，60 个交易日决策，另留 5 日结算。每五日调仓，每日检查风险。不复利、不年化。</p>
      <h3>达标看结算</h3><p>目标 +8%，亏损线 −10%。触线后撤销未成交委托，持仓按后续可信开盘价模拟退出。触发时净值与最终到账可能不同。</p>
      <h3>为什么两个均值不同？</h3><p>首页用原版和组合均可比的日期。被动对照要求这些日期的等权持有和 02800 也完整。缺价不填零。相对差为组合减对照，单位是百分点。</p>
      <h3>如何检查稳定性？</h3><p>中位数看典型窗口，双倍成本使用原研究的压力结果，去掉最好一窗再平均可检查结果是否过度依赖个别窗口。仅一窗不作稳定性判断。</p>
      <h3>费用与边界</h3><p>${groupNames()}采用相同费用假设，单边交易费 0.10%、滑点 0.05%，不计分红。按原值汇总后显示舍入值。仅日期和代码来自研究设计，价格由程序生成，不代表真实表现。</p>
      ${c.offline ? '' : '<a class="subtle" href="/profit-cross.html">查阅 V6.3 原始报告 →</a>'}`;
  }

  function popup(name,c) {
    switch (name) {
      case 'common': return { title:'共同可比窗口', html:comparison(c) };
      case 'gaps': return { title:'窗口覆盖与缺口', html:gaps(c) };
      case 'detail': return {
        title:c.current ? '窗口 ' + selectedNo(c) + ' · ' + c.current.start + ' 至 ' + c.current.end : '无匹配窗口',
        html:c.current ? details(c) : note('请先选择窗口。')
      };
      default: return { title:'研究口径与边界', html:help(c) };
    }
  }

  window.FusionResearch = { render, popup };
})();
