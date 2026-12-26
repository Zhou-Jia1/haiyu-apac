"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { start } = require("../server");

test("HTTP workbench enforces local session and completes research → Paper → immutable review", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apac-system-"));
  const system = await start({
    port: 0,
    legacy: false,
    warmBridge: false,
    autopilotAutoTick: false,
    profitAutoTick: false,
    mandateAutoTick: false,
    shadowAutoTick: false,
    aiConfig: { enabled: false },
    dataMode: "demo",
    dataRoot: dir,
  });
  const base = `http://127.0.0.1:${system.server.address().port}`;
  try {
    const denied = await fetch(base + "/api/workspace");
    assert.equal(denied.status, 401);
    const home = await fetch(base);
    assert.equal(home.status, 200);
    const cookie = home.headers.get("set-cookie").split(";")[0];
    const shell = await home.text();
    assert.match(shell, /<script defer src="\/js\/fusion\/app\.js"><\/script>/);
    const fusion = await fetch(base + "/fusion.html");
    assert.equal(fusion.status, 200);
    assert.equal(await fusion.text(), shell);
    const classic = await fetch(base + "/workbench.html");
    assert.equal(classic.status, 200);
    assert.match(await classic.text(), /<script defer src="\/js\/workbench\.js"><\/script>/);
    for (const entry of [home, fusion, classic]) {
      assert.equal(entry.headers.get("set-cookie").split(";")[0], cookie);
      assert.match(entry.headers.get("set-cookie"), /HttpOnly; SameSite=Strict/);
      const crossSite = await fetch(entry.url, { headers: { "Sec-Fetch-Site": "cross-site" } });
      assert.equal(crossSite.status, 403);
      assert.equal(crossSite.headers.has("set-cookie"), false);
      await crossSite.arrayBuffer();
    }
    const bootstrap = await fetch(base + "/api/decision/session", {
      headers: { Cookie: cookie, Referer: base + "/" },
    });
    const csrf = (await bootstrap.json()).data.csrfToken;
    const headers = {
      Cookie: cookie,
      Origin: base,
      "Content-Type": "application/json",
      "X-CSRF-Token": csrf,
    };
    async function api(url, body, entity, key = crypto.randomUUID()) {
      const response = await fetch(base + url, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          ...headers,
          "Idempotency-Key": key,
          ...(entity
            ? { "If-Match": `W/"${entity.id}:${entity.version}"` }
            : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const payload = await response.json();
      assert.equal(response.ok, true, `${url}: ${JSON.stringify(payload)}`);
      return payload.data;
    }
    const noCsrf = await fetch(base + "/api/workbench/journal", {
      method: "POST",
      headers: {
        Cookie: cookie,
        Origin: base,
        "Content-Type": "application/json",
      },
      body: '{"content":"invalid"}',
    });
    assert.equal(noCsrf.status, 403);
    const ws = await api("/api/workspace?mode=cn");
    assert.equal(ws.dataMode, "demo");
    assert.equal(ws.market.quotes.length, 4);
    assert.equal(ws.account.orders.length, 0);
    const backtest = await api("/api/research/backtest", {
      mode: "cn",
      symbol: "600000",
      type: "ma_cross",
    });
    assert.ok(backtest.curve.length > 200);
    assert.ok(Number.isFinite(backtest.metrics.totalReturnPct));
    assert.ok(backtest.validation.windowCount > 0);
    const formula = await api("/api/research/tdx", {
      mode: "cn",
      symbol: "600000",
      formula: "MA5:=MA(CLOSE,5); MA20:=MA(CLOSE,20); XG:CROSS(MA5,MA20);",
    });
    assert.equal(formula.evaluated.ok, true);
    await api("/api/workbench/watchlist", { mode: "hk", symbol: "00700" });
    assert.equal(
      (await api("/api/workbench/watchlist")).items[0].symbol,
      "00700",
    );
    const run = (await api("/api/decision/cockpit/workflows", { mode: "cn" }))
      .workflow;
    async function command(type, targetId, payload = {}, entity) {
      return api(
        "/api/decision/cockpit/commands",
        {
          workflowId: run.id,
          commandId: crypto.randomUUID(),
          type,
          ...(targetId ? { targetId } : {}),
          payload,
        },
        entity,
      );
    }
    const created = await command("CREATE_PLAN", null, {
      mode: "cn",
      market: "CN",
      symbol: "600000",
      side: "BUY",
      accountAlias: "market-hub:cn",
      revision: {
        thesis: "HTTP end-to-end facts",
        targetShares: 100,
        currency: "CNY",
        stopPrice: 9,
        maxSlippageBps: 20,
        evidenceIds: [],
      },
    });
    let plan = created.resource.plan;
    const job = (
      await api("/api/bridge/jobs", {
        action: "market_overview",
        input: { mode: "cn", region: "apac" },
        deadlineMs: 20000,
      })
    ).job;
    let completed = job;
    for (
      let attempt = 0;
      attempt < 100 &&
      ["queued", "running", "retry_wait"].includes(completed.status);
      attempt++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      completed = (await api(`/api/bridge/jobs/${job.id}`)).job;
    }
    assert.equal(
      completed.status,
      "succeeded",
      JSON.stringify(completed.error),
    );
    const promoted = await command("PROMOTE_BRIDGE_EVIDENCE", job.id, {
      evidenceType: "RESEARCH",
      title: "验证 Bridge 研究",
      summary: "经过真实常驻 Worker 与哈希验证",
      validUntil: Date.now() + 86400000,
    });
    const linked = await command(
      "ADD_PLAN_REVISION",
      plan.id,
      {
        revision: {
          thesis: "绑定真实 Bridge 研究结果",
          targetShares: 100,
          currency: "CNY",
          stopPrice: 9,
          maxSlippageBps: 20,
          evidenceIds: [promoted.resource.id],
          changeReason: "研究证据绑定",
        },
      },
      plan,
    );
    plan = (await api(`/api/decision/plans/${plan.id}`)).plan;
    assert.equal(plan.revisions.at(-1).evidenceIds[0], promoted.resource.id);
    async function trade(role) {
      const risk = await command(
        "RUN_RISK_PREFLIGHT",
        plan.id,
        { actionRole: role, shares: 100 },
        plan,
      );
      assert.equal(risk.resource.riskPreflight.status, "PASS");
      const preview = await command(
        "CREATE_PAPER_PREVIEW",
        risk.resource.id,
        {},
        risk.resource.plan,
      );
      assert.equal(preview.resource.execution.status, "PREVIEWED");
      const snapshot = await api(
        `/api/decision/cockpit?mode=cn&workflowId=${run.id}&planId=${plan.id}`,
      );
      assert.equal(
        JSON.stringify(snapshot).includes(
          preview.resource.preview.confirmationToken,
        ),
        false,
      );
      const confirmed = await command(
        "CONFIRM_EXECUTION",
        preview.resource.execution.id,
        { confirmationToken: preview.resource.preview.confirmationToken },
        preview.resource.execution,
      );
      assert.equal(confirmed.resource.execution.status, "BOUND");
      plan = (await api(`/api/decision/plans/${plan.id}`)).plan;
    }
    await trade("ENTRY");
    assert.equal(plan.status, "ACTIVE");
    await trade("EXIT");
    assert.equal(plan.episodes[0].status, "CLOSED");
    const review = (
      await command(
        "CREATE_CLOSE_REVIEW",
        plan.id,
        { episodeId: plan.episodes[0].id },
        plan,
      )
    ).resource.review;
    const revision = (
      await command(
        "ADD_REVIEW_REVISION",
        review.id,
        { summary: "完整闭环验证", lessons: "成交以不可变事实为准" },
        review,
      )
    ).resource.review;
    await command(
      "FINALIZE_CLOSE_REVIEW",
      review.id,
      { attributions: [] },
      revision,
    );
    const finished = await api("/api/workspace?mode=cn");
    assert.equal(finished.account.orders.length, 2);
    assert.equal(finished.analytics.closedCount, 1);
    assert.equal(finished.account.positions.length, 0);
    assert.ok(
      finished.account.cash < 100000,
      "fees/slippage should be reflected in cash",
    );
    const oldOrder = await fetch(base + "/api/sim/buy", {
      method: "POST",
      headers,
      body: "{}",
    });
    assert.equal(oldOrder.status, 410);
    const oldDecision = await fetch(
      base + "/api/decision/risk-preflights/old/paper-preview",
      { method: "POST", headers, body: "{}" },
    );
    assert.equal(oldDecision.status, 410);
  } finally {
    await system.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
