"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createMarketService } = require("../lib/market-service");
const { resolveStock } = require("../lib/market-data-source");

const now = Date.parse("2026-11-18T12:00:00Z");
const first = Date.parse("2026-11-15T16:30:00Z") / 1000;
const next = first + 86400;
function raw() {
  return {
    meta: { symbol: "0700.HK", currency: "HKD", exchangeName: "HKG",
      instrumentType: "EQUITY", shortName: "Tencent", regularMarketPrice: 410,
      regularMarketTime: now / 1000 - 65, dataGranularity: "1d" },
    timestamp: [next, first, first + 1000],
    indicators: { quote: [{open: [8, 10, 10], high: [10, 12, 12],
      low: [7, 9, 9], close: [9, 11, 11], volume: [0, null, null]}] }
  };
}
function service(result = raw()) {
  const calls = [];
  const market = createMarketService({ dataMode: "live", now: () => now, fetch: async url => {
    calls.push(new URL(url));
    return { ok: true, json: async () => ({ chart: { result: [result] } }) };
  }});
  return {market, calls};
}
const hk = () => resolveStock("hk", "00700");

test("stable identities use the market, exchange, stock type and canonical code", () => {
  for (const [mode, code, symbol, provider, exchange, currency] of [
    ["cn", "sh600000", "600000", "600000.SS", "SSE", "CNY"],
    ["cn", "000001.SZ", "000001", "000001.SZ", "SZSE", "CNY"],
    ["hk", "700.hk", "00700", "0700.HK", "HKEX", "HKD"],
    ["jp", "285a", "285A.T", "285A.T", "TSE", "JPY"],
    ["kr", "005930", "005930.KS", "005930.KS", "KOSPI", "KRW"],
    ["kr", "247540.KQ", "247540.KQ", "247540.KQ", "KOSDAQ", "KRW"],
  ]) {
    const item = resolveStock(mode, code);
    assert.deepEqual([item.mode, item.symbol, item.providerSymbol, item.exchange, item.currency, item.type],
      [mode, symbol, provider, exchange, currency, "stock"]);
    assert.equal(item.id, resolveStock(mode, provider).id);
  }
  assert.equal(hk().id, resolveStock("hk", "0700.HK").id);
  assert.notEqual(resolveStock("cn", "000001").id, resolveStock("kr", "000001").id);
  assert.notEqual(resolveStock("kr", "247540.KS").id, resolveStock("kr", "247540.KQ").id);
});
test("browse mode, indices, non-stock CN ranges, invalid formats and conflicting suffixes are not rewritten", () => {
  for (const [mode, symbol] of [["fusion", "00700"], ["__proto__", "600000"],
    ["cn", "000001.SS"], ["cn", "sh000001"], ["cn", "600000.SZ"], ["cn", "399001"],
    ["cn","510300"], ["cn","sz600000.SS"], ["hk","00000"], ["hk","700.JP"], ["hk","123456"],
    ["jp", "A123.T"], ["jp","12B4.T"], ["jp","123Z.T"], ["kr","005930.KQ.T"],
    ["kr","5.KS"], ["kr","^KS11"], ["hk", { x: 700 }]]) {
    assert.throws(() => resolveStock(mode, symbol), {code: "INVALID_ARGUMENT"}, String(symbol));
  }
});
test("strict quote preserves source time and a single direct request, independent of legacy cache", async () => {
  const result = raw();
  const {market, calls} = service(result);
  await market.quote("hk", "700");
  result.meta.regularMarketPrice = 412;
  const q = await market.researchQuote(hk());
  assert.deepEqual([q.source, q.price, q.capturedAt, q.receivedAt, q.name, q.currency, q.providerSymbol],
    ["Yahoo", 412, now - 65000, now, "Tencent", "HKD", "0700.HK"]);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].searchParams.get("interval"), "1m");
  for (const key of ["token", "quoteId", "referencePrice"]) assert.equal(Object.hasOwn(q, key), false);
});
test("mismatched/missing stock identity rejected both for quotes and bars", async () => {
  for (const change of [{symbol:"0701.HK"}, {symbol:"0700"}, {instrumentType:"ETF"},
    {instrumentType:undefined}, {exchangeName:"KOE"}, {currency:"USD"}, {currency:undefined}]) {
    const result = raw(); Object.assign(result.meta, change);
    const {market} = service(result);
    for (const fn of ["researchQuote", "researchHistory"]) {
      await assert.rejects(() => market[fn](hk()), { code: "IDENTITY_MISMATCH" });
    }
  }
});
test("verified source identity is available separately from the canonical request across supported venues", async () => {
  for (const [mode, code, returned, currency, exchangeName] of [
    ["cn", "600000", "600000.SS", "CNY", "SHH"],
    ["cn", "000001", "000001.SZ", "CNY", "SHZ"],
    ["hk", "00700", "700.HK", "HKD", "HKG"],
    ["jp", "285A", "285A.T", "JPY", "JPX"],
    ["kr", "005930", "005930.KS", "KRW", "KSC"],
    ["kr", "247540.KQ", "247540.KQ", "KRW", "KOE"],
  ]) {
    const result = raw(), item = resolveStock(mode, code);
    Object.assign(result.meta, { symbol:returned, currency, exchangeName });
    const {market,calls} = service(result);
    for (const fn of ["researchQuote","researchHistory"]) {
      const data = await market[fn](item);
      assert.equal(data.returnedProviderSymbol, returned);
      assert.equal(data.providerSymbol, item.providerSymbol);
      assert.equal(data.currency, currency); assert.equal(data.source, "Yahoo");
    }
    assert.equal(calls.length, 2);
    assert.ok(calls.every(u => u.pathname.endsWith("/" + item.providerSymbol)));
  }
});
test("zero, missing, non-numeric or future original quote fields fail closed", async () => {
  for (const fields of [{regularMarketPrice:0}, {regularMarketPrice:"410"},
    {regularMarketTime:null}, {regularMarketTime:"42"}, {regularMarketTime:now/1000+1}]) {
    const result = raw(); Object.assign(result.meta, fields);
    await assert.rejects(() => service(result).market.researchQuote(hk()), { code:"QUOTE_UNTRUSTED" });
  }
});
test("daily bars use exchange-local dates, preserve zero vs unknown, deduplicate and sort", async () => {
  const {market,calls} = service();
  const h = await market.researchHistory(hk());
  assert.deepEqual([h.source,h.receivedAt,h.interval,h.priceBasis], ["Yahoo",now,"1d","provider-ohlc"]);
  assert.deepEqual(h.bars.map(b => [b.date, b.volume, b.open, b.high, b.low, b.close]), [
    ["2026-11-16", null, 10, 12, 9, 11], ["2026-11-17", 0, 8, 10, 7, 9]
  ]);
  assert.equal(calls.length,1);
  assert.equal(calls[0].searchParams.get("interval"),"1d");
  const result = raw(); delete result.indicators.quote[0].volume;
  assert.ok((await service(result).market.researchHistory(hk())).bars.every(x => x.volume === null));
});
test("invalid single row invalidates the whole raw batch even if legacy history filtered it", async () => {
  for (const corrupt of [
    r => r.indicators.quote[0].close[1] = 0,
    r => r.indicators.quote[0].high[1] = 9,
    r => r.indicators.quote[0].volume[0] = -1,
    r => r.indicators.quote[0].open[1] = "10",
    r => r.indicators.quote[0].low.pop(),
    r => r.indicators.quote[0].volume[2] = 42,
    r => r.timestamp = [], r => r.timestamp[1] = -1,
    r => r.meta.dataGranularity = "1wk",
  ]) {
    const r = raw(); corrupt(r);
    const {market, calls} = service(r);
    await market.history("hk","700");
    await assert.rejects(() => market.researchHistory(hk()), {code:"HISTORY_INVALID"});
    assert.equal(calls.length,2);
  }
});
test("transport and upstream errors are classified without revealing response body or fetch errors", async () => {
  const secret = "do-not-expose-test-string";
  for (const [fetch, code] of [
    [async () => ({ok:false,status:429}), "RATE_LIMITED"],
    [async () => ({ok:false,status:404}), "INVALID_INSTRUMENT"],
    [async () => ({ok:false,status:503}), "PROVIDER_UNAVAILABLE"],
    [async () => {throw new DOMException(secret,"TimeoutError");}, "PROVIDER_TIMEOUT"],
    [async () => {throw Error(secret);}, "PROVIDER_UNAVAILABLE"],
    [async () => ({ok:true,json:async () => {throw SyntaxError(secret);}}), "PROVIDER_UNAVAILABLE"],
    [async () => ({ok:true,json:async () => ({chart:{result:null,error:{code:"Not Found",description:secret}}})}), "INVALID_INSTRUMENT"],
  ]) {
    const market = createMarketService({dataMode:"live",fetch});
    await assert.rejects(() => market.researchQuote(hk()), e => e.code === code && !String(e).includes(secret));
  }
});
test("demo restricts pretend data to labeled samples, has exchange-local dates and never requests the network", async () => {
  const localMonday = Date.parse("2026-11-15T16:30:00Z");
  let fetched = 0;
  const m = createMarketService({dataMode:"demo", now:() => localMonday, fetch:() => {fetched++;}});
  const q = await m.researchQuote(hk());
  const h = await m.researchHistory(hk());
  assert.equal(q.source,"DEMO"); assert.equal(q.capturedAt,localMonday);
  assert.deepEqual([h.source,h.priceBasis,h.bars.at(-1).date],["DEMO","demo-synthetic","2026-11-16"]);
  for (const fn of ["researchHistory", "researchQuote"]) {
    await assert.rejects(() => m[fn](resolveStock("hk","12345")), {code:"INVALID_INSTRUMENT"});
  }
  assert.equal(fetched,0);
});
test("legacy consumers keep a single transport error code while strict callers distinguish errors", async () => {
  const market = createMarketService({ dataMode:"live", fetch:async () => ({ok:false,status:429}) });
  await assert.rejects(() => market.quote("hk","700"), {code:"PROVIDER_UNAVAILABLE"});
  await assert.rejects(() => market.history("hk","700"), {code:"PROVIDER_UNAVAILABLE"});
  await assert.rejects(() => market.researchQuote(hk()), {code:"RATE_LIMITED"});
});
