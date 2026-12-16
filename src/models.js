// Thử một model thật: chạy đúng lệnh mà tool sẽ dùng khi giao việc, với một câu hỏi tí hon, rồi xem
// CLI có nhận model đó không — và với Claude thì xem model nào thật sự đã trả lời (trường modelUsage).
// Gợi ý model chỉ là danh sách; đây mới là câu trả lời cho "chọn xong có dùng được không".
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { HOME_DIR } from './info.js';
import { getAgent, binOf, which, cleanModel } from './agents.js';
import { saveClaudeLimit, claudeLimit } from './info.js';

const FILE = path.join(HOME_DIR, 'model-tests.json');
const TMP = path.join(HOME_DIR, 'tmp');
const IS_WIN = process.platform === 'win32';
const PROMPT = 'Reply with exactly one word: OK';
const quote = (s) => (IS_WIN ? `"${s.replace(/"/g, '\\"')}"` : `'${s.replace(/'/g, `'\\''`)}'`);
const stripAnsi = (s) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(\x07|\x1b\\)/g, '');
const key = (agentId, model) => `${agentId}:${model || '(default)'}`;

const readAll = () => {
  try {
    return JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch {
    return {};
  }
};
function write(all) {
  try {
    fs.mkdirSync(HOME_DIR, { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(all));
  } catch {}
}

// Kết quả đã kiểm, gom theo agent: { claude: { 'claude-opus-5-5': {ok, actual, error, at} } }
export function testResults() {
  const out = {};
  for (const [k, v] of Object.entries(readAll())) {
    const i = k.indexOf(':');
    (out[k.slice(0, i)] ||= {})[k.slice(i + 1)] = v;
  }
  return out;
}

// Đang chạy thử: { claude: { total, done, model } }
const jobs = new Map();
export const testJobs = () => Object.fromEntries(jobs);

function parseClaude(text) {
  let events = [];
  try {
    const j = JSON.parse(text);
    events = Array.isArray(j) ? j : [j];
  } catch {
    for (const line of text.split('\n')) {
      try {
        events.push(JSON.parse(line));
      } catch {}
    }
  }
  // Mỗi lần gọi Claude đều kèm trạng thái hạn mức — nhặt lại, khỏi phải tốn thêm lượt gọi nào.
  const limit = events.findLast((e) => e?.type === 'rate_limit_event')?.rate_limit_info;
  if (limit) saveClaudeLimit(limit);
  const res = events.findLast((e) => e?.type === 'result');
  if (!res) return null;
  // Model nào thật sự trả lời: lấy từ chính message trả lời. modelUsage KHÔNG dùng được trực tiếp vì
  // Claude Code còn gọi thêm model phụ (haiku) cho việc nền, nên trong đó luôn có từ hai model.
  // Không có event assistant (--output-format json) thì lấy model tốn nhiều nhất trong modelUsage.
  const said = events.findLast((e) => e?.type === 'assistant' && e?.message?.model)?.message?.model;
  const weight = (u) => u?.costUSD ?? (u?.inputTokens || 0) + (u?.cacheCreationInputTokens || 0) + (u?.outputTokens || 0);
  const top = Object.entries(res.modelUsage || {}).sort((a, b) => weight(b[1]) - weight(a[1]))[0]?.[0];
  return {
    ok: !res.is_error,
    error: res.is_error ? String(res.result || `error ${res.api_error_status || ''}`).trim() : '',
    actual: said || top || '',
  };
}

/** Chạy thử một model. Trả về { ok, actual, error, ms, at }. */
export async function testModel(agentId, model, { timeoutMs = 150_000 } = {}) {
  const agent = getAgent(agentId);
  if (!agent) throw new Error(`Agent "${agentId}" not found`);
  model = cleanModel(model) || '';
  const bin = binOf(agent);
  if (!which(bin)) throw new Error(`Not installed "${bin}"`);
  if (model && !agent.modelFlag) throw new Error(`Agent "${agent.name}" has no model selection flag`);

  fs.mkdirSync(TMP, { recursive: true });
  const outfile = path.join(TMP, `test-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.md`);
  const modelArg = model ? `${agent.modelFlag} ${quote(model)}` : '';
  let command = (agent.cmd.read || '').replaceAll('{outfile}', quote(outfile));
  command = command.includes('{model}') ? command.replaceAll('{model}', modelArg).replace(/ {2,}/g, ' ') : modelArg ? `${command} ${modelArg}` : command;

  const started = Date.now();
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(CLAUDECODE$|CLAUDE_PID$|CLAUDE_CODE_|CLAUDE_AGENT_SDK_)/.test(k)) delete env[k];
  const res = await new Promise((resolve) => {
    // Chạy ở thư mục tạm, không phải dự án: chỉ để hỏi CLI một câu, không đụng gì tới code.
    const child = spawn(command, { cwd: os.tmpdir(), shell: true, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      try {
        if (IS_WIN) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
        else child.kill('SIGKILL');
      } catch {}
      resolve({ code: -1, out, err, timeout: true });
    }, timeoutMs);
    child.stdout.on('data', (b) => (out = (out + b).slice(-200_000)));
    child.stderr.on('data', (b) => (err = (err + b).slice(-8000)));
    child.stdin.on('error', () => {});
    child.stdin.end(PROMPT);
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: -1, out, err: e.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out, err });
    });
  });

  let answer = '';
  try {
    answer = fs.readFileSync(outfile, 'utf8').trim();
    fs.unlinkSync(outfile);
  } catch {}
  const text = stripAnsi(res.out).trim();
  const parsed = agent.format?.startsWith('claude') ? parseClaude(text) : null;
  const ok = parsed ? parsed.ok && res.code === 0 : res.code === 0 && !res.timeout;
  const r = {
    ok,
    actual: parsed?.actual || '',
    error: ok ? '' : (res.timeout ? 'Timed out' : parsed?.error || stripAnsi(res.err || text).split('\n').filter(Boolean).slice(-3).join(' ').slice(0, 400) || `exit ${res.code}`),
    answer: (answer || '').slice(0, 200),
    ms: Date.now() - started,
    at: Date.now(),
  };
  const all = readAll();
  all[key(agentId, model)] = r;
  write(all);
  return r;
}

/**
 * Hỏi lại trạng thái hạn mức của Claude. Claude CLI không có lệnh đọc hạn mức; nó chỉ gửi kèm
 * trạng thái đó trong mỗi lần chạy. Nên cách duy nhất để có số mới là chạy một lượt nhỏ nhất có thể.
 */
export async function probeClaudeLimit() {
  const before = claudeLimit()?.at || 0;
  // Model rẻ nhất, không cho dùng tool, câu hỏi một từ.
  await testModel('claude', 'haiku', { timeoutMs: 90_000 }).catch(() => {});
  const after = claudeLimit();
  if (!after || after.at === before) throw new Error('Claude did not return usage limits for this run');
  return after;
}

/** Thử lần lượt nhiều model của một agent (chạy nền, xem tiến độ qua testJobs()). */
export function testModels(agentId, models) {
  if (jobs.has(agentId)) throw new Error('This agent is already being tested');
  const list = [...new Set(models.map((m) => cleanModel(m) || '').filter(Boolean))].slice(0, 20);
  if (!list.length) throw new Error('There are no models to test');
  jobs.set(agentId, { total: list.length, done: 0, model: list[0] });
  (async () => {
    for (const m of list) {
      jobs.set(agentId, { ...jobs.get(agentId), model: m });
      try {
        await testModel(agentId, m);
      } catch (e) {
        const all = readAll();
        all[key(agentId, m)] = { ok: false, actual: '', error: e.message, ms: 0, at: Date.now() };
        write(all);
      }
      jobs.set(agentId, { ...jobs.get(agentId), done: jobs.get(agentId).done + 1 });
    }
  })()
    .catch(() => {})
    .finally(() => jobs.delete(agentId));
  return { total: list.length };
}
