"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const publicDir = path.resolve(__dirname, "../public");
const turn = () => new Promise((resolve) => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const stocks = {
  cn: { id: "cn-1", mode: "cn", symbol: "600000", providerSymbol: "600000.SS", exchange: "SSE", type: "stock", name: "浦发银行", currency: "CNY", origin: "seed" },
  hk: { id: "hk-1", mode: "hk", symbol: "00700", providerSymbol: "0700.HK", exchange: "HKEX", type: "stock", name: "腾讯控股", currency: "HKD", origin: "seed" },
};
const detail = (instrument) => ({ instrument, quote: null, history: null, attempts: { quote: null, history: null }, dataMode: "live" });
const page = (items) => ({ items, total: items.length, offset: 0, limit: 50, dataMode: "live" });
function app({ hash = "#market-data", respond = () => undefined } = {}) {
  const requests = [], nodes = new Map(), listeners = {}, winEvents = {};
  function node(key) {
    if (!nodes.has(key)) nodes.set(key, { innerHTML: "", hidden: false, textContent: "", dataset: {}, classList: { toggle() {}, remove() {} },
      querySelector: node, addEventListener() {}, append() {}, remove() {}, contains() { return true; } });
    return nodes.get(key);
  }
  const loc = { hash };
  const box = {
    document: { querySelector: node, querySelectorAll: () => [], createElement: node, addEventListener: (name, cb) => { listeners[name] = cb; } },
    window: { addEventListener: (name, cb) => { winEvents[name] = cb; } }, location: loc,
    history: { replaceState(_state, _title, hash) { loc.hash = hash; } },
    crypto: require("node:crypto").webcrypto, URLSearchParams, AbortSignal, Intl, console,
    setInterval() {}, setTimeout() {}, EventSource: class {
      constructor(url) { requests.push({ u: new URL(url, "http://localhost"), method: "GET" }); } close() {}
    }, FormData: class { constructor(f) { this.fields = f.fields; } get(k) { return this.fields[k]; } },
    fetch: async (url, options = {}) => {
      const u = new URL(url, "http://localhost");
      requests.push({ u, ...options });
      let data = await respond(u, options);
      if (data === undefined) {
        switch (u.pathname) {
          case "/api/market-data/status": data = { enabled: true, dataMode: "live" }; break;
          case "/api/market-data/catalog": data = page([stocks[u.searchParams.get("mode")] || stocks.hk]); break;
          case "/api/market-data/detail": data = detail(stocks[u.searchParams.get("mode")]); break;
          case "/api/decision/session": data = { csrfToken: "local-token" }; break;
          case "/api/workspace": return new Promise(() => {});
          case "/api/workbench/watchlist": data = { items: [] }; break;
          default: throw Error("unexpected test request: " + url);
        }
      }
      const ok = !(data instanceof Error);
      return { ok, status: ok ? 200 : 503, json: async () => ok ? { ok, data } : { ok, error: { message: data.message, code: data.code } } };
    },
  };
  for (const file of ["js/market-data-center.js", "js/workbench.js"])
    vm.runInNewContext(fs.readFileSync(path.join(publicDir, file), "utf8"), box, { filename: file });
  const click = (selector, dataset) => listeners.click({ target: { closest: (s) => s === selector ? { dataset } : null } });
  const navigate = async (hash) => { loc.hash = hash; await winEvents.hashchange(); await turn(); };
  const form = (id, fields) => listeners.submit({ preventDefault() {}, target: { id, fields, dataset: {}, querySelector: () => null } });
  return { node, requests, navigate, form, mode: (mode) => click("#modeSwitch [data-mode]", { mode }),
    action: (mdAction, more = {}) => click("[data-md-action]", { mdAction, ...more }),
    refresh: () => click("[data-action]", { action: "refresh" }) };
}
test("deep link, refresh and market switches read local APIs only; feature off does not list", async () => {
  const h = app();
  await turn();
  assert.match(h.node("#mdCatalog").innerHTML, /浦发银行.*内置样本/s);
  assert.match(h.node("#mdDetail").innerHTML, /无可用数据/);
  await h.refresh();
  await h.mode("hk");
  assert.match(h.node("#mdDetail").innerHTML, /00700/);
  assert.ok(h.requests.length >= 6);
  assert.ok(h.requests.every((r) => r.method === "GET" && r.u.pathname.startsWith("/api/market-data/")));
  const off = app({ respond: (u) => u.pathname.endsWith("/status") ? { enabled: false, dataMode: "live" } : undefined });
  await turn();
  assert.deepEqual(off.requests.map((r) => r.u.pathname), ["/api/market-data/status"]);
  assert.match(off.node("#marketDataContent").innerHTML, /已关闭/);
  const html = fs.readFileSync(path.join(publicDir, "workbench.html"), "utf8");
  assert.equal([...html.matchAll(/data-tab="/g)].length, 12);
  assert.match(html, /href="#market-data"/);
});
test("center entry is usable while the online workspace is pending; late workspace errors do not replace local state", async () => {
  const wait = deferred();
  const h = app({ hash: "#market", respond: (u) => u.pathname === "/api/workspace" ? wait.promise : undefined });
  await turn();
  assert.equal(h.node("#marketViews").hidden, false);
  await h.navigate("#market-data");
  assert.match(h.node("#mdDetail").innerHTML, /600000/);
  wait.resolve(new Error("old upstream error")); await turn();
  assert.equal(h.node("#pageError").hidden, true);
  assert.match(h.node("#mdDetail").innerHTML, /600000/);
});
test("late replies cannot replace another instrument, market, search page or active route", async () => {
  const oldDetail = deferred(), oldList = deferred();
  const other = { ...stocks.cn, id: "cn-2", symbol: "600519", name: "第二标的" };
  const h = app({ respond: (u) => {
    if (u.pathname.endsWith("/catalog") && u.searchParams.get("q") === "慢查询") return oldList.promise;
    if (u.pathname.endsWith("/catalog") && u.searchParams.get("mode") === "cn") return page([stocks.cn, other]);
    if (u.pathname.endsWith("/detail") && u.searchParams.get("symbol") === stocks.cn.symbol) return oldDetail.promise;
    if (u.pathname.endsWith("/detail") && u.searchParams.get("symbol") === other.symbol) return detail(other);
  } });
  await turn();
  await h.action("select", { mode: "cn", symbol: other.symbol });
  oldDetail.resolve(detail(stocks.cn)); await turn();
  assert.match(h.node("#mdDetail").innerHTML, /第二标的/);
  const search = h.form("mdSearch", { q: "慢查询" }); await turn();
  await h.mode("hk");
  const current = h.node("#mdCatalog").innerHTML;
  oldList.resolve(page([other])); await search;
  assert.equal(h.node("#mdCatalog").innerHTML, current);
  assert.match(h.node("#mdDetail").innerHTML, /腾讯控股/);
  const listing = deferred();
  const leaving = app({ respond: (u) => u.pathname.endsWith("/catalog") ? listing.promise : undefined });
  await turn();
  const nav = leaving.navigate("#market"); await turn();
  listing.resolve(page([other])); await turn();
  assert.ok(!leaving.requests.some((r) => r.u.pathname.endsWith("/detail")));
  assert.equal(leaving.node("#marketDataContent").hidden, true);
  void nav; // Online overview is intentionally still waiting for a provider.
});
test("fusion selection writes with the actual market, CSRF and idempotency; failed sync rereads the last success", async () => {
  const record = detail(stocks.hk);
  record.history = { id: "hist-hk", source: "source-x", interval: "1d", priceBasis: "unknown", startDate: "2026-10-01", endDate: "2026-10-01", count: 1, missingVolumeCount: 1, receivedAt: 1770000000000, bars: [{ date: "2026-10-01", open: 2, low: 1, high: 4, close: 3, volume: null }] };
  let failed = false;
  const h = app({ respond: (u) => {
    if (u.pathname.endsWith("/sync")) { failed = true; return new Error("限流"); }
    if (u.pathname.endsWith("/detail") && u.searchParams.get("mode") === "hk") return { ...record, attempts: { history: failed ? { ok: false, code: "RATE_LIMITED", message: "<限流>", at: 1770000001000 } : null } };
  } });
  await turn(); await h.mode("fusion");
  await h.action("sync", { kind: "history", mode: "hk", symbol: "00700" });
  const writes = h.requests.filter((r) => r.method === "POST");
  assert.equal(writes.length, 1);
  assert.deepEqual(JSON.parse(writes[0].body), { mode: "hk", symbol: "00700", kind: "history" });
  assert.equal(writes[0].headers["X-CSRF-Token"], "local-token");
  assert.ok(writes[0].headers["Idempotency-Key"]);
  assert.equal(h.requests.at(-1).u.pathname, "/api/market-data/detail");
  assert.match(h.node("#mdDetail").innerHTML, /2026-10-01/);
  assert.match(h.node("#mdDetail").innerHTML, /未知/);
  assert.match(h.node("#mdDetail").innerHTML, /&lt;限流&gt;/);
});
test("verification is manual, requires a specific market and does not subscribe or trade", async () => {
  const added = { ...stocks.hk, symbol: "01234", name: "新标的", origin: "verified" };
  let verified = false;
  const h = app({ respond: (u) => {
    if (u.pathname.endsWith("/catalog")) return page(verified ? [added] : []);
    if (u.pathname.endsWith("/verify")) { verified = true; return detail(added); }
    if (u.pathname.endsWith("/detail") && verified) return detail(added);
  } });
  await turn(); await h.mode("fusion");
  assert.doesNotMatch(h.node("#mdCatalog").innerHTML, /id="mdVerify"/);
  await h.mode("hk"); await h.form("mdSearch", { q: "01234" });
  assert.match(h.node("#mdCatalog").innerHTML, /id="mdVerify"/);
  assert.ok(!h.requests.some((r) => r.method === "POST"));
  await h.form("mdVerify", { symbol: "01234" });
  assert.equal(h.requests.filter((r) => r.method === "POST").length, 1);
  const write = h.requests.find((r) => r.method === "POST");
  assert.equal(write.u.pathname, "/api/market-data/verify");
  assert.deepEqual(JSON.parse(write.body), { mode: "hk", symbol: "01234" });
  assert.match(h.node("#mdDetail").innerHTML, /新标的/);
});
test("reading provenance distinguishes source return, timestamp, original receipt and last successful sync", async () => {
  const t = Date.now(), values = [5000, 4500, 3400, 2000].map((age) => t - age * 1000);
  const h = app({ respond: (u) => {
    if (!u.pathname.endsWith("/detail")) return;
    const d = detail(stocks.cn);
    d.quote = { returnedProviderSymbol: "600000.actual", source: "<source>", freshness: "STALE", currency: "CNY", price: 3.45, capturedAt: values[0], receivedAt: values[1] };
    d.history = { id: "sn", source: "fixture", returnedProviderSymbol: "600000.daily", interval: "1d", priceBasis: "provider-ohlc", startDate: "2026-11-10", endDate: "2026-11-10", count: 1, missingVolumeCount: 0, receivedAt: values[1], bars: [{ date: "2026-11-10", open: 1, low: 1, high: 4, close: 2, volume: 0 }] };
    d.attempts.quote = { ok: false, at: values[3], lastSuccessAt: values[2], code: "NETWORK_ERROR", message: "offline" };
    return d;
  } });
  await turn();
  const output = h.node("#mdDetail").innerHTML;
  for (const stamp of values) assert.ok(output.includes(new Date(stamp).toLocaleString("zh-CN", { hour12: false, timeZoneName: "short" })));
  assert.match(output, /600000\.actual/); assert.match(output, /600000\.daily/);
  assert.match(output, /&lt;source&gt;/); assert.match(output, /陈旧快照/);
  assert.match(output, /未声明复权/);
});
test("pagination remains local and preserves the exact page offset and query", async () => {
  const h = app({ respond: (u) => {
    if (!u.pathname.endsWith("/catalog")) return;
    return { ...page([stocks.cn]), total: 51, offset: Number(u.searchParams.get("offset")) };
  } });
  await turn(); await h.form("mdSearch", { q: "银行" }); await h.action("next");
  const lastList = () => h.requests.filter((r) => r.u.pathname.endsWith("/catalog")).at(-1).u.searchParams;
  assert.equal(lastList().get("q"), "银行"); assert.equal(lastList().get("offset"), "50");
  await h.action("previous"); assert.equal(lastList().get("offset"), "0");
});
