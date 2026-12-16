#!/usr/bin/env node
// Runs Codex for a task that approves system-changing commands. `codex exec` cannot ask anyone, so this
// drives `codex app-server` (the protocol IDE extensions use) and answers every approval request through
// the Orchestrator's command gate. If the protocol is not what we expect, it stops: it never falls back to
// running Codex without approvals.
//
//   node codex-driver.js --bin <codex> --outfile <file> --cwd <dir> [--model m] [--effort e]   (handoff on stdin)
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const GATE = process.env.AO_GATE_URL || '';
const FINAL = ['done', 'failed', 'denied', 'approved', 'cancelled'];
const event = (e) => process.stdout.write(JSON.stringify({ ...e, at: new Date().toISOString() }) + '\n'); // Codex-exec-style events
const note = (text) => process.stderr.write(`[Orchestrator] ${text}\n`);

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) if (argv[i]?.startsWith('--')) out[argv[i].slice(2)] = argv[i + 1] ?? '';
  return out;
}

// Codex wraps commands in a shell (`bash -lc '…'`, `powershell.exe -Command …`); judge the inner command.
// One shell word in POSIX quoting, as Codex writes it for every platform: 'single' parts, "double" parts with
// backslash escapes, and concatenations such as 'it'"'"'s' or 'it'\''s'. → { word, rest } or null if unterminated.
export function posixWord(s) {
  let word = '', i = 0;
  while (i < s.length && /\s/.test(s[i])) i++;
  for (; i < s.length && !/\s/.test(s[i]); i++) {
    const c = s[i];
    if (c === "'") { const j = s.indexOf("'", i + 1); if (j < 0) return null; word += s.slice(i + 1, j); i = j; }
    else if (c === '"') {
      let j = i + 1;
      for (; j < s.length && s[j] !== '"'; j++) {
        if (s[j] === '\\' && /["\\$`\n]/.test(s[j + 1] || '')) { word += s[++j]; continue; }
        word += s[j];
      }
      if (j >= s.length) return null;
      i = j;
    } else if (c === '\\' && i + 1 < s.length) word += s[++i];
    else word += c;
  }
  return { word, rest: s.slice(i).trim() };
}

export function unwrapCommand(raw) {
  const shellOf = (exe) => /(^|[\\/])(powershell|pwsh)(\.exe)?$/i.test(exe) ? 'powershell' : /(^|[\\/])(bash|sh|zsh|dash)(\.exe)?$/i.test(exe) ? 'bash' : '';
  // An argument vector needs no unquoting: the script is the element after -c / -Command.
  if (Array.isArray(raw)) {
    const shell = shellOf(String(raw[0] || '').replace(/^"|"$/g, ''));
    const at = raw.findIndex((a, i) => i > 0 && /^(-[a-z]*c[a-z]*|-Command|-c)$/i.test(String(a)));
    if (shell && at > 0 && at === raw.length - 2) return { command: String(raw[at + 1]), shell };
    raw = raw.join(' ');
  }
  let command = String(raw || '');
  const posix = /^\s*(?:"[^"]*[\\/])?(?:\S*[\\/])?(?:bash|sh|zsh|dash)(?:\.exe)?"?\s+(?:-[a-z]*c[a-z]*|-l\s+-c)\s+([\s\S]+)$/i.exec(command);
  const ps = /^\s*(?:"[^"]*[\\/])?(?:\S*[\\/])?(?:powershell|pwsh)(?:\.exe)?"?\s+(?:-\w+\s+)*?-(?:Command|c)\s+([\s\S]+)$/i.exec(command);
  const m = posix || ps;
  if (!m) return { command, shell: 'bash' };
  // The script is one quoted word; if it is not (unquoted words, or broken quoting), judge the text as given.
  const w = posixWord(m[1]);
  return { command: w && !w.rest ? w.word : m[1].trim(), shell: ps && !posix ? 'powershell' : 'bash' };
}

async function gate(urlPath, body) {
  const res = await fetch(GATE + urlPath, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Gate HTTP ${res.status}`);
  return data;
}
// → true when the command may run (read-only, or approved by the user).
async function allowed(command, shell) {
  let item = await gate('/request', { kind: 'local', shell, command });
  if (item.status === 'pending') { note(`Waiting for your approval in the Orchestrator to run on this computer: ${command}`); event({ type: 'approval.pending', command }); }
  while (!FINAL.includes(item.status)) item = await gate(`/wait/${item.id}?ms=25000`);
  return item.status === 'approved';
}

// Unknown names are ignored by Codex (with a warning), so older and newer versions both accept this list.
const DISABLED_FEATURES = ['apps', 'plugins', 'computer_use', 'browser_use', 'browser_use_external', 'in_app_browser', 'multi_agent', 'js_repl'];

// One short app-server session just to read which MCP servers this machine's Codex config defines.
function readMcpNames(bin, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(`${bin} app-server`, { shell: true, cwd, env: process.env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const stop = (fn) => { clearTimeout(timer); child.stdin.end(); child.kill(); fn(); };
    const timer = setTimeout(() => stop(() => reject(new Error('Codex app-server did not answer'))), 30_000);
    child.on('error', (e) => stop(() => reject(e)));
    child.on('close', (code) => stop(() => reject(new Error(`Codex app-server exited (${code})`))));
    child.stdin.on('error', () => {});
    createInterface({ input: child.stdout }).on('line', (line) => {
      let msg; try { msg = JSON.parse(line); } catch { return; }
      if (msg.id === 1) {
        if (msg.error) return stop(() => reject(new Error(msg.error.message)));
        child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
        child.stdin.write(JSON.stringify({ id: 2, method: 'config/read', params: {} }) + '\n');
      }
      if (msg.id === 2) {
        if (msg.error) return stop(() => reject(new Error(`config/read: ${msg.error.message}`)));
        const config = msg.result?.config || msg.result || {};
        stop(() => resolve(Object.keys(config.mcp_servers || {})));
      }
    });
    child.stdin.write(JSON.stringify({ id: 1, method: 'initialize', params: { clientInfo: { name: 'agent_orchestrator', title: 'Agent Orchestrator', version: '1' } } }) + '\n');
  });
}

export async function main(argv = process.argv.slice(2), input = process.stdin) {
  const args = parseArgs(argv);
  if (!GATE) throw new Error('No Orchestrator command gate: refusing to run Codex without command approvals.');
  let handoff = '';
  for await (const chunk of input) handoff += chunk;
  const root = path.resolve(args.cwd || process.cwd());
  const inside = (file) => { const r = path.relative(root, path.resolve(root, String(file))); return !!r && !r.startsWith('..') && !path.isAbsolute(r); };

  // MCP servers, plugins, apps and computer/browser use can act without a shell command, so nothing would ask
  // first: they are switched off for this run. Server names come from this machine's own Codex config.
  const mcpNames = await readMcpNames(args.bin || 'codex', root);
  const unsafe = mcpNames.find((n) => !/^[A-Za-z0-9_-]+$/.test(n));
  if (unsafe) throw new Error(`Codex MCP server "${unsafe}" cannot be switched off for this run (unusual name). Rename it in ~/.codex/config.toml, or untick "Approve system-changing commands".`);
  const off = [...DISABLED_FEATURES.map((f) => `features.${f}=false`), ...mcpNames.map((n) => `mcp_servers.${n}.enabled=false`)].map((x) => `-c ${x}`).join(' ');
  const child = spawn(`${args.bin || 'codex'} app-server ${off}`, { shell: true, cwd: root, env: process.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stderr.on('data', (b) => process.stderr.write(b));
  child.stdin.on('error', () => {});
  const exited = new Promise((resolve) => child.on('close', (code) => resolve(code)));
  child.on('error', (e) => note(`Could not start Codex app-server: ${e.message}`));

  let nextId = 1, lastMessage = '', tokens = 0, finishTurn;
  const pending = new Map(), changes = new Map();
  const turnDone = new Promise((resolve) => (finishTurn = resolve));
  const send = (msg) => child.stdin.write(JSON.stringify(msg) + '\n');
  const request = (method, params) => new Promise((resolve, reject) => { const id = nextId++; pending.set(id, { resolve, reject, method }); send({ id, method, params }); });

  async function answer(msg) {
    const p = msg.params || {};
    switch (msg.method) {
      case 'item/commandExecution/requestApproval': {
        if (p.kind === 'writeStdin') return { decision: 'decline' };
        const { command, shell } = unwrapCommand(p.command ?? '');
        if (!command.trim()) return { decision: 'decline' };
        return { decision: (await allowed(command, shell)) ? 'accept' : 'decline' };
      }
      case 'execCommandApproval': {
        const { command, shell } = unwrapCommand(p.command ?? '');
        return { decision: (await allowed(command, shell)) ? 'approved' : 'denied' };
      }
      case 'item/fileChange/requestApproval': {
        const paths = changes.get(p.itemId) || [];
        // Like Claude's acceptEdits: edits inside the task folder are fine; anything else is asked.
        if (paths.length && !p.grantRoot && paths.every(inside)) return { decision: 'accept' };
        return { decision: (await allowed(`apply file changes: ${paths.join(', ') || '(files not listed)'}${p.grantRoot ? ` (write access under ${p.grantRoot})` : ''}`, 'files')) ? 'accept' : 'decline' };
      }
      case 'applyPatchApproval': {
        const paths = Object.keys(p.fileChanges || {});
        if (paths.length && !p.grantRoot && paths.every(inside)) return { decision: 'approved' };
        return { decision: (await allowed(`apply file changes: ${paths.join(', ') || '(files not listed)'}`, 'files')) ? 'approved' : 'denied' };
      }
      case 'item/tool/requestUserInput':
        return { answers: {} }; // tasks run unattended: the handoff says to assume and continue
      default:
        // Extra permissions, MCP elicitations, auth refresh…: not granted from here.
        throw Object.assign(new Error(`${msg.method} is not available in Orchestrator tasks`), { code: -32601 });
    }
  }

  function notify(msg) {
    const p = msg.params || {};
    const item = p.item;
    if (msg.method === 'turn/plan/updated' && Array.isArray(p.plan)) event({ type: 'turn.plan.updated', plan: p.plan });
    if (msg.method === 'item/reasoning/summaryTextDelta' && typeof p.delta === 'string') {
      event({ type: 'reasoning.summary.delta', itemId: p.itemId, part: p.summaryIndex, delta: p.delta });
    }
    if (msg.method === 'item/started' && item?.type === 'commandExecution') event({ type: 'item.started', item: { id: item.id, type: 'command_execution', command: unwrapCommand(item.command).command } });
    if (msg.method === 'item/started' && item?.type === 'fileChange') changes.set(item.id, (item.changes || []).map((c) => c.path).filter(Boolean));
    if (msg.method === 'item/completed') {
      if (item?.type === 'agentMessage' && item.text) {
        lastMessage = item.text;
        event({ type: 'item.completed', item: { type: 'agent_message', text: item.text.slice(0, 4000) } });
      }
      if (item?.type === 'reasoning' && Array.isArray(item.summary)) {
        const text = item.summary.filter(part => typeof part === 'string').join('\n').trim().slice(0, 4000);
        if (text) event({ type: 'item.completed', item: { id: item.id, type: 'reasoning', text } });
      }
      // Output goes to the run log (secrets are scrubbed there) so the Commands view can show each result.
      if (item?.type === 'commandExecution') event({ type: 'item.completed', item: { id: item.id, type: 'command_execution', command: unwrapCommand(item.command).command, exit_code: item.exitCode ?? (item.status === 'completed' ? 0 : 1),
        ...(item.status === 'declined' ? { status: 'declined' } : {}), aggregated_output: String(item.aggregatedOutput ?? '').slice(-20_000) } });
      if (item?.type === 'fileChange') event({ type: 'item.completed', item: { type: 'file_change', changes: (item.changes || []).map((c) => ({ path: c.path })) } });
    }
    if (msg.method === 'thread/tokenUsage/updated') tokens = Number(p.tokenUsage?.total?.totalTokens ?? p.tokenUsage?.totalTokens ?? tokens) || tokens;
    if (msg.method === 'error' && p.error?.message) note(`Codex: ${p.error.message}`);
    if (msg.method === 'turn/completed') finishTurn(p.turn || {});
  }

  createInterface({ input: child.stdout }).on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.id !== undefined && !msg.method) {
      const waiter = pending.get(msg.id); pending.delete(msg.id);
      if (!waiter) return;
      if (msg.error) waiter.reject(new Error(`${waiter.method}: ${msg.error.message || JSON.stringify(msg.error)}`));
      else waiter.resolve(msg.result);
    } else if (msg.id !== undefined && msg.method) {
      answer(msg).then((result) => send({ id: msg.id, result }), (e) => send({ id: msg.id, error: { code: e.code || -32000, message: e.message } }));
    } else if (msg.method) notify(msg);
  });
  exited.then((code) => {
    for (const w of pending.values()) w.reject(new Error(`Codex app-server exited (${code})`));
    finishTurn({ status: 'failed', error: { message: `Codex app-server exited (${code})` } });
  });

  try {
    await request('initialize', { clientInfo: { name: 'agent_orchestrator', title: 'Agent Orchestrator', version: '1' } });
    send({ method: 'initialized' });
    // untrusted: Codex asks before anything outside its own known-safe read commands; the gate decides.
    const started = await request(args.resume ? 'thread/resume' : 'thread/start', { ...(args.resume ? { threadId: args.resume } : {}), cwd: root, model: args.model || null, approvalPolicy: 'untrusted', sandbox: 'danger-full-access' });
    const threadId = started?.thread?.id;
    if (!threadId || (started.approvalPolicy && started.approvalPolicy !== 'untrusted')) throw new Error('Codex did not accept the approval policy this task needs');
    event({ type: 'thread.started', thread_id: threadId });
    // Verify, do not assume: no MCP tool may remain that could act without asking.
    const servers = (await request('mcpServerStatus/list', {}))?.data || [];
    const live = servers.filter((s) => Object.keys(s.tools || {}).length);
    if (live.length) throw new Error(`MCP tools are still enabled (${live.map((s) => s.name).join(', ')})`);
    await request('turn/start', { threadId, input: [{ type: 'text', text: handoff, text_elements: [] }], effort: args.effort || null });
  } catch (e) {
    child.stdin.end(); child.kill();
    throw new Error(`This Codex version cannot run with per-command approval (${e.message}). Update Codex, or untick "Approve system-changing commands" for this task.`);
  }

  const turn = await turnDone;
  if (lastMessage && args.outfile) fs.writeFileSync(args.outfile, lastMessage);
  const failure = turn.status === 'completed' ? '' : turn.error?.message || `Codex turn ${turn.status || 'failed'}`;
  event(failure ? { type: 'turn.failed', error: { message: failure } } : { type: 'turn.completed' });
  if (tokens) process.stdout.write(`tokens used: ${tokens}\n`);
  // app-server exits when its stdin closes; kill it only if it lingers. The driver then exits on its own:
  // process.exit() while child pipes are closing can crash Node on Windows (0xC0000409).
  child.stdin.end();
  const killer = setTimeout(() => child.kill(), 3000);
  child.once('close', () => clearTimeout(killer));
  if (failure) { note(failure); return 1; }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => { process.exitCode = code; }, (e) => { note(e.message); process.exitCode = 3; });
}
