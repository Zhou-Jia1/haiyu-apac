"use strict";

const { createResearchSource, readYahooChart } = require("./market-data-source");
const { createMarketReadControl } = require("./market-read-control");

const MARKETS = Object.freeze({
  cn: {
    market: "CN",
    label: "沪深 A 股",
    currency: "CNY",
    timezone: "Asia/Shanghai",
    lot: 100,
    tick: 0.01,
    index: "上证指数",
    indexValue: 3286.42,
  },
  hk: {
    market: "HK",
    label: "香港市场",
    currency: "HKD",
    timezone: "Asia/Hong_Kong",
    lot: 100,
    tick: 0.01,
    index: "恒生指数",
    indexValue: 20682.37,
  },
  jp: {
    market: "JP",
    label: "日本市场",
    currency: "JPY",
    timezone: "Asia/Tokyo",
    lot: 100,
    tick: 1,
    index: "日经 225",
    indexValue: 38974.8,
  },
  kr: {
    market: "KR",
    label: "韩国市场",
    currency: "KRW",
    timezone: "Asia/Seoul",
    lot: 1,
    tick: 1,
    index: "KOSPI",
    indexValue: 2574.62,
  },
});
const UNIVERSE = [
  ["cn", "600000", "浦发银行", "银行", 10.82],
  ["cn", "600519", "贵州茅台", "消费", 1516.5],
  ["cn", "300750", "宁德时代", "新能源", 248.2],
  ["cn", "601899", "紫金矿业", "资源", 18.35],
  ["hk", "00700", "腾讯控股", "互联网", 416.4],
  ["hk", "09988", "阿里巴巴", "互联网", 103.6],
  ["hk", "03690", "美团", "消费", 154.2],
  ["hk", "01810", "小米集团", "科技", 35.45],
  ["jp", "7203.T", "丰田汽车", "汽车", 2780],
  ["jp", "6758.T", "索尼集团", "科技", 3460],
  ["jp", "9984.T", "软银集团", "科技", 9120],
  ["jp", "8306.T", "三菱日联", "银行", 1840],
  ["kr", "005930.KS", "三星电子", "半导体", 58300],
  ["kr", "000660.KS", "SK 海力士", "半导体", 198500],
  ["kr", "035420.KS", "NAVER", "互联网", 202000],
  ["kr", "005380.KS", "现代汽车", "汽车", 214000],
].map(([mode, symbol, name, sector, referencePrice]) => ({
  mode,
  symbol,
  name,
  sector,
  referencePrice,
}));

function hash(text) {
  let n = 2166136261;
  for (const char of text) {
    n ^= char.charCodeAt(0);
    n = Math.imul(n, 16777619);
  }
  return n >>> 0;
}
function normalize(mode, symbol) {
  const raw = String(symbol || "")
    .trim()
    .toUpperCase();
  let resolved =
    mode === "fusion"
      ? /\.HK$/.test(raw)
        ? "hk"
        : /\.T$/.test(raw)
          ? "jp"
          : /\.(KS|KQ)$/.test(raw)
            ? "kr"
            : "cn"
      : mode;
  if (!MARKETS[resolved] || !/^[A-Z0-9._:-]{1,32}$/.test(raw))
    throw Object.assign(new Error("市场或证券代码无效"), {
      code: "INVALID_ARGUMENT",
    });
  let clean = raw;
  if (resolved === "cn")
    clean = raw.replace(/^(SH|SZ)/, "").replace(/\.(SS|SH|SZ)$/, "");
  if (resolved === "hk") clean = raw.replace(/\.HK$/, "").padStart(5, "0");
  if (resolved === "jp") clean = raw.replace(/\.T$/, "") + ".T";
  if (resolved === "kr") clean = /\.(KS|KQ)$/.test(raw) ? raw : raw + ".KS";
  return { mode: resolved, symbol: clean, profile: MARKETS[resolved] };
}
function providerSymbol(mode, symbol) {
  if (mode === "cn") return symbol + (symbol.startsWith("6") ? ".SS" : ".SZ");
  if (mode === "hk") return String(Number(symbol)).padStart(4, "0") + ".HK";
  return symbol;
}

function createMarketService(options = {}) {
  const dataMode = options.dataMode === "live" ? "live" : "demo";
  const now = options.now || Date.now;
  const fetcher = options.fetch || global.fetch;
  const quoteCache = new Map();
  const indexCache = new Map();
  const historyCache = new Map();
  const reads = createMarketReadControl({
    now, transport: (symbol, interval, range) => readYahooChart(fetcher, symbol, interval, range, now),
  });
  async function yahoo(symbol, interval = "1d", range = "1y") {
    try {
      return await reads.read(symbol, interval, range, true);
    } catch (error) {
      // Existing callers have one transport failure category.
      throw Object.assign(new Error(error.message), { code: "PROVIDER_UNAVAILABLE" });
    }
  }
  function demoQuote(mode, symbol, profile) {
    const known = UNIVERSE.find((x) => x.mode === mode && x.symbol === symbol);
    const seed = hash(symbol);
    const base =
      known?.referencePrice ||
      (mode === "cn" ? 12 : mode === "hk" ? 110 : mode === "jp" ? 3200 : 70000);
    const changePct = ((seed % 601) - 220) / 100;
    const price =
      Math.round((base * (1 + changePct / 100)) / profile.tick) * profile.tick;
    return {
      mode,
      market: profile.market,
      symbol,
      providerSymbol: providerSymbol(mode, symbol),
      name: known?.name || symbol,
      sector: known?.sector || "其他",
      currency: profile.currency,
      price: Number(price.toFixed(3)),
      changePct,
      previousClose: base,
      volume: 3000000 + (seed % 20000000),
      capturedAt: now(),
      source: "DEMO",
      provider: "DEMO",
      quality: "DEMO",
      stale: false,
    };
  }
  async function quote(mode, symbol) {
    const resolved = normalize(mode, symbol);
    const key = resolved.mode + ":" + resolved.symbol;
    if (dataMode === "demo")
      return demoQuote(resolved.mode, resolved.symbol, resolved.profile);
    const cached = quoteCache.get(key);
    if (cached && now() - cached.fetchedAt < 1500) return cached.quote;
    const result = await yahoo(
      providerSymbol(resolved.mode, resolved.symbol),
      "1m",
      "1d",
    );
    const meta = result.meta || {};
    const capturedAt = Number(meta.regularMarketTime) * 1000;
    if (
      !meta.symbol ||
      !meta.currency ||
      !Number.isFinite(capturedAt) ||
      capturedAt <= 0
    )
      throw Object.assign(new Error("行情源缺少证券身份、币种或原始时间戳"), {
        code: "QUOTE_UNTRUSTED",
      });
    const value = {
      ...resolved.profile,
      mode: resolved.mode,
      symbol: resolved.symbol,
      providerSymbol: String(meta.symbol),
      name: meta.shortName || meta.longName || resolved.symbol,
      price: Number(meta.regularMarketPrice),
      changePct:
        meta.previousClose || meta.chartPreviousClose
          ? (meta.regularMarketPrice /
              (meta.previousClose || meta.chartPreviousClose) -
              1) *
            100
          : null,
      currency: meta.currency,
      capturedAt,
      source: "Yahoo",
      provider: "Yahoo",
      quality: now() - capturedAt > 60000 ? "STALE" : "FRESH",
      stale: !capturedAt || now() - capturedAt > 60000,
    };
    if (!Number.isFinite(value.price) || value.price <= 0)
      throw Object.assign(new Error("行情价格无效"), {
        code: "QUOTE_UNTRUSTED",
      });
    quoteCache.set(key, { fetchedAt: now(), quote: value });
    return value;
  }
  function demoBars(resolved, anchor) {
    const instrument = resolved.mode + ":" + resolved.symbol;
    const seed = hash(instrument);
    const base = UNIVERSE.find(x => x.mode === resolved.mode && x.symbol === resolved.symbol)?.referencePrice || 20;
    const dayMs = 86400000, last = Math.floor(anchor / dayMs);
    // The rolling window only selects dates. Even its very first open must
    // depend on the prior weekday's fixed close, not the start of the window.
    const closeOn = day => {
      const wave = Math.sin((day + seed % 211) / 27) * 0.07 + Math.sin((day + seed % 43) / 6) * 0.02;
      const noise = ((hash(instrument + ":price:" + day) % 2001) - 1000) / 100000;
      return Math.max(resolved.profile.tick, Number((base * (1 + wave + noise)).toFixed(6)));
    };
    const bars = [];
    for (let day = last - 440; day <= last; day++) {
      const date = new Date(day * dayMs), weekday = date.getUTCDay();
      if (weekday === 0 || weekday === 6) continue;
      const open = closeOn(day - (weekday === 1 ? 3 : 1)), close = closeOn(day);
      bars.push({
        date: date.toISOString().slice(0, 10),
        open,
        high: Math.max(open, close) * 1.008,
        low: Math.min(open, close) * 0.992,
        close,
        volume: 1000000 + hash(instrument + ":volume:" + day) % 9000000,
      });
    }
    return bars;
  }
  async function history(mode, symbol) {
    const resolved = normalize(mode, symbol);
    const key = resolved.mode + ":" + resolved.symbol;
    const cached = historyCache.get(key);
    if (cached && now() - cached.createdAt < 60000) return cached.value;
    let bars;
    if (dataMode === "demo") {
      bars = demoBars(resolved, now());
    } else {
      const result = await yahoo(
        providerSymbol(resolved.mode, resolved.symbol),
      );
      const values = result.indicators?.quote?.[0] || {};
      bars = (result.timestamp || [])
        .map((time, i) => ({
          date: new Date(time * 1000).toISOString().slice(0, 10),
          open: values.open?.[i],
          high: values.high?.[i],
          low: values.low?.[i],
          close: values.close?.[i],
          volume: values.volume?.[i],
        }))
        .filter((x) => x.close > 0 && x.open > 0 && x.high > 0 && x.low > 0);
    }
    const value = {
      mode: resolved.mode,
      symbol: resolved.symbol,
      source: dataMode === "demo" ? "DEMO" : "Yahoo",
      dataMode,
      bars,
      asOf: bars.at(-1)?.date,
    };
    historyCache.set(key, { createdAt: now(), value });
    return value;
  }
  async function fx(from, to) {
    if (from === to)
      return { from, to, rate: 1, capturedAt: now(), source: "identity" };
    if (dataMode === "demo") {
      const cny = { CNY: 1, HKD: 0.925, JPY: 0.048, KRW: 0.0052 };
      if (!cny[from] || !cny[to]) throw new Error("不支持的币种");
      return {
        from,
        to,
        rate: cny[from] / cny[to],
        capturedAt: now(),
        source: "DEMO",
      };
    }
    const result = await yahoo(`${from}${to}=X`, "1m", "1d");
    return {
      from,
      to,
      rate: result.meta?.regularMarketPrice,
      capturedAt: Number(result.meta?.regularMarketTime) * 1000,
      source: "Yahoo",
    };
  }
  async function overview(mode = "fusion") {
    const universe = UNIVERSE.filter(
      (x) => mode === "fusion" || x.mode === mode,
    );
    const results = await Promise.allSettled(
      universe.map((x) => quote(x.mode, x.symbol)),
    );
    const quotes = results.flatMap((x, i) =>
      x.status === "fulfilled"
        ? [x.value]
        : [
            {
              ...universe[i],
              price: null,
              quality: "UNAVAILABLE",
              error: String(x.reason?.message || "行情不可用"),
            },
          ],
    );
    const indexes = await Promise.all(
      Object.entries(MARKETS).map(async ([key, profile]) => {
        if (dataMode === "live") {
          const symbol = {
            cn: "000001.SS",
            hk: "^HSI",
            jp: "^N225",
            kr: "^KS11",
          }[key];
          const cached = indexCache.get(key);
          if (cached && now() - cached.fetchedAt < 60000) return cached.value;
          try {
            const result = await yahoo(symbol, "1m", "1d");
            const meta = result.meta || {};
            const capturedAt = Number(meta.regularMarketTime) * 1000;
            if (
              String(meta.symbol) !== symbol ||
              !Number.isFinite(capturedAt) ||
              !capturedAt ||
              !Number.isFinite(meta.regularMarketPrice) ||
              meta.regularMarketPrice <= 0
            )
              throw new Error("指数来源身份或时间戳不完整");
            const previous = meta.previousClose || meta.chartPreviousClose;
            const value = {
              mode: key,
              ...profile,
              providerSymbol: symbol,
              value: meta.regularMarketPrice,
              changePct: previous
                ? (meta.regularMarketPrice / previous - 1) * 100
                : null,
              capturedAt,
              source: "Yahoo",
              quality: now() - capturedAt > 60000 ? "STALE" : "FRESH",
            };
            indexCache.set(key, { fetchedAt: now(), value });
            return value;
          } catch (error) {
            return {
              mode: key,
              ...profile,
              value: null,
              changePct: null,
              capturedAt: null,
              source: "Yahoo",
              quality: "UNAVAILABLE",
              error: error.message,
            };
          }
        }
        return {
          mode: key,
          ...profile,
          value: dataMode === "demo" ? profile.indexValue : null,
          changePct:
            dataMode === "demo" ? ((hash(key) % 250) - 70) / 100 : null,
          quality: dataMode === "demo" ? "DEMO" : "UNAVAILABLE",
          source: "DEMO",
          capturedAt: now(),
        };
      }),
    );
    return {
      mode,
      dataMode,
      source:
        dataMode === "demo" ? "DEMO · 确定性演示数据" : "Yahoo · 公开行情",
      generatedAt: now(),
      quotes,
      indexes,
      coverage: Math.round(
        (quotes.filter((x) => x.price !== null).length /
          Math.max(1, quotes.length)) *
          100,
      ),
      markets: MARKETS,
    };
  }
  function instrument(mode, symbol, quoteValue) {
    const resolved = normalize(mode, symbol);
    return {
      market: resolved.profile.market,
      tradeCurrency: resolved.profile.currency,
      lotSize: resolved.profile.lot,
      tickSize: resolved.profile.tick,
      ruleSource: "research-default-v1",
    };
  }
  return {
    dataMode,
    quote,
    history,
    fx,
    overview,
    instrument,
    ...createResearchSource({
      dataMode, now, chart:reads.read, universe: UNIVERSE, demoQuote, demoBars, markets: MARKETS,
    }),
    readStatus: reads.status,
    // Separate instrument class: never permit an ETF in the equity resolver.
    ...(dataMode === "live" ? {profitChart: symbol => reads.read(symbol, "1d", "1y")} : {}),
    close: reads.close,
    markets: MARKETS,
    universe: UNIVERSE,
  };
}
module.exports = { createMarketService, MARKETS, UNIVERSE, normalize };
