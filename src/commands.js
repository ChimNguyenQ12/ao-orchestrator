// Danh sách lệnh agent đã thật sự chạy và kết quả của từng lệnh, dựng từ log của CLI (không dựa vào lời
// tự kể của agent): Claude stream-json (tool Bash), sự kiện JSON kiểu Codex (kể cả driver app-server),
// luồng chữ mặc định của `codex exec`, và lịch sử lệnh của cổng duyệt (lệnh trên server qua ao-ssh).
import fs from 'node:fs';
import path from 'node:path';

const MAX_LOG = 8 * 1024 * 1024; // chỉ đọc phần cuối của log rất lớn
const MAX_OUT = 8000;
const clip = (s) => { s = String(s ?? '').replace(/\s+$/, ''); return s.length > MAX_OUT ? s.slice(0, MAX_OUT) + `\n…(${s.length - MAX_OUT} more characters in the raw log)` : s; };
const textOf = (content) => typeof content === 'string' ? content : Array.isArray(content) ? content.map((c) => (typeof c === 'string' ? c : c?.text || '')).filter(Boolean).join('\n') : '';
const SHELL_TOOLS = new Set(['Bash', 'bash', 'PowerShell', 'shell', 'run_shell_command', 'exec_command']);

export function parseCommands(raw) {
  const out = [];
  const byId = new Map();
  const lines = String(raw || '').split(/\r?\n/);
  let open = null; // lệnh dạng chữ của Codex đang gom output
  const closeText = () => { if (open) { open.output = clip(open.output); open = null; } };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i], t = line.trim();
    if (t.startsWith('{')) {
      let e = null;
      try { e = JSON.parse(t); } catch {}
      if (e) {
        closeText();
        // Claude stream-json: tool_use (lệnh) ↔ tool_result (kết quả), nối bằng id.
        for (const b of e.type === 'assistant' ? e.message?.content || [] : []) {
          if (b.type === 'tool_use' && SHELL_TOOLS.has(b.name) && b.input?.command) {
            const c = { command: String(b.input.command), status: 'running', exitCode: null, output: '', source: 'claude' };
            out.push(c); if (b.id) byId.set(b.id, c);
          }
        }
        if (e.type === 'user') for (const b of e.message?.content || []) {
          const c = b.type === 'tool_result' && byId.get(b.tool_use_id);
          if (c) { c.output = clip(textOf(b.content)); c.status = b.is_error ? 'error' : 'ok'; const m = /Exit code (\d+)/i.exec(c.output); c.exitCode = m ? +m[1] : b.is_error ? 1 : 0; }
        }
        if (e.type === 'tool_use' && SHELL_TOOLS.has(e.tool_name) && e.parameters?.command) {
          const c = { command: String(e.parameters.command), status: 'running', exitCode: null, output: '', source: 'gemini' };
          out.push(c);
          if (e.tool_id) byId.set('gemini:' + e.tool_id, c);
        }
        if (e.type === 'tool_result' && e.tool_id) {
          const c = byId.get('gemini:' + e.tool_id);
          if (c) { c.status = e.status === 'error' ? 'error' : 'ok'; c.output = clip(e.output || e.error?.message || ''); }
        }
        // Sự kiện kiểu Codex: item.started / item.completed với command_execution.
        const item = e.item;
        if (item?.type === 'command_execution' && item.command) {
          const key = item.id || null;
          let c = (key && byId.get('codex:' + key)) || (e.type === 'item.completed' ? [...out].reverse().find((x) => x.source === 'codex' && x.status === 'running' && x.command === String(item.command)) : null);
          if (!c) { c = { command: String(item.command), status: 'running', exitCode: null, output: '', source: 'codex' }; out.push(c); if (key) byId.set('codex:' + key, c); }
          if (e.type === 'item.completed') {
            c.exitCode = item.exit_code ?? null;
            c.status = item.status === 'declined' ? 'denied' : item.exit_code ? 'error' : 'ok';
            if (item.aggregated_output != null) c.output = clip(item.aggregated_output);
          }
        }
        if (e.type === 'approval.pending' && e.command) out.push({ command: String(e.command), status: 'pending', exitCode: null, output: 'Waiting for approval in the Orchestrator.', source: 'codex', pendingEvent: true });
        continue;
      }
    }
    // Luồng chữ mặc định của `codex exec`: "exec" / lệnh [in thư mục] / "succeeded in 12ms:" / output…
    if (t === 'exec' && lines[i + 1] !== undefined) {
      closeText();
      const cmd = lines[++i].trim().replace(/ in (?:[A-Za-z]:\\|\/)\S*$/, '');
      open = { command: cmd, status: 'running', exitCode: null, output: '', source: 'codex', collecting: false };
      out.push(open);
      continue;
    }
    if (open) {
      const done = /^(succeeded|failed)\b.* in [\d.]+m?s:?$/i.exec(t) || /^exited (-?\d+) in [\d.]+m?s:?$/i.exec(t);
      if (done && !open.collecting) {
        const code = /^exited (-?\d+)/i.exec(t)?.[1];
        open.exitCode = code != null ? +code : /^succeeded/i.test(t) ? 0 : 1;
        open.status = open.exitCode ? 'error' : 'ok';
        open.collecting = true;
        continue;
      }
      if (['codex', 'thinking', 'user', 'exec', 'file update:', 'apply_patch'].includes(t) || /^tokens used/i.test(t) || /^\[\d{4}-\d{2}-\d{2}T/.test(t)) { closeText(); i--; continue; }
      if (open.collecting) open.output += line + '\n';
    }
  }
  closeText();
  return out.map(({ collecting, ...c }) => c);
}

// Lệnh qua cổng duyệt (commands.json): có lệnh thật trên server, nơi chạy, ai duyệt và output.
function gateRows(dir) {
  let rows = [];
  try { rows = JSON.parse(fs.readFileSync(path.join(dir, 'commands.json'), 'utf8')); } catch {}
  return (Array.isArray(rows) ? rows : []).map((r) => ({
    id: r.id || '', kind: r.kind || '', command: String(r.command || ''), where: r.where || '',
    status: { done: r.exitCode ? 'error' : 'ok', failed: 'error', denied: 'denied', cancelled: 'skipped', pending: 'pending', running: 'running', approved: 'running' }[r.status] || (r.exitCode ? 'error' : 'ok'),
    exitCode: r.exitCode ?? null, output: clip([r.stdout, r.stderr].filter(Boolean).join('\n')), source: 'gate', at: r.createdAt || '',
    approval: r.auto ? 'auto' : r.decidedBy ? `${r.status === 'denied' ? 'denied' : 'approved'} by ${r.decidedBy}` : r.status === 'pending' ? 'waiting' : '',
    reason: r.reason || '', parts: Array.isArray(r.parts) ? r.parts : null,
    ...(r.kind === 'admin' ? { privilege: 'administrator', phase: r.phase || '', cwd: r.cwd || '' } : {}),
  })).filter((r) => r.command);
}

function readTail(file) {
  try {
    const size = fs.statSync(file).size, fd = fs.openSync(file, 'r');
    try { const len = Math.min(size, MAX_LOG), buf = Buffer.alloc(len); fs.readSync(fd, buf, 0, len, size - len); return buf.toString('utf8'); }
    finally { fs.closeSync(fd); }
  } catch { return ''; }
}

/** Lệnh đã chạy của một run (thư mục .ao/runs/<id>). */
export function runCommands(dir) {
  const gate = gateRows(dir);
  const norm = (s) => s.replace(/\s+/g, ' ').trim();
  // The agent runs its own local commands after the gate allows them, so their result is in the log; commands on
  // servers are run by the gate itself, so the gate row has the result. Merge each local gate row with its log entry
  // (approval + result in one item) and drop the ao-ssh/ao-scp wrapper calls whose real command the gate holds.
  // (The driver's "approval pending" note duplicates the gate's own row.)
  const parsed = parseCommands(readTail(path.join(dir, 'log.txt'))).filter((c) => !gate.length || !c.pendingEvent).map(({ pendingEvent, ...c }) => c);
  const local = gate.filter((g) => g.kind === 'local'), used = new Set();
  const merged = parsed.flatMap((c) => {
    const g = local.find((x) => !used.has(x) && norm(x.command) === norm(c.command));
    // A plain ao-ssh/ao-scp call has no local row of its own: the server row below holds its real command and result.
    // A local command that only wraps them (several ao-ssh joined with ';', a loop) does: keep it, with its result.
    if (!g) return gate.length && /^\s*ao-(ssh|scp|admin)\b/.test(c.command) ? [] : [c];
    used.add(g);
    return [{ ...c, id: g.id, where: g.where, at: g.at, approval: g.approval, reason: g.reason, parts: g.parts, status: ['pending', 'denied'].includes(g.status) ? g.status : c.status }];
  });
  // Local rows without a log entry yet: still waiting, just approved (about to run), or denied.
  const rest = gate.filter((g) => g.kind !== 'local' || !used.has(g)).map((g) => g.kind === 'local' && g.status === 'running' ? { ...g, status: 'running', output: '' } : g);
  return [...merged, ...rest];
}
