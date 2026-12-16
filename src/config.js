// Cấu hình chung của tool (~/.agent-orchestrator/config.json).
import fs from 'node:fs';
import path from 'node:path';
import { HOME_DIR } from './info.js';

const FILE = path.join(HOME_DIR, 'config.json');
let cache = { t: 0, v: null };

export function getConfig() {
  if (Date.now() - cache.t < 2000 && cache.v) return cache.v;
  let v = {};
  try {
    v = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch {}
  cache = {
    t: Date.now(),
    v: {
      // Thư mục lưu phiên dùng chung giữa các máy (Google Drive, OneDrive, Dropbox, ổ mạng...). Rỗng = lưu trong dự án.
      sessionsDir: process.env.AO_SESSIONS_DIR || (typeof v.sessionsDir === 'string' ? v.sessionsDir : ''),
      // Người nhận các phiên tạo trước khi có đăng nhập (tài khoản đầu tiên của máy).
      legacyOwner: typeof v.legacyOwner === 'string' ? v.legacyOwner : '',
      // Địa chỉ máy chủ tài khoản/đồng bộ — chưa dùng, để sẵn cho sau này.
      server: typeof v.server === 'string' ? v.server : '',
      // HashiCorp Vault làm nơi lưu bí mật SSH (không chứa token — token chỉ ở trong bộ nhớ).
      vault: cleanVault(v.vault),
      // Bản ghi phiên do AI tổng hợp + nơi đẩy lên (git).
      session: cleanSession(v.session),
      // Quy tắc do người dùng tự viết, dùng chung cho mọi dự án trên máy này.
      rules: (Array.isArray(v.rules) ? v.rules : []).map((r) => cleanRule(r)).filter(Boolean).slice(0, 40),
      // Thư mục tham khảo: mở từ máy, hoặc clone từ git. Dùng chung cho mọi dự án.
      workspaces: (Array.isArray(v.workspaces) ? v.workspaces : []).map((w) => cleanWorkspace(w)).filter(Boolean).slice(0, 60),
    },
  };
  return cache.v;
}

// Chỉ nhận https://, ssh://, git@host:đường-dẫn hoặc đường dẫn thư mục tuyệt đối (repo trên ổ mạng).
// Không nhận gì bắt đầu bằng "-" hay giao thức lạ (ext::, file://...) để git không bị lái sang chạy lệnh khác.
const gitUrlOk = (u) => /^(https:\/\/|ssh:\/\/|git@[\w.-]+:)[^\s"'`$;&|<>\\]+$/.test(u) || (path.isAbsolute(u) && !/["'`$;&|<>\n]/.test(u));
function cleanSession(s = {}, strict = false) {
  const url = String(s?.git?.url || '').trim();
  if (url && !gitUrlOk(url)) {
    if (strict) throw new Error('Git URL must use https://, ssh://, git@host:path or an absolute directory path');
    return cleanSession({ ...s, git: { ...s.git, url: '' } });
  }
  if (strict && /^https:\/\/[^/@\s]+:[^/@\s]+@/.test(url)) throw new Error('Keep passwords and tokens out of Git URLs. Use a Git credential manager or SSH');
  const model = String(s?.model || '').trim();
  return {
    auto: s?.auto !== false, // tự cập nhật bản ghi sau mỗi việc xong
    inject: s?.inject !== false, // đưa bản ghi vào gói bàn giao của mọi task
    agent: /^[a-z0-9_-]{1,40}$/.test(String(s?.agent || '')) ? String(s.agent) : '',
    model: /^[A-Za-z0-9._:/[\]-]{1,80}$/.test(model) ? model : '',
    git: { url, branch: /^[A-Za-z0-9._/][A-Za-z0-9._/-]{0,79}$/.test(String(s?.git?.branch || '')) ? String(s.git.branch) : 'main', autoPush: !!s?.git?.autoPush && !!url },
  };
}

const seg = (s, def) => (/^[A-Za-z0-9._\-/]+$/.test(String(s || '')) ? String(s).replace(/^\/+|\/+$/g, '') : def);
function cleanVault(v = {}, strict = false) {
  let addr = String(v?.addr || process.env.VAULT_ADDR || '').trim();
  if (addr && !/^https?:\/\/[^\s/]+/i.test(addr)) {
    if (strict) throw new Error('Vault URL must start with http:// or https://');
    addr = ''; // cấu hình hỏng thì coi như chưa đặt, không làm sập cả tool
  }
  if (strict && v?.enabled && !addr) throw new Error('Enter the Vault URL');
  return {
    enabled: !!v?.enabled && !!addr,
    addr,
    mount: seg(v?.mount, 'secret'),
    prefix: seg(v?.prefix, 'agent-orchestrator'),
    namespace: String(v?.namespace || '').trim(),
    auth: v?.auth === 'userpass' ? 'userpass' : 'token',
    authMount: seg(v?.authMount, 'userpass'),
  };
}

// Một quy tắc tự viết: chữ nghĩa thì tự do, nhưng "lệnh cấm" phải sạch vì nó đi vào dòng lệnh của CLI.
export function cleanRule(r, strict = false) {
  // Bỏ dấu tiếng Việt trước khi tạo id, để "Không đụng DB production" thành "khong-dung-db-production".
  const slug = (s) =>
    String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/gi, 'd')
      .trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
  const id = slug(r?.id) || slug(r?.label);
  const label = String(r?.label || '').trim().slice(0, 60);
  const text = String(r?.text || '').trim().slice(0, 2000);
  if (!id || !label || !text) {
    if (strict) throw new Error('Rules require a name and agent instructions');
    return null;
  }
  const bash = [];
  for (const raw of Array.isArray(r?.bash) ? r.bash : String(r?.bash || '').split('\n')) {
    const b = String(raw).trim();
    if (!b) continue;
    // Chỉ nhận tiền tố lệnh (chữ, số, . _ / - và khoảng trắng giữa các từ) — không ngoặc, không ký tự shell.
    if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*(?: [A-Za-z0-9][A-Za-z0-9._/=-]*){0,3}$/.test(b)) {
      if (strict) throw new Error(`Invalid blocked command: "${b}". Enter only a command prefix, for example: kubectl delete`);
      continue;
    }
    bash.push(b);
  }
  return { id, label, desc: String(r?.desc || '').trim().slice(0, 160), text, bash: bash.slice(0, 40), group: 'custom', custom: true };
}

export const isGitUrl = (u) => gitUrlOk(String(u || '').trim());

// Thư mục tham khảo đã lưu. Đường dẫn phải tuyệt đối; thư mục gốc hệ thống bị từ chối.
const FORBIDDEN = [/^[A-Za-z]:[\\/]?$/, /^[\\/]$/, /^[A-Za-z]:[\\/]Windows/i, /^[A-Za-z]:[\\/]Program Files/i, /^\/(usr|etc|bin|sbin|boot|dev|proc|sys)(\/|$)/i];
export function cleanWorkspace(w, strict = false) {
  const slug = (s) =>
    String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/gi, 'd')
      .trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50);
  const p = String(w?.path || '').trim();
  if (!p || !path.isAbsolute(p)) {
    if (strict) throw new Error('Enter an absolute directory path');
    return null;
  }
  const full = path.resolve(p);
  if (FORBIDDEN.some((re) => re.test(full))) {
    if (strict) throw new Error('Select a project directory instead of a system root directory');
    return null;
  }
  if (strict && !(fs.existsSync(full) && fs.statSync(full).isDirectory())) throw new Error('Directory not found: ' + full);
  const label = String(w?.label || '').trim().slice(0, 60) || path.basename(full);
  const id = slug(w?.id) || slug(label) || slug(path.basename(full)) || 'ws';
  const source = w?.source === 'git' ? 'git' : 'local';
  const url = source === 'git' && gitUrlOk(String(w?.url || '').trim()) ? String(w.url).trim() : '';
  return {
    id,
    label,
    path: full,
    source: url ? 'git' : 'local',
    url,
    branch: /^[A-Za-z0-9._/][A-Za-z0-9._/-]{0,79}$/.test(String(w?.branch || '')) ? String(w.branch) : '',
    write: !!w?.write, // mặc định cho task: có được sửa thư mục này không
    addedAt: w?.addedAt || new Date().toISOString(),
  };
}

export function setConfig(patch) {
  if (patch.vault) patch = { ...patch, vault: cleanVault(patch.vault, true) };
  if (patch.session) patch = { ...patch, session: cleanSession(patch.session, true) };
  if (patch.rules) patch = { ...patch, rules: patch.rules.map((r) => cleanRule(r, true)).slice(0, 40) };
  if (patch.workspaces) patch = { ...patch, workspaces: patch.workspaces.map((w) => cleanWorkspace(w, true)).slice(0, 60) };
  const next = { ...getConfig(), ...patch };
  next.sessionsDir = String(next.sessionsDir || '').trim();
  if (process.env.AO_SESSIONS_DIR && !('sessionsDir' in patch)) next.sessionsDir = readRaw().sessionsDir || '';
  if (next.sessionsDir) {
    next.sessionsDir = path.resolve(next.sessionsDir);
    fs.mkdirSync(next.sessionsDir, { recursive: true }); // báo lỗi sớm nếu đường dẫn không dùng được
  }
  fs.mkdirSync(HOME_DIR, { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(next, null, 2));
  cache = { t: 0, v: null };
  return getConfig();
}

function readRaw() {
  try {
    return JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch {
    return {};
  }
}
