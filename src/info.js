// Thông tin tài khoản và mức sử dụng của từng agent — chỉ đọc dữ liệu cục bộ để hiển thị, không gọi API nào.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { queryClaudeModels } from './claude-catalog.js';

const home = os.homedir();
const DAY = 86_400_000;
export const HOME_DIR = process.env.AO_HOME || path.join(home, '.agent-orchestrator');
const CLAUDE_LIMIT_FILE = path.join(HOME_DIR, 'claude-limit.json');

// Claude Code báo trạng thái hạn mức (rate_limit_event) trong mỗi lần chạy headless; runner lưu lại bản mới nhất.
export function saveClaudeLimit(info) {
  try {
    fs.mkdirSync(HOME_DIR, { recursive: true });
    fs.writeFileSync(CLAUDE_LIMIT_FILE, JSON.stringify({ ...info, at: Date.now() }));
  } catch {}
}
export function claudeLimit() {
  const j = readJson(CLAUDE_LIMIT_FILE);
  if (!j) return null;
  return { at: j.at, status: j.status || '', type: j.rateLimitType || '', resetsAt: j.resetsAt ? j.resetsAt * 1000 : null, utilization: typeof j.utilization === 'number' ? j.utilization : null };
}
const readJson = (f) => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return null;
  }
};

// → { email, plan, org, method } | null
export function accountOf(agent, authOut) {
  try {
    if (agent.id === 'claude') {
      const m = /\{[\s\S]*\}/.exec(authOut || '');
      const j = m && JSON.parse(m[0]);
      if (!j?.loggedIn) return null;
      const org = j.orgName && !String(j.orgName).includes(j.email) ? j.orgName : '';
      return { email: j.email || '', plan: j.subscriptionType || '', org, method: j.authMethod || '' };
    }
    if (agent.id === 'codex') {
      if (codexLiveCache.v?.account) return codexLiveCache.v.account;
      const j = readJson(path.join(process.env.CODEX_HOME || path.join(home, '.codex'), 'auth.json'));
      const idToken = j?.tokens?.id_token;
      if (idToken) {
        // Chỉ giải mã phần payload của id_token để lấy email + tên gói; không dùng token vào việc khác.
        const p = JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString('utf8'));
        return { email: p.email || '', plan: p['https://api.openai.com/auth']?.chatgpt_plan_type || '', org: '', method: 'ChatGPT' };
      }
      if (j?.OPENAI_API_KEY) return { email: '', plan: '', org: '', method: 'API key' };
    }
    if (agent.id === 'gemini') {
      const j = readJson(path.join(home, '.gemini', 'google_accounts.json'));
      if (j?.active) return { email: j.active, plan: '', org: '', method: 'Google' };
    }
  } catch {}
  return null;
}

// Thống kê các lần chạy qua tool này (theo dự án đang mở).
export function runUsage(runs) {
  const now = Date.now();
  const midnight = new Date().setHours(0, 0, 0, 0);
  const by = {};
  for (const m of runs) {
    const t = Date.parse(m.startedAt);
    if (!(now - t < 7 * DAY)) continue;
    const u = (by[m.agent] ||= { today: 0, week: 0, seconds: 0, tokens: 0, failed: 0 });
    u.week++;
    if (t >= midnight) u.today++;
    u.seconds += Math.max(0, (Date.parse(m.endedAt || new Date().toISOString()) - t) / 1000);
    u.tokens += m.tokens?.total || 0;
    if (!['done', 'partial', 'running'].includes(m.status)) u.failed++;
  }
  return by;
}

function walk(dir, depth, out = []) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {}
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (depth > 0) walk(full, depth - 1, out);
    } else if (e.name.endsWith('.jsonl')) {
      try {
        out.push({ file: full, mtime: fs.statSync(full).mtimeMs });
      } catch {}
    }
  }
  return out;
}

// Token Claude Code đã dùng (mọi phiên trên máy này), tính từ log phiên ~/.claude/projects.
async function scanClaude() {
  const now = Date.now();
  const since = now - 7 * DAY;
  const midnight = new Date().setHours(0, 0, 0, 0);
  const mk = () => ({ in: 0, out: 0, cacheRead: 0, msgs: 0 });
  const res = { h5: mk(), today: mk(), week: mk() };
  const seen = new Set();
  const models = {};
  const files = walk(path.join(home, '.claude', 'projects'), 4).filter((f) => f.mtime >= since);
  for (const { file } of files) {
    const rl = readline.createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line.includes('"usage"') || !line.includes('"assistant"')) continue;
      let j;
      try {
        j = JSON.parse(line);
      } catch {
        continue;
      }
      const u = j.message?.usage;
      const t = Date.parse(j.timestamp);
      if (j.type !== 'assistant' || !u || !(t >= since)) continue;
      const key = `${j.message.id}:${j.requestId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      // Model nào thật sự chạy được bằng tài khoản này — Claude CLI không có lệnh liệt kê model.
      if (CLAUDE_MODEL_RE.test(j.message.model || '')) models[j.message.model] = Math.max(models[j.message.model] || 0, t);
      for (const [name, from] of [['week', since], ['today', midnight], ['h5', now - 5 * 3_600_000]]) {
        if (t < from) continue;
        const b = res[name];
        b.in += (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0);
        b.out += u.output_tokens || 0;
        b.cacheRead += u.cache_read_input_tokens || 0;
        b.msgs++;
      }
    }
  }
  saveClaudeModels(models);
  return res;
}

/* ---------- Danh sách model của Claude ----------
   Ưu tiên ModelInfo do CLI trả qua initialize (cùng nguồn với Agent SDK supportedModels()).
   Log/settings cũ chỉ dùng dự phòng khi CLI không trả metadata. */
const CLAUDE_MODELS_FILE = path.join(HOME_DIR, 'claude-models.json');
const CLAUDE_MODEL_RE = /^claude-[a-z0-9]+(?:[.-][a-z0-9]+)*$/;

function saveClaudeModels(seen) {
  if (!Object.keys(seen).length) return;
  try {
    const known = readJson(CLAUDE_MODELS_FILE) || {};
    let changed = false;
    for (const [id, at] of Object.entries(seen)) {
      if (!(known[id] >= at)) {
        known[id] = at;
        changed = true;
      }
    }
    if (!changed) return;
    fs.mkdirSync(HOME_DIR, { recursive: true });
    fs.writeFileSync(CLAUDE_MODELS_FILE, JSON.stringify(known));
  } catch {}
}

// claude-opus-5-5 → "Opus 5.5" · claude-haiku-4-5-20251001 → "Haiku 4.5 (20251001)"
function claudeModelName(id) {
  const p = id.replace(/^claude-/, '').split('-');
  const family = p.shift() || id;
  const date = p.at(-1)?.length === 8 && /^\d+$/.test(p.at(-1)) ? p.pop() : '';
  const ver = p.join('.');
  return `${family[0].toUpperCase()}${family.slice(1)}${ver ? ' ' + ver : ''}${date ? ` (${date})` : ''}`;
}

// Quét một lượt toàn bộ log phiên để lấy model cũ hơn cửa sổ 7 ngày của phần đếm token.
// Chỉ dò bằng biểu thức chính quy trên nội dung file (~1 giây cho 135 MB), chạy nền và tối đa mỗi ngày một lần.
let backfilling = false;
function backfillClaudeModels(force) {
  const last = readJson(CLAUDE_MODELS_FILE)?._scannedAt || 0;
  if (backfilling || (!force && Date.now() - last < DAY)) return;
  backfilling = true;
  setTimeout(() => {
    const found = { _scannedAt: Date.now() };
    try {
      for (const { file, mtime } of walk(path.join(home, '.claude', 'projects'), 4)) {
        let text = '';
        try {
          text = fs.readFileSync(file, 'utf8');
        } catch {
          continue;
        }
        for (const m of text.matchAll(/"model"\s*:\s*"(claude-[^"]{2,60})"/g)) {
          if (CLAUDE_MODEL_RE.test(m[1])) found[m[1]] = Math.max(found[m[1]] || 0, mtime);
        }
      }
      saveClaudeModels(found);
    } catch {}
    backfilling = false;
  }, 1000).unref?.();
}

export function claudeModels({ force } = {}) {
  backfillClaudeModels(force);
  const known = { ...(readJson(CLAUDE_MODELS_FILE) || {}) };
  delete known._scannedAt;
  // Model được cấu hình riêng trong settings của Claude Code (dù chưa từng chạy trên máy này).
  for (const f of ['settings.json', 'settings.local.json']) {
    const s = readJson(path.join(home, '.claude', f));
    for (const id of Object.keys(s?.modelSettings || {})) if (CLAUDE_MODEL_RE.test(id) && !known[id]) known[id] = 0;
    if (CLAUDE_MODEL_RE.test(s?.model || '')) known[s.model] = Math.max(known[s.model] || 0, 1);
  }
  return Object.entries(known)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([id, at]) => ({ id, name: claudeModelName(id), seen: at || null, source: 'history' }));
}

const claudeCatalogCache = new Map();
export async function claudeModelCatalog({ installed, command = 'claude', binaryPath = '', cwd = process.cwd(), force = false } = {}) {
  if (!installed) return { models: [], source: 'none', live: false, loading: false };
  const key = `${cwd}|${command}`;
  let hit = claudeCatalogCache.get(key);
  if (!hit) {
    hit = { at: 0, value: null, pending: null, error: '', stamp: '' };
    claudeCatalogCache.set(key, hit);
  }
  let stamp = '';
  try { const st = fs.statSync(binaryPath); stamp = `${st.mtimeMs}:${st.size}`; } catch {}
  const changed = stamp !== hit.stamp;
  if (!hit.pending && (force || changed || Date.now() - hit.at > 120_000)) {
    hit.stamp = stamp;
    hit.pending = queryClaudeModels({ command, cwd }).then((value) => { hit.value = value; hit.error = ''; })
      .catch((e) => { hit.error = e.message; })
      .finally(() => { hit.at = Date.now(); hit.pending = null; });
  }
  if (force) await hit.pending;
  return { ...(hit.value || {}), models: hit.value?.models || claudeModels(), source: hit.value ? hit.error ? 'cache' : 'cli' : 'history', live: !!hit.value && !hit.error, loading: !!hit.pending, error: hit.error };
}

const claudeCache = { t: 0, v: null, p: null };
function startClaudeScan() {
  if (!claudeCache.p) {
    claudeCache.p = scanClaude()
      .then((v) => (claudeCache.v = v))
      .catch(() => {})
      .finally(() => {
        claudeCache.t = Date.now();
        claudeCache.p = null;
      });
  }
  return claudeCache.p;
}
export function claudeLocalUsage() {
  if (Date.now() - claudeCache.t > 120_000) startClaudeScan();
  return claudeCache.v; // null trong lúc quét lần đầu
}
// Bấm "Làm mới" thì phải chờ quét xong rồi mới trả lời, nếu không người dùng vẫn thấy số cũ.
export async function claudeLocalUsageFresh() {
  await startClaudeScan();
  return claudeCache.v;
}

// Hỏi thẳng Codex CLI (codex app-server, giao thức JSON-RPC chính thức) về tài khoản, hạn mức và token đã dùng.
function queryCodex() {
  return new Promise((resolve, reject) => {
    const child = spawn('codex app-server', { shell: true, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const waiting = new Map();
    let n = 0;
    const stop = () => {
      clearTimeout(timer);
      try {
        child.stdin.end();
        if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        else child.kill();
      } catch {}
    };
    const timer = setTimeout(() => {
      stop();
      reject(new Error('timeout'));
    }, 25_000);
    const rpc = (method, params) =>
      new Promise((res, rej) => {
        const id = ++n;
        waiting.set(id, (m) => (m.error ? rej(new Error(m.error.message || method)) : res(m.result)));
        child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
      });
    child.on('error', reject);
    child.stdin.on('error', () => {});
    readline.createInterface({ input: child.stdout }).on('line', (l) => {
      try {
        const m = JSON.parse(l);
        if (m.id != null) waiting.get(m.id)?.(m);
      } catch {}
    });
    (async () => {
      await rpc('initialize', { clientInfo: { name: 'agent-orchestrator', version: '0.1.0' } });
      child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
      const acc = (await rpc('account/read', { refreshToken: false })).account;
      const rl = await rpc('account/rateLimits/read').catch(() => null);
      const usage = await rpc('account/usage/read').catch(() => null);
      const models = await rpc('model/list', {}).catch(() => null);
      const settings = await rpc('config/read', { includeLayers: false, cwd: process.cwd() }).catch(() => null);
      const win = (w) => (w && typeof w.usedPercent === 'number' ? { pct: w.usedPercent, windowMin: w.windowDurationMins ?? null, resetsAt: w.resetsAt ? w.resetsAt * 1000 : null } : null);
      const dayStr = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const today = dayStr(new Date());
      const weekAgo = dayStr(new Date(Date.now() - 6 * DAY));
      const buckets = usage?.dailyUsageBuckets || [];
      return {
        live: true,
        at: Date.now(),
        account: acc ? { email: acc.email || '', plan: acc.planType || '', org: acc.workspaceName || '', method: acc.type === 'chatgpt' ? 'ChatGPT' : acc.type || '' } : null,
        primary: win(rl?.rateLimits?.primary),
        secondary: win(rl?.rateLimits?.secondary),
        resetCredits: rl?.rateLimitResetCredits?.availableCount || 0,
        // Model mà tài khoản này dùng được, do chính Codex CLI báo.
        models: (models?.data || []).filter((m) => !m.hidden).map((m) => ({ id: m.model || m.id, name: m.displayName || m.id, isDefault: !!m.isDefault,
          defaultReasoningEffort: m.defaultReasoningEffort, supportedReasoningEfforts: m.supportedReasoningEfforts || [] })),
        cliDefaultModel: typeof settings?.config?.model === 'string' ? settings.config.model : '',
        configuredReasoningEffort: typeof settings?.config?.model_reasoning_effort === 'string' ? settings.config.model_reasoning_effort : '',
        tokens: usage && {
          today: buckets.filter((b) => b.startDate === today).reduce((s, b) => s + b.tokens, 0),
          week: buckets.filter((b) => b.startDate >= weekAgo).reduce((s, b) => s + b.tokens, 0),
          lifetime: usage.summary?.lifetimeTokens || 0,
        },
      };
    })()
      .then(resolve, reject)
      .finally(stop);
  });
}

const codexLiveCache = { t: 0, v: null, busy: false, p: null };
function startCodexQuery() {
  if (!codexLiveCache.p) {
    codexLiveCache.p = queryCodex()
      .then((v) => (codexLiveCache.v = v))
      .catch(() => (codexLiveCache.v = null))
      .finally(() => {
        codexLiveCache.t = Date.now();
        codexLiveCache.p = null;
      });
  }
  return codexLiveCache.p;
}
export async function codexUsageFresh({ installed } = {}) {
  if (installed) await startCodexQuery();
  return codexLiveCache.v || codexLimits();
}
// Trả về số liệu trực tiếp (làm mới nền mỗi 2 phút); nếu chưa có thì dùng số trong log phiên.
export function codexUsage({ installed, force } = {}) {
  if (installed && (force || Date.now() - codexLiveCache.t > 120_000)) startCodexQuery();
  return codexLiveCache.v || codexLimits();
}

// Dự phòng: Codex ghi % hạn mức (rate_limits) vào log phiên — lấy bản ghi mới nhất (có thể đã cũ).
let codexCache = { t: 0, v: null };
export function codexLimits() {
  if (Date.now() - codexCache.t < 60_000) return codexCache.v;
  let v = null;
  try {
    const dir = path.join(process.env.CODEX_HOME || path.join(home, '.codex'), 'sessions');
    const files = walk(dir, 4).sort((a, b) => b.mtime - a.mtime).slice(0, 4);
    outer: for (const { file } of files) {
      const size = fs.statSync(file).size;
      const fd = fs.openSync(file, 'r');
      const len = Math.min(size, 400_000);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      fs.closeSync(fd);
      const lines = buf.toString('utf8').split('\n').reverse();
      for (const line of lines) {
        if (!line.includes('"rate_limits"')) continue;
        let j;
        try {
          j = JSON.parse(line);
        } catch {
          continue;
        }
        const rl = j.payload?.rate_limits || j.rate_limits || j.payload?.info?.rate_limits;
        if (!rl) continue;
        const at = Date.parse(j.timestamp) || Date.now();
        const win = (w) => {
          if (!w || typeof w.used_percent !== 'number') return null;
          const resetsAt = w.resets_at ? w.resets_at * 1000 : w.resets_in_seconds != null ? at + w.resets_in_seconds * 1000 : null;
          return { pct: w.used_percent, windowMin: w.window_minutes ?? null, resetsAt };
        };
        v = { at, primary: win(rl.primary), secondary: win(rl.secondary) };
        if (v.primary || v.secondary) break outer;
        v = null;
      }
    }
  } catch {}
  codexCache = { t: Date.now(), v };
  return v;
}
