// Danh sách máy SSH đã biết: gộp từ ~/.ssh/config, ~/.ssh/known_hosts và lịch sử lệnh `ssh` trong shell.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const home = os.homedir();
const sshDir = path.join(home, '.ssh');
const SAFE = /^[A-Za-z0-9._-]+$/;

const read = (f) => {
  try {
    return fs.readFileSync(f, 'utf8');
  } catch {
    return '';
  }
};

function parseConfig(file, blocks = [], depth = 0) {
  let cur = null;
  for (const raw of read(file).split(/\r?\n/)) {
    const m = /^\s*([A-Za-z]+)(?:\s*=\s*|\s+)(.+?)\s*$/.exec(raw);
    if (!m || raw.trim().startsWith('#')) continue;
    const key = m[1].toLowerCase();
    const val = m[2].replace(/^"(.*)"$/, '$1');
    if (key === 'include' && depth < 3) {
      for (const pat of val.split(/\s+/)) {
        const p = pat.replace(/^~(?=[\\/])/, home);
        const abs = path.isAbsolute(p) ? p : path.join(sshDir, p);
        const rx = new RegExp('^' + path.basename(abs).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
        let names = [];
        try {
          names = fs.readdirSync(path.dirname(abs)).filter((n) => rx.test(n));
        } catch {}
        for (const n of names) parseConfig(path.join(path.dirname(abs), n), blocks, depth + 1);
      }
    } else if (key === 'host') {
      cur = { patterns: val.split(/\s+/), opts: {} };
      blocks.push(cur);
    } else if (key === 'match') {
      cur = null;
    } else if (cur && !(key in cur.opts)) {
      cur.opts[key] = val;
    }
  }
  return blocks;
}

function parseKnownHosts() {
  const hosts = [];
  let hashed = 0;
  const seen = new Set();
  for (const line of read(path.join(sshDir, 'known_hosts')).split(/\r?\n/)) {
    const t = line.trim().split(/\s+/);
    if (!t[0] || t[0].startsWith('#')) continue;
    if (t[0].startsWith('@')) t.shift();
    if (t[0].startsWith('|')) {
      hashed++;
      continue;
    }
    const names = t[0].split(',').map((h) => {
      const m = /^\[(.+)\]:(\d+)$/.exec(h);
      return m ? { host: m[1], port: m[2] } : { host: h, port: '' };
    });
    const k = `${names[0].host}:${names[0].port}`;
    if (seen.has(k)) continue;
    seen.add(k);
    hosts.push({ ...names[0], also: names.slice(1).map((n) => n.host) });
  }
  return { hosts, hashed };
}

const ARG_FLAGS = 'bcDEeFIiJLlmOopQRSWw';

function parseHistory() {
  const files = [
    path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'PowerShell', 'PSReadLine', 'ConsoleHost_history.txt'),
    path.join(home, '.local', 'share', 'powershell', 'PSReadLine', 'ConsoleHost_history.txt'),
    path.join(home, '.bash_history'),
    path.join(home, '.zsh_history'),
  ];
  const found = new Map();
  for (const f of files) {
    const text = read(f).slice(-3_000_000);
    for (const line of text.split(/\r?\n/)) {
      const m = /(?:^|[\s;&|(])ssh(?:\.exe)?\s+([^|;&]+)/.exec(line.replace(/^: \d+:\d+;/, ''));
      if (!m) continue;
      const tok = m[1].trim().split(/\s+/);
      let user = '';
      let port = '';
      let key = '';
      let target = '';
      for (let i = 0; i < tok.length; i++) {
        const t = tok[i];
        if (t.startsWith('-') && t.length > 1) {
          const flag = t[1];
          if (!ARG_FLAGS.includes(flag)) continue;
          const val = t.length > 2 ? t.slice(2) : tok[++i] || '';
          if (flag === 'p') port = val;
          if (flag === 'l') user = val;
          if (flag === 'i') key = val.replace(/^["']|["']$/g, '');
          continue;
        }
        target = t.replace(/^["']|["']$/g, '');
        break;
      }
      const u = /^(?:ssh:\/\/)?(?:([^@]+)@)?([^:/]+)(?::(\d+))?\/?$/.exec(target);
      if (!u) continue;
      user = u[1] || user;
      port = u[3] || port;
      const host = u[2];
      if (!SAFE.test(host) || (user && !SAFE.test(user)) || (port && !/^\d+$/.test(port)) || !/[A-Za-z0-9]/.test(host)) continue;
      const k = `${user}@${host}:${port}`;
      const e = found.get(k) || { host, user, port, key, count: 0 };
      e.count++;
      if (key) e.key = key;
      found.set(k, e);
    }
  }
  return [...found.values()];
}

export function listSshHosts() {
  const blocks = parseConfig(path.join(sshDir, 'config'));
  const defaults = {};
  for (const b of blocks) if (b.patterns.includes('*')) for (const [k, v] of Object.entries(b.opts)) defaults[k] ??= v;

  const rows = [];
  for (const b of blocks) {
    for (const name of b.patterns) {
      if (/[*?!]/.test(name)) continue;
      rows.push({
        name,
        host: b.opts.hostname || name,
        user: b.opts.user || defaults.user || '',
        port: b.opts.port || defaults.port || '',
        key: b.opts.identityfile || defaults.identityfile || '',
        proxy: b.opts.proxyjump || '',
        sources: ['config'],
        count: 0,
      });
    }
  }

  for (const h of parseHistory()) {
    // Lệnh `ssh <alias>` trùng với một Host trong config → cộng vào dòng đó.
    const viaAlias = rows.find((r) => r.name === h.host && (!h.user || h.user === r.user) && (!h.port || h.port === r.port));
    const same = rows.find((r) => r.host === h.host && r.user === h.user && (r.port || '') === (h.port || ''));
    const row = viaAlias || same;
    if (row) {
      row.count += h.count;
      if (!row.sources.includes('history')) row.sources.push('history');
      if (!row.key && h.key) row.key = h.key;
    } else {
      rows.push({ name: '', host: h.host, user: h.user, port: h.port, key: h.key, proxy: '', sources: ['history'], count: h.count });
    }
  }

  const known = parseKnownHosts();
  for (const k of known.hosts) {
    const all = [k.host, ...k.also];
    const matches = rows.filter((r) => all.includes(r.host) || all.includes(r.name));
    if (matches.length) {
      for (const r of matches) if (!r.sources.includes('known_hosts')) r.sources.push('known_hosts');
    } else {
      rows.push({ name: '', host: k.host, user: '', port: k.port, key: '', proxy: '', sources: ['known_hosts'], count: 0, also: k.also });
    }
  }

  const rank = (r) => (r.sources.includes('config') ? 0 : r.sources.includes('history') ? 1 : 2);
  rows.sort((a, b) => rank(a) - rank(b) || b.count - a.count || a.host.localeCompare(b.host));
  return { hosts: rows, hashed: known.hashed, localUser: os.userInfo().username, configPath: path.join(sshDir, 'config') };
}

export function attachSavedHosts(rows, saved) {
  const used = new Set();
  const idOf = (h) => h.name ? `alias:${h.name}` : `${h.user || ''}@${h.host}:${h.port || 22}`;
  const merged = rows.map((h) => {
    const row = { ...h, saved: saved.find((s) => s.id === idOf(h)) || null };
    if (!row.saved && !row.user && !row.name) {
      const matches = saved.filter((s) => !s.id.startsWith('alias:') && s.host === row.host && String(s.port || 22) === String(row.port || 22));
      if (matches.length === 1) row.saved = matches[0];
    }
    if (row.saved) { used.add(row.saved.id); Object.assign(row, { host: row.saved.host, user: row.saved.user, port: row.saved.port }); }
    return row;
  });
  const own = saved.filter((s) => !used.has(s.id)).map((s) => ({ name: s.id.startsWith('alias:') ? s.id.slice(6) : '', host: s.host, user: s.user, port: s.port, key: '', proxy: '', sources: ['saved'], count: 0, saved: s }));
  return own.concat(merged);
}

export function authOptions(mode = 'auto', { hasPassword = false, hasKey = false } = {}) {
  if (!['auto', 'password', 'key'].includes(mode)) throw new Error('Invalid SSH authentication mode');
  if (mode === 'password') return ['PubkeyAuthentication=no', 'PasswordAuthentication=yes', 'KbdInteractiveAuthentication=yes', 'PreferredAuthentications=password,keyboard-interactive'];
  if (mode === 'key') return ['PubkeyAuthentication=yes', 'PasswordAuthentication=no', 'KbdInteractiveAuthentication=no', 'PreferredAuthentications=publickey'];
  return ['PubkeyAuthentication=yes', 'PasswordAuthentication=yes', 'KbdInteractiveAuthentication=yes',
    `PreferredAuthentications=${hasPassword && !hasKey ? 'password,keyboard-interactive,publickey' : 'publickey,password,keyboard-interactive'}`];
}

// An unknown/changed key is never accepted automatically. On the first interactive
// connection leave confirmation and password entry to the terminal rather than
// forcing askpass, which cannot answer the host-key confirmation question.
export function hasKnownHost({ name, host, port }, { knownHostsFile } = {}) {
  const targets = [...new Set([host, name].filter((s) => SAFE.test(s || '')).map((s) => port && String(port) !== '22' ? `[${s}]:${port}` : s))];
  return targets.some((target) => {
    const args = ['-F', target];
    if (knownHostsFile) args.push('-f', knownHostsFile);
    const r = spawnSync('ssh-keygen', args, { windowsHide: true, encoding: 'utf8', timeout: 5000, maxBuffer: 1_000_000 });
    return r.status === 0 && /\b(?:ssh-|ecdsa-|sk-)/.test(r.stdout || '');
  });
}

export function sshArgs({ name, host, user, port }, keyFile = '', { authMode = 'auto', hasPassword = false, interactive = true } = {}) {
  const target = name || host;
  if (!SAFE.test(target || '') || target.startsWith('-') || (user && (!SAFE.test(user) || user.startsWith('-'))) || (port && (!/^\d+$/.test(String(port)) || Number(port) < 1 || Number(port) > 65535))) throw new Error('Invalid host details');
  if (/["\r\n]/.test(keyFile)) throw new Error('Invalid key path');
  const args = [];
  if (keyFile && authMode !== 'password') args.push('-i', keyFile, '-o', 'IdentitiesOnly=yes');
  for (const option of authOptions(authMode, { hasPassword, hasKey: !!keyFile })) args.push('-o', option);
  args.push('-o', `StrictHostKeyChecking=${interactive ? 'ask' : 'yes'}`, '-o', 'ConnectTimeout=15', '-o', 'BatchMode=no');
  // A small packet every 30 s keeps firewalls, NAT and VPNs from dropping an idle session; after 6 unanswered
  // (about 3 minutes) the network is really gone and ssh says so instead of hanging.
  args.push('-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=6', '-o', 'TCPKeepAlive=yes');
  if (!interactive) args.push('-T', '-o', 'NumberOfPasswordPrompts=1');
  if (name && host) {
    if (!SAFE.test(host) || host.startsWith('-')) throw new Error('Invalid host');
    args.push('-o', `HostName=${host}`);
  }
  // -l/-p must also apply to aliases; previously the alias branch discarded them.
  if (port) args.push('-p', String(port));
  if (user) args.push('-l', user);
  args.push(target);
  return args;
}

export function sshCommand(target, keyFile = '', options = {}) {
  const quote = (value) => /^[A-Za-z0-9._,:=@/-]+$/.test(value) ? value : process.platform === 'win32'
    ? `"${value.replace(/%/g, '%%')}"` : `'${value.replace(/'/g, `'\\''`)}'`;
  return ['ssh', ...sshArgs(target, keyFile, options)].map(quote).join(' ');
}
