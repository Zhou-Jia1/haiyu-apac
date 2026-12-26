"use strict";
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const publicRoot = path.resolve(__dirname, "../public");
const source = fs.readFileSync(path.join(publicRoot, "js/workbench.js"), "utf8");
const html = fs.readFileSync(path.join(publicRoot, "workbench.html"), "utf8");
const css = fs.readFileSync(path.join(publicRoot, "css/workbench.css"), "utf8");

test("management surfaces use native accessible dialogs without adding primary navigation", () => {
  assert.match(html, /<dialog id="managementDialog"[^>]*aria-labelledby="managementTitle"/);
  assert.match(html, /id="managementError"[^>]*role="alert"/);
  assert.equal([...html.matchAll(/data-tab="/g)].length, 12);
  assert.match(source, /watchView: "watchlist"/);
  for (const form of ["watchFilterForm", "evidenceFilterForm", "planFilterForm", "riskPolicyForm", "managementForm"])
    assert.ok(source.includes(form), form);
  assert.match(css, /\.management-filters/);
  assert.match(css, /\.management-dialog/);
});

test("watch, evidence, risk and plan management use protected APIs and CAS entities", () => {
  for (const route of ["/api/workbench/watchlist", "/api/decision/manage/evidence", "/api/decision/manage/risk-policy", "/api/decision/manage/plans"])
    assert.ok(source.includes(route), route);
  assert.match(source, /entity: item/);
  assert.match(source, /version: plan\.managementVersion/);
  assert.match(source, /entity: state\.riskPolicy/);
  assert.match(source, /\? "PUT" : "DELETE"/);
  assert.match(source, /sourceKind/);
  assert.match(source, /linkedPlans/);
  assert.match(source, /evidenceAdded/);
  assert.match(source, /evidenceRemoved/);
});

test("risk percentage parser produces exact integer basis points and rejects excess precision", () => {
  const parser = source.match(/function percentToBps\(value\) \{[\s\S]*?\n  \}/)?.[0];
  assert.ok(parser, "risk editor must convert percentages explicitly");
  const convert = vm.runInNewContext(`(${parser})`);
  assert.equal(convert("25"), 2500);
  assert.equal(convert("0.01"), 1);
  assert.equal(convert("2.25"), 225);
  assert.equal(convert("100.00"), 10000);
  for (const value of ["", "0.001", "-1", "100.01", "Infinity", "1e2"])
    assert.throws(() => convert(value));
  for (const field of ["maxGrossExposureBps", "maxPositionBps", "maxMarketBps", "maxCurrencyBps", "minCashBps", "maxPlannedLossBps"])
    assert.ok(source.includes(field));
});

test("revision comparison displays nullable and micro-unit monetary facts in readable units", () => {
  const formatter = source.match(/function revisionDifferenceValue\(value, field\) \{[\s\S]*?\n  \}/)?.[0];
  assert.ok(formatter);
  const display = vm.runInNewContext(`(${formatter})`);
  assert.equal(display(null, 'thesis'), '未设置');
  assert.equal(display(9800000, 'stop_price_e6'), '9.8');
  assert.equal(display(0, 'budget_e6'), '0');
  assert.equal(display(100, 'target_shares'), '100');
  assert.match(source, /核心论点/);
});

test("evidence binding preserves workflow revisions, terminal archive gates and memory-only capability", () => {
  assert.match(source, /async function bindManagedEvidence/);
  assert.match(source, /allowedCommands\?\.includes\("ADD_PLAN_REVISION"\)/);
  assert.match(source, /"TRANSITION_PLAN"[\s\S]*?toState: "CANCELLED"/);
  assert.match(source, /\["CLOSED", "CANCELLED", "EXPIRED"\]\.includes\(plan\.status\)/);
  assert.match(source, /版本已变化，请刷新后核对/);
  assert.match(source, /if \(operationPending\) return;/);
  assert.doesNotMatch(source, /\b(?:localStorage|sessionStorage|indexedDB)\b/);
  assert.doesNotMatch(source, /qualityStatus\s*:\s*["']VERIFIED["']/);
  assert.match(source, /CONFIRM_EXECUTION/);
  assert.match(source, /RECONCILE/);
  assert.doesNotThrow(() => new vm.Script(source));
});

function harness(responder = () => ({ ok: true, data: {} })) {
  const listeners = new Map();
  const nodes = new Map();
  const requests = [];
  const node = (selector) => {
    if (!nodes.has(selector)) nodes.set(selector, {
      innerHTML: "", textContent: "", hidden: false, disabled: false,
      open: false, value: "", dataset: {},
      classList: { toggle() {}, remove() {} },
      addEventListener() {}, append() {}, remove() {},
      insertAdjacentHTML(_where, content) { this.adjacentHTML = content; },
      showModal() { this.open = true; }, close() { this.open = false; },
    });
    return nodes.get(selector);
  };
  const sandbox = {
    document: {
      querySelector: node, querySelectorAll: () => [], createElement: () => node("toast"),
      addEventListener: (name, callback) => listeners.set(name, callback),
    },
    window: { addEventListener() {} },
    crypto: require("node:crypto").webcrypto,
    URLSearchParams, AbortSignal, Intl, console,
    setTimeout() {}, clearTimeout() {},
    FormData: class {
      constructor(form) { this.data = new Map(Object.entries(form.fields || {})); }
      get(key) { const value = this.data.get(key); return Array.isArray(value) ? value[0] : value; }
      getAll(key) { const value = this.data.get(key); return value == null ? [] : Array.isArray(value) ? value : [value]; }
      [Symbol.iterator]() { return this.data[Symbol.iterator](); }
    },
    fetch: async (url, request = {}) => {
      requests.push({ url, ...request });
      const response = await responder(url, request);
      return { ok: response.status == null || response.status < 400, status: response.status || 200, json: async () => response };
    },
  };
  const instrumented = source.replace("  updateClock();\n  setInterval(updateClock, 1000);", `  globalThis.ui = { state, act, submitManagement, bindManagedEvidence, renderWatch, renderEvidence, renderRisk, renderCockpit, renderSystem, api, archiveBlockedReason, managementError }; return;`);
  vm.runInNewContext(instrumented, sandbox);
  return { ...sandbox.ui, node, nodes, requests, listeners };
}

test("system panel advertises only enabled history pages", async () => {
  for (const features of [[], ["team"], ["knowledge"], ["team", "knowledge"]]) {
    const h = harness(url => ({ ok: true, data: url === "/api/health"
      ? { features, version: features.length ? "5.1.23" : undefined, bridge: { workers: [] } } : { items: [], jobs: [] } }));
    h.state.workspace = { dataMode: "demo" };
    await h.renderSystem();
    const body = h.node("#pageContent").innerHTML;
    assert.ok(body.includes(features.length ? "<strong>V5.1.23</strong>" : "<strong>V5</strong>"));
    assert.equal(body.includes("/team-discuss.html"), features.includes("team"));
    assert.equal(body.includes("/knowledge-base.html"), features.includes("knowledge"));
  }
});

function executionHarness(write, after = "PREVIEWED", account = null) {
  const execution = { id: "exec-1", version: 1, planId: "plan-1", status: "PREVIEWED", riskPreflightId: "risk-1", clientOrderId: "order-1" };
  const plan = { id: execution.planId, mode: "cn", symbol: "600519", version: 3, currentRevisionNo: 1, status: "PREVIEWED",
    executions: [execution], riskPreflights: [{ id: "risk-1", status: "PASS", expires_at: Date.now() + 60000 }],
    allowedCommands: ["CONFIRM_EXECUTION", "RELEASE_STALE_EXECUTION"], revisions: [{ thesis: "fixture" }] };
  const run = { id: "run-1", planId: plan.id, status: "ACTIVE" };
  const workspace = { dataMode: "demo", market: { markets: {} }, account: { positions: [] },
    queue: { counts: { open: 0, p0: 0 } }, analytics: {}, system: { bridge: {} } };
  const h = harness((url, request) => {
    if (url === "/api/decision/session") return { ok: true, data: { csrfToken: "test-csrf" } };
    if (request.method === "POST") return write(JSON.parse(request.body));
    if (url.startsWith("/api/workspace?")) return { ok: true, data: workspace };
    if (url === "/api/workbench/watchlist") return { ok: true, data: { items: [] } };
    if (url.startsWith("/api/decision/manage/plans?")) return { ok: true, data: { items: [plan] } };
    if (url.startsWith("/api/decision/plans/")) return { ok: true, data: { plan } };
    if (url.startsWith("/api/decision/cockpit?")) {
      if (after instanceof Error) throw after;
      const current = typeof after === "string" ? { ...execution, status: after } : after;
      return { ok: true, data: { snapshot: { workflow: run, account, selectedPlan: { ...plan, executions: [current] } } } };
    }
    throw Error("unexpected read: " + url);
  });
  const preview = { confirmationToken: "single-use-token", expiresAt: Date.now() + 60000, order: { quoteCapturedAt: Date.now() } };
  Object.assign(h.state, { tab: "sim", workspace, plan, run, capability: { execution, preview },
    managedPlans: [plan], planPage: { count: 1, total: 1, offset: 0, limit: 100, nextOffset: null } });
  h.click = (action, button = { dataset: { action } }) => h.listeners.get("click")({ target: { closest: s => s === "[data-action]" ? button : null } });
  h.writes = () => h.requests.filter(r => r.method === "POST").map(r => JSON.parse(r.body));
  return h;
}

test("lost confirmation reads the same execution once without creating workflows, replaying or auto-reconciling", async () => {
  for (const status of ["BOUND", "OUTCOME_UNKNOWN", "PREVIEWED", new Error("offline")]) {
    const h = executionHarness(() => { throw Error("reply lost"); }, status);
    const button = { dataset: { action: "confirm" } };
    await Promise.all([h.click("confirm", button), h.click("confirm", button)]);
    assert.equal(h.state.capability, null);
    assert.ok(button.disabled, "a consumed confirm control must stay disarmed even if reads fail");
    assert.deepEqual(h.writes().map(x => [x.type, x.targetId]), [["CONFIRM_EXECUTION", "exec-1"]]);
    const reads = h.requests.filter(r => r.url.startsWith("/api/decision/cockpit?"));
    assert.equal(reads.length, 1);
    assert.equal(new URL(reads[0].url, "http://local").searchParams.get("planId"), "plan-1");
    assert.doesNotMatch(reads[0].url + h.node("#pageContent").innerHTML, /single-use-token/);
    assert.match(h.node("toast").textContent, status === "BOUND" ? /已绑定|已成交/ : /结果未知|尚未确认|待核验/);
    if (status !== "BOUND") assert.doesNotMatch(h.node("toast").textContent, /已完成|已成交/);
  }
});

test("a different bound execution is not proof of the submitted order", async () => {
  const h = executionHarness(() => { throw Error("offline"); }, { id: "exec-2", status: "BOUND" });
  await h.click("confirm");
  assert.match(h.node("toast").textContent, /结果未知|待核验/);
  assert.doesNotMatch(h.node("toast").textContent, /已完成|已成交|已绑定/);
});

test("read-only recovery updates the displayed account and plan list from the bound snapshot", async () => {
  const account = { accountEntityId: "paper-1", cash: 99000, positions: [{ symbol: "600519" }] };
  const h = executionHarness(() => { throw Error("reply lost"); }, "BOUND", account);
  Object.assign(h.state.workspace.account, { accountEntityId: account.accountEntityId, cash: 100000 });
  h.state.managedPlans = [{ ...h.state.plan, version: 1 }];
  await h.click("confirm");
  assert.match(h.node("#accountStrip").innerHTML, /99,000/);
  assert.equal(h.state.managedPlans[0].version, h.state.plan.version);
  assert.equal(h.writes().length, 1);
});

test("a preview command without success cannot issue a capability or advertise a frozen order", async () => {
  const h = executionHarness(() => ({ ok: true, data: { command: { status: "OUTCOME_UNKNOWN" }, resource: {} } }));
  h.state.capability = null;
  Object.assign(h.state.plan, { allowedCommands: ["CREATE_PAPER_PREVIEW"], executions: [] });
  await h.click("preview");
  assert.equal(h.state.capability, null);
  assert.equal(h.writes().length, 1);
  assert.match(h.node("toast").textContent, /结果未知|核验/);
});

test("HTTP 200 with unknown outcome or manual review is not execution success", async () => {
  for (const action of ["confirm", "reconcile"]) {
    const h = executionHarness(() => ({ ok: true, data: {
      command: { status: "OUTCOME_UNKNOWN", recovery: { remediation: "MANUAL_REVIEW" } },
      resource: { execution: { id: "exec-1", status: "RECONCILIATION_REQUIRED" } },
    } }), "RECONCILIATION_REQUIRED");
    if (action === "reconcile") {
      h.state.capability = null;
      h.state.plan.executions[0].status = "OUTCOME_UNKNOWN";
    }
    await h.click(action);
    assert.equal(h.writes().length, 1);
    assert.match(h.node("toast").textContent, /人工核验/);
    assert.doesNotMatch(h.node("toast").textContent, /已完成|已成交/);
    assert.match(h.node("#pageContent").innerHTML, /人工核验/);
    assert.doesNotMatch(h.node("#pageContent").innerHTML, /data-action="confirm"/);
  }
});

test("an expired, superseded or different preview never sends a confirmation", async () => {
  for (const change of [{ version: 2 }, { status: "BOUND" }, { id: "exec-2" }, { planId: "plan-2" }, { expired: true }]) {
    const h = executionHarness(() => { throw Error("unexpected POST"); });
    if (change.expired) h.state.capability.preview.order.quoteCapturedAt -= 6000;
    else h.state.plan.executions[0] = { ...h.state.plan.executions[0], ...change };
    await h.click("confirm");
    assert.equal(h.state.capability, null);
    assert.equal(h.writes().length, 0);
    assert.match(h.node("toast").textContent, /失效|过期|变化/);
  }
});

test("snapshot invalidates an old preview after a valuation update even without a cash change", async () => {
  const h = executionHarness(() => { throw Error("unexpected POST"); }, "PREVIEWED",
    { accountEntityId: "paper-1", version: 2, valuationVersion: 9 });
  Object.assign(h.state.plan.riskPreflights[0], { account_entity_id: "paper-1", account_version: 2, valuation_version: 8 });
  await h.renderCockpit();
  assert.equal(h.state.capability, null);
  assert.doesNotMatch(h.node("#pageContent").innerHTML, /data-action="confirm"/);
  assert.match(h.node("#pageContent").innerHTML, /重新预检/);
  assert.equal(h.writes().length, 0);
});

test("an unresolved execution on an active plan blocks preflight and another preview", async () => {
  const h = executionHarness(() => { throw Error("unexpected POST"); }, "OUTCOME_UNKNOWN");
  Object.assign(h.state.plan, { status: "ACTIVE", allowedCommands: ["RUN_RISK_PREFLIGHT", "CREATE_PAPER_PREVIEW", "RECONCILE_EXECUTION"] });
  await h.renderCockpit();
  for (const action of ["risk", "preview"]) {
    assert.match(h.node("#pageContent").innerHTML, new RegExp(`data-action="${action}"[^>]*disabled`));
    await h.click(action);
  }
  assert.equal(h.writes().length, 0);
});

test("a stale preflight rejection after confirmation requires a fresh check, not a second confirmation", async () => {
  const h = executionHarness(() => ({ ok: false, status: 422, error: { code: "RISK_PREFLIGHT_STALE", message: "changed" } }));
  await h.click("confirm");
  assert.equal(h.writes().length, 1);
  assert.match(h.node("toast").textContent, /失效.*重新预检/);
  assert.doesNotMatch(h.node("#pageContent").innerHTML, /data-action="confirm"/);
});

test("isolated browser: feature toggles and double-clicked confirmation recover by GET only", {
  skip: process.env.APAC_AUTOPILOT_BROWSER !== "1" ? "requires local playwright-core" : false,
}, async () => {
  const { chromium } = require("playwright-core");
  const browser = await chromium.launch({ headless: true, executablePath: process.env.APAC_BROWSER_EXE || undefined });
  try {
    const page = await browser.newPage({ serviceWorkers: "block" });
    page.setDefaultTimeout(6000);
    const origin = "http://127.0.0.1:19783";
    const errors = [], writes = [], features = ["autonomous-paper-v1"];
    const workflow = { id: "workflow-1", status: "ACTIVE", planId: "plan-1" };
    const plan = { id: "plan-1", symbol: "600519", mode: "cn", status: "READY", version: 1, currentRevisionNo: 1,
      executions: [], allowedCommands: ["CREATE_PAPER_PREVIEW"], revisions: [{ thesis: "fixture" }],
      riskPreflights: [{ id: "risk-1", status: "PASS", expires_at: Date.now() + 60000 }] };
    page.on("pageerror", err => errors.push(err.message));
    await page.route("**/*", async route => {
      const req = route.request(), u = new URL(req.url()), p = u.pathname;
      if (u.origin === origin && req.method() === "GET") {
        if (p === "/") return route.fulfill({ contentType: "text/html", body: html });
        if (["/js/decision/shell.js","/js/decision/reads.js"].includes(p) || /^\/(css|js)\/[\w.-]+$/.test(p)) return route.fulfill({ path: path.join(publicRoot, p.slice(1)) });
        if (p === "/vendor/echarts.min.js") return route.fulfill({ contentType: "application/javascript", body: "" });
        if (p === "/api/events") return route.fulfill({ status: 204 });
        const data = {
          "/api/workspace": { dataMode: "demo", market: { markets: {} }, account: { positions: [] },
            queue: { counts: { open: 0, p0: 0 } }, analytics: {}, system: { bridge: {} } },
          "/api/health": { features, dataMode: "demo", fusionPolicy:{readOnly:false,backgroundScheduling:false} }, "/api/workbench/watchlist": { items: [] },
          "/api/decision/session": { csrfToken: "local" }, "/api/decision/manage/plans": { items: [plan] },
          "/api/decision/plans/plan-1": { plan }, "/api/decision/cockpit": { snapshot: { workflow, selectedPlan: plan } },
        }[p];
        if (data) return route.fulfill({ json: { ok: true, data } });
      }
      if (u.origin === origin && req.method() === "POST") {
        const { type, action } = req.postDataJSON();
        writes.push(type || action);
        if (p === "/api/decision/cockpit/commands" && type === "CREATE_PAPER_PREVIEW") {
          const execution = { id: "exec-1", version: 1, planId: plan.id, riskPreflightId: "risk-1", status: "PREVIEWED", clientOrderId: "fixture-order" };
          Object.assign(plan, { status: "PREVIEWED", executions: [execution], allowedCommands: ["CONFIRM_EXECUTION"] });
          const preview = { confirmationToken: "fixture-token", expiresAt: Date.now() + 30000, order: { symbol: plan.symbol, quoteCapturedAt: Date.now() } };
          return route.fulfill({ json: { ok: true, data: { command: { status: "SUCCEEDED" }, resource: { preview, execution } } } });
        }
        if (p === "/api/decision/cockpit/commands" && type === "CONFIRM_EXECUTION") {
          Object.assign(plan.executions[0], { version: 2, status: "OUTCOME_UNKNOWN" });
          plan.allowedCommands = ["RECONCILE_EXECUTION"];
          return route.abort("connectionreset");
        }
        if (p === "/api/decision/cockpit/executions/exec-1/recover" && action === "RECONCILE") {
          Object.assign(plan.executions[0], { version: 3, status: "RECONCILIATION_REQUIRED" });
          const command = { status: "OUTCOME_UNKNOWN", recovery: { remediation: "MANUAL_REVIEW" } };
          return route.fulfill({ json: { ok: true, data: { command, resource: { execution: plan.executions[0] } } } });
        }
      }
      errors.push(req.method() + " " + req.url());
      return route.abort();
    });
    await page.goto(origin + "/#sim");
    await page.locator('#nav [href="/autopilot.html"]').waitFor();
    assert.equal(await page.locator("[data-feature]:visible").count(), 1);
    await page.locator('[data-action="preview"]').click();
    await page.locator('[data-action="confirm"]').evaluate(button => { button.click(); button.click(); });
    await page.locator("#decisionRecovery").filter({ hasText: "结果未知" }).waitFor();
    assert.deepEqual(writes, ["CREATE_PAPER_PREVIEW", "CONFIRM_EXECUTION"]);
    assert.equal(await page.locator('[data-action="confirm"]').count(), 0);
    await page.locator('[data-action="reconcile"]').click();
    await page.locator("#decisionRecovery").filter({ hasText: "人工核验" }).waitFor();
    assert.doesNotMatch(await page.locator("#toasts").innerText(), /成交已完成|核验已完成/);
    features.splice(0, 1, "team", "knowledge", "legacy-research");
    await page.reload();
    await page.locator("#allTools").click();
    await page.locator('[href="/team-discuss.html"]').waitFor();
    assert.equal(await page.locator("[data-feature]:visible").count(), 3);
    await page.locator("#decisionRecovery").filter({ hasText: "人工核验" }).waitFor();
    assert.deepEqual(writes, ["CREATE_PAPER_PREVIEW", "CONFIRM_EXECUTION", "RECONCILE"]);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test("watch editor uses protected CAS PUT and DELETE and keeps drafts open on a version conflict", async () => {
  const h = harness((url) => url === "/api/decision/session"
    ? { ok: true, data: { csrfToken: "test-csrf" } }
    : { status: 409, ok: false, error: { code: "VERSION_CONFLICT", message: "changed" } });
  const item = { id: "watch:cn:600519", mode: "cn", symbol: "600519", version: 3, groupName: "长期", tags: ["估值"], notes: "保留" };
  h.state.managedWatch = [item];
  await h.act("watch-edit", { dataset: { id: item.id } });
  const before = h.node("#managementBody").innerHTML;
  const submit = { disabled: false };
  await h.listeners.get("submit")({ preventDefault() {}, target: { id: "managementForm", fields: { groupName: "质量", tags: "银行， 银行,红利", notes: "新草稿" }, querySelector: () => submit } });
  const request = h.requests.at(-1);
  assert.equal(request.url, "/api/workbench/watchlist/cn/600519");
  assert.equal(request.method, "PUT");
  assert.equal(request.headers["If-Match"], 'W/"watch:cn:600519:3"');
  assert.equal(request.headers["X-CSRF-Token"], "test-csrf");
  assert.ok(request.headers["Idempotency-Key"]);
  assert.deepEqual(JSON.parse(request.body), { groupName: "质量", tags: ["银行", "红利"], notes: "新草稿" });
  assert.equal(h.node("#managementDialog").open, true);
  assert.equal(h.node("#managementBody").innerHTML, before);
  assert.match(h.node("#managementError").textContent, /版本已变化/);
  assert.equal(h.requests.filter((request) => request.method === "PUT").length, 1, "never automatically retries conflicts");
  assert.equal(submit.disabled, false);
  await h.act("watch-remove", { dataset: { id: item.id } });
  assert.equal(h.requests.length, 2, "opening remove confirmation must not delete");
  await assert.rejects(h.submitManagement({ fields: {} }));
  assert.equal(h.requests.at(-1).method, "DELETE");
});

test("risk editor sends six integer-bps values and reason with the displayed policy version", async () => {
  const h = harness((url) => url === "/api/decision/session"
    ? { ok: true, data: { csrfToken: "test-csrf" } }
    : { status: 409, ok: false, error: { code: "PENDING_PREVIEW", message: "请先释放待确认预览" } });
  h.state.riskPolicy = { id: "risk:cn", version: 4 };
  h.state.tab = "risk";
  const fields = { maxGrossExposureBps: "80", maxPositionBps: "25", maxMarketBps: "60", maxCurrencyBps: "55.25", minCashBps: "10", maxPlannedLossBps: "2.01", reason: "降低集中度" };
  await h.listeners.get("submit")({ preventDefault() {}, target: { id: "riskPolicyForm", fields, querySelector: () => ({ disabled: false }) } });
  const request = h.requests.at(-1);
  assert.equal(request.headers["If-Match"], 'W/"risk:cn:4"');
  assert.deepEqual(JSON.parse(request.body), { mode: "cn", reason: "降低集中度", policy: { maxGrossExposureBps: 8000, maxPositionBps: 2500, maxMarketBps: 6000, maxCurrencyBps: 5525, minCashBps: 1000, maxPlannedLossBps: 201 } });
  assert.match(h.node("#riskPolicyError").textContent, /先释放/);
  assert.equal(h.requests.length, 2, "pending previews must not cause silent replays");
});

test("evidence binding uses original workflow command and preserves plan values, not quality claims", async () => {
  const plan = { id: "plan-1", mode: "cn", version: 7, allowedCommands: ["ADD_PLAN_REVISION"], revisions: [{ thesis: "观点", target_shares: 100, currency: "CNY", budget_e6: 500000000, entry_min_e6: 8000000, entry_max_e6: 10000000, stop_price_e6: 7000000, take_price_e6: 12000000, max_slippage_bps: 20, evidenceIds: ["old"] }] };
  const h = harness((url) => {
    if (url === "/api/decision/session") return { ok: true, data: { csrfToken: "test-csrf" } };
    if (url.startsWith("/api/decision/plans/")) return { ok: true, data: { plan } };
    if (url === "/api/decision/cockpit/workflows") return { ok: true, data: { workflow: { id: "workflow-1" } } };
    if (url.startsWith("/api/decision/cockpit?")) return { ok: true, data: { snapshot: { selectedPlan: plan } } };
    return { ok: true, data: {} };
  });
  await h.bindManagedEvidence({ id: "evidence-ai", mode: "cn", state: "ACTIVE", qualityStatus: "AI_UNVERIFIED" }, plan.id);
  const request = h.requests.at(-1);
  const command = JSON.parse(request.body);
  assert.equal(request.url, "/api/decision/cockpit/commands");
  assert.equal(request.headers["If-Match"], 'W/"plan-1:7"');
  assert.equal(command.type, "ADD_PLAN_REVISION");
  assert.deepEqual(command.payload.revision.evidenceIds, ["old", "evidence-ai"]);
  assert.equal(command.payload.revision.budget, 500);
  assert.equal(command.payload.revision.entryMin, 8);
  assert.equal(command.payload.revision.takePrice, 12);
  assert.equal(command.payload.revision.qualityStatus, undefined);
  const requestCount = h.requests.length;
  await assert.rejects(h.bindManagedEvidence({ id: "revoked", state: "REVOKED" }, plan.id));
  assert.equal(h.requests.length, requestCount, "revoked evidence cannot start binding");
});

test("archive eligibility is terminal-only, blocked by holdings, and sends management CAS version", async () => {
  const h = harness((url) => url === "/api/decision/session"
    ? { ok: true, data: { csrfToken: "test-csrf" } }
    : { status: 409, ok: false, error: { code: "VERSION_CONFLICT", message: "changed" } });
  h.state.workspace = { account: { positions: [] } };
  const plan = { id: "plan-terminal", symbol: "600519", status: "CLOSED", archived: false, version: 5, managementVersion: 2 };
  h.state.managedPlans = [plan];
  assert.equal(h.archiveBlockedReason(plan), "");
  assert.match(h.archiveBlockedReason({ ...plan, status: "ACTIVE" }), /只有/);
  h.state.workspace.account.positions = [{ symbol: plan.symbol, shares: 100 }];
  assert.match(h.archiveBlockedReason(plan), /持仓/);
  h.state.workspace.account.positions = [];
  await h.act("plan-archive", { dataset: { id: plan.id } });
  await assert.rejects(h.submitManagement({ fields: { reason: "已复盘" } }));
  const request = h.requests.at(-1);
  assert.equal(request.headers["If-Match"], 'W/"plan-terminal:2"');
  assert.deepEqual(JSON.parse(request.body), { archived: true, reason: "已复盘" });
});

test("watch and evidence render escaped metadata and distinguish evidence validity from a holding", async () => {
  const attack = '"><img src=x onerror=alert(1)>';
  const evidence = { id: "evidence-1", mode: "cn", state: "ACTIVE", title: attack, summary: attack, sourceKind: "AI", sourceRef: attack, evidenceType: "RESEARCH", qualityStatus: "AI_UNVERIFIED", coverageBps: 8000, capturedAt: 1000, validUntil: 2000, version: 0, payload: { source: attack }, linkedPlans: [{ id: attack, symbol: attack, status: "READY", revisionNo: 1 }] };
  const h = harness((url) => {
    if (url.startsWith("/api/workbench/watchlist?")) return { ok: true, data: { groups: [attack], tags: [attack], items: [{ id: "watch:cn:600519", mode: "cn", symbol: "600519", groupName: attack, tags: [attack], notes: attack }] } };
    if (url.startsWith("/api/research/quote?")) return { ok: true, data: { name: attack, quality: "UNAVAILABLE", source: attack } };
    if (url.startsWith("/api/decision/manage/plans?")) return { ok: true, data: { items: [{ id: "plan-1", status: "DRAFT", symbol: attack, thesis: attack }] } };
    return { ok: true, data: { items: [evidence], evidence } };
  });
  await h.renderWatch();
  assert.doesNotMatch(h.node("#pageContent").innerHTML, /<img/);
  assert.match(h.node("#pageContent").innerHTML, /&lt;img/);
  h.state.watchView = "evidence";
  await h.renderWatch();
  assert.doesNotMatch(h.node("#pageContent").innerHTML, /<img|持仓中/);
  assert.match(h.node("#pageContent").innerHTML, />有效</);
  assert.match(h.node("#pageContent").innerHTML, /AI 意见 · 未独立核验/);
  await h.act("evidence-detail", { dataset: { id: evidence.id } });
  assert.doesNotMatch(h.node("#managementBody").innerHTML, /<img|持仓中/);
  assert.match(h.node("#managementBody").innerHTML, /&lt;img/);
});

test("draft cancellation is explicit and uses the existing transition command", async () => {
  const h = harness((url) => url === "/api/decision/session"
    ? { ok: true, data: { csrfToken: "test-csrf" } }
    : { status: 409, ok: false, error: { code: "VERSION_CONFLICT", message: "changed" } });
  h.state.plan = { id: "plan-draft", symbol: "600519", status: "DRAFT", version: 2, allowedCommands: ["TRANSITION_PLAN"] };
  h.state.run = { id: "workflow-original" };
  await h.act("plan-cancel", {});
  assert.equal(h.requests.length, 0, "opening cancellation dialog must not mutate");
  await assert.rejects(h.submitManagement({ fields: { reason: "原假设已失效" } }));
  const request = h.requests.at(-1);
  const command = JSON.parse(request.body);
  assert.equal(request.url, "/api/decision/cockpit/commands");
  assert.equal(request.headers["If-Match"], 'W/"plan-draft:2"');
  assert.equal(command.workflowId, "workflow-original");
  assert.equal(command.type, "TRANSITION_PLAN");
  assert.deepEqual(command.payload, { toState: "CANCELLED", reason: "原假设已失效" });
});

test("pending submits block duplicate operations while preserving risk draft on failure", async () => {
  let release;
  const response = new Promise((resolve) => { release = resolve; });
  const h = harness((url) => url === "/api/decision/session"
    ? { ok: true, data: { csrfToken: "test-csrf" } }
    : response);
  h.state.riskPolicy = { id: "risk:cn", version: 0 };
  h.state.tab = "risk";
  const fields = { maxGrossExposureBps: "80", maxPositionBps: "25", maxMarketBps: "60", maxCurrencyBps: "60", minCashBps: "10", maxPlannedLossBps: "2", reason: "调整" };
  const event = { preventDefault() {}, target: { id: "riskPolicyForm", fields, querySelector: () => ({ disabled: false }) } };
  const first = h.listeners.get("submit")(event);
  await h.listeners.get("submit")(event);
  release({ status: 409, ok: false, error: { code: "POLICY_CHANGE_BLOCKED", message: "先释放预览" } });
  await first;
  assert.equal(h.requests.filter((request) => request.method === "POST").length, 1);
  assert.match(h.node("#riskPolicyError").textContent, /先释放预览/);
  assert.equal(fields.reason, "调整");
});

test("evidence pagination exposes total and previous/next pages while retaining empty filters", async () => {
  const h = harness((url) => {
    const offset = Number(new URL(url, "http://local").searchParams.get("offset") || 0);
    return { ok: true, data: { items: [], total: 205, limit: 100, offset, nextOffset: offset < 200 ? offset + 100 : null } };
  });
  h.state.tab = "watch";
  h.state.watchView = "evidence";
  await h.renderWatch();
  assert.match(h.node("#pageContent").innerHTML, /共 205 条/);
  assert.match(h.node("#pageContent").innerHTML, /evidenceFilterForm/);
  assert.match(h.node("#pageContent").innerHTML, /上一页/);
  assert.match(h.node("#pageContent").innerHTML, /下一页/);
  await h.act("management-page", { dataset: { kind: "evidence", direction: "next" } });
  assert.equal(new URL(h.requests.at(-1).url, "http://local").searchParams.get("offset"), "100");
  await h.act("management-page", { dataset: { kind: "evidence", direction: "previous" } });
  assert.equal(new URL(h.requests.at(-1).url, "http://local").searchParams.get("offset"), "0");
});

test("plan pagination requests another page but keeps selection sourced from workflow snapshot", async () => {
  const h = harness((url) => {
    const offset = Number(new URL(url, "http://local").searchParams.get("offset") || 0);
    const plan = { id: offset ? "plan-page-2" : "plan-page-1", symbol: "600519", mode: "cn", status: "DRAFT", currentRevisionNo: 1, version: 0, revisions: [{ revision_no: 1, thesis: "快照观点" }], allowedCommands: ["ADD_PLAN_REVISION"] };
    if (url.startsWith("/api/decision/manage/plans?")) return { ok: true, data: { items: [plan], total: 101, offset, limit: 100, nextOffset: offset ? null : 100 } };
    if (url.startsWith("/api/decision/plans/")) return { ok: true, data: { plan: { ...plan, id: url.endsWith("plan-page-2") ? "plan-page-2" : "plan-page-1" } } };
    if (url === "/api/decision/session") return { ok: true, data: { csrfToken: "csrf" } };
    if (url === "/api/decision/cockpit/workflows") return { ok: true, data: { workflow: { id: "workflow" } } };
    if (url.startsWith("/api/decision/cockpit?")) return { ok: true, data: { snapshot: { selectedPlan: { ...plan, id: new URL(url, "http://local").searchParams.get("planId") } } } };
    return { ok: true, data: {} };
  });
  h.state.tab = "sim";
  h.state.workspace = { account: { positions: [] } };
  await h.renderCockpit();
  assert.match(h.node("#decisionPlanList").adjacentHTML || "", /共 101 条/);
  await h.act("management-page", { dataset: { kind: "plans", direction: "next" } });
  const listing = h.requests.filter((request) => request.url.startsWith("/api/decision/manage/plans?")).at(-1);
  assert.equal(new URL(listing.url, "http://local").searchParams.get("offset"), "100");
  assert.equal(h.state.plan.id, "plan-page-2");
  assert.match(h.requests.at(-1).url, /\/api\/decision\/cockpit\?/);
  assert.deepEqual(Array.from(h.state.plan.allowedCommands), ["ADD_PLAN_REVISION"]);
});

test("filter submissions and market switches reset management page offsets", async () => {
  const h = harness(() => ({ ok: true, data: { items: [], total: 0, limit: 100, offset: 0, nextOffset: null } }));
  h.state.tab = "watch";
  h.state.watchView = "evidence";
  h.state.evidenceOffset = 100;
  await h.listeners.get("submit")({ preventDefault() {}, target: { id: "evidenceFilterForm", fields: { q: "新查询", sourceKind: "AI", state: "ALL" }, querySelector: () => ({ disabled: false }) } });
  assert.equal(h.state.evidenceOffset, 0);
  assert.equal(new URL(h.requests.at(-1).url, "http://local").searchParams.get("offset"), "0");
  h.state.planOffset = 200;
  h.state.tab = "sim";
  h.state.workspace = { account: { positions: [] } };
  await h.listeners.get("submit")({ preventDefault() {}, target: { id: "planFilterForm", fields: { q: "观点", status: "DRAFT", archived: "all" }, querySelector: () => ({ disabled: false }) } });
  assert.equal(h.state.planOffset, 0);
  h.state.evidenceOffset = 100;
  h.state.planOffset = 100;
  await h.listeners.get("click")({ target: { closest: (selector) => selector === "#modeSwitch [data-mode]" ? { dataset: { mode: "hk" } } : null } });
  assert.equal(h.state.evidenceOffset, 0);
  assert.equal(h.state.planOffset, 0);
});

test("out-of-order evidence page responses cannot replace newer page or another market", async () => {
  const replies = [];
  const h = harness(() => new Promise((resolve) => replies.push(resolve)));
  h.state.tab = "watch";
  h.state.watchView = "evidence";
  const oldPage = h.renderWatch();
  h.state.evidenceOffset = 100;
  const newPage = h.renderWatch();
  replies[1]({ ok: true, data: { items: [], total: 101, offset: 100, limit: 100, nextOffset: null } });
  await newPage;
  const latest = h.node("#pageContent").innerHTML;
  assert.match(latest, /共 101 条/);
  replies[0]({ ok: true, data: { items: [], total: 999, offset: 0, limit: 100, nextOffset: 100 } });
  await oldPage;
  assert.equal(h.node("#pageContent").innerHTML, latest);
  const oldMarket = h.renderWatch();
  h.state.mode = "hk";
  replies[2]({ ok: true, data: { items: [], total: 888, offset: 100, limit: 100, nextOffset: null } });
  await oldMarket;
  assert.equal(h.node("#pageContent").innerHTML, latest);
});

test("a late plan page is ignored before it can load a different workflow", async () => {
  const replies = [];
  const h = harness((url) => {
    if (!url.startsWith("/api/decision/manage/plans?")) throw new Error("stale listing started workflow loading");
    return new Promise((resolve) => replies.push(resolve));
  });
  h.state.tab = "sim";
  h.state.workspace = { account: { positions: [] } };
  const oldPage = h.renderCockpit();
  h.state.planOffset = 100;
  const newPage = h.renderCockpit();
  replies[1]({ ok: true, data: { items: [], total: 101, offset: 100, limit: 100, nextOffset: null } });
  await newPage;
  replies[0]({ ok: true, data: { items: [{ id: "old-plan", mode: "cn" }], total: 999, offset: 0, limit: 100, nextOffset: 100 } });
  await oldPage;
  assert.equal(h.requests.length, 2, "stale listings must not launch plan/workflow loading");
  assert.equal(h.state.plan, null);
});

test("a late workflow snapshot cannot overwrite the selection from a newer plan page", async () => {
  let replyOldSnapshot;
  const oldSnapshot = new Promise((resolve) => { replyOldSnapshot = resolve; });
  let oldSnapshotRequested;
  const oldSnapshotStarted = new Promise((resolve) => { oldSnapshotRequested = resolve; });
  const makePlan = (id) => ({ id, symbol: "600519", mode: "cn", status: "DRAFT", currentRevisionNo: 1, version: 0, revisions: [{ revision_no: 1, thesis: id }], allowedCommands: ["ADD_PLAN_REVISION"] });
  const h = harness((url) => {
    if (url.startsWith("/api/decision/manage/plans?")) {
      const offset = Number(new URL(url, "http://local").searchParams.get("offset") || 0);
      return { ok: true, data: { items: [makePlan(offset ? "new-plan" : "old-plan")], total: 101, offset, limit: 100, nextOffset: offset ? null : 100 } };
    }
    if (url.startsWith("/api/decision/plans/")) return { ok: true, data: { plan: makePlan(url.split("/").at(-1)) } };
    if (url === "/api/decision/session") return { ok: true, data: { csrfToken: "csrf" } };
    if (url === "/api/decision/cockpit/workflows") return { ok: true, data: { workflow: { id: "workflow" } } };
    if (url.startsWith("/api/decision/cockpit?")) {
      const id = new URL(url, "http://local").searchParams.get("planId");
      if (id === "old-plan") { oldSnapshotRequested(); return oldSnapshot; }
      return { ok: true, data: { snapshot: { selectedPlan: makePlan(id) } } };
    }
    return { ok: true, data: {} };
  });
  h.state.tab = "sim";
  h.state.workspace = { account: { positions: [] } };
  const oldRender = h.renderCockpit();
  await oldSnapshotStarted;
  h.state.planOffset = 100;
  await h.renderCockpit();
  assert.equal(h.state.plan.id, "new-plan");
  const latest = h.node("#pageContent").innerHTML;
  replyOldSnapshot({ ok: true, data: { snapshot: { selectedPlan: makePlan("old-plan") } } });
  await oldRender;
  assert.equal(h.state.plan.id, "new-plan");
  assert.equal(h.node("#pageContent").innerHTML, latest);
});

test("out-of-order risk responses cannot replace the policy for the current market or page", async () => {
  const replies = [];
  const h = harness(() => new Promise((resolve) => replies.push(resolve)));
  const policy = { maxGrossExposureBps: 8000, maxPositionBps: 2500, maxMarketBps: 6000, maxCurrencyBps: 6000, minCashBps: 1000, maxPlannedLossBps: 200 };
  h.state.tab = "risk";
  h.state.workspace = { account: { positions: [], cash: 100000, version: 0 } };
  const oldMarket = h.renderRisk();
  h.state.mode = "hk";
  const newMarket = h.renderRisk();
  replies[1]({ ok: true, data: { policy: { id: "risk:hk", version: 1, policy, history: [] } } });
  await newMarket;
  const latest = h.node("#pageContent").innerHTML;
  replies[0]({ ok: true, data: { policy: { id: "risk:cn", version: 9, policy, history: [] } } });
  await oldMarket;
  assert.equal(h.state.riskPolicy.id, "risk:hk");
  assert.equal(h.node("#pageContent").innerHTML, latest);
  const oldPage = h.renderRisk();
  h.state.tab = "watch";
  replies[2]({ ok: true, data: { policy: { id: "risk:hk", version: 2, policy, history: [] } } });
  await oldPage;
  assert.equal(h.state.riskPolicy.version, 1);
  assert.equal(h.node("#pageContent").innerHTML, latest);
});

test("risk submits reject stale market entities and submissions from a different page", async () => {
  const h = harness();
  h.state.tab = "risk";
  h.state.mode = "hk";
  h.state.riskPolicy = { id: "risk:cn", version: 3 };
  const fields = { maxGrossExposureBps: "80", maxPositionBps: "25", maxMarketBps: "60", maxCurrencyBps: "60", minCashBps: "10", maxPlannedLossBps: "2", reason: "调整" };
  const event = { preventDefault() {}, target: { id: "riskPolicyForm", fields, querySelector: () => ({ disabled: false }) } };
  await h.listeners.get("submit")(event);
  assert.equal(h.requests.length, 0, "a CN policy must never be submitted as HK");
  assert.match(h.node("#riskPolicyError").textContent, /当前市场|当前页面/);
  h.state.riskPolicy = { id: "risk:hk", version: 1 };
  h.state.tab = "sim";
  await h.listeners.get("submit")(event);
  assert.equal(h.requests.length, 0, "a detached risk form cannot mutate another page");
});

test("evidence source filters always include MODEL even when the current page has no model evidence", async () => {
  const h = harness(() => ({ ok: true, data: { items: [], total: 0, offset: 0, limit: 100, nextOffset: null } }));
  h.state.tab = "watch";
  h.state.watchView = "evidence";
  await h.renderWatch();
  for (const sourceKind of ["MODEL", "BRIDGE", "USER", "MANUAL"])
    assert.ok(h.node("#pageContent").innerHTML.includes(`value="${sourceKind}"`), sourceKind);
});

test("restoring an archived plan does not apply archive-only holding gates or cross-market symbol collisions", () => {
  const h = harness();
  h.state.workspace = { account: { positions: [{ market: "HK", symbol: "600519", shares: 100 }] } };
  const plan = { id: "plan-1", market: "CN", symbol: "600519", status: "CLOSED", archived: false };
  assert.equal(h.archiveBlockedReason(plan), "", "a different market with the same symbol is not this position");
  h.state.workspace.account.positions = [{ market: "CN", symbol: "600519", shares: 100 }];
  assert.match(h.archiveBlockedReason(plan), /持仓/);
  assert.equal(h.archiveBlockedReason({ ...plan, archived: true, executions: [{ status: "PREVIEWED" }] }), "", "restoration only changes list visibility");
});

test("native plan revision removes unchecked evidence while preserving budget/entry/take and failed drafts", async () => {
  const h = harness((url) => {
    if (url.startsWith("/api/decision/manage/evidence/")) return { ok: true, data: { evidence: { id: url.split("/").at(-1), title: "研究依据", state: url.endsWith("stale") ? "EXPIRED" : "ACTIVE", qualityStatus: "AI_UNVERIFIED" } } };
    if (url === "/api/decision/session") return { ok: true, data: { csrfToken: "csrf" } };
    return { status: 409, ok: false, error: { code: "VERSION_CONFLICT", message: "changed" } };
  });
  h.state.plan = { id: "plan-revise", symbol: "600519", mode: "cn", status: "DRAFT", version: 7, allowedCommands: ["ADD_PLAN_REVISION"], revisions: [{ thesis: "原观点", target_shares: 100, currency: "CNY", budget_e6: 500000000, entry_min_e6: 8000000, entry_max_e6: 10000000, stop_price_e6: 7000000, take_price_e6: 12000000, max_slippage_bps: 20, evidenceIds: ["valid", "stale"] }] };
  h.state.run = { id: "workflow-original" };
  await h.act("revise", {});
  const body = h.node("#managementBody").innerHTML;
  assert.match(body, /type="checkbox"/);
  assert.match(body, /name="evidenceIds"/);
  assert.match(body, /value="stale"/);
  assert.equal(h.node("#managementDialog").open, true);
  const fields = { thesis: "修订观点", shares: "200", stopPrice: "6.5", maxSlippageBps: "30", evidenceIds: ["valid"], reason: "移除失效依据" };
  await h.listeners.get("submit")({ preventDefault() {}, target: { id: "managementForm", fields, querySelector: () => ({ disabled: false }) } });
  const request = h.requests.at(-1);
  const command = JSON.parse(request.body);
  assert.equal(command.type, "ADD_PLAN_REVISION");
  assert.equal(request.headers["If-Match"], 'W/"plan-revise:7"');
  assert.equal(command.workflowId, "workflow-original");
  assert.deepEqual(command.payload.revision.evidenceIds, ["valid"]);
  assert.equal(command.payload.revision.thesis, "修订观点");
  assert.equal(command.payload.revision.targetShares, 200);
  assert.equal(command.payload.revision.stopPrice, 6.5);
  assert.equal(command.payload.revision.maxSlippageBps, 30);
  assert.equal(command.payload.revision.budget, 500);
  assert.equal(command.payload.revision.entryMin, 8);
  assert.equal(command.payload.revision.entryMax, 10);
  assert.equal(command.payload.revision.takePrice, 12);
  assert.equal(command.payload.revision.changeReason, "移除失效依据");
  assert.equal(h.node("#managementBody").innerHTML, body);
  assert.equal(h.node("#managementDialog").open, true);
  assert.equal(fields.thesis, "修订观点");
  assert.match(h.node("#managementError").textContent, /版本已变化/);
  assert.deepEqual(Array.from(h.state.plan.revisions[0].evidenceIds), ["valid", "stale"], "historical revisions are never edited");
});

test("evidence binding includes a selected older plan outside the recent candidate page without claiming global absence", async () => {
  const h = harness((url) => url.startsWith("/api/decision/manage/evidence/")
    ? { ok: true, data: { evidence: { id: "evidence-1", mode: "cn", state: "ACTIVE", title: "证据", qualityStatus: "AI_UNVERIFIED", linkedPlans: [] } } }
    : { ok: true, data: { items: [{ id: "terminal", mode: "cn", status: "CLOSED" }], total: 101, limit: 100, offset: 0, nextOffset: 100 } });
  h.state.plan = { id: "older-draft", mode: "cn", symbol: "600519", status: "DRAFT", allowedCommands: ["ADD_PLAN_REVISION"], revisions: [{ thesis: "较早观点" }] };
  await h.act("evidence-detail", { dataset: { id: "evidence-1" } });
  assert.match(h.node("#managementBody").innerHTML, /value="older-draft"/);
  assert.match(h.node("#managementBody").innerHTML, /驾驶舱搜索并选择/);
  assert.equal(h.node("#managementSave").disabled, false);
  h.state.plan.mode = "hk";
  await h.act("evidence-detail", { dataset: { id: "evidence-1" } });
  assert.doesNotMatch(h.node("#managementBody").innerHTML, /value="older-draft"/);
  assert.match(h.node("#managementBody").innerHTML, /最近候选/);
  assert.equal(h.node("#managementSave").disabled, true);
});
