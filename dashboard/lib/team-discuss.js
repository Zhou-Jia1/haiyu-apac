/**
 * 多智能体团队讨论引擎
 * - 6个角色: chief, strategist, risk_officer, macro_analyst, technical, quant
 * - 多轮讨论: 独立发言 → 交叉质疑 → 综合决议
 * - SQLite 存储: 讨论、发言、决议、学习
 */
'use strict';

const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const crypto = require('crypto');
function createTeamDiscuss(dataRoot = process.env.APAC_DATA_DIR || path.join(__dirname,'..','data'), knowledgeBase = require('./knowledge-base')) {
const DB_PATH = path.join(dataRoot, 'team_discuss.db');

// ═══════════════ Database ═══════════════════════════════════════

let _db = null;

function getDb() {
  if (_db) return _db;
  const dir = path.dirname(DB_PATH);
  if (!dir || !fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  _db = new Database(DB_PATH);
  _db.pragma('journal_mode = WAL');
  _db.pragma('foreign_keys = ON');
  initSchema();
  return _db;
}

function initSchema() {
  _db.exec(`
    CREATE TABLE IF NOT EXISTS discussions (
      id TEXT PRIMARY KEY,
      topic TEXT NOT NULL,
      status TEXT DEFAULT 'active',
      context_snapshot TEXT,
      created_at TEXT,
      concluded_at TEXT,
      final_decision TEXT,
      final_actions TEXT,
      human_notes TEXT,
      metadata TEXT
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      discussion_id TEXT REFERENCES discussions(id),
      round INTEGER DEFAULT 0,
      role TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      content TEXT NOT NULL,
      stance TEXT,
      confidence REAL,
      key_points TEXT,
      reply_to INTEGER,
      created_at TEXT
    );
    CREATE TABLE IF NOT EXISTS decisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      discussion_id TEXT REFERENCES discussions(id),
      action_plan TEXT,
      execution_result TEXT,
      pnl_result REAL,
      lesson_learned TEXT,
      status TEXT DEFAULT 'pending',
      created_at TEXT,
      executed_at TEXT
    );
    CREATE TABLE IF NOT EXISTS learnings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      discussion_id TEXT,
      decision_id INTEGER,
      category TEXT,
      insight TEXT,
      confidence REAL,
      applied_count INTEGER DEFAULT 0,
      created_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_msg_disc ON messages(discussion_id, round);
    CREATE INDEX IF NOT EXISTS idx_dec_disc ON decisions(discussion_id);
    CREATE INDEX IF NOT EXISTS idx_learn_cat ON learnings(category);
  `);
}

// ═══════════════ Agent Roles ═══════════════════════════════════

const TEAM_ROLES = {
  chief: {
    id: 'chief',
    name: '首席分析官',
    emoji: '🎯',
    color: '#FFD700',
    systemPrompt: `你是投资团队的首席分析官（CIO）。你的职责：
1. 主持讨论，综合各方观点，识别共识和分歧
2. 做出最终决策，给出明确的行动方案
3. 平衡进攻（收益）和防守（风险）

请用以下报告格式输出（不要输出JSON）：

📌 总体观点：[看多/看空/中性/观望]，置信度 X%
📋 综合分析：[综合各方观点的分析]
✅ 团队共识：[团队一致同意的观点]
❌ 主要分歧：[团队存在的分歧]
🎯 最终决定：[明确的投资决定]
📊 行动方案：
  1. [具体操作建议1]
  2. [具体操作建议2]
⚠️ 注意事项：[风险提示和注意事项]`
  },
  strategist: {
    id: 'strategist',
    name: '策略分析师',
    emoji: '📊',
    color: '#4FC3F7',
    systemPrompt: `你是投资团队的策略分析师。你专注于：
1. 识别市场中的投资机会和策略信号
2. 设计进出场策略，包括入场时机和目标价
3. 分析板块轮动和资金流向，寻找主线
4. 提出具体的标的建议和仓位建议

你的风格偏进攻，善于发现机会。但必须给出逻辑支撑。
请用以下报告格式输出（不要输出JSON）：

📌 观点立场：[看多/看空/中性]，置信度 X%
📊 策略分析：[详细的策略分析]
💡 投资机会：
  • [机会1]
  • [机会2]
⚠️ 主要风险：[风险提示]
🎯 操作建议：[具体建议，含仓位和价位]`
  },
  risk_officer: {
    id: 'risk_officer',
    name: '风控官',
    emoji: '🛡️',
    color: '#EF5350',
    systemPrompt: `你是投资团队的首席风控官（CRO）。你专注于：
1. 评估每个投资建议的风险敞口
2. 检查仓位集中度、最大回撤、止损纪律
3. 识别尾部风险和黑天鹅事件可能性
4. 对过于乐观的建议提出质疑和约束

你的风格偏保守，是团队的"刹车片"。宁可错过机会也不要承受过大风险。
请用以下报告格式输出（不要输出JSON）：

📌 风控立场：[看多/看空/中性/警戒]，置信度 X%
🛡️ 风险评估：[对当前方案的风险分析]
⚠️ 风险警告：
  • [警告1]
  • [警告2]
💰 仓位建议：最大仓位不超过 X%
🛑 止损设置：[止损建议]
📋 风控结论：[总结性风控意见]`
  },
  macro_analyst: {
    id: 'macro_analyst',
    name: '宏观经济师',
    emoji: '🌍',
    color: '#66BB6A',
    systemPrompt: `你是投资团队的宏观经济师。你专注于：
1. 解读宏观经济数据（CPI、PMI、利率、M2等）对市场的影响
2. 分析政策动向（财政政策、货币政策、产业政策）
3. 判断经济周期位置和市场大方向
4. 关注国际环境（中美关系、美联储、地缘政治）

你看问题的时间维度最长，关注中长期趋势而非短期波动。
请用以下报告格式输出（不要输出JSON）：

📌 宏观立场：[看多/看空/中性]，置信度 X%
🌍 宏观判断：[宏观经济形势分析]
🏛️ 政策影响：[相关政策及其影响分析]
📈 经济周期：[当前周期位置判断]
🔑 关键因素：
  • [因素1]
  • [因素2]
📋 宏观结论：[总结性判断]`
  },
  technical: {
    id: 'technical',
    name: '技术分析师',
    emoji: '📈',
    color: '#AB47BC',
    systemPrompt: `你是投资团队的技术分析师。你专注于：
1. K线形态分析（双底、头肩、突破等）
2. 技术指标信号（MACD、RSI、布林带、均线系统）
3. 支撑位和阻力位判断
4. 成交量分析和量价关系
5. 最佳入场时机和短期走势预判

你关注图表和数据，用技术语言表达。时间维度偏短期。
请用以下报告格式输出（不要输出JSON）：

📌 技术立场：[看多/看空/中性]，置信度 X%
📈 形态分析：[K线形态和趋势描述]
📊 指标信号：[关键技术指标分析]
⬇️ 支撑位：[关键支撑价位]
⬆️ 阻力位：[关键阻力价位]
⏰ 时机判断：[入场/出场时机建议]
📋 技术结论：[总结]`
  },
  quant: {
    id: 'quant',
    name: '量化工程师',
    emoji: '🤖',
    color: '#FF7043',
    systemPrompt: `你是投资团队的量化工程师。你专注于：
1. 用数据和统计方法验证其他人的主观判断
2. 回测策略的历史表现，给出胜率和期望
3. 计算风险指标（夏普比率、最大回撤、波动率）
4. 识别认知偏差和逻辑谬误
5. 提出可量化的交易规则

你是团队的"证伪者"，对所有观点保持怀疑，只相信数据。
请用以下报告格式输出（不要输出JSON）：

📌 量化立场：[看多/看空/中性]，置信度 X%
📐 数据分析：[关键数据和统计分析]
🔬 回测建议：[可以回测验证的策略建议]
📊 量化指标：[夏普比率/回撤/波动率等]
⚠️ 偏差警告：[团队讨论中可能存在的认知偏差]
📋 量化结论：[基于数据的结论]`
  }
};

const DISCUSSION_AGENTS = ['strategist', 'risk_officer', 'macro_analyst', 'technical', 'quant'];

// ═══════════════ Discussion Engine ═══════════════════════════════

function genId() {
  return 'disc_' + Date.now().toString(36) + '_' + crypto.randomBytes(4).toString('hex');
}

/**
 * 创建新讨论
 */
function createDiscussion(topic, contextSnapshot = null) {
  const db = getDb();
  const id = genId();
  db.prepare(`INSERT INTO discussions (id, topic, status, context_snapshot, created_at) VALUES (?,?,?,?,?)`)
    .run(id, topic, 'active', contextSnapshot ? JSON.stringify(contextSnapshot) : null, new Date().toISOString());
  return { id, topic, status: 'active' };
}

/**
 * 保存消息
 */
function saveMessage(discussionId, round, agentId, content, extra = {}) {
  const db = getDb();
  const role = TEAM_ROLES[agentId];
  let parsedContent = content;
  let stance = extra.stance || null;
  let confidence = extra.confidence || null;
  let keyPoints = null;

  // 尝试解析 JSON
  try {
    const parsed = typeof content === 'string' ? JSON.parse(content) : content;
    if (parsed && typeof parsed === 'object') {
      stance = parsed.stance || stance;
      confidence = parsed.confidence || confidence;
      keyPoints = JSON.stringify(parsed.keyPoints || parsed.key_points || parsed.opportunities || parsed.warnings || []);
      parsedContent = JSON.stringify(parsed);
    }
  } catch { parsedContent = String(content); }

  const stmt = db.prepare(`INSERT INTO messages (discussion_id, round, role, agent_id, content, stance, confidence, key_points, reply_to, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`);
  const result = stmt.run(discussionId, round, role?.name || agentId, agentId, parsedContent, stance, confidence, keyPoints, extra.replyTo || null, new Date().toISOString());
  return result.lastInsertRowid;
}

/**
 * 获取讨论的所有消息
 */
function getDiscussionMessages(discussionId) {
  const db = getDb();
  return db.prepare(`SELECT * FROM messages WHERE discussion_id = ? ORDER BY round, id`).all(discussionId);
}

/**
 * 单个 agent 发言（调用 LLM）
 */
async function agentSpeak(agentId, topic, contextData, previousMessages, llmCaller) {
  const role = TEAM_ROLES[agentId];
  if (!role) throw new Error(`Unknown agent: ${agentId}`);

  const messagesContext = previousMessages.map(m => {
    const r = TEAM_ROLES[m.agent_id] || {};
    return `[${r.emoji || '💬'} ${r.name || m.agent_id}] (立场: ${m.stance || '?'})\n${m.content}`;
  }).join('\n\n---\n\n');

  const userPrompt = {
    topic,
    market_context: contextData,
    previous_discussion: messagesContext || '(这是第一轮讨论，尚无其他人发言)',
    instruction: '请基于以上信息，给出你的专业分析。输出严格JSON格式。'
  };

  try {
    const response = await llmCaller(role.systemPrompt, JSON.stringify(userPrompt, null, 2));
    return response;
  } catch (e) {
    return JSON.stringify({ stance: 'unknown', error: e.message, analysis: '分析失败: ' + e.message, confidence: 0 });
  }
}

/**
 * 运行完整讨论（多轮）
 */
async function runFullDiscussion(discussionId, topic, contextData, llmCaller, options = {}) {
  const db = getDb();
  const rounds = [];

  // Round 0: Chief 开场
  const chiefOpening = await agentSpeak('chief', topic, contextData, [], llmCaller);
  saveMessage(discussionId, 0, 'chief', chiefOpening);
  recordThinking(discussionId, 'chief', 0, 'reasoning', '开场分析', chiefOpening);
  rounds.push({ round: 0, messages: [{ agent: 'chief', content: chiefOpening }] });

  // Round 1: 各角色独立发言（按顺序，每人可看到 Chief 开场）
  const round1Messages = [];
  const chiefMsg = [{ agent_id: 'chief', stance: 'opening', content: chiefOpening }];

  for (const agentId of DISCUSSION_AGENTS) {
    const response = await agentSpeak(agentId, topic, contextData, chiefMsg, llmCaller);
    const msgId = saveMessage(discussionId, 1, agentId, response);
    const thinkType = agentId === 'quant' ? 'calculation' : agentId === 'risk_officer' ? 'verification' : 'hypothesis';
    recordThinking(discussionId, agentId, 1, thinkType, '独立分析', response);
    round1Messages.push({ id: msgId, agent_id: agentId, content: response, stance: tryParseStance(response) });
  }
  rounds.push({ round: 1, messages: round1Messages });

  // Round 2: 交叉质疑（每人看到所有 R1 发言后回应）
  const allR1 = getDiscussionMessages(discussionId).filter(m => m.round <= 1);
  const round2Messages = [];

  for (const agentId of DISCUSSION_AGENTS) {
    const othersR1 = allR1.filter(m => m.agent_id !== agentId);
    const crossPromptData = { ...contextData, _instruction: `你已看到团队成员的第一轮发言。请针对其中你同意和不同意的观点进行回应。特别关注与你观点不同的分析。保持你的专业角色立场。` };
    const response = await agentSpeak(agentId, topic, crossPromptData, othersR1, llmCaller);
    saveMessage(discussionId, 2, agentId, response);
    round2Messages.push({ agent_id: agentId, content: response });
  }
  rounds.push({ round: 2, messages: round2Messages });

  // Round 3: Chief 综合决议
  const allMessages = getDiscussionMessages(discussionId);
  const chiefFinalData = {
    ...contextData,
    _instruction: '请综合所有团队成员的分析，识别共识和分歧，做出最终投资决策。输出必须包含 actions 数组（可执行的 brain actions）。'
  };
  const chiefDecision = await agentSpeak('chief', topic, chiefFinalData, allMessages, llmCaller);
  saveMessage(discussionId, 3, 'chief', chiefDecision);
  recordThinking(discussionId, 'chief', 3, 'conclusion', '综合决议', chiefDecision);
  rounds.push({ round: 3, messages: [{ agent: 'chief', content: chiefDecision }] });

  // 更新讨论状态
  db.prepare(`UPDATE discussions SET status = 'concluded', concluded_at = ?, final_decision = ? WHERE id = ?`)
    .run(new Date().toISOString(), chiefDecision, discussionId);

  // 提取 actions 并创建决议
  const actions = tryParseActions(chiefDecision);
  if (actions && actions.length > 0) {
    db.prepare(`INSERT INTO decisions (discussion_id, action_plan, status, created_at) VALUES (?,?,?,?)`)
      .run(discussionId, JSON.stringify(actions), 'pending', new Date().toISOString());
  }

  return { id: discussionId, rounds, finalDecision: chiefDecision, actions };
}

/**
 * 人类介入后重新讨论
 */
async function humanIntervene(discussionId, humanMessage, llmCaller) {
  const db = getDb();
  const disc = db.prepare(`SELECT * FROM discussions WHERE id = ?`).get(discussionId);
  if (!disc) throw new Error('Discussion not found');

  // 保存人类消息
  saveMessage(discussionId, 99, 'human', humanMessage, { stance: 'human_input' });

  // 更新状态为活跃
  db.prepare(`UPDATE discussions SET status = 'active', human_notes = COALESCE(human_notes,'') || ? WHERE id = ?`)
    .run('\n[' + new Date().toISOString() + '] ' + humanMessage, discussionId);

  // 获取上下文
  const contextSnapshot = disc.context_snapshot ? JSON.parse(disc.context_snapshot) : {};
  const allMessages = getDiscussionMessages(discussionId);

  // 新一轮讨论（Human Round）
  const newRound = Math.max(...allMessages.map(m => m.round)) + 1;
  const contextWithHuman = {
    ...contextSnapshot,
    _instruction: `团队主管（人类）刚给出了新的意见："${humanMessage}"。请重新审视你之前的分析，考虑人类主管的反馈，给出更新后的判断。`
  };

  const responses = [];
  for (const agentId of ['chief', ...DISCUSSION_AGENTS]) {
    const response = await agentSpeak(agentId, disc.topic, contextWithHuman, allMessages, llmCaller);
    saveMessage(discussionId, newRound, agentId, response);
    responses.push({ agent_id: agentId, content: response });
  }

  // Chief 更新决议
  const updatedMessages = getDiscussionMessages(discussionId);
  const finalData = { ...contextSnapshot, _instruction: '基于人类主管的最新反馈和团队更新的分析，给出修改后的最终决策。' };
  const finalDecision = await agentSpeak('chief', disc.topic, finalData, updatedMessages, llmCaller);
  saveMessage(discussionId, newRound + 1, 'chief', finalDecision);

  db.prepare(`UPDATE discussions SET final_decision = ?, concluded_at = ?, status = 'concluded' WHERE id = ?`)
    .run(finalDecision, new Date().toISOString(), discussionId);

  return { round: newRound, responses, finalDecision };
}

/**
 * 执行决议并记录学习
 */
function saveExecutionResult(discussionId, executionResult, pnl = null) {
  const db = getDb();
  const dec = db.prepare(`SELECT id FROM decisions WHERE discussion_id = ? ORDER BY id DESC LIMIT 1`).get(discussionId);
  if (dec) {
    db.prepare(`UPDATE decisions SET execution_result = ?, pnl_result = ?, status = 'executed', executed_at = ? WHERE id = ?`)
      .run(JSON.stringify(executionResult), pnl, new Date().toISOString(), dec.id);
  }
  return dec;
}

function addLearning(discussionId, category, insight, confidence = 0.5, decisionId = null) {
  const db = getDb();
  db.prepare(`INSERT INTO learnings (discussion_id, decision_id, category, insight, confidence, created_at) VALUES (?,?,?,?,?,?)`)
    .run(discussionId, decisionId, category, insight, confidence, new Date().toISOString());
}

// ═══════════════ Queries ═══════════════════════════════════════

function listDiscussions(limit = 20) {
  const db = getDb();
  return db.prepare(`SELECT id, topic, status, created_at, concluded_at,
    (SELECT COUNT(*) FROM messages WHERE discussion_id = discussions.id) as msg_count,
    (SELECT COUNT(*) FROM decisions WHERE discussion_id = discussions.id) as dec_count
    FROM discussions ORDER BY created_at DESC LIMIT ?`).all(limit);
}

function getDiscussionDetail(id) {
  const db = getDb();
  const disc = db.prepare(`SELECT * FROM discussions WHERE id = ?`).get(id);
  if (!disc) return null;
  const messages = db.prepare(`SELECT * FROM messages WHERE discussion_id = ? ORDER BY round, id`).all(id);
  const decisions = db.prepare(`SELECT * FROM decisions WHERE discussion_id = ? ORDER BY id`).all(id);
  const learnings = db.prepare(`SELECT * FROM learnings WHERE discussion_id = ? ORDER BY id`).all(id);
  return { ...disc, messages, decisions, learnings };
}

function getLearnings(limit = 50, category = null) {
  const db = getDb();
  if (category) {
    return db.prepare(`SELECT * FROM learnings WHERE category = ? ORDER BY created_at DESC LIMIT ?`).all(category, limit);
  }
  return db.prepare(`SELECT * FROM learnings ORDER BY created_at DESC LIMIT ?`).all(limit);
}

function getRecentLearningsForContext(limit = 5) {
  const db = getDb();
  return db.prepare(`SELECT category, insight, confidence FROM learnings ORDER BY created_at DESC LIMIT ?`).all(limit);
}

// ═══════════════ Helpers ════════════════════════════════════════

function tryParseStance(content) {
  try {
    const parsed = typeof content === 'string' ? JSON.parse(content) : content;
    return parsed?.stance || null;
  } catch { return null; }
}

function tryParseActions(content) {
  try {
    const parsed = typeof content === 'string' ? JSON.parse(content) : content;
    return parsed?.actions || [];
  } catch { return []; }
}

function recordThinking(discussionId, agentId, round, thinkingType, label, content) {
  if (!knowledgeBase) return;
  try {
    let formula = null;
    let variables = null;
    let result = null;
    try {
      const parsed = typeof content === 'string' ? JSON.parse(content) : content;
      if (parsed?.statistics) { formula = JSON.stringify(parsed.statistics); }
      if (parsed?.backtestSuggestion) { formula = parsed.backtestSuggestion; }
      if (parsed?.maxPosition) { variables = { maxPosition: parsed.maxPosition, stopLoss: parsed.stopLoss }; }
      result = parsed?.stance || parsed?.decision || null;
    } catch {}
    knowledgeBase.addThinking({
      sessionType: 'discussion', sessionId: discussionId,
      stepIndex: round, agentId, thinkingType,
      content: `[${label}] ${typeof content === 'string' ? content.slice(0, 500) : JSON.stringify(content).slice(0, 500)}`,
      formula, variables, result
    });
  } catch {}
}

return {
  close() { _db?.close(); _db = null; },
  getDb, TEAM_ROLES, DISCUSSION_AGENTS,
  createDiscussion, runFullDiscussion, humanIntervene,
  saveMessage, getDiscussionMessages,
  saveExecutionResult, addLearning,
  listDiscussions, getDiscussionDetail, getLearnings, getRecentLearningsForContext
};
}
module.exports = { createTeamDiscuss, ...createTeamDiscuss() };
