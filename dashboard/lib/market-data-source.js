"use strict";

// This adapter is for read-only research. Its outputs are not execution quotes.
const VENUES = {
  SSE: { mode: "cn", currency: "CNY", zone: "Asia/Shanghai", yahoo: ["SHH", "SSE"] },
  SZSE: { mode: "cn", currency: "CNY", zone: "Asia/Shanghai", yahoo: ["SHZ", "SZSE"] },
  HKEX: { mode: "hk", currency: "HKD", zone: "Asia/Hong_Kong", yahoo: ["HKG", "HKEX"] },
  TSE: { mode: "jp", currency: "JPY", zone: "Asia/Tokyo", yahoo: ["JPX", "TYO", "TSE"] },
  KOSPI: { mode: "kr", currency: "KRW", zone: "Asia/Seoul", yahoo: ["KSC", "KOSPI"] },
  KOSDAQ: { mode: "kr", currency: "KRW", zone: "Asia/Seoul", yahoo: ["KOE", "KOSDAQ"] },
};
const MESSAGES = {
  INVALID_ARGUMENT: "市场或股票代码无效，请核对代码与交易所。",
  INVALID_INSTRUMENT: "此来源没有该股票，请核对市场与代码。",
  IDENTITY_MISMATCH: "行情源返回的证券身份、品种或币种不匹配。",
  QUOTE_UNTRUSTED: "行情源报价的价格或原始时间无效。",
  HISTORY_INVALID: "日线批次无效或同日数据冲突，未采用该批次。",
  RATE_LIMITED: "行情源限流，请稍后手动重试。",
  PROVIDER_TIMEOUT: "行情源超时，请稍后手动重试。",
  PROVIDER_UNAVAILABLE: "行情源不可用，请稍后手动重试。",
};
function failure(code) {
  return Object.assign(new Error(MESSAGES[code]), { code });
}

// Resolving a candidate is not evidence that a stock exists. Only verified
// provider metadata (or an explicitly labeled demo seed) can establish this.
function resolveStock(mode, input) {
  if (typeof input !== "string" || !/^[a-zA-Z0-9.]{1,24}$/.test(input.trim())) {
    throw failure("INVALID_ARGUMENT");
  }
  const raw = input.trim().toUpperCase();
  let symbol, providerSymbol, exchange, aliases;
  if (mode === "cn") {
    const parts = /^(SH|SZ)?(\d{6})(?:\.(SH|SS|SZ))?$/.exec(raw);
    if (!parts) throw failure("INVALID_ARGUMENT");
    const [, prefix, code, suffix] = parts;
    const venue = /^(60[0-5]|68[89])/.test(code) ? "SH"
      : /^(00[0-3]|30[01])/.test(code) && code !== "000000" ? "SZ" : null;
    if (!venue || (prefix && prefix !== venue) || (suffix && (suffix === "SS" ? "SH" : suffix) !== venue)) {
      throw failure("INVALID_ARGUMENT");
    }
    symbol = code;
    exchange = venue === "SH" ? "SSE" : "SZSE";
    providerSymbol = code + (venue === "SH" ? ".SS" : ".SZ");
    aliases = [providerSymbol, venue + code, code + "." + venue];
  } else if (mode === "hk") {
    const parts = /^(\d{1,5})(?:\.HK)?$/.exec(raw);
    if (!parts || Number(parts[1]) === 0) throw failure("INVALID_ARGUMENT");
    const bare = String(Number(parts[1]));
    symbol = bare.padStart(5, "0");
    providerSymbol = bare.padStart(4, "0") + ".HK";
    exchange = "HKEX";
    aliases = [bare, bare + ".HK", providerSymbol, symbol + ".HK"];
  } else if (mode === "jp") {
    // JPX SICC permits 19 letters in the second/fourth positions.
    const parts = /^([1-9][0-9ACDFGHJKLMNPRSTUWXY]\d[0-9ACDFGHJKLMNPRSTUWXY])(?:\.T)?$/.exec(raw);
    if (!parts) throw failure("INVALID_ARGUMENT");
    symbol = providerSymbol = parts[1] + ".T";
    exchange = "TSE";
    aliases = [parts[1]];
  } else if (mode === "kr") {
    const parts = /^(\d{6})(?:\.(KS|KQ))?$/.exec(raw);
    if (!parts || parts[1] === "000000") throw failure("INVALID_ARGUMENT");
    const suffix = parts[2] || "KS";
    symbol = providerSymbol = parts[1] + "." + suffix;
    exchange = suffix === "KS" ? "KOSPI" : "KOSDAQ";
    aliases = [parts[1]];
  } else throw failure("INVALID_ARGUMENT");
  return { id: [mode, exchange, "stock", symbol].join(":"), mode, exchange,
    type: "stock", symbol, providerSymbol, currency: VENUES[exchange].currency,
    aliases: [...new Set(aliases)].filter(alias => alias !== symbol) };
}

// Only these public error categories cross the provider boundary. Never attach
// a raw Response, upstream error description or network exception as a cause.
async function readYahooChart(fetcher, symbol, interval, range, now = Date.now) {
  let response, payload;
  try {
    response = await fetcher(
      "https://query1.finance.yahoo.com/v8/finance/chart/" + encodeURIComponent(symbol)
        + "?interval=" + interval + "&range=" + range,
      { signal: AbortSignal.timeout(8000), headers: { "User-Agent": "APAC-Research/4.0" } },
    );
    if (response.ok) payload = await response.json();
  } catch (e) {
    const timeout = ["TimeoutError", "AbortError"].includes(e?.name)
      || [e?.code, e?.cause?.code].some(code => ["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"].includes(code));
    throw failure(timeout ? "PROVIDER_TIMEOUT" : "PROVIDER_UNAVAILABLE");
  }
  if (!response.ok) {
    if (response.status === 429) {
      const error = failure("RATE_LIMITED");
      const hint = response.headers?.get?.("retry-after")?.trim();
      const at = now();
      const until = /^\d+$/.test(hint) ? at + Number(hint) * 1000 : Date.parse(hint);
      if (Number.isFinite(until) && until > at) error.retryAt = until;
      throw error;
    }
    if (response.status === 404) throw failure("INVALID_INSTRUMENT");
    if (response.status === 408 || response.status === 504) throw failure("PROVIDER_TIMEOUT");
    throw failure("PROVIDER_UNAVAILABLE");
  }
  const chart = payload?.chart;
  if (chart?.error?.code === "Not Found") throw failure("INVALID_INSTRUMENT");
  if (chart?.error || !Array.isArray(chart?.result) || chart.result.length !== 1 || !chart.result[0]) {
    throw failure("PROVIDER_UNAVAILABLE");
  }
  return chart.result[0];
}

function verifyMeta(item, meta) {
  const actual = meta?.symbol;
  const matches = typeof actual === "string" && (actual === item.providerSymbol ||
    (item.mode === "hk" && /^\d{1,5}\.HK$/.test(actual)
      && Number(actual.split(".")[0]) === Number(item.symbol)));
  if (!matches || meta.instrumentType !== "EQUITY" || meta.currency !== item.currency ||
    (meta.exchangeName != null && !VENUES[item.exchange].yahoo.includes(meta.exchangeName))) {
    throw failure("IDENTITY_MISMATCH");
  }
}
const positive = n => Number.isFinite(n) && n > 0;
const epochMillis = seconds => Number.isSafeInteger(seconds) && seconds > 0
  && seconds <= 8640000000000 ? seconds * 1000 : NaN;
const formatters = new Map();
function exchangeDate(exchange, millis) {
  if (!formatters.has(exchange)) {
    formatters.set(exchange, new Intl.DateTimeFormat("sv-SE", {
      timeZone: VENUES[exchange].zone, year: "numeric", month: "2-digit", day: "2-digit",
    }));
  }
  return formatters.get(exchange).format(millis);
}
function yahooBars(item, result) {
  const times = result.timestamp;
  const columns = result.indicators?.quote?.[0];
  const ohlc = ["open", "high", "low", "close"];
  if (result.meta.dataGranularity !== "1d" || !Array.isArray(times) || !times.length ||
    !ohlc.every(k => Array.isArray(columns?.[k]) && columns[k].length === times.length)
    || (columns.volume != null && (!Array.isArray(columns.volume) || columns.volume.length > times.length))) {
    throw failure("HISTORY_INVALID");
  }
  const byDate = new Map();
  for (let i = 0; i < times.length; i++) {
    const millis = epochMillis(times[i]);
    const [open, high, low, close] = ohlc.map(k => columns[k][i]);
    const volume = columns.volume?.[i] ?? null;
    if (!Number.isFinite(millis) || ![open, high, low, close].every(positive) ||
      low > Math.min(open, close) || high < Math.max(open, close) ||
      (volume !== null && (!Number.isSafeInteger(volume) || volume < 0))) throw failure("HISTORY_INVALID");
    const date = exchangeDate(item.exchange, millis);
    if (!/^\d{4}-\d\d-\d\d$/.test(date)) throw failure("HISTORY_INVALID");
    const bar = { date, open, high, low, close, volume };
    const prev = byDate.get(date);
    if (prev && [...ohlc, "volume"].some(k => prev[k] !== bar[k])) throw failure("HISTORY_INVALID");
    byDate.set(date, bar);
  }
  return [...byDate.values()].sort((a,b) => a.date.localeCompare(b.date));
}

function createResearchSource({dataMode, now, chart, universe, demoQuote, demoBars, markets}) {
  function candidate(input) {
    const item = resolveStock(input?.mode, input?.symbol);
    for (const key of ["id", "type", "providerSymbol", "currency", "exchange"]) {
      if (input[key] !== undefined && input[key] !== item[key]) throw failure("INVALID_ARGUMENT");
    }
    return item;
  }
  function demoSeed(item) {
    const seed = universe.find(x => x.mode === item.mode && x.symbol === item.symbol);
    if (!seed) throw failure("INVALID_INSTRUMENT");
    return seed;
  }
  function base(item, source, receivedAt) {
    return { mode:item.mode, symbol:item.symbol, providerSymbol:item.providerSymbol,
      currency:item.currency, source, dataMode, receivedAt };
  }
  async function researchQuote(input) {
    const item = candidate(input);
    if (dataMode === "demo") {
      const seed = demoSeed(item);
      const q = demoQuote(item.mode, item.symbol, markets[item.mode]);
      return { ...base(item, "DEMO", q.capturedAt), name:seed.name, price:q.price, capturedAt:q.capturedAt };
    }
    const result = await chart(item.providerSymbol, "1m", "1d");
    const receivedAt = now();
    const meta = result.meta;
    verifyMeta(item, meta);
    const capturedAt = epochMillis(meta.regularMarketTime);
    if (!Number.isFinite(capturedAt) || capturedAt > receivedAt || !positive(meta.regularMarketPrice)) {
      throw failure("QUOTE_UNTRUSTED");
    }
    const name = [meta.shortName, meta.longName].find(n => typeof n === "string" && n.trim());
    return { ...base(item, "Yahoo", receivedAt), returnedProviderSymbol:meta.symbol,
      name:name?.trim().slice(0,200) || item.symbol,
      price:meta.regularMarketPrice, capturedAt };
  }
  async function researchHistory(input) {
    const item = candidate(input);
    if (dataMode === "demo") {
      demoSeed(item);
      const receivedAt = now();
      const localMidnight = Date.parse(exchangeDate(item.exchange, receivedAt) + "T00:00:00Z");
      return { ...base(item, "DEMO", receivedAt), interval:"1d", priceBasis:"demo-synthetic",
        bars:demoBars({...item,profile:markets[item.mode]}, localMidnight) };
    }
    const result = await chart(item.providerSymbol, "1d", "1y");
    const receivedAt = now();
    verifyMeta(item, result.meta);
    return { ...base(item, "Yahoo", receivedAt), returnedProviderSymbol:result.meta.symbol,
      interval:"1d", priceBasis:"provider-ohlc",
      bars:yahooBars(item, result) };
  }
  return { researchQuote, researchHistory };
}
module.exports = { resolveStock, createResearchSource, readYahooChart, yahooBars, verifyMeta };
