const {
  parseTongdaxinLanguage,
  normalizeText
} = require('./tdx-language');

function roundValue(value, digits = 6) {
  const num = Number(value);
  return Number.isFinite(num) ? Number(num.toFixed(digits)) : null;
}

function toNumber(value) {
  if (value == null || value === '') return null;
  if (value === true) return 1;
  if (value === false) return 0;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function isTruthy(value) {
  const num = toNumber(value);
  return num != null && num !== 0;
}

function fillSeries(length, value = null) {
  return Array.from({ length }, () => value);
}

function normalizeScalarValue(value) {
  return typeof value === 'string' ? String(value) : toNumber(value);
}

function cloneSeries(series = [], length = 0) {
  const list = Array.isArray(series) ? series.slice(0, length) : [];
  while (list.length < length) list.push(null);
  return list.map(item => normalizeScalarValue(item));
}

function normalizeBars(bars = []) {
  return (Array.isArray(bars) ? bars : [])
    .map((bar, index) => {
      const date = String(bar?.date || '').trim();
      const close = toNumber(bar?.close);
      if (!date || close == null) return null;
      const open = toNumber(bar?.open);
      const high = toNumber(bar?.high);
      const low = toNumber(bar?.low);
      return {
        index,
        date,
        open: open == null ? close : open,
        high: high == null ? close : high,
        low: low == null ? close : low,
        close,
        volume: toNumber(bar?.volume),
        amount: toNumber(bar?.amount),
        turnover: toNumber(bar?.turnover)
      };
    })
    .filter(Boolean);
}

function elementwiseUnary(series = [], handler) {
  return (series || []).map((value, index) => roundValue(handler(value, index)));
}

function elementwiseBinary(left = [], right = [], handler) {
  const len = Math.max(left.length, right.length);
  const output = new Array(len);
  for (let i = 0; i < len; i += 1) {
    output[i] = roundValue(handler(left[i], right[i], i));
  }
  return output;
}

function numericWindow(series = [], index, period, includeCurrent = true) {
  const size = Math.max(0, Math.round(toNumber(period) || 0));
  if (size === 0) {
    const values = [];
    const end = includeCurrent ? index : index - 1;
    for (let i = 0; i <= end; i += 1) {
      const value = toNumber(series[i]);
      if (value != null) values.push(value);
    }
    return values;
  }
  const end = includeCurrent ? index : index - 1;
  const start = includeCurrent ? index - size + 1 : index - size;
  if (end < 0) return [];
  const values = [];
  for (let i = Math.max(0, start); i <= end; i += 1) {
    const value = toNumber(series[i]);
    if (value != null) values.push(value);
  }
  return values;
}

function rollingAverageSeries(series = [], periodSeries = []) {
  const output = fillSeries(series.length);
  for (let i = 0; i < series.length; i += 1) {
    const values = numericWindow(series, i, periodSeries[i], true);
    const size = Math.max(0, Math.round(toNumber(periodSeries[i]) || 0));
    if (size > 0 && values.length < size) continue;
    if (!values.length) continue;
    output[i] = roundValue(values.reduce((sum, value) => sum + value, 0) / values.length);
  }
  return output;
}

function exponentialMovingAverageSeries(series = [], periodSeries = []) {
  const output = fillSeries(series.length);
  let prev = null;
  for (let i = 0; i < series.length; i += 1) {
    const value = toNumber(series[i]);
    const period = Math.max(1, Math.round(toNumber(periodSeries[i]) || 0));
    if (value == null) {
      output[i] = prev == null ? null : roundValue(prev);
      continue;
    }
    if (prev == null) {
      prev = value;
    } else {
      const alpha = 2 / (period + 1);
      prev = (value * alpha) + (prev * (1 - alpha));
    }
    output[i] = roundValue(prev);
  }
  return output;
}

function smoothMovingAverageSeries(series = [], periodSeries = [], weightSeries = []) {
  const output = fillSeries(series.length);
  let prev = null;
  for (let i = 0; i < series.length; i += 1) {
    const value = toNumber(series[i]);
    const period = Math.max(1, Math.round(toNumber(periodSeries[i]) || 0));
    const weight = Math.max(1, Math.round(toNumber(weightSeries[i]) || 1));
    if (value == null) {
      output[i] = prev == null ? null : roundValue(prev);
      continue;
    }
    if (prev == null) {
      prev = value;
    } else {
      prev = ((weight * value) + ((period - weight) * prev)) / period;
    }
    output[i] = roundValue(prev);
  }
  return output;
}

function dynamicMovingAverageSeries(series = [], factorSeries = []) {
  const output = fillSeries(series.length);
  let prev = null;
  for (let i = 0; i < series.length; i += 1) {
    const value = toNumber(series[i]);
    let factor = toNumber(factorSeries[i]);
    if (value == null) {
      output[i] = prev == null ? null : roundValue(prev);
      continue;
    }
    factor = factor == null ? 0.5 : Math.min(1, Math.max(0, factor));
    if (prev == null) prev = value;
    else prev = (factor * value) + ((1 - factor) * prev);
    output[i] = roundValue(prev);
  }
  return output;
}

function weightedMovingAverageSeries(series = [], periodSeries = []) {
  const output = fillSeries(series.length);
  for (let i = 0; i < series.length; i += 1) {
    const period = Math.max(1, Math.round(toNumber(periodSeries[i]) || 0));
    const values = numericWindow(series, i, period, true);
    if (values.length < period) continue;
    const weightSum = (period * (period + 1)) / 2;
    let total = 0;
    for (let j = 0; j < values.length; j += 1) {
      total += values[j] * (j + 1);
    }
    output[i] = roundValue(total / weightSum);
  }
  return output;
}

function sumSeries(series = [], periodSeries = []) {
  const output = fillSeries(series.length);
  for (let i = 0; i < series.length; i += 1) {
    const values = numericWindow(series, i, periodSeries[i], true);
    const size = Math.max(0, Math.round(toNumber(periodSeries[i]) || 0));
    if (size > 0 && values.length < size) continue;
    if (!values.length) continue;
    output[i] = roundValue(values.reduce((sum, value) => sum + value, 0));
  }
  return output;
}

function highestSeries(series = [], periodSeries = []) {
  const output = fillSeries(series.length);
  for (let i = 0; i < series.length; i += 1) {
    const values = numericWindow(series, i, periodSeries[i], true);
    const size = Math.max(0, Math.round(toNumber(periodSeries[i]) || 0));
    if (size > 0 && values.length < size) continue;
    if (!values.length) continue;
    output[i] = roundValue(Math.max(...values));
  }
  return output;
}

function lowestSeries(series = [], periodSeries = []) {
  const output = fillSeries(series.length);
  for (let i = 0; i < series.length; i += 1) {
    const values = numericWindow(series, i, periodSeries[i], true);
    const size = Math.max(0, Math.round(toNumber(periodSeries[i]) || 0));
    if (size > 0 && values.length < size) continue;
    if (!values.length) continue;
    output[i] = roundValue(Math.min(...values));
  }
  return output;
}

function standardDeviationSeries(series = [], periodSeries = []) {
  const output = fillSeries(series.length);
  for (let i = 0; i < series.length; i += 1) {
    const values = numericWindow(series, i, periodSeries[i], true);
    const size = Math.max(0, Math.round(toNumber(periodSeries[i]) || 0));
    if (size > 0 && values.length < size) continue;
    if (values.length < 2) continue;
    const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
    const variance = values.reduce((sum, value) => sum + ((value - mean) ** 2), 0) / values.length;
    output[i] = roundValue(Math.sqrt(Math.max(variance, 0)));
  }
  return output;
}

function averageDeviationSeries(series = [], periodSeries = []) {
  const output = fillSeries(series.length);
  for (let i = 0; i < series.length; i += 1) {
    const values = numericWindow(series, i, periodSeries[i], true);
    const size = Math.max(0, Math.round(toNumber(periodSeries[i]) || 0));
    if (size > 0 && values.length < size) continue;
    if (!values.length) continue;
    const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
    output[i] = roundValue(values.reduce((sum, value) => sum + Math.abs(value - mean), 0) / values.length);
  }
  return output;
}

function referenceSeries(series = [], offsetSeries = []) {
  const output = fillSeries(series.length);
  for (let i = 0; i < series.length; i += 1) {
    const offset = Math.max(0, Math.round(toNumber(offsetSeries[i]) || 0));
    output[i] = roundValue(series[i - offset]);
  }
  return output;
}

function countSeries(series = [], periodSeries = []) {
  const output = fillSeries(series.length);
  for (let i = 0; i < series.length; i += 1) {
    const size = Math.max(0, Math.round(toNumber(periodSeries[i]) || 0));
    const end = i;
    const start = size > 0 ? Math.max(0, end - size + 1) : 0;
    let count = 0;
    for (let j = start; j <= end; j += 1) {
      if (isTruthy(series[j])) count += 1;
    }
    output[i] = count;
  }
  return output;
}

function everySeries(series = [], periodSeries = []) {
  return countSeries(series, periodSeries).map((value, index) => {
    const period = Math.max(1, Math.round(toNumber(periodSeries[index]) || 0));
    return value == null ? null : (value >= period ? 1 : 0);
  });
}

function existSeries(series = [], periodSeries = []) {
  return countSeries(series, periodSeries).map(value => (value == null ? null : (value > 0 ? 1 : 0)));
}

function filterSeries(series = [], periodSeries = []) {
  const output = fillSeries(series.length, 0);
  let cooldown = 0;
  for (let i = 0; i < series.length; i += 1) {
    const hold = Math.max(0, Math.round(toNumber(periodSeries[i]) || 0));
    if (cooldown > 0) {
      cooldown -= 1;
      continue;
    }
    if (isTruthy(series[i])) {
      output[i] = 1;
      cooldown = hold;
    }
  }
  return output;
}

function barsLastSeries(series = []) {
  const output = fillSeries(series.length);
  let lastTrueIndex = null;
  for (let i = 0; i < series.length; i += 1) {
    if (isTruthy(series[i])) {
      lastTrueIndex = i;
      output[i] = 0;
      continue;
    }
    output[i] = lastTrueIndex == null ? null : i - lastTrueIndex;
  }
  return output;
}

function barsLastCountSeries(series = []) {
  const output = fillSeries(series.length, 0);
  let streak = 0;
  for (let i = 0; i < series.length; i += 1) {
    if (isTruthy(series[i])) streak += 1;
    else streak = 0;
    output[i] = streak;
  }
  return output;
}

function highestBarsSeries(series = [], periodSeries = []) {
  const output = fillSeries(series.length);
  for (let i = 0; i < series.length; i += 1) {
    const size = Math.max(0, Math.round(toNumber(periodSeries[i]) || 0));
    const start = size > 0 ? Math.max(0, i - size + 1) : 0;
    let bestValue = null;
    let bestIndex = null;
    for (let j = start; j <= i; j += 1) {
      const value = toNumber(series[j]);
      if (value == null) continue;
      if (bestValue == null || value >= bestValue) {
        bestValue = value;
        bestIndex = j;
      }
    }
    output[i] = bestIndex == null ? null : i - bestIndex;
  }
  return output;
}

function lowestBarsSeries(series = [], periodSeries = []) {
  const output = fillSeries(series.length);
  for (let i = 0; i < series.length; i += 1) {
    const size = Math.max(0, Math.round(toNumber(periodSeries[i]) || 0));
    const start = size > 0 ? Math.max(0, i - size + 1) : 0;
    let bestValue = null;
    let bestIndex = null;
    for (let j = start; j <= i; j += 1) {
      const value = toNumber(series[j]);
      if (value == null) continue;
      if (bestValue == null || value <= bestValue) {
        bestValue = value;
        bestIndex = j;
      }
    }
    output[i] = bestIndex == null ? null : i - bestIndex;
  }
  return output;
}

function lastConditionSeries(series = [], startSeries = [], endSeries = []) {
  const output = fillSeries(series.length, 0);
  for (let i = 0; i < series.length; i += 1) {
    const fromOffset = Math.max(0, Math.round(toNumber(startSeries[i]) || 0));
    const toOffset = Math.max(0, Math.round(toNumber(endSeries[i]) || 0));
    const older = Math.max(fromOffset, toOffset);
    const newer = Math.min(fromOffset, toOffset);
    if (i - older < 0) {
      output[i] = 0;
      continue;
    }
    let valid = true;
    for (let j = i - older; j <= i - newer; j += 1) {
      if (!isTruthy(series[j])) {
        valid = false;
        break;
      }
    }
    output[i] = valid ? 1 : 0;
  }
  return output;
}

function betweenSeries(source = [], lower = [], upper = []) {
  const len = Math.max(source.length, lower.length, upper.length);
  const output = fillSeries(len);
  for (let i = 0; i < len; i += 1) {
    const value = toNumber(source[i]);
    const a = toNumber(lower[i]);
    const b = toNumber(upper[i]);
    if ([value, a, b].some(item => item == null)) continue;
    const min = Math.min(a, b);
    const max = Math.max(a, b);
    output[i] = value >= min && value <= max ? 1 : 0;
  }
  return output;
}

function valueWhenSeries(condition = [], source = []) {
  const output = fillSeries(Math.max(condition.length, source.length));
  let last = null;
  for (let i = 0; i < output.length; i += 1) {
    const value = toNumber(source[i]);
    if (isTruthy(condition[i]) && value != null) last = value;
    output[i] = last == null ? null : roundValue(last);
  }
  return output;
}

function constSeries(source = []) {
  return fillSeries(source.length, latestNonNull(source));
}

function barsCountSeries(length = 0) {
  return Array.from({ length }, (_, index) => index + 1);
}

function currBarsCountSeries(length = 0) {
  return Array.from({ length }, (_, index) => length - index);
}

function trueRangeSeries(highSeries = [], lowSeries = [], closeSeries = []) {
  const len = Math.max(highSeries.length, lowSeries.length, closeSeries.length);
  const output = fillSeries(len);
  for (let i = 0; i < len; i += 1) {
    const high = toNumber(highSeries[i]);
    const low = toNumber(lowSeries[i]);
    const prevClose = toNumber(closeSeries[i - 1]);
    if (high == null || low == null) continue;
    if (prevClose == null) {
      output[i] = roundValue(high - low);
      continue;
    }
    output[i] = roundValue(Math.max(
      high - low,
      Math.abs(high - prevClose),
      Math.abs(low - prevClose)
    ));
  }
  return output;
}

function averageTrueRangeSeries(highSeries = [], lowSeries = [], closeSeries = [], periodSeries = []) {
  return rollingAverageSeries(
    trueRangeSeries(highSeries, lowSeries, closeSeries),
    periodSeries
  );
}

function biasSeries(source = [], periodSeries = []) {
  const base = rollingAverageSeries(source, periodSeries);
  return elementwiseBinary(source, base, (value, mean) => {
    const current = toNumber(value);
    const avg = toNumber(mean);
    if (current == null || avg == null || avg === 0) return null;
    return ((current / avg) - 1) * 100;
  });
}

function rocSeries(source = [], periodSeries = []) {
  const base = referenceSeries(source, periodSeries);
  return elementwiseBinary(source, base, (value, refValue) => {
    const current = toNumber(value);
    const prev = toNumber(refValue);
    if (current == null || prev == null || prev === 0) return null;
    return ((current / prev) - 1) * 100;
  });
}

function momentumSeries(source = [], periodSeries = []) {
  const base = referenceSeries(source, periodSeries);
  return elementwiseBinary(source, base, (value, refValue) => {
    const current = toNumber(value);
    const prev = toNumber(refValue);
    if (current == null || prev == null) return null;
    return current - prev;
  });
}

function cciSeries(highSeries = [], lowSeries = [], closeSeries = [], periodSeries = []) {
  const len = Math.max(highSeries.length, lowSeries.length, closeSeries.length);
  const typical = fillSeries(len);
  for (let i = 0; i < len; i += 1) {
    const high = toNumber(highSeries[i]);
    const low = toNumber(lowSeries[i]);
    const close = toNumber(closeSeries[i]);
    if ([high, low, close].some(value => value == null)) continue;
    typical[i] = roundValue((high + low + close) / 3);
  }
  const ma = rollingAverageSeries(typical, periodSeries);
  const dev = averageDeviationSeries(typical, periodSeries);
  return elementwiseBinary(typical, ma, (tp, mean, index) => {
    const value = toNumber(tp);
    const avg = toNumber(mean);
    const deviation = toNumber(dev[index]);
    if (value == null || avg == null || deviation == null || deviation === 0) return null;
    return (value - avg) / (0.015 * deviation);
  });
}

function crossSeries(left = [], right = []) {
  const output = fillSeries(Math.max(left.length, right.length), 0);
  for (let i = 1; i < output.length; i += 1) {
    const nowLeft = toNumber(left[i]);
    const nowRight = toNumber(right[i]);
    const prevLeft = toNumber(left[i - 1]);
    const prevRight = toNumber(right[i - 1]);
    if ([nowLeft, nowRight, prevLeft, prevRight].some(value => value == null)) continue;
    output[i] = nowLeft > nowRight && prevLeft <= prevRight ? 1 : 0;
  }
  return output;
}

function longCrossSeries(left = [], right = [], periodSeries = []) {
  const cross = crossSeries(left, right);
  const output = fillSeries(cross.length, 0);
  for (let i = 1; i < cross.length; i += 1) {
    const period = Math.max(1, Math.round(toNumber(periodSeries[i]) || 0));
    if (!cross[i]) continue;
    let valid = true;
    for (let j = Math.max(0, i - period); j < i; j += 1) {
      const a = toNumber(left[j]);
      const b = toNumber(right[j]);
      if (a == null || b == null || a > b) {
        valid = false;
        break;
      }
    }
    output[i] = valid ? 1 : 0;
  }
  return output;
}

function ifSeries(condition = [], whenTrue = [], whenFalse = []) {
  return elementwiseBinary(whenTrue, whenFalse, (leftValue, rightValue, index) => (isTruthy(condition[index]) ? leftValue : rightValue));
}

function macdSeries(source = [], shortSeries = [], longSeries = [], signalSeries = []) {
  const fast = exponentialMovingAverageSeries(source, shortSeries);
  const slow = exponentialMovingAverageSeries(source, longSeries);
  const dif = elementwiseBinary(fast, slow, (leftValue, rightValue) => {
    const left = toNumber(leftValue);
    const right = toNumber(rightValue);
    return left == null || right == null ? null : left - right;
  });
  const dea = exponentialMovingAverageSeries(dif, signalSeries);
  return elementwiseBinary(dif, dea, (leftValue, rightValue) => {
    const left = toNumber(leftValue);
    const right = toNumber(rightValue);
    return left == null || right == null ? null : (left - right) * 2;
  });
}

function kdjSeries(highSeries = [], lowSeries = [], closeSeries = [], periodSeries = [], kSmoothSeries = [], dSmoothSeries = []) {
  const llv = lowestSeries(lowSeries, periodSeries);
  const hhv = highestSeries(highSeries, periodSeries);
  const len = Math.max(highSeries.length, lowSeries.length, closeSeries.length);
  const rsv = fillSeries(len);
  for (let i = 0; i < len; i += 1) {
    const high = toNumber(hhv[i]);
    const low = toNumber(llv[i]);
    const close = toNumber(closeSeries[i]);
    if ([high, low, close].some(value => value == null)) continue;
    const span = high - low;
    rsv[i] = span === 0 ? 50 : roundValue(((close - low) / span) * 100);
  }
  const k = smoothMovingAverageSeries(rsv, kSmoothSeries, fillSeries(len, 1));
  const d = smoothMovingAverageSeries(k, dSmoothSeries, fillSeries(len, 1));
  const j = elementwiseBinary(k, d, (kValue, dValue) => {
    const kv = toNumber(kValue);
    const dv = toNumber(dValue);
    if (kv == null || dv == null) return null;
    return (3 * kv) - (2 * dv);
  });
  return { k, d, j, rsv };
}

function rsiSeries(source = [], periodSeries = []) {
  const len = source.length;
  const gains = fillSeries(len, 0);
  const absMoves = fillSeries(len, 0);
  for (let i = 1; i < len; i += 1) {
    const current = toNumber(source[i]);
    const prev = toNumber(source[i - 1]);
    if (current == null || prev == null) continue;
    const move = current - prev;
    gains[i] = Math.max(move, 0);
    absMoves[i] = Math.abs(move);
  }
  const gainSma = smoothMovingAverageSeries(gains, periodSeries, fillSeries(len, 1));
  const absSma = smoothMovingAverageSeries(absMoves, periodSeries, fillSeries(len, 1));
  return elementwiseBinary(gainSma, absSma, (leftValue, rightValue) => {
    const left = toNumber(leftValue);
    const right = toNumber(rightValue);
    if (left == null || right == null || right === 0) return null;
    return (left / right) * 100;
  });
}

function bollSeries(source = [], periodSeries = [], widthSeries = []) {
  const mid = rollingAverageSeries(source, periodSeries);
  const std = standardDeviationSeries(source, periodSeries);
  const upper = elementwiseBinary(mid, std, (midValue, stdValue, index) => {
    const middle = toNumber(midValue);
    const deviation = toNumber(stdValue);
    const width = toNumber(widthSeries[index]);
    if (middle == null || deviation == null || width == null) return null;
    return middle + (deviation * width);
  });
  const lower = elementwiseBinary(mid, std, (midValue, stdValue, index) => {
    const middle = toNumber(midValue);
    const deviation = toNumber(stdValue);
    const width = toNumber(widthSeries[index]);
    if (middle == null || deviation == null || width == null) return null;
    return middle - (deviation * width);
  });
  return { mid, upper, lower };
}

function wrSeries(highSeries = [], lowSeries = [], closeSeries = [], periodSeries = []) {
  const highest = highestSeries(highSeries, periodSeries);
  const lowest = lowestSeries(lowSeries, periodSeries);
  return elementwiseBinary(highest, lowest, (high, low, index) => {
    const h = toNumber(high);
    const l = toNumber(low);
    const c = toNumber(closeSeries[index]);
    if ([h, l, c].some(value => value == null)) return null;
    const span = h - l;
    if (span === 0) return null;
    return ((h - c) / span) * 100;
  });
}

function literalString(node = null) {
  return node?.type === 'Literal' && node?.valueType === 'string'
    ? String(node.value || '').trim().toUpperCase()
    : '';
}

function literalNumber(node = null) {
  if (node?.type !== 'Literal' || node?.valueType === 'string') return null;
  return toNumber(node.value);
}

function splitSelectorArgs(node = null, args = []) {
  const rawArgs = Array.isArray(node?.arguments) ? node.arguments : [];
  const lastRaw = rawArgs[rawArgs.length - 1];
  const selector = literalString(lastRaw);
  if (!selector) return { selector: '', args, rawArgs };
  return {
    selector,
    args: args.slice(0, -1),
    rawArgs: rawArgs.slice(0, -1)
  };
}

function passthroughSeries(args = []) {
  return cloneSeries(args.find(Array.isArray) || [], (args.find(Array.isArray) || []).length);
}

const SELECTOR_FUNCTIONS = new Set(['MACD', 'KDJ', 'BOLL']);

function normalizeMatchKey(value = '') {
  const raw = String(value ?? '');
  const normalized = typeof raw.normalize === 'function' ? raw.normalize('NFKC') : raw;
  return normalized
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9\u4E00-\u9FFF]+/g, '');
}

function normalizeComparableString(value = '') {
  const raw = String(value ?? '');
  const normalized = typeof raw.normalize === 'function' ? raw.normalize('NFKC') : raw;
  return normalized.trim().toUpperCase().replace(/\s+/g, '');
}

function resolveStaticArgValue(rawNode = null, series = []) {
  const asString = literalString(rawNode);
  if (asString) return asString;
  const asNumber = literalNumber(rawNode);
  if (asNumber != null) return asNumber;
  return latestNonNull(series);
}

function constantSeries(length = 0, value = null) {
  return fillSeries(length, normalizeScalarValue(value));
}

function buildBaseEnvironment(bars = [], runtimeContext = {}) {
  const len = bars.length;
  const close = bars.map(item => toNumber(item.close));
  const open = bars.map(item => toNumber(item.open));
  const high = bars.map(item => toNumber(item.high));
  const low = bars.map(item => toNumber(item.low));
  const volume = bars.map(item => toNumber(item.volume));
  const amount = bars.map(item => toNumber(item.amount));
  const turnover = bars.map(item => toNumber(item.turnover));
  const capitalValue = toNumber(
    runtimeContext?.constants?.CAPITAL
    ?? runtimeContext?.finance?.['7']
    ?? runtimeContext?.finance?.[7]
  );
  const capital = constantSeries(len, capitalValue);
  const hyBlock = constantSeries(len, runtimeContext?.hyBlockName || runtimeContext?.industryName || null);
  const dyBlock = constantSeries(len, runtimeContext?.dyBlockName || runtimeContext?.regionName || null);
  const date = bars.map(item => {
    const value = Number(String(item.date || '').replace(/[^0-9]/g, ''));
    return Number.isFinite(value) ? value : null;
  });
  return {
    C: close,
    CLOSE: close,
    O: open,
    OPEN: open,
    H: high,
    HIGH: high,
    L: low,
    LOW: low,
    V: volume,
    VOL: volume,
    VOLUME: volume,
    AMO: amount,
    AMOUNT: amount,
    TURN: turnover,
    TURNOVER: turnover,
    CAPITAL: capital,
    HYBLOCK: hyBlock,
    DYBLOCK: dyBlock,
    DATE: date,
    DATEVALUE: date,
    INDEX: barsCountSeries(len),
    TRUE: fillSeries(len, 1),
    FALSE: fillSeries(len, 0)
  };
}

function isBinarySeries(series = []) {
  const values = (series || []).map(toNumber).filter(value => value != null);
  if (!values.length) return false;
  return values.every(value => value === 0 || value === 1);
}

function latestNonNull(series = []) {
  for (let i = series.length - 1; i >= 0; i -= 1) {
    if (series[i] == null || series[i] === '') continue;
    const value = toNumber(series[i]);
    if (value != null) return roundValue(value, 4);
    if (typeof series[i] === 'string') return String(series[i]);
  }
  return null;
}

function evaluateTdxFormula(source = '', bars = [], { modeHint = 'fusion', runtimeContext = null } = {}) {
  const normalizedBars = normalizeBars(bars);
  if (normalizedBars.length < 40) {
    return {
      ok: false,
      error: '历史样本不足，至少需要 40 根K线',
      bars: normalizedBars,
      parsed: null
    };
  }

  const parsed = parseTongdaxinLanguage(source, modeHint);
  if (!parsed.formula) {
    return {
      ok: false,
      error: parsed.summary?.headline || '未识别到可执行公式',
      bars: normalizedBars,
      parsed
    };
  }

  const warnings = [];
  const env = buildBaseEnvironment(normalizedBars, runtimeContext || {});
  const outputs = {};
  const outputSeries = {};
  const assignments = {};
  const statementResults = [];
  const cache = new WeakMap();
  const len = normalizedBars.length;
  const contextWarnings = new Set();

  function warnOnce(message = '') {
    const text = String(message || '').trim();
    if (!text || contextWarnings.has(text)) return;
    contextWarnings.add(text);
    warnings.push(text);
  }

  function lookupContextBucketValue(bucket = null, key = null) {
    if (!bucket || key == null) return null;
    if (Object.prototype.hasOwnProperty.call(bucket, key)) return toNumber(bucket[key]);
    const strKey = String(key);
    if (Object.prototype.hasOwnProperty.call(bucket, strKey)) return toNumber(bucket[strKey]);
    return null;
  }

  function resolveContextStringList(values = []) {
    return [...new Set((Array.isArray(values) ? values : [])
      .map(item => String(item || '').trim())
      .filter(Boolean))];
  }

  function matchCodeLike(patternValue = '') {
    const pattern = normalizeMatchKey(patternValue);
    if (!pattern) return false;
    const candidates = resolveContextStringList(runtimeContext?.codeCandidates || [runtimeContext?.symbol]);
    return candidates.some(candidate => {
      const key = normalizeMatchKey(candidate);
      return key === pattern || key.startsWith(pattern) || key.includes(pattern);
    });
  }

  function matchNameLike(patternValue = '') {
    const pattern = normalizeMatchKey(patternValue);
    if (!pattern) return false;
    const candidates = resolveContextStringList(runtimeContext?.nameCandidates || [runtimeContext?.label]);
    return candidates.some(candidate => normalizeMatchKey(candidate).includes(pattern));
  }

  function matchBoardLike(patternValue = '') {
    const pattern = normalizeMatchKey(patternValue);
    if (!pattern) return false;
    const keys = resolveContextStringList(runtimeContext?.boardKeys || runtimeContext?.boardNames || []);
    return keys.some(candidate => {
      const key = normalizeMatchKey(candidate);
      return key === pattern || key.includes(pattern) || pattern.includes(key);
    });
  }

  function unknownSeries(name = '') {
    warnings.push(`执行器暂不支持 ${name}`);
    return fillSeries(len);
  }

  function evaluateNode(node) {
    if (!node || typeof node !== 'object') return fillSeries(len);
    if (cache.has(node)) return cache.get(node);

    let result = fillSeries(len);
    if (node.type === 'Literal') {
      result = constantSeries(len, node.value);
    } else if (node.type === 'Identifier') {
      const key = String(node.canonical || node.name || '').toUpperCase();
      if (!env[key]) warnings.push(`未识别变量 ${node.raw || node.name || key}`);
      result = cloneSeries(env[key] || [], len);
    } else if (node.type === 'UnaryExpression') {
      const argument = evaluateNode(node.argument);
      const op = String(node.operator || '').toUpperCase();
      if (op === 'NOT' || op === '!') result = elementwiseUnary(argument, value => (isTruthy(value) ? 0 : 1));
      else if (op === '-') result = elementwiseUnary(argument, value => (toNumber(value) == null ? null : -toNumber(value)));
      else result = elementwiseUnary(argument, value => toNumber(value));
    } else if (node.type === 'BinaryExpression') {
      const left = evaluateNode(node.left);
      const right = evaluateNode(node.right);
      const op = String(node.operator || '').toUpperCase();
      result = elementwiseBinary(left, right, (leftValue, rightValue) => {
        const a = toNumber(leftValue);
        const b = toNumber(rightValue);
        if (['AND', '&&'].includes(op)) return isTruthy(leftValue) && isTruthy(rightValue) ? 1 : 0;
        if (['OR', '||'].includes(op)) return isTruthy(leftValue) || isTruthy(rightValue) ? 1 : 0;
        if (['=', '=='].includes(op)) {
          if (a != null && b != null) return a === b ? 1 : 0;
          if (leftValue == null || rightValue == null) return null;
          return normalizeComparableString(leftValue) === normalizeComparableString(rightValue) ? 1 : 0;
        }
        if (['<>', '!='].includes(op)) {
          if (a != null && b != null) return a !== b ? 1 : 0;
          if (leftValue == null || rightValue == null) return null;
          return normalizeComparableString(leftValue) !== normalizeComparableString(rightValue) ? 1 : 0;
        }
        if (a == null || b == null) return null;
        if (op === '+') return a + b;
        if (op === '-') return a - b;
        if (op === '*') return a * b;
        if (op === '/') return b === 0 ? null : a / b;
        if (op === '%') return b === 0 ? null : a % b;
        if (op === '>') return a > b ? 1 : 0;
        if (op === '>=') return a >= b ? 1 : 0;
        if (op === '<') return a < b ? 1 : 0;
        if (op === '<=') return a <= b ? 1 : 0;
        return null;
      });
    } else if (node.type === 'CallExpression') {
      const name = String(node.callee?.name || '').toUpperCase();
      const evaluatedArgs = (node.arguments || []).map(item => evaluateNode(item));
      const { selector, args, rawArgs } = SELECTOR_FUNCTIONS.has(name)
        ? splitSelectorArgs(node, evaluatedArgs)
        : {
            selector: '',
            args: evaluatedArgs,
            rawArgs: Array.isArray(node?.arguments) ? node.arguments : []
          };
      switch (name) {
        case 'FINANCE': {
          const field = Math.round(toNumber(resolveStaticArgValue(rawArgs[0], args[0])) || 0);
          if (!field) {
            warnOnce('FINANCE 需要数字字段编号');
            result = fillSeries(len);
            break;
          }
          if (runtimeContext?.temporalNote) warnOnce(runtimeContext.temporalNote);
          const value = lookupContextBucketValue(runtimeContext?.finance, field);
          if (value == null) {
            warnOnce(`FINANCE(${field}) 当前无真实映射`);
            result = fillSeries(len);
            break;
          }
          result = constantSeries(len, value);
          break;
        }
        case 'DYNAINFO': {
          const field = Math.round(toNumber(resolveStaticArgValue(rawArgs[0], args[0])) || 0);
          if (!field) {
            warnOnce('DYNAINFO 需要数字字段编号');
            result = fillSeries(len);
            break;
          }
          if (runtimeContext?.temporalNote) warnOnce(runtimeContext.temporalNote);
          const value = lookupContextBucketValue(runtimeContext?.dynainfo, field);
          if (value == null) {
            warnOnce(`DYNAINFO(${field}) 当前无真实映射`);
            result = fillSeries(len);
            break;
          }
          result = constantSeries(len, value);
          break;
        }
        case 'CODELIKE': {
          const pattern = resolveStaticArgValue(rawArgs[0], args[0]);
          if (pattern == null || pattern === '') {
            warnOnce('CODELIKE 需要字符串参数');
            result = fillSeries(len, 0);
            break;
          }
          result = fillSeries(len, matchCodeLike(pattern) ? 1 : 0);
          break;
        }
        case 'NAMELIKE': {
          const pattern = resolveStaticArgValue(rawArgs[0], args[0]);
          if (pattern == null || pattern === '') {
            warnOnce('NAMELIKE 需要字符串参数');
            result = fillSeries(len, 0);
            break;
          }
          result = fillSeries(len, matchNameLike(pattern) ? 1 : 0);
          break;
        }
        case 'INBLOCK': {
          const pattern = resolveStaticArgValue(rawArgs[0], args[0]);
          if (pattern == null || pattern === '') {
            warnOnce('INBLOCK 需要字符串参数');
            result = fillSeries(len, 0);
            break;
          }
          result = fillSeries(len, matchBoardLike(pattern) ? 1 : 0);
          break;
        }
        case 'MA':
          result = rollingAverageSeries(args[0], args[1] || fillSeries(len, 5));
          break;
        case 'EMA':
        case 'EXPMA':
          result = exponentialMovingAverageSeries(args[0], args[1] || fillSeries(len, 12));
          break;
        case 'SMA':
          result = smoothMovingAverageSeries(args[0], args[1] || fillSeries(len, 5), args[2] || fillSeries(len, 1));
          break;
        case 'DMA':
          result = dynamicMovingAverageSeries(args[0], args[1] || fillSeries(len, 0.5));
          break;
        case 'WMA':
          result = weightedMovingAverageSeries(args[0], args[1] || fillSeries(len, 5));
          break;
        case 'REF':
          result = referenceSeries(args[0], args[1] || fillSeries(len, 1));
          break;
        case 'HHV':
          result = highestSeries(args[0], args[1] || fillSeries(len, 20));
          break;
        case 'HHVBARS':
          result = highestBarsSeries(args[0], args[1] || fillSeries(len, 20));
          break;
        case 'LLV':
          result = lowestSeries(args[0], args[1] || fillSeries(len, 20));
          break;
        case 'LLVBARS':
          result = lowestBarsSeries(args[0], args[1] || fillSeries(len, 20));
          break;
        case 'MAX':
          result = args.reduce((acc, series) => (acc ? elementwiseBinary(acc, series, (a, b) => {
            const left = toNumber(a);
            const right = toNumber(b);
            if (left == null) return right;
            if (right == null) return left;
            return Math.max(left, right);
          }) : series), null) || fillSeries(len);
          break;
        case 'MIN':
          result = args.reduce((acc, series) => (acc ? elementwiseBinary(acc, series, (a, b) => {
            const left = toNumber(a);
            const right = toNumber(b);
            if (left == null) return right;
            if (right == null) return left;
            return Math.min(left, right);
          }) : series), null) || fillSeries(len);
          break;
        case 'ABS':
          result = elementwiseUnary(args[0], value => (toNumber(value) == null ? null : Math.abs(toNumber(value))));
          break;
        case 'POW':
          result = elementwiseBinary(args[0], args[1], (a, b) => {
            const left = toNumber(a);
            const right = toNumber(b);
            if (left == null || right == null) return null;
            return Math.pow(left, right);
          });
          break;
        case 'SQRT':
          result = elementwiseUnary(args[0], value => {
            const num = toNumber(value);
            return num == null || num < 0 ? null : Math.sqrt(num);
          });
          break;
        case 'LOG':
          result = elementwiseUnary(args[0], value => {
            const num = toNumber(value);
            return num == null || num <= 0 ? null : Math.log10(num);
          });
          break;
        case 'LN':
          result = elementwiseUnary(args[0], value => {
            const num = toNumber(value);
            return num == null || num <= 0 ? null : Math.log(num);
          });
          break;
        case 'EXP':
          result = elementwiseUnary(args[0], value => {
            const num = toNumber(value);
            return num == null ? null : Math.exp(num);
          });
          break;
        case 'INTPART':
          result = elementwiseUnary(args[0], value => {
            const num = toNumber(value);
            return num == null ? null : Math.trunc(num);
          });
          break;
        case 'STD':
          result = standardDeviationSeries(args[0], args[1] || fillSeries(len, 20));
          break;
        case 'AVEDEV':
          result = averageDeviationSeries(args[0], args[1] || fillSeries(len, 20));
          break;
        case 'SUM':
          result = sumSeries(args[0], args[1] || fillSeries(len, 20));
          break;
        case 'COUNT':
          result = countSeries(args[0], args[1] || fillSeries(len, 20));
          break;
        case 'EVERY':
          result = everySeries(args[0], args[1] || fillSeries(len, 20));
          break;
        case 'EXIST':
          result = existSeries(args[0], args[1] || fillSeries(len, 20));
          break;
        case 'FILTER':
          result = filterSeries(args[0], args[1] || fillSeries(len, 3));
          break;
        case 'BARSLAST':
          result = barsLastSeries(args[0]);
          break;
        case 'BARSLASTCOUNT':
          result = barsLastCountSeries(args[0]);
          break;
        case 'LAST':
          result = lastConditionSeries(args[0], args[1] || fillSeries(len, 1), args[2] || fillSeries(len, 0));
          break;
        case 'BARSCOUNT':
          result = barsCountSeries(len);
          break;
        case 'CURRBARSCOUNT':
          result = currBarsCountSeries(len);
          break;
        case 'CROSS':
          result = crossSeries(args[0], args[1]);
          break;
        case 'LONGCROSS':
          result = longCrossSeries(args[0], args[1], args[2] || fillSeries(len, 5));
          break;
        case 'BETWEEN':
          result = betweenSeries(args[0], args[1], args[2]);
          break;
        case 'VALUEWHEN':
          result = valueWhenSeries(args[0], args[1]);
          break;
        case 'CONST':
          result = constSeries(args[0] || fillSeries(len));
          break;
        case 'NOT':
          result = elementwiseUnary(args[0], value => (isTruthy(value) ? 0 : 1));
          break;
        case 'IF':
        case 'IFF':
          result = ifSeries(args[0], args[1], args[2]);
          break;
        case 'IFN':
          result = ifSeries(args[0], args[2], args[1]);
          break;
        case 'MACD':
          if (args.length >= 4) {
            const macd = macdSeries(
              args[0] || env.C,
              args[1] || fillSeries(len, 12),
              args[2] || fillSeries(len, 26),
              args[3] || fillSeries(len, 9)
            );
            const fast = exponentialMovingAverageSeries(args[0] || env.C, args[1] || fillSeries(len, 12));
            const slow = exponentialMovingAverageSeries(args[0] || env.C, args[2] || fillSeries(len, 26));
            const dif = elementwiseBinary(fast, slow, (leftValue, rightValue) => {
              const left = toNumber(leftValue);
              const right = toNumber(rightValue);
              return left == null || right == null ? null : left - right;
            });
            const dea = exponentialMovingAverageSeries(dif, args[3] || fillSeries(len, 9));
            result = selector === 'DIF'
              ? dif
              : (selector === 'DEA' ? dea : macd);
          } else {
            const source = env.C;
            const shortSeries = args[0] || fillSeries(len, 12);
            const longSeries = args[1] || fillSeries(len, 26);
            const signalSeries = args[2] || fillSeries(len, 9);
            const macd = macdSeries(source, shortSeries, longSeries, signalSeries);
            const fast = exponentialMovingAverageSeries(source, shortSeries);
            const slow = exponentialMovingAverageSeries(source, longSeries);
            const dif = elementwiseBinary(fast, slow, (leftValue, rightValue) => {
              const left = toNumber(leftValue);
              const right = toNumber(rightValue);
              return left == null || right == null ? null : left - right;
            });
            const dea = exponentialMovingAverageSeries(dif, signalSeries);
            result = selector === 'DIF'
              ? dif
              : (selector === 'DEA' ? dea : macd);
          }
          break;
        case 'KDJ': {
          let highSeries;
          let lowSeries;
          let closeSeries;
          let periodSeries;
          let kSmoothSeries;
          let dSmoothSeries;
          if (args.length >= 6) {
            [highSeries, lowSeries, closeSeries, periodSeries, kSmoothSeries, dSmoothSeries] = args;
          } else {
            highSeries = env.H;
            lowSeries = env.L;
            closeSeries = env.C;
            periodSeries = args[0] || fillSeries(len, 9);
            kSmoothSeries = args[1] || fillSeries(len, 3);
            dSmoothSeries = args[2] || fillSeries(len, 3);
          }
          const kdj = kdjSeries(highSeries, lowSeries, closeSeries, periodSeries, kSmoothSeries, dSmoothSeries);
          result = selector === 'D'
            ? kdj.d
            : (selector === 'J' ? kdj.j : (selector === 'RSV' ? kdj.rsv : kdj.k));
          break;
        }
        case 'BOLL': {
          let source = env.C;
          let periodSeries = fillSeries(len, 20);
          let widthSeries = fillSeries(len, 2);
          if (args.length >= 3) {
            [source, periodSeries, widthSeries] = args;
          } else if (args.length >= 2) {
            [periodSeries, widthSeries] = args;
          } else if (args.length === 1) {
            [periodSeries] = args;
          }
          const boll = bollSeries(source, periodSeries, widthSeries);
          result = ['UP', 'UPPER', 'UB'].includes(selector)
            ? boll.upper
            : (['LOW', 'LOWER', 'LB'].includes(selector) ? boll.lower : boll.mid);
          break;
        }
        case 'WR':
        case 'WMSR':
          if (args.length >= 4) {
            result = wrSeries(args[0], args[1], args[2], args[3] || fillSeries(len, 10));
          } else if (args.length >= 2) {
            result = wrSeries(env.H, env.L, env.C, args[0] || fillSeries(len, 10));
          } else {
            result = wrSeries(env.H, env.L, env.C, args[0] || fillSeries(len, 10));
          }
          break;
        case 'RSI':
          result = rsiSeries(args[0] || env.C, args[1] || fillSeries(len, 14));
          break;
        case 'TR':
          result = trueRangeSeries(args[0] || env.H, args[1] || env.L, args[2] || env.C);
          break;
        case 'ATR':
          if (args.length >= 4) {
            result = averageTrueRangeSeries(args[0], args[1], args[2], args[3] || fillSeries(len, 14));
          } else {
            result = averageTrueRangeSeries(env.H, env.L, env.C, args[0] || fillSeries(len, 14));
          }
          break;
        case 'BIAS':
          result = biasSeries(args[0] || env.C, args[1] || fillSeries(len, 6));
          break;
        case 'ROC':
          result = rocSeries(args[0] || env.C, args[1] || fillSeries(len, 12));
          break;
        case 'MTM':
          result = momentumSeries(args[0] || env.C, args[1] || fillSeries(len, 12));
          break;
        case 'CCI':
          if (args.length >= 4) {
            result = cciSeries(args[0], args[1], args[2], args[3] || fillSeries(len, 14));
          } else {
            result = cciSeries(env.H, env.L, env.C, args[0] || fillSeries(len, 14));
          }
          break;
        case 'DRAWTEXT':
        case 'DRAWTEXT_FIX':
        case 'DRAWICON':
        case 'DRAWLINE':
        case 'STICKLINE':
        case 'COLORSTICK':
          result = passthroughSeries(args);
          break;
        default:
          result = unknownSeries(name);
          break;
      }
    }

    cache.set(node, result);
    return result;
  }

  let lastExpressionSeries = fillSeries(len);
  for (const statement of parsed.formula.statements || []) {
    if (!statement || typeof statement !== 'object') continue;
    if (statement.type === 'AssignmentStatement' || statement.type === 'OutputStatement') {
      const series = evaluateNode(statement.expression);
      const envKey = String(statement.target || statement.targetRaw || '').toUpperCase();
      env[envKey] = cloneSeries(series, len);
      assignments[statement.targetRaw || statement.target] = series;
      if (statement.type === 'OutputStatement') outputs[statement.targetRaw || statement.target] = series;
      statementResults.push({ name: statement.targetRaw || statement.target, type: statement.type, series });
      continue;
    }
    if (statement.type === 'ExpressionStatement') {
      lastExpressionSeries = evaluateNode(statement.expression);
    }
  }

  const outputEntries = Object.entries(outputs);
  const preferredOutput = outputEntries.find(([name]) => ['XG', 'BUY', 'B', 'LONG', 'SIGNAL', '选股', '信号'].includes(String(name).toUpperCase()))
    || outputEntries[0]
    || null;
  let signalSeries = preferredOutput ? preferredOutput[1] : null;
  let signalSource = preferredOutput ? preferredOutput[0] : null;
  if ((!signalSeries || !signalSeries.length) && isBinarySeries(lastExpressionSeries)) {
    signalSeries = lastExpressionSeries;
    signalSource = 'expression';
  }
  if (signalSeries && !isBinarySeries(signalSeries)) {
    const binaryPreferred = (signalSeries || []).map(value => (isTruthy(value) ? 1 : 0));
    const truthyCount = binaryPreferred.reduce((sum, value) => sum + value, 0);
    if (truthyCount > 0 && truthyCount < binaryPreferred.length) signalSeries = binaryPreferred;
  }

  const latestOutputs = Object.fromEntries(
    Object.entries(outputs).map(([name, series]) => [name, latestNonNull(series)])
  );
  const latestIndex = normalizedBars.length - 1;
  const latestSignal = signalSeries ? Boolean(signalSeries[latestIndex]) : false;

  return {
    ok: true,
    parsed,
    bars: normalizedBars,
    outputs,
    assignments,
    statementResults,
    latestOutputs,
    signalSeries: signalSeries ? signalSeries.map(value => (isTruthy(value) ? 1 : 0)) : null,
    signalSource,
    latestSignal,
    warnings: Array.from(new Set(warnings.filter(Boolean)))
  };
}

module.exports = {
  normalizeBars,
  evaluateTdxFormula,
  isBinarySeries,
  latestNonNull,
  isTruthy,
  toNumber,
  roundValue
};
