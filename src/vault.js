// Kho SSH của từng tài khoản: key, mật khẩu, passphrase cho mỗi máy.
// Mã hoá AES-256-GCM bằng khoá suy ra (scrypt) từ mật khẩu két. Khoá giải mã chỉ nằm trong bộ nhớ
// của tiến trình server sau khi đăng nhập/mở khoá; bí mật không bao giờ được trả về giao diện.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { HOME_DIR } from './info.js';
import { getConfig } from './config.js';
import { ROOT } from './setup.js';
import { authOptions, hasKnownHost } from './ssh.js';
import { atomicJson } from './storage.js';
import { registerSecret } from './runtime.js';
import { SECRET_NAME } from './secret-refs.js';

const IS_WIN = process.platform === 'win32';
const TMP = path.join(HOME_DIR, 'tmp');
const SAFE = /^[A-Za-z0-9._-]+$/;
const unlocked = new Map(); // uid → { key: Buffer, salt: hex }
const tokens = new Map(); // token askpass dùng một lần → { password, passphrase, uses, exp }

const localPath = (uid) => path.join(HOME_DIR, 'vault', `${uid}.json`);
const sharedPath = (uid) => (getConfig().sessionsDir ? path.join(getConfig().sessionsDir, 'users', uid, 'ssh-vault.json') : '');
// Đọc: ưu tiên bản ở thư mục dùng chung (đi theo người dùng sang máy khác). Ghi: vào thư mục dùng chung nếu có.
const readPath = (uid) => [sharedPath(uid), localPath(uid)].find((p) => p && fs.existsSync(p)) || '';
const writePath = (uid) => sharedPath(uid) || localPath(uid);

const readFile = (uid) => {
  const file = readPath(uid);
  if (!file) return null;
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!value || !['salt', 'iv', 'tag', 'data'].every((k) => typeof value[k] === 'string')) throw new Error('invalid vault');
    return value;
  } catch {
    throw new Error('Could not read the saved SSH vault. The original file is unchanged. Check it or restore a backup.');
  }
};

function decrypt(file, key) {
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(file.iv, 'base64'));
  d.setAuthTag(Buffer.from(file.tag, 'base64'));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(file.data, 'base64')), d.final()]).toString('utf8'));
}

/* ---------- HashiCorp Vault (KV v2) ---------- */
// Khi bật, bí mật SSH nằm trong Vault tại <mount>/<prefix>/users/<uid>/ssh-hosts thay vì file cục bộ.
// Token Vault chỉ giữ trong bộ nhớ tiến trình server, không ghi ra đĩa.
const hcTokens = new Map(); // uid → client token
const hcCfg = () => getConfig().vault;
const useHc = () => !!hcCfg().enabled;
const hcSecretPath = (uid) => `${hcCfg().prefix}/users/${uid}/ssh-hosts`;

async function hcFetch(token, method, apiPath, body) {
  const cfg = hcCfg();
  let res;
  try {
    res = await fetch(`${cfg.addr.replace(/\/+$/, '')}/v1/${apiPath}`, {
      method,
      headers: { ...(token ? { 'X-Vault-Token': token } : {}), ...(cfg.namespace ? { 'X-Vault-Namespace': cfg.namespace } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(8000),
    });
  } catch (e) {
    throw new Error(`Could not connect to HashiCorp Vault at ${cfg.addr} (${e.cause?.code || e.name})`);
  }
  if (res.status === 404) return null;
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const why = (json.errors || []).join('; ') || res.statusText;
    if (res.status === 403) throw new Error(`Vault denied access (403) to ${apiPath}: ${why}. Check the token and policy.`);
    throw new Error(`Vault errors ${res.status}: ${why}`);
  }
  return json;
}

/** Kết nối Vault cho người dùng: { token } hoặc { username, password } (auth userpass). Không có gì thì thử biến VAULT_TOKEN. */
export async function hcConnect(uid, { token, username, password } = {}) {
  if (!hcCfg().addr) throw new Error('Vault URL has not been configured');
  if (username) {
    const r = await hcFetch(null, 'POST', `auth/${hcCfg().authMount || 'userpass'}/login/${encodeURIComponent(username)}`, { password: String(password || '') });
    token = r?.auth?.client_token;
    if (!token) throw new Error('Vault did not return a token. Check the username, password and authentication path');
  } else {
    token = String(token || process.env.VAULT_TOKEN || '').trim();
    if (!token) throw new Error('Enter a Vault token or username and password');
    if (!(await hcFetch(token, 'GET', 'auth/token/lookup-self'))) throw new Error('Invalid Vault token');
  }
  hcTokens.set(uid, token);
  try { rememberSecrets(await hcLoad(uid)); } catch {}
}
export const hcDisconnect = (uid) => { hcSecretNames.delete(uid); return hcTokens.delete(uid); };

async function hcLoad(uid) {
  const token = hcTokens.get(uid);
  if (!token) throw new Error('Disconnected HashiCorp Vault');
  const r = await hcFetch(token, 'GET', `${hcCfg().mount}/data/${hcSecretPath(uid)}`);
  const raw = r?.data?.data?.hosts, creds = r?.data?.data?.credentials, secrets = r?.data?.data?.secrets;
  const data = { hosts: raw ? JSON.parse(raw) : {}, credentials: creds ? JSON.parse(creds) : {}, secrets: secrets ? JSON.parse(secrets) : {} };
  hcSecretNames.set(uid, new Map(Object.entries(data.secrets).map(([n, s]) => [n, !!s.username])));
  return data;
}
async function hcStore(uid, data) {
  await hcFetch(hcTokens.get(uid), 'POST', `${hcCfg().mount}/data/${hcSecretPath(uid)}`, { data: { hosts: JSON.stringify(data.hosts), credentials: JSON.stringify(data.credentials || {}), secrets: JSON.stringify(data.secrets || {}), updated_at: new Date().toISOString(), updated_from: os.hostname() } });
  hcSecretNames.set(uid, new Map(Object.entries(data.secrets || {}).map(([n, s]) => [n, !!s.username])));
}
const hcSecretNames = new Map(); // uid → Map(name → has username), so a run can be checked before it starts (never values)

// Chép các mục trong kho cục bộ (đang mở khoá) sang Vault; mục đã có bên Vault thì giữ nguyên.
export async function migrateLocalToHc(uid) {
  if (!unlocked.has(uid)) throw new Error('Unlock the local vault with its password before copying to Vault');
  const local = loadLocal(uid), from = local.hosts;
  const data = await hcLoad(uid);
  let n = 0;
  for (const [id, e] of Object.entries(from)) {
    if (data.hosts[id]) continue;
    data.hosts[id] = e;
    n++;
  }
  for (const [id, c] of Object.entries(local.credentials || {})) {
    if (data.credentials[id]) continue;
    data.credentials[id] = c;
    n++;
  }
  for (const [name, s] of Object.entries(local.secrets || {})) {
    if (data.secrets[name]) continue;
    data.secrets[name] = s;
    n++;
  }
  if (n) await hcStore(uid, data);
  return n;
}

const isLoopback = (addr) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(addr || '');
export const vaultState = (uid) =>
  useHc()
    ? { backend: 'hashicorp', exists: true, unlocked: hcTokens.has(uid), addr: hcCfg().addr, auth: hcCfg().auth, insecure: /^http:/i.test(hcCfg().addr) && !isLoopback(hcCfg().addr), localUnlocked: unlocked.has(uid), localExists: !!readPath(uid) }
    : { backend: 'local', exists: !!readPath(uid), unlocked: unlocked.has(uid), shared: !!sharedPath(uid) };
const isOpen = (uid) => (useHc() ? hcTokens.has(uid) : unlocked.has(uid));
const load = async (uid) => {
  const data = useHc() ? await hcLoad(uid) : loadLocal(uid);
  data.hosts ||= {};
  data.credentials ||= {}; // kho đăng nhập dùng lại được: user + mật khẩu/key, gắn vào nhiều máy
  data.secrets ||= {}; // bí mật cho task (mật khẩu web, API...): không gắn với máy SSH nào
  return data;
};
// Every value the vault holds is redacted from logs, outputs and command history while this process runs.
const rememberSecrets = (data) => { for (const s of Object.values(data?.secrets || {})) registerSecret(s.value); };
// Máy gắn với một mục trong kho đăng nhập thì lấy user/bí mật từ mục đó.
const resolveEntry = (data, e) => {
  const c = e?.credential ? data.credentials[e.credential] : null;
  return c ? { ...e, user: e.user || c.user, authMode: c.authMode, password: c.password, passphrase: c.passphrase, key: c.key } : e;
};
const store = async (uid, data) => (useHc() ? hcStore(uid, data) : storeLocal(uid, data));

export function unlock(uid, password) {
  const file = readFile(uid);
  const salt = file?.salt || crypto.randomBytes(16).toString('hex');
  const key = crypto.scryptSync(String(password), salt, 32);
  if (file) {
    try {
      decrypt(file, key);
    } catch {
      throw new Error('Incorrect vault password');
    }
  }
  unlocked.set(uid, { key, salt });
  // Creating an empty vault must survive a restart even before the first host.
  if (!file) storeLocal(uid, { hosts: {} });
  else try { rememberSecrets(loadLocal(uid)); } catch {}
}

// Locking (sealing) the vault makes every saved secret unusable at once: ao-secret asks the vault each time.
export const lock = (uid) => unlocked.delete(uid);

function loadLocal(uid) {
  const u = unlocked.get(uid);
  if (!u) throw new Error('SSH vault is locked. Enter the vault password to unlock it');
  const file = readFile(uid);
  if (!file) return { hosts: {} };
  if (file.salt !== u.salt) throw new Error('SSH vault changed on another computer. Unlock it again');
  return decrypt(file, u.key);
}

function storeLocal(uid, data) {
  const u = unlocked.get(uid);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', u.key, iv);
  const enc = Buffer.concat([c.update(JSON.stringify(data), 'utf8'), c.final()]);
  const file = writePath(uid);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicJson(file, { v: 1, salt: u.salt, iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: enc.toString('base64') });
}

function target(input) {
  const host = String(input.host || '').trim();
  const user = String(input.user || '').trim();
  const port = String(input.port || '').trim();
  const name = String(input.name || '').trim(); // alias trong ~/.ssh/config, nếu có
  if (!SAFE.test(host) || host.startsWith('-') || (user && (!SAFE.test(user) || user.startsWith('-'))) || (port && (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535)) || (name && (!SAFE.test(name) || name.startsWith('-')))) throw new Error('Invalid host, user or port');
  return { name, host, user, port, id: entryId({ name, host, user, port }) };
}
// Mỗi alias trong config là một mục riêng (hai alias có thể trỏ cùng host nhưng dùng key khác nhau).
export const entryId = (h) => (h.name ? `alias:${h.name}` : `${h.user || ''}@${h.host}:${h.port || 22}`);

// Danh sách máy đã lưu, KHÔNG kèm bí mật. null nếu kho đang khoá.
const secretSummary = (e) => ({
  authMode: e.authMode || 'auto',
  hasPassword: !!e.password,
  hasPassphrase: !!e.passphrase,
  key: e.key ? { type: e.key.type, name: e.key.type === 'vault' ? e.key.name : e.key.path } : null,
});

export async function savedHosts(uid) {
  if (!isOpen(uid)) return null;
  const data = await load(uid);
  return Object.entries(data.hosts).map(([id, raw]) => {
    const e = resolveEntry(data, raw), c = raw.credential ? data.credentials[raw.credential] : null;
    return { id, host: e.host, user: e.user, port: e.port, label: e.label || '', ...secretSummary(e),
      credential: c ? { id: raw.credential, label: c.label, user: c.user } : null };
  });
}

// Kho đăng nhập (không kèm bí mật). null nếu kho đang khoá.
export async function savedCredentials(uid) {
  if (!isOpen(uid)) return null;
  const data = await load(uid);
  return Object.entries(data.credentials).map(([id, c]) => ({ id, label: c.label, user: c.user, ...secretSummary(c),
    hosts: Object.values(data.hosts).filter((e) => e.credential === id).length }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/**
 * Thêm/sửa một mục trong kho đăng nhập.
 * input: { id?, label, user, authMode, keyMode, keyPath, password, passphrase } — user không đổi được sau khi tạo
 * (máy đang dùng mục này lấy định danh theo user đó).
 */
export async function saveCredential(uid, input) {
  const data = await load(uid);
  const id = input.id ? String(input.id) : 'c' + crypto.randomBytes(6).toString('hex');
  const existing = input.id ? data.credentials[id] : null;
  if (input.id && !existing) throw new Error('Saved credential not found');
  const user = existing ? existing.user : String(input.user || '').trim();
  if (!SAFE.test(user) || user.startsWith('-')) throw new Error('Enter a valid SSH user for this credential');
  if (existing && input.user !== undefined && String(input.user).trim() !== user) throw new Error('The user of a saved credential cannot change. Add a new credential instead');
  const c = existing || { user };
  c.label = String(input.label ?? c.label ?? '').trim().slice(0, 80) || user;
  applySecrets(c, input);
  if (!c.password && !c.passphrase && !c.key) throw new Error('Enter a password or choose a key for this credential');
  data.credentials[id] = c;
  await store(uid, data);
  return { id, label: c.label, user: c.user, ...secretSummary(c) };
}

// Xoá khỏi kho; máy đang dùng mục này giữ user nhưng không còn bí mật đã lưu.
export async function deleteCredential(uid, id) {
  const data = await load(uid);
  if (!data.credentials[id]) throw new Error('Saved credential not found');
  delete data.credentials[id];
  let detached = 0;
  for (const e of Object.values(data.hosts)) if (e.credential === id) { delete e.credential; detached++; }
  await store(uid, data);
  return detached;
}

/* ---------- Secrets for tasks (not SSH logins) ---------- */
// A secret is a named value (web/API password, token) that tasks reference as {{secret:name}}. The list never
// includes values; a value leaves the vault only through ao-secret for a running task while the vault is open.
// The username is optional and shown in the list (it is not secret); the password/token never is.
const secretRow = (name, s) => ({ name, username: s.username || '', note: s.note || '', createdAt: s.createdAt || '', updatedAt: s.updatedAt || '' });
const oneLine = (v, max, what) => {
  const s = String(v ?? '').trim();
  if (/[\r\n]/.test(s)) throw new Error(`${what} must be a single line`);
  if (s.length > max) throw new Error(`${what} can be at most ${max} characters`);
  return s;
};
// name → whether a username is saved with it (never values), for the pre-run check and the handoff.
const secretIndex = (uid) => useHc() ? hcSecretNames.get(uid) || new Map()
  : new Map(Object.entries(loadLocal(uid).secrets || {}).map(([n, s]) => [n, !!s.username]));

export async function savedSecrets(uid) {
  if (!isOpen(uid)) return null;
  const data = await load(uid);
  return Object.entries(data.secrets).map(([n, s]) => secretRow(n, s)).sort((a, b) => a.name.localeCompare(b.name));
}

export async function saveSecret(uid, input = {}) {
  if (!isOpen(uid)) throw new Error('Unlock the vault (Credentials) to save secrets');
  const name = String(input.name || '').trim().toLowerCase();
  if (!SECRET_NAME.test(name)) throw new Error('Secret name: 1–48 characters, lowercase letters, digits, dot, dash or underscore, starting with a letter or digit');
  const data = await load(uid);
  const existing = data.secrets[name];
  if (existing && input.replace !== true) throw new Error(`A secret named "${name}" already exists. Choose another name or replace it`);
  const value = typeof input.value === 'string' ? input.value : '';
  if (!value) throw new Error('Enter the password or token');
  if (value.length > 8192) throw new Error('A password or token can be at most 8192 characters');
  if (/[\r\n]/.test(value)) throw new Error('A password or token must be a single line');
  // undefined keeps the saved username when replacing; '' removes it.
  const username = input.username === undefined ? existing?.username || '' : oneLine(input.username, 200, 'Username');
  const now = new Date().toISOString();
  data.secrets[name] = { ...(username ? { username } : {}), value, note: String(input.note ?? existing?.note ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 200), createdAt: existing?.createdAt || now, updatedAt: now };
  await store(uid, data);
  registerSecret(value);
  return secretRow(name, data.secrets[name]);
}

export async function deleteSecret(uid, name) {
  const data = await load(uid);
  if (!data.secrets[name]) throw new Error('Saved secret not found');
  delete data.secrets[name];
  await store(uid, data);
}

// Checked before a run starts (synchronously): the vault must be open and every referenced secret must exist.
export function checkSecretNames(uid, names) {
  if (!names?.length) return;
  const refs = names.map((n) => `{{secret:${n}}}`).join(', ');
  if (!uid || !isOpen(uid)) throw new Error(`The vault is locked. Unlock Credentials to use ${refs} in this task`);
  const have = secretIndex(uid);
  const missing = names.filter((n) => !have.has(n));
  if (missing.length) throw new Error(`No saved secret named ${missing.map((n) => `"${n}"`).join(', ')}. Add it with /password in the goal or in Credentials → Secrets`);
}

export function availableSecretNames(uid, names) {
  if (!names?.length || !uid || !isOpen(uid)) return [];
  try { const have = secretIndex(uid); return names.filter((n) => have.has(n)); } catch { return []; }
}

// Which of these secrets also have a username saved (so the handoff can say `ao-secret <name> --user` works).
export function secretsWithUser(uid, names) {
  if (!names?.length || !uid || !isOpen(uid)) return [];
  try { const have = secretIndex(uid); return names.filter((n) => have.get(n)); } catch { return []; }
}

let secretBase = () => '';
export const setSecretBaseUrl = (fn) => { secretBase = fn; };
const secretGrants = new Map(); // token → { uid, names, exp }

/**
 * Lets one run fetch the named secrets on demand: writes an ao-secret helper into <runDir>/secret-bin and returns
 * the env that points it at this server. Each fetch re-checks the vault, so locking it stops the run's access too.
 */
export function grantSecrets(uid, names, runDir, { ttlMs = 24 * 3600_000 } = {}) {
  if (!names?.length) return null;
  checkSecretNames(uid, names);
  if (!secretBase()) throw new Error('Saved secrets need the Orchestrator web app running: start this task from the web UI, Telegram or the gateway');
  const token = crypto.randomBytes(24).toString('hex');
  secretGrants.set(token, { uid, names: new Set(names), exp: Date.now() + ttlMs });
  const bin = path.join(runDir, 'secret-bin');
  fs.mkdirSync(bin, { recursive: true });
  const entry = path.join(ROOT, 'bin', 'ao.js');
  fs.writeFileSync(path.join(bin, 'ao-secret'), `#!/bin/sh\nexec "${process.execPath.replace(/\\/g, '/')}" "${entry.replace(/\\/g, '/')}" secret "$@"\n`, { mode: 0o755 });
  if (IS_WIN) fs.writeFileSync(path.join(bin, 'ao-secret.cmd'), `@echo off\r\n"${process.execPath}" "${entry}" secret %*\r\n`);
  return { bin, env: { AO_SECRET_URL: `${secretBase()}/api/secret?token=${token}` }, revoke() { secretGrants.delete(token); } };
}

/** Answers ao-secret. Throws with a message meant for the agent when the grant, the name or the vault is not usable. */
// field: 'value' (password/token, the default) or 'user' (the optional username saved with it).
export async function answerSecret(token, name, field = 'value') {
  const g = secretGrants.get(token);
  if (!g || Date.now() > g.exp) { secretGrants.delete(token); throw new Error('This task can no longer read secrets (it has ended)'); }
  if (!g.names.has(name)) throw new Error(`Secret "${name}" was not referenced in this task. Ask the user to add {{secret:${name}}} to the goal`);
  if (!isOpen(g.uid)) throw new Error('The vault is locked: saved secrets cannot be used until the user unlocks Credentials');
  const s = (await load(g.uid)).secrets[name];
  if (!s) throw new Error(`Secret "${name}" no longer exists in the vault`);
  if (field === 'user') {
    if (!s.username) throw new Error(`Secret "${name}" has no username saved; it holds only a password or token`);
    return s.username;
  }
  registerSecret(s.value);
  return s.value;
}

export async function credentialUser(uid, id) {
  const c = (await load(uid)).credentials[id];
  if (!c) throw new Error('Saved credential not found');
  return c.user;
}

/**
 * input: { host, user, port, label, credentialId, authMode, keyMode: 'keep'|'none'|'path'|'vault', keyPath, password, passphrase }
 * credentialId: dùng user + bí mật của một mục trong kho đăng nhập (bỏ bí mật riêng của máy).
 * password / passphrase: undefined = giữ nguyên, '' = xoá, chuỗi khác = đặt mới.
 * previousId: định danh cũ khi người dùng đổi user/port/host của máy — bí mật đã lưu đi theo.
 */
export async function saveHost(uid, input, { previousId = '' } = {}) {
  const data = await load(uid);
  const cred = input.credentialId ? data.credentials[input.credentialId] : null;
  if (input.credentialId && !cred) throw new Error('Saved credential not found');
  const t = target(cred ? { ...input, user: cred.user } : input);
  if (previousId && previousId !== t.id && data.hosts[previousId]) {
    if (data.hosts[t.id]) throw new Error('Saved credentials already exist for this user, host and port');
    data.hosts[t.id] = data.hosts[previousId];
    delete data.hosts[previousId];
  }
  const e = data.hosts[t.id] || { host: t.host, user: t.user, port: t.port };
  // Aliases keep the same ID when the login user/port changes.
  Object.assign(e, { host: t.host, user: t.user, port: t.port });
  e.label = String(input.label ?? e.label ?? '').trim();
  if (cred) {
    e.credential = input.credentialId;
    for (const k of ['authMode', 'password', 'passphrase', 'key']) delete e[k];
  } else {
    delete e.credential;
    applySecrets(e, input);
  }
  data.hosts[t.id] = e;
  await store(uid, data);
  return { id: t.id, user: t.user };
}

function applySecrets(e, input) {
  if (input.authMode !== undefined) {
    authOptions(input.authMode); e.authMode = input.authMode;
  }
  if (typeof input.password === 'string') e.password = input.password;
  if (typeof input.passphrase === 'string') e.passphrase = input.passphrase;
  if (input.keyMode === 'none') delete e.key;
  if (input.keyMode === 'path' || input.keyMode === 'vault') {
    const p = String(input.keyPath || '').trim().replace(/^~(?=[\\/])/, os.homedir());
    if (!p || !fs.existsSync(p) || !fs.statSync(p).isFile()) throw new Error('Key file not found: ' + (p || '(empty)'));
    if (/["\r\n]/.test(p)) throw new Error('Invalid key path');
    if (input.keyMode === 'path') e.key = { type: 'path', path: p };
    else {
      const content = fs.readFileSync(p, 'utf8');
      if (content.length > 20_000 || !content.includes('PRIVATE KEY')) throw new Error('This file does not appear to be an SSH private key');
      e.key = { type: 'vault', name: path.basename(p), content };
    }
  }
}

export async function forgetHost(uid, input) {
  const data = await load(uid);
  delete data.hosts[target(input).id];
  await store(uid, data);
}

// Private key tìm thấy trong ~/.ssh (để chọn nhanh trong giao diện).
export function localKeys() {
  const dir = path.join(os.homedir(), '.ssh');
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {}
  return names
    .filter((n) => !n.endsWith('.pub') && !/^(known_hosts|config|authorized_keys)/.test(n))
    .map((n) => path.join(dir, n))
    .filter((p) => {
      try {
        return fs.statSync(p).isFile() && fs.statSync(p).size < 20_000 && fs.readFileSync(p, 'utf8').includes('PRIVATE KEY');
      } catch {
        return false;
      }
    })
    .map((p) => ({ name: path.basename(p), path: p }));
}

function askpassHelper() {
  fs.mkdirSync(HOME_DIR, { recursive: true });
  const entry = path.join(ROOT, 'bin', 'ao.js');
  const file = path.join(HOME_DIR, IS_WIN ? 'askpass.cmd' : 'askpass.sh');
  const body = IS_WIN ? `@echo off\r\n"${process.execPath}" "${entry}" askpass %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${entry}" askpass "$@"\n`;
  fs.writeFileSync(file, body, { mode: 0o700 });
  return file;
}

/**
 * Chuẩn bị một lần kết nối: đưa key trong kho ra file tạm (tự xoá), cấp token để ssh hỏi mật khẩu qua helper.
 * → { keyFile, env } ; env rỗng nếu không có mật khẩu/passphrase đã lưu.
 */
export async function prepare(uid, input, baseUrl, { interactive = false, knownHostsFile } = {}) {
  const t = target(input);
  let e = null;
  if (isOpen(uid)) { const data = await load(uid); e = resolveEntry(data, data.hosts[t.id]) || null; }
  const out = { keyFile: '', env: interactive ? { SSH_ASKPASS_REQUIRE: 'never' } : {}, saved: !!e, target: { name: t.name, host: e?.host || t.host, user: e?.user || t.user, port: e?.port || t.port }, authMode: e?.authMode || 'auto', hasPassword: !!e?.password, needsHostVerification: false };
  if (!e) return out;
  if (e.authMode !== 'password' && e.key?.type === 'path') out.keyFile = e.key.path;
  if (e.authMode !== 'password' && e.key?.type === 'vault') {
    fs.mkdirSync(TMP, { recursive: true });
    out.keyFile = path.join(TMP, `key-${crypto.randomBytes(8).toString('hex')}`);
    fs.writeFileSync(out.keyFile, e.key.content.endsWith('\n') ? e.key.content : e.key.content + '\n', { mode: 0o600 });
    // OpenSSH trên Windows từ chối key mà người/nhóm khác đọc được: bỏ quyền thừa kế, chỉ để lại chính người dùng.
    if (IS_WIN) spawnSync('icacls', [out.keyFile, '/inheritance:r', '/grant:r', `${process.env.USERDOMAIN ? process.env.USERDOMAIN + '\\' : ''}${os.userInfo().username}:F`], { windowsHide: true });
    const f = out.keyFile;
    setTimeout(() => fs.rm(f, { force: true }, () => {}), 120_000).unref(); // ssh chỉ đọc key lúc xác thực
  }
  if (e.password || e.passphrase) {
    if (interactive && !hasKnownHost(out.target, { knownHostsFile })) {
      out.needsHostVerification = true;
      out.env = { SSH_ASKPASS_REQUIRE: 'never' };
      return out;
    }
    const token = crypto.randomBytes(24).toString('hex');
    tokens.set(token, { password: e.password || '', passphrase: e.passphrase || '', uses: 0, maxUses: 6, exp: Date.now() + 120_000 });
    out.env = { SSH_ASKPASS: askpassHelper(), SSH_ASKPASS_REQUIRE: 'force', AO_ASKPASS_URL: `${baseUrl}/api/ssh/askpass?token=${token}` };
    if (!IS_WIN && !process.env.DISPLAY) out.env.DISPLAY = ':0';
  }
  return out;
}

// Askpass for a password the user typed for one live session (file transfer, assistant); never stored.
export function passwordAskpass(password, baseUrl, ttlMs = 120_000) {
  const token = crypto.randomBytes(24).toString('hex');
  tokens.set(token, { password: String(password), passphrase: '', uses: 0, maxUses: 3, exp: Date.now() + ttlMs });
  const env = { SSH_ASKPASS: askpassHelper(), SSH_ASKPASS_REQUIRE: 'force', AO_ASKPASS_URL: `${baseUrl}/api/ssh/askpass?token=${token}` };
  if (!IS_WIN && !process.env.DISPLAY) env.DISPLAY = ':0';
  return env;
}

// ssh gọi helper với câu hỏi của nó; trả lời đúng loại bí mật, không bao giờ tự xác nhận host key lạ.
/**
 * Chuẩn bị cho một lần giao việc chạy trên máy SSH: viết một file cấu hình ssh tạm chứa key và tuỳ chọn
 * của từng máy, rồi trả về câu lệnh agent phải dùng (`ssh -F <config> <alias>`).
 * Không dùng PATH shim: agent được dặn thẳng trong gói bàn giao, nên cách này chạy giống nhau ở mọi shell.
 */
/**
 * Kiểm tra danh sách máy của một nhóm trước khi chạy (không tạo file hay token): host hợp lệ,
 * login được chọn còn trong kho. Trả về danh sách sạch để lưu cùng nhóm.
 */
export async function checkHosts(uid, inputs, { max = 32 } = {}) {
  if (!Array.isArray(inputs) || inputs.length > max) throw new Error(`Select at most ${max} servers`);
  const data = isOpen(uid) ? await load(uid) : { hosts: {}, credentials: {} };
  const seen = new Set();
  return inputs.map((input) => {
    const credentialId = typeof input?.credentialId === 'string' ? input.credentialId : '';
    if (credentialId && !isOpen(uid)) throw new Error('Unlock the vault to use saved logins for servers');
    if (credentialId && !data.credentials[credentialId]) throw new Error('Saved credential not found');
    const t = target(credentialId ? { ...input, user: data.credentials[credentialId].user } : input);
    if (seen.has(t.id)) throw new Error(`Server listed twice: ${t.host}`);
    seen.add(t.id);
    return { name: t.name, host: t.host, user: t.user, port: t.port, credentialId, label: String(input.label || '').replace(/[\r\n]/g, ' ').trim().slice(0, 80) };
  });
}

// Servers one task may reach, alone or as a team (a team worker gets at most STEP_HOSTS of them).
export const MAX_TASK_HOSTS = 32;
export async function prepareHosts(uid, inputs, baseUrl, { ttlMs = 20 * 60_000, runId = '', max = MAX_TASK_HOSTS, password = '', exactTarget = false } = {}) {
  if (password && inputs?.length !== 1) throw new Error('A session password may be used for exactly one server');
  // Never drop servers silently: a list longer than allowed is an error, not a shorter list.
  if ((inputs || []).length > max) throw new Error(`Select at most ${max} servers`);
  const data = isOpen(uid) ? await load(uid) : { hosts: {}, credentials: {} };
  const entries = Object.fromEntries(Object.entries(data.hosts).map(([id, e]) => [id, resolveEntry(data, e)]));
  const used = new Set();
  const creds = [];
  const hosts = [];
  for (const input of (inputs || []).slice(0, max)) {
    // A task may pick a login from the credential store for this host instead of the host's own saved login.
    const credentialId = typeof input.credentialId === 'string' ? input.credentialId : '';
    if (credentialId && !isOpen(uid)) throw new Error('Unlock the vault to use saved logins for this task');
    const cred = credentialId ? data.credentials[credentialId] : null;
    if (credentialId && !cred) throw new Error('Saved credential not found');
    const t = target(cred ? { ...input, user: cred.user } : input);
    const own = data.hosts[t.id];
    let e = cred ? resolveEntry(data, { ...(own || {}), host: own?.host || t.host, user: cred.user, port: own?.port || t.port, credential: credentialId }) : entries[t.id] || null;
    if (exactTarget && e && ((e.host || t.host) !== t.host || (e.user || t.user) !== t.user || String(e.port || t.port || 22) !== String(t.port || 22))) e = null;
    // Bí danh để agent gõ: lấy tên trong ~/.ssh/config, nhãn đã lưu, hoặc chính host.
    let alias = String(input.name || e?.label || t.host).replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 40) || 'host';
    while (used.has(alias)) alias += '-2';
    used.add(alias);
    const row = { id: t.id, alias, host: e?.host || t.host, user: e?.user || t.user || '', port: e?.port || t.port || '', saved: !!e, keyFile: '', hasSecret: false, authMode: e?.authMode || 'auto', hasPassword: !!e?.password, credentialId };
    if (password) { row.hasPassword = true; row.authMode = 'password'; }
    if (e?.authMode !== 'password' && e?.key?.type === 'path') row.keyFile = e.key.path;
    if (e?.authMode !== 'password' && e?.key?.type === 'vault') row.keyFile = writeTempKey(e.key.content, ttlMs);
    if (password || e?.password || e?.passphrase) {
      row.hasSecret = true;
      creds.push({ alias, host: row.host, user: row.user, port: row.port || '22', keyFile: row.keyFile, password: password || e?.password || '', passphrase: e?.passphrase || '' });
    }
    hosts.push(row);
  }
  if (!hosts.length) return null;

  const body = hosts
    .map((h) =>
      [
        `Host ${h.alias}`,
        `  HostName ${h.host}`,
        h.user && `  User ${h.user}`,
        h.port && `  Port ${h.port}`,
        h.keyFile && `  IdentityFile "${h.keyFile}"`,
        h.keyFile && '  IdentitiesOnly yes',
        ...authOptions(h.authMode, { hasPassword: h.hasPassword, hasKey: !!h.keyFile }).map((x) => '  ' + x.replace('=', ' ')),
        // Máy lạ thì dừng hẳn với thông báo rõ ràng, không bao giờ tự nhận host key.
        '  StrictHostKeyChecking yes',
        '  ConnectTimeout 20',
        '  ServerAliveInterval 20',
        // Không có mật khẩu đã lưu thì hỏng là hỏng luôn, không treo chờ gõ tay.
        `  BatchMode ${h.hasSecret ? 'no' : 'yes'}`,
      ].filter(Boolean).join('\n')
    )
    .join('\n\n');
  fs.mkdirSync(TMP, { recursive: true });
  const configFile = path.join(TMP, `ssh-${runId || crypto.randomBytes(6).toString('hex')}.conf`);
  fs.writeFileSync(configFile, body + '\n', { mode: 0o600 });
  setTimeout(() => fs.rm(configFile, { force: true }, () => {}), ttlMs).unref();

  const env = {}; let issuedToken = '';
  if (creds.length) {
    const token = crypto.randomBytes(24).toString('hex');
    issuedToken = token;
    // Each ssh connection that signs in with a password asks once: allow plenty per server for a long run.
    tokens.set(token, { creds, uses: 0, maxUses: Math.max(400, creds.length * 150), exp: Date.now() + ttlMs });
    env.SSH_ASKPASS = askpassHelper();
    env.SSH_ASKPASS_REQUIRE = 'force';
    env.AO_ASKPASS_URL = `${baseUrl}/api/ssh/askpass?token=${token}`;
    if (!IS_WIN && !process.env.DISPLAY) env.DISPLAY = ':0';
  }
  return { configFile, env, hosts: hosts.map(({ password, ...h }) => h), locked: !isOpen(uid), revoke() { if (issuedToken) tokens.delete(issuedToken); },
    // Sudo mode reuses the login password (session password or saved login); never serialized with the run.
    loginPassword(alias) { return creds.find((c) => c.alias === alias)?.password || ''; } };
}

function writeTempKey(content, ttlMs) {
  fs.mkdirSync(TMP, { recursive: true });
  const file = path.join(TMP, `key-${crypto.randomBytes(8).toString('hex')}`);
  fs.writeFileSync(file, content.endsWith('\n') ? content : content + '\n', { mode: 0o600 });
  if (IS_WIN) spawnSync('icacls', [file, '/inheritance:r', '/grant:r', `${process.env.USERDOMAIN ? process.env.USERDOMAIN + '\\' : ''}${os.userInfo().username}:F`], { windowsHide: true });
  setTimeout(() => fs.rm(file, { force: true }, () => {}), ttlMs).unref();
  return file;
}

export function answerAskpass(token, prompt) {
  const t = tokens.get(token);
  if (!t || Date.now() > t.exp || ++t.uses > t.maxUses) {
    tokens.delete(token);
    return '';
  }
  // Không bao giờ tự xác nhận host key lạ — đó là việc của con người.
  if (/yes\/no|fingerprint|continue connecting/i.test(prompt)) return '';
  const wantPass = /passphrase/i.test(prompt);
  if (!wantPass && !/password/i.test(prompt)) return ''; // Never replay a password as an OTP or confirmation.
  if (!t.creds) return wantPass ? t.passphrase : t.password; // token một máy (nút "Mở" ở trang Máy SSH)
  // Token nhiều máy: ssh ghi rõ trong câu hỏi là đang hỏi cho máy nào / key nào.
  const p = String(prompt).replace(/\\/g, '/');
  const matches = t.creds.filter((c) => wantPass ? c.keyFile && p.includes(c.keyFile.replace(/\\/g, '/'))
    : c.host && new RegExp(`(?:^|[^A-Za-z0-9_.@-])${(c.user ? `${c.user}@${c.host}` : c.host).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[^A-Za-z0-9_.-])`, 'i').test(p));
  const sharedKey = wantPass && matches.length > 1 && new Set(matches.map((x) => x.passphrase)).size === 1;
  const c = matches.length === 1 || sharedKey ? matches[0] : !matches.length && t.creds.length === 1 && /^password:\s*$/i.test(p.trim()) ? t.creds[0] : null;
  return (wantPass ? c?.passphrase : c?.password) || '';
}

// Dọn file tạm cũ (key đưa ra tạm, script mở terminal).
export function cleanTmp() {
  try {
    for (const n of fs.readdirSync(TMP)) {
      const f = path.join(TMP, n);
      if (n.startsWith('key-') || Date.now() - fs.statSync(f).mtimeMs > 86_400_000) fs.rmSync(f, { force: true });
    }
  } catch {}
}
export const TMP_DIR = TMP;
