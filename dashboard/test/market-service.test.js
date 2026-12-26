"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createMarketService, normalize } = require("../lib/market-service");

function response(url, clock) {
  const symbol = decodeURIComponent(new URL(url).pathname.split("/").at(-1));
  const meta = { symbol, instrumentType:"EQUITY", currency:"CNY", exchangeName:"SHH",
    regularMarketTime:clock / 1000, regularMarketPrice:10 };
  return {ok:true, json:async () => ({chart:{result:[{meta}]}})};
}

test("200 requests share one physical read, including research, without sharing parsed quotes", async () => {
  const clock = 1900000000000;
  let calls = 0;
  const market = createMarketService({dataMode:"live", now:()=>clock, fetch:async url => {
    calls++;
    return response(url, clock);
  }});
  const quotes = await Promise.all(Array.from({length:200}, (_, i) =>
    i % 2 ? market.quote("cn","SH600000") : market.researchQuote({mode:"cn", symbol:"600000"})));
  assert.equal(calls, 1);
  assert.equal(quotes[0].returnedProviderSymbol, "600000.SS");
  assert.equal(quotes[1].quality, "FRESH");
  assert.equal(market.readStatus().coalesced, 199);
  await Promise.all([market.history("cn","600000"), market.researchQuote({mode:"cn",symbol:"600000"})]);
  assert.equal(calls, 3, "interval and range must remain part of the transport key");
});

test("distinct chart reads bound upstream concurrency and don't enqueue permission-sensitive tasks", async () => {
  const clock = 1900000000000;
  let active = 0, peak = 0, calls = 0;
  const market = createMarketService({dataMode:"live", now:()=>clock, fetch:async url => {
    peak = Math.max(peak, ++active);
    calls++;
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return response(url, clock);
  }});
  const batch = Promise.all(Array.from({length:16}, (_, i) => market.quote("cn",String(600000+i))));
  await assert.rejects(market.researchQuote({mode:"cn",symbol:"600030"}), {code:"CENTER_BUSY"});
  assert.equal((await batch).length, 16);
  assert.equal(calls, 16);
  assert.equal(peak, 2);
  assert.equal(market.readStatus().queued, 0);
});

test("429 drains queued requests and enforces Retry-After across callers, with no automatic replay", async () => {
  let clock = 1900000000000, calls = 0;
  const late = Promise.withResolvers();
  const market = createMarketService({dataMode:"live", now:()=>clock, fetch:async url => {
    calls++;
    if (calls === 1) return {ok:false,status:429,headers:new Headers({"Retry-After":"4"})};
    if (calls === 2) await late.promise;
    return response(url, clock);
  }});
  const throttled = market.researchQuote({mode:"cn",symbol:"600000"});
  const success = market.quote("cn","600001");
  const waiting = assert.rejects(market.quote("cn","600002"), {code:"PROVIDER_UNAVAILABLE"});
  await assert.rejects(throttled, {code:"RATE_LIMITED"});
  late.resolve();
  await Promise.all([waiting,success]);
  clock += 3999;
  await assert.rejects(market.researchHistory({mode:"cn",symbol:"600000"}), {code:"RATE_LIMITED"});
  assert.equal(calls, 2);
  clock++;
  await market.quote("cn","600002");
  assert.equal(calls, 3);
});

test("shutdown rejects new and queued reads but waits for already admitted transports", async () => {
  const gate = Promise.withResolvers();
  const market = createMarketService({dataMode:"live",fetch:async url => {
    await gate.promise;
    return response(url, Date.now());
  }});
  const work = Promise.allSettled(Array.from({length:40}, (_,i) => market.quote("cn", String(600000+i))));
  assert.equal(market.readStatus().queued, 32);
  let drained = false;
  const closing = market.close().then(() => {drained = true;});
  await assert.rejects(market.researchQuote({mode:"cn",symbol:"600001"}), {code:"CENTER_CLOSING"});
  assert.equal(drained, false);
  gate.resolve();
  await closing;
  assert.equal((await work).filter(x => x.status === "fulfilled").length, 2);
  assert.equal(market.readStatus().active, 0);
});
test("busy shared transport leaves no daily failure receipt in the autonomous store", async t => {
  const {createAutopilotMarket} = require("../lib/autopilot-market");
  const db = new (require("better-sqlite3"))(":memory:");
  const gate = Promise.withResolvers(), now = () => 1900000000000;
  const market = createMarketService({dataMode:"live", now, fetch:async url => {
    await gate.promise;
    const result = await response(url,now()).json();
    result.chart.result[0].meta.dataGranularity = "1d";
    Object.assign(result.chart.result[0],{timestamp:[now()/1000-86400],
      indicators:{quote:[{open:[10],high:[10],low:[10],close:[10],volume:[100]}]}});
    return {ok:true, json: async () => result};
  }});
  const feed = createAutopilotMarket({db,dataMode:"live",market,now});
  t.after(async () => { gate.resolve(); await feed.close(); db.close(); });
  const load = Promise.all([market.quote("cn","600010"),market.quote("cn","600020")]);
  await assert.rejects(feed.read("cn","600000",()=>true), {code:"CENTER_BUSY"});
  gate.resolve();
  await load;
  assert.equal(db.prepare("SELECT COUNT(*) n FROM md_receipts").get().n,0);
  assert.equal((await feed.read("cn","600000",()=>true)).history.bars.length,1);
  assert.equal(market.readStatus().started,3);
});

test("background scan deduplicates plans before scheduling and stops taking work while closing", async () => {
  const { readPlanQuotes } = require("../lib/market-read-control");
  const plans = Array.from({length:200}, (_,i) => ({mode:"cn",symbol:String(600000+i%4)}));
  const seen = [];
  const quote = async (mode, symbol) => {
    seen.push(symbol);
    if (symbol === "600000") throw Error("fixture");
    return {mode, symbol};
  };
  assert.equal((await readPlanQuotes(plans, quote, () => false)).length, 3);
  assert.deepEqual(seen, ["600000","600001","600002","600003"]);
  seen.length = 0;
  await readPlanQuotes(plans, quote, () => seen.length >= 2);
  assert.equal(seen.length, 2);
});

test("live market indexes retain provider times and never reuse demonstration values", async () => {
  const clock = 1900000000000;
  const seen = [];
  const market = createMarketService({
    dataMode: "live",
    now: () => clock,
    fetch: async (url) => {
      const raw = new URL(url).pathname.split("/").at(-1);
      const symbol = decodeURIComponent(raw);
      seen.push(symbol);
      return {
        ok: true,
        json: async () => ({
          chart: {
            result: [
              {
                meta: {
                  symbol,
                  currency: "CNY",
                  regularMarketPrice: 1234.5,
                  chartPreviousClose: 1200,
                  regularMarketTime: (clock - 7200000) / 1000,
                },
              },
            ],
          },
        }),
      };
    },
  });
  const snapshot = await market.overview("cn");
  assert.equal(snapshot.indexes.length, 4);
  assert.equal(snapshot.indexes[0].value, 1234.5);
  assert.equal(snapshot.indexes[0].source, "Yahoo");
  assert.equal(snapshot.indexes[0].quality, "STALE");
  assert.equal(snapshot.indexes[0].capturedAt, clock - 7200000);
  assert.ok(seen.includes("^HSI"));
  assert.notEqual(snapshot.indexes[0].value, 3286.42);
});
test("demo research is explicit and deterministic without any network fallback", async () => {
  const market = createMarketService({
    dataMode: "demo",
    now: () => 1900000000000,
    fetch: () => {
      throw new Error("must not fetch");
    },
  });
  const quote = await market.quote("hk", "700.HK");
  assert.equal(quote.symbol, "00700");
  assert.equal(quote.providerSymbol, "0700.HK");
  assert.equal(quote.source, "DEMO");
  assert.equal(quote.currency, "HKD");
  const first = await market.history("cn", "600000");
  const second = await market.history("cn", "600000");
  assert.deepEqual(first, second);
  assert.ok(first.bars.length > 200);
  assert.equal(normalize("jp", "7203").symbol, "7203.T");
  assert.throws(() => normalize("cn", "../secret"));
});
test("rolling demo windows preserve every overlapping OHLCV record across days and restarts", async () => {
  for (const [mode, symbol] of [["hk", "00700"], ["jp", "7203.T"]]) {
    let prior;
    for (const day of ["2026-11-18", "2026-11-19", "2026-11-20", "2026-11-23"]) {
      const market = createMarketService({
        dataMode: "demo", now: () => Date.parse(day + "T10:30:00Z"),
        fetch: () => assert.fail("demo must not fetch"),
      });
      const {bars} = await market.researchHistory({mode, symbol});
      assert.equal(bars.at(-1).date, day);
      assert.deepEqual((await market.history(mode, symbol)).bars, bars);
      if (prior) {
        const overlap = bars.filter(b => b.date <= prior.at(-1).date);
        assert.ok(overlap.length > 300);
        assert.deepEqual(overlap, prior.filter(b => b.date >= overlap[0].date));
        assert.equal(bars.at(-1).open, prior.at(-1).close);
      }
      prior = bars;
    }
  }
});
test("a demo mandate uses genuine successive history batches for its first eligible benchmark open", async t => {
  const Database = require("better-sqlite3");
  const {createMandateDesk} = require("../lib/mandate-desk");
  const {createMarketDataStore} = require("../lib/market-data-store");
  const {createMarketDataCenter} = require("../lib/market-data-center");
  const marketDb = new Database(":memory:"), deskDb = new Database(":memory:");
  let day = "2026-11-18";
  const now = () => Date.parse(day + "T10:30:00Z"), dataMode = "demo";
  const market = createMarketService({dataMode, now, fetch: () => assert.fail("demo must not fetch")});
  const store = createMarketDataStore({db: marketDb, dataMode, now});
  const center = createMarketDataCenter({store, market, now, dataMode, atomic: fn => marketDb.transaction(fn).immediate()});
  const desk = createMandateDesk({db: deskDb, dataMode, now, autoTick: false,
    sync: (mode, symbol, key) => center.mutate("sync", {mode, symbol, kind:"history"}, key),
    model: {status: () => ({configured:false}), propose: () => assert.fail("no model authorization")},
  });
  t.after(async () => { await desk.close(); await center.drain(); deskDb.close(); marketDb.close(); });
  const cfg = {mode:"hk", symbols:["00700"], capital:1000, targetPct:10, lossPct:10, endDate:"2026-12-01",
    singlePct:100, grossPct:100, turnoverPct:100, feeBps:0, slippageBps:0};
  const {id} = desk.create(cfg, "demo-create");
  desk.change(id, "start", {allowPaid:false, dailyLimit:0, totalLimit:0, scheduled:false, provider:null}, "demo-start");
  for (const [runDay, expected] of [["2026-11-18","2026-11-17"], ["2026-11-19","2026-11-18"], ["2026-11-20","2026-11-19"]]) {
    day = runDay;
    const task = await desk.run(id, "demo-run-" + day);
    const round = desk.round(id, day);
    assert.deepEqual(round.snapshot.errors, {});
    assert.equal(round.asOf, expected);
    assert.equal(task.used.total, 0);
    const fills = task.book.benchmark.fills;
    assert.deepEqual(fills.map(f => f.date), runDay === "2026-11-20" ? ["2026-11-19"] : []);
  }
});
test("live research preserves provider timestamps/identity and never silently substitutes demo quotes", async () => {
  const at = 1900000000000;
  const market = createMarketService({
    dataMode: "live",
    now: () => at,
    fetch: async () => ({
      ok: true,
      json: async () => ({
        chart: {
          result: [
            {
              meta: {
                symbol: "700.HK",
                currency: "HKD",
                regularMarketPrice: 400,
                previousClose: 390,
                regularMarketTime: (at - 120000) / 1000,
              },
            },
          ],
        },
      }),
    }),
  });
  const quote = await market.quote("hk", "00700");
  assert.equal(quote.providerSymbol, "700.HK");
  assert.equal(quote.capturedAt, at - 120000);
  assert.equal(quote.stale, true);
  assert.equal(quote.source, "Yahoo");
  assert.equal(quote.quality, "STALE");
  const unidentified = createMarketService({
    dataMode: "live",
    fetch: async () => ({
      ok: true,
      json: async () => ({
        chart: {
          result: [{ meta: { currency: "CNY", regularMarketPrice: 10 } }],
        },
      }),
    }),
  });
  await assert.rejects(
    () => unidentified.quote("cn", "600000"),
    (error) => error.code === "QUOTE_UNTRUSTED",
  );
  const broken = createMarketService({
    dataMode: "live",
    fetch: async () => ({ ok: false, status: 503 }),
  });
  await assert.rejects(
    () => broken.quote("cn", "600000"),
    (e) => e.code === "PROVIDER_UNAVAILABLE",
  );
});
