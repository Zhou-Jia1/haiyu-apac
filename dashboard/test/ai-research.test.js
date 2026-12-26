"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { start } = require("../server");
const { createMarketService } = require("../lib/market-service");
async function fixture(upstreamStatus = 200, beforeReply) {
  let requests = 0;
  const provider = http.createServer(async (req, res) => {
    requests++;
    if (beforeReply) await beforeReply();
    res.setHeader("Content-Type", "application/json");
    res.statusCode = upstreamStatus;
    res.end(
      JSON.stringify(
        upstreamStatus === 200
          ? {
              id: "response-local",
              model: "test-model",
              output: [
                {
                  type: "message",
                  content: [
                    {
                      type: "output_text",
                      text: JSON.stringify({
                        summary: "根据提供的盘后快照保持观察",
                        recommendation: "OBSERVE",
                        confidence: 50,
                        bullCase: ["需要验证"],
                        bearCase: ["盘后价格非实时"],
                        invalidation: ["等待新的来源数据"],
                        citations: ["quote", "history"],
                      }),
                    },
                  ],
                },
              ],
            }
          : { error: { message: "rate limit" } },
      ),
    );
  });
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apac-ai-"));
  const secret = "test-ai-route-secret";
  const market = createMarketService({
    dataMode: "live",
    fetch: async () =>
      new Response(
        JSON.stringify({
          chart: {
            result: [
              {
                meta: {
                  symbol: "600000.SS",
                  currency: "CNY",
                  regularMarketPrice: 10,
                  previousClose: 9,
                  regularMarketTime: Math.floor((Date.now() - 3600000) / 1000),
                },
                timestamp: Array.from(
                  { length: 100 },
                  (_, i) => 1700000000 + i * 86400,
                ),
                indicators: {
                  quote: [
                    {
                      open: Array(100).fill(10),
                      high: Array(100).fill(11),
                      low: Array(100).fill(9),
                      close: Array(100).fill(10),
                      volume: Array(100).fill(1000),
                    },
                  ],
                },
              },
            ],
          },
        }),
      ),
  });
  const system = await start({
    port: 0,
    legacy: false,
    warmBridge: false,
    dataMode: "live",
    dataRoot: dir,
    marketService: market,
    aiConfig: {
      enabled: true,
      baseUrl: `http://127.0.0.1:${provider.address().port}/v1`,
      apiKey: secret,
      model: "test-model",
      protocol: "responses",
    },
  });
  const base = `http://127.0.0.1:${system.server.address().port}`;
  const root = await fetch(base);
  const cookie = root.headers.get("set-cookie").split(";")[0];
  await root.text();
  const boot = await fetch(base + "/api/decision/session", {
    headers: { Cookie: cookie, Referer: base + "/" },
  });
  const csrf = (await boot.json()).data.csrfToken;
  const headers = {
    Cookie: cookie,
    Origin: base,
    "Content-Type": "application/json",
    "X-CSRF-Token": csrf,
  };
  return {
    base,
    headers,
    secret,
    system,
    requests: () => requests,
    async post(body, key = "ai-analysis-request-001", extra = {}) {
      const response = await fetch(base + "/api/ai/research", {
        method: "POST",
        headers: { ...headers, "Idempotency-Key": key, ...extra },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    },
    async close() {
      await system.stop();
      await new Promise((resolve) => provider.close(resolve));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
test("a disconnected research client cannot release the directory before its result is durable", async () => {
  const entered = Promise.withResolvers(), gate = Promise.withResolvers();
  const f = await fixture(200, () => { entered.resolve(); return gate.promise; });
  try {
    const abort = new AbortController();
    const request = fetch(f.base + "/api/ai/research", {
      method:"POST", headers:{...f.headers,"Idempotency-Key":"interrupted-client-01"},
      signal:abort.signal, body:JSON.stringify({mode:"cn",symbol:"600000", question:"核对风险"}),
    });
    await Promise.race([entered.promise, request.then(() => assert.fail("provider never reached"))]);
    abort.abort();
    await assert.rejects(request, {name:"AbortError"});
    const httpClosed = new Promise(resolve => f.system.server.once("close", resolve));
    const stopped = f.system.stop();
    await httpClosed;
    await new Promise(resolve => setImmediate(resolve));
    gate.resolve();
    await stopped;
    const db = new (require("better-sqlite3"))(path.join(f.system.dataRoot,"workspace.db"), {readonly:true});
    try {
      const saved = JSON.parse(db.prepare("SELECT content FROM workspace_notes WHERE kind='ai_analysis'").get().content);
      assert.equal(saved.state,"SUCCEEDED");
      assert.ok(saved.result.evidenceId);
      assert.equal(f.requests(),1);
    } finally { db.close(); }
  } finally {
    gate.resolve();
    await f.close();
  }
});
test("AI research binds real source snapshots to unverified Evidence and replays without another model call", async () => {
  const f = await fixture();
  try {
    const first = await f.post({
      mode: "cn",
      symbol: "600000",
      question: "核对风险",
    });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const data = first.body.data;
    assert.equal(data.analysis.recommendation, "OBSERVE");
    assert.equal(data.facts.quote.source, "Yahoo");
    assert.equal(data.facts.quote.quality, "STALE");
    assert.ok(data.evidenceId);
    const replay = await f.post({
      mode: "cn",
      symbol: "600000",
      question: "核对风险",
    });
    assert.equal(replay.body.data.id, data.id);
    assert.equal(f.requests(), 1);
    const conflict = await f.post({
      mode: "cn",
      symbol: "600000",
      question: "different",
    });
    assert.equal(conflict.status, 409);
    assert.equal(f.requests(), 1);
    const account = f.system.paper.getSummary("market-hub:cn");
    assert.ok(!account || account.orders.length === 0);
    const status = await fetch(f.base + "/api/ai/status", {
      headers: f.headers,
    }).then((r) => r.text());
    assert.equal(status.includes(f.secret), false);
    assert.equal(JSON.stringify(data).includes(f.secret), false);
  } finally {
    await f.close();
  }
});
test("AI routes require CSRF, reject client execution fields and preserve upstream failure instead of analysis", async () => {
  const f = await fixture(429);
  try {
    const denied = await f.post(
      { mode: "cn", symbol: "600000" },
      "ai-missing-csrf-001",
      { "X-CSRF-Token": "" },
    );
    assert.equal(denied.status, 403);
    const injected = await f.post(
      { mode: "cn", symbol: "600000", order: { side: "BUY" } },
      "ai-inject-order-001",
    );
    assert.equal(injected.status, 400);
    assert.equal(f.requests(), 0);
    const failed = await f.post(
      { mode: "cn", symbol: "600000" },
      "ai-rate-limit-001",
    );
    assert.equal(failed.status, 429);
    assert.equal(failed.body.error.code, "AI_RATE_LIMITED");
    assert.equal(failed.body.data, undefined);
    const replay = await f.post(
      { mode: "cn", symbol: "600000" },
      "ai-rate-limit-001",
    );
    assert.equal(replay.status, 429);
    assert.equal(f.requests(), 1);
    const status = await fetch(f.base + "/api/ai/status", {
      headers: f.headers,
    }).then((r) => r.json());
    assert.equal(status.data.verified, false);
    assert.equal(status.data.lastError.code, "AI_RATE_LIMITED");
  } finally {
    await f.close();
  }
});
