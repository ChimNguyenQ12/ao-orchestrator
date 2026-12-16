// Danh bạ agent: preset có sẵn + agent người dùng tự thêm (~/.agent-orchestrator/agents.json).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { exec, spawn } from 'node:child_process';
import { accountOf, HOME_DIR } from './info.js';
import { cleanPolicy } from './policy.js';

export { HOME_DIR };
const USER_FILE = path.join(HOME_DIR, 'agents.json');
const IS_WIN = process.platform === 'win32';

// cmd.read / cmd.write: dòng lệnh chạy non-interactive. Gói bàn giao được đưa vào qua stdin.
// {outfile}: nếu có, kết quả cuối được đọc từ file này thay vì stdout.
export const PRESETS = [
  {
    id: 'claude',
    sessionAdapter: 'claude',
    name: 'Claude Code',
    provider: 'Anthropic · Claude subscription',
    color: '#d97757',
    install: 'npm install -g @anthropic-ai/claude-code',
    login: 'claude auth login',
    loginHint: 'Your browser will open to sign in to Claude.',
    authCheck: { cmd: 'claude auth status' },
    cmd: {
      // -p không hỏi được người dùng: tool nào không có trong --allowedTools sẽ bị từ chối ngay.
      // WebSearch chạy phía Anthropic, không chạm máy này → cho mọi mức. WebFetch tải URL bất kỳ → chỉ từ mức write.
      read: 'claude -p {model} --output-format stream-json --verbose --permission-mode default --allowedTools "Read,Grep,Glob,WebSearch"',
      write: 'claude -p {model} --output-format stream-json --verbose --permission-mode acceptEdits --allowedTools "WebSearch,WebFetch"',
      // Sửa file + chạy lệnh shell, vẫn trong hệ thống quyền của Claude Code (không dùng bypassPermissions).
      full: 'claude -p {model} --output-format stream-json --verbose --permission-mode acceptEdits --allowedTools "Bash,WebSearch,WebFetch"',
    },
    modelFlag: '--model', // {model} trong lệnh được thay bằng "<cờ> <model>" khi có chọn model
    dirFlag: '--add-dir', // thư mục tham khảo ngoài dự án — Claude cần cờ này để đọc được
    models: [{ id: 'fable', name: 'Fable' }, { id: 'opus', name: 'Opus' }, { id: 'sonnet', name: 'Sonnet' }, { id: 'haiku', name: 'Haiku' }],
    format: 'claude', // stdout là các sự kiện JSON: result + usage + trạng thái hạn mức
    // Quy tắc được CLI chặn thật (deny rule), không chỉ là lời dặn trong gói bàn giao.
    denyFlag: '--disallowedTools',
    deny: {
      noDelete: ['Bash(rm *)', 'Bash(rmdir *)', 'Bash(del *)', 'Bash(mv *)', 'Bash(git rm *)', 'Bash(git clean *)', 'Bash(git reset --hard *)', 'Bash(Remove-Item *)'],
      noGit: ['Bash(git commit *)', 'Bash(git push *)', 'Bash(git merge *)', 'Bash(git rebase *)'],
      noInstall: ['Bash(npm install *)', 'Bash(npm i *)', 'Bash(pip install *)', 'Bash(yarn add *)', 'Bash(pnpm add *)', 'Bash(winget *)', 'Bash(choco *)', 'Bash(apt *)', 'Bash(apt-get *)', 'Bash(brew *)'],
    },
  },
  {
    id: 'codex',
    sessionAdapter: 'codex',
    name: 'Codex',
    provider: 'OpenAI · ChatGPT subscription',
    color: '#10a37f',
    install: 'npm install -g @openai/codex',
    login: 'codex login',
    loginHint: 'Your browser will open to sign in to ChatGPT.',
    authCheck: { cmd: 'codex login status' },
    cmd: {
      read: 'codex exec {model} --sandbox read-only --skip-git-repo-check --color never --json -o {outfile} -',
      write: 'codex exec {model} --sandbox workspace-write --skip-git-repo-check --color never --json -o {outfile} -',
      // Sandbox vẫn giới hạn ghi trong thư mục dự án, nhưng mở thêm mạng. Không dùng danger-full-access.
      full: 'codex exec {model} --sandbox workspace-write -c sandbox_workspace_write.network_access=true --skip-git-repo-check --color never --json -o {outfile} -',
    },
    modelFlag: '-m',
    // "Approve system-changing commands": run through `codex app-server` so each command is asked (src/codex-driver.js).
    approvals: 'app-server',
    // Codex đọc ngoài sandbox được sẵn; --add-dir chỉ mở quyền GHI, nên chỉ thêm khi thư mục được phép sửa.
    dirFlag: '--add-dir',
    dirWriteOnly: true,
  },
  {
    id: 'gemini',
    sessionAdapter: 'gemini',
    name: 'Gemini CLI',
    provider: 'Google · Google account',
    color: '#4c8df6',
    install: 'npm install -g @google/gemini-cli',
    login: 'gemini',
    loginHint: 'In the new window, select "Login with Google", sign in, then enter /quit.',
    authCheck: { file: '~/.gemini/oauth_creds.json' },
    cmd: {
      read: 'gemini {model} --skip-trust --approval-mode default --output-format stream-json -p "Follow the handoff packet above."',
      write: 'gemini {model} --skip-trust --approval-mode auto_edit --output-format stream-json -p "Follow the handoff packet above."',
    },
    modelFlag: '-m',
    dirFlag: '--include-directories',
    dirJoin: ',',
    format: 'gemini-stream',
  },
];

function readUser() {
  try {
    const data = JSON.parse(fs.readFileSync(USER_FILE, 'utf8'));
    return {
      agents: Array.isArray(data.agents) ? data.agents : [],
      removed: Array.isArray(data.removed) ? data.removed : [],
      policies: data.policies && typeof data.policies === 'object' ? data.policies : {},
      models: data.models && typeof data.models === 'object' ? data.models : {},
    };
  } catch {
    return { agents: [], removed: [], policies: {}, models: {} };
  }
}

// Tên model: chỉ nhận ký tự an toàn vì nó được chèn vào dòng lệnh.
export const cleanModel = (m) => (/^[A-Za-z0-9._:/[\]-]{1,80}$/.test(String(m || '').trim()) ? String(m).trim() : '');

// Model mặc định của agent (rỗng = để CLI tự chọn).
export function setModel(id, model) {
  const user = readUser();
  const m = cleanModel(model);
  if (model && !m) throw new Error('Invalid model name');
  if (m) user.models[id] = m;
  else delete user.models[id];
  writeUser(user);
  return m;
}

// Quy tắc mặc định của agent — lưu riêng để không đóng băng dòng lệnh của preset.
export function setPolicy(id, policy) {
  const user = readUser();
  user.policies[id] = cleanPolicy(policy);
  writeUser(user);
  return user.policies[id];
}

function writeUser(data) {
  fs.mkdirSync(HOME_DIR, { recursive: true });
  fs.writeFileSync(USER_FILE, JSON.stringify(data, null, 2));
}

export function loadAgents() {
  const user = readUser();
  const map = new Map();
  for (const p of PRESETS) if (!user.removed.includes(p.id)) map.set(p.id, { ...p, preset: true });
  for (const a of user.agents) {
    const base = map.get(a.id) || {};
    map.set(a.id, { ...base, ...a, cmd: { ...base.cmd, ...a.cmd }, custom: true });
  }
  return [...map.values()].map((a) => ({ ...a, policy: cleanPolicy(user.policies[a.id]), model: cleanModel(user.models[a.id]) }));
}

export function getAgent(id) {
  return loadAgents().find((a) => a.id === id) || null;
}

export function saveAgent(input) {
  const id = String(input.id || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,30}$/.test(id)) throw new Error('ID must contain only lowercase letters, numbers, "-" or "_"');
  const read = String(input.cmd?.read || '').trim();
  if (!read) throw new Error('A read-only command is required');
  const agent = {
    id,
    name: String(input.name || id).trim(),
    provider: String(input.provider || '').trim(),
    color: /^#[0-9a-fA-F]{6}$/.test(input.color || '') ? input.color : '#9b8afb',
    install: String(input.install || '').trim(),
    login: String(input.login || '').trim(),
    loginHint: String(input.loginHint || '').trim(),
    cmd: { read, write: String(input.cmd?.write || '').trim() || read },
  };
  agent.cmd.full = String(input.cmd?.full || '').trim() || agent.cmd.write;
  const flag = String(input.modelFlag || '').trim();
  if (flag) {
    if (!/^--?[A-Za-z][A-Za-z-]*$/.test(flag)) throw new Error('Invalid model flag (for example: --model or -m)');
    agent.modelFlag = flag;
  }
  const dirFlag = String(input.dirFlag || '').trim();
  if (dirFlag) {
    if (!/^--?[A-Za-z][A-Za-z-]*$/.test(dirFlag)) throw new Error('Invalid directory flag (for example: --add-dir)');
    agent.dirFlag = dirFlag;
    if (input.dirJoin === ',') agent.dirJoin = ',';
    if (input.dirWriteOnly) agent.dirWriteOnly = true;
  }
  const check = String(input.authCheckCmd || '').trim();
  if (check) agent.authCheck = { cmd: check };
  else if (input.authCheck) agent.authCheck = input.authCheck;
  const user = readUser();
  user.agents = user.agents.filter((a) => a.id !== id).concat(agent);
  user.removed = user.removed.filter((x) => x !== id);
  writeUser(user);
  statusCache.delete(id);
  return agent;
}

// Xoá agent tự thêm; với preset thì ẩn đi (hoặc khôi phục mặc định nếu đã bị sửa).
export function removeAgent(id) {
  const user = readUser();
  const wasCustom = user.agents.some((a) => a.id === id);
  user.agents = user.agents.filter((a) => a.id !== id);
  if (!wasCustom && PRESETS.some((p) => p.id === id) && !user.removed.includes(id)) user.removed.push(id);
  writeUser(user);
  statusCache.delete(id);
}

export function binOf(agent) {
  const m = /^\s*(?:"([^"]+)"|(\S+))/.exec(agent.cmd?.read || '');
  return m ? m[1] || m[2] : '';
}

export function which(bin) {
  if (!bin) return null;
  if (bin.includes('/') || bin.includes('\\')) return fs.existsSync(bin) ? bin : null;
  const exts = IS_WIN ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';') : [''];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const full = path.join(dir, bin + ext);
      try {
        if (fs.statSync(full).isFile()) return full;
      } catch {}
    }
  }
  return null;
}

export function execCmd(cmd, timeoutMs = 20000, cwd) {
  return new Promise((resolve) => {
    exec(cmd, { timeout: timeoutMs, windowsHide: true, cwd, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, out: `${stdout || ''}${stderr || ''}`.trim() });
    });
  });
}

const statusCache = new Map();

// → { installed, path, auth: 'ok' | 'no' | 'unknown', detail }
export async function agentStatus(agent, { force = false } = {}) {
  const hit = statusCache.get(agent.id);
  if (!force && hit && Date.now() - hit.t < 30000) return hit.v;
  const binPath = which(binOf(agent));
  const v = { installed: !!binPath, path: binPath, auth: 'unknown', account: null };
  let authOut = '';
  if (binPath && agent.authCheck?.file) {
    const f = agent.authCheck.file.replace(/^~(?=[\\/])/, os.homedir());
    v.auth = fs.existsSync(f) ? 'ok' : 'no';
  } else if (binPath && agent.authCheck?.cmd) {
    const r = await execCmd(agent.authCheck.cmd);
    authOut = r.out;
    const saysNo = /not logged in|"loggedIn"\s*:\s*false|logged out|unauthenticated/i.test(r.out);
    v.auth = r.code === 0 && !saysNo ? 'ok' : 'no';
  }
  if (binPath && v.auth !== 'no') v.account = accountOf(agent, authOut);
  statusCache.set(agent.id, { t: Date.now(), v });
  return v;
}

export async function agentsWithStatus(opts) {
  const agents = loadAgents();
  const statuses = await Promise.all(agents.map((a) => agentStatus(a, opts)));
  return agents.map((a, i) => ({ ...a, status: statuses[i] }));
}

// Mở một cửa sổ terminal mới chạy lệnh (dùng cho đăng nhập — cần tương tác + trình duyệt).
// env: biến môi trường chỉ dành cho lệnh này (vd SSH_ASKPASS); được gỡ khỏi cửa sổ terminal sau khi lệnh kết thúc.
export function openTerminal(command, cwd, env = {}) {
  const opts = { cwd, detached: true, stdio: 'ignore' };
  const names = Object.keys(env);
  if (IS_WIN) {
    if (!names.length) {
      spawn(`start "Agent Orchestrator" cmd /k ${command}`, { ...opts, shell: true }).unref();
      return true;
    }
    // Chạy qua một file .cmd (không chứa bí mật) để lệnh có dấu ngoặc kép và phần dọn biến không bị cmd hiểu sai.
    const dir = path.join(HOME_DIR, 'tmp');
    fs.mkdirSync(dir, { recursive: true });
    const script = path.join(dir, `run-${Date.now().toString(36)}.cmd`);
    fs.writeFileSync(script, [`@${command}`, ...names.map((n) => `@set ${n}=`), ''].join('\r\n'));
    spawn(`start "Agent Orchestrator" cmd /k "${script}"`, { ...opts, shell: true, env: { ...process.env, ...env } }).unref();
    return true;
  }
  if (names.length) command = `${names.map((n) => `${n}='${String(env[n]).replace(/'/g, `'\\''`)}'`).join(' ')} ${command}`;
  if (process.platform === 'darwin') {
    const script = `tell application "Terminal"\nactivate\ndo script "${command.replace(/["\\]/g, '\\$&')}"\nend tell`;
    spawn('osascript', ['-e', script], opts).unref();
    return true;
  }
  const inner = `${command}; exec bash`;
  const candidates = [
    ['x-terminal-emulator', ['-e', 'bash', '-lc', inner]],
    ['gnome-terminal', ['--', 'bash', '-lc', inner]],
    ['konsole', ['-e', 'bash', '-lc', inner]],
    ['xterm', ['-e', 'bash', '-lc', inner]],
  ];
  for (const [bin, args] of candidates) {
    if (which(bin)) {
      spawn(bin, args, opts).unref();
      return true;
    }
  }
  return false;
}
