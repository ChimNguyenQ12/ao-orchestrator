/* Artifact pop-out: one or many files, each in its own small floating window that stays on screen in every tab
   (same behaviour as a task popped out): drag by the title bar, resize from the corner, minimize, close.
   Runs after artifact-view.js; shares the main page globals (esc, toast). */
(() => {
  const STORE = 'ao.artFloat', MAX = 8;
  const wins = new Map(); // path -> { file, el, x, y, w, h, min }
  let topZ = 901;
  const zoom = () => window.AOPageZoom?.() || 1;
  const save = () => { try { localStorage.setItem(STORE, JSON.stringify([...wins.values()].map(({ file, x, y, w, h, min }) => ({ file, x, y, w, h, min })))); } catch {} };
  const clamp = (win) => {
    const vw = innerWidth / zoom(), vh = innerHeight / zoom(), w = win.el.offsetWidth || win.w, h = win.el.offsetHeight || 60;
    win.x = Math.min(Math.max(0, win.x), Math.max(0, vw - Math.min(w, 120))); win.y = Math.min(Math.max(0, win.y), Math.max(0, vh - Math.min(h, 44)));
    win.el.style.left = win.x + 'px'; win.el.style.top = win.y + 'px';
  };
  const front = (win) => { win.el.style.zIndex = ++topZ; };

  function create(file, place) {
    const el = document.createElement('section');
    el.className = 'art-float'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-label', file.name);
    el.innerHTML = `<header class="af-head" title="Drag to move"><span class="art-icon art-${file.kind}" aria-hidden="true">${AOArtifactView.ICON[file.kind] || '◻'}</span><b title="${esc(file.path)}">${esc(file.name)}</b>
        <button type="button" data-af="tab" title="Show this file in the Artifacts tab">↗</button>
        <a class="button" data-af="dl" href="${AOArtifactView.fileUrl(file.path, true)}" download="${esc(file.name)}" title="Download">⤓</a>
        <button type="button" data-af="min" title="Minimize">–</button>
        <button type="button" data-af="close" title="Close" aria-label="Close">×</button></header>
      <div class="af-body"></div>`;
    document.body.append(el);
    const win = { file, el, x: place.x, y: place.y, w: place.w, h: place.h, min: !!place.min };
    el.style.width = win.w + 'px'; el.style.height = win.h + 'px'; el.classList.toggle('min', win.min);
    el.querySelector('[data-af="min"]').textContent = win.min ? '▢' : '–';
    clamp(win); front(win);
    el.addEventListener('pointerdown', () => front(win), true);
    el.addEventListener('click', (e) => {
      const b = e.target.closest('[data-af]'); if (!b) return;
      if (b.dataset.af === 'close') close(file.path);
      else if (b.dataset.af === 'min') { win.min = !win.min; el.classList.toggle('min', win.min); b.textContent = win.min ? '▢' : '–'; b.title = win.min ? 'Restore' : 'Minimize'; save(); }
      else if (b.dataset.af === 'tab') { location.hash = '#artifacts'; window.AOArtifacts?.show(file.path); }
    });
    // Open-with-default-app buttons inside the viewer (Office files that cannot be shown).
    el.querySelector('.af-body').addEventListener('click', async (e) => {
      const open = e.target.closest('[data-art-open]'); if (!open) return;
      try { await api('artifacts/open', 'POST', { path: open.dataset.artOpen }); toast('Opening with the default app on this computer…'); } catch (err) { toast('Error: ' + err.message, 6000); }
    });
    const head = el.querySelector('.af-head');
    head.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target.closest('button, a')) return;
      e.preventDefault();
      const z = zoom(), sx = e.clientX / z - win.x, sy = e.clientY / z - win.y;
      head.setPointerCapture(e.pointerId); el.classList.add('dragging');
      const move = (ev) => { win.x = ev.clientX / z - sx; win.y = ev.clientY / z - sy; clamp(win); };
      const up = () => { head.removeEventListener('pointermove', move); head.removeEventListener('pointerup', up); head.removeEventListener('pointercancel', up); el.classList.remove('dragging'); save(); };
      head.addEventListener('pointermove', move); head.addEventListener('pointerup', up); head.addEventListener('pointercancel', up);
    });
    new ResizeObserver(() => { if (win.min || !el.isConnected) return; const w = el.offsetWidth, h = el.offsetHeight; if (w && h && (w !== win.w || h !== win.h)) { win.w = w; win.h = h; save(); } }).observe(el);
    wins.set(file.path, win);
    AOArtifactView.fill(file, el.querySelector('.af-body'));
    return win;
  }

  /** Pop out one or many files ({ path, name, kind, size, modified }). Already open ones come to the front. */
  function open(files) {
    const list = (Array.isArray(files) ? files : [files]).filter((f) => f && f.path);
    let n = wins.size, opened = 0, skipped = 0;
    for (const file of list) {
      const have = wins.get(file.path); if (have) { have.min = false; have.el.classList.remove('min'); front(have); continue; }
      if (wins.size >= MAX) { skipped++; continue; }
      const step = (n++ % 8) * 32, vw = innerWidth / zoom();
      create({ path: file.path, name: file.name, kind: file.kind, size: file.size, modified: file.modified },
        { x: Math.max(16, vw - 620 - step), y: 80 + step, w: Math.min(600, Math.max(320, vw - 40)), h: 480 });
      opened++;
    }
    save();
    if (skipped) toast(`At most ${MAX} files can be popped out at once. Close one first.`, 5000);
    else if (opened) toast(opened > 1 ? `${opened} files popped out: they stay visible in every tab.` : 'File popped out: it stays visible in every tab.');
  }
  function close(path) { const win = wins.get(path); if (!win) return; win.el.remove(); wins.delete(path); save(); }
  function closeAll() { for (const p of [...wins.keys()]) close(p); }

  window.addEventListener('resize', () => wins.forEach(clamp));
  window.AOArtifactFloat = { open, close, closeAll, list: () => [...wins.keys()] };

  // Reopen after a reload where they were left.
  try {
    const saved = JSON.parse(localStorage.getItem(STORE) || '[]');
    if (Array.isArray(saved)) for (const s of saved.slice(0, MAX)) if (s?.file?.path && typeof s.file.name === 'string') create({ path: String(s.file.path), name: s.file.name, kind: String(s.file.kind || 'other'), size: +s.file.size || 0, modified: s.file.modified || '' },
      { x: +s.x || 80, y: +s.y || 80, w: +s.w || 560, h: +s.h || 460, min: !!s.min });
  } catch {}
})();
