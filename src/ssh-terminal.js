import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fork, spawn as spawnProcess, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { prepare } from './vault.js';
import { sshArgs } from './ssh.js';
import { which } from './agents.js';
import { ROOT } from './setup.js';
import { workerEnvironment } from './runtime.js';
import { connectionResult } from './ssh-connect.js';
import { createCwdSetup } from './ssh-cwd.js';
import { POWERSHELL_UTF8 } from './windows-encoding.js';

const MAX_HISTORY = 512 * 1024;
const usesPowerShell = (shell) => shell.powershell || /(^|[\\/])(?:powershell|pwsh)(?:\.exe)?$/i.test(shell.file);
// Cursor positioning becomes a line break so ConPTY repaints still read as lines.
const plainText = (text) => String(text || '').replace(/\x1b\[\d*(?:;\d*)?[Hf]/g, '\n')
  .replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g, '').replace(/\r/g, '');
// Local shells report their folder after every prompt, so a split/duplicate pane can start in the same place:
// PowerShell and cmd send OSC 9;9 (the Windows Terminal convention), Git Bash and WSL bash send OSC 7.
// Only characters are produced here; nothing typed by the browser becomes part of these hooks.
const POWERSHELL_CWD_HOOK = "$global:__aoPrompt=$function:prompt; function global:prompt { $l=$executionContext.SessionState.Path.CurrentLocation; if ($l.Provider.Name -eq 'FileSystem') { [Console]::Write([string][char]27+']9;9;'+[char]34+$l.ProviderPath+[char]34+[char]27+[char]92) }; & $global:__aoPrompt }";
const BASH_CWD_HOOK = 'printf "\\033]7;file://%s%s\\007" "${HOSTNAME:-}" "$PWD"';
const LOCAL_CWD = /\x1b\](?:9;9;("?)([^\x07\x1b]*?)\1|7;(file:[^\x07\x1b]*))(?:\x07|\x1b\\)/g;
const isDirectory = (dir) => { try { return fs.statSync(dir).isDirectory(); } catch { return false; } };
// The last folder a local shell reported in this output: a Windows path, or a Linux path for WSL.
// Git Bash (MSYS) also has its own folders: /tmp is the Windows temp folder and / is the Git install folder.
export function localCwdFrom(text, { wsl = false, msys = null } = {}) {
  let dir = '';
  for (const m of String(text).matchAll(LOCAL_CWD)) {
    let d = m[2] ?? '';
    if (m[3]) { try { const u = new URL(m[3]); d = u.protocol === 'file:' ? decodeURIComponent(u.pathname) : ''; } catch { d = ''; } }
    if (!d || /[\0\r\n]/.test(d) || d.length > 2048) continue;
    if (!wsl) {
      // Git Bash: /c/Users/x → C:\Users\x; a file URL path: /C:/Users/x → C:\Users\x.
      const drive = /^\/([A-Za-z])(?::)?(\/.*)?$/.exec(d);
      if (drive) d = drive[1].toUpperCase() + ':' + (drive[2] || '/');
      else if (msys && d.startsWith('/')) d = /^\/tmp(?:\/|$)/.test(d) ? path.win32.join(msys.tmp, d.slice(4)) : path.win32.join(msys.root, d);
      d = d.replace(/\//g, '\\');
      if (!/^[A-Za-z]:\\/.test(d)) continue;
    } else if (!d.startsWith('/')) continue;
    dir = d;
  }
  return dir;
}
const shellQuote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;
const SECRET_PROMPT = /(?:'s password|\(\S+\) Password|(?:^|\n) *Password|Enter passphrase for key[^\n]*|Verification code|One-time password[^\n]*): */gi;

/**
 * Explains why an interactive ssh process ended, from the tail of its terminal output.
 * Only exit 255 (ssh's own failure code) is explained; other codes belong to the remote shell.
 */
export function explainSshExit({ exitCode, output = '', cancelled = false, authMode = 'auto' } = {}) {
  if (cancelled) return 'Login cancelled.';
  if (exitCode !== 255) return '';
  const text = plainText(output);
  let prompt = null;
  for (const m of text.matchAll(SECRET_PROMPT)) prompt = m;
  const after = prompt ? text.slice(prompt.index + prompt[0].length) : '';
  // A secret prompt followed shortly by a rejection or disconnect means the login itself failed.
  if (prompt && after.length < 800 && /Permission denied|Connection closed|Connection reset|Received disconnect|Disconnected from|Too many authentication failures|Authentication failed|Bad passphrase/i.test(after)) {
    if (/passphrase/i.test(prompt[0])) return 'Login failed: the key passphrase is wrong.';
    const hint = authMode === 'auto' && /Connection closed|Connection reset|Too many authentication failures|Received disconnect/i.test(after)
      ? ' If the password is right, the server may allow only a few attempts: open Edit and choose "SSH password" so keys are not tried first.' : '';
    return `Login failed: wrong password, or the server refused this user.${hint}`;
  }
  const recent = text.slice(-1500);
  const lostLine = /^.*(?:Connection to \S+ closed by remote host|client_loop: send disconnect|Broken pipe|Timeout, server \S+ not responding).*$/im.exec(recent)?.[0]?.trim();
  if (lostLine) {
    const why = /closed by remote host/i.test(lostLine)
      ? 'The server closed the connection (its idle timeout, TMOUT, a restart, or an administrator). The Orchestrator cannot keep the server from doing that.'
      : /not responding/i.test(lostLine)
        ? 'The server stopped answering for about 3 minutes: the network, VPN or server is down.'
        : 'The network between this computer and the server dropped (Wi-Fi, VPN, sleep, or a firewall closing the connection).';
    return `The connection to the server was lost. ${why} ssh said: "${lostLine.slice(0, 200)}". Press ↻ Reconnect: the agent conversation continues there.`;
  }
  const result = connectionResult({ code: exitCode, stderr: recent });
  if (result.status === 'host-key-unknown') return 'The host key was not confirmed. Reconnect and answer the fingerprint question in the terminal.';
  if (result.status === 'failed') return 'SSH could not connect (exit 255). Check the host, user and network.';
  return result.message;
}
const geometry = (value, fallback, min, max) => Number.isInteger(value) ? Math.max(min, Math.min(max, value)) : fallback;

export function spawnTerminal(config, onMessage, onExit) {
  const child = fork(path.join(ROOT, 'src', 'ssh-pty-worker.js'), [], {
    cwd: config.cwd, windowsHide: true, detached: process.platform !== 'win32',
    env: workerEnvironment(), stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: [],
  });
  child.on('message', onMessage);
  child.on('error', (error) => onMessage({ type: 'error', message: error.message }));
  child.once('exit', onExit);
  child.send({ type: 'start', ...config });
  let closing = false;
  return {
    send(message) { if (child.connected && !closing) child.send(message, () => {}); },
    close() {
      if (closing) return; closing = true;
      if (child.connected) child.send({ type: 'close' }, () => {});
      const timer = setTimeout(() => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        // Asynchronous so a stuck terminal never freezes the server while taskkill runs.
        if (process.platform === 'win32') spawnProcess('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
        else { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }
      }, 2000);
      timer.unref(); child.once('exit', () => clearTimeout(timer));
    },
  };
}

// The shell a pane falls back to when its SSH connection ends (like MobaXterm): from there the user can
// type `ssh …` to go elsewhere or work locally. AO_LOCAL_SHELL=off disables it; another value picks the shell.
export function defaultLocalShell(platform = process.platform, env = process.env) {
  const chosen = String(env.AO_LOCAL_SHELL || '').trim();
  if (/^(off|0|false|none)$/i.test(chosen)) return null;
  if (chosen) return { file: chosen, args: [] };
  if (platform === 'win32') return { file: which('pwsh') || which('powershell') || 'powershell.exe', args: ['-NoLogo'], powershell: true };
  return { file: env.SHELL || '/bin/bash', args: ['-l'] };
}

// Keep the editor discovery local to the terminal child; never change the machine's PATH.
export function localTerminalEnvironment(env = process.env, platform = process.platform) {
  let editor = which('vim');
  if (!editor && platform === 'win32') {
    const programs = env.ProgramFiles || 'C:\\Program Files';
    const candidates = [];
    try {
      for (const name of fs.readdirSync(path.join(programs, 'Vim')).sort().reverse()) candidates.push(path.join(programs, 'Vim', name, 'vim.exe'));
    } catch {}
    candidates.push(path.join(programs, 'Git', 'usr', 'bin', 'vim.exe'));
    editor = candidates.find((file) => fs.existsSync(file));
  }
  const childEnv = workerEnvironment({ TERM: 'xterm-256color', COLORTERM: 'truecolor' });
  if (editor) {
    const key = Object.keys(childEnv).find((k) => k.toLowerCase() === 'path') || 'PATH';
    childEnv[key] = `${path.dirname(editor)}${path.delimiter}${childEnv[key] || ''}`;
    childEnv.EDITOR = 'vim'; childEnv.VISUAL = 'vim';
  }
  return { env: childEnv, editor: editor ? 'vim' : null };
}

// Installed WSL distributions (wsl -l -q prints UTF-16). Docker's internal distros are not shells for people.
let wslCache = null;
function wslDistros(wsl) {
  if (wslCache && Date.now() - wslCache.at < 60_000) return wslCache.list;
  let list = [];
  try {
    const r = spawnSync(wsl, ['-l', '-q'], { windowsHide: true, timeout: 5000 });
    const text = r.stdout?.includes(0) ? r.stdout.toString('utf16le') : String(r.stdout || '');
    if (r.status === 0) list = text.split(/\r?\n/).map((l) => l.replace(/\0/g, '').trim()).filter((n) => n && /^[\w.-]{1,64}$/.test(n) && !/^docker-desktop/i.test(n));
  } catch {}
  wslCache = { at: Date.now(), list };
  return list;
}

// Shells a local pane can start, first one is the default. Only these fixed programs can be started:
// the browser picks an id, never a file, argument or environment. AO_LOCAL_SHELL=off disables them all.
export function localShells(platform = process.platform, env = process.env) {
  const chosen = String(env.AO_LOCAL_SHELL || '').trim();
  if (/^(off|0|false|none)$/i.test(chosen)) return [];
  const out = chosen ? [{ id: 'default', label: path.basename(chosen).replace(/\.exe$/i, ''), file: chosen, args: [] }] : [];
  if (platform === 'win32') {
    const ps = which('pwsh') || which('powershell');
    if (ps) out.push({ id: 'powershell', label: /pwsh/i.test(path.basename(ps)) ? 'PowerShell 7' : 'PowerShell', file: ps, args: ['-NoLogo'], windows: true });
    const wsl = which('wsl');
    if (wsl) for (const d of wslDistros(wsl)) out.push({ id: `wsl:${d}`, label: `${d} (WSL)`, file: wsl, args: ['-d', d], wsl: true });
    const bash = path.join(env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe');
    if (fs.existsSync(bash)) out.push({ id: 'gitbash', label: 'Git Bash', file: bash, args: ['--login', '-i'] });
    const cmd = env.ComSpec || which('cmd');
    if (cmd) out.push({ id: 'cmd', label: 'Command Prompt', file: cmd, args: [], windows: true });
  } else {
    const login = env.SHELL || '/bin/bash';
    for (const file of [login, '/bin/bash', '/bin/zsh']) {
      if (fs.existsSync(file) && !out.some((s) => s.file === file)) out.push({ id: path.basename(file), label: path.basename(file), file, args: ['-l'] });
    }
  }
  return out;
}

export function createSshTerminals({ cwd, baseUrl, spawn = spawnTerminal, maxSessions = 24, reconnectGraceMs = 10 * 60_000, localShell = defaultLocalShell, shells = null, onSessionEnd = () => {}, onSessionLost = () => {}, onSessionStart = () => {}, prepareLogin = prepare }) {
  // An injected fallback shell (tests, embedders) is also the only local shell offered.
  const listShells = shells || (localShell === defaultLocalShell ? () => localShells()
    : () => { const s = localShell(); return s ? [{ id: 'default', label: path.basename(s.file), ...s }] : []; });
  const sessions = new Map(); let closed = false, creating = 0;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024, perMessageDeflate: false });
  const summary = (s) => ({ id: s.id, target: s.target, title: s.title, status: s.status, phase: s.phase, startedAt: s.startedAt,
    endedAt: s.endedAt, exitCode: s.exitCode, cols: s.cols, rows: s.rows, needsHostVerification: s.needsHostVerification,
    ...(s.kind === 'local' ? { kind: 'local', cwd: s.cwd, shell: s.shell, shellId: s.shellId, editor: s.editor } : {}) });
  // Output of the current process goes to history and every attached socket. Events from a process that
  // has been replaced (ssh → local shell) are ignored by generation.
  function output(s, data) {
    data = s.cwdSetup?.filter(data) ?? data;
    if (!data) return;
    if (s.phase === 'ssh') {
      s.oscTail = ((s.oscTail || '') + data).slice(-16_384);
      for (const match of s.oscTail.matchAll(/\x1b\]7;(file:[^\x07\x1b]*)(?:\x07|\x1b\\)/g)) {
        try { const u = new URL(match[1]), dir = decodeURIComponent(u.pathname); if (u.protocol === 'file:' && dir.startsWith('/') && !/[\0\r\n]/.test(dir)) s.cwd = dir; } catch {}
      }
      const lastOsc = s.oscTail.lastIndexOf('\x1b]7;');
      s.oscTail = lastOsc >= 0 ? s.oscTail.slice(lastOsc) : '';
      if (s.startDir && s.cwd) {
        const dir = s.startDir; s.startDir = '';
        if (dir !== s.cwd) s.process?.send({ type: 'input', data: ` cd -- ${shellQuote(dir)}\r` });
      }
    } else if (s.kind === 'local') {
      s.oscTail = ((s.oscTail || '') + data).slice(-16_384);
      const dir = localCwdFrom(s.oscTail, { wsl: s.wsl, msys: s.msys });
      // The pane's status bar shows the same folder the server will use for a duplicate.
      if (dir && dir !== s.cwd) { s.cwd = dir; publish(s, { type: 'state', session: summary(s) }); }
      const lastOsc = Math.max(s.oscTail.lastIndexOf('\x1b]7;'), s.oscTail.lastIndexOf('\x1b]9;9;'));
      s.oscTail = lastOsc >= 0 ? s.oscTail.slice(lastOsc) : '';
    }
    s.tail = (s.tail + data).slice(-4096);
    // First connection to a host with a saved login: the user confirmed the host key ("yes"), so ssh saved it and
    // now asks for the password. Sign in again with the saved login instead of making the user type it.
    if (s.needsHostVerification && s.phase === 'ssh' && s.relogin && !s.reloginStarted) {
      const text = s.tail.replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\r/g, '');
      if (/Permanently added/i.test(text) && /(?:password|passphrase)[^\n]*:\s*$/i.test(text)) { s.reloginStarted = true; s.relogin().catch(() => {}); }
    }
    for (let i = 0; i < data.length;) {
      let end = Math.min(i + 16_384, data.length);
      const last = data.charCodeAt(end - 1);
      if (end < data.length && last >= 0xd800 && last <= 0xdbff) end--;
      const event = { type: 'data', seq: ++s.seq, data: data.slice(i, end) }; i = end;
      s.history.push(event); s.bytes += Buffer.byteLength(event.data);
      while (s.bytes > MAX_HISTORY && s.history.length) s.bytes -= Buffer.byteLength(s.history.shift().data);
      publish(s, event);
    }
  }
  function run(s, { file, args, env, dir }) {
    const gen = ++s.gen;
    s.process = spawn({ file, args, cwd: dir, env, cols: s.cols, rows: s.rows }, (message) => {
      if (gen !== s.gen) return;
      if (message.type === 'data' && typeof message.data === 'string') output(s, message.data);
      else if (message.type === 'ready' && s.status !== 'closed') { s.status = s.phase === 'local' ? 'local' : 'running'; publish(s, { type: 'state', session: summary(s) }); }
      else if (message.type === 'exit') finished(s, gen, message.exitCode);
      else if (message.type === 'error') { finished(s, gen, -1, `Terminal error: ${message.message}`); s.process?.close(); }
    }, (code) => finished(s, gen, code));
  }
  function finished(s, gen, exitCode, error) {
    if (gen !== s.gen || s.status === 'closed') return;
    const shell = s.phase === 'ssh' && !s.removing && !closed && s.localShell ? localShell() : null;
    if (!shell) return ended(s, exitCode, error);
    // SSH ended: say why, then continue in a local shell in the same pane.
    const why = explainSshExit({ exitCode, output: s.tail, cancelled: s.cancelled, authMode: s.authMode });
    s.cancelled = false; s.phase = 'local'; s.status = 'local'; s.sshExitCode = exitCode;
    s.cwdSetup?.cancel();
    onSessionLost(s.uid, s.id, { exitCode });
    const notice = `${error ? `\r\n\x1b[31m${error}\x1b[0m` : ''}${why ? `\r\n\x1b[1;31m${why}\x1b[0m` : ''}\r\n\x1b[90m[SSH session ended${exitCode != null ? ', exit ' + exitCode : ''}] Local shell on this computer: type \x1b[37mssh user@host\x1b[90m to connect, or \x1b[37mexit\x1b[90m to close.\x1b[0m\r\n`;
    // ConPTY clears the screen when PowerShell starts, so there PowerShell prints the notice itself
    // (passed in an environment variable that is removed right away); other shells get it up front.
    const powershell = usesPowerShell(shell);
    const env = workerEnvironment({ TERM: 'xterm-256color', COLORTERM: 'truecolor', ...(powershell ? { AO_NOTICE: notice } : {}) });
    const args = powershell ? [...shell.args, '-NoExit', '-Command', POWERSHELL_UTF8 + ' [Console]::Write($env:AO_NOTICE); Remove-Item Env:\\AO_NOTICE'] : shell.args;
    if (!powershell) output(s, notice);
    try { run(s, { file: shell.file, args, dir: os.homedir(), env }); }
    catch (e) { return ended(s, exitCode, `Local shell could not start: ${e.message}`); }
    publish(s, { type: 'state', session: summary(s) });
  }
  const get = (uid, id) => { const s = sessions.get(id); if (!s || s.uid !== uid) throw new Error('SSH session not found'); return s; };
  const send = (ws, value) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > 2 * 1024 * 1024) { ws.close(1013, 'Terminal output is moving too fast. Reconnect to resume.'); return; }
    ws.send(JSON.stringify(value));
  };
  const publish = (s, value) => { for (const ws of s.sockets) send(ws, value); };
  function ended(s, exitCode, error) {
    if (s.status === 'closed') return;
    s.status = 'closed'; s.exitCode = exitCode; s.endedAt = new Date().toISOString();
    s.cwdSetup?.cancel();
    onSessionEnd(s.uid, s.id);
    s.exitMessage = s.phase === 'local' ? '' : explainSshExit({ exitCode, output: s.tail, cancelled: s.cancelled, authMode: s.authMode });
    if (error) publish(s, { type: 'error', message: error });
    publish(s, { type: 'exit', exitCode, message: s.exitMessage });
  }
  // The cap is per user: every tab (SSH or local) is one process, and other people's tabs must not use up your slots.
  const liveCount = (uid) => [...sessions.values()].filter((s) => s.uid === uid && s.status !== 'closed').length;
  async function create(uid, input) {
    if (closed) throw new Error('SSH workspace is closed');
    if (liveCount(uid) + creating >= maxSessions) throw new Error(`At most ${maxSessions} terminal sessions can run at once for one user (tabs closed in the browser stay alive ${Math.round(reconnectGraceMs / 60_000)} min; close them with the x button to free a slot)`);
    creating++;
    try {
      const file = which('ssh'); if (!file) throw new Error('OpenSSH is not installed or ssh is missing from PATH');
      const prep = await prepareLogin(uid, input, baseUrl(), { interactive: true });
      if (closed) throw new Error('SSH workspace is closed');
      // Bound retained scrollback and metadata even when clients leave closed tabs behind.
      const retained = [...sessions.values()].filter((s) => s.status === 'closed');
      while (sessions.size >= 32 && retained.length) { const old = retained.shift(); remove(old.uid, old.id); }
      const s = { id: randomUUID(), uid, target: prep.target, title: String(input.label || `${prep.target.user ? prep.target.user + '@' : ''}${prep.target.name || prep.target.host}`).slice(0, 160),
        status: 'starting', startedAt: new Date().toISOString(), endedAt: null, exitCode: null,
        cols: geometry(input.cols, 100, 20, 400), rows: geometry(input.rows, 30, 5, 200),
        needsHostVerification: prep.needsHostVerification, sockets: new Set(), history: [], bytes: 0, seq: 0, detachedAt: Date.now(),
        tail: '', authMode: prep.authMode, cancelled: false, exitMessage: '', phase: 'ssh', gen: 0,
        localShell: input.localShell !== false };
      const from = typeof input.from === 'string' ? sessions.get(input.from) : null;
      const sameHost = !!from && from.uid === uid && from.kind !== 'local' && from.target?.host === s.target.host;
      if (sameHost && /^\/[^\0\r\n]{0,2047}$/.test(from.cwd || '')) s.startDir = from.cwd;
      sessions.set(s.id, s);
      if (sameHost) onSessionStart(uid, s.id, from.id);
      s.cwdSetup = createCwdSetup({ writeInput: (data) => { if (s.phase === 'ssh' && s.status !== 'closed') s.process?.send({ type: 'input', data }); }, emitOutput: (data) => output(s, data) });
      const launch = (p) => run(s, { file, args: sshArgs(p.target, p.keyFile, { authMode: p.authMode, hasPassword: p.hasPassword }), dir: cwd,
        env: workerEnvironment({ ...p.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' }) });
      // The saved password is used only once the host key is in known_hosts (askpass never confirms a key);
      // the replaced ssh stops, so its exit does not end the pane.
      s.relogin = async () => {
        const again = await prepareLogin(uid, input, baseUrl(), { interactive: true });
        if (again.needsHostVerification || s.status === 'closed' || s.phase !== 'ssh') return;
        s.needsHostVerification = false; s.authMode = again.authMode;
        output(s, '\r\n\x1b[90m[Host key saved. Signing in again with the saved login…]\x1b[0m\r\n');
        const old = s.process; launch(again); old?.close();
      };
      try { launch(prep); } catch (error) { sessions.delete(s.id); throw error; }
      return summary(s);
    } finally { creating--; }
  }
  function localInfo() {
    const list = listShells();
    return { cwd: path.resolve(cwd), shell: list[0] ? path.basename(list[0].file) : null, shells: list.map(({ id, label }) => ({ id, label })),
      editor: localTerminalEnvironment().editor };
  }
  function createLocal(uid, input = {}) {
    if (closed) throw new Error('Terminal workspace is closed');
    if (liveCount(uid) + creating >= maxSessions) throw new Error(`At most ${maxSessions} terminal sessions can run at once for one user (tabs closed in the browser stay alive ${Math.round(reconnectGraceMs / 60_000)} min; close them with the x button to free a slot)`);
    const list = listShells();
    if (!list.length) throw new Error('Local terminal is disabled by AO_LOCAL_SHELL');
    const shell = input.shell == null || input.shell === '' ? list[0] : list.find((x) => x.id === input.shell);
    if (!shell) throw new Error('That shell is not available on this computer');
    // Windows shells get the bundled Vim on their PATH; WSL and Git Bash bring their own tools.
    const { env, editor } = shell.wsl || shell.id === 'gitbash' ? { env: workerEnvironment({ TERM: 'xterm-256color', COLORTERM: 'truecolor', ...(shell.id === 'gitbash' ? { CHERE_INVOKING: '1' } : {}) }), editor: 'vim' } : localTerminalEnvironment();
    const retained = [...sessions.values()].filter((s) => s.status === 'closed');
    while (sessions.size >= 32 && retained.length) { const old = retained.shift(); remove(old.uid, old.id); }
    // Duplicate: start where the user's own source pane is now (its last reported folder), else in the project.
    const from = typeof input.from === 'string' ? sessions.get(input.from) : null;
    let dir = path.resolve(cwd), wslDir = '';
    if (from && from.uid === uid && from.kind === 'local' && from.cwd) {
      if (shell.wsl) { if (from.shellId === shell.id && /^\/[^\0\r\n]{0,2047}$/.test(from.cwd)) wslDir = from.cwd; else if (!from.wsl && isDirectory(from.cwd)) dir = from.cwd; }
      else if (!from.wsl && path.win32.isAbsolute(from.cwd) && isDirectory(from.cwd)) dir = from.cwd;
    }
    const s = { id: randomUUID(), uid, kind: 'local', title: shell.label || path.basename(shell.file), shell: path.basename(shell.file), shellId: shell.id,
      cwd: wslDir || dir, wsl: !!shell.wsl, msys: shell.id === 'gitbash' ? { root: path.dirname(path.dirname(shell.file)), tmp: env.TEMP || env.TMP || os.tmpdir() } : null, editor, phase: 'local', status: 'starting', gen: 0,
      startedAt: new Date().toISOString(), endedAt: null, exitCode: null,
      cols: geometry(input.cols, 100, 20, 400), rows: geometry(input.rows, 30, 5, 200),
      sockets: new Set(), history: [], bytes: 0, seq: 0, detachedAt: Date.now(), tail: '', exitMessage: '' };
    sessions.set(s.id, s);
    const args = usesPowerShell(shell) ? [...shell.args, '-NoExit', '-Command', POWERSHELL_UTF8 + ' ' + POWERSHELL_CWD_HOOK] : wslDir ? [...shell.args, '--cd', wslDir] : shell.args;
    const shellEnv = { ...env };
    if (/(^|[\\/])cmd(?:\.exe)?$/i.test(shell.file)) shellEnv.PROMPT = '$E]9;9;$P$E\\' + (env.PROMPT || '$P$G');
    else if (!usesPowerShell(shell)) {
      shellEnv.PROMPT_COMMAND = BASH_CWD_HOOK + (env.PROMPT_COMMAND ? '; ' + env.PROMPT_COMMAND : '');
      if (shell.wsl) shellEnv.WSLENV = [env.WSLENV, 'PROMPT_COMMAND/u'].filter(Boolean).join(':');
    }
    try { run(s, { file: shell.file, args, dir, env: shellEnv }); }
    catch (error) { sessions.delete(s.id); throw error; }
    return summary(s);
  }
  function attach(ws, s, since) {
    send(ws, { type: 'state', session: summary(s) });
    if (s.history[0]?.seq > since + 1) send(ws, { type: 'reset', message: 'Earlier output has left the memory buffer.' });
    for (const event of s.history) if (event.seq > since) send(ws, event);
    if (s.status === 'closed') send(ws, { type: 'exit', exitCode: s.exitCode, message: s.exitMessage });
    s.sockets.add(ws); s.detachedAt = null;
    ws.on('close', () => { s.sockets.delete(ws); if (!s.sockets.size) s.detachedAt = Date.now(); });
    ws.on('error', () => {});
    ws.on('message', (raw, binary) => {
      try {
        if (binary) return ws.close(1003, 'JSON messages only');
        const message = JSON.parse(raw.toString());
        if (s.status === 'closed') return;
        if (message.type === 'input' && typeof message.data === 'string' && Buffer.byteLength(message.data) <= 32 * 1024) {
          if (!s.cwdSetup?.queueInput(message.data)) s.process.send({ type: 'input', data: message.data });
        } else if (message.type === 'followCwd' && s.phase === 'ssh') s.cwdSetup.start();
        else if (message.type === 'resize' && Number.isInteger(message.cols) && Number.isInteger(message.rows)) {
          s.cols = geometry(message.cols, 100, 20, 400); s.rows = geometry(message.rows, 30, 5, 200);
          s.process.send({ type: 'resize', cols: s.cols, rows: s.rows });
        } else if (message.type === 'cancel') {
          if (s.phase !== 'ssh') return; // only an SSH login can be cancelled, never the local shell
          // Ctrl+C at an ssh login prompt: OpenSSH on Windows ignores it while reading a password,
          // so stop the process here and let the user start a fresh attempt.
          s.cancelled = true; s.process.close();
        } else ws.close(1008, 'Invalid terminal message');
      } catch { ws.close(1008, 'Invalid terminal message'); }
    });
  }
  function upgrade(req, socket, head, uid) {
    const host = req.headers.host || '';
    if (!/^(127\.0\.0\.1|localhost):\d+$/.test(host) || req.headers.origin !== `http://${host}`) { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
    const url = new URL(req.url, 'http://localhost');
    const match = /^\/api\/(ssh|terminal)\/sessions\/([a-f0-9-]{36})\/socket$/.exec(url.pathname);
    let s; try { s = match && get(uid, match[2]); } catch {}
    if (s && ((s.kind === 'local') !== (match[1] === 'terminal'))) s = null;
    if (!s) { socket.end('HTTP/1.1 404 Not Found\r\n\r\n'); return; }
    const since = Math.max(0, Number(url.searchParams.get('since')) || 0);
    wss.handleUpgrade(req, socket, head, (ws) => attach(ws, s, since));
  }
  function remove(uid, id) {
    const s = get(uid, id); s.removing = true; s.process?.close(); ended(s, null);
    for (const ws of s.sockets) ws.terminate();
    sessions.delete(id);
  }
  const timer = setInterval(() => {
    for (const s of sessions.values()) if (s.detachedAt && Date.now() - s.detachedAt > reconnectGraceMs) remove(s.uid, s.id);
  }, Math.min(30_000, reconnectGraceMs)); timer.unref();
  const getSsh = (uid, id) => { const s = get(uid, id); if (s.kind === 'local') throw new Error('SSH session not found'); return s; };
  return { create, createLocal, localInfo, upgrade,
    list(uid, kind = 'ssh') { return [...sessions.values()].filter((s) => s.uid === uid && (s.kind === 'local') === (kind === 'local')).map(summary); },
    // The machine a session points at; the per-session assistant may act only on this target.
    target(uid, id) { const s = getSsh(uid, id); return { target: { ...s.target }, title: s.title }; },
    agentTarget(uid, id) {
      const local = get(uid, id);
      if (local.kind === 'local') return { kind: 'local', title: local.title, phase: 'local', status: local.status, cwd: local.cwd, shell: local.shellId || '' };
      const s = getSsh(uid, id); return { target: { ...s.target }, title: s.title, phase: s.phase, status: s.status, cwd: s.cwd || '', password: s.transferPassword || '', sudoPassword: s.sudoPassword || '' }; },
    // A password typed for this session's file transfers/assistant: memory only, gone when the session is removed.
    setSecret(uid, id, password) { getSsh(uid, id).transferPassword = String(password || '').slice(0, 1024); },
    secret(uid, id) { return getSsh(uid, id).transferPassword || ''; },
    // A separate sudo password for the session agent's sudo mode: memory only, like the session password.
    setSudoSecret(uid, id, password) { getSsh(uid, id).sudoPassword = String(password || '').slice(0, 1024); },
    remove,
    close() { if (closed) return; closed = true; clearInterval(timer); for (const s of [...sessions.values()]) remove(s.uid, s.id); wss.close(); },
  };
}
