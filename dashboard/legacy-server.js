const express = require('express');
const path = require('path');
const fs = require('fs');
const { spawn, spawnSync } = require('child_process');
const iconv = require('iconv-lite');
// Embedded legacy research keeps its routes and data adapters, while the host
// owns scheduling, sessions, Paper execution and the HTTP listener.
const setInterval = (callback, delay) => require.main === module && process.env.APAC_LEGACY_BACKGROUND === '1'
  ? global.setInterval(callback, delay).unref()
  : null;
const {
  parseTongdaxinSymbol,
  parseTongdaxinLanguage,
  extractTongdaxinSymbols,
  parseTdxFormula
} = require('./lib/tdx-language');
const {
  evaluateTdxFormula,
  roundValue: roundTdxValue
} = require('./lib/tdx-runtime');
const {
  STRATEGY_TYPES: BT_STRATEGY_TYPES,
  POSITION_SIZERS: BT_POSITION_SIZERS,
  STOP_RULES: BT_STOP_RULES,
  runBacktest: runBacktestEngine,
  runPortfolioBacktest: btPortfolio,
  walkForwardValidation: btWalkForward,
  compareStrategies: btCompare,
  normalizeBars: btNormalizeBars,
  defaultCostModel: btDefaultCostModel
} = require('./lib/backtest-engine');
const {
  evaluateAiPerformance,
  runAiLearning,
  loadLearningLibrary,
  buildLearningPromptInjection
} = require('./lib/backtest-ai');

// Keep mutable state and storage handles local to the embedding workbench.
function createLegacyApp({ dataRoot, root, routes } = {}) {
const listener = express();
const app = routes ? routes(listener) : listener;
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const STORE_PATH = path.resolve(
  dataRoot ? path.join(dataRoot, 'legacy-research.json') : process.env.DASHBOARD_STORE_PATH || path.join(__dirname, 'data', 'dashboard-store.json')
);
const SNAPSHOT_ROOT_DIR = path.resolve(
  dataRoot ? path.join(dataRoot, 'snapshots') : process.env.DASHBOARD_SNAPSHOT_ROOT_DIR || path.join(__dirname, 'data', 'snapshots')
);
const SNAPSHOT_RETENTION_DAYS = Math.max(
  14,
  Number(process.env.DASHBOARD_SNAPSHOT_RETENTION_DAYS || 45)
);
const OPENCLAW_STREAM_INTERVAL_MS = 1200;
const MARKET_HUB_STREAM_INTERVAL_MS = 2000;
const OPENCLAW_BRIDGE_TIMEOUT_MS = Math.max(
  8000,
  Number(process.env.OPENCLAW_BRIDGE_TIMEOUT_MS || 22000)
);
fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
fs.mkdirSync(SNAPSHOT_ROOT_DIR, { recursive: true });

function getDefaultOpenClawFilingsExchange() {
  try {
    const configPath = path.join(__dirname, '..', 'config', 'openclaw', 'live-market-config.json');
    const raw = fs.readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw);
    const feeds = Array.isArray(parsed?.default_filings_feeds) ? parsed.default_filings_feeds : [];
    for (const feed of feeds) {
      const exchange = String(feed?.exchange || '').trim().toUpperCase();
      if (exchange) return exchange;
    }
  } catch {}
  return 'HKEX';
}

const OPENCLAW_DEFAULT_FILINGS_EXCHANGE = getDefaultOpenClawFilingsExchange();

function loadStore() {
  try {
    const raw = fs.readFileSync(STORE_PATH, 'utf8');
    return JSON.parse(raw);
  } catch {
    return {
      watchlist: ['600744', '601899', '000001'],
      watchGroups: { core: ['600744'], observe: ['601899','000001'], scalp: [] },
      reviewLogs: [],
      evolution: {
        ruleVersion: 'v1.0.0',
        todayImprovements: [],
        learningLogs: []
      },
      simulator: {
        initialCapital: 10000,
        cash: 10000,
        holdings: {},
        trades: [],
        behaviorLogs: [],
        marketLogs: [],
        goals: { dailyPct: 1.0, monthlyPct: 8.0, dailyAmount: 100 },
        baselines: { day: null, month: null },
        planPool: [],
        closeReview: { lastDate: null, lastAt: null },
        morningBrief: { lastDate: null, lastAt: null }
      },
      riskProfile: {
        mode: '平衡',
        maxPositionPct: 25,
        stopLossPct: 5,
        takeProfitPct: 12,
        note: '默认：不追高，先看确认信号。'
      },
      riskProfiles: {},
      modeWorkspaces: {},
      openclaw: {
        lastSyncAt: null,
        lastNewsAt: null,
        lastMarketOverview: null,
        lastMarketSnapshot: null,
        lastSectorSnapshot: null,
        lastTrendSnapshot: null,
        lastHeadlines: null,
        lastClosePackage: null,
        mcpStatus: null,
        filingsExchange: OPENCLAW_DEFAULT_FILINGS_EXCHANGE,
        newsSourceMode: 'hybrid',
        closeAutomation: { lastDate: null, lastAt: null },
        bridge: { lastAction: null, lastStatus: 'idle', lastError: null },
        skillRuns: {},
        agent: { lastRunAt: null, lastTask: null, lastSkill: null, lastResult: null },
        brain: {
          lastStatusAt: null,
          lastStatus: null,
          lastDecisionAt: null,
          lastDecision: null,
          lastError: null,
          lastLocalDetection: null,
          lastLocalConnect: null,
          autopilot: {
            enabled: false,
            mode: 'active',
            intervalSec: 180,
            marketHoursOnly: true,
            execute: false,
            objective: '',
            query: '',
            symbol: '',
            running: false,
            lastRunAt: null,
            nextRunAt: null,
            lastTrigger: null,
            lastDecisionSummary: null,
            lastError: null,
            lastSkippedReason: null
          }
        },
        settings: { lastSavedAt: null, lastTestAt: null, lastConnectivityTest: null, lastLocalDetection: null, lastLocalConnect: null },
        ops: { lastHealthAt: null, lastHealth: null },
        stream: { lastEventAt: null, subscribers: 0, intervalMs: OPENCLAW_STREAM_INTERVAL_MS, status: 'idle' }
      }
    };
  }
}

function saveStore() {
  fs.writeFileSync(STORE_PATH, JSON.stringify(store, null, 2), 'utf8');
}

const notes = [];
const cache = new Map();
const store = loadStore();
if (!store.watchGroups) {
  store.watchGroups = { core: [], observe: [...(store.watchlist || [])], scalp: [] };
}
if (!store.executionMap) store.executionMap = {};
if (!store.evolution) store.evolution = { ruleVersion: 'v1.0.0', todayImprovements: [], learningLogs: [], habits: {}, autoInsights: [] };
if (!Array.isArray(store.evolution.todayImprovements)) store.evolution.todayImprovements = [];
if (!Array.isArray(store.evolution.learningLogs)) store.evolution.learningLogs = [];
if (!store.evolution.habits || typeof store.evolution.habits !== 'object') store.evolution.habits = {};
if (!Array.isArray(store.evolution.autoInsights)) store.evolution.autoInsights = [];
if (!store.simulator) {
  store.simulator = {
    initialCapital: 10000,
    cash: 10000,
    holdings: {},
    trades: [],
    behaviorLogs: [],
    marketLogs: [],
    goals: { dailyPct: 1.0, monthlyPct: 8.0, dailyAmount: 100 },
    baselines: { day: null, month: null },
    auto: { enabled: true, buyThreshold: 70, sellThreshold: 40, maxBuyBudget: 3000, intervalMin: 15, lastRunAt: null, lastAction: null },
    planPool: [],
    closeReview: { lastDate: null, lastAt: null },
    morningBrief: { lastDate: null, lastAt: null }
  };
}
if (!store.simulator.holdings) store.simulator.holdings = {};
if (!Array.isArray(store.simulator.trades)) store.simulator.trades = [];
if (!Array.isArray(store.simulator.behaviorLogs)) store.simulator.behaviorLogs = [];
if (!Array.isArray(store.simulator.marketLogs)) store.simulator.marketLogs = [];
if (!store.simulator.goals) store.simulator.goals = { dailyPct: 1.0, monthlyPct: 8.0, dailyAmount: 100 };
if (!store.simulator.baselines) store.simulator.baselines = { day: null, month: null };
if (!store.simulator.auto) store.simulator.auto = { enabled: true, buyThreshold: 70, sellThreshold: 40, maxBuyBudget: 3000, intervalMin: 15, lastRunAt: null, lastAction: null };
if (!Array.isArray(store.simulator.planPool)) store.simulator.planPool = [];
if (!store.simulator.closeReview) store.simulator.closeReview = { lastDate: null, lastAt: null };
if (!store.simulator.morningBrief) store.simulator.morningBrief = { lastDate: null, lastAt: null };
if (!store.openclaw) {
  store.openclaw = {
    lastSyncAt: null,
    lastNewsAt: null,
    lastMarketOverview: null,
    lastMarketSnapshot: null,
    lastSectorSnapshot: null,
    lastTrendSnapshot: null,
    lastHeadlines: null,
    lastClosePackage: null,
    mcpStatus: null,
    filingsExchange: OPENCLAW_DEFAULT_FILINGS_EXCHANGE,
    newsSourceMode: 'hybrid',
    closeAutomation: { lastDate: null, lastAt: null },
    bridge: { lastAction: null, lastStatus: 'idle', lastError: null },
    skillRuns: {},
    agent: { lastRunAt: null, lastTask: null, lastSkill: null, lastResult: null },
    settings: { lastSavedAt: null, lastTestAt: null, lastConnectivityTest: null },
    ops: { lastHealthAt: null, lastHealth: null },
    stream: { lastEventAt: null, subscribers: 0, intervalMs: OPENCLAW_STREAM_INTERVAL_MS, status: 'idle' }
  };
}
if (!store.openclaw.closeAutomation) store.openclaw.closeAutomation = { lastDate: null, lastAt: null };
if (!store.openclaw.bridge) store.openclaw.bridge = { lastAction: null, lastStatus: 'idle', lastError: null };
if (!store.openclaw.filingsExchange) store.openclaw.filingsExchange = OPENCLAW_DEFAULT_FILINGS_EXCHANGE;
if (!store.openclaw.newsSourceMode) store.openclaw.newsSourceMode = 'hybrid';
if (!Object.prototype.hasOwnProperty.call(store.openclaw, 'lastNewsAt')) store.openclaw.lastNewsAt = null;
if (!store.openclaw.skillRuns || typeof store.openclaw.skillRuns !== 'object') store.openclaw.skillRuns = {};
if (!store.openclaw.agent || typeof store.openclaw.agent !== 'object') store.openclaw.agent = { lastRunAt: null, lastTask: null, lastSkill: null, lastResult: null };
if (!store.openclaw.brain || typeof store.openclaw.brain !== 'object') {
  store.openclaw.brain = {
    lastStatusAt: null,
    lastStatus: null,
    lastDecisionAt: null,
    lastDecision: null,
    lastError: null,
    lastLocalDetection: null,
    lastLocalConnect: null,
    autopilot: {
      enabled: false,
      mode: 'active',
      intervalSec: 180,
      marketHoursOnly: true,
      execute: false,
      objective: '',
      query: '',
      symbol: '',
      running: false,
      lastRunAt: null,
      nextRunAt: null,
      lastTrigger: null,
      lastDecisionSummary: null,
      lastError: null,
      lastSkippedReason: null
    }
  };
}
if (!Object.prototype.hasOwnProperty.call(store.openclaw.brain, 'lastLocalDetection')) store.openclaw.brain.lastLocalDetection = null;
if (!Object.prototype.hasOwnProperty.call(store.openclaw.brain, 'lastLocalConnect')) store.openclaw.brain.lastLocalConnect = null;
if (!store.openclaw.brain.autopilot || typeof store.openclaw.brain.autopilot !== 'object') {
  store.openclaw.brain.autopilot = {
    enabled: false,
    mode: 'active',
    intervalSec: 180,
    marketHoursOnly: true,
    execute: false,
    objective: '',
    query: '',
    symbol: '',
    running: false,
    lastRunAt: null,
    nextRunAt: null,
    lastTrigger: null,
    lastDecisionSummary: null,
    lastError: null,
    lastSkippedReason: null
  };
}
store.openclaw.brain.autopilot.running = false;
if (store.openclaw.brain.autopilot.enabled && !store.openclaw.brain.autopilot.nextRunAt) {
  store.openclaw.brain.autopilot.nextRunAt = new Date(
    Date.now() + Math.max(30, Number(store.openclaw.brain.autopilot.intervalSec || 180)) * 1000
  ).toISOString();
}
if (!store.openclaw.settings || typeof store.openclaw.settings !== 'object') store.openclaw.settings = { lastSavedAt: null, lastTestAt: null, lastConnectivityTest: null, lastLocalDetection: null, lastLocalConnect: null };
if (!store.openclaw.ops || typeof store.openclaw.ops !== 'object') store.openclaw.ops = { lastHealthAt: null, lastHealth: null };
if (!store.openclaw.stream || typeof store.openclaw.stream !== 'object') store.openclaw.stream = { lastEventAt: null, subscribers: 0, intervalMs: OPENCLAW_STREAM_INTERVAL_MS, status: 'idle' };
if (!Object.prototype.hasOwnProperty.call(store.openclaw.settings, 'lastLocalDetection')) store.openclaw.settings.lastLocalDetection = null;
if (!Object.prototype.hasOwnProperty.call(store.openclaw.settings, 'lastLocalConnect')) store.openclaw.settings.lastLocalConnect = null;
if (!store.marketHub || typeof store.marketHub !== 'object') {
  store.marketHub = {
    activeMode: 'fusion',
    lastRefreshAt: null,
    lastNewsAt: null,
    modes: {},
    reports: {},
    dailyPicks: {},
    stream: { lastEventAt: null, subscribers: 0, intervalMs: MARKET_HUB_STREAM_INTERVAL_MS, status: 'idle' },
    paper: {}
  };
}
if (!store.marketHub.activeMode) store.marketHub.activeMode = 'fusion';
if (!store.marketHub.modes || typeof store.marketHub.modes !== 'object') store.marketHub.modes = {};
if (!store.marketHub.reports || typeof store.marketHub.reports !== 'object') store.marketHub.reports = {};
if (!store.marketHub.dailyPicks || typeof store.marketHub.dailyPicks !== 'object') store.marketHub.dailyPicks = {};
if (!store.marketHub.stream || typeof store.marketHub.stream !== 'object') store.marketHub.stream = { lastEventAt: null, subscribers: 0, intervalMs: MARKET_HUB_STREAM_INTERVAL_MS, status: 'idle' };
store.openclaw.stream.intervalMs = Math.max(800, Number(store.openclaw.stream.intervalMs || OPENCLAW_STREAM_INTERVAL_MS));
store.marketHub.stream.intervalMs = Math.max(1200, Number(store.marketHub.stream.intervalMs || MARKET_HUB_STREAM_INTERVAL_MS));
if (!store.marketHub.paper || typeof store.marketHub.paper !== 'object') store.marketHub.paper = {};
if (!store.marketHub.strategyLab || typeof store.marketHub.strategyLab !== 'object') store.marketHub.strategyLab = {};
if (!store.marketHub.strategyOps || typeof store.marketHub.strategyOps !== 'object') store.marketHub.strategyOps = {};
if (!store.marketHub.tdxStrategies || typeof store.marketHub.tdxStrategies !== 'object') store.marketHub.tdxStrategies = {};
if (!store.marketHub.alerts || typeof store.marketHub.alerts !== 'object') store.marketHub.alerts = {};
if (!store.marketHub.executionLedger || typeof store.marketHub.executionLedger !== 'object') store.marketHub.executionLedger = {};
if (!store.marketHub.dispatches || typeof store.marketHub.dispatches !== 'object') store.marketHub.dispatches = {};
if (!store.modeWorkspaces || typeof store.modeWorkspaces !== 'object') store.modeWorkspaces = {};
if (!store.riskProfiles || typeof store.riskProfiles !== 'object') store.riskProfiles = {};
for (const g of ['core','observe','scalp']) {
  if (!Array.isArray(store.watchGroups[g])) store.watchGroups[g] = [];
}

let opinion = {
  text: '等待你下达指令，我会在这里给出明确交易观点。',
  time: new Date().toISOString(),
  from: 'assistant'
};

const ROOT_DIR = path.resolve(root || process.env.APAC_ROOT_DIR || path.resolve(__dirname, '..'));
const PYTHON_EXE = fs.existsSync(path.join(ROOT_DIR, '.venv', 'Scripts', 'python.exe'))
  ? path.join(ROOT_DIR, '.venv', 'Scripts', 'python.exe')
  : 'python';
const OPENCLAW_ENV_PATH = path.resolve(process.env.OPENCLAW_ENV_PATH || path.join(ROOT_DIR, '.env'));
const OPENCLAW_CONFIG_DIR = path.join(ROOT_DIR, 'config', 'openclaw');
const OPENCLAW_TASK_REGISTRY_PATH = path.join(OPENCLAW_CONFIG_DIR, 'task-registry.json');
const OPENCLAW_SKILLS_DIR = path.join(ROOT_DIR, 'skills');
const OPENCLAW_MANAGED_ENV_KEYS = [
  'APAC_MCP_PROVIDER',
  'FINNHUB_API_KEY',
  'ALPHA_VANTAGE_API_KEY',
  'TUSHARE_TOKEN',
  'ALLTICK_TOKEN',
  'TDX_BLOCK_PATH',
  'APAC_NEWS_FEEDS_JSON',
  'APAC_FILINGS_FEEDS_JSON',
  'APAC_BROWSER_NEWS_ENABLED',
  'APAC_BROWSER_NEWS_QUERIES_JSON',
  'APAC_LIVE_SYMBOL_MAP_JSON',
  'OPENCLAW_BRAIN_ENABLED',
  'OPENCLAW_BRAIN_PROVIDER',
  'OPENCLAW_BRAIN_MODEL',
  'OPENCLAW_BRAIN_BASE_URL',
  'OPENCLAW_BRAIN_API_KEY',
  'OPENCLAW_BRAIN_ADMIN_ENABLED',
  'OPENCLAW_BRAIN_AUTO_EXECUTE',
  'OPENCLAW_BRAIN_ALLOWED_ACTIONS_JSON',
  'OPENCLAW_BRAIN_SYSTEM_PROMPT'
];
const OPENCLAW_MANAGED_ENV_SET = new Set(OPENCLAW_MANAGED_ENV_KEYS);
const OPENCLAW_TASK_REGISTRY = loadOpenClawTaskRegistry();
const OPENCLAW_AVAILABLE_SKILLS = listOpenClawSkillNames();
fs.mkdirSync(path.dirname(OPENCLAW_ENV_PATH), { recursive: true });
const OPENCLAW_SYMBOL_HINTS = {
  N225: { market: 'JP', displayName: 'Nikkei 225' },
  HSI: { market: 'HK', displayName: 'Hang Seng Index' },
  SHCOMP: { market: 'CN', displayName: 'Shanghai Composite' },
  STI: { market: 'SG', displayName: 'Straits Times Index' },
  XJO: { market: 'AU', displayName: 'S&P/ASX 200' }
};
const OPENCLAW_BRAIN_DEFAULT_ALLOWED_ACTIONS = [
  'refresh_market_overview',
  'scan_headlines',
  'review_symbol',
  'get_strategy_lab',
  'get_now_picks',
  'execute_strategy_bridge',
  'paper_order',
  'sync_tdx_signals',
  'generate_close_package',
  'update_belief',
  'recall_memory',
  'run_backtest_from_brain',
  'trigger_crawler',
  'analyze_sector_rotation',
  'deep_research',
  'compare_stocks',
  'portfolio_risk_check',
  'generate_daily_report',
  'scan_abnormal_moves',
  'check_capital_flow',
  'analyze_macro_impact',
  'set_price_alert'
];
const OPENCLAW_BRAIN_ADMIN_ALLOWED_ACTIONS = [
  'add_watch',
  'remove_watch',
  'move_watch_group',
  'cleanup_watchlist',
  'import_watchlist',
  'generate_daily_picks',
  'add_review_log',
  'save_risk_profile',
  'sim_set_goals',
  'sim_buy',
  'sim_sell',
  'sim_add_log',
  'add_plan_item',
  'remove_plan_item',
  'sim_set_auto',
  'sim_run_auto',
  'add_evolution_learning',
  'add_evolution_improvement',
  'set_rule_version',
  'post_house_opinion',
  'post_message_note'
];
const OPENCLAW_BRAIN_ADMIN_ACTION_SET = new Set(OPENCLAW_BRAIN_ADMIN_ALLOWED_ACTIONS);
const OPENCLAW_BRAIN_ACTION_SPECS = {
  refresh_market_overview: { destructive: false, description: '刷新 APAC 市场快照、板块和趋势。' },
  scan_headlines: { destructive: false, description: '刷新新闻和公告流，可带关键词。' },
  review_symbol: { destructive: false, description: '针对单个标的生成观点审阅。' },
  get_strategy_lab: { destructive: false, description: '刷新当前模式的策略实验室摘要。' },
  get_now_picks: { destructive: false, description: '获取当前模式的当下推荐。' },
  execute_strategy_bridge: { destructive: true, environmentRisk: 'high', description: '执行策略桥接，将策略推入计划池/纸面执行/通达信同步。' },
  paper_order: { destructive: true, environmentRisk: 'high', description: '执行纸面买卖，仅影响本系统模拟账户。' },
  sync_tdx_signals: { destructive: true, environmentRisk: 'medium', description: '将当前策略激活信号同步到通达信观察池。' },
  generate_close_package: { destructive: true, description: '生成 OpenClaw 收评和 nightly package。' },
  update_belief: { destructive: false, description: '更新 AI 对特定主题的信念/判断。' },
  recall_memory: { destructive: false, description: '查询 AI 历史决策记忆。' },
  run_backtest_from_brain: { destructive: false, description: '对指定标的运行回测分析。' },
  trigger_crawler: { destructive: false, description: '手动触发爬虫采集最新数据（policy/market/all）。' },
  analyze_sector_rotation: { destructive: false, description: '分析板块轮动，识别资金流入/流出板块和领涨股。' },
  deep_research: { destructive: false, description: '对单只个股进行深度研究：行情+技术+资金+公告+研报。' },
  compare_stocks: { destructive: false, description: '多只股票横向对比：涨跌/成交/技术面/资金面。' },
  portfolio_risk_check: { destructive: false, description: '全面检查当前模拟持仓风险：集中度/亏损/相关性。' },
  generate_daily_report: { destructive: false, description: '生成当日市场综合报告（指数+板块+资金+政策+情绪）。' },
  scan_abnormal_moves: { destructive: false, description: '扫描异动个股和涨跌停板，发现交易机会或风险。' },
  check_capital_flow: { destructive: false, description: '查看最新资金流向：北向资金/板块主力/个股主力净流入。' },
  analyze_macro_impact: { destructive: false, description: '分析宏观经济指标（CPI/PMI/Shibor/M2）对市场的影响。' },
  set_price_alert: { destructive: true, description: '设置价格预警，当标的价格达到目标时提醒。' },
  add_watch: { destructive: true, description: '把标的加入自选池，并可指定分组。' },
  remove_watch: { destructive: true, description: '把标的从自选池移除。' },
  move_watch_group: { destructive: true, description: '把已有自选移动到核心/观察/快进分组。' },
  cleanup_watchlist: { destructive: true, description: '清理重复或非法自选代码，并重建分组。' },
  import_watchlist: { destructive: true, description: '批量导入自选池与分组。' },
  generate_daily_picks: { destructive: false, description: '重新生成每日精选。' },
  add_review_log: { destructive: true, description: '写入一条复盘记录，并可标记成功/失败/待观察。' },
  save_risk_profile: { destructive: true, description: '修改当前模式的风控参数。' },
  sim_set_goals: { destructive: true, description: '修改模拟盘收益目标和初始资金。' },
  sim_buy: { destructive: true, environmentRisk: 'high', description: '执行一次模拟买入。' },
  sim_sell: { destructive: true, description: '执行一次模拟卖出。' },
  sim_add_log: { destructive: true, description: '写入模拟盘行为日志或市场日志。' },
  add_plan_item: { destructive: true, description: '把标的加入计划池。' },
  remove_plan_item: { destructive: true, description: '把标的从计划池移除。' },
  sim_set_auto: { destructive: true, description: '修改自动模拟策略阈值。' },
  sim_run_auto: { destructive: true, environmentRisk: 'high', description: '立即运行一次自动模拟策略。' },
  add_evolution_learning: { destructive: true, description: '写入一条进化引擎学习日志。' },
  add_evolution_improvement: { destructive: true, description: '写入一条今日改进项。' },
  set_rule_version: { destructive: true, description: '更新当前规则版本号。' },
  post_house_opinion: { destructive: true, description: '写入主观席位观点。' },
  post_message_note: { destructive: true, description: '写入消息流笔记。' }
};
const OPENCLAW_BRAIN_DEFAULT_SYSTEM_PROMPT = [
  '你是 OpenClaw 的中枢大脑，负责调度 APAC 研究系统。',
  '你不能编造外部数据，只能基于当前上下文做判断。',
  '你可以调用系统白名单动作，但必须控制动作数量，优先最小必要动作。',
  '如果环境上下文显示强逆风或推荐仓位为 0，只能输出研究、刷新、记录、风控类动作，不要输出高风险执行动作。',
  '如果上下文已足够，优先给出明确结论，再决定是否执行动作。',
  '输出必须是 JSON，对象字段固定为 summary、stance、priority、actions、finalOpinion。',
  'actions 是数组，每项字段为 name、params、reason。不要输出白名单外动作。'
].join(' ');

function buildOpenClawBrainDefaultAllowedActions(adminEnabled = false) {
  return adminEnabled
    ? [...OPENCLAW_BRAIN_DEFAULT_ALLOWED_ACTIONS, ...OPENCLAW_BRAIN_ADMIN_ALLOWED_ACTIONS]
    : [...OPENCLAW_BRAIN_DEFAULT_ALLOWED_ACTIONS];
}

function isOpenClawBrainAdminAction(name = '') {
  return OPENCLAW_BRAIN_ADMIN_ACTION_SET.has(String(name || '').trim());
}
const AKSHARE_BRIDGE_PATH = path.join(__dirname, 'scripts', 'akshare_market_bridge.py');
const ALLTICK_WS_URL = 'wss://quote.alltick.co/quote-stock-b-ws-api';
const CN_COMPANY_SURVEY_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const cnCompanySurveyCache = new Map();
const YAHOO_SEARCH_PROFILE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const yahooSearchProfileCache = new Map();
const WATCH_NEWS_CACHE_TTL_MS = 8 * 60 * 1000;
const MARKET_HUB_MACRO_CACHE_TTL_MS = 10 * 60 * 1000;
const MARKET_HUB_CAPITAL_FLOW_CACHE_TTL_MS = 15 * 60 * 1000;
let marketHubMacroCache = null;
let marketHubCapitalFlowCache = null;
const WATCH_NEWS_STALE_TTL_MS = 6 * 60 * 60 * 1000;
const WATCH_NEWS_TOTAL_TIMEOUT_MS = 28000;
const WATCH_NEWS_PER_SYMBOL_TIMEOUT_MS = 9000;
const WATCH_NEWS_CONCURRENCY = 4;
const MARKET_HUB_MODE_DEFS = {
  fusion: {
    label: '融合大屏',
    summary: '一屏看沪深A、港股、日韩风险偏好和主线热度。',
    families: ['cn', 'hk', 'jp', 'kr']
  },
  cn: {
    label: '沪深A',
    summary: 'A 股指数、申万风格和涨跌家数优先。',
    primaries: [
      { id: 'shcomp', label: '上证指数', yahoo: '000001.SS', alltick: '510300.SH' },
      { id: 'szcomp', label: '深证成指', yahoo: '399001.SZ', alltick: '159949.SZ' },
      { id: 'chinext', label: '创业板指', yahoo: '399006.SZ', alltick: '159915.SZ' }
    ]
  },
  hk: {
    label: '港股',
    summary: '恒指、科指和权重互联网/金融的快照。',
    primaries: [
      { id: 'hsi', label: '恒生指数', yahoo: '^HSI', alltick: '2800.HK' },
      { id: 'hstech', label: '恒生科技ETF', yahoo: '3033.HK', alltick: '3033.HK' },
      { id: 'hscei', label: '国企ETF', yahoo: '2828.HK', alltick: '2828.HK' }
    ]
  },
  jp: {
    label: '日股',
    summary: '日经、TOPIX 代理和半导体/汽车两条主线。',
    primaries: [
      { id: 'n225', label: '日经225', yahoo: '^N225' },
      { id: 'topix', label: 'TOPIX ETF', yahoo: '1306.T' },
      { id: 'growth', label: '日经杠杆ETF', yahoo: '1570.T' }
    ]
  },
  kr: {
    label: '韩股',
    summary: 'KOSPI、KOSDAQ 和半导体主线。',
    primaries: [
      { id: 'kospi', label: 'KOSPI', yahoo: '^KS11' },
      { id: 'kosdaq', label: 'KOSDAQ', yahoo: '^KQ11' },
      { id: 'semis', label: '三星电子', yahoo: '005930.KS' }
    ]
  }
};
const MARKET_HUB_PROXY_BOARDS = {
  hk: [
    { name: '互联网平台', members: [{ label: '腾讯', yahoo: '0700.HK', alltick: '700.HK' }, { label: '阿里', yahoo: '9988.HK', alltick: '9988.HK' }, { label: '美团', yahoo: '3690.HK', alltick: '3690.HK' }] },
    { name: '金融地产', members: [{ label: '汇丰', yahoo: '0005.HK', alltick: '5.HK' }, { label: '友邦', yahoo: '1299.HK', alltick: '1299.HK' }, { label: '建行', yahoo: '0939.HK', alltick: '939.HK' }] },
    { name: '新能源车', members: [{ label: '比亚迪', yahoo: '1211.HK', alltick: '1211.HK' }, { label: '理想', yahoo: '2015.HK', alltick: '2015.HK' }, { label: '小鹏', yahoo: '9868.HK', alltick: '9868.HK' }] },
    { name: '能源航运', members: [{ label: '中海油', yahoo: '0883.HK', alltick: '883.HK' }, { label: '中石化', yahoo: '0386.HK', alltick: '386.HK' }, { label: '中远海控', yahoo: '1919.HK', alltick: '1919.HK' }] },
    { name: '消费文旅', members: [{ label: '金沙中国', yahoo: '1928.HK', alltick: '1928.HK' }, { label: '银河娱乐', yahoo: '0027.HK', alltick: '27.HK' }, { label: '周大福', yahoo: '1929.HK', alltick: '1929.HK' }] },
    { name: '公用事业', members: [{ label: '中电控股', yahoo: '0002.HK', alltick: '2.HK' }, { label: '华润电力', yahoo: '0836.HK', alltick: '836.HK' }, { label: '港铁公司', yahoo: '0066.HK', alltick: '66.HK' }] }
  ],
  jp: [
    { name: '半导体AI', members: [{ label: '东京电子', yahoo: '8035.T' }, { label: '软银', yahoo: '9984.T' }, { label: 'Advantest', yahoo: '6857.T' }] },
    { name: '汽车制造', members: [{ label: '丰田', yahoo: '7203.T' }, { label: '本田', yahoo: '7267.T' }, { label: '日产', yahoo: '7201.T' }] },
    { name: '银行金融', members: [{ label: 'MUFG', yahoo: '8306.T' }, { label: 'SMFG', yahoo: '8316.T' }, { label: '瑞穗', yahoo: '8411.T' }] },
    { name: '商社周期', members: [{ label: '三井物产', yahoo: '8031.T' }, { label: '三菱商事', yahoo: '8058.T' }, { label: '伊藤忠', yahoo: '8001.T' }] },
    { name: '消费服务', members: [{ label: '迅销', yahoo: '9983.T' }, { label: 'Recruit', yahoo: '6098.T' }, { label: 'Seven&i', yahoo: '3382.T' }] },
    { name: '医药器械', members: [{ label: '第一三共', yahoo: '4568.T' }, { label: '奥林巴斯', yahoo: '7733.T' }, { label: '泰尔茂', yahoo: '4543.T' }] }
  ],
  kr: [
    { name: '半导体', members: [{ label: '三星电子', yahoo: '005930.KS' }, { label: 'SK海力士', yahoo: '000660.KS' }, { label: '三星电机', yahoo: '009150.KS' }] },
    { name: '汽车', members: [{ label: '现代汽车', yahoo: '005380.KS' }, { label: '起亚', yahoo: '000270.KS' }, { label: '现代摩比斯', yahoo: '012330.KS' }] },
    { name: '金融', members: [{ label: 'KB金融', yahoo: '105560.KS' }, { label: '新韩金控', yahoo: '055550.KS' }, { label: '韩亚金控', yahoo: '086790.KS' }] },
    { name: '生物医药', members: [{ label: '三星生物', yahoo: '207940.KS' }, { label: '赛尔群', yahoo: '068270.KS' }, { label: 'Celltrion Pharm', yahoo: '068760.KQ' }] },
    { name: '互联网平台', members: [{ label: 'NAVER', yahoo: '035420.KS' }, { label: 'Kakao', yahoo: '035720.KS' }, { label: 'NCSoft', yahoo: '036570.KS' }] },
    { name: '电池材料', members: [{ label: 'LG化学', yahoo: '051910.KS' }, { label: 'POSCO Future M', yahoo: '003670.KS' }, { label: 'EcoPro BM', yahoo: '247540.KQ' }] }
  ]
};
const MARKET_HUB_MACRO_ASSETS = [
  { id: 'dxy', label: '美元指数', yahoo: 'DX-Y.NYB', category: 'risk' },
  { id: 'vix', label: 'VIX 恐慌指数', yahoo: '^VIX', category: 'risk' },
  { id: 'gold', label: 'COMEX 黄金', yahoo: 'GC=F', category: 'metal' },
  { id: 'silver', label: 'COMEX 白银', yahoo: 'SI=F', category: 'metal' },
  { id: 'wti', label: 'WTI 原油', yahoo: 'CL=F', category: 'energy' },
  { id: 'brent', label: 'Brent 原油', yahoo: 'BZ=F', category: 'energy' },
  { id: 'copper', label: 'COMEX 铜', yahoo: 'HG=F', category: 'metal' },
  { id: 'us10y', label: '美债 10Y', yahoo: '^TNX', category: 'rate' }
];
const MARKET_HUB_FRED_SERIES = {
  cpi: { id: 'CPIAUCSL', label: '美国 CPI 同比', type: 'yoy' },
  core_cpi: { id: 'CPILFESL', label: '美国核心 CPI 同比', type: 'yoy' },
  breakeven_10y: { id: 'T10YIE', label: '10Y 通胀预期', type: 'latest' }
};
const MARKET_HUB_CFFEX_VARS = ['IF', 'IH', 'IC', 'IM'];
const MARKET_HUB_HOT_MONEY_ALIASES = [
  { label: '作手新一', patterns: [/太平南路/] },
  { label: '章盟主', patterns: [/江苏路/, /凤起路/] },
  { label: '佛山系', patterns: [/佛山/, /季华六路/, /绿景路/] },
  { label: '成都系', patterns: [/成都/, /天府二街/] },
  { label: '中山东路', patterns: [/中山东路/] },
  { label: '宁波桑田路', patterns: [/桑田路/] },
  { label: '上塘路', patterns: [/上塘路/] },
  { label: '赵老哥', patterns: [/银城中路/, /八一北街/, /荣超商务中心/] }
];
const MARKET_HUB_NEWS_KEYWORDS = {
  科技成长: ['ai', 'semiconductor', 'chip', '算力', '科技', '半导体', '数据中心', '云'],
  金融地产: ['bank', 'insurance', 'property', '地产', '银行', '保险', 'reits'],
  能源资源: ['oil', 'gas', 'coal', 'energy', '石油', '天然气', '煤', '有色', '铜', 'gold'],
  汽车出海: ['ev', 'auto', 'vehicle', 'battery', '汽车', '电池', '新能源车'],
  政策宏观: ['fed', 'boj', 'pboc', 'tariff', '政策', '利率', '通胀', 'cpi', '央行', '宏观', 'un', 'russia', 'iran', 'sanction', 'geopolitic'],
  公司公告: ['filing', 'earnings', 'results', 'guidance', 'dividend', 'buyback', '公告', '财报', '业绩', '年报', '季报', '回购', '预警']
};
const MARKET_HUB_SYSTEM_PROFILES = {
  fusion: {
    keyData: ['跨市场指数温度', '主线板块热度', '新闻情绪分层', '美元/黄金/油/VIX', '跨市场仓位节奏'],
    simulation: { baseCapital: 100000, lotSize: 100, fee: '按模式细分', notes: '融合模式更适合做资产配置和跨市场调仓，重点看组合回撤、暴露和相关性。' },
    quant: ['指数均值斜率', '板块宽度', '新闻情绪', '跨市场风险偏好', '回撤控制', '再平衡阈值'],
    connectors: ['TongDaXin 文件同步', 'TXT 观察池导出', '观点摘要同步到 OpenClaw', '策略日报/回测摘要导出']
  },
  cn: {
    keyData: ['上证 / 深成 / 创业板', '申万行业热区', '美元/黄金/油/VIX', '机构 / 游资买卖差', '股指期货多空增减'],
    simulation: { baseCapital: 100000, lotSize: 100, fee: '万 2.5 + 印花税卖出单边', notes: '适合板块轮动、龙头回踩和情绪退潮场景的规则回放。' },
    quant: ['量价确认', '行业宽度', '情绪退潮过滤', '北向和大成交额辅助', '连板/高位风险过滤'],
    connectors: ['TongDaXin 自选股 blk 同步', '观察池 TXT 导出', '盘中重点票推送', '策略回测日报']
  },
  hk: {
    keyData: ['恒指 / 科指 / 国企指数', '互联网 / 金融 / 新能源车', '港股通热度', 'AH 联动', '权重股成交脉冲'],
    simulation: { baseCapital: 100000, lotSize: 100, fee: '按 100 股一手近似模拟', notes: '适合主题与权重共振的波段策略，重点看事件驱动和权重斜率。' },
    quant: ['权重互联网斜率', 'ETF 代理宽度', '事件驱动新闻偏向', '全天波动率', 'AH 溢价/联动'],
    connectors: ['TXT 观察池导出', 'AllTick WS 盯盘', '观点同步到消息流', '港股观察池导出']
  },
  jp: {
    keyData: ['日经 / TOPIX', '半导体 / 汽车 / 商社', '美元兑日元', '日本央行预期', '外需与出口链'],
    simulation: { baseCapital: 100000, lotSize: 100, fee: '按 100 股近似', notes: '适合主题篮子跟踪和汇率敏感策略，重点看半导体与汽车链。' },
    quant: ['汇率敏感度', '半导体龙头斜率', '日经与TOPIX背离', '板块代理均值', '出口链相对强弱'],
    connectors: ['TXT 观察池导出', '开源代理行情', '日报同步', '日股样本篮子导出']
  },
  kr: {
    keyData: ['KOSPI / KOSDAQ', '半导体 / 汽车 / 生物医药', '韩元与出口链', '外资偏好', '三星/海力士权重脉冲'],
    simulation: { baseCapital: 100000, lotSize: 1, fee: '按 1 股近似', notes: '适合半导体链和汽车链主题模拟，重点跟踪权重股带动效应。' },
    quant: ['半导体权重斜率', '外资风格代理', 'KOSPI-KOSDAQ背离', '新闻事件偏向', '出口链景气代理'],
    connectors: ['TXT 观察池导出', '免费代理行情', '量化摘要同步', '韩股样本篮子导出']
  }
};
const LEGACY_MARKET_MODES = ['cn', 'hk', 'jp', 'kr', 'fusion'];

function readJsonObject(filePath, fallback = {}) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

const SNAPSHOT_WRITE_STATE = new Map();
const DASHBOARD_SNAPSHOT_KINDS = [
  'market-hub',
  'realtime-hot',
  'sim-summary',
  'risk-digest',
  'now-picks',
  'alert-center',
  'candidate-scan',
  'morning-brief',
  'close-review',
  'openclaw-headlines',
  'openclaw-close-package'
];

function normalizeSnapshotToken(value = '', fallback = 'default') {
  const normalized = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '');
  return normalized || fallback;
}

function normalizeSnapshotKind(value = '') {
  const normalized = normalizeSnapshotToken(value, 'market-hub');
  if (!DASHBOARD_SNAPSHOT_KINDS.includes(normalized)) {
    throw new Error(`unsupported snapshot kind: ${value}`);
  }
  return normalized;
}

function defaultSnapshotModeForKind(kind = '') {
  const normalizedKind = normalizeSnapshotKind(kind);
  if (normalizedKind.startsWith('openclaw-')) return 'apac';
  return normalizeSnapshotToken(store?.marketHub?.activeMode || 'fusion', 'fusion');
}

function normalizeSnapshotMode(value = '', kind = 'market-hub') {
  const normalized = normalizeSnapshotToken(value, defaultSnapshotModeForKind(kind));
  return normalized || defaultSnapshotModeForKind(kind);
}

function normalizeSnapshotDate(value = '') {
  const raw = String(value || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  const ts = Date.parse(raw);
  if (Number.isFinite(ts)) {
    return shanghaiDateParts(new Date(ts)).date;
  }
  return shanghaiDateParts().date;
}

function trimSnapshotText(value = '', max = 180) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

function sanitizeSnapshotMember(member = {}) {
  return {
    symbol: member?.symbol || member?.realtime_symbol || member?.id || member?.code || member?.label || null,
    label: member?.label || member?.name || member?.symbol || member?.code || null,
    price: Number.isFinite(Number(member?.price)) ? Number(member.price) : null,
    change_pct: Number.isFinite(Number(member?.change_pct)) ? Number(member.change_pct) : null
  };
}

function buildHistoricalSnapshotSummary(kind, mode, payload = {}) {
  const resolvedMode = normalizeSnapshotMode(mode, kind);
  if (kind === 'market-hub') {
    return trimSnapshotText(
      `${resolvedMode} 市场总览：卡片 ${Number(payload?.snapshot?.cards?.length || 0)} 张，板块 ${Number(payload?.sectors?.length || 0)} 个，新闻 ${countNewsDigestItems(payload?.news || [])} 条。`
    );
  }
  if (kind === 'realtime-hot') {
    return trimSnapshotText(
      `${resolvedMode} 实时热缓存：跟踪 ${Number(payload?.trackedCount || 0)}，live ${Number(payload?.liveCount || 0)}，warm ${Number(payload?.warmCount || 0)}，stale ${Number(payload?.staleCount || 0)}。`
    );
  }
  if (kind === 'sim-summary') {
    return trimSnapshotText(
      `${resolvedMode} 模拟摘要：权益 ${Number(payload?.equity || 0)}，累计 ${Number(payload?.totalPct || 0)}%，持仓 ${Number(payload?.positions?.length || 0)}，交易 ${Number(payload?.trades?.length || 0)}，候选 ${Number(payload?.candidateSnapshot?.length || 0)}。`
    );
  }
  if (kind === 'risk-digest') {
    return trimSnapshotText(
      `${resolvedMode} 风控摘要：暴露 ${Number(payload?.digest?.snapshot?.exposurePct || 0)}%，最大集中 ${Number(payload?.digest?.snapshot?.concentrationPct || 0)}%，警示 ${Number(payload?.digest?.warnings?.length || 0)} 条。`
    );
  }
  if (kind === 'now-picks') {
    return trimSnapshotText(
      `${resolvedMode} 当下推荐：${Number(payload?.picks?.length || 0)} 条，首位 ${payload?.picks?.[0]?.code || '暂无'}，更新时间 ${payload?.updatedAt || '-'}`.trim()
    );
  }
  if (kind === 'alert-center') {
    return trimSnapshotText(
      `${resolvedMode} 告警中心：未处理 ${Number(payload?.alertCenter?.activeCount || 0)} 条，高优先 ${Number(payload?.alertCenter?.criticalCount || 0)} 条，规则 ${Number(payload?.alertCenter?.rules?.length || 0)} 条。`
    );
  }
  if (kind === 'candidate-scan') {
    const list = Array.isArray(payload?.list) ? payload.list : [];
    const buyable = list.filter(item => String(item?.tag || '').trim() === '可买').length;
    const watch = list.filter(item => String(item?.tag || '').trim() === '观察').length;
    const avoid = list.filter(item => String(item?.tag || '').trim() === '回避').length;
    return trimSnapshotText(
      `${resolvedMode} 候选扫描：${list.length} 条，可买 ${buyable}，观察 ${watch}，回避 ${avoid}。`
    );
  }
  if (kind === 'morning-brief') {
    return trimSnapshotText(
      `${resolvedMode} 早盘简报：计划池 ${Number(payload?.planPool?.length || 0)} 条，主推 ${Number(payload?.buyable?.length || 0)} 条。`
    );
  }
  if (kind === 'close-review') {
    return trimSnapshotText(
      `${resolvedMode} 收盘复盘：${payload?.focus?.code || '无焦点标的'}，权益 ${Number(payload?.sim?.equity || 0)}，日收益 ${Number(payload?.sim?.dayPct || 0)}%。`
    );
  }
  if (kind === 'openclaw-headlines') {
    return trimSnapshotText(
      `OpenClaw 新闻扫描：headlines ${Number(payload?.headlines?.count || payload?.headlines?.headlines?.length || 0)}，filings ${Number(payload?.filings?.count || payload?.filings?.filings?.length || 0)}。`
    );
  }
  if (kind === 'openclaw-close-package') {
    return trimSnapshotText(
      payload?.report?.summary
      || payload?.report?.title
      || `OpenClaw 收评包 ${payload?.report_date || payload?.reportDate || ''}`.trim()
    );
  }
  return trimSnapshotText(`${resolvedMode} snapshot`);
}

function sanitizeHistoricalSnapshotPayload(kind, payload = {}) {
  if (!payload || typeof payload !== 'object') return payload;
  if (kind === 'market-hub') {
    return {
      mode: payload.mode || null,
      label: payload.label || null,
      updatedAt: payload.updatedAt || null,
      source: payload.source || null,
      snapshot: payload.snapshot || null,
      sectors: (payload.sectors || []).slice(0, 16).map(item => ({
        ...item,
        members: (item.members || []).slice(0, 6).map(sanitizeSnapshotMember)
      })),
      trends: (payload.trends || []).map(item => ({
        ...item,
        points: (item.points || []).slice(-180)
      })),
      news: (payload.news || []).slice(0, 10).map(group => ({
        ...group,
        items: (group.items || []).slice(0, 8)
      })),
      newsMeta: payload.newsMeta || null,
      quant: payload.quant || null,
      report: payload.report || null,
      realtime: payload.realtime || null
    };
  }
  if (kind === 'realtime-hot') {
    return {
      mode: payload.mode || null,
      targetFreshMs: Number(payload.targetFreshMs || 0),
      trackedCount: Number(payload.trackedCount || 0),
      coverageCount: Number(payload.coverageCount || 0),
      liveCount: Number(payload.liveCount || 0),
      warmCount: Number(payload.warmCount || 0),
      staleCount: Number(payload.staleCount || 0),
      missingCount: Number(payload.missingCount || 0),
      worstAgeMs: payload.worstAgeMs == null ? null : Number(payload.worstAgeMs),
      lastWarmAt: payload.lastWarmAt || null,
      lastSuccessAt: payload.lastSuccessAt || null,
      lastError: payload.lastError || null,
      providers: payload.providers || {},
      symbols: (payload.symbols || []).slice(0, 24).map(item => ({
        symbol: item.symbol,
        mode: item.mode,
        name: item.name || item.symbol,
        source: item.source || null,
        ageMs: item.ageMs == null ? null : Number(item.ageMs),
        freshness: item.freshness || null,
        updatedAt: item.updatedAt || null,
        price: item.price == null ? null : Number(item.price),
        changePct: item.changePct == null ? null : Number(item.changePct)
      }))
    };
  }
  if (kind === 'sim-summary') {
    return {
      mode: payload.mode || null,
      label: payload.label || null,
      updatedAt: payload.updatedAt || null,
      initialCapital: Number(payload.initialCapital || 0),
      cash: Number(payload.cash || 0),
      marketValue: Number(payload.marketValue || 0),
      equity: Number(payload.equity || 0),
      totalPnl: Number(payload.totalPnl || 0),
      totalPct: Number(payload.totalPct || 0),
      dayPnl: Number(payload.dayPnl || 0),
      dayPct: Number(payload.dayPct || 0),
      monPnl: Number(payload.monPnl || 0),
      monPct: Number(payload.monPct || 0),
      goals: payload.goals || {},
      simulation: payload.simulation || null,
      positions: (payload.positions || []).slice(0, 20),
      trades: (payload.trades || []).slice(0, 40),
      behaviorLogs: (payload.behaviorLogs || []).slice(0, 24),
      marketLogs: (payload.marketLogs || []).slice(0, 24),
      candidateSnapshot: (payload.candidateSnapshot || []).slice(0, 12),
      digest: payload.digest || null
    };
  }
  if (kind === 'risk-digest') {
    return {
      mode: payload.mode || null,
      updatedAt: payload.updatedAt || null,
      risk: payload.risk || null,
      digest: payload.digest || null
    };
  }
  if (kind === 'now-picks') {
    return {
      mode: payload.mode || null,
      label: payload.label || null,
      updatedAt: payload.updatedAt || null,
      picks: (payload.picks || []).slice(0, 16)
    };
  }
  if (kind === 'alert-center') {
    return {
      mode: payload.mode || null,
      updatedAt: payload.updatedAt || null,
      alertCenter: payload.alertCenter || null
    };
  }
  if (kind === 'candidate-scan') {
    return {
      mode: payload.mode || null,
      label: payload.label || null,
      updatedAt: payload.updatedAt || null,
      list: (payload.list || []).slice(0, 24).map(item => ({
        ...item,
        levels: item?.levels || null
      }))
    };
  }
  if (kind === 'morning-brief') {
    return {
      mode: payload.mode || null,
      label: payload.label || null,
      text: payload.text || '',
      updatedAt: payload.updatedAt || null,
      buyable: (payload.buyable || []).slice(0, 6),
      watch: (payload.watch || []).slice(0, 6),
      planPool: (payload.planPool || []).slice(0, 12)
    };
  }
  if (kind === 'close-review') {
    return {
      mode: payload.mode || null,
      label: payload.label || null,
      updatedAt: payload.updatedAt || null,
      reviewText: payload.reviewText || '',
      planText: payload.planText || '',
      focus: payload.focus || null,
      sim: payload.sim || null,
      market: (payload.market || []).slice(0, 8)
    };
  }
  if (kind === 'openclaw-headlines') {
    return {
      source: payload.source || null,
      sourceMode: payload.sourceMode || payload?.headlines?.source_mode || null,
      fetchedAt: payload.fetchedAt || payload?.headlines?.fetched_at || null,
      headlines: payload.headlines || null,
      filings: payload.filings || null
    };
  }
  if (kind === 'openclaw-close-package') {
    return {
      report_date: payload.report_date || payload.reportDate || null,
      report: payload.report || null,
      quality: payload.quality || null,
      market_overview: payload.market_overview || null,
      market_snapshot: payload.market_snapshot || null,
      headlines: payload.headlines || null,
      watchlist: Array.isArray(payload.watchlist) ? payload.watchlist.slice(0, 40) : []
    };
  }
  return payload;
}

function ensureSnapshotDir(kind, mode) {
  const resolvedKind = normalizeSnapshotKind(kind);
  const resolvedMode = normalizeSnapshotMode(mode, resolvedKind);
  const dir = path.join(SNAPSHOT_ROOT_DIR, resolvedKind, resolvedMode);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function pruneHistoricalSnapshotFiles(kind, mode) {
  const dir = ensureSnapshotDir(kind, mode);
  const cutoff = Date.now() - SNAPSHOT_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
    const dateText = entry.name.replace(/\.jsonl$/i, '');
    const ts = Date.parse(`${dateText}T00:00:00+08:00`);
    if (!Number.isFinite(ts)) continue;
    if (ts < cutoff) {
      try { fs.unlinkSync(path.join(dir, entry.name)); } catch {}
    }
  }
}

function appendHistoricalSnapshot(kind, mode, payload = {}, options = {}) {
  const resolvedKind = normalizeSnapshotKind(kind);
  const resolvedMode = normalizeSnapshotMode(mode, resolvedKind);
  const capturedAtRaw = options.capturedAt || payload?.updatedAt || payload?.fetchedAt || new Date().toISOString();
  const capturedAt = Number.isFinite(Date.parse(capturedAtRaw))
    ? new Date(capturedAtRaw).toISOString()
    : new Date().toISOString();
  const dedupeKey = String(options.dedupeKey || '').trim() || null;
  const stateKey = `${resolvedKind}:${resolvedMode}`;
  const previous = SNAPSHOT_WRITE_STATE.get(stateKey);
  const minIntervalMs = Math.max(0, Number(options.minIntervalMs || 0));
  const capturedMs = Date.parse(capturedAt) || Date.now();
  if (!options.force && previous) {
    if (dedupeKey && previous.dedupeKey === dedupeKey) return null;
    if (minIntervalMs > 0 && Number.isFinite(previous.lastWrittenAt) && (capturedMs - previous.lastWrittenAt) < minIntervalMs) {
      return null;
    }
  }
  const date = normalizeSnapshotDate(options.date || capturedAt);
  const filePath = path.join(ensureSnapshotDir(resolvedKind, resolvedMode), `${date}.jsonl`);
  const sanitizedPayload = sanitizeHistoricalSnapshotPayload(resolvedKind, payload);
  const entry = {
    id: `${capturedMs}-${Math.floor(Math.random() * 1000)}`,
    kind: resolvedKind,
    mode: resolvedMode,
    date,
    capturedAt,
    source: options.source || payload?.source || null,
    summary: trimSnapshotText(options.summary || buildHistoricalSnapshotSummary(resolvedKind, resolvedMode, sanitizedPayload)),
    payload: sanitizedPayload
  };
  fs.appendFileSync(filePath, `${JSON.stringify(entry)}\n`, 'utf8');
  SNAPSHOT_WRITE_STATE.set(stateKey, {
    lastWrittenAt: capturedMs,
    dedupeKey
  });
  pruneHistoricalSnapshotFiles(resolvedKind, resolvedMode);
  return entry;
}

function listHistoricalSnapshotDates(kind, mode, limit = 20) {
  const resolvedKind = normalizeSnapshotKind(kind);
  const resolvedMode = normalizeSnapshotMode(mode, resolvedKind);
  const dir = ensureSnapshotDir(resolvedKind, resolvedMode);
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.jsonl'))
    .map(entry => entry.name.replace(/\.jsonl$/i, ''))
    .sort((a, b) => String(b).localeCompare(String(a)))
    .slice(0, Math.max(1, Math.min(60, Number(limit || 20) || 20)));
}

function readHistoricalSnapshots(kind, mode, { date = '', limit = 20, includePayload = false } = {}) {
  const resolvedKind = normalizeSnapshotKind(kind);
  const resolvedMode = normalizeSnapshotMode(mode, resolvedKind);
  const resolvedLimit = Math.max(1, Math.min(200, Number(limit || 20) || 20));
  const dir = ensureSnapshotDir(resolvedKind, resolvedMode);
  const dates = date
    ? [normalizeSnapshotDate(date)]
    : listHistoricalSnapshotDates(resolvedKind, resolvedMode, 90);
  const rows = [];
  for (const currentDate of dates) {
    const filePath = path.join(dir, `${currentDate}.jsonl`);
    if (!fs.existsSync(filePath)) continue;
    const lines = fs.readFileSync(filePath, 'utf8')
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
      .reverse();
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line);
        rows.push(includePayload ? parsed : {
          id: parsed.id || null,
          kind: parsed.kind || resolvedKind,
          mode: parsed.mode || resolvedMode,
          date: parsed.date || currentDate,
          capturedAt: parsed.capturedAt || null,
          source: parsed.source || null,
          summary: parsed.summary || ''
        });
      } catch {}
      if (rows.length >= resolvedLimit) return rows;
    }
  }
  return rows;
}

function normalizeReplayAsOfDate(value = '') {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  const ts = Date.parse(raw);
  if (!Number.isFinite(ts)) return '';
  return shanghaiDateParts(new Date(ts)).date;
}

function findHistoricalSnapshotEntry(kind, mode, asOfDate = '', includePayload = true) {
  const resolvedKind = normalizeSnapshotKind(kind);
  const resolvedMode = normalizeSnapshotMode(mode, resolvedKind);
  const targetDate = normalizeReplayAsOfDate(asOfDate);
  const dates = listHistoricalSnapshotDates(resolvedKind, resolvedMode, 180)
    .filter(item => !targetDate || String(item) <= targetDate);
  for (const date of dates) {
    const rows = readHistoricalSnapshots(resolvedKind, resolvedMode, {
      date,
      limit: 1,
      includePayload
    });
    if (rows.length) return rows[0];
  }
  return null;
}

function countReplayNewsItems(payload = null) {
  return countNewsDigestItems(payload?.news || payload?.headlines?.groups || []);
}

function buildHistoricalReplayContext(mode = 'fusion', asOfDate = '') {
  const resolvedMode = normalizeMarketMode(mode);
  const targetDate = normalizeReplayAsOfDate(asOfDate);
  if (!targetDate) return null;
  const marketHubEntry = findHistoricalSnapshotEntry('market-hub', resolvedMode, targetDate, true);
  const headlinesEntry = findHistoricalSnapshotEntry('openclaw-headlines', 'apac', targetDate, true);
  const closePackageEntry = findHistoricalSnapshotEntry('openclaw-close-package', 'apac', targetDate, true);
  const morningBriefEntry = findHistoricalSnapshotEntry('morning-brief', resolvedMode, targetDate, true);
  const closeReviewEntry = findHistoricalSnapshotEntry('close-review', resolvedMode, targetDate, true);
  const available = [];
  if (marketHubEntry) available.push('market-hub');
  if (headlinesEntry) available.push('openclaw-headlines');
  if (closePackageEntry) available.push('openclaw-close-package');
  if (morningBriefEntry) available.push('morning-brief');
  if (closeReviewEntry) available.push('close-review');
  return {
    enabled: true,
    mode: resolvedMode,
    asOfDate: targetDate,
    availableKinds: available,
    summary: trimSnapshotText([
      marketHubEntry ? `${resolvedMode} 市场总览快照 ${marketHubEntry.date}` : '',
      headlinesEntry ? `新闻扫描 ${headlinesEntry.date}` : '',
      closePackageEntry ? `收评包 ${closePackageEntry.date}` : '',
      morningBriefEntry ? `早盘简报 ${morningBriefEntry.date}` : '',
      closeReviewEntry ? `收盘复盘 ${closeReviewEntry.date}` : ''
    ].filter(Boolean).join('｜'), 220),
    marketHub: marketHubEntry ? {
      date: marketHubEntry.date,
      capturedAt: marketHubEntry.capturedAt || null,
      summary: marketHubEntry.summary || '',
      payload: marketHubEntry.payload || null,
      cards: Number(marketHubEntry?.payload?.snapshot?.cards?.length || 0),
      sectors: Number(marketHubEntry?.payload?.sectors?.length || 0),
      newsCount: countReplayNewsItems(marketHubEntry?.payload || null)
    } : null,
    headlines: headlinesEntry ? {
      date: headlinesEntry.date,
      capturedAt: headlinesEntry.capturedAt || null,
      summary: headlinesEntry.summary || '',
      payload: headlinesEntry.payload || null,
      headlineCount: Number(headlinesEntry?.payload?.headlines?.count || headlinesEntry?.payload?.headlines?.headlines?.length || 0),
      filingCount: Number(headlinesEntry?.payload?.filings?.count || headlinesEntry?.payload?.filings?.filings?.length || 0)
    } : null,
    closePackage: closePackageEntry ? {
      date: closePackageEntry.date,
      capturedAt: closePackageEntry.capturedAt || null,
      summary: closePackageEntry.summary || '',
      payload: closePackageEntry.payload || null,
      reportTitle: closePackageEntry?.payload?.report?.title || null
    } : null,
    morningBrief: morningBriefEntry ? {
      date: morningBriefEntry.date,
      capturedAt: morningBriefEntry.capturedAt || null,
      summary: morningBriefEntry.summary || '',
      payload: morningBriefEntry.payload || null
    } : null,
    closeReview: closeReviewEntry ? {
      date: closeReviewEntry.date,
      capturedAt: closeReviewEntry.capturedAt || null,
      summary: closeReviewEntry.summary || '',
      payload: closeReviewEntry.payload || null
    } : null
  };
}

function buildHistoricalSimSummary(mode = 'cn', asOfDate = '') {
  const resolvedMode = normalizeMarketMode(mode);
  const targetDate = normalizeReplayAsOfDate(asOfDate);
  if (!targetDate) return null;
  const entry = findHistoricalSnapshotEntry('sim-summary', resolvedMode, targetDate, true);
  if (!entry?.payload) return null;
  return {
    ...entry.payload,
    replayContext: {
      enabled: true,
      asOfDate: targetDate,
      snapshotDate: entry.date || targetDate,
      capturedAt: entry.capturedAt || null,
      summary: entry.summary || `模拟账户已切换到 ${targetDate} 的历史快照。`
    },
    digest: {
      ...(entry.payload.digest || {}),
      replayContext: {
        enabled: true,
        asOfDate: targetDate,
        snapshotDate: entry.date || targetDate,
        summary: entry.summary || `模拟账户已切换到 ${targetDate} 的历史快照。`
      }
    }
  };
}

function buildHistoricalMarketHubPaperSummary(mode = 'cn', asOfDate = '') {
  function mapReplayToPaperSummary(resolvedMode, targetDate, replay) {
    const positions = (Array.isArray(replay?.positions) ? replay.positions : [])
      .map(item => ({
        symbol: item.symbol || item.code || '',
        name: item.name || item.code || item.symbol || '',
        shares: Number(item.shares || 0),
        cost: Number(item.cost || 0),
        price: Number(item.price || 0),
        value: Number(item.value || 0),
        pnl: Number(item.pnl || 0),
        market: item.market || resolvedMode
      }))
      .filter(item => item.symbol)
      .sort((a, b) => Number(b.value || 0) - Number(a.value || 0));
    const trades = (Array.isArray(replay?.trades) ? replay.trades : [])
      .slice(0, 20)
      .map(item => ({
        ...item,
        symbol: item.symbol || item.code || '',
        name: item.name || item.code || item.symbol || ''
      }));
    return {
      mode: resolvedMode,
      initialCapital: Number(replay?.initialCapital || 0),
      cash: Number(replay?.cash || 0),
      marketValue: Number(replay?.marketValue || 0),
      equity: Number(replay?.equity || 0),
      totalPnl: Number(replay?.totalPnl || 0),
      positions,
      trades,
      lotSize: modeLotSize(resolvedMode),
      replayContext: {
        enabled: true,
        asOfDate: targetDate,
        snapshotAvailable: true,
        snapshotDate: replay?.replayContext?.snapshotDate || targetDate,
        capturedAt: replay?.replayContext?.capturedAt || null,
        summary: replay?.replayContext?.summary || `模拟账户已切换到 ${targetDate} 的历史快照。`
      }
    };
  }

  const resolvedMode = normalizeMarketMode(mode);
  const targetDate = normalizeReplayAsOfDate(asOfDate);
  if (!targetDate) return null;
  const replay = buildHistoricalSimSummary(resolvedMode, targetDate);
  if (resolvedMode === 'fusion' && !replay) {
    const families = (MARKET_HUB_MODE_DEFS.fusion?.families || ['cn', 'hk', 'jp', 'kr'])
      .map(item => normalizeMarketMode(item))
      .filter(item => item !== 'fusion');
    const bundles = families
      .map(item => ({ mode: item, replay: buildHistoricalSimSummary(item, targetDate) }))
      .filter(item => item.replay);
    if (bundles.length) {
      const positions = bundles
        .flatMap(item => (Array.isArray(item.replay.positions) ? item.replay.positions : []).map(row => ({
          symbol: row.symbol || row.code || '',
          name: row.name || row.code || row.symbol || '',
          shares: Number(row.shares || 0),
          cost: Number(row.cost || 0),
          price: Number(row.price || 0),
          value: Number(row.value || 0),
          pnl: Number(row.pnl || 0),
          market: row.market || item.mode
        })))
        .filter(item => item.symbol)
        .sort((a, b) => Number(b.value || 0) - Number(a.value || 0));
      const trades = bundles
        .flatMap(item => (Array.isArray(item.replay.trades) ? item.replay.trades : []).map(row => ({
          ...row,
          symbol: row.symbol || row.code || '',
          name: row.name || row.code || row.symbol || '',
          market: row.market || item.mode
        })))
        .sort((a, b) => String(b.time || '').localeCompare(String(a.time || '')))
        .slice(0, 20);
      const breakdown = bundles.map(item => ({
        mode: item.mode,
        label: getModeDisplayLabel(item.mode),
        initialCapital: Number(item.replay.initialCapital || 0),
        cash: Number(item.replay.cash || 0),
        marketValue: Number(item.replay.marketValue || 0),
        equity: Number(item.replay.equity || 0),
        totalPnl: Number(item.replay.totalPnl || 0),
        snapshotDate: item.replay.replayContext?.snapshotDate || targetDate
      }));
      return {
        mode: resolvedMode,
        initialCapital: Number(breakdown.reduce((sum, item) => sum + Number(item.initialCapital || 0), 0).toFixed(2)),
        cash: Number(breakdown.reduce((sum, item) => sum + Number(item.cash || 0), 0).toFixed(2)),
        marketValue: Number(breakdown.reduce((sum, item) => sum + Number(item.marketValue || 0), 0).toFixed(2)),
        equity: Number(breakdown.reduce((sum, item) => sum + Number(item.equity || 0), 0).toFixed(2)),
        totalPnl: Number(breakdown.reduce((sum, item) => sum + Number(item.totalPnl || 0), 0).toFixed(2)),
        positions,
        trades,
        lotSize: modeLotSize(resolvedMode),
        modeBreakdown: breakdown,
        replayContext: {
          enabled: true,
          asOfDate: targetDate,
          snapshotAvailable: true,
          snapshotDate: targetDate,
          sourceModes: breakdown.map(item => item.mode),
          summary: `融合模式历史持仓由 ${breakdown.map(item => item.label).join(' / ')} 的历史模拟快照聚合生成。`
        }
      };
    }
  }
  if (!replay) {
    return {
      mode: resolvedMode,
      initialCapital: 0,
      cash: 0,
      marketValue: 0,
      equity: 0,
      totalPnl: 0,
      positions: [],
      trades: [],
      lotSize: modeLotSize(resolvedMode),
      replayContext: {
        enabled: true,
        asOfDate: targetDate,
        snapshotAvailable: false,
        summary: `未找到 ${getModeDisplayLabel(resolvedMode)} 在 ${targetDate} 的模拟账户快照。`
      }
    };
  }
  return mapReplayToPaperSummary(resolvedMode, targetDate, replay);
}

function buildHistoricalRiskSnapshot(mode = 'cn', asOfDate = '') {
  const resolvedMode = normalizeMarketMode(mode);
  const targetDate = normalizeReplayAsOfDate(asOfDate);
  if (!targetDate) return null;
  const entry = findHistoricalSnapshotEntry('risk-digest', resolvedMode, targetDate, true);
  if (!entry?.payload) return null;
  return {
    mode: resolvedMode,
    risk: entry.payload.risk || null,
    digest: {
      ...(entry.payload.digest || {}),
      replayContext: {
        enabled: true,
        asOfDate: targetDate,
        snapshotDate: entry.date || targetDate,
        summary: entry.summary || `风控中心已切换到 ${targetDate} 的历史快照。`
      }
    },
    replayContext: {
      enabled: true,
      asOfDate: targetDate,
      snapshotDate: entry.date || targetDate,
      capturedAt: entry.capturedAt || null,
      summary: entry.summary || `风控中心已切换到 ${targetDate} 的历史快照。`
    }
  };
}

function buildHistoricalNowPicks(mode = 'cn', asOfDate = '') {
  const resolvedMode = normalizeMarketMode(mode);
  const targetDate = normalizeReplayAsOfDate(asOfDate);
  if (!targetDate) return null;
  const entry = findHistoricalSnapshotEntry('now-picks', resolvedMode, targetDate, true);
  if (!entry?.payload) return null;
  return {
    ok: true,
    ...entry.payload,
    replayContext: {
      enabled: true,
      asOfDate: targetDate,
      snapshotDate: entry.date || targetDate,
      capturedAt: entry.capturedAt || null,
      summary: entry.summary || `当下推荐已切换到 ${targetDate} 的历史快照。`
    }
  };
}

function buildHistoricalAlertCenter(mode = 'cn', asOfDate = '') {
  const resolvedMode = normalizeMarketMode(mode);
  const targetDate = normalizeReplayAsOfDate(asOfDate);
  if (!targetDate) return null;
  const entry = findHistoricalSnapshotEntry('alert-center', resolvedMode, targetDate, true);
  if (!entry?.payload) return null;
  return {
    ok: true,
    mode: resolvedMode,
    alertCenter: entry.payload.alertCenter || null,
    replayContext: {
      enabled: true,
      asOfDate: targetDate,
      snapshotDate: entry.date || targetDate,
      capturedAt: entry.capturedAt || null,
      summary: entry.summary || `告警中心已切换到 ${targetDate} 的历史快照。`
    }
  };
}

function filterLegacyCandidateList(list = [], filter = 'all') {
  const normalizedFilter = String(filter || 'all').trim();
  if (!normalizedFilter || normalizedFilter === 'all' || normalizedFilter === '全部') {
    return Array.isArray(list) ? list.slice() : [];
  }
  return (Array.isArray(list) ? list : []).filter(item => String(item?.tag || '').trim() === normalizedFilter);
}

function buildHistoricalCandidateScan(mode = 'cn', asOfDate = '', filter = 'all') {
  const resolvedMode = normalizeMarketMode(mode);
  const targetDate = normalizeReplayAsOfDate(asOfDate);
  if (!targetDate) return null;
  const normalizedFilter = String(filter || 'all').trim() || 'all';
  let entry = findHistoricalSnapshotEntry('candidate-scan', resolvedMode, targetDate, true);
  let list = Array.isArray(entry?.payload?.list) ? entry.payload.list : [];
  let updatedAt = entry?.payload?.updatedAt || entry?.capturedAt || null;
  let capturedAt = entry?.capturedAt || null;
  let snapshotDate = entry?.date || targetDate;
  let summary = entry?.summary || '';

  if (!list.length) {
    const fallback = findHistoricalSnapshotEntry('sim-summary', resolvedMode, targetDate, true);
    const fallbackList = Array.isArray(fallback?.payload?.candidateSnapshot) ? fallback.payload.candidateSnapshot : [];
    if (fallbackList.length) {
      entry = fallback;
      list = fallbackList;
      updatedAt = fallback?.payload?.updatedAt || fallback?.capturedAt || updatedAt;
      capturedAt = fallback?.capturedAt || capturedAt;
      snapshotDate = fallback?.date || snapshotDate;
      summary = fallback?.summary || summary;
    }
  }

  if (!list.length) return null;
  return {
    ok: true,
    mode: resolvedMode,
    updatedAt,
    filter: normalizedFilter,
    list: filterLegacyCandidateList(list, normalizedFilter),
    replayContext: {
      enabled: true,
      asOfDate: targetDate,
      snapshotDate,
      capturedAt,
      summary: summary || `候选扫描已切换到 ${targetDate} 的历史快照。`
    }
  };
}

function listOpenClawSkillNames() {
  try {
    return new Set(
      fs.readdirSync(OPENCLAW_SKILLS_DIR, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && fs.existsSync(path.join(OPENCLAW_SKILLS_DIR, entry.name, 'SKILL.md')))
        .map(entry => entry.name)
    );
  } catch {
    return new Set();
  }
}

function normalizeOpenClawTaskConfig(taskName, rawConfig = {}) {
  if (!rawConfig || typeof rawConfig !== 'object') return null;
  const handler = String(rawConfig.handler || '').trim();
  const skill = String(rawConfig.skill || '').trim();
  if (!taskName || !handler || !skill) return null;
  return {
    handler,
    skill,
    description: String(rawConfig.description || '').trim(),
    legacy_skills: Array.isArray(rawConfig.legacy_skills)
      ? rawConfig.legacy_skills.map(item => String(item || '').trim()).filter(Boolean)
      : [],
    auxiliary_skills: Array.isArray(rawConfig.auxiliary_skills)
      ? rawConfig.auxiliary_skills.map(item => String(item || '').trim()).filter(Boolean)
      : []
  };
}

function loadOpenClawTaskRegistry() {
  const payload = readJsonObject(OPENCLAW_TASK_REGISTRY_PATH, {});
  const tasks = payload.tasks && typeof payload.tasks === 'object' ? payload.tasks : {};
  const normalized = {};
  for (const [taskName, rawConfig] of Object.entries(tasks)) {
    const config = normalizeOpenClawTaskConfig(taskName, rawConfig);
    if (config) normalized[taskName] = config;
  }
  return normalized;
}

function getOpenClawTaskConfig(task) {
  return OPENCLAW_TASK_REGISTRY[String(task || '').trim()] || null;
}

function getOpenClawTaskPrimarySkill(task, fallback = null) {
  return getOpenClawTaskConfig(task)?.skill || fallback;
}

function getOpenClawTaskAuxSkills(task) {
  const taskConfig = getOpenClawTaskConfig(task);
  return Array.isArray(taskConfig?.auxiliary_skills) ? [...taskConfig.auxiliary_skills] : [];
}

function getOpenClawExpectedSkills() {
  const ordered = [];
  for (const taskConfig of Object.values(OPENCLAW_TASK_REGISTRY)) {
    for (const skillName of [taskConfig.skill, ...(taskConfig.auxiliary_skills || [])]) {
      if (skillName && !ordered.includes(skillName)) ordered.push(skillName);
    }
  }
  return ordered;
}

function mergeOpenClawSkillRunRecords(primary = {}, legacy = {}) {
  const primaryRunAt = Date.parse(primary.lastRunAt || '') || 0;
  const legacyRunAt = Date.parse(legacy.lastRunAt || '') || 0;
  const latest = legacyRunAt > primaryRunAt ? legacy : primary;
  const latestSuccessPrimary = Date.parse(primary.lastSuccessAt || '') || 0;
  const latestSuccessLegacy = Date.parse(legacy.lastSuccessAt || '') || 0;
  return {
    ...primary,
    ...latest,
    name: primary.name || legacy.name || null,
    lastRunAt: latest.lastRunAt || primary.lastRunAt || legacy.lastRunAt || null,
    lastSuccessAt: latestSuccessLegacy > latestSuccessPrimary
      ? (legacy.lastSuccessAt || primary.lastSuccessAt || null)
      : (primary.lastSuccessAt || legacy.lastSuccessAt || null),
    durationMs: latest.durationMs ?? primary.durationMs ?? legacy.durationMs ?? null,
    runCount: Number(primary.runCount || 0) + Number(legacy.runCount || 0),
    failCount: Number(primary.failCount || 0) + Number(legacy.failCount || 0),
    error: latest.error || primary.error || legacy.error || null,
    meta: { ...(legacy.meta || {}), ...(primary.meta || {}) }
  };
}

function migrateOpenClawLegacySkills() {
  if (!store.openclaw?.skillRuns || typeof store.openclaw.skillRuns !== 'object') return;
  let changed = false;
  for (const [taskName, taskConfig] of Object.entries(OPENCLAW_TASK_REGISTRY)) {
    const primarySkill = taskConfig.skill;
    if (!primarySkill || !Array.isArray(taskConfig.legacy_skills) || !taskConfig.legacy_skills.length) continue;
    for (const legacySkill of taskConfig.legacy_skills) {
      const legacyRecord = store.openclaw.skillRuns[legacySkill];
      if (!legacyRecord) continue;
      store.openclaw.skillRuns[primarySkill] = mergeOpenClawSkillRunRecords(
        store.openclaw.skillRuns[primarySkill] || { name: primarySkill },
        legacyRecord
      );
      store.openclaw.skillRuns[primarySkill].name = primarySkill;
      delete store.openclaw.skillRuns[legacySkill];
      changed = true;
    }
    if (!OPENCLAW_AVAILABLE_SKILLS.has(primarySkill)) {
      console.warn(`OpenClaw task '${taskName}' references missing skill '${primarySkill}'.`);
    }
  }
  if (changed) saveStore();
}

migrateOpenClawLegacySkills();

function normalizeMarketMode(value = 'fusion') {
  const mode = String(value || '').trim().toLowerCase();
  return MARKET_HUB_MODE_DEFS[mode] ? mode : 'fusion';
}

function inferLegacyModeFromSymbol(symbol = '') {
  const raw = String(symbol || '').trim().toUpperCase();
  if (!raw) return 'fusion';
  const tdxSymbol = parseTongdaxinSymbol(raw);
  if (tdxSymbol.accepted && tdxSymbol.market) return tdxSymbol.market;
  if (/^\d{6}$/.test(raw)) return 'cn';
  if (/^\d{1,4}(\.HK)?$/.test(raw) || raw.endsWith('.HK') || raw === '^HSI') return 'hk';
  if (/^\d{4}(\.T)?$/.test(raw) || raw.endsWith('.T') || raw === '^N225') return 'jp';
  if (/^\d{6}\.(KS|KQ)$/.test(raw) || raw === '^KS11' || raw === '^KQ11') return 'kr';
  for (const key of ['cn', 'hk', 'jp', 'kr']) {
    const universe = [
      ...(MARKET_HUB_MODE_DEFS[key]?.primaries || []),
      ...((MARKET_HUB_PROXY_BOARDS[key] || []).flatMap(group => group.members || []))
    ];
    const matched = universe.find(item => {
      const candidates = [
        item.yahoo,
        normalizeYahooSymbol(item.yahoo || ''),
        item.alltick,
        item.id,
        item.label,
        item.code
      ]
        .filter(Boolean)
        .map(value => String(value).trim().toUpperCase());
      return candidates.includes(raw);
    });
    if (matched) return key;
  }
  return 'fusion';
}

function normalizeLegacyCode(mode, raw = '') {
  const resolvedMode = normalizeMarketMode(mode);
  const value = String(raw || '').trim().toUpperCase();
  if (!value) return '';
  const tdxSymbol = parseTongdaxinSymbol(value, resolvedMode);
  if (tdxSymbol.accepted) {
    if (resolvedMode === 'fusion') return tdxSymbol.normalized;
    if (tdxSymbol.market === resolvedMode) return tdxSymbol.normalized;
  }
  if (resolvedMode === 'fusion') {
    const inferredMode = inferLegacyModeFromSymbol(value);
    if (inferredMode !== 'fusion') return normalizeLegacyCode(inferredMode, value);
    if (/^\d{4}$/.test(value)) return `${value}.HK`;
    return value;
  }
  if (resolvedMode === 'cn') return value.replace(/[^0-9]/g, '').slice(0, 6);
  if (resolvedMode === 'hk') {
    if (/^\d{1,4}$/.test(value)) return `${value.padStart(4, '0')}.HK`;
    if (/^\d{1,4}\.HK$/.test(value)) return normalizeYahooSymbol(value);
    return value;
  }
  if (resolvedMode === 'jp') {
    if (/^\d{4}$/.test(value)) return `${value}.T`;
    return value;
  }
  if (resolvedMode === 'kr') {
    if (/^\d{6}$/.test(value)) return `${value}.KS`;
    return value;
  }
  return value;
}

function isValidLegacyCode(mode, raw = '') {
  const resolvedMode = normalizeMarketMode(mode);
  const value = normalizeLegacyCode(resolvedMode, raw);
  if (!value) return false;
  if (resolvedMode === 'cn') return /^\d{6}$/.test(value);
  if (resolvedMode === 'hk') return /^(?:\d{4}\.HK|\^HSI|[A-Z0-9._^-]{2,24})$/.test(value);
  if (resolvedMode === 'jp') return /^(?:\d{4}\.T|\^N225|[A-Z0-9._^-]{2,24})$/.test(value);
  if (resolvedMode === 'kr') return /^(?:\d{6}\.(KS|KQ)|\^KS11|\^KQ11|[A-Z0-9._^-]{2,24})$/.test(value);
  return isValidLegacyCode(inferLegacyModeFromSymbol(value), value);
}

function buildLegacySeedSymbols(mode) {
  const resolvedMode = normalizeMarketMode(mode);
  if (resolvedMode === 'cn') {
    const base = Array.from(new Set((store.watchlist || []).map(code => normalizeLegacyCode('cn', code)).filter(code => isValidLegacyCode('cn', code))));
    return base.length ? base.slice(0, 12) : ['600744', '601899', '000001'];
  }
  if (resolvedMode === 'fusion') {
    return ['cn', 'hk', 'jp', 'kr']
      .flatMap(key => buildLegacySeedSymbols(key).slice(0, 3))
      .filter(Boolean)
      .slice(0, 12);
  }
  const primaries = (MARKET_HUB_MODE_DEFS[resolvedMode]?.primaries || [])
    .map(item => normalizeLegacyCode(resolvedMode, item.yahoo || item.alltick || item.code || item.id))
    .filter(code => isValidLegacyCode(resolvedMode, code));
  const members = (MARKET_HUB_PROXY_BOARDS[resolvedMode] || [])
    .flatMap(group => (group.members || []).slice(0, 2))
    .map(member => normalizeLegacyCode(resolvedMode, member.yahoo || member.alltick || member.code || member.label))
    .filter(code => isValidLegacyCode(resolvedMode, code));
  return [...new Set([...primaries, ...members])].slice(0, 12);
}

function buildLegacyWatchGroups(watchlist = []) {
  return {
    core: watchlist.slice(0, 2),
    observe: watchlist.slice(2, 10),
    scalp: watchlist.slice(10, 14)
  };
}

function createLegacySimulator(mode, seed = {}) {
  const profile = MARKET_HUB_SYSTEM_PROFILES[mode] || MARKET_HUB_SYSTEM_PROFILES.fusion;
  const baseCapital = Number(seed.initialCapital ?? profile.simulation?.baseCapital ?? 100000);
  const defaultDailyAmount = Math.max(100, Math.round(baseCapital * 0.001));
  const currentGoals = seed.goals || {};
  const currentAuto = seed.auto || {};
  return {
    initialCapital: baseCapital,
    cash: Number(seed.cash ?? baseCapital),
    holdings: seed.holdings && typeof seed.holdings === 'object' ? seed.holdings : {},
    trades: Array.isArray(seed.trades) ? seed.trades : [],
    behaviorLogs: Array.isArray(seed.behaviorLogs) ? seed.behaviorLogs : [],
    marketLogs: Array.isArray(seed.marketLogs) ? seed.marketLogs : [],
    goals: {
      dailyPct: Number(currentGoals.dailyPct ?? (mode === 'fusion' ? 0.8 : 1.0)),
      monthlyPct: Number(currentGoals.monthlyPct ?? (mode === 'fusion' ? 6.0 : 8.0)),
      dailyAmount: Number(currentGoals.dailyAmount ?? defaultDailyAmount)
    },
    baselines: seed.baselines && typeof seed.baselines === 'object' ? seed.baselines : { day: null, month: null },
    auto: {
      enabled: currentAuto.enabled === undefined ? mode !== 'fusion' : !!currentAuto.enabled,
      buyThreshold: Number(currentAuto.buyThreshold ?? (mode === 'fusion' ? 72 : 70)),
      sellThreshold: Number(currentAuto.sellThreshold ?? (mode === 'fusion' ? 45 : 40)),
      maxBuyBudget: Number(currentAuto.maxBuyBudget ?? Math.max(3000, Math.round(baseCapital * 0.03))),
      intervalMin: Number(currentAuto.intervalMin ?? 15),
      lastRunAt: currentAuto.lastRunAt ?? null,
      lastAction: currentAuto.lastAction ?? null
    },
    marketPulse: seed.marketPulse && typeof seed.marketPulse === 'object'
      ? {
          lastLoggedAt: seed.marketPulse.lastLoggedAt ?? null,
          lastDigest: seed.marketPulse.lastDigest ?? null
        }
      : { lastLoggedAt: null, lastDigest: null },
    planPool: Array.isArray(seed.planPool) ? seed.planPool : [],
    closeReview: seed.closeReview && typeof seed.closeReview === 'object' ? seed.closeReview : { lastDate: null, lastAt: null },
    morningBrief: seed.morningBrief && typeof seed.morningBrief === 'object' ? seed.morningBrief : { lastDate: null, lastAt: null }
  };
}

function normalizeLegacyWorkspace(workspace, mode) {
  const resolvedMode = normalizeMarketMode(mode);
  const next = workspace && typeof workspace === 'object' ? workspace : {};
  const baseWatchlist = Array.isArray(next.watchlist) ? next.watchlist : buildLegacySeedSymbols(resolvedMode);
  const watchlist = [...new Set(baseWatchlist
    .map(code => normalizeLegacyCode(resolvedMode, code))
    .filter(code => isValidLegacyCode(resolvedMode, code)))].slice(0, 30);
  const rawGroups = next.watchGroups && typeof next.watchGroups === 'object'
    ? next.watchGroups
    : buildLegacyWatchGroups(watchlist);
  const watchGroups = { core: [], observe: [], scalp: [] };
  const assigned = new Set();
  for (const group of ['core', 'observe', 'scalp']) {
    const list = Array.isArray(rawGroups[group]) ? rawGroups[group] : [];
    for (const code of list) {
      const normalized = normalizeLegacyCode(resolvedMode, code);
      if (!watchlist.includes(normalized)) continue;
      if (assigned.has(normalized)) continue;
      assigned.add(normalized);
      watchGroups[group].push(normalized);
    }
  }
  for (const code of watchlist) {
    if (!assigned.has(code)) watchGroups.observe.push(code);
  }
  next.mode = resolvedMode;
  next.watchlist = watchlist;
  next.watchGroups = watchGroups;
  next.executionMap = next.executionMap && typeof next.executionMap === 'object' ? next.executionMap : {};
  next.simulator = createLegacySimulator(resolvedMode, next.simulator || {});
  next.createdAt = next.createdAt || new Date().toISOString();
  next.updatedAt = new Date().toISOString();
  return next;
}

function createLegacyModeWorkspace(mode, seed = {}) {
  return normalizeLegacyWorkspace({
    mode,
    watchlist: seed.watchlist || buildLegacySeedSymbols(mode),
    watchGroups: seed.watchGroups,
    executionMap: seed.executionMap || {},
    simulator: seed.simulator || {},
    createdAt: seed.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString()
  }, mode);
}

function syncLegacyRootWorkspace(mode = 'cn') {
  const resolvedMode = normalizeMarketMode(mode);
  if (resolvedMode !== 'cn') return;
  const workspace = store.modeWorkspaces?.cn;
  if (!workspace) return;
  store.watchlist = workspace.watchlist;
  store.watchGroups = workspace.watchGroups;
  store.executionMap = workspace.executionMap;
  store.simulator = workspace.simulator;
}

function ensureLegacyModeWorkspaces() {
  if (!store.modeWorkspaces || typeof store.modeWorkspaces !== 'object') store.modeWorkspaces = {};
  if (!store.modeWorkspaces.cn) {
    store.modeWorkspaces.cn = createLegacyModeWorkspace('cn', {
      watchlist: store.watchlist,
      watchGroups: store.watchGroups,
      executionMap: store.executionMap,
      simulator: store.simulator
    });
  } else {
    store.modeWorkspaces.cn = normalizeLegacyWorkspace(store.modeWorkspaces.cn, 'cn');
  }
  for (const mode of LEGACY_MARKET_MODES.filter(item => item !== 'cn')) {
    if (!store.modeWorkspaces[mode]) {
      store.modeWorkspaces[mode] = createLegacyModeWorkspace(mode);
    } else {
      store.modeWorkspaces[mode] = normalizeLegacyWorkspace(store.modeWorkspaces[mode], mode);
    }
  }
  syncLegacyRootWorkspace('cn');
  return store.modeWorkspaces;
}

function getLegacyModeWorkspace(mode = 'cn') {
  const resolvedMode = normalizeMarketMode(mode);
  ensureLegacyModeWorkspaces();
  if (!store.modeWorkspaces[resolvedMode]) {
    store.modeWorkspaces[resolvedMode] = createLegacyModeWorkspace(resolvedMode);
  }
  store.modeWorkspaces[resolvedMode] = normalizeLegacyWorkspace(store.modeWorkspaces[resolvedMode], resolvedMode);
  if (resolvedMode === 'cn') syncLegacyRootWorkspace('cn');
  return store.modeWorkspaces[resolvedMode];
}

function getLegacyWatchNewsCache(mode = 'cn') {
  const workspace = getLegacyModeWorkspace(mode);
  const snapshot = workspace.watchNewsCache && typeof workspace.watchNewsCache === 'object'
    ? workspace.watchNewsCache
    : null;
  if (!snapshot || !Array.isArray(snapshot.rows)) return null;
  const updatedAt = snapshot.updatedAt || null;
  const ageMs = getIsoAgeMsOrNull(updatedAt);
  const fresh = ageMs !== null && ageMs <= WATCH_NEWS_CACHE_TTL_MS;
  const usable = ageMs !== null && ageMs <= WATCH_NEWS_STALE_TTL_MS;
  if (!fresh && !usable) return null;
  return {
    updatedAt,
    rows: snapshot.rows,
    sourceMode: snapshot.sourceMode || null,
    stale: !fresh,
    ageMs
  };
}

function writeLegacyWatchNewsCache(mode = 'cn', rows = [], meta = {}) {
  const workspace = getLegacyModeWorkspace(mode);
  workspace.watchNewsCache = {
    updatedAt: new Date().toISOString(),
    rows: Array.isArray(rows) ? rows : [],
    sourceMode: meta.sourceMode || null
  };
  saveStore();
  return workspace.watchNewsCache;
}

function sliceWatchNewsRows(rows = [], limitPerStock = 2) {
  const limit = Math.max(1, Math.min(5, Number(limitPerStock || 2)));
  return (Array.isArray(rows) ? rows : []).map(row => ({
    ...row,
    items: Array.isArray(row?.items) ? row.items.slice(0, limit) : []
  }));
}

function describeLegacyTrend(changePct) {
  const pct = Number(changePct || 0);
  if (pct >= 2.5) return '偏强上行';
  if (pct <= -2.5) return '偏弱回落';
  return '中性震荡';
}

function buildLegacyModeMeta(mode) {
  const resolvedMode = normalizeMarketMode(mode);
  return {
    mode: resolvedMode,
    label: MARKET_HUB_MODE_DEFS[resolvedMode]?.label || resolvedMode,
    profile: MARKET_HUB_SYSTEM_PROFILES[resolvedMode] || MARKET_HUB_SYSTEM_PROFILES.fusion
  };
}

ensureLegacyModeWorkspaces();

function buildDefaultRiskProfile(mode = 'cn') {
  const resolvedMode = normalizeMarketMode(mode);
  if (resolvedMode === 'fusion') {
    return { mode: '稳健', maxPositionPct: 18, stopLossPct: 4, takeProfitPct: 10, note: '融合模式优先做跨市场仓位调度和组合防守。' };
  }
  if (resolvedMode === 'hk') {
    return { mode: '平衡', maxPositionPct: 20, stopLossPct: 5, takeProfitPct: 12, note: '港股波动大于沪深A，优先做权重和主题共振。' };
  }
  if (resolvedMode === 'jp') {
    return { mode: '平衡', maxPositionPct: 18, stopLossPct: 4, takeProfitPct: 10, note: '日股重点看汇率与产业链联动，不做高频追脉冲。' };
  }
  if (resolvedMode === 'kr') {
    return { mode: '平衡', maxPositionPct: 18, stopLossPct: 4.5, takeProfitPct: 11, note: '韩股权重集中，注意半导体链回撤。' };
  }
  return { mode: '平衡', maxPositionPct: 25, stopLossPct: 5, takeProfitPct: 12, note: '默认：不追高，先看确认信号。' };
}

function normalizeRiskProfile(profile, mode = 'cn') {
  const defaults = buildDefaultRiskProfile(mode);
  const next = profile && typeof profile === 'object' ? profile : {};
  return {
    mode: String(next.mode || defaults.mode),
    maxPositionPct: Number(next.maxPositionPct ?? defaults.maxPositionPct),
    stopLossPct: Number(next.stopLossPct ?? defaults.stopLossPct),
    takeProfitPct: Number(next.takeProfitPct ?? defaults.takeProfitPct),
    note: String(next.note ?? defaults.note)
  };
}

function ensureRiskProfiles() {
  if (!store.riskProfiles || typeof store.riskProfiles !== 'object') store.riskProfiles = {};
  for (const mode of LEGACY_MARKET_MODES) {
    store.riskProfiles[mode] = normalizeRiskProfile(store.riskProfiles[mode], mode);
  }
  if (store.riskProfile && typeof store.riskProfile === 'object') {
    store.riskProfiles.cn = normalizeRiskProfile({ ...store.riskProfiles.cn, ...store.riskProfile }, 'cn');
  }
  store.riskProfile = store.riskProfiles.cn;
}

function getRiskProfile(mode = 'cn') {
  const resolvedMode = normalizeMarketMode(mode);
  ensureRiskProfiles();
  return store.riskProfiles[resolvedMode];
}

function inferReviewModeFromText(text = '') {
  const input = String(text || '');
  if (input.includes('[港股]')) return 'hk';
  if (input.includes('[日股]')) return 'jp';
  if (input.includes('[韩股]')) return 'kr';
  if (input.includes('[融合大屏]')) return 'fusion';
  if (input.includes('[沪深A]')) return 'cn';
  return null;
}

function normalizeReviewLogEntry(entry = {}) {
  const raw = entry && typeof entry === 'object' ? entry : {};
  return {
    id: raw.id || Date.now(),
    text: String(raw.text || ''),
    tag: String(raw.tag || '待观察'),
    time: raw.time || new Date().toISOString(),
    mode: normalizeMarketMode(raw.mode || inferReviewModeFromText(raw.text) || 'cn')
  };
}

function pushReviewLog({ text, tag = '待观察', mode = 'cn', time = new Date().toISOString() } = {}) {
  if (!text) return;
  store.reviewLogs.unshift(normalizeReviewLogEntry({ id: Date.now() + Math.floor(Math.random() * 1000), text, tag, time, mode }));
  store.reviewLogs = store.reviewLogs.slice(0, 400);
}

ensureRiskProfiles();
if (!Array.isArray(store.reviewLogs)) store.reviewLogs = [];
store.reviewLogs = store.reviewLogs.map(item => normalizeReviewLogEntry(item)).slice(0, 400);

const MARKET_HUB_STRATEGY_BOARDS = {
  cn: [
    {
      name: '科技成长',
      members: [
        { label: '中际旭创', yahoo: '300308.SZ' },
        { label: '海光信息', yahoo: '688041.SS' },
        { label: '中芯国际', yahoo: '688981.SS' }
      ]
    },
    {
      name: '高股息金融',
      members: [
        { label: '招商银行', yahoo: '600036.SS' },
        { label: '中国平安', yahoo: '601318.SS' },
        { label: '长江电力', yahoo: '600900.SS' }
      ]
    },
    {
      name: '资源周期',
      members: [
        { label: '紫金矿业', yahoo: '601899.SS' },
        { label: '中国神华', yahoo: '601088.SS' },
        { label: '洛阳钼业', yahoo: '603993.SS' }
      ]
    },
    {
      name: '新能源链',
      members: [
        { label: '宁德时代', yahoo: '300750.SZ' },
        { label: '比亚迪', yahoo: '002594.SZ' },
        { label: '阳光电源', yahoo: '300274.SZ' }
      ]
    },
    {
      name: '消费内需',
      members: [
        { label: '贵州茅台', yahoo: '600519.SS' },
        { label: '五粮液', yahoo: '000858.SZ' },
        { label: '伊利股份', yahoo: '600887.SS' }
      ]
    },
    {
      name: '医药创新',
      members: [
        { label: '恒瑞医药', yahoo: '600276.SS' },
        { label: '迈瑞医疗', yahoo: '300760.SZ' },
        { label: '联影医疗', yahoo: '688271.SS' }
      ]
    },
    {
      name: '军工高端',
      members: [
        { label: '中航沈飞', yahoo: '600760.SS' },
        { label: '振华科技', yahoo: '000733.SZ' },
        { label: '洪都航空', yahoo: '600316.SS' }
      ]
    },
    {
      name: '通信算力',
      members: [
        { label: '中兴通讯', yahoo: '000063.SZ' },
        { label: '中国移动', yahoo: '600941.SS' },
        { label: '海康威视', yahoo: '002415.SZ' }
      ]
    },
    {
      name: '基建出海',
      members: [
        { label: '中国中铁', yahoo: '601390.SS' },
        { label: '中国交建', yahoo: '601800.SS' },
        { label: '三一重工', yahoo: '600031.SS' }
      ]
    },
    {
      name: '传媒平台',
      members: [
        { label: '东方财富', yahoo: '300059.SZ' },
        { label: '同花顺', yahoo: '300033.SZ' },
        { label: '科大讯飞', yahoo: '002230.SZ' }
      ]
    }
  ]
};
const MARKET_HUB_STRATEGY_DEFS = {
  trend_guard: {
    id: 'trend_guard',
    name: '趋势防守',
    style: '指数顺势',
    horizon: '中短周期',
    description: '用 20/50 日均线确认主趋势，趋势不在就空仓，优先控制回撤。',
    edge: '更像资深资金经理的底仓节奏器，不靠猜顶部和底部。'
  },
  breakout_pulse: {
    id: 'breakout_pulse',
    name: '突破脉冲',
    style: '事件跟随',
    horizon: '波段',
    description: '只在 55 日新高和 20 日线上方追随趋势，跌回均线就退出。',
    edge: '适合主题性行情和加速段，宁可错过，不去低质量试错。'
  },
  sector_rotation: {
    id: 'sector_rotation',
    name: '板块轮动',
    style: '相对强弱',
    horizon: '周频切换',
    description: '在模式内选择 20 日动量最强的板块代理，只在风险偏好为正时切换。',
    edge: '最接近把几十年的主观轮动经验压成可复用流程。'
  }
};
const MARKET_HUB_VALUE_PROFILES = {
  fusion: {
    thesis: '把亚太跨市场温度、板块轮动和晚间结论压成一套可复用的投委会操作系统。',
    monetize: ['投顾顾问版日报', '家办/私募内部看板', '跨市场信号订阅'],
    moat: '不是单纯卖数据，而是卖“经验流程化 + 回测可解释 + 交付标准化”。',
    outputs: ['亚太收评', '模式切换看板', '跨市场轮动回测', '次日作战卡']
  },
  cn: {
    thesis: '把 A 股情绪、主线板块和风格切换做成可执行的日内到波段研究台。',
    monetize: ['A 股主线日报', '情绪雷达订阅', '龙头回踩策略库'],
    moat: '客户买的是节奏判断和执行过滤器，不是一个涨跌幅列表。',
    outputs: ['行业宽度快照', '情绪退潮过滤', '龙头观察池', '日终回测复盘']
  },
  hk: {
    thesis: '把港股权重、互联网、AH 联动和港股通资金叙事整成一套主题交易操作台。',
    monetize: ['港股主题订阅', '港股通热度日报', '权重互联网风险雷达'],
    moat: '强在事件归因和权重/主题之间的风格切换，而不是静态估值表。',
    outputs: ['港股结构热图', '主题轮动回测', '事件驱动卡片', '权重跟踪清单']
  },
  jp: {
    thesis: '把日本半导体、汽车、商社和汇率敏感度做成一套宏观联动研究终端。',
    monetize: ['日本出口链周报', '汇率敏感度模型', '半导体龙头监控'],
    moat: '资深客户真正关心的是“汇率和产业链如何一起工作”。',
    outputs: ['汇率-股价联动', '主题篮子回测', '央行事件模板', '板块代理监控']
  },
  kr: {
    thesis: '把韩国半导体、汽车和外资风格偏好做成一套外资行为观察台。',
    monetize: ['韩股半导体雷达', '外资风格快报', '出口链轮动模板'],
    moat: '把韩股高 Beta 行情压缩成可控的节奏和风险预案。',
    outputs: ['KOSPI/KOSDAQ 背离', '半导体代理回测', '外资风格摘要', '主题篮子热度']
  }
};

function parseEnvText(text = '') {
  const parsed = {};
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = rawLine.indexOf('=');
    if (eqIndex === -1) continue;
    const key = rawLine.slice(0, eqIndex).trim();
    let value = rawLine.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    parsed[key] = value;
  }
  return parsed;
}

function normalizeJsonEnvInput(raw, shape, label) {
  const fallback = shape === 'array' ? '[]' : '{}';
  const text = String(raw ?? '').trim() || fallback;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${label} 必须是合法 JSON`);
  }
  if (shape === 'array' && !Array.isArray(parsed)) {
    throw new Error(`${label} 必须是 JSON 数组`);
  }
  if (shape === 'object' && (!parsed || Array.isArray(parsed) || typeof parsed !== 'object')) {
    throw new Error(`${label} 必须是 JSON 对象`);
  }
  return JSON.stringify(parsed);
}

function prettyJsonEnvValue(raw, fallback) {
  const value = String(raw ?? '').trim() || fallback;
  try {
    return JSON.stringify(JSON.parse(value), null, 2);
  } catch {
    return fallback;
  }
}

function normalizeBooleanEnvInput(raw, label, fallback = 'true', strict = true) {
  const text = String(raw ?? '').trim().toLowerCase();
  if (!text) return fallback;
  if (['1', 'true', 'yes', 'on'].includes(text)) return 'true';
  if (['0', 'false', 'no', 'off'].includes(text)) return 'false';
  if (!strict) return fallback;
  throw new Error(`${label} 必须是布尔值 (true/false)`);
}

function normalizeOpenClawBrainProvider(value = 'mock') {
  const provider = String(value ?? 'mock').trim().toLowerCase() || 'mock';
  if (!['mock', 'ollama', 'openai-compatible'].includes(provider)) {
    throw new Error('OPENCLAW_BRAIN_PROVIDER 只支持 mock / ollama / openai-compatible');
  }
  return provider;
}

function resolveOpenClawBrainBaseUrl(provider = 'mock', raw = '') {
  const value = String(raw ?? '').trim();
  if (value) return value.replace(/\/+$/, '');
  if (provider === 'ollama') return 'http://127.0.0.1:11434';
  if (provider === 'openai-compatible') return 'https://api.openai.com/v1';
  return '';
}

function normalizeOpenClawBrainActions(raw, adminEnabled = false) {
  const normalized = normalizeJsonEnvInput(raw, 'array', 'OPENCLAW_BRAIN_ALLOWED_ACTIONS_JSON');
  const parsed = JSON.parse(normalized);
  const allowed = buildOpenClawBrainDefaultAllowedActions(adminEnabled);
  for (const item of parsed) {
    const name = String(item || '').trim();
    if (!OPENCLAW_BRAIN_ACTION_SPECS[name]) continue;
    if (!allowed.includes(name)) allowed.push(name);
  }
  return JSON.stringify(allowed);
}

function normalizeOpenClawSettingsInput(input = {}) {
  const provider = String(input.provider ?? 'mock').trim().toLowerCase() || 'mock';
  if (!['mock', 'live'].includes(provider)) {
    throw new Error('provider 只支持 mock 或 live');
  }
  const brainProvider = normalizeOpenClawBrainProvider(input.brainProvider ?? 'mock');
  const brainAdminEnabled = normalizeBooleanEnvInput(input.brainAdminEnabled, 'OPENCLAW_BRAIN_ADMIN_ENABLED', 'false');
  const brainSystemPrompt = String(input.brainSystemPrompt ?? OPENCLAW_BRAIN_DEFAULT_SYSTEM_PROMPT)
    .replace(/\r?\n+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim() || OPENCLAW_BRAIN_DEFAULT_SYSTEM_PROMPT;
  return {
    provider,
    finnhubApiKey: String(input.finnhubApiKey ?? '').trim(),
    alphaVantageApiKey: String(input.alphaVantageApiKey ?? '').trim(),
    tushareToken: String(input.tushareToken ?? '').trim(),
    alltickToken: String(input.alltickToken ?? '').trim(),
    tdxBlockPath: String(input.tdxBlockPath ?? '').trim(),
    newsFeedsJson: normalizeJsonEnvInput(input.newsFeedsJson, 'array', 'APAC_NEWS_FEEDS_JSON'),
    filingsFeedsJson: normalizeJsonEnvInput(input.filingsFeedsJson, 'array', 'APAC_FILINGS_FEEDS_JSON'),
    browserNewsEnabled: normalizeBooleanEnvInput(input.browserNewsEnabled, 'APAC_BROWSER_NEWS_ENABLED', 'true'),
    browserNewsQueriesJson: normalizeJsonEnvInput(input.browserNewsQueriesJson, 'array', 'APAC_BROWSER_NEWS_QUERIES_JSON'),
    liveSymbolMapJson: normalizeJsonEnvInput(input.liveSymbolMapJson, 'object', 'APAC_LIVE_SYMBOL_MAP_JSON'),
    brainEnabled: normalizeBooleanEnvInput(input.brainEnabled, 'OPENCLAW_BRAIN_ENABLED', 'false'),
    brainProvider,
    brainModel: String(input.brainModel ?? '').trim(),
    brainBaseUrl: resolveOpenClawBrainBaseUrl(brainProvider, input.brainBaseUrl ?? ''),
    brainApiKey: String(input.brainApiKey ?? '').trim(),
    brainAdminEnabled,
    brainAutoExecute: normalizeBooleanEnvInput(input.brainAutoExecute, 'OPENCLAW_BRAIN_AUTO_EXECUTE', 'false'),
    brainAllowedActionsJson: normalizeOpenClawBrainActions(
      input.brainAllowedActionsJson ?? JSON.stringify(buildOpenClawBrainDefaultAllowedActions(String(brainAdminEnabled) === 'true')),
      String(brainAdminEnabled) === 'true'
    ),
    brainSystemPrompt
  };
}

// Resolve brain provider connection details from normalized settings
function resolveOpenClawBrainProvider(settings = {}) {
  return {
    baseUrl: settings.brainBaseUrl || '',
    apiKey: settings.brainApiKey || '',
    model: settings.brainModel || 'deepseek-chat'
  };
}

function parseFilingsFeedExchanges(rawJson) {
  try {
    const parsed = JSON.parse(String(rawJson || '[]'));
    if (!Array.isArray(parsed)) return [];
    const exchanges = [];
    for (const item of parsed) {
      const exchange = String(item?.exchange || '').trim().toUpperCase();
      if (exchange && !exchanges.includes(exchange)) exchanges.push(exchange);
    }
    return exchanges;
  } catch {
    return [];
  }
}

function getConfiguredFilingsExchanges() {
  const configured = parseFilingsFeedExchanges(process.env.APAC_FILINGS_FEEDS_JSON);
  if (!configured.includes(OPENCLAW_DEFAULT_FILINGS_EXCHANGE)) {
    configured.push(OPENCLAW_DEFAULT_FILINGS_EXCHANGE);
  }
  return configured;
}

function resolveOpenClawFilingsExchange(value) {
  const normalized = String(value || '').trim().toUpperCase();
  const alias = { HK: 'HKEX', HKG: 'HKEX', SEHK: 'HKEX' };
  const requested = alias[normalized] || normalized;
  const configured = getConfiguredFilingsExchanges();
  if (requested && configured.includes(requested)) return requested;
  return configured[0] || OPENCLAW_DEFAULT_FILINGS_EXCHANGE;
}

function normalizeOpenClawNewsSourceMode(value) {
  const normalized = String(value || '').trim().toLowerCase();
  if (['hybrid', 'api', 'browser'].includes(normalized)) return normalized;
  return 'hybrid';
}

function readOpenClawEnvConfig() {
  const text = fs.existsSync(OPENCLAW_ENV_PATH) ? fs.readFileSync(OPENCLAW_ENV_PATH, 'utf8') : '';
  const parsed = parseEnvText(text);
  const brainProvider = normalizeOpenClawBrainProvider(
    parsed.OPENCLAW_BRAIN_PROVIDER ?? process.env.OPENCLAW_BRAIN_PROVIDER ?? 'mock'
  );
  return {
    provider: String(parsed.APAC_MCP_PROVIDER ?? process.env.APAC_MCP_PROVIDER ?? 'mock').trim().toLowerCase() || 'mock',
    finnhubApiKey: parsed.FINNHUB_API_KEY ?? process.env.FINNHUB_API_KEY ?? '',
    alphaVantageApiKey: parsed.ALPHA_VANTAGE_API_KEY ?? process.env.ALPHA_VANTAGE_API_KEY ?? '',
    tushareToken: parsed.TUSHARE_TOKEN ?? process.env.TUSHARE_TOKEN ?? '',
    alltickToken: parsed.ALLTICK_TOKEN ?? process.env.ALLTICK_TOKEN ?? '',
    tdxBlockPath: parsed.TDX_BLOCK_PATH ?? process.env.TDX_BLOCK_PATH ?? '',
    newsFeedsJson: prettyJsonEnvValue(parsed.APAC_NEWS_FEEDS_JSON ?? process.env.APAC_NEWS_FEEDS_JSON, '[]'),
    filingsFeedsJson: prettyJsonEnvValue(parsed.APAC_FILINGS_FEEDS_JSON ?? process.env.APAC_FILINGS_FEEDS_JSON, '[]'),
    browserNewsEnabled: normalizeBooleanEnvInput(parsed.APAC_BROWSER_NEWS_ENABLED ?? process.env.APAC_BROWSER_NEWS_ENABLED, 'APAC_BROWSER_NEWS_ENABLED', 'true', false),
    browserNewsQueriesJson: prettyJsonEnvValue(parsed.APAC_BROWSER_NEWS_QUERIES_JSON ?? process.env.APAC_BROWSER_NEWS_QUERIES_JSON, '[]'),
    liveSymbolMapJson: prettyJsonEnvValue(parsed.APAC_LIVE_SYMBOL_MAP_JSON ?? process.env.APAC_LIVE_SYMBOL_MAP_JSON, '{}'),
    brainEnabled: normalizeBooleanEnvInput(parsed.OPENCLAW_BRAIN_ENABLED ?? process.env.OPENCLAW_BRAIN_ENABLED, 'OPENCLAW_BRAIN_ENABLED', 'false', false),
    brainProvider,
    brainModel: parsed.OPENCLAW_BRAIN_MODEL ?? process.env.OPENCLAW_BRAIN_MODEL ?? '',
    brainBaseUrl: resolveOpenClawBrainBaseUrl(brainProvider, parsed.OPENCLAW_BRAIN_BASE_URL ?? process.env.OPENCLAW_BRAIN_BASE_URL ?? ''),
    brainApiKey: parsed.OPENCLAW_BRAIN_API_KEY ?? process.env.OPENCLAW_BRAIN_API_KEY ?? '',
    brainAdminEnabled: normalizeBooleanEnvInput(parsed.OPENCLAW_BRAIN_ADMIN_ENABLED ?? process.env.OPENCLAW_BRAIN_ADMIN_ENABLED, 'OPENCLAW_BRAIN_ADMIN_ENABLED', 'false', false),
    brainAutoExecute: normalizeBooleanEnvInput(parsed.OPENCLAW_BRAIN_AUTO_EXECUTE ?? process.env.OPENCLAW_BRAIN_AUTO_EXECUTE, 'OPENCLAW_BRAIN_AUTO_EXECUTE', 'false', false),
    brainAllowedActionsJson: prettyJsonEnvValue(
      parsed.OPENCLAW_BRAIN_ALLOWED_ACTIONS_JSON ?? process.env.OPENCLAW_BRAIN_ALLOWED_ACTIONS_JSON,
      JSON.stringify(buildOpenClawBrainDefaultAllowedActions(
        String(parsed.OPENCLAW_BRAIN_ADMIN_ENABLED ?? process.env.OPENCLAW_BRAIN_ADMIN_ENABLED ?? 'false').trim().toLowerCase() === 'true'
      ))
    ),
    brainSystemPrompt: String(parsed.OPENCLAW_BRAIN_SYSTEM_PROMPT ?? process.env.OPENCLAW_BRAIN_SYSTEM_PROMPT ?? OPENCLAW_BRAIN_DEFAULT_SYSTEM_PROMPT).trim() || OPENCLAW_BRAIN_DEFAULT_SYSTEM_PROMPT
  };
}

function applyOpenClawEnvToProcess(input = {}) {
  const normalized = normalizeOpenClawSettingsInput({
    provider: input.provider,
    finnhubApiKey: input.finnhubApiKey,
    alphaVantageApiKey: input.alphaVantageApiKey,
    tushareToken: input.tushareToken,
    alltickToken: input.alltickToken,
    tdxBlockPath: input.tdxBlockPath,
    newsFeedsJson: input.newsFeedsJson ?? '[]',
    filingsFeedsJson: input.filingsFeedsJson ?? '[]',
    browserNewsEnabled: input.browserNewsEnabled ?? 'true',
    browserNewsQueriesJson: input.browserNewsQueriesJson ?? '[]',
    liveSymbolMapJson: input.liveSymbolMapJson ?? '{}',
    brainEnabled: input.brainEnabled ?? 'false',
    brainProvider: input.brainProvider ?? 'mock',
    brainModel: input.brainModel ?? '',
    brainBaseUrl: input.brainBaseUrl ?? '',
    brainApiKey: input.brainApiKey ?? '',
    brainAdminEnabled: input.brainAdminEnabled ?? 'false',
    brainAutoExecute: input.brainAutoExecute ?? 'false',
    brainAllowedActionsJson: input.brainAllowedActionsJson ?? JSON.stringify(buildOpenClawBrainDefaultAllowedActions(String(input.brainAdminEnabled ?? 'false') === 'true')),
    brainSystemPrompt: input.brainSystemPrompt ?? OPENCLAW_BRAIN_DEFAULT_SYSTEM_PROMPT
  });
  process.env.APAC_MCP_PROVIDER = normalized.provider;
  if (normalized.finnhubApiKey) process.env.FINNHUB_API_KEY = normalized.finnhubApiKey;
  else delete process.env.FINNHUB_API_KEY;
  if (normalized.alphaVantageApiKey) process.env.ALPHA_VANTAGE_API_KEY = normalized.alphaVantageApiKey;
  else delete process.env.ALPHA_VANTAGE_API_KEY;
  if (normalized.tushareToken) process.env.TUSHARE_TOKEN = normalized.tushareToken;
  else delete process.env.TUSHARE_TOKEN;
  if (normalized.alltickToken) process.env.ALLTICK_TOKEN = normalized.alltickToken;
  else delete process.env.ALLTICK_TOKEN;
  if (normalized.tdxBlockPath) process.env.TDX_BLOCK_PATH = normalized.tdxBlockPath;
  else delete process.env.TDX_BLOCK_PATH;
  process.env.APAC_NEWS_FEEDS_JSON = normalized.newsFeedsJson;
  process.env.APAC_FILINGS_FEEDS_JSON = normalized.filingsFeedsJson;
  process.env.APAC_BROWSER_NEWS_ENABLED = normalized.browserNewsEnabled;
  process.env.APAC_BROWSER_NEWS_QUERIES_JSON = normalized.browserNewsQueriesJson;
  process.env.APAC_LIVE_SYMBOL_MAP_JSON = normalized.liveSymbolMapJson;
  process.env.OPENCLAW_BRAIN_ENABLED = normalized.brainEnabled;
  process.env.OPENCLAW_BRAIN_PROVIDER = normalized.brainProvider;
  if (normalized.brainModel) process.env.OPENCLAW_BRAIN_MODEL = normalized.brainModel;
  else delete process.env.OPENCLAW_BRAIN_MODEL;
  if (normalized.brainBaseUrl) process.env.OPENCLAW_BRAIN_BASE_URL = normalized.brainBaseUrl;
  else delete process.env.OPENCLAW_BRAIN_BASE_URL;
  if (normalized.brainApiKey) process.env.OPENCLAW_BRAIN_API_KEY = normalized.brainApiKey;
  else delete process.env.OPENCLAW_BRAIN_API_KEY;
  process.env.OPENCLAW_BRAIN_ADMIN_ENABLED = normalized.brainAdminEnabled;
  process.env.OPENCLAW_BRAIN_AUTO_EXECUTE = normalized.brainAutoExecute;
  process.env.OPENCLAW_BRAIN_ALLOWED_ACTIONS_JSON = normalized.brainAllowedActionsJson;
  process.env.OPENCLAW_BRAIN_SYSTEM_PROMPT = normalized.brainSystemPrompt;
  return normalized;
}

function persistOpenClawEnvConfig(input = {}) {
  const normalized = normalizeOpenClawSettingsInput(input);
  const managed = {
    APAC_MCP_PROVIDER: normalized.provider,
    FINNHUB_API_KEY: normalized.finnhubApiKey,
    ALPHA_VANTAGE_API_KEY: normalized.alphaVantageApiKey,
    TUSHARE_TOKEN: normalized.tushareToken,
    ALLTICK_TOKEN: normalized.alltickToken,
    TDX_BLOCK_PATH: normalized.tdxBlockPath,
    APAC_NEWS_FEEDS_JSON: normalized.newsFeedsJson,
    APAC_FILINGS_FEEDS_JSON: normalized.filingsFeedsJson,
    APAC_BROWSER_NEWS_ENABLED: normalized.browserNewsEnabled,
    APAC_BROWSER_NEWS_QUERIES_JSON: normalized.browserNewsQueriesJson,
    APAC_LIVE_SYMBOL_MAP_JSON: normalized.liveSymbolMapJson,
    OPENCLAW_BRAIN_ENABLED: normalized.brainEnabled,
    OPENCLAW_BRAIN_PROVIDER: normalized.brainProvider,
    OPENCLAW_BRAIN_MODEL: normalized.brainModel,
    OPENCLAW_BRAIN_BASE_URL: normalized.brainBaseUrl,
    OPENCLAW_BRAIN_API_KEY: normalized.brainApiKey,
    OPENCLAW_BRAIN_ADMIN_ENABLED: normalized.brainAdminEnabled,
    OPENCLAW_BRAIN_AUTO_EXECUTE: normalized.brainAutoExecute,
    OPENCLAW_BRAIN_ALLOWED_ACTIONS_JSON: normalized.brainAllowedActionsJson,
    OPENCLAW_BRAIN_SYSTEM_PROMPT: normalized.brainSystemPrompt
  };
  const rawText = fs.existsSync(OPENCLAW_ENV_PATH) ? fs.readFileSync(OPENCLAW_ENV_PATH, 'utf8') : '';
  const lines = rawText ? rawText.split(/\r?\n/) : [];
  const seen = new Set();
  const nextLines = lines.map(line => {
    const eqIndex = line.indexOf('=');
    if (eqIndex === -1) return line;
    const key = line.slice(0, eqIndex).trim();
    if (!OPENCLAW_MANAGED_ENV_SET.has(key)) return line;
    seen.add(key);
    return `${key}=${managed[key] ?? ''}`;
  });
  for (const key of OPENCLAW_MANAGED_ENV_KEYS) {
    if (!seen.has(key)) nextLines.push(`${key}=${managed[key] ?? ''}`);
  }
  const serialized = `${nextLines.filter((line, index, arr) => !(index === arr.length - 1 && line === '')).join('\n')}\n`;
  fs.writeFileSync(OPENCLAW_ENV_PATH, serialized, 'utf8');
  applyOpenClawEnvToProcess(normalized);
  return readOpenClawEnvConfig();
}

function mergeOpenClawSettingsInput(base = {}, overlay = {}) {
  const merged = { ...(base || {}) };
  const directKeys = [
    'provider',
    'browserNewsEnabled',
    'newsFeedsJson',
    'filingsFeedsJson',
    'browserNewsQueriesJson',
    'liveSymbolMapJson',
    'brainEnabled',
    'brainProvider',
    'brainAdminEnabled',
    'brainAutoExecute',
    'brainAllowedActionsJson',
    'brainSystemPrompt'
  ];
  for (const key of directKeys) {
    if (!Object.prototype.hasOwnProperty.call(overlay, key)) continue;
    const value = overlay[key];
    if (value === undefined || value === null || value === '') continue;
    merged[key] = value;
  }
  for (const key of ['finnhubApiKey', 'alphaVantageApiKey', 'tushareToken', 'alltickToken', 'tdxBlockPath', 'brainModel', 'brainBaseUrl', 'brainApiKey']) {
    if (!Object.prototype.hasOwnProperty.call(overlay, key)) continue;
    const value = String(overlay[key] ?? '').trim();
    if (value && value !== '[REDACTED]') merged[key] = value;
  }
  return merged;
}

function getOpenClawTdxBlockPathCandidates(configuredPath = '') {
  const candidates = [];
  const pushPath = (value) => {
    const normalized = String(value || '').trim();
    if (!normalized) return;
    if (!candidates.includes(normalized)) candidates.push(normalized);
  };
  pushPath(configuredPath);
  pushPath(process.env.TDX_BLOCK_PATH);
  for (const drive of ['D', 'C', 'E', 'F', 'G']) {
    for (const rootName of ['TdxW_HuaTai', 'new_tdx', 'TdxW', 'TdxW_GuoXin']) {
      pushPath(`${drive}:\\${rootName}\\T0002\\blocknew`);
    }
  }
  return candidates;
}

function detectLocalOpenClawTdxBlockPath(configuredPath = '') {
  const candidates = getOpenClawTdxBlockPathCandidates(configuredPath);
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
        return {
          path: path.resolve(candidate),
          exists: true,
          source: String(configuredPath || '').trim() && path.resolve(candidate) === path.resolve(configuredPath)
            ? 'configured'
            : 'autodetected',
          checkedCandidates: candidates
        };
      }
    } catch {}
  }
  return {
    path: String(configuredPath || '').trim(),
    exists: false,
    source: configuredPath ? 'configured-missing' : 'missing',
    checkedCandidates: candidates
  };
}

function buildOpenClawPythonEnv() {
  return {
    ...process.env,
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    PYTHONPATH: path.join(ROOT_DIR, 'src') + (process.env.PYTHONPATH ? path.delimiter + process.env.PYTHONPATH : '')
  };
}

function probeLocalOpenClawPython(pythonPath = PYTHON_EXE) {
  const command = String(pythonPath || '').trim() || 'python';
  const isAbsolute = path.isAbsolute(command);
  if (isAbsolute && !fs.existsSync(command)) {
    return {
      ok: false,
      command,
      exists: false,
      error: `python 不存在：${command}`
    };
  }
  try {
    const result = spawnSync(command, [
      '-c',
      "import json, sys; import apac_mcp, apac_mcp.bridge; print(json.dumps({'ok': True, 'python': sys.executable, 'version': sys.version.split()[0]}))"
    ], {
      cwd: ROOT_DIR,
      env: buildOpenClawPythonEnv(),
      encoding: 'utf8',
      timeout: 7000,
      windowsHide: true
    });
    if (result.error) {
      return {
        ok: false,
        command,
        exists: !isAbsolute || fs.existsSync(command),
        error: result.error.message
      };
    }
    if (result.status !== 0) {
      return {
        ok: false,
        command,
        exists: !isAbsolute || fs.existsSync(command),
        error: String(result.stderr || result.stdout || `exit ${result.status}`).trim() || `exit ${result.status}`
      };
    }
    const lastLine = String(result.stdout || '').trim().split(/\r?\n/).filter(Boolean).slice(-1)[0] || '{}';
    const parsed = JSON.parse(lastLine);
    return {
      ok: !!parsed.ok,
      command,
      exists: !isAbsolute || fs.existsSync(command),
      executable: parsed.python || command,
      version: parsed.version || ''
    };
  } catch (error) {
    return {
      ok: false,
      command,
      exists: !isAbsolute || fs.existsSync(command),
      error: error.message
    };
  }
}

function buildOpenClawLocalDetection(preferredInput = {}) {
  const currentSettings = readOpenClawEnvConfig();
  const preferredSettings = mergeOpenClawSettingsInput(currentSettings, preferredInput);
  const envExists = fs.existsSync(OPENCLAW_ENV_PATH);
  const bridgePath = path.join(ROOT_DIR, 'src', 'apac_mcp', 'bridge.py');
  const bridgeExists = fs.existsSync(bridgePath);
  const configDirExists = fs.existsSync(OPENCLAW_CONFIG_DIR);
  const taskRegistryExists = fs.existsSync(OPENCLAW_TASK_REGISTRY_PATH);
  const liveMarketConfigPath = path.join(OPENCLAW_CONFIG_DIR, 'live-market-config.json');
  const liveMarketConfigExists = fs.existsSync(liveMarketConfigPath);
  const skillsDirExists = fs.existsSync(OPENCLAW_SKILLS_DIR);
  const availableSkillSet = listOpenClawSkillNames();
  const availableSkills = [...availableSkillSet].sort();
  const expectedSkills = getOpenClawExpectedSkills();
  const missingSkills = expectedSkills.filter(name => !availableSkillSet.has(name));
  const pythonProbe = probeLocalOpenClawPython(PYTHON_EXE);
  const tdxBlockPath = detectLocalOpenClawTdxBlockPath(preferredSettings.tdxBlockPath || currentSettings.tdxBlockPath || '');
  const tasks = Object.entries(OPENCLAW_TASK_REGISTRY).map(([taskName, config]) => {
    const auxiliarySkills = Array.isArray(config?.auxiliary_skills) ? [...config.auxiliary_skills] : [];
    const missing = [config.skill, ...auxiliarySkills].filter(skillName => skillName && !availableSkillSet.has(skillName));
    return {
      task: taskName,
      handler: config.handler,
      skill: config.skill,
      auxiliarySkills,
      missingSkills: missing,
      ready: missing.length === 0
    };
  });
  const liveCredentialCount = [
    preferredSettings.tushareToken,
    preferredSettings.finnhubApiKey,
    preferredSettings.alphaVantageApiKey,
    preferredSettings.alltickToken
  ].filter(value => String(value || '').trim()).length;
  const provider = liveCredentialCount > 0
    ? 'live'
    : (String(preferredSettings.provider || currentSettings.provider || 'mock').trim().toLowerCase() || 'mock');
  const recommendedSettings = mergeOpenClawSettingsInput(currentSettings, {
    ...preferredSettings,
    provider,
    tdxBlockPath: tdxBlockPath.path || preferredSettings.tdxBlockPath || currentSettings.tdxBlockPath || ''
  });

  const missingRequirements = [];
  if (!fs.existsSync(ROOT_DIR)) missingRequirements.push('未找到本地 OpenClaw 工作目录');
  if (!bridgeExists) missingRequirements.push('bridge.py 缺失');
  if (!configDirExists) missingRequirements.push('config/openclaw 缺失');
  if (!taskRegistryExists) missingRequirements.push('task-registry.json 缺失');
  if (!skillsDirExists) missingRequirements.push('skills 目录缺失');
  if (!pythonProbe.ok) missingRequirements.push(`本地 Python 环境不可用：${pythonProbe.error || 'import 失败'}`);
  if (missingSkills.length) missingRequirements.push(`缺少技能：${missingSkills.join('、')}`);
  if (!tdxBlockPath.exists) missingRequirements.push('未识别 TongDaXin block 路径');

  const nextActions = [];
  if (!envExists) nextActions.push('未发现 .env；一键接入时会自动创建。');
  if (!tdxBlockPath.exists) nextActions.push('补齐 TongDaXin block 路径后，观察池和策略下发才能完整接入。');
  if (!liveMarketConfigExists) nextActions.push('live-market-config.json 缺失时，部分官方数据映射会退化。');
  if (!liveCredentialCount && provider === 'mock') nextActions.push('尚未检测到官方 API 密钥；当前将以 mock/provider 当前值运行。');
  if (missingSkills.length) nextActions.push(`补齐技能目录：${missingSkills.join('、')}`);

  const detected = fs.existsSync(ROOT_DIR) && bridgeExists && configDirExists && taskRegistryExists;
  const autoConnectable = detected && pythonProbe.ok && missingSkills.length === 0;
  const fullAccessReady = autoConnectable && tdxBlockPath.exists;
  const level = fullAccessReady ? 'full' : (autoConnectable ? 'partial' : (detected ? 'detected' : 'missing'));

  return {
    detectedAt: new Date().toISOString(),
    level,
    detected,
    autoConnectable,
    fullAccessReady,
    currentSettings,
    recommendedSettings,
    missingRequirements,
    nextActions,
    rootDir: { path: ROOT_DIR, exists: fs.existsSync(ROOT_DIR) },
    envFile: { path: OPENCLAW_ENV_PATH, exists: envExists },
    python: {
      configuredPath: PYTHON_EXE,
      exists: !path.isAbsolute(PYTHON_EXE) || fs.existsSync(PYTHON_EXE),
      probe: pythonProbe
    },
    bridge: { path: bridgePath, exists: bridgeExists },
    configDir: { path: OPENCLAW_CONFIG_DIR, exists: configDirExists },
    taskRegistry: {
      path: OPENCLAW_TASK_REGISTRY_PATH,
      exists: taskRegistryExists,
      taskCount: Object.keys(OPENCLAW_TASK_REGISTRY || {}).length
    },
    liveMarketConfig: { path: liveMarketConfigPath, exists: liveMarketConfigExists },
    skillsDir: {
      path: OPENCLAW_SKILLS_DIR,
      exists: skillsDirExists,
      availableCount: availableSkills.length
    },
    availableSkills,
    expectedSkills,
    missingSkills,
    tasks,
    tdxBlockPath,
    provider: {
      current: String(currentSettings.provider || 'mock').trim().toLowerCase() || 'mock',
      recommended: provider,
      liveCredentialCount
    }
  };
}

function buildOpenClawLocalAccessReport({ detection, settings, status, connectivity, health }) {
  const gates = {
    local_stack: {
      ok: !!detection?.detected,
      detail: detection?.detected ? '已识别本机 OpenClaw 工作目录和桥接文件' : (detection?.missingRequirements?.[0] || '未识别到本机 OpenClaw')
    },
    python_import: {
      ok: !!detection?.python?.probe?.ok,
      detail: detection?.python?.probe?.ok
        ? `${detection.python.probe.executable || detection.python.configuredPath} ｜ Python ${detection.python.probe.version || '-'}`
        : (detection?.python?.probe?.error || '无法 import apac_mcp')
    },
    tasks_configured: {
      ok: Array.isArray(detection?.tasks) && detection.tasks.every(item => item.ready),
      detail: detection?.missingSkills?.length
        ? `缺少技能：${detection.missingSkills.join('、')}`
        : `${Array.isArray(detection?.tasks) ? detection.tasks.length : 0} 个任务均已映射到本机技能`
    },
    tdx_bridge: {
      ok: !!detection?.tdxBlockPath?.exists,
      detail: detection?.tdxBlockPath?.exists
        ? detection.tdxBlockPath.path
        : '未识别 TongDaXin block 路径'
    },
    mcp: {
      ok: !!connectivity?.checks?.mcp?.ok,
      detail: connectivity?.checks?.mcp?.error || `${Number(connectivity?.checks?.mcp?.serverCount || Object.keys(status?.servers || {}).length || 0)} 个 server 已响应`
    },
    market: {
      ok: !!connectivity?.checks?.market?.ok,
      detail: connectivity?.checks?.market?.error || `quotes ${Number(connectivity?.checks?.market?.quoteCount || 0)}`
    },
    news: {
      ok: !!connectivity?.checks?.news?.ok,
      detail: connectivity?.checks?.news?.error || `headlines ${Number(connectivity?.checks?.news?.count || 0)}`
    },
    ops: {
      ok: !!connectivity?.checks?.ops?.ok,
      detail: connectivity?.checks?.ops?.error || (health?.overall_status || connectivity?.checks?.ops?.overallStatus || 'unknown')
    }
  };
  const failures = Object.entries(gates)
    .filter(([, item]) => !item.ok)
    .map(([name, item]) => ({ name, detail: item.detail }));
  let overall = failures.length ? 'partial' : 'full';
  if (!gates.local_stack.ok || !gates.python_import.ok || !gates.mcp.ok) overall = 'failed';
  const nextActions = [
    ...(Array.isArray(detection?.nextActions) ? detection.nextActions : []),
    ...failures.map(item => `${item.name}: ${item.detail}`)
  ];
  return {
    checkedAt: new Date().toISOString(),
    overall,
    provider: status?.provider || settings?.provider || detection?.provider?.recommended || 'mock',
    gates,
    failures,
    nextActions: [...new Set(nextActions.filter(Boolean))]
  };
}

function parseOpenClawBrainAllowedActions(rawJson = '[]', adminEnabled = false) {
  try {
    const parsed = JSON.parse(String(rawJson || '[]'));
    if (!Array.isArray(parsed)) return buildOpenClawBrainDefaultAllowedActions(adminEnabled);
    const allowed = buildOpenClawBrainDefaultAllowedActions(adminEnabled);
    for (const item of parsed) {
      const name = String(item || '').trim();
      if (!OPENCLAW_BRAIN_ACTION_SPECS[name]) continue;
      if (!allowed.includes(name)) allowed.push(name);
    }
    return allowed.length ? allowed : buildOpenClawBrainDefaultAllowedActions(adminEnabled);
  } catch {
    return buildOpenClawBrainDefaultAllowedActions(adminEnabled);
  }
}

function getOpenClawBrainConfig(input = null) {
  const settings = normalizeOpenClawSettingsInput(input || readOpenClawEnvConfig());
  const adminEnabled = String(settings.brainAdminEnabled) === 'true';
  const allowedActions = parseOpenClawBrainAllowedActions(settings.brainAllowedActionsJson, adminEnabled);
  return {
    enabled: String(settings.brainEnabled) === 'true',
    adminEnabled,
    role: adminEnabled ? 'admin' : 'operator',
    roleLabel: adminEnabled ? '管理员' : '操作员',
    provider: settings.brainProvider,
    model: String(settings.brainModel || '').trim(),
    baseUrl: resolveOpenClawBrainBaseUrl(settings.brainProvider, settings.brainBaseUrl),
    apiKey: String(settings.brainApiKey || '').trim(),
    autoExecute: String(settings.brainAutoExecute) === 'true',
    allowedActions,
    allowedActionSpecs: allowedActions.map(name => ({ name, ...OPENCLAW_BRAIN_ACTION_SPECS[name] })),
    systemPrompt: String(settings.brainSystemPrompt || OPENCLAW_BRAIN_DEFAULT_SYSTEM_PROMPT).trim() || OPENCLAW_BRAIN_DEFAULT_SYSTEM_PROMPT
  };
}

function buildOpenClawBrainStatus(input = null, providerCheck = null) {
  const config = getOpenClawBrainConfig(input || readOpenClawEnvConfig());
  const activeMode = normalizeMarketMode(store.marketHub?.activeMode || 'fusion');
  const environment = buildOpenClawBrainEnvironment(activeMode, getMarketHubModeCache(activeMode) || null);
  const requirements = [];
  if (!config.enabled) requirements.push('模型大脑尚未启用');
  if (config.provider !== 'mock' && !config.model) requirements.push('未配置模型名');
  if (config.provider === 'ollama' && !config.baseUrl) requirements.push('未配置 Ollama 地址');
  if (config.provider === 'openai-compatible' && !config.baseUrl) requirements.push('未配置兼容 API 地址');
  if (config.provider === 'openai-compatible' && !config.apiKey) requirements.push('未配置兼容 API Key');
  const ready = config.provider === 'mock'
    ? config.enabled
    : (config.enabled && !requirements.length);
  const last = store.openclaw?.brain || {};
  return {
    enabled: config.enabled,
    adminEnabled: config.adminEnabled,
    role: config.role,
    roleLabel: config.roleLabel,
    provider: config.provider,
    model: config.model || null,
    baseUrl: config.baseUrl || null,
    autoExecute: config.autoExecute,
    allowedActions: config.allowedActions,
    allowedActionSpecs: config.allowedActionSpecs,
    ready,
    requirements,
    environment: {
      mode: activeMode,
      modeLabel: MARKET_HUB_MODE_DEFS[activeMode]?.label || activeMode,
      regime: environment.regime,
      combinedDelta: Number(environment.combinedDelta || 0),
      badge: environment.badge,
      summary: environment.summary || '',
      guidance: environment.guidance,
      executionBias: environment.executionBias
    },
    providerCheck: providerCheck || null,
    lastStatusAt: last.lastStatusAt || null,
    lastDecisionAt: last.lastDecisionAt || null,
    lastError: last.lastError || null,
    lastDecisionSummary: last.lastDecision?.summary || last.lastDecision?.finalOpinion || null,
    summary: ready
      ? `模型大脑已就绪（${config.roleLabel} / ${config.provider}${config.model ? ` / ${config.model}` : ''}），当前可调 ${config.allowedActions.length} 个系统动作，环境 ${environment.regime} ${signedContextScore(environment.combinedDelta)}。`
      : `模型大脑未就绪：${requirements[0] || '请补齐配置'}`
  };
}

function syncOpenClawBrainStatus(input = null, providerCheck = null) {
  if (!store.openclaw.brain || typeof store.openclaw.brain !== 'object') {
    store.openclaw.brain = { lastStatusAt: null, lastStatus: null, lastDecisionAt: null, lastDecision: null, lastError: null };
  }
  const status = buildOpenClawBrainStatus(input || readOpenClawEnvConfig(), providerCheck);
  const now = new Date().toISOString();
  status.lastStatusAt = now;
  status.lastDecisionAt = store.openclaw.brain.lastDecisionAt || status.lastDecisionAt || null;
  store.openclaw.brain.lastStatusAt = now;
  store.openclaw.brain.lastStatus = status;
  if (providerCheck?.ok === true) {
    store.openclaw.brain.lastError = null;
  } else if (providerCheck?.ok === false) {
    store.openclaw.brain.lastError = providerCheck.detail || providerCheck.error || store.openclaw.brain.lastError || null;
  }
  return status;
}

function getDefaultOpenClawBrainAutopilot() {
  return {
    enabled: false,
    mode: 'active',
    intervalSec: 180,
    marketHoursOnly: true,
    execute: false,
    objective: '',
    query: '',
    symbol: '',
    running: false,
    lastRunAt: null,
    nextRunAt: null,
    lastTrigger: null,
    lastDecisionSummary: null,
    lastError: null,
    lastSkippedReason: null
  };
}

function normalizeOpenClawBrainAutopilotMode(value = 'active') {
  const mode = String(value || 'active').trim().toLowerCase() || 'active';
  if (['active', 'fusion', 'cn', 'hk', 'jp', 'kr'].includes(mode)) return mode;
  return 'active';
}

function normalizeOpenClawBrainAutopilotInput(input = {}, previous = null) {
  const base = { ...getDefaultOpenClawBrainAutopilot(), ...(previous || {}) };
  const hasOwn = (key) => Object.prototype.hasOwnProperty.call(input || {}, key);
  const readBool = (key, fallback) => {
    if (!hasOwn(key)) return fallback;
    return normalizeBooleanEnvInput(input[key], key, fallback ? 'true' : 'false') === 'true';
  };
  const rawInterval = hasOwn('intervalSec') ? Number(input.intervalSec) : Number(base.intervalSec || 180);
  const intervalSec = Math.max(30, Math.min(3600, Number.isFinite(rawInterval) ? Math.round(rawInterval) : 180));
  return {
    ...base,
    enabled: readBool('enabled', !!base.enabled),
    mode: normalizeOpenClawBrainAutopilotMode(hasOwn('mode') ? input.mode : base.mode),
    intervalSec,
    marketHoursOnly: readBool('marketHoursOnly', !!base.marketHoursOnly),
    execute: readBool('execute', !!base.execute),
    objective: String(hasOwn('objective') ? input.objective : base.objective || '').trim().slice(0, 240),
    query: String(hasOwn('query') ? input.query : base.query || '').trim().slice(0, 120),
    symbol: String(hasOwn('symbol') ? input.symbol : base.symbol || '').trim().slice(0, 32),
    running: !!base.running,
    lastRunAt: base.lastRunAt || null,
    nextRunAt: base.nextRunAt || null,
    lastTrigger: base.lastTrigger || null,
    lastDecisionSummary: base.lastDecisionSummary || null,
    lastError: base.lastError || null,
    lastSkippedReason: base.lastSkippedReason || null
  };
}

function getOpenClawBrainAutopilotConfig() {
  store.openclaw.brain.autopilot = normalizeOpenClawBrainAutopilotInput({}, store.openclaw.brain.autopilot || {});
  return store.openclaw.brain.autopilot;
}

function resolveOpenClawBrainAutopilotMode(config = null) {
  const autopilot = config || getOpenClawBrainAutopilotConfig();
  if (autopilot.mode === 'active') {
    return normalizeMarketMode(store.marketHub?.activeMode || 'fusion');
  }
  return normalizeMarketMode(autopilot.mode || 'fusion');
}

function isOpenClawBrainMarketWindow(mode = 'fusion', now = new Date()) {
  const resolvedMode = normalizeMarketMode(mode);
  const inWindow = (timeZone, windows = []) => {
    const local = new Date(now.toLocaleString('en-US', { timeZone }));
    const weekday = local.getDay();
    if (weekday === 0 || weekday === 6) return false;
    const mins = local.getHours() * 60 + local.getMinutes();
    return windows.some(([start, end]) => mins >= start && mins <= end);
  };
  if (resolvedMode === 'cn' || resolvedMode === 'hk') {
    return inWindow('Asia/Shanghai', [[9 * 60 + 30, 11 * 60 + 30], [13 * 60, 15 * 60]]);
  }
  if (resolvedMode === 'jp') {
    return inWindow('Asia/Tokyo', [[9 * 60, 11 * 60 + 30], [12 * 60 + 30, 15 * 60]]);
  }
  if (resolvedMode === 'kr') {
    return inWindow('Asia/Seoul', [[9 * 60, 15 * 60]]);
  }
  return ['cn', 'hk', 'jp', 'kr'].some(item => isOpenClawBrainMarketWindow(item, now));
}

function buildOpenClawBrainAutopilotStatus() {
  const config = getOpenClawBrainAutopilotConfig();
  const runtimeMode = resolveOpenClawBrainAutopilotMode(config);
  const runtimeModeLabel = MARKET_HUB_MODE_DEFS[runtimeMode]?.label || runtimeMode;
  const marketWindowOpen = isOpenClawBrainMarketWindow(runtimeMode);
  const environment = buildOpenClawBrainEnvironment(runtimeMode, getMarketHubModeCache(runtimeMode) || null);
  const nextRunTs = Date.parse(config.nextRunAt || 0);
  const dueInSec = nextRunTs ? Math.max(0, Math.round((nextRunTs - Date.now()) / 1000)) : 0;
  const status = config.running
    ? 'running'
    : !config.enabled
      ? 'stopped'
      : (config.marketHoursOnly && !marketWindowOpen ? 'waiting-window' : 'armed');
  return {
    ...config,
    modeLabel: config.mode === 'active' ? '跟随当前模式' : (MARKET_HUB_MODE_DEFS[config.mode]?.label || config.mode),
    runtimeMode,
    runtimeModeLabel,
    marketWindowOpen,
    environment: {
      regime: environment.regime,
      combinedDelta: Number(environment.combinedDelta || 0),
      badge: environment.badge,
      guidance: environment.guidance,
      executionBias: environment.executionBias
    },
    executeGate: !config.execute
      ? '当前为只研判模式'
      : (environment.riskOff ? '环境逆风，自动执行会被动作门槛拦截' : '允许执行白名单动作'),
    dueInSec,
    status
  };
}

function saveOpenClawBrainAutopilotConfig(input = {}) {
  store.openclaw.brain.autopilot = normalizeOpenClawBrainAutopilotInput(input, store.openclaw.brain.autopilot || {});
  if (!store.openclaw.brain.autopilot.enabled) {
    store.openclaw.brain.autopilot.running = false;
    store.openclaw.brain.autopilot.nextRunAt = null;
  } else if (!store.openclaw.brain.autopilot.nextRunAt) {
    store.openclaw.brain.autopilot.nextRunAt = new Date(Date.now() + Math.max(30, Number(store.openclaw.brain.autopilot.intervalSec || 180)) * 1000).toISOString();
  }
  saveStore();
  return buildOpenClawBrainAutopilotStatus();
}

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1000, Number(timeoutMs || 15000)));
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const text = await response.text();
    let payload = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      payload = text;
    }
    if (!response.ok) {
      const message = typeof payload === 'object' && payload
        ? (payload.error?.message || payload.error || payload.message || response.statusText)
        : (String(payload || '').trim() || response.statusText);
      throw new Error(`${response.status} ${message}`);
    }
    return payload;
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw new Error(`request timeout after ${timeoutMs}ms`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function extractJsonObject(text = '') {
  const raw = String(text || '').trim();
  if (!raw) throw new Error('模型未返回内容');
  try {
    return JSON.parse(raw);
  } catch {}
  const start = raw.indexOf('{');
  if (start === -1) throw new Error('模型返回中没有 JSON 对象');
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') depth += 1;
    if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return JSON.parse(raw.slice(start, i + 1));
      }
    }
  }
  throw new Error('模型返回 JSON 不完整');
}

async function testOpenClawBrainProvider(input = null) {
  const config = getOpenClawBrainConfig(input || readOpenClawEnvConfig());
  if (!config.enabled) {
    return { ok: false, provider: config.provider, detail: '模型大脑未启用' };
  }
  if (config.provider === 'mock') {
    return { ok: true, provider: 'mock', detail: 'mock provider 始终可用' };
  }
  if (config.provider === 'ollama') {
    const payload = await fetchJsonWithTimeout(`${config.baseUrl}/api/tags`, {
      method: 'GET',
      headers: { 'Content-Type': 'application/json' }
    }, 10000);
    const models = Array.isArray(payload?.models) ? payload.models : [];
    const matched = models.find(item => String(item?.name || '').trim() === config.model);
    return {
      ok: !!matched || !config.model,
      provider: 'ollama',
      detail: matched ? `已发现本地模型 ${config.model}` : (config.model ? `未发现模型 ${config.model}` : `已连接 Ollama，发现 ${models.length} 个模型`),
      modelCount: models.length
    };
  }
  const payload = await fetchJsonWithTimeout(`${config.baseUrl}/models`, {
    method: 'GET',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${config.apiKey}`
    }
  }, 12000);
  const models = Array.isArray(payload?.data) ? payload.data : [];
  const matched = models.find(item => String(item?.id || '').trim() === config.model);
  return {
    ok: !!matched || !config.model,
    provider: 'openai-compatible',
    detail: matched ? `已发现兼容模型 ${config.model}` : (config.model ? `模型列表里未找到 ${config.model}` : `兼容接口可达，发现 ${models.length} 个模型`),
    modelCount: models.length
  };
}

function pickOpenClawPreferredModel(models = []) {
  const names = models
    .map(item => String(item?.name || item?.id || '').trim())
    .filter(Boolean);
  const preferredPatterns = [/qwen/i, /deepseek/i, /gpt-oss/i, /llama/i, /mistral/i, /gemma/i];
  for (const pattern of preferredPatterns) {
    const match = names.find(name => pattern.test(name));
    if (match) return match;
  }
  return names[0] || '';
}

async function detectLocalOpenClawBrainProviders() {
  const checks = [];
  const addCheck = async ({ provider, name, baseUrl, path: requestPath, headers = {} }) => {
    try {
      const payload = await fetchJsonWithTimeout(`${baseUrl}${requestPath}`, {
        method: 'GET',
        headers: { 'Content-Type': 'application/json', ...headers }
      }, 5000);
      const models = provider === 'ollama'
        ? (Array.isArray(payload?.models) ? payload.models.map(item => ({ name: item?.name || '', size: item?.size || null })) : [])
        : (Array.isArray(payload?.data) ? payload.data.map(item => ({ name: item?.id || item?.name || '', ownedBy: item?.owned_by || '' })) : []);
      const preferredModel = pickOpenClawPreferredModel(models);
      checks.push({
        name,
        provider,
        ok: true,
        baseUrl,
        modelCount: models.length,
        preferredModel,
        models: models.slice(0, 16),
        detail: preferredModel ? `已识别 ${models.length} 个模型，建议使用 ${preferredModel}` : `接口可达，但未列出模型`
      });
    } catch (error) {
      checks.push({
        name,
        provider,
        ok: false,
        baseUrl,
        modelCount: 0,
        preferredModel: '',
        models: [],
        detail: error.message
      });
    }
  };

  await addCheck({
    provider: 'ollama',
    name: 'Ollama',
    baseUrl: 'http://127.0.0.1:11434',
    path: '/api/tags'
  });
  await addCheck({
    provider: 'openai-compatible',
    name: 'LM Studio / OpenAI-Compatible',
    baseUrl: 'http://127.0.0.1:1234/v1',
    path: '/models'
  });

  const available = checks.filter(item => item.ok && item.preferredModel);
  const best = available.find(item => item.provider === 'ollama') || available[0] || checks.find(item => item.ok) || null;
  const suggestedSettings = best ? {
    brainEnabled: 'true',
    brainProvider: best.provider,
    brainModel: best.preferredModel || '',
    brainBaseUrl: best.baseUrl,
    brainApiKey: '',
    brainAutoExecute: 'false'
  } : null;
  return {
    checkedAt: new Date().toISOString(),
    overall: best ? 'detected' : 'missing',
    detections: checks,
    best,
    nextActions: best
      ? [`建议先用 ${best.name} / ${best.preferredModel} 跑一轮 mock-free 决策，再决定是否开启自动执行。`]
      : ['当前机器未识别到本地 Ollama 或 OpenAI-compatible 模型服务。'],
    suggestedSettings
  };
}

function buildOpenClawBrainLocalAccessReport({ detection, settings, providerCheck, brainStatus }) {
  const ready = !!providerCheck?.ok;
  return {
    checkedAt: new Date().toISOString(),
    overall: ready ? 'full' : (detection?.best ? 'partial' : 'missing'),
    provider: settings?.brainProvider || null,
    model: settings?.brainModel || null,
    baseUrl: settings?.brainBaseUrl || null,
    providerCheck: providerCheck || null,
    brainStatus: brainStatus || null,
    nextActions: ready
      ? ['模型大脑已接通，可先手动跑一轮，再决定是否开启常驻调度。']
      : [providerCheck?.detail || detection?.nextActions?.[0] || '请先启动本地模型服务后重试。']
  };
}

function buildOpenClawBrainEnvironment(mode = 'fusion', seedPayload = null) {
  const context = normalizeExecutionMarketContext(
    mode,
    seedPayload && seedPayload.regime && seedPayload.macro && seedPayload.capitalFlow
      ? seedPayload
      : buildStrategyLabMarketContext(seedPayload, mode)
  );
  const combinedDelta = Number(context.combinedDelta || 0);
  const drivers = [
    ...(Array.isArray(context?.macro?.drivers) ? context.macro.drivers.slice(0, 2) : []),
    ...(Array.isArray(context?.capitalFlow?.drivers) ? context.capitalFlow.drivers.slice(0, 2) : [])
  ].filter(Boolean);
  let executionBias = 'balanced';
  let guidance = '环境中性，允许模型按策略结果决定是否推进执行。';
  if (combinedDelta <= -10) {
    executionBias = 'research-only';
    guidance = '环境强逆风，研究/刷新/记录优先，禁止高风险执行动作。';
  } else if (combinedDelta <= -5) {
    executionBias = 'defensive';
    guidance = '环境偏防守，允许少量观察和风控动作，执行动作必须降仓。';
  } else if (combinedDelta >= 8) {
    executionBias = 'aggressive';
    guidance = '环境顺风，可在信号确认后推进策略桥接和纸面执行。';
  } else if (combinedDelta >= 4) {
    executionBias = 'constructive';
    guidance = '环境略偏顺风，优先研究后执行，仓位仍需按规则控制。';
  }
  return {
    ...context,
    badge: buildMarketEnvironmentBadge(context),
    drivers: drivers.length ? drivers : ['环境未形成强共振，按基础策略评分处理。'],
    executionBias,
    guidance,
    riskOff: combinedDelta <= -8,
    cautious: combinedDelta <= -4,
    riskOn: combinedDelta >= 6
  };
}

function buildOpenClawBrainActionGuard(action = {}, context = {}) {
  const name = String(action?.name || '').trim();
  const spec = OPENCLAW_BRAIN_ACTION_SPECS[name] || {};
  const environment = buildOpenClawBrainEnvironment(context.mode || 'fusion', context.environment || null);
  const combinedDelta = Number(environment.combinedDelta || 0);
  const bridgeTarget = context?.strategy?.executionBridge?.target || null;
  const bridgeBudget = Number(context?.strategy?.executionBridge?.recommendedBudget || 0);
  const topPick = Array.isArray(context?.nowPicks) ? context.nowPicks[0] : null;
  const targetSignal = String(
    bridgeTarget?.signal
    || topPick?.signal
    || ''
  ).trim();
  const targetPosPct = Number(
    bridgeTarget?.suggestedPosPct
    ?? topPick?.posPct
    ?? 0
  );
  const side = String(action?.params?.side || '').trim().toUpperCase();
  const guard = {
    name,
    allowed: true,
    status: 'ok',
    detail: environment.guidance,
    environment: {
      regime: environment.regime,
      combinedDelta,
      badge: environment.badge,
      executionBias: environment.executionBias
    }
  };

  if (spec.environmentRisk === 'high' && combinedDelta <= -8) {
    guard.allowed = false;
    guard.status = 'blocked';
    guard.detail = `当前处于「${environment.regime}」，综合修正 ${signedContextScore(combinedDelta)}，禁止执行高风险动作 ${name}。`;
    return guard;
  }
  if (spec.environmentRisk === 'medium' && combinedDelta <= -11) {
    guard.allowed = false;
    guard.status = 'blocked';
    guard.detail = `当前处于「${environment.regime}」，综合修正 ${signedContextScore(combinedDelta)}，中风险动作 ${name} 暂不下发。`;
    return guard;
  }
  if (spec.environmentRisk && combinedDelta <= -4) {
    guard.status = 'warn';
    guard.detail = `当前处于「${environment.regime}」，综合修正 ${signedContextScore(combinedDelta)}，${name} 需要先降仓或转为研究动作。`;
  }

  if (name === 'execute_strategy_bridge') {
    if (!(bridgeBudget > 0)) {
      guard.allowed = false;
      guard.status = 'blocked';
      guard.detail = '策略桥接当前没有可执行预算，先刷新实验室和桥接摘要。';
      return guard;
    }
    if (targetPosPct <= 0 || /观望|防守/.test(targetSignal)) {
      guard.allowed = false;
      guard.status = 'blocked';
      guard.detail = `当前桥接目标信号为「${targetSignal || '未知'}」，推荐仓位 ${targetPosPct}% ，不应直接推进执行桥接。`;
      return guard;
    }
  }

  if (name === 'paper_order' || name === 'sim_buy') {
    if (side === 'SELL') return guard;
    if (targetPosPct <= 0) {
      guard.allowed = false;
      guard.status = 'blocked';
      guard.detail = '当前推荐仓位为 0%，禁止继续纸面买入 / 模拟买入。';
      return guard;
    }
  }

  if (name === 'sim_run_auto' && combinedDelta <= -8) {
    guard.allowed = false;
    guard.status = 'blocked';
    guard.detail = `当前处于「${environment.regime}」，自动模拟策略先停在研究态。`;
    return guard;
  }

  if (name === 'sync_tdx_signals' && combinedDelta <= -11) {
    guard.allowed = false;
    guard.status = 'blocked';
    guard.detail = `当前处于「${environment.regime}」，不向通达信继续扩散激进信号。`;
    return guard;
  }

  return guard;
}

// ─── Crawler Cache Reader ─────────────────────────────────────
const CRAWLER_CACHE_DIR = path.join(__dirname, 'data', 'crawler_cache');
function readCrawlerCache(filename) {
  try {
    const fp = path.join(CRAWLER_CACHE_DIR, filename);
    if (!fs.existsSync(fp)) return null;
    const raw = fs.readFileSync(fp, 'utf-8');
    const data = JSON.parse(raw);
    // Check staleness (> 2 hours = stale)
    const age = data.updated_at ? (Date.now() - Date.parse(data.updated_at)) : Infinity;
    data._stale = age > 2 * 60 * 60 * 1000;
    data._ageMinutes = Math.round(age / 60000);
    return data;
  } catch { return null; }
}
function readAllCrawlerCaches() {
  return {
    policyNews: readCrawlerCache('policy_news.json'),
    announcements: readCrawlerCache('announcements.json'),
    capitalFlow: readCrawlerCache('capital_flow.json'),
    macroData: readCrawlerCache('macro_data.json'),
    sentiment: readCrawlerCache('market_sentiment.json'),
    research: readCrawlerCache('research_reports.json'),
    industryRotation: readCrawlerCache('industry_rotation.json'),
    etfTracking: readCrawlerCache('etf_tracking.json'),
    dragonTiger: readCrawlerCache('dragon_tiger.json'),
    schedulerStatus: readCrawlerCache('_scheduler_status.json')
  };
}

async function buildOpenClawBrainContext(body = {}) {
  const mode = normalizeMarketMode(body.mode || store.marketHub?.activeMode || 'fusion');
  const symbol = String(body.symbol || '').trim();
  const houseView = String(body.houseView || '').trim();
  const objective = String(body.objective || '').trim();
  const query = String(body.query || '').trim();
  const marketHub = getMarketHubModeCache(mode) || await refreshMarketHubOverview(mode, { force: false, source: 'brain-context' }).catch(() => null);
  const environment = buildOpenClawBrainEnvironment(mode, marketHub || null);
  const strategyLab = store.marketHub?.strategyLab?.[mode] || await buildStrategyLab(mode, { force: false }).catch(() => null);
  const paper = marketHub?.workspace?.paper || await calcMarketHubPaperSummary(mode).catch(() => null);
  const nowPicks = await buildNowPicks(mode).catch(() => []);
  const workspace = getLegacyModeWorkspace(mode);
  const risk = getRiskProfile(mode);
  let quote = null;
  if (symbol) {
    try {
      const symbolMode = inferLegacyModeFromSymbol(symbol) || mode;
      quote = await getLegacyQuoteSnapshot(symbolMode, symbol);
    } catch {}
  }
  return {
    generatedAt: new Date().toISOString(),
    mode,
    modeLabel: MARKET_HUB_MODE_DEFS[mode]?.label || mode,
    objective,
    query,
    houseView,
    symbol,
    quote: quote ? {
      code: quote.code,
      name: quote.name,
      price: Number(quote.price || 0),
      changePct: Number(quote.changePct || 0),
      trend: quote.trend || ''
    } : null,
    openclaw: {
      health: store.openclaw?.ops?.lastHealth ? {
        overallStatus: store.openclaw.ops.lastHealth.overall_status || 'unknown',
        activeSkills: Number(store.openclaw.ops.lastHealth.summary?.active_skills || 0),
        failingSkills: Number(store.openclaw.ops.lastHealth.summary?.failing_skills || 0)
      } : null,
      lastAgentTask: store.openclaw?.agent?.lastTask || null,
      newsSourceMode: store.openclaw?.newsSourceMode || 'hybrid'
    },
    market: marketHub ? {
      updatedAt: marketHub.updatedAt || null,
      marketStatus: marketHub.snapshot?.market_status || null,
      environment: {
        regime: environment.regime,
        combinedDelta: Number(environment.combinedDelta || 0),
        summary: environment.summary || '',
        guidance: environment.guidance,
        executionBias: environment.executionBias
      },
      cards: (marketHub.snapshot?.cards || []).slice(0, 5).map(item => ({
        id: item.id || item.name,
        name: item.name || item.id,
        price: Number(item.price || 0),
        changePct: Number(item.change_pct || 0)
      })),
      boardLeaders: (marketHub.sectors?.leaders || []).slice(0, 4).map(item => ({
        market: item.market_name || item.market || '',
        name: item.name,
        changePct: Number(item.change_percent || 0)
      })),
      boardLaggards: (marketHub.sectors?.laggards || []).slice(0, 3).map(item => ({
        market: item.market_name || item.market || '',
        name: item.name,
        changePct: Number(item.change_percent || 0)
      })),
      trends: (marketHub.trends?.signals || []).slice(0, 4).map(item => ({
        market: item.market_name || item.market || '',
        direction: item.direction || '',
        regime: item.regime || '',
        narrative: item.narrative || ''
      }))
    } : null,
    headlines: {
      sourceMode: store.openclaw?.lastHeadlines?.source_mode || store.openclaw?.newsSourceMode || 'hybrid',
      items: (store.openclaw?.lastHeadlines?.headlines || []).slice(0, 5).map(item => ({
        title: item.headline || item.title || '',
        source: item.source || '',
        summary: item.summary || ''
      }))
    },
    strategy: strategyLab ? {
      updatedAt: strategyLab.updatedAt || null,
      best: strategyLab.backtests?.[0] ? {
        name: strategyLab.backtests[0].name,
        signal: strategyLab.backtests[0].signal,
        labScore: Number(strategyLab.backtests[0].metrics?.labScore || 0),
        totalReturnPct: Number(strategyLab.backtests[0].metrics?.totalReturnPct || 0),
        maxDrawdownPct: Number(strategyLab.backtests[0].metrics?.maxDrawdownPct || 0)
      } : null,
      executionBridge: strategyLab.executionBridge ? {
        summary: strategyLab.executionBridge.summary || '',
        target: strategyLab.executionBridge.target ? {
          code: strategyLab.executionBridge.target.code,
          name: strategyLab.executionBridge.target.name,
          signal: strategyLab.executionBridge.target.signal,
          score: Number(strategyLab.executionBridge.target.score || 0),
          suggestedPosPct: Number(strategyLab.executionBridge.target.suggestedPosPct || 0)
        } : null,
        recommendedBudget: Number(strategyLab.executionBridge.recommendedBudget || 0),
        warnings: (strategyLab.executionBridge.warnings || []).slice(0, 4)
      } : null
    } : null,
    paper: paper ? {
      cash: Number(paper.cash || 0),
      equity: Number(paper.equity || 0),
      totalPnl: Number(paper.totalPnl || 0),
      positions: (paper.positions || []).slice(0, 4).map(item => ({
        symbol: item.symbol,
        name: item.name,
        value: Number(item.value || 0),
        pnl: Number(item.pnl || 0)
      }))
    } : null,
    workspace: workspace ? {
      watchlistSize: Number((workspace.watchlist || []).length),
      watchlistTop: flattenWatchlist(mode).slice(0, 8),
      planPoolSize: Number((workspace.simulator?.planPool || []).length),
      holdingCount: Number(Object.keys(workspace.simulator?.holdings || {}).length),
      behaviorLogCount: Number((workspace.simulator?.behaviorLogs || []).length)
    } : null,
    risk: risk ? {
      mode: risk.mode,
      maxPositionPct: Number(risk.maxPositionPct || 0),
      stopLossPct: Number(risk.stopLossPct || 0),
      takeProfitPct: Number(risk.takeProfitPct || 0),
      note: risk.note || ''
    } : null,
    environment: {
      regime: environment.regime,
      combinedDelta: Number(environment.combinedDelta || 0),
      badge: environment.badge,
      summary: environment.summary || '',
      guidance: environment.guidance,
      executionBias: environment.executionBias,
      drivers: environment.drivers || [],
      macro: environment.macro || {},
      capitalFlow: environment.capitalFlow || {}
    },
    nowPicks: nowPicks.slice(0, 5).map(item => ({
      code: item.code,
      name: item.name,
      score: Number(item.score || 0),
      signal: item.signal || '',
      posPct: Number(item.posPct || 0),
      confidence: item.confidence || ''
    })),
    // Inject crawler data into brain context
    crawlerData: (() => {
      const caches = readAllCrawlerCaches();
      const cd = {};
      if (caches.policyNews?.ok) {
        const allItems = Object.values(caches.policyNews.sources || {}).flat().filter(i => !i.error);
        cd.policyNews = allItems.slice(0, 10).map(i => ({ source: i.source, title: i.title, time: i.time }));
        cd.policyNewsAge = caches.policyNews._ageMinutes;
      }
      if (caches.announcements?.ok) {
        cd.announcements = (caches.announcements.items || []).slice(0, 8).map(i => ({
          title: i.title, codes: i.codes, time: i.time
        }));
      }
      if (caches.capitalFlow?.ok) {
        cd.capitalFlow = {
          northBound: caches.capitalFlow.north_bound,
          sectorFlow: (caches.capitalFlow.sector_flow || []).slice(0, 5),
          margin: caches.capitalFlow.margin
        };
      }
      if (caches.macroData?.ok) {
        cd.macro = { cpi: caches.macroData.cpi, pmi: caches.macroData.pmi, shibor: caches.macroData.shibor };
      }
      if (caches.sentiment) {
        cd.sentiment = {
          limitUp: caches.sentiment.limit_up, limitDown: caches.sentiment.limit_down,
          abnormal: (caches.sentiment.abnormal || []).slice(0, 5)
        };
      }
      return Object.keys(cd).length > 0 ? cd : null;
    })()
  };
}

function buildOpenClawBrainPromptPayload(context = {}, brainConfig = {}) {
  const actions = (brainConfig.allowedActions || []).map(name => ({
    name,
    description: OPENCLAW_BRAIN_ACTION_SPECS[name]?.description || '',
    destructive: !!OPENCLAW_BRAIN_ACTION_SPECS[name]?.destructive,
    environmentRisk: OPENCLAW_BRAIN_ACTION_SPECS[name]?.environmentRisk || 'none'
  }));
  const environment = buildOpenClawBrainEnvironment(context.mode || 'fusion', context.environment || null);
  return {
    instruction: brainConfig.adminEnabled
      ? '你当前拥有应用内管理员权限。请基于上下文给出最小必要动作。没有必要时可以返回空 actions。禁止触发真实交易、系统命令和白名单外动作。'
      : '请基于上下文给出最小必要动作。没有必要时可以返回空 actions。',
    environmentPolicy: [
      '如果 environment.combinedDelta <= -8，禁止输出 execute_strategy_bridge、paper_order、sim_buy、sim_run_auto 等高风险动作。',
      '如果当前推荐仓位为 0% 或信号含有“观望/防守”，只允许刷新、研究、记录、风控相关动作。',
      '优先遵守 environment.guidance，再决定是否调用动作。'
    ],
    role: brainConfig.role || 'operator',
    outputSchema: {
      summary: '一句话判断',
      stance: '偏多 / 中性 / 偏空 / 观察',
      priority: 'high / medium / low',
      actions: [{ name: 'action_name', params: {}, reason: 'why' }],
      finalOpinion: '最终结论'
    },
    allowedActions: actions,
    context: {
      ...context,
      environment
    }
  };
}

function extractOpenClawBrainObjectiveText(objective = '') {
  const raw = String(objective || '').trim();
  if (!raw) return '';
  const clean = (value) => String(value || '')
    .replace(/[。.\s]*(不要做别的动作|不要执行别的动作|然后结束|即可结束|仅此一项|只做这一个动作).*$/iu, '')
    .replace(/[。.\s]+$/u, '')
    .trim();
  const quoted = raw.match(/[“"](.*?)[”"]/) || raw.match(/[‘'](.*?)[’']/);
  if (quoted?.[1]) return clean(quoted[1]);
  const explicit = raw.match(/内容(?:是|为)?[:：]?\s*(.+)$/);
  if (explicit?.[1]) return clean(explicit[1]);
  return clean(raw.replace(/^你现在是管理员[，,。.\s]*/u, ''));
}

function buildOpenClawBrainObjectiveRoutePlan(context = {}, brainConfig = {}) {
  if (!brainConfig.adminEnabled) return null;
  const objective = String(context.objective || '').trim();
  if (!objective) return null;
  const symbol = String(context.symbol || '').trim();
  const lower = objective.toLowerCase();
  const has = (pattern) => pattern.test(objective) || pattern.test(lower);
  const allow = (name) => (brainConfig.allowedActions || []).includes(name);
  const noteText = extractOpenClawBrainObjectiveText(objective);
  const groupMatch = objective.match(/\b(core|observe|scalp)\b/i) || objective.match(/(核心|观察|快进)/);
  const group = groupMatch
    ? (String(groupMatch[1] || groupMatch[0]).toLowerCase() === 'core' || String(groupMatch[0]).includes('核心')
      ? 'core'
      : (String(groupMatch[1] || groupMatch[0]).toLowerCase() === 'scalp' || String(groupMatch[0]).includes('快进') ? 'scalp' : 'observe'))
    : 'observe';

  if (allow('post_message_note') && has(/消息流|笔记|note|备注/)) {
    return {
      summary: '管理员显式要求写入消息流笔记，直接执行指定动作。',
      stance: '中性',
      priority: 'high',
      actions: [{ name: 'post_message_note', params: { text: noteText || objective, from: 'brain-admin' }, reason: '用户明确要求写消息流笔记。' }],
      finalOpinion: '已按管理员指令写入消息流笔记。'
    };
  }
  if (allow('post_house_opinion') && has(/观点|主观|house view|席位/)) {
    return {
      summary: '管理员显式要求更新主观观点，直接执行观点写入。',
      stance: '中性',
      priority: 'high',
      actions: [{ name: 'post_house_opinion', params: { text: noteText || objective, from: 'brain-admin' }, reason: '用户明确要求更新主观观点。' }],
      finalOpinion: '已按管理员指令更新主观席位观点。'
    };
  }
  if (symbol && allow('add_watch') && has(/加入自选|加入观察池|加入观察名单|加入自选池/)) {
    return {
      summary: `管理员显式要求把 ${symbol} 加入自选池，直接执行写入。`,
      stance: '观察',
      priority: 'high',
      actions: [{ name: 'add_watch', params: { mode: context.mode, code: symbol, group }, reason: '用户明确要求把标的加入自选池。' }],
      finalOpinion: `${symbol} 已按管理员指令加入自选池。`
    };
  }
  if (symbol && allow('remove_watch') && has(/移除自选|删除自选|移出自选/)) {
    return {
      summary: `管理员显式要求把 ${symbol} 从自选池移除，直接执行。`,
      stance: '中性',
      priority: 'high',
      actions: [{ name: 'remove_watch', params: { mode: context.mode, code: symbol }, reason: '用户明确要求移除自选。' }],
      finalOpinion: `${symbol} 已按管理员指令移出自选池。`
    };
  }
  if (symbol && allow('move_watch_group') && has(/移动到|转到|切到/)) {
    return {
      summary: `管理员显式要求调整 ${symbol} 的自选分组，直接执行。`,
      stance: '中性',
      priority: 'high',
      actions: [{ name: 'move_watch_group', params: { mode: context.mode, code: symbol, group }, reason: '用户明确要求调整自选分组。' }],
      finalOpinion: `${symbol} 已按管理员指令调整到 ${group} 分组。`
    };
  }
  if (allow('generate_daily_picks') && has(/每日精选|生成精选|刷新精选/)) {
    return {
      summary: '管理员显式要求生成每日精选，直接执行刷新。',
      stance: '中性',
      priority: 'high',
      actions: [{ name: 'generate_daily_picks', params: { mode: context.mode }, reason: '用户明确要求生成每日精选。' }],
      finalOpinion: '每日精选已按管理员指令刷新。'
    };
  }
  if (allow('add_review_log') && has(/复盘|写复盘|记录复盘/)) {
    return {
      summary: '管理员显式要求写复盘记录，直接执行。',
      stance: '中性',
      priority: 'high',
      actions: [{ name: 'add_review_log', params: { mode: context.mode, text: noteText || objective, tag: '待观察' }, reason: '用户明确要求写复盘。' }],
      finalOpinion: '复盘记录已按管理员指令写入。'
    };
  }
  return null;
}

function buildMockOpenClawBrainPlan(context = {}, brainConfig = {}) {
  const actions = [];
  const objective = String(context.objective || '').trim();
  const query = String(context.query || '').trim();
  const symbol = String(context.symbol || '').trim();
  const best = context.strategy?.executionBridge?.target || context.nowPicks?.[0] || null;
  const bridgeBudget = Number(context.strategy?.executionBridge?.recommendedBudget || 0);
  const environment = buildOpenClawBrainEnvironment(context.mode || 'fusion', context.environment || null);
  const riskOff = environment.riskOff || Number(environment.combinedDelta || 0) <= -8;
  if (!context.market) {
    actions.push({ name: 'refresh_market_overview', params: { region: 'apac' }, reason: '当前缺少最新市场快照，先刷新数据平面。' });
  }
  if (query || !Array.isArray(context.headlines?.items) || !context.headlines.items.length) {
    actions.push({ name: 'scan_headlines', params: { query, sourceMode: context.openclaw?.newsSourceMode || 'hybrid' }, reason: query ? '用户提供了新闻关键词，需要先拉相关新闻。' : '新闻上下文不足，先补新闻流。' });
  }
  if (symbol) {
    actions.push({ name: 'review_symbol', params: { symbol, houseView: context.houseView || '', sourceMode: context.openclaw?.newsSourceMode || 'hybrid' }, reason: '用户提供了明确标的，优先做单标的审阅。' });
  } else if (best) {
    actions.push({ name: 'get_strategy_lab', params: { mode: context.mode }, reason: '需要确认当前策略桥接目标和部署状态。' });
  }
  if (!riskOff && brainConfig.autoExecute && best?.code && bridgeBudget > 0 && (brainConfig.allowedActions || []).includes('execute_strategy_bridge')) {
    actions.push({
      name: 'execute_strategy_bridge',
      params: { mode: context.mode, pushPlan: true, paperBudget: bridgeBudget, syncTdx: true },
      reason: '自动执行已启用，当前桥接目标和预算都具备。'
    });
  }
  if (brainConfig.adminEnabled) {
    if (symbol && /自选|观察池|观察名单/.test(objective) && (brainConfig.allowedActions || []).includes('add_watch')) {
      actions.push({ name: 'add_watch', params: { mode: context.mode, code: symbol, group: 'observe' }, reason: '管理员模式下，按目标把标的加入自选池。' });
    }
    if (/每日精选|精选/.test(objective) && (brainConfig.allowedActions || []).includes('generate_daily_picks')) {
      actions.push({ name: 'generate_daily_picks', params: { mode: context.mode }, reason: '管理员模式下可以直接刷新每日精选。' });
    }
    if (/复盘|记录/.test(objective) && (brainConfig.allowedActions || []).includes('add_review_log')) {
      actions.push({ name: 'add_review_log', params: { mode: context.mode, text: objective, tag: '待观察' }, reason: '管理员模式下可以把本轮判断落成复盘记录。' });
    }
    if (/观点|主观|消息流/.test(objective) && (brainConfig.allowedActions || []).includes('post_house_opinion')) {
      actions.push({ name: 'post_house_opinion', params: { text: objective }, reason: '管理员模式下可以直接更新主观席位观点。' });
    }
  }
  return {
    summary: symbol
      ? `优先围绕 ${symbol} 做观点审阅，再结合环境 ${environment.regime} 判断是否推进动作。`
      : `先以 ${context.modeLabel || context.mode} 的市场快照、新闻流和策略桥接为核心决策。当前环境 ${environment.regime} ${signedContextScore(environment.combinedDelta)}。${brainConfig.adminEnabled ? '当前具备管理员写权限。' : ''}`,
    stance: riskOff ? '观察' : (best && Number(best.score || 0) >= 70 ? '偏多' : '观察'),
    priority: symbol || query ? 'high' : 'medium',
    actions: actions.filter(item => (brainConfig.allowedActions || []).includes(item.name)).slice(0, 4),
    finalOpinion: best
      ? (riskOff
        ? `${best.code} ${best.name || ''} 当前仍是最值得跟踪的目标，但环境逆风明显，先研究和降仓，不直接执行。`
        : `${best.code} ${best.name || ''} 当前是最值得继续跟踪的执行目标，先补齐上下文再决定是否落动作。`)
      : `当前更适合先补数据、再出执行结论。${environment.guidance}`
  };
}

function normalizeOpenClawBrainPlan(rawPlan = {}, brainConfig = {}) {
  const allowed = new Set(brainConfig.allowedActions || []);
  const actions = Array.isArray(rawPlan?.actions) ? rawPlan.actions : [];
  return {
    summary: String(rawPlan.summary || rawPlan.thought || rawPlan.reasoning || '模型未给出摘要').trim(),
    stance: String(rawPlan.stance || rawPlan.bias || '观察').trim() || '观察',
    priority: String(rawPlan.priority || 'medium').trim().toLowerCase() || 'medium',
    actions: actions.map(item => ({
      name: String(item?.name || '').trim(),
      params: item?.params && typeof item.params === 'object' ? item.params : {},
      reason: String(item?.reason || '').trim()
    })).filter(item => item.name && allowed.has(item.name)),
    finalOpinion: String(rawPlan.finalOpinion || rawPlan.conclusion || rawPlan.summary || '').trim()
  };
}

async function callOpenClawBrainProvider(brainConfig = {}, context = {}) {
  if (brainConfig.provider === 'mock') {
    return buildMockOpenClawBrainPlan(context, brainConfig);
  }
  const promptPayload = buildOpenClawBrainPromptPayload(context, brainConfig);
  // Use CoT prompt if available, otherwise default
  const systemPromptContent = context._cotSystemPrompt
    || brainConfig.systemPrompt
    || OPENCLAW_BRAIN_DEFAULT_SYSTEM_PROMPT;
  const messages = [
    { role: 'system', content: systemPromptContent },
    { role: 'user', content: JSON.stringify(promptPayload, null, 2) }
  ];
  if (brainConfig.provider === 'ollama') {
    const payload = await fetchJsonWithTimeout(`${brainConfig.baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: brainConfig.model,
        stream: false,
        format: 'json',
        messages
      })
    }, 70000);
    return extractJsonObject(payload?.message?.content || payload?.response || '');
  }
  // Auto-detect /v1 path: DeepSeek, OpenAI, etc. need /v1/chat/completions
  const baseUrl = String(brainConfig.baseUrl || '').replace(/\/+$/, '');
  const chatPath = baseUrl.endsWith('/v1') ? '/chat/completions' : '/v1/chat/completions';
  const payload = await fetchJsonWithTimeout(`${baseUrl}${chatPath}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${brainConfig.apiKey}`
    },
    body: JSON.stringify({
      model: brainConfig.model,
      temperature: 0.2,
      messages
    })
  }, 90000);
  const content = payload?.choices?.[0]?.message?.content || '';
  return extractJsonObject(content);
}

async function executeOpenClawBrainAction(action = {}, context = {}) {
  const name = String(action.name || '').trim();
  const params = action.params && typeof action.params === 'object' ? action.params : {};
  const requestedMode = normalizeMarketMode(params.mode || context.mode || store.marketHub?.activeMode || 'fusion');
  const actionSymbol = String(params.symbol || params.code || context.symbol || '').trim();
  const mode = actionSymbol ? inferWorkspaceMode(requestedMode, actionSymbol) : requestedMode;
  const adminEnabled = !!context.brain?.adminEnabled;
  const touchWorkspace = (targetMode, { evolve = false } = {}) => {
    const resolvedMode = normalizeMarketMode(targetMode);
    const workspace = getLegacyModeWorkspace(resolvedMode);
    workspace.updatedAt = new Date().toISOString();
    if (evolve) runAutoEvolution();
    if (resolvedMode === 'cn') syncLegacyRootWorkspace('cn');
    saveStore();
    return workspace;
  };
  const ensureAdminAction = () => {
    if (isOpenClawBrainAdminAction(name) && !adminEnabled) {
      throw new Error(`brain action ${name} 需要管理员权限`);
    }
  };
  if (name === 'refresh_market_overview') {
    const overview = await refreshOpenClawMarketOverview({ force: true, source: 'brain-refresh', body: { region: params.region || 'apac' } });
    return { ok: true, name, detail: `快照已刷新，quotes ${Number(overview?.snapshot?.count || 0)}` };
  }
  if (name === 'scan_headlines') {
    const scan = await runOpenClawHeadlineScan({
      body: {
        region: 'apac',
        query: params.query || context.query || '',
        exchange: params.exchange || store.openclaw?.filingsExchange || 'HKEX',
        sourceMode: params.sourceMode || context.openclaw?.newsSourceMode || store.openclaw?.newsSourceMode || 'hybrid',
        limit: Number(params.limit || 8)
      },
      source: 'brain-headlines'
    });
    return { ok: true, name, detail: `新闻 ${Number(scan?.headlines?.count || 0)} 条` };
  }
  if (name === 'review_symbol') {
    const symbol = String(params.symbol || context.symbol || '').trim();
    if (!symbol) throw new Error('review_symbol 需要 symbol');
    const idea = await runOpenClawIdeaReview({
      body: {
        symbol,
        houseView: params.houseView || context.houseView || '',
        sourceMode: params.sourceMode || context.openclaw?.newsSourceMode || store.openclaw?.newsSourceMode || 'hybrid'
      },
      source: 'brain-review'
    });
    return { ok: true, name, detail: `${symbol} ${idea?.review?.stance || '已审阅'} ${Number(idea?.review?.score || 0)}/100` };
  }
  if (name === 'get_strategy_lab') {
    const strategyLab = await buildStrategyLab(mode, { force: true });
    return { ok: true, name, detail: `策略实验室已刷新，策略 ${Number(strategyLab?.strategyCount || 0)} 套` };
  }
  if (name === 'get_now_picks') {
    const picks = await buildNowPicks(mode);
    return { ok: true, name, detail: `当前推荐 ${picks.length} 条` };
  }
  if (name === 'execute_strategy_bridge') {
    const result = await executeStrategyBridgeAction(mode, {
      pushPlan: params.pushPlan !== false,
      paperBudget: Number(params.paperBudget || 0),
      syncTdx: !!params.syncTdx
    });
    return { ok: true, name, detail: result?.summary || '策略桥接已执行', result };
  }
  if (name === 'paper_order') {
    const summary = await runMarketHubPaperOrder({
      mode,
      side: String(params.side || 'BUY').trim().toUpperCase(),
      symbol: params.symbol || context.symbol,
      budget: params.budget,
      shares: params.shares,
      note: params.note || 'brain-order',
      source: 'brain'
    });
    return { ok: true, name, detail: `纸面订单已执行，权益 ${Number(summary?.equity || 0)}` };
  }
  if (name === 'sync_tdx_signals') {
    const strategyLab = await buildStrategyLab(mode, { force: false });
    const result = await syncStrategyTdxSignals(mode, strategyLab);
    return { ok: true, name, detail: result?.note || '已同步到通达信', result };
  }
  if (name === 'generate_close_package') {
    const pkg = await runOpenClawClosePackage({
      force: true,
      source: 'brain-close-package',
      body: {
        exchange: params.exchange || store.openclaw?.filingsExchange || 'HKEX',
        sourceMode: params.sourceMode || context.openclaw?.newsSourceMode || store.openclaw?.newsSourceMode || 'hybrid',
        houseView: params.houseView || context.houseView || ''
      }
    });
    return { ok: true, name, detail: pkg?.report?.title || '收评已生成' };
  }
  if (name === 'add_watch') {
    ensureAdminAction();
    const workspace = getLegacyModeWorkspace(mode);
    const code = normalizeLegacyCode(mode, params.code || params.symbol || context.symbol || '');
    const group = ['core', 'observe', 'scalp'].includes(String(params.group || 'observe')) ? String(params.group || 'observe') : 'observe';
    if (!isValidLegacyCode(mode, code)) throw new Error('add_watch 需要有效 code');
    workspace.watchlist = [code, ...(workspace.watchlist || []).filter(item => item !== code)].slice(0, 30);
    for (const key of ['core', 'observe', 'scalp']) workspace.watchGroups[key] = (workspace.watchGroups[key] || []).filter(item => item !== code);
    workspace.watchGroups[group] = [code, ...(workspace.watchGroups[group] || [])];
    touchWorkspace(mode);
    return { ok: true, name, detail: `${code} 已加入 ${MARKET_HUB_MODE_DEFS[mode]?.label || mode} 自选池/${group}` };
  }
  if (name === 'remove_watch') {
    ensureAdminAction();
    const workspace = getLegacyModeWorkspace(mode);
    const code = normalizeLegacyCode(mode, params.code || params.symbol || context.symbol || '');
    if (!code) throw new Error('remove_watch 需要 code');
    workspace.watchlist = (workspace.watchlist || []).filter(item => item !== code);
    for (const key of ['core', 'observe', 'scalp']) workspace.watchGroups[key] = (workspace.watchGroups[key] || []).filter(item => item !== code);
    touchWorkspace(mode);
    return { ok: true, name, detail: `${code} 已移出自选池` };
  }
  if (name === 'move_watch_group') {
    ensureAdminAction();
    const workspace = getLegacyModeWorkspace(mode);
    const code = normalizeLegacyCode(mode, params.code || params.symbol || context.symbol || '');
    const group = ['core', 'observe', 'scalp'].includes(String(params.group || 'observe')) ? String(params.group || 'observe') : 'observe';
    if (!(workspace.watchlist || []).includes(code)) throw new Error('move_watch_group 需要已存在的自选 code');
    for (const key of ['core', 'observe', 'scalp']) workspace.watchGroups[key] = (workspace.watchGroups[key] || []).filter(item => item !== code);
    workspace.watchGroups[group] = [code, ...(workspace.watchGroups[group] || [])];
    touchWorkspace(mode);
    return { ok: true, name, detail: `${code} 已移动到 ${group}` };
  }
  if (name === 'cleanup_watchlist') {
    ensureAdminAction();
    const workspace = getLegacyModeWorkspace(mode);
    workspace.watchlist = Array.from(new Set((workspace.watchlist || []).map(code => normalizeLegacyCode(mode, code)).filter(code => isValidLegacyCode(mode, code)))).slice(0, 30);
    const assigned = new Set();
    for (const key of ['core', 'observe', 'scalp']) {
      const clean = [];
      for (const item of Array.isArray(workspace.watchGroups[key]) ? workspace.watchGroups[key] : []) {
        const code = normalizeLegacyCode(mode, item);
        if (!workspace.watchlist.includes(code) || assigned.has(code)) continue;
        assigned.add(code);
        clean.push(code);
      }
      workspace.watchGroups[key] = clean;
    }
    for (const code of workspace.watchlist) {
      if (!assigned.has(code)) workspace.watchGroups.observe.push(code);
    }
    touchWorkspace(mode);
    return { ok: true, name, detail: `${MARKET_HUB_MODE_DEFS[mode]?.label || mode} 自选池已清理，共 ${workspace.watchlist.length} 个标的` };
  }
  if (name === 'import_watchlist') {
    ensureAdminAction();
    const workspace = getLegacyModeWorkspace(mode);
    const rawWatchlist = Array.isArray(params.watchlist) ? params.watchlist : [];
    const watchlist = [...new Set(rawWatchlist.map(code => normalizeLegacyCode(mode, code)).filter(code => isValidLegacyCode(mode, code)))].slice(0, 30);
    if (!watchlist.length) throw new Error('import_watchlist 需要 watchlist');
    workspace.watchlist = watchlist;
    workspace.watchGroups = { core: [], observe: [], scalp: [] };
    const groups = params.watchGroups && typeof params.watchGroups === 'object' ? params.watchGroups : {};
    for (const key of ['core', 'observe', 'scalp']) {
      const arr = Array.isArray(groups[key]) ? groups[key].map(code => normalizeLegacyCode(mode, code)).filter(code => watchlist.includes(code)) : [];
      workspace.watchGroups[key] = Array.from(new Set(arr));
    }
    const assigned = new Set([...workspace.watchGroups.core, ...workspace.watchGroups.observe, ...workspace.watchGroups.scalp]);
    for (const code of watchlist) {
      if (!assigned.has(code)) workspace.watchGroups.observe.push(code);
    }
    touchWorkspace(mode);
    return { ok: true, name, detail: `${MARKET_HUB_MODE_DEFS[mode]?.label || mode} 自选池已导入 ${watchlist.length} 个标的` };
  }
  if (name === 'generate_daily_picks') {
    ensureAdminAction();
    const picks = await generateDailyPicks(mode);
    return { ok: true, name, detail: `${MARKET_HUB_MODE_DEFS[mode]?.label || mode} 每日精选已生成 ${Number(picks?.generatedAt ? 1 : 0)}` };
  }
  if (name === 'add_review_log') {
    ensureAdminAction();
    const text = String(params.text || context.objective || '').trim();
    if (!text) throw new Error('add_review_log 需要 text');
    const tag = ['成功', '失败', '待观察'].includes(String(params.tag || '待观察')) ? String(params.tag || '待观察') : '待观察';
    pushReviewLog({ text, tag, mode, time: params.time || new Date().toISOString() });
    saveStore();
    return { ok: true, name, detail: `复盘日志已写入：${tag}` };
  }
  if (name === 'save_risk_profile') {
    ensureAdminAction();
    const current = getRiskProfile(mode);
    store.riskProfiles[mode] = normalizeRiskProfile({
      mode: String(params.profileMode || params.modeLabel || current.mode || '平衡'),
      maxPositionPct: Number(params.maxPositionPct ?? current.maxPositionPct ?? 25),
      stopLossPct: Number(params.stopLossPct ?? current.stopLossPct ?? 5),
      takeProfitPct: Number(params.takeProfitPct ?? current.takeProfitPct ?? 12),
      note: String(params.note ?? current.note ?? '')
    }, mode);
    if (mode === 'cn') store.riskProfile = store.riskProfiles.cn;
    saveStore();
    return { ok: true, name, detail: `${MARKET_HUB_MODE_DEFS[mode]?.label || mode} 风控参数已更新` };
  }
  if (name === 'sim_set_goals') {
    ensureAdminAction();
    const workspace = getLegacyModeWorkspace(mode);
    const sim = workspace.simulator;
    if (Number(params.initialCapital) > 0 && sim.trades.length === 0) {
      const cap = Number(params.initialCapital);
      sim.initialCapital = cap;
      sim.cash = cap;
    }
    sim.goals = {
      dailyPct: Number(params.dailyPct ?? sim.goals.dailyPct ?? 1),
      monthlyPct: Number(params.monthlyPct ?? sim.goals.monthlyPct ?? 8),
      dailyAmount: Number(params.dailyAmount ?? sim.goals.dailyAmount ?? 100)
    };
    touchWorkspace(mode);
    return { ok: true, name, detail: `${MARKET_HUB_MODE_DEFS[mode]?.label || mode} 模拟目标已更新` };
  }
  if (name === 'sim_buy') {
    ensureAdminAction();
    const code = normalizeLegacyCode(mode, params.code || params.symbol || context.symbol || '');
    const budget = Number(params.budget || 0);
    if (!isValidLegacyCode(mode, code)) throw new Error('sim_buy 需要有效 code');
    if (!(budget > 0)) throw new Error('sim_buy 需要正预算');
    const quote = await getLegacyQuoteSnapshot(mode, code);
    if (quote.mode === 'cn' && !isCnMarketOpen()) throw new Error('市场休市中，禁止模拟买入');
    const price = Number(quote.price || 0);
    if (!(price > 0)) throw new Error('sim_buy 无法获取价格');
    const workspace = getLegacyModeWorkspace(mode);
    const lotSize = modeLotSize(quote.mode);
    const shares = Math.floor(budget / price / lotSize) * lotSize;
    if (shares <= 0) throw new Error(`budget too low for ${lotSize}-share lot`);
    const cost = Number((shares * price).toFixed(2));
    if (cost > workspace.simulator.cash) throw new Error('cash not enough');
    workspace.simulator.cash = Number((workspace.simulator.cash - cost).toFixed(2));
    const holding = workspace.simulator.holdings[code] || { shares: 0, cost: price, lastPrice: price };
    const totalShares = holding.shares + shares;
    const newCost = ((holding.cost * holding.shares) + cost) / totalShares;
    workspace.simulator.holdings[code] = { shares: totalShares, cost: Number(newCost.toFixed(4)), lastPrice: price };
    workspace.simulator.trades.unshift({ id: Date.now(), side: 'BUY', code, price, shares, amount: cost, note: String(params.note || 'brain-admin-buy').trim(), market: quote.mode, time: new Date().toISOString() });
    workspace.simulator.trades = workspace.simulator.trades.slice(0, 500);
    touchWorkspace(mode, { evolve: true });
    return { ok: true, name, detail: `${code} 已模拟买入 ${shares} 股，金额 ${cost}` };
  }
  if (name === 'sim_sell') {
    ensureAdminAction();
    const code = normalizeLegacyCode(mode, params.code || params.symbol || context.symbol || '');
    const shares = Number(params.shares || 0);
    if (!isValidLegacyCode(mode, code)) throw new Error('sim_sell 需要有效 code');
    if (!(shares > 0)) throw new Error('sim_sell 需要 shares');
    const workspace = getLegacyModeWorkspace(mode);
    const holding = workspace.simulator.holdings[code];
    if (!holding || holding.shares < shares) throw new Error('not enough shares');
    const quote = await getLegacyQuoteSnapshot(mode, code);
    if (quote.mode === 'cn' && !isCnMarketOpen()) throw new Error('市场休市中，禁止模拟卖出');
    const lotSize = modeLotSize(quote.mode);
    if (lotSize > 1 && shares % lotSize !== 0) throw new Error(`shares must align to ${lotSize}-share lot`);
    const price = Number(quote.price || 0);
    const amount = Number((shares * price).toFixed(2));
    workspace.simulator.cash = Number((workspace.simulator.cash + amount).toFixed(2));
    holding.shares -= shares;
    holding.lastPrice = price;
    if (holding.shares <= 0) delete workspace.simulator.holdings[code];
    const pnl = Number(((price - holding.cost) * shares).toFixed(2));
    workspace.simulator.trades.unshift({ id: Date.now(), side: 'SELL', code, price, shares, amount, pnl, note: String(params.note || 'brain-admin-sell').trim(), market: quote.mode, time: new Date().toISOString() });
    workspace.simulator.trades = workspace.simulator.trades.slice(0, 500);
    pushReviewLog({ text: `[${MARKET_HUB_MODE_DEFS[mode]?.label || mode}] 模拟交易复盘：${code} 卖出 ${shares}股，盈亏 ${pnl}`, tag: pnl >= 0 ? '成功' : '失败', mode });
    touchWorkspace(mode, { evolve: true });
    return { ok: true, name, detail: `${code} 已模拟卖出 ${shares} 股，盈亏 ${pnl}` };
  }
  if (name === 'sim_add_log') {
    ensureAdminAction();
    const text = String(params.text || context.objective || '').trim();
    if (!text) throw new Error('sim_add_log 需要 text');
    const workspace = getLegacyModeWorkspace(mode);
    const type = String(params.type || 'behavior').trim() === 'market' ? 'market' : 'behavior';
    const item = { id: Date.now(), text, time: new Date().toISOString() };
    if (type === 'market') {
      workspace.simulator.marketLogs.unshift(item);
      workspace.simulator.marketLogs = workspace.simulator.marketLogs.slice(0, 300);
    } else {
      workspace.simulator.behaviorLogs.unshift(item);
      workspace.simulator.behaviorLogs = workspace.simulator.behaviorLogs.slice(0, 300);
    }
    touchWorkspace(mode);
    return { ok: true, name, detail: `${MARKET_HUB_MODE_DEFS[mode]?.label || mode} 模拟日志已写入` };
  }
  if (name === 'add_plan_item') {
    ensureAdminAction();
    const workspace = getLegacyModeWorkspace(mode);
    const code = normalizeLegacyCode(mode, params.code || params.symbol || context.symbol || '');
    if (!isValidLegacyCode(mode, code)) throw new Error('add_plan_item 需要有效 code');
    const nameText = String(params.name || '').trim();
    workspace.simulator.planPool = (workspace.simulator.planPool || []).filter(item => item.code !== code);
    workspace.simulator.planPool.unshift({
      id: Date.now(),
      code,
      name: nameText,
      tag: String(params.tag || '观察').trim() || '观察',
      attack: Number(params.attack || 0),
      defend: Number(params.defend || 0),
      invalid: Number(params.invalid || 0),
      market: inferWorkspaceMode(mode, code),
      time: new Date().toISOString()
    });
    workspace.simulator.planPool = workspace.simulator.planPool.slice(0, 50);
    touchWorkspace(mode);
    return { ok: true, name, detail: `${code} 已加入计划池` };
  }
  if (name === 'remove_plan_item') {
    ensureAdminAction();
    const workspace = getLegacyModeWorkspace(mode);
    const code = normalizeLegacyCode(mode, params.code || params.symbol || context.symbol || '');
    workspace.simulator.planPool = (workspace.simulator.planPool || []).filter(item => item.code !== code);
    touchWorkspace(mode);
    return { ok: true, name, detail: `${code || '-'} 已移出计划池` };
  }
  if (name === 'sim_set_auto') {
    ensureAdminAction();
    const workspace = getLegacyModeWorkspace(mode);
    const cur = workspace.simulator.auto || {};
    workspace.simulator.auto = {
      enabled: params.enabled === undefined ? (cur.enabled ?? true) : !!params.enabled,
      buyThreshold: Number(params.buyThreshold ?? cur.buyThreshold ?? 70),
      sellThreshold: Number(params.sellThreshold ?? cur.sellThreshold ?? 40),
      maxBuyBudget: Number(params.maxBuyBudget ?? cur.maxBuyBudget ?? 3000),
      intervalMin: Number(params.intervalMin ?? cur.intervalMin ?? 15),
      lastRunAt: cur.lastRunAt ?? null,
      lastAction: cur.lastAction ?? null
    };
    touchWorkspace(mode);
    return { ok: true, name, detail: `${MARKET_HUB_MODE_DEFS[mode]?.label || mode} 自动模拟参数已更新` };
  }
  if (name === 'sim_run_auto') {
    ensureAdminAction();
    const result = await runAutoSimTradeOnce(mode);
    return { ok: true, name, detail: `${result.action || 'DONE'} ${result.detail || ''}`.trim(), result };
  }
  if (name === 'add_evolution_learning') {
    ensureAdminAction();
    const text = String(params.text || context.objective || '').trim();
    if (!text) throw new Error('add_evolution_learning 需要 text');
    store.evolution.learningLogs.unshift({ id: Date.now(), text, time: new Date().toISOString() });
    store.evolution.learningLogs = store.evolution.learningLogs.slice(0, 300);
    saveStore();
    return { ok: true, name, detail: '学习日志已写入' };
  }
  if (name === 'add_evolution_improvement') {
    ensureAdminAction();
    const text = String(params.text || context.objective || '').trim();
    if (!text) throw new Error('add_evolution_improvement 需要 text');
    store.evolution.todayImprovements.unshift(text);
    store.evolution.todayImprovements = Array.from(new Set(store.evolution.todayImprovements)).slice(0, 20);
    saveStore();
    return { ok: true, name, detail: '改进项已写入' };
  }
  if (name === 'set_rule_version') {
    ensureAdminAction();
    const version = String(params.version || params.text || '').trim();
    if (!version) throw new Error('set_rule_version 需要 version');
    store.evolution.ruleVersion = version;
    saveStore();
    return { ok: true, name, detail: `规则版本已更新为 ${version}` };
  }
  if (name === 'post_house_opinion') {
    ensureAdminAction();
    const text = String(params.text || context.houseView || context.objective || '').trim();
    if (!text) throw new Error('post_house_opinion 需要 text');
    opinion = { text, from: String(params.from || 'brain-admin').trim() || 'brain-admin', time: new Date().toISOString() };
    return { ok: true, name, detail: '主观席位观点已更新', result: opinion };
  }
  if (name === 'post_message_note') {
    ensureAdminAction();
    const text = String(params.text || context.objective || '').trim();
    if (!text) throw new Error('post_message_note 需要 text');
    const item = pushNote(text, String(params.from || 'assistant').trim() || 'assistant');
    return { ok: true, name, detail: '消息流已写入', result: item };
  }
  // ─── New brain actions (memory / backtest) ─────────────────────
  if (name === 'update_belief') {
    const text = String(params.text || '').trim();
    const topic = String(params.topic || 'general').trim();
    if (!text) throw new Error('update_belief 需要 text');
    ensureOpenClawBrainMemory();
    store.openclaw.brain.memory.beliefs[topic] = {
      text, updatedAt: new Date().toISOString(),
      reason: String(params.reason || context.objective || '').trim().slice(0, 200)
    };
    // Keep max 20 beliefs
    const beliefs = store.openclaw.brain.memory.beliefs;
    const keys = Object.keys(beliefs);
    if (keys.length > 20) { delete beliefs[keys[0]]; }
    saveStore();
    return { ok: true, name, detail: `信念已更新: [${topic}] ${text}` };
  }
  if (name === 'recall_memory') {
    ensureOpenClawBrainMemory();
    const keyword = String(params.keyword || params.symbol || '').trim().toLowerCase();
    const mem = store.openclaw.brain.memory;
    const matches = [...(mem.shortTerm || []), ...(mem.longTerm || [])]
      .filter(m => !keyword || JSON.stringify(m).toLowerCase().includes(keyword))
      .slice(0, 10);
    return { ok: true, name, detail: `找到 ${matches.length} 条相关记忆`, result: matches };
  }
  if (name === 'run_backtest_from_brain') {
    const symbol = normalizeLegacyCode(mode, params.code || params.symbol || context.symbol || '');
    const strategy = String(params.strategy || 'ma_cross').trim();
    if (!isValidLegacyCode(mode, symbol)) throw new Error('run_backtest_from_brain 需要有效 code');
    const strat = BT_STRATEGY_TYPES[strategy];
    if (!strat) throw new Error(`未知策略: ${strategy}`);
    try {
      const series = await fetchHistoricalBarsForSymbol(mode, symbol, {});
      const bars = btNormalizeBars(series.points || []);
      if (bars.length < 80) throw new Error('数据不足');
      const signals = strat.generate(bars, strat.defaults);
      const result = runBacktestEngine(bars, signals, { market: mode, lotSize: mode === 'cn' ? 100 : 1 });
      return {
        ok: true, name,
        detail: `${symbol} ${strat.label} 回测: ${result.summary}`,
        result: result.metrics ? {
          totalReturn: result.metrics.totalReturnPct + '%', sharpe: result.metrics.sharpe,
          maxDrawdown: result.metrics.maxDrawdownPct + '%', winRate: result.metrics.winRate + '%',
          quality: result.metrics.qualityScore
        } : null
      };
    } catch (e) { return { ok: true, name, detail: `回测失败: ${e.message}` }; }
  }
  if (name === 'trigger_crawler') {
    const target = String(params.crawler || 'all').trim();
    const scriptMap = { policy: 'policy_crawler.py', market: 'market_data_crawler.py', all: 'crawler_scheduler.py' };
    const script = scriptMap[target] || scriptMap.all;
    const scriptPath = path.join(__dirname, 'scripts', 'crawlers', script);
    if (!fs.existsSync(scriptPath)) return { ok: false, name, detail: '爬虫脚本不存在' };
    const { execFile } = require('child_process');
    execFile(PYTHON_EXE || 'python', [scriptPath], { timeout: 120000 }, () => {});
    return { ok: true, name, detail: `已触发 ${target} 爬虫采集` };
  }
  if (name === 'analyze_sector_rotation') {
    const caches = readAllCrawlerCaches();
    const flow = caches.capitalFlow;
    const sentiment = caches.sentiment;
    const sectors = flow?.sector_flow || [];
    const inflow = sectors.filter(s => (s.net_inflow_yi || s.net_inflow || 0) > 0).slice(0, 5);
    const outflow = sectors.filter(s => (s.net_inflow_yi || s.net_inflow || 0) < 0).slice(-5).reverse();
    return {
      ok: true, name,
      detail: `板块轮动: 流入 ${inflow.map(s => s.name).join('/')}, 流出 ${outflow.map(s => s.name).join('/')}`,
      data: {
        inflow, outflow,
        limitUp: sentiment?.limit_up || 0, limitDown: sentiment?.limit_down || 0,
        leaders: (sentiment?.limit_up_leaders || []).slice(0, 3),
        continuousBoard: (sentiment?.continuous_board || []).slice(0, 3)
      }
    };
  }
  if (name === 'deep_research') {
    const symbol = normalizeLegacyCode(mode, params.symbol || params.code || context.symbol || '');
    if (!isValidLegacyCode(mode, symbol)) throw new Error('deep_research 需要有效 symbol');
    const [quote, caches] = await Promise.all([
      getLegacyQuoteSnapshot(mode, symbol).catch(() => null),
      Promise.resolve(readAllCrawlerCaches())
    ]);
    const relatedAnn = (caches.announcements?.items || []).filter(a => (a.codes || []).includes(symbol)).slice(0, 5);
    const relatedResearch = (caches.research?.items || []).filter(r => (r.stocks || '').includes(quote?.name || '')).slice(0, 3);
    const flow = (caches.capitalFlow?.individual_flow || []).find(f => f.code === symbol);
    let btResult = null;
    try {
      const series = await fetchHistoricalBarsForSymbol(mode, symbol, {});
      const bars = btNormalizeBars(series.points || []);
      if (bars.length >= 60) {
        const strat = BT_STRATEGY_TYPES['ma_cross'];
        const signals = strat.generate(bars, strat.defaults);
        btResult = runBacktestEngine(bars, signals, { market: mode });
      }
    } catch {}
    return {
      ok: true, name,
      detail: `${symbol} 深度研究: 价格=${quote?.price || '?'}, 涨跌=${quote?.changePct || '?'}%`,
      data: {
        quote: quote ? { price: quote.price, changePct: quote.changePct, name: quote.name, volume: quote.volume } : null,
        announcements: relatedAnn.map(a => ({ title: a.title, time: a.time, important: a.important })),
        research: relatedResearch.map(r => ({ title: r.title, org: r.org, rating: r.rating })),
        capitalFlow: flow || null,
        backtest: btResult?.metrics ? { return: btResult.metrics.totalReturnPct + '%', sharpe: btResult.metrics.sharpe, winRate: btResult.metrics.winRate + '%' } : null
      }
    };
  }
  if (name === 'compare_stocks') {
    const symbols = (params.symbols || params.codes || '').split(',').map(s => s.trim()).filter(Boolean).slice(0, 5);
    if (symbols.length < 2) throw new Error('compare_stocks 至少需要 2 个 symbol');
    const quotes = await Promise.all(symbols.map(s =>
      getLegacyQuoteSnapshot(mode, normalizeLegacyCode(mode, s)).catch(() => ({ code: s, name: s, price: 0, changePct: 0 }))
    ));
    return {
      ok: true, name,
      detail: `对比 ${symbols.length} 只: ` + quotes.map(q => `${q.name || q.code}(${q.changePct || 0}%)`).join(' vs '),
      data: quotes.map(q => ({ code: q.code, name: q.name, price: q.price, changePct: q.changePct, volume: q.volume }))
    };
  }
  if (name === 'portfolio_risk_check') {
    const paper = await calcMarketHubPaperSummary(mode).catch(() => null);
    const positions = paper?.positions || [];
    const totalEquity = Number(paper?.equity || 0);
    const riskItems = [];
    if (positions.length === 0) riskItems.push('无持仓');
    positions.forEach(p => {
      const weight = totalEquity > 0 ? (Number(p.value || 0) / totalEquity * 100) : 0;
      if (weight > 30) riskItems.push(`${p.name || p.symbol} 仓位过重 (${weight.toFixed(0)}%)`);
      if (Number(p.pnl || 0) < -5) riskItems.push(`${p.name || p.symbol} 浮亏较大 (${Number(p.pnl).toFixed(1)}%)`);
    });
    const rs = ensureOpenClawBrainRiskState();
    if (rs.circuitBroken) riskItems.push(`风控熔断中: ${rs.circuitBrokenReason}`);
    return {
      ok: true, name,
      detail: riskItems.length > 0 ? `风险提示: ${riskItems.join('; ')}` : '持仓风险正常',
      data: { positions: positions.length, totalEquity, cash: Number(paper?.cash || 0), riskItems, riskState: rs }
    };
  }
  if (name === 'generate_daily_report') {
    const caches = readAllCrawlerCaches();
    const marketHub = getMarketHubModeCache(mode);
    const env = buildOpenClawBrainEnvironment(mode, marketHub || null);
    const report = {
      date: new Date().toISOString().slice(0, 10),
      market: {
        regime: env.regime, delta: env.combinedDelta, summary: env.summary,
        cards: (marketHub?.snapshot?.cards || []).slice(0, 5).map(c => ({ name: c.name, price: c.price, change: c.change_pct }))
      },
      sectors: (caches.capitalFlow?.sector_flow || []).slice(0, 8),
      northBound: caches.capitalFlow?.north_bound || null,
      sentiment: { limitUp: caches.sentiment?.limit_up || 0, limitDown: caches.sentiment?.limit_down || 0, continuousBoard: caches.sentiment?.continuous_board || [] },
      policyHighlights: Object.values(caches.policyNews?.sources || {}).flat().filter(i => !i.error && i.level !== 'normal').slice(0, 5).map(i => i.title),
      macro: { cpi: caches.macroData?.cpi, pmi: caches.macroData?.pmi, shibor: caches.macroData?.shibor },
    };
    return { ok: true, name, detail: `日报已生成 (${report.date})`, data: report };
  }
  if (name === 'scan_abnormal_moves') {
    const caches = readAllCrawlerCaches();
    const sentiment = caches.sentiment || {};
    return {
      ok: true, name,
      detail: `涨停 ${sentiment.limit_up || 0} / 跌停 ${sentiment.limit_down || 0} / 异动 ${(sentiment.abnormal || []).length}`,
      data: {
        limitUp: sentiment.limit_up || 0, limitDown: sentiment.limit_down || 0,
        leaders: (sentiment.limit_up_leaders || []).slice(0, 8),
        continuousBoard: (sentiment.continuous_board || []).slice(0, 5),
        abnormal: (sentiment.abnormal || []).slice(0, 10)
      }
    };
  }
  if (name === 'check_capital_flow') {
    const caches = readAllCrawlerCaches();
    const flow = caches.capitalFlow || {};
    return {
      ok: true, name,
      detail: `北向 ${flow.north_bound?.trend || '?'}, 板块流入前5: ${(flow.sector_flow || []).slice(0, 5).map(s => s.name).join('/')}`,
      data: {
        northBound: flow.north_bound, sectorFlow: (flow.sector_flow || []).slice(0, 10),
        margin: flow.margin, topIndividual: (flow.individual_flow || []).slice(0, 5)
      }
    };
  }
  if (name === 'analyze_macro_impact') {
    const caches = readAllCrawlerCaches();
    const macro = caches.macroData || {};
    const summary = [];
    if (macro.cpi?.length) summary.push(`CPI=${macro.cpi[macro.cpi.length - 1]?.value}%`);
    if (macro.pmi?.length) summary.push(`PMI=${macro.pmi[macro.pmi.length - 1]?.value}`);
    if (macro.shibor?.length) summary.push(`Shibor隔夜=${macro.shibor[macro.shibor.length - 1]?.rate}%`);
    return {
      ok: true, name,
      detail: `宏观: ${summary.join(', ') || '暂无数据'}`,
      data: { cpi: macro.cpi, pmi: macro.pmi, shibor: macro.shibor, m2: macro.m2 }
    };
  }
  if (name === 'set_price_alert') {
    const symbol = String(params.symbol || params.code || '').trim();
    const targetPrice = Number(params.targetPrice || params.price || 0);
    const direction = String(params.direction || 'above').trim();
    if (!symbol || !targetPrice) throw new Error('set_price_alert 需要 symbol 和 targetPrice');
    if (!store.openclaw.brain.priceAlerts) store.openclaw.brain.priceAlerts = [];
    store.openclaw.brain.priceAlerts.push({
      symbol, targetPrice, direction,
      createdAt: new Date().toISOString(), triggered: false,
      reason: String(params.reason || '').trim()
    });
    store.openclaw.brain.priceAlerts = store.openclaw.brain.priceAlerts.slice(-20);
    saveStore();
    return { ok: true, name, detail: `已设置 ${symbol} ${direction === 'above' ? '突破' : '跌破'} ${targetPrice} 预警` };
  }
  throw new Error(`unsupported brain action: ${name}`);
}

// ─── AI Brain: Risk Guard System ─────────────────────────────────
function ensureOpenClawBrainRiskState() {
  if (!store.openclaw) store.openclaw = {};
  if (!store.openclaw.brain) store.openclaw.brain = {};
  if (!store.openclaw.brain.riskState) {
    store.openclaw.brain.riskState = {
      dailyOps: 0,
      dailyOpsDate: '',
      dailyPnl: 0,
      consecutiveLosses: 0,
      circuitBroken: false,
      circuitBrokenReason: '',
      lastUpdated: ''
    };
  }
  // Reset daily counters if date changed
  const today = new Date().toISOString().slice(0, 10);
  if (store.openclaw.brain.riskState.dailyOpsDate !== today) {
    store.openclaw.brain.riskState.dailyOps = 0;
    store.openclaw.brain.riskState.dailyPnl = 0;
    store.openclaw.brain.riskState.dailyOpsDate = today;
    store.openclaw.brain.riskState.circuitBroken = false;
    store.openclaw.brain.riskState.circuitBrokenReason = '';
  }
  return store.openclaw.brain.riskState;
}

function buildOpenClawBrainRiskGuard(action, context) {
  const name = String(action?.name || '').trim();
  const rs = ensureOpenClawBrainRiskState();
  const mode = context.mode || 'cn';
  const workspace = getLegacyModeWorkspace(mode);
  const isTrade = ['sim_buy', 'sim_sell', 'paper_order', 'execute_strategy_bridge'].includes(name);
  const isBuy = name === 'sim_buy' || (name === 'paper_order' && String(action?.params?.side).toUpperCase() === 'BUY');

  const guard = { name, riskAllowed: true, riskStatus: 'ok', riskDetail: '', riskLevel: 'normal' };

  // Circuit breaker
  if (rs.circuitBroken && isTrade) {
    guard.riskAllowed = false; guard.riskStatus = 'circuit_broken';
    guard.riskDetail = `风控熔断中: ${rs.circuitBrokenReason}`; guard.riskLevel = 'critical';
    return guard;
  }

  // Daily operation limit (max 8 trades/day)
  if (isTrade && rs.dailyOps >= 8) {
    guard.riskAllowed = false; guard.riskStatus = 'daily_limit';
    guard.riskDetail = `今日已执行 ${rs.dailyOps} 次交易，达到日限额(8次)`;
    guard.riskLevel = 'high';
    return guard;
  }

  // Position concentration check (buy only)
  if (isBuy && workspace?.simulator) {
    const cash = workspace.simulator.cash || 0;
    const totalValue = cash + Object.values(workspace.simulator.holdings || {}).reduce(
      (sum, h) => sum + (h.shares || 0) * (h.lastPrice || h.cost || 0), 0);
    const investedPct = totalValue > 0 ? ((totalValue - cash) / totalValue) * 100 : 0;
    if (investedPct > 80) {
      guard.riskAllowed = false; guard.riskStatus = 'over_exposed';
      guard.riskDetail = `总仓位 ${investedPct.toFixed(1)}% > 80%，禁止新买入`;
      guard.riskLevel = 'high';
      return guard;
    }
    // Single stock concentration
    const code = String(action?.params?.code || action?.params?.symbol || context.symbol || '').trim();
    if (code && workspace.simulator.holdings?.[code]) {
      const holding = workspace.simulator.holdings[code];
      const holdingValue = (holding.shares || 0) * (holding.lastPrice || holding.cost || 0);
      const holdingPct = totalValue > 0 ? (holdingValue / totalValue) * 100 : 0;
      if (holdingPct > 30) {
        guard.riskAllowed = false; guard.riskStatus = 'concentrated';
        guard.riskDetail = `${code} 占比 ${holdingPct.toFixed(1)}% > 30%，禁止加仓`;
        guard.riskLevel = 'high';
        return guard;
      }
    }
  }

  // Consecutive loss protection
  if (isBuy && rs.consecutiveLosses >= 3) {
    guard.riskStatus = 'loss_streak'; guard.riskLevel = 'warning';
    guard.riskDetail = `连续 ${rs.consecutiveLosses} 笔亏损，建议减仓观望`;
    // Allow but warn — AI sees this in context
  }

  // Daily PnL warning
  if (isTrade && rs.dailyPnl < -3) {
    guard.riskAllowed = false; guard.riskStatus = 'daily_loss_limit';
    guard.riskDetail = `今日净亏损 ${rs.dailyPnl.toFixed(2)}% > 3%，触发熔断`;
    guard.riskLevel = 'critical';
    rs.circuitBroken = true;
    rs.circuitBrokenReason = `日亏${rs.dailyPnl.toFixed(2)}%`;
    saveStore();
    return guard;
  }

  return guard;
}

function updateOpenClawBrainRiskAfterTrade(tradePnlPct) {
  const rs = ensureOpenClawBrainRiskState();
  rs.dailyOps++;
  rs.dailyPnl += (tradePnlPct || 0);
  if ((tradePnlPct || 0) < 0) rs.consecutiveLosses++;
  else rs.consecutiveLosses = 0;
  rs.lastUpdated = new Date().toISOString();
  saveStore();
}

// ─── AI Brain: Memory System ─────────────────────────────────────
function ensureOpenClawBrainMemory() {
  if (!store.openclaw) store.openclaw = {};
  if (!store.openclaw.brain) store.openclaw.brain = {};
  if (!store.openclaw.brain.memory) {
    store.openclaw.brain.memory = {
      shortTerm: [],
      longTerm: [],
      beliefs: {},
      contradictions: [],
      decisionCount: 0
    };
  }
  return store.openclaw.brain.memory;
}

function appendBrainShortTermMemory(decision) {
  const mem = ensureOpenClawBrainMemory();
  mem.shortTerm.unshift({
    time: decision.finishedAt,
    mode: decision.mode,
    stance: decision.stance,
    summary: String(decision.finalOpinion || decision.summary || '').slice(0, 200),
    actionsExecuted: (decision.execution || []).filter(a => a.ok).map(a => a.name).slice(0, 5),
    reasoning: decision.reasoning ? decision.reasoning.slice(0, 3).map(r => r.conclusion?.slice(0, 100)) : undefined
  });
  mem.shortTerm = mem.shortTerm.slice(0, 10);
  mem.decisionCount = (mem.decisionCount || 0) + 1;

  // Detect stance contradiction
  if (mem.shortTerm.length >= 2) {
    const prev = mem.shortTerm[1];
    const curr = mem.shortTerm[0];
    if (prev.stance && curr.stance && prev.stance !== curr.stance) {
      const stanceFlip = {
        time: curr.time,
        from: prev.stance, to: curr.stance,
        reason: curr.summary?.slice(0, 150) || '未说明'
      };
      mem.contradictions.unshift(stanceFlip);
      mem.contradictions = mem.contradictions.slice(0, 20);
    }
  }

  // Promote important decisions to long-term
  const exec = decision.execution || [];
  const hasTrade = exec.some(a => a.ok && ['sim_buy', 'sim_sell', 'paper_order', 'execute_strategy_bridge'].includes(a.name));
  if (hasTrade) {
    mem.longTerm.unshift({
      time: decision.finishedAt, mode: decision.mode, stance: decision.stance,
      summary: String(decision.finalOpinion || decision.summary || '').slice(0, 300),
      trades: exec.filter(a => a.ok && ['sim_buy', 'sim_sell'].includes(a.name)).map(a => ({
        action: a.name, code: a.params?.code || a.params?.symbol, detail: a.detail?.slice(0, 100)
      }))
    });
    mem.longTerm = mem.longTerm.slice(0, 50);
  }
  saveStore();
}

function buildBrainMemoryContextBlock() {
  const mem = ensureOpenClawBrainMemory();
  const lines = [];
  // Recent decisions
  if (mem.shortTerm?.length) {
    lines.push('## 最近决策记忆');
    for (const m of mem.shortTerm.slice(0, 5)) {
      lines.push(`- [${m.time?.slice(11, 16) || '?'}] 立场:${m.stance || '?'} → ${m.summary || '?'}`);
    }
  }
  // Current beliefs
  const beliefs = Object.entries(mem.beliefs || {});
  if (beliefs.length) {
    lines.push('## 当前信念');
    for (const [topic, b] of beliefs.slice(0, 8)) {
      lines.push(`- [${topic}] ${b.text} (${b.updatedAt?.slice(5, 16) || '?'})`);
    }
  }
  // Contradictions
  if (mem.contradictions?.length) {
    lines.push('## 近期立场变化（需要关注一致性！）');
    for (const c of mem.contradictions.slice(0, 3)) {
      lines.push(`- ${c.from} → ${c.to}，原因: ${c.reason}`);
    }
  }
  return lines.length ? lines.join('\n') : '';
}

// ─── AI Brain: CoT Prompt Builder ────────────────────────────────
function buildOpenClawBrainCoTPrompt(context, brainConfig) {
  const memoryBlock = buildBrainMemoryContextBlock();
  const rs = ensureOpenClawBrainRiskState();
  const riskBlock = [
    `## 风控状态`,
    `日操作: ${rs.dailyOps}/8 | 日盈亏: ${(rs.dailyPnl || 0).toFixed(2)}% | 连亏: ${rs.consecutiveLosses} | 熔断: ${rs.circuitBroken ? '是⚠️' : '否'}`
  ].join('\n');

  return [
    '你是 OpenClaw 中枢大脑。请按以下5步推理，每步分别输出：',
    '',
    '### Step 1: 环境研判',
    '分析当前宏观环境、资金流、期货信号，给出综合定性（强顺风/温和/逆风/强逆风）。',
    '',
    '### Step 2: 持仓审查',
    '检查每只持仓的当前状态，是否触及止损/止盈条件，是否需要调仓。',
    '',
    '### Step 3: 机会扫描',
    '基于 nowPicks 和策略实验室，识别值得执行的候选标的，只列最有把握的1-2只。',
    '',
    '### Step 4: 行动规划',
    '结合前三步推理，输出具体 actions（必须在白名单内）。如果环境逆风，只输出研究/刷新类动作。',
    '',
    '### Step 5: 风控复核',
    '检查你的行动是否满足风控要求：仓位<80%、单票<30%、日操作未满、无熔断。如不满足则删除对应动作。',
    '',
    '最终输出 JSON，格式：',
    '{ "reasoning": [{"step": 1, "title": "环境研判", "conclusion": "..."}, ...],',
    '  "summary": "...", "stance": "bullish/neutral/bearish/cautious",',
    '  "priority": "high/medium/low",',
    '  "actions": [{"name": "...", "params": {...}, "reason": "..."}],',
    '  "finalOpinion": "...",',
    '  "beliefUpdates": [{"topic": "...", "text": "..."}]  // 可选: 更新你的信念',
    '}',
    '',
    memoryBlock ? `\n${memoryBlock}` : '',
    riskBlock
  ].filter(Boolean).join('\n');
}

// ─── AI Brain: Self-Evolution ────────────────────────────────────
function triggerBrainSelfEvolution() {
  const mem = ensureOpenClawBrainMemory();
  if ((mem.decisionCount || 0) % 10 !== 0 || mem.decisionCount === 0) return null;
  try {
    const { runAiLearning } = require('./lib/backtest-ai');
    const result = runAiLearning();
    // Write insights to long-term memory
    if (result?.insights?.length) {
      for (const insight of result.insights.slice(0, 5)) {
        mem.longTerm.unshift({
          time: new Date().toISOString(), mode: 'self-evolution',
          summary: `[学习] ${insight.text}`, stance: insight.severity === 'positive' ? 'validated' : 'needs_adjustment'
        });
      }
      mem.longTerm = mem.longTerm.slice(0, 50);
      saveStore();
    }
    return result;
  } catch { return null; }
}

function buildBrainSelfScore() {
  const mem = ensureOpenClawBrainMemory();
  const longTerm = mem.longTerm || [];
  const trades = longTerm.filter(m => m.trades?.length);
  if (trades.length < 3) return null;
  const stances = (mem.shortTerm || []).map(m => m.stance).filter(Boolean);
  const contradictions = mem.contradictions?.length || 0;
  return {
    totalDecisions: mem.decisionCount || 0,
    tradeDecisions: trades.length,
    recentStances: stances.slice(0, 5),
    contradictionRate: stances.length > 2 ? ((contradictions / stances.length) * 100).toFixed(1) + '%' : '-',
    consistency: contradictions <= 1 ? '高' : contradictions <= 3 ? '中' : '低'
  };
}

// ─── Enhanced Decision Runner ────────────────────────────────────
async function runOpenClawBrainDecision(body = {}) {
  const settings = readOpenClawEnvConfig();
  const brainConfig = getOpenClawBrainConfig(settings);
  if (!brainConfig.enabled) {
    throw new Error('模型大脑未启用，请先在 OpenClaw 控制台里启用模型模块');
  }
  const startedAt = Date.now();
  const context = await buildOpenClawBrainContext(body);
  context.brain = {
    role: brainConfig.role,
    roleLabel: brainConfig.roleLabel,
    adminEnabled: brainConfig.adminEnabled,
    autoExecute: brainConfig.autoExecute,
    allowedActions: [...brainConfig.allowedActions]
  };

  // Inject memory + risk into context
  context.brainMemory = buildBrainMemoryContextBlock();
  context.riskState = ensureOpenClawBrainRiskState();
  context.selfScore = buildBrainSelfScore();

  // Override system prompt with CoT if provider is not mock
  if (brainConfig.provider !== 'mock') {
    context._cotSystemPrompt = buildOpenClawBrainCoTPrompt(context, brainConfig);
  }

  const rawPlan = buildOpenClawBrainObjectiveRoutePlan(context, brainConfig)
    || await callOpenClawBrainProvider(brainConfig, context);
  const plan = normalizeOpenClawBrainPlan(rawPlan, brainConfig);

  // Extract reasoning chain if present
  const reasoning = Array.isArray(rawPlan?.reasoning) ? rawPlan.reasoning : [];

  // Process belief updates from AI
  if (Array.isArray(rawPlan?.beliefUpdates)) {
    const mem = ensureOpenClawBrainMemory();
    for (const bu of rawPlan.beliefUpdates.slice(0, 5)) {
      if (bu.topic && bu.text) {
        mem.beliefs[String(bu.topic).trim()] = {
          text: String(bu.text).trim().slice(0, 200),
          updatedAt: new Date().toISOString(),
          reason: 'auto-CoT'
        };
      }
    }
    const keys = Object.keys(mem.beliefs);
    while (keys.length > 20) { delete mem.beliefs[keys.shift()]; }
    saveStore();
  }

  // Action guards: original + risk guard
  const actionGuards = plan.actions.map(action => buildOpenClawBrainActionGuard(action, context));
  const riskGuards = plan.actions.map(action => buildOpenClawBrainRiskGuard(action, context));

  const shouldExecute = Object.prototype.hasOwnProperty.call(body || {}, 'execute')
    ? !!body.execute
    : !!brainConfig.autoExecute;
  const execution = [];
  if (shouldExecute) {
    for (let i = 0; i < plan.actions.length; i++) {
      const action = plan.actions[i];
      const guard = actionGuards[i] || null;
      const riskGuard = riskGuards[i] || null;

      // Block by original guard
      if (guard && !guard.allowed) {
        execution.push({ ...action, ok: false, blocked: true, detail: guard.detail, guard, riskGuard });
        continue;
      }
      // Block by risk guard
      if (riskGuard && !riskGuard.riskAllowed) {
        execution.push({ ...action, ok: false, blocked: true, detail: `🛡️ ${riskGuard.riskDetail}`, guard, riskGuard });
        continue;
      }

      try {
        const result = await executeOpenClawBrainAction(action, context);
        execution.push({ ...action, ok: true, detail: result.detail || null, result: result.result || null, guard, riskGuard });

        // Update risk state after trade
        if (['sim_buy', 'sim_sell', 'paper_order'].includes(action.name)) {
          const pnl = result.result?.pnl || 0;
          const totalValue = (getLegacyModeWorkspace(context.mode)?.simulator?.cash || 1e6);
          updateOpenClawBrainRiskAfterTrade(totalValue > 0 ? (pnl / totalValue) * 100 : 0);
        }
      } catch (error) {
        execution.push({ ...action, ok: false, detail: error.message, guard, riskGuard });
      }
    }
  }

  const decision = {
    task: 'brain-decision',
    provider: brainConfig.provider,
    model: brainConfig.model || null,
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    mode: context.mode,
    objective: context.objective || '',
    executeRequested: shouldExecute,
    summary: plan.summary,
    stance: plan.stance,
    priority: plan.priority,
    finalOpinion: plan.finalOpinion || plan.summary,
    reasoning,
    environment: context.environment || null,
    actions: plan.actions,
    actionGuards,
    riskGuards,
    execution,
    riskState: { ...ensureOpenClawBrainRiskState() },
    selfScore: context.selfScore || null,
    memoryStats: {
      shortTerm: (store.openclaw?.brain?.memory?.shortTerm?.length || 0),
      longTerm: (store.openclaw?.brain?.memory?.longTerm?.length || 0),
      beliefs: Object.keys(store.openclaw?.brain?.memory?.beliefs || {}).length,
      contradictions: (store.openclaw?.brain?.memory?.contradictions?.length || 0),
      decisionCount: (store.openclaw?.brain?.memory?.decisionCount || 0)
    },
    contextSummary: {
      modeLabel: context.modeLabel,
      symbol: context.symbol || null,
      query: context.query || null,
      topPick: context.nowPicks?.[0] || null,
      environment: context.environment ? {
        regime: context.environment.regime,
        combinedDelta: Number(context.environment.combinedDelta || 0),
        guidance: context.environment.guidance || ''
      } : null
    }
  };

  // Save to memory
  appendBrainShortTermMemory(decision);

  store.openclaw.brain.lastDecisionAt = decision.finishedAt;
  store.openclaw.brain.lastDecision = decision;
  store.openclaw.brain.lastError = execution.find(item => !item.ok)?.detail || null;
  syncOpenClawBrainStatus(settings, null);
  opinion = { text: decision.finalOpinion || decision.summary, from: 'openclaw-brain', time: decision.finishedAt };
  pushNote(`【模型大脑】${decision.finalOpinion || decision.summary}`, 'openclaw-brain');
  saveStore();

  // Self-evolution trigger (every 10 decisions)
  const evolutionResult = triggerBrainSelfEvolution();
  if (evolutionResult) {
    decision.selfEvolution = {
      triggered: true,
      newInsights: evolutionResult?.newInsightsCount || 0,
      totalInsights: evolutionResult?.totalInsights || 0
    };
  }

  return decision;
}

async function runOpenClawBrainAutopilotTick({ force = false, trigger = 'timer' } = {}) {
  const autopilot = getOpenClawBrainAutopilotConfig();
  if (!autopilot.enabled && !force) {
    return { ok: false, skipped: true, reason: 'disabled', autopilot: buildOpenClawBrainAutopilotStatus() };
  }
  if (autopilot.running) {
    return { ok: false, skipped: true, reason: 'already_running', autopilot: buildOpenClawBrainAutopilotStatus() };
  }

  const runtimeMode = resolveOpenClawBrainAutopilotMode(autopilot);

  // Adaptive interval based on market phase
  const baseInterval = Math.max(30, Number(autopilot.intervalSec || 180));
  let adaptiveIntervalSec = baseInterval;
  try {
    const now = new Date();
    const hours = now.getHours();
    const minutes = now.getMinutes();
    const timeMinutes = hours * 60 + minutes;
    if (runtimeMode === 'cn') {
      // Pre-market: 9:00-9:30 → 60s
      if (timeMinutes >= 540 && timeMinutes < 570) adaptiveIntervalSec = Math.min(baseInterval, 60);
      // Market open first 30min: 9:30-10:00 → 60s
      else if (timeMinutes >= 570 && timeMinutes < 600) adaptiveIntervalSec = Math.min(baseInterval, 60);
      // Last 30min: 14:30-15:00 → 60s
      else if (timeMinutes >= 870 && timeMinutes < 900) adaptiveIntervalSec = Math.min(baseInterval, 60);
      // After market: 15:00+ → 600s
      else if (timeMinutes >= 900 || timeMinutes < 540) adaptiveIntervalSec = Math.max(baseInterval, 600);
    }
    // Check for volatility spike → faster polling
    const rs = ensureOpenClawBrainRiskState();
    if (Math.abs(rs.dailyPnl || 0) > 2) adaptiveIntervalSec = Math.min(adaptiveIntervalSec, 45);
  } catch {}

  const intervalMs = adaptiveIntervalSec * 1000;
  const nowTs = Date.now();
  const lastRunTs = Date.parse(autopilot.lastRunAt || 0);
  if (!force && autopilot.marketHoursOnly && !isOpenClawBrainMarketWindow(runtimeMode)) {
    store.openclaw.brain.autopilot.lastSkippedReason = 'waiting-market-window';
    store.openclaw.brain.autopilot.nextRunAt = new Date(nowTs + Math.min(intervalMs, 60 * 1000)).toISOString();
    saveStore();
    return { ok: false, skipped: true, reason: 'waiting-market-window', autopilot: buildOpenClawBrainAutopilotStatus() };
  }
  if (!force && lastRunTs && (nowTs - lastRunTs) < intervalMs) {
    store.openclaw.brain.autopilot.nextRunAt = new Date(lastRunTs + intervalMs).toISOString();
    saveStore();
    return { ok: false, skipped: true, reason: 'interval', autopilot: buildOpenClawBrainAutopilotStatus() };
  }

  store.openclaw.brain.autopilot.running = true;
  store.openclaw.brain.autopilot.lastTrigger = trigger;
  store.openclaw.brain.autopilot.lastError = null;
  store.openclaw.brain.autopilot.lastSkippedReason = null;
  store.openclaw.brain.autopilot.nextRunAt = null;
  saveStore();

  try {
    const decision = await runOpenClawBrainDecision({
      mode: runtimeMode,
      symbol: autopilot.symbol || '',
      query: autopilot.query || '',
      objective: autopilot.objective || '',
      execute: !!autopilot.execute
    });
    store.openclaw.brain.autopilot.running = false;
    store.openclaw.brain.autopilot.lastRunAt = decision.finishedAt;
    store.openclaw.brain.autopilot.nextRunAt = new Date(Date.parse(decision.finishedAt) + intervalMs).toISOString();
    store.openclaw.brain.autopilot.lastDecisionSummary = decision.finalOpinion || decision.summary;
    store.openclaw.brain.autopilot.lastError = null;
    store.openclaw.brain.autopilot.lastSkippedReason = null;
    saveStore();
    return { ok: true, decision, autopilot: buildOpenClawBrainAutopilotStatus() };
  } catch (error) {
    store.openclaw.brain.autopilot.running = false;
    store.openclaw.brain.autopilot.lastRunAt = new Date().toISOString();
    store.openclaw.brain.autopilot.nextRunAt = new Date(Date.now() + intervalMs).toISOString();
    store.openclaw.brain.autopilot.lastError = error.message;
    store.openclaw.brain.autopilot.lastSkippedReason = null;
    saveStore();
    throw error;
  }
}

if (require.main === module) applyOpenClawEnvToProcess(readOpenClawEnvConfig());
const normalizedOpenClawFilingsExchange = resolveOpenClawFilingsExchange(
  store.openclaw?.filingsExchange
);
if (normalizedOpenClawFilingsExchange !== store.openclaw?.filingsExchange) {
  store.openclaw.filingsExchange = normalizedOpenClawFilingsExchange;
  saveStore();
}

function shanghaiDateParts(now = new Date()) {
  const sh = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Shanghai' }));
  const pad = (n) => String(n).padStart(2, '0');
  const date = `${sh.getFullYear()}-${pad(sh.getMonth() + 1)}-${pad(sh.getDate())}`;
  return { sh, date, hour: sh.getHours(), minute: sh.getMinutes(), weekday: sh.getDay() };
}

function flattenWatchlist(mode = 'cn') {
  const workspace = getLegacyModeWorkspace(mode);
  const groups = workspace.watchGroups || {};
  const merged = [
    ...(groups.core || []),
    ...(groups.observe || []),
    ...(groups.scalp || []),
    ...(workspace.watchlist || [])
  ];
  return [...new Set(merged.map(x => String(x || '').trim()).filter(Boolean))];
}

function pushNote(text, from = 'assistant') {
  if (!text) return;
  const item = { id: Date.now() + Math.floor(Math.random() * 1000), from, text, time: new Date().toISOString() };
  notes.unshift(item);
  if (notes.length > 200) notes.splice(200);
  return item;
}

function getReportDigest(pkg) {
  const report = pkg?.report || {};
  const drivers = (report.sections?.drivers || []).slice(0, 2).join(' ');
  return [
    `【OpenClaw 收评】${report.title || '未命名报告'}`,
    report.summary || '',
    drivers
  ].filter(Boolean).join('｜');
}

function extractSymbolFromUserText(text = '', mode = 'cn') {
  const resolvedMode = normalizeMarketMode(mode);
  const raw = String(text || '').toUpperCase();
  const matches = raw.match(/(?:\d{6}\.(?:KS|KQ)|\d{4}\.HK|\d{4}\.T|\d{6}|\^[A-Z0-9]{3,8})/g) || [];
  for (const token of matches) {
    const normalized = normalizeLegacyCode(resolvedMode, token);
    if (isValidLegacyCode(resolvedMode, normalized)) return normalized;
  }
  return '';
}

async function buildUserNoteReply(text = '', mode = 'cn') {
  const resolvedMode = normalizeMarketMode(mode);
  const label = MARKET_HUB_MODE_DEFS[resolvedMode]?.label || resolvedMode;
  const symbol = extractSymbolFromUserText(text, resolvedMode);
  const snapshot = getMarketHubModeCache(resolvedMode) || {};
  const marketSummary = snapshot?.report?.summary || snapshot?.quant?.suggestion || `${label}暂未拿到可用摘要`;
  const picks = await buildNowPicks(resolvedMode).catch(() => []);
  const topPick = picks[0] || null;

  if (symbol) {
    try {
      const quote = await getLegacyQuoteSnapshot(resolvedMode, symbol);
      const hit = picks.find(item => String(item.code || '').toUpperCase() === String(symbol || '').toUpperCase()) || null;
      const signalText = hit
        ? `候选信号：${hit.signal}（分数 ${hit.score}/100，建议仓位 ${hit.posPct || 0}%）`
        : '候选池暂无该标的评分，先按观察处理';
      return `【${label}即时回应】${quote.code} ${quote.name || ''} 当前 ${Number(quote.changePct || 0).toFixed(2)}%（${quote.trend || '中性'}）。${signalText}。盘面摘要：${marketSummary}`;
    } catch (e) {
      return `【${label}即时回应】你提到 ${symbol}，但当前抓取这只标的失败（${String(e?.message || e)}）。盘面摘要：${marketSummary}`;
    }
  }

  if (topPick) {
    return `【${label}即时回应】盘面摘要：${marketSummary}。当前优先观察 ${topPick.code} ${topPick.name || ''}，信号 ${topPick.signal}（${topPick.score}/100）。`;
  }
  return `【${label}即时回应】盘面摘要：${marketSummary}。当前候选池为空，建议先刷新模式面板后再提问。`;
}

function getOpenClawRuntimeState() {
  return JSON.parse(JSON.stringify({
    lastSyncAt: store.openclaw?.lastSyncAt || null,
    lastNewsAt: store.openclaw?.lastNewsAt || store.marketHub?.lastNewsAt || null,
    lastMarketOverview: store.openclaw?.lastMarketOverview || null,
    lastMarketSnapshot: store.openclaw?.lastMarketSnapshot || null,
    lastSectorSnapshot: store.openclaw?.lastSectorSnapshot || null,
    lastTrendSnapshot: store.openclaw?.lastTrendSnapshot || null,
    lastHeadlines: store.openclaw?.lastHeadlines || null,
    lastClosePackage: store.openclaw?.lastClosePackage || null,
    newsSourceMode: normalizeOpenClawNewsSourceMode(store.openclaw?.newsSourceMode),
    closeAutomation: store.openclaw?.closeAutomation || { lastDate: null, lastAt: null },
    bridge: store.openclaw?.bridge || { lastAction: null, lastStatus: 'idle', lastError: null },
    skillRuns: store.openclaw?.skillRuns || {}
  }));
}

function updateOpenClawBridge(action, status = 'ok', error = null) {
  store.openclaw.bridge.lastAction = action;
  store.openclaw.bridge.lastStatus = status;
  store.openclaw.bridge.lastError = error;
}

function updateOpenClawAgentResult(result) {
  if (!result || typeof result !== 'object') return;
  store.openclaw.agent = {
    lastRunAt: result.finishedAt || new Date().toISOString(),
    lastTask: result.task || null,
    lastSkill: result.skill || null,
    lastResult: result
  };
}

function recordOpenClawSkillRun(name, { status = 'ok', durationMs = null, error = null, meta = null } = {}) {
  if (!name) return;
  if (!store.openclaw.skillRuns || typeof store.openclaw.skillRuns !== 'object') {
    store.openclaw.skillRuns = {};
  }
  const prev = store.openclaw.skillRuns[name] || {};
  const now = new Date().toISOString();
  store.openclaw.skillRuns[name] = {
    name,
    status,
    lastRunAt: now,
    lastSuccessAt: status === 'ok' ? now : (prev.lastSuccessAt || null),
    durationMs: durationMs == null ? (prev.durationMs ?? null) : Number(durationMs),
    runCount: Number(prev.runCount || 0) + 1,
    failCount: status === 'ok' ? Number(prev.failCount || 0) : Number(prev.failCount || 0) + 1,
    error: error || null,
    meta: meta || prev.meta || {}
  };
}

function guessMarketFromSymbol(symbol) {
  const raw = String(symbol || '').trim();
  const upper = raw.toUpperCase();
  if (OPENCLAW_SYMBOL_HINTS[upper]?.market) return OPENCLAW_SYMBOL_HINTS[upper].market;
  if (/^\d{6}$/.test(raw)) return 'CN';
  if (upper.endsWith('.HK')) return 'HK';
  if (upper.endsWith('.AX')) return 'AU';
  if (upper.endsWith('.T')) return 'JP';
  if (upper.endsWith('.SI')) return 'SG';
  return null;
}

function summarizeIdeaStance(score) {
  if (score >= 68) return '可跟踪';
  if (score >= 48) return '观察';
  return '回避';
}

function scoreHeadlineText(text = '') {
  const normalized = String(text || '').toLowerCase();
  let score = 0;
  const positives = ['beat', 'upgrade', 'rebound', 'support', 'buyback', 'strong', 'record', 'guidance reiterated', 'expansion'];
  const negatives = ['warning', 'miss', 'downgrade', 'pressure', 'drag', 'weak', 'stress', 'lawsuit', 'cut', 'financing concern'];
  for (const word of positives) {
    if (normalized.includes(word)) score += 7;
  }
  for (const word of negatives) {
    if (normalized.includes(word)) score -= 8;
  }
  return score;
}

function buildIdeaReview({ symbol, market, quote, headlines, houseView = null }) {
  const items = headlines?.headlines || [];
  const pct = Number(quote?.change_percent || 0);
  let score = 50;
  if (pct >= 2) score += 16;
  else if (pct >= 0.8) score += 10;
  else if (pct > 0) score += 5;
  else if (pct <= -2) score -= 16;
  else if (pct <= -0.8) score -= 10;
  else if (pct < 0) score -= 5;
  for (const item of items.slice(0, 3)) {
    score += scoreHeadlineText(`${item.headline || ''} ${item.summary || ''}`);
  }
  score = Math.max(5, Math.min(95, score));
  const stance = summarizeIdeaStance(score);
  const rationale = [
    `${quote?.display_name || symbol} 当前涨跌幅 ${Number.isFinite(pct) ? pct.toFixed(2) : '-'}%，属于${pct >= 0 ? '相对强势' : '相对承压'}区间。`,
    items[0]?.headline ? `最近事件焦点：${items[0].headline}` : '最近未拉到公司级新闻，观点可信度会下降。',
    houseView ? `主观看法已纳入：${houseView}` : '当前未叠加主观策略偏好。'
  ];
  const risks = [
    pct >= 0 ? '若盘中冲高后回落，容易从强势跟踪切回观察。' : '弱势状态下容易继续被负面资金流压制。',
    items.length ? '需继续确认新闻是否带来持续性，而不是一次性脉冲。' : '缺少公司级新闻确认，建议不要直接放大仓位。'
  ];
  const actionPlan = stance === '可跟踪'
    ? ['进入观察池前排', '等待量价确认后再做模拟计划', '若跌破关键位则撤回观察']
    : stance === '观察'
      ? ['继续跟踪 1-2 个交易日', '等待新增催化或量能确认', '暂不进入自动计划池']
      : ['放入回避名单', '除非出现新的业绩/政策催化，否则不升级', '只保留新闻监控'];
  return {
    symbol,
    market,
    stance,
    score,
    quote,
    headlines: items,
    rationale,
    risks,
    actionPlan,
    summary: `${quote?.display_name || symbol} 当前评估为「${stance}」，置信分 ${score}/100。`,
  };
}

function buildUnavailableIdeaReview({ symbol, market, quoteError = null, headlines, houseView = null }) {
  const items = headlines?.headlines || [];
  return {
    symbol,
    market,
    stance: '观察',
    score: 35,
    quote: null,
    headlines: items,
    rationale: [
      '当前 live provider 未返回该标的可用行情，观点降级为事件跟踪。',
      items[0]?.headline ? `可参考的最新事件：${items[0].headline}` : '当前也没有可用的公司级新闻。',
      houseView ? `主观看法已记录：${houseView}` : '当前未叠加主观策略偏好。'
    ],
    risks: [
      '缺少价格、波动和成交确认，不能把这类结果当成可执行建议。',
      quoteError ? `原始行情错误：${quoteError}` : '需要补充支持该市场的行情源或符号映射。'
    ],
    actionPlan: [
      '先保留在观察池，不进入自动计划池',
      '补充 provider symbol map 或备用行情源后再重新评估',
      '仅保留新闻与公告监控'
    ],
    summary: `${symbol} 当前缺少可用行情，先按「观察」处理。`,
    unavailable: true,
    quoteError
  };
}

function syncOpenClawMarketOverview(overview, source = 'manual') {
  const now = new Date().toISOString();
  store.openclaw.lastSyncAt = now;
  store.openclaw.lastMarketOverview = overview || null;
  store.openclaw.lastMarketSnapshot = overview?.snapshot || overview?.market_snapshot || null;
  store.openclaw.lastSectorSnapshot = overview?.sectors || overview?.sector_snapshot || null;
  store.openclaw.lastTrendSnapshot = overview?.trends || overview?.trend_snapshot || null;
  updateOpenClawBridge(source, 'ok', null);
}

function getIsoAgeMs(value) {
  if (!value) return null;
  const ts = Date.parse(value);
  if (Number.isNaN(ts)) return null;
  return Math.max(0, Date.now() - ts);
}

function getOpenClawOverviewRefreshWindowMs() {
  return String(process.env.APAC_MCP_PROVIDER || '').trim().toLowerCase() === 'live'
    ? 60 * 1000
    : 15 * 1000;
}

async function refreshOpenClawStatusSnapshot({ force = false } = {}) {
  const ageMs = getIsoAgeMs(store.openclaw?.mcpStatus?.checkedAt);
  if (!force && ageMs != null && ageMs < 30 * 1000 && store.openclaw?.mcpStatus?.payload) {
    return store.openclaw.mcpStatus.payload;
  }
  const payload = await runOpenClawBridge('status');
  store.openclaw.mcpStatus = { checkedAt: new Date().toISOString(), payload };
  saveStore();
  return payload;
}

async function refreshOpenClawOpsHealth({ force = false } = {}) {
  const ageMs = getIsoAgeMs(store.openclaw?.ops?.lastHealthAt);
  if (!force && ageMs != null && ageMs < 10 * 1000 && store.openclaw?.ops?.lastHealth) {
    return store.openclaw.ops.lastHealth;
  }
  const health = await runOpenClawBridge('ops_health', {
    runtime_state: getOpenClawRuntimeState(),
    expected_skills: getOpenClawExpectedSkills()
  });
  store.openclaw.ops = {
    lastHealthAt: new Date().toISOString(),
    lastHealth: health
  };
  saveStore();
  return health;
}

async function refreshOpenClawMarketOverview({ force = false, source = 'stream-refresh', body = {} } = {}) {
  const refreshWindowMs = getOpenClawOverviewRefreshWindowMs();
  const ageMs = getIsoAgeMs(store.openclaw?.lastMarketOverview?.as_of || store.openclaw?.lastSyncAt);
  if (!force && ageMs != null && ageMs < refreshWindowMs && store.openclaw?.lastMarketOverview) {
    return store.openclaw.lastMarketOverview;
  }
  const startedAt = Date.now();
  const primarySkill = getOpenClawTaskPrimarySkill('market-monitor');
  try {
    const overview = await runOpenClawBridge('market_overview', {
      region: body.region || 'apac',
      instruments: body.instruments || null
    }, 60000);
    syncOpenClawMarketOverview(overview, source);
    recordOpenClawSkillRun(primarySkill, {
      status: 'ok',
      durationMs: Date.now() - startedAt,
      meta: { quoteCount: Number(overview?.snapshot?.count || overview?.snapshot?.quotes?.length || 0), source }
    });
    saveStore();
    return overview;
  } catch (e) {
    updateOpenClawBridge(source, 'error', e.message);
    recordOpenClawSkillRun(primarySkill, {
      status: 'error',
      durationMs: Date.now() - startedAt,
      error: e.message,
      meta: { source }
    });
    saveStore();
    throw e;
  }
}

function buildOpenClawStreamPayload() {
  return {
    ok: true,
    now: new Date().toISOString(),
    python: PYTHON_EXE,
    status: store.openclaw?.mcpStatus?.payload || null,
    health: store.openclaw?.ops?.lastHealth || null,
    openclaw: store.openclaw
  };
}

function syncOpenClawPackage(pkg, source = 'manual') {
  const now = new Date().toISOString();
  syncOpenClawMarketOverview(
    pkg.market_overview || {
      snapshot: pkg.market_snapshot || null,
      sectors: pkg.market_overview?.sectors || store.openclaw.lastSectorSnapshot || null,
      trends: pkg.market_overview?.trends || store.openclaw.lastTrendSnapshot || null
    },
    source
  );
  store.openclaw.lastSyncAt = now;
  if (pkg?.headlines && typeof pkg.headlines === 'object') {
    pkg.headlines.fetched_at = pkg.headlines.fetched_at || now;
  }
  store.openclaw.lastHeadlines = pkg.headlines || null;
  store.openclaw.lastNewsAt = pkg?.headlines?.fetched_at || now;
  store.openclaw.lastClosePackage = pkg;
  updateOpenClawBridge(source, 'ok', null);

  const digest = getReportDigest(pkg);
  opinion = {
    text: pkg?.report?.markdown || digest || 'OpenClaw 已生成新观点。',
    time: now,
    from: 'openclaw'
  };
  pushNote(digest, 'openclaw');

  const activeMode = normalizeMarketMode(store.marketHub?.activeMode || 'cn');
  const sim = getLegacyModeWorkspace(activeMode).simulator || {};
  if (!Array.isArray(sim.marketLogs)) sim.marketLogs = [];
  sim.marketLogs.unshift({
    id: Date.now(),
    text: `${source === 'auto-1830' ? '18:30 自动收评' : 'OpenClaw 手动同步'}：${pkg?.report?.summary || '已生成市场摘要'}`,
    time: now
  });
  sim.marketLogs = sim.marketLogs.slice(0, 200);
  if (activeMode === 'cn') syncLegacyRootWorkspace('cn');
  saveStore();
}

function runOpenClawBridge(action, payload = {}, timeoutMs = OPENCLAW_BRIDGE_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const child = spawn(PYTHON_EXE, ['-m', 'apac_mcp.bridge', action], {
      cwd: ROOT_DIR,
      env: {
        ...process.env,
        PYTHONIOENCODING: 'utf-8',
        PYTHONUTF8: '1',
        PYTHONPATH: path.join(ROOT_DIR, 'src') + (process.env.PYTHONPATH ? path.delimiter + process.env.PYTHONPATH : '')
      }
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    const timeout = Math.max(1000, Number(timeoutMs || OPENCLAW_BRIDGE_TIMEOUT_MS));
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`${action} timeout after ${timeout}ms`));
    }, timeout);
    child.stdout.on('data', chunk => { stdout += chunk.toString(); });
    child.stderr.on('data', chunk => { stderr += chunk.toString(); });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const raw = stdout.trim();
      let parsedRaw = null;
      if (raw) {
        try {
          parsedRaw = JSON.parse(raw);
        } catch {}
      }
      if (code !== 0) {
        const message = parsedRaw?.error || raw || stderr || `bridge exited with code ${code}`;
        return reject(new Error(message));
      }
      try {
        if (parsedRaw) return resolve(parsedRaw);
        resolve(JSON.parse(raw || '{}'));
      } catch (err) {
        reject(new Error(`bridge returned invalid JSON: ${raw || stderr || err.message}`));
      }
    });

    try {
      child.stdin.write(JSON.stringify(payload));
      child.stdin.end();
    } catch (e) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(e);
    }
  });
}

async function runOpenClawConnectivityTest({ source = 'settings_test' } = {}) {
  const startedAt = Date.now();
  const testedAt = new Date().toISOString();
  const checks = {};

  try {
    const status = await refreshOpenClawStatusSnapshot({ force: true });
    checks.mcp = {
      ok: true,
      provider: status?.provider || process.env.APAC_MCP_PROVIDER || 'mock',
      serverCount: Object.keys(status?.servers || {}).length
    };
  } catch (e) {
    checks.mcp = { ok: false, error: e.message };
  }

  try {
    const overview = await refreshOpenClawMarketOverview({ force: true, source });
    checks.market = {
      ok: true,
      quoteCoverage: overview?.snapshot?.coverage || 'unknown',
      quoteCount: Number(overview?.snapshot?.count || overview?.snapshot?.quotes?.length || 0),
      sectorCoverage: overview?.sectors?.coverage || 'unknown',
      trendCoverage: overview?.trends?.coverage || 'unknown'
    };
  } catch (e) {
    let fallbackOverview = store.openclaw?.lastMarketOverview || null;
    if (!fallbackOverview?.snapshot) {
      const cachedHub = getMarketHubModeCache(store.marketHub?.activeMode || 'fusion') || getMarketHubModeCache('fusion') || null;
      if (cachedHub?.snapshot?.cards?.length) {
        fallbackOverview = {
          snapshot: {
            coverage: cachedHub?.snapshot?.coverage || 'market-hub-cache',
            count: Number(cachedHub.snapshot.cards.length || 0),
            quotes: cachedHub.snapshot.cards
          },
          sectors: cachedHub?.sectors || null,
          trends: cachedHub?.trends || null
        };
      }
    }
    if (fallbackOverview?.snapshot) {
      checks.market = {
        ok: true,
        stale: true,
        error: e.message,
        quoteCoverage: fallbackOverview?.snapshot?.coverage || 'cache',
        quoteCount: Number(fallbackOverview?.snapshot?.count || fallbackOverview?.snapshot?.quotes?.length || 0),
        sectorCoverage: fallbackOverview?.sectors?.coverage || 'cache',
        trendCoverage: fallbackOverview?.trends?.coverage || 'cache'
      };
    } else {
      checks.market = { ok: false, error: e.message };
    }
  }

  const alltickToken = String(process.env.ALLTICK_TOKEN || '').trim();
  if (alltickToken) {
    try {
      ensureAllTickConnection(['700.HK']);
      checks.alltick = {
        ok: true,
        status: allTickHub.connected ? 'connected' : 'warming',
        lastMessageAt: allTickHub.lastMessageAt,
        lastError: allTickHub.lastError
      };
    } catch (e) {
      checks.alltick = { ok: false, error: e.message };
    }
  } else {
    checks.alltick = { ok: false, error: 'missing token' };
  }

  try {
    const headlines = await runOpenClawBridge('headlines', { region: 'apac', limit: 3 }, 35000);
    const fetchedAt = new Date().toISOString();
    if (headlines && typeof headlines === 'object') {
      headlines.fetched_at = headlines.fetched_at || fetchedAt;
    }
    store.openclaw.lastHeadlines = headlines;
    store.openclaw.lastNewsAt = fetchedAt;
    store.openclaw.lastSyncAt = new Date().toISOString();
    checks.news = {
      ok: true,
      count: Number(headlines?.count || headlines?.headlines?.length || 0),
      sourceCount: Number(headlines?.source_count || 0)
    };
  } catch (e) {
    const cachedHeadlines = store.openclaw?.lastHeadlines || null;
    if (cachedHeadlines?.headlines?.length) {
      checks.news = {
        ok: true,
        stale: true,
        error: e.message,
        count: Number(cachedHeadlines?.count || cachedHeadlines?.headlines?.length || 0),
        sourceCount: Number(cachedHeadlines?.source_count || 0)
      };
    } else {
      checks.news = { ok: false, error: e.message };
    }
  }

  let health = null;
  try {
    health = await refreshOpenClawOpsHealth({ force: true });
    checks.ops = {
      ok: true,
      overallStatus: health?.overall_status || 'unknown',
      providerMode: health?.provider_readiness?.mode || process.env.APAC_MCP_PROVIDER || 'mock',
      nextActions: health?.provider_readiness?.next_actions || []
    };
  } catch (e) {
    checks.ops = { ok: false, error: e.message };
  }

  const hasHardFailure = Object.entries(checks).some(([key, item]) => {
    if (key === 'alltick' && item?.error === 'missing token') return false;
    return !item.ok;
  });
  const hasPartialCoverage = [
    checks.market?.quoteCoverage,
    checks.market?.sectorCoverage,
    checks.market?.trendCoverage,
    checks.alltick?.status === 'warming' ? 'partial' : null
  ].some(value => ['partial', 'none', 'unknown'].includes(String(value || '').toLowerCase()));
  const mode = health?.provider_readiness?.mode || process.env.APAC_MCP_PROVIDER || 'mock';
  const overall = hasHardFailure ? 'error' : (mode !== 'live' || hasPartialCoverage ? 'partial' : 'ok');

  const connectivity = {
    testedAt,
    durationMs: Date.now() - startedAt,
    overall,
    provider: mode,
    checks
  };

  if (!store.openclaw.settings || typeof store.openclaw.settings !== 'object') {
    store.openclaw.settings = { lastSavedAt: null, lastTestAt: null, lastConnectivityTest: null };
  }
  store.openclaw.settings.lastTestAt = testedAt;
  store.openclaw.settings.lastConnectivityTest = connectivity;
  saveStore();
  return connectivity;
}

async function runOpenClawHeadlineScan({ body = {}, source = 'manual', persistSourceMode = true } = {}) {
  const startedAt = Date.now();
  const primarySkill = getOpenClawTaskPrimarySkill('headline-scan');
  const sourceMode = normalizeOpenClawNewsSourceMode(
    body.sourceMode || store.openclaw?.newsSourceMode || 'hybrid'
  );
  try {
    const headlines = await runOpenClawBridge('headlines', {
      region: body.region || 'apac',
      limit: Number(body.limit || 8),
      query: body.query || null,
      source_mode: sourceMode
    });
    const fetchedAt = new Date().toISOString();
    if (headlines && typeof headlines === 'object') {
      headlines.fetched_at = headlines.fetched_at || fetchedAt;
    }
    let filings = null;
    if (body.exchange) {
      const exchange = resolveOpenClawFilingsExchange(body.exchange);
      try {
        filings = await runOpenClawBridge('filings', {
          exchange,
          limit: Number(body.filingLimit || 6)
        });
        store.openclaw.filingsExchange = exchange;
      } catch (e) {
        filings = { ok: false, error: e.message, filings: [] };
      }
    }
    if (persistSourceMode) store.openclaw.newsSourceMode = sourceMode;
    store.openclaw.lastHeadlines = headlines;
    store.openclaw.lastNewsAt = fetchedAt;
    store.openclaw.lastSyncAt = new Date().toISOString();
    appendHistoricalSnapshot('openclaw-headlines', 'apac', {
      source,
      sourceMode,
      fetchedAt,
      headlines,
      filings
    }, {
      source,
      capturedAt: fetchedAt,
      dedupeKey: `${fetchedAt}:${Number(headlines?.count || headlines?.headlines?.length || 0)}:${Number(filings?.count || filings?.filings?.length || 0)}`
    });
    updateOpenClawBridge(source, 'ok', null);
    recordOpenClawSkillRun(primarySkill, {
      status: 'ok',
      durationMs: Date.now() - startedAt,
      meta: {
        source,
        sourceMode,
        headlineCount: Number(headlines?.count || headlines?.headlines?.length || 0),
        filingCount: Number(filings?.count || filings?.filings?.length || 0)
      }
    });
    saveStore();
    return { headlines, filings };
  } catch (e) {
    updateOpenClawBridge(source, 'error', e.message);
    recordOpenClawSkillRun(primarySkill, {
      status: 'error',
      durationMs: Date.now() - startedAt,
      error: e.message,
      meta: { source }
    });
    saveStore();
    throw e;
  }
}

async function runOpenClawIdeaReview({ body = {}, source = 'manual' } = {}) {
  const startedAt = Date.now();
  const primarySkill = getOpenClawTaskPrimarySkill('idea-review');
  const symbol = String(body.symbol || '').trim();
  if (!symbol) throw new Error('symbol 不能为空');
  const upperSymbol = symbol.toUpperCase();
  const hint = OPENCLAW_SYMBOL_HINTS[upperSymbol] || {};
  const market = body.market || guessMarketFromSymbol(symbol) || hint.market || null;
  const displayName = body.displayName || hint.displayName || null;
  const sourceMode = normalizeOpenClawNewsSourceMode(
    body.sourceMode || store.openclaw?.newsSourceMode || 'hybrid'
  );
  try {
    let quote = null;
    let quoteError = null;
    try {
      quote = await runOpenClawBridge('quote', {
        symbol: upperSymbol,
        market,
        display_name: displayName
      });
    } catch (e) {
      quoteError = e.message;
    }
    let headlines;
    try {
      headlines = await runOpenClawBridge('company_news', {
        symbol: upperSymbol,
        limit: Number(body.limit || 4),
        source_mode: sourceMode
      });
    } catch (e) {
      headlines = { symbol: upperSymbol, count: 0, headlines: [], error: e.message };
    }
    store.openclaw.newsSourceMode = sourceMode;
    const review = quote
      ? buildIdeaReview({
          symbol: upperSymbol,
          market: market || quote?.market || null,
          quote,
          headlines,
          houseView: body.houseView || null
        })
      : buildUnavailableIdeaReview({
          symbol: upperSymbol,
          market,
          quoteError,
          headlines,
          houseView: body.houseView || null
        });
    recordOpenClawSkillRun(primarySkill, {
      status: quote ? 'ok' : 'watch',
      durationMs: Date.now() - startedAt,
      meta: {
        source,
        sourceMode,
        symbol: upperSymbol,
        stance: review.stance,
        score: review.score,
        quoteAvailable: Boolean(quote),
        quoteError
      }
    });
    updateOpenClawBridge(source, 'ok', null);
    saveStore();
    return { review, quote, headlines };
  } catch (e) {
    recordOpenClawSkillRun(primarySkill, {
      status: 'error',
      durationMs: Date.now() - startedAt,
      error: e.message,
      meta: { source, symbol: upperSymbol }
    });
    updateOpenClawBridge(source, 'error', e.message);
    saveStore();
    throw e;
  }
}

async function runOpenClawAgentTask(task, body = {}) {
  const startedAt = Date.now();
  const startedIso = new Date().toISOString();
  const taskConfig = getOpenClawTaskConfig(task);
  if (!taskConfig) {
    throw new Error(`Unsupported OpenClaw agent task: ${task}`);
  }
  const primarySkill = taskConfig.skill;
  const auxiliarySkills = Array.isArray(taskConfig.auxiliary_skills) ? [...taskConfig.auxiliary_skills] : [];
  let result;
  if (taskConfig.handler === 'market_overview_refresh') {
    const overview = await refreshOpenClawMarketOverview({
      force: true,
      source: 'agent_market_monitor',
      body
    });
    const health = await refreshOpenClawOpsHealth({ force: true });
    result = {
      task,
      skill: primarySkill,
      skills: [primarySkill, ...auxiliarySkills],
      status: 'ok',
      startedAt: startedIso,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      summary: `APAC 快照已刷新，quotes ${Number(overview?.snapshot?.count || 0)}，板块覆盖 ${overview?.sectors?.coverage || 'unknown'}。`,
      steps: [
        { name: 'refresh_market_overview', status: 'ok', detail: overview?.snapshot?.coverage || 'unknown' },
        { name: 'refresh_ops_health', status: 'ok', detail: health?.overall_status || 'unknown' }
      ],
      overview,
      health
    };
  } else if (taskConfig.handler === 'headline_scan') {
    const scan = await runOpenClawHeadlineScan({ body, source: 'agent_headline_scan' });
    const health = await refreshOpenClawOpsHealth({ force: true });
    result = {
      task,
      skill: primarySkill,
      skills: [primarySkill, ...auxiliarySkills],
      status: 'ok',
      startedAt: startedIso,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      summary: `新闻扫描完成（${scan?.headlines?.source_mode || store.openclaw?.newsSourceMode || 'hybrid'}），headlines ${Number(scan?.headlines?.count || 0)}，filings ${Number(scan?.filings?.count || scan?.filings?.filings?.length || 0)}。`,
      steps: [
        { name: 'get_headlines', status: 'ok', detail: `${Number(scan?.headlines?.count || 0)} items (${scan?.headlines?.source_mode || 'hybrid'})` },
        { name: 'get_filings', status: scan?.filings?.ok === false ? 'watch' : 'ok', detail: scan?.filings?.error || `${Number(scan?.filings?.count || scan?.filings?.filings?.length || 0)} items` },
        { name: 'refresh_ops_health', status: 'ok', detail: health?.overall_status || 'unknown' }
      ],
      headlines: scan.headlines,
      filings: scan.filings,
      health
    };
  } else if (taskConfig.handler === 'close_package') {
    const pkg = await runOpenClawClosePackage({ force: true, source: 'agent_close_report', body });
    const health = await refreshOpenClawOpsHealth({ force: true });
    result = {
      task,
      skill: primarySkill,
      skills: [primarySkill, ...auxiliarySkills],
      status: 'ok',
      startedAt: startedIso,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      summary: pkg?.report?.summary || '收评已生成',
      steps: [
        { name: 'collect_market_context', status: 'ok', detail: pkg?.market_overview?.snapshot?.coverage || 'unknown' },
        { name: 'compose_close_report', status: 'ok', detail: pkg?.report?.title || 'ok' },
        { name: 'score_report_quality', status: 'ok', detail: `${Number(pkg?.quality?.score || 0)} pts` },
        { name: 'refresh_ops_health', status: 'ok', detail: health?.overall_status || 'unknown' }
      ],
      package: pkg,
      health
    };
  } else if (taskConfig.handler === 'idea_review') {
    const idea = await runOpenClawIdeaReview({ body, source: 'agent_idea_review' });
    const health = await refreshOpenClawOpsHealth({ force: true });
    result = {
      task,
      skill: primarySkill,
      skills: [primarySkill, ...auxiliarySkills],
      status: 'ok',
      startedAt: startedIso,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      summary: idea?.review?.summary || '观点已生成',
      steps: [
        {
          name: 'get_quote',
          status: idea?.quote ? 'ok' : 'watch',
          detail: idea?.quote
            ? `${idea.quote.display_name || body.symbol} ${Number(idea.quote.change_percent || 0).toFixed(2)}%`
            : (idea?.review?.quoteError || 'quote unavailable')
        },
        { name: 'get_company_news', status: idea?.headlines?.error ? 'watch' : 'ok', detail: idea?.headlines?.error || `${Number(idea?.headlines?.count || 0)} items` },
        { name: 'compose_idea_review', status: 'ok', detail: `${idea?.review?.stance || '-'} ${Number(idea?.review?.score || 0)}/100` },
        { name: 'refresh_ops_health', status: 'ok', detail: health?.overall_status || 'unknown' }
      ],
      idea_review: idea.review,
      quote: idea.quote,
      headlines: idea.headlines,
      health
    };
  } else {
    throw new Error(`Unsupported OpenClaw task handler: ${taskConfig.handler}`);
  }

  updateOpenClawAgentResult(result);
  saveStore();
  return result;
}

async function runOpenClawClosePackage({ force = false, source = 'manual', body = {} } = {}) {
  const startedAt = Date.now();
  const primarySkill = getOpenClawTaskPrimarySkill('close-report');
  const auxiliarySkills = getOpenClawTaskAuxSkills('close-report');
  const { date, hour, minute, weekday } = shanghaiDateParts();
  if (!force) {
    const isWeekday = weekday >= 1 && weekday <= 5;
    const afterClose = hour > 18 || (hour === 18 && minute >= 30);
    if (!isWeekday) return { skipped: true, reason: 'weekend' };
    if (!afterClose) return { skipped: true, reason: 'before_1830' };
    if (store.openclaw.closeAutomation?.lastDate === date) return { skipped: true, reason: 'already_done' };
  }

  const payload = {
    report_date: body.reportDate || date,
    watchlist: body.watchlist || flattenWatchlist(),
    exchange: resolveOpenClawFilingsExchange(body.exchange || store.openclaw.filingsExchange),
    source_mode: normalizeOpenClawNewsSourceMode(
      body.sourceMode || store.openclaw?.newsSourceMode || 'hybrid'
    ),
    query: body.query || null,
    house_view: body.houseView || null,
    headline_limit: Number(body.headlineLimit || 6),
    filing_limit: Number(body.filingLimit || 6)
  };

  try {
    const pkg = await runOpenClawBridge('close_package', payload, 180000);
    store.openclaw.filingsExchange = payload.exchange;
    store.openclaw.newsSourceMode = normalizeOpenClawNewsSourceMode(payload.source_mode);
    syncOpenClawPackage(pkg, source);
    store.openclaw.closeAutomation = { lastDate: date, lastAt: new Date().toISOString() };
    appendHistoricalSnapshot('openclaw-close-package', 'apac', pkg, {
      source,
      capturedAt: store.openclaw.closeAutomation.lastAt,
      dedupeKey: `${payload.report_date}:${pkg?.report?.title || pkg?.report?.summary || ''}`
    });
    recordOpenClawSkillRun(primarySkill, {
      status: 'ok',
      durationMs: Date.now() - startedAt,
      meta: { source, reportTitle: pkg?.report?.title || null }
    });
    for (const skillName of auxiliarySkills) {
      recordOpenClawSkillRun(skillName, {
        status: 'ok',
        durationMs: Date.now() - startedAt,
        meta: { source, qualityScore: pkg?.quality?.score ?? null }
      });
    }
    saveStore();
    return pkg;
  } catch (e) {
    recordOpenClawSkillRun(primarySkill, {
      status: 'error',
      durationMs: Date.now() - startedAt,
      error: e.message,
      meta: { source }
    });
    for (const skillName of auxiliarySkills) {
      recordOpenClawSkillRun(skillName, {
        status: 'error',
        durationMs: Date.now() - startedAt,
        error: e.message,
        meta: { source }
      });
    }
    throw e;
  }
}

function toSecId(code) {
  const c = String(code || '').trim();
  if (!/^\d{6}$/.test(c)) return null;
  if (c.startsWith('6') || c.startsWith('9')) return `1.${c}`;
  return `0.${c}`;
}

function isCnMarketOpen(now = new Date()) {
  // Asia/Shanghai session: 09:30-11:30, 13:00-15:00, Mon-Fri
  const sh = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Shanghai' }));
  const day = sh.getDay(); // 0 Sun ... 6 Sat
  if (day === 0 || day === 6) return false;
  const h = sh.getHours();
  const m = sh.getMinutes();
  const mins = h * 60 + m;
  const amOpen = mins >= 9 * 60 + 30 && mins <= 11 * 60 + 30;
  const pmOpen = mins >= 13 * 60 && mins <= 15 * 60;
  return amOpen || pmOpen;
}

function num(v, scale = 1) {
  if (v === undefined || v === null || v === '-') return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return n / scale;
}

function isLikelyMojibakeName(name) {
  const s = String(name || '').trim();
  if (!s) return true;
  if (/[\uFFFD]/.test(s) || /\?{2,}/.test(s)) return true;
  const hasCJK = /[\u3400-\u9FFF]/.test(s);
  const hasAscii = /[A-Za-z]/.test(s);
  return !hasCJK && !hasAscii;
}

async function fetchJson(url, timeoutMs = 9000) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    try { controller.abort(); } catch {}
  }, Math.max(1500, Number(timeoutMs || 9000)));
  let r;
  try {
    r = await fetch(url, {
      headers: {
        'user-agent': 'Mozilla/5.0 OpenClaw/stock-dashboard',
        accept: 'application/json,text/plain,*/*'
      },
      signal: controller.signal
    });
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw new Error(`fetch timeout (${Math.max(1500, Number(timeoutMs || 9000))}ms)`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
  if (!r.ok) throw new Error(`HTTP ${r.status}`);

  const buf = Buffer.from(await r.arrayBuffer());
  const utf8Text = buf.toString('utf8');
  try {
    const utf8Json = JSON.parse(utf8Text);
    // 某些行情源返回GBK但未标注编码，utf8解析会出现替换符“\uFFFD”
    if (!utf8Text.includes('\uFFFD')) return utf8Json;
  } catch {}

  // 兜底：按GBK解码重试
  const gbkText = iconv.decode(buf, 'gbk');
  return JSON.parse(gbkText);
}

async function fetchJsonRetry(url, retries = 2, timeoutMs = 9000) {
  let lastErr = null;
  for (let i = 0; i <= retries; i++) {
    try {
      return await fetchJson(url, timeoutMs);
    } catch (e) {
      lastErr = e;
      if (i < retries) await new Promise(r => setTimeout(r, 250 * (i + 1)));
    }
  }
  throw lastErr;
}

function pickBestDecodedText(buf, encodings = ['utf8', 'gbk']) {
  let best = '';
  let bestScore = -1e9;
  for (const enc of encodings) {
    let s = '';
    try { s = iconv.decode(buf, enc); } catch { continue; }
    const rep = (s.match(/\uFFFD/g) || []).length;
    const q = (s.match(/\?{2,}/g) || []).length;
    const cjk = (s.match(/[\u3400-\u9FFF]/g) || []).length;
    const hasTilde = s.includes('~') ? 1 : 0;
    const score = cjk * 2 + hasTilde * 20 - rep * 20 - q * 5;
    if (score > bestScore) { bestScore = score; best = s; }
  }
  return best;
}

async function fetchText(url, { encoding = 'utf8', timeoutMs = 9000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    try { controller.abort(); } catch {}
  }, Math.max(1500, Number(timeoutMs || 9000)));
  let r;
  try {
    r = await fetch(url, {
      headers: { 'user-agent': 'Mozilla/5.0 OpenClaw/stock-dashboard' },
      signal: controller.signal
    });
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw new Error(`fetch timeout (${Math.max(1500, Number(timeoutMs || 9000))}ms)`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (encoding === 'auto') return pickBestDecodedText(buf, ['utf8', 'gbk']);
  return iconv.decode(buf, encoding);
}

function buildUrlWithQuery(base, params = {}) {
  const url = new URL(base);
  for (const [key, value] of Object.entries(params || {})) {
    if (value === undefined || value === null || value === '') continue;
    url.searchParams.set(key, String(value));
  }
  return url.toString();
}

function parseCsvLine(line = '') {
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        quoted = !quoted;
      }
      continue;
    }
    if (ch === ',' && !quoted) {
      out.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out.map(item => String(item || '').trim());
}

function parseCsvTable(text = '') {
  return String(text || '')
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .map(parseCsvLine);
}

function recentShanghaiDateCandidates(limit = 7) {
  const { sh } = shanghaiDateParts();
  const list = [];
  for (let i = 0; i < Math.max(1, Number(limit || 7)); i += 1) {
    const date = new Date(sh);
    date.setDate(date.getDate() - i);
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    const ymd = `${y}-${m}-${d}`;
    list.push({ ymd, compact: `${y}${m}${d}` });
  }
  return list;
}

function numberOrNull(value, digits = null) {
  if (value === undefined || value === null || value === '' || value === '-') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return digits == null ? n : Number(n.toFixed(digits));
}

function sumBy(items = [], getter = (item) => item) {
  return (items || []).reduce((sum, item) => {
    const value = Number(getter(item));
    return sum + (Number.isFinite(value) ? value : 0);
  }, 0);
}

function normalizeHotMoneySeatLabel(name = '') {
  const raw = String(name || '').trim();
  if (!raw) return '';
  for (const rule of MARKET_HUB_HOT_MONEY_ALIASES) {
    if ((rule.patterns || []).some(pattern => pattern.test(raw))) return rule.label;
  }
  const road = raw.match(/([\u4e00-\u9fa5]{2,10}(?:大道|中路|东路|西路|南路|北路|桑田路|上塘路|太平南路|江苏路|凤起路|银城中路|路|街))/);
  if (road) return road[1];
  return raw
    .replace(/证券股份有限公司|证券有限责任公司|证券股份|证券|营业部|有限责任公司|股份有限公司|分公司/g, '')
    .trim()
    .slice(-12);
}

async function fetchFredSeries(seriesId, { cosd = '2019-01-01', timeoutMs = 10000 } = {}) {
  const url = buildUrlWithQuery('https://fred.stlouisfed.org/graph/fredgraph.csv', {
    id: seriesId,
    cosd
  });
  const text = await fetchText(url, { encoding: 'utf8', timeoutMs });
  const lines = String(text || '').split(/\r?\n/).slice(1);
  const rows = [];
  for (const line of lines) {
    if (!line || !line.includes(',')) continue;
    const [date, rawValue] = line.split(',', 2);
    const value = Number(rawValue);
    if (!date || !Number.isFinite(value)) continue;
    rows.push({ date: String(date).trim(), value });
  }
  return rows;
}

function computeFredYoY(rows = []) {
  const normalized = (rows || []).filter(item => item?.date && Number.isFinite(Number(item?.value)));
  if (normalized.length < 13) return null;
  const latest = normalized[normalized.length - 1];
  const prior = normalized[normalized.length - 13];
  if (!latest || !prior || !Number(prior.value)) return null;
  return Number((((Number(latest.value) / Number(prior.value)) - 1) * 100).toFixed(2));
}

function latestFredValue(rows = [], digits = 2) {
  const latest = [...(rows || [])].reverse().find(item => Number.isFinite(Number(item?.value)));
  return latest ? { date: latest.date, value: Number(Number(latest.value).toFixed(digits)) } : null;
}

async function fetchEastmoneyDatacenterRows({
  reportName,
  filter,
  sortColumns,
  sortTypes = '-1',
  pageSize = 500,
  columns = 'ALL',
  timeoutMs = 12000,
  maxPages = 12
} = {}) {
  const rows = [];
  let pages = 1;
  for (let pageNumber = 1; pageNumber <= pages && pageNumber <= maxPages; pageNumber += 1) {
    const url = buildUrlWithQuery('https://datacenter-web.eastmoney.com/api/data/v1/get', {
      sortColumns,
      sortTypes,
      pageSize,
      pageNumber,
      reportName,
      columns,
      source: 'WEB',
      client: 'WEB',
      filter
    });
    const payload = await fetchJson(url, timeoutMs);
    const result = payload?.result || {};
    const data = Array.isArray(result?.data) ? result.data : [];
    rows.push(...data);
    pages = Math.max(1, Number(result?.pages || 1));
    if (!data.length) break;
  }
  return rows;
}

function pickDatacenterValue(row = {}, keys = [], fallbackIndex = -1) {
  for (const key of keys || []) {
    if (row && Object.prototype.hasOwnProperty.call(row, key) && row[key] != null && row[key] !== '') {
      return row[key];
    }
  }
  if (fallbackIndex >= 0) {
    const values = Object.values(row || {});
    if (fallbackIndex < values.length) return values[fallbackIndex];
  }
  return null;
}

function normalizeInstitutionRows(rows = []) {
  return (rows || []).map(row => ({
    code: String(pickDatacenterValue(row, ['SECURITY_CODE', 'CODE'], 2) || '').trim(),
    name: String(pickDatacenterValue(row, ['SECURITY_NAME_ABBR', 'SECURITY_NAME', 'NAME'], 1) || '').trim(),
    tradeDate: String(pickDatacenterValue(row, ['TRADE_DATE', 'ONLIST_DATE'], 3) || '').slice(0, 10),
    closePrice: numberOrNull(pickDatacenterValue(row, ['CLOSE_PRICE'], 4), 2),
    changePct: numberOrNull(pickDatacenterValue(row, ['CHANGE_RATE'], 5), 2),
    buySeatCount: Number(pickDatacenterValue(row, ['BUY_TIMES', 'BUY_ORG_TIMES'], 6) || 0),
    sellSeatCount: Number(pickDatacenterValue(row, ['SELL_TIMES', 'SELL_ORG_TIMES'], 7) || 0),
    buyAmount: numberOrNull(pickDatacenterValue(row, ['BUY_AMOUNT', 'ACCUM_AMOUNT_BUY'], 8), 2),
    sellAmount: numberOrNull(pickDatacenterValue(row, ['SELL_AMOUNT', 'ACCUM_AMOUNT_SELL'], 9), 2),
    netAmount: numberOrNull(pickDatacenterValue(row, ['NET_BUY_AMT', 'NET_AMOUNT'], 10), 2),
    ratioPct: numberOrNull(pickDatacenterValue(row, ['RATIO', 'NET_BUY_RATIO'], 12), 2),
    turnoverPct: numberOrNull(pickDatacenterValue(row, ['TURNOVERRATE'], 13), 2),
    reason: String(pickDatacenterValue(row, ['EXPLANATION', 'EXPLAIN', 'ONLIST_REASON'], 15) || '').trim()
  })).filter(item => item.code || item.name);
}

function normalizeHotMoneyRows(rows = []) {
  return (rows || []).map(row => ({
    seatName: String(pickDatacenterValue(row, ['OPERATEDEPT_NAME', 'DEPT_NAME'], 0) || '').trim(),
    tradeDate: String(pickDatacenterValue(row, ['ONLIST_DATE', 'TRADE_DATE'], 1) || '').slice(0, 10),
    buyCount: Number(pickDatacenterValue(row, ['BUYER_APPEAR_NUM', 'BUY_STOCK_COUNT'], 2) || 0),
    sellCount: Number(pickDatacenterValue(row, ['SELLER_APPEAR_NUM', 'SELL_STOCK_COUNT'], 3) || 0),
    buyAmount: numberOrNull(pickDatacenterValue(row, ['BUY_TOTAL_AMT', 'BUY_AMOUNT'], 4), 2),
    sellAmount: numberOrNull(pickDatacenterValue(row, ['SELL_TOTAL_AMT', 'SELL_AMOUNT'], 5), 2),
    netAmount: numberOrNull(pickDatacenterValue(row, ['TOTAL_NETAMT', 'NET_AMOUNT'], 6), 2),
    seatCode: String(pickDatacenterValue(row, ['OPERATEDEPT_CODE', 'DEPT_CODE'], 8) || '').trim(),
    focusStock: String(pickDatacenterValue(row, ['BUY_STOCK', 'SECUCODE'], 9) || '').trim()
  })).filter(item => item.seatName);
}

async function buildMacroDashboard() {
  const assetResults = await Promise.allSettled(
    MARKET_HUB_MACRO_ASSETS.map(item => withTaskTimeout(
      () => fetchUnifiedInstrument(item, { interval: '1h', range: '1mo' }),
      12000,
      `macro_${item.id}`
    ))
  );
  const assets = assetResults.map((result, index) => {
    const def = MARKET_HUB_MACRO_ASSETS[index];
    if (result.status !== 'fulfilled') {
      return { id: def.id, label: def.label, category: def.category, error: result.reason?.message || 'fetch failed' };
    }
    return {
      ...result.value,
      category: def.category
    };
  });
  const assetMap = new Map(assets.map(item => [item.id, item]));
  const fredResults = await Promise.allSettled([
    fetchFredSeries(MARKET_HUB_FRED_SERIES.cpi.id, { cosd: '2018-01-01' }),
    fetchFredSeries(MARKET_HUB_FRED_SERIES.core_cpi.id, { cosd: '2018-01-01' }),
    fetchFredSeries(MARKET_HUB_FRED_SERIES.breakeven_10y.id, { cosd: '2018-01-01' })
  ]);
  const cpiRows = fredResults[0].status === 'fulfilled' ? fredResults[0].value : [];
  const coreRows = fredResults[1].status === 'fulfilled' ? fredResults[1].value : [];
  const breakevenRows = fredResults[2].status === 'fulfilled' ? fredResults[2].value : [];
  const cpiLatest = latestFredValue(cpiRows, 2);
  const coreLatest = latestFredValue(coreRows, 2);
  const breakevenLatest = latestFredValue(breakevenRows, 2);
  const inflation = [
    { id: 'cpi', label: '美国 CPI 同比', value: computeFredYoY(cpiRows), unit: '%', date: cpiLatest?.date || null },
    { id: 'core_cpi', label: '美国核心 CPI 同比', value: computeFredYoY(coreRows), unit: '%', date: coreLatest?.date || null },
    { id: 'breakeven_10y', label: '10Y 通胀预期', value: breakevenLatest?.value ?? null, unit: '%', date: breakevenLatest?.date || null }
  ];
  const dxy = assetMap.get('dxy');
  const vix = assetMap.get('vix');
  const gold = assetMap.get('gold');
  const oil = assetMap.get('wti') || assetMap.get('brent');
  const cues = [];
  if (Number.isFinite(Number(dxy?.change_pct)) && Number(dxy.change_pct) > 0.3) cues.push('美元走强压制风险偏好');
  if (Number.isFinite(Number(vix?.price)) && Number(vix.price) >= 20) cues.push('VIX 抬升，情绪偏防守');
  if (Number.isFinite(Number(gold?.change_pct)) && Number(gold.change_pct) > 0.4) cues.push('黄金偏强，避险需求在抬头');
  if (Number.isFinite(Number(oil?.change_pct)) && Math.abs(Number(oil.change_pct)) >= 1) cues.push('油价波动放大，通胀交易需要跟踪');
  if (!cues.length) cues.push('宏观资产暂未出现同向极端共振');
  return {
    ok: assets.some(item => Number.isFinite(Number(item?.price))) || inflation.some(item => Number.isFinite(Number(item?.value))),
    updatedAt: new Date().toISOString(),
    assets,
    inflation,
    summary: cues.slice(0, 3).join('；'),
    drivers: [
      `美元指数 ${numberOrNull(dxy?.change_pct, 2) == null ? '-' : `${numberOrNull(dxy?.change_pct, 2)}%`}`,
      `VIX ${numberOrNull(vix?.price, 2) == null ? '-' : numberOrNull(vix?.price, 2)}`,
      `美国 CPI 同比 ${inflation[0]?.value == null ? '-' : `${inflation[0].value}%`}`
    ]
  };
}

async function fetchSectorFundFlowRankToday() {
  const url = buildUrlWithQuery('https://push2.eastmoney.com/api/qt/clist/get', {
    pn: 1,
    pz: 100,
    po: 1,
    np: 1,
    ut: 'b2884a393a59ad64002292a3e90d46a5',
    fltt: 2,
    invt: 2,
    fid0: 'f62',
    fs: 'm:90 t:2',
    stat: 1,
    fields: 'f12,f14,f2,f3,f62,f184,f66,f69,f72,f75,f78,f81,f84,f87,f204,f205,f124',
    rt: Date.now()
  });
  const payload = await fetchJson(url, 12000);
  const rows = Array.isArray(payload?.data?.diff) ? payload.data.diff : [];
  return rows.map(row => ({
    code: String(row?.f12 || '').trim(),
    name: String(row?.f14 || '').trim(),
    changePct: numberOrNull(row?.f3, 2),
    mainNetInflow: numberOrNull(row?.f62, 2),
    mainNetPct: numberOrNull(row?.f184, 2),
    superNetInflow: numberOrNull(row?.f66, 2),
    bigNetInflow: numberOrNull(row?.f72, 2),
    middleNetInflow: numberOrNull(row?.f78, 2),
    smallNetInflow: numberOrNull(row?.f84, 2),
    leader: String(row?.f204 || '').trim(),
    leaderCode: String(row?.f205 || '').trim()
  })).filter(item => item.name);
}

async function fetchMainFundFlowLeaderboard() {
  const url = buildUrlWithQuery('https://push2.eastmoney.com/api/qt/clist/get', {
    fid: 'f184',
    po: 1,
    pz: 100,
    pn: 1,
    np: 1,
    fltt: 2,
    invt: 2,
    fields: 'f2,f3,f12,f13,f14,f62,f184,f225,f165,f263,f109,f175,f264,f160,f100,f124,f265,f1',
    ut: 'b2884a393a59ad64002292a3e90d46a5',
    fs: 'm:0+t:6+f:!2,m:0+t:13+f:!2,m:0+t:80+f:!2,m:1+t:2+f:!2,m:1+t:23+f:!2'
  });
  const payload = await fetchJson(url, 12000);
  const rows = Array.isArray(payload?.data?.diff) ? payload.data.diff : [];
  return rows.map((row, index) => ({
    rank: Number(index + 1),
    code: String(row?.f12 || '').trim(),
    name: String(row?.f14 || '').trim(),
    price: numberOrNull(row?.f2, 2),
    todayChangePct: numberOrNull(row?.f3, 2),
    mainNetPct: numberOrNull(row?.f184, 2),
    board: String(row?.f100 || '').trim(),
    todayRank: Number(row?.f225 || index + 1)
  })).filter(item => item.code);
}

async function buildInstitutionFlowSummary() {
  const candidates = recentShanghaiDateCandidates(8);
  for (const candidate of candidates) {
    const rows = await fetchEastmoneyDatacenterRows({
      reportName: 'RPT_ORGANIZATION_TRADE_DETAILS',
      sortColumns: 'NET_BUY_AMT,TRADE_DATE,SECURITY_CODE',
      sortTypes: '-1,-1,1',
      pageSize: 500,
      filter: `(TRADE_DATE>='${candidate.ymd}')(TRADE_DATE<='${candidate.ymd}')`,
      timeoutMs: 12000,
      maxPages: 8
    });
    const normalized = normalizeInstitutionRows(rows);
    if (!normalized.length) continue;
    const buyTotal = sumBy(normalized, item => item.buyAmount);
    const sellTotal = sumBy(normalized, item => item.sellAmount);
    const netTotal = sumBy(normalized, item => item.netAmount);
    return {
      ok: true,
      tradeDate: candidate.ymd,
      buyTotal: numberOrNull(buyTotal, 2),
      sellTotal: numberOrNull(sellTotal, 2),
      netTotal: numberOrNull(netTotal, 2),
      buySeatCount: sumBy(normalized, item => item.buySeatCount),
      sellSeatCount: sumBy(normalized, item => item.sellSeatCount),
      topStocks: normalized
        .sort((a, b) => Math.abs(Number(b.netAmount || 0)) - Math.abs(Number(a.netAmount || 0)))
        .slice(0, 6)
    };
  }
  return { ok: false, tradeDate: null, buyTotal: null, sellTotal: null, netTotal: null, topStocks: [] };
}

async function buildHotMoneyFlowSummary() {
  const candidates = recentShanghaiDateCandidates(8);
  for (const candidate of candidates) {
    const rows = await fetchEastmoneyDatacenterRows({
      reportName: 'RPT_OPERATEDEPT_ACTIVE',
      sortColumns: 'TOTAL_NETAMT,ONLIST_DATE,OPERATEDEPT_CODE',
      sortTypes: '-1,-1,1',
      pageSize: 5000,
      filter: `(ONLIST_DATE>='${candidate.ymd}')(ONLIST_DATE<='${candidate.ymd}')`,
      timeoutMs: 12000,
      maxPages: 6
    });
    const normalized = normalizeHotMoneyRows(rows);
    if (!normalized.length) continue;
    const grouped = new Map();
    for (const row of normalized) {
      const label = normalizeHotMoneySeatLabel(row.seatName) || row.seatName;
      if (!grouped.has(label)) {
        grouped.set(label, {
          label,
          buyAmount: 0,
          sellAmount: 0,
          netAmount: 0,
          seats: new Set(),
          focusStocks: new Set()
        });
      }
      const bucket = grouped.get(label);
      bucket.buyAmount += Number(row.buyAmount || 0);
      bucket.sellAmount += Number(row.sellAmount || 0);
      bucket.netAmount += Number(row.netAmount || 0);
      if (row.seatName) bucket.seats.add(row.seatName);
      if (row.focusStock) bucket.focusStocks.add(row.focusStock);
    }
    const groups = Array.from(grouped.values())
      .map(item => ({
        label: item.label,
        buyAmount: numberOrNull(item.buyAmount, 2),
        sellAmount: numberOrNull(item.sellAmount, 2),
        netAmount: numberOrNull(item.netAmount, 2),
        seats: Array.from(item.seats).slice(0, 3),
        focusStocks: Array.from(item.focusStocks).slice(0, 3)
      }))
      .sort((a, b) => Math.abs(Number(b.netAmount || 0)) - Math.abs(Number(a.netAmount || 0)));
    return {
      ok: true,
      tradeDate: candidate.ymd,
      buyTotal: numberOrNull(sumBy(normalized, item => item.buyAmount), 2),
      sellTotal: numberOrNull(sumBy(normalized, item => item.sellAmount), 2),
      netTotal: numberOrNull(sumBy(normalized, item => item.netAmount), 2),
      groups: groups.slice(0, 8),
      focusSeats: normalized
        .sort((a, b) => Math.abs(Number(b.netAmount || 0)) - Math.abs(Number(a.netAmount || 0)))
        .slice(0, 6)
    };
  }
  return { ok: false, tradeDate: null, buyTotal: null, sellTotal: null, netTotal: null, groups: [], focusSeats: [] };
}

function normalizeCffexRowsFromCsv(lines = [], contractVar = '') {
  const parsed = parseCsvTable(lines);
  if (!parsed.length) return [];
  let headerIndex = parsed.findIndex(row => row.includes('交易日') && row.includes('合约'));
  if (headerIndex < 0) headerIndex = 0;
  const rows = parsed.slice(headerIndex + 1)
    .filter(cols => cols.length >= 12 && /^\d+$/.test(String(cols[2] || '').trim()));
  const parseNumeric = (value) => {
    const text = String(value == null ? '' : value).replace(/,/g, '').trim();
    const n = Number(text);
    return Number.isFinite(n) ? n : 0;
  };
  return rows.map(cols => ({
    tradeDate: String(cols[0] || '').trim(),
    contract: String(cols[1] || '').trim(),
    rank: parseNumeric(cols[2]),
    volPartyName: String(cols[3] || '').trim(),
    vol: parseNumeric(cols[4]),
    volChange: parseNumeric(cols[5]),
    longPartyName: String(cols[6] || '').trim(),
    longOpenInterest: parseNumeric(cols[7]),
    longOpenInterestChange: parseNumeric(cols[8]),
    shortPartyName: String(cols[9] || '').trim(),
    shortOpenInterest: parseNumeric(cols[10]),
    shortOpenInterestChange: parseNumeric(cols[11]),
    var: contractVar
  })).filter(item => item.contract);
}

async function fetchCffexVarRows(varCode = 'IF', dateCompact = '') {
  const compact = String(dateCompact || '').replace(/-/g, '');
  if (!/^\d{8}$/.test(compact)) return [];
  const url = `http://www.cffex.com.cn/sj/ccpm/${compact.slice(0, 6)}/${compact.slice(6)}/${String(varCode || '').toUpperCase()}_1.csv`;
  const text = await fetchText(url, { encoding: 'gbk', timeoutMs: 12000 });
  return normalizeCffexRowsFromCsv(text, String(varCode || '').toUpperCase());
}

function summarizeCffexContracts(rows = []) {
  const byContract = new Map();
  for (const row of rows || []) {
    if (!byContract.has(row.contract)) byContract.set(row.contract, []);
    byContract.get(row.contract).push(row);
  }
  const contracts = Array.from(byContract.entries()).map(([contract, items]) => {
    const longChange = sumBy(items, item => item.longOpenInterestChange);
    const shortChange = sumBy(items, item => item.shortOpenInterestChange);
    const longOi = sumBy(items, item => item.longOpenInterest);
    const shortOi = sumBy(items, item => item.shortOpenInterest);
    const topLong = [...items].sort((a, b) => Number(b.longOpenInterestChange || 0) - Number(a.longOpenInterestChange || 0))[0] || null;
    const topShort = [...items].sort((a, b) => Number(a.shortOpenInterestChange || 0) - Number(b.shortOpenInterestChange || 0))[0] || null;
    return {
      contract,
      var: items[0]?.var || contract.replace(/\d+/g, ''),
      longChange: numberOrNull(longChange, 0),
      shortChange: numberOrNull(shortChange, 0),
      netBias: numberOrNull(longChange - shortChange, 0),
      longOi: numberOrNull(longOi, 0),
      shortOi: numberOrNull(shortOi, 0),
      topLongMember: topLong ? `${topLong.longPartyName} ${numberOrNull(topLong.longOpenInterestChange, 0)}` : '',
      topShortMember: topShort ? `${topShort.shortPartyName} ${numberOrNull(topShort.shortOpenInterestChange, 0)}` : ''
    };
  });
  contracts.sort((a, b) => Number((b.longOi || 0) + (b.shortOi || 0)) - Number((a.longOi || 0) + (a.shortOi || 0)));
  return contracts[0] || null;
}

async function buildCffexFlowSummary() {
  const candidates = recentShanghaiDateCandidates(8);
  for (const candidate of candidates) {
    const results = await Promise.allSettled(MARKET_HUB_CFFEX_VARS.map(varCode => fetchCffexVarRows(varCode, candidate.compact)));
    const contracts = results.map((result, index) => {
      if (result.status !== 'fulfilled') return null;
      return summarizeCffexContracts(result.value);
    }).filter(Boolean);
    if (!contracts.length) continue;
    return {
      ok: true,
      tradeDate: candidate.ymd,
      contracts,
      netBias: numberOrNull(sumBy(contracts, item => item.netBias), 0),
      longChange: numberOrNull(sumBy(contracts, item => item.longChange), 0),
      shortChange: numberOrNull(sumBy(contracts, item => item.shortChange), 0)
    };
  }
  return { ok: false, tradeDate: null, contracts: [], netBias: null, longChange: null, shortChange: null };
}

async function buildCnCapitalFlowDashboard() {
  const [institutionResult, hotMoneyResult, sectorResult, mainFundResult, futuresResult] = await Promise.allSettled([
    buildInstitutionFlowSummary(),
    buildHotMoneyFlowSummary(),
    fetchSectorFundFlowRankToday(),
    fetchMainFundFlowLeaderboard(),
    buildCffexFlowSummary()
  ]);
  const institution = institutionResult.status === 'fulfilled'
    ? institutionResult.value
    : { ok: false, error: institutionResult.reason?.message || '机构数据不可用', topStocks: [] };
  const hotMoney = hotMoneyResult.status === 'fulfilled'
    ? hotMoneyResult.value
    : { ok: false, error: hotMoneyResult.reason?.message || '游资数据不可用', groups: [], focusSeats: [] };
  const sectors = sectorResult.status === 'fulfilled'
    ? sectorResult.value
    : [];
  const mainLeaders = mainFundResult.status === 'fulfilled'
    ? mainFundResult.value
    : [];
  const futures = futuresResult.status === 'fulfilled'
    ? futuresResult.value
    : { ok: false, error: futuresResult.reason?.message || '股指期货数据不可用', contracts: [] };
  const sectorLeaders = [...sectors]
    .filter(item => Number.isFinite(Number(item.mainNetInflow)))
    .sort((a, b) => Number(b.mainNetInflow || 0) - Number(a.mainNetInflow || 0))
    .slice(0, 10);
  const sectorNetSum = sumBy(sectorLeaders, item => item.mainNetInflow);
  const cues = [];
  if (institution.netTotal != null && Number.isFinite(Number(institution.netTotal)) && Number(institution.netTotal) !== 0) {
    cues.push(`机构净额 ${numberOrNull(institution.netTotal / 1e8, 2)} 亿`);
  }
  if (hotMoney.netTotal != null && Number.isFinite(Number(hotMoney.netTotal)) && Number(hotMoney.netTotal) !== 0) {
    cues.push(`游资净额 ${numberOrNull(hotMoney.netTotal / 1e8, 2)} 亿`);
  }
  if (futures.netBias != null && Number.isFinite(Number(futures.netBias)) && Number(futures.netBias) !== 0) {
    cues.push(`股指期货净偏 ${numberOrNull(futures.netBias, 0)}`);
  }
  if (!cues.length) cues.push('机构 / 游资 / 股指期货暂未形成单边共振');
  return {
    ok: Boolean(institution.ok || hotMoney.ok || sectorLeaders.length || futures.ok),
    updatedAt: new Date().toISOString(),
    tradeDate: institution.tradeDate || hotMoney.tradeDate || futures.tradeDate || null,
    institution,
    hotMoney,
    sectorFlow: {
      leaders: sectorLeaders,
      mainLeaderStocks: mainLeaders.slice(0, 8),
      topSectorNetSum: numberOrNull(sectorNetSum, 2)
    },
    futures,
    summary: cues.join('；'),
    drivers: [
      `机构 ${institution.netTotal == null ? '-' : `${numberOrNull(institution.netTotal / 1e8, 2)}亿`}`,
      `游资 ${hotMoney.netTotal == null ? '-' : `${numberOrNull(hotMoney.netTotal / 1e8, 2)}亿`}`,
      `期指 ${futures.netBias == null ? '-' : numberOrNull(futures.netBias, 0)}`
    ]
  };
}

function readMarketHubModuleCache(entry = null, ttlMs = 0) {
  if (!entry?.payload) return null;
  const ageMs = getIsoAgeMsOrNull(entry.payload?.updatedAt);
  if (ageMs != null && ageMs <= Math.max(1000, Number(ttlMs || 0))) {
    return entry.payload;
  }
  return null;
}

async function getMacroDashboardCached({ force = false, timeoutMs = 18000, allowStale = true } = {}) {
  if (!force) {
    const fresh = readMarketHubModuleCache(marketHubMacroCache, MARKET_HUB_MACRO_CACHE_TTL_MS);
    if (fresh) return fresh;
  }
  try {
    const payload = await withTaskTimeout(
      () => buildMacroDashboard(),
      timeoutMs,
      'macro_dashboard'
    );
    marketHubMacroCache = { payload };
    return payload;
  } catch (error) {
    if (allowStale && marketHubMacroCache?.payload) return marketHubMacroCache.payload;
    return {
      ok: false,
      updatedAt: new Date().toISOString(),
      assets: [],
      inflation: [],
      summary: '宏观资产模块暂不可用',
      drivers: [],
      error: error.message
    };
  }
}

async function getCnCapitalFlowDashboardCached({ force = false, timeoutMs = 20000, allowStale = true } = {}) {
  if (!force) {
    const fresh = readMarketHubModuleCache(marketHubCapitalFlowCache, MARKET_HUB_CAPITAL_FLOW_CACHE_TTL_MS);
    if (fresh) return fresh;
  }
  try {
    const payload = await withTaskTimeout(
      () => buildCnCapitalFlowDashboard(),
      timeoutMs,
      'capital_flow_dashboard'
    );
    marketHubCapitalFlowCache = { payload };
    return payload;
  } catch (error) {
    if (allowStale && marketHubCapitalFlowCache?.payload) return marketHubCapitalFlowCache.payload;
    return {
      ok: false,
      updatedAt: new Date().toISOString(),
      tradeDate: null,
      institution: { ok: false, topStocks: [] },
      hotMoney: { ok: false, groups: [], focusSeats: [] },
      sectorFlow: { leaders: [], mainLeaderStocks: [] },
      futures: { ok: false, contracts: [] },
      summary: 'A 股资金 / 股指期货模块暂不可用',
      drivers: [],
      error: error.message
    };
  }
}

async function fetchTencentQuote(code, { timeoutMs = 9000, retries = 2 } = {}) {
  const symbol = (code.startsWith('6') || code.startsWith('9')) ? `sh${code}` : `sz${code}`;
  const url = `https://qt.gtimg.cn/q=${symbol}`;
  let lastErr = null;

  for (let i = 0; i <= retries; i++) {
    try {
      const txt = await fetchText(url, { encoding: 'auto', timeoutMs });
      const parts = txt.split('~');
      if (!parts || parts.length < 40) throw new Error('bad quote format');
      const name = String(parts[1] || '').trim();
      if (isLikelyMojibakeName(name)) throw new Error('bad quote name');
      return {
        code: parts[2] || code,
        name,
        price: Number(parts[3] || 0),
        prevClose: Number(parts[4] || 0),
        open: Number(parts[5] || 0),
        volume: Number(parts[6] || 0),
        amount: Number(parts[37] || 0),
        high: Number(parts[33] || 0),
        low: Number(parts[34] || 0)
      };
    } catch (e) {
      lastErr = e;
      if (i < retries) await new Promise(r => setTimeout(r, 120 * (i + 1)));
    }
  }

  throw lastErr || new Error('tencent quote failed');
}

async function fetchTencentKline(code, { timeoutMs = 9000 } = {}) {
  const symbol = (code.startsWith('6') || code.startsWith('9')) ? `sh${code}` : `sz${code}`;
  const url = `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${symbol},day,,,120,qfq`;
  const json = await fetchJson(url, timeoutMs);
  const rows = json?.data?.[symbol]?.qfqday || json?.data?.[symbol]?.day || [];
  if (!rows.length) return null;
  const klines = rows.map(r => {
    const [date, open, close, high, low, volume] = r;
    return [date, open, close, high, low, volume, '0'].join(',');
  });
  return { klines };
}

function buildCnSurveyCode(code = '') {
  const normalized = String(code || '').trim();
  if (!/^\d{6}$/.test(normalized)) return '';
  return `${normalized.startsWith('6') || normalized.startsWith('9') ? 'SH' : 'SZ'}${normalized}`;
}

function readCnCompanySurveyCache(code = '') {
  const cached = cnCompanySurveyCache.get(String(code || '').trim());
  if (!cached) return null;
  if (Number(cached.expiresAt || 0) < Date.now()) return { stale: true, payload: cached.payload };
  return { stale: false, payload: cached.payload };
}

async function fetchCnCompanySurvey(code, { timeoutMs = 6500, force = false } = {}) {
  const normalized = String(code || '').trim();
  if (!/^\d{6}$/.test(normalized)) return null;

  if (!force) {
    const cached = readCnCompanySurveyCache(normalized);
    if (cached?.payload && !cached.stale) return cached.payload;
  }

  const surveyCode = buildCnSurveyCode(normalized);
  const urls = [
    `https://emweb.securities.eastmoney.com/PC_HSF10/CompanySurvey/CompanySurveyAjax?code=${surveyCode}`,
    `https://emweb.eastmoney.com/PC_HSF10/CompanySurvey/CompanySurveyAjax?code=${surveyCode}`
  ];
  let lastError = null;
  for (const url of urls) {
    try {
      const json = await fetchJson(url, timeoutMs);
      const raw = Array.isArray(json?.jbzl) ? json.jbzl[0] : json?.jbzl;
      if (!raw || typeof raw !== 'object') {
        lastError = new Error('company survey missing');
        continue;
      }
      const survey = {
        code: normalized,
        name: String(raw.agjc || raw.gsmc || '').trim() || null,
        industry: String(raw.sshy || '').trim() || null,
        industryChain: String(raw.sszjhhy || '').trim() || null,
        region: String(raw.qy || '').trim() || null,
        fetchedAt: new Date().toISOString(),
        source: 'eastmoney-company-survey'
      };
      cnCompanySurveyCache.set(normalized, {
        expiresAt: Date.now() + CN_COMPANY_SURVEY_CACHE_TTL_MS,
        payload: survey
      });
      return survey;
    } catch (error) {
      lastError = error;
    }
  }

  const stale = readCnCompanySurveyCache(normalized);
  if (stale?.payload) return stale.payload;
  throw lastError || new Error(`company survey missing for ${normalized}`);
}

async function buildCnCandidateFallback(limit = 12) {
  const workspace = getLegacyModeWorkspace('cn');
  const codes = (workspace.watchlist || []).slice(0, Math.max(3, limit));
  const rows = await Promise.all(codes.map(async (code) => {
    try {
      const quote = await getLegacyQuoteSnapshot('cn', code);
      const levels = buildLegacyTradeLevels(quote.price, quote.changePct);
      const score = clamp(Math.round(52 + Number(quote.changePct || 0) * 5), 1, 99);
      const tag = quote.changePct >= 1.8 ? '可买' : (quote.changePct <= -1.8 ? '回避' : '观察');
      return {
        code: quote.code,
        name: quote.name,
        price: Number(quote.price || 0),
        chgPct: Number(quote.changePct || 0),
        turnover: Number(quote.turnover || 0) || null,
        open: null,
        high: null,
        low: null,
        amount: null,
        score,
        tag,
        levels
      };
    } catch {
      return null;
    }
  }));
  return rows.filter(Boolean).slice(0, limit);
}

async function fetchMarketCandidates(limit = 12) {
  try {
    const url = 'https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=120&po=1&np=1&ut=bd1d9ddb04089700cf9c27f6f7426281&fltt=2&invt=2&fid=f3&fs=m:0+t:6,m:0+t:13,m:1+t:2,m:1+t:23&fields=f12,f14,f2,f3,f4,f5,f6,f8,f15,f16,f17';
    const j = await fetchJson(url);
    const rows = j?.data?.diff || [];
    const scored = rows.map(x => {
      const code = String(x.f12 || '');
      const name = String(x.f14 || '');
      const price = Number(x.f2);
      const chgPct = Number(x.f3);
      const turnover = Number(x.f8);
      const high = Number(x.f15);
      const low = Number(x.f16);
      const open = Number(x.f17);
      const amount = Number(x.f6);
      if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(chgPct)) return null;
      const turnoverValue = Number.isFinite(turnover) ? turnover : 0;
      const amountValue = Number.isFinite(amount) ? amount : 0;
      const highValue = Number.isFinite(high) ? high : price;
      const lowValue = Number.isFinite(low) ? low : price;
      const openValue = Number.isFinite(open) ? open : null;
      const score = Math.round(chgPct * 3 + turnoverValue * 0.8 + (amountValue > 8e8 ? 8 : 0));
      const attack = Number((highValue * 1.002).toFixed(2));
      const defend = Number((Math.max(lowValue, price * 0.985)).toFixed(2));
      const invalid = Number((defend * 0.995).toFixed(2));

      // 可交易性标签（避免无脑追涨）
      let tag = '观察';
      if (chgPct >= 9.7) tag = '回避'; // 近涨停，追高风险大
      else if (chgPct >= 3 && chgPct <= 8.5 && turnover >= 3 && turnover <= 25) tag = '可买';

      return { code, name, price, chgPct, turnover: turnoverValue, open: openValue, high: highValue, low: lowValue, amount: amountValue, score, tag, levels: { attack, defend, invalid } };
    }).filter(x => x && x.code.length === 6)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
    return scored;
  } catch {
    return buildCnCandidateFallback(limit);
  }
}

function inferWorkspaceMode(mode, symbol = '') {
  const resolvedMode = normalizeMarketMode(mode);
  if (resolvedMode !== 'fusion') return resolvedMode;
  const inferred = inferLegacyModeFromSymbol(symbol);
  return inferred === 'fusion' ? 'hk' : inferred;
}

function buildLegacyTradeLevels(price = 0, changePct = 0) {
  const base = Number(price || 0);
  if (!(base > 0)) {
    return { attack: null, defend: null, invalid: null };
  }
  const attackFactor = Number(changePct || 0) >= 0 ? 1.008 : 1.015;
  const defendFactor = Number(changePct || 0) >= 2 ? 0.984 : 0.976;
  const attack = Number((base * attackFactor).toFixed(2));
  const defend = Number((base * defendFactor).toFixed(2));
  const invalid = Number((defend * 0.992).toFixed(2));
  return { attack, defend, invalid };
}

async function getLegacyQuoteSnapshot(mode, symbol) {
  const resolvedMode = normalizeMarketMode(mode);
  const quoteMode = inferWorkspaceMode(resolvedMode, symbol);
  const normalized = normalizeLegacyCode(quoteMode, symbol);
  if (!normalized) throw new Error('symbol required');
  const cached = getHotQuote(quoteMode, normalized);
  if (cached) {
    return {
      mode: quoteMode,
      code: normalized,
      name: cached.name || normalized,
      price: Number(cached.price || 0),
      changePct: Number(cached.changePct || 0),
      turnover: Number(cached.meta?.turnover || 0) || null,
      amplitude: Number(cached.meta?.amplitude || 0) || Math.abs(Number(cached.changePct || 0)) * 1.8,
      trend: describeLegacyTrend(cached.changePct),
      source: cached.source || 'hot-cache',
      stale: !!cached.stale
    };
  }
  if (quoteMode === 'cn') {
    const data = await getStockData(normalized);
    updateHotQuote('cn', normalized, {
      name: data.quote?.name || normalized,
      price: data.quote?.price || 0,
      changePct: data.quote?.changePct || 0,
      source: data.stale ? 'cn-cache' : 'cn-quote',
      provider: 'cn-quote',
      stale: !!data.stale,
      updatedAt: new Date().toISOString(),
      meta: { amplitude: data.quote?.amplitude || null, turnover: data.quote?.turnover || null }
    });
    return {
      mode: quoteMode,
      code: normalized,
      name: data.quote?.name || normalized,
      price: Number(data.quote?.price || 0),
      changePct: Number(data.quote?.changePct || 0),
      turnover: Number(data.quote?.turnover || 0),
      amplitude: Number(data.quote?.amplitude || 0),
      trend: data.evaluation?.trend || describeLegacyTrend(data.quote?.changePct),
      source: 'cn-quote',
      stale: !!data.stale
    };
  }
  const quote = await fetchMarketHubSymbolQuote(quoteMode, normalized);
  return {
    mode: quoteMode,
    code: normalized,
    name: quote.display_name || normalized,
    price: Number(quote.price || 0),
    changePct: Number(quote.change_pct || 0),
    turnover: null,
    amplitude: Math.abs(Number(quote.change_pct || 0)) * 1.8,
    trend: describeLegacyTrend(quote.change_pct),
    source: quote.source || 'yahoo',
    stale: false
  };
}

async function buildLegacyModeCandidates(mode = 'cn', limit = 12) {
  const resolvedMode = normalizeMarketMode(mode);
  const limitClamped = Math.max(3, Math.min(30, Number(limit || 12)));

  function buildRowsFromPayload(payload = null, rowLimit = limitClamped) {
    if (!payload || typeof payload !== 'object') return [];
    const rows = [];
    const seen = new Set();
    const pushRow = (input, { sourceBoost = 0, source = 'overview' } = {}) => {
      const code = normalizeLegacyCode(resolvedMode, input.code || input.symbol || input.realtime_symbol || input.id || input.label || input.name);
      if (!code || seen.has(code)) return;
      const priceRaw = Number(input.price);
      const chgRaw = Number(input.change_pct ?? input.chgPct);
      const price = Number.isFinite(priceRaw) && priceRaw > 0 ? priceRaw : null;
      const chgPct = Number.isFinite(chgRaw) ? chgRaw : null;
      const name = String(input.label || input.name || code);
      const score = clamp(Math.round(56 + (chgPct ?? 0) * 6 + sourceBoost + (price ? 4 : 0)), 1, 99);
      let tag = '观察';
      if ((chgPct ?? 0) >= 1.8) tag = '可买';
      if ((chgPct ?? 0) <= -1.5) tag = '回避';
      rows.push({
        code,
        name,
        price,
        chgPct: Number.isFinite(chgPct) ? Number(chgPct.toFixed(2)) : null,
        turnover: null,
        open: null,
        high: null,
        low: null,
        amount: null,
        score,
        tag,
        market: resolvedMode,
        mode: resolvedMode,
        source,
        levels: buildLegacyTradeLevels(price || 0, chgPct || 0)
      });
      seen.add(code);
    };

    for (const item of payload?.snapshot?.leaders || []) {
      pushRow({
        code: item.code || item.symbol,
        name: item.name || item.code || item.symbol,
        price: item.price,
        change_pct: item.change_pct
      }, { sourceBoost: 12, source: 'leaders' });
    }
    for (const item of payload?.snapshot?.cards || []) {
      pushRow({
        code: item.id || item.symbol || item.code || item.name,
        name: item.name || item.label || item.id,
        price: item.price,
        change_pct: item.change_pct
      }, { sourceBoost: 8, source: 'cards' });
    }
    for (const [sectorIndex, sector] of (payload?.sectors || []).entries()) {
      for (const [memberIndex, member] of (sector.members || []).entries()) {
        pushRow({
          code: member.symbol || member.realtime_symbol || member.label,
          name: member.label || member.symbol,
          price: member.price,
          change_pct: member.change_pct
        }, { sourceBoost: Math.max(0, 7 - sectorIndex * 2 - memberIndex), source: sector.name || 'sector' });
      }
    }

    return rows
      .filter(item => item.code && Number.isFinite(Number(item.chgPct)))
      .sort((a, b) => Number(b.score || 0) - Number(a.score || 0))
      .slice(0, rowLimit);
  }

  const environmentPayload = await resolveMarketEnvironmentPayload(resolvedMode).catch(() => null);
  const marketContext = buildStrategyLabMarketContext(environmentPayload, resolvedMode);
  const withEnvironment = (rows = []) => applyEnvironmentToCandidateRows(resolvedMode, rows, marketContext);

  if (resolvedMode === 'cn') {
    const cachedRows = buildRowsFromPayload(getMarketHubModeCache('cn') || store.marketHub?.modes?.cn || null, limitClamped);
    if (cachedRows.length >= Math.min(limitClamped, 6)) return withEnvironment(cachedRows);
    return withEnvironment((await fetchMarketCandidates(limitClamped)).map(item => ({
      ...item,
      market: 'cn',
      mode: 'cn'
    })));
  }
  if (resolvedMode === 'fusion') {
    const perModeLimit = Math.max(4, Math.ceil(limitClamped / 2));
    const cachedFusionRows = ['cn', 'hk', 'jp', 'kr']
      .flatMap(key => buildRowsFromPayload(getMarketHubModeCache(key) || store.marketHub?.modes?.[key] || null, perModeLimit))
      .filter((item, index, arr) => arr.findIndex(entry => entry.code === item.code) === index)
      .sort((a, b) => Number(b.score || 0) - Number(a.score || 0))
      .slice(0, limitClamped);
    if (cachedFusionRows.length >= Math.min(limitClamped, 8)) return withEnvironment(cachedFusionRows);
    const bundles = await Promise.all(['cn', 'hk', 'jp', 'kr'].map(key => buildLegacyModeCandidates(key, perModeLimit).catch(() => [])));
    return withEnvironment(bundles
      .flat()
      .filter((item, index, arr) => arr.findIndex(entry => entry.code === item.code) === index)
      .sort((a, b) => Number(b.score || 0) - Number(a.score || 0))
      .slice(0, limitClamped));
  }
  const cachedRows = buildRowsFromPayload(getMarketHubModeCache(resolvedMode) || store.marketHub?.modes?.[resolvedMode] || null, limitClamped);
  if (cachedRows.length >= Math.min(limitClamped, 5)) return withEnvironment(cachedRows);
  const payload = await refreshMarketHubOverview(resolvedMode, { force: false, source: 'legacy-candidates' });
  return withEnvironment(buildRowsFromPayload(payload, limitClamped));
}

function getModeDisplayLabel(mode = 'cn') {
  const resolvedMode = normalizeMarketMode(mode);
  return MARKET_HUB_MODE_DEFS[resolvedMode]?.label || buildLegacyModeMeta(resolvedMode).label || resolvedMode;
}

function buildDailyMarketFocus(items = []) {
  const marketMap = new Map();
  for (const item of items) {
    const market = normalizeMarketMode(item.market || inferLegacyModeFromSymbol(item.code) || 'cn');
    if (!marketMap.has(market)) {
      marketMap.set(market, {
        market,
        label: getModeDisplayLabel(market),
        count: 0,
        totalChange: 0,
        leaderCode: null,
        leaderName: null,
        leaderChangePct: null
      });
    }
    const bucket = marketMap.get(market);
    const changePct = Number(item.changePct ?? item.chgPct ?? 0);
    bucket.count += 1;
    bucket.totalChange += Number.isFinite(changePct) ? changePct : 0;
    if (bucket.leaderChangePct == null || changePct > bucket.leaderChangePct) {
      bucket.leaderCode = item.code || null;
      bucket.leaderName = item.name || item.code || null;
      bucket.leaderChangePct = Number.isFinite(changePct) ? Number(changePct.toFixed(2)) : null;
    }
  }
  return Array.from(marketMap.values())
    .map(item => ({
      market: item.market,
      label: item.label,
      count: item.count,
      avgChangePct: item.count ? Number((item.totalChange / item.count).toFixed(2)) : 0,
      leaderCode: item.leaderCode,
      leaderName: item.leaderName,
      leaderChangePct: item.leaderChangePct
    }))
    .sort((a, b) => {
      if (Number(b.count || 0) !== Number(a.count || 0)) return Number(b.count || 0) - Number(a.count || 0);
      return Number(b.avgChangePct || 0) - Number(a.avgChangePct || 0);
    });
}

function buildEvolutionDigest(mode = 'cn') {
  const resolvedMode = normalizeMarketMode(mode);
  const workspace = getLegacyModeWorkspace(resolvedMode);
  const risk = getRiskProfile(resolvedMode);
  const logs = (store.reviewLogs || [])
    .filter(item => normalizeMarketMode(item.mode || 'cn') === resolvedMode)
    .slice(0, 160);
  const successLogs = logs.filter(item => item.tag === '成功');
  const failLogs = logs.filter(item => item.tag === '失败');
  const closedLogs = logs.filter(item => item.tag === '成功' || item.tag === '失败');
  const pendingLogs = logs.filter(item => item.tag !== '成功' && item.tag !== '失败');
  const habits = store.evolution?.habits && typeof store.evolution.habits === 'object'
    ? { ...store.evolution.habits }
    : {};
  const hitRate = closedLogs.length ? Number(((successLogs.length / closedLogs.length) * 100).toFixed(1)) : 0;
  const report = store.marketHub?.reports?.[`${resolvedMode}_daily`] || store.marketHub?.reports?.[resolvedMode] || null;
  const snapshot = {
    reviewCount: logs.length,
    closedCount: closedLogs.length,
    pendingCount: pendingLogs.length,
    successCount: successLogs.length,
    failCount: failLogs.length,
    hitRate,
    planPoolCount: workspace.simulator?.planPool?.length || 0,
    watchlistCount: workspace.watchlist?.length || 0,
    riskMode: risk.mode || '平衡',
    maxPositionPct: Number(risk.maxPositionPct || 0),
    stopLossPct: Number(risk.stopLossPct || 0),
    takeProfitPct: Number(risk.takeProfitPct || 0),
    autoEnabled: !!workspace.simulator?.auto?.enabled,
    lastAutoRunAt: workspace.simulator?.auto?.lastRunAt || null,
    lastCloseReviewAt: workspace.simulator?.closeReview?.lastAt || null,
    lastMorningBriefAt: workspace.simulator?.morningBrief?.lastAt || null,
    lastReportDate: report?.date || null,
    lastReportSummary: report?.summary || null
  };

  const mergedHabits = {
    ...habits,
    totalSamples: Math.max(Number(habits.totalSamples || 0), closedLogs.length),
    winRate: closedLogs.length ? hitRate : Number(habits.winRate || 0),
    observeLongWinRate: Number(habits.observeLongWinRate || 0),
    defensiveWinRate: Number(habits.defensiveWinRate || 0),
    lastAutoRunAt: habits.lastAutoRunAt || snapshot.lastAutoRunAt || null
  };

  const liveInsights = [];
  if (!logs.length) {
    liveInsights.push(`${getModeDisplayLabel(resolvedMode)} 还没有闭环复盘样本，先把每次执行和放弃原因写回复盘中心。`);
  } else if (!closedLogs.length) {
    liveInsights.push(`当前复盘记录 ${logs.length} 条，但还没有形成成功/失败闭环，先补齐标签。`);
  } else if (hitRate >= 60) {
    liveInsights.push(`当前闭环样本 ${closedLogs.length} 条，命中率 ${hitRate}%，可以继续沿着现有打法做迭代。`);
  } else {
    liveInsights.push(`当前闭环样本 ${closedLogs.length} 条，命中率 ${hitRate}%，优先检查入场条件和止损执行。`);
  }
  if (snapshot.planPoolCount > 0) {
    liveInsights.push(`计划池还有 ${snapshot.planPoolCount} 条候选，下一轮先清理过期触发条件，避免观察池堆积。`);
  } else {
    liveInsights.push('计划池当前为空，说明执行链路可继续补充来自每日精选或告警中心的候选。');
  }
  liveInsights.push(`当前风控模板 ${snapshot.riskMode}，单票 ${snapshot.maxPositionPct}% / 止损 ${snapshot.stopLossPct}% / 止盈 ${snapshot.takeProfitPct}%。`);
  if (report?.summary) {
    liveInsights.push(`最近日报结论：${report.summary}`);
  }
  const autoInsights = Array.from(new Set([...(store.evolution?.autoInsights || []), ...liveInsights])).slice(0, 8);

  let todayImprovements = Array.isArray(store.evolution?.todayImprovements)
    ? store.evolution.todayImprovements.slice(0, 20)
    : [];
  if (!todayImprovements.length) {
    todayImprovements = [
      `把 ${getModeDisplayLabel(resolvedMode)} 的复盘闭环补到至少 5 条有效样本，再判断策略是否可继续放大。`,
      snapshot.planPoolCount > 0
        ? `计划池仍有 ${snapshot.planPoolCount} 条候选，按进攻位/防守位重新筛一轮，去掉无效计划。`
        : '从每日精选或条件告警补一批新计划，避免进化引擎缺少新样本。',
      `维持 ${snapshot.riskMode} 风控模板，单票仓位先压在 ${snapshot.maxPositionPct || '-'}% 以内。`
    ].filter(Boolean);
  }

  let learningLogs = Array.isArray(store.evolution?.learningLogs)
    ? store.evolution.learningLogs.slice(0, 20)
    : [];
  if (!learningLogs.length) {
    const fallbackLogs = [];
    if (logs[0]?.text) {
      fallbackLogs.push({
        id: `review-${logs[0].id || Date.now()}`,
        text: `最近复盘：${logs[0].text}`,
        time: logs[0].time || new Date().toISOString(),
        auto: true
      });
    }
    if (report?.summary) {
      fallbackLogs.push({
        id: `report-${report.date || Date.now()}`,
        text: `最近日报：${report.summary}`,
        time: report.generatedAt || new Date().toISOString(),
        auto: true
      });
    }
    if (snapshot.lastCloseReviewAt) {
      fallbackLogs.push({
        id: `close-review-${snapshot.lastCloseReviewAt}`,
        text: `最近一次系统收盘复盘已在 ${snapshot.lastCloseReviewAt} 产出，可继续补第二天计划。`,
        time: snapshot.lastCloseReviewAt,
        auto: true
      });
    }
    learningLogs = fallbackLogs.slice(0, 8);
  }

  return {
    ...store.evolution,
    todayImprovements,
    learningLogs,
    habits: mergedHabits,
    autoInsights,
    snapshot
  };
}

function extractReviewCodes(text = '') {
  return extractTongdaxinSymbols(text)
    .map(item => item.normalized)
    .filter(Boolean)
    .slice(0, 4);
}

function replayDayEndMs(asOfDate = '') {
  const resolved = normalizeReplayAsOfDate(asOfDate);
  if (!resolved) return null;
  return Date.parse(`${resolved}T23:59:59.999+08:00`);
}

function filterRowsByReplayDate(rows = [], asOfDate = '', field = 'time') {
  const replayEnd = replayDayEndMs(asOfDate);
  const list = Array.isArray(rows) ? rows.slice() : [];
  if (!Number.isFinite(replayEnd)) return list;
  return list.filter(item => {
    const value = item && typeof item === 'object' ? item[field] : null;
    const ts = Date.parse(value || '');
    return Number.isFinite(ts) && ts <= replayEnd;
  });
}

function selectReviewLogs({ modeInput = '', tag = '', code = '', days = 0, asOfDate = '', limit = 200 } = {}) {
  const modeText = String(modeInput || '').trim();
  const hasMode = !!modeText;
  const mode = normalizeMarketMode(modeText || store.marketHub?.activeMode || 'cn');
  const resolvedAsOf = normalizeReplayAsOfDate(asOfDate);
  const replayEnd = replayDayEndMs(resolvedAsOf);
  const normalizedCode = code
    ? (extractReviewCodes(code)[0] || normalizeLegacyCode(hasMode ? mode : 'fusion', code))
    : '';
  let logs = Array.isArray(store.reviewLogs) ? store.reviewLogs.slice() : [];
  if (hasMode) logs = logs.filter(item => normalizeMarketMode(item.mode || 'cn') === mode);
  if (Number.isFinite(replayEnd)) {
    logs = logs.filter(item => {
      const ts = Date.parse(item.time || '');
      return Number.isFinite(ts) && ts <= replayEnd;
    });
  }
  if (tag) logs = logs.filter(item => item.tag === tag);
  if (code) {
    logs = logs.filter(item => {
      const text = String(item.text || '');
      if (text.includes(code)) return true;
      if (!normalizedCode) return false;
      return extractReviewCodes(text).includes(normalizedCode);
    });
  }
  if (days > 0) {
    const anchor = Number.isFinite(replayEnd) ? replayEnd : Date.now();
    const cutoff = anchor - days * 24 * 3600 * 1000;
    logs = logs.filter(item => {
      const ts = Date.parse(item.time || '');
      return Number.isFinite(ts) && ts >= cutoff && ts <= anchor;
    });
  }
  return {
    mode,
    hasMode,
    asOfDate: resolvedAsOf,
    replayEndMs: replayEnd,
    logs: logs.slice(0, Math.max(1, Number(limit || 200) || 200))
  };
}

function buildReviewDigest(mode = 'cn', logs = [], options = {}) {
  const resolvedMode = normalizeMarketMode(mode || store.marketHub?.activeMode || 'cn');
  const workspace = getLegacyModeWorkspace(resolvedMode);
  const reviewLogs = Array.isArray(logs) ? logs : [];
  const asOfDate = normalizeReplayAsOfDate(options?.asOfDate || '');
  const anchorMs = replayDayEndMs(asOfDate) || Date.now();
  const replayContext = asOfDate ? buildHistoricalReplayContext(resolvedMode, asOfDate) : null;
  const report = replayContext?.marketHub?.payload?.report
    || store.marketHub?.reports?.[`${resolvedMode}_daily`]
    || store.marketHub?.reports?.[resolvedMode]
    || null;
  const successLogs = reviewLogs.filter(item => item.tag === '成功');
  const failLogs = reviewLogs.filter(item => item.tag === '失败');
  const pendingLogs = reviewLogs.filter(item => item.tag !== '成功' && item.tag !== '失败');
  const closedLogs = reviewLogs.filter(item => item.tag === '成功' || item.tag === '失败');
  const calcHitRate = (rows = []) => {
    const done = rows.filter(item => item.tag === '成功' || item.tag === '失败');
    if (!done.length) return 0;
    const successCount = done.filter(item => item.tag === '成功').length;
    return Number(((successCount / done.length) * 100).toFixed(1));
  };
  const buildWindow = (days) => {
    const cutoff = anchorMs - days * 24 * 3600 * 1000;
    const rows = reviewLogs.filter(item => {
      const ts = Date.parse(item.time || '');
      return Number.isFinite(ts) && ts >= cutoff && ts <= anchorMs;
    });
    const closed = rows.filter(item => item.tag === '成功' || item.tag === '失败');
    return {
      count: rows.length,
      closedCount: closed.length,
      hitRate: calcHitRate(rows)
    };
  };
  const trimText = (value, limit = 96) => {
    const text = String(value || '').replace(/\s+/g, ' ').trim();
    if (text.length <= limit) return text;
    return `${text.slice(0, Math.max(0, limit - 1))}...`;
  };

  const focusMap = new Map();
  reviewLogs.forEach(item => {
    const codes = Array.isArray(item.codes) && item.codes.length ? item.codes : extractReviewCodes(item.text);
    codes.forEach(code => {
      if (!focusMap.has(code)) {
        focusMap.set(code, {
          code,
          count: 0,
          lastTag: item.tag || '待观察',
          lastTime: item.time || null,
          sampleText: trimText(item.text)
        });
      }
      const bucket = focusMap.get(code);
      bucket.count += 1;
      if (!bucket.lastTime || Date.parse(item.time || '') >= Date.parse(bucket.lastTime || '')) {
        bucket.lastTag = item.tag || '待观察';
        bucket.lastTime = item.time || null;
        bucket.sampleText = trimText(item.text);
      }
    });
  });
  const focusCodes = Array.from(focusMap.values())
    .sort((a, b) => {
      if (Number(b.count || 0) !== Number(a.count || 0)) return Number(b.count || 0) - Number(a.count || 0);
      return Date.parse(b.lastTime || '') - Date.parse(a.lastTime || '');
    })
    .slice(0, 6);

  const recent7 = buildWindow(7);
  const recent30 = buildWindow(30);
  const hitRate = calcHitRate(reviewLogs);
  const summaryParts = [];
  if (!reviewLogs.length) {
    summaryParts.push(`${getModeDisplayLabel(resolvedMode)} 还没有复盘记录，先把每次执行、放弃和修正原因写回系统。`);
  } else if (!closedLogs.length) {
    summaryParts.push(`当前已有 ${reviewLogs.length} 条复盘，但还没有形成成功/失败闭环，先补齐标签。`);
  } else if (hitRate >= 60) {
    summaryParts.push(`当前闭环样本 ${closedLogs.length} 条，命中率 ${hitRate}%，说明这套打法暂时有效。`);
  } else {
    summaryParts.push(`当前闭环样本 ${closedLogs.length} 条，命中率 ${hitRate}%，优先复查入场条件和止损执行。`);
  }
  if (focusCodes[0]) {
    summaryParts.push(`最近反复跟踪的是 ${focusCodes[0].code}，共出现 ${focusCodes[0].count} 次。`);
  }
  if (report?.summary) {
    summaryParts.push(`最近日报结论：${report.summary}`);
  }

  const actionItems = [];
  if (!closedLogs.length) {
    actionItems.push('先把最近观察单补成成功或失败标签，否则命中率和策略复盘没有意义。');
  }
  if (pendingLogs.length > closedLogs.length) {
    actionItems.push(`待观察 ${pendingLogs.length} 条，已经高于闭环 ${closedLogs.length} 条，先清理旧观察单。`);
  }
  if (failLogs.length > successLogs.length && failLogs.length > 0) {
    actionItems.push('失败样本多于成功样本，下一轮先压缩试错仓位，优先做确认后的二次机会。');
  }
  if (!workspace.simulator?.closeReview?.lastAt) {
    actionItems.push('本模式还没有系统收盘复盘时间戳，建议先跑一次收盘复盘。');
  }
  if (!(workspace.simulator?.planPool?.length > 0)) {
    actionItems.push('计划池当前为空，下一轮从每日精选、告警队列或市场热区补候选。');
  }
  if (!actionItems.length) {
    actionItems.push('当前复盘链路已经有样本，下一步重点是继续扩大闭环样本并保持标签质量。');
  }

  const patterns = [];
  if (successLogs[0]?.text) {
    patterns.push({ label: '最近成功', tone: 'success', text: trimText(successLogs[0].text) });
  }
  if (failLogs[0]?.text) {
    patterns.push({ label: '最近失败', tone: 'danger', text: trimText(failLogs[0].text) });
  }
  if (pendingLogs[0]?.text) {
    patterns.push({ label: '最近待观察', tone: 'watch', text: trimText(pendingLogs[0].text) });
  }

  const rhythm = reviewLogs.slice(0, 8).map(item => ({
    id: item.id || `${item.time || 'review'}-${item.tag || 'pending'}`,
    tag: item.tag || '待观察',
    time: item.time || null,
    code: item.code || item.codes?.[0] || null
  }));
  const timeline = reviewLogs.slice(0, 8).map(item => ({
    id: item.id || `${item.time || 'review'}-${item.tag || 'pending'}`,
    tag: item.tag || '待观察',
    time: item.time || null,
    code: item.code || item.codes?.[0] || null,
    text: trimText(item.text, 88)
  }));

  return {
    summary: summaryParts.join(' '),
    replayContext: {
      enabled: !!asOfDate,
      asOfDate: asOfDate || null,
      summary: asOfDate ? `复盘中心已切换到 ${asOfDate} 的历史回放。` : '实时复盘模式'
    },
    stats: {
      total: reviewLogs.length,
      success: successLogs.length,
      fail: failLogs.length,
      pending: pendingLogs.length,
      closed: closedLogs.length,
      hitRate
    },
    recent7,
    recent30,
    focusCodes,
    actionItems: actionItems.slice(0, 5),
    patterns,
    rhythm,
    timeline,
    closeReviewAt: workspace.simulator?.closeReview?.lastAt || null,
    morningBriefAt: workspace.simulator?.morningBrief?.lastAt || null,
    reportSummary: report?.summary || null
  };
}

function buildRiskDigest(mode = 'cn', simSummary = null) {
  const resolvedMode = normalizeMarketMode(mode);
  const workspace = getLegacyModeWorkspace(resolvedMode);
  const risk = getRiskProfile(resolvedMode);
  const sim = workspace.simulator || {};
  const summary = simSummary && typeof simSummary === 'object'
    ? simSummary
    : (() => {
        const positions = Object.entries(sim.holdings || {}).map(([code, holding]) => {
          const shares = Number(holding?.shares || 0);
          const cost = Number(holding?.cost || 0);
          const price = Number(holding?.lastPrice || cost || 0);
          const value = Number((shares * price).toFixed(2));
          const pnl = Number((value - shares * cost).toFixed(2));
          return {
            code,
            shares,
            cost,
            price,
            value,
            pnl,
            market: inferWorkspaceMode(resolvedMode, code)
          };
        }).filter(item => item.shares > 0);
        const marketValue = Number(positions.reduce((acc, item) => acc + Number(item.value || 0), 0).toFixed(2));
        const cash = Number(sim.cash || 0);
        return {
          cash,
          marketValue,
          equity: Number((cash + marketValue).toFixed(2)),
          positions,
          trades: Array.isArray(sim.trades) ? sim.trades.slice(0, 100) : []
        };
      })();

  const positions = Array.isArray(summary.positions) ? summary.positions : [];
  const equity = Number(summary.equity || 0);
  const marketValue = Number(summary.marketValue || positions.reduce((acc, item) => acc + Number(item.value || 0), 0));
  const cash = Number(summary.cash || 0);
  const exposurePct = equity > 0 ? Number(((marketValue / equity) * 100).toFixed(1)) : 0;
  const cashPct = equity > 0 ? Number(((cash / equity) * 100).toFixed(1)) : 0;
  const topPosition = [...positions].sort((a, b) => Number(b.value || 0) - Number(a.value || 0))[0] || null;
  const concentrationPct = topPosition && equity > 0 ? Number(((Number(topPosition.value || 0) / equity) * 100).toFixed(1)) : 0;
  const reviews = (store.reviewLogs || [])
    .filter(item => normalizeMarketMode(item.mode || 'cn') === resolvedMode)
    .slice(0, 120);
  const pendingReviews = reviews.filter(item => item.tag !== '成功' && item.tag !== '失败');
  const closedReviews = reviews.filter(item => item.tag === '成功' || item.tag === '失败');
  const auto = sim.auto || {};
  const goals = sim.goals || {};
  const planPool = Array.isArray(sim.planPool) ? sim.planPool : [];
  const watchlist = Array.isArray(workspace.watchlist) ? workspace.watchlist : [];

  const positionWatch = positions
    .map(item => {
      const cost = Number(item.cost || 0);
      const price = Number(item.price || 0);
      const stopPx = cost > 0 ? Number((cost * (1 - Number(risk.stopLossPct || 0) / 100)).toFixed(2)) : null;
      const takePx = cost > 0 ? Number((cost * (1 + Number(risk.takeProfitPct || 0) / 100)).toFixed(2)) : null;
      const pnlPct = cost > 0 ? Number((((price - cost) / cost) * 100).toFixed(2)) : 0;
      const distanceToStopPct = stopPx && price > 0 ? Number((((price - stopPx) / price) * 100).toFixed(2)) : null;
      const distanceToTakePct = takePx && price > 0 ? Number((((takePx - price) / price) * 100).toFixed(2)) : null;
      const weightPct = equity > 0 ? Number(((Number(item.value || 0) / equity) * 100).toFixed(1)) : 0;
      let status = '观察';
      if (stopPx && price <= stopPx) status = '触发止损';
      else if (takePx && price >= takePx) status = '达到止盈';
      else if (distanceToStopPct != null && distanceToStopPct <= 2) status = '逼近止损';
      else if (distanceToTakePct != null && distanceToTakePct <= 2) status = '逼近止盈';
      return {
        code: item.code,
        market: item.market,
        shares: Number(item.shares || 0),
        value: Number(item.value || 0),
        price,
        cost,
        pnl: Number(item.pnl || 0),
        pnlPct,
        stopPx,
        takePx,
        distanceToStopPct,
        distanceToTakePct,
        weightPct,
        status
      };
    })
    .sort((a, b) => Number(b.weightPct || 0) - Number(a.weightPct || 0))
    .slice(0, 8);

  const warnings = [];
  if (concentrationPct > Number(risk.maxPositionPct || 0)) {
    warnings.push(`第一大持仓占比 ${concentrationPct}% ，已经超过单票上限 ${risk.maxPositionPct}% 。`);
  }
  if (pendingReviews.length > closedReviews.length && pendingReviews.length > 0) {
    warnings.push(`待观察复盘 ${pendingReviews.length} 条，闭环样本只有 ${closedReviews.length} 条。`);
  }
  if (auto.enabled && Number(auto.buyThreshold || 0) <= Number(auto.sellThreshold || 0)) {
    warnings.push(`自动策略阈值异常：买入 ${auto.buyThreshold} 不应低于卖出 ${auto.sellThreshold}。`);
  }
  if (auto.enabled && Number(auto.maxBuyBudget || 0) > cash && cash > 0) {
    warnings.push(`自动买入预算 ${auto.maxBuyBudget} 已高于当前可用现金 ${cash.toFixed(2)}。`);
  }
  if (!sim.closeReview?.lastAt) {
    warnings.push('当前模式还没有系统收盘复盘时间，盘后链路还不完整。');
  }
  if (!positions.length) {
    warnings.push('当前没有纸面持仓，风险页主要在监控候选和规则参数。');
  }

  const actions = [];
  if (planPool.length) {
    actions.push(`计划池还有 ${planPool.length} 条，优先检查进攻位/防守位是否仍然有效。`);
  } else {
    actions.push('计划池为空，下一步从每日精选或告警队列补新候选。');
  }
  if (positions.length) {
    actions.push(`把第一大持仓 ${topPosition?.code || '-'} 的止损线和止盈线同步到执行清单。`);
  }
  if (closedReviews.length < 5) {
    actions.push('闭环样本还不够，先把最近几笔执行单补成成功/失败，再谈放大仓位。');
  }
  if (auto.enabled) {
    actions.push(`自动策略已开启，保持 ${auto.intervalMin || '-'} 分钟一次检查，并核对买卖阈值。`);
  } else {
    actions.push('自动策略当前关闭，适合继续手工验证策略和风控参数。');
  }

  const summaryText = positions.length
    ? `${getModeDisplayLabel(resolvedMode)} 当前持仓 ${positions.length} 只，仓位暴露 ${exposurePct}% ，第一大持仓 ${topPosition?.code || '-'} 占比 ${concentrationPct}%。`
    : `${getModeDisplayLabel(resolvedMode)} 当前无纸面持仓，重点看计划池、自动引擎和复盘闭环。`;

  return {
    summary: summaryText,
    snapshot: {
      holdingsCount: positions.length,
      watchlistCount: watchlist.length,
      planPoolCount: planPool.length,
      tradeCount: Array.isArray(summary.trades) ? summary.trades.length : 0,
      pendingReviewCount: pendingReviews.length,
      closedReviewCount: closedReviews.length,
      cash,
      equity,
      marketValue,
      exposurePct,
      cashPct,
      concentrationPct,
      topPositionCode: topPosition?.code || null
    },
    goals: {
      dailyPct: Number(goals.dailyPct || 0),
      monthlyPct: Number(goals.monthlyPct || 0),
      dailyAmount: Number(goals.dailyAmount || 0)
    },
    auto: {
      enabled: !!auto.enabled,
      buyThreshold: Number(auto.buyThreshold || 0),
      sellThreshold: Number(auto.sellThreshold || 0),
      maxBuyBudget: Number(auto.maxBuyBudget || 0),
      intervalMin: Number(auto.intervalMin || 0),
      lastRunAt: auto.lastRunAt || null,
      lastAction: auto.lastAction || null
    },
    positionWatch,
    warnings: warnings.slice(0, 6),
    actions: actions.slice(0, 5),
    closeReviewAt: sim.closeReview?.lastAt || null,
    morningBriefAt: sim.morningBrief?.lastAt || null
  };
}

function buildSimDigest(mode = 'cn', simSummary = null) {
  const resolvedMode = normalizeMarketMode(mode);
  const workspace = getLegacyModeWorkspace(resolvedMode);
  const risk = getRiskProfile(resolvedMode);
  const summary = simSummary && typeof simSummary === 'object'
    ? simSummary
    : {
        cash: Number(workspace.simulator?.cash || 0),
        marketValue: 0,
        equity: Number(workspace.simulator?.cash || 0),
        totalPnl: 0,
        totalPct: 0,
        dayPnl: 0,
        dayPct: 0,
        monPnl: 0,
        monPct: 0,
        positions: [],
        trades: [],
        behaviorLogs: [],
        marketLogs: [],
        goals: workspace.simulator?.goals || {}
      };
  const auto = workspace.simulator?.auto || {};
  const goals = workspace.simulator?.goals || {};
  const planPool = Array.isArray(workspace.simulator?.planPool) ? workspace.simulator.planPool : [];
  const positions = Array.isArray(summary.positions) ? summary.positions : [];
  const trades = Array.isArray(summary.trades) ? summary.trades : [];
  const behaviorLogs = Array.isArray(summary.behaviorLogs) ? summary.behaviorLogs : [];
  const marketLogs = Array.isArray(summary.marketLogs) ? summary.marketLogs : [];
  const equity = Number(summary.equity || 0);
  const cash = Number(summary.cash || 0);
  const marketValue = Number(summary.marketValue || 0);
  const exposurePct = equity > 0 ? Number(((marketValue / equity) * 100).toFixed(1)) : 0;
  const cashPct = equity > 0 ? Number(((cash / equity) * 100).toFixed(1)) : 0;
  const realizedTrades = trades.filter(item => String(item.side || '').toUpperCase() === 'SELL' && Number.isFinite(Number(item.pnl)));
  const realizedPnl = Number(realizedTrades.reduce((acc, item) => acc + Number(item.pnl || 0), 0).toFixed(2));
  const winTrades = realizedTrades.filter(item => Number(item.pnl || 0) > 0).length;
  const closedCount = realizedTrades.length;
  const winRate = closedCount ? Number(((winTrades / closedCount) * 100).toFixed(1)) : 0;
  const topPosition = [...positions].sort((a, b) => Number(b.value || 0) - Number(a.value || 0))[0] || null;
  const concentrationPct = topPosition && equity > 0 ? Number(((Number(topPosition.value || 0) / equity) * 100).toFixed(1)) : 0;
  const recommendedBudget = Number(Math.max(0, Math.min(
    Number(auto.maxBuyBudget || 0),
    equity > 0 ? equity * (Number(risk.maxPositionPct || 0) / 100) : 0,
    cash
  )).toFixed(2));
  const dailyGoalProgress = Number(goals.dailyPct || 0) > 0 ? Number(((Number(summary.dayPct || 0) / Number(goals.dailyPct || 1)) * 100).toFixed(1)) : null;
  const monthlyGoalProgress = Number(goals.monthlyPct || 0) > 0 ? Number(((Number(summary.monPct || 0) / Number(goals.monthlyPct || 1)) * 100).toFixed(1)) : null;
  const amountGoalProgress = Number(goals.dailyAmount || 0) > 0 ? Number(((Number(summary.dayPnl || 0) / Number(goals.dailyAmount || 1)) * 100).toFixed(1)) : null;

  let stage = '待开单';
  if (positions.length > 0) stage = '持仓跟踪中';
  else if (planPool.length > 0) stage = '计划池待执行';
  else if (closedCount > 0) stage = '复盘等待新计划';

  const warnings = [];
  if (!planPool.length) warnings.push('计划池为空，当前没有可直接执行的影子标的。');
  if (!auto.enabled) warnings.push('自动策略当前关闭，所有执行都需要人工确认。');
  if (behaviorLogs.length === 0 || marketLogs.length === 0) warnings.push('行为日志或市场日志为空，执行纪律链路还不完整。');
  if (positions.length === 0 && planPool.length > 0) warnings.push('当前是“有计划无持仓”状态，说明执行还没落到纸面账户。');
  if (concentrationPct > Number(risk.maxPositionPct || 0)) warnings.push(`第一大持仓占比 ${concentrationPct}% 超过单票风控 ${risk.maxPositionPct}%。`);
  if (auto.enabled && Number(auto.buyThreshold || 0) <= Number(auto.sellThreshold || 0)) warnings.push(`自动阈值异常：买入 ${auto.buyThreshold} 不应低于卖出 ${auto.sellThreshold}。`);

  const actions = [];
  if (planPool[0]) {
    actions.push(`优先检查 ${planPool[0].code} ${planPool[0].name || ''} 的进攻位 ${planPool[0].attack} / 防守位 ${planPool[0].defend} 是否仍然有效。`.trim());
  } else {
    actions.push('先从候选榜或每日精选补一批计划池标的，再决定是否开影子仓。');
  }
  if (closedCount < 3) actions.push('已闭环交易样本不足 3 笔，先做小规模影子执行，不要急着放大仓位。');
  if (behaviorLogs.length === 0) actions.push('先记录一条行为日志，说明为什么不开仓或为什么保留计划。');
  if (marketLogs.length === 0) actions.push('补一条市场日志，写清楚当前主线、弱线和风险背景。');
  if (auto.enabled) actions.push(`自动策略开启中，保持 ${auto.intervalMin || '-'} 分钟巡检并关注最近动作。`);

  const planPreview = planPool.slice(0, 5).map(item => ({
    code: item.code,
    name: item.name || item.code,
    tag: item.tag || '观察',
    attack: item.attack,
    defend: item.defend,
    invalid: item.invalid,
    market: item.market || inferWorkspaceMode(resolvedMode, item.code)
  }));

  return {
    stage,
    summary: positions.length
      ? `${getModeDisplayLabel(resolvedMode)} 当前持仓 ${positions.length} 只，仓位暴露 ${exposurePct}% ，建议预算 ${recommendedBudget.toFixed(2)}。`
      : `${getModeDisplayLabel(resolvedMode)} 当前空仓，计划池 ${planPool.length} 条，建议先用 ${recommendedBudget.toFixed(2)} 以内的预算做小样本影子验证。`,
    snapshot: {
      equity,
      cash,
      marketValue,
      exposurePct,
      cashPct,
      concentrationPct,
      holdingsCount: positions.length,
      planCount: planPool.length,
      tradeCount: trades.length,
      closedCount,
      winRate,
      topPositionCode: topPosition?.code || null,
      recommendedBudget
    },
    goals: {
      dailyPct: Number(goals.dailyPct || 0),
      monthlyPct: Number(goals.monthlyPct || 0),
      dailyAmount: Number(goals.dailyAmount || 0),
      dailyGoalProgress,
      monthlyGoalProgress,
      amountGoalProgress
    },
    auto: {
      enabled: !!auto.enabled,
      buyThreshold: Number(auto.buyThreshold || 0),
      sellThreshold: Number(auto.sellThreshold || 0),
      maxBuyBudget: Number(auto.maxBuyBudget || 0),
      intervalMin: Number(auto.intervalMin || 0),
      lastRunAt: auto.lastRunAt || null,
      lastAction: auto.lastAction || null
    },
    diagnostics: {
      realizedPnl,
      winTrades,
      closedCount,
      behaviorCount: behaviorLogs.length,
      marketLogCount: marketLogs.length,
      lastBehaviorAt: behaviorLogs[0]?.time || null,
      lastMarketAt: marketLogs[0]?.time || null,
      closeReviewAt: workspace.simulator?.closeReview?.lastAt || null,
      morningBriefAt: workspace.simulator?.morningBrief?.lastAt || null
    },
    planPreview,
    warnings: warnings.slice(0, 6),
    actions: actions.slice(0, 5)
  };
}

async function fetchAnnouncements(code, pageSize = 3) {
  const url = `https://np-anotice-stock.eastmoney.com/api/security/ann?sr=-1&page_size=${pageSize}&page_index=1&ann_type=A&stock_list=${code}`;
  const j = await fetchJsonRetry(url, 2);
  const list = j?.data?.list || [];
  return list.map(x => ({
    code,
    title: x.title || x.title_ch || '',
    noticeDate: (x.notice_date || '').slice(0, 10),
    displayTime: x.display_time || '',
    artCode: x.art_code || '',
    shortName: x.codes?.[0]?.short_name || ''
  }));
}

function buildEvaluation(quote, klineData) {
  const closes = (klineData?.klines || [])
    .map(x => String(x).split(',')[2])
    .map(Number)
    .filter(Number.isFinite);

  const ma = (period) => {
    if (closes.length < period) return null;
    const arr = closes.slice(-period);
    return arr.reduce((a, b) => a + b, 0) / period;
  };

  const ma5 = ma(5);
  const ma10 = ma(10);

  let trend = '中性震荡';
  if (quote.price && ma5 && ma10) {
    if (quote.price > ma5 && ma5 > ma10) trend = '偏强上行';
    else if (quote.price < ma5 && ma5 < ma10) trend = '偏弱回落';
  }

  const risk = [];
  if (Math.abs(quote.changePct || 0) >= 8) risk.push('短线波动极大，禁止重仓追高');
  if ((quote.amplitude || 0) >= 10) risk.push('振幅过高，必须带止损纪律');
  if ((quote.turnover || 0) >= 20) risk.push('高换手博弈，情绪退潮时回撤会很快');

  const actions = [];
  if (trend === '偏强上行') {
    actions.push('回踩均价线/5日线不破可观察低吸，不追秒拉直线');
    actions.push('冲高放量滞涨时分批止盈，先锁利润再博弈');
  } else if (trend === '偏弱回落') {
    actions.push('先防守，等放量阳线重新站回5日线再考虑进场');
  } else {
    actions.push('处于拉锯区，等待放量突破再提高仓位');
  }

  return {
    trend,
    ma5: ma5 ? Number(ma5.toFixed(2)) : null,
    ma10: ma10 ? Number(ma10.toFixed(2)) : null,
    summary: `${quote.name || quote.code} 当前 ${trend}，涨跌幅 ${(quote.changePct ?? 0).toFixed(2)}%。`,
    risk,
    actions,
    updatedAt: new Date().toISOString()
  };
}

function avg(values = []) {
  const nums = values.map(Number).filter(Number.isFinite);
  if (!nums.length) return null;
  return nums.reduce((sum, value) => sum + value, 0) / nums.length;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function pctFromValues(price, prevClose) {
  const a = Number(price);
  const b = Number(prevClose);
  if (!Number.isFinite(a) || !Number.isFinite(b) || !b) return null;
  return Number((((a - b) / b) * 100).toFixed(2));
}

function normalizeYahooSymbol(symbol = '') {
  const raw = String(symbol || '').trim().toUpperCase();
  if (/^\d{1,4}\.HK$/.test(raw)) {
    const [code] = raw.split('.');
    return `${code.padStart(4, '0')}.HK`;
  }
  return raw;
}

function normalizeYahooProfileRegion(raw = {}, fallbackSymbol = '') {
  const candidates = [
    raw.region,
    raw.country,
    raw.exchDisp,
    raw.exchangeDisp,
    raw.exchange
  ]
    .map(value => String(value || '').trim())
    .filter(Boolean);
  const symbol = normalizeYahooSymbol(fallbackSymbol);
  const joined = candidates.join(' ').toUpperCase();
  if (joined.includes('HONG KONG') || joined.includes('HKG') || /\.HK$/.test(symbol)) return '香港';
  if (joined.includes('TOKYO') || joined.includes('JPX') || /\.T$/.test(symbol)) return '日本';
  if (joined.includes('KOREA') || joined.includes('KSC') || /\.K[QS]$/.test(symbol)) return '韩国';
  return candidates[0] || null;
}

async function fetchYahooSearchProfile(symbol, { timeoutMs = 6500, force = false } = {}) {
  const normalized = normalizeYahooSymbol(symbol);
  if (!normalized) return null;
  const cached = yahooSearchProfileCache.get(normalized);
  if (!force && cached && Number(cached.expiresAt || 0) > Date.now()) {
    return cached.payload;
  }
  const url = `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(normalized)}&quotesCount=8&newsCount=0`;
  const json = await fetchJson(url, timeoutMs);
  const quotes = Array.isArray(json?.quotes) ? json.quotes : [];
  const matched = quotes.find(item => normalizeYahooSymbol(item?.symbol || '') === normalized) || quotes[0];
  if (!matched || typeof matched !== 'object') {
    throw new Error(`yahoo search profile missing for ${normalized}`);
  }
  const payload = {
    symbol: normalized,
    name: String(matched.longname || matched.shortname || '').trim() || null,
    sector: String(matched.sectorDisp || matched.sector || '').trim() || null,
    industry: String(matched.industryDisp || matched.industry || '').trim() || null,
    region: normalizeYahooProfileRegion(matched, normalized),
    exchange: String(matched.exchDisp || matched.exchange || '').trim() || null,
    fetchedAt: new Date().toISOString(),
    source: 'yahoo-search'
  };
  yahooSearchProfileCache.set(normalized, {
    expiresAt: Date.now() + YAHOO_SEARCH_PROFILE_CACHE_TTL_MS,
    payload
  });
  return payload;
}

function normalizeAllTickSymbol(symbol = '') {
  return String(symbol || '').trim().toUpperCase();
}

function modeRefreshWindowMs(mode) {
  if (mode === 'fusion') return 8 * 1000;
  return 12 * 1000;
}

function modeLotSize(mode) {
  if (mode === 'kr') return 1;
  return 100;
}

function normalizePaperSymbol(mode, symbol = '') {
  const raw = String(symbol || '').trim();
  if (mode === 'cn') return raw.replace(/[^0-9]/g, '').slice(0, 6);
  return String(symbol || '').trim().toUpperCase();
}

function ensureMarketHubPaperMode(mode) {
  if (!store.marketHub.paper || typeof store.marketHub.paper !== 'object') store.marketHub.paper = {};
  if (!store.marketHub.paper[mode]) {
    const profile = MARKET_HUB_SYSTEM_PROFILES[mode] || MARKET_HUB_SYSTEM_PROFILES.fusion;
    store.marketHub.paper[mode] = {
      initialCapital: Number(profile.simulation?.baseCapital || 100000),
      cash: Number(profile.simulation?.baseCapital || 100000),
      holdings: {},
      trades: [],
      lastActionAt: null
    };
  }
  return store.marketHub.paper[mode];
}

async function fetchMarketHubSymbolQuote(mode, symbol) {
  const normalized = normalizePaperSymbol(mode, symbol);
  if (!normalized) throw new Error('symbol required');
  const cached = getHotQuote(mode, normalized, hotQuoteFreshWindowMs(mode));
  if (cached) {
    return {
      symbol: normalized,
      display_name: cached.name || normalized,
      price: Number(cached.price || 0),
      change_pct: Number(cached.changePct || 0),
      source: cached.source || 'hot-cache'
    };
  }
  if (mode === 'cn' && /^\d{6}$/.test(normalized)) {
    const data = await getStockData(normalized);
    updateHotQuote('cn', normalized, {
      name: data.quote?.name || normalized,
      price: data.quote?.price || 0,
      changePct: data.quote?.changePct || 0,
      source: data.stale ? 'cn-cache' : 'cn-quote',
      provider: 'cn-quote',
      stale: !!data.stale,
      updatedAt: new Date().toISOString(),
      meta: { amplitude: data.quote?.amplitude || null, turnover: data.quote?.turnover || null }
    });
    return {
      symbol: normalized,
      display_name: data.quote?.name || normalized,
      price: Number(data.quote?.price || 0),
      change_pct: Number(data.quote?.changePct || 0),
      source: 'cn-quote'
    };
  }
  const universe = [
    ...((MARKET_HUB_MODE_DEFS[mode]?.primaries || [])),
    ...((MARKET_HUB_PROXY_BOARDS[mode] || []).flatMap(group => group.members || []))
  ];
  const matched = universe.find(item => {
    const upper = normalized.toUpperCase();
    const yahoo = normalizeYahooSymbol(item.yahoo || '');
    return [
      item.yahoo,
      yahoo,
      item.alltick,
      item.id,
      item.label,
      item.code
    ].filter(Boolean).map(value => String(value).toUpperCase()).includes(upper);
  });
  const entry = matched || { id: normalized, label: normalized, yahoo: normalized };
  if (['hk', 'kr'].includes(mode)) {
    const bridgeSymbol = normalizeYahooSymbol(entry.yahoo || normalized);
    const bridgeQuote = await withTaskTimeout(
      () => runOpenClawBridge('quote', {
        symbol: bridgeSymbol,
        market: mode.toUpperCase(),
        display_name: entry.label || normalized
      }, mode === 'kr' ? 12000 : 9000),
      mode === 'kr' ? 13000 : 10000,
      `watch_bridge_quote_${mode}_${bridgeSymbol}`
    ).catch(() => null);
    const bridgePrice = Number(bridgeQuote?.price);
    const bridgeChangePct = Number(bridgeQuote?.change_percent ?? bridgeQuote?.change_pct ?? bridgeQuote?.changePct);
    if (Number.isFinite(bridgePrice) && Number.isFinite(bridgeChangePct)) {
      const bridgePrevClose = Number(bridgeQuote?.previous_close ?? bridgeQuote?.prev_close ?? bridgeQuote?.prevClose);
      updateHotQuote(mode, normalized, {
        name: entry.label || bridgeQuote?.display_name || normalized,
        price: bridgePrice,
        changePct: bridgeChangePct,
        prevClose: Number.isFinite(bridgePrevClose) ? bridgePrevClose : null,
        source: 'openclaw-quote',
        provider: 'openclaw-quote',
        stale: false,
        updatedAt: new Date().toISOString()
      });
      return {
        symbol: normalized,
        display_name: entry.label || bridgeQuote?.display_name || normalized,
        price: Number(bridgePrice),
        change_pct: Number(bridgeChangePct),
        source: 'openclaw-quote'
      };
    }
  }
  const quote = await fetchUnifiedInstrument(entry, { interval: '5m', range: '5d' });
  updateHotQuote(mode, normalized, {
    name: quote.label || normalized,
    price: quote.price || 0,
    changePct: quote.change_pct || 0,
    source: quote.source || 'yahoo',
    provider: quote.source || 'yahoo',
    stale: false,
    updatedAt: new Date().toISOString()
  });
  return {
    symbol: normalized,
    display_name: quote.label || normalized,
    price: Number(quote.price || 0),
    change_pct: Number(quote.change_pct || 0),
    source: quote.source || 'yahoo'
  };
}

function countNewsDigestItems(groups = []) {
  return (Array.isArray(groups) ? groups : []).reduce((sum, group) => {
    return sum + (Array.isArray(group?.items) ? group.items.length : 0);
  }, 0);
}

function isMarketHubPayloadThin(payload = null) {
  if (!payload || typeof payload !== 'object') return true;
  const sectors = Array.isArray(payload.sectors) ? payload.sectors.length : 0;
  const sectorMembers = Array.isArray(payload.sectors)
    ? payload.sectors.reduce((sum, item) => sum + Number((item?.members || []).length || 0), 0)
    : 0;
  const cards = Array.isArray(payload?.snapshot?.cards) ? payload.snapshot.cards.length : 0;
  const cardDistinct = countDistinctMarketHubCards(payload?.snapshot?.cards || []);
  const newsItems = countNewsDigestItems(payload.news || []);
  const minMembers = sectors > 0 ? Math.min(6, Math.max(1, sectors)) : 0;
  return sectors < 6
    || cards < 2
    || (cards >= 2 && cardDistinct < 2)
    || newsItems < 3
    || (minMembers > 0 && sectorMembers < minMembers);
}

function hasMarketHubExtendedModules(payload = null) {
  if (!payload || typeof payload !== 'object') return false;
  return Boolean(
    payload.macro && typeof payload.macro === 'object'
    && payload.capitalFlow && typeof payload.capitalFlow === 'object'
  );
}

function countDistinctMarketHubCards(cards = []) {
  const list = Array.isArray(cards) ? cards : [];
  const keys = new Set();
  for (const item of list) {
    const key = String(item?.symbol || item?.id || item?.name || '').trim().toUpperCase();
    if (key) keys.add(key);
  }
  return keys.size;
}

function normalizeOpenClawQuoteMode(value = '') {
  const raw = String(value || '').trim().toLowerCase();
  if (raw === 'cn' || raw === 'china' || raw === 'a') return 'cn';
  if (raw === 'hk' || raw === 'hkg' || raw === 'hkex') return 'hk';
  if (raw === 'jp' || raw === 'jpn' || raw === 'tokyo' || raw === 'tse') return 'jp';
  if (raw === 'kr' || raw === 'kor' || raw === 'korea' || raw === 'kospi') return 'kr';
  return normalizeMarketMode(raw || 'fusion');
}

function mergeMarketHubCards(cardSets = [], limit = 3) {
  const rows = [];
  const seen = new Set();
  const sourceSets = Array.isArray(cardSets) ? cardSets : [cardSets];
  for (const set of sourceSets) {
    for (const raw of (Array.isArray(set) ? set : [])) {
      if (!raw || typeof raw !== 'object') continue;
      const key = String(raw.symbol || raw.id || raw.name || raw.label || raw.display_name || '').trim().toUpperCase();
      if (!key || seen.has(key)) continue;
      const price = Number(raw.price);
      const changePct = Number(raw.change_pct ?? raw.changePct ?? raw.change_percent ?? raw.changePercent);
      if (!Number.isFinite(price) || !Number.isFinite(changePct)) continue;
      const prevClose = Number(raw.prev_close ?? raw.prevClose ?? raw.previous_close);
      const changeAmountRaw = Number(raw.change_amount ?? raw.changeAmount ?? raw.change);
      seen.add(key);
      rows.push({
        id: raw.id || raw.symbol || key,
        symbol: raw.symbol || raw.id || key,
        name: raw.name || raw.label || raw.display_name || key,
        market: String(raw.market || '').trim().toUpperCase() || 'APAC',
        price: Number(price),
        change_pct: Number(changePct),
        change_amount: Number.isFinite(changeAmountRaw)
          ? Number(changeAmountRaw)
          : (Number.isFinite(prevClose) ? Number((price - prevClose).toFixed(2)) : null)
      });
    }
  }
  return rows
    .sort((a, b) => Math.abs(Number(b.change_pct || 0)) - Math.abs(Number(a.change_pct || 0)))
    .slice(0, Math.max(1, Number(limit || 3)));
}

function buildModeCardsFromOpenClawSnapshot(mode, maxCards = 3) {
  const resolvedMode = normalizeMarketMode(mode);
  if (!['cn', 'hk', 'jp', 'kr'].includes(resolvedMode)) return [];
  const snapshotQuotes = Array.isArray(store.openclaw?.lastMarketOverview?.snapshot?.quotes)
    ? store.openclaw.lastMarketOverview.snapshot.quotes
    : [];
  if (!snapshotQuotes.length) return [];
  const aliases = {
    cn: ['SHCOMP', 'SSE', 'SSEC'],
    hk: ['HSI', '^HSI'],
    jp: ['N225', '^N225'],
    kr: ['KOSPI', '^KS11', 'KS11', 'KOSDAQ', '^KQ11', 'KQ11']
  };
  const seeded = snapshotQuotes
    .map(item => {
      const symbol = String(item?.symbol || '').trim().toUpperCase();
      const providerSymbol = String(item?.provider_symbol || '').trim().toUpperCase();
      const quoteMode = normalizeOpenClawQuoteMode(item?.market || item?.mode || '');
      const matched = quoteMode === resolvedMode
        || (aliases[resolvedMode] || []).includes(symbol)
        || (aliases[resolvedMode] || []).includes(providerSymbol);
      if (!matched) return null;
      return {
        id: symbol || providerSymbol || `${resolvedMode}_snapshot`,
        symbol: symbol || providerSymbol || `${resolvedMode}_snapshot`,
        name: item?.display_name || symbol || providerSymbol || resolvedMode.toUpperCase(),
        market: (quoteMode || resolvedMode).toUpperCase(),
        price: Number(item?.price),
        change_pct: Number(item?.change_pct ?? item?.changePct ?? item?.change_percent ?? item?.changePercent),
        change_amount: Number(item?.change ?? item?.change_amount)
      };
    })
    .filter(Boolean);
  return mergeMarketHubCards([seeded], maxCards);
}

function buildModeCardsFromHotCache(mode, maxCards = 3) {
  const resolvedMode = normalizeMarketMode(mode);
  if (!['cn', 'hk', 'jp', 'kr'].includes(resolvedMode)) return [];
  const bucket = ensureHotQuoteMode(resolvedMode);
  const primaries = MARKET_HUB_MODE_DEFS[resolvedMode]?.primaries || [];
  const seeded = [];
  for (const item of primaries) {
    const symbol = normalizeLegacyCode(resolvedMode, item?.yahoo || item?.alltick || item?.code || item?.id || item?.label);
    if (!symbol) continue;
    const hot = getHotQuote(resolvedMode, symbol, hotQuoteFreshWindowMs(resolvedMode) * 24)
      || bucket.symbols[symbol];
    if (!hot) continue;
    seeded.push({
      id: item?.id || symbol,
      symbol,
      name: item?.label || hot.name || symbol,
      market: resolvedMode.toUpperCase(),
      price: Number(hot.price),
      change_pct: Number(hot.changePct),
      prev_close: Number(hot.prevClose),
      change_amount: Number.isFinite(Number(hot.prevClose))
        ? Number((Number(hot.price) - Number(hot.prevClose)).toFixed(2))
        : null
    });
  }
  if (seeded.length < maxCards) {
    for (const tracked of (bucket.lastUniverse || [])) {
      const symbol = normalizeLegacyCode(resolvedMode, tracked?.symbol || '');
      if (!symbol) continue;
      const hot = getHotQuote(resolvedMode, symbol, hotQuoteFreshWindowMs(resolvedMode) * 24)
        || bucket.symbols[symbol];
      if (!hot) continue;
      seeded.push({
        id: symbol,
        symbol,
        name: hot.name || symbol,
        market: resolvedMode.toUpperCase(),
        price: Number(hot.price),
        change_pct: Number(hot.changePct),
        prev_close: Number(hot.prevClose),
        change_amount: Number.isFinite(Number(hot.prevClose))
          ? Number((Number(hot.price) - Number(hot.prevClose)).toFixed(2))
          : null
      });
    }
  }
  return mergeMarketHubCards([seeded], maxCards);
}

async function buildModePrimaryCardsFromOpenClawBridge(mode, timeoutMs = 12000) {
  const resolvedMode = normalizeMarketMode(mode);
  if (!['hk', 'jp', 'kr'].includes(resolvedMode)) return [];
  const primaries = MARKET_HUB_MODE_DEFS[resolvedMode]?.primaries || [];
  if (!primaries.length) return [];
  const bridgeMarket = resolvedMode.toUpperCase();
  const resultRows = [];
  const quoteTask = (item) => withTaskTimeout(
    () => runOpenClawBridge('quote', {
      symbol: normalizeYahooSymbol(item?.yahoo || item?.id || item?.label || ''),
      market: bridgeMarket,
      display_name: item?.label || null
    }, timeoutMs),
    timeoutMs + 1000,
    `openclaw_quote_${resolvedMode}_${item.id || item.label || item.yahoo || 'unknown'}`
  ).catch(() => null);
  const results = await Promise.all(primaries.map(item => quoteTask(item)));
  results.forEach((quote, idx) => {
    resultRows.push({ item: primaries[idx], quote });
  });
  const updatedAt = new Date().toISOString();
  const cards = resultRows.map(({ item: sourceDef = {}, quote }, idx) => {
    if (!quote || typeof quote !== 'object') return null;
    const price = Number(quote?.price);
    const changePct = Number(quote?.change_percent ?? quote?.change_pct ?? quote?.changePct);
    if (!Number.isFinite(price) || !Number.isFinite(changePct)) return null;
    const prevClose = Number(quote?.previous_close ?? quote?.prev_close ?? quote?.prevClose);
    const symbol = normalizeLegacyCode(resolvedMode, quote?.symbol || sourceDef?.yahoo || sourceDef?.id || sourceDef?.label);
    if (symbol) {
      updateHotQuote(resolvedMode, symbol, {
        name: quote?.display_name || sourceDef?.label || symbol,
        price,
        changePct,
        prevClose,
        source: 'openclaw-quote',
        provider: 'openclaw-quote',
        stale: false,
        updatedAt
      });
    }
    return {
      id: sourceDef?.id || symbol || quote?.symbol || `openclaw_${resolvedMode}_${idx + 1}`,
      symbol: symbol || quote?.symbol || sourceDef?.yahoo || sourceDef?.id,
      name: sourceDef?.label || quote?.display_name || quote?.symbol || sourceDef?.id || `OPENCLAW-${idx + 1}`,
      market: bridgeMarket,
      price,
      change_pct: changePct,
      change_amount: Number.isFinite(Number(quote?.change ?? quote?.change_amount))
        ? Number(quote?.change ?? quote?.change_amount)
        : (Number.isFinite(prevClose) ? Number((price - prevClose).toFixed(2)) : null)
    };
  }).filter(Boolean);
  return mergeMarketHubCards([cards], 3);
}

function normalizeOpenClawLeaderKey(value = '') {
  return String(value || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9\u4E00-\u9FFF]+/g, '');
}

function buildModeSectorsFromOpenClawOverview(mode, maxCount = 8) {
  const resolvedMode = normalizeMarketMode(mode);
  if (!['cn', 'hk', 'jp', 'kr'].includes(resolvedMode)) return [];
  const sectorRoot = store.openclaw?.lastMarketOverview?.sectors || null;
  if (!sectorRoot || typeof sectorRoot !== 'object') return [];
  const boards = Array.isArray(sectorRoot?.boards) ? sectorRoot.boards : [];
  if (!boards.length) return [];
  const targetMarket = resolvedMode.toUpperCase();
  const board = boards.find(item => String(item?.market || '').trim().toUpperCase() === targetMarket) || null;
  if (!board || !Array.isArray(board?.sectors) || !board.sectors.length) return [];

  const aliasMap = {
    TENCENT: '0700.HK',
    MEITUAN: '3690.HK',
    AIA: '1299.HK',
    CCB: '0939.HK',
    XPENG: '9868.HK',
    BYD: '1211.HK',
    CNOOC: '0883.HK',
    COSCOSHIPPING: '1919.HK',
    TOKYOELECTRON: '8035.T',
    ADVANTEST: '6857.T',
    TOYOTA: '7203.T',
    HONDA: '7267.T',
    MUFG: '8306.T',
    SMFG: '8316.T',
    MITSUBISHICORP: '8058.T',
    MITSUI: '8031.T',
    KOSPICOMPOSITEINDEX: '^KS11',
    KOSDAQCOMPOSITEINDEX: '^KQ11',
    SAMSUNGELEC: '005930.KS',
    SKHYNIX: '000660.KS'
  };
  const proxyMembers = (MARKET_HUB_PROXY_BOARDS[resolvedMode] || []).flatMap(group => group.members || []);
  const proxyIndex = new Map();
  for (const member of proxyMembers) {
    const memberKeys = [
      normalizeOpenClawLeaderKey(member?.label),
      normalizeOpenClawLeaderKey(member?.yahoo),
      normalizeOpenClawLeaderKey(member?.alltick)
    ].filter(Boolean);
    for (const key of memberKeys) proxyIndex.set(key, member);
  }

  const sectors = board.sectors
    .map(item => {
      const changePct = Number(item?.change_percent ?? item?.changePct ?? item?.change_pct);
      if (!Number.isFinite(changePct)) return null;
      const leaders = Array.isArray(item?.leaders) ? item.leaders.filter(Boolean) : [];
      const members = leaders.map(name => {
        const key = normalizeOpenClawLeaderKey(name);
        const proxy = proxyIndex.get(key) || null;
        const aliasSymbol = aliasMap[key] || null;
        const symbol = normalizeLegacyCode(
          resolvedMode,
          proxy?.yahoo || proxy?.alltick || aliasSymbol || String(name || '')
        );
        const hot = symbol
          ? (getHotQuote(resolvedMode, symbol, hotQuoteFreshWindowMs(resolvedMode) * 24) || ensureHotQuoteMode(resolvedMode).symbols[symbol])
          : null;
        return {
          label: proxy?.label || String(name || symbol || '-'),
          symbol: symbol || String(name || '-'),
          realtime_symbol: proxy?.alltick || null,
          price: Number.isFinite(Number(hot?.price)) ? Number(hot.price) : null,
          change_pct: Number.isFinite(Number(hot?.changePct)) ? Number(hot.changePct) : changePct
        };
      }).filter(Boolean);
      return {
        region: board?.market_name || targetMarket,
        name: String(item?.name || item?.sector || '板块').trim() || '板块',
        change_pct: Number(changePct.toFixed(2)),
        leader: leaders.slice(0, 2).join(' / ') || '',
        members,
        source: 'openclaw-sectors',
        coverage: {
          available: members.length,
          total: Math.max(members.length, leaders.length, 1)
        }
      };
    })
    .filter(Boolean)
    .sort((a, b) => Number(b.change_pct || -999) - Number(a.change_pct || -999));
  return sectors.slice(0, Math.max(1, Number(maxCount || 8)));
}

async function buildModeProxySectorsFromBridgeQuotes(mode, maxCount = 8, memberLimit = 2, timeoutMs = 15000) {
  const resolvedMode = normalizeMarketMode(mode);
  if (!['hk', 'jp', 'kr'].includes(resolvedMode)) return [];
  const groups = MARKET_HUB_PROXY_BOARDS[resolvedMode] || [];
  if (!groups.length) return [];
  const bridgeMarket = resolvedMode.toUpperCase();
  const concurrency = resolvedMode === 'kr' ? 6 : 4;
  const updatedAt = new Date().toISOString();
  const sectors = await Promise.all(groups.map(async (group) => {
    const seedMembers = (group?.members || []).slice(0, Math.max(1, Number(memberLimit || 2)));
    const members = await mapWithConcurrency(seedMembers, concurrency, async (member) => {
      const symbol = normalizeYahooSymbol(member?.yahoo || member?.symbol || member?.code || member?.label);
      if (!symbol) return null;
      const quote = await withTaskTimeout(
        () => runOpenClawBridge('quote', {
          symbol,
          market: bridgeMarket,
          display_name: member?.label || null
        }, timeoutMs),
        timeoutMs + 1000,
        `bridge_proxy_${resolvedMode}_${group?.name || 'group'}_${symbol}`
      ).catch(() => null);
      const price = Number(quote?.price);
      const changePct = Number(quote?.change_percent ?? quote?.change_pct ?? quote?.changePct);
      if (!Number.isFinite(price) || !Number.isFinite(changePct)) return null;
      const prevClose = Number(quote?.previous_close ?? quote?.prev_close ?? quote?.prevClose);
      const normalized = normalizeLegacyCode(resolvedMode, quote?.symbol || symbol);
      if (normalized) {
        updateHotQuote(resolvedMode, normalized, {
          name: member?.label || quote?.display_name || normalized,
          price,
          changePct,
          prevClose: Number.isFinite(prevClose) ? prevClose : null,
          source: 'openclaw-quote',
          provider: 'openclaw-quote',
          stale: false,
          updatedAt
        });
      }
      return {
        label: member?.label || quote?.display_name || normalized || symbol,
        symbol: normalized || symbol,
        realtime_symbol: member?.alltick || null,
        price: Number(price),
        change_pct: Number(changePct)
      };
    });
    const valid = members.filter(item => Number.isFinite(Number(item?.price)) && Number.isFinite(Number(item?.change_pct)));
    if (!valid.length) return null;
    const changePct = avg(valid.map(item => Number(item.change_pct)));
    const leader = [...valid].sort((a, b) => Number(b.change_pct) - Number(a.change_pct))[0];
    return {
      name: group?.name || '板块',
      change_pct: Number.isFinite(changePct) ? Number(changePct.toFixed(2)) : null,
      leader: leader ? `${leader.label} ${Number(leader.change_pct) > 0 ? '+' : ''}${Number(leader.change_pct).toFixed(2)}%` : '',
      leaderCode: leader?.symbol || '',
      members: valid,
      source: 'openclaw-bridge',
      coverage: {
        available: valid.length,
        total: Number(group?.members?.length || 0)
      }
    };
  }));
  return sectors
    .filter(Boolean)
    .sort((a, b) => Number(b.change_pct || -999) - Number(a.change_pct || -999))
    .slice(0, Math.max(1, Number(maxCount || 8)));
}

async function enrichMarketHubFallbackPayload(mode, payload = null) {
  const resolvedMode = normalizeMarketMode(mode);
  const base = normalizeMarketHubCachedPayload(resolvedMode, payload || {}) || {
    mode: resolvedMode,
    snapshot: { cards: [], leaders: [], market_status: formatMarketOpenStatus(resolvedMode), source: 'fallback' },
    sectors: [],
    trends: [],
    news: [],
      newsMeta: {}
  };
  if (resolvedMode === 'kr' && String(process.env.DEBUG_KR_ENRICH || '').trim() === '1') {
    console.log('[KR_ENRICH_START]');
  }
  if (!base.snapshot || typeof base.snapshot !== 'object') {
    base.snapshot = {
      cards: [],
      leaders: [],
      market_status: formatMarketOpenStatus(resolvedMode),
      source: 'fallback'
    };
  }

  if (Array.isArray(base.sectors) && base.sectors.length < 6) {
    const fusion = getMarketHubModeCache('fusion') || null;
    if (resolvedMode === 'cn' && Array.isArray(fusion?.sectors) && fusion.sectors.length) {
      const cnFromFusion = fusion.sectors
        .filter(item => String(item?.region || '') === '沪深A')
        .map(item => {
          const { region, ...rest } = item || {};
          return rest;
        });
      if (cnFromFusion.length) base.sectors = cnFromFusion.slice(0, 10);
    }
  }

  const baseCardDistinct = countDistinctMarketHubCards(base?.snapshot?.cards || []);
  const needsKrBridgeCards = resolvedMode === 'kr'
    && Array.isArray(base?.snapshot?.cards)
    && (
      base.snapshot.cards.length < 3
      || baseCardDistinct < 3
      || base.snapshot.cards.some(item => !item?.symbol)
    );
  if (needsKrBridgeCards) {
    const krBridgeCards = await withTaskTimeout(
      () => buildModePrimaryCardsFromOpenClawBridge('kr', 10000),
      11000,
      'overview_fallback_cards_kr_bridge'
    ).catch(() => []);
    const mergedKrCards = mergeMarketHubCards([
      krBridgeCards,
      base.snapshot.cards || [],
      buildModeCardsFromOpenClawSnapshot('kr', 3),
      buildModeCardsFromHotCache('kr', 3)
    ], 3);
    if (mergedKrCards.length) {
      base.snapshot.cards = mergedKrCards;
      base.snapshot.source = base.snapshot.source || 'kr-openclaw-fallback';
    }
  }

  const sectorCount = Array.isArray(base.sectors) ? base.sectors.length : 0;
  const sectorMemberCount = Array.isArray(base.sectors)
    ? base.sectors.reduce((sum, item) => sum + Number((item?.members || []).length || 0), 0)
    : 0;
  const needsSectorEnrichment = sectorCount < 6 || sectorMemberCount < Math.min(6, Math.max(1, sectorCount));
  if (needsSectorEnrichment) {
    if (resolvedMode !== 'cn') {
      await withTaskTimeout(
        () => refreshRealtimeHotCache(resolvedMode, { force: false }),
        7000,
        `overview_fallback_hot_${resolvedMode}`
      ).catch(() => null);
    }
    let quickSectors = await withTaskTimeout(
      () => buildProxySectorBoards(resolvedMode),
      resolvedMode === 'kr' ? 18000 : 7000,
      `overview_fallback_sectors_${resolvedMode}`
    ).catch(() => []);
    let bridgeSectors = [];
    if (!quickSectors.length && resolvedMode === 'kr') {
      bridgeSectors = await withTaskTimeout(
        () => buildModeProxySectorsFromBridgeQuotes('kr', 8, 2, 15000),
        22000,
        'overview_fallback_bridge_sectors_kr'
      ).catch(() => []);
      quickSectors = bridgeSectors;
    }
    let openclawSectors = buildModeSectorsFromOpenClawOverview(
      resolvedMode,
      resolvedMode === 'cn' ? 10 : 8
    );
    if (resolvedMode === 'kr' && String(process.env.DEBUG_KR_ENRICH || '').trim() === '1') {
      console.log(`[KR_ENRICH] quick=${quickSectors.length} bridge=${bridgeSectors.length} openclaw=${openclawSectors.length} cached=${sectorCount}/${sectorMemberCount}`);
    }
    if (!openclawSectors.length && resolvedMode !== 'cn' && resolvedMode !== 'kr') {
      await withTaskTimeout(
        () => refreshOpenClawMarketOverview({
          force: false,
          source: `overview-fallback-${resolvedMode}`,
          body: { region: 'apac' }
        }),
        12000,
        `overview_fallback_openclaw_${resolvedMode}`
      ).catch(() => null);
      openclawSectors = buildModeSectorsFromOpenClawOverview(
        resolvedMode,
        resolvedMode === 'cn' ? 10 : 8
      );
    }
    const mergedSeed = mergeSectorBoards(
      quickSectors,
      openclawSectors,
      resolvedMode === 'cn' ? 10 : 8
    );
    if (mergedSeed.length) {
      base.sectors = mergeSectorBoards(
        mergedSeed,
        base.sectors || [],
        resolvedMode === 'cn' ? 10 : 8
      );
    }
  }

  if (resolvedMode === 'cn' && Array.isArray(base?.snapshot?.cards) && base.snapshot.cards.length < 2) {
    const quickCards = await withTaskTimeout(
      () => buildCnPrimaryCardsFromBulkQuotes(9000),
      10000,
      'overview_fallback_cards_cn'
    ).catch(() => []);
    const mergedCards = mergeMarketHubCards([
      base.snapshot.cards || [],
      quickCards,
      buildModeCardsFromHotCache('cn', 3)
    ], 3);
    if (mergedCards.length) {
      base.snapshot.cards = mergedCards;
      base.snapshot.source = base.snapshot.source || 'cn-bulk-fallback';
    }
  }
  if (resolvedMode !== 'cn'
    && Array.isArray(base?.snapshot?.cards)
    && (
      base.snapshot.cards.length < 2
      || countDistinctMarketHubCards(base.snapshot.cards) < 2
      || base.snapshot.cards.some(item => !item?.symbol)
    )) {
    const quickCards = await withTaskTimeout(
      () => buildModePrimaryCardsFromQuotes(resolvedMode, 12000),
      14000,
      `overview_fallback_cards_${resolvedMode}`
    ).catch(() => []);
    const mergedCards = mergeMarketHubCards([
      quickCards,
      base.snapshot.cards || [],
      buildModeCardsFromOpenClawSnapshot(resolvedMode, 3),
      buildModeCardsFromHotCache(resolvedMode, 3)
    ], 3);
    if (mergedCards.length) {
      base.snapshot.cards = mergedCards;
      base.snapshot.source = base.snapshot.source || `${resolvedMode}-primary-fallback`;
    }
  }
  if (Array.isArray(base?.snapshot?.cards)
    && (base.snapshot.cards.length < 2 || countDistinctMarketHubCards(base.snapshot.cards) < 2)) {
    const cards = [];
    const seen = new Set();
    const pushCard = (row = {}, market = resolvedMode.toUpperCase()) => {
      const key = String(row?.id || row?.symbol || row?.name || row?.label || '').toUpperCase();
      if (!key || seen.has(key)) return;
      const price = Number(row?.price);
      const changePct = Number(row?.change_pct ?? row?.changePct);
      if (!Number.isFinite(price) || !Number.isFinite(changePct)) return;
      seen.add(key);
      cards.push({
        id: row?.id || row?.symbol || row?.code || key,
        name: row?.name || row?.label || key,
        market,
        price: Number(price),
        change_pct: Number(changePct),
        change_amount: Number.isFinite(Number(row?.change_amount))
          ? Number(row.change_amount)
          : (Number.isFinite(Number(row?.prev_close)) ? Number((price - Number(row.prev_close)).toFixed(2)) : null)
      });
    };
    (base.sectors || []).forEach(sector => {
      (sector?.members || []).forEach(member => pushCard(member));
    });
    if (cards.length < 2) {
      const realtime = buildRealtimeTelemetry(resolvedMode);
      (realtime?.symbols || []).forEach(item => {
        pushCard({
          id: item.symbol,
          symbol: item.symbol,
          name: item.name,
          price: item.price,
          change_pct: item.changePct
        }, normalizeMarketMode(item.mode || resolvedMode).toUpperCase());
      });
    }
    if (cards.length) {
      cards.sort((a, b) => Math.abs(Number(b.change_pct || 0)) - Math.abs(Number(a.change_pct || 0)));
      base.snapshot.cards = cards.slice(0, 3);
      base.snapshot.source = base.snapshot.source || 'fallback-cards';
    }
  }

  if (countNewsDigestItems(base.news || []) < 3) {
    const fromLastHeadlines = buildModeNewsDigest(resolvedMode, store.openclaw?.lastHeadlines || {}, { sectors: base.sectors || [] });
    if (fromLastHeadlines.length) base.news = fromLastHeadlines;
  }
  if (countNewsDigestItems(base.news || []) < 8) {
    const supplemented = await withTaskTimeout(
      () => supplementHeadlinesForMode(resolvedMode, { sectors: base.sectors || [], snapshot: base.snapshot || {} }, store.openclaw?.lastHeadlines || {}),
      8000,
      `overview_fallback_news_${resolvedMode}`
    ).catch(() => null);
    if (supplemented && typeof supplemented === 'object') {
      const supplementedDigest = buildModeNewsDigest(resolvedMode, supplemented, { sectors: base.sectors || [] });
      if (countNewsDigestItems(supplementedDigest) > countNewsDigestItems(base.news || [])) {
        base.news = supplementedDigest;
      }
    }
  }

  if (!base.macro || typeof base.macro !== 'object') {
    base.macro = await getMacroDashboardCached({
      force: false,
      timeoutMs: 8000,
      allowStale: true
    });
  }

  if (resolvedMode === 'cn' || resolvedMode === 'fusion') {
    if (!base.capitalFlow || typeof base.capitalFlow !== 'object') {
      base.capitalFlow = await getCnCapitalFlowDashboardCached({
        force: false,
        timeoutMs: 9000,
        allowStale: true
      });
    }
  } else if (!base.capitalFlow || typeof base.capitalFlow !== 'object') {
    base.capitalFlow = {
      ok: false,
      updatedAt: new Date().toISOString(),
      tradeDate: null,
      institution: { ok: false, topStocks: [] },
      hotMoney: { ok: false, groups: [], focusSeats: [] },
      sectorFlow: { leaders: [], mainLeaderStocks: [] },
      futures: { ok: false, contracts: [] },
      summary: '当前模式无 A 股资金 / 期指模块',
      drivers: []
    };
  }

  base.newsMeta = {
    ...(base.newsMeta || {}),
    sourceMode: base.newsMeta?.sourceMode || normalizeOpenClawNewsSourceMode(store.openclaw?.newsSourceMode),
    count: Math.max(Number(base.newsMeta?.count || 0), countNewsDigestItems(base.news || [])),
    warning: base.newsMeta?.warning || '实时总览超时，已回退到最新真实快照',
    error: null
  };

  return base;
}

function normalizeMarketHubCachedPayload(mode, payload) {
  if (!payload || typeof payload !== 'object') return null;
  const resolvedMode = normalizeMarketMode(payload.mode || mode || 'fusion');
  const next = {
    ...payload,
    mode: resolvedMode,
    sectors: Array.isArray(payload.sectors) ? payload.sectors : [],
    trends: Array.isArray(payload.trends) ? payload.trends : [],
    news: Array.isArray(payload.news) ? payload.news : []
  };
  const digestCount = countNewsDigestItems(next.news);
  const digestItems = next.news.flatMap(group => Array.isArray(group?.items) ? group.items : []);
  const incomingMeta = payload.newsMeta && typeof payload.newsMeta === 'object'
    ? payload.newsMeta
    : {};
  const inferredSourceMode = digestItems.some(item => /openclaw browser search/i.test(String(item?.source || '')))
    ? 'browser'
    : (incomingMeta.sourceMode || incomingMeta.source_mode || normalizeOpenClawNewsSourceMode(store.openclaw?.newsSourceMode));
  const inheritedFallbackWarning = String(incomingMeta.warning || '').trim() === '主新闻源不可用，已回退到上次新闻快照';
  const normalizedWarning = (!incomingMeta.error && digestCount > 0 && inheritedFallbackWarning)
    ? null
    : (incomingMeta.warning || (digestCount <= 0 ? 'live headlines unavailable' : null));
  next.newsMeta = {
    sourceMode: inferredSourceMode,
    count: Math.max(Number.isFinite(Number(incomingMeta.count)) ? Number(incomingMeta.count) : 0, digestCount),
    warning: normalizedWarning,
    error: incomingMeta.error || null
  };
  if (!Number.isFinite(Number(next.stream_hint_ms))) {
    next.stream_hint_ms = Number(store.marketHub?.stream?.intervalMs || MARKET_HUB_STREAM_INTERVAL_MS);
  }
  return next;
}

function getMarketHubModeCache(mode) {
  const cached = store.marketHub?.modes?.[mode] || null;
  return normalizeMarketHubCachedPayload(mode, cached);
}

async function mapWithConcurrency(items = [], limit = 3, mapper = async (item) => item) {
  const source = Array.isArray(items) ? items : [];
  const max = Math.max(1, Number(limit || 1));
  const results = new Array(source.length);
  let cursor = 0;
  async function worker() {
    while (cursor < source.length) {
      const idx = cursor++;
      results[idx] = await mapper(source[idx], idx);
    }
  }
  const workers = Array.from({ length: Math.min(max, source.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

function withTaskTimeout(task, timeoutMs = 12000, label = 'task') {
  const timeout = Math.max(1000, Number(timeoutMs || 12000));
  return Promise.race([
    Promise.resolve().then(task),
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error(`${label} timeout after ${timeout}ms`)), timeout);
    })
  ]);
}

const marketHubRefreshInFlight = new Map();

function scheduleMarketHubRefresh(mode = 'fusion', source = 'background') {
  const resolvedMode = normalizeMarketMode(mode);
  if (marketHubRefreshInFlight.has(resolvedMode)) return;
  const task = (async () => {
    try {
      await refreshMarketHubOverview(resolvedMode, { force: true, source });
    } catch {}
    marketHubRefreshInFlight.delete(resolvedMode);
  })();
  marketHubRefreshInFlight.set(resolvedMode, task);
}

function getIsoAgeMsOrNull(value) {
  if (!value) return null;
  const ts = Date.parse(value);
  if (Number.isNaN(ts)) return null;
  return Math.max(0, Date.now() - ts);
}

function upsertMarketHubCache(mode, payload) {
  if (!store.marketHub || typeof store.marketHub !== 'object') return;
  store.marketHub.activeMode = mode || store.marketHub.activeMode || 'fusion';
  store.marketHub.lastRefreshAt = new Date().toISOString();
  store.marketHub.modes[mode] = payload;
}

function marketHubPayloadRichnessScore(payload = null) {
  if (!payload || typeof payload !== 'object') return 0;
  const sectors = Array.isArray(payload.sectors) ? payload.sectors.length : 0;
  const sectorMembers = Array.isArray(payload.sectors)
    ? payload.sectors.reduce((sum, item) => sum + Number((item?.members || []).length || 0), 0)
    : 0;
  const cards = Array.isArray(payload?.snapshot?.cards) ? payload.snapshot.cards.length : 0;
  const trends = Array.isArray(payload?.trends) ? payload.trends.length : 0;
  const newsItems = countNewsDigestItems(payload.news || []);
  const macroScore = payload.macro && typeof payload.macro === 'object'
    ? (Number(Array.isArray(payload.macro?.assets) ? payload.macro.assets.length : 0) * 2 + 12)
    : 0;
  const capitalFlowScore = payload.capitalFlow && typeof payload.capitalFlow === 'object'
    ? (Number(Array.isArray(payload.capitalFlow?.sectorFlow?.leaders) ? payload.capitalFlow.sectorFlow.leaders.length : 0) * 2 + 12)
    : 0;
  return sectors * 10 + sectorMembers * 2 + cards * 12 + trends * 4 + newsItems * 3 + macroScore + capitalFlowScore;
}

function persistMarketHubFallbackCache(mode, payload, cached = null, { source = 'fallback' } = {}) {
  const resolvedMode = normalizeMarketMode(mode);
  const normalized = normalizeMarketHubCachedPayload(resolvedMode, payload);
  if (!normalized) return false;
  const current = normalizeMarketHubCachedPayload(resolvedMode, cached || getMarketHubModeCache(resolvedMode));
  const nextScore = marketHubPayloadRichnessScore(normalized);
  const currentScore = marketHubPayloadRichnessScore(current);
  const shouldPersist = !current
    || isMarketHubPayloadThin(current)
    || nextScore > currentScore
    || (!current?.updatedAt && !!normalized?.updatedAt);
  if (!shouldPersist) return false;
  const persisted = {
    ...(current || {}),
    ...normalized,
    mode: resolvedMode,
    updatedAt: normalized.updatedAt || new Date().toISOString(),
    source: normalized.source || source,
    stream_hint_ms: Number(normalized.stream_hint_ms || store.marketHub?.stream?.intervalMs || MARKET_HUB_STREAM_INTERVAL_MS)
  };
  upsertMarketHubCache(resolvedMode, persisted);
  saveStore();
  return true;
}

function appendModeMarketPulseLog(mode, payload = {}) {
  const resolvedMode = normalizeMarketMode(mode);
  if (!LEGACY_MARKET_MODES.includes(resolvedMode) || resolvedMode === 'fusion') return;
  const workspace = getLegacyModeWorkspace(resolvedMode);
  const sim = workspace.simulator || {};
  if (!Array.isArray(sim.marketLogs)) sim.marketLogs = [];
  if (!sim.marketPulse || typeof sim.marketPulse !== 'object') {
    sim.marketPulse = { lastLoggedAt: null, lastDigest: null };
  }
  const topSector = (payload?.sectors || []).find(item => Number.isFinite(Number(item?.change_pct)));
  const cards = Array.isArray(payload?.snapshot?.cards) ? payload.snapshot.cards : [];
  const avgMove = avg(
    cards
      .map(item => Number(item?.change_pct))
      .filter(value => Number.isFinite(value))
  );
  const summary = String(payload?.report?.summary || payload?.quant?.suggestion || '市场快照更新').trim();
  const digest = [
    resolvedMode,
    topSector?.name || '-',
    Number.isFinite(Number(topSector?.change_pct)) ? Number(topSector.change_pct).toFixed(2) : '-',
    Number.isFinite(Number(avgMove)) ? Number(avgMove).toFixed(2) : '-',
    summary.slice(0, 72)
  ].join('|');
  const nowMs = Date.now();
  const lastLoggedMs = Date.parse(sim.marketPulse.lastLoggedAt || 0);
  const minIntervalMs = 20 * 60 * 1000;
  if (sim.marketPulse.lastDigest === digest) return;
  if (Number.isFinite(lastLoggedMs) && lastLoggedMs > 0 && nowMs - lastLoggedMs < minIntervalMs) return;
  const line = `${MARKET_HUB_MODE_DEFS[resolvedMode]?.label || resolvedMode} ｜ 指数均值 ${Number.isFinite(Number(avgMove)) ? `${Number(avgMove).toFixed(2)}%` : '-'} ｜ ${topSector ? `${topSector.name} ${Number(topSector.change_pct || 0).toFixed(2)}%` : '板块待确认'} ｜ ${summary}`;
  const nowIso = new Date(nowMs).toISOString();
  sim.marketLogs.unshift({
    id: nowMs + Math.floor(Math.random() * 1000),
    text: line,
    time: nowIso,
    source: 'market-hub'
  });
  sim.marketLogs = sim.marketLogs.slice(0, 300);
  sim.marketPulse.lastLoggedAt = nowIso;
  sim.marketPulse.lastDigest = digest;
  workspace.updatedAt = nowIso;
  if (resolvedMode === 'cn') syncLegacyRootWorkspace('cn');
}

function buildAkshareRowsIndex(items = []) {
  const map = new Map();
  for (const item of items || []) {
    if (!item) continue;
    if (item.id) map.set(String(item.id).toLowerCase(), item);
    if (item.code) map.set(String(item.code).toLowerCase(), item);
    if (item.label) map.set(String(item.label).toLowerCase(), item);
  }
  return map;
}

function buildRepresentativeTag(mode) {
  if (mode === 'cn') return '沪深A';
  if (mode === 'hk') return '港股';
  if (mode === 'jp') return '日股';
  if (mode === 'kr') return '韩股';
  return '融合';
}

function formatMarketOpenStatus(mode) {
  const now = new Date();
  const day = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Shanghai' }));
  const weekday = day.getDay();
  if (weekday === 0 || weekday === 6) return '休市';
  if (mode === 'cn') return isCnMarketOpen(now) ? '交易中' : '非交易时段';
  return '观察中';
}

function countBreadth(items = []) {
  const values = items.map(item => Number(item.change_pct)).filter(Number.isFinite);
  return {
    up: values.filter(value => value > 0).length,
    down: values.filter(value => value < 0).length,
    flat: values.filter(value => value === 0).length
  };
}

function scoreNarrativeText(text = '') {
  const source = String(text || '').toLowerCase();
  let score = 0;
  const positives = ['上涨', '修复', '扩产', 'buyback', 'upgrade', 'record', '增长', '超预期', '放量', 'rebound', 'support'];
  const negatives = ['下跌', 'warning', 'downgrade', 'pressure', '裁员', '诉讼', '关税', '制裁', '回落', '疲软', 'miss'];
  for (const token of positives) {
    if (source.includes(token)) score += 8;
  }
  for (const token of negatives) {
    if (source.includes(token)) score -= 8;
  }
  return clamp(score, -40, 40);
}

function mapHeadlineSector(text = '') {
  const input = String(text || '').toLowerCase();
  for (const [sector, keywords] of Object.entries(MARKET_HUB_NEWS_KEYWORDS)) {
    if (keywords.some(keyword => input.includes(String(keyword).toLowerCase()))) {
      return sector;
    }
  }
  return '市场总览';
}

function buildJokeLine(point, tone = 'neutral') {
  if (tone === 'positive') return `${point}。段子版：资金今天像赶早高峰，挤是挤了点，但方向至少没错。`;
  if (tone === 'negative') return `${point}。段子版：市场嘴上说冷静，手上已经把风险按钮按出火星子了。`;
  return `${point}。段子版：盘面表情管理还行，但情绪波动已经写在成交额脸上了。`;
}

const allTickHub = {
  socket: null,
  connected: false,
  connecting: false,
  lastError: null,
  lastMessageAt: null,
  heartbeat: null,
  subscriptions: new Set(),
  quotes: {}
};
const hotQuoteHub = {
  modes: {},
  lastWarmAt: null,
  lastError: null
};

function parseAllTickRows(payload = {}) {
  const rows = [];
  const buckets = [];
  if (Array.isArray(payload.data)) buckets.push(...payload.data);
  if (payload.data && typeof payload.data === 'object') buckets.push(payload.data);
  if (Array.isArray(payload.tick_list)) buckets.push(...payload.tick_list);
  if (Array.isArray(payload?.data?.tick_list)) buckets.push(...payload.data.tick_list);
  for (const item of buckets) {
    if (!item || typeof item !== 'object') continue;
    const symbol = normalizeAllTickSymbol(item.code || item.symbol || item.market_code || item.instrument || '');
    const price = Number(item.price ?? item.last_price ?? item.lastPrice ?? item.p);
    if (!symbol || !Number.isFinite(price)) continue;
    const prevClose = Number(item.prev_close ?? item.pre_close ?? item.prevClose ?? item.pc);
    rows.push({
      symbol,
      price,
      prevClose: Number.isFinite(prevClose) ? prevClose : null,
      changePct: Number.isFinite(prevClose) ? pctFromValues(price, prevClose) : null,
      updatedAt: new Date().toISOString()
    });
  }
  return rows;
}

function sendAllTickHeartbeat() {
  if (!allTickHub.socket || allTickHub.socket.readyState !== WebSocket.OPEN) return;
  allTickHub.socket.send(JSON.stringify({ cmd_id: 22000, seq_id: Date.now() % 100000, data: {} }));
}

function subscribeAllTickSymbols(symbols = []) {
  const freshSymbols = [...new Set(symbols.map(normalizeAllTickSymbol).filter(Boolean))];
  if (!freshSymbols.length) return;
  for (const symbol of freshSymbols) allTickHub.subscriptions.add(symbol);
  if (!allTickHub.socket || allTickHub.socket.readyState !== WebSocket.OPEN) return;
  const symbolList = [...allTickHub.subscriptions].map(code => ({ code, depth_level: 1 }));
  allTickHub.socket.send(JSON.stringify({
    cmd_id: 22002,
    seq_id: Date.now() % 100000,
    data: { symbol_list: symbolList }
  }));
}

let allTickClosed = false, allTickReconnect;
function ensureAllTickConnection(symbols = []) {
  if (allTickClosed) return;
  const token = String(process.env.ALLTICK_TOKEN || '').trim();
  if (!token || typeof WebSocket !== 'function') return;
  subscribeAllTickSymbols(symbols);
  if (allTickHub.socket && allTickHub.socket.readyState === WebSocket.OPEN) return;
  if (allTickHub.connecting) return;
  allTickHub.connecting = true;
  const ws = new WebSocket(`${ALLTICK_WS_URL}?token=${encodeURIComponent(token)}`);
  allTickHub.socket = ws;

  ws.addEventListener('open', () => {
    if (allTickClosed || ws !== allTickHub.socket) return ws.close();
    allTickHub.connected = true;
    allTickHub.connecting = false;
    allTickHub.lastError = null;
    subscribeAllTickSymbols([...allTickHub.subscriptions]);
    clearInterval(allTickHub.heartbeat);
    allTickHub.heartbeat = setInterval(sendAllTickHeartbeat, 20000);
  });

  ws.addEventListener('message', (event) => {
    try {
      const payload = JSON.parse(String(event.data || '{}'));
      const rows = parseAllTickRows(payload);
      for (const row of rows) {
        allTickHub.quotes[row.symbol] = row;
      }
      allTickHub.lastMessageAt = new Date().toISOString();
    } catch (error) {
      allTickHub.lastError = error.message;
    }
  });

  ws.addEventListener('error', () => {
    allTickHub.connected = false;
    allTickHub.connecting = false;
    allTickHub.lastError = 'alltick websocket error';
  });

  ws.addEventListener('close', () => {
    if (allTickClosed || ws !== allTickHub.socket) return;
    allTickHub.connected = false;
    allTickHub.connecting = false;
    clearInterval(allTickHub.heartbeat);
    allTickHub.heartbeat = null;
    clearTimeout(allTickReconnect);
    allTickReconnect = setTimeout(() => ensureAllTickConnection([...allTickHub.subscriptions]), 4000);
  });
}

function getAllTickQuote(symbol) {
  const normalized = normalizeAllTickSymbol(symbol);
  if (!normalized) return null;
  const row = allTickHub.quotes[normalized];
  if (!row) return null;
  const ageMs = getIsoAgeMsOrNull(row.updatedAt);
  if (ageMs == null || ageMs > 30000) return null;
  return row;
}

function ensureHotQuoteMode(mode = 'cn') {
  const resolvedMode = normalizeMarketMode(mode);
  if (!hotQuoteHub.modes[resolvedMode]) {
    hotQuoteHub.modes[resolvedMode] = {
      symbols: {},
      lastWarmAt: null,
      lastSuccessAt: null,
      lastError: null,
      lastUniverse: []
    };
  }
  return hotQuoteHub.modes[resolvedMode];
}

function hotQuoteFreshWindowMs(mode = 'cn') {
  const resolvedMode = normalizeMarketMode(mode);
  if (resolvedMode === 'cn') return 5000;
  if (resolvedMode === 'fusion') return 7000;
  return 10000;
}

function classifyFreshness(ageMs, mode = 'cn') {
  const freshMs = hotQuoteFreshWindowMs(mode);
  if (ageMs == null) return 'missing';
  if (ageMs <= freshMs) return 'live';
  if (ageMs <= freshMs * 3) return 'warm';
  return 'stale';
}

function updateHotQuote(mode, symbol, quote = {}) {
  const resolvedMode = normalizeMarketMode(mode);
  const normalized = normalizeLegacyCode(resolvedMode, symbol);
  if (!normalized) return null;
  const bucket = ensureHotQuoteMode(resolvedMode);
  bucket.symbols[normalized] = {
    mode: resolvedMode,
    symbol: normalized,
    name: quote.name || quote.display_name || normalized,
    price: Number(quote.price || 0),
    changePct: Number(quote.changePct ?? quote.change_pct ?? 0),
    prevClose: Number(quote.prevClose ?? quote.prev_close ?? 0) || null,
    source: quote.source || 'unknown',
    provider: quote.provider || quote.source || 'unknown',
    stale: !!quote.stale,
    updatedAt: quote.updatedAt || new Date().toISOString(),
    meta: quote.meta || {}
  };
  return bucket.symbols[normalized];
}

function getHotQuote(mode, symbol, maxAgeMs = hotQuoteFreshWindowMs(mode)) {
  const resolvedMode = normalizeMarketMode(mode);
  const normalized = normalizeLegacyCode(resolvedMode, symbol);
  const bucket = ensureHotQuoteMode(resolvedMode);
  const row = bucket.symbols[normalized];
  if (!row) return null;
  const ageMs = getIsoAgeMsOrNull(row.updatedAt);
  if (ageMs == null || ageMs > maxAgeMs) return null;
  return { ...row, ageMs, freshness: classifyFreshness(ageMs, resolvedMode) };
}

function trackRealtimeSymbol(mode = 'cn', symbol = '', source = 'manual') {
  const resolvedMode = normalizeMarketMode(mode);
  const trackedMode = inferWorkspaceMode(resolvedMode, symbol);
  const normalized = normalizeLegacyCode(trackedMode, symbol);
  if (!normalized) return null;
  const bucket = ensureHotQuoteMode(resolvedMode);
  if (!Array.isArray(bucket.lastUniverse)) bucket.lastUniverse = [];
  const exists = bucket.lastUniverse.some(item => `${normalizeMarketMode(item.mode || resolvedMode)}:${normalizeLegacyCode(item.mode || resolvedMode, item.symbol)}` === `${trackedMode}:${normalized}`);
  if (!exists) bucket.lastUniverse.unshift({ mode: trackedMode, symbol: normalized, source });
  bucket.lastUniverse = bucket.lastUniverse
    .filter(item => item && item.symbol)
    .slice(0, resolvedMode === 'fusion' ? 18 : 12);
  return { mode: trackedMode, symbol: normalized, source };
}

function buildRealtimeTrackList(mode = 'cn') {
  const resolvedMode = normalizeMarketMode(mode);
  const items = [];
  const pushSymbol = (symbol, source = 'manual') => {
    const market = inferWorkspaceMode(resolvedMode, symbol);
    const normalized = normalizeLegacyCode(market, symbol);
    if (!normalized) return;
    items.push({ mode: market, symbol: normalized, source });
  };
  if (resolvedMode === 'fusion') {
    for (const childMode of ['cn', 'hk', 'jp', 'kr']) {
      buildRealtimeTrackList(childMode).slice(0, 4).forEach(item => items.push(item));
    }
  } else {
    const workspace = getLegacyModeWorkspace(resolvedMode);
    (workspace.watchlist || []).slice(0, 8).forEach(symbol => pushSymbol(symbol, 'watchlist'));
    Object.keys(workspace.simulator?.holdings || {}).slice(0, 6).forEach(symbol => pushSymbol(symbol, 'holding'));
    (workspace.simulator?.planPool || []).slice(0, 6).forEach(item => pushSymbol(item.code, 'plan'));
    (ensureMarketHubAlertMode(resolvedMode).customRules || []).slice(0, 6).forEach(item => pushSymbol(item.code, 'custom-alert'));
    const strategyTarget = store.marketHub?.strategyLab?.[resolvedMode]?.executionBridge?.target?.code || null;
    if (strategyTarget) pushSymbol(strategyTarget, 'strategy-target');
    (ensureStrategyOpsMode(resolvedMode).history || []).slice(0, 4).forEach(item => pushSymbol(item.code, 'strategy-history'));
    (MARKET_HUB_MODE_DEFS[resolvedMode]?.primaries || []).forEach(item => pushSymbol(item.yahoo || item.alltick || item.code || item.id, 'primary'));
    (MARKET_HUB_PROXY_BOARDS[resolvedMode] || []).flatMap(group => (group.members || []).slice(0, 2)).forEach(item => pushSymbol(item.yahoo || item.alltick || item.code || item.label, 'proxy'));
  }
  const cachedUniverse = store.marketHub?.modes?.[resolvedMode]?.workspace?.universe || [];
  cachedUniverse.slice(0, 8).forEach(item => pushSymbol(item.symbol, 'workspace'));
  const seen = new Set();
  return items.filter(item => {
    const key = `${item.mode}:${item.symbol}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, resolvedMode === 'fusion' ? 18 : 12);
}

async function fetchRealtimeQuote(mode, symbol) {
  const resolvedMode = normalizeMarketMode(mode);
  const normalized = normalizeLegacyCode(resolvedMode, symbol);
  if (!normalized) throw new Error('symbol required');
  if (resolvedMode === 'cn') {
    const data = await getStockData(normalized);
    return updateHotQuote('cn', normalized, {
      name: data.quote?.name || normalized,
      price: data.quote?.price || 0,
      changePct: data.quote?.changePct || 0,
      source: data.stale ? 'cn-cache' : 'cn-quote',
      provider: 'cn-quote',
      stale: !!data.stale,
      updatedAt: new Date().toISOString(),
      meta: { amplitude: data.quote?.amplitude || null, turnover: data.quote?.turnover || null }
    });
  }
  const quote = await fetchMarketHubSymbolQuote(resolvedMode, normalized);
  return updateHotQuote(resolvedMode, normalized, {
    name: quote.display_name || normalized,
    price: quote.price || 0,
    changePct: quote.change_pct || 0,
    source: quote.source || 'yahoo',
    provider: quote.source || 'yahoo',
    stale: false,
    updatedAt: new Date().toISOString()
  });
}

async function refreshRealtimeHotCache(mode = 'cn', { force = false } = {}) {
  const resolvedMode = normalizeMarketMode(mode);
  const bucket = ensureHotQuoteMode(resolvedMode);
  const ageMs = getIsoAgeMsOrNull(bucket.lastWarmAt);
  const refreshMs = resolvedMode === 'cn' ? 3000 : (resolvedMode === 'fusion' ? 5000 : 6000);
  if (!force && ageMs != null && ageMs < refreshMs) return bucket;
  const universe = buildRealtimeTrackList(resolvedMode);
  bucket.lastUniverse = universe;
  const tasks = universe.map(item => fetchRealtimeQuote(item.mode, item.symbol));
  const settled = await Promise.allSettled(tasks);
  const now = new Date().toISOString();
  let success = 0;
  let errors = 0;
  let lastError = null;
  settled.forEach(result => {
    if (result.status === 'fulfilled') success += 1;
    else {
      errors += 1;
      lastError = result.reason?.message || String(result.reason || 'unknown');
    }
  });
  bucket.lastWarmAt = now;
  bucket.lastSuccessAt = success > 0 ? now : bucket.lastSuccessAt;
  bucket.lastError = lastError;
  hotQuoteHub.lastWarmAt = now;
  hotQuoteHub.lastError = lastError;
  bucket.stats = { tracked: universe.length, success, errors };
  const telemetry = buildRealtimeTelemetry(resolvedMode);
  appendHistoricalSnapshot('realtime-hot', resolvedMode, telemetry, {
    source: force ? 'force-refresh' : 'telemetry-loop',
    capturedAt: now,
    minIntervalMs: force ? 0 : 30 * 1000,
    dedupeKey: `${telemetry.lastWarmAt}:${telemetry.liveCount}:${telemetry.staleCount}:${telemetry.missingCount}`
  });
  return bucket;
}

function buildRealtimeTelemetry(mode = 'cn') {
  const resolvedMode = normalizeMarketMode(mode);
  const bucket = ensureHotQuoteMode(resolvedMode);
  const symbols = (bucket.lastUniverse || []).map(item => {
    const resolvedItemMode = normalizeMarketMode(item.mode || resolvedMode);
    const row = resolvedMode === 'fusion'
      ? getHotQuote(resolvedItemMode, item.symbol, hotQuoteFreshWindowMs(resolvedItemMode) * 4) || ensureHotQuoteMode(resolvedItemMode).symbols[normalizeLegacyCode(resolvedItemMode, item.symbol)]
      : getHotQuote(resolvedItemMode, item.symbol, hotQuoteFreshWindowMs(resolvedItemMode) * 4) || bucket.symbols[normalizeLegacyCode(resolvedItemMode, item.symbol)];
    const ageMs = getIsoAgeMsOrNull(row?.updatedAt);
    return {
      symbol: item.symbol,
      mode: resolvedItemMode,
      name: row?.name || item.symbol,
      source: row?.source || item.source || 'missing',
      ageMs,
      freshness: classifyFreshness(ageMs, resolvedItemMode),
      updatedAt: row?.updatedAt || null,
      price: row?.price ?? null,
      changePct: row?.changePct ?? null
    };
  }).sort((a, b) => Number(a.ageMs ?? 999999) - Number(b.ageMs ?? 999999));
  const counts = { live: 0, warm: 0, stale: 0, missing: 0 };
  const providers = {};
  symbols.forEach(item => {
    counts[item.freshness] = Number(counts[item.freshness] || 0) + 1;
    providers[item.source || 'unknown'] = Number(providers[item.source || 'unknown'] || 0) + 1;
  });
  const liveCount = Number(counts.live || 0);
  const warmCount = Number(counts.warm || 0);
  const staleCount = Number(counts.stale || 0);
  const missingCount = Number(counts.missing || 0);
  const coverageCount = symbols.length - missingCount;
  const worstAgeMs = symbols.length ? Math.max(...symbols.map(item => Number(item.ageMs || 0))) : null;
  return {
    mode: resolvedMode,
    targetFreshMs: hotQuoteFreshWindowMs(resolvedMode),
    trackedCount: (bucket.lastUniverse || []).length,
    coverageCount,
    liveCount,
    warmCount,
    staleCount,
    missingCount,
    freshness: counts,
    worstAgeMs,
    lastWarmAt: bucket.lastWarmAt,
    lastSuccessAt: bucket.lastSuccessAt,
    lastError: bucket.lastError,
    providers,
    streamConnected: !!allTickHub.connected,
    alltickLastMessageAt: allTickHub.lastMessageAt,
    symbols: symbols.slice(0, 10)
  };
}

function runPythonScript(scriptPath, args = [], payload = {}, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    const child = spawn(PYTHON_EXE, [scriptPath, ...args], {
      cwd: ROOT_DIR,
      env: {
        ...process.env,
        PYTHONIOENCODING: 'utf-8',
        PYTHONUTF8: '1',
        PYTHONPATH: path.join(ROOT_DIR, 'src') + (process.env.PYTHONPATH ? path.delimiter + process.env.PYTHONPATH : '')
      }
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`python task timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on('data', chunk => { stdout += chunk.toString(); });
    child.stderr.on('data', chunk => { stderr += chunk.toString(); });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const raw = stdout.trim();
      if (code !== 0) {
        return reject(new Error(stderr.trim() || raw || `python exited with ${code}`));
      }
      try {
        resolve(JSON.parse(raw || '{}'));
      } catch (error) {
        reject(new Error(`python returned invalid JSON: ${error.message}`));
      }
    });
    child.stdin.write(JSON.stringify(payload));
    child.stdin.end();
  });
}

async function runAkshareBridge(action, payload = {}) {
  if (!fs.existsSync(AKSHARE_BRIDGE_PATH)) {
    throw new Error('akshare bridge missing');
  }
  return runPythonScript(AKSHARE_BRIDGE_PATH, [action], payload, 12000);
}

async function fetchYahooChart(symbol, { interval = '5m', range = '5d' } = {}) {
  const normalized = normalizeYahooSymbol(symbol);
  const attempts = [
    { interval, range },
    { interval: '1d', range: '6mo' },
    { interval: '1d', range: '1mo' }
  ];
  let lastError = null;
  for (const attempt of attempts) {
    try {
      const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(normalized)}?interval=${attempt.interval}&range=${attempt.range}`;
      const json = await fetchJson(url);
      const result = json?.chart?.result?.[0];
      if (result) return result;
      lastError = new Error(`yahoo chart missing for ${normalized}`);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error(`yahoo chart missing for ${normalized}`);
}

function buildTrendPointsFromYahoo(result) {
  const timestamps = result?.timestamp || [];
  const closes = result?.indicators?.quote?.[0]?.close || [];
  const points = [];
  for (let i = 0; i < timestamps.length; i += 1) {
    const price = Number(closes[i]);
    if (!Number.isFinite(price) || price <= 0) continue;
    points.push({
      time: new Date(Number(timestamps[i]) * 1000).toISOString(),
      value: Number(price.toFixed(3))
    });
  }
  return points.slice(-120);
}

async function fetchUnifiedInstrument(entry, { interval = '5m', range = '5d' } = {}) {
  const yahooSymbol = normalizeYahooSymbol(entry.yahoo || entry.symbol || entry.code || '');
  const result = await fetchYahooChart(yahooSymbol, { interval, range });
  const meta = result?.meta || {};
  let points = buildTrendPointsFromYahoo(result);
  const price = Number(meta.regularMarketPrice ?? points[points.length - 1]?.value ?? null);
  const prevClose = Number(meta.chartPreviousClose ?? meta.previousClose ?? null);
  const live = entry.alltick ? getAllTickQuote(entry.alltick) : null;
  const finalPrice = Number.isFinite(live?.price) ? live.price : price;
  const finalPrevClose = Number.isFinite(live?.prevClose) ? live.prevClose : prevClose;
  if (Number.isFinite(live?.price) && live.price > 0) {
    const nowBucket = new Date(Math.floor(Date.now() / 10000) * 10000).toISOString();
    const last = points[points.length - 1];
    const nextValue = Number(live.price.toFixed(3));
    if (!last || String(last.time) !== nowBucket) {
      points.push({ time: nowBucket, value: nextValue });
    } else {
      last.value = nextValue;
    }
  }
  points = points
    .filter(item => Number.isFinite(Number(item?.value)) && Number(item?.value) > 0 && item?.time)
    .slice(-240);
  return {
    id: entry.id,
    label: entry.label,
    symbol: yahooSymbol,
    realtime_symbol: entry.alltick || null,
    source: live ? 'alltick+yahoo' : 'yahoo',
    price: Number.isFinite(finalPrice) ? Number(finalPrice.toFixed(3)) : null,
    prev_close: Number.isFinite(finalPrevClose) ? Number(finalPrevClose.toFixed(3)) : null,
    change_pct: live?.changePct ?? pctFromValues(finalPrice, finalPrevClose),
    change_amount: Number.isFinite(finalPrice) && Number.isFinite(finalPrevClose) ? Number((finalPrice - finalPrevClose).toFixed(3)) : null,
    points
  };
}

function extractCnCode(input = '') {
  const match = String(input || '').toUpperCase().match(/(\d{6})/);
  return match ? match[1] : '';
}

async function fetchCnBulkQuotes(symbols = [], timeoutMs = 10000) {
  const codes = [...new Set((symbols || []).map(extractCnCode).filter(code => /^\d{6}$/.test(code)))];
  if (!codes.length) return new Map();
  const secids = codes.map(code => toSecId(code)).filter(Boolean);
  if (!secids.length) return new Map();
  const url = `https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&invt=2&fields=f12,f14,f2,f3,f4,f5,f6,f8,f15,f16,f17,f18,f20,f21&secids=${secids.join(',')}`;
  const payload = await fetchJson(url, timeoutMs);
  const rows = Array.isArray(payload?.data?.diff) ? payload.data.diff : [];
  const map = new Map();
  const updatedAt = new Date().toISOString();
  for (const row of rows) {
    const code = extractCnCode(row?.f12);
    const price = Number(row?.f2);
    const changePct = Number(row?.f3);
    if (!code || !Number.isFinite(price) || !Number.isFinite(changePct)) continue;
    const prevClose = Number(row?.f18);
    const name = String(row?.f14 || code).replace(/\s+/g, '').trim() || code;
    const quote = {
      code,
      name,
      price: Number(price),
      changePct: Number(changePct),
      changeAmount: Number.isFinite(Number(row?.f4)) ? Number(row.f4) : null,
      prevClose: Number.isFinite(prevClose) ? Number(prevClose) : null,
      turnover: Number.isFinite(Number(row?.f8)) ? Number(row.f8) : null,
      totalMarketCap: Number.isFinite(Number(row?.f20)) ? Number(row.f20) : null,
      floatMarketCap: Number.isFinite(Number(row?.f21)) ? Number(row.f21) : null,
      source: 'cn-bulk'
    };
    map.set(code, quote);
    updateHotQuote('cn', code, {
      name,
      price: quote.price,
      changePct: quote.changePct,
      prevClose: quote.prevClose,
      source: 'cn-bulk',
      provider: 'cn-bulk',
      stale: false,
      updatedAt,
      meta: {
        turnover: quote.turnover,
        totalMarketCap: quote.totalMarketCap,
        floatMarketCap: quote.floatMarketCap
      }
    });
  }
  return map;
}

function buildCnProxySectorsFromQuotes(groups = [], quoteMap = new Map()) {
  return (groups || [])
    .map(group => {
      const valid = (group.members || []).map(member => {
        const code = extractCnCode(member?.yahoo || member?.symbol || member?.code || member?.id || member?.label);
        if (!code) return null;
        const direct = quoteMap.get(code) || null;
        const hot = direct
          ? null
          : getHotQuote('cn', code, hotQuoteFreshWindowMs('cn') * 8) || ensureHotQuoteMode('cn').symbols[code];
        const price = Number(direct?.price ?? hot?.price);
        const changePct = Number(direct?.changePct ?? hot?.changePct);
        if (!Number.isFinite(price) || !Number.isFinite(changePct)) return null;
        return {
          label: member?.label || direct?.name || hot?.name || code,
          symbol: member?.yahoo || `${code}.${code.startsWith('6') || code.startsWith('9') ? 'SS' : 'SZ'}`,
          realtime_symbol: member?.alltick || null,
          price: Number(price),
          change_pct: Number(changePct)
        };
      }).filter(Boolean);
      if (!valid.length) return null;
      const changePct = avg(valid.map(item => Number(item.change_pct)));
      const leader = [...valid].sort((a, b) => Number(b.change_pct) - Number(a.change_pct))[0];
      return {
        name: group.name,
        change_pct: Number.isFinite(changePct) ? Number(changePct.toFixed(2)) : null,
        leader: leader ? `${leader.label} ${leader.change_pct > 0 ? '+' : ''}${Number(leader.change_pct).toFixed(2)}%` : '',
        members: valid,
        source: 'cn-bulk',
        coverage: {
          available: valid.length,
          total: Number(group.members?.length || 0)
        }
      };
    })
    .filter(Boolean)
    .sort((a, b) => Number(b.change_pct || -999) - Number(a.change_pct || -999));
}

async function buildCnPrimaryCardsFromBulkQuotes(timeoutMs = 9000) {
  const primaries = MARKET_HUB_MODE_DEFS.cn.primaries || [];
  const quoteMap = await fetchCnBulkQuotes(primaries.map(item => item.yahoo || item.id || item.label), timeoutMs);
  return primaries.map(item => {
    const code = extractCnCode(item.yahoo || item.id || item.label);
    if (!code) return null;
    const direct = quoteMap.get(code) || null;
    const hot = direct
      ? null
      : getHotQuote('cn', code, hotQuoteFreshWindowMs('cn') * 8) || ensureHotQuoteMode('cn').symbols[code];
    const price = Number(direct?.price ?? hot?.price);
    const changePct = Number(direct?.changePct ?? hot?.changePct);
    if (!Number.isFinite(price) || !Number.isFinite(changePct)) return null;
    const prevClose = Number(direct?.prevClose ?? hot?.prevClose);
    return {
      id: item.id || code,
      name: item.label || direct?.name || hot?.name || code,
      market: 'CN',
      price: Number(price),
      change_pct: Number(changePct),
      change_amount: Number.isFinite(Number(direct?.changeAmount))
        ? Number(direct.changeAmount)
        : (Number.isFinite(prevClose) ? Number((price - prevClose).toFixed(2)) : null)
    };
  }).filter(Boolean);
}

async function buildModePrimaryCardsFromQuotes(mode, timeoutMs = 8000) {
  const resolvedMode = normalizeMarketMode(mode);
  const primaries = MARKET_HUB_MODE_DEFS[resolvedMode]?.primaries || [];
  if (!primaries.length) return [];
  const bridgeTimeout = Math.max(4500, Math.min(10000, timeoutMs - 1000));
  const bridgePromise = ['hk', 'jp', 'kr'].includes(resolvedMode)
    ? withTaskTimeout(
      () => buildModePrimaryCardsFromOpenClawBridge(resolvedMode, bridgeTimeout),
      Math.max(5500, Math.min(11000, timeoutMs + 500)),
      `fallback_openclaw_primary_${resolvedMode}`
    ).catch(() => [])
    : Promise.resolve([]);
  const rowsPromise = Promise.all(primaries.map(item => withTaskTimeout(
    () => fetchUnifiedInstrument(item),
    timeoutMs,
    `fallback_primary_${resolvedMode}_${item.id || item.label || item.yahoo || 'unknown'}`
  ).catch(() => null)));
  if (resolvedMode === 'kr') {
    const bridgeCards = await bridgePromise;
    if (bridgeCards.length) {
      return mergeMarketHubCards([
        bridgeCards,
        buildModeCardsFromOpenClawSnapshot(resolvedMode, 3),
        buildModeCardsFromHotCache(resolvedMode, 3)
      ], 3);
    }
  }
  const rows = await rowsPromise;
  const liveCards = buildModeCardsFromInstruments(rows.filter(Boolean), resolvedMode.toUpperCase());
  if (liveCards.length >= 2) return mergeMarketHubCards([liveCards], 3);
  const bridgeCards = await bridgePromise;
  return mergeMarketHubCards([
    liveCards,
    bridgeCards,
    buildModeCardsFromOpenClawSnapshot(resolvedMode, 3),
    buildModeCardsFromHotCache(resolvedMode, 3)
  ], 3);
}

async function buildProxySectorBoards(mode) {
  const groups = MARKET_HUB_PROXY_BOARDS[mode] || (mode === 'cn' ? (MARKET_HUB_STRATEGY_BOARDS.cn || []) : []);
  if (!groups.length) return [];
  const alltickSymbols = groups.flatMap(group => group.members.map(member => member.alltick).filter(Boolean));
  ensureAllTickConnection(alltickSymbols);
  let cnBulkSectors = [];
  if (mode === 'cn') {
    const bulkSymbols = groups.flatMap(group => group.members.map(member => member?.yahoo || member?.symbol || member?.code || member?.label).filter(Boolean));
    const quoteMap = await withTaskTimeout(
      () => fetchCnBulkQuotes(bulkSymbols, 10000),
      11000,
      'cn_proxy_bulk_quotes'
    ).catch(() => new Map());
    cnBulkSectors = buildCnProxySectorsFromQuotes(groups, quoteMap);
    if (cnBulkSectors.length >= Math.min(groups.length, 8)) return cnBulkSectors;
  }
  const sectors = await Promise.all(groups.map(async (group) => {
    const fetchMember = async (member) => {
      if (mode === 'cn') {
        const rawSymbol = String(member?.yahoo || member?.symbol || '').toUpperCase();
        const codeMatch = rawSymbol.match(/(\d{6})/);
        if (codeMatch) {
          const code = codeMatch[1];
          const quote = await withTaskTimeout(
            () => getLegacyQuoteSnapshot('cn', code),
            9000,
            `cn_proxy_quote_${group.name}_${member.label}`
          ).catch(() => null);
          if (quote && Number.isFinite(Number(quote.price)) && Number.isFinite(Number(quote.changePct))) {
            return {
              id: code,
              label: member.label || code,
              symbol: rawSymbol || `${code}.SS`,
              realtime_symbol: null,
              source: quote.stale ? 'legacy-cache' : 'legacy-live',
              price: Number(quote.price),
              prev_close: null,
              change_pct: Number(quote.changePct),
              change_amount: null,
              points: []
            };
          }
        }
      }
      const normalized = normalizeLegacyCode(mode, member?.yahoo || member?.alltick || member?.code || member?.label);
      const hot = normalized
        ? (getHotQuote(mode, normalized, hotQuoteFreshWindowMs(mode) * 24) || ensureHotQuoteMode(mode).symbols[normalized])
        : null;
      const hasValidHot = hot && Number.isFinite(Number(hot?.price)) && Number.isFinite(Number(hot?.changePct));
      if (!hasValidHot && mode === 'kr') {
        const bridgeSymbol = normalizeYahooSymbol(member?.yahoo || member?.symbol || member?.code || member?.label);
        if (bridgeSymbol) {
          const bridgeQuote = await withTaskTimeout(
            () => runOpenClawBridge('quote', {
              symbol: bridgeSymbol,
              market: 'KR',
              display_name: member?.label || null
            }, 15000),
            16000,
            `proxy_sector_bridge_${mode}_${group.name}_${member.label}`
          ).catch(() => null);
          const bridgePrice = Number(bridgeQuote?.price);
          const bridgeChangePct = Number(bridgeQuote?.change_percent ?? bridgeQuote?.change_pct ?? bridgeQuote?.changePct);
          if (Number.isFinite(bridgePrice) && Number.isFinite(bridgeChangePct)) {
            const bridgePrevClose = Number(bridgeQuote?.previous_close ?? bridgeQuote?.prev_close ?? bridgeQuote?.prevClose);
            const bridgeResolved = normalized || normalizeLegacyCode(mode, bridgeQuote?.symbol || bridgeSymbol);
            if (bridgeResolved) {
              updateHotQuote(mode, bridgeResolved, {
                name: member?.label || bridgeQuote?.display_name || bridgeResolved,
                price: bridgePrice,
                changePct: bridgeChangePct,
                prevClose: Number.isFinite(bridgePrevClose) ? bridgePrevClose : null,
                source: 'openclaw-quote',
                provider: 'openclaw-quote',
                stale: false,
                updatedAt: new Date().toISOString()
              });
            }
            return {
              id: bridgeResolved || bridgeSymbol,
              label: member?.label || bridgeQuote?.display_name || bridgeResolved || bridgeSymbol,
              symbol: bridgeResolved || bridgeSymbol,
              realtime_symbol: member?.alltick || null,
              source: 'openclaw-quote',
              price: Number(bridgePrice),
              prev_close: Number.isFinite(bridgePrevClose) ? Number(bridgePrevClose) : null,
              change_pct: Number(bridgeChangePct),
              change_amount: Number.isFinite(Number(bridgeQuote?.change ?? bridgeQuote?.change_amount))
                ? Number(bridgeQuote?.change ?? bridgeQuote?.change_amount)
                : (Number.isFinite(bridgePrevClose) ? Number((bridgePrice - bridgePrevClose).toFixed(2)) : null),
              points: []
            };
          }
        }
      }
      const live = await withTaskTimeout(
        () => fetchUnifiedInstrument(member, { interval: '5m', range: '5d' }),
        mode === 'kr' ? 8000 : 12000,
        `proxy_sector_${mode}_${group.name}_${member.label}`
      ).catch(() => null);
      if (live && Number.isFinite(Number(live?.price)) && Number.isFinite(Number(live?.change_pct))) {
        return live;
      }
      if (hasValidHot) {
        return {
          id: normalized,
          label: member?.label || hot.name || normalized,
          symbol: member?.yahoo || normalized,
          realtime_symbol: member?.alltick || null,
          source: hot?.source || 'hot-cache',
          price: Number(hot.price),
          prev_close: Number.isFinite(Number(hot.prevClose)) ? Number(hot.prevClose) : null,
          change_pct: Number(hot.changePct),
          change_amount: Number.isFinite(Number(hot.prevClose))
            ? Number((Number(hot.price) - Number(hot.prevClose)).toFixed(2))
            : null,
          points: []
        };
      }
      return null;
    };
    const members = await Promise.all(
      group.members.map(member => fetchMember(member))
    );
    const valid = members.filter(item => Number.isFinite(Number(item?.price)) && Number.isFinite(Number(item?.change_pct)));
    if (!valid.length) return null;
    const changePct = avg(valid.map(item => Number(item.change_pct)));
    const leader = valid
      .sort((a, b) => Number(b.change_pct) - Number(a.change_pct))[0];
    return {
      name: group.name,
      change_pct: Number.isFinite(changePct) ? Number(changePct.toFixed(2)) : null,
      leader: leader ? `${leader.label} ${leader.change_pct > 0 ? '+' : ''}${leader.change_pct.toFixed(2)}%` : '',
      members: valid.map(item => ({
        label: item.label,
        symbol: item.symbol,
        realtime_symbol: item.realtime_symbol,
        price: item.price,
        change_pct: item.change_pct
      })),
      source: 'proxy-live',
      coverage: {
        available: valid.length,
        total: Number(group.members?.length || 0)
      }
    };
  }));
  const liveSectors = sectors
    .filter(Boolean)
    .sort((a, b) => Number(b.change_pct || -999) - Number(a.change_pct || -999));
  if (mode === 'cn' && cnBulkSectors.length) {
    return mergeSectorBoards(cnBulkSectors, liveSectors, Math.max(groups.length, 10));
  }
  return liveSectors;
}

function mergeSectorBoards(primary = [], secondary = [], targetCount = 10) {
  const picked = [];
  const seen = new Set();
  const pushUnique = (rows = []) => {
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      if (!Number.isFinite(Number(row.change_pct))) continue;
      const key = `${String(row.region || '').trim()}::${String(row.name || '').trim().toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      picked.push(row);
    }
  };
  pushUnique(primary);
  pushUnique(secondary);
  return picked
    .sort((a, b) => Number(b.change_pct || 0) - Number(a.change_pct || 0))
    .slice(0, Math.max(1, Number(targetCount || 10)));
}

function buildTrendSeriesFromInstruments(instruments = []) {
  return instruments.map(item => ({
    name: item.label,
    points: item.points || [],
    last: item.price,
    change_pct: item.change_pct
  }));
}

async function refreshMarketHubHeadlines({ force = false } = {}) {
  const ageMs = getIsoAgeMsOrNull(store.marketHub?.lastNewsAt);
  if (!force && ageMs != null && ageMs < 2 * 60 * 1000 && store.openclaw?.lastHeadlines) {
    return store.openclaw.lastHeadlines;
  }
  const countHeadlines = payload => Number(payload?.count || payload?.headlines?.length || 0);
  try {
    const configuredSourceMode = normalizeOpenClawNewsSourceMode(store.openclaw?.newsSourceMode);
    const sourceMode = configuredSourceMode === 'hybrid' ? 'browser' : configuredSourceMode;
    let scan = await withTaskTimeout(
      () => runOpenClawHeadlineScan({
        body: {
          region: 'apac',
          limit: 14,
          exchange: resolveOpenClawFilingsExchange(store.openclaw?.filingsExchange),
          sourceMode
        },
        source: 'market-hub-news',
        persistSourceMode: false
      }),
      sourceMode === 'browser' ? 10000 : 12000,
      'market_hub_news'
    );
    if (countHeadlines(scan?.headlines) <= 0 && sourceMode !== 'browser') {
      try {
        scan = await withTaskTimeout(
          () => runOpenClawHeadlineScan({
            body: {
              region: 'apac',
              limit: 14,
              exchange: resolveOpenClawFilingsExchange(store.openclaw?.filingsExchange),
              sourceMode: 'browser'
            },
            source: 'market-hub-news-browser-fallback',
            persistSourceMode: false
          }),
          10000,
          'market_hub_news_browser'
        );
      } catch {}
    }
    const headlines = scan?.headlines || { headlines: [], count: 0, source_mode: sourceMode };
    const normalized = {
      ...headlines,
      headlines: Array.isArray(headlines.headlines) ? headlines.headlines : [],
      count: countHeadlines(headlines)
    };
    const fetchedAt = new Date().toISOString();
    normalized.fetched_at = normalized.fetched_at || fetchedAt;
    const filings = Array.isArray(scan?.filings?.filings) ? scan.filings.filings : [];
    const filingHeadlines = filings.slice(0, 14).map(item => ({
      headline: item.title || item.summary || `${item.code || item.exchange || '公告'} 更新`,
      summary: item.summary || '',
      url: item.url || item.link || '',
      source: item.exchange || scan?.filings?.exchange || 'filing',
      published_at: item.noticeDate || item.published_at || item.time || new Date().toISOString()
    }));
    if (normalized.count <= 0) {
      if (filingHeadlines.length) {
        normalized.headlines = filingHeadlines;
        normalized.count = filingHeadlines.length;
        normalized.source_mode = `${normalizeOpenClawNewsSourceMode(headlines.source_mode || sourceMode)}+filings`;
        normalized.warning = 'headline feed empty, switched to exchange filings';
      }
    } else if (normalized.count < 12 && filingHeadlines.length) {
      const seen = new Set(normalized.headlines.map(item => {
        const key = `${String(item?.headline || item?.title || '').trim()}::${String(item?.url || '').trim()}`;
        return key.toLowerCase();
      }));
      for (const item of filingHeadlines) {
        const key = `${String(item?.headline || '').trim()}::${String(item?.url || '').trim()}`.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        normalized.headlines.push(item);
        if (normalized.headlines.length >= 12) break;
      }
      normalized.count = normalized.headlines.length;
      if (normalized.headlines.length > countHeadlines(headlines)) {
        normalized.source_mode = `${normalizeOpenClawNewsSourceMode(headlines.source_mode || sourceMode)}+filings`;
        normalized.warning = normalized.warning || 'headline feed sparse, supplemented with exchange filings';
      }
    }
    store.marketHub.lastNewsAt = fetchedAt;
    store.openclaw.lastNewsAt = fetchedAt;
    if (normalized.count > 0) {
      store.openclaw.lastHeadlines = normalized;
    }
    saveStore();
    if (normalized.count <= 0) {
      return { ...normalized, warning: normalized.warning || 'live headlines unavailable' };
    }
    return normalized;
  } catch (e) {
    return {
      headlines: [],
      count: 0,
      source_mode: normalizeOpenClawNewsSourceMode(store.openclaw?.newsSourceMode),
      error: String(e?.message || e || 'headline fetch failed')
    };
  }
}

function buildModeNewsDigest(mode, headlinesPayload = {}, overview = null) {
  const headlines = Array.isArray(headlinesPayload?.headlines) ? headlinesPayload.headlines : [];
  if (!headlines.length) return [];
  const regionMatcher = {
    fusion: () => true,
    cn: (text) => /china|shanghai|shenzhen|a股|沪深|上证|深成|创业板|中国/i.test(text),
    hk: (text) => /hong kong|hang seng|港股|恒生|hsi|hk/i.test(text),
    jp: (text) => /japan|tokyo|nikkei|boj|日经|日本/i.test(text),
    kr: (text) => /korea|kospi|kosdaq|韩国|韩股/i.test(text)
  }[mode] || (() => true);

  const sectorHints = [];
  (overview?.sectors || []).forEach(sector => {
    (sector?.members || []).forEach(member => {
      const tokens = [
        member?.label,
        member?.symbol,
        member?.realtime_symbol
      ]
        .filter(Boolean)
        .map(token => String(token).toLowerCase());
      for (const token of tokens) {
        if (!token) continue;
        sectorHints.push({ token, sector: sector.name });
        const shortToken = token.includes('.') ? token.split('.')[0] : token;
        if (shortToken && shortToken !== token) {
          sectorHints.push({ token: shortToken, sector: sector.name });
        }
      }
    });
  });

  const mapped = headlines
    .map(item => {
      const text = `${item.headline || ''} ${item.summary || ''}`.trim();
      const lowered = text.toLowerCase();
      const hintedSector = sectorHints.find(hint => lowered.includes(hint.token))?.sector || null;
      return {
        title: item.headline || item.title || '未命名新闻',
        summary: item.summary || '',
        url: item.url || '',
        source: item.source || item.exchange || 'feed',
        sector: hintedSector || mapHeadlineSector(text),
        sentiment: scoreNarrativeText(text),
        text
      };
    });
  let filtered = mapped.filter(item => regionMatcher(item.text));
  const targetCount = mode === 'fusion' ? 12 : 10;
  if (!filtered.length && mapped.length) {
    filtered = mapped.slice(0, Math.min(targetCount, mapped.length));
  } else if (filtered.length < Math.min(6, targetCount) && mapped.length > filtered.length) {
    const seen = new Set(filtered.map(item => `${item.title}::${item.url}`.toLowerCase()));
    for (const item of mapped) {
      const key = `${item.title}::${item.url}`.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      filtered.push(item);
      if (filtered.length >= targetCount) break;
    }
  }

  const groups = {};
  for (const item of filtered) {
    if (!groups[item.sector]) groups[item.sector] = [];
    groups[item.sector].push(item);
  }
  let groupedEntries = Object.entries(groups);
  if (groupedEntries.length < 3 && filtered.length >= 6) {
    const regroup = {};
    for (const item of filtered) {
      const sourceTag = String(item.source || 'feed').trim().split(/[\/\s|-]+/)[0] || 'feed';
      const key = item.sector === '市场总览' ? `资讯源·${sourceTag}` : item.sector;
      if (!regroup[key]) regroup[key] = [];
      regroup[key].push(item);
    }
    const regroupEntries = Object.entries(regroup);
    if (regroupEntries.length > groupedEntries.length) groupedEntries = regroupEntries;
  }

  return groupedEntries
    .map(([sector, items]) => {
      const sentiment = avg(items.map(item => item.sentiment)) || 0;
      const tone = sentiment >= 6 ? '利好' : (sentiment <= -6 ? '利空' : '中性');
      return {
        sector,
        tone,
        sentiment: Number(sentiment.toFixed(2)),
        lead: items[0]?.title || '',
        summary: items.slice(0, 3).map(item => item.title).join('；'),
        items: items.slice(0, 4)
      };
    })
    .sort((a, b) => Math.abs(b.sentiment) - Math.abs(a.sentiment))
    .slice(0, mode === 'fusion' ? 8 : 7);
}

function collectModeNewsSymbols(mode, overview = {}) {
  const resolvedMode = normalizeMarketMode(mode);
  const list = [];
  const seen = new Set();
  const push = (raw = '') => {
    let symbol = normalizeYahooSymbol(raw);
    if (!symbol && /^\d{6}$/.test(String(raw || ''))) {
      symbol = resolveCompanyNewsSymbol(resolvedMode, raw);
    }
    if (!symbol) return;
    const key = String(symbol).toUpperCase();
    if (seen.has(key)) return;
    seen.add(key);
    list.push(symbol);
  };
  (overview?.sectors || []).forEach(sector => {
    (sector?.members || []).slice(0, 1).forEach(member => {
      push(member?.symbol || member?.realtime_symbol || '');
    });
  });
  (overview?.snapshot?.leaders || []).forEach(item => {
    push(item?.symbol || item?.code || item?.realtime_symbol || '');
  });
  return list.slice(0, 8);
}

async function supplementHeadlinesForMode(mode, overview, payload = {}) {
  const headlines = Array.isArray(payload?.headlines) ? [...payload.headlines] : [];
  const targetCount = mode === 'fusion' ? 12 : 10;
  if (headlines.length >= targetCount) {
    return {
      ...payload,
      headlines,
      count: Number(payload?.count || headlines.length)
    };
  }
  const symbols = collectModeNewsSymbols(mode, overview);
  if (!symbols.length) {
    return {
      ...payload,
      headlines,
      count: Number(payload?.count || headlines.length)
    };
  }
  const sourceMode = normalizeOpenClawNewsSourceMode(payload?.source_mode || store.openclaw?.newsSourceMode || 'hybrid');
  let extra = [];
  if (!payload?.error) {
    const grouped = await mapWithConcurrency(symbols.slice(0, 4), 3, async (symbol) => {
      try {
        const data = await withTaskTimeout(
          () => runOpenClawBridge('company_news', {
            symbol,
            limit: 2,
            source_mode: sourceMode
          }),
          6000,
          `market_hub_company_news_${symbol}`
        );
        return (Array.isArray(data?.headlines) ? data.headlines : []).slice(0, 2).map(item => ({
          headline: item.headline || item.title || `${symbol} 新闻`,
          summary: item.summary || '',
          url: item.url || '',
          source: item.source || item.exchange || `company:${symbol}`,
          published_at: item.published_at || item.time || new Date().toISOString()
        }));
      } catch {
        return [];
      }
    });
    extra = grouped.flat().filter(Boolean);
  }
  let usedAnnouncementFallback = false;
  if (!extra.length && normalizeMarketMode(mode) === 'cn') {
    const cnCodes = [...new Set(symbols
      .map(symbol => {
        const match = String(symbol || '').toUpperCase().match(/(\d{6})/);
        return match ? match[1] : '';
      })
      .filter(Boolean))]
      .slice(0, 6);
    const announcementRows = await mapWithConcurrency(cnCodes, 3, async (code) => {
      try {
        const notices = await withTaskTimeout(
          () => fetchAnnouncements(code, 2),
          9000,
          `market_hub_cn_announcement_${code}`
        );
        return (Array.isArray(notices) ? notices : []).slice(0, 2).map(item => ({
          headline: item.title || `${code} 公告`,
          summary: item.summary || item.noticeDate || '',
          url: item.url || '',
          source: item.exchange || 'announcement',
          published_at: item.noticeDate || item.time || new Date().toISOString()
        }));
      } catch {
        return [];
      }
    });
    extra = announcementRows.flat().filter(Boolean);
    usedAnnouncementFallback = extra.length > 0;
  }
  if (!extra.length) {
    return {
      ...payload,
      headlines,
      count: Number(payload?.count || headlines.length)
    };
  }
  const seen = new Set(headlines.map(item => `${String(item?.headline || item?.title || '').trim()}::${String(item?.url || '').trim()}`.toLowerCase()));
  let appended = 0;
  for (const item of extra) {
    const key = `${String(item?.headline || '').trim()}::${String(item?.url || '').trim()}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    headlines.push(item);
    appended += 1;
    if (headlines.length >= targetCount) break;
  }
  return {
    ...payload,
    headlines,
    count: headlines.length,
    source_mode: appended > 0
      ? `${sourceMode}${usedAnnouncementFallback ? '+announcement' : '+company'}`
      : (payload?.source_mode || sourceMode),
    warning: appended > 0
      ? (payload?.warning || (usedAnnouncementFallback
        ? 'headline feed sparse, supplemented with exchange announcements'
        : 'headline feed sparse, supplemented with company news'))
      : (payload?.warning || null)
  };
}

function buildQuantModule(mode, snapshot, sectors, newsDigest) {
  const primaryPct = avg((snapshot?.cards || []).map(item => item.change_pct)) || 0;
  const breadth = countBreadth(sectors || []);
  const sentiment = avg((newsDigest || []).map(item => item.sentiment)) || 0;
  const breadthScore = breadth.up + breadth.down > 0 ? ((breadth.up - breadth.down) / Math.max(1, breadth.up + breadth.down)) * 20 : 0;
  const score = clamp(Math.round(50 + primaryPct * 8 + breadthScore + sentiment * 0.6), 5, 95);
  const stance = score >= 68 ? '偏多观察' : (score >= 48 ? '震荡观察' : '偏空防守');
  const triggers = [];
  triggers.push(primaryPct >= 0 ? `指数均值 ${primaryPct.toFixed(2)}%，风险偏好未转冷。` : `指数均值 ${primaryPct.toFixed(2)}%，先按防守节奏走。`);
  triggers.push(`板块宽度 ${breadth.up}:${breadth.down}，${breadth.up > breadth.down ? '主线仍在发力' : '分化压制明显'}。`);
  if (newsDigest[0]) triggers.push(`${newsDigest[0].sector} 新闻偏 ${newsDigest[0].tone}。`);
  return {
    mode,
    score,
    stance,
    breadth,
    sentiment: Number(sentiment.toFixed(2)),
    triggers,
    suggestion: score >= 68
      ? '量化模块建议：保留进攻仓，但只做主线板块的回踩确认。'
      : score >= 48
        ? '量化模块建议：仓位中性，做结构，不做情绪追涨。'
        : '量化模块建议：先收缩仓位，等宽度修复后再提速。'
  };
}

function buildModeCardsFromInstruments(instruments = [], marketTag = '') {
  return instruments.map(item => ({
    id: item.id || item.symbol || item.label,
    symbol: item.symbol || item.id || item.label,
    name: item.label,
    market: marketTag,
    price: item.price,
    change_pct: Number.isFinite(item.change_pct) ? Number(item.change_pct.toFixed(2)) : null,
    change_amount: item.change_amount
  }));
}

function buildFusionBlocks(modePayloads = {}) {
  const blocks = [
    { key: 'cn', title: '沪深A', payload: modePayloads.cn },
    { key: 'hk', title: '港股', payload: modePayloads.hk },
    { key: 'jpkr', title: '日韩', payload: { snapshot: { cards: [...(modePayloads.jp?.snapshot?.cards || []), ...(modePayloads.kr?.snapshot?.cards || [])] }, quant: { score: avg([modePayloads.jp?.quant?.score, modePayloads.kr?.quant?.score]) || null, stance: modePayloads.jp?.quant?.stance || modePayloads.kr?.quant?.stance || '-' } } }
  ];
  return blocks.map(block => {
    const cards = block.payload?.snapshot?.cards || [];
    const move = avg(cards.map(item => item.change_pct));
    const priced = cards
      .map(item => Number(item?.price))
      .filter(value => Number.isFinite(value) && value > 0);
    const referencePrice = priced.length ? Number(priced[0].toFixed(2)) : null;
    return {
      key: block.key,
      title: block.title,
      change_pct: move == null ? null : Number(move.toFixed(2)),
      quant_score: block.payload?.quant?.score || null,
      reference_price: referencePrice,
      stance: block.payload?.quant?.stance || '-',
      top_line: cards.slice(0, 3).map(item => `${item.name} ${item.change_pct > 0 ? '+' : ''}${Number(item.change_pct || 0).toFixed(2)}%`).join(' ｜ ')
    };
  });
}

function buildNarrativeTitle(mode, snapshot) {
  const label = MARKET_HUB_MODE_DEFS[mode]?.label || '市场';
  const avgPct = avg((snapshot?.cards || []).map(item => item.change_pct)) || 0;
  if (avgPct >= 0.8) return `${label}整体偏暖，结构主线继续发力`;
  if (avgPct <= -0.8) return `${label}承压回撤，防守优先于扩张`;
  return `${label}震荡分化，指数和板块都在试探方向`;
}

function buildMarketHubReport(mode, overview, newsDigest) {
  const snapshot = overview.snapshot || {};
  const sectors = overview.sectors || [];
  const topSector = sectors[0];
  const weakSector = [...sectors].sort((a, b) => Number(a.change_pct || 0) - Number(b.change_pct || 0))[0];
  const points = [];
  const avgPct = avg((snapshot.cards || []).map(item => item.change_pct)) || 0;
  const breadth = countBreadth(sectors);
  points.push({
    title: '指数节奏',
    tone: avgPct >= 0 ? 'positive' : 'negative',
    body: `${MARKET_HUB_MODE_DEFS[mode]?.label || '市场'}均值波动 ${avgPct.toFixed(2)}%，核心指数${avgPct >= 0 ? '偏暖' : '偏弱'}，更像在走结构而不是全面冲锋。`
  });
  if (topSector) {
    points.push({
      title: '强势主线',
      tone: Number(topSector.change_pct || 0) >= 0 ? 'positive' : 'neutral',
      body: `${topSector.name} 领跑，板块变动 ${Number(topSector.change_pct || 0).toFixed(2)}%，带头的是 ${topSector.leader || '龙头未识别'}。`
    });
  }
  if (weakSector) {
    points.push({
      title: '弱势拖累',
      tone: Number(weakSector.change_pct || 0) <= 0 ? 'negative' : 'neutral',
      body: `${weakSector.name} 偏弱，说明分化依旧存在，弱线没有因为指数回暖就自动翻身。`
    });
  }
  points.push({
    title: '量化结论',
    tone: overview.quant?.score >= 68 ? 'positive' : (overview.quant?.score <= 45 ? 'negative' : 'neutral'),
    body: `${overview.quant?.suggestion || '量化模块暂无结论'} 宽度 ${breadth.up}:${breadth.down}。`
  });
  if (newsDigest[0]) {
    points.push({
      title: '新闻驱动',
      tone: newsDigest[0].tone === '利好' ? 'positive' : (newsDigest[0].tone === '利空' ? 'negative' : 'neutral'),
      body: `${newsDigest[0].sector} 方向的新闻偏 ${newsDigest[0].tone}，主标题是「${newsDigest[0].lead}」。`
    });
  }

  const formatted = points.slice(0, 5).map(point => ({
    title: point.title,
    professional: point.body,
    punchline: buildJokeLine(point.body, point.tone)
  }));

  const summary = buildNarrativeTitle(mode, snapshot);
  const markdown = [
    `# ${summary}`,
    '',
    ...formatted.map(item => `## ${item.title}\n${item.professional}\n${item.punchline}`)
  ].join('\n\n');

  return {
    mode,
    title: summary,
    summary,
    points: formatted,
    generatedAt: new Date().toISOString(),
    markdown
  };
}

async function calcMarketHubPaperSummary(mode) {
  const paper = ensureMarketHubPaperMode(mode);
  const positions = [];
  let marketValue = 0;
  for (const [symbol, holding] of Object.entries(paper.holdings || {})) {
    if (!holding || Number(holding.shares || 0) <= 0) continue;
    let price = Number(holding.lastPrice || holding.cost || 0);
    let displayName = holding.name || symbol;
    try {
      const quote = await fetchMarketHubSymbolQuote(mode, symbol);
      price = Number(quote.price || price);
      displayName = quote.display_name || displayName;
    } catch {}
    const value = Number((price * Number(holding.shares || 0)).toFixed(2));
    const pnl = Number((value - Number(holding.cost || 0) * Number(holding.shares || 0)).toFixed(2));
    marketValue += value;
    positions.push({
      symbol,
      name: displayName,
      shares: Number(holding.shares || 0),
      cost: Number(holding.cost || 0),
      price,
      value,
      pnl
    });
  }
  const equity = Number((paper.cash + marketValue).toFixed(2));
  const totalPnl = Number((equity - Number(paper.initialCapital || 0)).toFixed(2));
  return {
    mode,
    initialCapital: Number(paper.initialCapital || 0),
    cash: Number(paper.cash || 0),
    marketValue: Number(marketValue.toFixed(2)),
    equity,
    totalPnl,
    positions: positions.sort((a, b) => Number(b.value) - Number(a.value)),
    trades: (paper.trades || []).slice(0, 20),
    lotSize: modeLotSize(mode)
  };
}

async function runMarketHubPaperOrder({ mode, side, symbol, budget = 0, shares = 0, note = '', source = 'manual' }) {
  const paper = ensureMarketHubPaperMode(mode);
  const normalized = normalizePaperSymbol(mode, symbol);
  if (!normalized) throw new Error('symbol required');
  const quote = await fetchMarketHubSymbolQuote(mode, normalized);
  const price = Number(quote.price || 0);
  if (!(price > 0)) throw new Error('invalid price');
  const lotSize = modeLotSize(mode);
  let fillShares = Number(shares || 0);
  if (String(side).toUpperCase() === 'BUY') {
    const plannedBudget = Number(budget || 0);
    if (!(plannedBudget > 0)) throw new Error('budget required');
    fillShares = Math.floor(plannedBudget / price / lotSize) * lotSize;
    if (fillShares <= 0) throw new Error('budget too low');
    const cost = Number((fillShares * price).toFixed(2));
    if (cost > paper.cash) throw new Error('cash not enough');
    paper.cash = Number((paper.cash - cost).toFixed(2));
    const prev = paper.holdings[normalized] || { shares: 0, cost: price, lastPrice: price, name: quote.display_name };
    const totalShares = Number(prev.shares || 0) + fillShares;
    const avgCost = (((Number(prev.cost || 0) * Number(prev.shares || 0)) + cost) / totalShares);
    paper.holdings[normalized] = {
      shares: totalShares,
      cost: Number(avgCost.toFixed(4)),
      lastPrice: price,
      name: quote.display_name
    };
    paper.trades.unshift({
      id: Date.now(),
      side: 'BUY',
      symbol: normalized,
      name: quote.display_name,
      price,
      shares: fillShares,
      amount: cost,
      note: String(note || '').trim() || null,
      source: String(source || 'manual'),
      time: new Date().toISOString()
    });
    recordMarketHubExecution(mode, {
      stage: 'paper',
      type: 'paper-order',
      action: 'BUY',
      status: 'filled',
      code: normalized,
      name: quote.display_name,
      amount: cost,
      budget: plannedBudget,
      source: String(source || 'manual'),
      note: String(note || '').trim() || null
    });
  } else {
    const holding = paper.holdings[normalized];
    if (!holding || Number(holding.shares || 0) <= 0) throw new Error('no holding');
    if (!(fillShares > 0)) fillShares = Math.min(Number(holding.shares || 0), lotSize);
    if (fillShares > Number(holding.shares || 0)) throw new Error('not enough shares');
    const amount = Number((fillShares * price).toFixed(2));
    const pnl = Number(((price - Number(holding.cost || 0)) * fillShares).toFixed(2));
    paper.cash = Number((paper.cash + amount).toFixed(2));
    holding.shares = Number(holding.shares || 0) - fillShares;
    holding.lastPrice = price;
    if (holding.shares <= 0) delete paper.holdings[normalized];
    paper.trades.unshift({
      id: Date.now(),
      side: 'SELL',
      symbol: normalized,
      name: quote.display_name,
      price,
      shares: fillShares,
      amount,
      pnl,
      note: String(note || '').trim() || null,
      source: String(source || 'manual'),
      time: new Date().toISOString()
    });
    recordMarketHubExecution(mode, {
      stage: 'paper',
      type: 'paper-order',
      action: 'SELL',
      status: 'filled',
      code: normalized,
      name: quote.display_name,
      amount,
      pnl,
      source: String(source || 'manual'),
      note: String(note || '').trim() || null
    });
  }
  paper.trades = paper.trades.slice(0, 50);
  paper.lastActionAt = new Date().toISOString();
  saveStore();
  return calcMarketHubPaperSummary(mode);
}

function resetMarketHubPaperMode(mode, initialCapital = null) {
  const resolvedMode = normalizeMarketMode(mode);
  const profile = MARKET_HUB_SYSTEM_PROFILES[resolvedMode] || MARKET_HUB_SYSTEM_PROFILES.fusion;
  const capital = Number(initialCapital || profile.simulation?.baseCapital || 100000);
  if (!(capital > 0)) throw new Error('initial capital required');
  store.marketHub.paper[resolvedMode] = {
    initialCapital: capital,
    cash: capital,
    holdings: {},
    trades: [],
    lastResetAt: new Date().toISOString()
  };
  return store.marketHub.paper[resolvedMode];
}

function ensureMarketHubAlertMode(mode) {
  const resolvedMode = normalizeMarketMode(mode);
  if (!store.marketHub.alerts || typeof store.marketHub.alerts !== 'object') store.marketHub.alerts = {};
  if (!store.marketHub.alerts[resolvedMode] || typeof store.marketHub.alerts[resolvedMode] !== 'object') {
    store.marketHub.alerts[resolvedMode] = { rules: [], events: [], customRules: [], lastRunAt: null, lastEventAt: null };
  }
  if (!Array.isArray(store.marketHub.alerts[resolvedMode].rules)) store.marketHub.alerts[resolvedMode].rules = [];
  if (!Array.isArray(store.marketHub.alerts[resolvedMode].events)) store.marketHub.alerts[resolvedMode].events = [];
  if (!Array.isArray(store.marketHub.alerts[resolvedMode].customRules)) store.marketHub.alerts[resolvedMode].customRules = [];
  return store.marketHub.alerts[resolvedMode];
}

function ensureMarketHubExecutionMode(mode) {
  const resolvedMode = normalizeMarketMode(mode);
  if (!store.marketHub.executionLedger || typeof store.marketHub.executionLedger !== 'object') store.marketHub.executionLedger = {};
  if (!store.marketHub.executionLedger[resolvedMode] || typeof store.marketHub.executionLedger[resolvedMode] !== 'object') {
    store.marketHub.executionLedger[resolvedMode] = { entries: [], lastAt: null };
  }
  if (!Array.isArray(store.marketHub.executionLedger[resolvedMode].entries)) store.marketHub.executionLedger[resolvedMode].entries = [];
  return store.marketHub.executionLedger[resolvedMode];
}

function ensureMarketHubDispatchMode(mode) {
  const resolvedMode = normalizeMarketMode(mode);
  if (!store.marketHub.dispatches || typeof store.marketHub.dispatches !== 'object') store.marketHub.dispatches = {};
  if (!store.marketHub.dispatches[resolvedMode] || typeof store.marketHub.dispatches[resolvedMode] !== 'object') {
    store.marketHub.dispatches[resolvedMode] = { history: [], lastAt: null };
  }
  if (!Array.isArray(store.marketHub.dispatches[resolvedMode].history)) store.marketHub.dispatches[resolvedMode].history = [];
  return store.marketHub.dispatches[resolvedMode];
}

function recordMarketHubExecution(mode, entry = {}) {
  const bucket = ensureMarketHubExecutionMode(mode);
  const time = entry.time || new Date().toISOString();
  const row = {
    id: entry.id || `${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    time,
    stage: String(entry.stage || 'workspace'),
    type: String(entry.type || 'note'),
    action: entry.action == null ? null : String(entry.action),
    status: entry.status == null ? null : String(entry.status),
    code: entry.code || null,
    name: entry.name || null,
    strategyName: entry.strategyName || null,
    source: entry.source || 'system',
    note: entry.note || null,
    budget: entry.budget == null ? null : Number(entry.budget),
    amount: entry.amount == null ? null : Number(entry.amount),
    pnl: entry.pnl == null ? null : Number(entry.pnl),
    planAdded: !!entry.planAdded,
    paperExecuted: !!entry.paperExecuted,
    tdxSynced: !!entry.tdxSynced
  };
  bucket.lastAt = time;
  bucket.entries.unshift(row);
  bucket.entries = bucket.entries.slice(0, 240);
  return row;
}

function recordMarketHubDispatch(mode, entry = {}) {
  const bucket = ensureMarketHubDispatchMode(mode);
  const time = entry.time || new Date().toISOString();
  const row = {
    id: entry.id || `${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    time,
    target: String(entry.target || 'tdx'),
    action: String(entry.action || 'export'),
    code: entry.code || null,
    name: entry.name || null,
    filePath: entry.filePath || null,
    format: entry.format || null,
    note: entry.note || null
  };
  bucket.lastAt = time;
  bucket.history.unshift(row);
  bucket.history = bucket.history.slice(0, 80);
  return row;
}

function getMarketHubBriefDir() {
  return path.join(__dirname, 'data', 'client-briefs');
}

function getMarketHubPackageDir() {
  return path.join(__dirname, 'data', 'nightly-packages');
}

function buildMarketHubAlertRules(mode, { strategyLab = null, paper = null, realtime = null } = {}) {
  const resolvedMode = normalizeMarketMode(mode);
  const alertBucket = ensureMarketHubAlertMode(resolvedMode);
  const bridge = strategyLab?.executionBridge || {};
  const target = bridge.target || null;
  const rules = [];
  if (target?.code && Number(bridge.levels?.attack || 0) > 0) {
    rules.push({
      id: `bridge-breakout:${target.code}`,
      type: 'bridge-breakout',
      severity: target.signal === '观察做多' ? 'high' : 'watch',
      code: target.code,
      name: target.name || target.code,
      metric: Number(target.price || 0),
      threshold: Number(bridge.levels.attack || 0),
      comparator: 'gte',
      title: `${target.code} 突破进攻位`,
      detail: `当前 ${Number(target.price || 0).toFixed(2)}，进攻位 ${Number(bridge.levels.attack || 0).toFixed(2)}。`,
      source: 'strategy-bridge'
    });
  }
  if (target?.code && Number(bridge.levels?.defend || 0) > 0) {
    rules.push({
      id: `bridge-defend:${target.code}`,
      type: 'bridge-defend',
      severity: 'critical',
      code: target.code,
      name: target.name || target.code,
      metric: Number(target.price || 0),
      threshold: Number(bridge.levels.defend || 0),
      comparator: 'lte',
      title: `${target.code} 跌破防守位`,
      detail: `当前 ${Number(target.price || 0).toFixed(2)}，防守位 ${Number(bridge.levels.defend || 0).toFixed(2)}。`,
      source: 'strategy-bridge'
    });
  }

  const riskProfile = strategyLab?.deploymentBoard?.riskProfile || normalizeRiskProfile(store.riskProfiles?.[resolvedMode], resolvedMode);
  (paper?.positions || []).slice(0, 8).forEach(position => {
    const cost = Number(position.cost || 0);
    const price = Number(position.price || 0);
    if (!(cost > 0) || !(price > 0)) return;
    const stopPx = Number((cost * (1 - Number(riskProfile.stopLossPct || 5) / 100)).toFixed(2));
    const takePx = Number((cost * (1 + Number(riskProfile.takeProfitPct || 12) / 100)).toFixed(2));
    const pnlPct = cost > 0 ? Number((((price - cost) / cost) * 100).toFixed(2)) : 0;
    rules.push({
      id: `paper-stop:${position.symbol}`,
      type: 'paper-stop',
      severity: 'critical',
      code: position.symbol,
      name: position.name || position.symbol,
      metric: price,
      threshold: stopPx,
      comparator: 'lte',
      title: `${position.symbol} 触发纸面止损`,
      detail: `现价 ${price.toFixed(2)}，止损参考 ${stopPx.toFixed(2)}，浮盈亏 ${pnlPct.toFixed(2)}%。`,
      source: 'paper'
    });
    rules.push({
      id: `paper-take:${position.symbol}`,
      type: 'paper-take',
      severity: 'watch',
      code: position.symbol,
      name: position.name || position.symbol,
      metric: price,
      threshold: takePx,
      comparator: 'gte',
      title: `${position.symbol} 到达止盈观察区`,
      detail: `现价 ${price.toFixed(2)}，止盈参考 ${takePx.toFixed(2)}，浮盈亏 ${pnlPct.toFixed(2)}%。`,
      source: 'paper'
    });
  });

  const trackedCount = Math.max(0, Number(realtime?.trackedCount || 0));
  const liveCount = Math.max(0, Number(realtime?.liveCount || 0));
  const liveCoveragePct = trackedCount ? Number(((liveCount / trackedCount) * 100).toFixed(1)) : 0;
  if (trackedCount) {
    rules.push({
      id: `system-coverage:${resolvedMode}`,
      type: 'system-coverage',
      severity: liveCoveragePct >= 65 ? 'watch' : 'critical',
      code: null,
      name: MARKET_HUB_MODE_DEFS[resolvedMode]?.label || resolvedMode,
      metric: liveCoveragePct,
      threshold: 65,
      comparator: 'lt',
      title: `${MARKET_HUB_MODE_DEFS[resolvedMode]?.label || resolvedMode} 实时覆盖偏低`,
      detail: `当前 live ${liveCount}/${trackedCount}，覆盖率 ${liveCoveragePct.toFixed(1)}%。`,
      source: 'realtime'
    });
  }
  if (Number(realtime?.targetFreshMs || 0) > 0 && Number(realtime?.worstAgeMs || 0) > 0) {
    rules.push({
      id: `system-latency:${resolvedMode}`,
      type: 'system-latency',
      severity: Number(realtime?.worstAgeMs || 0) > Number(realtime?.targetFreshMs || 0) * 2 ? 'critical' : 'watch',
      code: null,
      name: MARKET_HUB_MODE_DEFS[resolvedMode]?.label || resolvedMode,
      metric: Number(realtime?.worstAgeMs || 0),
      threshold: Number(realtime?.targetFreshMs || 0) * 2,
      comparator: 'gt',
      title: `${MARKET_HUB_MODE_DEFS[resolvedMode]?.label || resolvedMode} 行情延迟超阈值`,
      detail: `最慢年龄 ${Math.round(Number(realtime?.worstAgeMs || 0))}ms，目标上限 ${Math.round(Number(realtime?.targetFreshMs || 0) * 2)}ms。`,
      source: 'realtime'
    });
  }
  (alertBucket.customRules || []).slice(0, 20).forEach(rule => {
    const trackedMode = inferWorkspaceMode(resolvedMode, rule.code);
    const normalized = normalizeLegacyCode(trackedMode, rule.code);
    if (!normalized) return;
    const hot = getHotQuote(trackedMode, normalized, hotQuoteFreshWindowMs(trackedMode) * 4)
      || ensureHotQuoteMode(trackedMode).symbols[normalized]
      || null;
    const metric = Number(hot?.price || 0);
    rules.push({
      id: `custom:${rule.id}`,
      customRuleId: rule.id,
      type: 'custom-price',
      severity: rule.severity || 'watch',
      code: normalized,
      name: hot?.name || rule.name || normalized,
      metric,
      threshold: Number(rule.threshold || 0),
      comparator: rule.comparator || 'gte',
      title: rule.title || `${normalized} 自定义价格触发`,
      detail: metric > 0
        ? `现价 ${metric.toFixed(2)}，条件 ${rule.comparator === 'lte' ? '<=' : '>='} ${Number(rule.threshold || 0).toFixed(2)}。`
        : `等待 ${normalized} 最新价格进入热缓存。`,
      source: 'custom-rule'
    });
  });
  return rules;
}

function compareAlertMetric(rule = {}) {
  const metric = Number(rule.metric || 0);
  const threshold = Number(rule.threshold || 0);
  if (rule.comparator === 'gte') return metric >= threshold;
  if (rule.comparator === 'lte') return metric <= threshold;
  if (rule.comparator === 'gt') return metric > threshold;
  if (rule.comparator === 'lt') return metric < threshold;
  return false;
}

function buildMarketHubAlertCenter(mode, { strategyLab = null, paper = null, realtime = null } = {}) {
  const resolvedMode = normalizeMarketMode(mode);
  const bucket = ensureMarketHubAlertMode(resolvedMode);
  const now = new Date().toISOString();
  const rules = buildMarketHubAlertRules(resolvedMode, { strategyLab, paper, realtime });
  const previousRules = new Map((bucket.rules || []).map(rule => [rule.id, rule]));

  for (const rule of rules) {
    const openEvent = (bucket.events || []).find(item => item.ruleId === rule.id && item.status !== 'resolved');
    const triggered = compareAlertMetric(rule);
    if (triggered) {
      if (openEvent) {
        openEvent.lastSeenAt = now;
        openEvent.metric = rule.metric;
        openEvent.threshold = rule.threshold;
        openEvent.detail = rule.detail;
        openEvent.title = rule.title;
        openEvent.severity = rule.severity;
      } else {
        bucket.events.unshift({
          id: `${Date.now()}-${Math.floor(Math.random() * 1000)}`,
          mode: resolvedMode,
          ruleId: rule.id,
          type: rule.type,
          severity: rule.severity,
          code: rule.code || null,
          name: rule.name || null,
          title: rule.title,
          detail: rule.detail,
          metric: rule.metric,
          threshold: rule.threshold,
          source: rule.source || 'market-hub',
          time: now,
          lastSeenAt: now,
          status: 'open',
          acknowledgedAt: null,
          resolvedAt: null
        });
        bucket.lastEventAt = now;
      }
    } else if (openEvent) {
      openEvent.status = 'resolved';
      openEvent.resolvedAt = now;
      openEvent.lastSeenAt = now;
    }
  }

  bucket.rules = rules.map(rule => ({
    ...rule,
    status: compareAlertMetric(rule) ? '触发' : '监控',
    lastEventAt: previousRules.get(rule.id)?.lastEventAt || null
  })).slice(0, 16);
  bucket.events = (bucket.events || []).slice(0, 160);
  bucket.lastRunAt = now;

  const allEvents = bucket.events || [];
  const items = allEvents.slice(0, 10);
  const activeItems = allEvents.filter(item => item.status === 'open');
  const ackedItems = allEvents.filter(item => item.status === 'acked');
  const criticalCount = activeItems.filter(item => ['critical', 'high'].includes(item.severity)).length;
  return {
    mode: resolvedMode,
    summary: activeItems.length
      ? `${MARKET_HUB_MODE_DEFS[resolvedMode]?.label || resolvedMode} 当前有 ${activeItems.length} 条待处理触发。`
      : `${MARKET_HUB_MODE_DEFS[resolvedMode]?.label || resolvedMode} 当前没有未处理触发。`,
    lastRunAt: bucket.lastRunAt,
    lastEventAt: bucket.lastEventAt || null,
    activeCount: activeItems.length,
    acknowledgedCount: ackedItems.length,
    criticalCount,
    customRules: (bucket.customRules || []).slice(0, 12),
    rules: (bucket.rules || []).slice(0, 8),
    items
  };
}

function buildMarketHubExecutionAttribution(mode, { paper = null, alertCenter = null, asOfDate = '' } = {}) {
  const resolvedMode = normalizeMarketMode(mode);
  const bucket = ensureMarketHubExecutionMode(resolvedMode);
  const entries = filterRowsByReplayDate(bucket.entries || [], asOfDate, 'time').slice(0, 120);
  const bridgePushes = entries.filter(item => item.type === 'strategy-bridge' && item.planAdded).length;
  const bridgePaper = entries.filter(item => item.type === 'strategy-bridge' && item.paperExecuted).length;
  const manualPaper = entries.filter(item => item.type === 'paper-order' && item.source === 'manual').length;
  const marks = entries.filter(item => item.type === 'execution-mark').length;
  const sells = entries.filter(item => item.type === 'paper-order' && item.action === 'SELL');
  const realizedPnl = Number(sells.reduce((sum, item) => sum + Number(item.pnl || 0), 0).toFixed(2));
  const reviewLogs = selectReviewLogs({
    modeInput: resolvedMode,
    days: 30,
    asOfDate,
    limit: 240
  }).logs;
  const reviewClosed = reviewLogs.filter(item => ['成功', '失败'].includes(item.tag)).length;
  const reviewSuccess = reviewLogs.filter(item => item.tag === '成功').length;
  const reviewFail = reviewLogs.filter(item => item.tag === '失败').length;
  const planToPaperPct = bridgePushes ? Number(((bridgePaper / bridgePushes) * 100).toFixed(1)) : 0;
  const planToReviewPct = bridgePushes ? Number(((reviewClosed / bridgePushes) * 100).toFixed(1)) : 0;
  const disciplineScore = clamp(Math.round(72 + reviewSuccess * 5 - reviewFail * 7 + bridgePaper * 4 - Number(alertCenter?.activeCount || 0) * 5), 0, 100);
  return {
    mode: resolvedMode,
    summary: `${MARKET_HUB_MODE_DEFS[resolvedMode]?.label || resolvedMode} 近 30 天策略推送 ${bridgePushes} 次，纸面成交 ${bridgePaper} 次，闭环复盘 ${reviewClosed} 次。`,
    pipeline: [
      { label: '策略推送', value: bridgePushes, note: '研究结果进入计划池' },
      { label: '纸面成交', value: bridgePaper, note: `转化率 ${planToPaperPct.toFixed(1)}%` },
      { label: '执行标记', value: marks, note: '人工确认已执行 / 放弃' },
      { label: '闭环复盘', value: reviewClosed, note: `闭环率 ${planToReviewPct.toFixed(1)}%` }
    ],
    metrics: {
      planToPaperPct,
      planToReviewPct,
      manualPaperCount: manualPaper,
      realizedPnl,
      floatingPnl: Number(paper?.totalPnl || 0),
      disciplineScore,
      activeAlerts: Number(alertCenter?.activeCount || 0)
    },
    recent: entries.slice(0, 8)
  };
}

function buildMarketHubExecutionReportText(mode, payload = {}) {
  const resolvedMode = normalizeMarketMode(mode);
  const profile = MARKET_HUB_MODE_DEFS[resolvedMode] || { label: resolvedMode };
  const workspace = payload?.workspace || {};
  const attribution = workspace.executionAttribution || {};
  const alertCenter = workspace.alertCenter || {};
  const paper = workspace.paper || {};
  const dispatches = workspace.connectors?.tdx?.recentDispatches || [];
  const asOfDate = normalizeReplayAsOfDate(payload?.replayContext?.asOfDate || '');
  const reviewLogs = selectReviewLogs({
    modeInput: resolvedMode,
    days: 30,
    asOfDate,
    limit: 12
  }).logs;
  const lines = [
    `OpenClaw Execution Report | ${profile.label}`,
    `生成时间: ${new Date().toISOString()}`,
    `模式状态: ${payload?.snapshot?.market_status || '-'}`,
    ...(payload?.replayContext?.enabled
      ? [`历史回放: ${payload.replayContext.asOfDate || '-'} ｜ 说明: 市场、执行、持仓优先按历史快照回放，缺失字段不回写实时系统。`]
      : []),
    '',
    '一、执行摘要',
    attribution.summary || '-',
    `未处理告警: ${alertCenter.activeCount || 0} ｜ 高优先: ${alertCenter.criticalCount || 0} ｜ 已确认: ${alertCenter.acknowledgedCount || 0}`,
    `总资产: ${Number(paper.equity || 0).toFixed(2)} ｜ 浮动盈亏: ${Number(paper.totalPnl || 0).toFixed(2)} ｜ 已实现盈亏: ${Number(attribution.metrics?.realizedPnl || 0).toFixed(2)}`,
    '',
    '二、执行漏斗',
    ...((attribution.pipeline || []).length
      ? attribution.pipeline.map(item => `- ${item.label}: ${item.value} (${item.note || '-'})`)
      : ['- 暂无执行漏斗数据']),
    '',
    '三、当前告警',
    ...((alertCenter.items || []).length
      ? alertCenter.items.map(item => `- [${item.status}] ${item.title}${item.code ? ` ｜ ${item.code}` : ''} ｜ ${item.detail || '-'}`)
      : ['- 当前无告警触发']),
    '',
    '四、桥接与派发',
    ...((dispatches || []).length
      ? dispatches.map(item => `- ${item.time} ｜ ${item.action} ｜ ${item.code || '-'} ｜ ${item.format || '-'} ｜ ${item.filePath || '-'}`)
      : ['- 近期没有桥接派发']),
    '',
    '五、最近流水',
    ...((attribution.recent || []).length
      ? attribution.recent.map(item => `- ${item.time} ｜ ${item.type || '-'} ｜ ${item.code || '-'}${item.action ? ` ｜ ${item.action}` : ''}${item.amount != null ? ` ｜ ${Number(item.amount).toFixed(2)}` : ''}${item.pnl != null ? ` ｜ P&L ${Number(item.pnl).toFixed(2)}` : ''}`)
      : ['- 暂无流水']),
    '',
    '六、复盘摘录',
    ...((reviewLogs || []).length
      ? reviewLogs.map(item => `- [${item.tag}] ${item.time} ｜ ${item.text}`)
      : ['- 暂无复盘摘录'])
  ];
  return lines.join('\n');
}

function buildMarketHubClientBriefText(mode, payload = {}) {
  const resolvedMode = normalizeMarketMode(mode);
  const profile = MARKET_HUB_MODE_DEFS[resolvedMode] || { label: resolvedMode };
  const report = payload?.report || {};
  const workspace = payload?.workspace || {};
  const asOfDate = normalizeReplayAsOfDate(payload?.replayContext?.asOfDate || '');
  const alertCenter = workspace.alertCenter || {};
  const attribution = workspace.executionAttribution || {};
  const deployment = workspace?.strategyLab?.deploymentBoard || (!asOfDate ? store.marketHub?.strategyLab?.[resolvedMode]?.deploymentBoard || null : null);
  const bridge = workspace?.strategyLab?.executionBridge || (!asOfDate ? store.marketHub?.strategyLab?.[resolvedMode]?.executionBridge || null : null);
  const lines = [
    `OpenClaw Client Brief | ${profile.label}`,
    `生成时间: ${new Date().toISOString()}`,
    `市场状态: ${payload?.snapshot?.market_status || '-'}`,
    ...(payload?.replayContext?.enabled
      ? [`历史回放: ${payload.replayContext.asOfDate || '-'} ｜ 说明: 市场概览、执行摘要与持仓参考优先使用历史快照。`]
      : []),
    '',
    '一、市场摘要',
    report.title || '-',
    ...((report.points || []).length
      ? report.points.map(point => `- ${point.title}: ${point.professional || '-'}`)
      : ['- 暂无市场摘要']),
    '',
    '二、策略与执行',
    deployment ? `- 部署阶段: ${deployment.stage} ｜ 部署分 ${deployment.readinessScore}/100 ｜ 实时覆盖 ${deployment.liveCoveragePct || 0}%` : '- 暂无部署数据',
    bridge?.target ? `- 当前桥接目标: ${bridge.target.code} ${bridge.target.name || ''} ｜ ${bridge.target.signal || '-'} ｜ 推荐预算 ${Number(bridge.recommendedBudget || 0).toFixed(2)}` : '- 当前没有明确桥接目标',
    attribution.summary || '-',
    '',
    '三、风险与告警',
    `- 未处理告警 ${alertCenter.activeCount || 0} 条，高优先 ${alertCenter.criticalCount || 0} 条，已确认 ${alertCenter.acknowledgedCount || 0} 条。`,
    ...((alertCenter.items || []).slice(0, 5).map(item => `- [${item.status}] ${item.title}${item.code ? ` ｜ ${item.code}` : ''} ｜ ${item.detail || '-'}`) || ['- 暂无告警细项']),
    '',
    '四、客户动作建议',
    bridge?.target
      ? `- 关注 ${bridge.target.code} ${bridge.target.name || ''}，按 ${bridge.target.signal || '观察'} 节奏执行，不做无计划追价。`
      : '- 当前先看结构确认，保持样本跟踪和风险控制。',
    alertCenter.activeCount > 0
      ? '- 先处理未完成告警，再决定是否加速仓位或同步盯盘软件。'
      : '- 当前没有硬告警，可继续按计划推进。',
    '',
    '五、交付备注',
    '- 该简报适合直接发给专业客户做盘前/盘后同步，语言已压缩为决策摘要。',
    '- 如需详细过程，请同时附上执行报告和策略研究包。'
  ];
  return lines.join('\n');
}

function buildMarketHubNightlyPackage(mode, payload = {}) {
  const resolvedMode = normalizeMarketMode(mode);
  const date = new Date().toISOString().slice(0, 10);
  const packageId = `${resolvedMode}-${date}`;
  const marketReportText = [
    `OpenClaw Market Report | ${MARKET_HUB_MODE_DEFS[resolvedMode]?.label || resolvedMode}`,
    `生成时间: ${new Date().toISOString()}`,
    '',
    payload?.report?.markdown || payload?.report?.summary || '暂无市场报告'
  ].join('\n');
  const executionReportText = buildMarketHubExecutionReportText(resolvedMode, payload);
  const clientBriefText = buildMarketHubClientBriefText(resolvedMode, payload);
  const manifest = {
    id: packageId,
    mode: resolvedMode,
    generatedAt: new Date().toISOString(),
    files: [
      'market-report.txt',
      'execution-report.txt',
      'client-brief.txt'
    ],
    snapshotStatus: payload?.snapshot?.market_status || null,
    reportTitle: payload?.report?.title || null
  };
  return {
    id: packageId,
    mode: resolvedMode,
    date,
    files: {
      'market-report.txt': marketReportText,
      'execution-report.txt': executionReportText,
      'client-brief.txt': clientBriefText,
      'manifest.json': JSON.stringify(manifest, null, 2)
    },
    manifest
  };
}

function readMarketHubPackageManifest(packageDir) {
  const manifestPath = path.join(packageDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    return null;
  }
}

function listMarketHubPackages(mode, limit = 6) {
  const resolvedMode = normalizeMarketMode(mode);
  const rootDir = getMarketHubPackageDir();
  if (!fs.existsSync(rootDir)) return [];
  return fs.readdirSync(rootDir, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name.startsWith(`${resolvedMode}-`))
    .sort((a, b) => String(b.name).localeCompare(String(a.name)))
    .slice(0, limit)
    .map(entry => {
      const packageDir = path.join(rootDir, entry.name);
      const manifest = readMarketHubPackageManifest(packageDir);
      return {
        id: entry.name,
        packageDir,
        generatedAt: manifest?.generatedAt || null,
        files: manifest?.files || fs.readdirSync(packageDir),
        reportTitle: manifest?.reportTitle || null,
        snapshotStatus: manifest?.snapshotStatus || null
      };
    });
}

async function archiveMarketHubNightlyPackage(mode, payload = null) {
  const resolvedMode = normalizeMarketMode(mode);
  const nextPayload = payload || await refreshMarketHubOverview(resolvedMode, { force: true, source: 'nightly-package-archive' });
  const pack = buildMarketHubNightlyPackage(resolvedMode, nextPayload);
  const rootDir = getMarketHubPackageDir();
  const packageDir = path.join(rootDir, pack.id);
  fs.mkdirSync(packageDir, { recursive: true });
  for (const [fileName, content] of Object.entries(pack.files || {})) {
    fs.writeFileSync(path.join(packageDir, fileName), content, 'utf8');
  }
  const dispatch = recordMarketHubDispatch(resolvedMode, {
    target: 'archive',
    action: 'nightly-package-archive',
    code: null,
    name: MARKET_HUB_MODE_DEFS[resolvedMode]?.label || resolvedMode,
    filePath: packageDir,
    format: 'dir',
    note: 'nightly package 已归档'
  });
  saveStore();
  return {
    packageId: pack.id,
    packageDir,
    files: Object.keys(pack.files || {}),
    dispatch
  };
}

function buildMarketHubDeliveryCenter(mode, options = {}) {
  const resolvedMode = normalizeMarketMode(mode);
  const bucket = ensureMarketHubDispatchMode(resolvedMode);
  const asOfDate = normalizeReplayAsOfDate(options?.asOfDate || '');
  const history = filterRowsByReplayDate(bucket.history || [], asOfDate, 'time');
  const briefs = history.filter(item => ['client-brief-export', 'client-brief-archive'].includes(item.action));
  const reports = history.filter(item => ['execution-report-export', 'execution-report-archive'].includes(item.action));
  const packages = filterRowsByReplayDate(listMarketHubPackages(resolvedMode, 80), asOfDate, 'generatedAt').slice(0, 6);
  const packageArchives = history.filter(item => ['nightly-package-archive'].includes(item.action));
  return {
    mode: resolvedMode,
    lastDispatchAt: history[0]?.time || (!asOfDate ? bucket.lastAt || null : null),
    summary: `${MARKET_HUB_MODE_DEFS[resolvedMode]?.label || resolvedMode} 已累计派发 ${history.length} 次交付物。`,
    briefCount: briefs.length,
    reportCount: reports.length,
    packageCount: packageArchives.length,
    packages,
    recent: history.slice(0, 8)
  };
}

function buildWorkspaceUniverse(mode, payload) {
  const snapshotLeaders = (payload?.snapshot?.leaders || []).map(item => ({
    symbol: item.code || item.symbol || item.name,
    name: item.name || item.code || item.symbol,
    change_pct: item.change_pct
  }));
  if (mode === 'fusion') {
    const merged = ['cn', 'hk', 'jp', 'kr']
      .flatMap(key => buildWorkspaceUniverse(key, store.marketHub?.modes?.[key] || null))
      .slice(0, 24);
    return merged.filter((item, index, arr) => arr.findIndex(entry => entry.symbol === item.symbol) === index);
  }
  if (mode === 'cn') {
    const base = snapshotLeaders.filter(item => /^\d{6}$/.test(String(item.symbol || '')));
    const watchlist = flattenWatchlist().map(code => ({ symbol: code, name: code, change_pct: null }));
    return [...base, ...watchlist]
      .filter((item, index, arr) => arr.findIndex(entry => entry.symbol === item.symbol) === index)
      .slice(0, 20);
  }
  const fromProxies = ((MARKET_HUB_PROXY_BOARDS[mode] || []).flatMap(group => (group.members || []).map(member => ({
    symbol: member.yahoo || member.alltick || member.label,
    name: member.label,
    change_pct: null
  }))));
  return [...snapshotLeaders, ...fromProxies].slice(0, 20);
}

function buildTdxBlockLines(codes = []) {
  return codes
    .map(code => String(code || '').trim())
    .filter(code => /^\d{6}$/.test(code))
    .map(code => `${/^(5|6|9)/.test(code) ? '1' : '0'}${code}`);
}

function getTdxBlockTargetDir() {
  const configured = String(process.env.TDX_BLOCK_PATH || '').trim();
  if (configured) return configured;
  return path.join(__dirname, 'data', 'connectors', 'tongdaxin', 'T0002', 'blocknew');
}

function decodeTdxConnectorBuffer(buffer) {
  if (!buffer) return '';
  const utf8 = buffer.toString('utf8');
  if (!utf8.includes('\uFFFD')) return utf8;
  return iconv.decode(buffer, 'gbk');
}

function parseTdxConnectorText(raw = '') {
  const lines = String(raw || '').split(/\r?\n/);
  const rows = [];
  const seen = new Set();
  for (const line of lines) {
    const text = String(line || '').trim();
    if (!text) continue;
    let symbol = '';
    let name = '';
    if (/^[01]\d{6}$/.test(text)) {
      symbol = text.slice(1);
    } else {
      const parts = text.split(/\s+/).filter(Boolean);
      const codePart = parts.find(part => /^(?:[01]\d{6}|\d{6}|SH\d{6}|SZ\d{6}|BJ\d{6})$/i.test(part));
      if (codePart) {
        symbol = codePart.replace(/^[01]/, '');
        if (/^[A-Za-z]{2}\d{6}$/.test(codePart)) symbol = codePart.slice(2);
      }
      name = parts.filter(part => part !== codePart).join(' ');
    }
    symbol = normalizeLegacyCode('cn', symbol);
    if (!/^\d{6}$/.test(symbol) || seen.has(symbol)) continue;
    seen.add(symbol);
    rows.push({ symbol, name: String(name || '').trim() || symbol });
  }
  return rows;
}

function listTdxConnectorFiles() {
  const targetDir = getTdxBlockTargetDir();
  try {
    return fs.readdirSync(targetDir, { withFileTypes: true })
      .filter(entry => entry.isFile() && /\.(blk|txt)$/i.test(entry.name))
      .map(entry => {
        const filePath = path.join(targetDir, entry.name);
        const stat = fs.statSync(filePath);
        return {
          name: entry.name,
          filePath,
          ext: path.extname(entry.name).toLowerCase(),
          size: Number(stat.size || 0),
          mtime: stat.mtime.toISOString()
        };
      })
      .sort((a, b) => String(b.mtime).localeCompare(String(a.mtime)));
  } catch {
    return [];
  }
}

function readTdxConnectorFile(fileName = '') {
  const targetDir = getTdxBlockTargetDir();
  const baseName = path.basename(String(fileName || '').trim());
  if (!baseName) throw new Error('fileName required');
  const filePath = path.join(targetDir, baseName);
  if (!fs.existsSync(filePath)) throw new Error('tdx file not found');
  const buffer = fs.readFileSync(filePath);
  const rows = parseTdxConnectorText(decodeTdxConnectorBuffer(buffer));
  return {
    fileName: baseName,
    filePath,
    count: rows.length,
    rows
  };
}

function buildWorkspaceConnectors(mode, payload, options = {}) {
  const resolvedMode = normalizeMarketMode(mode);
  const universe = buildWorkspaceUniverse(resolvedMode, payload);
  const directTdx = resolvedMode === 'cn';
  const asOfDate = normalizeReplayAsOfDate(options?.asOfDate || '');
  const dispatch = ensureMarketHubDispatchMode(resolvedMode);
  const history = filterRowsByReplayDate(dispatch.history || [], asOfDate, 'time');
  return {
    mode: resolvedMode,
    universeCount: universe.length,
    tdx: {
      direct_sync: directTdx,
      target_dir: getTdxBlockTargetDir(),
      format: directTdx ? 'blk' : 'txt',
      lastDispatchAt: history[0]?.time || (!asOfDate ? dispatch.lastAt || null : null),
      recentDispatches: history.slice(0, 6),
      note: directTdx
        ? 'A 股模式可直接导出 TongDaXin blocknew/*.blk。'
        : '该模式没有确认的 TongDaXin 官方导入格式，当前只导出 TXT 观察池。'
    }
  };
}

async function syncWorkspaceToTdx(mode, payload) {
  const universe = buildWorkspaceUniverse(mode, payload);
  const targetDir = getTdxBlockTargetDir();
  fs.mkdirSync(targetDir, { recursive: true });
  if (mode === 'cn') {
    const codes = universe.map(item => item.symbol);
    const lines = buildTdxBlockLines(codes);
    const filePath = path.join(targetDir, 'openclaw_mode.blk');
    fs.writeFileSync(filePath, `${lines.join('\r\n')}\r\n`, 'utf8');
    return {
      ok: true,
      mode,
      format: 'blk',
      filePath,
      count: lines.length,
      note: '已写入 TongDaXin block 文件。'
    };
  }
  const filePath = path.join(targetDir, `openclaw_${mode}.txt`);
  const lines = universe.map(item => `${item.symbol}\t${item.name}`);
  fs.writeFileSync(filePath, `${lines.join('\r\n')}\r\n`, 'utf8');
  return {
    ok: true,
    mode,
    format: 'txt',
    filePath,
    count: lines.length,
    note: '该模式导出为 TXT 观察池，供软件侧手工导入。'
  };
}

function importWatchlistFromTdx(mode, {
  fileName = '',
  group = 'observe',
  replace = false
} = {}) {
  const resolvedMode = normalizeMarketMode(mode);
  const workspace = getLegacyModeWorkspace(resolvedMode);
  const file = readTdxConnectorFile(fileName);
  const normalizedGroup = ['core', 'observe', 'scalp'].includes(String(group || '').trim())
    ? String(group || '').trim()
    : 'observe';
  const codes = file.rows
    .map(item => normalizeLegacyCode(resolvedMode, item.symbol))
    .filter(code => isValidLegacyCode(resolvedMode, code))
    .slice(0, 30);
  if (!codes.length) throw new Error('通达信文件中没有可导入代码');

  if (replace) {
    workspace.watchlist = [...codes];
    workspace.watchGroups = { core: [], observe: [], scalp: [] };
    workspace.watchGroups[normalizedGroup] = [...codes];
  } else {
    const merged = [...codes, ...(workspace.watchlist || [])]
      .map(code => normalizeLegacyCode(resolvedMode, code))
      .filter(code => isValidLegacyCode(resolvedMode, code));
    workspace.watchlist = Array.from(new Set(merged)).slice(0, 30);
    for (const code of codes) {
      for (const key of ['core', 'observe', 'scalp']) {
        workspace.watchGroups[key] = (workspace.watchGroups[key] || []).filter(item => item !== code);
      }
    }
    workspace.watchGroups[normalizedGroup] = [...codes, ...(workspace.watchGroups[normalizedGroup] || [])]
      .filter((code, index, arr) => arr.indexOf(code) === index)
      .slice(0, 30);
  }

  const assigned = new Set();
  for (const key of ['core', 'observe', 'scalp']) {
    const clean = [];
    for (const code of (workspace.watchGroups[key] || [])) {
      if (!workspace.watchlist.includes(code)) continue;
      if (assigned.has(code)) continue;
      assigned.add(code);
      clean.push(code);
    }
    workspace.watchGroups[key] = clean;
  }
  for (const code of workspace.watchlist) {
    if (!assigned.has(code)) workspace.watchGroups.observe.push(code);
  }

  workspace.updatedAt = new Date().toISOString();
  if (resolvedMode === 'cn') syncLegacyRootWorkspace('cn');
  saveStore();
  return {
    ok: true,
    mode: resolvedMode,
    fileName: file.fileName,
    importedCount: codes.length,
    group: normalizedGroup,
    replace: !!replace,
    watchlist: workspace.watchlist,
    watchGroups: workspace.watchGroups
  };
}

function buildTdxStrategySyncUniverse(mode, strategyLab = {}) {
  const resolvedMode = normalizeMarketMode(mode);
  const rows = [];
  const seen = new Set();
  const pushRow = (symbol = '', name = '', reason = '') => {
    const normalized = normalizeLegacyCode(resolvedMode, symbol);
    if (!normalized) return;
    if (seen.has(normalized)) return;
    seen.add(normalized);
    rows.push({ symbol: normalized, name: String(name || normalized).trim() || normalized, reason });
  };

  (strategyLab?.tdxUniverseScan?.activeSignals || []).forEach(item => {
    pushRow(item?.symbol, item?.name, 'formula-scan');
  });
  if (!rows.length && strategyLab?.executionBridge?.target?.code) {
    pushRow(strategyLab.executionBridge.target.code, strategyLab.executionBridge.target.name, 'execution-bridge');
  }
  if (!rows.length && strategyLab?.tdxFormulaConfig?.symbol) {
    pushRow(strategyLab.tdxFormulaConfig.symbol, strategyLab.tdxFormulaConfig.name, 'formula-focus');
  }
  return rows;
}

async function syncStrategyTdxSignals(mode, strategyLab = null) {
  const resolvedMode = normalizeMarketMode(mode);
  const payload = strategyLab || await buildStrategyLab(resolvedMode, { force: false });
  const targetDir = getTdxBlockTargetDir();
  const universe = buildTdxStrategySyncUniverse(resolvedMode, payload);
  if (!universe.length) throw new Error('暂无可同步到通达信的公式信号');
  fs.mkdirSync(targetDir, { recursive: true });

  if (resolvedMode === 'cn') {
    const lines = buildTdxBlockLines(universe.map(item => item.symbol));
    const filePath = path.join(targetDir, 'openclaw_formula.blk');
    fs.writeFileSync(filePath, `${lines.join('\r\n')}\r\n`, 'utf8');
    recordMarketHubDispatch(resolvedMode, {
      target: 'tdx',
      action: 'formula-sync',
      filePath,
      format: 'blk',
      note: `已同步 ${lines.length} 个通达信公式信号。`
    });
    return {
      ok: true,
      mode: resolvedMode,
      format: 'blk',
      filePath,
      count: lines.length,
      items: universe,
      note: '已将通达信公式当前激活样本写入 formula block。'
    };
  }

  const filePath = path.join(targetDir, `openclaw_formula_${resolvedMode}.txt`);
  const lines = universe.map(item => `${item.symbol}\t${item.name}`);
  fs.writeFileSync(filePath, `${lines.join('\r\n')}\r\n`, 'utf8');
  recordMarketHubDispatch(resolvedMode, {
    target: 'tdx',
    action: 'formula-sync',
    filePath,
    format: 'txt',
    note: `已导出 ${lines.length} 个公式样本到 TXT。`
  });
  return {
    ok: true,
    mode: resolvedMode,
    format: 'txt',
    filePath,
    count: lines.length,
    items: universe,
    note: '当前模式导出为 TXT 观察池，供通达信手工导入。'
  };
}

async function syncAlertSymbolToTdx(mode, { code, name = '' } = {}) {
  const resolvedMode = normalizeMarketMode(mode);
  const normalized = normalizeLegacyCode(resolvedMode, code);
  if (!normalized) throw new Error('code required');
  const targetDir = getTdxBlockTargetDir();
  fs.mkdirSync(targetDir, { recursive: true });
  if (resolvedMode === 'cn') {
    const lines = buildTdxBlockLines([normalized]);
    const filePath = path.join(targetDir, 'openclaw_alert.blk');
    fs.writeFileSync(filePath, `${lines.join('\r\n')}\r\n`, 'utf8');
    const row = recordMarketHubDispatch(resolvedMode, {
      target: 'tdx',
      action: 'alert-export',
      code: normalized,
      name,
      filePath,
      format: 'blk',
      note: '告警触发已写入 TongDaXin alert block。'
    });
    return {
      ok: true,
      mode: resolvedMode,
      format: 'blk',
      filePath,
      count: lines.length,
      dispatch: row,
      note: '已写入 TongDaXin alert block。'
    };
  }
  const filePath = path.join(targetDir, `openclaw_alert_${resolvedMode}.txt`);
  fs.writeFileSync(filePath, `${normalized}\t${name || normalized}\r\n`, 'utf8');
  const row = recordMarketHubDispatch(resolvedMode, {
    target: 'tdx',
    action: 'alert-export',
    code: normalized,
    name,
    filePath,
    format: 'txt',
    note: '告警触发已导出为观察池 TXT。'
  });
  return {
    ok: true,
    mode: resolvedMode,
    format: 'txt',
    filePath,
    count: 1,
    dispatch: row,
    note: '已导出为观察池 TXT。'
  };
}

async function buildMarketHubWorkspace(mode, payload, options = {}) {
  const resolvedMode = normalizeMarketMode(mode);
  const profile = MARKET_HUB_SYSTEM_PROFILES[resolvedMode] || MARKET_HUB_SYSTEM_PROFILES.fusion;
  const asOfDate = normalizeReplayAsOfDate(options?.asOfDate || payload?.replayContext?.asOfDate || '');
  const historicalPaper = asOfDate ? buildHistoricalMarketHubPaperSummary(resolvedMode, asOfDate) : null;
  const paper = historicalPaper || await calcMarketHubPaperSummary(resolvedMode);
  const strategyLab = await withTaskTimeout(
    () => buildStrategyLab(resolvedMode, { force: false, asOfDate }),
    15000,
    `workspace_strategy_lab_${resolvedMode}`
  ).catch(() => (asOfDate ? null : store.marketHub?.strategyLab?.[resolvedMode] || null));
  const historicalAlertCenter = asOfDate ? buildHistoricalAlertCenter(resolvedMode, asOfDate)?.alertCenter : null;
  const alertCenter = historicalAlertCenter || buildMarketHubAlertCenter(resolvedMode, {
    strategyLab,
    paper,
    realtime: payload?.realtime || buildRealtimeTelemetry(resolvedMode)
  });
  const executionAttribution = buildMarketHubExecutionAttribution(resolvedMode, { paper, alertCenter, asOfDate });
  return {
    mode: resolvedMode,
    profile,
    strategyLab,
    paper,
    alertCenter,
    executionAttribution,
    deliveryCenter: buildMarketHubDeliveryCenter(resolvedMode, { asOfDate }),
    connectors: buildWorkspaceConnectors(resolvedMode, payload, { asOfDate }),
    universe: buildWorkspaceUniverse(resolvedMode, payload)
  };
}

async function buildHistoricalMarketHubOverview(mode = 'fusion', asOfDate = '') {
  const resolvedMode = normalizeMarketMode(mode);
  const replayContext = buildHistoricalReplayContext(resolvedMode, asOfDate);
  if (!replayContext?.marketHub?.payload) {
    throw new Error(`未找到 ${getModeDisplayLabel(resolvedMode)} 在 ${normalizeReplayAsOfDate(asOfDate) || asOfDate || '指定日期'} 的市场总览快照`);
  }
  const basePayload = JSON.parse(JSON.stringify(replayContext.marketHub.payload || {}));
  const quant = basePayload.quant || buildQuantModule(
    resolvedMode,
    basePayload.snapshot || {},
    basePayload.sectors || [],
    basePayload.news || []
  );
  const report = basePayload.report || buildMarketHubReport(resolvedMode, { ...basePayload, quant }, basePayload.news || []);
  const replayMeta = {
    enabled: true,
    asOfDate: replayContext.asOfDate,
    summary: replayContext.summary || '',
    marketHubDate: replayContext.marketHub?.date || replayContext.asOfDate,
    headlinesDate: replayContext.headlines?.date || null,
    closePackageDate: replayContext.closePackage?.date || null,
    morningBriefDate: replayContext.morningBrief?.date || null,
    closeReviewDate: replayContext.closeReview?.date || null
  };
  const payloadSeed = {
    ...basePayload,
    mode: resolvedMode,
    label: basePayload.label || MARKET_HUB_MODE_DEFS[resolvedMode]?.label || resolvedMode,
    quant,
    report,
    replayContext: replayMeta,
    realtime: {
      ...buildRealtimeTelemetry(resolvedMode),
      replayMode: true,
      asOfDate: replayMeta.asOfDate
    }
  };
  const workspace = await buildMarketHubWorkspace(resolvedMode, payloadSeed, {
    asOfDate: replayMeta.asOfDate
  });
  return {
    ...payloadSeed,
    workspace: {
      ...workspace,
      replayContext: replayMeta
    },
    updatedAt: replayContext.marketHub?.capturedAt || `${replayMeta.asOfDate}T15:00:00+08:00`,
    source: `historical-replay:${replayMeta.marketHubDate || replayMeta.asOfDate}`
  };
}

function buildDailySeriesFromYahooResult(result) {
  const timestamps = result?.timestamp || [];
  const quote = result?.indicators?.quote?.[0] || {};
  const opens = quote.open || [];
  const highs = quote.high || [];
  const lows = quote.low || [];
  const closes = quote.close || [];
  const volumes = quote.volume || [];
  const points = [];
  for (let i = 0; i < timestamps.length; i += 1) {
    const close = Number(closes[i]);
    if (!Number.isFinite(close)) continue;
    const date = new Date(Number(timestamps[i]) * 1000).toISOString().slice(0, 10);
    const last = points[points.length - 1];
    const point = {
      date,
      open: Number.isFinite(Number(opens[i])) ? Number(Number(opens[i]).toFixed(4)) : Number(close.toFixed(4)),
      high: Number.isFinite(Number(highs[i])) ? Number(Number(highs[i]).toFixed(4)) : Number(close.toFixed(4)),
      low: Number.isFinite(Number(lows[i])) ? Number(Number(lows[i]).toFixed(4)) : Number(close.toFixed(4)),
      close: Number(close.toFixed(4)),
      volume: Number.isFinite(Number(volumes[i])) ? Number(volumes[i]) : null,
      amount: null,
      turnover: null
    };
    if (last && last.date === date) {
      Object.assign(last, point);
      continue;
    }
    points.push(point);
  }
  return points;
}

async function fetchHistoricalInstrumentSeries(entry, { range = '1y', interval = '1d', asOfDate = '' } = {}) {
  const yahooSymbol = normalizeYahooSymbol(entry.yahoo || entry.symbol || entry.code || '');
  if (!yahooSymbol) throw new Error('missing symbol');
  const result = await fetchYahooChart(yahooSymbol, { interval, range });
  const points = sliceHistoricalPointsAsOf(buildDailySeriesFromYahooResult(result), asOfDate);
  return {
    symbol: yahooSymbol,
    label: entry.label || entry.name || entry.id || yahooSymbol,
    points
  };
}

function buildDailySeriesFromLegacyKlines(klines = []) {
  const points = [];
  for (const row of klines || []) {
    const parts = String(row || '').split(',');
    if (parts.length < 6) continue;
    const date = String(parts[0] || '').trim();
    const open = Number(parts[1]);
    const close = Number(parts[2]);
    const high = Number(parts[3]);
    const low = Number(parts[4]);
    const volume = Number(parts[5]);
    const amount = Number(parts[6]);
    if (!date || !Number.isFinite(close)) continue;
    points.push({
      date,
      open: Number.isFinite(open) ? Number(open) : Number(close),
      high: Number.isFinite(high) ? Number(high) : Number(close),
      low: Number.isFinite(low) ? Number(low) : Number(close),
      close: Number(close),
      volume: Number.isFinite(volume) ? Number(volume) : null,
      amount: Number.isFinite(amount) ? Number(amount) : null,
      turnover: null
    });
  }
  return points;
}

function sliceHistoricalPointsAsOf(points = [], asOfDate = '', limit = 0) {
  const targetDate = normalizeReplayAsOfDate(asOfDate);
  const rows = Array.isArray(points) ? points : [];
  const filtered = targetDate
    ? rows.filter(item => String(item?.date || '') <= targetDate)
    : rows;
  if (Number(limit || 0) > 0 && filtered.length > Number(limit || 0)) {
    return filtered.slice(-Number(limit || 0));
  }
  return filtered;
}

async function fetchHistoricalBarsForCnCode(code = '', limit = 260, { asOfDate = '' } = {}) {
  const normalized = String(code || '').trim().replace(/[^0-9]/g, '').slice(0, 6);
  if (!/^\d{6}$/.test(normalized)) throw new Error('bad cn code');
  const secid = toSecId(normalized);
  if (!secid) throw new Error('bad cn secid');
  const url = `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${secid}&klt=101&fqt=1&lmt=${Math.max(120, Number(limit || 260))}&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57`;
  const east = await fetchJson(url, 6500).then(json => json?.data || null).catch(() => null);
  const eastPoints = buildDailySeriesFromLegacyKlines(east?.klines || []);
  const eastFiltered = sliceHistoricalPointsAsOf(eastPoints, asOfDate, limit);
  if (eastFiltered.length >= 120) return { symbol: normalized, label: normalized, points: eastFiltered };
  const fallback = await fetchTencentKline(normalized, { timeoutMs: 4200 }).catch(() => null);
  const fallbackPoints = buildDailySeriesFromLegacyKlines(fallback?.klines || []);
  const fallbackFiltered = sliceHistoricalPointsAsOf(fallbackPoints, asOfDate, limit);
  return {
    symbol: normalized,
    label: normalized,
    points: eastFiltered.length >= fallbackFiltered.length ? eastFiltered : fallbackFiltered
  };
}

function averageHistoricalSeries(seriesList = [], label = '组合') {
  const buckets = new Map();
  for (const series of seriesList || []) {
    for (const point of series?.points || []) {
      if (!buckets.has(point.date)) buckets.set(point.date, []);
      buckets.get(point.date).push(Number(point.close));
    }
  }
  const dates = [...buckets.keys()].sort();
  const points = dates
    .map(date => {
      const values = (buckets.get(date) || []).filter(Number.isFinite);
      if (!values.length) return null;
      return {
        date,
        close: Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(4))
      };
    })
    .filter(Boolean);
  return { label, points };
}

function buildFusionStrategyBoards() {
  return [
    { name: '沪深A', members: [MARKET_HUB_MODE_DEFS.cn.primaries[0]] },
    { name: '港股', members: [MARKET_HUB_MODE_DEFS.hk.primaries[0]] },
    { name: '日股', members: [MARKET_HUB_MODE_DEFS.jp.primaries[0]] },
    { name: '韩股', members: [MARKET_HUB_MODE_DEFS.kr.primaries[0]] }
  ];
}

function getStrategyBoardCatalog(mode) {
  if (mode === 'fusion') return buildFusionStrategyBoards();
  if (mode === 'cn') return (MARKET_HUB_STRATEGY_BOARDS.cn || []).slice(0, 4);
  return MARKET_HUB_PROXY_BOARDS[mode] || [];
}

function reindexSeriesToDates(points = [], dates = []) {
  const source = [...(points || [])].sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const normalized = [];
  let pointer = 0;
  let last = null;
  for (const date of dates || []) {
    while (pointer < source.length && String(source[pointer].date) <= String(date)) {
      last = source[pointer];
      pointer += 1;
    }
    if (!last) {
      normalized.push({ date, close: null });
      continue;
    }
    normalized.push({ date, close: Number(last.close) });
  }
  return normalized;
}

function rollingAverage(points = [], index, period) {
  if (index < period - 1) return null;
  let sum = 0;
  for (let i = index - period + 1; i <= index; i += 1) {
    const close = Number(points[i]?.close);
    if (!Number.isFinite(close)) return null;
    sum += close;
  }
  return sum / period;
}

function rollingHigh(points = [], index, period) {
  if (index < period) return null;
  let high = -Infinity;
  for (let i = index - period; i < index; i += 1) {
    const close = Number(points[i]?.close);
    if (!Number.isFinite(close)) continue;
    if (close > high) high = close;
  }
  return Number.isFinite(high) ? high : null;
}

function momentumPct(points = [], index, lookback) {
  if (index < lookback) return null;
  const current = Number(points[index]?.close);
  const past = Number(points[index - lookback]?.close);
  if (!Number.isFinite(current) || !Number.isFinite(past) || !past) return null;
  return ((current / past) - 1) * 100;
}

function buildTradeMetrics(trades = []) {
  const valid = (trades || []).filter(item => Number.isFinite(Number(item?.returnPct)));
  const winRows = valid.filter(item => Number(item.returnPct) > 0);
  const lossRows = valid.filter(item => Number(item.returnPct) < 0);
  const wins = winRows.length;
  const grossProfit = winRows.reduce((sum, item) => sum + Number(item.returnPct || 0), 0);
  const grossLoss = Math.abs(lossRows.reduce((sum, item) => sum + Number(item.returnPct || 0), 0));
  const avgTradeReturnPct = valid.length
    ? valid.reduce((sum, item) => sum + Number(item.returnPct || 0), 0) / valid.length
    : 0;
  const avgWinPct = winRows.length
    ? grossProfit / winRows.length
    : 0;
  const avgLossPct = lossRows.length
    ? grossLoss / lossRows.length
    : 0;
  const profitFactor = grossLoss > 0
    ? grossProfit / grossLoss
    : (grossProfit > 0 ? 99 : 0);
  const payoffRatio = avgLossPct > 0 ? (avgWinPct / avgLossPct) : null;
  return {
    tradeCount: valid.length,
    winRatePct: valid.length ? Number(((wins / valid.length) * 100).toFixed(1)) : 0,
    avgTradeReturnPct: Number(avgTradeReturnPct.toFixed(2)),
    avgWinPct: Number(avgWinPct.toFixed(2)),
    avgLossPct: Number(avgLossPct.toFixed(2)),
    profitFactor: Number(profitFactor.toFixed(2)),
    payoffRatio: payoffRatio == null ? null : Number(payoffRatio.toFixed(2))
  };
}

function buildPerformanceMetrics(curve = [], trades = [], exposureDays = 0) {
  if (!curve.length) {
    return {
      totalReturnPct: 0,
      annualizedReturnPct: 0,
      maxDrawdownPct: 0,
      sharpe: 0,
      exposurePct: 0,
      qualityScore: 0,
      tradeCount: 0,
      winRatePct: 0,
      avgTradeReturnPct: 0,
      avgWinPct: 0,
      avgLossPct: 0,
      profitFactor: 0,
      payoffRatio: null
    };
  }
  const values = curve.map(item => Number(item.value)).filter(Number.isFinite);
  const returns = [];
  for (let i = 1; i < values.length; i += 1) {
    const prev = values[i - 1];
    const next = values[i];
    if (!prev) continue;
    returns.push((next / prev) - 1);
  }
  const totalReturnPct = ((values[values.length - 1] / values[0]) - 1) * 100;
  const annualizedReturnPct = returns.length
    ? ((Math.pow(values[values.length - 1] / values[0], 252 / Math.max(1, returns.length)) - 1) * 100)
    : 0;
  let peak = values[0];
  let maxDrawdownPct = 0;
  for (const value of values) {
    if (value > peak) peak = value;
    if (peak > 0) {
      const drawdown = ((value / peak) - 1) * 100;
      if (drawdown < maxDrawdownPct) maxDrawdownPct = drawdown;
    }
  }
  const avgReturn = returns.length ? returns.reduce((sum, value) => sum + value, 0) / returns.length : 0;
  const variance = returns.length
    ? returns.reduce((sum, value) => sum + ((value - avgReturn) ** 2), 0) / Math.max(1, returns.length - 1)
    : 0;
  const std = Math.sqrt(Math.max(variance, 0));
  const sharpe = std > 0 ? (avgReturn / std) * Math.sqrt(252) : 0;
  const tradeMetrics = buildTradeMetrics(trades);
  const exposurePct = returns.length ? (exposureDays / returns.length) * 100 : 0;
  const qualityScore = clamp(Math.round(
    52
    + totalReturnPct * 0.5
    + annualizedReturnPct * 0.25
    + sharpe * 8
    + tradeMetrics.winRatePct * 0.15
    + exposurePct * 0.05
    + maxDrawdownPct * 0.8
  ), 5, 98);
  return {
    totalReturnPct: Number(totalReturnPct.toFixed(2)),
    annualizedReturnPct: Number(annualizedReturnPct.toFixed(2)),
    maxDrawdownPct: Number(maxDrawdownPct.toFixed(2)),
    sharpe: Number(sharpe.toFixed(2)),
    exposurePct: Number(exposurePct.toFixed(1)),
    qualityScore,
    tradeCount: tradeMetrics.tradeCount,
    winRatePct: tradeMetrics.winRatePct,
    avgTradeReturnPct: tradeMetrics.avgTradeReturnPct,
    avgWinPct: tradeMetrics.avgWinPct,
    avgLossPct: tradeMetrics.avgLossPct,
    profitFactor: tradeMetrics.profitFactor,
    payoffRatio: tradeMetrics.payoffRatio
  };
}

function buildCurvePoints(curve = []) {
  return curve.map(item => ({
    time: item.date,
    value: Number(item.value.toFixed(4))
  }));
}

function normalizeBacktestCurve(curve = []) {
  return (curve || [])
    .map(item => {
      const date = String(item?.date || item?.time || '').trim();
      const value = Number(item?.value);
      if (!date || !Number.isFinite(value)) return null;
      return { date, value };
    })
    .filter(Boolean);
}

function estimateCurveExposureDays(curve = []) {
  let exposureDays = 0;
  for (let i = 1; i < curve.length; i += 1) {
    const prev = Number(curve[i - 1]?.value);
    const next = Number(curve[i]?.value);
    if (!Number.isFinite(prev) || !Number.isFinite(next) || !prev) continue;
    if (Math.abs((next / prev) - 1) > 1e-8) exposureDays += 1;
  }
  return exposureDays;
}

function filterTradesByWindow(trades = [], startDate = '', endDate = '') {
  return (trades || []).filter(item => {
    const exitDate = String(item?.exitDate || item?.date || '').trim();
    if (!exitDate) return false;
    if (startDate && exitDate < startDate) return false;
    if (endDate && exitDate > endDate) return false;
    return true;
  });
}

function buildCurveWindowMetrics(curve = [], trades = [], startIndex = 0, endIndex = (curve || []).length - 1) {
  const rows = normalizeBacktestCurve(curve);
  if (rows.length < 25) return null;
  const safeStart = Math.max(0, startIndex);
  const safeEnd = Math.min(rows.length - 1, endIndex);
  const slice = rows.slice(safeStart, safeEnd + 1);
  if (slice.length < 20) return null;
  const base = Number(slice[0]?.value);
  if (!Number.isFinite(base) || base <= 0) return null;
  const normalizedCurve = slice.map(item => ({
    date: item.date,
    value: Number((Number(item.value) / base).toFixed(6))
  }));
  const startDate = normalizedCurve[0]?.date || '';
  const endDate = normalizedCurve[normalizedCurve.length - 1]?.date || '';
  return {
    startDate,
    endDate,
    coverageDays: normalizedCurve.length,
    metrics: buildPerformanceMetrics(
      normalizedCurve,
      filterTradesByWindow(trades, startDate, endDate),
      estimateCurveExposureDays(normalizedCurve)
    )
  };
}

function buildWalkForwardValidation(backtest = {}) {
  const curve = normalizeBacktestCurve(backtest?.curve || backtest?.equityCurve || []);
  if (curve.length < 120) return null;
  const total = curve.length;
  const testDays = clamp(Math.floor(total * 0.18), 24, 70);
  let trainDays = clamp(Math.floor(total * 0.52), 80, total - testDays - 20);
  if ((trainDays + testDays) >= total) trainDays = Math.max(80, total - testDays - 1);
  const stepDays = clamp(Math.floor(testDays * 0.5), 15, testDays);
  const windows = [];
  for (let trainEnd = trainDays - 1; trainEnd + testDays < total; trainEnd += stepDays) {
    const trainStart = Math.max(0, trainEnd - trainDays + 1);
    const testStart = trainEnd + 1;
    const testEnd = Math.min(total - 1, testStart + testDays - 1);
    const inSample = buildCurveWindowMetrics(curve, backtest?.trades || [], trainStart, trainEnd);
    const outOfSample = buildCurveWindowMetrics(curve, backtest?.trades || [], testStart, testEnd);
    if (!inSample || !outOfSample) continue;
    const inQuality = Number(inSample.metrics?.qualityScore || 0);
    const outQuality = Number(outOfSample.metrics?.qualityScore || 0);
    windows.push({
      index: windows.length + 1,
      splitDate: curve[trainEnd]?.date || null,
      inSample,
      outOfSample,
      qualityGap: Math.abs(inQuality - outQuality),
      passed: outQuality >= 72 && Number(outOfSample.metrics?.maxDrawdownPct || 0) >= -12 && Number(outOfSample.metrics?.totalReturnPct || 0) > 0
    });
    if (windows.length >= 6) break;
  }
  if (!windows.length) {
    const splitIndex = clamp(Math.floor(curve.length * 0.7), 50, curve.length - 40);
    const inSample = buildCurveWindowMetrics(curve, backtest?.trades || [], 0, splitIndex);
    const outOfSample = buildCurveWindowMetrics(curve, backtest?.trades || [], splitIndex + 1, curve.length - 1);
    if (!inSample || !outOfSample) return null;
    windows.push({
      index: 1,
      splitDate: curve[splitIndex]?.date || null,
      inSample,
      outOfSample,
      qualityGap: Math.abs(Number(inSample.metrics?.qualityScore || 0) - Number(outOfSample.metrics?.qualityScore || 0)),
      passed: Number(outOfSample.metrics?.qualityScore || 0) >= 72
        && Number(outOfSample.metrics?.maxDrawdownPct || 0) >= -12
        && Number(outOfSample.metrics?.totalReturnPct || 0) > 0
    });
  }
  const outQualities = windows.map(item => Number(item.outOfSample?.metrics?.qualityScore || 0));
  const outReturns = windows.map(item => Number(item.outOfSample?.metrics?.totalReturnPct || 0));
  const qualityGaps = windows.map(item => Number(item.qualityGap || 0));
  const avgOutQuality = outQualities.reduce((sum, value) => sum + value, 0) / Math.max(1, outQualities.length);
  const avgGap = qualityGaps.reduce((sum, value) => sum + value, 0) / Math.max(1, qualityGaps.length);
  const outMean = avgOutQuality;
  const outVariance = outQualities.reduce((sum, value) => sum + ((value - outMean) ** 2), 0) / Math.max(1, outQualities.length);
  const outStd = Math.sqrt(Math.max(outVariance, 0));
  const passRatePct = (windows.filter(item => item.passed).length / Math.max(1, windows.length)) * 100;
  const positiveRatePct = (outReturns.filter(value => value > 0).length / Math.max(1, outReturns.length)) * 100;
  const consistencyScore = clamp(
    Math.round(100 - (avgGap * 1.05) - (outStd * 1.15)),
    5,
    98
  );
  const stabilityScore = clamp(
    Math.round((passRatePct * 0.6) + (positiveRatePct * 0.4)),
    5,
    98
  );
  const validationScore = clamp(
    Math.round((avgOutQuality * 0.64) + (consistencyScore * 0.18) + (stabilityScore * 0.18)),
    5,
    98
  );
  const primary = windows[windows.length - 1];
  const outQuality = Number(primary?.outOfSample?.metrics?.qualityScore || 0);
  const verdict = validationScore >= 76 && passRatePct >= 60
    ? '滚动样本外通过'
    : validationScore >= 60 && passRatePct >= 34
      ? '继续观察'
      : '回炉重构';
  return {
    mode: windows.length > 1 ? 'rolling' : 'single',
    splitDate: primary?.splitDate || null,
    inSample: primary?.inSample || null,
    outOfSample: primary?.outOfSample || null,
    windowCount: windows.length,
    trainDays,
    testDays,
    stepDays,
    passRatePct: Number(passRatePct.toFixed(1)),
    stabilityScore,
    averageOutQuality: Number(avgOutQuality.toFixed(1)),
    consistencyScore,
    validationScore,
    verdict,
    windows: windows.map(item => ({
      index: item.index,
      splitDate: item.splitDate,
      passed: item.passed,
      qualityGap: Number(item.qualityGap.toFixed(1)),
      inSample: item.inSample,
      outOfSample: item.outOfSample
    }))
  };
}

function walkTdxNode(node, path, visitor) {
  if (!node || typeof node !== 'object') return;
  visitor(node, path);
  if (node.type === 'BinaryExpression') {
    walkTdxNode(node.left, [...path, 'left'], visitor);
    walkTdxNode(node.right, [...path, 'right'], visitor);
    return;
  }
  if (node.type === 'UnaryExpression') {
    walkTdxNode(node.argument, [...path, 'argument'], visitor);
    return;
  }
  if (node.type === 'CallExpression') {
    (node.arguments || []).forEach((arg, index) => walkTdxNode(arg, [...path, 'arguments', index], visitor));
  }
}

function getTdxFormulaParamIndexes(name = '', argLength = 0) {
  switch (String(name || '').toUpperCase()) {
    case 'MA':
    case 'EMA':
    case 'EXPMA':
    case 'WMA':
    case 'REF':
    case 'HHV':
    case 'HHVBARS':
    case 'LLV':
    case 'LLVBARS':
    case 'COUNT':
    case 'EVERY':
    case 'EXIST':
    case 'FILTER':
      return argLength >= 2 ? [1] : [0];
    case 'SMA':
      return argLength >= 3 ? [1, 2] : [0, 1].slice(0, argLength);
    case 'LONGCROSS':
      return argLength >= 3 ? [2] : [];
    case 'LAST':
      return argLength >= 2 ? [1] : [];
    case 'MACD':
      return argLength >= 4 ? [1, 2, 3] : [0, 1, 2].slice(0, argLength);
    case 'KDJ':
      return argLength >= 6 ? [3, 4, 5] : [0, 1, 2].slice(0, argLength);
    case 'RSI':
      return argLength >= 2 ? [1] : [0].slice(0, argLength);
    case 'WR':
    case 'WMSR':
      return argLength >= 4 ? [3] : [0].slice(0, argLength);
    case 'ATR':
      return argLength >= 4 ? [3] : [0].slice(0, argLength);
    case 'BIAS':
    case 'ROC':
    case 'MTM':
      return argLength >= 2 ? [1] : [0].slice(0, argLength);
    case 'CCI':
      return argLength >= 4 ? [3] : [0].slice(0, argLength);
    case 'BOLL':
      return argLength >= 3 ? [1] : [0].slice(0, argLength);
    default:
      return [];
  }
}

function collectTdxTunableParams(formula = null) {
  const rows = [];
  const seen = new Set();
  if (!formula?.statements?.length) return rows;
  for (let statementIndex = 0; statementIndex < formula.statements.length; statementIndex += 1) {
    const statement = formula.statements[statementIndex];
    const root = statement?.expression;
    if (!root) continue;
    walkTdxNode(root, ['statements', statementIndex, 'expression'], (node, path) => {
      if (node?.type !== 'CallExpression') return;
      const functionName = String(node.callee?.name || '').toUpperCase();
      const rawArgs = Array.isArray(node.arguments) ? node.arguments : [];
      const effectiveLength = rawArgs.filter(item => !(item?.type === 'Literal' && item?.valueType === 'string')).length;
      const indexes = getTdxFormulaParamIndexes(functionName, effectiveLength);
      for (const index of indexes) {
        const argNode = rawArgs[index];
        const value = Number(argNode?.value);
        if (!argNode || argNode.type !== 'Literal' || argNode.valueType === 'string') continue;
        if (!Number.isFinite(value) || !Number.isInteger(value) || value < 2 || value > 250) continue;
        const key = `${functionName}:${path.join('.')}.arguments.${index}`;
        if (seen.has(key)) continue;
        seen.add(key);
        rows.push({
          functionName,
          value,
          argIndex: index,
          path: [...path, 'arguments', index]
        });
      }
    });
  }
  return rows;
}

function getNestedValue(root, path = []) {
  let cursor = root;
  for (const key of path) {
    if (cursor == null) return null;
    cursor = cursor[key];
  }
  return cursor;
}

function cloneTdxFormula(formula = null) {
  return formula ? JSON.parse(JSON.stringify(formula)) : null;
}

function buildTdxPerturbationStep(value = 0) {
  const num = Math.abs(Number(value) || 0);
  if (num >= 90) return 12;
  if (num >= 55) return 8;
  if (num >= 34) return 5;
  if (num >= 18) return 3;
  if (num >= 9) return 2;
  return 1;
}

function serializeTdxNode(node = null) {
  if (!node || typeof node !== 'object') return '';
  if (node.type === 'Literal') {
    if (node.valueType === 'string') return `'${String(node.value || '').replace(/'/g, "\\'")}'`;
    return String(node.raw || node.value);
  }
  if (node.type === 'Identifier') return String(node.raw || node.name || '');
  if (node.type === 'UnaryExpression') return `${node.operator}${serializeTdxNode(node.argument)}`;
  if (node.type === 'BinaryExpression') return `(${serializeTdxNode(node.left)} ${node.operator} ${serializeTdxNode(node.right)})`;
  if (node.type === 'CallExpression') {
    return `${String(node.callee?.raw || node.callee?.name || '')}(${(node.arguments || []).map(arg => serializeTdxNode(arg)).join(',')})`;
  }
  return '';
}

function serializeTdxFormula(formula = null) {
  if (!formula?.statements?.length) return '';
  return `${formula.statements.map(statement => {
    if (statement.type === 'AssignmentStatement') return `${statement.targetRaw || statement.target}:=${serializeTdxNode(statement.expression)}`;
    if (statement.type === 'OutputStatement') return `${statement.targetRaw || statement.target}:${serializeTdxNode(statement.expression)}`;
    return serializeTdxNode(statement.expression);
  }).join(';')};`;
}

function summarizePerturbationVariant(label = '', validation = null, metrics = null) {
  return {
    label,
    validationScore: Number(validation?.validationScore || 0),
    verdict: validation?.verdict || '未验证',
    passRatePct: Number(validation?.passRatePct || 0),
    totalReturnPct: Number(metrics?.totalReturnPct || 0),
    maxDrawdownPct: Number(metrics?.maxDrawdownPct || 0)
  };
}

function setNestedValue(root, path = [], nextValue) {
  if (!root || !Array.isArray(path) || !path.length) return false;
  let cursor = root;
  for (let i = 0; i < path.length - 1; i += 1) {
    const key = path[i];
    if (cursor == null) return false;
    cursor = cursor[key];
  }
  if (cursor == null) return false;
  cursor[path[path.length - 1]] = nextValue;
  return true;
}

function buildTdxGridCandidateValues(param = {}) {
  const base = Math.max(2, Math.min(250, Number(param?.value || 0) || 2));
  const step = buildTdxPerturbationStep(base);
  const values = new Set([base]);
  values.add(Math.max(2, base - step));
  values.add(Math.min(250, base + step));
  if (step > 1) {
    values.add(Math.max(2, base - Math.max(1, Math.round(step / 2))));
    values.add(Math.min(250, base + Math.max(1, Math.round(step / 2))));
  }
  return Array.from(values)
    .filter(Number.isFinite)
    .sort((a, b) => a - b)
    .slice(0, 3);
}

function buildTdxGridCombinations(params = []) {
  if (!params.length) return [];
  const valueSets = params.map(param => buildTdxGridCandidateValues(param));
  const combos = [];
  function walk(index, current) {
    if (index >= params.length) {
      combos.push(current.map(item => ({ ...item })));
      return;
    }
    for (const value of valueSets[index]) {
      current.push({
        functionName: params[index].functionName,
        argIndex: params[index].argIndex,
        path: params[index].path,
        from: params[index].value,
        to: value
      });
      walk(index + 1, current);
      current.pop();
      if (combos.length >= 12) return;
    }
  }
  walk(0, []);
  return combos;
}

function summarizeGridVariant(label = '', metrics = null, validation = null, overrides = []) {
  const validationScore = Number(validation?.validationScore || 0);
  const qualityScore = Number(metrics?.qualityScore || 0);
  const totalReturnPct = Number(metrics?.totalReturnPct || 0);
  const maxDrawdownPct = Number(metrics?.maxDrawdownPct || 0);
  const score = clamp(
    Math.round((validationScore * 0.58) + (qualityScore * 0.22) + (Math.max(totalReturnPct, -20) * 0.65) + (Math.max(maxDrawdownPct, -18) * 0.55)),
    5,
    99
  );
  return {
    label,
    score,
    validationScore,
    qualityScore,
    totalReturnPct,
    maxDrawdownPct,
    passRatePct: Number(validation?.passRatePct || 0),
    verdict: validation?.verdict || '未验证',
    overrides
  };
}

function buildTdxRobustnessValidation(context = {}, baseBacktest = null) {
  const formulaText = String(context?.formula || '').trim();
  const assetSeries = context?.assetSeries || null;
  if (!formulaText || !assetSeries?.points?.length) return null;
  const parsedFormula = parseTdxFormula(formulaText);
  const tunables = collectTdxTunableParams(parsedFormula).slice(0, 2);
  if (!tunables.length) return null;
  const baseValidation = buildWalkForwardValidation(baseBacktest || {});
  const baseScore = Number(baseValidation?.validationScore || baseBacktest?.metrics?.qualityScore || 0);
  const variants = [];
  for (const param of tunables) {
    const step = buildTdxPerturbationStep(param.value);
    const candidates = [
      Math.max(2, param.value - step),
      Math.min(250, param.value + step)
    ].filter((value, index, list) => value !== param.value && list.indexOf(value) === index);
    for (const nextValue of candidates) {
      try {
        const clone = cloneTdxFormula(parsedFormula);
        const node = getNestedValue(clone, param.path);
        if (!node) continue;
        node.value = nextValue;
        node.raw = String(nextValue);
        const variantFormula = serializeTdxFormula(clone);
        const variantBacktest = buildTdxFormulaBacktest({
          name: context?.name || '通达信扰动回测',
          formula: variantFormula,
          symbol: assetSeries.symbol,
          assetMode: assetSeries.mode
        }, assetSeries);
        const variantValidation = buildWalkForwardValidation(variantBacktest);
        if (!variantValidation) continue;
        variants.push({
          functionName: param.functionName,
          parameterIndex: param.argIndex,
          from: param.value,
          to: nextValue,
          ...summarizePerturbationVariant(
            `${param.functionName}[${param.argIndex}] ${param.value}→${nextValue}`,
            variantValidation,
            variantBacktest.metrics
          )
        });
      } catch {}
      if (variants.length >= 4) break;
    }
    if (variants.length >= 4) break;
  }
  if (!variants.length) return null;
  const validationScores = variants.map(item => Number(item.validationScore || 0));
  const averageValidationScore = validationScores.reduce((sum, value) => sum + value, 0) / Math.max(1, validationScores.length);
  const worstValidationScore = Math.min(...validationScores);
  const averageGap = validationScores.reduce((sum, value) => sum + Math.abs(baseScore - value), 0) / Math.max(1, validationScores.length);
  const passRatePct = (variants.filter(item => item.validationScore >= 60 && item.totalReturnPct >= -2).length / variants.length) * 100;
  const robustnessScore = clamp(
    Math.round((averageValidationScore * 0.52) + (worstValidationScore * 0.28) + (passRatePct * 0.20) - (averageGap * 0.12)),
    5,
    98
  );
  const verdict = robustnessScore >= 76 && passRatePct >= 60
    ? '参数鲁棒'
    : robustnessScore >= 60
      ? '可观察'
      : '参数脆弱';
  return {
    score: robustnessScore,
    verdict,
    tunableCount: tunables.length,
    testedVariants: variants.length,
    averageValidationScore: Number(averageValidationScore.toFixed(1)),
    worstValidationScore: Number(worstValidationScore.toFixed(1)),
    passRatePct: Number(passRatePct.toFixed(1)),
    variants
  };
}

function buildTdxParameterGridSearch(context = {}, baseBacktest = null) {
  const formulaText = String(context?.formula || '').trim();
  const assetSeries = context?.assetSeries || null;
  if (!formulaText || !assetSeries?.points?.length) return null;
  const parsedFormula = parseTdxFormula(formulaText);
  const tunables = collectTdxTunableParams(parsedFormula).slice(0, 2);
  if (!tunables.length) return null;
  const baseValidation = buildWalkForwardValidation(baseBacktest || {});
  const combos = buildTdxGridCombinations(tunables);
  if (!combos.length) return null;
  const variants = [];
  for (const combo of combos) {
    try {
      const clone = cloneTdxFormula(parsedFormula);
      for (const change of combo) {
        const valueNode = getNestedValue(clone, change.path);
        if (!valueNode) continue;
        valueNode.value = change.to;
        valueNode.raw = String(change.to);
      }
      const variantFormula = serializeTdxFormula(clone);
      const variantBacktest = buildTdxFormulaBacktest({
        name: context?.name || '通达信网格回测',
        formula: variantFormula,
        symbol: assetSeries.symbol,
        assetMode: assetSeries.mode
      }, assetSeries);
      const variantValidation = buildWalkForwardValidation(variantBacktest);
      if (!variantValidation) continue;
      variants.push({
        ...summarizeGridVariant(
          combo.map(change => `${change.functionName}[${change.argIndex}] ${change.to}`).join(' ｜ '),
          variantBacktest.metrics,
          variantValidation,
          combo.map(change => ({
            functionName: change.functionName,
            argIndex: change.argIndex,
            from: change.from,
            to: change.to
          }))
        ),
        formula: variantFormula
      });
    } catch {}
    if (variants.length >= 12) break;
  }
  if (!variants.length) return null;
  const ranked = variants.sort((a, b) => {
    if (Number(b.score || 0) !== Number(a.score || 0)) return Number(b.score || 0) - Number(a.score || 0);
    if (Number(b.validationScore || 0) !== Number(a.validationScore || 0)) return Number(b.validationScore || 0) - Number(a.validationScore || 0);
    return Number(b.totalReturnPct || 0) - Number(a.totalReturnPct || 0);
  });
  const currentLabel = tunables.map(param => `${param.functionName}[${param.argIndex}] ${param.value}`).join(' ｜ ');
  const currentRank = ranked.findIndex(item => item.overrides.every(change => change.from === change.to)) + 1;
  const best = ranked[0];
  const current = ranked[Math.max(0, currentRank - 1)] || ranked.find(item => item.label === currentLabel) || null;
  const improvement = best && current ? Number((best.score - current.score).toFixed(1)) : 0;
  const verdict = improvement >= 8
    ? '建议调参'
    : improvement >= 3
      ? '可微调'
      : '当前参数接近最优';
  return {
    score: Number(best?.score || 0),
    verdict,
    tunableCount: tunables.length,
    candidateCount: ranked.length,
    currentRank: currentRank || 1,
    currentScore: Number(current?.score || 0),
    bestScore: Number(best?.score || 0),
    improvement,
    bestLabel: best?.label || currentLabel,
    bestFormula: best?.formula || formulaText,
    candidates: ranked.slice(0, 6).map(item => ({
      label: item.label,
      score: item.score,
      validationScore: item.validationScore,
      totalReturnPct: item.totalReturnPct,
      maxDrawdownPct: item.maxDrawdownPct,
      verdict: item.verdict,
      overrides: item.overrides
    })),
    baseline: baseValidation ? {
      validationScore: Number(baseValidation.validationScore || 0),
      passRatePct: Number(baseValidation.passRatePct || 0)
    } : null
  };
}

function enrichBacktestAnalytics(backtest = {}, options = {}) {
  if (!backtest || typeof backtest !== 'object') return backtest;
  const validation = buildWalkForwardValidation(backtest);
  const baseQuality = Number(backtest?.metrics?.qualityScore || 0);
  const validationScore = Number(validation?.validationScore || 0);
  const robustness = options.includeRobustness
    ? buildTdxRobustnessValidation(options.context || {}, backtest)
    : null;
  const robustnessScore = Number(robustness?.score || 0);
  const gridSearch = options.includeGridSearch
    ? buildTdxParameterGridSearch(options.context || {}, backtest)
    : null;
  const gridScore = Number(gridSearch?.bestScore || 0);
  const labScore = clamp(
    Math.round(validation
      ? (robustness || gridSearch
          ? ((baseQuality * 0.44) + (validationScore * 0.28) + (robustnessScore * 0.14) + (gridScore * 0.14))
          : ((baseQuality * 0.62) + (validationScore * 0.38)))
      : baseQuality),
    5,
    99
  );
  const extraFactors = [];
  extraFactors.push({ label: '综合分', value: String(labScore) });
  if (validation) {
    extraFactors.push({ label: '样本外分', value: String(validationScore) });
    extraFactors.push({ label: '验证窗口', value: String(validation.windowCount || 1) });
    extraFactors.push({ label: '通过率', value: `${Number(validation.passRatePct || 0).toFixed(0)}%` });
    extraFactors.push({
      label: '样本外收益',
      value: `${Number(validation.outOfSample?.metrics?.totalReturnPct || 0).toFixed(2)}%`
    });
  }
  if (robustness) {
    extraFactors.push({ label: '扰动鲁棒', value: String(robustnessScore) });
    extraFactors.push({ label: '扰动通过率', value: `${Number(robustness.passRatePct || 0).toFixed(0)}%` });
  }
  if (gridSearch) {
    extraFactors.push({ label: '网格最优', value: String(gridScore) });
    extraFactors.push({ label: '当前排名', value: `${Number(gridSearch.currentRank || 1)}/${Number(gridSearch.candidateCount || 1)}` });
  }
  const mergedFactors = [...(Array.isArray(backtest.factors) ? backtest.factors : []), ...extraFactors].slice(0, 8);
  return {
    ...backtest,
    factors: mergedFactors,
    validation,
    robustness,
    gridSearch,
    metrics: {
      ...(backtest.metrics || {}),
      labScore,
      validationScore: validation ? validationScore : null,
      robustnessScore: robustness ? robustnessScore : null,
      gridScore: gridSearch ? gridScore : null
    }
  };
}

function ensureTdxStrategyMode(mode) {
  const resolvedMode = normalizeMarketMode(mode);
  if (!store.marketHub.tdxStrategies || typeof store.marketHub.tdxStrategies !== 'object') store.marketHub.tdxStrategies = {};
  if (!store.marketHub.tdxStrategies[resolvedMode] || typeof store.marketHub.tdxStrategies[resolvedMode] !== 'object') {
    store.marketHub.tdxStrategies[resolvedMode] = {
      enabled: false,
      name: '',
      symbol: '',
      symbolInput: '',
      assetMode: resolvedMode,
      formula: '',
      scanEnabled: true,
      scanLimit: 12,
      scanSource: 'mode',
      updatedAt: null,
      lastRunAt: null,
      lastError: null,
      lastSignal: null,
      lastSignalAt: null,
      lastScanAt: null,
      lastScanCount: 0,
      lastScanActiveCount: 0
    };
  }
  return store.marketHub.tdxStrategies[resolvedMode];
}

function snapshotTdxStrategyConfig(mode) {
  const bucket = ensureTdxStrategyMode(mode);
  return {
    enabled: !!bucket.enabled,
    name: String(bucket.name || '').trim(),
    symbol: String(bucket.symbol || '').trim(),
    symbolInput: String(bucket.symbolInput || '').trim(),
    assetMode: normalizeMarketMode(bucket.assetMode || mode),
    formula: String(bucket.formula || ''),
    scanEnabled: bucket.scanEnabled !== false,
    scanLimit: Math.max(4, Math.min(24, Number(bucket.scanLimit || 12) || 12)),
    scanSource: ['mode', 'watchlist', 'tdx'].includes(String(bucket.scanSource || '').trim()) ? String(bucket.scanSource || 'mode').trim() : 'mode',
    updatedAt: bucket.updatedAt || null,
    lastRunAt: bucket.lastRunAt || null,
    lastError: bucket.lastError || null,
    lastSignal: bucket.lastSignal || null,
    lastSignalAt: bucket.lastSignalAt || null,
    lastScanAt: bucket.lastScanAt || null,
    lastScanCount: Math.max(0, Number(bucket.lastScanCount || 0)),
    lastScanActiveCount: Math.max(0, Number(bucket.lastScanActiveCount || 0))
  };
}

function saveTdxStrategyConfig(mode, payload = {}) {
  const resolvedMode = normalizeMarketMode(mode);
  const bucket = ensureTdxStrategyMode(resolvedMode);
  const rawSymbol = String(payload.symbolInput || payload.symbol || '').trim();
  const parsedSymbol = parseTongdaxinSymbol(rawSymbol, resolvedMode);
  const assetMode = parsedSymbol.accepted ? parsedSymbol.market : inferLegacyModeFromSymbol(rawSymbol || resolvedMode);
  bucket.enabled = payload.enabled === undefined ? true : !!payload.enabled;
  bucket.name = String(payload.name || '').trim();
  bucket.symbolInput = rawSymbol;
  bucket.symbol = parsedSymbol.accepted
    ? parsedSymbol.normalized
    : normalizeLegacyCode(assetMode || resolvedMode, rawSymbol);
  bucket.assetMode = normalizeMarketMode(assetMode || resolvedMode);
  bucket.formula = String(payload.formula || '').trim();
  bucket.scanEnabled = payload.scanEnabled === undefined ? true : !!payload.scanEnabled;
  bucket.scanLimit = Math.max(4, Math.min(24, Number(payload.scanLimit || bucket.scanLimit || 12) || 12));
  bucket.scanSource = ['mode', 'watchlist', 'tdx'].includes(String(payload.scanSource || '').trim())
    ? String(payload.scanSource || '').trim()
    : (bucket.scanSource || 'mode');
  bucket.updatedAt = new Date().toISOString();
  if (payload.resetRuntime !== false) {
    bucket.lastRunAt = null;
    bucket.lastError = null;
    bucket.lastSignal = null;
    bucket.lastSignalAt = null;
    bucket.lastScanAt = null;
    bucket.lastScanCount = 0;
    bucket.lastScanActiveCount = 0;
  }
  return snapshotTdxStrategyConfig(resolvedMode);
}

function clearTdxStrategyConfig(mode) {
  const bucket = ensureTdxStrategyMode(mode);
  bucket.enabled = false;
  bucket.name = '';
  bucket.symbol = '';
  bucket.symbolInput = '';
  bucket.assetMode = normalizeMarketMode(mode);
  bucket.formula = '';
  bucket.scanEnabled = true;
  bucket.scanLimit = 12;
  bucket.scanSource = 'mode';
  bucket.updatedAt = new Date().toISOString();
  bucket.lastRunAt = null;
  bucket.lastError = null;
  bucket.lastSignal = null;
  bucket.lastSignalAt = null;
  bucket.lastScanAt = null;
  bucket.lastScanCount = 0;
  bucket.lastScanActiveCount = 0;
  return snapshotTdxStrategyConfig(mode);
}

function normalizeTdxRuntimeKey(value = '') {
  const raw = String(value ?? '');
  const normalized = typeof raw.normalize === 'function' ? raw.normalize('NFKC') : raw;
  return normalized
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9\u4E00-\u9FFF]+/g, '');
}

function uniqueCompactStrings(values = []) {
  return [...new Set((Array.isArray(values) ? values : [values])
    .map(item => String(item ?? '').trim())
    .filter(Boolean))];
}

function buildTdxCodeCandidates(mode, symbol = '') {
  const resolvedMode = normalizeMarketMode(mode);
  const normalized = normalizeLegacyCode(resolvedMode, symbol) || String(symbol || '').trim().toUpperCase();
  const values = new Set();
  const push = (value = '') => {
    const text = String(value || '').trim().toUpperCase();
    if (text) values.add(text);
  };

  push(normalized);
  push(symbol);

  if (resolvedMode === 'cn') {
    const code = String(normalized || '').replace(/[^0-9]/g, '').slice(0, 6);
    if (/^\d{6}$/.test(code)) {
      push(code);
      if (code.startsWith('6') || code.startsWith('9')) {
        push(`SH${code}`);
        push(`${code}.SS`);
      } else if (code.startsWith('4') || code.startsWith('8')) {
        push(`BJ${code}`);
        push(`${code}.BJ`);
      } else {
        push(`SZ${code}`);
        push(`${code}.SZ`);
      }
    }
  } else if (resolvedMode === 'hk') {
    const match = String(normalized).match(/(\d{1,5})/);
    if (match) {
      const compact = match[1];
      const padded = compact.padStart(4, '0');
      push(compact);
      push(padded);
      push(`${padded}.HK`);
      push(`HK${padded}`);
    }
  } else if (resolvedMode === 'jp') {
    const match = String(normalized).match(/(\d{4})/);
    if (match) {
      push(match[1]);
      push(`${match[1]}.T`);
      push(`T${match[1]}`);
      push(`JP${match[1]}`);
    }
  } else if (resolvedMode === 'kr') {
    const match = String(normalized).match(/(\d{6})/);
    if (match) {
      const code = match[1];
      const suffix = String(normalized).includes('.KQ') ? 'KQ' : 'KS';
      push(code);
      push(`${code}.${suffix}`);
      push(`${suffix}${code}`);
      push(`KR${code}`);
    }
  }

  return [...values];
}

function buildTdxMarketBoardAliases(mode, symbol = '') {
  const resolvedMode = normalizeMarketMode(mode);
  const normalized = normalizeLegacyCode(resolvedMode, symbol);
  const values = [];

  if (resolvedMode === 'cn') {
    values.push('沪深A', '沪深A股', 'A股', 'CN', '中国A股');
    if (/^(6|9)\d{5}$/.test(normalized)) values.push('上证A股', '上证', '沪市');
    else if (/^(4|8)\d{5}$/.test(normalized)) values.push('北交所', '北证');
    else values.push('深证A股', '深证', '深市');
    if (/^300\d{3}$/.test(normalized)) values.push('创业板');
    if (/^688\d{3}$/.test(normalized)) values.push('科创板');
  } else if (resolvedMode === 'hk') {
    values.push('港股', '香港', 'HK');
  } else if (resolvedMode === 'jp') {
    values.push('日股', '日本', 'JP');
  } else if (resolvedMode === 'kr') {
    values.push('韩股', '韩国', 'KR');
  }

  return uniqueCompactStrings(values);
}

function collectTdxCatalogBoardNames(mode, symbol = '') {
  const resolvedMode = normalizeMarketMode(mode);
  const normalized = normalizeLegacyCode(resolvedMode, symbol);
  const catalogs = resolvedMode === 'cn'
    ? [...(MARKET_HUB_STRATEGY_BOARDS.cn || [])]
    : [...(MARKET_HUB_PROXY_BOARDS[resolvedMode] || [])];
  return uniqueCompactStrings(catalogs
    .filter(board => (board.members || []).some(member => {
      const candidate = normalizeLegacyCode(
        resolvedMode,
        member?.yahoo || member?.alltick || member?.code || member?.symbol || member?.label
      );
      return candidate && candidate === normalized;
    }))
    .map(board => board.name));
}

function collectTdxOpenClawBoardNames(mode, symbol = '') {
  const resolvedMode = normalizeMarketMode(mode);
  const normalized = normalizeLegacyCode(resolvedMode, symbol);
  const sectors = buildModeSectorsFromOpenClawOverview(resolvedMode, resolvedMode === 'cn' ? 12 : 8);
  return uniqueCompactStrings(sectors
    .filter(sector => (sector.members || []).some(member => {
      const candidate = normalizeLegacyCode(
        resolvedMode,
        member?.symbol || member?.realtime_symbol || member?.label
      );
      return candidate && candidate === normalized;
    }))
    .map(sector => sector.name));
}

function buildTdxCnFinanceMap(quote = {}, fundamentals = {}, metrics = {}) {
  const price = Number(quote?.price || metrics?.price || 0);
  const volume = Number(quote?.volume || metrics?.volume || 0);
  const turnoverPct = Number(quote?.turnover ?? metrics?.turnover ?? 0);
  const totalMarketCap = Number(fundamentals?.totalMarketCap ?? metrics?.totalMarketCap ?? 0) > 0
    ? Number(fundamentals?.totalMarketCap ?? metrics?.totalMarketCap)
    : null;
  const floatMarketCap = Number(fundamentals?.floatMarketCap ?? metrics?.floatMarketCap ?? 0) > 0
    ? Number(fundamentals?.floatMarketCap ?? metrics?.floatMarketCap)
    : null;
  const totalShares = Number(fundamentals?.totalShares || 0) > 0
    ? Number(fundamentals.totalShares)
    : (totalMarketCap && price > 0 ? Number((totalMarketCap / price).toFixed(0)) : null);
  const floatSharesFromTurnover = turnoverPct > 0 && volume > 0
    ? Number(((volume * 10000) / turnoverPct).toFixed(0))
    : null;
  const floatShares = Number(fundamentals?.floatShares || 0) > 0
    ? Number(fundamentals.floatShares)
    : (floatMarketCap && price > 0 ? Number((floatMarketCap / price).toFixed(0)) : floatSharesFromTurnover);

  return {
    1: totalShares,
    7: floatShares,
    CAPITAL: floatShares,
    totalShares,
    floatShares,
    totalMarketCap: totalMarketCap || (totalShares && price > 0 ? Number((totalShares * price).toFixed(2)) : null),
    floatMarketCap: floatMarketCap || (floatShares && price > 0 ? Number((floatShares * price).toFixed(2)) : null),
    source: 'eastmoney-quote'
  };
}

async function buildTdxRuntimeContext(mode, symbol, { label = '', points = [] } = {}) {
  const resolvedMode = normalizeMarketMode(mode);
  const normalized = normalizeLegacyCode(resolvedMode, symbol) || String(symbol || '').trim().toUpperCase();
  const latestBar = Array.isArray(points) && points.length ? points[points.length - 1] : null;
  let displayName = String(label || normalized).trim() || normalized;
  let quote = null;
  let fundamentals = {};
  let finance = {};
  let cnMetrics = null;
  let companySurvey = null;
  let marketProfile = null;

  if (resolvedMode === 'cn' && /^\d{6}$/.test(normalized)) {
    const [snapshot, bulkMap, survey] = await Promise.all([
      getStockData(normalized).catch(() => null),
      fetchCnBulkQuotes([normalized], 6500).catch(() => new Map()),
      fetchCnCompanySurvey(normalized, { timeoutMs: 6500 }).catch(() => null)
    ]);
    cnMetrics = bulkMap.get(normalized) || null;
    companySurvey = survey || null;
    quote = snapshot?.quote || null;
    fundamentals = snapshot?.fundamentals || {};
    if (quote && cnMetrics) {
      quote = {
        ...quote,
        turnover: Number.isFinite(Number(cnMetrics.turnover)) ? Number(cnMetrics.turnover) : quote.turnover
      };
    }
    if (quote?.name) displayName = quote.name;
    else if (companySurvey?.name) displayName = companySurvey.name;
    finance = buildTdxCnFinanceMap(quote, fundamentals, {
      ...cnMetrics,
      volume: quote?.volume
    });
  } else {
    const [legacyQuote, yahooProfile] = await Promise.all([
      getLegacyQuoteSnapshot(resolvedMode, normalized).catch(() => null),
      fetchYahooSearchProfile(normalized, { timeoutMs: 6500 }).catch(() => null)
    ]);
    quote = legacyQuote;
    marketProfile = yahooProfile || null;
    if (quote?.name) displayName = quote.name;
    else if (marketProfile?.name) displayName = marketProfile.name;
  }

  const latestPrice = Number(quote?.price ?? latestBar?.close);
  const latestOpen = Number(quote?.open ?? latestBar?.open);
  const latestHigh = Number(quote?.high ?? latestBar?.high);
  const latestLow = Number(quote?.low ?? latestBar?.low);
  const latestVolume = Number(quote?.volume ?? latestBar?.volume);
  const latestPrevClose = Number(quote?.prevClose || 0);
  const industryName = String(
    companySurvey?.industry
    || fundamentals?.industry
    || marketProfile?.industry
    || ''
  ).trim() || null;
  const industryChain = String(companySurvey?.industryChain || marketProfile?.sector || '').trim() || null;
  const regionName = String(companySurvey?.region || marketProfile?.region || '').trim() || null;
  const dynainfo = {
    4: Number.isFinite(latestOpen) ? latestOpen : null,
    5: Number.isFinite(latestHigh) ? latestHigh : null,
    6: Number.isFinite(latestLow) ? latestLow : null,
    7: Number.isFinite(latestPrice) ? latestPrice : null,
    8: Number.isFinite(latestVolume) ? latestVolume : null
  };
  const hyBlockNames = uniqueCompactStrings([industryName, industryChain]);
  const dyBlockNames = uniqueCompactStrings([regionName, regionName ? `${regionName}板块` : '']);

  const boardNames = uniqueCompactStrings([
    ...buildTdxMarketBoardAliases(resolvedMode, normalized),
    ...collectTdxCatalogBoardNames(resolvedMode, normalized),
    ...collectTdxOpenClawBoardNames(resolvedMode, normalized),
    ...hyBlockNames,
    ...dyBlockNames
  ]);

  return {
    mode: resolvedMode,
    symbol: normalized,
    label: displayName,
    codeCandidates: buildTdxCodeCandidates(resolvedMode, normalized),
    nameCandidates: uniqueCompactStrings([displayName, label, quote?.name || '', marketProfile?.name || '', normalized]),
    boardNames,
    boardKeys: boardNames.map(item => normalizeTdxRuntimeKey(item)),
    industryName,
    regionName,
    hyBlockName: industryName,
    hyBlockKeys: hyBlockNames.map(item => normalizeTdxRuntimeKey(item)),
    dyBlockName: regionName,
    dyBlockKeys: dyBlockNames.map(item => normalizeTdxRuntimeKey(item)),
    dynainfo,
    finance,
    constants: {
      CAPITAL: Number(finance?.CAPITAL || finance?.['7'] || 0) > 0
        ? Number(finance?.CAPITAL || finance?.['7'])
        : null
    },
    quoteSnapshot: {
      price: Number.isFinite(latestPrice) ? latestPrice : null,
      open: Number.isFinite(latestOpen) ? latestOpen : null,
      high: Number.isFinite(latestHigh) ? latestHigh : null,
      low: Number.isFinite(latestLow) ? latestLow : null,
      prevClose: Number.isFinite(latestPrevClose) ? latestPrevClose : null
    },
    temporalNote: 'FINANCE/DYNAINFO 当前按最新真实快照映射到历史回测，适合筛选与复盘，不等同逐日财务回放。'
  };
}

async function fetchHistoricalBarsForSymbol(mode, rawSymbol = '', options = {}) {
  const resolvedMode = normalizeMarketMode(mode);
  const resolveLabel = options?.resolveLabel !== false;
  const range = String(options?.range || '1y');
  const limit = Math.max(120, Number(options?.limit || 260) || 260);
  const asOfDate = normalizeReplayAsOfDate(options?.asOfDate || '');
  const parsed = parseTongdaxinSymbol(rawSymbol, resolvedMode);
  const assetMode = normalizeMarketMode(parsed.accepted ? parsed.market : (inferLegacyModeFromSymbol(rawSymbol) || resolvedMode));
  const normalized = parsed.accepted
    ? parsed.normalized
    : normalizeLegacyCode(assetMode, rawSymbol);
  if (!normalized) throw new Error('symbol required');

  let series;
  if (assetMode === 'cn' && /^\d{6}$/.test(normalized)) {
    series = await fetchHistoricalBarsForCnCode(normalized, limit, { asOfDate });
  } else {
    const rangeCandidates = [...new Set([range, '2y', '5y'])];
    let lastError = null;
    for (const candidateRange of rangeCandidates) {
      try {
        series = await fetchHistoricalInstrumentSeries({
          yahoo: normalizeYahooSymbol(normalized),
          label: normalized,
          id: normalized
        }, { range: candidateRange, interval: '1d', asOfDate });
        if ((series?.points || []).length >= 80) break;
      } catch (error) {
        lastError = error;
      }
    }
    if (!series && lastError) throw lastError;
  }

  const runtimeContext = await buildTdxRuntimeContext(assetMode, normalized, {
    label: resolveLabel ? '' : normalized,
    points: series?.points || []
  }).catch(() => null);
  const label = runtimeContext?.label || normalized;

  return {
    mode: assetMode,
    symbol: normalized,
    label,
    points: (series?.points || []).filter(item => item?.date && Number.isFinite(Number(item?.close))),
    asOfDate: asOfDate || ((series?.points || []).length ? series.points[series.points.length - 1].date : null),
    runtimeContext
  };
}

function buildTdxScanUniverse(mode, {
  limit = 12,
  focusSymbol = '',
  scanSource = 'mode'
} = {}) {
  const resolvedMode = normalizeMarketMode(mode);
  const maxItems = Math.max(4, Math.min(24, Number(limit || 12) || 12));
  const rows = [];
  const seen = new Set();

  function pushItem(market, rawSymbol, label = '', board = '', source = 'board') {
    const marketMode = normalizeMarketMode(market || resolvedMode);
    const normalized = normalizeLegacyCode(marketMode, rawSymbol);
    if (!normalized) return;
    const key = `${marketMode}:${normalized}`;
    if (seen.has(key)) return;
    seen.add(key);
    rows.push({
      market: marketMode,
      symbol: normalized,
      name: String(label || normalized).trim() || normalized,
      board: String(board || '').trim(),
      source
    });
  }

  if (focusSymbol) {
    const focusMarket = normalizeMarketMode(inferLegacyModeFromSymbol(focusSymbol) || resolvedMode);
    pushItem(focusMarket, focusSymbol, String(focusSymbol || '').trim(), '自定义焦点', 'focus');
  }

  if (scanSource === 'watchlist') {
    const workspace = getLegacyModeWorkspace(resolvedMode);
    for (const code of (workspace.watchlist || [])) {
      const market = normalizeMarketMode(inferLegacyModeFromSymbol(code) || resolvedMode);
      pushItem(market, code, code, '自选池', 'watchlist');
      if (rows.length >= maxItems) return rows.slice(0, maxItems);
    }
    return rows.slice(0, maxItems);
  }

  if (scanSource === 'tdx') {
    const files = listTdxConnectorFiles();
    const preferred = files.find(item => item.name.toLowerCase() === 'openclaw_mode.blk')
      || files.find(item => item.ext === '.blk')
      || files[0];
    if (preferred) {
      const snapshot = readTdxConnectorFile(preferred.name);
      for (const item of snapshot.rows || []) {
        pushItem('cn', item.symbol, item.name, `通达信 ${preferred.name}`, 'tdx');
        if (rows.length >= maxItems) return rows.slice(0, maxItems);
      }
    }
    return rows.slice(0, maxItems);
  }

  const families = resolvedMode === 'fusion'
    ? (MARKET_HUB_MODE_DEFS.fusion.families || ['cn', 'hk', 'jp', 'kr'])
    : [resolvedMode];
  for (const family of families) {
    const boards = family === 'cn'
      ? (MARKET_HUB_STRATEGY_BOARDS.cn || [])
      : (MARKET_HUB_PROXY_BOARDS[family] || []);
    for (const board of boards) {
      for (const member of board.members || []) {
        pushItem(family, member.yahoo || member.alltick || member.code || member.symbol || '', member.label || member.name || '', board.name, 'board');
        if (rows.length >= maxItems) return rows.slice(0, maxItems);
      }
    }
  }

  return rows.slice(0, maxItems);
}

async function buildTdxUniverseScan(mode, config = {}) {
  const universe = buildTdxScanUniverse(mode, {
    limit: config.scanLimit || 12,
    focusSymbol: config.symbol || '',
    scanSource: config.scanSource || 'mode'
  });
  if (!universe.length) {
    return {
      universeSize: 0,
      successCount: 0,
      failedCount: 0,
      activeCount: 0,
      leaders: [],
      activeSignals: [],
      errors: [],
      summary: '当前模式没有可用于通达信扫描的样本池。'
    };
  }

  const jobs = await Promise.all(universe.map(async item => {
    try {
      const assetSeries = await fetchHistoricalBarsForSymbol(item.market, item.symbol, {
        resolveLabel: false,
        limit: 260,
        asOfDate: config.asOfDate || ''
      });
      const backtest = enrichBacktestAnalytics(buildTdxFormulaBacktest({
        name: `${config.name || '通达信公式'} · ${assetSeries.label || item.name || item.symbol}`,
        formula: config.formula,
        symbol: item.symbol,
        assetMode: item.market,
        replayContext: config.replayContext || null
      }, {
        ...assetSeries,
        label: item.name || assetSeries.label || assetSeries.symbol
      }), {
        includeRobustness: false,
        includeGridSearch: false
      });
      const latestOutputs = Object.entries(backtest?.runtime?.latestOutputs || {})
        .slice(0, 3)
        .map(([name, value]) => `${name}=${value == null ? '-' : value}`);
      return {
        ok: true,
        symbol: assetSeries.symbol,
        name: item.name || assetSeries.label || assetSeries.symbol,
        market: assetSeries.mode,
        board: item.board,
        signal: backtest.signal,
        signalActive: !!backtest?.runtime?.signalActive,
        qualityScore: Number(backtest?.metrics?.qualityScore || 0),
        labScore: Number(backtest?.metrics?.labScore || 0),
        validationScore: Number(backtest?.metrics?.validationScore || 0),
        totalReturnPct: Number(backtest?.metrics?.totalReturnPct || 0),
        winRatePct: Number(backtest?.metrics?.winRatePct || 0),
        tradeCount: Number(backtest?.metrics?.tradeCount || 0),
        latestOutputs,
        backtest
      };
    } catch (error) {
      return {
        ok: false,
        symbol: item.symbol,
        name: item.name || item.symbol,
        market: item.market,
        board: item.board,
        error: String(error?.message || error || 'scan failed')
      };
    }
  }));

  const success = jobs.filter(item => item?.ok);
  const ranked = success
    .sort((a, b) => {
      if (Boolean(b.signalActive) !== Boolean(a.signalActive)) return Number(Boolean(b.signalActive)) - Number(Boolean(a.signalActive));
      if (Number(b.labScore || 0) !== Number(a.labScore || 0)) return Number(b.labScore || 0) - Number(a.labScore || 0);
      return Number(b.qualityScore || 0) - Number(a.qualityScore || 0);
    });
  const activeSignals = ranked.filter(item => item.signalActive).slice(0, 8);
  const leaders = ranked.slice(0, 8).map(item => ({
    symbol: item.symbol,
    name: item.name,
    market: item.market,
    board: item.board,
    signal: item.signal,
    signalActive: item.signalActive,
    qualityScore: item.qualityScore,
    labScore: item.labScore,
    validationScore: item.validationScore,
    totalReturnPct: item.totalReturnPct,
    winRatePct: item.winRatePct,
    tradeCount: item.tradeCount,
    latestOutputs: item.latestOutputs
  }));
  const errors = jobs.filter(item => !item?.ok).slice(0, 6);
  const avgLabScore = ranked.length
    ? ranked.reduce((sum, item) => sum + Number(item.labScore || 0), 0) / ranked.length
    : 0;
  const best = leaders[0] || null;
  return {
    universeSize: universe.length,
    successCount: ranked.length,
    failedCount: jobs.length - ranked.length,
    activeCount: activeSignals.length,
    averageLabScore: Number(avgLabScore.toFixed(1)),
    leaders,
    activeSignals,
    errors,
    summary: best
      ? `已扫描 ${ranked.length}/${universe.length} 个样本，当前激活 ${activeSignals.length} 个，领先样本 ${best.symbol} ${best.name}，综合分 ${best.labScore}。`
      : `已扫描 ${ranked.length}/${universe.length} 个样本，当前没有公式激活标的。`
  };
}

function deriveTdxSignalSeries(runtime = {}) {
  const signalSeries = Array.isArray(runtime?.signalSeries) ? runtime.signalSeries : null;
  if (signalSeries && signalSeries.some(Boolean)) return { series: signalSeries, source: runtime.signalSource || 'output' };
  if (signalSeries && signalSeries.length) return { series: signalSeries, source: runtime.signalSource || 'output' };
  return { series: null, source: null };
}

function buildTdxFormulaBacktest(config = {}, assetSeries = null) {
  const points = assetSeries?.points || [];
  if (points.length < 80) throw new Error('历史数据不足，至少需要 80 个交易日');
  const runtime = evaluateTdxFormula(config.formula, points, {
    modeHint: assetSeries?.mode || config.assetMode || 'cn',
    runtimeContext: assetSeries?.runtimeContext || null
  });
  if (!runtime.ok) throw new Error(runtime.error || '通达信公式执行失败');
  const signalMeta = deriveTdxSignalSeries(runtime);
  if (!signalMeta.series) {
    throw new Error('公式没有明确买入信号，请输出 XG:条件 或返回二值信号序列');
  }

  const bars = runtime.bars || points;
  const signalSeries = signalMeta.series;
  const curve = [{ date: bars[0].date, value: 1 }];
  const trades = [];
  let equity = 1;
  let invested = false;
  let entry = null;
  let exposureDays = 0;
  let triggerCount = 0;

  for (let i = 1; i < bars.length; i += 1) {
    const prevIndex = i - 1;
    const prevClose = Number(bars[prevIndex]?.close);
    const todayClose = Number(bars[i]?.close);
    if (!Number.isFinite(prevClose) || !Number.isFinite(todayClose) || !prevClose) {
      curve.push({ date: bars[i].date, value: equity });
      continue;
    }
    const nextInvested = Boolean(signalSeries[prevIndex]);
    if (nextInvested && !invested) {
      entry = { date: bars[prevIndex].date, price: prevClose, index: prevIndex };
      triggerCount += 1;
    }
    if (!nextInvested && invested && entry) {
      trades.push({
        asset: assetSeries?.label || assetSeries?.symbol || '-',
        entryDate: entry.date,
        exitDate: bars[prevIndex].date,
        holdDays: Math.max(1, prevIndex - entry.index + 1),
        returnPct: roundTdxValue(((prevClose / entry.price) - 1) * 100, 2)
      });
      entry = null;
    }
    if (nextInvested) {
      equity *= todayClose / prevClose;
      exposureDays += 1;
    }
    invested = nextInvested;
    curve.push({ date: bars[i].date, value: equity });
  }

  const lastClose = Number(bars[bars.length - 1]?.close);
  if (invested && entry && Number.isFinite(lastClose) && entry.price) {
    trades.push({
      asset: assetSeries?.label || assetSeries?.symbol || '-',
      entryDate: entry.date,
      exitDate: bars[bars.length - 1].date,
      holdDays: Math.max(1, bars.length - entry.index),
      returnPct: roundTdxValue(((lastClose / entry.price) - 1) * 100, 2)
    });
  }

  const metrics = buildPerformanceMetrics(curve, trades, exposureDays);
  const latestOutputs = Object.entries(runtime.latestOutputs || {})
    .slice(0, 4)
    .map(([name, value]) => ({
      label: name,
      value: value == null ? '-' : String(value)
    }));
  const latestSignal = Boolean(signalSeries[signalSeries.length - 1]);
  const signalText = latestSignal ? '公式做多' : '公式空仓';
  const summaryHeadline = runtime.parsed?.summary?.headline || '通达信公式回测';
  const summaryDetails = (runtime.parsed?.summary?.details || []).filter(Boolean);
  return {
    id: `tdx_custom_${assetSeries?.mode || config.assetMode || 'cn'}`,
    name: config.name || '通达信自定义公式',
    style: 'TongDaXin公式',
    description: `${assetSeries?.label || assetSeries?.symbol || '-'} ｜ ${summaryHeadline}`,
    edge: summaryDetails.join('；') || '按通达信公式直接生成持有/空仓信号并回测。',
    benchmark: assetSeries?.label || assetSeries?.symbol || '-',
    signal: signalText,
    metrics,
    factors: [
      { label: '标的', value: `${assetSeries?.label || assetSeries?.symbol || '-'} [${assetSeries?.symbol || '-'}]` },
      { label: '信号源', value: runtime.signalSource || '-' },
      { label: '触发次数', value: String(triggerCount) },
      { label: '当前状态', value: latestSignal ? '持有' : '空仓' },
      ...latestOutputs
    ].slice(0, 6),
    curve: buildCurvePoints(curve),
    trades: trades.slice(-10).reverse(),
    replayContext: config.replayContext || null,
    runtime: {
      tdx: true,
      market: assetSeries?.mode || config.assetMode || 'cn',
      symbolNormalized: assetSeries?.symbol || config.symbol,
      symbolLabel: assetSeries?.label || config.symbol,
      signalActive: latestSignal,
      signalSource: runtime.signalSource || null,
      formula: config.formula,
      asOfDate: assetSeries?.asOfDate || null,
      parsedSummary: runtime.parsed?.summary || null,
      latestOutputs: runtime.latestOutputs || {},
      warnings: runtime.warnings || []
    }
  };
}

async function buildTdxCustomStrategy(mode, { asOfDate = '', replayContext = null } = {}) {
  const resolvedAsOfDate = normalizeReplayAsOfDate(asOfDate);
  const config = snapshotTdxStrategyConfig(mode);
  if (!config.enabled || !config.formula || !config.symbol) {
    return {
      config,
      backtest: null,
      scan: null,
      error: config.lastError || null
    };
  }
  try {
    const assetSeries = await fetchHistoricalBarsForSymbol(config.assetMode || mode, config.symbol, {
      asOfDate: resolvedAsOfDate
    });
    const backtest = enrichBacktestAnalytics(buildTdxFormulaBacktest({
      ...config,
      replayContext
    }, assetSeries), {
      includeRobustness: true,
      includeGridSearch: true,
      context: {
        name: config.name,
        formula: config.formula,
        assetSeries,
        replayContext
      }
    });
    const scan = config.scanEnabled !== false
      ? await buildTdxUniverseScan(mode, {
          ...config,
          asOfDate: resolvedAsOfDate,
          replayContext
        }).catch(error => ({
          universeSize: 0,
          successCount: 0,
          failedCount: 1,
          activeCount: 0,
          leaders: [],
          activeSignals: [],
          errors: [{ error: String(error?.message || error || 'scan failed') }],
          summary: '批量扫描失败。'
        }))
      : null;
    if (!resolvedAsOfDate) {
      const bucket = ensureTdxStrategyMode(mode);
      bucket.lastRunAt = new Date().toISOString();
      bucket.lastError = null;
      bucket.lastSignal = backtest.runtime?.signalActive ? 'hold' : 'cash';
      bucket.lastSignalAt = assetSeries?.points?.[assetSeries.points.length - 1]?.date || bucket.lastRunAt;
      bucket.lastScanAt = scan ? new Date().toISOString() : bucket.lastScanAt;
      bucket.lastScanCount = scan?.successCount || 0;
      bucket.lastScanActiveCount = scan?.activeCount || 0;
    }
    backtest.runtime = {
      ...(backtest.runtime || {}),
      scan,
      asOfDate: resolvedAsOfDate || assetSeries?.asOfDate || null,
      replayMode: !!resolvedAsOfDate
    };
    return {
      config: snapshotTdxStrategyConfig(mode),
      backtest,
      scan,
      error: null
    };
  } catch (error) {
    if (!resolvedAsOfDate) {
      const bucket = ensureTdxStrategyMode(mode);
      bucket.lastRunAt = new Date().toISOString();
      bucket.lastError = String(error?.message || error || 'tdx backtest failed');
      bucket.lastScanAt = null;
      bucket.lastScanCount = 0;
      bucket.lastScanActiveCount = 0;
    }
    return {
      config: snapshotTdxStrategyConfig(mode),
      backtest: null,
      scan: null,
      error: String(error?.message || error || 'tdx backtest failed')
    };
  }
}

function buildBenchmarkBacktest(strategyMeta, benchmarkSeries) {
  const points = benchmarkSeries?.points || [];
  if (points.length < 80) return null;
  const trades = [];
  const curve = [{ date: points[0].date, value: 1 }];
  let invested = false;
  let entry = null;
  let equity = 1;
  let exposureDays = 0;

  for (let i = 1; i < points.length; i += 1) {
    const prevIndex = i - 1;
    const prevClose = Number(points[prevIndex]?.close);
    const todayClose = Number(points[i]?.close);
    if (!Number.isFinite(prevClose) || !Number.isFinite(todayClose) || !prevClose) {
      curve.push({ date: points[i].date, value: equity });
      continue;
    }

    const ma20 = rollingAverage(points, prevIndex, 20);
    const ma50 = rollingAverage(points, prevIndex, 50);
    const breakout55 = rollingHigh(points, prevIndex, 55);
    let nextInvested = invested;
    if (strategyMeta.id === 'trend_guard') {
      nextInvested = Boolean(ma20 && ma50 && prevClose > ma20 && ma20 > ma50);
    } else {
      if (!invested) {
        nextInvested = Boolean(ma20 && breakout55 && prevClose > ma20 && prevClose > breakout55);
      } else {
        nextInvested = Boolean(ma20 && prevClose >= ma20);
      }
    }

    if (nextInvested && !invested) {
      entry = { date: points[prevIndex].date, price: prevClose };
    }
    if (!nextInvested && invested && entry) {
      trades.push({
        asset: benchmarkSeries.label,
        entryDate: entry.date,
        exitDate: points[prevIndex].date,
        holdDays: Math.max(1, i - points.findIndex(item => item.date === entry.date)),
        returnPct: Number((((prevClose / entry.price) - 1) * 100).toFixed(2))
      });
      entry = null;
    }
    if (nextInvested) {
      equity *= todayClose / prevClose;
      exposureDays += 1;
    }
    invested = nextInvested;
    curve.push({ date: points[i].date, value: equity });
  }

  const lastClose = Number(points[points.length - 1]?.close);
  if (invested && entry && Number.isFinite(lastClose) && entry.price) {
    trades.push({
      asset: benchmarkSeries.label,
      entryDate: entry.date,
      exitDate: points[points.length - 1].date,
      holdDays: Math.max(1, points.length - points.findIndex(item => item.date === entry.date)),
      returnPct: Number((((lastClose / entry.price) - 1) * 100).toFixed(2))
    });
  }

  const metrics = buildPerformanceMetrics(curve, trades, exposureDays);
  const latestMa20 = rollingAverage(points, points.length - 1, 20);
  const latestMa50 = rollingAverage(points, points.length - 1, 50);
  return {
    id: strategyMeta.id,
    name: strategyMeta.name,
    style: strategyMeta.style,
    description: strategyMeta.description,
    edge: strategyMeta.edge,
    benchmark: benchmarkSeries.label,
    signal: invested ? 'risk-on' : 'cash',
    metrics,
    factors: [
      { label: '20日均线', value: latestMa20 == null ? '-' : latestMa20.toFixed(2) },
      { label: '50日均线', value: latestMa50 == null ? '-' : latestMa50.toFixed(2) },
      { label: '当前价格', value: lastClose.toFixed(2) }
    ],
    curve: buildCurvePoints(curve),
    trades: trades.slice(-8).reverse()
  };
}

function buildRotationBacktest(strategyMeta, dataset) {
  const benchmark = dataset?.benchmark;
  const boards = (dataset?.boards || []).filter(item => (item.points || []).length >= 80);
  if (!benchmark || (benchmark.points || []).length < 80 || boards.length < 2) return null;
  const dates = benchmark.points.map(item => item.date);
  const alignedBenchmark = reindexSeriesToDates(benchmark.points, dates);
  const alignedBoards = boards.map(board => ({
    name: board.name,
    points: reindexSeriesToDates(board.points, dates)
  }));
  const curve = [{ date: dates[0], value: 1 }];
  const trades = [];
  let equity = 1;
  let activeAsset = null;
  let activeName = null;
  let activeEntry = null;
  let exposureDays = 0;
  let lastRebalance = -999;

  for (let i = 1; i < dates.length; i += 1) {
    const prevIndex = i - 1;
    const benchMa50 = rollingAverage(alignedBenchmark, prevIndex, 50);
    const benchmarkClose = Number(alignedBenchmark[prevIndex]?.close);
    const riskOn = Boolean(benchMa50 && Number.isFinite(benchmarkClose) && benchmarkClose > benchMa50);
    let targetAsset = activeAsset;
    let targetName = activeName;

    if (riskOn && (prevIndex - lastRebalance >= 5 || !activeAsset)) {
      const scored = alignedBoards
        .map(board => ({
          name: board.name,
          board,
          momentum: momentumPct(board.points, prevIndex, 20)
        }))
        .filter(item => Number.isFinite(item.momentum))
        .sort((a, b) => Number(b.momentum) - Number(a.momentum));
      if (scored.length) {
        targetAsset = scored[0].board;
        targetName = scored[0].name;
        lastRebalance = prevIndex;
      }
    }
    if (!riskOn) {
      targetAsset = null;
      targetName = null;
    }

    if (activeName && targetName !== activeName && activeEntry) {
      const exitClose = Number(activeAsset?.points?.[prevIndex]?.close);
      if (Number.isFinite(exitClose) && activeEntry.price) {
        trades.push({
          asset: activeName,
          entryDate: activeEntry.date,
          exitDate: dates[prevIndex],
          holdDays: Math.max(1, prevIndex - activeEntry.index + 1),
          returnPct: Number((((exitClose / activeEntry.price) - 1) * 100).toFixed(2))
        });
      }
      activeEntry = null;
    }
    if (!activeName && targetName) {
      const entryPrice = Number(targetAsset?.points?.[prevIndex]?.close);
      if (Number.isFinite(entryPrice)) {
        activeEntry = { date: dates[prevIndex], price: entryPrice, index: prevIndex };
      }
    }

    if (targetAsset && Number.isFinite(targetAsset.points[i]?.close) && Number.isFinite(targetAsset.points[prevIndex]?.close) && targetAsset.points[prevIndex].close) {
      equity *= targetAsset.points[i].close / targetAsset.points[prevIndex].close;
      exposureDays += 1;
    }

    activeAsset = targetAsset;
    activeName = targetName;
    curve.push({ date: dates[i], value: equity });
  }

  if (activeName && activeEntry) {
    const lastClose = Number(activeAsset?.points?.[activeAsset.points.length - 1]?.close);
    if (Number.isFinite(lastClose) && activeEntry.price) {
      trades.push({
        asset: activeName,
        entryDate: activeEntry.date,
        exitDate: dates[dates.length - 1],
        holdDays: Math.max(1, dates.length - activeEntry.index),
        returnPct: Number((((lastClose / activeEntry.price) - 1) * 100).toFixed(2))
      });
    }
  }

  const leaders = alignedBoards
    .map(board => ({
      name: board.name,
      momentum20: momentumPct(board.points, board.points.length - 1, 20)
    }))
    .filter(item => Number.isFinite(item.momentum20))
    .sort((a, b) => Number(b.momentum20) - Number(a.momentum20));
  const metrics = buildPerformanceMetrics(curve, trades, exposureDays);
  return {
    id: strategyMeta.id,
    name: strategyMeta.name,
    style: strategyMeta.style,
    description: strategyMeta.description,
    edge: strategyMeta.edge,
    benchmark: benchmark.label,
    signal: activeName ? `持有 ${activeName}` : '空仓等待',
    metrics,
    factors: [
      { label: '当前强势板块', value: leaders[0]?.name || '-' },
      { label: '20日动量', value: leaders[0]?.momentum20 == null ? '-' : `${leaders[0].momentum20.toFixed(2)}%` },
      { label: '候选数', value: String(boards.length) }
    ],
    curve: buildCurvePoints(curve),
    trades: trades.slice(-8).reverse()
  };
}

async function buildStrategyDataset(mode, { asOfDate = '' } = {}) {
  const benchmarkMembers = mode === 'fusion'
    ? buildFusionStrategyBoards().map(item => item.members[0]).filter(Boolean)
    : (MARKET_HUB_MODE_DEFS[mode]?.primaries || []);
  const [benchmarkSeries, boardSeries] = await Promise.all([
    Promise.all(benchmarkMembers.map(item => fetchHistoricalInstrumentSeries(item, { range: '1y', interval: '1d', asOfDate }).catch(() => null))),
    Promise.all(getStrategyBoardCatalog(mode).map(async board => {
      const members = await Promise.all((board.members || []).map(item => fetchHistoricalInstrumentSeries(item, { range: '1y', interval: '1d', asOfDate }).catch(() => null)));
      const validMembers = members.filter(Boolean);
      const averaged = averageHistoricalSeries(validMembers, board.name);
      return {
        name: board.name,
        memberCount: validMembers.length,
        points: averaged.points
      };
    }))
  ]);
  const validBenchmarks = benchmarkSeries.filter(Boolean);
  const benchmarkLabel = MARKET_HUB_MODE_DEFS[mode]?.label || mode;
  const benchmark = averageHistoricalSeries(validBenchmarks, benchmarkLabel);
  const boards = (boardSeries || []).filter(item => (item.points || []).length >= 80);
  return {
    mode,
    benchmark,
    boards,
    coverageDays: benchmark.points.length,
    asOf: benchmark.points[benchmark.points.length - 1]?.date || normalizeReplayAsOfDate(asOfDate) || null
  };
}

function buildStrategyValueEngine(mode, dataset, backtests = []) {
  const profile = MARKET_HUB_VALUE_PROFILES[mode] || MARKET_HUB_VALUE_PROFILES.fusion;
  const modeLabel = MARKET_HUB_MODE_DEFS[mode]?.label || mode;
  const best = [...(backtests || [])]
    .filter(Boolean)
    .sort((a, b) => Number(b.metrics?.labScore || b.metrics?.qualityScore || 0) - Number(a.metrics?.labScore || a.metrics?.qualityScore || 0))[0] || null;
  return {
    ...profile,
    coverageDays: dataset.coverageDays,
    asOf: dataset.asOf,
    bestStrategy: best ? {
      name: best.name,
      signal: best.signal,
      labScore: best.metrics?.labScore || best.metrics?.qualityScore || 0,
      qualityScore: best.metrics?.qualityScore || 0,
      totalReturnPct: best.metrics?.totalReturnPct || 0,
      maxDrawdownPct: best.metrics?.maxDrawdownPct || 0
    } : null,
    productAngle: best
      ? `可产品化方向：把「${best.name}」做成 ${modeLabel} 模式下的标准化信号和复盘交付。`
      : '可产品化方向：先把当前模式的研究链路、日报和风控语言标准化。'
  };
}

function signedContextScore(value = 0, digits = 0) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '-';
  return `${n >= 0 ? '+' : ''}${n.toFixed(digits)}`;
}

function pickMacroAsset(macro = null, id = '') {
  const rows = Array.isArray(macro?.assets) ? macro.assets : [];
  return rows.find(item => String(item?.id || '').trim().toLowerCase() === String(id || '').trim().toLowerCase()) || null;
}

function buildMacroBiasContext(macro = null, mode = 'fusion') {
  if (!macro || typeof macro !== 'object') {
    return {
      scoreDelta: 0,
      regime: '宏观数据缺失',
      summary: '宏观模块尚未返回稳定数据，当前不做环境修正。',
      drivers: ['宏观资产暂缺，保持基准评分。']
    };
  }
  const dxy = pickMacroAsset(macro, 'dxy');
  const vix = pickMacroAsset(macro, 'vix');
  const us10y = pickMacroAsset(macro, 'us10y');
  const copper = pickMacroAsset(macro, 'copper');
  const gold = pickMacroAsset(macro, 'gold');
  const oil = pickMacroAsset(macro, 'wti') || pickMacroAsset(macro, 'brent');
  const cpi = Array.isArray(macro?.inflation)
    ? macro.inflation.find(item => String(item?.id || '').trim().toLowerCase() === 'cpi') || null
    : null;
  let scoreDelta = 0;
  const drivers = [];
  const dxyChange = Number(dxy?.change_pct);
  if (Number.isFinite(dxyChange)) {
    if (dxyChange >= 0.35) {
      scoreDelta -= 3;
      drivers.push(`美元走强 ${signedContextScore(dxyChange, 2)}%，压制亚太风险偏好。`);
    } else if (dxyChange <= -0.35) {
      scoreDelta += 2;
      drivers.push(`美元回落 ${signedContextScore(dxyChange, 2)}%，风险资产呼吸空间改善。`);
    }
  }
  const vixPrice = Number(vix?.price);
  if (Number.isFinite(vixPrice)) {
    if (vixPrice >= 22) {
      scoreDelta -= 4;
      drivers.push(`VIX ${vixPrice.toFixed(2)}，进入防守区。`);
    } else if (vixPrice >= 18) {
      scoreDelta -= 2;
      drivers.push(`VIX ${vixPrice.toFixed(2)}，波动有所抬升。`);
    } else if (vixPrice <= 15.5) {
      scoreDelta += 2;
      drivers.push(`VIX ${vixPrice.toFixed(2)}，波动压低，有利进攻。`);
    }
  }
  const us10yChange = Number(us10y?.change_pct);
  if (Number.isFinite(us10yChange)) {
    if (us10yChange >= 0.45) {
      scoreDelta -= 2;
      drivers.push(`10Y 美债收益率上冲 ${signedContextScore(us10yChange, 2)}%，估值承压。`);
    } else if (us10yChange <= -0.45) {
      scoreDelta += 1;
      drivers.push(`10Y 美债收益率回落 ${signedContextScore(us10yChange, 2)}%，估值压力缓和。`);
    }
  }
  const copperChange = Number(copper?.change_pct);
  if (Number.isFinite(copperChange)) {
    if (copperChange >= 0.8) {
      scoreDelta += 2;
      drivers.push(`铜价上行 ${signedContextScore(copperChange, 2)}%，增长交易偏强。`);
    } else if (copperChange <= -0.8) {
      scoreDelta -= 2;
      drivers.push(`铜价回落 ${signedContextScore(copperChange, 2)}%，景气预期转弱。`);
    }
  }
  const goldChange = Number(gold?.change_pct);
  if (Number.isFinite(goldChange) && goldChange >= 0.8 && Number.isFinite(vixPrice) && vixPrice >= 18) {
    scoreDelta -= 1;
    drivers.push(`黄金和波动率同向上抬，避险需求偏强。`);
  }
  const oilChange = Number(oil?.change_pct);
  if (Number.isFinite(oilChange) && Math.abs(oilChange) >= 2.2) {
    scoreDelta -= 1;
    drivers.push(`油价波动 ${signedContextScore(oilChange, 2)}%，通胀交易需要降杠杆。`);
  }
  const cpiValue = Number(cpi?.value);
  if (Number.isFinite(cpiValue) && cpiValue >= 3.2 && ['fusion', 'cn', 'hk', 'jp', 'kr'].includes(String(mode || ''))) {
    scoreDelta -= 1;
    drivers.push(`美国 CPI 同比 ${cpiValue.toFixed(2)}%，高通胀仍在牵制利率预期。`);
  }
  scoreDelta = clamp(scoreDelta, -12, 12);
  const regime = scoreDelta >= 5
    ? '宏观偏进攻'
    : scoreDelta >= 1
      ? '宏观略偏进攻'
      : scoreDelta <= -5
        ? '宏观偏防守'
        : scoreDelta <= -1
          ? '宏观略偏防守'
          : '宏观中性';
  return {
    scoreDelta,
    regime,
    summary: macro.summary || '宏观资产暂未形成极端共振。',
    drivers: drivers.length ? drivers.slice(0, 5) : ['宏观资产暂未出现同向极端共振。']
  };
}

function buildCapitalFlowBiasContext(capitalFlow = null, mode = 'fusion') {
  if (!['fusion', 'cn'].includes(String(mode || '').trim().toLowerCase())) {
    return {
      scoreDelta: 0,
      regime: 'A股资金未接入当前模式',
      summary: '当前模式不直接使用 A 股机构 / 游资 / 期指数据修正分。',
      drivers: ['仅在沪深A和融合大屏中启用资金 / 期指环境修正。']
    };
  }
  if (!capitalFlow || typeof capitalFlow !== 'object') {
    return {
      scoreDelta: 0,
      regime: '资金面缺失',
      summary: '资金模块尚未返回稳定数据，当前不做资金修正。',
      drivers: ['机构 / 游资 / 股指期货暂缺，保持基准评分。']
    };
  }
  let scoreDelta = 0;
  const drivers = [];
  const institutionYi = Number(capitalFlow?.institution?.netTotal) / 1e8;
  if (Number.isFinite(institutionYi)) {
    if (institutionYi >= 8) {
      scoreDelta += 4;
      drivers.push(`机构净流入 ${institutionYi.toFixed(2)} 亿，偏多力量明显。`);
    } else if (institutionYi >= 3) {
      scoreDelta += 2;
      drivers.push(`机构净流入 ${institutionYi.toFixed(2)} 亿，配置盘偏多。`);
    } else if (institutionYi <= -8) {
      scoreDelta -= 4;
      drivers.push(`机构净流出 ${institutionYi.toFixed(2)} 亿，配置盘明显撤退。`);
    } else if (institutionYi <= -3) {
      scoreDelta -= 2;
      drivers.push(`机构净流出 ${institutionYi.toFixed(2)} 亿，权重承压。`);
    }
  }
  const hotMoneyYi = Number(capitalFlow?.hotMoney?.netTotal) / 1e8;
  if (Number.isFinite(hotMoneyYi)) {
    if (hotMoneyYi >= 3) {
      scoreDelta += 3;
      drivers.push(`游资净流入 ${hotMoneyYi.toFixed(2)} 亿，短线情绪偏强。`);
    } else if (hotMoneyYi >= 1) {
      scoreDelta += 1;
      drivers.push(`游资净流入 ${hotMoneyYi.toFixed(2)} 亿，短线愿意追价。`);
    } else if (hotMoneyYi <= -3) {
      scoreDelta -= 3;
      drivers.push(`游资净流出 ${hotMoneyYi.toFixed(2)} 亿，短线退潮明显。`);
    } else if (hotMoneyYi <= -1) {
      scoreDelta -= 1;
      drivers.push(`游资净流出 ${hotMoneyYi.toFixed(2)} 亿，短线接力放缓。`);
    }
  }
  const sectorYi = Number(capitalFlow?.sectorFlow?.topSectorNetSum) / 1e8;
  if (Number.isFinite(sectorYi)) {
    if (sectorYi >= 25) {
      scoreDelta += 3;
      drivers.push(`主线板块主力净流入 ${sectorYi.toFixed(2)} 亿，主线共振较强。`);
    } else if (sectorYi >= 10) {
      scoreDelta += 1;
      drivers.push(`板块主力净流入 ${sectorYi.toFixed(2)} 亿，结构偏暖。`);
    } else if (sectorYi <= -25) {
      scoreDelta -= 3;
      drivers.push(`主线板块主力净流出 ${sectorYi.toFixed(2)} 亿，结构偏弱。`);
    } else if (sectorYi <= -10) {
      scoreDelta -= 1;
      drivers.push(`板块主力净流出 ${sectorYi.toFixed(2)} 亿，轮动承压。`);
    }
  }
  const futuresBias = Number(capitalFlow?.futures?.netBias);
  if (Number.isFinite(futuresBias)) {
    if (futuresBias >= 2500) {
      scoreDelta += 4;
      drivers.push(`股指期货净偏多 ${Math.round(futuresBias)} 手，期指偏多。`);
    } else if (futuresBias >= 1000) {
      scoreDelta += 2;
      drivers.push(`股指期货净偏多 ${Math.round(futuresBias)} 手，期指轻度偏多。`);
    } else if (futuresBias <= -2500) {
      scoreDelta -= 4;
      drivers.push(`股指期货净偏空 ${Math.round(futuresBias)} 手，期指明显对冲。`);
    } else if (futuresBias <= -1000) {
      scoreDelta -= 2;
      drivers.push(`股指期货净偏空 ${Math.round(futuresBias)} 手，期指略偏空。`);
    }
  }
  scoreDelta = clamp(scoreDelta, -12, 12);
  const regime = scoreDelta >= 6
    ? '资金面偏多'
    : scoreDelta >= 2
      ? '资金面略偏多'
      : scoreDelta <= -6
        ? '资金面偏空'
        : scoreDelta <= -2
          ? '资金面略偏空'
          : '资金面中性';
  return {
    scoreDelta,
    regime,
    summary: capitalFlow.summary || '机构 / 游资 / 股指期货暂未形成单边共振。',
    drivers: drivers.length ? drivers.slice(0, 5) : ['机构 / 游资 / 股指期货暂未形成单边共振。']
  };
}

function buildStrategyEnvironmentContext(mode = 'fusion', marketHubPayload = null) {
  const macro = buildMacroBiasContext(marketHubPayload?.macro || null, mode);
  const capitalFlow = buildCapitalFlowBiasContext(marketHubPayload?.capitalFlow || null, mode);
  const combinedDelta = clamp(Number(macro.scoreDelta || 0) + Number(capitalFlow.scoreDelta || 0), -18, 18);
  const regime = combinedDelta >= 8
    ? '环境强顺风'
    : combinedDelta >= 3
      ? '环境偏顺风'
      : combinedDelta <= -8
        ? '环境强逆风'
        : combinedDelta <= -3
          ? '环境偏逆风'
          : '环境中性';
  return {
    regime,
    combinedDelta,
    summary: [macro.summary, capitalFlow.summary].filter(Boolean).join(' ｜ '),
    macro,
    capitalFlow
  };
}

function computeStrategyContextDelta(backtest = {}, env = {}) {
  const strategyKey = String(backtest?.id || backtest?.name || '').trim().toLowerCase();
  const macroDelta = Number(env?.macro?.scoreDelta || 0);
  const flowDelta = Number(env?.capitalFlow?.scoreDelta || 0);
  let macroWeight = 0.55;
  let flowWeight = 0.55;
  if (strategyKey.includes('trend_guard')) {
    macroWeight = 0.9;
    flowWeight = 0.35;
  } else if (strategyKey.includes('breakout_pulse')) {
    macroWeight = 0.45;
    flowWeight = 0.95;
  } else if (strategyKey.includes('sector_rotation')) {
    macroWeight = 0.35;
    flowWeight = 1.05;
  } else if (backtest?.runtime?.tdx) {
    macroWeight = 0.55;
    flowWeight = 0.9;
  }
  return clamp(Math.round((macroDelta * macroWeight) + (flowDelta * flowWeight)), -12, 12);
}

function applyStrategyEnvironmentAdjustments(mode = 'fusion', backtests = [], marketHubPayload = null) {
  const env = buildStrategyEnvironmentContext(mode, marketHubPayload);
  const adjustedBacktests = (backtests || []).map(backtest => {
    if (!backtest || typeof backtest !== 'object') return backtest;
    const baseLabScore = Number(backtest?.metrics?.labScore || backtest?.metrics?.qualityScore || 0);
    const delta = computeStrategyContextDelta(backtest, env);
    const adjustedLabScore = clamp(baseLabScore + delta, 5, 99);
    const regimeSummary = `${env.regime} ｜ 宏观 ${signedContextScore(env?.macro?.scoreDelta || 0)} ｜ 资金 ${signedContextScore(env?.capitalFlow?.scoreDelta || 0)}`;
    const contextDrivers = [
      ...(env?.macro?.drivers || []).slice(0, 2),
      ...(env?.capitalFlow?.drivers || []).slice(0, 2)
    ].filter(Boolean);
    return {
      ...backtest,
      contextAdjustment: {
        regime: env.regime,
        regimeSummary,
        macroDelta: Number(env?.macro?.scoreDelta || 0),
        flowDelta: Number(env?.capitalFlow?.scoreDelta || 0),
        scoreDelta: delta,
        summary: `环境修正 ${signedContextScore(delta)}，基准综合分 ${baseLabScore} → ${adjustedLabScore}。`,
        drivers: contextDrivers
      },
      factors: [
        ...(Array.isArray(backtest.factors) ? backtest.factors : []),
        { label: '环境修正', value: signedContextScore(delta) },
        { label: '基准综合分', value: String(baseLabScore) }
      ].slice(0, 10),
      metrics: {
        ...(backtest.metrics || {}),
        baseLabScore,
        contextScoreDelta: delta,
        contextAdjustedLabScore: adjustedLabScore,
        labScore: adjustedLabScore
      }
    };
  });
  return {
    backtests: adjustedBacktests,
    marketContext: {
      regime: env.regime,
      combinedDelta: env.combinedDelta,
      summary: env.summary,
      macro: {
        summary: env?.macro?.summary || '',
        drivers: Array.isArray(env?.macro?.drivers) ? env.macro.drivers.slice(0, 4) : [],
        scoreDelta: Number(env?.macro?.scoreDelta || 0),
        regime: env?.macro?.regime || '',
        updatedAt: marketHubPayload?.macro?.updatedAt || null
      },
      capitalFlow: {
        summary: env?.capitalFlow?.summary || '',
        drivers: Array.isArray(env?.capitalFlow?.drivers) ? env.capitalFlow.drivers.slice(0, 4) : [],
        scoreDelta: Number(env?.capitalFlow?.scoreDelta || 0),
        regime: env?.capitalFlow?.regime || '',
        tradeDate: marketHubPayload?.capitalFlow?.tradeDate || null
      }
    }
  };
}

async function resolveMarketEnvironmentPayload(mode = 'fusion', seedPayload = null) {
  const resolvedMode = normalizeMarketMode(mode);
  let payload = seedPayload && typeof seedPayload === 'object'
    ? { ...seedPayload }
    : (getMarketHubModeCache(resolvedMode) || store.marketHub?.modes?.[resolvedMode] || null);
  if (hasMarketHubExtendedModules(payload)) return payload;
  const [macro, capitalFlow] = await Promise.all([
    getMacroDashboardCached({
      force: false,
      timeoutMs: 8000,
      allowStale: true
    }).catch(() => null),
    getCnCapitalFlowDashboardCached({
      force: false,
      timeoutMs: 9000,
      allowStale: true
    }).catch(() => null)
  ]);
  return {
    ...(payload || {}),
    macro: payload?.macro || macro,
    capitalFlow: payload?.capitalFlow || capitalFlow
  };
}

function normalizeExecutionMarketContext(mode = 'fusion', marketContext = null) {
  if (marketContext && typeof marketContext === 'object' && (marketContext.regime || marketContext.summary || marketContext.macro || marketContext.capitalFlow)) {
    return {
      regime: marketContext.regime || '环境中性',
      combinedDelta: Number(marketContext.combinedDelta || 0),
      summary: String(marketContext.summary || '').trim(),
      macro: {
        scoreDelta: Number(marketContext?.macro?.scoreDelta || 0),
        drivers: Array.isArray(marketContext?.macro?.drivers) ? marketContext.macro.drivers.slice(0, 4) : [],
        regime: marketContext?.macro?.regime || ''
      },
      capitalFlow: {
        scoreDelta: Number(marketContext?.capitalFlow?.scoreDelta || 0),
        drivers: Array.isArray(marketContext?.capitalFlow?.drivers) ? marketContext.capitalFlow.drivers.slice(0, 4) : [],
        regime: marketContext?.capitalFlow?.regime || ''
      }
    };
  }
  return buildStrategyLabMarketContext(null, mode);
}

function buildMarketEnvironmentBadge(context = null) {
  const normalized = normalizeExecutionMarketContext('fusion', context);
  return `${normalized.regime} ｜ 修正 ${signedContextScore(normalized.combinedDelta || 0)}`;
}

function computeExecutionContextDelta(item = {}, marketContext = null, requestedMode = 'fusion') {
  const context = normalizeExecutionMarketContext(requestedMode, marketContext);
  const itemMode = normalizeMarketMode(item.market || item.mode || requestedMode);
  let macroWeight = 0.55;
  let flowWeight = 0.65;
  const stance = String(item.tag || item.signal || '').trim();
  const chgPct = Number(item.chgPct ?? item.changePct ?? 0);
  if (requestedMode === 'fusion' && itemMode !== 'cn') flowWeight = 0.2;
  if (!['fusion', 'cn'].includes(requestedMode)) flowWeight = 0;
  if (/可买|做多/u.test(stance)) {
    macroWeight += 0.15;
    flowWeight += 0.15;
  } else if (/回避|防守|观望/u.test(stance)) {
    macroWeight *= 0.55;
    flowWeight *= 0.45;
  }
  if (Number.isFinite(chgPct) && chgPct >= 4) flowWeight += 0.1;
  if (Number.isFinite(chgPct) && chgPct <= -2) {
    macroWeight *= 0.75;
    flowWeight *= 0.7;
  }
  return clamp(
    Math.round(
      Number(context?.macro?.scoreDelta || 0) * macroWeight
      + Number(context?.capitalFlow?.scoreDelta || 0) * flowWeight
    ),
    -10,
    10
  );
}

function deriveEnvironmentCandidateTag(baseTag = '观察', adjustedScore = 0, changePct = 0) {
  const normalizedBase = String(baseTag || '观察').trim() || '观察';
  const chg = Number(changePct || 0);
  if (adjustedScore <= 42) return '回避';
  if (normalizedBase === '可买' && adjustedScore < 68) return '观察';
  if (normalizedBase === '回避' && adjustedScore >= 58 && chg > -1.2) return '观察';
  if (adjustedScore >= 76 && chg >= -0.5) return '可买';
  if (adjustedScore <= 48 && chg <= -1.8) return '回避';
  return normalizedBase;
}

function buildExecutionEnvironmentNote(baseScore = 0, delta = 0, adjustedScore = 0, marketContext = null) {
  const context = normalizeExecutionMarketContext('fusion', marketContext);
  const leadDrivers = [
    ...(context?.macro?.drivers || []).slice(0, 1),
    ...(context?.capitalFlow?.drivers || []).slice(0, 1)
  ].filter(Boolean);
  const changeText = `环境修正 ${signedContextScore(delta)}，基准分 ${baseScore} -> ${adjustedScore}`;
  if (!leadDrivers.length) return changeText;
  return `${changeText}。${leadDrivers.join(' ｜ ')}`;
}

function applyEnvironmentToCandidateRows(mode = 'fusion', rows = [], marketContext = null) {
  const context = normalizeExecutionMarketContext(mode, marketContext);
  return (Array.isArray(rows) ? rows : []).map(item => {
    if (!item || typeof item !== 'object') return item;
    const baseScore = Number.isFinite(Number(item.baseScore)) ? Number(item.baseScore) : Number(item.score || 0);
    const delta = computeExecutionContextDelta(item, context, mode);
    const adjustedScore = clamp(baseScore + delta, 1, 99);
    const adjustedTag = deriveEnvironmentCandidateTag(item.tag || '观察', adjustedScore, item.chgPct ?? item.changePct);
    const positionHint = adjustedTag === '可买'
      ? (adjustedScore >= 80 ? '20%~25%' : '12%~18%')
      : (adjustedTag === '观察' ? '5%~10%' : '0%');
    return {
      ...item,
      baseScore,
      score: adjustedScore,
      tag: adjustedTag,
      contextScoreDelta: delta,
      contextAdjustedScore: adjustedScore,
      environmentApplied: true,
      environmentRegime: context.regime || '环境中性',
      environmentSummary: buildMarketEnvironmentBadge(context),
      environmentNote: buildExecutionEnvironmentNote(baseScore, delta, adjustedScore, context),
      positionHint,
      contextDrivers: [
        ...(context?.macro?.drivers || []).slice(0, 2),
        ...(context?.capitalFlow?.drivers || []).slice(0, 2)
      ].filter(Boolean).slice(0, 3)
    };
  });
}

function applyEnvironmentToNowPicks(mode = 'fusion', picks = [], marketContext = null) {
  const resolvedMode = normalizeMarketMode(mode);
  const context = normalizeExecutionMarketContext(resolvedMode, marketContext);
  return (Array.isArray(picks) ? picks : []).map(item => {
    if (!item || typeof item !== 'object') return item;
    const baseScore = Number.isFinite(Number(item.baseScore)) ? Number(item.baseScore) : Number(item.score || 0);
    const delta = computeExecutionContextDelta({ ...item, tag: item.signal || item.tag }, context, resolvedMode);
    const adjustedScore = clamp(baseScore + delta, 1, 99);
    let signal = adjustedScore >= 70 ? '观察做多' : (adjustedScore >= 50 ? '区间观察' : '观望防守');
    if (Number(context.combinedDelta || 0) <= -8 && adjustedScore < 82) signal = '观望防守';
    let posPct = adjustedScore >= 82
      ? (resolvedMode === 'fusion' ? 18 : 25)
      : adjustedScore >= 70
        ? (resolvedMode === 'fusion' ? 12 : 15)
        : adjustedScore >= 56
          ? 8
          : 0;
    if (Number(context.combinedDelta || 0) <= -8) posPct = Math.min(posPct, resolvedMode === 'fusion' ? 4 : 6);
    else if (Number(context.combinedDelta || 0) <= -3) posPct = Math.min(posPct, resolvedMode === 'fusion' ? 8 : 10);
    else if (Number(context.combinedDelta || 0) >= 8) posPct += resolvedMode === 'fusion' ? 2 : 4;
    if (signal === '观望防守') posPct = 0;
    const confidence = adjustedScore >= 78 ? '高' : (adjustedScore >= 62 ? '中' : '低');
    const environmentNote = buildExecutionEnvironmentNote(baseScore, delta, adjustedScore, context);
    const entryCond = Number(context.combinedDelta || 0) <= -3
      ? '环境逆风，只做回踩确认后的弱转强，不抢第一根脉冲。'
      : Number(context.combinedDelta || 0) >= 3
        ? '环境顺风，优先盯回踩确认后的主线延续。'
        : item.entryCond;
    const action = signal === '观望防守'
      ? '先防守，等待环境修复后再提高进攻权重。'
      : Number(context.combinedDelta || 0) >= 3
        ? '环境顺风，优先集中到强势主线，避免分散出手。'
        : Number(context.combinedDelta || 0) <= -3
          ? '环境逆风，降仓位跟踪，不做无确认追价。'
          : item.action;
    return {
      ...item,
      baseScore,
      score: adjustedScore,
      signal,
      posPct,
      confidence,
      contextScoreDelta: delta,
      contextAdjustedScore: adjustedScore,
      environmentApplied: true,
      environmentRegime: context.regime || '环境中性',
      environmentSummary: buildMarketEnvironmentBadge(context),
      environmentNote,
      entryCond,
      action,
      contextDrivers: [
        ...(context?.macro?.drivers || []).slice(0, 2),
        ...(context?.capitalFlow?.drivers || []).slice(0, 2)
      ].filter(Boolean).slice(0, 3)
    };
  });
}

function buildStrategyDeploymentBoard(mode, dataset, backtests = [], realtime = null, marketContext = null) {
  const best = [...(backtests || [])]
    .filter(Boolean)
    .sort((a, b) => Number(b.metrics?.labScore || b.metrics?.qualityScore || 0) - Number(a.metrics?.labScore || a.metrics?.qualityScore || 0))[0] || null;
  const riskProfile = normalizeRiskProfile(store.riskProfiles?.[mode], mode);
  const environment = normalizeExecutionMarketContext(mode, marketContext);
  const coverageDays = Number(dataset?.coverageDays || 0);
  const trackedCount = Math.max(0, Number(realtime?.trackedCount || 0));
  const liveCount = Math.max(0, Number(realtime?.liveCount || 0));
  const liveCoveragePct = trackedCount ? (liveCount / trackedCount) * 100 : 0;
  const targetFreshMs = Number(realtime?.targetFreshMs || 0) || null;
  const worstAgeMs = Number(realtime?.worstAgeMs || 0) || 0;
  const bestQuality = Number(best?.metrics?.contextAdjustedLabScore || best?.metrics?.labScore || best?.metrics?.qualityScore || 0);
  const baseQuality = Number(best?.metrics?.baseLabScore || best?.metrics?.qualityScore || 0);
  const bestDrawdown = Number(best?.metrics?.maxDrawdownPct || 0);
  const coverageScore = coverageDays >= 220 ? 22 : coverageDays >= 180 ? 18 : coverageDays >= 140 ? 12 : coverageDays >= 100 ? 6 : 0;
  const qualityScore = Math.max(0, Math.min(28, Math.round(baseQuality * 0.28)));
  const drawdownScore = !best ? 0 : bestDrawdown >= -10 ? 18 : bestDrawdown >= -15 ? 12 : bestDrawdown >= -20 ? 6 : 0;
  const realtimeScore = liveCoveragePct >= 85 ? 18 : liveCoveragePct >= 65 ? 12 : liveCoveragePct >= 40 ? 6 : 0;
  const disciplineScore = riskProfile.maxPositionPct <= 20 ? 8 : riskProfile.maxPositionPct <= 25 ? 6 : 3;
  const diversityScore = backtests.length >= 3 ? 6 : backtests.length >= 2 ? 4 : 2;
  const environmentScore = Number(environment.combinedDelta || 0) >= 8
    ? 8
    : Number(environment.combinedDelta || 0) >= 3
      ? 4
      : Number(environment.combinedDelta || 0) <= -8
        ? -8
        : Number(environment.combinedDelta || 0) <= -3
          ? -4
          : 0;
  const readinessScore = Math.max(0, Math.min(100, coverageScore + qualityScore + drawdownScore + realtimeScore + disciplineScore + diversityScore + environmentScore));
  const stage = readinessScore >= 80
    ? '可上线观察'
    : readinessScore >= 65
      ? '影子账本验证'
      : readinessScore >= 50
        ? '研究池候选'
        : '回炉重构';
  const blockers = [];
  if (!best) blockers.push('暂无可用策略，不能进入部署验证。');
  if (coverageDays < 180) blockers.push(`样本覆盖仅 ${coverageDays} 天，先补齐至少 180 天历史。`);
  if (best && baseQuality < 70) blockers.push(`最佳策略质量分 ${baseQuality.toFixed(0)} 偏低，先做参数和样本外复核。`);
  if (best && bestDrawdown < -15) blockers.push(`最佳策略最大回撤 ${bestDrawdown.toFixed(2)}%，超出专业客户常见容忍区间。`);
  if (trackedCount && liveCoveragePct < 65) blockers.push(`实时链 live 覆盖仅 ${liveCoveragePct.toFixed(0)}%，先补行情主源和备源。`);
  if (targetFreshMs && worstAgeMs > targetFreshMs * 2) blockers.push(`最慢行情年龄 ${Math.round(worstAgeMs)}ms，高于当前策略触发阈值。`);
  if (riskProfile.maxPositionPct > 25) blockers.push(`单票仓位上限 ${riskProfile.maxPositionPct}% 偏激进，需下调到专业资金可接受区间。`);
  if (Number(environment.combinedDelta || 0) <= -8) blockers.push(`当前处于「${environment.regime}」，宏观/资金逆风较强，先以研究和降仓为主。`);

  const nextActionsByMode = {
    fusion: [
      '先把跨市场夜盘到次日早盘的 handoff 报告做成固定模板。',
      '对最优策略做滚动样本外验证，避免只在单一阶段有效。',
      '把策略信号和模拟执行、复盘结论打通成单一流水线。'
    ],
    cn: [
      '补情绪宽度和龙头断板统计，避免只看指数趋势。',
      '把板块轮动和龙头回踩过滤器拆成独立回测模板。',
      '盘后自动生成主线强弱和次日防守计划。'
    ],
    hk: [
      '把权重互联网、AH 联动和港股通主题拆开独立评估。',
      '补港股事件驱动样本，验证财报窗口和政策窗口表现。',
      '把实时告警优先绑定恒指权重和主题 ETF。'
    ],
    jp: [
      '补美元/日元联动样本，验证汇率敏感因子是否稳定。',
      '把半导体、汽车、商社拆成独立篮子后再做轮动验证。',
      '盘前报告明确央行、汇率、夜盘期货三类触发条件。'
    ],
    kr: [
      '补外资风格代理和半导体代理样本，降低单票失真。',
      '将 KOSPI/KOSDAQ 背离信号接入候选池排序。',
      '把实时链优先绑定三星电子和半导体 ETF。'
    ]
  };

  const checklist = [
    {
      label: '数据覆盖',
      status: coverageDays >= 200 ? '通过' : coverageDays >= 140 ? '关注' : '待补',
      note: `${coverageDays} 天样本，截至 ${dataset?.asOf || '-'}`
    },
    {
      label: '策略质量',
      status: baseQuality >= 75 ? '通过' : baseQuality >= 65 ? '关注' : '待补',
      note: best ? `${best.name} 质量分 ${baseQuality.toFixed(0)} ｜ 环境后 ${bestQuality.toFixed(0)}` : '暂无最佳策略'
    },
    {
      label: '实时接线',
      status: liveCoveragePct >= 80 ? '通过' : liveCoveragePct >= 55 ? '关注' : '阻塞',
      note: trackedCount ? `live ${liveCount}/${trackedCount} ｜ 最慢 ${worstAgeMs ? `${Math.round(worstAgeMs)}ms` : '-'}` : '暂无热数据覆盖'
    },
    {
      label: '风控框架',
      status: riskProfile.maxPositionPct <= 20 ? '通过' : riskProfile.maxPositionPct <= 25 ? '关注' : '待补',
      note: `${riskProfile.mode} ｜ 单票 ${riskProfile.maxPositionPct}% ｜ 止损 ${riskProfile.stopLossPct}%`
    },
    {
      label: '环境门槛',
      status: Number(environment.combinedDelta || 0) >= 3 ? '通过' : Number(environment.combinedDelta || 0) <= -8 ? '阻塞' : '关注',
      note: `${buildMarketEnvironmentBadge(environment)}${environment.summary ? ` ｜ ${environment.summary}` : ''}`
    }
  ];

  return {
    readinessScore,
    stage,
    summary: `${MARKET_HUB_MODE_DEFS[mode]?.label || mode} 当前处于「${stage}」阶段，部署分 ${readinessScore}/100 ｜ ${buildMarketEnvironmentBadge(environment)}。`,
    blockers,
    nextActions: (nextActionsByMode[mode] || nextActionsByMode.fusion).slice(0, 3),
    checklist,
    environment,
    riskProfile,
    liveCoveragePct: Number(liveCoveragePct.toFixed(1)),
    trackedCount,
    liveCount,
    targetFreshMs,
    worstAgeMs,
    bestStrategy: best ? {
      name: best.name,
      signal: best.signal,
      qualityScore: bestQuality,
      baseLabScore: baseQuality,
      maxDrawdownPct: bestDrawdown
    } : null
  };
}

function buildStrategyResearchOps(mode, dataset, backtests = [], realtime = null, valueEngine = null) {
  const best = [...(backtests || [])]
    .filter(Boolean)
    .sort((a, b) => Number(b.metrics?.labScore || b.metrics?.qualityScore || 0) - Number(a.metrics?.labScore || a.metrics?.qualityScore || 0))[0] || null;
  const trackedCount = Math.max(0, Number(realtime?.trackedCount || 0));
  const liveCount = Math.max(0, Number(realtime?.liveCount || 0));
  const liveCoveragePct = trackedCount ? (liveCount / trackedCount) * 100 : 0;
  const coverageDays = Number(dataset?.coverageDays || 0);
  const sampleTrades = Number(best?.trades?.length || 0);
  const qualityScore = Number(best?.metrics?.labScore || best?.metrics?.qualityScore || 0);
  const deliveryAssets = [...(valueEngine?.outputs || [])].slice(0, 4);
  const cadenceByMode = {
    fusion: '盘中 5 秒级热数据监控，盘后生成跨市场作战卡和次日 handoff。',
    cn: '盘后复盘一次，次日盘前补情绪和板块强弱检查。',
    hk: '盘前更新权重/主题观察池，午后复核港股通和事件驱动。',
    jp: '盘前同步汇率和夜盘期货，收盘后复核主题篮子。',
    kr: '盘前检查半导体链和外资风格，收盘后复核主线强弱。'
  };
  const questionsByMode = {
    fusion: ['跨市场哪个区域在接棒风险偏好？', '夜盘信息是否会改变次日主线？', '哪些信号可以标准化卖给客户？'],
    cn: ['主线是扩散还是退潮？', '龙头是否还具备带动性？', '仓位应该进攻还是收缩？'],
    hk: ['权重互联网和主题股是否共振？', 'AH/港股通叙事是否支持追价？', '事件驱动是否进入兑现阶段？'],
    jp: ['汇率变化是否支持出口链？', '半导体和汽车谁在主导 alpha？', '央行或政策事件是否需要降仓？'],
    kr: ['半导体链是否强于指数本身？', '外资风格是否切向成长？', 'KOSPI 与 KOSDAQ 是否产生背离机会？']
  };
  const liveSummary = trackedCount
    ? `实时接线 ${liveCount}/${trackedCount}（${liveCoveragePct.toFixed(1)}%）`
    : '实时接线待建立';
  const strategySummary = best
    ? `最佳策略 ${best.name}，质量分 ${qualityScore.toFixed(0)}，最近交易样本 ${sampleTrades} 笔`
    : '暂无稳定策略样本';
  const deliverySummary = deliveryAssets.length
    ? `当前优先交付 ${deliveryAssets.slice(0, 2).join(' / ')}`
    : '当前还缺明确交付模板';
  return {
    summary: `${MARKET_HUB_MODE_DEFS[mode]?.label || mode} 研究栈已完成 ${coverageDays} 天数据基线，${strategySummary}，${liveSummary}，${deliverySummary}。`,
    cadence: cadenceByMode[mode] || cadenceByMode.fusion,
    questions: (questionsByMode[mode] || questionsByMode.fusion).slice(0, 3),
    deliveryAssets,
    queue: [
      {
        name: '数据基线',
        status: coverageDays >= 200 ? '就绪' : coverageDays >= 140 ? '推进中' : '待补',
        note: `覆盖 ${coverageDays} 天，基准截至 ${dataset?.asOf || '-'}。`
      },
      {
        name: '因子校验',
        status: qualityScore >= 75 ? '可复用' : qualityScore >= 60 ? '推进中' : '待重做',
        note: best ? `当前最佳 ${best.name}，质量分 ${qualityScore.toFixed(0)}。` : '暂无稳定策略样本。'
      },
      {
        name: '样本外验证',
        status: coverageDays >= 180 && sampleTrades >= 5 ? '推进中' : '待补',
        note: `最近交易样本 ${sampleTrades} 笔，建议补 walk-forward 和滚动窗口。`
      },
      {
        name: '实时接线',
        status: liveCoveragePct >= 80 ? '在线' : liveCoveragePct >= 50 ? '待加固' : '阻塞',
        note: trackedCount ? `live ${liveCount}/${trackedCount}，准备接告警和执行看板。` : '先建立模式级热数据覆盖。'
      },
      {
        name: '客户交付',
        status: (valueEngine?.outputs || []).length ? '可包装' : '待定义',
        note: (valueEngine?.outputs || []).length
          ? `优先输出 ${(valueEngine.outputs || []).slice(0, 2).join(' / ')}。`
          : '先定义交付模板，再做订阅包装。'
      }
    ]
  };
}

function ensureStrategyOpsMode(mode) {
  if (!store.marketHub.strategyOps || typeof store.marketHub.strategyOps !== 'object') store.marketHub.strategyOps = {};
  if (!store.marketHub.strategyOps[mode] || typeof store.marketHub.strategyOps[mode] !== 'object') {
    store.marketHub.strategyOps[mode] = { lastActionAt: null, history: [] };
  }
  if (!Array.isArray(store.marketHub.strategyOps[mode].history)) store.marketHub.strategyOps[mode].history = [];
  return store.marketHub.strategyOps[mode];
}

function registerStrategyOp(mode, record = {}) {
  const bucket = ensureStrategyOpsMode(mode);
  const entry = {
    id: record.id || Date.now(),
    time: record.time || new Date().toISOString(),
    action: String(record.action || 'plan'),
    code: record.code || null,
    name: record.name || null,
    strategyName: record.strategyName || null,
    summary: record.summary || null,
    budget: record.budget == null ? null : Number(record.budget),
    planAdded: !!record.planAdded,
    paperExecuted: !!record.paperExecuted,
    tdxSynced: !!record.tdxSynced
  };
  bucket.lastActionAt = entry.time;
  bucket.history.unshift(entry);
  bucket.history = bucket.history.slice(0, 30);
  return entry;
}

async function buildStrategyExecutionBridge(mode, strategyPayload = {}, picks = [], paperSummary = null) {
  const deployment = strategyPayload?.deploymentBoard || {};
  const environment = normalizeExecutionMarketContext(mode, deployment.environment || strategyPayload?.marketContext || null);
  const riskProfile = deployment.riskProfile || normalizeRiskProfile(store.riskProfiles?.[mode], mode);
  const strategy = (strategyPayload?.backtests || [])[0] || null;
  const ops = ensureStrategyOpsMode(mode);
  const formulaTarget = (strategyPayload?.backtests || []).find(item => item?.runtime?.tdx && item?.runtime?.signalActive);
  const formulaScanTarget = strategyPayload?.tdxUniverseScan?.activeSignals?.[0] || null;
  const preferred = formulaTarget ? {
    code: formulaTarget.runtime.symbolNormalized,
    name: formulaTarget.runtime.symbolLabel,
    market: formulaTarget.runtime.market,
    signal: '公式做多',
    score: Number(formulaTarget.metrics?.qualityScore || 0),
    confidence: `${Number(formulaTarget.metrics?.winRatePct || 0).toFixed(1)}%`,
    posPct: Math.max(8, Math.min(20, Math.round(Number(formulaTarget.metrics?.qualityScore || 0) / 5))),
    changePct: null,
    stopLossRef: '公式失效即离场',
    target1: '上一波高点',
    target2: '趋势延伸'
  } : formulaScanTarget ? {
    code: formulaScanTarget.symbol,
    name: formulaScanTarget.name,
    market: formulaScanTarget.market,
    signal: '公式扫描做多',
    score: Number(formulaScanTarget.labScore || formulaScanTarget.qualityScore || 0),
    confidence: `${Number(formulaScanTarget.winRatePct || 0).toFixed(1)}%`,
    posPct: Math.max(8, Math.min(20, Math.round(Number(formulaScanTarget.labScore || formulaScanTarget.qualityScore || 0) / 5))),
    changePct: null,
    stopLossRef: '公式失效或样本外失真即离场',
    target1: '回看最近突破高点',
    target2: '沿公式趋势持有'
  } : (
    (picks || []).find(item => item.signal === '观察做多')
    || (picks || []).find(item => item.signal === '区间观察')
    || (picks || [])[0]
    || null
  );
  let quote = null;
  let levels = { attack: null, defend: null, invalid: null };
  let target = null;
  if (preferred?.code) {
    try {
      quote = await getLegacyQuoteSnapshot(mode, preferred.code);
      levels = buildLegacyTradeLevels(quote.price, preferred.changePct);
    } catch {}
    target = {
      code: preferred.code,
      name: preferred.name || quote?.name || preferred.code,
      market: preferred.market || quote?.mode || inferWorkspaceMode(mode, preferred.code),
      signal: preferred.signal,
      score: Number(preferred.score || 0),
      confidence: preferred.confidence || '-',
      suggestedPosPct: Number(preferred.posPct || 0),
      price: quote?.price == null ? null : Number(quote.price || 0),
      changePct: preferred.changePct == null ? null : Number(preferred.changePct || 0),
      stopLossRef: preferred.stopLossRef || null,
      target1: preferred.target1 || null,
      target2: preferred.target2 || null
    };
  }
  const paper = paperSummary || await calcMarketHubPaperSummary(mode).catch(() => ({ cash: 0, equity: 0, marketValue: 0, totalPnl: 0 }));
  const lotSize = modeLotSize(target?.market || mode);
  const rawPosPct = Math.max(0, Math.min(Number(riskProfile.maxPositionPct || 20), Number(target?.suggestedPosPct || 0)));
  const positionFactor = Number(environment.combinedDelta || 0) <= -8
    ? 0.35
    : Number(environment.combinedDelta || 0) <= -3
      ? 0.65
      : Number(environment.combinedDelta || 0) >= 8
        ? 1.15
        : Number(environment.combinedDelta || 0) >= 3
          ? 1.05
          : 1;
  let posPct = Number((rawPosPct * positionFactor).toFixed(1));
  const minLotBudget = target?.price ? Number((Number(target.price || 0) * lotSize).toFixed(2)) : 0;
  const availableCash = Number(paper.cash || 0);
  const executableCash = minLotBudget > 0 && availableCash >= minLotBudget;
  const rawBudget = posPct > 0
    ? Math.min(Number(paper.cash || 0) * 0.4, Number(paper.equity || paper.cash || 0) * (posPct / 100))
    : 0;
  let recommendedBudget = Number(rawBudget.toFixed(2));
  if (target?.price && recommendedBudget > 0) {
    const alignedShares = Math.floor(recommendedBudget / Number(target.price || 0) / lotSize) * lotSize;
    recommendedBudget = alignedShares > 0 ? Number((alignedShares * Number(target.price || 0)).toFixed(2)) : 0;
  }
  const budgetGap = minLotBudget > 0 && availableCash < minLotBudget ? Number((minLotBudget - availableCash).toFixed(2)) : 0;
  const warnings = [];
  if (!target) warnings.push('暂无明确执行标的，先保留在研究池。');
  if (deployment.readinessScore < 65) warnings.push(`部署分仅 ${deployment.readinessScore || 0}/100，更适合先推计划池再观察。`);
  if ((deployment.liveCoveragePct || 0) < 55) warnings.push(`实时覆盖 ${deployment.liveCoveragePct || 0}% 偏低，自动跟单前先补主源。`);
  if (Number(environment.combinedDelta || 0) <= -8) warnings.push(`当前处于「${environment.regime}」，自动执行先关闭，仅保留研究和计划。`);
  else if (Number(environment.combinedDelta || 0) <= -3) warnings.push(`当前环境偏逆风，建议按缩仓版执行，先走观察和小仓位。`);
  else if (Number(environment.combinedDelta || 0) >= 8) warnings.push(`当前环境强顺风，可优先围绕主线做回踩确认。`);
  if (target?.signal === '观望防守') warnings.push('当前信号偏防守，不建议直接纸面跟单。');
  if (!recommendedBudget && executableCash) warnings.push(`推荐仓位不足以落到一手，当前可手动按 ${minLotBudget.toFixed(2)} 纸面跟单。`);
  if (!executableCash && target) warnings.push(`当前纸面账户可用预算不足，至少还差 ${budgetGap.toFixed(2)} 才够一手。`);
  const planReady = !!target;
  if (target?.signal === '观望防守') posPct = 0;
  const paperReady = !!target
    && (deployment.readinessScore || 0) >= 65
    && (deployment.liveCoveragePct || 0) >= 55
    && Number(environment.combinedDelta || 0) > -8
    && target.signal !== '观望防守'
    && executableCash
    && posPct > 0;
  return {
    stage: deployment.stage || '待评估',
    summary: target
      ? `${strategy?.name || '策略'} 当前建议桥接到 ${target.code} ${target.name}，优先执行 ${target.signal}${formulaTarget ? '（通达信公式触发）' : (formulaScanTarget ? '（通达信批量扫描触发）' : '')} ｜ ${buildMarketEnvironmentBadge(environment)}。`
      : '当前无可桥接的执行目标。',
    strategy: strategy ? {
      id: strategy.id,
      name: strategy.name,
      signal: strategy.signal,
      qualityScore: Number(strategy.metrics?.qualityScore || 0),
      totalReturnPct: Number(strategy.metrics?.totalReturnPct || 0),
      maxDrawdownPct: Number(strategy.metrics?.maxDrawdownPct || 0)
    } : null,
    target,
    levels,
    recommendedPosPct: Number(posPct.toFixed(1)),
    recommendedBudget,
    environment,
    capitalStatus: {
      availableCash: Number(availableCash.toFixed(2)),
      equity: Number(Number(paper.equity || 0).toFixed(2)),
      lotSize,
      minLotBudget,
      budgetGap,
      executableCash,
      suggestedPaperBudget: recommendedBudget > 0 ? recommendedBudget : (executableCash ? minLotBudget : 0)
    },
    planReady,
    paperReady,
    syncReady: !!target,
    warnings,
    history: (ops.history || []).slice(0, 6),
    lastActionAt: ops.lastActionAt || null
  };
}

function buildHistoricalStrategyExecutionBridge(mode, strategyPayload = {}, replayContext = null) {
  const environment = normalizeExecutionMarketContext(mode, strategyPayload?.deploymentBoard?.environment || strategyPayload?.marketContext || null);
  const formulaTarget = (strategyPayload?.backtests || []).find(item => item?.runtime?.tdx && item?.runtime?.signalActive);
  const formulaScanTarget = strategyPayload?.tdxUniverseScan?.activeSignals?.[0] || null;
  const snapshot = replayContext?.marketHub?.payload?.snapshot || {};
  const cards = Array.isArray(snapshot?.cards) ? snapshot.cards : [];
  const leaders = Array.isArray(snapshot?.leaders) ? snapshot.leaders : [];
  const lookupSymbol = formulaTarget?.runtime?.symbolNormalized || formulaScanTarget?.symbol || null;
  const replayRow = lookupSymbol
    ? [...cards, ...leaders].find(item => {
        const candidate = String(item?.symbol || item?.id || item?.code || item?.name || '').trim().toUpperCase();
        return candidate === String(lookupSymbol || '').trim().toUpperCase();
      }) || null
    : null;
  const target = lookupSymbol ? {
    code: lookupSymbol,
    name: formulaTarget?.runtime?.symbolLabel || formulaScanTarget?.name || replayRow?.name || replayRow?.label || lookupSymbol,
    market: formulaTarget?.runtime?.market || formulaScanTarget?.market || mode,
    signal: formulaTarget ? '公式做多' : (formulaScanTarget ? '公式扫描做多' : '历史观察'),
    score: Number(formulaTarget?.metrics?.qualityScore || formulaScanTarget?.labScore || formulaScanTarget?.qualityScore || 0),
    confidence: formulaTarget
      ? `${Number(formulaTarget?.metrics?.winRatePct || 0).toFixed(1)}%`
      : (formulaScanTarget ? `${Number(formulaScanTarget?.winRatePct || 0).toFixed(1)}%` : '-'),
    suggestedPosPct: 0,
    price: replayRow?.price == null ? null : Number(replayRow.price),
    changePct: replayRow?.change_pct == null ? null : Number(replayRow.change_pct),
    stopLossRef: '历史回放模式下不生成实时止损',
    target1: null,
    target2: null
  } : null;
  return {
    stage: '历史回放',
    summary: target
      ? `${MARKET_HUB_MODE_DEFS[mode]?.label || mode} 在 ${replayContext?.asOfDate || '-'} 的历史回放中，焦点目标为 ${target.code} ${target.name} ｜ ${buildMarketEnvironmentBadge(environment)}。`
      : `${MARKET_HUB_MODE_DEFS[mode]?.label || mode} 在 ${replayContext?.asOfDate || '-'} 的历史回放中，仅返回研究结果，不做实时执行桥接。`,
    strategy: (strategyPayload?.backtests || [])[0] ? {
      id: strategyPayload.backtests[0].id,
      name: strategyPayload.backtests[0].name,
      signal: strategyPayload.backtests[0].signal,
      qualityScore: Number(strategyPayload.backtests[0].metrics?.qualityScore || 0),
      totalReturnPct: Number(strategyPayload.backtests[0].metrics?.totalReturnPct || 0),
      maxDrawdownPct: Number(strategyPayload.backtests[0].metrics?.maxDrawdownPct || 0)
    } : null,
    target,
    levels: { attack: null, defend: null, invalid: null },
    recommendedPosPct: 0,
    recommendedBudget: 0,
    environment,
    capitalStatus: {
      availableCash: null,
      equity: null,
      lotSize: null,
      minLotBudget: 0,
      budgetGap: 0,
      executableCash: false,
      suggestedPaperBudget: 0
    },
    planReady: false,
    paperReady: false,
    syncReady: false,
    warnings: ['历史回放模式下不触发实时计划池、纸面跟单和通达信同步。'],
    history: [],
    lastActionAt: null,
    replayOnly: true
  };
}

function buildStrategyLabExportText(payload = {}) {
  const deployment = payload?.deploymentBoard || {};
  const researchOps = payload?.researchOps || {};
  const value = payload?.valueEngine || {};
  const marketContext = payload?.marketContext || {};
  const best = (payload?.backtests || [])[0] || null;
  const bridge = payload?.executionBridge || {};
  const tdxConfig = payload?.tdxFormulaConfig || {};
  const tdxBacktest = (payload?.backtests || []).find(item => item?.runtime?.tdx) || null;
  const tdxScan = payload?.tdxUniverseScan || {};
  const replay = payload?.replayContext || null;
  const lines = [
    `Smallaodi Strategy Pack | ${MARKET_HUB_MODE_DEFS[payload?.mode]?.label || payload?.mode || 'fusion'}`,
    `生成时间: ${new Date().toISOString()}`,
    `样本截至: ${payload?.asOf || '-'}`,
    `覆盖天数: ${payload?.coverageDays || 0}`,
    ...(replay?.enabled ? [
      `历史回放: ${replay.asOfDate || '-'}`,
      `快照摘要: ${replay.summary || '-'}`
    ] : []),
    '',
    '一、核心结论',
    payload?.thesis || '-',
    ...(marketContext?.summary ? [
      '',
      '环境修正',
      `环境状态: ${marketContext.regime || '-'}`,
      `环境摘要: ${marketContext.summary || '-'}`,
      `综合修正: ${signedContextScore(marketContext.combinedDelta || 0)}`,
      ...((marketContext?.macro?.drivers || []).slice(0, 2).map(item => `- 宏观 ${item}`)),
      ...((marketContext?.capitalFlow?.drivers || []).slice(0, 2).map(item => `- 资金 ${item}`))
    ] : []),
    '',
    '二、部署门槛',
    `阶段: ${deployment.stage || '-'}`,
    `部署分: ${deployment.readinessScore || 0}/100`,
    `实时覆盖: ${deployment.liveCount || 0}/${deployment.trackedCount || 0} (${deployment.liveCoveragePct || 0}%)`,
    `最慢行情年龄: ${deployment.worstAgeMs == null ? '-' : `${Math.round(deployment.worstAgeMs)}ms`}`,
    `风控模板: ${deployment.riskProfile?.mode || '-'} | 单票 ${deployment.riskProfile?.maxPositionPct || '-'}% | 止损 ${deployment.riskProfile?.stopLossPct || '-'}%`,
    `摘要: ${deployment.summary || '-'}`,
    '',
    '三、当前阻塞',
    ...((deployment.blockers || []).length ? deployment.blockers : ['暂无硬阻塞，可进入下一阶段验证。']).map(item => `- ${item}`),
    '',
    '四、下一步动作',
    ...((deployment.nextActions || []).length ? deployment.nextActions : ['保持监控。']).map(item => `- ${item}`),
    '',
    '五、执行桥接',
    `桥接摘要: ${bridge.summary || '-'}`,
    `目标: ${bridge.target ? `${bridge.target.code} ${bridge.target.name} | ${bridge.target.signal} | score ${bridge.target.score}` : '暂无'}`,
    `建议仓位/预算: ${bridge.recommendedPosPct || 0}% / ${bridge.recommendedBudget || 0}`,
    `计划池准备: ${bridge.planReady ? '是' : '否'} | 纸面跟单: ${bridge.paperReady ? '是' : '否'} | 通达信同步: ${bridge.syncReady ? '是' : '否'}`,
    ...((bridge.warnings || []).length ? bridge.warnings : ['无']).map(item => `- ${item}`),
    '',
    '六、研究队列',
    ...((researchOps.queue || []).length ? researchOps.queue : [{ name: '暂无', status: '待补', note: '未生成研究队列。' }]).map(item => `- ${item.name} [${item.status}] ${item.note}`),
    '',
    '七、研究问题',
    ...((researchOps.questions || []).length ? researchOps.questions : ['暂无']).map(item => `- ${item}`),
    '',
    '八、价值引擎',
    `产品主张: ${value.thesis || '-'}`,
    `竞争壁垒: ${value.moat || '-'}`,
    '可销售形态:',
    ...((value.monetize || []).length ? value.monetize : ['暂无']).map(item => `- ${item}`),
    '交付物:',
    ...((value.outputs || []).length ? value.outputs : ['暂无']).map(item => `- ${item}`),
    `产品化角度: ${value.productAngle || '-'}`,
    '',
    '九、最佳策略',
    best ? `策略: ${best.name} | 信号: ${best.signal} | 综合分: ${Number(best.metrics?.labScore || best.metrics?.qualityScore || 0).toFixed(0)} | 质量分: ${Number(best.metrics?.qualityScore || 0).toFixed(0)} | 总收益: ${Number(best.metrics?.totalReturnPct || 0).toFixed(2)}% | 最大回撤: ${Number(best.metrics?.maxDrawdownPct || 0).toFixed(2)}%` : '暂无',
    ...(best?.validation ? [
      `样本外: ${best.validation.verdict} | 样本外分 ${best.validation.validationScore} | 训练区间 ${best.validation.inSample?.startDate || '-'} -> ${best.validation.inSample?.endDate || '-'} | 验证区间 ${best.validation.outOfSample?.startDate || '-'} -> ${best.validation.outOfSample?.endDate || '-'}`
    ] : []),
    ...((best?.trades || []).length ? ['最近交易:'] : []),
    ...((best?.trades || []).slice(0, 5).map(item => `- ${item.asset || '-'} | ${item.entryDate || '-'} -> ${item.exitDate || '-'} | ${Number(item.returnPct || 0).toFixed(2)}%`)),
    '',
    '十、通达信公式',
    `启用: ${tdxConfig.enabled ? '是' : '否'}`,
    `名称: ${tdxConfig.name || '-'}`,
    `标的: ${tdxConfig.symbol || '-'}`,
    `扫描来源: ${tdxConfig.scanSource === 'watchlist' ? '自选池' : (tdxConfig.scanSource === 'tdx' ? '通达信 blk' : '模式样本')}`,
    `运行状态: ${tdxConfig.lastError ? `失败｜${tdxConfig.lastError}` : (tdxBacktest ? `成功｜当前信号 ${tdxBacktest.signal}` : '未配置')}`,
    `样本池扫描: ${tdxConfig.scanEnabled === false ? '关闭' : `开启｜${tdxConfig.lastScanCount || 0} 个样本｜当前激活 ${tdxConfig.lastScanActiveCount || 0} 个`}`,
    ...(tdxBacktest?.validation ? [
      `公式样本外: ${tdxBacktest.validation.verdict} | 分数 ${tdxBacktest.validation.validationScore} | 验证收益 ${Number(tdxBacktest.validation.outOfSample?.metrics?.totalReturnPct || 0).toFixed(2)}%`
    ] : []),
    ...((tdxScan.activeSignals || []).length ? ['当前激活样本:'] : []),
    ...((tdxScan.activeSignals || []).slice(0, 5).map(item => `- ${item.symbol} ${item.name} | ${item.signal} | 综合分 ${item.labScore} | 胜率 ${Number(item.winRatePct || 0).toFixed(1)}%`)),
    ...(tdxBacktest?.runtime?.warnings || []).map(item => `- ${item}`),
    '',
    `交付节奏: ${researchOps.cadence || '-'}`
  ];
  return lines.join('\n');
}

async function decorateStrategyLabPayload(payload = {}, dataset = null) {
  const mode = normalizeMarketMode(payload?.mode || dataset?.mode || 'fusion');
  const replayAsOfDate = normalizeReplayAsOfDate(payload?.replayContext?.asOfDate || '');
  const replayContext = payload?.replayContext || null;
  const datasetMeta = dataset || {
    mode,
    coverageDays: Number(payload?.coverageDays || 0),
    asOf: payload?.asOf || null
  };
  const replayRealtime = replayContext?.marketHub?.payload?.realtime || null;
  let realtime = replayAsOfDate
    ? (replayRealtime || {
        mode,
        trackedCount: 0,
        liveCount: 0,
        warmCount: 0,
        staleCount: 0,
        missingCount: 0,
        targetFreshMs: null,
        worstAgeMs: null,
        lastWarmAt: replayContext?.marketHub?.capturedAt || null,
        lastSuccessAt: replayContext?.marketHub?.capturedAt || null,
        lastError: null,
        providers: {}
      })
    : buildRealtimeTelemetry(mode);
  let deploymentBoard = buildStrategyDeploymentBoard(mode, datasetMeta, payload?.backtests || [], realtime, payload?.marketContext || null);
  let researchOps = buildStrategyResearchOps(mode, datasetMeta, payload?.backtests || [], realtime, payload?.valueEngine || {});
  const picks = replayAsOfDate ? [] : await buildNowPicks(mode, payload?.marketContext || null).catch(() => []);
  let executionBridge = replayAsOfDate
    ? buildHistoricalStrategyExecutionBridge(mode, {
        ...payload,
        mode,
        deploymentBoard
      }, replayContext)
    : await buildStrategyExecutionBridge(mode, {
        ...payload,
        mode,
        deploymentBoard
      }, picks).catch(() => ({
        stage: deploymentBoard.stage || '待评估',
        summary: '策略桥接计算失败。',
        target: null,
        warnings: ['策略桥接计算失败。'],
        history: ensureStrategyOpsMode(mode).history.slice(0, 6)
      }));
  if (!replayAsOfDate && executionBridge?.target?.code) {
    trackRealtimeSymbol(mode, executionBridge.target.code, 'strategy-target');
    realtime = buildRealtimeTelemetry(mode);
    deploymentBoard = buildStrategyDeploymentBoard(mode, datasetMeta, payload?.backtests || [], realtime, payload?.marketContext || null);
    researchOps = buildStrategyResearchOps(mode, datasetMeta, payload?.backtests || [], realtime, payload?.valueEngine || {});
    executionBridge = await buildStrategyExecutionBridge(mode, {
      ...payload,
      mode,
      deploymentBoard
    }, picks).catch(() => executionBridge);
  }
  const asOf = String(payload?.asOf || replayAsOfDate || new Date().toISOString().slice(0, 10)).replace(/[^0-9-]/g, '');
  return {
    ...payload,
    mode,
    replayMode: !!replayAsOfDate,
    replayContext,
    realtime,
    deploymentBoard,
    researchOps,
    executionBridge,
    exportPack: {
      fileName: `strategy-lab-${mode}-${asOf || 'latest'}.txt`,
      sections: ['策略总览', '部署门槛', '执行桥接', '研究队列', '价值引擎', '近期交易'],
      preview: deploymentBoard.summary
    }
  };
}

function buildStrategyLabMarketContext(marketHubPayload = null, mode = 'fusion') {
  return applyStrategyEnvironmentAdjustments(mode, [], marketHubPayload).marketContext;
}

async function buildStrategyLab(mode = 'fusion', { force = false, asOfDate = '' } = {}) {
  const replayAsOfDate = normalizeReplayAsOfDate(asOfDate);
  if (!replayAsOfDate) {
    await refreshRealtimeHotCache(mode, { force: false }).catch(() => null);
  }
  const cached = store.marketHub?.strategyLab?.[mode] || null;
  const ageMs = getIsoAgeMsOrNull(cached?.updatedAt);
  if (!replayAsOfDate && !force && cached && ageMs != null && ageMs < 15 * 60 * 1000) {
    return await decorateStrategyLabPayload(cached);
  }

  const replayContext = replayAsOfDate ? buildHistoricalReplayContext(mode, replayAsOfDate) : null;
  let marketHubContext = replayAsOfDate
    ? (replayContext?.marketHub?.payload || null)
    : (getMarketHubModeCache(mode) || null);
  if (!replayAsOfDate && !hasMarketHubExtendedModules(marketHubContext)) {
    marketHubContext = {
      ...(marketHubContext || {}),
      macro: await getMacroDashboardCached({
        force: false,
        timeoutMs: 8000,
        allowStale: true
      }),
      capitalFlow: await getCnCapitalFlowDashboardCached({
        force: false,
        timeoutMs: 9000,
        allowStale: true
      })
    };
  }
  const dataset = await buildStrategyDataset(mode, { asOfDate: replayAsOfDate });
  const benchmarkSeries = dataset?.benchmark;
  const baseBacktests = [
    buildBenchmarkBacktest(MARKET_HUB_STRATEGY_DEFS.trend_guard, benchmarkSeries),
    buildBenchmarkBacktest(MARKET_HUB_STRATEGY_DEFS.breakout_pulse, benchmarkSeries),
    buildRotationBacktest(MARKET_HUB_STRATEGY_DEFS.sector_rotation, dataset)
  ]
    .filter(Boolean)
    .map(item => enrichBacktestAnalytics(item, {
      includeRobustness: false,
      includeGridSearch: false
    }));
  const tdxCustom = await buildTdxCustomStrategy(mode, {
    asOfDate: replayAsOfDate,
    replayContext
  });
  const contextAdjusted = applyStrategyEnvironmentAdjustments(
    mode,
    [...baseBacktests, tdxCustom.backtest].filter(Boolean),
    marketHubContext
  );
  const ranked = [...(contextAdjusted.backtests || [])]
    .sort((a, b) => {
      if (Number(b.metrics?.labScore || 0) !== Number(a.metrics?.labScore || 0)) {
        return Number(b.metrics?.labScore || 0) - Number(a.metrics?.labScore || 0);
      }
      return Number(b.metrics?.qualityScore || 0) - Number(a.metrics?.qualityScore || 0);
    });
  const payload = {
    mode,
    updatedAt: new Date().toISOString(),
    coverageDays: dataset.coverageDays,
    asOf: dataset.asOf,
    benchmark: benchmarkSeries?.label || '-',
    thesis: `${MARKET_HUB_MODE_DEFS[mode]?.label || mode} 模式下，真正的价值不在多看几个 quote，而在把经验压成可回测、可解释、可交付的策略流水线。`,
    strategyCount: ranked.length,
    backtests: ranked,
    valueEngine: buildStrategyValueEngine(mode, dataset, ranked),
    tdxFormulaConfig: tdxCustom.config,
    tdxUniverseScan: tdxCustom.scan || null,
    tdxFormulaError: tdxCustom.error || null,
    marketContext: contextAdjusted.marketContext || buildStrategyLabMarketContext(marketHubContext, mode),
    replayContext
  };
  const decorated = await decorateStrategyLabPayload(payload, dataset);
  if (!replayAsOfDate) {
    store.marketHub.strategyLab[mode] = decorated;
    saveStore();
  }
  return decorated;
}

async function buildCnMarketHubOverview() {
  ensureAllTickConnection(MARKET_HUB_MODE_DEFS.cn.primaries.map(item => item.alltick).filter(Boolean));
  const [ak, primaries, proxySectors] = await Promise.all([
    withTaskTimeout(
      () => runAkshareBridge('cn_overview'),
      12000,
      'cn_overview_bridge'
    ).catch(() => null),
    Promise.all(MARKET_HUB_MODE_DEFS.cn.primaries.map(item => withTaskTimeout(
      () => fetchUnifiedInstrument(item),
      12000,
      `cn_primary_${item.id || item.label || item.yahoo || 'unknown'}`
    ).catch(() => null))),
    buildProxySectorBoards('cn').catch(() => [])
  ]);
  const primaryRows = primaries.filter(Boolean);
  const akIndexMap = buildAkshareRowsIndex(ak?.indices || []);
  let cards = buildModeCardsFromInstruments(primaryRows, 'CN').map(item => {
    const akItem = akIndexMap.get(String(item.id || '').toLowerCase()) || akIndexMap.get(String(item.name || '').toLowerCase());
    return akItem ? { ...item, price: akItem.price ?? item.price, change_pct: akItem.change_pct ?? item.change_pct, change_amount: akItem.change_amount ?? item.change_amount } : item;
  });
  if (cards.length < 2 && Array.isArray(ak?.indices) && ak.indices.length) {
    cards = ak.indices.map(item => ({
      id: item.id,
      name: item.label || item.name || item.id,
      market: 'CN',
      price: item.price,
      change_pct: item.change_pct,
      change_amount: item.change_amount
    }));
  }
  const akSectors = Array.isArray(ak?.sectors)
    ? ak.sectors.filter(item => Number.isFinite(Number(item?.change_pct)))
    : [];
  const sectors = mergeSectorBoards(akSectors, proxySectors, 12);
  let leaders = Array.isArray(ak?.leaders) && ak.leaders.length
    ? ak.leaders.slice(0, 8)
    : sectors
      .flatMap(item => (item.members || []).map(member => ({
        code: member.symbol || member.realtime_symbol || member.label,
        name: member.label,
        price: member.price,
        change_pct: member.change_pct
      })))
      .filter(item => Number.isFinite(Number(item.change_pct)))
      .sort((a, b) => Number(b.change_pct) - Number(a.change_pct))
      .slice(0, 8);
  const cached = getMarketHubModeCache('cn') || store.marketHub?.modes?.cn || {};
  if (!cards.length) cards = cached?.snapshot?.cards || [];
  const finalSectors = sectors.length ? sectors : (cached?.sectors || []);
  if (!leaders.length) leaders = cached?.snapshot?.leaders || [];
  const trends = buildTrendSeriesFromInstruments(primaryRows);
  const finalTrends = trends.length ? trends : (cached?.trends || []);
  return {
    mode: 'cn',
    label: MARKET_HUB_MODE_DEFS.cn.label,
    snapshot: {
      mode: 'cn',
      cards,
      leaders,
      market_status: formatMarketOpenStatus('cn'),
      source: ak?.ok ? 'akshare+yahoo+alltick' : 'yahoo+alltick'
    },
    sectors: finalSectors,
    trends: finalTrends
  };
}

async function buildHkMarketHubOverview() {
  const symbols = [
    ...MARKET_HUB_MODE_DEFS.hk.primaries.map(item => item.alltick).filter(Boolean),
    ...MARKET_HUB_PROXY_BOARDS.hk.flatMap(group => group.members.map(item => item.alltick).filter(Boolean))
  ];
  ensureAllTickConnection(symbols);
  const [ak, primaries, proxySectors] = await Promise.all([
    withTaskTimeout(
      () => runAkshareBridge('hk_overview'),
      12000,
      'hk_overview_bridge'
    ).catch(() => null),
    Promise.all(MARKET_HUB_MODE_DEFS.hk.primaries.map(item => withTaskTimeout(
      () => fetchUnifiedInstrument(item),
      12000,
      `hk_primary_${item.id || item.label || item.yahoo || 'unknown'}`
    ).catch(() => null))),
    buildProxySectorBoards('hk').catch(() => [])
  ]);
  const primaryRows = primaries.filter(Boolean);
  const akIndexMap = buildAkshareRowsIndex(ak?.indices || []);
  let cards = buildModeCardsFromInstruments(primaryRows, 'HK').map(item => {
    const akItem = akIndexMap.get(String(item.id || '').toLowerCase()) || akIndexMap.get(String(item.name || '').toLowerCase());
    return akItem ? { ...item, price: akItem.price ?? item.price, change_pct: akItem.change_pct ?? item.change_pct, change_amount: akItem.change_amount ?? item.change_amount } : item;
  });
  if (cards.length < 2 && Array.isArray(ak?.indices) && ak.indices.length) {
    cards = ak.indices.map(item => ({
      id: item.id,
      name: item.label || item.name || item.id,
      market: 'HK',
      price: item.price,
      change_pct: item.change_pct,
      change_amount: item.change_amount
    }));
  }
  const akSectors = Array.isArray(ak?.sectors)
    ? ak.sectors.filter(item => Number.isFinite(Number(item?.change_pct)))
    : [];
  const liveProxySectors = (proxySectors || []).filter(item => Number.isFinite(Number(item?.change_pct)));
  const sectors = mergeSectorBoards(akSectors, liveProxySectors, 10);
  let leaders = Array.isArray(ak?.leaders) && ak.leaders.length
    ? ak.leaders.slice(0, 8)
    : sectors
      .flatMap(item => (item.members || []).map(member => ({
        code: member.symbol || member.realtime_symbol || member.label,
        name: member.label,
        price: member.price,
        change_pct: member.change_pct
      })))
      .filter(item => Number.isFinite(Number(item.change_pct)))
      .sort((a, b) => Number(b.change_pct) - Number(a.change_pct))
      .slice(0, 8);
  const cached = getMarketHubModeCache('hk') || store.marketHub?.modes?.hk || {};
  if (!cards.length) cards = cached?.snapshot?.cards || [];
  const finalSectors = sectors.length ? sectors : (cached?.sectors || []);
  if (!leaders.length) leaders = cached?.snapshot?.leaders || [];
  const trends = buildTrendSeriesFromInstruments(primaryRows);
  const finalTrends = trends.length ? trends : (cached?.trends || []);
  return {
    mode: 'hk',
    label: MARKET_HUB_MODE_DEFS.hk.label,
    snapshot: {
      mode: 'hk',
      cards,
      leaders,
      market_status: formatMarketOpenStatus('hk'),
      source: ak?.ok ? 'akshare+yahoo+alltick' : 'yahoo+alltick'
    },
    sectors: finalSectors,
    trends: finalTrends
  };
}

async function buildKrMarketHubOverview() {
  const definition = MARKET_HUB_MODE_DEFS.kr;
  const [primaries, bridgeCards, bridgeSectors] = await Promise.all([
    Promise.all(definition.primaries.map(item => withTaskTimeout(
      () => fetchUnifiedInstrument(item),
      12000,
      `kr_primary_${item.id || item.label || item.yahoo || 'unknown'}`
    ).catch(() => null))),
    withTaskTimeout(
      () => buildModePrimaryCardsFromOpenClawBridge('kr', 15000),
      17000,
      'kr_primary_bridge'
    ).catch(() => []),
    withTaskTimeout(
      () => buildModeProxySectorsFromBridgeQuotes('kr', 8, 3, 15000),
      26000,
      'kr_sector_bridge'
    ).catch(() => [])
  ]);
  const primaryRows = primaries.filter(Boolean);
  const openclawSectors = buildModeSectorsFromOpenClawOverview('kr', 8);
  const sectors = mergeSectorBoards(bridgeSectors, openclawSectors, 8);
  let leaders = sectors
    .flatMap(item => (item.members || []).map(member => ({
      code: member.symbol || member.realtime_symbol || member.label,
      name: member.label,
      price: member.price,
      change_pct: member.change_pct
    })))
    .filter(item => Number.isFinite(Number(item.change_pct)))
    .sort((a, b) => Number(b.change_pct) - Number(a.change_pct))
    .slice(0, 8);
  const cards = mergeMarketHubCards([
    bridgeCards,
    buildModeCardsFromInstruments(primaryRows, 'KR'),
    buildModeCardsFromOpenClawSnapshot('kr', 3),
    buildModeCardsFromHotCache('kr', 3)
  ], 3);
  const trends = buildTrendSeriesFromInstruments(primaryRows);
  const cached = getMarketHubModeCache('kr') || store.marketHub?.modes?.kr || {};
  const finalCards = cards.length ? cards : (cached?.snapshot?.cards || []);
  const finalSectors = sectors.length ? sectors : (cached?.sectors || []);
  if (!leaders.length) leaders = cached?.snapshot?.leaders || [];
  const finalTrends = trends.length ? trends : (cached?.trends || []);
  return {
    mode: 'kr',
    label: definition.label,
    snapshot: {
      mode: 'kr',
      cards: finalCards,
      leaders,
      market_status: formatMarketOpenStatus('kr'),
      source: bridgeCards.length ? 'openclaw-bridge+yahoo' : 'yahoo'
    },
    sectors: finalSectors,
    trends: finalTrends
  };
}

async function buildGenericMarketHubOverview(mode) {
  const definition = MARKET_HUB_MODE_DEFS[mode];
  const primaries = await Promise.all(definition.primaries.map(item => withTaskTimeout(
    () => fetchUnifiedInstrument(item),
    12000,
    `${mode}_primary_${item.id || item.label || item.yahoo || 'unknown'}`
  ).catch(() => null)));
  const primaryRows = primaries.filter(Boolean);
  const bridgeCards = ['jp', 'kr'].includes(mode)
    ? await withTaskTimeout(
      () => buildModePrimaryCardsFromOpenClawBridge(mode, mode === 'kr' ? 10000 : 12000),
      mode === 'kr' ? 11000 : 13000,
      `generic_${mode}_bridge_cards`
    ).catch(() => [])
    : [];
  const cards = mergeMarketHubCards([
    buildModeCardsFromInstruments(primaryRows, mode.toUpperCase()),
    bridgeCards,
    buildModeCardsFromOpenClawSnapshot(mode, 3),
    buildModeCardsFromHotCache(mode, 3)
  ], 3);
  let proxySectors = await buildProxySectorBoards(mode).catch(() => []);
  if (!proxySectors.length && mode === 'kr') {
    proxySectors = await buildModeProxySectorsFromBridgeQuotes('kr', 8, 2, 15000).catch(() => []);
  }
  const openclawSectors = buildModeSectorsFromOpenClawOverview(mode, mode === 'cn' ? 10 : 8);
  const sectors = mergeSectorBoards(proxySectors, openclawSectors, mode === 'cn' ? 10 : 8);
  let leaders = sectors.flatMap(item => (item.members || []).map(member => ({
    code: member.symbol || member.realtime_symbol || member.label,
    name: member.label,
    price: member.price,
    change_pct: member.change_pct
  }))).filter(item => Number.isFinite(Number(item.change_pct))).sort((a, b) => Number(b.change_pct) - Number(a.change_pct)).slice(0, 8);
  const trends = buildTrendSeriesFromInstruments(primaryRows);
  const cached = getMarketHubModeCache(mode) || store.marketHub?.modes?.[mode] || {};
  const finalCards = cards.length ? cards : (cached?.snapshot?.cards || []);
  const finalSectors = sectors.length ? sectors : (cached?.sectors || []);
  if (!leaders.length) leaders = cached?.snapshot?.leaders || [];
  const finalTrends = trends.length ? trends : (cached?.trends || []);
  return {
    mode,
    label: definition.label,
    snapshot: {
      mode,
      cards: finalCards,
      leaders,
      market_status: formatMarketOpenStatus(mode),
      source: 'yahoo'
    },
    sectors: finalSectors,
    trends: finalTrends
  };
}

async function buildFusionMarketHubOverview() {
  const [cn, hk, jp, kr] = await Promise.all([
    refreshMarketHubOverview('cn', { force: false, source: 'fusion' }),
    refreshMarketHubOverview('hk', { force: false, source: 'fusion' }),
    refreshMarketHubOverview('jp', { force: false, source: 'fusion' }),
    refreshMarketHubOverview('kr', { force: false, source: 'fusion' })
  ]);
  const sectors = [
    ...(cn?.sectors || []).slice(0, 6).map(item => ({ ...item, region: '沪深A' })),
    ...(hk?.sectors || []).slice(0, 5).map(item => ({ ...item, region: '港股' })),
    ...(jp?.sectors || []).slice(0, 4).map(item => ({ ...item, region: '日股' })),
    ...(kr?.sectors || []).slice(0, 4).map(item => ({ ...item, region: '韩股' }))
  ]
    .filter(item => Number.isFinite(Number(item?.change_pct)))
    .sort((a, b) => Number(b.change_pct || 0) - Number(a.change_pct || 0));
  const trends = [
    { name: '沪深A', points: cn?.trends?.[0]?.points || [] },
    { name: '港股', points: hk?.trends?.[0]?.points || [] },
    { name: '日股', points: jp?.trends?.[0]?.points || [] },
    { name: '韩股', points: kr?.trends?.[0]?.points || [] }
  ];
  return {
    mode: 'fusion',
    label: MARKET_HUB_MODE_DEFS.fusion.label,
    snapshot: {
      mode: 'fusion',
      cards: buildFusionBlocks({ cn, hk, jp, kr }).map(item => ({
        id: item.key,
        name: item.title,
        market: 'APAC',
        price: item.reference_price,
        change_pct: item.change_pct,
        change_amount: null,
        top_line: `量化 ${item.quant_score == null ? '-' : `${item.quant_score}/100`} ｜ ${item.top_line}`,
        stance: item.stance
      })),
      leaders: [
        ...(cn?.snapshot?.leaders || []).slice(0, 3),
        ...(hk?.snapshot?.leaders || []).slice(0, 3)
      ],
      market_status: '联动中',
      source: 'fusion'
    },
    sectors,
    trends
  };
}

async function refreshMarketHubOverview(mode = 'fusion', { force = false, source = 'manual' } = {}) {
  mode = normalizeMarketMode(mode);
  const realtimeWarmup = refreshRealtimeHotCache(mode, { force: false }).catch(() => null);
  const macroTask = getMacroDashboardCached({
    force,
    timeoutMs: 18000,
    allowStale: true
  });
  const capitalFlowTask = getCnCapitalFlowDashboardCached({
    force,
    timeoutMs: 20000,
    allowStale: true
  });
  const cached = getMarketHubModeCache(mode);
  const cachedThin = isMarketHubPayloadThin(cached);
  const ageMs = getIsoAgeMsOrNull(cached?.updatedAt);
  if (!force && cached) {
    if (!cachedThin && ageMs != null && ageMs < modeRefreshWindowMs(mode)) {
      return {
        ...cached,
        realtime: buildRealtimeTelemetry(mode)
      };
    }
    if (!cachedThin) {
      scheduleMarketHubRefresh(mode, `${source}-background`);
      return {
        ...cached,
        realtime: buildRealtimeTelemetry(mode),
        stale: true,
        staleAgeMs: ageMs
      };
    }
    // 缓存内容过薄时继续往下执行实时刷新，避免页面长期停留在“空壳”状态
  }
  await realtimeWarmup;

  const rawHeadlinesPayload = await refreshMarketHubHeadlines({ force });
  let overview;
  if (mode === 'cn') overview = await buildCnMarketHubOverview();
  else if (mode === 'hk') overview = await buildHkMarketHubOverview();
  else if (mode === 'kr') overview = await buildKrMarketHubOverview();
  else if (mode === 'fusion') overview = await buildFusionMarketHubOverview();
  else overview = await buildGenericMarketHubOverview(mode);
  const headlinesPayload = await supplementHeadlinesForMode(mode, overview, rawHeadlinesPayload).catch(() => rawHeadlinesPayload);

  const news = buildModeNewsDigest(mode, headlinesPayload, overview);
  const hasNewsDigest = Array.isArray(news) && news.length > 0;
  const cachedMode = getMarketHubModeCache(mode) || store.marketHub?.modes?.[mode] || {};
  const fallbackNews = Array.isArray(cachedMode?.news) ? cachedMode.news : [];
  const finalNews = hasNewsDigest ? news : (fallbackNews || []);
  const hasFinalNews = Array.isArray(finalNews) && finalNews.length > 0;
  const liveNewsItems = countNewsDigestItems(finalNews) > 0;
  const digestItems = Array.isArray(finalNews)
    ? finalNews.flatMap(group => Array.isArray(group?.items) ? group.items : [])
    : [];
  const inferredNewsSourceMode = digestItems.some(item => /openclaw browser search/i.test(String(item?.source || '')))
    ? 'browser'
    : (headlinesPayload?.source_mode || normalizeOpenClawNewsSourceMode(store.openclaw?.newsSourceMode));
  const inheritedFallbackWarning = String(headlinesPayload?.warning || '').trim() === '主新闻源不可用，已回退到上次新闻快照';
  const normalizedNewsWarning = (!headlinesPayload?.error && liveNewsItems && inheritedFallbackWarning)
    ? null
    : (headlinesPayload?.warning || null);
  const newsMeta = {
    sourceMode: inferredNewsSourceMode,
    count: Math.max(Number(headlinesPayload?.count || 0), countNewsDigestItems(finalNews)),
    warning: normalizedNewsWarning
      || (hasNewsDigest && headlinesPayload?.error ? '主新闻源超时，已补公司/公告新闻' : null)
      || (!hasNewsDigest && hasFinalNews ? '主新闻源不可用，已回退到上次新闻快照' : null),
    error: hasFinalNews ? null : (headlinesPayload?.error || null)
  };
  const quant = buildQuantModule(mode, overview.snapshot, overview.sectors, finalNews);
  const [macro, capitalFlow] = await Promise.all([macroTask, capitalFlowTask]);
  const report = buildMarketHubReport(mode, { ...overview, quant, macro, capitalFlow }, finalNews);
  const workspace = await buildMarketHubWorkspace(mode, { ...overview, quant, report, macro, capitalFlow });
  const payload = {
    ...overview,
    news: finalNews,
    newsMeta,
    macro,
    capitalFlow,
    quant,
    report,
    workspace,
    realtime: buildRealtimeTelemetry(mode),
    updatedAt: new Date().toISOString(),
    source,
    stream_hint_ms: Number(store.marketHub?.stream?.intervalMs || MARKET_HUB_STREAM_INTERVAL_MS)
  };
  upsertMarketHubCache(mode, payload);
  appendModeMarketPulseLog(mode, payload);
  appendHistoricalSnapshot('market-hub', mode, payload, {
    source,
    capturedAt: payload.updatedAt,
    minIntervalMs: force ? 0 : (mode === 'fusion' ? 45 * 1000 : 60 * 1000),
    dedupeKey: `${payload.updatedAt}:${Number(payload?.snapshot?.cards?.length || 0)}:${countNewsDigestItems(payload?.news || [])}`
  });
  if (!store.marketHub.reports) store.marketHub.reports = {};
  store.marketHub.reports[mode] = report;
  saveStore();
  return payload;
}

function attachTrendHeartbeat(points = []) {
  return (Array.isArray(points) ? points : [])
    .filter(item => item?.time && Number.isFinite(Number(item?.value)) && Number(item?.value) > 0)
    .slice(-120)
    .map(item => ({ time: item.time, value: Number(Number(item.value).toFixed(3)) }));
}

function buildMarketHubStreamPayload(mode = 'fusion') {
  const cached = getMarketHubModeCache(mode);
  const payload = cached ? {
    ...cached,
    realtime: buildRealtimeTelemetry(mode),
    trends: (cached.trends || []).map(item => ({
      ...item,
      points: attachTrendHeartbeat(item.points || []).slice(-48)
    })),
    sectors: (cached.sectors || []).map(item => ({
      ...item,
      members: (item.members || []).slice(0, 3)
    }))
  } : null;
  return {
    ok: true,
    now: new Date().toISOString(),
    mode,
    marketHub: {
      activeMode: store.marketHub?.activeMode || mode,
      lastRefreshAt: store.marketHub?.lastRefreshAt || null,
      lastNewsAt: store.marketHub?.lastNewsAt || null,
      stream: store.marketHub?.stream || { lastEventAt: null, subscribers: 0, intervalMs: MARKET_HUB_STREAM_INTERVAL_MS, status: 'idle' },
      report: store.marketHub?.reports?.[`${mode}_daily`] || store.marketHub?.reports?.[mode] || null
    },
    realtime: buildRealtimeTelemetry(mode),
    payload
  };
}

async function runNightlyMarketHubReport(mode = 'fusion', force = false) {
  const { date, hour, minute, weekday } = shanghaiDateParts();
  if (!force) {
    if (weekday === 0 || weekday === 6) return { skipped: true, reason: 'weekend' };
    const afterWindow = hour > 18 || (hour === 18 && minute >= 35);
    const alreadyDone = store.marketHub?.reports?.[`${mode}_daily`]?.date === date;
    if (!afterWindow || alreadyDone) return { skipped: true, reason: alreadyDone ? 'already_done' : 'before_1835' };
  }
  const payload = await refreshMarketHubOverview(mode, { force: true, source: 'nightly-report' });
  const report = {
    ...payload.report,
    date,
    generatedAt: new Date().toISOString()
  };
  store.marketHub.reports[`${mode}_daily`] = report;
  saveStore();
  return report;
}

function runAutoEvolution() {
  const logs = (store.reviewLogs || []).slice(0, 400);
  const done = logs.filter(x => x.tag === '成功' || x.tag === '失败');
  const succ = done.filter(x => x.tag === '成功').length;
  const winRate = done.length ? succ / done.length : 0;

  const byStrategy = {
    observeLong: { done: 0, succ: 0 },
    defensive: { done: 0, succ: 0 }
  };

  for (const x of done) {
    const t = String(x.text || '');
    const key = t.includes('策略=观察做多') ? 'observeLong' : (t.includes('策略=观望防守') ? 'defensive' : null);
    if (!key) continue;
    byStrategy[key].done += 1;
    if (x.tag === '成功') byStrategy[key].succ += 1;
  }

  const obsRate = byStrategy.observeLong.done ? byStrategy.observeLong.succ / byStrategy.observeLong.done : 0;
  const defRate = byStrategy.defensive.done ? byStrategy.defensive.succ / byStrategy.defensive.done : 0;

  const insights = [];
  if (done.length >= 6) {
    if (winRate < 0.45) insights.push('总体胜率偏低：降低仓位，优先等待确认信号。');
    if (obsRate > 0 && obsRate < 0.45) insights.push('“观察做多”近期失效较多：提高放量与回踩确认门槛。');
    if (defRate > 0.6) insights.push('“观望防守”纪律有效：继续严格执行止损。');
    if (done.length > 0 && done.filter(x => String(x.text).includes('止损')).length / done.length < 0.1) {
      insights.push('止损记录偏少：补充止损执行记录，避免幸存者偏差。');
    }
  }

  const now = new Date().toISOString();
  store.evolution.habits = {
    ...(store.evolution.habits || {}),
    lastAutoRunAt: now,
    totalSamples: done.length,
    winRate: Number((winRate * 100).toFixed(1)),
    observeLongWinRate: Number((obsRate * 100).toFixed(1)),
    defensiveWinRate: Number((defRate * 100).toFixed(1))
  };

  if (insights.length) {
    const text = `自动提炼：${insights.join('；')}`;
    store.evolution.learningLogs.unshift({ id: Date.now(), text, time: now, auto: true });
    store.evolution.learningLogs = store.evolution.learningLogs.slice(0, 300);
    store.evolution.autoInsights = insights.slice(0, 10);

    for (const tip of insights) {
      store.evolution.todayImprovements.unshift(tip);
    }
    store.evolution.todayImprovements = Array.from(new Set(store.evolution.todayImprovements)).slice(0, 20);
  }
}

async function getStockData(code) {
  const secid = toSecId(code);
  if (!secid) throw new Error('股票代码格式错误（应为6位数字）');

  const quoteUrl = `https://push2.eastmoney.com/api/qt/stock/get?secid=${secid}&fields=f57,f58,f43,f44,f45,f46,f47,f48,f60,f169,f170,f171,f168,f9,f23,f84,f85,f116,f117,f127`;
  const klineUrl = `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${secid}&klt=101&fqt=1&lmt=120&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56`;

  try {
    // 单股首屏要尽快返回，这里并行拉取主行情、中文名称兜底和 K 线。
    const [d, tQuote, eastKlineData] = await Promise.all([
      fetchJson(quoteUrl, 5200).then(json => json?.data || null).catch(() => null),
      fetchTencentQuote(code, { timeoutMs: 2800, retries: 1 }).catch(() => null),
      fetchJson(klineUrl, 5200).then(json => json?.data || null).catch(() => null)
    ]);

    if (!d && !tQuote) throw new Error('行情源未返回数据');

    let klineData = eastKlineData;
    if (!klineData?.klines?.length) {
      try {
        klineData = await fetchTencentKline(code, { timeoutMs: 3200 });
      } catch {
        klineData = null;
      }
    }

    const quote = d ? {
      code: d.f57 || code,
      name: (tQuote?.name || (!isLikelyMojibakeName(d.f58) ? d.f58 : (d.f58 || ''))),
      price: num(d.f43, 100),
      high: num(d.f44, 100),
      low: num(d.f45, 100),
      open: num(d.f46, 100),
      volume: num(d.f47),
      amount: num(d.f48),
      prevClose: num(d.f60, 100),
      changeAmount: num(d.f169, 100),
      changePct: num(d.f170, 100),
      turnover: num(d.f171, 100),
      amplitude: num(d.f168, 100)
    } : {
      code: tQuote.code || code,
      name: tQuote.name || '',
      price: tQuote.price || null,
      high: tQuote.high || null,
      low: tQuote.low || null,
      open: tQuote.open || null,
      volume: tQuote.volume || null,
      amount: tQuote.amount || null,
      prevClose: tQuote.prevClose || null,
      changeAmount: (tQuote.price && tQuote.prevClose) ? Number((tQuote.price - tQuote.prevClose).toFixed(2)) : null,
      changePct: (tQuote.price && tQuote.prevClose) ? Number((((tQuote.price - tQuote.prevClose) / tQuote.prevClose) * 100).toFixed(2)) : null,
      turnover: null,
      amplitude: (tQuote.high && tQuote.low && tQuote.prevClose) ? Number((((tQuote.high - tQuote.low) / tQuote.prevClose) * 100).toFixed(2)) : null
    };

    const evaluation = buildEvaluation(quote, klineData);
    const fundamentals = d ? {
      totalShares: num(d.f84),
      floatShares: num(d.f85),
      totalMarketCap: num(d.f116),
      floatMarketCap: num(d.f117),
      peTtm: num(d.f9),
      pb: num(d.f23),
      industry: String(d.f127 || '').trim() || null
    } : {
      totalShares: null,
      floatShares: null,
      totalMarketCap: null,
      floatMarketCap: null,
      peTtm: null,
      pb: null,
      industry: null
    };

    const payload = {
      code,
      quote,
      fundamentals,
      kline: klineData,
      evaluation,
      stale: false,
      fetchedAt: new Date().toISOString()
    };
    cache.set(code, payload);
    return payload;
  } catch (e) {
    if (cache.has(code)) {
      const cached = cache.get(code);
      const fetchedAtMs = cached?.fetchedAt ? new Date(cached.fetchedAt).getTime() : 0;
      const cacheAgeMs = fetchedAtMs > 0 ? Date.now() - fetchedAtMs : Number.POSITIVE_INFINITY;
      if (cacheAgeMs <= 90 * 1000) {
        return { ...cached, stale: false, warning: null, cachedFresh: true };
      }
      return { ...cached, stale: true, warning: `实时数据获取失败，已展示缓存：${e.message}` };
    }
    throw e;
  }
}

app.get('/api/stock/:code', async (req, res) => {
  try {
    const requestedCode = String(req.params.code || '').trim();
    const parsedSymbol = parseTongdaxinSymbol(requestedCode, 'cn');
    const normalizedCode = parsedSymbol.accepted && parsedSymbol.market === 'cn'
      ? parsedSymbol.normalized
      : requestedCode;
    const payload = await getStockData(normalizedCode);
    res.json({ ok: true, requestedCode, normalizedCode, ...payload, notes });
  } catch (e) {
    res.status(502).json({ ok: false, error: `数据源暂不可用：${e.message}` });
  }
});

app.get('/api/debug/tencent/:code', async (req, res) => {
  try {
    const q = await fetchTencentQuote(String(req.params.code || '').trim());
    res.json({ ok: true, quote: q });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

// Watchlist
async function buildLegacyWatchlistRows(mode) {
  const resolvedMode = normalizeMarketMode(mode);
  const workspace = getLegacyModeWorkspace(resolvedMode);
  const rowTimeoutMs = resolvedMode === 'cn' ? 9000 : 7500;
  return Promise.all((workspace.watchlist || []).slice(0, 30).map(async (code) => {
    const group = Object.entries(workspace.watchGroups || {}).find(([, arr]) => arr.includes(code))?.[0] || 'observe';
    const quoteMode = inferWorkspaceMode(resolvedMode, code);
    const normalized = normalizeLegacyCode(quoteMode, code) || code;
    const fallbackHot = getHotQuote(quoteMode, normalized, hotQuoteFreshWindowMs(quoteMode) * 48) || ensureHotQuoteMode(quoteMode).symbols[normalized];
    try {
      const quote = await withTaskTimeout(
        () => getLegacyQuoteSnapshot(resolvedMode, code),
        rowTimeoutMs,
        `watchlist_row_${resolvedMode}_${normalized}`
      );
      return {
        code: quote.code || normalized,
        name: quote.name || normalized,
        price: Number(quote.price || 0),
        changePct: Number(quote.changePct || 0),
        trend: quote.trend || describeLegacyTrend(quote.changePct),
        stale: !!quote.stale,
        market: quote.mode || quoteMode,
        group
      };
    } catch {
      if (fallbackHot && Number.isFinite(Number(fallbackHot.price)) && Number.isFinite(Number(fallbackHot.changePct))) {
        return {
          code: normalized,
          name: fallbackHot.name || normalized,
          price: Number(fallbackHot.price),
          changePct: Number(fallbackHot.changePct),
          trend: describeLegacyTrend(fallbackHot.changePct),
          stale: true,
          market: quoteMode,
          group
        };
      }
      return { code: normalized, error: true, market: quoteMode, group };
    }
  }));
}

function resolveCompanyNewsSymbol(mode, code) {
  const resolvedMode = normalizeMarketMode(mode);
  const normalized = normalizeLegacyCode(resolvedMode, code);
  if (!normalized) return '';
  if (resolvedMode === 'cn') return normalized;
  const universe = [
    ...((MARKET_HUB_MODE_DEFS[resolvedMode]?.primaries || [])),
    ...((MARKET_HUB_PROXY_BOARDS[resolvedMode] || []).flatMap(group => group.members || []))
  ];
  const upper = normalized.toUpperCase();
  const matched = universe.find(item => {
    const candidates = [
      item.yahoo,
      normalizeYahooSymbol(item.yahoo || ''),
      item.alltick,
      item.code,
      item.id,
      item.label
    ]
      .filter(Boolean)
      .map(value => String(value).toUpperCase());
    return candidates.includes(upper);
  });
  return normalizeYahooSymbol(matched?.yahoo || normalized);
}

async function buildLegacyWatchNews(mode, limitPerStock = 2) {
  const resolvedMode = normalizeMarketMode(mode);
  const workspace = getLegacyModeWorkspace(resolvedMode);
  const codes = (workspace.watchlist || []).slice(0, 8);
  if (resolvedMode === 'cn') {
    const rows = await mapWithConcurrency(codes, WATCH_NEWS_CONCURRENCY, async (code) => {
      try {
        const items = await withTaskTimeout(
          () => fetchAnnouncements(code, limitPerStock),
          WATCH_NEWS_PER_SYMBOL_TIMEOUT_MS,
          `watch_announcements_${code}`
        );
        return { code, items };
      } catch (e) {
        return { code, items: [], error: String(e?.message || e) };
      }
    });
    return rows;
  }
  const sourceMode = normalizeOpenClawNewsSourceMode(store.openclaw?.newsSourceMode);
  const rows = await mapWithConcurrency(codes, WATCH_NEWS_CONCURRENCY, async (code) => {
    const symbol = resolveCompanyNewsSymbol(resolvedMode, code);
    if (!symbol) return { code, items: [], error: 'symbol unavailable' };
    try {
      const payload = await withTaskTimeout(
        () => runOpenClawBridge('company_news', {
          symbol,
          limit: Math.max(limitPerStock, 2),
          source_mode: sourceMode
        }),
        WATCH_NEWS_PER_SYMBOL_TIMEOUT_MS,
        `company_news_${symbol}`
      );
      const headlines = Array.isArray(payload?.headlines) ? payload.headlines : [];
      const items = headlines.slice(0, limitPerStock).map(item => ({
        title: item.headline || item.title || `${symbol} 新闻`,
        noticeDate: String(item.published_at || item.time || new Date().toISOString()).slice(0, 10),
        displayTime: item.source || item.exchange || '',
        shortName: code,
        url: item.url || ''
      }));
      return {
        code,
        symbol,
        items,
        warning: items.length ? null : (payload?.warning || null)
      };
    } catch (e) {
      return { code, symbol, items: [], error: String(e?.message || e) };
    }
  });
  return rows;
}

app.get('/api/watchlist', async (req, res) => {
  const mode = normalizeMarketMode(req.query?.mode || store.marketHub?.activeMode || 'cn');
  const meta = buildLegacyModeMeta(mode);
  const workspace = getLegacyModeWorkspace(mode);
  const rows = await buildLegacyWatchlistRows(mode);
  res.json({ ok: true, ...meta, watchlist: workspace.watchlist, watchGroups: workspace.watchGroups, rows });
});

app.post('/api/watchlist', (req, res) => {
  const mode = normalizeMarketMode(req.body?.mode || store.marketHub?.activeMode || 'cn');
  const meta = buildLegacyModeMeta(mode);
  const workspace = getLegacyModeWorkspace(mode);
  const code = normalizeLegacyCode(mode, req.body?.code || '');
  const group = ['core', 'observe', 'scalp'].includes(String(req.body?.group || 'observe')) ? String(req.body?.group || 'observe') : 'observe';
  if (!isValidLegacyCode(mode, code)) return res.status(400).json({ ok: false, error: '代码/符号格式错误', ...meta });
  workspace.watchlist = [code, ...(workspace.watchlist || []).filter(item => item !== code)].slice(0, 30);
  for (const g of ['core', 'observe', 'scalp']) workspace.watchGroups[g] = (workspace.watchGroups[g] || []).filter(item => item !== code);
  workspace.watchGroups[group] = [code, ...(workspace.watchGroups[group] || [])];
  workspace.updatedAt = new Date().toISOString();
  if (mode === 'cn') syncLegacyRootWorkspace('cn');
  saveStore();
  res.json({ ok: true, ...meta, watchlist: workspace.watchlist, watchGroups: workspace.watchGroups });
});

app.get('/api/news/watchlist', async (req, res) => {
  const mode = normalizeMarketMode(req.query?.mode || store.marketHub?.activeMode || 'cn');
  const meta = buildLegacyModeMeta(mode);
  const limitPerStock = Math.max(1, Math.min(5, Number(req.query?.limitPerStock || 2)));
  const cached = getLegacyWatchNewsCache(mode);
  try {
    const rows = await withTaskTimeout(
      () => buildLegacyWatchNews(mode, limitPerStock),
      WATCH_NEWS_TOTAL_TIMEOUT_MS,
      `watch_news_${mode}`
    );
    const persisted = writeLegacyWatchNewsCache(mode, rows, {
      sourceMode: mode === 'cn' ? 'announcements' : normalizeOpenClawNewsSourceMode(store.openclaw?.newsSourceMode)
    });
    const hasErrors = rows.some(row => row?.error);
    const hasItems = rows.some(row => Array.isArray(row?.items) && row.items.length);
    const warning = hasItems && hasErrors ? '部分新闻源较慢，已先返回成功结果。' : null;
    res.json({
      ok: true,
      ...meta,
      updatedAt: persisted.updatedAt,
      stale: false,
      warning,
      rows: sliceWatchNewsRows(rows, limitPerStock)
    });
  } catch (e) {
    if (cached) {
      return res.json({
        ok: true,
        ...meta,
        updatedAt: cached.updatedAt,
        stale: true,
        warning: '新闻源响应偏慢，已回退到最近一次成功快照。',
        rows: sliceWatchNewsRows(cached.rows, limitPerStock)
      });
    }
    res.status(504).json({
      ok: false,
      ...meta,
      error: `新闻源超时：${String(e?.message || e)}`
    });
  }
});

app.delete('/api/watchlist/:code', (req, res) => {
  const mode = normalizeMarketMode(req.query?.mode || req.body?.mode || store.marketHub?.activeMode || 'cn');
  const meta = buildLegacyModeMeta(mode);
  const workspace = getLegacyModeWorkspace(mode);
  const code = normalizeLegacyCode(mode, req.params.code || '');
  workspace.watchlist = (workspace.watchlist || []).filter(item => item !== code);
  for (const g of ['core', 'observe', 'scalp']) workspace.watchGroups[g] = (workspace.watchGroups[g] || []).filter(item => item !== code);
  workspace.updatedAt = new Date().toISOString();
  if (mode === 'cn') syncLegacyRootWorkspace('cn');
  saveStore();
  res.json({ ok: true, ...meta, watchlist: workspace.watchlist });
});

app.post('/api/watchlist/move', (req, res) => {
  const mode = normalizeMarketMode(req.body?.mode || store.marketHub?.activeMode || 'cn');
  const meta = buildLegacyModeMeta(mode);
  const workspace = getLegacyModeWorkspace(mode);
  const code = normalizeLegacyCode(mode, req.body?.code || '');
  const group = ['core', 'observe', 'scalp'].includes(String(req.body?.group || 'observe')) ? String(req.body?.group || 'observe') : 'observe';
  if (!(workspace.watchlist || []).includes(code)) return res.status(404).json({ ok: false, error: 'code not found', ...meta });
  for (const g of ['core', 'observe', 'scalp']) workspace.watchGroups[g] = (workspace.watchGroups[g] || []).filter(item => item !== code);
  workspace.watchGroups[group] = [code, ...(workspace.watchGroups[group] || [])];
  workspace.updatedAt = new Date().toISOString();
  if (mode === 'cn') syncLegacyRootWorkspace('cn');
  saveStore();
  res.json({ ok: true, ...meta, watchGroups: workspace.watchGroups });
});

app.post('/api/watchlist/reorder', (req, res) => {
  const mode = normalizeMarketMode(req.body?.mode || store.marketHub?.activeMode || 'cn');
  const meta = buildLegacyModeMeta(mode);
  const workspace = getLegacyModeWorkspace(mode);
  const code = normalizeLegacyCode(mode, req.body?.code || '');
  const group = ['core', 'observe', 'scalp'].includes(String(req.body?.group || 'observe')) ? String(req.body?.group || 'observe') : 'observe';
  const direction = String(req.body?.direction || 'up');
  const arr = workspace.watchGroups[group] || [];
  const idx = arr.indexOf(code);
  if (idx < 0) return res.status(404).json({ ok: false, error: 'code not in group', ...meta });
  const target = direction === 'down' ? idx + 1 : idx - 1;
  if (target < 0 || target >= arr.length) return res.json({ ok: true, ...meta, watchGroups: workspace.watchGroups });
  [arr[idx], arr[target]] = [arr[target], arr[idx]];
  workspace.watchGroups[group] = arr;
  workspace.updatedAt = new Date().toISOString();
  if (mode === 'cn') syncLegacyRootWorkspace('cn');
  saveStore();
  res.json({ ok: true, ...meta, watchGroups: workspace.watchGroups });
});

app.get('/api/watchlist/export', (req, res) => {
  const mode = normalizeMarketMode(req.query?.mode || store.marketHub?.activeMode || 'cn');
  const meta = buildLegacyModeMeta(mode);
  const workspace = getLegacyModeWorkspace(mode);
  res.json({ ok: true, ...meta, watchlist: workspace.watchlist, watchGroups: workspace.watchGroups });
});

app.post('/api/watchlist/cleanup', (req, res) => {
  const mode = normalizeMarketMode(req.body?.mode || store.marketHub?.activeMode || 'cn');
  const meta = buildLegacyModeMeta(mode);
  const workspace = getLegacyModeWorkspace(mode);
  workspace.watchlist = Array.from(new Set((workspace.watchlist || []).map(code => normalizeLegacyCode(mode, code)).filter(code => isValidLegacyCode(mode, code)))).slice(0, 30);
  const assigned = new Set();
  for (const g of ['core', 'observe', 'scalp']) {
    const arr = Array.isArray(workspace.watchGroups[g]) ? workspace.watchGroups[g] : [];
    const clean = [];
    for (const item of arr) {
      const code = normalizeLegacyCode(mode, item);
      if (!workspace.watchlist.includes(code)) continue;
      if (assigned.has(code)) continue;
      assigned.add(code);
      clean.push(code);
    }
    workspace.watchGroups[g] = clean;
  }
  for (const code of workspace.watchlist) if (!assigned.has(code)) workspace.watchGroups.observe.push(code);
  workspace.updatedAt = new Date().toISOString();
  if (mode === 'cn') syncLegacyRootWorkspace('cn');
  saveStore();
  res.json({ ok: true, ...meta, watchlist: workspace.watchlist, watchGroups: workspace.watchGroups });
});

app.post('/api/watchlist/import', (req, res) => {
  const mode = normalizeMarketMode(req.body?.mode || store.marketHub?.activeMode || 'cn');
  const meta = buildLegacyModeMeta(mode);
  const workspace = getLegacyModeWorkspace(mode);
  const body = req.body || {};
  const watchlist = Array.isArray(body.watchlist)
    ? [...new Set(body.watchlist.map(code => normalizeLegacyCode(mode, code)).filter(code => isValidLegacyCode(mode, code)))].slice(0, 30)
    : [];
  if (!watchlist.length) return res.status(400).json({ ok: false, error: 'empty watchlist', ...meta });
  workspace.watchlist = watchlist;
  workspace.watchGroups = { core: [], observe: [], scalp: [] };
  const groups = body.watchGroups || {};
  for (const g of ['core', 'observe', 'scalp']) {
    const arr = Array.isArray(groups[g]) ? groups[g].map(code => normalizeLegacyCode(mode, code)).filter(code => workspace.watchlist.includes(code)) : [];
    workspace.watchGroups[g] = Array.from(new Set(arr));
  }
  const assigned = new Set([...workspace.watchGroups.core, ...workspace.watchGroups.observe, ...workspace.watchGroups.scalp]);
  for (const code of workspace.watchlist) if (!assigned.has(code)) workspace.watchGroups.observe.push(code);
  workspace.updatedAt = new Date().toISOString();
  if (mode === 'cn') syncLegacyRootWorkspace('cn');
  saveStore();
  res.json({ ok: true, ...meta, watchlist: workspace.watchlist, watchGroups: workspace.watchGroups });
});

async function buildNowPicks(mode = 'cn', marketContext = null) {
  const resolvedMode = normalizeMarketMode(mode);
  const workspace = getLegacyModeWorkspace(resolvedMode);
  const picks = [];
  for (const code of (workspace.watchlist || []).slice(0, 12)) {
    try {
      const quote = await getLegacyQuoteSnapshot(resolvedMode, code);
      const p = Number(quote.price || 0);
      const amplitude = Number(quote.amplitude || 0);
      const baseScore = quote.trend.includes('偏强') ? 66 : (quote.trend.includes('中性') ? 52 : 38);
      const sourceBoost = String(quote.source || '').includes('alltick') ? 4 : 0;
      const score = clamp(Math.round(baseScore + Number(quote.changePct || 0) * 4 - amplitude * 0.4 - (quote.stale ? 6 : 0) + sourceBoost), 1, 99);
      const confidence = score >= 75 ? '高' : (score >= 60 ? '中' : '低');
      const posPct = score >= 80 ? (resolvedMode === 'fusion' ? 18 : 25) : (score >= 68 ? (resolvedMode === 'fusion' ? 12 : 15) : (score >= 55 ? 8 : 0));
      const signal = score >= 68 ? '观察做多' : (score >= 48 ? '区间观察' : '观望防守');
      const stopLoss = Number((Math.max(0.01, p * (resolvedMode === 'hk' ? 0.97 : 0.975))).toFixed(2));
      const target1Num = Number((p * 1.03).toFixed(2));
      const target2Num = Number((p * 1.06).toFixed(2));
      const rr1 = p > stopLoss ? (((target1Num - p) / Math.max(0.01, (p - stopLoss))).toFixed(2)) : '0.00';
      const rr2 = p > stopLoss ? (((target2Num - p) / Math.max(0.01, (p - stopLoss))).toFixed(2)) : '0.00';
      picks.push({
        code: quote.code,
        name: quote.name,
        market: quote.mode,
        changePct: quote.changePct,
        trend: quote.trend,
        signal,
        score,
        confidence,
        posPct,
        entryCond: signal === '观察做多' ? `${MARKET_HUB_MODE_DEFS[quote.mode]?.label || quote.mode} 主线延续时回踩确认再进。` : '等结构确认，不抢第一根脉冲。',
        stopLossRef: `${stopLoss.toFixed(2)} 附近`,
        invalidCond: signal === '观望防守' ? '趋势继续走弱或量能无法修复。' : '跌破防守价或出现明显背离。',
        target1: `${target1Num.toFixed(2)}`,
        target2: `${target2Num.toFixed(2)}`,
        rr1,
        rr2,
        execStatus: workspace.executionMap?.[quote.code]?.status || '未标记',
        action: signal === '观察做多'
          ? '优先做主线回踩确认，强行追脉冲不划算。'
          : signal === '区间观察'
            ? '保持样本跟踪，等价量关系确认后再提高仓位。'
            : '先防守，避免在弱势结构里硬做。'
      });
    } catch {}
  }
  const context = marketContext || buildStrategyLabMarketContext(await resolveMarketEnvironmentPayload(resolvedMode).catch(() => null), resolvedMode);
  return applyEnvironmentToNowPicks(
    resolvedMode,
    picks.sort((a, b) => Number(b.score || 0) - Number(a.score || 0)),
    context
  );
}

app.get('/api/recommendations/now', async (req, res) => {
  const mode = normalizeMarketMode(req.query?.mode || store.marketHub?.activeMode || 'cn');
  const asOfDate = normalizeReplayAsOfDate(req.query?.asOf || req.query?.date || '');
  const meta = buildLegacyModeMeta(mode);
  const marketContext = asOfDate
    ? buildStrategyLabMarketContext(buildHistoricalReplayContext(mode, asOfDate)?.marketHub?.payload || null, mode)
    : buildStrategyLabMarketContext(await resolveMarketEnvironmentPayload(mode).catch(() => null), mode);
  if (asOfDate) {
    const replay = buildHistoricalNowPicks(mode, asOfDate);
    if (!replay) {
      return res.status(404).json({ ok: false, error: `未找到 ${meta.label} 在 ${asOfDate} 的当下推荐快照` });
    }
    return res.json({
      ...meta,
      ...replay,
      marketContext,
      picks: applyEnvironmentToNowPicks(mode, replay.picks || [], marketContext)
    });
  }
  const picks = await buildNowPicks(mode, marketContext);
  const updatedAt = new Date().toISOString();
  appendHistoricalSnapshot('now-picks', mode, {
    mode,
    label: meta.label,
    updatedAt,
    marketContext,
    picks
  }, {
    source: 'now-picks-endpoint',
    capturedAt: updatedAt,
    minIntervalMs: 60 * 1000,
    dedupeKey: `${updatedAt.slice(0, 16)}:${Number(picks.length || 0)}:${picks[0]?.code || 'none'}:${Number(picks[0]?.score || 0)}`
  });
  res.json({ ok: true, ...meta, updatedAt, marketContext, picks });
});

async function buildDailyPicks(mode = 'cn') {
  const meta = buildLegacyModeMeta(mode);
  const marketContext = buildStrategyLabMarketContext(await resolveMarketEnvironmentPayload(mode).catch(() => null), mode);
  const rows = await buildLegacyModeCandidates(mode, mode === 'cn' ? 120 : 28);
  const byCode = new Map(rows.map(item => [item.code, item]));
  const sorted = rows.slice().sort((a, b) => Number(b.chgPct || -999) - Number(a.chgPct || -999));
  const strongPool = sorted.filter(item => Number(item.chgPct ?? -999) > 0 && item.tag !== '回避');
  const weakPool = sorted.filter(item => Number(item.chgPct ?? 999) < 0).sort((a, b) => Number(a.chgPct || 999) - Number(b.chgPct || 999));
  const neutralCount = Math.max(0, rows.length - strongPool.length - weakPool.length);

  let topStrong = strongPool.slice(0, 8).map(item => ({ code: item.code, name: item.name, changePct: item.chgPct, trend: item.tag, market: item.market }));
  let topWeak = weakPool.slice(0, 8).map(item => ({ code: item.code, name: item.name, changePct: item.chgPct, trend: item.tag, market: item.market }));
  if (!topStrong.length) topStrong = sorted.slice(0, 5).map(item => ({ code: item.code, name: item.name, changePct: item.chgPct, trend: item.tag, market: item.market }));
  if (!topWeak.length) topWeak = sorted.slice(-5).reverse().map(item => ({ code: item.code, name: item.name, changePct: item.chgPct, trend: item.tag, market: item.market }));
  const strongCodes = new Set(topStrong.map(item => item.code));
  topWeak = topWeak.filter(item => !strongCodes.has(item.code));
  const focusMarkets = buildDailyMarketFocus(topStrong);
  const marketBreadth = {
    sampleCount: rows.length,
    strongCount: strongPool.length,
    weakCount: weakPool.length,
    neutralCount,
    strongPct: rows.length ? Number(((strongPool.length / rows.length) * 100).toFixed(1)) : 0,
    weakPct: rows.length ? Number(((weakPool.length / rows.length) * 100).toFixed(1)) : 0
  };
  const actionItems = topStrong.slice(0, 5).map(item => {
    const ref = byCode.get(item.code) || {};
    const levels = ref.levels || {};
    return {
      code: item.code,
      name: item.name,
      market: item.market,
      marketLabel: getModeDisplayLabel(item.market || mode),
      changePct: item.changePct,
      trend: item.trend,
      score: Number(ref.score || 0),
      attack: Number(levels.attack || 0) || null,
      defend: Number(levels.defend || 0) || null,
      invalid: Number(levels.invalid || 0) || null,
      note: `${item.trend || '观察'} ｜ score ${Number(ref.score || 0)}`
    };
  });
  const riskItems = topWeak.slice(0, 5).map(item => {
    const ref = byCode.get(item.code) || {};
    const levels = ref.levels || {};
    return {
      code: item.code,
      name: item.name,
      market: item.market,
      marketLabel: getModeDisplayLabel(item.market || mode),
      changePct: item.changePct,
      trend: item.trend,
      defend: Number(levels.defend || 0) || null,
      invalid: Number(levels.invalid || 0) || null,
      note: item.trend === '回避' ? '弱势未修复，先不抄底。' : '观察是否继续走弱。'
    };
  });
  const leader = topStrong[0] || null;
  const weakest = topWeak[0] || null;
  const focusSentence = focusMarkets.length
    ? `热度集中在 ${focusMarkets.slice(0, 3).map(item => `${item.label}(${item.count})`).join(' / ')}`
    : '暂未形成明确主战场';
  const outlook = leader
    ? `${focusSentence}，优先盯住 ${leader.code} ${leader.name}${weakest ? `，弱侧回避 ${weakest.code} ${weakest.name}` : ''}。`
    : `${focusSentence}，先用板块宽度和新闻驱动确认下一轮强线。`;
  const briefs = [
    `扫描样本 ${rows.length} 只，强势 ${strongPool.length} / 弱势 ${weakPool.length} / 中性 ${neutralCount}。`,
    leader ? `当前龙头 ${leader.code} ${leader.name} ${Number(leader.changePct || 0).toFixed(2)}%。` : '当前没有显著龙头。',
    weakest ? `风险侧 ${weakest.code} ${weakest.name} ${Number(weakest.changePct || 0).toFixed(2)}%，弱势线先回避。` : '当前弱势侧不明显。'
  ];
  return {
    ...meta,
    date: new Date().toISOString().slice(0, 10),
    marketContext,
    marketBreadth,
    focusMarkets,
    topStrong,
    topWeak,
    actionItems,
    riskItems,
    leader,
    weakest,
    briefs,
    outlook,
    summary: `${meta.label} 扫描样本 ${rows.length} 只，强势 ${strongPool.length} / 弱势 ${weakPool.length}。${focusSentence}。重点看 ${meta.profile.quant.slice(0, 2).join(' / ')}，强势做延续，弱势先回避。${marketContext?.summary ? ` ｜ 环境：${marketContext.regime}` : ''}`
  };
}

function getStoredDailyPicks(mode = 'cn') {
  const resolvedMode = normalizeMarketMode(mode);
  const payload = store.marketHub?.dailyPicks?.[resolvedMode];
  if (!payload || typeof payload !== 'object') return null;
  return payload;
}

async function generateDailyPicks(mode = 'cn') {
  const resolvedMode = normalizeMarketMode(mode);
  const data = await buildDailyPicks(resolvedMode);
  const payload = {
    ...data,
    generatedAt: new Date().toISOString()
  };
  store.marketHub.dailyPicks[resolvedMode] = payload;
  saveStore();
  return payload;
}

app.get('/api/recommendations/daily', async (req, res) => {
  const mode = normalizeMarketMode(req.query?.mode || store.marketHub?.activeMode || 'cn');
  const force = String(req.query?.force || '').trim() === '1';
  const data = !force && getStoredDailyPicks(mode)
    ? getStoredDailyPicks(mode)
    : await generateDailyPicks(mode);
  res.json({ ok: true, ...data });
});

app.post('/api/recommendations/daily/run', async (req, res) => {
  const mode = normalizeMarketMode(req.body?.mode || store.marketHub?.activeMode || 'cn');
  const data = await generateDailyPicks(mode);
  res.json({ ok: true, ...data });
});

app.get('/api/market/candidates', async (req, res) => {
  try {
    const mode = normalizeMarketMode(req.query?.mode || store.marketHub?.activeMode || 'cn');
    const meta = buildLegacyModeMeta(mode);
    const limit = Math.max(3, Math.min(30, Number(req.query?.limit || 12) || 12));
    const filter = String(req.query?.filter || 'all').trim() || 'all';
    const asOfDate = normalizeReplayAsOfDate(req.query?.asOf || req.query?.date || '');
    const marketContext = asOfDate
      ? buildStrategyLabMarketContext(buildHistoricalReplayContext(mode, asOfDate)?.marketHub?.payload || null, mode)
      : buildStrategyLabMarketContext(await resolveMarketEnvironmentPayload(mode).catch(() => null), mode);
    if (asOfDate) {
      const replay = buildHistoricalCandidateScan(mode, asOfDate, filter);
      if (!replay) {
        return res.status(404).json({ ok: false, error: `未找到 ${meta.label} 在 ${asOfDate} 的候选快照` });
      }
      const replayList = applyEnvironmentToCandidateRows(mode, replay.list || [], marketContext);
      return res.json({
        ...meta,
        ...replay,
        marketContext,
        list: replayList.slice(0, limit)
      });
    }
    const scanLimit = Math.max(12, limit);
    const snapshotList = await buildLegacyModeCandidates(mode, scanLimit);
    const list = filterLegacyCandidateList(snapshotList, filter).slice(0, limit);
    const updatedAt = new Date().toISOString();
    appendHistoricalSnapshot('candidate-scan', mode, {
      mode,
      label: meta.label,
      updatedAt,
      marketContext,
      list: snapshotList
    }, {
      source: 'candidate-scan-endpoint',
      capturedAt: updatedAt,
      minIntervalMs: 60 * 1000,
      dedupeKey: `${updatedAt.slice(0, 16)}:${mode}:${snapshotList.length}:${snapshotList[0]?.code || 'none'}:${snapshotList[0]?.tag || 'na'}`
    });
    res.json({ ok: true, ...meta, updatedAt, filter, marketContext, list });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

async function executeStrategyBridgeAction(mode, { pushPlan = true, paperBudget = 0, syncTdx = false } = {}) {
  const resolvedMode = normalizeMarketMode(mode);
  const meta = buildLegacyModeMeta(resolvedMode);
  const strategyLab = await buildStrategyLab(resolvedMode, { force: false });
  const bridge = strategyLab?.executionBridge || {};
  const target = bridge.target || null;
  if (!target?.code) throw new Error('暂无可桥接的策略标的');

  const now = new Date().toISOString();
  const workspace = getLegacyModeWorkspace(resolvedMode);
  const levels = bridge.levels || {};
  let planItem = null;
  if (pushPlan) {
    workspace.simulator.planPool = (workspace.simulator.planPool || []).filter(item => item.code !== target.code);
    planItem = {
      id: Date.now(),
      code: target.code,
      name: target.name,
      tag: target.signal === '观察做多' ? '可买' : '观察',
      attack: Number(levels.attack || 0),
      defend: Number(levels.defend || 0),
      invalid: Number(levels.invalid || 0),
      market: target.market || inferWorkspaceMode(resolvedMode, target.code),
      source: 'strategy-lab',
      strategyName: bridge.strategy?.name || null,
      confidence: target.confidence || null,
      time: now
    };
    workspace.simulator.planPool.unshift(planItem);
    workspace.simulator.planPool = workspace.simulator.planPool.slice(0, 50);
    workspace.executionMap[target.code] = {
      status: '策略推送',
      updatedAt: now,
      strategyName: bridge.strategy?.name || null,
      note: `${target.signal} ｜ score ${target.score}`
    };
  }

  let paper = null;
  const budget = Number(paperBudget || 0);
  if (budget > 0) {
    if (!bridge.paperReady) throw new Error('当前桥接条件不满足纸面跟单');
    paper = await runMarketHubPaperOrder({
      mode: resolvedMode,
      side: 'BUY',
      symbol: target.code,
      budget,
      note: `${bridge.strategy?.name || '策略桥接'} ｜ ${target.signal}`,
      source: 'strategy-bridge'
    });
  }

  let tdxResult = null;
  if (syncTdx) {
    if ((strategyLab?.tdxUniverseScan?.activeSignals || []).length || strategyLab?.tdxFormulaConfig?.symbol) {
      tdxResult = await syncStrategyTdxSignals(resolvedMode, strategyLab);
    } else {
      const payload = await refreshMarketHubOverview(resolvedMode, { force: false, source: 'strategy-bridge' });
      tdxResult = await syncWorkspaceToTdx(resolvedMode, payload);
    }
  }

  const summary = `[${meta.label}] 策略桥接：${bridge.strategy?.name || '策略'} -> ${target.code} ${target.name} ｜ ${target.signal} ｜ ${pushPlan ? '已推计划池' : '未推计划池'}${budget > 0 ? ` ｜ 纸面预算 ${budget}` : ''}${syncTdx ? ' ｜ 已同步通达信' : ''}`;
  pushReviewLog({ text: summary, tag: '待观察', mode: resolvedMode });
  recordMarketHubExecution(resolvedMode, {
    stage: 'strategy',
    type: 'strategy-bridge',
    action: budget > 0 ? 'plan+paper' : 'plan',
    status: bridge.paperReady ? 'ready' : 'watch',
    code: target.code,
    name: target.name,
    strategyName: bridge.strategy?.name || null,
    budget: budget > 0 ? budget : (bridge.recommendedBudget || null),
    source: 'strategy-execute',
    note: summary,
    planAdded: !!planItem,
    paperExecuted: !!paper,
    tdxSynced: !!tdxResult
  });
  registerStrategyOp(resolvedMode, {
    time: now,
    action: budget > 0 ? (syncTdx ? 'plan+paper+tdx' : 'plan+paper') : (syncTdx ? 'plan+tdx' : 'plan'),
    code: target.code,
    name: target.name,
    strategyName: bridge.strategy?.name || null,
    summary,
    budget,
    planAdded: !!planItem,
    paperExecuted: !!paper,
    tdxSynced: !!tdxResult
  });
  workspace.updatedAt = now;
  if (resolvedMode === 'cn') syncLegacyRootWorkspace('cn');
  saveStore();
  return {
    ok: true,
    ...meta,
    bridge,
    planItem,
    paper,
    tdxResult,
    summary
  };
}

app.get('/api/market-hub/overview', async (req, res) => {
  const mode = String(req.query?.mode || store.marketHub?.activeMode || 'fusion').trim().toLowerCase();
  if (!MARKET_HUB_MODE_DEFS[mode]) {
    return res.status(400).json({ ok: false, error: 'unsupported mode' });
  }
  const asOfDate = normalizeReplayAsOfDate(req.query?.asOf || req.query?.date || '');
  if (asOfDate) {
    try {
      const payload = await buildHistoricalMarketHubOverview(mode, asOfDate);
      return res.json({
        ok: true,
        mode,
        replay: true,
        payload,
        realtime: payload.realtime || buildRealtimeTelemetry(mode),
        marketHub: {
          ...store.marketHub,
          replayContext: payload.replayContext || null
        },
        alltick: {
          connected: allTickHub.connected,
          lastMessageAt: allTickHub.lastMessageAt,
          lastError: allTickHub.lastError
        }
      });
    } catch (e) {
      return res.status(404).json({ ok: false, mode, error: e.message });
    }
  }
  const force = String(req.query?.force || '') === '1';
  const full = String(req.query?.full || '') === '1';
  const cached = getMarketHubModeCache(mode);
  if (!full && force && cached && !isMarketHubPayloadThin(cached)) {
    scheduleMarketHubRefresh(mode, 'http-overview-force');
    return res.json({
      ok: true,
      mode,
      degraded: true,
      queuedRefresh: true,
      payload: {
        ...cached,
        realtime: buildRealtimeTelemetry(mode),
        stale: true,
        staleReason: 'force refresh queued in background'
      },
      realtime: buildRealtimeTelemetry(mode),
      marketHub: store.marketHub,
      alltick: {
        connected: allTickHub.connected,
        lastMessageAt: allTickHub.lastMessageAt,
        lastError: allTickHub.lastError
      }
    });
  }

  if (!full) {
    let quickPayload = cached || null;
    const quickNeedsExtendedModules = !hasMarketHubExtendedModules(quickPayload);
    if (mode === 'kr' && (!quickPayload || isMarketHubPayloadThin(quickPayload) || quickNeedsExtendedModules)) {
      quickPayload = await withTaskTimeout(
        () => refreshMarketHubOverview(mode, {
          force,
          source: 'http-overview-quick-live'
        }),
        28000,
        `market_hub_quick_live_${mode}`
      ).catch(() => quickPayload);
    } else if (!quickPayload || isMarketHubPayloadThin(quickPayload) || quickNeedsExtendedModules) {
      const quickTimeout = mode === 'cn' ? 11000 : (mode === 'kr' ? 26000 : 18000);
      quickPayload = await withTaskTimeout(
        () => enrichMarketHubFallbackPayload(mode, quickPayload),
        quickTimeout,
        `market_hub_quick_${mode}`
      ).catch(() => quickPayload);
    }
    if (quickPayload) {
      persistMarketHubFallbackCache(mode, quickPayload, cached, { source: 'http-overview-quick' });
      scheduleMarketHubRefresh(mode, force ? 'http-overview-force-quick' : 'http-overview-quick');
      const realtime = buildRealtimeTelemetry(mode);
      return res.json({
        ok: true,
        mode,
        queuedRefresh: true,
        payload: {
          ...quickPayload,
          realtime,
          stale: true,
          staleReason: 'quick payload served, full refresh queued',
          quick: true
        },
        realtime,
        marketHub: store.marketHub,
        alltick: {
          connected: allTickHub.connected,
          lastMessageAt: allTickHub.lastMessageAt,
          lastError: allTickHub.lastError
        }
      });
    }
  }

  try {
    const payload = await withTaskTimeout(
      () => refreshMarketHubOverview(mode, {
        force,
        source: 'http-overview'
      }),
      force ? 18000 : 12000,
      `market_hub_overview_${mode}`
    );
    res.json({
      ok: true,
      mode,
      payload,
      realtime: payload.realtime || buildRealtimeTelemetry(mode),
      marketHub: store.marketHub,
      alltick: {
        connected: allTickHub.connected,
        lastMessageAt: allTickHub.lastMessageAt,
        lastError: allTickHub.lastError
      }
    });
  } catch (e) {
    let fallback = cached || null;
    if (!fallback || isMarketHubPayloadThin(fallback)) {
      fallback = await enrichMarketHubFallbackPayload(mode, fallback).catch(() => fallback);
    }
    if (fallback) {
      persistMarketHubFallbackCache(mode, fallback, cached, { source: 'http-overview-catch' });
      scheduleMarketHubRefresh(mode, 'http-overview-catch-refresh');
      const realtime = buildRealtimeTelemetry(mode);
      return res.json({
        ok: true,
        mode,
        degraded: true,
        error: e.message,
        payload: {
          ...fallback,
          realtime,
          stale: true,
          staleReason: e.message || 'overview refresh failed, fallback payload served'
        },
        realtime,
        marketHub: store.marketHub,
        alltick: {
          connected: allTickHub.connected,
          lastMessageAt: allTickHub.lastMessageAt,
          lastError: allTickHub.lastError
        }
      });
    }
    res.status(500).json({ ok: false, error: e.message, marketHub: store.marketHub });
  }
});

app.get('/api/market-hub/report/latest', (req, res) => {
  const mode = String(req.query?.mode || store.marketHub?.activeMode || 'fusion').trim().toLowerCase();
  const report = store.marketHub?.reports?.[`${mode}_daily`] || store.marketHub?.reports?.[mode] || null;
  res.json({ ok: true, mode, report, marketHub: store.marketHub });
});

app.get('/api/market-hub/realtime/status', async (req, res) => {
  try {
    const mode = String(req.query?.mode || store.marketHub?.activeMode || 'fusion').trim().toLowerCase();
    if (!MARKET_HUB_MODE_DEFS[mode]) {
      return res.status(400).json({ ok: false, error: 'unsupported mode' });
    }
    await refreshRealtimeHotCache(mode, { force: String(req.query?.force || '').trim() === '1' });
    res.json({
      ok: true,
      mode,
      realtime: buildRealtimeTelemetry(mode),
      marketHub: store.marketHub,
      alltick: {
        connected: allTickHub.connected,
        lastMessageAt: allTickHub.lastMessageAt,
        lastError: allTickHub.lastError
      }
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post('/api/market-hub/report/run', async (req, res) => {
  try {
    const mode = String(req.body?.mode || store.marketHub?.activeMode || 'fusion').trim().toLowerCase();
    if (!MARKET_HUB_MODE_DEFS[mode]) {
      return res.status(400).json({ ok: false, error: 'unsupported mode' });
    }
    const report = await runNightlyMarketHubReport(mode, true);
    let packageArchive = null;
    if (req.body?.archivePackage) {
      const payload = await refreshMarketHubOverview(mode, { force: true, source: 'report-run-archive' });
      packageArchive = await archiveMarketHubNightlyPackage(mode, payload);
    }
    res.json({ ok: true, mode, report, packageArchive, marketHub: store.marketHub });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message, marketHub: store.marketHub });
  }
});

app.get('/api/market-hub/paper/summary', async (req, res) => {
  try {
    const mode = String(req.query?.mode || store.marketHub?.activeMode || 'fusion').trim().toLowerCase();
    const paper = await calcMarketHubPaperSummary(mode);
    res.json({ ok: true, mode, paper, marketHub: store.marketHub });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message, marketHub: store.marketHub });
  }
});

app.post('/api/market-hub/paper/order', async (req, res) => {
  try {
    const mode = String(req.body?.mode || store.marketHub?.activeMode || 'fusion').trim().toLowerCase();
    const side = String(req.body?.side || 'BUY').trim().toUpperCase();
    const summary = await runMarketHubPaperOrder({
      mode,
      side,
      symbol: req.body?.symbol,
      budget: req.body?.budget,
      shares: req.body?.shares,
      note: req.body?.note,
      source: req.body?.source || 'manual'
    });
    res.json({ ok: true, mode, paper: summary, marketHub: store.marketHub });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message, marketHub: store.marketHub });
  }
});

app.post('/api/market-hub/paper/reset', async (req, res) => {
  try {
    const mode = normalizeMarketMode(req.body?.mode || store.marketHub?.activeMode || 'fusion');
    const next = resetMarketHubPaperMode(mode, Number(req.body?.initialCapital || 0));
    const paper = await calcMarketHubPaperSummary(mode);
    res.json({ ok: true, mode, paper, reset: { initialCapital: next.initialCapital, lastResetAt: next.lastResetAt }, marketHub: store.marketHub });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message, marketHub: store.marketHub });
  }
});

app.get('/api/market-hub/alerts', async (req, res) => {
  try {
    const mode = normalizeMarketMode(req.query?.mode || store.marketHub?.activeMode || 'fusion');
    const asOfDate = normalizeReplayAsOfDate(req.query?.asOf || req.query?.date || '');
    if (asOfDate) {
      const replay = buildHistoricalAlertCenter(mode, asOfDate);
      if (!replay) {
        return res.status(404).json({ ok: false, error: `未找到 ${getModeDisplayLabel(mode)} 在 ${asOfDate} 的告警快照`, marketHub: store.marketHub });
      }
      return res.json({ ...replay, marketHub: store.marketHub });
    }
    const payload = await refreshMarketHubOverview(mode, { force: false, source: 'alerts-api' });
    const updatedAt = payload?.updatedAt || new Date().toISOString();
    appendHistoricalSnapshot('alert-center', mode, {
      mode,
      updatedAt,
      alertCenter: payload.workspace?.alertCenter || null
    }, {
      source: 'alert-center-endpoint',
      capturedAt: updatedAt,
      minIntervalMs: 60 * 1000,
      dedupeKey: `${updatedAt.slice(0, 16)}:${Number(payload?.workspace?.alertCenter?.activeCount || 0)}:${Number(payload?.workspace?.alertCenter?.criticalCount || 0)}:${Number(payload?.workspace?.alertCenter?.rules?.length || 0)}`
    });
    res.json({ ok: true, mode, alertCenter: payload.workspace?.alertCenter || null, marketHub: store.marketHub });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message, marketHub: store.marketHub });
  }
});

app.post('/api/market-hub/alerts/rules', async (req, res) => {
  try {
    const mode = normalizeMarketMode(req.body?.mode || store.marketHub?.activeMode || 'fusion');
    const bucket = ensureMarketHubAlertMode(mode);
    const code = normalizeLegacyCode(mode, req.body?.code || '');
    const comparator = String(req.body?.comparator || 'gte').trim().toLowerCase();
    const threshold = Number(req.body?.threshold || 0);
    const severity = String(req.body?.severity || 'watch').trim().toLowerCase();
    if (!isValidLegacyCode(mode, code)) return res.status(400).json({ ok: false, error: 'bad code', marketHub: store.marketHub });
    if (!['gte', 'lte'].includes(comparator)) return res.status(400).json({ ok: false, error: 'bad comparator', marketHub: store.marketHub });
    if (!(threshold > 0)) return res.status(400).json({ ok: false, error: 'bad threshold', marketHub: store.marketHub });
    const id = String(req.body?.id || `${Date.now()}-${Math.floor(Math.random() * 1000)}`);
    const title = String(req.body?.title || `${code} ${comparator === 'lte' ? '跌破' : '突破'} ${threshold}`).trim();
    bucket.customRules = (bucket.customRules || []).filter(item => String(item.id) !== id && String(item.code) !== code);
    bucket.customRules.unshift({
      id,
      code,
      comparator,
      threshold: Number(threshold.toFixed(4)),
      severity: ['critical', 'high', 'watch'].includes(severity) ? severity : 'watch',
      title,
      name: String(req.body?.name || '').trim() || null,
      createdAt: new Date().toISOString()
    });
    bucket.customRules = bucket.customRules.slice(0, 20);
    trackRealtimeSymbol(mode, code, 'custom-alert');
    await refreshRealtimeHotCache(mode, { force: true }).catch(() => null);
    const payload = await refreshMarketHubOverview(mode, { force: true, source: 'alerts-rule-create' });
    res.json({ ok: true, mode, alertCenter: payload.workspace?.alertCenter || null, marketHub: store.marketHub });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message, marketHub: store.marketHub });
  }
});

app.delete('/api/market-hub/alerts/rules/:id', async (req, res) => {
  try {
    const mode = normalizeMarketMode(req.query?.mode || store.marketHub?.activeMode || 'fusion');
    const id = String(req.params.id || '').trim();
    const bucket = ensureMarketHubAlertMode(mode);
    bucket.customRules = (bucket.customRules || []).filter(item => String(item.id) !== id);
    (bucket.events || []).forEach(item => {
      if (String(item.ruleId || '') === `custom:${id}` && item.status !== 'resolved') {
        item.status = 'resolved';
        item.resolvedAt = new Date().toISOString();
      }
    });
    const payload = await refreshMarketHubOverview(mode, { force: true, source: 'alerts-rule-delete' });
    res.json({ ok: true, mode, alertCenter: payload.workspace?.alertCenter || null, marketHub: store.marketHub });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message, marketHub: store.marketHub });
  }
});

app.post('/api/market-hub/alerts/ack', async (req, res) => {
  try {
    const mode = normalizeMarketMode(req.body?.mode || store.marketHub?.activeMode || 'fusion');
    const id = String(req.body?.id || '').trim();
    if (!id) return res.status(400).json({ ok: false, error: 'id required', marketHub: store.marketHub });
    const bucket = ensureMarketHubAlertMode(mode);
    const item = (bucket.events || []).find(event => String(event.id) === id);
    if (!item) return res.status(404).json({ ok: false, error: 'alert not found', marketHub: store.marketHub });
    if (item.status === 'open') {
      item.status = 'acked';
      item.acknowledgedAt = new Date().toISOString();
    }
    const payload = await refreshMarketHubOverview(mode, { force: false, source: 'alerts-ack' });
    res.json({ ok: true, mode, alertCenter: payload.workspace?.alertCenter || null, marketHub: store.marketHub });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message, marketHub: store.marketHub });
  }
});

app.post('/api/market-hub/alerts/action', async (req, res) => {
  try {
    const mode = normalizeMarketMode(req.body?.mode || store.marketHub?.activeMode || 'fusion');
    const id = String(req.body?.id || '').trim();
    const action = String(req.body?.action || '').trim().toLowerCase();
    if (!id || !action) return res.status(400).json({ ok: false, error: 'id and action required', marketHub: store.marketHub });
    const bucket = ensureMarketHubAlertMode(mode);
    const item = (bucket.events || []).find(event => String(event.id) === id);
    if (!item) return res.status(404).json({ ok: false, error: 'alert not found', marketHub: store.marketHub });
    const workspace = getLegacyModeWorkspace(mode);
    let result = null;
    if (action === 'plan') {
      if (!item.code) return res.status(400).json({ ok: false, error: 'alert has no symbol', marketHub: store.marketHub });
      const quote = await getLegacyQuoteSnapshot(mode, item.code);
      const levels = buildLegacyTradeLevels(quote.price, quote.changePct);
      workspace.simulator.planPool = (workspace.simulator.planPool || []).filter(entry => entry.code !== item.code);
      const planItem = {
        id: Date.now(),
        code: item.code,
        name: item.name || quote.name || item.code,
        tag: ['critical', 'high'].includes(item.severity) ? '可买' : '观察',
        attack: Number(item.comparator === 'gte' && item.threshold > 0 ? item.threshold : levels.attack || 0),
        defend: Number(item.comparator === 'lte' && item.threshold > 0 ? item.threshold : levels.defend || 0),
        invalid: Number(levels.invalid || 0),
        market: inferWorkspaceMode(mode, item.code),
        source: 'alert-center',
        strategyName: item.title || null,
        confidence: item.severity || null,
        time: new Date().toISOString()
      };
      workspace.simulator.planPool.unshift(planItem);
      workspace.simulator.planPool = workspace.simulator.planPool.slice(0, 50);
      result = { planItem };
      recordMarketHubExecution(mode, {
        stage: 'alert',
        type: 'alert-action',
        action: 'plan',
        status: 'queued',
        code: item.code,
        name: item.name || null,
        source: 'alert-center',
        note: item.title || null,
        planAdded: true
      });
    } else if (action === 'review') {
      const text = `[${MARKET_HUB_MODE_DEFS[mode]?.label || mode}] 告警复盘：${item.title}${item.code ? ` ｜ ${item.code}` : ''}${item.detail ? ` ｜ ${item.detail}` : ''}`;
      pushReviewLog({ text, tag: '待观察', mode });
      runAutoEvolution();
      result = { reviewText: text };
      recordMarketHubExecution(mode, {
        stage: 'alert',
        type: 'alert-action',
        action: 'review',
        status: 'logged',
        code: item.code || null,
        name: item.name || null,
        source: 'alert-center',
        note: item.title || null
      });
    } else if (action === 'tdx') {
      if (!item.code) return res.status(400).json({ ok: false, error: 'alert has no symbol', marketHub: store.marketHub });
      const dispatch = await syncAlertSymbolToTdx(mode, { code: item.code, name: item.name || '' });
      result = { dispatch };
      recordMarketHubExecution(mode, {
        stage: 'alert',
        type: 'alert-action',
        action: 'tdx',
        status: 'exported',
        code: item.code,
        name: item.name || null,
        source: 'alert-center',
        note: dispatch.filePath || item.title || null
      });
    } else {
      return res.status(400).json({ ok: false, error: 'unsupported action', marketHub: store.marketHub });
    }
    if (item.status === 'open') {
      item.status = 'acked';
      item.acknowledgedAt = new Date().toISOString();
    }
    const payload = await refreshMarketHubOverview(mode, { force: true, source: 'alerts-action' });
    res.json({ ok: true, mode, result, alertCenter: payload.workspace?.alertCenter || null, executionAttribution: payload.workspace?.executionAttribution || null, marketHub: store.marketHub });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message, marketHub: store.marketHub });
  }
});

app.get('/api/market-hub/execution/ledger', async (req, res) => {
  try {
    const mode = normalizeMarketMode(req.query?.mode || store.marketHub?.activeMode || 'fusion');
    const asOfDate = normalizeReplayAsOfDate(req.query?.asOf || req.query?.date || '');
    const payload = asOfDate
      ? await buildHistoricalMarketHubOverview(mode, asOfDate)
      : await refreshMarketHubOverview(mode, { force: false, source: 'execution-ledger' });
    res.json({
      ok: true,
      mode,
      updatedAt: payload?.updatedAt || null,
      executionAttribution: payload.workspace?.executionAttribution || null,
      replayContext: payload?.replayContext || payload?.workspace?.replayContext || null,
      marketHub: store.marketHub
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message, marketHub: store.marketHub });
  }
});

app.get('/api/market-hub/execution/report.txt', async (req, res) => {
  try {
    const mode = normalizeMarketMode(req.query?.mode || store.marketHub?.activeMode || 'fusion');
    const asOfDate = normalizeReplayAsOfDate(req.query?.asOf || req.query?.date || '');
    const payload = asOfDate
      ? await buildHistoricalMarketHubOverview(mode, asOfDate)
      : await refreshMarketHubOverview(mode, { force: false, source: 'execution-report' });
    const fileName = `execution-report-${mode}-${asOfDate || new Date().toISOString().slice(0, 10)}.txt`;
    recordMarketHubDispatch(mode, {
      target: 'download',
      action: 'execution-report-export',
      code: null,
      name: MARKET_HUB_MODE_DEFS[mode]?.label || mode,
      filePath: fileName,
      format: 'txt',
      note: '执行报告已导出'
    });
    saveStore();
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.send(buildMarketHubExecutionReportText(mode, payload));
  } catch (e) {
    res.status(500).send(e.message || 'export failed');
  }
});

app.get('/api/market-hub/client-brief.txt', async (req, res) => {
  try {
    const mode = normalizeMarketMode(req.query?.mode || store.marketHub?.activeMode || 'fusion');
    const asOfDate = normalizeReplayAsOfDate(req.query?.asOf || req.query?.date || '');
    const payload = asOfDate
      ? await buildHistoricalMarketHubOverview(mode, asOfDate)
      : await refreshMarketHubOverview(mode, { force: false, source: 'client-brief' });
    const fileName = `client-brief-${mode}-${asOfDate || new Date().toISOString().slice(0, 10)}.txt`;
    recordMarketHubDispatch(mode, {
      target: 'download',
      action: 'client-brief-export',
      code: null,
      name: MARKET_HUB_MODE_DEFS[mode]?.label || mode,
      filePath: fileName,
      format: 'txt',
      note: '客户简报已导出'
    });
    saveStore();
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.send(buildMarketHubClientBriefText(mode, payload));
  } catch (e) {
    res.status(500).send(e.message || 'export failed');
  }
});

app.post('/api/market-hub/client-brief/archive', async (req, res) => {
  try {
    const mode = normalizeMarketMode(req.body?.mode || store.marketHub?.activeMode || 'fusion');
    const payload = await refreshMarketHubOverview(mode, { force: false, source: 'client-brief-archive' });
    const dir = getMarketHubBriefDir();
    fs.mkdirSync(dir, { recursive: true });
    const fileName = `client-brief-${mode}-${new Date().toISOString().slice(0, 10)}.txt`;
    const filePath = path.join(dir, fileName);
    fs.writeFileSync(filePath, buildMarketHubClientBriefText(mode, payload), 'utf8');
    const dispatch = recordMarketHubDispatch(mode, {
      target: 'archive',
      action: 'client-brief-archive',
      code: null,
      name: MARKET_HUB_MODE_DEFS[mode]?.label || mode,
      filePath,
      format: 'txt',
      note: '客户简报已归档'
    });
    const refreshed = await refreshMarketHubOverview(mode, { force: true, source: 'client-brief-archived' });
    res.json({ ok: true, mode, filePath, dispatch, deliveryCenter: refreshed.workspace?.deliveryCenter || null, marketHub: store.marketHub });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message, marketHub: store.marketHub });
  }
});

app.post('/api/market-hub/nightly-package/archive', async (req, res) => {
  try {
    const mode = normalizeMarketMode(req.body?.mode || store.marketHub?.activeMode || 'fusion');
    const archived = await archiveMarketHubNightlyPackage(mode);
    const refreshed = await refreshMarketHubOverview(mode, { force: true, source: 'nightly-package-archived' });
    res.json({
      ok: true,
      mode,
      packageId: archived.packageId,
      packageDir: archived.packageDir,
      files: archived.files,
      dispatch: archived.dispatch,
      deliveryCenter: refreshed.workspace?.deliveryCenter || null,
      marketHub: store.marketHub
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message, marketHub: store.marketHub });
  }
});

app.get('/api/market-hub/nightly-package/list', (req, res) => {
  try {
    const mode = normalizeMarketMode(req.query?.mode || store.marketHub?.activeMode || 'fusion');
    const limit = Math.max(1, Math.min(20, Number(req.query?.limit || 8)));
    res.json({ ok: true, mode, packages: listMarketHubPackages(mode, limit), marketHub: store.marketHub });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message, marketHub: store.marketHub });
  }
});

app.get('/api/market-hub/nightly-package/file', (req, res) => {
  try {
    const mode = normalizeMarketMode(req.query?.mode || store.marketHub?.activeMode || 'fusion');
    const id = String(req.query?.id || '').trim();
    const name = String(req.query?.name || '').trim();
    if (!id || !name) return res.status(400).send('id and name required');
    if (!/^[a-z0-9-]+$/i.test(id)) return res.status(400).send('bad id');
    if (!/^[a-z0-9._-]+$/i.test(name)) return res.status(400).send('bad file');
    const packageDir = path.join(getMarketHubPackageDir(), id);
    if (!packageDir.startsWith(getMarketHubPackageDir())) return res.status(400).send('bad path');
    if (!id.startsWith(`${mode}-`)) return res.status(404).send('package not found');
    const filePath = path.join(packageDir, name);
    if (!fs.existsSync(filePath)) return res.status(404).send('file not found');
    recordMarketHubDispatch(mode, {
      target: 'download',
      action: 'nightly-package-file-download',
      code: null,
      name: `${id}/${name}`,
      filePath,
      format: 'txt',
      note: 'nightly package 文件已下载'
    });
    saveStore();
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.send(fs.readFileSync(filePath, 'utf8'));
  } catch (e) {
    res.status(500).send(e.message || 'download failed');
  }
});

app.post('/api/market-hub/connector/tdx/sync', async (req, res) => {
  try {
    const mode = String(req.body?.mode || store.marketHub?.activeMode || 'fusion').trim().toLowerCase();
    const payload = await refreshMarketHubOverview(mode, { force: false, source: 'tdx-sync' });
    const result = await syncWorkspaceToTdx(mode, payload);
    res.json({ ok: true, mode, result, marketHub: store.marketHub });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message, marketHub: store.marketHub });
  }
});

app.get('/api/market-hub/connector/tdx/files', (req, res) => {
  try {
    const files = listTdxConnectorFiles();
    res.json({
      ok: true,
      targetDir: getTdxBlockTargetDir(),
      files
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post('/api/market-hub/connector/tdx/import', (req, res) => {
  try {
    const mode = String(req.body?.mode || store.marketHub?.activeMode || 'cn').trim().toLowerCase();
    if (!MARKET_HUB_MODE_DEFS[mode]) {
      return res.status(400).json({ ok: false, error: 'unsupported mode' });
    }
    const result = importWatchlistFromTdx(mode, {
      fileName: req.body?.fileName,
      group: req.body?.group || 'observe',
      replace: !!req.body?.replace
    });
    res.json({ ok: true, mode, result, marketHub: store.marketHub });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message, marketHub: store.marketHub });
  }
});

app.get('/api/market-hub/strategy/summary', async (req, res) => {
  try {
    const mode = String(req.query?.mode || store.marketHub?.activeMode || 'fusion').trim().toLowerCase();
    if (!MARKET_HUB_MODE_DEFS[mode]) {
      return res.status(400).json({ ok: false, error: 'unsupported mode', marketHub: store.marketHub });
    }
    const force = String(req.query?.force || '').trim() === '1';
    const asOfDate = normalizeReplayAsOfDate(req.query?.asOf || req.query?.date || '');
    const strategyLab = await buildStrategyLab(mode, { force, asOfDate });
    res.json({ ok: true, mode, strategyLab, marketHub: store.marketHub });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message, marketHub: store.marketHub });
  }
});

app.get('/api/market-hub/strategy/export.txt', async (req, res) => {
  try {
    const mode = String(req.query?.mode || store.marketHub?.activeMode || 'fusion').trim().toLowerCase();
    if (!MARKET_HUB_MODE_DEFS[mode]) {
      return res.status(400).send('unsupported mode');
    }
    const force = String(req.query?.force || '').trim() === '1';
    const asOfDate = normalizeReplayAsOfDate(req.query?.asOf || req.query?.date || '');
    const strategyLab = await buildStrategyLab(mode, { force, asOfDate });
    const fileName = strategyLab?.exportPack?.fileName || `strategy-lab-${mode}-${new Date().toISOString().slice(0, 10)}.txt`;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.send(buildStrategyLabExportText(strategyLab));
  } catch (e) {
    res.status(500).send(e.message || 'export failed');
  }
});

app.post('/api/market-hub/strategy/execute', async (req, res) => {
  try {
    const mode = String(req.body?.mode || store.marketHub?.activeMode || 'fusion').trim().toLowerCase();
    if (!MARKET_HUB_MODE_DEFS[mode]) {
      return res.status(400).json({ ok: false, error: 'unsupported mode' });
    }
    const result = await executeStrategyBridgeAction(mode, {
      pushPlan: req.body?.pushPlan !== false,
      paperBudget: Number(req.body?.paperBudget || 0),
      syncTdx: !!req.body?.syncTdx
    });
    const strategyLab = await buildStrategyLab(mode, { force: true });
    res.json({ ok: true, mode, execution: result, strategyLab, marketHub: store.marketHub });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message, marketHub: store.marketHub });
  }
});

app.get('/api/market-hub/strategy/tdx', (req, res) => {
  try {
    const mode = String(req.query?.mode || store.marketHub?.activeMode || 'fusion').trim().toLowerCase();
    if (!MARKET_HUB_MODE_DEFS[mode]) {
      return res.status(400).json({ ok: false, error: 'unsupported mode' });
    }
    res.json({ ok: true, mode, config: snapshotTdxStrategyConfig(mode) });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post('/api/market-hub/strategy/tdx', async (req, res) => {
  try {
    const mode = String(req.body?.mode || store.marketHub?.activeMode || 'fusion').trim().toLowerCase();
    if (!MARKET_HUB_MODE_DEFS[mode]) {
      return res.status(400).json({ ok: false, error: 'unsupported mode' });
    }
    const formula = String(req.body?.formula || '').trim();
    const symbol = String(req.body?.symbol || '').trim();
    const asOfDate = normalizeReplayAsOfDate(req.body?.asOf || req.body?.date || '');
    if (!formula) return res.status(400).json({ ok: false, error: 'formula required' });
    if (!symbol) return res.status(400).json({ ok: false, error: 'symbol required' });
    const config = saveTdxStrategyConfig(mode, {
      enabled: req.body?.enabled !== false,
      name: req.body?.name || '',
      symbol,
      symbolInput: symbol,
      formula,
      scanEnabled: req.body?.scanEnabled,
      scanLimit: req.body?.scanLimit,
      scanSource: req.body?.scanSource
    });
    saveStore();
    const strategyLab = await buildStrategyLab(mode, { force: true, asOfDate });
    res.json({ ok: true, mode, config, strategyLab, marketHub: store.marketHub });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message, marketHub: store.marketHub });
  }
});

app.delete('/api/market-hub/strategy/tdx', async (req, res) => {
  try {
    const mode = String(req.query?.mode || req.body?.mode || store.marketHub?.activeMode || 'fusion').trim().toLowerCase();
    const asOfDate = normalizeReplayAsOfDate(req.query?.asOf || req.body?.asOf || req.query?.date || req.body?.date || '');
    if (!MARKET_HUB_MODE_DEFS[mode]) {
      return res.status(400).json({ ok: false, error: 'unsupported mode' });
    }
    const config = clearTdxStrategyConfig(mode);
    saveStore();
    const strategyLab = await buildStrategyLab(mode, { force: true, asOfDate });
    res.json({ ok: true, mode, config, strategyLab, marketHub: store.marketHub });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message, marketHub: store.marketHub });
  }
});

app.post('/api/market-hub/strategy/tdx/sync', async (req, res) => {
  try {
    const mode = String(req.body?.mode || store.marketHub?.activeMode || 'fusion').trim().toLowerCase();
    if (!MARKET_HUB_MODE_DEFS[mode]) {
      return res.status(400).json({ ok: false, error: 'unsupported mode' });
    }
    const strategyLab = await buildStrategyLab(mode, { force: false });
    const result = await syncStrategyTdxSignals(mode, strategyLab);
    saveStore();
    res.json({ ok: true, mode, result, strategyLab, marketHub: store.marketHub });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message, marketHub: store.marketHub });
  }
});

app.get('/api/market-hub/stream', async (req, res) => {
  const mode = String(req.query?.mode || store.marketHub?.activeMode || 'fusion').trim().toLowerCase();
  if (!MARKET_HUB_MODE_DEFS[mode]) {
    return res.status(400).json({ ok: false, error: 'unsupported mode' });
  }
  store.marketHub.activeMode = mode;
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });

  store.marketHub.stream.subscribers = Number(store.marketHub.stream.subscribers || 0) + 1;
  store.marketHub.stream.status = 'connected';
  store.marketHub.stream.intervalMs = Math.max(1200, Number(store.marketHub.stream.intervalMs || MARKET_HUB_STREAM_INTERVAL_MS));
  saveStore();

  const refreshEveryMs = mode === 'fusion' ? 4000 : 5000;
  let lastRefreshAt = 0;
  const send = async () => {
    const now = Date.now();
    if (now - lastRefreshAt >= refreshEveryMs) {
      lastRefreshAt = now;
      try {
        await refreshRealtimeHotCache(mode, { force: false });
      } catch {}
      try {
        await refreshMarketHubOverview(mode, { force: false, source: 'stream' });
      } catch {}
    }
    store.marketHub.stream.lastEventAt = new Date().toISOString();
    const payload = buildMarketHubStreamPayload(mode);
    payload.alltick = {
      connected: allTickHub.connected,
      lastMessageAt: allTickHub.lastMessageAt,
      lastError: allTickHub.lastError
    };
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };

  await send();
  const timer = setInterval(send, Number(store.marketHub.stream.intervalMs || MARKET_HUB_STREAM_INTERVAL_MS));

  req.on('close', () => {
    clearInterval(timer);
    store.marketHub.stream.subscribers = Math.max(0, Number(store.marketHub.stream.subscribers || 1) - 1);
    store.marketHub.stream.status = store.marketHub.stream.subscribers > 0 ? 'connected' : 'idle';
    saveStore();
    res.end();
  });
});

app.get('/api/recommendations/daily.txt', async (req, res) => {
  const mode = normalizeMarketMode(req.query?.mode || store.marketHub?.activeMode || 'cn');
  const d = await buildDailyPicks(mode);
  const strong = d.topStrong.map(x => `- ${x.code} ${x.name} ${x.changePct}% ${x.trend}`).join('\n') || '- 暂无';
  const weak = d.topWeak.map(x => `- ${x.code} ${x.name} ${x.changePct}% ${x.trend}`).join('\n') || '- 暂无';
  const text = `【${d.date} ${d.label} 每日精选】\n\n强势观察\n${strong}\n\n弱势回避\n${weak}\n\n总结\n${d.summary}`;
  res.setHeader('content-type', 'text/plain; charset=utf-8');
  res.send(text);
});

app.post('/api/recommendations/mark', (req, res) => {
  const mode = normalizeMarketMode(req.body?.mode || store.marketHub?.activeMode || 'cn');
  const meta = buildLegacyModeMeta(mode);
  const workspace = getLegacyModeWorkspace(mode);
  const code = normalizeLegacyCode(mode, req.body?.code || '');
  const status = String(req.body?.status || '').trim(); // 已执行 / 放弃
  const strategy = String(req.body?.strategy || '').trim();
  const note = String(req.body?.note || '').trim();
  if (!isValidLegacyCode(mode, code)) return res.status(400).json({ ok:false, error:'bad code', ...meta });
  if (!status) return res.status(400).json({ ok:false, error:'bad status', ...meta });
  workspace.executionMap[code] = { status, strategy, note, time: new Date().toISOString() };
  const tag = status === '已执行' ? '成功' : '失败';
  pushReviewLog({ text: `[${meta.label}] 执行标记：${code} ${status}${strategy ? `｜策略=${strategy}` : ''}${note ? '｜'+note : ''}`, tag, mode });
  recordMarketHubExecution(mode, {
    stage: 'decision',
    type: 'execution-mark',
    action: status,
    status,
    code,
    strategyName: strategy || null,
    source: 'recommendations/mark',
    note: note || null
  });
  runAutoEvolution();
  workspace.updatedAt = new Date().toISOString();
  if (mode === 'cn') syncLegacyRootWorkspace('cn');
  saveStore();
  res.json({ ok:true, ...meta });
});

app.get('/api/tdx/parse', (req, res) => {
  const mode = normalizeMarketMode(req.query?.mode || 'fusion');
  const text = String(req.query?.text || '').trim();
  if (!text) return res.status(400).json({ ok: false, error: 'empty text' });
  const parsed = parseTongdaxinLanguage(text, mode);
  res.json({ ok: true, mode, ...parsed });
});

app.post('/api/tdx/parse', (req, res) => {
  const mode = normalizeMarketMode(req.body?.mode || 'fusion');
  const text = String(req.body?.text || '').trim();
  if (!text) return res.status(400).json({ ok: false, error: 'empty text' });
  const parsed = parseTongdaxinLanguage(text, mode);
  res.json({ ok: true, mode, ...parsed });
});

app.post('/api/tdx/backtest', async (req, res) => {
  try {
    const mode = normalizeMarketMode(req.body?.mode || store.marketHub?.activeMode || 'fusion');
    const formula = String(req.body?.formula || '').trim();
    const symbol = String(req.body?.symbol || '').trim();
    const name = String(req.body?.name || '').trim();
    const asOfDate = normalizeReplayAsOfDate(req.body?.asOf || req.body?.date || '');
    if (!formula) return res.status(400).json({ ok: false, error: 'formula required' });
    if (!symbol) return res.status(400).json({ ok: false, error: 'symbol required' });
    const assetSeries = await fetchHistoricalBarsForSymbol(mode, symbol, { asOfDate });
    const replayContext = asOfDate ? buildHistoricalReplayContext(assetSeries.mode || mode, asOfDate) : null;
    const backtest = enrichBacktestAnalytics(buildTdxFormulaBacktest({
      name: name || '通达信即时回测',
      formula,
      symbol,
      assetMode: assetSeries.mode,
      replayContext
    }, assetSeries), {
      includeRobustness: true,
      includeGridSearch: true,
      context: {
        name: name || '通达信即时回测',
        formula,
        assetSeries,
        replayContext
      }
    });
    res.json({
      ok: true,
      mode,
      asset: {
        mode: assetSeries.mode,
        symbol: assetSeries.symbol,
        label: assetSeries.label,
        coverageDays: assetSeries.points.length,
        asOf: assetSeries.points[assetSeries.points.length - 1]?.date || null
      },
      replayContext,
      backtest
    });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post('/api/tdx/scan', async (req, res) => {
  try {
    const mode = normalizeMarketMode(req.body?.mode || store.marketHub?.activeMode || 'fusion');
    const formula = String(req.body?.formula || '').trim();
    const symbol = String(req.body?.symbol || '').trim();
    const name = String(req.body?.name || '').trim();
    const scanLimit = Math.max(4, Math.min(24, Number(req.body?.scanLimit || 12) || 12));
    const scanSource = ['mode', 'watchlist', 'tdx'].includes(String(req.body?.scanSource || '').trim())
      ? String(req.body?.scanSource || '').trim()
      : 'mode';
    const asOfDate = normalizeReplayAsOfDate(req.body?.asOf || req.body?.date || '');
    if (!formula) return res.status(400).json({ ok: false, error: 'formula required' });
    const scan = await buildTdxUniverseScan(mode, {
      formula,
      symbol,
      name,
      scanLimit,
      scanSource,
      asOfDate,
      replayContext: asOfDate ? buildHistoricalReplayContext(mode, asOfDate) : null
    });
    res.json({ ok: true, mode, scan });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

// ─── Backtest Center API ──────────────────────────────────────────────
app.get('/api/backtest/strategies', (req, res) => {
  const list = Object.entries(BT_STRATEGY_TYPES).map(([key, s]) => ({
    type: key, label: s.label, defaults: s.defaults
  }));
  const sizers = Object.entries(BT_POSITION_SIZERS).map(([key, s]) => ({ type: key, label: s.label }));
  const stops = Object.entries(BT_STOP_RULES).map(([key, s]) => ({ type: key, label: s.label }));
  res.json({ ok: true, strategies: list, positionSizers: sizers, stopRules: stops });
});

app.post('/api/backtest/run', async (req, res) => {
  try {
    const mode = normalizeMarketMode(req.body?.mode || store.marketHub?.activeMode || 'cn');
    const strategyType = String(req.body?.strategy || 'ma_cross').trim();
    const symbol = String(req.body?.symbol || '').trim();
    const params = req.body?.params || {};
    const costOverride = req.body?.cost || null;
    if (!symbol) return res.status(400).json({ ok: false, error: 'symbol required' });
    const strategy = BT_STRATEGY_TYPES[strategyType];
    if (!strategy) return res.status(400).json({ ok: false, error: `未知策略: ${strategyType}` });
    const assetSeries = await fetchHistoricalBarsForSymbol(mode, symbol, {});
    const bars = btNormalizeBars(assetSeries.points || []);
    if (bars.length < 80) return res.status(400).json({ ok: false, error: '历史数据不足80根K线' });
    const mergedParams = { ...strategy.defaults, ...params };
    const signals = strategy.generate(bars, mergedParams);
    const costModel = costOverride || btDefaultCostModel(mode);
    const result = runBacktestEngine(bars, signals, {
      initialCapital: Number(req.body?.initialCapital || 1000000),
      costModel,
      market: mode,
      lotSize: mode === 'cn' ? 100 : 1,
      positionSizer: req.body?.positionSizer || 'full',
      positionSizerParams: req.body?.positionSizerParams || {},
      stopRule: req.body?.stopRule || 'none',
      stopRuleParams: req.body?.stopRuleParams || {}
    });
    // Save to history
    if (!store.backtestHistory) store.backtestHistory = [];
    const record = {
      id: Date.now(),
      time: new Date().toISOString(),
      mode, symbol,
      label: assetSeries.label || symbol,
      strategy: strategyType,
      strategyLabel: strategy.label,
      params: mergedParams,
      source: req.body?.source || 'manual',
      metrics: result.metrics || null,
      summary: result.summary || ''
    };
    store.backtestHistory.unshift(record);
    store.backtestHistory = store.backtestHistory.slice(0, 100);
    saveStore();
    res.json({
      ok: true, mode, symbol,
      label: assetSeries.label || symbol,
      strategy: strategyType,
      strategyLabel: strategy.label,
      params: mergedParams,
      ...result,
      recordId: record.id
    });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post('/api/backtest/compare', async (req, res) => {
  try {
    const mode = normalizeMarketMode(req.body?.mode || store.marketHub?.activeMode || 'cn');
    const symbol = String(req.body?.symbol || '').trim();
    const configs = Array.isArray(req.body?.strategies) ? req.body.strategies : [];
    if (!symbol) return res.status(400).json({ ok: false, error: 'symbol required' });
    if (!configs.length) return res.status(400).json({ ok: false, error: 'strategies required' });
    const assetSeries = await fetchHistoricalBarsForSymbol(mode, symbol, {});
    const bars = btNormalizeBars(assetSeries.points || []);
    if (bars.length < 80) return res.status(400).json({ ok: false, error: '历史数据不足' });
    const costModel = btDefaultCostModel(mode);
    const results = btCompare(bars, configs, {
      initialCapital: Number(req.body?.initialCapital || 1000000),
      costModel, market: mode,
      lotSize: mode === 'cn' ? 100 : 1
    });
    res.json({ ok: true, mode, symbol, label: assetSeries.label || symbol, results });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post('/api/backtest/walk-forward', async (req, res) => {
  try {
    const mode = normalizeMarketMode(req.body?.mode || store.marketHub?.activeMode || 'cn');
    const symbol = String(req.body?.symbol || '').trim();
    const strategyType = String(req.body?.strategy || 'ma_cross').trim();
    const params = req.body?.params || {};
    if (!symbol) return res.status(400).json({ ok: false, error: 'symbol required' });
    const strategy = BT_STRATEGY_TYPES[strategyType];
    if (!strategy) return res.status(400).json({ ok: false, error: `未知策略: ${strategyType}` });
    const assetSeries = await fetchHistoricalBarsForSymbol(mode, symbol, {});
    const bars = btNormalizeBars(assetSeries.points || []);
    const mergedParams = { ...strategy.defaults, ...params };
    const result = btWalkForward(bars, strategyType, mergedParams, {
      market: mode, initialCapital: Number(req.body?.initialCapital || 1000000),
      costModel: btDefaultCostModel(mode)
    });
    res.json({ ok: true, mode, symbol, label: assetSeries.label || symbol, ...result });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.get('/api/backtest/history', (req, res) => {
  const source = String(req.query?.source || '').trim();
  let list = store.backtestHistory || [];
  if (source) list = list.filter(r => r.source === source);
  res.json({ ok: true, history: list.slice(0, 50) });
});

app.post('/api/backtest/ai/evaluate', (req, res) => {
  try {
    const result = evaluateAiPerformance(store);
    res.json({ ok: true, ...result });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post('/api/backtest/ai/learn', (req, res) => {
  try {
    const result = runAiLearning(store);
    res.json({ ok: true, ...result });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get('/api/backtest/ai/learning', (req, res) => {
  try {
    const library = loadLearningLibrary();
    const injection = buildLearningPromptInjection();
    res.json({ ok: true, library, injection });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ─── Portfolio Backtest API ─────────────────────────────────────────
app.post('/api/backtest/portfolio', async (req, res) => {
  try {
    const mode = normalizeMarketMode(req.body?.mode || store.marketHub?.activeMode || 'cn');
    const assetConfigs = Array.isArray(req.body?.assets) ? req.body.assets : [];
    if (!assetConfigs.length) return res.status(400).json({ ok: false, error: '组合为空' });
    // Fetch bars for each asset
    const assets = [];
    for (const cfg of assetConfigs.slice(0, 10)) {
      const symbol = String(cfg.symbol || '').trim();
      if (!symbol) continue;
      try {
        const series = await fetchHistoricalBarsForSymbol(mode, symbol, {});
        assets.push({
          symbol,
          label: series.label || symbol,
          bars: series.points || [],
          strategy: cfg.strategy || 'ma_cross',
          params: cfg.params || {},
          positionSizer: cfg.positionSizer,
          stopRule: cfg.stopRule,
          stopRuleParams: cfg.stopRuleParams
        });
      } catch { assets.push({ symbol, label: symbol, bars: [], strategy: cfg.strategy || 'ma_cross' }); }
    }
    const result = btPortfolio(assets, {
      initialCapital: Number(req.body?.initialCapital || 1000000),
      weights: req.body?.weights || null,
      costModel: btDefaultCostModel(mode),
      market: mode,
      lotSize: mode === 'cn' ? 100 : 1,
      positionSizer: req.body?.positionSizer || 'fixed_fraction',
      positionSizerParams: req.body?.positionSizerParams || { fraction: 0.3 },
      stopRule: req.body?.stopRule || 'none',
      stopRuleParams: req.body?.stopRuleParams || {}
    });
    res.json({ ok: true, mode, ...result });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

// ─── AI Chat API (Enhanced) ────────────────────────────────────────

// Detect intent and auto-inject relevant data
function buildAiChatContext(mode, userMessage) {
  const ctx = { injectedData: [], actions: [] };
  const msg = userMessage.toLowerCase();

  // Detect stock codes in message
  const stockCodeMatch = userMessage.match(/(\d{6}|\d{5}\.HK|\d{4}\.T)/gi);
  if (stockCodeMatch) ctx.detectedCodes = stockCodeMatch.slice(0, 3);

  // Detect intent keywords
  if (msg.includes('持仓') || msg.includes('仓位') || msg.includes('持股')) ctx.wantPositions = true;
  if (msg.includes('宏观') || msg.includes('环境') || msg.includes('大盘') || msg.includes('资金流')) ctx.wantMacro = true;
  if (msg.includes('回测') || msg.includes('backtest')) ctx.wantBacktest = true;
  if (msg.includes('告警') || msg.includes('预警') || msg.includes('alert')) ctx.wantAlerts = true;

  // Build context lines
  const workspace = getLegacyModeWorkspace(mode);

  // Always inject: brief market status
  const overview = store.marketHub?.modeWorkspaces?.[mode];
  if (overview?.snapshot?.summary) {
    ctx.injectedData.push(`市场概况：${overview.snapshot.summary}`);
  }

  // Positions
  if (ctx.wantPositions || ctx.detectedCodes) {
    const positions = workspace?.simulator?.positions || [];
    if (positions.length) {
      const posLines = positions.slice(0, 10).map(p => {
        const pnlPct = p.cost > 0 ? (((p.price || p.cost) - p.cost) / p.cost * 100).toFixed(2) : 0;
        return `${p.symbol} ${p.name || ''}: 成本${p.cost} 现价${p.price || '-'} 浮盈亏${pnlPct}% ${p.shares}股`;
      });
      ctx.injectedData.push(`当前持仓(${positions.length}只):\n${posLines.join('\n')}`);
    } else {
      ctx.injectedData.push('当前无持仓。');
    }
  }

  // Macro environment
  if (ctx.wantMacro) {
    const macro = store.marketHub?.modeWorkspaces?.[mode]?.macro;
    if (macro?.assets?.length) {
      const macroLines = macro.assets.slice(0, 8).map(a => `${a.label}: ${a.price} (${a.changePct > 0 ? '+' : ''}${a.changePct}%)`);
      ctx.injectedData.push(`宏观资产:\n${macroLines.join('\n')}`);
    }
    const capitalFlow = store.marketHub?.modeWorkspaces?.[mode]?.capitalFlow;
    if (capitalFlow?.summary) {
      ctx.injectedData.push(`资金流：${capitalFlow.summary}`);
    }
  }

  // Alerts
  if (ctx.wantAlerts) {
    const alerts = store.marketHub?.modeWorkspaces?.[mode]?.alerts?.active || [];
    if (alerts.length) {
      ctx.injectedData.push(`活跃告警(${alerts.length}):\n${alerts.slice(0, 5).map(a => `${a.severity}: ${a.title}`).join('\n')}`);
    }
  }

  // Learning insights
  const learningContext = buildLearningPromptInjection();
  if (learningContext) ctx.injectedData.push(learningContext);

  return ctx;
}

async function executeAiChatAction(actionType, params, mode) {
  try {
    if (actionType === 'quote') {
      const symbol = String(params.symbol || '').trim();
      if (!symbol) return null;
      const series = await fetchHistoricalBarsForSymbol(mode, symbol, {});
      const points = series.points || [];
      if (!points.length) return { type: 'quote', symbol, error: '未取到数据' };
      const last = points[points.length - 1];
      const prev = points.length > 1 ? points[points.length - 2] : last;
      const changePct = prev.close > 0 ? (((last.close - prev.close) / prev.close) * 100).toFixed(2) : 0;
      return {
        type: 'quote', symbol, label: series.label || symbol,
        price: last.close, change: changePct + '%',
        high: last.high, low: last.low, volume: last.volume,
        date: last.date, dataPoints: points.length
      };
    }
    if (actionType === 'backtest') {
      const symbol = String(params.symbol || '').trim();
      const strategy = String(params.strategy || 'ma_cross').trim();
      if (!symbol) return null;
      const strat = BT_STRATEGY_TYPES[strategy];
      if (!strat) return { type: 'backtest', error: `未知策略: ${strategy}` };
      const series = await fetchHistoricalBarsForSymbol(mode, symbol, {});
      const bars = btNormalizeBars(series.points || []);
      if (bars.length < 80) return { type: 'backtest', error: '数据不足' };
      const signals = strat.generate(bars, strat.defaults);
      const result = runBacktestEngine(bars, signals, { market: mode, lotSize: mode === 'cn' ? 100 : 1 });
      return {
        type: 'backtest', symbol, label: series.label || symbol,
        strategy, strategyLabel: strat.label,
        summary: result.summary,
        metrics: result.metrics ? {
          totalReturn: result.metrics.totalReturnPct + '%',
          sharpe: result.metrics.sharpe,
          maxDrawdown: result.metrics.maxDrawdownPct + '%',
          winRate: result.metrics.winRate + '%',
          trades: result.metrics.tradeCount,
          quality: result.metrics.qualityScore
        } : null
      };
    }
    return null;
  } catch (e) {
    return { type: actionType, error: e.message };
  }
}

app.post('/api/ai/chat', async (req, res) => {
  try {
    const settings = readOpenClawEnvConfig();
    const brainConfig = getOpenClawBrainConfig(settings);
    if (!brainConfig.enabled || brainConfig.provider === 'mock') {
      return res.json({
        ok: true,
        reply: '模型大脑未启用或处于 mock 模式。请先在 OpenClaw 控制台中启用并连接 Ollama 或兼容模型。',
        provider: brainConfig.provider
      });
    }
    const userMessage = String(req.body?.message || '').trim();
    if (!userMessage) return res.status(400).json({ ok: false, error: '请输入消息' });

    const mode = normalizeMarketMode(req.body?.mode || store.marketHub?.activeMode || 'cn');
    const meta = buildLegacyModeMeta(mode);

    // Build rich context
    const chatCtx = buildAiChatContext(mode, userMessage);

    // Execute actions for detected stock codes
    const actionResults = [];
    if (chatCtx.detectedCodes) {
      for (const code of chatCtx.detectedCodes) {
        const quoteResult = await executeAiChatAction('quote', { symbol: code }, mode);
        if (quoteResult) actionResults.push(quoteResult);
      }
    }
    // Explicit backtest command: @回测 600519 macd
    const btMatch = userMessage.match(/@回测\s*(\d{6}|\S+)(?:\s+(\w+))?/i);
    if (btMatch) {
      const btResult = await executeAiChatAction('backtest', { symbol: btMatch[1], strategy: btMatch[2] || 'ma_cross' }, mode);
      if (btResult) actionResults.push(btResult);
    }

    // Build context-enriched system prompt
    const contextBlock = chatCtx.injectedData.length
      ? `\n## 当前系统状态（自动注入）\n${chatCtx.injectedData.join('\n\n')}`
      : '';
    const actionBlock = actionResults.length
      ? `\n## 实时数据查询结果\n${JSON.stringify(actionResults, null, 2)}`
      : '';

    const systemPrompt = [
      `你是 OpenClaw AI 助手，专门服务于亚太股票投资研究。当前模式：${meta.label}。`,
      '你的职责：回答股票投资相关问题、分析市场走势、解读技术指标、提供策略建议。',
      '回答要简洁专业，使用中文。如果涉及具体操作建议，请标注风险提示。你可以看到下方的系统数据，利用它们来让你的回答更准确。',
      '你可以使用 markdown 格式化你的回复。如果提供了实时数据查询结果，请在回复中引用这些数据。',
      contextBlock,
      actionBlock
    ].filter(Boolean).join('\n');

    const history = Array.isArray(req.body?.history) ? req.body.history.slice(-10) : [];
    const messages = [
      { role: 'system', content: systemPrompt },
      ...history.map(h => ({ role: h.role || 'user', content: String(h.content || '') })),
      { role: 'user', content: userMessage }
    ];

    let reply = '';
    if (brainConfig.provider === 'ollama') {
      const payload = await fetchJsonWithTimeout(`${brainConfig.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: brainConfig.model, stream: false, messages })
      }, 90000);
      reply = String(payload?.message?.content || payload?.response || '模型未返回有效内容。');
    } else {
      const payload = await fetchJsonWithTimeout(`${brainConfig.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${brainConfig.apiKey}`
        },
        body: JSON.stringify({ model: brainConfig.model, temperature: 0.6, messages })
      }, 90000);
      reply = String(payload?.choices?.[0]?.message?.content || '模型未返回有效内容。');
    }

    if (!store.aiChat) store.aiChat = { history: [] };
    store.aiChat.history.push(
      { role: 'user', content: userMessage, time: new Date().toISOString() },
      { role: 'assistant', content: reply, time: new Date().toISOString(), actions: actionResults.length ? actionResults : undefined }
    );
    store.aiChat.history = store.aiChat.history.slice(-100);
    saveStore();

    res.json({
      ok: true,
      reply,
      actions: actionResults.length ? actionResults : undefined,
      context: chatCtx.injectedData.length ? { fieldsInjected: chatCtx.injectedData.length } : undefined,
      provider: brainConfig.provider,
      model: brainConfig.model
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: `AI 响应失败：${e.message}` });
  }
});

app.get('/api/ai/chat/history', (req, res) => {
  res.json({ ok: true, history: store.aiChat?.history || [] });
});

app.post('/api/ai/chat/clear', (req, res) => {
  store.aiChat = { history: [] };
  saveStore();
  res.json({ ok: true });
});

// Review center
app.get('/api/review', (req, res) => {
  const modeInput = String(req.query?.mode || '').trim();
  const tag = String(req.query?.tag || '').trim();
  const code = String(req.query?.code || '').trim();
  const days = Number(req.query?.days || 0);
  const asOfDate = normalizeReplayAsOfDate(req.query?.asOf || req.query?.date || '');
  const selected = selectReviewLogs({
    modeInput,
    tag,
    code,
    days,
    asOfDate,
    limit: 200
  });
  const enrichedLogs = selected.logs.slice(0, 80).map(item => {
    const codes = extractReviewCodes(item.text);
    return {
      ...item,
      codes,
      code: item.code || codes[0] || null
    };
  });
  const digestMode = modeInput ? selected.mode : normalizeMarketMode(store.marketHub?.activeMode || 'cn');
  res.json({
    ok: true,
    mode: modeInput ? selected.mode : null,
    replayContext: {
      enabled: !!selected.asOfDate,
      asOfDate: selected.asOfDate || null
    },
    logs: enrichedLogs,
    digest: buildReviewDigest(digestMode, enrichedLogs, { asOfDate: selected.asOfDate })
  });
});

app.get('/api/review/export.csv', (req, res) => {
  const esc = (s) => `"${String(s ?? '').replace(/"/g, '""')}"`;
  const modeInput = String(req.query?.mode || '').trim();
  const tag = String(req.query?.tag || '').trim();
  const code = String(req.query?.code || '').trim();
  const days = Number(req.query?.days || 0);
  const asOfDate = normalizeReplayAsOfDate(req.query?.asOf || req.query?.date || '');
  const selected = selectReviewLogs({
    modeInput,
    tag,
    code,
    days,
    asOfDate,
    limit: 500
  });
  const rows = selected.logs;
  const header = ['time','mode','tag','text'];
  const lines = [header.join(',')].concat(rows.map(r => [esc(r.time), esc(r.mode || 'cn'), esc(r.tag), esc(r.text)].join(',')));
  res.setHeader('content-type', 'text/csv; charset=utf-8');
  res.setHeader('content-disposition', `attachment; filename=review-${modeInput ? `${selected.mode}-` : ''}${asOfDate || new Date().toISOString().slice(0,10)}.csv`);
  res.send(lines.join('\n'));
});
app.post('/api/review', (req, res) => {
  const mode = normalizeMarketMode(req.body?.mode || 'cn');
  const text = String(req.body?.text || '').trim();
  const tag = String(req.body?.tag || '待观察').trim();
  if (!text) return res.status(400).json({ ok: false, error: 'empty text' });
  pushReviewLog({ text, tag, mode });
  runAutoEvolution();
  saveStore();
  res.json({ ok: true, mode });
});

app.get('/api/history/snapshots', (req, res) => {
  try {
    const kindInput = String(req.query?.kind || '').trim();
    if (!kindInput) {
      return res.json({
        ok: true,
        availableKinds: DASHBOARD_SNAPSHOT_KINDS,
        defaultModes: {
          'market-hub': normalizeMarketMode(store.marketHub?.activeMode || 'fusion'),
          'realtime-hot': normalizeMarketMode(store.marketHub?.activeMode || 'fusion'),
          'now-picks': normalizeMarketMode(store.marketHub?.activeMode || 'cn'),
          'alert-center': normalizeMarketMode(store.marketHub?.activeMode || 'cn'),
          'candidate-scan': normalizeMarketMode(store.marketHub?.activeMode || 'cn'),
          'sim-summary': normalizeMarketMode(store.marketHub?.activeMode || 'cn'),
          'risk-digest': normalizeMarketMode(store.marketHub?.activeMode || 'cn'),
          'morning-brief': normalizeMarketMode(store.marketHub?.activeMode || 'cn'),
          'close-review': normalizeMarketMode(store.marketHub?.activeMode || 'cn'),
          'openclaw-headlines': 'apac',
          'openclaw-close-package': 'apac'
        }
      });
    }
    const kind = normalizeSnapshotKind(kindInput);
    const mode = normalizeSnapshotMode(req.query?.mode || '', kind);
    const limit = Math.max(1, Math.min(200, Number(req.query?.limit || 20) || 20));
    const includePayload = String(req.query?.includePayload || '').trim() === '1';
    const date = String(req.query?.date || '').trim();
    res.json({
      ok: true,
      kind,
      mode,
      limit,
      includePayload,
      date: date || null,
      availableDates: listHistoricalSnapshotDates(kind, mode, 30),
      entries: readHistoricalSnapshots(kind, mode, {
        date,
        limit,
        includePayload
      })
    });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

// Risk center
app.get('/api/evolution', (req, res) => {
  const mode = normalizeMarketMode(req.query?.mode || store.marketHub?.activeMode || 'cn');
  res.json({ ok:true, mode, evolution: buildEvolutionDigest(mode) });
});

app.post('/api/evolution/log', (req, res) => {
  const text = String(req.body?.text || '').trim();
  if (!text) return res.status(400).json({ ok:false, error:'empty text' });
  store.evolution.learningLogs.unshift({ id: Date.now(), text, time: new Date().toISOString() });
  store.evolution.learningLogs = store.evolution.learningLogs.slice(0, 300);
  saveStore();
  res.json({ ok:true });
});

app.post('/api/evolution/improvement', (req, res) => {
  const text = String(req.body?.text || '').trim();
  if (!text) return res.status(400).json({ ok:false, error:'empty text' });
  store.evolution.todayImprovements.unshift(text);
  store.evolution.todayImprovements = Array.from(new Set(store.evolution.todayImprovements)).slice(0, 20);
  saveStore();
  res.json({ ok:true, todayImprovements: store.evolution.todayImprovements });
});

app.post('/api/evolution/rule-version', (req, res) => {
  const version = String(req.body?.version || '').trim();
  if (!version) return res.status(400).json({ ok:false, error:'empty version' });
  store.evolution.ruleVersion = version;
  saveStore();
  res.json({ ok:true, ruleVersion: version });
});

app.get('/api/risk', async (req, res) => {
  const mode = normalizeMarketMode(req.query?.mode || 'cn');
  const asOfDate = normalizeReplayAsOfDate(req.query?.asOf || req.query?.date || '');
  if (asOfDate) {
    const replay = buildHistoricalRiskSnapshot(mode, asOfDate);
    if (!replay) {
      return res.status(404).json({ ok: false, mode, error: `未找到 ${getModeDisplayLabel(mode)} 在 ${asOfDate} 的风控快照` });
    }
    return res.json({ ok: true, mode, risk: replay.risk, digest: replay.digest, replayContext: replay.replayContext });
  }
  const simSummary = await calcSimSummary(mode);
  if (mode === 'cn') syncLegacyRootWorkspace('cn');
  saveStore();
  const digest = buildRiskDigest(mode, simSummary);
  const updatedAt = new Date().toISOString();
  appendHistoricalSnapshot('risk-digest', mode, {
    mode,
    updatedAt,
    risk: getRiskProfile(mode),
    digest
  }, {
    source: 'risk-endpoint',
    capturedAt: updatedAt,
    minIntervalMs: 60 * 1000,
    dedupeKey: `${updatedAt.slice(0, 16)}:${Number(digest?.snapshot?.equity || 0)}:${Number(digest?.snapshot?.exposurePct || 0)}:${Number(digest?.warnings?.length || 0)}`
  });
  res.json({
    ok: true,
    mode,
    risk: getRiskProfile(mode),
    digest
  });
});
app.post('/api/risk', (req, res) => {
  const mode = normalizeMarketMode(req.body?.marketMode || req.query?.mode || 'cn');
  const body = req.body || {};
  const current = getRiskProfile(mode);
  store.riskProfiles[mode] = normalizeRiskProfile({
    mode: String(body.mode || current.mode || '平衡'),
    maxPositionPct: Number(body.maxPositionPct ?? current.maxPositionPct ?? 25),
    stopLossPct: Number(body.stopLossPct ?? current.stopLossPct ?? 5),
    takeProfitPct: Number(body.takeProfitPct ?? current.takeProfitPct ?? 12),
    note: String(body.note ?? current.note ?? '')
  }, mode);
  if (mode === 'cn') store.riskProfile = store.riskProfiles.cn;
  saveStore();
  res.json({ ok: true, mode, risk: store.riskProfiles[mode] });
});

async function calcSimSummary(mode = 'cn') {
  const resolvedMode = normalizeMarketMode(mode);
  const meta = buildLegacyModeMeta(resolvedMode);
  const workspace = getLegacyModeWorkspace(resolvedMode);
  const sim = workspace.simulator;
  const codes = Object.keys(sim.holdings || {});
  const positions = [];
  let marketValue = 0;
  for (const code of codes) {
    const h = sim.holdings[code];
    if (!h || h.shares <= 0) continue;
    let price = h.lastPrice || h.cost;
    try {
      const quote = await getLegacyQuoteSnapshot(resolvedMode, code);
      price = Number(quote.price || price);
      h.lastPrice = price;
    } catch {}
    const value = Number((price * h.shares).toFixed(2));
    const pnl = Number((value - h.cost * h.shares).toFixed(2));
    marketValue += value;
    positions.push({ code, shares: h.shares, cost: h.cost, price, value, pnl, market: inferWorkspaceMode(resolvedMode, code) });
  }

  const equity = Number((sim.cash + marketValue).toFixed(2));
  const totalPnl = Number((equity - sim.initialCapital).toFixed(2));
  const totalPct = sim.initialCapital > 0 ? Number(((totalPnl / sim.initialCapital) * 100).toFixed(2)) : 0;

  const today = new Date().toISOString().slice(0, 10);
  const month = today.slice(0, 7);
  if (!sim.baselines.day || sim.baselines.day.date !== today) sim.baselines.day = { date: today, equity };
  if (!sim.baselines.month || sim.baselines.month.month !== month) sim.baselines.month = { month, equity };

  const dayBase = sim.baselines.day.equity || equity;
  const monBase = sim.baselines.month.equity || equity;
  const dayPnl = Number((equity - dayBase).toFixed(2));
  const dayPct = dayBase ? Number(((dayPnl / dayBase) * 100).toFixed(2)) : 0;
  const monPnl = Number((equity - monBase).toFixed(2));
  const monPct = monBase ? Number(((monPnl / monBase) * 100).toFixed(2)) : 0;

  return {
    ...meta,
    initialCapital: sim.initialCapital,
    cash: Number(sim.cash.toFixed(2)),
    marketValue: Number(marketValue.toFixed(2)),
    equity,
    totalPnl,
    totalPct,
    dayPnl,
    dayPct,
    monPnl,
    monPct,
    goals: sim.goals,
    simulation: meta.profile.simulation,
    positions,
    trades: sim.trades.slice(0, 100),
    behaviorLogs: sim.behaviorLogs.slice(0, 100),
    marketLogs: sim.marketLogs.slice(0, 100)
  };
}

app.get('/api/sim/summary', async (req, res) => {
  const mode = normalizeMarketMode(req.query?.mode || store.marketHub?.activeMode || 'cn');
  const asOfDate = normalizeReplayAsOfDate(req.query?.asOf || req.query?.date || '');
  if (asOfDate) {
    const replay = buildHistoricalSimSummary(mode, asOfDate);
    if (!replay) {
      return res.status(404).json({ ok: false, mode, error: `未找到 ${getModeDisplayLabel(mode)} 在 ${asOfDate} 的模拟账户快照` });
    }
    return res.json({ ok: true, ...replay });
  }
  const data = await calcSimSummary(mode);
  if (mode === 'cn') syncLegacyRootWorkspace('cn');
  saveStore();
  const digest = buildSimDigest(mode, data);
  const updatedAt = new Date().toISOString();
  appendHistoricalSnapshot('sim-summary', mode, {
    ...data,
    updatedAt,
    digest
  }, {
    source: 'sim-summary-endpoint',
    capturedAt: updatedAt,
    minIntervalMs: 60 * 1000,
    dedupeKey: `${updatedAt.slice(0, 16)}:${Number(data?.equity || 0)}:${Number(data?.totalPct || 0)}:${Number(data?.positions?.length || 0)}:${Number(data?.trades?.length || 0)}`
  });
  res.json({ ok: true, ...data, digest });
});

app.post('/api/sim/config', (req, res) => {
  const mode = normalizeMarketMode(req.body?.mode || store.marketHub?.activeMode || 'cn');
  const meta = buildLegacyModeMeta(mode);
  const workspace = getLegacyModeWorkspace(mode);
  const sim = workspace.simulator;
  const body = req.body || {};
  if (Number(body.initialCapital) > 0 && sim.trades.length === 0) {
    const cap = Number(body.initialCapital);
    sim.initialCapital = cap;
    sim.cash = cap;
  }
  sim.goals = {
    dailyPct: Number(body.dailyPct ?? sim.goals.dailyPct ?? 1),
    monthlyPct: Number(body.monthlyPct ?? sim.goals.monthlyPct ?? 8),
    dailyAmount: Number(body.dailyAmount ?? sim.goals.dailyAmount ?? 100)
  };
  workspace.updatedAt = new Date().toISOString();
  if (mode === 'cn') syncLegacyRootWorkspace('cn');
  saveStore();
  res.json({ ok: true, ...meta, goals: sim.goals });
});

app.post('/api/sim/buy', async (req, res) => {
  const mode = normalizeMarketMode(req.body?.mode || store.marketHub?.activeMode || 'cn');
  const meta = buildLegacyModeMeta(mode);
  const workspace = getLegacyModeWorkspace(mode);
  const code = normalizeLegacyCode(mode, req.body?.code || '');
  const budget = Number(req.body?.budget || 0);
  const note = String(req.body?.note || '').trim();
  if (!isValidLegacyCode(mode, code)) return res.status(400).json({ ok:false, error:'bad code', ...meta });
  if (!(budget > 0)) return res.status(400).json({ ok:false, error:'bad budget', ...meta });

  const quote = await getLegacyQuoteSnapshot(mode, code);
  if (quote.mode === 'cn' && !isCnMarketOpen()) return res.status(400).json({ ok:false, error:'市场休市中，禁止模拟买入', ...meta });
  const price = Number(quote.price || 0);
  if (!(price > 0)) return res.status(400).json({ ok:false, error:'bad price', ...meta });
  const lotSize = modeLotSize(quote.mode);
  const lotShares = Math.floor(budget / price / lotSize) * lotSize;
  if (lotShares <= 0) return res.status(400).json({ ok:false, error:`budget too low for ${lotSize}-share lot`, ...meta });
  const cost = Number((lotShares * price).toFixed(2));
  if (cost > workspace.simulator.cash) return res.status(400).json({ ok:false, error:'cash not enough', ...meta });

  workspace.simulator.cash = Number((workspace.simulator.cash - cost).toFixed(2));
  const h = workspace.simulator.holdings[code] || { shares: 0, cost: price, lastPrice: price };
  const totalShares = h.shares + lotShares;
  const newCost = ((h.cost * h.shares) + cost) / totalShares;
  workspace.simulator.holdings[code] = { shares: totalShares, cost: Number(newCost.toFixed(4)), lastPrice: price };
  workspace.simulator.trades.unshift({ id: Date.now(), side:'BUY', code, price, shares: lotShares, amount: cost, note, market: quote.mode, time: new Date().toISOString() });
  workspace.simulator.trades = workspace.simulator.trades.slice(0, 500);
  workspace.updatedAt = new Date().toISOString();
  runAutoEvolution();
  if (mode === 'cn') syncLegacyRootWorkspace('cn');
  saveStore();
  res.json({ ok:true, ...meta });
});

app.post('/api/sim/sell', async (req, res) => {
  const mode = normalizeMarketMode(req.body?.mode || store.marketHub?.activeMode || 'cn');
  const meta = buildLegacyModeMeta(mode);
  const workspace = getLegacyModeWorkspace(mode);
  const code = normalizeLegacyCode(mode, req.body?.code || '');
  const shares = Number(req.body?.shares || 0);
  const note = String(req.body?.note || '').trim();
  if (!isValidLegacyCode(mode, code)) return res.status(400).json({ ok:false, error:'bad code', ...meta });
  if (!(shares > 0)) return res.status(400).json({ ok:false, error:'bad shares', ...meta });

  const h = workspace.simulator.holdings[code];
  if (!h || h.shares < shares) return res.status(400).json({ ok:false, error:'not enough shares', ...meta });

  const quote = await getLegacyQuoteSnapshot(mode, code);
  if (quote.mode === 'cn' && !isCnMarketOpen()) return res.status(400).json({ ok:false, error:'市场休市中，禁止模拟卖出', ...meta });
  const lotSize = modeLotSize(quote.mode);
  if (lotSize > 1 && shares % lotSize !== 0) return res.status(400).json({ ok:false, error:`shares must align to ${lotSize}-share lot`, ...meta });
  const price = Number(quote.price || 0);
  const amount = Number((shares * price).toFixed(2));
  workspace.simulator.cash = Number((workspace.simulator.cash + amount).toFixed(2));
  h.shares -= shares;
  h.lastPrice = price;
  if (h.shares <= 0) delete workspace.simulator.holdings[code];

  const pnl = Number(((price - h.cost) * shares).toFixed(2));
  workspace.simulator.trades.unshift({ id: Date.now(), side:'SELL', code, price, shares, amount, pnl, note, market: quote.mode, time: new Date().toISOString() });
  workspace.simulator.trades = workspace.simulator.trades.slice(0, 500);
  pushReviewLog({ text: `[${meta.label}] 模拟交易复盘：${code} 卖出 ${shares}股，盈亏 ${pnl}`, tag: pnl >= 0 ? '成功' : '失败', mode });
  workspace.updatedAt = new Date().toISOString();
  runAutoEvolution();
  if (mode === 'cn') syncLegacyRootWorkspace('cn');
  saveStore();
  res.json({ ok:true, ...meta, pnl });
});

app.post('/api/sim/log', (req, res) => {
  const mode = normalizeMarketMode(req.body?.mode || store.marketHub?.activeMode || 'cn');
  const meta = buildLegacyModeMeta(mode);
  const workspace = getLegacyModeWorkspace(mode);
  const type = String(req.body?.type || 'behavior').trim(); // behavior|market
  const text = String(req.body?.text || '').trim();
  if (!text) return res.status(400).json({ ok:false, error:'empty text', ...meta });
  const item = { id: Date.now(), text, time: new Date().toISOString() };
  if (type === 'market') {
    workspace.simulator.marketLogs.unshift(item);
    workspace.simulator.marketLogs = workspace.simulator.marketLogs.slice(0, 300);
  } else {
    workspace.simulator.behaviorLogs.unshift(item);
    workspace.simulator.behaviorLogs = workspace.simulator.behaviorLogs.slice(0, 300);
  }
  workspace.updatedAt = new Date().toISOString();
  if (mode === 'cn') syncLegacyRootWorkspace('cn');
  saveStore();
  res.json({ ok:true, ...meta });
});

app.get('/api/sim/plan', (req, res) => {
  const mode = normalizeMarketMode(req.query?.mode || store.marketHub?.activeMode || 'cn');
  const meta = buildLegacyModeMeta(mode);
  const workspace = getLegacyModeWorkspace(mode);
  res.json({ ok:true, ...meta, list: (workspace.simulator.planPool || []).slice(0, 50) });
});

app.post('/api/sim/plan', (req, res) => {
  const mode = normalizeMarketMode(req.body?.mode || store.marketHub?.activeMode || 'cn');
  const meta = buildLegacyModeMeta(mode);
  const workspace = getLegacyModeWorkspace(mode);
  const code = normalizeLegacyCode(mode, req.body?.code || '');
  const name = String(req.body?.name || '').trim();
  const tag = String(req.body?.tag || '观察').trim();
  const attack = Number(req.body?.attack || 0);
  const defend = Number(req.body?.defend || 0);
  const invalid = Number(req.body?.invalid || 0);
  if (!isValidLegacyCode(mode, code)) return res.status(400).json({ ok:false, error:'bad code', ...meta });
  workspace.simulator.planPool = (workspace.simulator.planPool || []).filter(item => item.code !== code);
  workspace.simulator.planPool.unshift({ id: Date.now(), code, name, tag, attack, defend, invalid, market: inferWorkspaceMode(mode, code), time: new Date().toISOString() });
  workspace.simulator.planPool = workspace.simulator.planPool.slice(0, 50);
  workspace.updatedAt = new Date().toISOString();
  if (mode === 'cn') syncLegacyRootWorkspace('cn');
  saveStore();
  res.json({ ok:true, ...meta });
});

app.delete('/api/sim/plan/:code', (req, res) => {
  const mode = normalizeMarketMode(req.query?.mode || req.body?.mode || store.marketHub?.activeMode || 'cn');
  const meta = buildLegacyModeMeta(mode);
  const workspace = getLegacyModeWorkspace(mode);
  const code = normalizeLegacyCode(mode, req.params.code || '');
  workspace.simulator.planPool = (workspace.simulator.planPool || []).filter(item => item.code !== code);
  workspace.updatedAt = new Date().toISOString();
  if (mode === 'cn') syncLegacyRootWorkspace('cn');
  saveStore();
  res.json({ ok:true, ...meta });
});

app.get('/api/sim/auto', (req, res) => {
  const mode = normalizeMarketMode(req.query?.mode || store.marketHub?.activeMode || 'cn');
  const meta = buildLegacyModeMeta(mode);
  const workspace = getLegacyModeWorkspace(mode);
  res.json({ ok: true, ...meta, auto: workspace.simulator.auto || {} });
});

app.post('/api/sim/auto', (req, res) => {
  const mode = normalizeMarketMode(req.body?.mode || store.marketHub?.activeMode || 'cn');
  const meta = buildLegacyModeMeta(mode);
  const workspace = getLegacyModeWorkspace(mode);
  const b = req.body || {};
  const cur = workspace.simulator.auto || {};
  workspace.simulator.auto = {
    enabled: b.enabled === undefined ? (cur.enabled ?? true) : !!b.enabled,
    buyThreshold: Number(b.buyThreshold ?? cur.buyThreshold ?? 70),
    sellThreshold: Number(b.sellThreshold ?? cur.sellThreshold ?? 40),
    maxBuyBudget: Number(b.maxBuyBudget ?? cur.maxBuyBudget ?? 3000),
    intervalMin: Number(b.intervalMin ?? cur.intervalMin ?? 15),
    lastRunAt: cur.lastRunAt ?? null,
    lastAction: cur.lastAction ?? null
  };
  workspace.updatedAt = new Date().toISOString();
  if (mode === 'cn') syncLegacyRootWorkspace('cn');
  saveStore();
  res.json({ ok: true, ...meta, auto: workspace.simulator.auto });
});

async function runAutoSimTradeOnce(mode = 'cn') {
  const resolvedMode = normalizeMarketMode(mode);
  const workspace = getLegacyModeWorkspace(resolvedMode);
  const auto = workspace.simulator.auto || {};
  if (!auto.enabled) return { mode: resolvedMode, action: 'DISABLED' };
  if (resolvedMode === 'cn' && !isCnMarketOpen()) {
    auto.lastRunAt = new Date().toISOString();
    auto.lastAction = 'SKIP_CLOSED';
    workspace.simulator.behaviorLogs.unshift({ id: Date.now(), text: '自动模拟跳过：当前休市。', time: new Date().toISOString() });
    workspace.simulator.behaviorLogs = workspace.simulator.behaviorLogs.slice(0, 300);
    if (resolvedMode === 'cn') syncLegacyRootWorkspace('cn');
    saveStore();
    return { mode: resolvedMode, action: 'SKIP_CLOSED' };
  }

  const cands = await buildLegacyModeCandidates(resolvedMode, 20);
  const picks = cands.filter(item => item.tag === '可买').sort((a, b) => Number(b.score || 0) - Number(a.score || 0));
  if (!picks.length) return { mode: resolvedMode, action: 'NO_PICK' };

  const top = picks[0];
  const now = new Date().toISOString();
  const sim = workspace.simulator;

  let action = 'HOLD';
  let detail = `${top.code} score=${top.score}`;

  const avoidSet = new Set(cands.filter(x => x.tag === '回避').map(x => x.code));
  for (const code of Object.keys(sim.holdings || {})) {
    const h = sim.holdings[code];
    if (!h || h.shares <= 0) continue;
    if (!avoidSet.has(code)) continue;
    const quote = await getLegacyQuoteSnapshot(resolvedMode, code);
    const price = Number(quote.price || h.lastPrice || h.cost);
    const lotSize = modeLotSize(quote.mode);
    const shares = Math.min(lotSize, h.shares);
    const amount = Number((shares * price).toFixed(2));
    sim.cash = Number((sim.cash + amount).toFixed(2));
    h.shares -= shares;
    h.lastPrice = price;
    const pnl = Number(((price - h.cost) * shares).toFixed(2));
    if (h.shares <= 0) delete sim.holdings[code];
    sim.trades.unshift({ id: Date.now(), side:'SELL', code, price, shares, amount, pnl, note:`auto-avoid`, time: now });
    action = 'SELL';
    detail = `${code} ${shares} @${price} pnl=${pnl} (avoid)`;
    break;
  }

  const holding = sim.holdings[top.code]?.shares || 0;
  if (action === 'HOLD' && (top.score || 0) >= (auto.buyThreshold ?? 70) && sim.cash >= 1000) {
    const budget = Math.min(sim.cash * 0.2, auto.maxBuyBudget ?? 3000);
    const quote = await getLegacyQuoteSnapshot(resolvedMode, top.code);
    const price = Number(quote.price || 0);
    const lotSize = modeLotSize(quote.mode);
    const shares = Math.floor(budget / price / lotSize) * lotSize;
    if (shares > 0) {
      const cost = Number((shares * price).toFixed(2));
      sim.cash = Number((sim.cash - cost).toFixed(2));
      const h = sim.holdings[top.code] || { shares: 0, cost: price, lastPrice: price };
      const totalShares = h.shares + shares;
      const newCost = ((h.cost * h.shares) + cost) / totalShares;
      sim.holdings[top.code] = { shares: totalShares, cost: Number(newCost.toFixed(4)), lastPrice: price };
      sim.trades.unshift({ id: Date.now(), side:'BUY', code: top.code, price, shares, amount: cost, note:`auto score=${top.score}`, market: quote.mode, time: now });
      action = 'BUY';
      detail = `${top.code} ${shares} @${price}`;
    }
  } else if ((top.score || 0) <= (auto.sellThreshold ?? 40) && holding > 0) {
    const quote = await getLegacyQuoteSnapshot(resolvedMode, top.code);
    const price = Number(quote.price || 0);
    const lotSize = modeLotSize(quote.mode);
    const shares = Math.min(holding, lotSize);
    const amount = Number((shares * price).toFixed(2));
    const h = sim.holdings[top.code];
    sim.cash = Number((sim.cash + amount).toFixed(2));
    h.shares -= shares;
    h.lastPrice = price;
    const pnl = Number(((price - h.cost) * shares).toFixed(2));
    if (h.shares <= 0) delete sim.holdings[top.code];
    sim.trades.unshift({ id: Date.now(), side:'SELL', code: top.code, price, shares, amount, pnl, note:`auto score=${top.score}`, market: quote.mode, time: now });
    action = 'SELL';
    detail = `${top.code} ${shares} @${price} pnl=${pnl}`;
  }

  sim.behaviorLogs.unshift({ id: Date.now()+1, text:`自动模拟决策：${action}｜${detail}`, time: now });
  sim.behaviorLogs = sim.behaviorLogs.slice(0, 300);
  sim.trades = sim.trades.slice(0, 500);
  auto.lastRunAt = now;
  auto.lastAction = `${action} ${detail}`;
  workspace.updatedAt = now;
  runAutoEvolution();
  if (resolvedMode === 'cn') syncLegacyRootWorkspace('cn');
  saveStore();
  return { mode: resolvedMode, action, detail };
}

app.post('/api/sim/auto/run', async (req, res) => {
  try {
    const mode = normalizeMarketMode(req.body?.mode || store.marketHub?.activeMode || 'cn');
    const ret = await runAutoSimTradeOnce(mode);
    res.json({ ok: true, ...ret });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

async function runCloseReviewAndPlan(mode = 'cn', force = false) {
  const resolvedMode = normalizeMarketMode(mode);
  const meta = buildLegacyModeMeta(resolvedMode);
  const workspace = getLegacyModeWorkspace(resolvedMode);
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  const hh = now.getHours();
  const mm = now.getMinutes();

  if (!force) {
    const afterClose = resolvedMode === 'cn' ? ((hh > 15) || (hh === 15 && mm >= 10)) : true;
    if (!afterClose) return { skipped: true, reason: 'before_close' };
    if (workspace.simulator.closeReview?.lastDate === today) return { skipped: true, reason: 'already_done' };
  }

  const sim = await calcSimSummary(resolvedMode);
  const market = await buildLegacyModeCandidates(resolvedMode, 5);
  const focus = market[0];

  const reviewText = [
    `【${meta.label} 收盘复盘 ${today}】`,
    `总资产 ${sim.equity}（总收益 ${sim.totalPnl}/${sim.totalPct}%）`,
    `日收益 ${sim.dayPnl}/${sim.dayPct}%，月收益 ${sim.monPnl}/${sim.monPct}%`,
    `今日交易笔数 ${sim.trades.length > 0 ? sim.trades.slice(0, 20).length : 0}`,
    `纪律提示：${sim.dayPct >= 0 ? '保持耐心，别因盈利放松止损。' : '先收缩仓位，优先做高确定性。'}`
  ].join('｜');

  let planText = `【${meta.label} 次日计划 ${today}】暂无明确主攻标的，开盘先观察30分钟。`;
  if (focus) {
    planText = [
      `【${meta.label} 次日计划 ${today}】`,
      `主看 ${focus.code} ${focus.name}（${focus.tag}）`,
      `进攻位 ${focus.levels.attack}，防守位 ${focus.levels.defend}，失效位 ${focus.levels.invalid}`,
      `执行：只在量价确认时进场，不追秒拉；破失效位立即退出。`
    ].join('｜');
  }

  notes.unshift({ id: Date.now(), from: 'assistant', text: reviewText, time: new Date().toISOString() });
  notes.unshift({ id: Date.now() + 1, from: 'assistant', text: planText, time: new Date().toISOString() });
  if (notes.length > 200) notes.splice(200);

  opinion = { text: planText, from: 'assistant', time: new Date().toISOString() };
  pushReviewLog({ text: `[${meta.label}] 系统收盘复盘：${reviewText}`, tag: '待观察', mode: resolvedMode });
  workspace.simulator.closeReview = { lastDate: today, lastAt: new Date().toISOString() };
  workspace.updatedAt = new Date().toISOString();
  const simDigest = buildSimDigest(resolvedMode, sim);
  const riskDigest = buildRiskDigest(resolvedMode, sim);
  appendHistoricalSnapshot('sim-summary', resolvedMode, {
    ...sim,
    updatedAt: workspace.simulator.closeReview.lastAt,
    candidateSnapshot: market.slice(0, 10).map(item => ({
      code: item.code,
      name: item.name,
      tag: item.tag,
      score: Number(item.score || 0),
      market: item.market,
      levels: item.levels || null
    })),
    digest: simDigest
  }, {
    source: force ? 'manual-close-review-sim' : 'auto-close-review-sim',
    capturedAt: workspace.simulator.closeReview.lastAt,
    dedupeKey: `${today}:${resolvedMode}:sim:${Number(sim.equity || 0)}:${Number(sim.totalPct || 0)}`
  });
  appendHistoricalSnapshot('candidate-scan', resolvedMode, {
    mode: resolvedMode,
    label: meta.label,
    updatedAt: workspace.simulator.closeReview.lastAt,
    list: market.slice(0, 12).map(item => ({
      code: item.code,
      name: item.name,
      tag: item.tag,
      score: Number(item.score || 0),
      chgPct: Number(item.chgPct || 0),
      market: item.market,
      levels: item.levels || null
    }))
  }, {
    source: force ? 'manual-close-review-candidates' : 'auto-close-review-candidates',
    capturedAt: workspace.simulator.closeReview.lastAt,
    dedupeKey: `${today}:${resolvedMode}:candidates:${market.length}:${market[0]?.code || 'none'}:${Number(market[0]?.score || 0)}`
  });
  appendHistoricalSnapshot('risk-digest', resolvedMode, {
    mode: resolvedMode,
    updatedAt: workspace.simulator.closeReview.lastAt,
    risk: getRiskProfile(resolvedMode),
    digest: riskDigest
  }, {
    source: force ? 'manual-close-review-risk' : 'auto-close-review-risk',
    capturedAt: workspace.simulator.closeReview.lastAt,
    dedupeKey: `${today}:${resolvedMode}:risk:${Number(riskDigest?.snapshot?.equity || 0)}:${Number(riskDigest?.snapshot?.exposurePct || 0)}`
  });
  appendHistoricalSnapshot('close-review', resolvedMode, {
    mode: resolvedMode,
    label: meta.label,
    updatedAt: workspace.simulator.closeReview.lastAt,
    reviewText,
    planText,
    focus: focus ? {
      code: focus.code,
      name: focus.name,
      tag: focus.tag,
      market: focus.market,
      levels: focus.levels || null
    } : null,
    sim: {
      equity: Number(sim.equity || 0),
      totalPnl: Number(sim.totalPnl || 0),
      totalPct: Number(sim.totalPct || 0),
      dayPnl: Number(sim.dayPnl || 0),
      dayPct: Number(sim.dayPct || 0),
      monPnl: Number(sim.monPnl || 0),
      monPct: Number(sim.monPct || 0),
      positionsCount: Array.isArray(sim.positions) ? sim.positions.length : 0,
      tradesCount: Array.isArray(sim.trades) ? sim.trades.length : 0
    },
    market: market.slice(0, 6).map(item => ({
      code: item.code,
      name: item.name,
      tag: item.tag,
      score: Number(item.score || 0),
      market: item.market,
      levels: item.levels || null
    }))
  }, {
    source: force ? 'manual-close-review' : 'auto-close-review',
    capturedAt: workspace.simulator.closeReview.lastAt,
    dedupeKey: `${today}:${resolvedMode}:${focus?.code || 'none'}`
  });
  runAutoEvolution();
  if (resolvedMode === 'cn') syncLegacyRootWorkspace('cn');
  saveStore();
  return { ok: true, ...meta, reviewText, planText };
}

app.get('/api/close-review/status', (req, res) => {
  const mode = normalizeMarketMode(req.query?.mode || store.marketHub?.activeMode || 'cn');
  const meta = buildLegacyModeMeta(mode);
  const workspace = getLegacyModeWorkspace(mode);
  res.json({ ok: true, ...meta, closeReview: workspace.simulator.closeReview || { lastDate: null, lastAt: null } });
});

app.post('/api/close-review/run', async (req, res) => {
  try {
    const mode = normalizeMarketMode(req.body?.mode || store.marketHub?.activeMode || 'cn');
    const ret = await runCloseReviewAndPlan(mode, true);
    res.json({ ok: true, ...ret });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

async function runMorningBrief(mode = 'cn', force = false) {
  const resolvedMode = normalizeMarketMode(mode);
  const meta = buildLegacyModeMeta(resolvedMode);
  const workspace = getLegacyModeWorkspace(resolvedMode);
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  const hh = now.getHours();
  const mm = now.getMinutes();

  if (!force) {
    const afterOpen = (hh > 9) || (hh === 9 && mm >= 0);
    if (!afterOpen) return { skipped: true, reason: 'before_0900' };
    if (workspace.simulator.morningBrief?.lastDate === today) return { skipped: true, reason: 'already_done' };
  }

  const picks = await buildLegacyModeCandidates(resolvedMode, 10);
  const buyable = picks.filter(x => x.tag === '可买').slice(0, 3);
  const watch = picks.filter(x => x.tag === '观察').slice(0, 3);

  const pool = [];
  [...buyable, ...watch].forEach(x => {
    pool.push({ id: Date.now() + Math.floor(Math.random() * 1000), code: x.code, name: x.name, tag: x.tag, attack: x.levels.attack, defend: x.levels.defend, invalid: x.levels.invalid, market: x.market, time: new Date().toISOString() });
  });
  workspace.simulator.planPool = pool.slice(0, 12);

  const lines = [];
  lines.push(`【${meta.label} 09:00 每日推荐 ${today}】`);
  lines.push(`主推（可买）：${buyable.map(x => `${x.code}${x.name}`).join('、') || '暂无'}`);
  lines.push(`观察：${watch.map(x => `${x.code}${x.name}`).join('、') || '暂无'}`);
  if (buyable[0]) {
    const t = buyable[0];
    lines.push(`首选 ${t.code}：进攻${t.levels.attack} 防守${t.levels.defend} 失效${t.levels.invalid}`);
  }
  lines.push('执行：高开不追、回踩确认再上，破失效位直接退出。');
  const text = lines.join('｜');

  notes.unshift({ id: Date.now(), from: 'assistant', text, time: new Date().toISOString() });
  if (notes.length > 200) notes.pop();
  opinion = { text, from: 'assistant', time: new Date().toISOString() };

  workspace.simulator.morningBrief = { lastDate: today, lastAt: new Date().toISOString() };
  workspace.updatedAt = new Date().toISOString();
  appendHistoricalSnapshot('morning-brief', resolvedMode, {
    mode: resolvedMode,
    label: meta.label,
    text,
    updatedAt: workspace.simulator.morningBrief.lastAt,
    buyable: buyable.map(item => ({
      code: item.code,
      name: item.name,
      tag: item.tag,
      score: Number(item.score || 0),
      market: item.market,
      levels: item.levels || null
    })),
    watch: watch.map(item => ({
      code: item.code,
      name: item.name,
      tag: item.tag,
      score: Number(item.score || 0),
      market: item.market,
      levels: item.levels || null
    })),
    planPool: workspace.simulator.planPool.slice(0, 12)
  }, {
    source: force ? 'manual-morning-brief' : 'auto-morning-brief',
    capturedAt: workspace.simulator.morningBrief.lastAt,
    dedupeKey: `${today}:${resolvedMode}:${workspace.simulator.planPool.map(item => item.code).join(',')}`
  });
  if (resolvedMode === 'cn') syncLegacyRootWorkspace('cn');
  saveStore();
  return { ok: true, ...meta, text };
}

app.post('/api/morning-brief/run', async (req, res) => {
  try {
    const mode = normalizeMarketMode(req.body?.mode || store.marketHub?.activeMode || 'cn');
    const ret = await runMorningBrief(mode, true);
    res.json({ ok: true, ...ret });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get('/api/openclaw/status', async (req, res) => {
  try {
    const fast = String(req.query?.fast || '').trim() === '1';
    const settings = readOpenClawEnvConfig();
    applyOpenClawEnvToProcess(settings);
    const status = await refreshOpenClawStatusSnapshot({ force: !fast });
    let health = store.openclaw?.ops?.lastHealth || null;
    if (!fast || !health) {
      health = await refreshOpenClawOpsHealth({ force: !fast });
    }
    const brainStatus = syncOpenClawBrainStatus(settings);
    updateOpenClawBridge(fast ? 'status-fast' : 'status', 'ok', null);
    saveStore();
    res.json({
      ok: true,
      settings,
      status,
      health,
      brainStatus,
      openclaw: store.openclaw,
      python: PYTHON_EXE
    });
  } catch (e) {
    updateOpenClawBridge('status', 'error', e.message);
    saveStore();
    res.status(500).json({ ok: false, error: e.message, openclaw: store.openclaw });
  }
});

app.get('/api/openclaw/settings', (req, res) => {
  try {
    const settings = readOpenClawEnvConfig();
    applyOpenClawEnvToProcess(settings);
    const brainStatus = syncOpenClawBrainStatus(settings);
    saveStore();
    res.json({
      ok: true,
      settings,
      brainStatus,
      connectivity: store.openclaw?.settings?.lastConnectivityTest || null,
      openclaw: store.openclaw
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message, openclaw: store.openclaw });
  }
});

app.get('/api/openclaw/local/detect', (req, res) => {
  try {
    const preferredInput = req.query?.provider ? { provider: req.query.provider } : {};
    const localDetection = buildOpenClawLocalDetection(preferredInput);
    const settings = readOpenClawEnvConfig();
    const brainStatus = syncOpenClawBrainStatus(settings);
    if (!store.openclaw.settings || typeof store.openclaw.settings !== 'object') {
      store.openclaw.settings = { lastSavedAt: null, lastTestAt: null, lastConnectivityTest: null, lastLocalDetection: null, lastLocalConnect: null };
    }
    store.openclaw.settings.lastLocalDetection = localDetection;
    saveStore();
    res.json({
      ok: true,
      settings,
      brainStatus,
      localDetection,
      openclaw: store.openclaw,
      python: PYTHON_EXE
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message, openclaw: store.openclaw });
  }
});

app.post('/api/openclaw/local/detect', (req, res) => {
  try {
    const preferredInput = req.body?.preferredSettings && typeof req.body.preferredSettings === 'object'
      ? req.body.preferredSettings
      : (req.body || {});
    const localDetection = buildOpenClawLocalDetection(preferredInput);
    const settings = readOpenClawEnvConfig();
    const brainStatus = syncOpenClawBrainStatus(settings);
    if (!store.openclaw.settings || typeof store.openclaw.settings !== 'object') {
      store.openclaw.settings = { lastSavedAt: null, lastTestAt: null, lastConnectivityTest: null, lastLocalDetection: null, lastLocalConnect: null };
    }
    store.openclaw.settings.lastLocalDetection = localDetection;
    saveStore();
    res.json({
      ok: true,
      settings,
      brainStatus,
      localDetection,
      openclaw: store.openclaw,
      python: PYTHON_EXE
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message, openclaw: store.openclaw });
  }
});

app.post('/api/openclaw/local/connect', async (req, res) => {
  try {
    const preferredInput = req.body?.preferredSettings && typeof req.body.preferredSettings === 'object'
      ? req.body.preferredSettings
      : (req.body || {});
    const localDetection = buildOpenClawLocalDetection(preferredInput);
    const mergedSettings = mergeOpenClawSettingsInput(
      localDetection.currentSettings || readOpenClawEnvConfig(),
      localDetection.recommendedSettings || {}
    );
    const settings = persistOpenClawEnvConfig(mergedSettings);
    if (!store.openclaw.settings || typeof store.openclaw.settings !== 'object') {
      store.openclaw.settings = { lastSavedAt: null, lastTestAt: null, lastConnectivityTest: null, lastLocalDetection: null, lastLocalConnect: null };
    }
    store.openclaw.settings.lastSavedAt = new Date().toISOString();
    store.openclaw.settings.lastLocalDetection = localDetection;
    store.openclaw.mcpStatus = null;
    store.openclaw.ops = { lastHealthAt: null, lastHealth: null };
    const connectivity = await runOpenClawConnectivityTest({ source: 'local_connect' });
    const status = await refreshOpenClawStatusSnapshot({ force: true });
    const health = await refreshOpenClawOpsHealth({ force: true });
    const brainStatus = syncOpenClawBrainStatus(settings);
    const localConnect = buildOpenClawLocalAccessReport({
      detection: localDetection,
      settings,
      status,
      connectivity,
      health
    });
    store.openclaw.settings.lastLocalConnect = localConnect;
    saveStore();
    res.json({
      ok: true,
      settings,
      localDetection,
      localConnect,
      connectivity,
      status,
      health,
      brainStatus,
      openclaw: store.openclaw,
      python: PYTHON_EXE
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message, openclaw: store.openclaw });
  }
});

app.post('/api/openclaw/settings', async (req, res) => {
  try {
    const settings = persistOpenClawEnvConfig(req.body || {});
    if (!store.openclaw.settings || typeof store.openclaw.settings !== 'object') {
      store.openclaw.settings = { lastSavedAt: null, lastTestAt: null, lastConnectivityTest: null, lastLocalDetection: null, lastLocalConnect: null };
    }
    store.openclaw.settings.lastSavedAt = new Date().toISOString();
    store.openclaw.mcpStatus = null;
    store.openclaw.ops = { lastHealthAt: null, lastHealth: null };
    const connectivity = await runOpenClawConnectivityTest({ source: 'settings_save' });
    const status = await refreshOpenClawStatusSnapshot({ force: true });
    const health = await refreshOpenClawOpsHealth({ force: true });
    const brainStatus = syncOpenClawBrainStatus(settings);
    saveStore();
    res.json({
      ok: true,
      settings,
      connectivity,
      status,
      health,
      brainStatus,
      openclaw: store.openclaw,
      python: PYTHON_EXE
    });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message, openclaw: store.openclaw });
  }
});

app.post('/api/openclaw/settings/test', async (req, res) => {
  try {
    const settings = readOpenClawEnvConfig();
    applyOpenClawEnvToProcess(settings);
    const connectivity = await runOpenClawConnectivityTest({ source: 'settings_retest' });
    const status = await refreshOpenClawStatusSnapshot({ force: true });
    const health = await refreshOpenClawOpsHealth({ force: true });
    const brainStatus = syncOpenClawBrainStatus(settings);
    saveStore();
    res.json({
      ok: true,
      settings,
      connectivity,
      status,
      health,
      brainStatus,
      openclaw: store.openclaw,
      python: PYTHON_EXE
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message, openclaw: store.openclaw });
  }
});

app.get('/api/openclaw/brain/status', (req, res) => {
  try {
    const settings = readOpenClawEnvConfig();
    applyOpenClawEnvToProcess(settings);
    const brainStatus = syncOpenClawBrainStatus(settings);
    saveStore();
    res.json({
      ok: true,
      settings,
      brainStatus,
      openclaw: store.openclaw,
      python: PYTHON_EXE
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message, openclaw: store.openclaw });
  }
});

app.get('/api/openclaw/brain/memory', (req, res) => {
  try {
    const memory = ensureOpenClawBrainMemory();
    const riskState = ensureOpenClawBrainRiskState();
    const selfScore = buildBrainSelfScore();
    res.json({
      ok: true,
      memory: {
        shortTerm: memory.shortTerm || [],
        longTerm: (memory.longTerm || []).slice(0, 20),
        beliefs: memory.beliefs || {},
        contradictions: memory.contradictions || [],
        decisionCount: memory.decisionCount || 0
      },
      riskState, selfScore
    });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ── Crawler API ───────────────────────────────────────────────
app.get('/api/crawler/status', (req, res) => {
  try {
    const caches = readAllCrawlerCaches();
    const sources = {};
    for (const [key, data] of Object.entries(caches)) {
      if (key === 'schedulerStatus') continue;
      sources[key] = {
        ok: data?.ok ?? false,
        updatedAt: data?.updated_at || null,
        stale: data?._stale ?? true,
        ageMinutes: data?._ageMinutes ?? null
      };
    }
    res.json({
      ok: true,
      sources,
      scheduler: caches.schedulerStatus || null
    });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.post('/api/crawler/trigger', async (req, res) => {
  const crawler = String(req.body?.crawler || 'all').trim();
  const scriptMap = {
    policy: 'policy_crawler.py',
    market: 'market_data_crawler.py',
    all: 'crawler_scheduler.py'
  };
  const script = scriptMap[crawler] || scriptMap.all;
  const scriptPath = path.join(__dirname, 'scripts', 'crawlers', script);
  if (!fs.existsSync(scriptPath)) {
    return res.status(404).json({ ok: false, error: `Script not found: ${script}` });
  }
  try {
    const { execFile } = require('child_process');
    const pythonExe = PYTHON_EXE || 'python';
    const child = execFile(pythonExe, [scriptPath], { timeout: 120000 }, (err, stdout, stderr) => {
      // Background, no response needed
    });
    res.json({ ok: true, detail: `Triggered ${script} with ${pythonExe}`, pid: child.pid });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.get('/api/crawler/data/:source', (req, res) => {
  const fileMap = {
    policy: 'policy_news.json',
    announcements: 'announcements.json',
    capital_flow: 'capital_flow.json',
    macro: 'macro_data.json',
    sentiment: 'market_sentiment.json'
  };
  const filename = fileMap[req.params.source];
  if (!filename) return res.status(404).json({ ok: false, error: 'Unknown source' });
  const data = readCrawlerCache(filename);
  if (!data) return res.json({ ok: false, error: 'No cached data' });
  res.json({ ok: true, data });
});

// ── Team Discussion API ───────────────────────────────────────
const knowledgeBase = require('./lib/knowledge-base').createKnowledgeBase(dataRoot);
const teamDiscuss = require('./lib/team-discuss').createTeamDiscuss(dataRoot, knowledgeBase);

// LLM caller for team discussions (reuses brain provider — same pattern as AI Chat)
async function teamLlmCaller(systemPrompt, userContent) {
  const settings = normalizeOpenClawSettingsInput(mergeOpenClawSettingsInput(readOpenClawEnvConfig(), {}));
  const provider = resolveOpenClawBrainProvider(settings);
  if (!provider?.baseUrl || !provider?.apiKey) {
    return '📊 分析失败: AI provider 未配置。请在 AI 指挥中心配置 DeepSeek API。';
  }
  let apiUrl = provider.baseUrl.replace(/\/+$/, '');
  if (!apiUrl.endsWith('/v1')) apiUrl += '/v1';

  const messages = [{ role: 'system', content: systemPrompt }, { role: 'user', content: userContent }];
  const payload = {
    model: provider.model || 'deepseek-chat',
    messages,
    temperature: 0.3,
    max_tokens: 2000,
    stream: false
  };

  try {
    const res = await fetch(`${apiUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${provider.apiKey}` },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(90000)
    });
    const data = await res.json();
    return data?.choices?.[0]?.message?.content || '(AI 未返回有效回复)';
  } catch (e) {
    console.log(`[TeamLLM] Error: ${e.message}`);
    return `📊 分析失败: ${e.message}`;
  }
}

app.get('/api/team/roles', (req, res) => {
  const roles = Object.values(teamDiscuss.TEAM_ROLES).map(r => ({
    id: r.id, name: r.name, emoji: r.emoji, color: r.color
  }));
  res.json({ ok: true, roles });
});

app.get('/api/team/discussions', (req, res) => {
  try {
    const list = teamDiscuss.listDiscussions(Number(req.query.limit || 20));
    res.json({ ok: true, discussions: list });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.get('/api/team/discussion/:id', (req, res) => {
  try {
    const detail = teamDiscuss.getDiscussionDetail(req.params.id);
    if (!detail) return res.status(404).json({ ok: false, error: 'Not found' });
    // Enrich messages with role info
    detail.messages = (detail.messages || []).map(m => {
      const role = teamDiscuss.TEAM_ROLES[m.agent_id] || {};
      return { ...m, emoji: role.emoji || '💬', agentName: role.name || m.agent_id, color: role.color || '#888' };
    });
    res.json({ ok: true, discussion: detail });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.post('/api/team/discuss', async (req, res) => {
  const topic = String(req.body?.topic || '').trim();
  if (!topic) return res.status(400).json({ ok: false, error: '需要讨论议题' });
  try {
    // Build context from current market data + crawler data
    const mode = normalizeMarketMode(req.body?.mode || store.marketHub?.activeMode || 'cn');
    const marketHub = getMarketHubModeCache(mode);
    const env = buildOpenClawBrainEnvironment(mode, marketHub || null);
    const caches = readAllCrawlerCaches();
    const paper = await calcMarketHubPaperSummary(mode).catch(() => null);
    const learnings = teamDiscuss.getRecentLearningsForContext(5);

    const contextData = {
      market: {
        regime: env.regime, delta: env.combinedDelta, summary: env.summary,
        cards: (marketHub?.snapshot?.cards || []).slice(0, 5)
      },
      policyNews: caches.policyNews ? Object.values(caches.policyNews.sources || {}).flat().filter(i => !i.error).slice(0, 8).map(i => i.title) : [],
      capitalFlow: caches.capitalFlow?.sector_flow?.slice(0, 5) || [],
      northBound: caches.capitalFlow?.north_bound || null,
      macro: { cpi: caches.macroData?.cpi, pmi: caches.macroData?.pmi, shibor: caches.macroData?.shibor },
      sentiment: { limitUp: caches.sentiment?.limit_up, limitDown: caches.sentiment?.limit_down },
      portfolio: paper ? { cash: paper.cash, equity: paper.equity, positions: paper.positions?.length } : null,
      pastLearnings: learnings
    };

    const disc = teamDiscuss.createDiscussion(topic, contextData);

    // Run discussion asynchronously, stream results via polling
    res.json({ ok: true, discussionId: disc.id, status: 'started', message: '讨论已创建，AI团队正在分析中...' });

    // Run in background
    teamDiscuss.runFullDiscussion(disc.id, topic, contextData, teamLlmCaller).catch(e => {
      console.log(`[TeamDiscuss] Error: ${e.message}`);
    });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.post('/api/team/human-input', async (req, res) => {
  const id = String(req.body?.discussionId || '').trim();
  const message = String(req.body?.message || '').trim();
  if (!id || !message) return res.status(400).json({ ok: false, error: '需要 discussionId 和 message' });
  try {
    res.json({ ok: true, status: 'processing', message: '人工意见已提交，团队正在重新讨论...' });
    teamDiscuss.humanIntervene(id, message, teamLlmCaller).catch(e => {
      console.log(`[TeamDiscuss] Human intervene error: ${e.message}`);
    });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.post('/api/team/execute', async (req, res) => {
  const id = String(req.body?.discussionId || '').trim();
  if (!id) return res.status(400).json({ ok: false, error: '需要 discussionId' });
  try {
    const detail = teamDiscuss.getDiscussionDetail(id);
    if (!detail) return res.status(404).json({ ok: false, error: 'Not found' });
    const pendingDec = (detail.decisions || []).find(d => d.status === 'pending');
    if (!pendingDec) return res.json({ ok: false, error: '无待执行决议' });
    const actions = JSON.parse(pendingDec.action_plan || '[]');
    const results = [];
    for (const action of actions.slice(0, 5)) {
      try {
        const context = await buildOpenClawBrainContext({ mode: 'cn' });
        const result = await executeOpenClawBrainAction(action, context);
        results.push({ action: action.name, ok: true, detail: result.detail || 'ok' });
      } catch (e) { results.push({ action: action.name, ok: false, error: e.message }); }
    }
    teamDiscuss.saveExecutionResult(id, results);
    saveStore();
    res.json({ ok: true, results });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.get('/api/team/learnings', (req, res) => {
  try {
    const list = teamDiscuss.getLearnings(Number(req.query.limit || 50), req.query.category || null);
    res.json({ ok: true, learnings: list });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ── Knowledge Base API ────────────────────────────────────────

app.get('/api/kb/overview', (req, res) => {
  try { res.json({ ok: true, ...knowledgeBase.getKbOverview() }); }
  catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.get('/api/kb/search', (req, res) => {
  try {
    const articles = knowledgeBase.searchArticles(req.query.q || '', {
      module: req.query.module || null,
      limit: Number(req.query.limit || 20),
      minScore: Number(req.query.minScore || 0)
    });
    res.json({ ok: true, articles, total: articles.length });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.get('/api/kb/modules', (req, res) => {
  try { res.json({ ok: true, modules: knowledgeBase.getModuleStats(), definitions: knowledgeBase.KB_MODULES }); }
  catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.get('/api/kb/high-impact', (req, res) => {
  try { res.json({ ok: true, articles: knowledgeBase.getHighImpactArticles(Number(req.query.limit || 15)) }); }
  catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.get('/api/kb/thinking', (req, res) => {
  try {
    if (req.query.sessionType && req.query.sessionId) {
      res.json({ ok: true, chain: knowledgeBase.getThinkingChain(req.query.sessionType, req.query.sessionId) });
    } else {
      res.json({ ok: true, recent: knowledgeBase.getRecentThinking(Number(req.query.limit || 20)) });
    }
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.post('/api/kb/add', (req, res) => {
  try {
    const r = knowledgeBase.addArticle(req.body);
    res.json({ ok: true, ...r });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.post('/api/kb/ingest-now', (req, res) => {
  try {
    const caches = readAllCrawlerCaches();
    const result = knowledgeBase.ingestCrawlerData(caches);
    knowledgeBase.cleanupExpired();
    res.json({ ok: true, ...result });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.post('/api/kb/thinking', (req, res) => {
  try {
    knowledgeBase.addThinking(req.body);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.post('/api/kb/cleanup', (req, res) => {
  try { res.json({ ok: true, ...knowledgeBase.cleanupExpired() }); }
  catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ── AI Chat (User ↔ Brain Direct Conversation) ────────────────
const _aiChatHistory = new Map(); // sessionId → [{role, content}]

app.post('/api/ai/chat', async (req, res) => {
  try {
    const { message, sessionId = 'default', clearHistory } = req.body;
    if (clearHistory) { _aiChatHistory.delete(sessionId); return res.json({ ok: true, cleared: true }); }
    if (!message) return res.status(400).json({ ok: false, error: 'message is required' });

    // Build context
    const caches = readAllCrawlerCaches();
    let contextSummary = '';
    try {
      if (caches.policyNews?.sources) {
        const headlines = [];
        for (const [, items] of Object.entries(caches.policyNews.sources)) {
          for (const it of (items || []).slice(0, 3).filter(i => !i.error)) { headlines.push(it.title); }
        }
        if (headlines.length) contextSummary += `\n最新新闻: ${headlines.slice(0, 8).join(' | ')}`;
      }
      if (caches.sentiment) contextSummary += `\n市场情绪: 涨停${caches.sentiment.limit_up||0}家 跌停${caches.sentiment.limit_down||0}家 温度${caches.sentiment.market_temperature||50}`;
      if (caches.capitalFlow?.north_bound) contextSummary += `\n北向资金: ${caches.capitalFlow.north_bound.trend === 'inflow' ? '净流入' : '净流出'} ${caches.capitalFlow.north_bound.latest_yi||''}亿`;
      const hiArticles = knowledgeBase.getHighImpactArticles(3);
      if (hiArticles.length) contextSummary += `\n知识库高影响: ${hiArticles.map(a => a.title).join(' | ')}`;
    } catch {}

    const systemPrompt = `你是皮皮虾终端的AI核心助手。你拥有亚太股票市场的实时数据和分析能力。
你的职责:
1. 回答用户关于市场、策略、股票的任何问题
2. 提供专业的投资分析和建议
3. 解读市场数据、政策和趋势
4. 协助用户制定投资计划和风控策略
5. 可以指挥系统执行各种操作

当前市场数据摘要:${contextSummary || '(暂无)'}
当前时间: ${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}

回答要简洁专业,重点突出。如涉及具体操作建议,需说明风险。`;

    // Get/create history
    if (!_aiChatHistory.has(sessionId)) _aiChatHistory.set(sessionId, []);
    const history = _aiChatHistory.get(sessionId);
    history.push({ role: 'user', content: message });

    // Keep last 20 messages to avoid token overflow
    const recentHistory = history.slice(-20);

    // Call LLM
    const settings = normalizeOpenClawSettingsInput(mergeOpenClawSettingsInput(readOpenClawEnvConfig(), {}));
    const provider = resolveOpenClawBrainProvider(settings);
    if (!provider?.baseUrl || !provider?.apiKey) {
      return res.status(500).json({ ok: false, error: 'AI provider not configured' });
    }
    let apiUrl = provider.baseUrl.replace(/\/+$/, '');
    if (!apiUrl.endsWith('/v1')) apiUrl += '/v1';

    const payload = {
      model: provider.model || 'deepseek-chat',
      messages: [{ role: 'system', content: systemPrompt }, ...recentHistory],
      temperature: 0.7, max_tokens: 2000, stream: false
    };

    const llmRes = await fetch(`${apiUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${provider.apiKey}` },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(60000)
    });
    const llmData = await llmRes.json();
    const reply = llmData?.choices?.[0]?.message?.content || '(AI 未返回有效回复)';

    history.push({ role: 'assistant', content: reply });

    // Store to KB thinking chain
    try {
      knowledgeBase.addThinking({
        sessionType: 'chat', sessionId,
        stepIndex: Math.floor(history.length / 2),
        agentId: 'brain', thinkingType: 'reasoning',
        content: `Q: ${message.slice(0, 200)}\nA: ${reply.slice(0, 300)}`,
        result: reply.slice(0, 100)
      });
    } catch {}

    res.json({ ok: true, reply, historyLength: history.length });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get('/api/ai/chat/history', (req, res) => {
  const sessionId = req.query.sessionId || 'default';
  const history = _aiChatHistory.get(sessionId) || [];
  res.json({ ok: true, history, sessionId });
});

// Auto-ingest crawler data into KB every 15 minutes
setInterval(() => {
  try {
    const caches = readAllCrawlerCaches();
    const hasFresh = Object.values(caches).some(c => c && !c._stale);
    if (hasFresh) {
      const r = knowledgeBase.ingestCrawlerData(caches);
      if (r.added > 0) console.log(`[KB] Ingested ${r.added} articles, ${r.duplicates} dupes`);
      knowledgeBase.cleanupExpired();
    }
  } catch (e) { console.log(`[KB] Ingest error: ${e.message}`); }
}, 15 * 60 * 1000);

// Initial KB ingest on startup (after 30s to let crawlers populate)
if (require.main === module && process.env.APAC_LEGACY_BACKGROUND === '1') setTimeout(() => {
  try {
    const caches = readAllCrawlerCaches();
    const r = knowledgeBase.ingestCrawlerData(caches);
    console.log(`[KB] Initial ingest: ${r.added} added, ${r.duplicates} dupes`);
  } catch {}
}, 30000);

app.post('/api/openclaw/brain/test', async (req, res) => {
  try {
    const settings = normalizeOpenClawSettingsInput(mergeOpenClawSettingsInput(readOpenClawEnvConfig(), req.body || {}));
    const providerCheck = await testOpenClawBrainProvider(settings).catch(error => ({
      ok: false,
      provider: normalizeOpenClawBrainProvider(settings.brainProvider || 'mock'),
      detail: error.message
    }));
    const brainStatus = syncOpenClawBrainStatus(settings, providerCheck);
    saveStore();
    res.json({
      ok: true,
      settings,
      providerCheck,
      brainStatus,
      openclaw: store.openclaw,
      python: PYTHON_EXE
    });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message, openclaw: store.openclaw });
  }
});

app.post('/api/openclaw/brain/run', async (req, res) => {
  try {
    const decision = await runOpenClawBrainDecision(req.body || {});
    const brainStatus = syncOpenClawBrainStatus(readOpenClawEnvConfig());
    saveStore();
    res.json({
      ok: true,
      decision,
      brainStatus,
      openclaw: store.openclaw,
      python: PYTHON_EXE
    });
  } catch (e) {
    store.openclaw.brain.lastError = e.message;
    saveStore();
    res.status(500).json({ ok: false, error: e.message, openclaw: store.openclaw });
  }
});

app.get('/api/openclaw/brain/detect-local', async (req, res) => {
  try {
    const localModelDetection = await detectLocalOpenClawBrainProviders();
    store.openclaw.brain.lastLocalDetection = localModelDetection;
    saveStore();
    res.json({
      ok: true,
      localModelDetection,
      settings: readOpenClawEnvConfig(),
      brainStatus: syncOpenClawBrainStatus(readOpenClawEnvConfig()),
      openclaw: store.openclaw,
      python: PYTHON_EXE
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message, openclaw: store.openclaw });
  }
});

app.post('/api/openclaw/brain/detect-local', async (req, res) => {
  try {
    const localModelDetection = await detectLocalOpenClawBrainProviders();
    store.openclaw.brain.lastLocalDetection = localModelDetection;
    saveStore();
    res.json({
      ok: true,
      localModelDetection,
      settings: readOpenClawEnvConfig(),
      brainStatus: syncOpenClawBrainStatus(readOpenClawEnvConfig()),
      openclaw: store.openclaw,
      python: PYTHON_EXE
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message, openclaw: store.openclaw });
  }
});

app.post('/api/openclaw/brain/connect-local', async (req, res) => {
  try {
    const detection = await detectLocalOpenClawBrainProviders();
    store.openclaw.brain.lastLocalDetection = detection;
    if (!detection.best || !detection.suggestedSettings) {
      saveStore();
      return res.status(400).json({ ok: false, error: '未识别到本机模型服务（Ollama / OpenAI-compatible）', localModelDetection: detection, openclaw: store.openclaw });
    }
    const settings = persistOpenClawEnvConfig(mergeOpenClawSettingsInput(readOpenClawEnvConfig(), {
      ...(req.body || {}),
      ...detection.suggestedSettings
    }));
    const providerCheck = await testOpenClawBrainProvider(settings).catch(error => ({
      ok: false,
      provider: settings.brainProvider,
      detail: error.message
    }));
    const brainStatus = syncOpenClawBrainStatus(settings, providerCheck);
    const localModelConnect = buildOpenClawBrainLocalAccessReport({
      detection,
      settings,
      providerCheck,
      brainStatus
    });
    store.openclaw.brain.lastLocalConnect = localModelConnect;
    saveStore();
    res.json({
      ok: true,
      settings,
      localModelDetection: detection,
      localModelConnect,
      providerCheck,
      brainStatus,
      openclaw: store.openclaw,
      python: PYTHON_EXE
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message, openclaw: store.openclaw });
  }
});

app.get('/api/openclaw/brain/autopilot', (req, res) => {
  try {
    res.json({
      ok: true,
      autopilot: buildOpenClawBrainAutopilotStatus(),
      openclaw: store.openclaw,
      python: PYTHON_EXE
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message, openclaw: store.openclaw });
  }
});

app.post('/api/openclaw/brain/autopilot', (req, res) => {
  try {
    const autopilot = saveOpenClawBrainAutopilotConfig(req.body || {});
    res.json({
      ok: true,
      autopilot,
      openclaw: store.openclaw,
      python: PYTHON_EXE
    });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message, openclaw: store.openclaw });
  }
});

app.post('/api/openclaw/brain/autopilot/run', async (req, res) => {
  try {
    if (req.body && typeof req.body === 'object' && Object.keys(req.body).length) {
      saveOpenClawBrainAutopilotConfig(req.body);
    }
    const result = await runOpenClawBrainAutopilotTick({ force: true, trigger: 'manual-autopilot' });
    const brainStatus = syncOpenClawBrainStatus(readOpenClawEnvConfig());
    saveStore();
    res.json({
      ok: true,
      decision: result.decision || null,
      autopilot: result.autopilot || buildOpenClawBrainAutopilotStatus(),
      brainStatus,
      openclaw: store.openclaw,
      python: PYTHON_EXE
    });
  } catch (e) {
    store.openclaw.brain.autopilot.lastError = e.message;
    saveStore();
    res.status(500).json({ ok: false, error: e.message, openclaw: store.openclaw });
  }
});

app.post('/api/openclaw/brain/autopilot/stop', (req, res) => {
  try {
    const autopilot = saveOpenClawBrainAutopilotConfig({ enabled: false });
    res.json({
      ok: true,
      autopilot,
      openclaw: store.openclaw,
      python: PYTHON_EXE
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message, openclaw: store.openclaw });
  }
});

app.get('/api/openclaw/agent/last', (req, res) => {
  res.json({
    ok: true,
    agent: store.openclaw?.agent?.lastResult || null,
    openclaw: store.openclaw
  });
});

app.post('/api/openclaw/agent/run', async (req, res) => {
  try {
    const task = String(req.body?.task || '').trim();
    if (!task) {
      return res.status(400).json({ ok: false, error: 'task 不能为空', openclaw: store.openclaw });
    }
    const agent = await runOpenClawAgentTask(task, req.body || {});
    res.json({
      ok: true,
      agent,
      overview: agent.overview || null,
      headlines: agent.headlines || null,
      package: agent.package || null,
      idea_review: agent.idea_review || null,
      quote: agent.quote || null,
      health: agent.health || store.openclaw?.ops?.lastHealth || null,
      openclaw: store.openclaw,
      python: PYTHON_EXE
    });
  } catch (e) {
    updateOpenClawBridge('agent_run', 'error', e.message);
    saveStore();
    const cached = store.openclaw?.agent?.lastResult || null;
    if (cached) {
      return res.json({
        ok: true,
        degraded: true,
        error: e.message,
        agent: cached,
        overview: cached.overview || null,
        headlines: cached.headlines || null,
        package: cached.package || null,
        idea_review: cached.idea_review || null,
        quote: cached.quote || null,
        health: cached.health || store.openclaw?.ops?.lastHealth || null,
        openclaw: store.openclaw,
        python: PYTHON_EXE
      });
    }
    res.status(500).json({ ok: false, error: e.message, openclaw: store.openclaw });
  }
});

app.get('/api/openclaw/ops/status', async (req, res) => {
  try {
    const health = await refreshOpenClawOpsHealth({ force: true });
    updateOpenClawBridge('ops_health', 'ok', null);
    saveStore();
    res.json({ ok: true, health, openclaw: store.openclaw });
  } catch (e) {
    updateOpenClawBridge('ops_health', 'error', e.message);
    saveStore();
    res.status(500).json({ ok: false, error: e.message, openclaw: store.openclaw });
  }
});

app.post('/api/openclaw/market/snapshot', async (req, res) => {
  try {
    const overview = await withTaskTimeout(
      () => refreshOpenClawMarketOverview({
        force: true,
        source: 'market_snapshot',
        body: req.body || {}
      }),
      45000,
      'openclaw_market_snapshot'
    );
    await refreshOpenClawOpsHealth({ force: true });
    res.json({
      ok: true,
      snapshot: overview.snapshot,
      overview,
      openclaw: store.openclaw
    });
  } catch (e) {
    let fallbackOverview = store.openclaw?.lastMarketOverview || null;
    if (!fallbackOverview?.snapshot) {
      const mode = normalizeMarketMode(store.marketHub?.activeMode || 'fusion');
      const cachedHub = getMarketHubModeCache(mode) || getMarketHubModeCache('fusion') || null;
      if (cachedHub?.snapshot?.cards?.length) {
        const quotes = (cachedHub.snapshot.cards || []).map(card => ({
          symbol: card.id || card.name,
          display_name: card.name || card.id || '-',
          price: Number(card.price || 0),
          change_pct: Number(card.change_pct || 0),
          source: card.market || 'market-hub-cache'
        }));
        fallbackOverview = {
          snapshot: {
            source: 'market-hub-cache',
            market_status: cachedHub?.snapshot?.market_status || '观察中',
            count: quotes.length,
            quotes
          },
          sectors: cachedHub?.sectors || [],
          trends: cachedHub?.trends || [],
          as_of: cachedHub?.updatedAt || new Date().toISOString()
        };
      }
    }
    if (fallbackOverview?.snapshot) {
      return res.json({
        ok: true,
        degraded: true,
        error: e.message,
        snapshot: fallbackOverview.snapshot,
        overview: {
          ...fallbackOverview,
          stale: true,
          staleReason: e.message
        },
        openclaw: store.openclaw
      });
    }
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get('/api/openclaw/stream', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });

  store.openclaw.stream.subscribers = Number(store.openclaw.stream.subscribers || 0) + 1;
  store.openclaw.stream.status = 'connected';
  saveStore();

  const send = () => {
    store.openclaw.stream.lastEventAt = new Date().toISOString();
    const payload = buildOpenClawStreamPayload();
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };

  send();
  const timer = setInterval(send, Number(store.openclaw.stream.intervalMs || OPENCLAW_STREAM_INTERVAL_MS));

  req.on('close', () => {
    clearInterval(timer);
    store.openclaw.stream.subscribers = Math.max(0, Number(store.openclaw.stream.subscribers || 1) - 1);
    store.openclaw.stream.status = store.openclaw.stream.subscribers > 0 ? 'connected' : 'idle';
    saveStore();
    res.end();
  });
});

app.post('/api/openclaw/news/headlines', async (req, res) => {
  try {
    const scan = await runOpenClawHeadlineScan({ body: req.body || {}, source: 'headlines' });
    res.json({ ok: true, headlines: scan.headlines, filings: scan.filings, openclaw: store.openclaw });
  } catch (e) {
    const cachedHeadlines = store.openclaw?.lastHeadlines || null;
    if (cachedHeadlines && typeof cachedHeadlines === 'object') {
      return res.json({
        ok: true,
        degraded: true,
        error: e.message,
        headlines: {
          ...cachedHeadlines,
          stale: true,
          staleReason: e.message
        },
        filings: { ok: false, stale: true, filings: [] },
        openclaw: store.openclaw
      });
    }
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post('/api/openclaw/report/close', async (req, res) => {
  try {
    const pkg = await runOpenClawClosePackage({
      force: true,
      source: 'manual',
      body: req.body || {}
    });
    res.json({ ok: true, package: pkg, openclaw: store.openclaw });
  } catch (e) {
    updateOpenClawBridge('close_package', 'error', e.message);
    saveStore();
    const cachedPkg = store.openclaw?.lastClosePackage || null;
    if (cachedPkg) {
      return res.json({
        ok: true,
        degraded: true,
        error: e.message,
        package: {
          ...cachedPkg,
          stale: true,
          staleReason: e.message
        },
        openclaw: store.openclaw
      });
    }
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get('/api/openclaw/report/last', (req, res) => {
  res.json({
    ok: true,
    openclaw: store.openclaw,
    package: store.openclaw.lastClosePackage || null
  });
});

app.get('/api/opinion', (req, res) => res.json({ ok: true, opinion }));
app.post('/api/opinion', (req, res) => {
  const text = String(req.body?.text || '').trim();
  const from = String(req.body?.from || 'assistant');
  if (!text) return res.status(400).json({ ok: false, error: 'empty text' });
  opinion = { text, from, time: new Date().toISOString() };
  res.json({ ok: true, opinion });
});

app.get('/api/notes', (req, res) => res.json({ ok: true, notes }));
app.post('/api/notes', async (req, res) => {
  const text = String(req.body?.text || '').trim();
  const from = String(req.body?.from || 'assistant');
  if (!text) return res.status(400).json({ ok: false, error: 'empty text' });
  const item = pushNote(text, from);
  let assistantItem = null;
  if (from === 'user') {
    const mode = normalizeMarketMode(req.body?.mode || store.marketHub?.activeMode || 'cn');
    try {
      const reply = await buildUserNoteReply(text, mode);
      if (reply) {
        assistantItem = pushNote(reply, 'assistant');
        opinion = { text: reply, from: 'assistant', time: new Date().toISOString() };
      }
    } catch (e) {
      assistantItem = pushNote(`【系统回应】已收到你的问题，但解析失败：${String(e?.message || e)}`, 'assistant');
    }
  }
  res.json({ ok: true, item, assistantItem });
});

app.get('/{*any}', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// fully automatic evolution loop
setInterval(() => {
  try {
    runAutoEvolution();
    saveStore();
  } catch {}
}, 30 * 60 * 1000);

// fully automatic simulation loop
setInterval(async () => {
  try {
    const activeMode = normalizeMarketMode(store.marketHub?.activeMode || 'cn');
    const auto = getLegacyModeWorkspace(activeMode).simulator?.auto || {};
    if (!auto.enabled) return;
    const lastRunAt = Date.parse(auto.lastRunAt || 0);
    const intervalMs = Math.max(1, Number(auto.intervalMin || 15)) * 60 * 1000;
    if (lastRunAt && (Date.now() - lastRunAt) < intervalMs) return;
    await runAutoSimTradeOnce(activeMode);
  } catch {}
}, 60 * 1000);

// daily close review + next-day plan loop
setInterval(async () => {
  try {
    const activeMode = normalizeMarketMode(store.marketHub?.activeMode || 'cn');
    await runCloseReviewAndPlan(activeMode, false);
  } catch {}
}, 5 * 60 * 1000);

// daily 09:00 morning brief loop
setInterval(async () => {
  try {
    const activeMode = normalizeMarketMode(store.marketHub?.activeMode || 'cn');
    await runMorningBrief(activeMode, false);
  } catch {}
}, 60 * 1000);

// daily 18:30 OpenClaw APAC close package loop
setInterval(async () => {
  try {
    await runOpenClawClosePackage({ force: false, source: 'auto-1830' });
  } catch (e) {
    try {
      updateOpenClawBridge('auto-1830', 'error', e.message);
      saveStore();
    } catch {}
  }
}, 60 * 1000);

// OpenClaw market overview refresh loop
setInterval(async () => {
  try {
    await refreshOpenClawMarketOverview({ force: false, source: 'telemetry' });
  } catch {}
}, 15 * 1000);

// OpenClaw ops health refresh loop
setInterval(async () => {
  try {
    await refreshOpenClawOpsHealth({ force: false });
  } catch {}
}, 10 * 1000);

// OpenClaw MCP status refresh loop
setInterval(async () => {
  try {
    await refreshOpenClawStatusSnapshot({ force: false });
  } catch {}
}, 30 * 1000);

// OpenClaw brain autopilot loop
setInterval(async () => {
  try {
    await runOpenClawBrainAutopilotTick({ force: false, trigger: 'scheduler' });
  } catch {}
}, 15 * 1000);

// hot quote refresh loop for active mode
setInterval(async () => {
  try {
    const activeMode = normalizeMarketMode(store.marketHub?.activeMode || 'fusion');
    await refreshRealtimeHotCache(activeMode, { force: false });
  } catch {}
}, 4 * 1000);

// market-hub rotating refresh loop
const marketHubRotation = ['fusion', 'cn', 'hk', 'jp', 'kr'];
let marketHubRotationIndex = 0;
setInterval(async () => {
  try {
    const mode = marketHubRotation[marketHubRotationIndex % marketHubRotation.length];
    marketHubRotationIndex += 1;
    await refreshMarketHubOverview(mode, { force: false, source: 'telemetry' });
  } catch {}
}, 8 * 1000);

// nightly concise market report loop
setInterval(async () => {
  try {
    await runNightlyMarketHubReport('fusion', false);
  } catch {}
}, 60 * 1000);

(async () => {
  if (require.main !== module) return;
  try { await refreshOpenClawStatusSnapshot({ force: true }); } catch {}
  try { await refreshOpenClawMarketOverview({ force: true, source: 'startup' }); } catch {}
  try { await refreshOpenClawOpsHealth({ force: true }); } catch {}
  try { await refreshRealtimeHotCache('fusion', { force: true }); } catch {}
  try { await refreshMarketHubOverview('fusion', { force: true, source: 'startup' }); } catch {}
})();

const parsedPort = Number.parseInt(String(process.env.PORT || '').trim(), 10);
const PORT = Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 3134;
const server = require.main === module ? app.listen(PORT, '127.0.0.1', () => {
  const addr = server.address();
  const port = addr && typeof addr === 'object' ? addr.port : PORT;
  console.log(`STOCK_DASHBOARD_PORT=${port}`);
  // Auto-start crawler daemon
  spawnCrawlerDaemon();
}) : null;

// ── Integrated Crawler Daemon ─────────────────────────────────
let _crawlerChild = null;
let _crawlerRestarts = 0;
const CRAWLER_MAX_RESTARTS = 5;
const CRAWLER_SCHEDULER_PATH = path.join(__dirname, 'scripts', 'crawlers', 'crawler_scheduler.py');

function spawnCrawlerDaemon() {
  if (!fs.existsSync(CRAWLER_SCHEDULER_PATH)) {
    console.log('[Crawler] scheduler not found, skipping');
    return;
  }
  const pythonExe = PYTHON_EXE || 'python';
  try {
    const { spawn } = require('child_process');
    _crawlerChild = spawn(pythonExe, [CRAWLER_SCHEDULER_PATH, 'daemon'], {
      cwd: __dirname,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONUNBUFFERED: '1' }
    });
    console.log(`[Crawler] daemon started (PID ${_crawlerChild.pid})`);

    _crawlerChild.stdout.on('data', d => {
      const line = d.toString().trim();
      if (line) console.log(`[Crawler] ${line}`);
    });
    _crawlerChild.stderr.on('data', d => {
      const line = d.toString().trim();
      if (line && !/DeprecationWarning|FutureWarning/.test(line)) {
        console.log(`[Crawler:err] ${line.slice(0, 200)}`);
      }
    });
    _crawlerChild.on('exit', (code) => {
      console.log(`[Crawler] daemon exited (code=${code})`);
      _crawlerChild = null;
      if (_crawlerRestarts < CRAWLER_MAX_RESTARTS) {
        _crawlerRestarts++;
        const delay = Math.min(5000 * _crawlerRestarts, 30000);
        console.log(`[Crawler] restarting in ${delay / 1000}s (attempt ${_crawlerRestarts}/${CRAWLER_MAX_RESTARTS})`);
        setTimeout(spawnCrawlerDaemon, delay);
      } else {
        console.log(`[Crawler] max restarts reached, giving up`);
      }
    });
  } catch (e) {
    console.log(`[Crawler] failed to start: ${e.message}`);
  }
}

function stopCrawlerDaemon() {
  if (_crawlerChild) {
    _crawlerRestarts = CRAWLER_MAX_RESTARTS; // Prevent restart
    try { _crawlerChild.kill('SIGTERM'); } catch {}
    _crawlerChild = null;
  }
}

// Graceful shutdown
if (require.main === module) {
  process.on('SIGINT', () => { stopCrawlerDaemon(); process.exit(0); });
  process.on('SIGTERM', () => { stopCrawlerDaemon(); process.exit(0); });
}
return { app:listener, fetchMarketHubSymbolQuote, fetchYahooChart, normalizeMarketMode,
  close() {
    allTickClosed = true;
    clearTimeout(allTickReconnect);
    clearInterval(allTickHub.heartbeat);
    try { allTickHub.socket?.close(); }
    finally { try { teamDiscuss.close(); } finally { knowledgeBase.close(); } }
  }
};
}
module.exports = { createLegacyApp };
if (require.main === module) createLegacyApp();
