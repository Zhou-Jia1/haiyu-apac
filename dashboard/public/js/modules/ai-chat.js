/* ─── AI Chat Module (Enhanced) ─── */
'use strict';
window.AiChat = (function () {
  let _history = [];
  let _loading = false;

  function getMode() { return window.AppState?.get?.('activeMode') || 'cn'; }

  function escHtml(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function renderMarkdown(text) {
    let html = escHtml(text);
    html = html.replace(/```(\w*)\n([\s\S]*?)```/g, '<pre class="ai-code"><code>$2</code></pre>');
    html = html.replace(/`([^`]+)`/g, '<code class="ai-inline-code">$1</code>');
    html = html.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/^### (.+)$/gm, '<div class="ai-h3">$1</div>');
    html = html.replace(/^## (.+)$/gm, '<div class="ai-h2">$1</div>');
    html = html.replace(/^# (.+)$/gm, '<div class="ai-h1">$1</div>');
    html = html.replace(/^- (.+)$/gm, '<div class="ai-li">• $1</div>');
    html = html.replace(/^\d+\. (.+)$/gm, '<div class="ai-li">$1</div>');
    html = html.replace(/\n/g, '<br>');
    return html;
  }

  function renderActionCard(action) {
    if (!action) return '';
    if (action.type === 'quote') {
      const chg = String(action.change || '0');
      const isUp = !chg.startsWith('-');
      return `
        <div class="ai-action-card">
          <div class="ai-action-header">📊 ${escHtml(action.label || action.symbol)}</div>
          <div class="ai-action-body">
            <span class="ai-action-price">${action.price}</span>
            <span class="ai-action-change ${isUp ? 't-up' : 't-dn'}">${chg}</span>
          </div>
          <div class="ai-action-detail">
            最高 ${action.high || '-'} ｜ 最低 ${action.low || '-'} ｜ 量 ${action.volume ? (action.volume / 10000).toFixed(0) + '万' : '-'} ｜ ${action.date || ''}
          </div>
        </div>`;
    }
    if (action.type === 'backtest') {
      if (action.error) return `<div class="ai-action-card ai-action-error">⚠ 回测失败: ${escHtml(action.error)}</div>`;
      const m = action.metrics || {};
      return `
        <div class="ai-action-card">
          <div class="ai-action-header">📈 回测: ${escHtml(action.label || action.symbol)} · ${escHtml(action.strategyLabel || action.strategy)}</div>
          <div class="ai-action-metrics">
            <span>收益 <b>${m.totalReturn || '-'}</b></span>
            <span>夏普 <b>${m.sharpe ?? '-'}</b></span>
            <span>回撤 <b>${m.maxDrawdown || '-'}</b></span>
            <span>胜率 <b>${m.winRate || '-'}</b></span>
            <span>交易 <b>${m.trades ?? 0}</b>笔</span>
            <span>质量 <b>${m.quality ?? '-'}</b></span>
          </div>
        </div>`;
    }
    return '';
  }

  function scrollToBottom() {
    const box = document.getElementById('aiChatMessages');
    if (box) box.scrollTop = box.scrollHeight;
  }

  function renderMessages() {
    const box = document.getElementById('aiChatMessages');
    if (!box) return;
    if (!_history.length) {
      box.innerHTML = `
        <div class="ai-welcome">
          <div class="ai-welcome-icon">🤖</div>
          <div class="ai-welcome-title">OpenClaw AI 助手</div>
          <div class="ai-welcome-sub">我可以分析市场、解读指标、提供策略建议。<br>提到股票代码我会自动查行情，支持 <code>@回测 600519 macd</code> 触发回测。</div>
          <div class="ai-quick-actions">
            <button class="ai-quick-btn" onclick="AiChat.quickSend('当前持仓情况')">📦 查持仓</button>
            <button class="ai-quick-btn" onclick="AiChat.quickSend('宏观环境和资金流方向如何')">🌍 看宏观</button>
            <button class="ai-quick-btn" onclick="AiChat.quickSend('今日有什么告警')">🔔 查告警</button>
            <button class="ai-quick-btn" onclick="AiChat.quickSend('当前大盘趋势分析')">📊 大盘分析</button>
          </div>
        </div>`;
      return;
    }
    box.innerHTML = _history.map(msg => {
      const isUser = msg.role === 'user';
      const actionsHtml = (msg.actions || []).map(renderActionCard).join('');
      return `
        <div class="ai-msg ${isUser ? 'ai-msg--user' : 'ai-msg--ai'}">
          <div class="ai-msg-avatar">${isUser ? '👤' : '🤖'}</div>
          <div class="ai-msg-body">
            ${actionsHtml}
            <div class="ai-msg-content">${isUser ? escHtml(msg.content) : renderMarkdown(msg.content)}</div>
            ${msg.time ? `<div class="ai-msg-time">${new Date(msg.time).toLocaleTimeString()}</div>` : ''}
          </div>
        </div>`;
    }).join('');
    scrollToBottom();
  }

  function quickSend(text) {
    const input = document.getElementById('aiChatInput');
    if (input) input.value = text;
    sendMessage();
  }

  async function sendMessage() {
    const input = document.getElementById('aiChatInput');
    const message = (input?.value || '').trim();
    if (!message || _loading) return;

    _history.push({ role: 'user', content: message, time: new Date().toISOString() });
    input.value = '';
    renderMessages();

    _loading = true;
    const sendBtn = document.getElementById('aiChatSend');
    if (sendBtn) { sendBtn.disabled = true; sendBtn.textContent = '思考中…'; }

    const box = document.getElementById('aiChatMessages');
    if (box) {
      box.insertAdjacentHTML('beforeend', `
        <div class="ai-msg ai-msg--ai ai-typing" id="aiTyping">
          <div class="ai-msg-avatar">🤖</div>
          <div class="ai-msg-body"><div class="ai-msg-content"><span class="ai-dots"><span>.</span><span>.</span><span>.</span></span></div></div>
        </div>`);
      scrollToBottom();
    }

    try {
      const r = await fetch('/api/ai/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message,
          mode: getMode(),
          history: _history.slice(-10)
        })
      });
      const j = await r.json();

      const typing = document.getElementById('aiTyping');
      if (typing) typing.remove();

      if (j.ok && j.reply) {
        _history.push({
          role: 'assistant', content: j.reply,
          time: new Date().toISOString(),
          actions: j.actions || undefined
        });
      } else {
        _history.push({ role: 'assistant', content: `⚠️ ${j.error || '响应失败'}`, time: new Date().toISOString() });
      }
      renderMessages();
    } catch (e) {
      const typing = document.getElementById('aiTyping');
      if (typing) typing.remove();
      _history.push({ role: 'assistant', content: `⚠️ 连接失败: ${e.message}`, time: new Date().toISOString() });
      renderMessages();
    } finally {
      _loading = false;
      if (sendBtn) { sendBtn.disabled = false; sendBtn.textContent = '发送'; }
    }
  }

  async function clearChat() {
    _history = [];
    renderMessages();
    try { await fetch('/api/ai/chat/clear', { method: 'POST' }); } catch {}
  }

  async function loadHistory() {
    try {
      const r = await fetch('/api/ai/chat/history');
      const j = await r.json();
      if (j.ok && j.history?.length) {
        _history = j.history;
        renderMessages();
      }
    } catch {}
  }

  function init() {
    loadHistory();
    const input = document.getElementById('aiChatInput');
    if (input) {
      input.addEventListener('keydown', e => {
        if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); }
      });
    }
  }

  return { init, sendMessage, clearChat, quickSend };
})();
