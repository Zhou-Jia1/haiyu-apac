"use strict";
const crypto = require("crypto");
const { normalize } = require("../../lib/market-service");
const HTTP = {
  INVALID_ARGUMENT: 400,
  IDEMPOTENCY_CONFLICT: 409,
  AI_IN_PROGRESS: 409,
  AI_BUSY: 409,
  AI_NOT_CONFIGURED: 503,
  AI_RATE_LIMITED: 429,
  AI_AUTH_FAILED: 502,
  AI_TIMEOUT: 504,
  AI_UPSTREAM_FAILED: 502,
  AI_INVALID_RESPONSE: 502,
  AI_MODEL_MISMATCH: 502,
  AI_CONTEXT_DEMO: 422,
  AI_CONTEXT_UNAVAILABLE: 422,
  AI_ANALYSIS_NOT_FOUND: 404,
};
const fail = (code, message) => Object.assign(new Error(message), { code });
function registerAiResearchRoutes(
  app,
  { ai, market, store, ledger, interactive, redact, now = Date.now },
) {
  function sendError(res, error) {
    const status = HTTP[error.code] || 502;
    if (error.retryAt)
      res.setHeader(
        "Retry-After",
        Math.max(1, Math.ceil((error.retryAt - now()) / 1000)),
      );
    return res
      .status(status)
      .json({
        ok: false,
        error: redact({
          code: error.code || "AI_UPSTREAM_FAILED",
          message:
            status === 502 && !HTTP[error.code]
              ? "研究请求失败；未生成分析"
              : error.message,
          retryAt: error.retryAt || null,
          retryable: false,
        }),
      });
  }
  const notes = () =>
    store
      .prepare(
        "SELECT id,content,created_at FROM workspace_notes WHERE kind='ai_analysis' ORDER BY created_at DESC LIMIT 50",
      )
      .all()
      .map((row) => JSON.parse(row.content))
      .filter((row) => row.state === "SUCCEEDED")
      .map((row) => row.result);
  app.get("/api/ai/status", (req, res) =>
    res.json({ ok: true, data: ai.status() }),
  );
  app.post("/api/ai/check", interactive, async (req, res) => {
    try {
      res.json({ ok: true, data: await ai.listModels() });
    } catch (error) {
      sendError(res, error);
    }
  });
  app.get("/api/ai/research", (req, res) =>
    res.json({ ok: true, data: { items: notes() } }),
  );
  app.get("/api/ai/research/:id", (req, res) => {
    const row = store
      .prepare(
        "SELECT content FROM workspace_notes WHERE id=? AND kind='ai_analysis'",
      )
      .get(req.params.id);
    const stored = row ? JSON.parse(row.content) : null;
    if (stored?.state !== "SUCCEEDED")
      return sendError(
        res,
        fail("AI_ANALYSIS_NOT_FOUND", "研究结果不存在或尚未成功"),
      );
    res.json({ ok: true, data: stored.result });
  });
  app.post("/api/ai/research", interactive, async (req, res) => {
    let requestId = null;
    let requestSha = null;
    try {
      const input = req.body;
      if (
        !input ||
        typeof input !== "object" ||
        Array.isArray(input) ||
        Object.keys(input).some(
          (key) => !["mode", "symbol", "question"].includes(key),
        )
      )
        throw fail(
          "INVALID_ARGUMENT",
          "AI 研究只接受市场、标的和研究问题，不接受订单或账户输入",
        );
      const key = String(req.headers["idempotency-key"] || "");
      if (!/^[\x21-\x7e]{8,128}$/.test(key))
        throw fail("INVALID_ARGUMENT", "需要有效研究请求幂等键");
      const instrument = normalize(input.mode || "cn", input.symbol);
      const question = String(
        input.question || "分析来源事实、机会、风险和失效条件",
      ).trim();
      if (!question || question.length > 2000)
        throw fail("INVALID_ARGUMENT", "研究问题应为 1–2000 字");
      const request = {
        mode: instrument.mode,
        symbol: instrument.symbol,
        question,
      };
      requestSha = crypto
        .createHash("sha256")
        .update(JSON.stringify(request))
        .digest("hex");
      requestId =
        "analysis_" +
        crypto.createHash("sha256").update(key).digest("hex").slice(0, 32);
      const prior = store
        .prepare(
          "SELECT content FROM workspace_notes WHERE id=? AND kind='ai_analysis'",
        )
        .get(requestId);
      if (prior) {
        const previous = JSON.parse(prior.content);
        if (previous.requestSha !== requestSha)
          throw fail("IDEMPOTENCY_CONFLICT", "同一幂等键对应不同研究问题");
        if (previous.state === "SUCCEEDED")
          return res.json({
            ok: true,
            data: previous.result,
            idempotencyReplayed: true,
          });
        if (previous.state === "FAILED") return sendError(res, previous.error);
        throw fail(
          "AI_IN_PROGRESS",
          "本请求正在运行或结果未知，系统不会自动重新调用模型",
        );
      }
      store
        .prepare(
          "INSERT INTO workspace_notes(id,kind,content,created_at) VALUES(?,?,?,?)",
        )
        .run(
          requestId,
          "ai_analysis",
          JSON.stringify({ requestSha, state: "RUNNING", startedAt: now() }),
          now(),
        );
      const [quote, history] = await Promise.all([
        market.quote(instrument.mode, instrument.symbol),
        market.history(instrument.mode, instrument.symbol),
      ]);
      if (
        market.dataMode === "demo" ||
        quote.source === "DEMO" ||
        history.dataMode === "demo"
      )
        throw fail("AI_CONTEXT_DEMO", "请切换真实数据实例后再进行真实 AI 研究");
      const bars = history.bars.filter(
        (bar) => Number.isFinite(bar.close) && bar.close > 0,
      );
      if (bars.length < 40 || !Number.isFinite(quote.price) || quote.price <= 0)
        throw fail(
          "AI_CONTEXT_UNAVAILABLE",
          "缺少足够的真实报价与历史样本，未调用模型",
        );
      const recent = bars.slice(-60);
      const facts = {
        mode: instrument.mode,
        symbol: instrument.symbol,
        capturedAt: now(),
        quote: {
          source: quote.source,
          providerSymbol: quote.providerSymbol,
          price: quote.price,
          currency: quote.currency,
          quality: quote.quality,
          stale: quote.stale,
          capturedAt: quote.capturedAt,
          ageMs: Math.max(0, now() - quote.capturedAt),
        },
        history: {
          source: history.source,
          asOf: history.asOf,
          bars: bars.length,
          window: 60,
          firstDate: recent[0].date,
          lastDate: recent.at(-1).date,
          lastClose: recent.at(-1).close,
          low: Math.min(...recent.map((x) => x.low)),
          high: Math.max(...recent.map((x) => x.high)),
          changePct: (recent.at(-1).close / recent[0].close - 1) * 100,
          adjustment: "PROVIDER_RAW_UNSPECIFIED",
        },
      };
      const generated = await ai.analyze(facts, question);
      const result = {
        id: requestId,
        mode: instrument.mode,
        symbol: instrument.symbol,
        question,
        facts,
        ...generated,
        evidenceQuality: "AI_UNVERIFIED",
        warning:
          "AI 研究意见不是事实证明，不执行交易；盘后或过期行情不能用于模拟确认。",
      };
      const evidence = ledger.registerEvidence({
        idempotencyKey: "ai-evidence:" + requestId,
        mode: instrument.mode,
        evidenceType: "AI_RESEARCH",
        sourceKind: "MODEL",
        sourceRef: "ai:" + requestId,
        title: `${instrument.symbol} AI 研究意见`,
        summary: generated.analysis.summary,
        qualityStatus: "AI_UNVERIFIED",
        coverageBps: quote.stale ? 5000 : 10000,
        capturedAt: now(),
        validUntil: now() + 3600000,
        payload: redact(result),
        actor: "desktop-user",
      });
      result.evidenceId = evidence.id;
      store
        .prepare("UPDATE workspace_notes SET content=? WHERE id=?")
        .run(
          JSON.stringify({
            requestSha,
            state: "SUCCEEDED",
            result: redact(result),
          }),
          requestId,
        );
      res.status(201).json({ ok: true, data: redact(result) });
    } catch (error) {
      if (requestId && requestSha) {
        const prior = store
          .prepare("SELECT content FROM workspace_notes WHERE id=?")
          .get(requestId);
        if (prior) {
          const value = JSON.parse(prior.content);
          if (
            value.state === "RUNNING" &&
            value.requestSha === requestSha &&
            error.code !== "AI_IN_PROGRESS"
          )
            store
              .prepare("UPDATE workspace_notes SET content=? WHERE id=?")
              .run(
                JSON.stringify({
                  requestSha,
                  state: "FAILED",
                  error: redact({
                    code: error.code || "AI_UPSTREAM_FAILED",
                    message: error.message,
                    retryAt: error.retryAt || null,
                  }),
                }),
                requestId,
              );
        }
      }
      sendError(res, error);
    }
  });
}
module.exports = { registerAiResearchRoutes };
