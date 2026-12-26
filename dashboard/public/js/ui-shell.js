/* ═══════════════════════════════════════════════════════════════
   皮皮虾 AppShell · navigation, responsive drawer and view state
   ═══════════════════════════════════════════════════════════════ */

const UIShell = (() => {
  const STORAGE_KEY = 'pipixia.ui.layout.v1';
  const TABS = Object.freeze([
    'market', 'macro', 'flow', 'watch', 'now', 'daily',
    'review', 'risk', 'evolution', 'sim', 'lab', 'openclaw'
  ]);
  const loaders = {
    macro: () => MacroDesk.load(),
    flow: () => CapitalFlowDesk.load(),
    watch: () => Watchlist.load(),
    now: () => Signals.loadNow(),
    daily: () => Signals.loadDaily(),
    review: () => Review.load(),
    risk: () => Risk.load(),
    evolution: () => Evolution.load(),
    sim: () => { Simulator.loadCockpit(); Simulator.loadCandidates(); Simulator.loadPlanPool(); },
    lab: () => { StrategyLab.load(); StrategyLab.loadLibrary(); },
    openclaw: () => {
      OpenClaw.loadStatus({ silent: true });
      OpenClaw.loadSettings({ silent: true });
      AiChat.loadHistory();
    }
  };
  let initialized = false;
  let resizeObserver = null;

  function embedded() {
    return new URLSearchParams(window.location.search).get('embed') === '1';
  }

  function readState() {
    try {
      const value = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
      if (!value || typeof value !== 'object') return {};
      if (value.version != null && value.version !== 1) return {};
      return value;
    } catch {
      return {};
    }
  }

  function writeState(patch = {}) {
    try {
      const current = readState();
      const next = {
        version: 1,
        activeTab: TABS.includes(patch.activeTab) ? patch.activeTab : current.activeTab,
        sidebarCollapsed: typeof patch.sidebarCollapsed === 'boolean' ? patch.sidebarCollapsed : !!current.sidebarCollapsed,
        disclosures: { ...(current.disclosures || {}), ...(patch.disclosures || {}) },
        scrollByTab: { ...(current.scrollByTab || {}), ...(patch.scrollByTab || {}) }
      };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Storage may be unavailable in hardened/private browser contexts.
    }
  }

  function resizeCharts() {
    if (typeof Charts === 'undefined' || typeof Charts.resizeAll !== 'function') return;
    requestAnimationFrame(() => Charts.resizeAll());
    window.setTimeout(() => Charts.resizeAll(), 140);
  }

  function closeDrawer(restoreFocus = false) {
    const wasOpen = document.body.classList.contains('nav-open');
    document.body.classList.remove('nav-open');
    const main = document.querySelector('.main');
    if (main) main.inert = false;
    const toggle = document.getElementById('navToggle');
    if (toggle) {
      toggle.setAttribute('aria-expanded', 'false');
      toggle.setAttribute('aria-label', '打开导航');
      if (restoreFocus && wasOpen) toggle.focus();
    }
  }

  function toggleDrawer() {
    const willOpen = !document.body.classList.contains('nav-open');
    document.body.classList.toggle('nav-open', willOpen);
    const main = document.querySelector('.main');
    if (main) main.inert = willOpen;
    const toggle = document.getElementById('navToggle');
    if (toggle) {
      toggle.setAttribute('aria-expanded', String(willOpen));
      toggle.setAttribute('aria-label', willOpen ? '关闭导航' : '打开导航');
    }
    if (willOpen) document.querySelector('#nav .item.active')?.focus();
    resizeCharts();
  }

  function setSidebarCollapsed(collapsed, persist = true) {
    const next = !!collapsed && !embedded();
    document.body.classList.toggle('sidebar-collapsed', next);
    const button = document.getElementById('sidebarCollapse');
    if (button) {
      button.setAttribute('aria-pressed', String(next));
      button.setAttribute('aria-label', next ? '展开侧栏' : '折叠侧栏');
      button.textContent = next ? '⇥' : '⇤';
    }
    if (persist) writeState({ sidebarCollapsed: next });
    resizeCharts();
  }

  function loadTab(tab) {
    try {
      if (typeof loaders[tab] === 'function') loaders[tab]();
    } catch (error) {
      console.warn(`workspace loader failed: ${tab}`, error);
    }
  }

  /**
   * Time O(n), space O(1): one pass over the fixed tab/nav sets.
   */
  function activateTab(requestedTab, options = {}) {
    const tab = embedded() ? 'market' : (TABS.includes(requestedTab) ? requestedTab : 'market');
    const previous = document.querySelector('.tab-content.active')?.dataset.tab;
    if (previous && previous !== tab && !embedded()) {
      writeState({ scrollByTab: { [previous]: Math.max(0, window.scrollY || 0) } });
    }
    let title = '市场总览';
    document.querySelectorAll('#nav .item[data-tab]').forEach((item) => {
      const active = item.dataset.tab === tab;
      item.id = item.id || `tab-${item.dataset.tab}`;
      item.setAttribute('aria-controls', `panel-${item.dataset.tab}`);
      item.classList.toggle('active', active);
      item.setAttribute('aria-selected', String(active));
      item.tabIndex = active ? 0 : -1;
      if (active) title = item.textContent.trim();
    });
    document.querySelectorAll('.tab-content[data-tab]').forEach((section) => {
      section.classList.toggle('active', section.dataset.tab === tab);
      section.id = section.id || `panel-${section.dataset.tab}`;
      section.setAttribute('role', 'tabpanel');
      section.setAttribute('aria-labelledby', `tab-${section.dataset.tab}`);
      section.setAttribute('aria-hidden', String(section.dataset.tab !== tab));
    });
    const titleEl = document.getElementById('activeWorkspaceTitle');
    if (titleEl) titleEl.textContent = title;
    if (options.persist !== false && !embedded()) writeState({ activeTab: tab });
    closeDrawer(true);
    resizeCharts();
    if (options.load !== false) loadTab(tab);
    const savedScroll = embedded() ? 0 : Number(readState().scrollByTab?.[tab] || 0);
    requestAnimationFrame(() => window.scrollTo({ top: savedScroll, behavior: 'auto' }));
    window.dispatchEvent(new CustomEvent('pipixia:tab-change', { detail: { tab } }));
    return tab;
  }

  function bindDisclosures(saved = {}) {
    document.querySelectorAll('details[data-ui-persist]').forEach((details) => {
      const key = details.dataset.uiPersist;
      if (Object.prototype.hasOwnProperty.call(saved, key)) details.open = !!saved[key];
      details.addEventListener('toggle', () => {
        writeState({ disclosures: { [key]: details.open } });
        resizeCharts();
      });
    });
  }

  function bindKeyboardNavigation(nav) {
    nav.addEventListener('keydown', (event) => {
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      const items = [...nav.querySelectorAll('.item[data-tab]')];
      const current = Math.max(0, items.indexOf(document.activeElement));
      const next = event.key === 'Home' ? 0
        : event.key === 'End' ? items.length - 1
          : (current + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      event.preventDefault();
      items[next]?.focus();
    });
  }

  function bindDrawerFocusTrap(sidebar) {
    sidebar.addEventListener('keydown', (event) => {
      if (event.key !== 'Tab' || !document.body.classList.contains('nav-open')) return;
      const focusable = [...sidebar.querySelectorAll('a[href],button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),[tabindex]:not([tabindex="-1"])')]
        .filter((element) => element.getClientRects().length > 0);
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    });
  }

  function init() {
    if (initialized) return;
    initialized = true;
    const nav = document.getElementById('nav');
    const sidebar = document.getElementById('appSidebar');
    const saved = readState();
    nav?.addEventListener('click', (event) => {
      const item = event.target.closest('.item[data-tab]');
      if (item && nav.contains(item)) activateTab(item.dataset.tab);
    });
    if (nav) bindKeyboardNavigation(nav);
    if (sidebar) bindDrawerFocusTrap(sidebar);
    document.getElementById('navToggle')?.addEventListener('click', toggleDrawer);
    document.getElementById('sidebarScrim')?.addEventListener('click', closeDrawer);
    document.getElementById('sidebarCollapse')?.addEventListener('click', () => {
      setSidebarCollapsed(!document.body.classList.contains('sidebar-collapsed'));
    });
    window.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') closeDrawer(true);
    });
    setSidebarCollapsed(!!saved.sidebarCollapsed, false);
    bindDisclosures(saved.disclosures || {});
    activateTab(saved.activeTab || 'market', { persist: false, load: true });
    if ('ResizeObserver' in window) {
      resizeObserver = new ResizeObserver(resizeCharts);
      const main = document.querySelector('.main');
      if (main) resizeObserver.observe(main);
    }
  }

  return { init, activateTab, resizeCharts, setSidebarCollapsed, closeDrawer };
})();
