/* A task's conversation in a small floating window that stays on screen in every tab (SSH, Inventory…):
   drag it by its title bar, resize it from the corner, read the turns and reply. Everything else (settings,
   progress, commands) stays in the Tasks tab, one click away. Runs after the main page script and shares its
   globals (api, esc, state, sel, curView, latestTurn, taskKeyOf, messageHtml, plainGoal, AOWorkspace, toast). */
(() => {
  const STORE = 'ao.taskFloat';
  const box = document.createElement('section');
  box.className = 'task-float'; box.id = 'taskFloat'; box.hidden = true;
  box.setAttribute('role', 'dialog'); box.setAttribute('aria-label', 'Task conversation');
  box.innerHTML = `<header class="tf-head" title="Drag to move">
      <span class="tf-dot" aria-hidden="true"></span><b class="tf-title"></b><span class="tf-status"></span>
      <button type="button" data-tf="open" title="Open the whole task in the Tasks tab">↗ Open</button>
      <button type="button" data-tf="min" title="Minimize">–</button>
      <button type="button" data-tf="close" title="Close the floating window" aria-label="Close">×</button>
    </header>
    <div class="tf-body" aria-live="polite"></div>
    <form class="tf-form"><textarea rows="2" placeholder="Reply to this task… (Ctrl+Enter to send)" aria-label="Reply to this task"></textarea><button type="submit" class="primary">Send</button></form>
    <div class="tf-error" role="alert"></div>`;
  document.body.append(box);
  const q = (s) => box.querySelector(s), body = q('.tf-body'), input = q('textarea'), form = q('form');
  let cur = null, timer = 0, renderKey = '', sending = false;

  const load = () => { try { return JSON.parse(localStorage.getItem(STORE) || 'null'); } catch { return null; } };
  const save = () => { try { localStorage.setItem(STORE, JSON.stringify(cur ? { key: cur.key, title: cur.title, x: cur.x, y: cur.y, w: cur.w, h: cur.h, min: !!cur.min } : null)); } catch {} };
  const zoom = () => window.AOPageZoom?.() || 1;
  const clamp = () => {
    const vw = innerWidth / zoom(), vh = innerHeight / zoom(), w = box.offsetWidth || 420, h = box.offsetHeight || 60;
    cur.x = Math.min(Math.max(0, cur.x), Math.max(0, vw - w)); cur.y = Math.min(Math.max(0, cur.y), Math.max(0, vh - Math.min(h, 44)));
    box.style.left = cur.x + 'px'; box.style.top = cur.y + 'px';
  };
  // The thread key of a task ("<thread>" for a run, "team:<thread>"), from a run id, "run:<thread>" or "team:<id>".
  const keyOf = (id) => id.startsWith('run:') ? id.slice(4) : taskKeyOf(id) || id;

  function open(id, title) {
    const key = keyOf(id), saved = load();
    const place = saved && saved.w ? saved : { x: Math.max(16, innerWidth / zoom() - 470), y: 90, w: 440, h: 520 };
    cur = { key, title: plainGoal(title || '') || 'Task', x: place.x, y: place.y, w: place.w, h: place.h, min: false, latest: '' };
    box.style.width = cur.w + 'px'; box.style.height = cur.h + 'px';
    renderKey = ''; body.innerHTML = '<div class="tf-note">Loading…</div>'; q('.tf-error').textContent = '';
    save(); show(); poll();
    toast('Task pinned in a floating window: it stays visible in every tab.');
  }
  function close() { cur = null; clearTimeout(timer); box.hidden = true; save(); }
  // Hidden while the same task is open in the Tasks tab (no need to see it twice).
  function show() {
    if (!cur) { box.hidden = true; return; }
    const same = curView === 'tasks' && sel && keyOf(sel) === cur.key;
    box.hidden = same; box.classList.toggle('min', !!cur.min);
    q('.tf-title').textContent = cur.title; q('[data-tf="min"]').textContent = cur.min ? '▢' : '–';
    q('[data-tf="min"]').title = cur.min ? 'Restore' : 'Minimize';
    if (!box.hidden) clamp();
  }
  const isTeam = () => cur?.key.startsWith('team:');
  async function fetchTurns() {
    // Ids start with their time: the newest of the one we know and the task list's wins (a reply sent from
    // the Tasks tab shows up here too).
    const known = latestTurn(cur.key), latest = [cur.latest, known].filter(Boolean).sort().pop();
    if (isTeam()) {
      const t = await api('teams/' + (latest.startsWith('team:') ? latest.slice(5) : cur.key.slice(5)));
      const turns = (t.conversation || []).map((x) => ({ id: x.id, question: x.goal, output: x.output, status: x.status }));
      return { turns, last: 'team:' + t.id, status: t.status, awaiting: t.status === 'awaiting', title: t.title || t.goal };
    }
    const c = await api('runs/' + encodeURIComponent(latest) + '/conversation');
    const turns = (c.turns || []).map((x) => ({ id: x.id, question: x.question || x.goal, output: x.output, status: x.status }));
    const last = turns.at(-1);
    return { turns, last: last?.id || latest, status: last?.status || '', title: turns[0]?.question };
  }
  async function poll() {
    clearTimeout(timer);
    if (!cur) return;
    try {
      if (!document.hidden && !box.hidden && !cur.min) {
        const r = await fetchTurns(); if (!cur) return;
        cur.latest = r.last; cur.status = r.status;
        if (!cur.title || cur.title === 'Task') { cur.title = plainGoal(r.title || '') || 'Task'; save(); }
        render(r);
      }
    } catch (e) { if (cur) body.innerHTML = `<div class="tf-note">${esc(e.message)}</div>`; }
    // Quick while the agent works, slow when idle.
    if (cur) timer = setTimeout(poll, ['running', 'planning', 'synthesizing'].includes(cur.status) ? 2000 : 6000);
  }
  function render(r) {
    show();
    const key = JSON.stringify([r.turns.map((t) => [t.id, t.status, (t.output || '').length]), r.status]);
    q('.tf-status').textContent = r.status ? ({ running: 'working…', planning: 'planning…', synthesizing: 'finishing…', awaiting: 'waiting for approval' }[r.status] || r.status) : '';
    box.dataset.status = r.status || '';
    if (key === renderKey) return; renderKey = key;
    const atBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 80;
    const shown = r.turns.slice(-12);
    body.innerHTML = (r.turns.length > shown.length ? `<div class="tf-note">${r.turns.length - shown.length} earlier turn(s) — ↗ Open for all</div>` : '') +
      shown.map((t) => {
        const msg = messageHtml(t.question || '', t.id);
        const answer = t.output ? `<div class="answer tf-answer">${AOWorkspace.markdown(t.output)}</div>`
          : t.status === 'running' ? '<div class="tf-note">The agent is working…</div>' : `<div class="tf-note">${esc(t.status || 'No answer')}</div>`;
        return `<div class="tf-turn"><div class="tf-q">${msg.text}</div>${msg.files}${answer}</div>`;
      }).join('') + (r.awaiting ? '<div class="tf-note">Waiting for your approval: ↗ Open to review the plan.</div>' : '');
    if (atBottom || !body.dataset.seen) body.scrollTop = body.scrollHeight;
    body.dataset.seen = '1';
  }
  async function send() {
    const goal = input.value.trim(); if (!goal || !cur || sending) return;
    sending = true; form.querySelector('button').disabled = true; q('.tf-error').textContent = '';
    try {
      const team = isTeam(), id = cur.latest || latestTurn(cur.key), path = team ? 'teams/' + (id.startsWith('team:') ? id.slice(5) : id) : 'runs/' + id;
      const busy = ['running', 'planning', 'synthesizing', 'awaiting'].includes(cur.status);
      if (busy) { await api(path + '/queue', 'POST', { goal }); toast('Follow-up queued until the current turn finishes'); }
      else { const r = await api(path + '/reply', 'POST', { goal }); cur.latest = team ? 'team:' + r.id : r.id; cur.status = 'running'; }
      input.value = ''; renderKey = ''; poll();
    } catch (e) { q('.tf-error').textContent = e.message; }
    finally { sending = false; form.querySelector('button').disabled = false; }
  }
  form.onsubmit = (e) => { e.preventDefault(); send(); };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send(); } e.stopPropagation(); });
  box.addEventListener('click', (e) => {
    const b = e.target.closest('[data-tf]'); if (!b || !cur) return;
    if (b.dataset.tf === 'close') close();
    else if (b.dataset.tf === 'min') { cur.min = !cur.min; save(); show(); if (!cur.min) { renderKey = ''; poll(); } }
    else if (b.dataset.tf === 'open') location.hash = '#tasks/' + (cur.latest || latestTurn(cur.key));
  });
  // Drag by the title bar (positions are in page CSS pixels, so the html zoom is taken out).
  q('.tf-head').addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('button') || !cur) return;
    e.preventDefault();
    const z = zoom(), sx = e.clientX / z - cur.x, sy = e.clientY / z - cur.y, head = e.currentTarget;
    head.setPointerCapture(e.pointerId); box.classList.add('dragging');
    const move = (ev) => { cur.x = ev.clientX / z - sx; cur.y = ev.clientY / z - sy; clamp(); };
    const up = () => { head.removeEventListener('pointermove', move); head.removeEventListener('pointerup', up); head.removeEventListener('pointercancel', up); box.classList.remove('dragging'); save(); };
    head.addEventListener('pointermove', move); head.addEventListener('pointerup', up); head.addEventListener('pointercancel', up);
  });
  // Resized from its corner (CSS resize): remember the size.
  new ResizeObserver(() => { if (!cur || box.hidden || cur.min) return; const w = box.offsetWidth, h = box.offsetHeight; if (w && h && (w !== cur.w || h !== cur.h)) { cur.w = w; cur.h = h; save(); } }).observe(box);
  window.addEventListener('resize', () => { if (cur && !box.hidden) clamp(); });
  window.addEventListener('hashchange', () => setTimeout(() => { show(); if (cur && !box.hidden) poll(); }, 0));
  document.addEventListener('visibilitychange', () => { if (!document.hidden && cur) poll(); });
  // "⧉ Pop out" in a task's header.
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-pop-task]'); if (!b) return;
    e.preventDefault(); open(b.dataset.popTask, b.dataset.popTitle || '');
  });
  window.AOTaskFloat = { open, close, current: () => cur && { ...cur } };
  // Reopen after a reload where it was left.
  const saved = load();
  if (saved?.key) { cur = { ...saved, latest: '' }; box.style.width = (saved.w || 440) + 'px'; box.style.height = (saved.h || 520) + 'px'; setTimeout(() => { show(); poll(); }, 1500); }
})();
