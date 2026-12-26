'use strict';

// ─── AI Backtest & Learning ─────────────────────────────────────────────
// AI 回测评估 + 学习引擎，与人工回测完全隔离

const fs = require('fs');
const path = require('path');

const LEARNING_DIR = path.resolve(__dirname, '..', '..', 'data', 'ai-learning');

function ensureLearningDir() {
  try { fs.mkdirSync(LEARNING_DIR, { recursive: true }); } catch {}
}

function roundVal(v, d = 2) { const n = Number(v); return Number.isFinite(n) ? Number(n.toFixed(d)) : null; }
function toNum(v) { if (v == null || v === '') return null; const n = Number(v); return Number.isFinite(n) ? n : null; }

// ─── AI 决策记录集合 ──────────────────────────────────────────────────────
function collectAiDecisions(store = {}) {
  const decisions = [];

  // 1. Brain run history
  const brainHistory = store?.openclaw?.brain?.history || [];
  for (const entry of brainHistory) {
    if (!entry?.decision?.action) continue;
    decisions.push({
      id: `brain_${entry.timestamp || entry.runAt || Date.now()}`,
      source: 'brain',
      timestamp: entry.timestamp || entry.runAt || null,
      action: entry.decision.action,
      symbol: entry.decision.symbol || entry.decision.code || null,
      side: entry.decision.side || (entry.decision.action === 'paper_order' ? (entry.decision.params?.side || 'BUY') : null),
      mode: entry.decision.mode || entry.mode || 'cn',
      confidence: entry.decision.confidence || null,
      reasoning: entry.decision.reasoning || entry.decision.note || '',
      result: entry.result || null,
      rawDecision: entry.decision
    });
  }

  // 2. Paper trades with source='brain' or 'strategy-bridge' or 'autopilot'
  const modes = ['cn', 'hk', 'jp', 'kr', 'fusion'];
  for (const mode of modes) {
    const workspace = store?.marketHub?.modeWorkspaces?.[mode];
    if (!workspace?.simulator?.trades) continue;
    for (const trade of workspace.simulator.trades) {
      const source = String(trade?.source || '').toLowerCase();
      if (!['brain', 'autopilot', 'strategy-bridge', 'ai'].includes(source)) continue;
      decisions.push({
        id: `paper_${mode}_${trade.id || trade.time || Date.now()}`,
        source: 'paper_ai',
        timestamp: trade.time || trade.createdAt || null,
        action: 'paper_order',
        symbol: trade.symbol || trade.code || null,
        side: trade.side || 'BUY',
        mode,
        price: toNum(trade.price),
        shares: toNum(trade.shares),
        pnl: toNum(trade.pnl),
        returnPct: toNum(trade.returnPct),
        status: trade.status || 'executed',
        note: trade.note || '',
        rawTrade: trade
      });
    }
  }

  // Sort by timestamp
  decisions.sort((a, b) => {
    const ta = new Date(a.timestamp || 0).getTime();
    const tb = new Date(b.timestamp || 0).getTime();
    return ta - tb;
  });

  return decisions;
}

// ─── 评估 AI 历史表现 ────────────────────────────────────────────────────
function evaluateAiPerformance(store = {}) {
  const decisions = collectAiDecisions(store);
  if (!decisions.length) {
    return {
      ok: false,
      message: 'AI 尚无决策历史记录',
      totalDecisions: 0,
      trades: [],
      metrics: null
    };
  }

  const paperTrades = decisions.filter(d => d.source === 'paper_ai' && d.pnl != null);
  const brainActions = decisions.filter(d => d.source === 'brain');

  // Compute trade metrics
  const winTrades = paperTrades.filter(t => (t.pnl || 0) > 0);
  const loseTrades = paperTrades.filter(t => (t.pnl || 0) <= 0);
  const totalPnl = paperTrades.reduce((s, t) => s + (toNum(t.pnl) || 0), 0);
  const winRate = paperTrades.length > 0
    ? roundVal((winTrades.length / paperTrades.length) * 100, 1)
    : 0;
  const avgReturn = paperTrades.length > 0
    ? roundVal(paperTrades.reduce((s, t) => s + (toNum(t.returnPct) || 0), 0) / paperTrades.length, 2)
    : 0;

  // Action distribution
  const actionCounts = {};
  for (const d of brainActions) {
    const a = d.action || 'unknown';
    actionCounts[a] = (actionCounts[a] || 0) + 1;
  }

  // Symbol hit map
  const symbolMap = new Map();
  for (const t of paperTrades) {
    if (!t.symbol) continue;
    if (!symbolMap.has(t.symbol)) symbolMap.set(t.symbol, { wins: 0, losses: 0, totalPnl: 0 });
    const bucket = symbolMap.get(t.symbol);
    if ((t.pnl || 0) > 0) bucket.wins++;
    else bucket.losses++;
    bucket.totalPnl += toNum(t.pnl) || 0;
  }
  const symbolPerformance = Array.from(symbolMap.entries())
    .map(([symbol, v]) => ({
      symbol,
      wins: v.wins,
      losses: v.losses,
      totalPnl: roundVal(v.totalPnl, 2),
      winRate: roundVal((v.wins / (v.wins + v.losses)) * 100, 1)
    }))
    .sort((a, b) => (b.totalPnl || 0) - (a.totalPnl || 0));

  return {
    ok: true,
    totalDecisions: decisions.length,
    brainActionCount: brainActions.length,
    paperTradeCount: paperTrades.length,
    metrics: {
      totalPnl: roundVal(totalPnl, 2),
      winRate,
      avgReturn,
      winCount: winTrades.length,
      lossCount: loseTrades.length,
      bestTrade: paperTrades.length > 0
        ? paperTrades.reduce((best, t) => (toNum(t.returnPct) || 0) > (toNum(best.returnPct) || 0) ? t : best, paperTrades[0])
        : null,
      worstTrade: paperTrades.length > 0
        ? paperTrades.reduce((worst, t) => (toNum(t.returnPct) || 0) < (toNum(worst.returnPct) || 0) ? t : worst, paperTrades[0])
        : null
    },
    actionCounts,
    symbolPerformance: symbolPerformance.slice(0, 10),
    recentDecisions: decisions.slice(-20).reverse(),
    recentTrades: paperTrades.slice(-10).reverse()
  };
}

// ─── AI 学习引擎 ──────────────────────────────────────────────────────────
function extractLearningInsights(evaluation) {
  if (!evaluation?.ok) return [];

  const insights = [];
  const now = new Date().toISOString();
  const m = evaluation.metrics || {};

  // 1. Overall performance insight
  if (m.winRate != null) {
    insights.push({
      type: 'overall',
      timestamp: now,
      key: 'win_rate_trend',
      text: m.winRate >= 55
        ? `当前胜率 ${m.winRate}%，整体策略偏有效。保持当前频率和仓位风格。`
        : m.winRate >= 40
          ? `当前胜率 ${m.winRate}%，处于平衡区间。重点提升入场时机精度。`
          : `当前胜率 ${m.winRate}%，偏低。需重新审视选股逻辑或减少交易频次。`,
      severity: m.winRate >= 55 ? 'positive' : m.winRate >= 40 ? 'neutral' : 'negative'
    });
  }

  // 2. Symbol-specific insights
  for (const sp of (evaluation.symbolPerformance || []).slice(0, 5)) {
    if (sp.wins + sp.losses >= 2) {
      insights.push({
        type: 'symbol',
        timestamp: now,
        key: `symbol_${sp.symbol}`,
        text: sp.winRate >= 60
          ? `${sp.symbol} 历史操作 ${sp.wins}胜${sp.losses}负，是你的强项标的。`
          : `${sp.symbol} 历史操作 ${sp.wins}胜${sp.losses}负(胜率${sp.winRate}%)，考虑降低频率或仓位。`,
        severity: sp.winRate >= 60 ? 'positive' : 'negative'
      });
    }
  }

  // 3. Best/worst trade patterns
  if (m.bestTrade?.symbol) {
    insights.push({
      type: 'pattern',
      timestamp: now,
      key: 'best_trade',
      text: `最佳交易：${m.bestTrade.symbol} 收益 ${m.bestTrade.returnPct}%（${m.bestTrade.note || ''}）。分析入场逻辑并复制。`,
      severity: 'positive'
    });
  }
  if (m.worstTrade?.symbol) {
    insights.push({
      type: 'pattern',
      timestamp: now,
      key: 'worst_trade',
      text: `最差交易：${m.worstTrade.symbol} 亏损 ${m.worstTrade.returnPct}%（${m.worstTrade.note || ''}）。检查是否违反了止损纪律。`,
      severity: 'negative'
    });
  }

  // 4. Action frequency insight
  const topActions = Object.entries(evaluation.actionCounts || {})
    .sort(([, a], [, b]) => b - a)
    .slice(0, 3);
  if (topActions.length) {
    insights.push({
      type: 'behavior',
      timestamp: now,
      key: 'action_freq',
      text: `最常用动作：${topActions.map(([a, c]) => `${a}(${c}次)`).join('、')}。`,
      severity: 'neutral'
    });
  }

  return insights;
}

function loadLearningLibrary() {
  ensureLearningDir();
  const filePath = path.join(LEARNING_DIR, 'learning-library.json');
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }
  } catch {}
  return { insights: [], lastUpdated: null, version: 1 };
}

function saveLearningLibrary(library) {
  ensureLearningDir();
  const filePath = path.join(LEARNING_DIR, 'learning-library.json');
  library.lastUpdated = new Date().toISOString();
  fs.writeFileSync(filePath, JSON.stringify(library, null, 2), 'utf8');
}

function runAiLearning(store = {}) {
  const evaluation = evaluateAiPerformance(store);
  const newInsights = extractLearningInsights(evaluation);
  const library = loadLearningLibrary();

  // Merge — keep latest per key, cap at 50
  const keyMap = new Map(library.insights.map(i => [i.key, i]));
  for (const insight of newInsights) {
    keyMap.set(insight.key, insight);
  }
  library.insights = Array.from(keyMap.values())
    .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
    .slice(0, 50);

  saveLearningLibrary(library);

  return {
    ok: true,
    evaluation,
    newInsightsCount: newInsights.length,
    totalInsights: library.insights.length,
    lastUpdated: library.lastUpdated,
    insights: library.insights.slice(0, 15)
  };
}

// ─── 生成 AI Brain System Prompt 注入 ──────────────────────────────────
function buildLearningPromptInjection() {
  const library = loadLearningLibrary();
  if (!library.insights.length) return '';

  const positives = library.insights.filter(i => i.severity === 'positive').slice(0, 3);
  const negatives = library.insights.filter(i => i.severity === 'negative').slice(0, 3);
  const neutrals = library.insights.filter(i => i.severity === 'neutral').slice(0, 2);

  const lines = ['## 历史操作学习要点（基于回测评估自动生成）'];
  if (positives.length) {
    lines.push('### 成功模式');
    positives.forEach(i => lines.push(`- ${i.text}`));
  }
  if (negatives.length) {
    lines.push('### 需要改进');
    negatives.forEach(i => lines.push(`- ${i.text}`));
  }
  if (neutrals.length) {
    lines.push('### 参考信息');
    neutrals.forEach(i => lines.push(`- ${i.text}`));
  }
  lines.push(`\n> 更新于 ${library.lastUpdated || '未知'}`);
  return lines.join('\n');
}

// ─── 导出 ────────────────────────────────────────────────────────────────
module.exports = {
  collectAiDecisions,
  evaluateAiPerformance,
  extractLearningInsights,
  loadLearningLibrary,
  saveLearningLibrary,
  runAiLearning,
  buildLearningPromptInjection
};
