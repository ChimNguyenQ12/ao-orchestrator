/* Artifacts tab: files tasks produced (artifacts/<task>/...), with preview, download, open and delete.
   Runs after the main page script and shares its globals (api, esc, toast, guard, appConfirm, curView). */
(() => {
  const KINDS = [['', 'All'], ['sheet', 'Spreadsheets'], ['doc', 'Documents'], ['pdf', 'PDF'], ['slides', 'Slides'], ['image', 'Images'], ['video', 'Videos'], ['audio', 'Audio'], ['text', 'Text'], ['archive', 'Archives'], ['other', 'Other']];
  const ICON = { sheet: '▦', doc: '▤', pdf: '◧', slides: '◨', image: '🖼', video: '▶', audio: '♪', text: '≡', archive: '◫', other: '◻' };
  const art = { data: null, json: '', kind: '', open: '', selected: new Set(), collapsed: new Set(), timer: 0 };
  const fileUrl = (p, download) => `/api/artifacts/file?path=${encodeURIComponent(p)}${download ? '&download=1' : ''}`;
  const size = (n) => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(1)} GB`;
  const when = (iso) => { if (!iso) return ''; const d = new Date(iso), now = new Date(); return d.toDateString() === now.toDateString() ? d.toTimeString().slice(0, 5) : d.toISOString().slice(0, 10) + ' ' + d.toTimeString().slice(0, 5); };
  const allFiles = () => (art.data?.folders || []).flatMap((f) => f.files.map((x) => ({ ...x, folder: f })));

  function render() {
    const data = art.data; if (!data) return;
    const terms = $('artQ').value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const counts = {}; for (const f of allFiles()) counts[f.kind] = (counts[f.kind] || 0) + 1;
    $('artKinds').innerHTML = KINDS.filter(([k]) => !k || counts[k]).map(([k, label]) => `<button type="button" class="art-kind${art.kind === k ? ' on' : ''}" data-art-kind="${k}" aria-pressed="${art.kind === k}">${label}${k ? ` <span>${counts[k]}</span>` : ''}</button>`).join('');
    const known = new Set(allFiles().map((f) => f.path));
    for (const p of art.selected) if (!known.has(p)) art.selected.delete(p);
    let shown = 0;
    const html = data.folders.map((folder) => {
      const files = folder.files.filter((f) => (!art.kind || f.kind === art.kind) && terms.every((t) => `${f.name} ${f.dir} ${folder.title} ${folder.key}`.toLowerCase().includes(t)));
      if (!files.length && (terms.length || art.kind || !folder.key)) return '';
      shown += files.length;
      const open = !art.collapsed.has(folder.key);
      return `<div class="art-folder" data-art-folder="${esc(folder.key)}">
        <div class="art-folder-head">
          <button type="button" class="art-caret" data-art-toggle="${esc(folder.key)}" aria-expanded="${open}" aria-label="${open ? 'Collapse' : 'Expand'}">${open ? '▾' : '▸'}</button>
          <div class="art-folder-title"><b title="${esc(folder.title)}">${esc(folder.title)}</b><span class="dim">${folder.files.length} file${folder.files.length === 1 ? '' : 's'} · ${size(folder.size)}${folder.modified ? ' · ' + when(folder.modified) : ''}${folder.status ? ' · ' + esc(folder.status) : ''}</span></div>
          <div class="art-folder-actions">${folder.task ? `<a class="link" href="#tasks/${esc(folder.task)}" title="Open the task that produced these files">Task</a>` : ''}${folder.files.length ? `<button type="button" class="link" data-art-popfolder="${esc(folder.key)}" title="Pop out the files shown in this folder, each in a floating window">⧉ Pop out</button>` : ''}${folder.key && folder.files.length ? `<a class="link" href="/api/artifacts/folder?path=${encodeURIComponent(folder.key)}" download title="Download the whole folder">Download all</a>` : ''}<button type="button" class="link" data-art-reveal="${esc(folder.key)}" title="Show in the file manager">Show</button>${folder.key ? `<button type="button" class="link inv-danger-link" data-art-delfolder="${esc(folder.key)}">Delete</button>` : ''}</div>
        </div>
        ${open ? `<ul class="art-files">${files.map((f) => `<li class="art-file${art.open === f.path ? ' on' : ''}" data-art-file="${esc(f.path)}" tabindex="0" title="${esc(f.path)}">
          <input type="checkbox" data-art-pick="${esc(f.path)}" aria-label="Select ${esc(f.name)}" ${art.selected.has(f.path) ? 'checked' : ''}>
          <span class="art-icon art-${f.kind}" aria-hidden="true">${ICON[f.kind]}</span>
          <span class="art-name">${esc(f.name)}${f.dir ? `<small>${esc(f.dir)}/</small>` : ''}</span>
          <span class="art-meta">${size(f.size)}</span><span class="art-meta">${when(f.modified)}</span>
          <button type="button" class="link art-pop" data-art-pop="${esc(f.path)}" title="Pop out: open in a floating window" aria-label="Pop out ${esc(f.name)}">⧉</button>
        </li>`).join('') || '<li class="art-none dim">No files yet</li>'}</ul>` : ''}
      </div>`;
    }).join('');
    $('artList').innerHTML = html || `<div class="art-empty"><b>${allFiles().length ? 'No files match.' : 'No artifacts yet.'}</b><p class="dim">Files a task produces for you (Excel reports, documents, images, videos) appear here. Ask for one in a task, for example "summarise the results in an Excel file". Folder: <span class="mono">${esc(data.root)}</span></p></div>`;
    $('artCount').textContent = `${shown} file${shown === 1 ? '' : 's'}${data.truncated ? ' (first 5000)' : ''}`;
    $('artBulk').hidden = !art.selected.size; $('artSelCount').textContent = `${art.selected.size} selected`;
    if (art.open && !known.has(art.open)) { art.open = ''; preview(); }
  }

  async function load(quiet) {
    try {
      const data = await api('artifacts'), json = JSON.stringify(data);
      if (json === art.json) return;
      art.json = json; art.data = data; render();
      if (!art.open) preview();
    } catch (e) { if (!quiet) toast('Error: ' + e.message, 6000); }
  }
  window.renderArtifacts = () => { load(false); clearInterval(art.timer); art.timer = setInterval(() => { if (typeof curView !== 'undefined' && curView !== 'artifacts') return clearInterval(art.timer); if (!document.hidden) load(true); }, 4000); };

  // Preview: the shared viewer (artifact-view.js) reads images, video, audio, PDF, Markdown, JSON, CSV, HTML, text and Word/Excel/PowerPoint files.
  async function preview() {
    const box = $('artPreview'), f = allFiles().find((x) => x.path === art.open);
    if (!f) { box.innerHTML = `<div class="art-preview-empty dim">Select a file to preview it.</div>`; return; }
    const head = `<div class="art-preview-head"><div><b>${esc(f.name)}</b><span class="dim">${size(f.size)} · ${when(f.modified)} · ${esc(f.folder.title)}</span></div>
      <div class="art-preview-actions"><button type="button" class="link" data-art-pop="${esc(f.path)}" title="Open this file in a floating window that stays visible in every tab">⧉ Pop out</button><a class="link" href="${fileUrl(f.path, true)}" download="${esc(f.name)}">Download</a><button type="button" class="link" data-art-open="${esc(f.path)}" title="Open with this computer's default app">Open</button><button type="button" class="link" data-art-reveal-file="${esc(f.path)}">Show in folder</button><a class="link" href="${fileUrl(f.path)}" target="_blank" rel="noopener">New tab</a><button type="button" class="link inv-danger-link" data-art-del="${esc(f.path)}">Delete</button></div></div>`;
    box.innerHTML = head + '<div class="art-view"></div>';
    AOArtifactView.fill(f, box.querySelector('.art-view'));
  }
  // Pop out: each file in its own floating window (artifact-float.js), above every tab.
  function popOut(paths) {
    const files = paths.map((p) => allFiles().find((x) => x.path === p)).filter(Boolean);
    if (!files.length) return toast('Choose a file first');
    AOArtifactFloat.open(files);
  }
  function show(p) { art.open = p; render(); preview(); }
  async function remove(paths, label) {
    if (!await appConfirm(`Delete ${label}? The ${paths.length > 1 ? 'files are' : 'file is'} removed from the artifacts folder on disk.`)) return;
    await api('artifacts/delete', 'POST', { paths });
    for (const p of paths) art.selected.delete(p);
    if (paths.some((p) => art.open === p || art.open.startsWith(p + '/'))) art.open = '';
    art.json = ''; await load(false); toast(paths.length > 1 ? `${paths.length} deleted` : 'Deleted');
  }

  $('artList').onclick = guard(async (e) => {
    const t = e.target;
    const toggle = t.closest('[data-art-toggle]');
    if (toggle) { const k = toggle.dataset.artToggle; if (art.collapsed.has(k)) art.collapsed.delete(k); else art.collapsed.add(k); return render(); }
    const pick = t.closest('[data-art-pick]');
    if (pick) { if (pick.checked) art.selected.add(pick.dataset.artPick); else art.selected.delete(pick.dataset.artPick); return render(); }
    const pop = t.closest('[data-art-pop]');
    if (pop) return popOut([pop.dataset.artPop]);
    const popFolder = t.closest('[data-art-popfolder]');
    if (popFolder) { const f = art.data.folders.find((x) => x.key === popFolder.dataset.artPopfolder), terms = $('artQ').value.trim().toLowerCase().split(/\s+/).filter(Boolean); return popOut(f.files.filter((x) => (!art.kind || x.kind === art.kind) && terms.every((q) => `${x.name} ${x.dir} ${f.title} ${f.key}`.toLowerCase().includes(q))).map((x) => x.path)); }
    const rev = t.closest('[data-art-reveal]');
    if (rev) return api('artifacts/open', 'POST', { path: rev.dataset.artReveal, reveal: true });
    const delFolder = t.closest('[data-art-delfolder]');
    if (delFolder) { const f = art.data.folders.find((x) => x.key === delFolder.dataset.artDelfolder); return remove([f.key], `all ${f.files.length} files of “${f.title}”`); }
    const file = !t.closest('a, button, input') && t.closest('[data-art-file]');
    if (file) show(file.dataset.artFile);
  });
  $('artList').onkeydown = (e) => {
    const file = e.target.closest?.('[data-art-file]'); if (!file || e.target !== file) return;
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); show(file.dataset.artFile); }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); const all = [...$('artList').querySelectorAll('[data-art-file]')]; all[all.indexOf(file) + (e.key === 'ArrowDown' ? 1 : -1)]?.focus(); }
    else if (e.key === 'Delete') { e.preventDefault(); const f = allFiles().find((x) => x.path === file.dataset.artFile); if (f) guard(() => remove([f.path], f.name))(); }
  };
  $('artPreview').onclick = guard(async (e) => {
    const pop = e.target.closest('[data-art-pop]');
    if (pop) return popOut([pop.dataset.artPop]);
    const open = e.target.closest('[data-art-open]'), rev = e.target.closest('[data-art-reveal-file]'), del = e.target.closest('[data-art-del]');
    if (open) { await api('artifacts/open', 'POST', { path: open.dataset.artOpen }); return toast('Opening with the default app on this computer…'); }
    if (rev) return api('artifacts/open', 'POST', { path: rev.dataset.artRevealFile, reveal: true });
    if (del) { const f = allFiles().find((x) => x.path === del.dataset.artDel); return remove([del.dataset.artDel], f?.name || 'this file'); }
  });
  $('artKinds').onclick = (e) => { const b = e.target.closest('[data-art-kind]'); if (b) { art.kind = b.dataset.artKind; render(); } };
  $('artQ').oninput = () => render();
  $('artRefresh').onclick = guard(async () => { art.json = ''; await load(false); toast('Refreshed'); });
  $('artReveal').onclick = guard(() => api('artifacts/open', 'POST', { path: '', reveal: true }));
  $('artPopSel').onclick = () => popOut([...art.selected]);
  $('artClear').onclick = () => { art.selected.clear(); render(); };
  $('artDeleteSel').onclick = guard(() => remove([...art.selected], `${art.selected.size} file${art.selected.size > 1 ? 's' : ''}`));

  window.AOArtifacts = { show: (p) => { if (!art.data) return; art.open = p; render(); preview(); } };
  if (typeof curView !== 'undefined' && curView === 'artifacts') window.renderArtifacts();
})();
