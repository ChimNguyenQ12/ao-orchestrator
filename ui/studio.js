/* Workspace chrome only; closing an editor tab never stops/deletes its task or PTY. */
const SETUP_PAGES = ['agents','skills','session','telegram','credentials','shortcuts','commandrules','termcolors'];
// Page zoom (html { zoom }): screen-pixel measurements are divided by it before they become CSS widths.
const zoom = () => window.AOPageZoom?.() || 1;
class StudioShell {
  constructor({ navigate, onClose }) {
    this.navigate = navigate; this.onClose = onClose; this.tabs = []; this.active = '';
    this.host = document.getElementById('studioTabs');
    this.navigation = document.getElementById('studioNavigation');
    this.sidebar = document.getElementById('studioSidebar');
    this.sidebarScroll = document.getElementById('studioSidebarScroll');
    this.taskList = document.getElementById('studioTaskList');
    this.tabsButton = document.getElementById('studioTabsTitle');
    this.historyButton = document.getElementById('studioHistoryTitle');
    this.selectedList = this.displayedList = 'tabs';
    this.listScrollTop = { tabs: 0, history: 0 };
    this.divider = document.getElementById('studioExplorerDivider');
    this.toggle = document.getElementById('studioExplorerToggle');
    this.navToggle = document.getElementById('navToggle');
    this.backdrop = document.getElementById('studioBackdrop');
    this.compact = matchMedia('(max-width: 700px)');
    this.desktopCollapsed = false;
    this.views = { tasks: 'Tasks', session: 'Sessions', agents: 'Agents', skills: 'Skills', telegram: 'Telegram', ssh: 'SSH', inventory: 'Inventory', artifacts: 'Artifacts', credentials: 'Credentials', shortcuts: 'Shortcuts', commandrules: 'Command rules', termcolors: 'Terminal colors' };
    try { this.tabs = JSON.parse(sessionStorage.getItem('ao-studio-tabs') || '[]').filter(t => t && typeof t.label === 'string' && this.valid(t.key)).slice(-12).map(t => ({ key: t.key, label: t.label.slice(0,160) })); } catch {}
    try {
      this.desktopCollapsed = localStorage.getItem('ao-studio-sidebar-collapsed') === '1';
      const width = Number(localStorage.getItem('ao-studio-explorer'));
      if (width >= 220 && width <= 480) document.documentElement.style.setProperty('--studio-explorer-width', width + 'px');
    } catch {}
    this.toggle.onclick = () => {
      const hidden = !this.sidebar.hidden;
      if (!this.compact.matches) {
        this.desktopCollapsed = hidden;
        try { localStorage.setItem('ao-studio-sidebar-collapsed', hidden ? '1' : '0'); } catch {}
      }
      this.setSidebarHidden(hidden);
      if (this.compact.matches && !hidden) {
        const entry = this.displayedList === 'history' ? this.historyButton : this.host.querySelector('[role="tab"][tabindex="0"]') || this.tabsButton;
        entry.focus();
      }
    };
    this.navToggle.onclick = () => this.toggle.click();
    this.backdrop.onclick = () => this.closeDrawer();
    this.tabsButton.onclick = () => this.selectList('tabs');
    this.historyButton.onclick = () => this.selectList('history');
    this.navigation.addEventListener('click', e => { if (e.target.closest('[data-nav]')) this.closeDrawer(); });
    const adaptSidebar = () => this.setSidebarHidden(this.compact.matches || this.desktopCollapsed);
    this.compact.addEventListener('change', adaptSidebar);
    adaptSidebar();
    document.addEventListener('keydown', e => {
      if (e.defaultPrevented || document.querySelector('dialog[open]')) return;
      if (e.key === 'Escape' && this.compact.matches && !this.sidebar.hidden) { e.preventDefault(); this.closeDrawer(); }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'b' && !e.target.closest('input,textarea,select,[contenteditable="true"],.xterm')) { e.preventDefault(); this.toggle.click(); }
    });
    this.host.addEventListener('keydown', e => {
      const tab = e.target.closest('[role="tab"]'); if (!tab) return;
      const buttons = [...this.host.querySelectorAll('[role="tab"]')], index = buttons.indexOf(tab);
      let next;
      if (e.key === 'ArrowDown') next = buttons[(index + 1) % buttons.length];
      if (e.key === 'ArrowUp') next = buttons[(index + buttons.length - 1) % buttons.length];
      if (e.key === 'Home') next = buttons[0];
      if (e.key === 'End') next = buttons.at(-1);
      if (next) { e.preventDefault(); tab.tabIndex = -1; next.tabIndex = 0; next.focus(); }
    });
    this.divider.addEventListener('pointerdown', e => this.beginResize(e));
    this.divider.addEventListener('keydown', e => this.resizeKey(e));
    this.divider.addEventListener('dblclick', () => this.setWidth(260, true));
  }
  valid(key) { return key === 'new' || /^task:(?:team:)?[A-Za-z0-9_-]+$/.test(key) || /^ssh:[A-Za-z0-9_-]{1,40}$/.test(key) || (key.startsWith('view:') && Object.hasOwn(this.views, key.slice(5)) && !SETUP_PAGES.includes(key.slice(5))); }
  // Rename tab keys (fn: key -> key) and merge tabs that end up with the same key.
  remap(fn) {
    const seen = new Set(), next = [];
    for (const tab of this.tabs) { const key = fn(tab.key); if (seen.has(key)) continue; seen.add(key); next.push(key === tab.key ? tab : { ...tab, key }); }
    const active = this.active ? fn(this.active) : this.active;
    if (next.length === this.tabs.length && next.every((t, i) => t.key === this.tabs[i].key) && active === this.active) return;
    this.tabs = next; this.active = active; this.rendered = ''; this.render(); this.save();
  }
  save() { const value = JSON.stringify(this.tabs.map(({key,label})=>({key,label}))); if (value === this.saved) return; this.saved = value; try { sessionStorage.setItem('ao-studio-tabs',value); } catch {} }
  update({ view, selected, title, editing, cwd, access, active, sshSpace, sshName }) {
    this.historyButton.hidden = view !== 'tasks';
    this.showList(this.historyButton.hidden ? 'tabs' : this.selectedList);
    // One tab per task and one per SSH tab (each SSH tab holds its own terminals).
    const key = view === 'tasks' ? selected ? 'task:' + selected : 'new' : view === 'ssh' ? 'ssh:' + (sshSpace || 'main') : 'view:' + view;
    const label = view === 'tasks' ? editing ? 'Task settings' : selected ? title || 'Task' : 'New task' : view === 'ssh' ? sshName || 'SSH' : this.views[view] || view;
    // Setup pages are one-time configuration opened from the rail; they never become editor tabs.
    const setup = SETUP_PAGES.includes(view);
    let tab = setup ? null : this.tabs.find(t => t.key === key);
    if (!tab && !setup) { tab = { key, label }; this.tabs.push(tab); if (this.tabs.length > 12) this.tabs.splice(this.tabs.findIndex(t=>t.key!=='new'&&t.key!==key),1); }
    if (tab) tab.label = String(label).replace(/\s+/g,' ').slice(0,160);
    this.active = setup ? '' : key;
    this.render(); this.save();
    document.getElementById('studioPath').textContent = cwd || ''; document.getElementById('studioPath').title = cwd || '';
    document.getElementById('studioContext').textContent = view === 'ssh' ? 'SSH · this computer and servers' : this.views[view] || 'Workspace';
    document.getElementById('studioActivity').textContent = active ? `${active} active task${active === 1 ? '' : 's'}` : 'Ready';
    document.getElementById('studioAccess').textContent = access ? ({read:'Read-only',write:'Read and edit',full:'Full access'}[access] || access) : '';
    queueMicrotask(() => this.syncDividers());
  }
  render() {
    const key = JSON.stringify([this.active,this.tabs.map(t=>[t.key,t.label])]); if (this.rendered === key) return;
    this.rendered = key; const focused = this.host.contains(document.activeElement) ? document.activeElement.dataset.key : null;
    const entry = this.tabs.find(tab => tab.key === focused) || this.tabs.find(tab => tab.key === this.active) || this.tabs[0];
    this.host.replaceChildren();
    for (const tab of this.tabs) {
      const wrapper = document.createElement('div'); wrapper.className = 'studio-tab' + (tab.key === this.active ? ' active' : '');
      const button = document.createElement('button'); button.type = 'button'; button.setAttribute('role','tab'); button.setAttribute('aria-selected',String(tab.key === this.active));
      button.setAttribute('aria-controls','v-' + (tab.key === 'new' || tab.key.startsWith('task:') ? 'tasks' : tab.key.startsWith('ssh:') ? 'ssh' : tab.key.slice(5))); button.dataset.key = tab.key; button.title = tab.label;
      button.tabIndex = tab === entry ? 0 : -1;
      const icon = document.createElement('span'); icon.className = 'studio-tab-icon'; icon.setAttribute('aria-hidden', 'true');
      icon.textContent = tab.key === 'new' ? '+' : tab.key === 'view:ssh' || tab.key.startsWith('ssh:') ? '>_' : tab.key === 'view:inventory' ? '▦' : tab.key === 'view:artifacts' ? '❐' : tab.key.startsWith('task:team:') ? '◇' : '▤';
      const label = document.createElement('span'); label.className = 'studio-tab-label'; label.textContent = tab.label;
      button.append(icon, label); button.onclick = () => { this.closeDrawer(); if (this.active !== tab.key) this.navigate(tab.key); }; wrapper.append(button);
      if (this.tabs.length > 1) {
        const close = document.createElement('button'); close.type = 'button'; close.className = 'studio-tab-close'; close.textContent = '×'; close.title = 'Close tab; the task/session keeps running'; close.setAttribute('aria-label','Close ' + tab.label); close.dataset.closeKey = tab.key;
        close.onclick = () => this.close(tab.key); wrapper.append(close);
      }
      this.host.append(wrapper);
    }
    if (focused) this.host.querySelector(`[data-key="${CSS.escape(focused)}"]`)?.focus();
    else if (!this.sidebar.hidden) this.revealActiveTab();
  }
  // onClose may refuse (an SSH tab asks before disconnecting its terminals) and close it later with force.
  close(key, force = false) {
    const index = this.tabs.findIndex(t=>t.key===key); if (index < 0) return;
    if (!force && this.onClose && this.onClose(key) === false) return;
    const focused = this.host.contains(document.activeElement);
    this.tabs.splice(index,1); const next = this.tabs[Math.max(0,index-1)] || this.tabs[0];
    this.render(); this.save(); if (this.active === key) this.navigate(next?.key || 'new');
    if (focused) this.host.querySelector(`[data-key="${CSS.escape(this.active === key ? next?.key || 'new' : this.active)}"]`)?.focus();
  }
  revealActiveTab() {
    if (!this.sidebar.hidden && this.displayedList === 'tabs') this.host.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  selectList(list) {
    this.selectedList = list;
    this.showList(list);
  }

  showList(list) {
    if (list === this.displayedList) return;
    this.listScrollTop[this.displayedList] = this.sidebarScroll.scrollTop;
    this.displayedList = list;
    const showTabs = list === 'tabs';
    this.host.hidden = !showTabs;
    this.taskList.hidden = showTabs;
    this.tabsButton.setAttribute('aria-pressed', String(showTabs));
    this.historyButton.setAttribute('aria-pressed', String(!showTabs));
    this.sidebarScroll.scrollTop = this.listScrollTop[list];
    if (showTabs) this.revealActiveTab();
  }

  closeDrawer() {
    if (this.compact.matches) this.setSidebarHidden(true);
  }

  setSidebarHidden(hidden) {
    const returnFocus = hidden && this.sidebar.contains(document.activeElement);
    document.body.classList.toggle('nav-collapsed', hidden && !this.compact.matches);
    this.sidebar.hidden = this.sidebar.inert = hidden;
    this.backdrop.hidden = hidden || !this.compact.matches;
    document.querySelector('body > main').inert = !hidden && this.compact.matches;
    this.toggle.setAttribute('aria-expanded', String(!hidden));
    this.navToggle.setAttribute('aria-expanded', String(!hidden));
    this.navToggle.textContent = hidden ? '»' : '«';
    this.navToggle.title = hidden ? 'Expand sidebar' : 'Collapse sidebar';
    if (returnFocus) this.toggle.focus({ preventScroll: true });
    if (!hidden) this.revealActiveTab();
    window.dispatchEvent(new Event('resize'));
    this.syncDividers();
  }
  limits() {
    return { min: 220, max: Math.max(220, Math.min(480, document.body.clientWidth - 386, innerWidth * .4)) };
  }
  syncDividers() {
    if (!this.divider.clientWidth) return;
    this.divider.setAttribute('aria-valuenow', String(Math.round(this.navigation.getBoundingClientRect().width / zoom())));
    this.divider.setAttribute('aria-valuemax', String(this.limits().max));
  }
  setWidth(width, save) {
    const { min, max } = this.limits(), next = Math.round(Math.max(min, Math.min(max, width)));
    document.documentElement.style.setProperty('--studio-explorer-width', next + 'px');
    this.syncDividers();
    if (save) try { localStorage.setItem('ao-studio-explorer', String(next)); } catch {}
    return next;
  }
  beginResize(e) {
    const divider = this.divider; if (e.button !== 0 || !divider.clientWidth) return;
    e.preventDefault(); divider.setPointerCapture(e.pointerId);
    // Pointer and box positions are screen pixels; the width style is CSS pixels under the page zoom.
    const start = e.clientX, width = this.navigation.getBoundingClientRect().width, z = zoom();
    let next = width / z; document.body.classList.add('studio-resizing');
    const move = event => { next = this.setWidth((width + event.clientX - start) / z); };
    const end = () => { this.setWidth(next, true); document.body.classList.remove('studio-resizing'); divider.removeEventListener('pointermove',move); divider.removeEventListener('pointerup',end); divider.removeEventListener('pointercancel',end); divider.removeEventListener('lostpointercapture',end); };
    divider.addEventListener('pointermove',move); divider.addEventListener('pointerup',end); divider.addEventListener('pointercancel',end); divider.addEventListener('lostpointercapture',end);
  }
  resizeKey(e) {
    if (!['ArrowLeft','ArrowRight','Home','End'].includes(e.key)) return;
    e.preventDefault(); const { min, max } = this.limits();
    const current = this.navigation.getBoundingClientRect().width / zoom();
    const delta = (e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 48 : 16);
    this.setWidth(e.key === 'Home' ? min : e.key === 'End' ? max : current + delta, true);
  }
}
window.StudioShell = StudioShell;
