// UI state that belongs to this computer, not to one browser: the SSH tabs (names, layout, which terminal is in
// which tab, terminals to reopen after a restart...). Stored per user in this machine's Orchestrator home, never in
// the shared sessions folder, so each machine keeps its own SSH tabs.
import fs from 'node:fs';
import path from 'node:path';
import { HOME_DIR } from './info.js';
import { atomicJson } from './storage.js';

export const UI_STATE_KEY = /^ao\.ssh\.[A-Za-z0-9._-]{1,60}$/;
const MAX_VALUE = 64 * 1024, MAX_KEYS = 40;
const file = (uid) => path.join(HOME_DIR, 'ui-state', `${String(uid).replace(/[^A-Za-z0-9._-]/g, '_')}.json`);

export function readUiState(uid) {
  try {
    const v = JSON.parse(fs.readFileSync(file(uid), 'utf8'));
    const values = Object.fromEntries(Object.entries(v?.values || {}).filter(([k, x]) => UI_STATE_KEY.test(k) && typeof x === 'string'));
    return { saved: true, values };
  } catch { return { saved: false, values: {} }; }
}

/** Merges { key: string | null } (null removes the key). Keys outside ao.ssh.* are refused. */
export function writeUiState(uid, changes = {}) {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new Error('Send { values: { key: value } }');
  const { values } = readUiState(uid);
  for (const [k, v] of Object.entries(changes)) {
    if (!UI_STATE_KEY.test(k)) throw new Error(`Not a machine setting: ${k}`);
    if (v === null) { delete values[k]; continue; }
    if (typeof v !== 'string' || v.length > MAX_VALUE) throw new Error(`Invalid value for ${k}`);
    values[k] = v;
  }
  if (Object.keys(values).length > MAX_KEYS) throw new Error('Too many machine settings');
  fs.mkdirSync(path.dirname(file(uid)), { recursive: true });
  atomicJson(file(uid), { v: 1, values });
  return values;
}

// A blocking script loaded before the page's own: puts this machine's saved values into the browser's storage
// (the page reads them synchronously at start). The first time, the browser's existing SSH tabs are adopted.
export function uiStateScript(uid) {
  const { saved, values } = readUiState(uid);
  return `(()=>{try{const s=${JSON.stringify(values)},saved=${saved},own=/^ao\\.ssh\\./;
if(saved){for(const k of Object.keys(localStorage))if(own.test(k)&&!(k in s))localStorage.removeItem(k);for(const k in s)localStorage.setItem(k,s[k]);}
else{const up={};for(const k of Object.keys(localStorage))if(own.test(k))up[k]=localStorage.getItem(k);
fetch('/api/ui-state',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({values:up})}).catch(()=>{});}}catch{}})();
`;
}
