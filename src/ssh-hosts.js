// Application-owned inventory. SSH files are discovery inputs, never the database.
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { HOME_DIR } from './info.js';
import { readJson, atomicJson } from './storage.js';
import { listSshHosts, attachSavedHosts, sshArgs } from './ssh.js';

const identity = (h) => h.name ? `alias:${h.name}` : `${h.user || ''}@${h.host}:${h.port || 22}`;
export function matchesRemovedSshHost(host, saved, all = [saved], remaining = []) {
  if (identity(host) === saved.id) return true;
  const sameAddress = (s) => !s.id.startsWith('alias:') && host.host === s.host && String(host.port || 22) === String(s.port || 22);
  // An anonymous discovery row may represent one saved login. Never let deleting
  // it remove credentials belonging to another explicit inventory connection.
  return !host.name && !host.user && sameAddress(saved) && all.filter(sameAddress).length === 1 && !remaining.some((h) => identity(h) === saved.id);
}
// Groups are paths such as "PROD/WEB": up to four levels, each a short name.
export function cleanSshGroup(value) {
  const parts = String(value ?? '').split('/').map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (parts.length > 4) throw new Error('Groups can be nested at most four levels deep');
  for (const p of parts) if (p.length > 40 || /[\x00-\x1f\x7f]/.test(p)) throw new Error('Each group name must be 1-40 printable characters');
  return parts.join('/');
}
const inGroup = (group, path) => group === path || group.startsWith(path + '/');
function clean(input) {
  const row = { name: String(input.name || '').trim(), host: String(input.host || '').trim(),
    user: String(input.user || '').trim(), port: String(input.port || '').trim(),
    label: String(input.label || input.saved?.label || '').trim().slice(0, 120),
    group: cleanSshGroup(input.group),
    sources: (Array.isArray(input.sources) ? input.sources : ['saved']).filter((s) => ['config', 'history', 'known_hosts', 'saved'].includes(s)),
    also: (Array.isArray(input.also) ? input.also : []).filter((s) => typeof s === 'string').slice(0, 20) };
  sshArgs(row); return row;
}
export function createSshHostStore({ root = HOME_DIR, discover = listSshHosts } = {}) {
  const fileOf = (uid) => {
    if (!/^[a-z0-9_-]{1,60}$/.test(uid)) throw new Error('Invalid profile ID');
    return path.join(root, 'ssh-hosts', `${uid}.json`);
  };
  function load(uid, saved = []) {
    const file = fileOf(uid); const existing = readJson(file, null);
    if (existing) {
      if (existing.version !== 1 || !Array.isArray(existing.hosts) || !Array.isArray(existing.pendingRemoval)) throw new Error('Invalid SSH inventory. Restore a backup before continuing');
      existing.migratedCredentials ||= [];
      existing.groups ||= [];
      let changed = false;
      for (const s of saved) if (!existing.migratedCredentials.includes(s.id)) {
        existing.migratedCredentials.push(s.id); changed = true;
        if (!existing.pendingRemoval.some((h) => matchesRemovedSshHost(h, s, saved, existing.hosts)) && !existing.hosts.some((h) => matchesRemovedSshHost(h, s, saved))) {
          const row = clean({ ...s, name: s.id.startsWith('alias:') ? s.id.slice(6) : '', sources: ['saved'] });
          existing.hosts.push({ id: randomUUID(), ...row });
        }
      }
      if (changed) atomicJson(file, existing);
      return existing;
    }
    const suggestions = discover(); const hosts = [], seen = new Set();
    // One-time migration preserves the previous UI list. Later reads only use this file.
    for (const input of attachSavedHosts(suggestions.hosts, saved)) {
      try { const row = clean(input); if (!seen.has(identity(row))) { seen.add(identity(row)); hosts.push({ id: randomUUID(), ...row }); } } catch {}
    }
    const data = { version: 1, seededAt: new Date().toISOString(), hosts, groups: [], pendingRemoval: [], migratedCredentials: saved.map((s) => s.id) };
    atomicJson(file, data); return data;
  }
  function upsert(uid, input) {
    const data = load(uid), byId = input.id ? data.hosts.find((h) => h.id === input.id) : null;
    // Callers that do not send a group (import, vault save without the field) keep the host where it is.
    const row = clean({ ...input, group: input.group === undefined ? byId?.group : input.group });
    const previous = input.id ? byId : data.hosts.find((h) => identity(h) === identity(row));
    if (!input.id && previous && input.group === undefined) row.group = previous.group || '';
    if (input.id && !previous) throw new Error('SSH host not found');
    if (data.hosts.some((h) => h.id !== previous?.id && identity(h) === identity(row))) throw new Error('This SSH connection is already in your inventory');
    const next = { id: previous?.id || randomUUID(), ...row };
    if (!data.migratedCredentials.includes(identity(row))) data.migratedCredentials.push(identity(row));
    data.hosts = previous ? data.hosts.map((h) => h.id === previous.id ? next : h) : [...data.hosts, next];
    atomicJson(fileOf(uid), data); return next;
  }
  function remove(uid, id) {
    const data = load(uid), host = data.hosts.find((h) => h.id === id);
    if (!host) throw new Error('SSH host not found');
    data.hosts = data.hosts.filter((h) => h.id !== id);
    if (!data.migratedCredentials.includes(identity(host))) data.migratedCredentials.push(identity(host));
    if (!data.pendingRemoval.some((h) => identity(h) === identity(host))) data.pendingRemoval.push(clean(host));
    atomicJson(fileOf(uid), data); return host;
  }
  function clearPending(uid, removed) {
    const data = load(uid), ids = new Set(removed.map(identity));
    data.pendingRemoval = data.pendingRemoval.filter((h) => !ids.has(identity(h)));
    atomicJson(fileOf(uid), data);
  }
  // Drag-and-drop order from the UI: listed ids first in that order, any others keep their relative order after them.
  function reorder(uid, ids) {
    if (!Array.isArray(ids) || ids.length > 1000 || ids.some((id) => typeof id !== 'string')) throw new Error('Send the host order as a list of host IDs');
    const data = load(uid), byId = new Map(data.hosts.map((h) => [h.id, h])), seen = new Set();
    const first = ids.filter((id) => byId.has(id) && !seen.has(id) && seen.add(id)).map((id) => byId.get(id));
    data.hosts = [...first, ...data.hosts.filter((h) => !seen.has(h.id))];
    atomicJson(fileOf(uid), data); return data.hosts.map((h) => h.id);
  }
  // Groups: an explicit list (so an empty group can exist) plus every group a host is in.
  function addGroup(uid, value) {
    const group = cleanSshGroup(value); if (!group) throw new Error('Enter a group name');
    const data = load(uid);
    if (!data.groups.includes(group)) { data.groups.push(group); atomicJson(fileOf(uid), data); }
    return group;
  }
  // Rename or move a group with its subgroups and hosts. Moving to "" deletes the group: its hosts and
  // subgroups go up one level (to its parent group).
  function renameGroup(uid, fromValue, toValue) {
    const from = cleanSshGroup(fromValue), to = cleanSshGroup(toValue);
    if (!from) throw new Error('Choose a group');
    if (to && inGroup(to, from)) throw new Error('A group cannot move into itself');
    const data = load(uid), move = (g) => inGroup(g, from) ? cleanSshGroup([to, g.slice(from.length + 1)].filter(Boolean).join('/')) : g;
    const hosts = data.hosts.map((h) => ({ ...h, group: move(h.group || '') }));
    const groups = [...new Set(data.groups.map(move).filter(Boolean))];
    data.hosts = hosts; data.groups = groups; atomicJson(fileOf(uid), data);
    return to;
  }
  function deleteGroup(uid, value) {
    const group = cleanSshGroup(value); if (!group) throw new Error('Choose a group');
    return renameGroup(uid, group, group.split('/').slice(0, -1).join('/'));
  }
  function setGroup(uid, id, value) {
    const group = cleanSshGroup(value), data = load(uid), host = data.hosts.find((h) => h.id === id);
    if (!host) throw new Error('SSH host not found');
    host.group = group; atomicJson(fileOf(uid), data); return host;
  }
  // Move several hosts into one group ("" = no group) in a single write.
  function setGroupMany(uid, ids, value) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 5000 || ids.some((id) => typeof id !== 'string')) throw new Error('Select the hosts to move');
    const group = cleanSshGroup(value), data = load(uid), wanted = new Set(ids);
    let moved = 0;
    for (const h of data.hosts) if (wanted.has(h.id)) { h.group = group; moved++; }
    atomicJson(fileOf(uid), data); return moved;
  }
  // Rows of an inventory file (see ssh-inventory-file.js). update=false skips connections already in the
  // inventory; a file without a group column keeps each existing host's group. dryRun only reports.
  // Each result: { line, action: 'add' | 'update' | 'same' | 'skip' | 'error', id, error }.
  function importRows(uid, rows, { update = true, dryRun = false } = {}) {
    if (!Array.isArray(rows)) throw new Error('Nothing to import');
    const data = load(uid), seen = new Map(), results = [];
    let changed = false;
    for (const r of rows) {
      let row;
      try { row = clean({ name: r.alias, host: r.host || r.alias, user: r.user, port: r.port, label: r.name, group: r.group ?? '', sources: ['saved'] }); }
      catch (e) { results.push({ line: r.line, action: 'error', error: e.message }); continue; }
      const key = identity(row);
      if (seen.has(key)) { results.push({ line: r.line, action: 'error', error: `Same connection as line ${seen.get(key)}` }); continue; }
      seen.set(key, r.line);
      const existing = data.hosts.find((h) => identity(h) === key);
      if (existing && !update) { results.push({ line: r.line, action: 'skip', id: existing.id }); continue; }
      const next = { ...(existing || { id: randomUUID(), sources: ['saved'], also: [] }), host: row.host, user: row.user, port: row.port, name: row.name,
        label: row.label || existing?.label || '', group: r.group === undefined ? existing?.group || '' : row.group };
      const same = existing && ['label', 'host', 'user', 'port', 'group'].every((k) => (existing[k] || '') === (next[k] || ''));
      results.push({ line: r.line, action: existing ? (same ? 'same' : 'update') : 'add', id: next.id });
      if (dryRun || same) continue;
      if (existing) Object.assign(existing, next); else data.hosts.push(next);
      if (!data.migratedCredentials.includes(key)) data.migratedCredentials.push(key);
      changed = true;
    }
    if (changed) atomicJson(fileOf(uid), data);
    return results;
  }
  function suggestions(uid) {
    const data = load(uid), own = new Set(data.hosts.map(identity)); const found = discover();
    return { ...found, hosts: found.hosts.map((h) => { try { return clean(h); } catch { return null; } }).filter((h) => h && !own.has(identity(h))) };
  }
  return { load, upsert, remove, clearPending, suggestions, reorder, addGroup, renameGroup, deleteGroup, setGroup, setGroupMany, importRows,
    import(uid, inputs) {
      if (!Array.isArray(inputs) || inputs.length > 500) throw new Error('Select at most 500 SSH hosts');
      const available = suggestions(uid).hosts, wanted = new Set(inputs);
      let added = 0;
      for (const host of available) if (wanted.has(identity(host))) { upsert(uid, host); added++; }
      return added;
    },
  };
}
export const sshHostIdentity = identity;
