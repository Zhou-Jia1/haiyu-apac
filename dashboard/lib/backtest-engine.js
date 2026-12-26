'use strict';

// ─── Backtest Engine v2 ── 仓位管理 + 止损止盈 + 组合回测 ────────────────

function roundVal(v, d = 6) { const n = Number(v); return Number.isFinite(n) ? Number(n.toFixed(d)) : null; }
function toNum(v) { if (v == null || v === '') return null; const n = Number(v); return Number.isFinite(n) ? n : null; }
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function sumBy(arr, fn) { return (arr || []).reduce((s, x) => s + (Number(fn(x)) || 0), 0); }

// ─── K 线标准化 ──────────────────────────────────────────────────────────
function normalizeBars(bars = []) {
  return (Array.isArray(bars) ? bars : []).map((b, i) => {
    const date = String(b?.date || '').trim();
    const close = toNum(b?.close);
    if (!date || close == null) return null;
    return {
      index: i, date,
      open: toNum(b?.open) ?? close,
      high: toNum(b?.high) ?? close,
      low: toNum(b?.low) ?? close,
      close,
      volume: toNum(b?.volume),
      amount: toNum(b?.amount),
      turnover: toNum(b?.turnover)
    };
  }).filter(Boolean);
}

// ─── 指标计算 ────────────────────────────────────────────────────────────
function sma(series, period) {
  const out = new Array(series.length).fill(null);
  let sum = 0, count = 0;
  for (let i = 0; i < series.length; i++) {
    const v = toNum(series[i]);
    if (v != null) { sum += v; count++; }
    if (i >= period) {
      const old = toNum(series[i - period]);
      if (old != null) { sum -= old; count--; }
    }
    if (count >= period) out[i] = roundVal(sum / count, 4);
  }
  return out;
}

function ema(series, period) {
  const out = new Array(series.length).fill(null);
  const alpha = 2 / (period + 1);
  let prev = null;
  for (let i = 0; i < series.length; i++) {
    const v = toNum(series[i]);
    if (v == null) { out[i] = prev; continue; }
    prev = prev == null ? v : v * alpha + prev * (1 - alpha);
    out[i] = roundVal(prev, 4);
  }
  return out;
}

function highestN(series, n) {
  const out = new Array(series.length).fill(null);
  for (let i = 0; i < series.length; i++) {
    let max = -Infinity;
    for (let j = Math.max(0, i - n + 1); j <= i; j++) {
      const v = toNum(series[j]);
      if (v != null && v > max) max = v;
    }
    out[i] = max === -Infinity ? null : max;
  }
  return out;
}

function lowestN(series, n) {
  const out = new Array(series.length).fill(null);
  for (let i = 0; i < series.length; i++) {
    let min = Infinity;
    for (let j = Math.max(0, i - n + 1); j <= i; j++) {
      const v = toNum(series[j]);
      if (v != null && v < min) min = v;
    }
    out[i] = min === Infinity ? null : min;
  }
  return out;
}

function atr(bars, period = 14) {
  const tr = bars.map((b, i) => {
    if (i === 0) return b.high - b.low;
    const pc = bars[i - 1].close;
    return Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc));
  });
  return sma(tr, period);
}

function rsi(series, period = 14) {
  const out = new Array(series.length).fill(null);
  let avgGain = 0, avgLoss = 0;
  for (let i = 1; i < series.length; i++) {
    const diff = (toNum(series[i]) || 0) - (toNum(series[i - 1]) || 0);
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    if (i <= period) {
      avgGain += gain / period;
      avgLoss += loss / period;
      if (i === period) out[i] = avgLoss === 0 ? 100 : roundVal(100 - 100 / (1 + avgGain / avgLoss), 2);
    } else {
      avgGain = (avgGain * (period - 1) + gain) / period;
      avgLoss = (avgLoss * (period - 1) + loss) / period;
      out[i] = avgLoss === 0 ? 100 : roundVal(100 - 100 / (1 + avgGain / avgLoss), 2);
    }
  }
  return out;
}

function macdIndicator(series, fast = 12, slow = 26, signal = 9) {
  const emaFast = ema(series, fast);
  const emaSlow = ema(series, slow);
  const dif = emaFast.map((f, i) => (f != null && emaSlow[i] != null) ? roundVal(f - emaSlow[i], 4) : null);
  const dea = ema(dif, signal);
  const hist = dif.map((d, i) => (d != null && dea[i] != null) ? roundVal((d - dea[i]) * 2, 4) : null);
  return { dif, dea, hist };
}

function kdjIndicator(bars, period = 9, kSmooth = 3, dSmooth = 3) {
  const len = bars.length;
  const highs = bars.map(b => b.high);
  const lows = bars.map(b => b.low);
  const closes = bars.map(b => b.close);
  const hh = highestN(highs, period);
  const ll = lowestN(lows, period);
  const rsv = new Array(len).fill(null);
  for (let i = 0; i < len; i++) {
    if (hh[i] == null || ll[i] == null) continue;
    const span = hh[i] - ll[i];
    rsv[i] = span === 0 ? 50 : roundVal(((closes[i] - ll[i]) / span) * 100, 2);
  }
  const k = new Array(len).fill(null);
  const d = new Array(len).fill(null);
  const j = new Array(len).fill(null);
  let kPrev = 50, dPrev = 50;
  for (let i = 0; i < len; i++) {
    if (rsv[i] == null) { k[i] = kPrev; d[i] = dPrev; continue; }
    kPrev = (rsv[i] + (kSmooth - 1) * kPrev) / kSmooth;
    dPrev = (kPrev + (dSmooth - 1) * dPrev) / dSmooth;
    k[i] = roundVal(kPrev, 2);
    d[i] = roundVal(dPrev, 2);
    j[i] = roundVal(3 * kPrev - 2 * dPrev, 2);
  }
  return { k, d, j };
}

function bollinger(series, period = 20, width = 2) {
  const mid = sma(series, period);
  const upper = new Array(series.length).fill(null);
  const lower = new Array(series.length).fill(null);
  for (let i = 0; i < series.length; i++) {
    if (mid[i] == null) continue;
    let sumSq = 0, cnt = 0;
    for (let k = Math.max(0, i - period + 1); k <= i; k++) {
      const v = toNum(series[k]);
      if (v != null) { sumSq += (v - mid[i]) ** 2; cnt++; }
    }
    if (cnt < period) continue;
    const std = Math.sqrt(sumSq / cnt);
    upper[i] = roundVal(mid[i] + width * std, 4);
    lower[i] = roundVal(mid[i] - width * std, 4);
  }
  return { mid, upper, lower };
}

// ─── 策略信号生成器 ──────────────────────────────────────────────────────

const STRATEGY_TYPES = {
  ma_cross: {
    label: '均线交叉',
    defaults: { fastPeriod: 5, slowPeriod: 20, maType: 'sma' },
    generate(bars, params) {
      const closes = bars.map(b => b.close);
      const maFn = params.maType === 'ema' ? ema : sma;
      const fast = maFn(closes, params.fastPeriod || 5);
      const slow = maFn(closes, params.slowPeriod || 20);
      return bars.map((_, i) => {
        if (i === 0 || fast[i] == null || slow[i] == null || fast[i - 1] == null || slow[i - 1] == null) return 0;
        return (fast[i] > slow[i]) ? 1 : 0;
      });
    }
  },
  breakout: {
    label: '通道突破',
    defaults: { period: 20, exitPeriod: 10 },
    generate(bars, params) {
      const highs = bars.map(b => b.high);
      const lows = bars.map(b => b.low);
      const entryHigh = highestN(highs, params.period || 20);
      const exitLow = lowestN(lows, params.exitPeriod || 10);
      let position = 0;
      return bars.map((b, i) => {
        if (i === 0 || entryHigh[i - 1] == null) return 0;
        if (!position && b.close > entryHigh[i - 1]) position = 1;
        if (position && exitLow[i - 1] != null && b.close < exitLow[i - 1]) position = 0;
        return position;
      });
    }
  },
  momentum_rsi: {
    label: 'RSI 动量',
    defaults: { period: 14, overbought: 70, oversold: 30 },
    generate(bars, params) {
      const closes = bars.map(b => b.close);
      const rsiValues = rsi(closes, params.period || 14);
      let position = 0;
      return bars.map((_, i) => {
        if (rsiValues[i] == null) return 0;
        if (!position && rsiValues[i] < (params.oversold || 30)) position = 1;
        if (position && rsiValues[i] > (params.overbought || 70)) position = 0;
        return position;
      });
    }
  },
  macd_divergence: {
    label: 'MACD 策略',
    defaults: { fast: 12, slow: 26, signal: 9 },
    generate(bars, params) {
      const closes = bars.map(b => b.close);
      const { dif, dea } = macdIndicator(closes, params.fast || 12, params.slow || 26, params.signal || 9);
      return bars.map((_, i) => {
        if (i === 0 || dif[i] == null || dea[i] == null) return 0;
        return dif[i] > dea[i] ? 1 : 0;
      });
    }
  },
  kdj_cross: {
    label: 'KDJ 金叉',
    defaults: { period: 9, kSmooth: 3, dSmooth: 3 },
    generate(bars, params) {
      const { k, d } = kdjIndicator(bars, params.period || 9, params.kSmooth || 3, params.dSmooth || 3);
      let position = 0;
      return bars.map((_, i) => {
        if (i === 0 || k[i] == null || d[i] == null || k[i - 1] == null || d[i - 1] == null) return 0;
        if (!position && k[i - 1] <= d[i - 1] && k[i] > d[i] && k[i] < 30) position = 1;
        if (position && k[i - 1] >= d[i - 1] && k[i] < d[i] && k[i] > 70) position = 0;
        return position;
      });
    }
  },
  bollinger_band: {
    label: '布林带策略',
    defaults: { period: 20, width: 2 },
    generate(bars, params) {
      const closes = bars.map(b => b.close);
      const { upper, lower } = bollinger(closes, params.period || 20, params.width || 2);
      let position = 0;
      return bars.map((b, i) => {
        if (upper[i] == null || lower[i] == null) return 0;
        if (!position && b.close < lower[i]) position = 1;
        if (position && b.close > upper[i]) position = 0;
        return position;
      });
    }
  },
  turtle: {
    label: '海龟交易系统',
    defaults: { entryPeriod: 20, exitPeriod: 10, atrPeriod: 20, riskPct: 1 },
    generate(bars, params) {
      const highs = bars.map(b => b.high);
      const lows = bars.map(b => b.low);
      const entryHigh = highestN(highs, params.entryPeriod || 20);
      const exitLow = lowestN(lows, params.exitPeriod || 10);
      const atrSeries = atr(bars, params.atrPeriod || 20);
      let position = 0;
      let entryPrice = 0;
      return bars.map((b, i) => {
        if (i === 0 || entryHigh[i - 1] == null || exitLow[i - 1] == null) return 0;
        if (!position && b.high > entryHigh[i - 1]) {
          position = 1;
          entryPrice = b.close;
        }
        if (position) {
          const stopAtr = atrSeries[i] != null ? atrSeries[i] * 2 : Infinity;
          if (b.close < entryPrice - stopAtr || b.close < exitLow[i - 1]) {
            position = 0;
            entryPrice = 0;
          }
        }
        return position;
      });
    }
  },
  custom_js: {
    label: '自定义 JS 表达式',
    defaults: { entryExpr: '', exitExpr: '' },
    generate(bars, params) {
      const entryExpr = String(params.entryExpr || '').trim();
      const exitExpr = String(params.exitExpr || '').trim();
      if (!entryExpr) return bars.map(() => 0);
      const closes = bars.map(b => b.close);
      const ctx = {
        ma5: sma(closes, 5), ma10: sma(closes, 10), ma20: sma(closes, 20), ma60: sma(closes, 60),
        ema5: ema(closes, 5), ema10: ema(closes, 10), ema20: ema(closes, 20),
        rsi14: rsi(closes, 14),
        macd: macdIndicator(closes),
        kdj: kdjIndicator(bars),
        boll: bollinger(closes),
        atr14: atr(bars, 14)
      };
      let position = 0;
      return bars.map((bar, i) => {
        try {
          const env = {
            i, bar, bars,
            open: bar.open, high: bar.high, low: bar.low, close: bar.close, volume: bar.volume,
            prevClose: i > 0 ? bars[i - 1].close : bar.close,
            ma5: ctx.ma5[i], ma10: ctx.ma10[i], ma20: ctx.ma20[i], ma60: ctx.ma60[i],
            ema5: ctx.ema5[i], ema10: ctx.ema10[i], ema20: ctx.ema20[i],
            rsi: ctx.rsi14[i],
            dif: ctx.macd.dif[i], dea: ctx.macd.dea[i], macdHist: ctx.macd.hist[i],
            k: ctx.kdj.k[i], d: ctx.kdj.d[i], j: ctx.kdj.j[i],
            bollUpper: ctx.boll.upper[i], bollMid: ctx.boll.mid[i], bollLower: ctx.boll.lower[i],
            atr: ctx.atr14[i],
            position
          };
          const entryFn = new Function(...Object.keys(env), `return Boolean(${entryExpr})`);
          if (!position && entryFn(...Object.values(env))) position = 1;
          if (position && exitExpr) {
            const exitFn = new Function(...Object.keys(env), `return Boolean(${exitExpr})`);
            if (exitFn(...Object.values(env))) position = 0;
          }
        } catch { /* invalid expr → no signal */ }
        return position;
      });
    }
  }
};

// ─── 仓位管理算法 ────────────────────────────────────────────────────────
const POSITION_SIZERS = {
  full: {
    label: '全仓',
    calc(ctx) { return 1.0; }
  },
  fixed_fraction: {
    label: '固定比例',
    // fraction: 每次投入资金的比例，如 0.3 = 30%
    calc(ctx) { return clamp(ctx.params?.fraction || 0.3, 0.05, 1); }
  },
  kelly: {
    label: '凯利公式',
    // f* = p - q/b，p=胜率 q=1-p b=盈亏比，再打个安全折扣
    calc(ctx) {
      const trades = ctx.closedTrades || [];
      if (trades.length < 5) return 0.2; // 不够样本，保守 20%
      const wins = trades.filter(t => (t.returnPct || 0) > 0);
      const losses = trades.filter(t => (t.returnPct || 0) <= 0);
      const p = wins.length / trades.length;
      const q = 1 - p;
      const avgWin = wins.length > 0 ? sumBy(wins, t => Math.abs(t.returnPct)) / wins.length : 1;
      const avgLoss = losses.length > 0 ? sumBy(losses, t => Math.abs(t.returnPct)) / losses.length : 1;
      const b = avgLoss > 0 ? avgWin / avgLoss : 1;
      const kelly = p - q / b;
      const halfKelly = kelly * (ctx.params?.kellyFraction || 0.5); // 半凯利更安全
      return clamp(halfKelly, 0.05, 0.5); // 最多 50%
    }
  },
  atr_risk: {
    label: 'ATR 波动率仓位',
    // 每次交易承担账户 riskPct% 的风险，基于 ATR 计算股数
    // shares = (equity × riskPct%) / (N × ATR × price)
    calc(ctx) {
      const riskPct = (ctx.params?.riskPct || 1) / 100;
      const atrVal = ctx.currentATR || 0;
      const price = ctx.currentPrice || 1;
      const atrMult = ctx.params?.atrMultiplier || 2;
      if (atrVal <= 0 || price <= 0) return 0.2;
      const riskPerShare = atrMult * atrVal;
      const dollarRisk = ctx.equity * riskPct;
      const shares = dollarRisk / riskPerShare;
      const fraction = (shares * price) / ctx.equity;
      return clamp(fraction, 0.05, 0.5);
    }
  }
};

// ─── 止损止盈规则 ────────────────────────────────────────────────────────
const STOP_RULES = {
  none: { label: '无止损止盈', check() { return null; } },
  fixed_pct: {
    label: '固定比例',
    // stopLossPct: 如 5 = -5% 止损, takeProfitPct: 如 10 = +10% 止盈
    check(ctx) {
      const pnlPct = ((ctx.currentPrice - ctx.entryPrice) / ctx.entryPrice) * 100;
      const sl = ctx.params?.stopLossPct || 5;
      const tp = ctx.params?.takeProfitPct || 10;
      if (pnlPct <= -sl) return { reason: `止损 ${pnlPct.toFixed(2)}% ≤ -${sl}%`, type: 'stop_loss' };
      if (pnlPct >= tp) return { reason: `止盈 ${pnlPct.toFixed(2)}% ≥ +${tp}%`, type: 'take_profit' };
      return null;
    }
  },
  trailing: {
    label: '移动止损',
    // trailingPct: 从最高点回撤多少触发，如 5 = 从高点回撤 5%
    check(ctx) {
      const trailPct = ctx.params?.trailingPct || 5;
      const dropFromPeak = ((ctx.peakSinceEntry - ctx.currentPrice) / ctx.peakSinceEntry) * 100;
      if (dropFromPeak >= trailPct) {
        return { reason: `移动止损：自高点${ctx.peakSinceEntry.toFixed(2)}回撤${dropFromPeak.toFixed(2)}%`, type: 'trailing_stop' };
      }
      // Optional take profit
      const tp = ctx.params?.takeProfitPct || 0;
      if (tp > 0) {
        const pnlPct = ((ctx.currentPrice - ctx.entryPrice) / ctx.entryPrice) * 100;
        if (pnlPct >= tp) return { reason: `止盈 ${pnlPct.toFixed(2)}% ≥ +${tp}%`, type: 'take_profit' };
      }
      return null;
    }
  },
  atr_stop: {
    label: 'ATR 倍数止损',
    // atrMultiplier: ATR 倍数（默认 2）
    check(ctx) {
      const mult = ctx.params?.atrMultiplier || 2;
      const atrVal = ctx.currentATR || 0;
      if (atrVal <= 0) return null;
      const stopPrice = ctx.entryPrice - mult * atrVal;
      if (ctx.currentPrice <= stopPrice) {
        return { reason: `ATR止损: 价<${stopPrice.toFixed(2)} (入场${ctx.entryPrice.toFixed(2)} - ${mult}×ATR${atrVal.toFixed(2)})`, type: 'atr_stop' };
      }
      const tp = ctx.params?.takeProfitPct || 0;
      if (tp > 0) {
        const pnlPct = ((ctx.currentPrice - ctx.entryPrice) / ctx.entryPrice) * 100;
        if (pnlPct >= tp) return { reason: `止盈 ${pnlPct.toFixed(2)}%`, type: 'take_profit' };
      }
      return null;
    }
  },
  time_stop: {
    label: '时间止损',
    // maxHoldDays: 最大持仓天数, minProfitPct: 未达此盈利则退出
    check(ctx) {
      const maxDays = ctx.params?.maxHoldDays || 20;
      const minProfit = ctx.params?.minProfitPct || 0;
      const pnlPct = ((ctx.currentPrice - ctx.entryPrice) / ctx.entryPrice) * 100;
      if (ctx.holdDays >= maxDays && pnlPct < minProfit) {
        return { reason: `时间止损: 持仓${ctx.holdDays}天, 收益${pnlPct.toFixed(2)}% < ${minProfit}%`, type: 'time_stop' };
      }
      // Also support fixed stop loss
      const sl = ctx.params?.stopLossPct || 8;
      if (pnlPct <= -sl) return { reason: `止损 ${pnlPct.toFixed(2)}%`, type: 'stop_loss' };
      return null;
    }
  }
};

// ─── 成本模型 ────────────────────────────────────────────────────────────
function defaultCostModel(market = 'cn') {
  if (market === 'cn') return { commissionRate: 0.00025, stampTaxRate: 0.0005, slippageBps: 5 };
  if (market === 'hk') return { commissionRate: 0.0003, stampTaxRate: 0.0013, slippageBps: 8 };
  if (market === 'jp') return { commissionRate: 0.0003, stampTaxRate: 0, slippageBps: 5 };
  return { commissionRate: 0.0003, stampTaxRate: 0, slippageBps: 5 };
}

// ─── 回测核心引擎 v2 ────────────────────────────────────────────────────
function runBacktest(bars, signals, options = {}) {
  const {
    initialCapital = 1000000,
    costModel = defaultCostModel(options.market || 'cn'),
    lotSize = 100,
    positionSizer = 'full',
    positionSizerParams = {},
    stopRule = 'none',
    stopRuleParams = {}
  } = options;

  if (!bars.length || bars.length !== signals.length) {
    return { ok: false, error: '数据与信号长度不匹配' };
  }

  const slippage = (costModel.slippageBps || 0) / 10000;
  const commission = costModel.commissionRate || 0;
  const stampTax = costModel.stampTaxRate || 0;
  const sizer = POSITION_SIZERS[positionSizer] || POSITION_SIZERS.full;
  const stopper = STOP_RULES[stopRule] || STOP_RULES.none;
  const atrSeries = atr(bars, 14);

  let cash = initialCapital;
  let shares = 0;
  let equity = initialCapital;
  let invested = false;
  let entryPrice = 0;
  let entryDate = '';
  let entryIndex = 0;
  let peakSinceEntry = 0;
  let exposureDays = 0;
  let totalCommission = 0;
  let totalSlippage = 0;

  const curve = [{ date: bars[0].date, value: initialCapital, drawdown: 0 }];
  const trades = [];
  let peak = initialCapital;

  function doSell(bar, i, exitReason) {
    const sellPrice = bar.open * (1 - slippage);
    const proceeds = shares * sellPrice;
    const commFee = proceeds * commission;
    const taxFee = proceeds * stampTax;
    const slipFee = shares * bar.open * slippage;
    cash += proceeds - commFee - taxFee;
    totalCommission += commFee + taxFee;
    totalSlippage += slipFee;
    const returnPct = roundVal(((sellPrice / entryPrice) - 1) * 100, 2);
    trades.push({
      entryDate, exitDate: bar.date,
      entryPrice: roundVal(entryPrice, 2),
      exitPrice: roundVal(sellPrice, 2),
      shares,
      holdDays: i - entryIndex,
      returnPct,
      pnl: roundVal(shares * (sellPrice - entryPrice) - commFee - taxFee, 2),
      exitReason: exitReason || 'signal'
    });
    shares = 0;
    invested = false;
    peakSinceEntry = 0;
  }

  for (let i = 1; i < bars.length; i++) {
    const bar = bars[i];
    const prevSignal = signals[i - 1];
    const shouldHold = prevSignal === 1;

    // Check stop rules FIRST (before signal exit)
    if (invested && shares > 0) {
      const stopCtx = {
        currentPrice: bar.open, // check at open
        entryPrice,
        peakSinceEntry: Math.max(peakSinceEntry, bar.open),
        holdDays: i - entryIndex,
        currentATR: atrSeries[i] || atrSeries[i - 1] || 0,
        equity: cash + shares * bar.open,
        params: stopRuleParams
      };
      const stopResult = stopper.check(stopCtx);
      if (stopResult) {
        doSell(bar, i, stopResult.reason);
      }
    }

    // Entry
    if (shouldHold && !invested) {
      const buyPrice = bar.open * (1 + slippage);
      // Position sizing
      const sizerCtx = {
        equity: cash,
        currentPrice: buyPrice,
        currentATR: atrSeries[i] || 0,
        closedTrades: trades,
        params: positionSizerParams
      };
      const fraction = sizer.calc(sizerCtx);
      const allocatedCash = cash * fraction;
      const maxShares = Math.floor(allocatedCash / (buyPrice * (1 + commission)));
      const actualShares = lotSize > 0 ? Math.floor(maxShares / lotSize) * lotSize : maxShares;
      if (actualShares > 0) {
        const cost = actualShares * buyPrice;
        const commFee = cost * commission;
        const slipFee = actualShares * bar.open * slippage;
        cash -= cost + commFee;
        shares = actualShares;
        invested = true;
        entryPrice = buyPrice;
        entryDate = bar.date;
        entryIndex = i;
        peakSinceEntry = buyPrice;
        totalCommission += commFee;
        totalSlippage += slipFee;
      }
    }

    // Signal exit (only if stop didn't already close)
    if (!shouldHold && invested && shares > 0) {
      doSell(bar, i, 'signal');
    }

    // Track peak since entry for trailing stop
    if (invested) {
      peakSinceEntry = Math.max(peakSinceEntry, bar.high);
    }

    // Mark to market
    equity = cash + shares * bar.close;
    if (invested) exposureDays++;
    peak = Math.max(peak, equity);
    const drawdown = peak > 0 ? roundVal(((equity - peak) / peak) * 100, 2) : 0;
    curve.push({ date: bar.date, value: roundVal(equity, 2), drawdown });
  }

  // Close open position at end
  if (invested && shares > 0) {
    const lastBar = bars[bars.length - 1];
    const sellPrice = lastBar.close;
    const returnPct = roundVal(((sellPrice / entryPrice) - 1) * 100, 2);
    trades.push({
      entryDate, exitDate: lastBar.date,
      entryPrice: roundVal(entryPrice, 2),
      exitPrice: roundVal(sellPrice, 2),
      shares,
      holdDays: bars.length - 1 - entryIndex,
      returnPct,
      pnl: roundVal(shares * (sellPrice - entryPrice), 2),
      open: true,
      exitReason: 'end_of_data'
    });
    equity = cash + shares * sellPrice;
  }

  const metrics = computeMetrics(curve, trades, exposureDays, initialCapital, bars.length);
  metrics.totalCommission = roundVal(totalCommission, 2);
  metrics.totalSlippage = roundVal(totalSlippage, 2);
  metrics.positionSizer = positionSizer;
  metrics.stopRule = stopRule;

  return { ok: true, curve, trades, metrics, summary: buildSummaryText(metrics, trades) };
}

// ─── 组合回测 ────────────────────────────────────────────────────────────
function runPortfolioBacktest(assets, options = {}) {
  // assets: [{ symbol, label, bars, strategy, params }]
  // options: { initialCapital, weights, costModel, market, lotSize, positionSizer, ... }
  const {
    initialCapital = 1000000,
    weights = null, // null = equal weight
    costModel = defaultCostModel(options.market || 'cn'),
    market = 'cn',
    lotSize = 100,
    positionSizer = 'fixed_fraction',
    positionSizerParams = {},
    stopRule = 'none',
    stopRuleParams = {},
    rebalanceFreq = 0 // 0 = no rebalance
  } = options;

  if (!assets.length) return { ok: false, error: '组合为空' };

  // Allocate capital by weight
  const n = assets.length;
  const w = weights && weights.length === n
    ? weights.map(v => Math.max(0, v))
    : new Array(n).fill(1 / n);
  const wSum = w.reduce((s, v) => s + v, 0) || 1;
  const normalizedWeights = w.map(v => v / wSum);

  // Run individual backtests with allocated capital
  const assetResults = assets.map((asset, idx) => {
    const allocated = initialCapital * normalizedWeights[idx];
    const strategy = STRATEGY_TYPES[asset.strategy];
    if (!strategy) return { symbol: asset.symbol, ok: false, error: '未知策略' };
    const bars = normalizeBars(asset.bars || []);
    if (bars.length < 30) return { symbol: asset.symbol, ok: false, error: '数据不足' };
    const signals = strategy.generate(bars, { ...strategy.defaults, ...(asset.params || {}) });
    const result = runBacktest(bars, signals, {
      initialCapital: allocated,
      costModel,
      market,
      lotSize,
      positionSizer: asset.positionSizer || positionSizer,
      positionSizerParams: asset.positionSizerParams || positionSizerParams,
      stopRule: asset.stopRule || stopRule,
      stopRuleParams: asset.stopRuleParams || stopRuleParams
    });
    return {
      symbol: asset.symbol,
      label: asset.label || asset.symbol,
      weight: roundVal(normalizedWeights[idx] * 100, 1),
      allocated: roundVal(allocated, 2),
      strategyLabel: strategy.label,
      ...result
    };
  });

  // Build combined equity curve by merging date-aligned returns
  const dateSet = new Set();
  for (const ar of assetResults) {
    if (!ar.ok || !ar.curve) continue;
    for (const pt of ar.curve) dateSet.add(pt.date);
  }
  const allDates = Array.from(dateSet).sort();

  const combinedCurve = [];
  let combinedPeak = initialCapital;
  for (const date of allDates) {
    let totalValue = 0;
    for (const ar of assetResults) {
      if (!ar.ok || !ar.curve) {
        totalValue += ar.allocated || 0;
        continue;
      }
      const pt = ar.curve.find(p => p.date === date);
      if (pt) totalValue += pt.value;
      else {
        // Find closest previous
        const prev = ar.curve.filter(p => p.date <= date).pop();
        totalValue += prev ? prev.value : (ar.allocated || 0);
      }
    }
    combinedPeak = Math.max(combinedPeak, totalValue);
    const dd = combinedPeak > 0 ? roundVal(((totalValue - combinedPeak) / combinedPeak) * 100, 2) : 0;
    combinedCurve.push({ date, value: roundVal(totalValue, 2), drawdown: dd });
  }

  // Correlation matrix
  const correlationMatrix = buildCorrelationMatrix(assetResults);

  // Combined metrics
  const allTrades = [];
  for (const ar of assetResults) {
    if (ar.ok && ar.trades) {
      for (const t of ar.trades) allTrades.push({ ...t, symbol: ar.symbol });
    }
  }
  const combinedMetrics = computeMetrics(combinedCurve, allTrades, 0, initialCapital, allDates.length);
  combinedMetrics.assetCount = assets.length;

  return {
    ok: true,
    assets: assetResults.map(ar => ({
      symbol: ar.symbol, label: ar.label, weight: ar.weight,
      ok: ar.ok, error: ar.error,
      metrics: ar.metrics || null,
      strategyLabel: ar.strategyLabel
    })),
    combinedCurve,
    combinedMetrics,
    correlationMatrix,
    trades: allTrades.slice(0, 50),
    summary: `组合回测 ${assets.length} 票 | ${buildSummaryText(combinedMetrics, allTrades)}`
  };
}

function buildCorrelationMatrix(assetResults) {
  const valid = assetResults.filter(ar => ar.ok && ar.curve && ar.curve.length > 10);
  if (valid.length < 2) return null;

  // Daily returns per asset
  const returnSeries = valid.map(ar => {
    const rets = [];
    for (let i = 1; i < ar.curve.length; i++) {
      if (ar.curve[i - 1].value > 0) rets.push((ar.curve[i].value - ar.curve[i - 1].value) / ar.curve[i - 1].value);
      else rets.push(0);
    }
    return rets;
  });

  // Pearson correlation
  const n = valid.length;
  const matrix = [];
  for (let a = 0; a < n; a++) {
    const row = [];
    for (let b = 0; b < n; b++) {
      if (a === b) { row.push(1); continue; }
      const len = Math.min(returnSeries[a].length, returnSeries[b].length);
      if (len < 10) { row.push(0); continue; }
      const ra = returnSeries[a].slice(0, len);
      const rb = returnSeries[b].slice(0, len);
      const meanA = ra.reduce((s, v) => s + v, 0) / len;
      const meanB = rb.reduce((s, v) => s + v, 0) / len;
      let covAB = 0, varA = 0, varB = 0;
      for (let i = 0; i < len; i++) {
        const da = ra[i] - meanA;
        const db = rb[i] - meanB;
        covAB += da * db;
        varA += da * da;
        varB += db * db;
      }
      const denom = Math.sqrt(varA * varB);
      row.push(denom > 0 ? roundVal(covAB / denom, 3) : 0);
    }
    matrix.push({ symbol: valid[a].symbol, correlations: row });
  }
  return { symbols: valid.map(v => v.symbol), matrix };
}

// ─── 指标计算 ────────────────────────────────────────────────────────────
function computeMetrics(curve, trades, exposureDays, initialCapital, totalDays) {
  const finalValue = curve[curve.length - 1]?.value || initialCapital;
  const totalReturnPct = roundVal(((finalValue / initialCapital) - 1) * 100, 2);
  const years = Math.max(totalDays / 252, 0.1);
  const annualizedReturn = roundVal((Math.pow(finalValue / initialCapital, 1 / years) - 1) * 100, 2);

  let maxDrawdown = 0, maxDrawdownDate = '';
  for (const pt of curve) {
    if (pt.drawdown < maxDrawdown) { maxDrawdown = pt.drawdown; maxDrawdownDate = pt.date; }
  }

  const dailyReturns = [];
  for (let i = 1; i < curve.length; i++) {
    if (curve[i - 1].value > 0) dailyReturns.push((curve[i].value - curve[i - 1].value) / curve[i - 1].value);
  }
  const avgDaily = dailyReturns.reduce((s, v) => s + v, 0) / Math.max(dailyReturns.length, 1);
  const dailyStd = Math.sqrt(dailyReturns.reduce((s, v) => s + (v - avgDaily) ** 2, 0) / Math.max(dailyReturns.length, 1));
  const downside = dailyReturns.filter(r => r < 0);
  const downsideStd = Math.sqrt(downside.reduce((s, v) => s + v ** 2, 0) / Math.max(downside.length, 1));

  const sharpe = dailyStd > 0 ? roundVal((avgDaily / dailyStd) * Math.sqrt(252), 2) : null;
  const sortino = downsideStd > 0 ? roundVal((avgDaily / downsideStd) * Math.sqrt(252), 2) : null;
  const calmar = maxDrawdown < 0 ? roundVal(annualizedReturn / Math.abs(maxDrawdown), 2) : null;

  const winTrades = trades.filter(t => (t.returnPct || 0) > 0);
  const loseTrades = trades.filter(t => (t.returnPct || 0) <= 0);
  const winRate = trades.length > 0 ? roundVal((winTrades.length / trades.length) * 100, 1) : 0;
  const avgWin = winTrades.length > 0 ? roundVal(sumBy(winTrades, t => t.returnPct) / winTrades.length, 2) : 0;
  const avgLoss = loseTrades.length > 0 ? roundVal(sumBy(loseTrades, t => t.returnPct) / loseTrades.length, 2) : 0;
  const profitFactor = avgLoss !== 0 ? roundVal(Math.abs(avgWin / avgLoss), 2) : null;
  const avgHoldDays = trades.length > 0 ? roundVal(sumBy(trades, t => t.holdDays) / trades.length, 1) : 0;

  let maxConsecLoss = 0, curConsec = 0;
  for (const t of trades) {
    if ((t.returnPct || 0) <= 0) { curConsec++; maxConsecLoss = Math.max(maxConsecLoss, curConsec); }
    else curConsec = 0;
  }

  // Exit reason breakdown
  const exitReasons = {};
  for (const t of trades) {
    const r = t.exitReason || 'signal';
    exitReasons[r] = (exitReasons[r] || 0) + 1;
  }

  const monthlyMap = new Map();
  for (let i = 1; i < curve.length; i++) {
    const month = curve[i].date.slice(0, 7);
    if (!monthlyMap.has(month)) monthlyMap.set(month, { start: curve[i - 1].value, end: curve[i].value });
    else monthlyMap.get(month).end = curve[i].value;
  }
  const monthlyReturns = Array.from(monthlyMap.entries()).map(([month, v]) => ({
    month, returnPct: v.start > 0 ? roundVal(((v.end / v.start) - 1) * 100, 2) : 0
  }));

  const qualityScore = clamp(Math.round(
    (Math.min(annualizedReturn, 60) / 60) * 35 +
    (Math.max(0, 100 + maxDrawdown) / 100) * 25 +
    (Math.min(sharpe || 0, 3) / 3) * 20 +
    (Math.min(winRate, 80) / 80) * 10 +
    (Math.min(profitFactor || 0, 3) / 3) * 10
  ), 5, 99);

  return {
    totalReturnPct, annualizedReturn, maxDrawdownPct: roundVal(maxDrawdown, 2), maxDrawdownDate,
    sharpe, sortino, calmar, winRate, avgWin, avgLoss, profitFactor, avgHoldDays,
    maxConsecLoss, tradeCount: trades.length,
    exposurePct: roundVal((exposureDays / Math.max(totalDays, 1)) * 100, 1),
    qualityScore, monthlyReturns, exitReasons
  };
}

function buildSummaryText(metrics, trades) {
  const parts = [
    `总收益 ${metrics.totalReturnPct}%`,
    `年化 ${metrics.annualizedReturn}%`,
    `最大回撤 ${metrics.maxDrawdownPct}%`,
    `夏普 ${metrics.sharpe ?? '-'}`,
    `胜率 ${metrics.winRate}%`,
    `共 ${trades.length} 笔交易`,
    `盈亏比 ${metrics.profitFactor ?? '-'}`,
    `质量分 ${metrics.qualityScore}`
  ];
  return parts.join(' ｜ ');
}

// ─── Walk-Forward 验证 ──────────────────────────────────────────────────
function walkForwardValidation(bars, strategyType, params, options = {}) {
  const total = bars.length;
  if (total < 200) return { ok: false, error: '数据不足 200 根K线，无法进行 Walk-Forward' };
  const trainRatio = options.trainRatio || 0.7;
  const stepRatio = options.stepRatio || 0.15;
  const windows = [];
  const step = Math.max(20, Math.floor(total * stepRatio));
  const trainSize = Math.max(100, Math.floor(total * trainRatio));

  for (let start = 0; start + trainSize + step <= total; start += step) {
    const trainBars = bars.slice(start, start + trainSize);
    const testBars = bars.slice(start + trainSize, Math.min(start + trainSize + step, total));
    if (testBars.length < 10) continue;
    const strategy = STRATEGY_TYPES[strategyType];
    if (!strategy) continue;
    const trainSignals = strategy.generate(trainBars, params);
    const trainResult = runBacktest(trainBars, trainSignals, options);
    const testSignals = strategy.generate(testBars, params);
    const testResult = runBacktest(testBars, testSignals, options);
    windows.push({
      index: windows.length + 1,
      trainPeriod: `${trainBars[0].date} ~ ${trainBars[trainBars.length - 1].date}`,
      testPeriod: `${testBars[0].date} ~ ${testBars[testBars.length - 1].date}`,
      trainReturn: trainResult.ok ? trainResult.metrics.totalReturnPct : null,
      testReturn: testResult.ok ? testResult.metrics.totalReturnPct : null,
      trainQuality: trainResult.ok ? trainResult.metrics.qualityScore : null,
      testQuality: testResult.ok ? testResult.metrics.qualityScore : null,
      passed: testResult.ok && testResult.metrics.totalReturnPct > 0 && testResult.metrics.maxDrawdownPct > -15
    });
  }
  const passRate = windows.length > 0
    ? roundVal((windows.filter(w => w.passed).length / windows.length) * 100, 1) : 0;
  const avgTestReturn = windows.length > 0
    ? roundVal(sumBy(windows, w => w.testReturn || 0) / windows.length, 2) : 0;
  return {
    ok: true, windowCount: windows.length, passRatePct: passRate, avgTestReturn,
    verdict: passRate >= 60 ? '滚动验证通过' : passRate >= 30 ? '继续观察' : '回炉重构',
    windows
  };
}

// ─── 多策略对比 ──────────────────────────────────────────────────────────
function compareStrategies(bars, configs = [], options = {}) {
  return configs.map(cfg => {
    const strategy = STRATEGY_TYPES[cfg.type];
    if (!strategy) return { type: cfg.type, ok: false, error: '未知策略类型' };
    const signals = strategy.generate(bars, { ...strategy.defaults, ...cfg.params });
    const result = runBacktest(bars, signals, { ...options, ...cfg.options });
    return { type: cfg.type, label: strategy.label, params: { ...strategy.defaults, ...cfg.params }, ...result };
  }).sort((a, b) => (b.metrics?.qualityScore || 0) - (a.metrics?.qualityScore || 0));
}

// ─── 导出 ────────────────────────────────────────────────────────────────
module.exports = {
  normalizeBars,
  STRATEGY_TYPES,
  POSITION_SIZERS,
  STOP_RULES,
  defaultCostModel,
  runBacktest,
  runPortfolioBacktest,
  computeMetrics,
  walkForwardValidation,
  compareStrategies,
  sma, ema, rsi, macdIndicator, kdjIndicator, bollinger, atr, highestN, lowestN
};
