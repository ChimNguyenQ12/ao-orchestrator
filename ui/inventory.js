/* Inventory tab: hosts, groups, logins, import and export. The SSH screen only uses what is set up here.
   Runs after the main page script and shares its globals (ssh, api, esc, toast, guard, loadSsh, openSshForm,
   sshGroups, groupParts, groupText, inSshGroup, byName, sshDiagnostics, sshRowId, testSshHost...). */
(() => {
  const ALL = null, UNGROUPED = '';
  const inv = { group: ALL, selected: new Set(), sort: 'group', dir: 1, last: -1, shown: [] };
  let collapsed;
  try { collapsed = new Set(JSON.parse(localStorage.getItem('ao.inv.collapsed') || '[]')); } catch { collapsed = new Set(); }
  const saveCollapsed = () => { try { localStorage.setItem('ao.inv.collapsed', JSON.stringify([...collapsed])); } catch {} };
  const nameOf = (h) => h.label || h.saved?.label || h.name || h.host;
  const loginOf = (h) => h.saved?.credential ? h.saved.credential.label : h.saved ? 'Own password / key' : '';
  const inFilter = (h) => inv.group === ALL || (inv.group === UNGROUPED ? !h.group : inSshGroup(h.group || '', inv.group));
  // Another group, or leaving the tab, starts with nothing selected: a bulk action only acts on what is in view.
  function showGroup(group) {
    if (group !== inv.group) { inv.selected.clear(); inv.last = -1; }
    inv.group = group;
  }
  window.addEventListener('hashchange', () => { if (!location.hash.startsWith('#inventory') && inv.selected.size) { inv.selected.clear(); inv.last = -1; } });

  // Host / IP column sorts IPv4 numerically (10.0.0.9 before 10.0.0.10); names sort after addresses.
  const hostKey = (h) => /^\d{1,3}(\.\d{1,3}){3}$/.test(h.host) ? '1 ' + h.host.split('.').map((p) => p.padStart(3, '0')).join('.') : '2 ' + h.host.toLowerCase();

  function shownHosts() {
    const terms = $('invQ').value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const rows = (ssh?.hosts || []).map((h, i) => ({ h, i })).filter(({ h }) => inFilter(h) &&
      terms.every((t) => [nameOf(h), h.name, h.host, h.user, h.port, groupText(h.group), loginOf(h)].join(' ').toLowerCase().includes(t)));
    const key = { name: (h) => nameOf(h), host: hostKey, port: (h) => String(h.port || 22).padStart(5, '0'), group: (h) => (h.group || '￿') + '\u0000' + nameOf(h), login: (h) => (h.user || '￿') + '\u0000' + (loginOf(h) || '￿') }[inv.sort];
    return rows.sort((a, b) => inv.dir * byName(key(a.h), key(b.h)));
  }

  function renderGroups() {
    const hosts = ssh.hosts, groups = sshGroups();
    const item = (value, label, n, depth = 0, extra = '') => {
      const on = inv.group === value;
      return `<div class="inv-group${on ? ' on' : ''}" role="treeitem" aria-selected="${on}" tabindex="0" data-inv-group="${value === ALL ? '*' : esc(value)}" style="--depth:${depth}">${extra}<span class="inv-group-name">${esc(label)}</span><span class="inv-group-count">${n}</span>${value ? `<span class="inv-group-actions"><button type="button" class="link" data-inv-sub="${esc(value)}" title="New subgroup">+ Sub</button><button type="button" class="link" data-inv-rename="${esc(value)}" title="Rename or move this group">Rename</button><button type="button" class="link inv-danger-link" data-inv-delgroup="${esc(value)}" title="Delete this group; its hosts move up one level">Delete</button></span>` : ''}</div>`;
    };
    const branch = (parent, depth) => groups.filter((g) => groupParent(g) === parent).map((g) => {
      const kids = groups.some((x) => groupParent(x) === g), open = !collapsed.has(g);
      const caret = `<button type="button" class="inv-caret" data-inv-toggle="${esc(g)}" aria-label="${open ? 'Collapse' : 'Expand'} ${esc(groupText(g))}" ${kids ? '' : 'disabled'}>${kids ? (open ? '▾' : '▸') : ''}</button>`;
      return item(g, groupParts(g).pop(), hosts.filter((h) => inSshGroup(h.group || '', g)).length, depth, caret) + (open ? branch(g, depth + 1) : '');
    }).join('');
    $('invGroups').innerHTML = item(ALL, 'All hosts', hosts.length) + item(UNGROUPED, 'Ungrouped', hosts.filter((h) => !h.group).length) + branch('', 0);
  }

  function loginOptions() {
    const v = ssh.vault || {}, creds = ssh.credentials || [];
    const head = '<option value="">Set login…</option>';
    if (!v.unlocked) return head + `<option value="manage">${v.backend === 'hashicorp' ? 'Connect HashiCorp Vault' : 'Unlock the vault'} to assign logins…</option>`;
    return head + (creds.length ? `<optgroup label="Saved logins">${creds.map((c) => `<option value="cred:${esc(c.id)}">${esc(c.label)}${c.label !== c.user ? ' — ' + esc(c.user) : ''}</option>`).join('')}</optgroup>` : '<option disabled>No saved logins yet</option>')
      + '<option value="none">Type the password in the terminal (remove saved login)</option><option value="manage">Manage saved logins…</option>';
  }

  function renderRows() {
    const rows = inv.shown = shownHosts();
    const ids = new Set(ssh.hosts.map((h) => h.id));
    for (const id of inv.selected) if (!ids.has(id)) inv.selected.delete(id);
    $('invRows').innerHTML = rows.length ? rows.map(({ h, i }, at) => {
      const d = sshDiagnostics.get(sshRowId(h)), checked = inv.selected.has(h.id);
      return `<tr data-inv-row="${at}" class="${checked ? 'on' : ''}">
        <td class="inv-check"><input type="checkbox" data-inv-pick="${at}" aria-label="Select ${esc(nameOf(h))}" ${checked ? 'checked' : ''}></td>
        <td><b>${esc(nameOf(h))}</b>${h.name ? `<span class="inv-alias" title="Alias from ~/.ssh/config">${esc(h.name)}</span>` : ''}</td>
        <td class="mono">${esc(h.host)}</td>
        <td class="mono">${esc(h.port || '22')}</td>
        <td>${h.group ? `<button type="button" class="link inv-group-link" data-inv-goto="${esc(h.group)}">${esc(groupText(h.group))}</button>` : '<span class="faint">—</span>'}</td>
        <td class="inv-login"><span class="mono">${h.user ? esc(h.user) : '<span class="faint" title="The user from ~/.ssh/config or your local user name">default user</span>'}</span><span class="dim"> · ${loginOf(h) ? esc(loginOf(h)) : '<span title="Nothing saved: the terminal asks for the password">asks for password</span>'}</span></td>
        <td>${d ? `<span class="inv-status ${d.ok ? 'ok' : 'bad'}" title="${esc(d.message)}">${d.ok ? 'Reachable' : 'Failed'}</span>` : '<span class="faint">—</span>'}</td>
        <td class="inv-row-actions"><button type="button" class="link" data-inv-connect="${i}">Connect</button><button type="button" class="link" data-inv-test="${i}" title="Check that this host is reachable and the login works">Test</button><button type="button" class="link" data-inv-edit="${i}" title="Edit address, name, group and login (double-click the row)">Edit</button><button type="button" class="link inv-danger-link" data-inv-del="${i}" title="Delete this host from the inventory">Delete</button></td>
      </tr>`;
    }).join('') : `<tr><td colspan="8" class="inv-empty">${ssh.hosts.length ? 'No hosts match.' : 'No hosts yet. Add one, import a CSV file or pick hosts from your SSH config.'}</td></tr>`;
    const picked = rows.filter(({ h }) => inv.selected.has(h.id)).length;
    $('invAll').checked = rows.length > 0 && picked === rows.length; $('invAll').indeterminate = picked > 0 && picked < rows.length;
    $('invCount').textContent = `${rows.length} of ${ssh.hosts.length} hosts`;
    $('invBulk').hidden = !inv.selected.size;
    $('invSelCount').textContent = `${inv.selected.size} selected`;
    $('invLogin').innerHTML = loginOptions();
    document.querySelectorAll('#v-inventory .inv-sort').forEach((b) => b.setAttribute('aria-sort', b.dataset.sort === inv.sort ? (inv.dir > 0 ? 'ascending' : 'descending') : 'none'));
  }

  window.renderInventory = function renderInventory() {
    if (!ssh || !$('v-inventory')) return;
    if (inv.group && !sshGroups().includes(inv.group)) showGroup(ALL);
    renderGroups(); renderRows();
  };

  const selectedIds = () => [...inv.selected];
  async function bulk(action, extra, done) {
    const ids = selectedIds(); if (!ids.length) return;
    const r = await api('ssh/hosts/bulk', 'POST', { ids, action, ...extra });
    await loadSsh();
    toast(r.errors?.length ? `${done(r.done)} ${r.errors.length} failed: ${r.errors[0].error}` : done(r.done), r.errors?.length ? 8000 : 3000);
    return r;
  }
  function chooseGroup(title, button, value = '') {
    $('invGroupTitle').textContent = title; $('invGroupSave').textContent = button;
    $('invGroupInput').value = value;
    $('invGroupList').replaceChildren(...sshGroups().map((g) => Object.assign(document.createElement('option'), { value: g })));
    return new Promise((resolve) => {
      let picked = null;
      $('invGroupSave').onclick = () => { picked = groupParts($('invGroupInput').value.trim()).map((p) => p.trim()).filter(Boolean).join('/'); $('dlgInvGroup').close(); };
      $('invGroupInput').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); $('invGroupSave').click(); } };
      $('dlgInvGroup').addEventListener('close', () => resolve(picked), { once: true });
      $('dlgInvGroup').showModal(); $('invGroupInput').focus();
    });
  }
  async function download(ids) {
    const r = await fetch('/api/ssh/inventory/export' + (ids?.length ? '?ids=' + ids.map(encodeURIComponent).join(',') : ''));
    if (!r.ok) throw new Error('Export failed: ' + r.statusText);
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(await r.blob()), download: 'ao-inventory.csv' });
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }
  async function testMany(hosts) {
    let ok = 0, next = 0;
    const worker = async () => { while (next < hosts.length) { const h = hosts[next++]; try { if ((await testSshHost(h)).ok) ok++; } catch {} } };
    toast(`Testing ${hosts.length} host${hosts.length > 1 ? 's' : ''}…`);
    await Promise.all(Array.from({ length: Math.min(4, hosts.length) }, worker));
    toast(`${ok} of ${hosts.length} reachable`);
  }
  async function deleteHosts(hosts) {
    if (!await appConfirm(`Delete ${hosts.length === 1 ? nameOf(hosts[0]) : hosts.length + ' hosts'} from the inventory? Their saved login links are removed too. SSH config, known_hosts and open terminals stay unchanged.`)) return;
    inv.selected = new Set(selectedIds().filter((id) => !hosts.some((h) => h.id === id)));
    const r = await api('ssh/hosts/bulk', 'POST', { ids: hosts.map((h) => h.id), action: 'delete' });
    taskHosts = taskHosts.filter((target) => !hosts.some((h) => hostKey(target) === hostKey(h)));
    await loadSsh();
    toast(`${r.done} deleted${r.pendingCredentialRemoval ? '. Saved logins are removed when the vault is unlocked.' : ''}`);
  }

  /* ---------- Groups panel ---------- */
  $('invGroups').onclick = guard(async (e) => {
    const toggle = e.target.closest('[data-inv-toggle]');
    if (toggle) { const g = toggle.dataset.invToggle; if (collapsed.has(g)) collapsed.delete(g); else collapsed.add(g); saveCollapsed(); return renderGroups(); }
    const sub = e.target.closest('[data-inv-sub]'), ren = e.target.closest('[data-inv-rename]'), del = e.target.closest('[data-inv-delgroup]');
    if (sub) {
      const parent = sub.dataset.invSub, name = await sshGroupName(`New subgroup inside ${groupText(parent)}:`, '', 'New subgroup'); if (!name) return;
      collapsed.delete(parent); saveCollapsed();
      await api('ssh/groups', 'POST', { group: parent + '/' + name }); showGroup(parent + '/' + name); await loadSsh(); return toast(`Group ${groupText(parent + '/' + name)} created`);
    }
    if (ren) {
      const from = ren.dataset.invRename;
      const to = await sshGroupName('Rename the group. Edit the path to move it with its hosts and subgroups, e.g. STAGE/DB. An existing group name merges them.', from, 'Rename group');
      if (to == null || to === from) return; if (!to) throw new Error('Enter a group name');
      await api('ssh/groups/rename', 'POST', { from, to }); if (inv.group === from) inv.group = to; await loadSsh(); return toast(`Group renamed to ${groupText(to)}`);
    }
    if (del) {
      const g = del.dataset.invDelgroup, n = ssh.hosts.filter((h) => inSshGroup(h.group || '', g)).length, up = groupParent(g);
      if (!await appConfirm(`Delete group ${groupText(g)}? ${n ? `Its ${n} host${n > 1 ? 's' : ''} and subgroups move ${up ? 'to ' + groupText(up) : 'out of any group'}. ` : ''}No host is deleted.`)) return;
      await api('ssh/groups/delete', 'POST', { group: g }); if (inv.group && inSshGroup(inv.group, g)) showGroup(up || ALL); await loadSsh(); return toast(`Group ${groupText(g)} deleted`);
    }
    const row = e.target.closest('[data-inv-group]');
    if (row) { showGroup(row.dataset.invGroup === '*' ? ALL : row.dataset.invGroup); window.renderInventory(); $('invGroups').querySelector('.inv-group.on')?.focus(); }
  });
  $('invGroups').onkeydown = (e) => {
    const row = e.target.closest?.('[data-inv-group]'); if (!row || e.target !== row) return;
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); row.click(); }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault(); const all = [...$('invGroups').querySelectorAll('[data-inv-group]')]; all[all.indexOf(row) + (e.key === 'ArrowDown' ? 1 : -1)]?.focus();
    }
  };

  /* ---------- Table ---------- */
  $('invQ').oninput = () => { inv.last = -1; renderRows(); };
  document.querySelectorAll('#v-inventory .inv-sort').forEach((b) => { b.onclick = () => { inv.dir = inv.sort === b.dataset.sort ? -inv.dir : 1; inv.sort = b.dataset.sort; renderRows(); }; });
  $('invAll').onchange = () => { for (const { h } of inv.shown) { if ($('invAll').checked) inv.selected.add(h.id); else inv.selected.delete(h.id); } renderRows(); };
  // Tick a box (or click a row) to pick a host; Shift picks the whole range from the last one.
  function pick(at, on, range) {
    const [from, to] = range && inv.last >= 0 ? [Math.min(inv.last, at), Math.max(inv.last, at)] : [at, at];
    for (let k = from; k <= to; k++) { const id = inv.shown[k]?.h.id; if (!id) continue; if (on) inv.selected.add(id); else inv.selected.delete(id); }
    inv.last = at; renderRows();
  }
  $('invRows').addEventListener('click', (e) => {
    const box = e.target.closest('[data-inv-pick]'); if (box) pick(+box.dataset.invPick, box.checked, e.shiftKey);
  });
  $('invRows').onclick = guard(async (e) => {
    const hostAt = (attr) => { const b = e.target.closest(`[data-${attr}]`); return b ? ssh.hosts[+b.dataset[attr.replace(/-([a-z])/g, (_, c) => c.toUpperCase())]] : null; };
    const go = e.target.closest('[data-inv-goto]');
    if (go) { showGroup(go.dataset.invGoto); return window.renderInventory(); }
    let h;
    if ((h = hostAt('inv-edit'))) return openSshForm(h);
    if ((h = hostAt('inv-test'))) return testSshHost(h, e.target.closest('button'));
    if ((h = hostAt('inv-del'))) return deleteHosts([h]);
    if ((h = hostAt('inv-connect'))) { location.hash = '#ssh'; return connectSshHost(ssh.hosts.indexOf(h)); }
    // Clicking elsewhere on a row toggles it, like ticking its box.
    const row = !e.target.closest('button, a, input, select') && e.target.closest('[data-inv-row]');
    if (row) { const at = +row.dataset.invRow; pick(at, !inv.selected.has(inv.shown[at].h.id), e.shiftKey); }
  });

  // Double-click a row to edit that host (the two clicks before it toggle the selection back to where it was).
  $('invRows').ondblclick = (e) => {
    const row = !e.target.closest('button, a, input, select') && e.target.closest('[data-inv-row]');
    if (row && inv.shown[+row.dataset.invRow]) openSshForm(inv.shown[+row.dataset.invRow].h);
  };

  /* ---------- Bulk actions ---------- */
  $('invClear').onclick = () => { inv.selected.clear(); inv.last = -1; renderRows(); };
  $('invMove').onclick = guard(async () => {
    const group = await chooseGroup(`Move ${inv.selected.size} host${inv.selected.size > 1 ? 's' : ''} to group`, 'Move', inv.group || ''); if (group == null) return;
    await bulk('group', { group }, (n) => group ? `${n} moved to ${groupText(group)}` : `${n} taken out of their group`);
  });
  $('invUngroup').onclick = guard(() => bulk('group', { group: '' }, (n) => `${n} taken out of their group`));
  $('invLogin').onchange = guard(async () => {
    const v = $('invLogin').value; $('invLogin').value = '';
    if (!v) return;
    if (v === 'manage') return (location.hash = '#credentials');
    const cred = v.startsWith('cred:') ? (ssh.credentials || []).find((c) => 'cred:' + c.id === v) : null;
    const n = inv.selected.size;
    const msg = cred ? `Log in to ${n} host${n > 1 ? 's' : ''} as ${cred.user} with “${cred.label}”? Their user becomes ${cred.user}.` : `Remove the saved login from ${n} host${n > 1 ? 's' : ''}? The terminal will ask for the password.`;
    if (!await appConfirm(msg)) return;
    await bulk('login', { credentialId: cred ? cred.id : '' }, (k) => cred ? `${k} now log in with ${cred.label}` : `Saved login removed from ${k}`);
  });
  $('invTest').onclick = guard(() => testMany(ssh.hosts.filter((h) => inv.selected.has(h.id))));
  $('invDelete').onclick = guard(() => deleteHosts(ssh.hosts.filter((h) => inv.selected.has(h.id))));
  $('invExportSel').onclick = guard(() => download(selectedIds()));

  /* ---------- Header actions ---------- */
  $('invAdd').onclick = () => ssh && openSshForm(null, inv.group || '');
  $('invNewGroup').onclick = guard(async () => {
    const parent = inv.group || '';
    const group = await sshGroupName('Group name. Use / for a subgroup, e.g. PROD or PROD/WEB.', parent ? parent + '/' : '', 'New group'); if (!group) return;
    await api('ssh/groups', 'POST', { group }); showGroup(group); await loadSsh(); toast(`Group ${groupText(group)} created`);
  });
  $('invExport').onclick = guard(() => download());
  $('invDiscover').onclick = guard(async () => {
    const data = await api('ssh/suggestions');
    $('sshImportList').innerHTML = data.hosts.length ? data.hosts.map((h) => `<label class="opts"><input type="checkbox" data-import-host value="${esc(sshRowId(h))}"> <span><b>${esc(h.name || h.host)}</b><br><span class="dim mono">${esc(h.user || 'default user')}@${esc(h.host)}:${esc(h.port || 22)}</span></span></label>`).join('') : '<p class="empty">No new suggestions. Already imported connections are excluded.</p>';
    $('sshImportSend').disabled = !data.hosts.length;
    $('sshImportDialog').showModal();
  });
  $('sshImportSend').onclick = guard(async () => {
    const hosts = [...$('sshImportList').querySelectorAll('[data-import-host]:checked')].map((x) => x.value);
    if (!hosts.length) return toast('Select at least one host to import.');
    const result = await api('ssh/import', 'POST', { hosts }); $('sshImportDialog').close(); await loadSsh(); toast(`Imported ${result.added} connections.`);
  });

  /* ---------- Import CSV ---------- */
  const TEMPLATE = 'name,host,port,user,group,credential,ssh_alias\r\nWEB 01,192.0.2.11,22,root,PROD/WEB,,\r\nDB 01,192.0.2.21,2222,oracle,PROD/DB,,\r\n';
  const ACTION = { add: 'New', update: 'Update', same: 'No change', skip: 'Skip', error: 'Error' };
  let previewTimer = 0, previewSeq = 0, lastPreview = null;
  const importMode = () => document.querySelector('input[name="invMode"]:checked')?.value !== 'skip';
  async function preview() {
    const text = $('invText').value, seq = ++previewSeq;
    $('invImportApply').disabled = true; lastPreview = null;
    if (!text.trim()) { $('invPreview').innerHTML = ''; return; }
    $('invPreview').innerHTML = '<p class="dim">Checking…</p>';
    try {
      const r = await api('ssh/inventory/import', 'POST', { text, update: importMode() });
      if (seq !== previewSeq) return;
      lastPreview = r;
      const s = r.summary, count = (s.add || 0) + (s.update || 0);
      const parts = [['add', 'new'], ['update', 'to update'], ['same', 'unchanged'], ['skip', 'skipped'], ['error', 'with errors']].filter(([k]) => s[k]).map(([k, w]) => `<b class="inv-act-${k}">${s[k]}</b> ${w}`);
      $('invPreview').innerHTML = `<p>${parts.join(' · ')}${r.warnings ? ` · <b class="inv-act-warn">${r.warnings}</b> login warning${r.warnings > 1 ? 's' : ''}` : ''}</p>
        <div class="inv-preview-table"><table><thead><tr><th>Line</th><th>Result</th><th>Name</th><th>Address</th><th>Group</th><th>Login</th></tr></thead><tbody>${r.rows.slice(0, 500).map((row) => `<tr>
          <td class="mono">${row.line}</td><td><span class="inv-act inv-act-${row.action}">${ACTION[row.action] || row.action}</span></td>
          <td>${esc(row.name)}</td><td class="mono">${esc(row.address)}</td><td>${row.group === undefined || row.group === '' ? '<span class="faint">—</span>' : esc(groupText(row.group))}</td>
          <td>${row.error ? `<span class="inv-act-error">${esc(row.error)}</span>` : row.warning ? `<span class="inv-act-warn">${esc(row.warning)}</span>` : esc(row.login || '')}</td></tr>`).join('')}</tbody></table></div>
        ${r.rows.length > 500 ? `<p class="dim">Showing the first 500 of ${r.rows.length} rows.</p>` : ''}`;
      $('invImportApply').disabled = !count;
      $('invImportApply').textContent = count ? `Import ${count} host${count > 1 ? 's' : ''}` : 'Import';
    } catch (e) { if (seq === previewSeq) $('invPreview').innerHTML = `<p class="inv-act-error">${esc(e.message)}</p>`; }
  }
  const schedulePreview = () => { clearTimeout(previewTimer); previewTimer = setTimeout(preview, 350); };
  $('invImport').onclick = () => {
    $('invText').value = ''; $('invFile').value = ''; $('invFileName').textContent = ''; $('invPreview').innerHTML = '';
    $('invImportApply').disabled = true; $('invImportApply').textContent = 'Import';
    $('dlgInvImport').showModal(); $('invText').focus();
  };
  $('invText').oninput = schedulePreview;
  document.querySelectorAll('input[name="invMode"]').forEach((r) => { r.onchange = schedulePreview; });
  $('invFile').onchange = guard(async () => {
    const f = $('invFile').files[0]; if (!f) return;
    if (f.size > 2_000_000) throw new Error('The file is larger than 2 MB. Split it and import the parts.');
    $('invText').value = await f.text(); $('invFileName').textContent = f.name; preview();
  });
  $('invTemplate').onclick = (e) => {
    e.preventDefault();
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob(['﻿' + TEMPLATE], { type: 'text/csv' })), download: 'ao-inventory-template.csv' });
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  };
  $('invImportApply').onclick = guard(async () => {
    if (!lastPreview) return;
    $('invImportApply').disabled = true;
    try {
      const r = await api('ssh/inventory/import', 'POST', { text: $('invText').value, update: importMode(), apply: true });
      $('dlgInvImport').close(); await loadSsh();
      const s = r.summary;
      toast(`Imported: ${s.add || 0} new, ${s.update || 0} updated${s.error ? `, ${s.error} with errors` : ''}${r.warnings ? `, ${r.warnings} login warnings` : ''}`, r.warnings || s.error ? 8000 : 4000);
    } finally { $('invImportApply').disabled = false; }
  });

  if (typeof curView !== 'undefined' && curView === 'inventory' && ssh) window.renderInventory();
})();
