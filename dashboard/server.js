"use strict";
const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
if (
  require.main === module &&
  fs.existsSync(path.resolve(__dirname, "../.env"))
)
  process.loadEnvFile(path.resolve(__dirname, "../.env"));
const { withWorkbenchRuntime, listenLocal } = require("./lib/workbench-runtime");
const { createDecisionLedger } = require("./lib/decision-ledger");
const { createPaperTrading } = require("./lib/paper-trading");
const { createDecisionWorkflow } = require("./lib/decision-workflow");
const { createDecisionQueue } = require("./lib/decision-queue");
const { createMarketService } = require("./lib/market-service");
const { readPlanQuotes } = require("./lib/market-read-control");
const { createMarketDataStore } = require("./lib/market-data-store");
const { createMarketDataCenter } = require("./lib/market-data-center");
const { registerMarketDataRoutes } = require("./server/routes/market-data");
const { createResearchTasks } = require("./lib/v5-tasks");
const { runExperiment } = require("./lib/v5-experiments");
const { registerV5Routes } = require("./server/routes/v5");
const { createShadowDesk } = require("./lib/shadow-desk");
const { createShadowLedger } = require("./lib/shadow-ledger");
const { registerShadowRoutes } = require("./server/routes/shadow");
const { createMandateDesk } = require("./lib/mandate-desk");
const { createMandateModel } = require("./lib/mandate-model");
const { registerMandateRoutes } = require("./server/routes/mandate");
const {createAutopilotDesk}=require("./lib/autopilot-desk");
const {createAutopilotMarket}=require("./lib/autopilot-market");
const {tradingSession}=require("./lib/autopilot-calendar");
const {registerAutopilotRoutes}=require("./server/routes/autopilot");
const {createProfitLab}=require("./lib/profit-lab");
const {registerProfitRoutes}=require("./server/routes/profit");
const { registerFusionRoutes } = require("./server/routes/fusion");
const systemVersion = require("./package.json").version;
const { isAstra } = require("./lib/astra-responses");
const { createAiProvider, createSecretRedactor } = require("./lib/ai-provider");
const { registerAiResearchRoutes } = require("./server/routes/ai-research");
const { registerDecisionManagementRoutes, parseManagementIfMatch, managementIdempotencyKey } = require("./server/routes/decision-management");
const { createWatchlistStore } = require("./lib/watchlist-store");
const { createBridgeRuntime } = require("./lib/bridge-runtime");
const { createBridgeJobStore } = require("./lib/bridge-job-store");
const {
  createDecisionMutationGuard,
  createDecisionSessionBootstrap,
} = require("./lib/decision-mutation-guard");
const {
  registerDecisionRoutes,
  sendDecisionError,
} = require("./server/routes/decision");
const {
  registerPaperTradingRoutes,
  buildTrustedPaperOrderInput,
  collectValuationInputs,
} = require("./server/routes/paper");
const { registerBridgeRoutes } = require("./server/routes/bridge");
const backtest = require("./lib/backtest-engine");
const {
  parseTdxFormula,
  parseTongdaxinLanguage,
} = require("./lib/tdx-language");
const { evaluateTdxFormula } = require("./lib/tdx-runtime");

function createSystem(options = {}) {
  const dataMode = options.dataMode || process.env.APAC_DATA_MODE || "demo";
  if (!["demo", "live"].includes(dataMode))
    throw new Error("APAC_DATA_MODE must be demo or live");
  const dataRoot = path.resolve(
    options.dataRoot ||
      (process.env.APAC_DATA_ROOT
        ? path.join(process.env.APAC_DATA_ROOT, dataMode)
        : path.join(__dirname, "data", dataMode)),
  );
  return withWorkbenchRuntime(dataRoot, scope => buildSystem(scope, options, dataRoot, dataMode));
}
function buildSystem(scope, options, dataRoot, dataMode) {
  const root = path.resolve(__dirname, "..");
  const dbPath = path.join(dataRoot, "paper_trading.db");
  const paperConnection = () => scope.database("paper_trading.db");
  const ledger = createDecisionLedger({ dbPath, db:paperConnection() });
  const paper = createPaperTrading({
    dbPath,
    db:paperConnection(),
    decisionParticipant: ledger.createPaperParticipant(),
    confirmationTtlMs: 5000,
    maxQuoteAgeMs: 5000,
    maxFxAgeMs: 60000,
  });
  const queue = createDecisionQueue({ dbPath, db:paperConnection() });
  const market = options.marketService || createMarketService({
    dataMode, now: options.marketDataNow, fetch: options.marketDataFetch,
  });
  if (!options.marketService) scope.onStop(market.close);
  const marketDataEnabled = options.marketDataEnabled ?? process.env.APAC_MARKET_DATA_CENTER !== "0";
  const researchDb = marketDataEnabled ? scope.database("market_data.db") : null;
  const marketData = researchDb ? createMarketDataCenter({
    dataMode, now: options.marketDataNow, market,
    store: createMarketDataStore({db: researchDb, dataMode, now: options.marketDataNow}),
    atomic: (fn) => researchDb.transaction(fn).immediate(),
  }) : null;
  if (marketData) scope.onStop(marketData.drain);
  // The independent fusion session must not inherit the ordinary workbench's
  // environment or a previous vendor when this profile is absent or invalid.
  const isolated = options.fusionSession === true;
  const readOnly = isolated && dataMode === "demo";
  const autopilotEnabled = marketDataEnabled && (options.autopilotEnabled ?? process.env.APAC_AUTOPILOT !== "0");
  let aiConfig = options.aiConfig;
  let fusionPolicy;
  if (isolated) {
    // Bind scheduling to the same pinned adapter that will dispatch. Neither a
    // generic autoTick nor a supplied model may opt a fusion session in.
    const profile = dataMode === "live" && isAstra(aiConfig) ? aiConfig : undefined;
    const autopilotModel = createMandateModel({
      config: profile, now: options.autopilotNow, fetch: options.autopilotFetch,
    });
    const configured = autopilotModel.status().configured;
    aiConfig = configured ? profile : { enabled: false };
    const autopilotAutoTick = options.fusionAutopilot === true && autopilotEnabled === true && configured;
    options = { ...options, legacy: false, shadowAutoTick: false, mandateAutoTick: false,
      autopilotModel, autopilotAutoTick, profitModel: undefined, profitAutoTick: false };
    fusionPolicy = { readOnly, backgroundScheduling: autopilotAutoTick,
      ...(autopilotAutoTick ? { scheduledDesks: ["autopilot"] } : {}) };
  }
  const ai = createAiProvider({ config: aiConfig, fetch: options.aiFetch });
  const secretValues = Object.entries(process.env)
    .filter(([key]) => /(?:API_KEY|TUSHARE_TOKEN|ALLTICK_TOKEN)$/.test(key))
    .map(([, value]) => value);
  const redact = createSecretRedactor([
    ...secretValues,
    options.aiConfig?.apiKey,
  ]);
  const jobStore = createBridgeJobStore({
    dbPath: path.join(dataRoot, "bridge_runtime.db"),
    db:scope.database("bridge_runtime.db"),
  });
  const tasksDb = marketData ? scope.database("research_tasks.db") : null;
  const researchTasks = tasksDb ? createResearchTasks({db:tasksDb,dataMode,ai,runExperiment,redact}) : null;
  if (researchTasks) scope.onStop(researchTasks.shutdown);
  const pythonExe = require("./lib/runtime-paths").resolvePython(root);
  const runtime = createBridgeRuntime({
    pythonExe,
    cwd: root,
    workerCount: 2,
    maxQueue: 40,
    readyTimeoutMs: 20000,
    buildEnv: () => ({
      ...process.env,
      ...(isolated ? { PYTHON_DOTENV_DISABLED: "1" } : {}),
      PYTHONPATH: path.join(root, "src"),
      PYTHONUTF8: "1",
      PYTHONIOENCODING: "utf-8",
      APAC_MCP_PROVIDER: dataMode === "demo" ? "mock" : "live",
    }),
  });
  let bridgeRoutes;
  scope.onStop(async () => {
    try { await runtime.shutdown("system shutdown"); }
    finally { await bridgeRoutes?.drain(); }
  });
  const providers = {
    paperTrading: paper,
    quoteProvider: market.quote,
    fxProvider: market.fx,
    instrumentProvider: market.instrument,
    initialCashProvider: () => 100000,
  };
  const workflow = createDecisionWorkflow({
    decisionLedger: ledger,
    bridgeJobStore: jobStore,
    ...providers,
    buildTrustedPaperOrderInput,
    collectValuationInputs,
  });
  const userStore = scope.database("workspace.db");
  userStore.pragma("journal_mode = WAL");
  userStore.exec(
    "CREATE TABLE IF NOT EXISTS watchlist(mode TEXT NOT NULL,symbol TEXT NOT NULL,created_at INTEGER NOT NULL,PRIMARY KEY(mode,symbol)); CREATE TABLE IF NOT EXISTS workspace_notes(id TEXT PRIMARY KEY,kind TEXT NOT NULL,content TEXT NOT NULL,created_at INTEGER NOT NULL)",
  );
  const watchlist = createWatchlistStore({ db: userStore });
  const apDb=autopilotEnabled?scope.database("autopilot_accounts_v1.db"):null;
  const apFeedDb=autopilotEnabled?scope.database("autopilot_market_v1.db"):null;
  const apFeed=apFeedDb?createAutopilotMarket({db:apFeedDb,dataMode,market,now:options.autopilotNow}):null;
  if (apFeed) scope.onStop(apFeed.close);
  const autopilotDesk=apDb?createAutopilotDesk({db:apDb,dataMode,read:apFeed.read,readCached:apFeed.cached,
    model:options.autopilotModel??createMandateModel({config:aiConfig,now:options.autopilotNow,fetch:options.autopilotFetch}),
    now:options.autopilotNow,calendar:tradingSession,autoTick:options.autopilotAutoTick}):null;
  if (autopilotDesk) scope.onStop(autopilotDesk.close);
  const profitLab=autopilotDesk&&(options.profitEnabled??process.env.APAC_PROFIT_LAB!=="0")?
    createProfitLab({db:scope.database("profit_lab_v1.db"),dataMode,market,accounts:autopilotDesk.list,
      now:options.autopilotNow,autoTick:options.profitAutoTick??options.autopilotAutoTick??true,
      model:options.profitModel??createMandateModel({config:aiConfig,now:options.autopilotNow,fetch:options.autopilotFetch})}):null;
  if(profitLab)scope.onStop(profitLab.close);
  const mandateEnabled=!!marketData && (options.mandateEnabled ?? process.env.APAC_GOAL_MANDATE_V1 !== "0");
  const mandateDb=mandateEnabled?scope.database("goal_mandates_v1.db"):null;
  const mandateDesk=mandateDb?createMandateDesk({db:mandateDb,dataMode,
    model:createMandateModel({config:aiConfig,fetch:options.mandateFetch,now:options.mandateNow}),
    sync:(mode,symbol,key)=>marketData.mutate("sync",{mode,symbol,kind:"history"},key),
    now:options.mandateNow,autoTick:options.mandateAutoTick}):null;
  if (mandateDesk) scope.onStop(mandateDesk.close);
  const shadowEnabled = !!marketData && (options.shadowEnabled ?? process.env.APAC_SHADOW_DESK_V1 !== "0");
  const shadowDb = shadowEnabled ? scope.database("shadow_v1.db") : null;
  const shadowDesk = shadowDb ? createShadowDesk({db:shadowDb,dataMode,ledger:createShadowLedger({db:shadowDb,dataMode}),
    members:mode=>watchlist.list({mode}).items.map(({symbol})=>({symbol})),
    sync:(mode,symbol,key)=>marketData.mutate("sync",{mode,symbol,kind:"history"},key),
    candidates:(mode,symbol,at)=>researchTasks.shadowCandidates(mode,symbol,at),getInputs:researchTasks.getInputs,
    now:options.shadowNow,autoTick:options.shadowAutoTick}) : null;
  if (shadowDesk) scope.onStop(shadowDesk.close);
  const legacyEnabled = options.legacy !== false;
  const listener = express();
  listener.disable("x-powered-by");
  const app = scope.routes(listener);
  const responses = new Set();
  scope.onStop(() => {
    for (const res of responses) {
      if (res.getHeader("Content-Type")?.startsWith("text/event-stream")) {
        const socket = res.socket;
        res.end(() => socket?.end());
      }
    }
  });
  app.use((req, res, next) => {
    if (scope.closing) return res.status(503).json({ok:false,error:{code:"WORKBENCH_STOPPING"}});
    responses.add(res);
    res.once("close", () => responses.delete(res));
    next();
  });
  app.use(express.json({ limit: "256kb" }));
  const sessionToken =
    (!isolated && process.env.PIPIXIA_SESSION_TOKEN) || crypto.randomBytes(32).toString("hex");
  const csrfToken =
    (!isolated && process.env.PIPIXIA_DECISION_CSRF_TOKEN) || crypto.randomBytes(32).toString("hex");
  // Browsers share cookies between ports on the same host. The isolated demo
  // must not overwrite the session belonging to the user's original workbench.
  const cookieName = isolated ? "apac_fusion_session_" + options.port
    : options.autopilotPreviewSession === true && dataMode === "demo"
    ? "apac_autopilot_preview_session_"+(Number.isInteger(options.port)?options.port:0) : "pipixia_session";
  const guardOptions = (req) => ({
    host: "127.0.0.1",
    port: req.socket.localPort,
    sessionToken,
    csrfToken,
    cookieName,
    protectReads: true,
    bearerToken: isolated ? "" : process.env.PIPIXIA_DECISION_API_TOKEN || "",
  });
  const guard = (req, res, next) =>
    createDecisionMutationGuard(guardOptions(req))(req, res, next);
  const sessionBootstrap = (req, res) =>
    createDecisionSessionBootstrap(guardOptions(req))(req, res);
  const interactive = (req, res, next) =>
    req.decisionActor?.auth === "SESSION"
      ? next()
      : res.status(403).json({
          ok: false,
          error: {
            code: "INTERACTIVE_SESSION_REQUIRED",
            message: "请在本机网页中操作",
          },
        });
  const wrap = (handler) => async (req, res, next) => {
    try {
      await handler(req, res, next);
    } catch (error) {
      sendDecisionError(res, error);
    }
  };
  app.use((req, res, next) => {
    const expected = `127.0.0.1:${req.socket.localPort}`;
    if (req.headers.host !== expected)
      return res.status(403).json({
        ok: false,
        error: {
          code: "HOST_REJECTED",
          message: "请通过本机 127.0.0.1 地址访问",
        },
      });
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "SAMEORIGIN");
    res.setHeader(
      "Content-Security-Policy",
      "frame-ancestors 'self'; object-src 'none'; base-uri 'self'",
    );
    res.setHeader("Referrer-Policy", "same-origin");
    if (req.path.startsWith("/api/"))
      res.setHeader("Cache-Control", "no-store");
    next();
  });
  app.get(["/", "/fusion.html", "/workbench.html", "/autopilot.html", "/profit.html"], (req, res) => {
    if (req.headers["sec-fetch-site"] === "cross-site")
      return res.status(403).send("请直接打开本机地址");
    res.cookie(cookieName, sessionToken, {
      httpOnly: true,
      sameSite: "strict",
      path: "/",
    });
    const page = req.path === "/" ? "fusion.html" : path.basename(req.path).toLowerCase();
    res.sendFile(page, { root: path.join(__dirname, "public") });
  });
  app.get("/api/decision/session", sessionBootstrap);
  app.use("/api", guard);
  if (readOnly) app.use("/api", (req, res, next) => {
    if (["GET", "HEAD"].includes(req.method) || (req.method === "POST" && req.path === "/system/shutdown"))
      return next();
    res.status(403).json({ ok: false, error: {
      code: "FUSION_READ_ONLY", message: "独立演示实例仅供查看，不能写入数据或启动任务。",
    } });
  });
  app.use("/api", (req, res, next) => {
    const json = res.json.bind(res);
    res.json = (value) => json(redact(value));
    next();
  });
  app.use("/api", (req, res, next) =>
    req.decisionActor?.auth === "BEARER" &&
    !["GET", "HEAD"].includes(req.method) &&
    !req.path.startsWith("/decision/")
      ? res.status(403).json({
          ok: false,
          error: {
            code: "ACTOR_FORBIDDEN",
            message: "该接口需要本机交互会话",
          },
        })
      : next(),
  );
  app.use("/api/paper", interactive);
  registerPaperTradingRoutes(app, providers);
  for (const endpoint of [
    "/api/decision/risk-preflights/:id/paper-preview",
    "/api/decision/executions/:id/confirm",
  ])
    app.post(endpoint, interactive, (req, res) =>
      res.status(410).json({
        ok: false,
        error: {
          code: "COMMAND_ENDPOINT_REQUIRED",
          message: "旧确认协议已关闭，请使用新版驾驶舱的原子命令流程",
        },
      }),
    );
  registerDecisionRoutes(app, {
    decisionLedger: ledger,
    decisionWorkflow: workflow,
    ...providers,
    mutationGuard: guard,
    sessionBootstrap,
  });
  bridgeRoutes = registerBridgeRoutes(app, { bridgeRuntime: runtime, jobStore });
  scope.onStop(bridgeRoutes.stop);
  registerMarketDataRoutes(app, { center: marketData, interactive, dataMode });
  registerV5Routes(app, {marketData,tasks:researchTasks,ledger,paper,jobStore,interactive,dataMode});
  registerShadowRoutes(app,{desk:shadowDesk,dataMode,interactive});
  registerMandateRoutes(app,{desk:mandateDesk,dataMode,interactive});
  registerAutopilotRoutes(app,{desk:autopilotDesk,dataMode,interactive,fusionPolicy});
  registerProfitRoutes(app,{lab:profitLab,dataMode,interactive,fusionPolicy});
  registerFusionRoutes(app, { interactive });
  registerDecisionManagementRoutes(app, { ledger, interactive });
  registerAiResearchRoutes(app, {
    ai,
    market,
    store: userStore,
    ledger,
    interactive,
    redact,
  });

  function ensureAccount(mode) {
    return (
      paper.getSummary(`market-hub:${mode}`) ||
      paper.ensureAccount({
        accountId: `market-hub:${mode}`,
        initialCash: 100000,
        currency: "CNY",
      })
    );
  }
  function seedDemo() {
    if (dataMode !== "demo" || ledger.listPlans({ limit: 1 }).length) return;
    for (const item of [
      {
        mode: "cn",
        symbol: "600000",
        market: "CN",
        currency: "CNY",
        stop: 9.8,
      },
      { mode: "hk", symbol: "01810", market: "HK", currency: "HKD", stop: 30 },
    ]) {
      ensureAccount(item.mode);
      const evidence = ledger.registerEvidence({
        idempotencyKey: `demo-evidence-${item.mode}`,
        mode: item.mode,
        evidenceType: "RESEARCH",
        sourceKind: "USER",
        sourceRef: `demo:${item.symbol}`,
        title: "演示研究记录",
        summary: "用于体验完整决策流程；不代表真实市场判断。",
        qualityStatus: "FRESH",
        coverageBps: 10000,
        capturedAt: Date.now(),
        payload: { dataMode: "DEMO" },
      });
      ledger.createPlan({
        idempotencyKey: `demo-plan-${item.mode}`,
        mode: item.mode,
        accountAlias: `market-hub:${item.mode}`,
        market: item.market,
        symbol: item.symbol,
        side: "BUY",
        validUntil: Date.now() + 4 * 3600000,
        revision: {
          thesis: "示例草稿：先记录可验证观点，再预检风险并显式确认模拟成交。",
          targetShares: 100,
          currency: item.currency,
          stopPrice: item.stop,
          maxSlippageBps: 20,
          evidenceIds: [evidence.id],
        },
      });
    }
    queue.scan();
  }
  if (!readOnly) seedDemo();
  let scanning = false;
  let refreshingPrices;
  async function refreshPrices() {
    const plans = ledger
      .listPlans({ limit: 200 })
      .filter((plan) => !["CLOSED", "CANCELLED"].includes(plan.status));
    const quotes = await readPlanQuotes(plans, market.quote, () => scope.closing);
    if (!scope.closing) {
      queue.updatePrices(quotes);
      scanQueue();
    }
  }
  function scanQueue() {
    if (scanning) return;
    scanning = true;
    try {
      queue.scan();
    } finally {
      scanning = false;
    }
  }
  app.get("/api/health", (req, res) =>
    res.json({
      ok: true,
      data: {
        name: "皮皮虾 APAC 工作台",
        version: systemVersion,
        dataMode,
        fusionPolicy,
        startedAt: startedAt,
        bridge: runtime.snapshot(),
        marketReads: market.readStatus?.(),
        jobs: jobStore.snapshot(),
        database: "WAL",
        features: [
          ...(marketDataEnabled ? ["market-data-center","research-tasks","instrument-workspace","portfolio-replay"] : []),
          ...(shadowEnabled ? ["shadow-desk-v1"] : []),
          ...(mandateEnabled ? ["goal-mandate-v1"] : []),
          ...(autopilotEnabled ? ["autonomous-paper-v1"] : []),
          ...(profitLab ? ["adaptive-profit-lab-v1"] : []),
          "fusion-workbench-v1",
          "research",
          "backtest",
          "paper-v3",
          "cockpit-v2",
          "decision-queue",
          "evidence",
          "review",
          ...(legacyEnabled ? ["team", "knowledge", "legacy-research"] : []),
        ],
      },
    }),
  );
  app.post("/api/system/shutdown", interactive, (req, res) => {
    res.json({ ok: true, data: { stopping: true } });
    setImmediate(() =>
      app.locals
        .shutdown?.()
        .catch((error) => console.error("[Shutdown]", error.message)),
    );
  });
  app.get("/index.html", (req, res) => res.redirect("/"));
  if (!legacyEnabled) {
    app.get(["/advanced-research.html", "/team-discuss.html", "/knowledge-base.html"], (_req, res) =>
      res.status(410).type("html").send('<meta charset="utf-8"><p>此实例未启用兼容研究页。</p><a href="/">返回工作台</a>'));
  }
  app.get("/advanced-research.html", (req, res) => {
    const html = fs
      .readFileSync(path.join(__dirname, "public", "index.html"), "utf8")
      .replace(
        /https:\/\/cdn\.jsdelivr\.net\/npm\/echarts@5\/dist\/echarts\.min\.js/g,
        "/vendor/echarts.min.js",
      )
      .replace("<head>", '<head><script src="/js/local-session.js"></script>')
      .replace(
        "<body>",
        '<body><div style="position:fixed;bottom:0;left:0;right:0;z-index:9999;padding:9px 16px;background:#183336;color:#d2e8ec;font:12px system-ui">兼容研究视图 · 行情口径以各卡片来源为准 · <a style="color:#82d5ce" href="/">返回新版工作台与模拟决策驾驶舱 →</a></div>',
      );
    res.type("html").send(html);
  });
  app.get("/api/workbench/jobs", (req, res) =>
    res.json({ ok: true, data: { jobs: jobStore.listSucceededJobs(50) } }),
  );
  app.get(
    "/api/workspace",
    wrap(async (req, res) => {
      const mode = String(req.query.mode || "cn");
      if (!["cn", "hk", "jp", "kr", "fusion"].includes(mode))
        throw Object.assign(new Error("市场无效"), {
          code: "INVALID_ARGUMENT",
        });
      const accountMode = mode === "fusion" ? "cn" : mode;
      // Fusion reads only the last recorded account, including its persisted valuation.
      // The original workbench retains its automatic creation and mark-to-market flow.
      if (!isolated) {
        ensureAccount(accountMode);
        scanQueue();
      }
      const account = paper.getSummary(`market-hub:${accountMode}`);
      let valuation;
      if (!isolated) {
        const inputs = await collectValuationInputs({
          summary: account,
          mode: accountMode,
          quoteProvider: market.quote,
          fxProvider: market.fx,
        });
        valuation = paper.valueAccount(account.accountId, { ...inputs, persist: true });
      }
      const overview = await market.overview(mode);
      if (!isolated) {
        queue.updatePrices(overview.quotes);
        scanQueue();
      }
      res.json({
        ok: true,
        data: {
          mode,
          dataMode,
          market: overview,
          marketDataEnabled,
          account: isolated ? account : { ...paper.getSummary(account.accountId), valuation },
          fusionPolicy,
          plans: ledger.listPlans({
            ...(mode === "fusion" ? {} : { mode }),
            limit: 100,
          }),
          queue: queue.list({ mode }),
          analytics: ledger.getWeeklyAnalytics({
            ...(mode === "fusion" ? {} : { mode }),
          }),
          strategies: Object.entries(backtest.STRATEGY_TYPES).map(
            ([id, x]) => ({ id, label: x.label, defaults: x.defaults }),
          ),
          system: {
            version: systemVersion,
            bridge: runtime.snapshot(),
            jobs: jobStore.snapshot(),
            startedAt,
          },
        },
      });
    }),
  );
  app.get(
    "/api/research/quote",
    wrap(async (req, res) =>
      res.json({
        ok: true,
        data: await market.quote(
          req.query.mode || "cn",
          req.query.symbol || "600000",
        ),
      }),
    ),
  );
  app.get(
    "/api/research/history",
    wrap(async (req, res) =>
      res.json({
        ok: true,
        data: await market.history(
          req.query.mode || "cn",
          req.query.symbol || "600000",
        ),
      }),
    ),
  );
  app.get(
    "/api/research/news",
    wrap(async (req, res) =>
      res.json({
        ok: true,
        data: await runtime.run(
          "headlines",
          { region: "apac", limit: 12 },
          20000,
        ),
        dataMode,
      }),
    ),
  );
  app.post(
    "/api/research/backtest",
    interactive,
    wrap(async (req, res) => {
      const {
        mode = "cn",
        symbol = "600000",
        type = "ma_cross",
        params = {},
      } = req.body;
      const strategy = backtest.STRATEGY_TYPES[type];
      if (!strategy)
        throw Object.assign(new Error("策略类型无效"), {
          code: "INVALID_ARGUMENT",
        });
      const history = await market.history(mode, symbol);
      const bars = backtest.normalizeBars(history.bars);
      const signals = strategy.generate(bars, {
        ...strategy.defaults,
        ...params,
      });
      const testOptions = {
        initialCapital: 100000,
        ...req.body.options,
        market: mode,
        lotSize: market.markets[mode]?.lot || 100,
      };
      const result = backtest.runBacktest(bars, signals, testOptions);
      if (!result.ok)
        throw Object.assign(new Error(result.error), {
          code: "BACKTEST_FAILED",
        });
      const validation = backtest.walkForwardValidation(
        bars,
        type,
        { ...strategy.defaults, ...params },
        testOptions,
      );
      const id = "bt_" + crypto.randomUUID();
      userStore
        .prepare(
          "INSERT INTO workspace_notes(id,kind,content,created_at) VALUES(?,?,?,?)",
        )
        .run(
          id,
          "backtest",
          JSON.stringify({ mode, symbol, type, dataMode, result, validation }),
          Date.now(),
        );
      res.json({
        ok: true,
        data: {
          id,
          mode,
          symbol,
          type,
          dataMode,
          source: history.source,
          ...result,
          validation,
        },
      });
    }),
  );
  app.post(
    "/api/research/tdx",
    interactive,
    wrap(async (req, res) => {
      const formula = String(req.body.formula || "").trim();
      if (!formula || formula.length > 10000)
        throw Object.assign(new Error("公式长度无效"), {
          code: "INVALID_ARGUMENT",
        });
      const parsed = parseTongdaxinLanguage(formula);
      const history = await market.history(
        req.body.mode || "cn",
        req.body.symbol || "600000",
      );
      const evaluated = evaluateTdxFormula(formula, history.bars, {
        modeHint: req.body.mode || "cn",
      });
      if (!evaluated.ok)
        throw Object.assign(new Error(evaluated.error || "公式不可执行"), {
          code: "INVALID_FORMULA",
        });
      res.json({
        ok: true,
        data: { parsed, evaluated, dataMode, source: history.source },
      });
    }),
  );
  app.get("/api/workbench/watchlist", interactive, wrap((req, res) =>
    res.json({ ok: true, data: watchlist.list(req.query) })),
  );
  app.post(
    "/api/workbench/watchlist",
    interactive,
    wrap(async (req, res) => {
      const key = managementIdempotencyKey(req);
      if (!req.body || Object.keys(req.body).some((field) => !["mode", "symbol"].includes(field))) {
        const error = new Error("自选添加仅支持 mode 和 symbol"); error.code = "INVALID_ARGUMENT"; throw error;
      }
      const quote = await market.quote(req.body.mode || "cn", req.body.symbol);
      watchlist.add({ mode: quote.mode, symbol: quote.symbol, actor: req.decisionActor.id, idempotencyKey: key });
      res.status(201).json({ ok: true, data: quote });
    }),
  );
  app.put(
    "/api/workbench/watchlist/:mode/:symbol",
    interactive,
    wrap((req, res) => {
      const { mode, symbol } = req.params;
      if (!req.body || Object.keys(req.body).some((field) => !["groupName", "tags", "notes"].includes(field))) {
        const error = new Error("自选编辑包含不支持的字段"); error.code = "INVALID_ARGUMENT"; throw error;
      }
      const result = watchlist.update({ ...req.body, mode, symbol, expectedVersion: parseManagementIfMatch(req, `watch:${mode}:${symbol}`), idempotencyKey: managementIdempotencyKey(req), actor: req.decisionActor.id });
      res.json({ ok: true, data: result });
    }),
  );
  app.delete(
    "/api/workbench/watchlist/:mode/:symbol",
    interactive,
    wrap((req, res) => {
      const { mode, symbol } = req.params;
      const result = watchlist.remove({ mode, symbol, expectedVersion: parseManagementIfMatch(req, `watch:${mode}:${symbol}`), idempotencyKey: managementIdempotencyKey(req), actor: req.decisionActor.id });
      res.json({ ok: true, data: result });
    }),
  );
  app.get("/api/decision-queue", (req, res) => {
    if (!isolated) scanQueue();
    res.json({
      ok: true,
      data: queue.list({
        mode: req.query.mode || "fusion",
        includeClosed: req.query.history === "1",
      }),
    });
  });
  app.post(
    "/api/decision-queue/:id/actions",
    interactive,
    wrap(async (req, res) => {
      const match = String(req.headers["if-match"] || "").match(
        /^(?:W\/)?"([^"\s]+):(\d+)"$/,
      );
      if (!match || match[1] !== req.params.id)
        throw Object.assign(new Error("需要事项的当前版本"), {
          code: "VERSION_CONFLICT",
        });
      const item = queue.act({
        id: req.params.id,
        action: req.body.action,
        until: req.body.until,
        expectedVersion: Number(match[2]),
        idempotencyKey: req.headers["idempotency-key"],
      });
      res.json({ ok: true, data: item });
    }),
  );
  app.get("/api/workbench/journal", (req, res) =>
    res.json({
      ok: true,
      data: {
        notes: userStore
          .prepare(
            "SELECT * FROM workspace_notes ORDER BY created_at DESC LIMIT 100",
          )
          .all(),
        analytics: ledger.getWeeklyAnalytics({}),
      },
    }),
  );
  app.post("/api/workbench/journal", interactive, (req, res) => {
    const content = String(req.body.content || "").trim();
    if (!content || content.length > 8000)
      return res
        .status(400)
        .json({ ok: false, error: { message: "记录长度须为 1–8000 字" } });
    const id = crypto.randomUUID();
    userStore
      .prepare("INSERT INTO workspace_notes VALUES(?,?,?,?)")
      .run(id, "journal", content, Date.now());
    res.status(201).json({ ok: true, data: { id } });
  });
  app.get("/api/workbench/export", (req, res) => {
    const analytics = ledger.getWeeklyAnalytics({});
    const report = `# APAC 决策研究记录\n\n导出时间：${new Date().toISOString()}\n数据模式：${dataMode}\n\n## 周度事实\n\n关闭复盘：${analytics.closedCount}\n已实现盈亏：${analytics.realizedPnlE6 / 1000000} CNY\n费用：${analytics.feesE6 / 1000000} CNY\n\n## 决策计划\n\n${ledger
      .listPlans({ limit: 200 })
      .map((p) => `- ${p.symbol} / ${p.mode} / ${p.status} / v${p.version}`)
      .join("\n")}\n\n## 每日待办\n\n${queue
      .list()
      .items.map(
        (i) => `- P${i.priority} ${i.title}（${i.status}）：${i.detail}`,
      )
      .join("\n")}\n`;
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="apac-decision-report.md"',
    );
    res.type("text/markdown").send(report);
  });
  app.get("/api/workbench/recovery-report", (req, res) =>
    res.json({
      ok: true,
      data: {
        source: "历史源码备份 + 原任务 35 份开发记录",
        restoredCoreTests: 37,
        newFeatures: [
          "SQLite 每日决策队列",
          "网页本机会话",
          "显式演示/实时数据模式",
        ],
        missing: ["原 Git 对象与提交历史", "未备份的个人账本及最新配置"],
        dataMode,
      },
    }),
  );
  for (const endpoint of [
    "/api/sim/buy",
    "/api/sim/sell",
    "/api/sim/auto/run",
    "/api/market-hub/paper/order",
  ])
    app.post(endpoint, (req, res) =>
      res.status(410).json({
        ok: false,
        error: {
          code: "CONFIRMATION_REQUIRED",
          message: "请使用决策驾驶舱或 Paper 预览和显式确认流程",
        },
      }),
    );
  app.get("/api/events", (req, res) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders();
    const send = () =>
      res.write(
        `data: ${JSON.stringify({ type: "queue", ...queue.list({ mode: req.query.mode || "fusion" }), serverTime: Date.now() })}\n\n`,
      );
    send();
    const timer = setInterval(send, 15000);
    req.on("close", () => clearInterval(timer));
  });
  app.use(
    "/vendor",
    express.static(path.join(__dirname, "node_modules", "echarts", "dist")),
  );
  app.use(express.static(path.join(__dirname, "public")));
  // Historical discussions are still readable. Their independent generators
  // and multi-call autopilot must not use credentials from legacy settings.
  app.post([
    "/api/ai/chat","/api/team/discuss","/api/team/human-input","/api/team/execute",
    "/api/openclaw/brain/run","/api/openclaw/brain/test","/api/openclaw/brain/connect-local",
    "/api/openclaw/brain/autopilot","/api/openclaw/brain/autopilot/run","/api/openclaw/agent/run",
    "/api/openclaw/local/connect","/api/openclaw/settings","/api/openclaw/settings/test",
  ],interactive,(_req,res)=>res.status(410).json({ok:false,error:{code:"V5_MANUAL_RESEARCH_REQUIRED",
    message:marketDataEnabled ? "旧模型调用与自动执行已关闭；请在数据中心选择标的，手动发起一次研究。" : "旧模型调用与自动执行已关闭；此实例未启用数据中心。"},
    ...(marketDataEnabled ? {href:"/#market-data"} : {})}));
  if (legacyEnabled) {
    const legacy = scope.own(require("./legacy-server").createLegacyApp({ dataRoot, root, routes:scope.routes }));
    app.use(legacy.app);
  }
  app.use("/api", (req, res) =>
    res.status(404).json({
      ok: false,
      error: { code: "API_NOT_FOUND", message: "该接口不存在" },
    }),
  );
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error.type === "entity.too.large")
      return res.status(413).json({
        ok: false,
        error: { code: "PAYLOAD_TOO_LARGE", message: "请求超过限制" },
      });
    sendDecisionError(res, error);
  });
  const startedAt = Date.now();
  // Account scheduling never enables the separate legacy plan price queue.
  const timer = isolated ? null : setInterval(() => {
    try {
      ledger.recoverDecisionOrphans({ limit: 100 });
      scanQueue();
      refreshingPrices ??= refreshPrices()
        .catch(error => console.error("[Queue quotes]", error.code || error.message))
        .finally(() => { refreshingPrices = null; });
    } catch (error) {
      console.error("[Queue]", error.code || error.message);
    }
  }, 15000);
  timer?.unref();
  scope.onStop(() => {
    clearInterval(timer);
    return refreshingPrices;
  });
  return {
    app: listener,
    ledger,
    paper,
    queue,
    market,
    ai,
    runtime,
    jobStore,
    dataMode,
    dataRoot,
    autopilotDesk,
    profitLab,
  };
}
async function start(options = {}) {
  const port = options.port ?? Number(process.env.PORT || 3134);
  const running = await listenLocal(port, bound => createSystem({ ...options, ...bound }));
  console.log(`APAC_WORKBENCH_URL=http://127.0.0.1:${running.server.address().port}`);
  console.log(`APAC_DATA_MODE=${running.dataMode}`);
  if (options.warmBridge !== false)
    running.runtime.start().catch((error) => {
      if (running.runtime.snapshot().lifecycle !== "stopped")
        console.error("[Bridge warmup]", error.code || error.message);
    });
  running.app.locals.shutdown = async () => {
    await running.stop();
    if (require.main === module) process.exit(0);
  };
  return running;
}
if (require.main === module)
  Promise.resolve().then(() => {
    const aiConfig = require("./lib/opencode-go-profile").loadOpenCodeGoProfile({root:path.resolve(__dirname,"..")});
    // The Go key is private to this adapter, never a Python/crawler environment variable.
    delete process.env.APAC_OPENCODE_GO_API_KEY;
    return start({aiConfig:aiConfig || {enabled:false,baseUrl:"https://opencode.ai/inference/go/v1",model:"deepseek-v4.1-flash",protocol:"chat-completions"}});
  })
    .then((system) => {
      let stopping = false;
      for (const signal of ["SIGINT", "SIGTERM"])
        process.on(signal, async () => {
          if (stopping) return;
          stopping = true;
          await system.stop();
          process.exit(0);
        });
    })
    .catch((error) => {
      console.error(error.stack || error.message);
      process.exit(1);
    });
module.exports = { createSystem, start };
