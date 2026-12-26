/**
 * 皮皮虾终端 — 本地知识库系统
 *
 * 功能:
 * - 爬虫数据自动入库，AI 分类 + 影响力评分
 * - 模块化存储: policy / market / macro / research / sentiment / custom
 * - TTL 保留: 高影响(8-10) 365天, 中(5-7) 90天, 低(1-4) 14天
 * - 全文搜索, 统计分析
 * - 思考链(Thinking Chain): 讨论/分析时的推理过程持久化
 */
'use strict';

const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

function createKnowledgeBase(dataRoot = process.env.APAC_DATA_DIR || path.join(__dirname,'..','data')) {
const KB_DB_PATH = path.join(dataRoot, 'knowledge_base.db');

let _kbDb = null;

function getKbDb() {
  if (_kbDb) return _kbDb;
  const dir = path.dirname(KB_DB_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  _kbDb = new Database(KB_DB_PATH);
  _kbDb.pragma('journal_mode = WAL');
  initKbSchema();
  return _kbDb;
}

function initKbSchema() {
  _kbDb.exec(`
    -- 知识条目
    CREATE TABLE IF NOT EXISTS kb_articles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      module TEXT NOT NULL DEFAULT 'general',
      category TEXT DEFAULT 'uncategorized',
      title TEXT NOT NULL,
      content TEXT,
      source TEXT,
      source_url TEXT,
      impact_score REAL DEFAULT 5.0,
      impact_level TEXT DEFAULT 'medium',
      tags TEXT,
      ai_summary TEXT,
      ai_analysis TEXT,
      expire_at TEXT,
      created_at TEXT,
      updated_at TEXT,
      access_count INTEGER DEFAULT 0
    );

    -- 思考链
    CREATE TABLE IF NOT EXISTS kb_thinking (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_type TEXT NOT NULL,
      session_id TEXT,
      step_index INTEGER DEFAULT 0,
      agent_id TEXT,
      thinking_type TEXT DEFAULT 'reasoning',
      content TEXT NOT NULL,
      formula TEXT,
      variables TEXT,
      result TEXT,
      confidence REAL,
      created_at TEXT
    );

    -- 知识统计
    CREATE TABLE IF NOT EXISTS kb_stats (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date TEXT,
      module TEXT,
      articles_added INTEGER DEFAULT 0,
      articles_expired INTEGER DEFAULT 0,
      avg_impact REAL DEFAULT 0,
      top_categories TEXT,
      created_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_kb_module ON kb_articles(module);
    CREATE INDEX IF NOT EXISTS idx_kb_impact ON kb_articles(impact_score DESC);
    CREATE INDEX IF NOT EXISTS idx_kb_expire ON kb_articles(expire_at);
    CREATE INDEX IF NOT EXISTS idx_kb_created ON kb_articles(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_think_session ON kb_thinking(session_type, session_id);
    CREATE INDEX IF NOT EXISTS idx_think_created ON kb_thinking(created_at DESC);
  `);
}

// ═══════════════ Module Definitions ═══════════════════════════

const KB_MODULES = {
  policy:    { label: '政策法规', icon: '🏛️', color: '#ef4444', ttlDays: { high: 365, medium: 90, low: 30 } },
  market:    { label: '市场动态', icon: '📊', color: '#3b82f6', ttlDays: { high: 180, medium: 30, low: 7 } },
  macro:     { label: '宏观经济', icon: '🌍', color: '#22c55e', ttlDays: { high: 365, medium: 120, low: 30 } },
  research:  { label: '研究报告', icon: '📋', color: '#8b5cf6', ttlDays: { high: 365, medium: 90, low: 14 } },
  sentiment: { label: '市场情绪', icon: '🌡️', color: '#f59e0b', ttlDays: { high: 30, medium: 7, low: 1 } },
  capital:   { label: '资金流向', icon: '💰', color: '#06b6d4', ttlDays: { high: 90, medium: 14, low: 3 } },
  announce:  { label: '公司公告', icon: '📢', color: '#ec4899', ttlDays: { high: 365, medium: 60, low: 14 } },
  custom:    { label: '自定义',   icon: '📌', color: '#64748b', ttlDays: { high: 365, medium: 90, low: 30 } },
};

// ═══════════════ Article CRUD ═════════════════════════════════

function calcExpireDate(module, impactScore) {
  const mod = KB_MODULES[module] || KB_MODULES.custom;
  let level = 'low';
  if (impactScore >= 8) level = 'high';
  else if (impactScore >= 5) level = 'medium';
  const days = mod.ttlDays[level];
  const d = new Date();
  d.setDate(d.getDate() + days);
  return { expireAt: d.toISOString(), level };
}

function addArticle(article) {
  const db = getKbDb();
  const score = Number(article.impact_score || 5);
  const { expireAt, level } = calcExpireDate(article.module || 'custom', score);
  const now = new Date().toISOString();

  // Dedup by title within same module (24h window)
  const existing = db.prepare(
    `SELECT id FROM kb_articles WHERE module = ? AND title = ? AND created_at > datetime('now', '-1 day')`
  ).get(article.module || 'custom', article.title);
  if (existing) return { id: existing.id, duplicate: true };

  const stmt = db.prepare(`
    INSERT INTO kb_articles (module, category, title, content, source, source_url,
      impact_score, impact_level, tags, ai_summary, ai_analysis, expire_at, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `);
  const r = stmt.run(
    article.module || 'custom', article.category || 'uncategorized',
    article.title, article.content || '', article.source || '', article.source_url || '',
    score, level, JSON.stringify(article.tags || []),
    article.ai_summary || '', article.ai_analysis || '',
    expireAt, now, now
  );
  return { id: r.lastInsertRowid, duplicate: false, level, expireAt };
}

function batchAddArticles(articles) {
  const db = getKbDb();
  const results = { added: 0, duplicates: 0, errors: 0 };
  const tx = db.transaction(() => {
    for (const a of articles) {
      try {
        const r = addArticle(a);
        if (r.duplicate) results.duplicates++;
        else results.added++;
      } catch { results.errors++; }
    }
  });
  tx();
  return results;
}

// ═══════════════ Crawl → KB Pipeline ══════════════════════════

function ingestCrawlerData(crawlerCaches, aiClassifier) {
  const articles = [];

  // Policy news
  if (crawlerCaches.policyNews?.sources) {
    for (const [src, items] of Object.entries(crawlerCaches.policyNews.sources)) {
      for (const item of (items || []).filter(i => !i.error)) {
        articles.push({
          module: 'policy', category: src,
          title: item.title, content: item.content || '',
          source: item.source || src,
          impact_score: item.level === 'urgent' ? 9 : item.level === 'important' ? 7 : 5,
          tags: item.tags || []
        });
      }
    }
  }

  // Announcements
  if (crawlerCaches.announcements?.items) {
    for (const item of crawlerCaches.announcements.items) {
      articles.push({
        module: 'announce', category: 'company',
        title: item.title, content: '',
        source: '东财公告', source_url: '',
        impact_score: item.important ? 8 : 5,
        tags: item.codes || []
      });
    }
  }

  // Research
  if (crawlerCaches.research?.items) {
    for (const item of crawlerCaches.research.items) {
      articles.push({
        module: 'research', category: item.industry || 'general',
        title: item.title, content: `机构:${item.org} 评级:${item.rating}`,
        source: item.org || '研报',
        impact_score: 6, tags: [item.stocks, item.industry].filter(Boolean)
      });
    }
  }

  // Macro
  if (crawlerCaches.macroData?.ok) {
    const m = crawlerCaches.macroData;
    if (m.cpi?.length) {
      const latest = m.cpi[m.cpi.length - 1];
      articles.push({ module: 'macro', category: 'CPI', title: `CPI ${latest.date}: ${latest.value}%`, impact_score: 7, source: 'AkShare' });
    }
    if (m.pmi?.length) {
      const latest = m.pmi[m.pmi.length - 1];
      articles.push({ module: 'macro', category: 'PMI', title: `PMI ${latest.date}: ${latest.value}`, impact_score: 7, source: 'AkShare' });
    }
  }

  // Sentiment
  if (crawlerCaches.sentiment) {
    const s = crawlerCaches.sentiment;
    if (s.limit_up > 0 || s.limit_down > 0) {
      articles.push({
        module: 'sentiment', category: 'daily',
        title: `涨停${s.limit_up}家 跌停${s.limit_down}家`,
        content: JSON.stringify((s.limit_up_leaders || []).slice(0, 5)),
        impact_score: s.limit_up > 50 || s.limit_down > 30 ? 8 : 5,
        source: 'AkShare'
      });
    }
  }

  // Capital flow
  if (crawlerCaches.capitalFlow?.ok) {
    const cf = crawlerCaches.capitalFlow;
    if (cf.north_bound?.trend) {
      articles.push({
        module: 'capital', category: 'northbound',
        title: `北向资金 ${cf.north_bound.trend === 'inflow' ? '净流入' : '净流出'} ${cf.north_bound.latest_yi || ''}亿`,
        content: JSON.stringify(cf.north_bound.recent || []),
        impact_score: 7, source: 'AkShare'
      });
    }
    // Concept flow (new in v3)
    for (const c of (cf.concept_flow || []).slice(0, 3)) {
      if (c.name && Math.abs(c.net_inflow_yi || 0) > 5) {
        articles.push({
          module: 'capital', category: 'concept',
          title: `概念板块 ${c.name} 主力${(c.net_inflow_yi || 0) > 0 ? '流入' : '流出'}${Math.abs(c.net_inflow_yi).toFixed(1)}亿`,
          impact_score: 6, source: 'AkShare'
        });
      }
    }
  }

  // Industry rotation (new in v3)
  if (crawlerCaches.industryRotation?.ok) {
    const ir = crawlerCaches.industryRotation;
    for (const h of (ir.hot_industries || []).slice(0, 3)) {
      articles.push({
        module: 'market', category: 'industry_hot',
        title: `领涨行业: ${h.name} ${h.change_pct > 0 ? '+' : ''}${(h.change_pct || 0).toFixed(2)}%`,
        impact_score: 6, source: 'AkShare', tags: ['行业轮动']
      });
    }
    for (const c of (ir.cold_industries || []).slice(0, 2)) {
      articles.push({
        module: 'market', category: 'industry_cold',
        title: `领跌行业: ${c.name} ${(c.change_pct || 0).toFixed(2)}%`,
        impact_score: 5, source: 'AkShare', tags: ['行业轮动']
      });
    }
  }

  // ETF tracking (new in v3)
  if (crawlerCaches.etfTracking?.ok) {
    for (const etf of (crawlerCaches.etfTracking.top_etfs || []).slice(0, 5)) {
      if (etf.name && Math.abs(etf.change_pct || 0) > 1) {
        articles.push({
          module: 'market', category: 'etf',
          title: `ETF ${etf.name}(${etf.code}) ${etf.change_pct > 0 ? '+' : ''}${(etf.change_pct || 0).toFixed(2)}%`,
          impact_score: Math.abs(etf.change_pct || 0) > 3 ? 7 : 5,
          source: 'AkShare', tags: ['ETF']
        });
      }
    }
  }

  // Dragon-tiger boards (new in v3)
  if (crawlerCaches.dragonTiger?.ok) {
    for (const dt of (crawlerCaches.dragonTiger.items || []).slice(0, 5)) {
      articles.push({
        module: 'market', category: 'dragon_tiger',
        title: `龙虎榜: ${dt.name}(${dt.code}) ${dt.reason || ''}`,
        content: `净买入: ${dt.net || 0}`,
        impact_score: 7, source: 'AkShare', tags: ['龙虎榜', dt.code]
      });
    }
  }

  return batchAddArticles(articles);
}

// ═══════════════ Cleanup (TTL) ═════════════════════════════════

function cleanupExpired() {
  const db = getKbDb();
  const now = new Date().toISOString();
  const result = db.prepare(`DELETE FROM kb_articles WHERE expire_at < ? AND impact_level != 'high'`).run(now);
  return { deleted: result.changes };
}

// ═══════════════ Thinking Chain ════════════════════════════════

function addThinking(entry) {
  const db = getKbDb();
  db.prepare(`
    INSERT INTO kb_thinking (session_type, session_id, step_index, agent_id, thinking_type, content, formula, variables, result, confidence, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)
  `).run(
    entry.sessionType || 'discussion',
    entry.sessionId || '',
    entry.stepIndex || 0,
    entry.agentId || 'system',
    entry.thinkingType || 'reasoning',
    entry.content,
    entry.formula || null,
    entry.variables ? JSON.stringify(entry.variables) : null,
    entry.result || null,
    entry.confidence || null,
    new Date().toISOString()
  );
}

function getThinkingChain(sessionType, sessionId) {
  const db = getKbDb();
  return db.prepare(`SELECT * FROM kb_thinking WHERE session_type = ? AND session_id = ? ORDER BY step_index, id`).all(sessionType, sessionId);
}

function getRecentThinking(limit = 20) {
  const db = getKbDb();
  return db.prepare(`SELECT * FROM kb_thinking ORDER BY created_at DESC LIMIT ?`).all(limit);
}

// ═══════════════ Queries ══════════════════════════════════════

function searchArticles(query, opts = {}) {
  const db = getKbDb();
  const module = opts.module;
  const limit = opts.limit || 20;
  const minScore = opts.minScore || 0;

  let sql = `SELECT * FROM kb_articles WHERE impact_score >= ?`;
  const params = [minScore];
  if (module) { sql += ` AND module = ?`; params.push(module); }
  if (query) { sql += ` AND (title LIKE ? OR content LIKE ? OR tags LIKE ?)`; params.push(`%${query}%`, `%${query}%`, `%${query}%`); }
  sql += ` ORDER BY impact_score DESC, created_at DESC LIMIT ?`;
  params.push(limit);

  return db.prepare(sql).all(...params);
}

function getModuleStats() {
  const db = getKbDb();
  const rows = db.prepare(`
    SELECT module,
      COUNT(*) as total,
      ROUND(AVG(impact_score),1) as avg_score,
      SUM(CASE WHEN impact_level='high' THEN 1 ELSE 0 END) as high_count,
      MAX(created_at) as latest
    FROM kb_articles GROUP BY module ORDER BY total DESC
  `).all();
  return rows.map(r => ({ ...r, ...KB_MODULES[r.module] }));
}

function getHighImpactArticles(limit = 10) {
  const db = getKbDb();
  return db.prepare(`SELECT * FROM kb_articles WHERE impact_score >= 8 ORDER BY created_at DESC LIMIT ?`).all(limit);
}

function getKbOverview() {
  const db = getKbDb();
  const total = db.prepare(`SELECT COUNT(*) as c FROM kb_articles`).get().c;
  const byLevel = db.prepare(`SELECT impact_level, COUNT(*) as c FROM kb_articles GROUP BY impact_level`).all();
  const modules = getModuleStats();
  const recentThinking = db.prepare(`SELECT COUNT(*) as c FROM kb_thinking WHERE created_at > datetime('now', '-1 day')`).get().c;
  return { total, byLevel, modules, recentThinking };
}

return {
  close() { _kbDb?.close(); _kbDb = null; },
  getKbDb, KB_MODULES,
  addArticle, batchAddArticles, ingestCrawlerData,
  cleanupExpired,
  addThinking, getThinkingChain, getRecentThinking,
  searchArticles, getModuleStats, getHighImpactArticles, getKbOverview
};
}
module.exports = { createKnowledgeBase, ...createKnowledgeBase() };
