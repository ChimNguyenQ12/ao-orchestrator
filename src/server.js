// Web UI local: http://127.0.0.1:<port>. Chỉ nghe trên loopback.
import fs from 'node:fs';
import http from 'node:http';
import zlib from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { agentsWithStatus, agentStatus, getAgent, saveAgent, removeAgent, setPolicy, setModel, openTerminal, execCmd } from './agents.js';
import { readTeam, listTeams, teamConversation, teamArtifactsDir, askStep, readStepChats } from './team.js';
import { listRuns, readRun, readMeta, runsDir, migrateLocalRuns, adoptLegacyRuns } from './runner.js';
import { currentUser, setProfile } from './auth.js';
import { sessionInfo, clearFailure, refreshSession, autoTick, exportSession, importSession, pushSession, pullSession, renderMarkdown } from './session.js';
import { createSessionSync } from './session-sync.js';
import { unlock, lock, vaultState, savedHosts, saveHost, forgetHost, savedCredentials, saveCredential, deleteCredential, credentialUser, answerAskpass, localKeys, cleanTmp, hcConnect, hcDisconnect, migrateLocalToHc, savedSecrets, saveSecret, deleteSecret, answerSecret, setSecretBaseUrl } from './vault.js';
import { ACCESS, allRules, GROUPS, isEnforceable, BUILTIN_RULES } from './policy.js';
import { testModel, testModels, testResults, testJobs, probeClaudeLimit } from './models.js';
import { listWorkspaces, addLocal, addGit, pullWorkspace, setWorkspace, removeWorkspace, workspaceJobs } from './workspace.js';
import { listDir, saveAttachment, copyAttachment, findMedia } from './local-files.js';
import { runCommands } from './commands.js';
import { listSkills, getSkill } from './skills.js';
import { getConfig, setConfig, cleanRule } from './config.js';
import { runUsage, claudeLocalUsage, claudeLocalUsageFresh, claudeLimit, claudeModelCatalog, codexUsage, codexUsageFresh } from './info.js';
import { attachSavedHosts } from './ssh.js';
import { createSshHostStore, matchesRemovedSshHost, sshHostIdentity } from './ssh-hosts.js';
import { parseInventory, inventoryCsv } from './ssh-inventory-file.js';
import { createArtifacts } from './artifacts.js';
import { readChanges } from './changes.js';
import { readPreferences, savePreferences } from './preferences.js';
import { readFollowups } from './followups.js';
import { createCommandGate, readCommandHistory, commandRulesCatalog, classifyCommand, explainCommand } from './command-gate.js';
import { setCommandGate } from './runner.js';
import { ROOT, initProject } from './setup.js';
import { createGateway } from './gateway.js';
import { createTelegram } from './telegram.js';
import { testSshConnection, sshProcess } from './ssh-connect.js';
import { createSessionFiles, cleanHeaders } from './ssh-files.js';
import { createLocalFiles } from './local-session-files.js';
import { createSshTerminals } from './ssh-terminal.js';
import { agentModelChoices } from './agent-models.js';
import { readUiState, writeUiState, uiStateScript } from './ui-state.js';
import { withoutAttachments } from './attached.js';

const installs = {}; // agentId → { status: 'running'|'done'|'failed', log }

// The page polls state and the open task every few seconds: compress anything over a few KB (JSON shrinks ~5–10×).
const gzipOk = (res) => /\bgzip\b/.test(res.req?.headers['accept-encoding'] || '');
function send(res, code, headers, body) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  if (buf.length > 2048 && gzipOk(res)) {
    res.writeHead(code, { ...headers, 'content-encoding': 'gzip', vary: 'accept-encoding' });
    return res.end(zlib.gzipSync(buf, { level: 5 }));
  }
  res.writeHead(code, headers);
  res.end(buf);
}
function json(res, code, body) {
  send(res, code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, JSON.stringify(body));
}
// UI files: compressed once per change of the file on disk.
const staticCache = new Map(); // file → { mtimeMs, raw, gz }
function sendStatic(res, file, type, cache) {
  const mtimeMs = fs.statSync(file).mtimeMs;
  let c = staticCache.get(file);
  if (!c || c.mtimeMs !== mtimeMs) { const raw = fs.readFileSync(file); c = { mtimeMs, raw, gz: zlib.gzipSync(raw, { level: 9 }) }; staticCache.set(file, c); }
  const headers = { 'content-type': `${type}; charset=utf-8`, 'cache-control': cache };
  if (gzipOk(res)) { res.writeHead(200, { ...headers, 'content-encoding': 'gzip', vary: 'accept-encoding' }); return res.end(c.gz); }
  res.writeHead(200, headers); res.end(c.raw);
}
// The task list needs a team's summary only; its full record (contexts, inventory, events…) is served by teams/<id>.
function teamListItem(t) {
  const { context, historyContext, sshInventory, events, changes, ...rest } = t;
  return { ...rest, steps: (t.steps || []).map((s) => ({ id: s.id, title: s.title, status: s.status, runId: s.runId })) };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    let failed = false;
    req.on('data', (c) => {
      if (failed) return;
      data += c;
      if (data.length > 80_000_000) { failed = true; data = ''; reject(new Error('Request body is too large')); }
    });
    req.on('end', () => {
      if (failed) return;
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
  });
}

function runInstall(agent, cwd) {
  const job = (installs[agent.id] = { status: 'running', log: `$ ${agent.install}\n` });
  const child = spawn(agent.install, { shell: true, windowsHide: true });
  const add = (b) => (job.log = (job.log + b).slice(-6000));
  child.stdout.on('data', add);
  child.stderr.on('data', add);
  child.on('close', (code) => {
    job.status = code === 0 ? 'done' : 'failed';
    if (code === 0 && agent.id === 'claude') agentStatus(agent, { force: true }).then((status) =>
      claudeModelCatalog({ installed: status.installed, binaryPath: status.path, command: status.path ? `"${status.path}"` : 'claude', cwd, force: true })
    ).catch(() => {});
  });
  child.on('error', (e) => {
    add(e.message);
    job.status = 'failed';
  });
}


export function openUi(link) {
  const cmd = process.platform === 'win32' ? `start "" "${link}"` : process.platform === 'darwin' ? `open "${link}"` : `xdg-open "${link}"`;
  const browser = spawn(cmd, { shell: true, stdio: 'ignore', detached: true, windowsHide: true });
  browser.on('error', () => {});
  browser.unref();
}

export async function runningUiLink({ cwd, port, owner }) {
  if (owner?.host !== os.hostname() || !Number.isInteger(owner.pid) || owner.pid < 1) return '';
  const actualPort = owner.port ?? port;
  if (!Number.isInteger(actualPort) || actualPort < 1 || actualPort > 65535) return '';
  const link = `http://127.0.0.1:${actualPort}`;
  const read = async (route) => {
    const res = await fetch(`${link}/api/${route}`, { redirect: 'error', signal: AbortSignal.timeout(1500) });
    return res.ok ? res.json() : null;
  };
  try {
    const health = await read('health');
    if (health?.ok !== true) return '';
    // Older servers report their project path through the terminal endpoint.
    let project = health.cwd;
    if (health.pid === undefined && owner.port === undefined) project = (await read('terminal'))?.cwd;
    else if (health.pid !== owner.pid) return '';
    if (typeof project === 'string' && path.isAbsolute(project) && path.relative(fs.realpathSync(cwd), fs.realpathSync(project)) === '') return link;
  } catch {}
  return '';
}

export function startServer({ cwd, port, version, open, autoSession = true, terminalSpawn, sshDiscovery, sshFiles }) {
  const sshHosts = createSshHostStore({ discover: sshDiscovery });
  const artifacts = createArtifacts(cwd);
  const gateway = createGateway({ cwd, baseUrl: () => `http://127.0.0.1:${server.address()?.port || port}`, sshInventory: (uid) => sshHosts.load(uid).hosts,
    resolveSshSession: (uid, id) => terminals.agentTarget(uid, id) });
  const remoteSync = createSessionSync({ cwd });
  cleanTmp();
  // Approve system-changing commands: agents ask here, the gate runs approved SSH commands itself.
  const commandGate = createCommandGate({ baseUrl: () => server?.address() ? `http://127.0.0.1:${server.address().port}` : '' });
  setCommandGate(commandGate);
  setSecretBaseUrl(() => server?.address() ? `http://127.0.0.1:${server.address().port}` : '');
  let telegram;
  try { telegram = createTelegram({ gateway }); } catch (error) { gateway.close(); throw error; }
  const terminals = createSshTerminals({ cwd, baseUrl: () => `http://127.0.0.1:${server.address().port}`, spawn: terminalSpawn, onSessionEnd: (uid, id) => gateway.dropSessionAgent(uid, id),
    onSessionLost: (uid, id, info) => gateway.detachSessionAgent(uid, id, info), onSessionStart: (uid, id, from) => gateway.adoptSessionAgent(uid, from, id) });
  // Files of one live session's server: same target and login as the terminal (or the password typed for it).
  // A local pane browses this computer's disk with the user's own permissions.
  const localFiles = createLocalFiles();
  const sessionFiles = (uid, id) => {
    if (terminals.agentTarget(uid, id).kind === 'local') return localFiles;
    const { target } = terminals.target(uid, id);
    return createSessionFiles({ spawn: sshFiles ? (command) => sshFiles(target, command) : (command) => sshProcess(uid, target, command, `http://127.0.0.1:${server.address().port}`, { password: terminals.secret(uid, id) }) });
  };
  // Streams ssh stdout as a download only once data (or a clean exit) arrives, so ssh errors become JSON.
  function streamDownload(res, { child, name, type }) {
    let started = false, err = '';
    child.stderr.on('data', (b) => { err = (err + b).slice(-4000); });
    const start = () => {
      if (started) return; started = true;
      res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store', 'content-disposition': `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}` });
    };
    child.stdout.once('data', start);
    child.stdout.pipe(res, { end: false });
    child.on('close', (code) => {
      if (!started && code !== 0) return json(res, code === 255 ? 401 : 400, { error: /Permission denied|Authentication/i.test(err) ? 'Enter the password for this session to browse files.' : err.trim().split('\n').slice(-2).join(' ') || `ssh exit ${code}`, needsPassword: /Permission denied/i.test(err) });
      start(); res.end();
    });
    res.on('close', () => { if (child.exitCode === null) child.kill(); });
  }
  // Point an inventory host at a saved login (its user becomes the login's user), or with no
  // credentialId remove the host's saved login. Same rules as Save in the host dialog.
  async function assignLogin(uid, host, credentialId) {
    if (!vaultState(uid).unlocked) throw new Error('Unlock the vault (Credentials) to assign logins');
    if (!credentialId) { await forgetHost(uid, host); return; }
    const row = { ...host, user: await credentialUser(uid, credentialId) };
    sshHosts.upsert(uid, row);
    try { await saveHost(uid, { ...row, credentialId }, { previousId: sshHostIdentity(host) }); }
    catch (e) { sshHosts.upsert(uid, host); throw e; }
  }
  async function inventoryWithLogins(uid) {
    let saved = [];
    try { saved = (await savedHosts(uid)) || []; } catch {}
    return attachSavedHosts(sshHosts.load(uid).hosts, saved).filter((h) => h.id);
  }
  async function purgeRemovedSshCredentials(uid) {
    if (!vaultState(uid).unlocked) return;
    const inventory = sshHosts.load(uid), saved = (await savedHosts(uid)) || [], removed = [];
    for (const h of inventory.pendingRemoval) {
      const matches = saved.filter((s) => matchesRemovedSshHost(h, s, saved, inventory.hosts));
      for (const s of matches) await forgetHost(uid, { name: s.id.startsWith('alias:') ? s.id.slice(6) : '', host: s.host, user: s.user, port: s.port });
      removed.push(h);
    }
    if (removed.length) sshHosts.clearPending(uid, removed);
  }
  const assets = {
    '/assets/xterm.js': ['node_modules/@xterm/xterm/lib/xterm.js', 'text/javascript'],
    '/assets/xterm.css': ['node_modules/@xterm/xterm/css/xterm.css', 'text/css'],
    '/assets/fit.js': ['node_modules/@xterm/addon-fit/lib/addon-fit.js', 'text/javascript'],
    '/assets/ssh-workspace.js': ['ui/ssh-workspace.js', 'text/javascript'],
    '/assets/inventory.js': ['ui/inventory.js', 'text/javascript'],
    '/assets/artifacts.js': ['ui/artifacts.js', 'text/javascript'],
    '/assets/artifact-view.js': ['ui/artifact-view.js', 'text/javascript'],
    '/assets/artifact-float.js': ['ui/artifact-float.js', 'text/javascript'],
    '/assets/shortcuts.js': ['ui/shortcuts.js', 'text/javascript'],
    '/assets/shortcuts-settings.js': ['ui/shortcuts-settings.js', 'text/javascript'],
    '/assets/command-rules.js': ['ui/command-rules.js', 'text/javascript'],
    '/assets/terminal-colors.js': ['ui/terminal-colors.js', 'text/javascript'],
    '/assets/task-float.js': ['ui/task-float.js', 'text/javascript'],
    '/assets/ssh-workspace.css': ['ui/ssh-workspace.css', 'text/css'],
    '/assets/studio.css': ['ui/studio.css', 'text/css'],
    '/assets/studio.js': ['ui/studio.js', 'text/javascript'],
  };
  const server = http.createServer(async (req, res) => {
    try {
      // Chặn DNS-rebinding / CSRF: chỉ nhận Host loopback và Origin cùng nguồn.
      const host = (req.headers.host || '').replace(/:\d+$/, '');
      if (!['127.0.0.1', 'localhost'].includes(host)) return json(res, 403, { error: 'Invalid host' });
      if (req.method !== 'GET' && req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) {
        return json(res, 403, { error: 'Invalid origin' });
      }

      const url = new URL(req.url, 'http://x');
      const parts = url.pathname.split('/').filter(Boolean);
      const m = req.method;

      if (m === 'GET' && url.pathname === '/') return sendStatic(res, path.join(ROOT, 'ui', 'index.html'), 'text/html', 'no-store');
      if (m === 'GET' && url.pathname === '/assets/workspace.js') return sendStatic(res, path.join(ROOT, 'ui', 'workspace.js'), 'text/javascript', 'no-store');
      if (m === 'GET' && assets[url.pathname]) {
        const [file, type] = assets[url.pathname];
        return sendStatic(res, path.join(ROOT, file), type, 'no-cache');
      }
      if (parts[0] !== 'api') return json(res, 404, { error: 'Not found' });

      // ssh gọi helper askpass → helper hỏi về đây bằng token dùng một lần (không cần đăng nhập, chỉ cần token).
      if (m === 'GET' && parts[1] === 'ssh' && parts[2] === 'askpass') {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(answerAskpass(url.searchParams.get('token') || '', url.searchParams.get('prompt') || ''));
      }
      // ao-secret of a running task: per-run token only; the vault is checked on every call.
      if (m === 'GET' && parts[1] === 'secret' && !parts[2]) {
        try {
          const value = await answerSecret(url.searchParams.get('token') || '', url.searchParams.get('name') || '', url.searchParams.get('field') === 'user' ? 'user' : 'value');
          res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
          return res.end(value);
        } catch (e) {
          res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
          return res.end(e.message);
        }
      }
      // Agent-side gate shims authenticate with their per-run token only (like askpass); they can never approve.
      if (parts[1] === 'gate' && parts[2]) {
        try {
          if (m === 'POST' && parts[3] === 'request' && !parts[4]) return json(res, 200, commandGate.request(parts[2], await readBody(req)));
          if (m === 'GET' && parts[3] === 'wait' && parts[4] && !parts[5]) return json(res, 200, await commandGate.wait(parts[2], parts[4], Number(url.searchParams.get('ms')) || 25_000));
        } catch (e) { return json(res, e.status || 400, { error: e.message }); }
        return json(res, 404, { error: 'Not found' });
      }
      // Không có đăng nhập: hồ sơ cục bộ chỉ để đặt tên thư mục phiên.
      const user = currentUser();
      if (['runs', 'teams'].includes(parts[1]) && parts[2] && gateway.isDeleted(parts[1], parts[2])) return json(res, 404, { error: 'Task is in Deleted tasks. Restore it before continuing.' });
      // SSH tabs and layout of this computer (not of one browser): loaded before the page script, saved on change.
      if (m === 'GET' && parts[1] === 'ui-state.js' && !parts[2]) {
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(uiStateScript(user.id));
      }
      if (parts[1] === 'ui-state' && !parts[2]) {
        if (m === 'GET') return json(res, 200, readUiState(user.id));
        if (m === 'POST') return json(res, 200, { values: writeUiState(user.id, (await readBody(req)).values) });
      }
      // The user approves or denies a waiting command from the web UI.
      if (parts[1] === 'approvals') {
        if (m === 'GET' && !parts[2]) return json(res, 200, { pending: commandGate.pending() });
        // Approve all / Deny all: the client sends exactly the ids it is showing.
        if (m === 'POST' && ['approve-all', 'deny-all'].includes(parts[2]) && !parts[3]) return json(res, 200, commandGate.decideMany((await readBody(req)).ids, parts[2] === 'approve-all', user.name));
        if (m === 'POST' && parts[2] && ['approve', 'deny'].includes(parts[3]) && !parts[4]) return json(res, 200, commandGate.decide(parts[2], parts[3] === 'approve', user.name));
        return json(res, 404, { error: 'Not found' });
      }
      if (parts[1] === 'task-trash') {
        if (m === 'GET' && !parts[2]) return json(res, 200, { tasks: gateway.deletedTasks() });
        if (m === 'POST' && ['runs', 'teams'].includes(parts[2]) && parts[4] === 'restore' && !parts[5]) return json(res, 200, gateway.restoreTask(parts[2], parts[3]));
        return json(res, 404, { error: 'Not found' });
      }
      if (parts[1] === 'terminal') {
        if (m === 'GET' && !parts[2]) return json(res, 200, { ...terminals.localInfo(), sessions: terminals.list(user.id, 'local') });
        if (m === 'POST' && parts[2] === 'sessions' && !parts[3]) {
          const b = await readBody(req);
          return json(res, 200, terminals.createLocal(user.id, { cols: b.cols, rows: b.rows, shell: typeof b.shell === 'string' ? b.shell : '', from: typeof b.from === 'string' ? b.from : '' }));
        }
        if (m === 'DELETE' && parts[2] === 'sessions' && parts[3] && !parts[4]) {
          if (!terminals.list(user.id, 'local').some((s) => s.id === parts[3])) return json(res, 404, { error: 'Terminal session not found' });
          terminals.remove(user.id, parts[3]); return json(res, 200, { ok: true });
        }
        return json(res, 404, { error: 'Not found' });
      }
      if (parts[1] === 'ssh' && parts[2] === 'sessions') {
        if (m === 'GET' && !parts[3]) return json(res, 200, { sessions: terminals.list(user.id) });
        if (m === 'POST' && !parts[3]) return json(res, 200, await terminals.create(user.id, await readBody(req)));
        if (parts[3] && parts[4] === 'agent') {
          // Sudo password for this session's agent (sudo mode): kept in memory, never returned or logged.
          if (m === 'POST' && parts[5] === 'sudo-password' && !parts[6]) { terminals.setSudoSecret(user.id, parts[3], (await readBody(req)).password); return json(res, 200, gateway.sessionAgent(user.id, parts[3])); }
          if (m === 'GET' && !parts[5]) return json(res, 200, gateway.sessionAgent(user.id, parts[3]));
          if (m === 'POST' && !parts[5]) return json(res, 200, await gateway.sessionAgent(user.id, parts[3], 'ask', await readBody(req)));
          if (m === 'POST' && ['approve', 'stop'].includes(parts[5]) && !parts[6]) return json(res, 200, await gateway.sessionAgent(user.id, parts[3], parts[5], await readBody(req)));
          if (m === 'DELETE' && !parts[5]) return json(res, 200, gateway.sessionAgent(user.id, parts[3], 'reset'));
          return json(res, 404, { error: 'Not found' });
        }
        // Trợ lý của phiên: chỉ thao tác trên đúng máy của phiên này. Duyệt lệnh theo id mục chờ do server giữ.
        // Files panel (MobaXterm-style): browse, download, upload and push to HTTP over SSH, nothing installed remotely.
        if (parts[3] && parts[4] === 'files') {
          const files = sessionFiles(user.id, parts[3]);
          try {
            if (m === 'GET' && !parts[5]) return json(res, 200, await files.list(url.searchParams.get('path') || '~'));
            if (m === 'GET' && parts[5] === 'download') return streamDownload(res, await files.download(url.searchParams.get('path'), { folder: url.searchParams.get('folder') === '1' }));
            if (m === 'PUT' && parts[5] === 'upload') return json(res, 200, await files.upload(url.searchParams.get('dir'), url.searchParams.get('name'), req, { overwrite: url.searchParams.get('overwrite') === '1' }));
            if (m === 'POST' && parts[5] === 'push') { const b = await readBody(req); return json(res, 200, await files.push(b.path, { url: b.url, method: b.method, headers: cleanHeaders(b.headers) })); }
            if (m === 'POST' && parts[5] === 'login') {
              const b = await readBody(req);
              terminals.setSecret(user.id, parts[3], b.password);
              try { return json(res, 200, await files.list(b.path || '~')); } catch (e) { terminals.setSecret(user.id, parts[3], ''); throw e; }
            }
          } catch (e) {
            return json(res, e.exists ? 409 : e.needsPassword ? 401 : 400, { error: e.message, needsPassword: !!e.needsPassword, exists: !!e.exists });
          }
          return json(res, 404, { error: 'Not found' });
        }
        if (m === 'DELETE' && parts[3] && !parts[4]) { terminals.remove(user.id, parts[3]); return json(res, 200, { ok: true }); }
        return json(res, 404, { error: 'Not found' });
      }
      if (parts[1] === 'telegram') {
        if (m === 'GET' && !parts[2]) return json(res, 200, telegram.status());
        if (m === 'POST' && !parts[2]) return json(res, 200, await telegram.configure(await readBody(req)));
        if (m === 'POST' && parts[2] === 'discover') return json(res, 200, await telegram.discover((await readBody(req)).token));
        if (m === 'POST' && parts[2] === 'stop') return json(res, 200, await telegram.disconnect());
        if (m === 'POST' && parts[2] === 'start') return json(res, 200, await telegram.start());
        return json(res, 404, { error: 'Not found' });
      }
      if (m === 'GET' && parts[1] === 'health') return json(res, 200, { ok: true, pid: process.pid, cwd: gateway.cwd, telegram: telegram.status().running, recovery: gateway.recovery() });
      if (m === 'POST' && parts[1] === 'profile') return json(res, 200, { user: setProfile({ name: (await readBody(req)).name }) });

      if (m === 'GET' && parts[1] === 'state') {
        const force = url.searchParams.get('refresh') === '1';
        const agents = await agentsWithStatus({ force });
        const codexOk = agents.some((a) => a.id === 'codex' && a.status.installed && a.status.auth !== 'no');
        const claude = agents.find((a) => a.id === 'claude');
        const claudeCatalog = await claudeModelCatalog({ installed: !!claude?.status.installed, binaryPath: claude?.status.path, command: claude?.status.path ? `"${claude.status.path}"` : 'claude', cwd, force });
        // Bấm "Làm mới" thì chờ quét xong mới trả lời (quét log ~0,4s, hỏi Codex ~3s);
        // lần tải thường thì trả ngay số đang có và quét nền.
        adoptLegacyRuns(cwd);
        const runs = listRuns(cwd, 2000);
        const usage = {
          runs: runUsage(runs),
          native: {
            claude: force ? await claudeLocalUsageFresh() : claudeLocalUsage(),
            claudeLimit: claudeLimit(),
            claudeModels: claudeCatalog.models,
            claudeCatalog,
            codex: force ? await codexUsageFresh({ installed: codexOk }) : codexUsage({ installed: codexOk }),
          },
        };
        return json(res, 200, {
          cwd,
          version,
          gateway: { recovery: gateway.recovery(), telegram: { running: telegram.status().running, error: telegram.status().error } },
          user,
          agents,
          installs,
          usage,
          // Run thuộc một nhóm được xem bên trong nhóm đó, không lẫn vào danh sách chính.
          runs: gateway.visibleTasks('runs', runs.slice(0, 300)).filter((r) => !r.team && !r.sshSession && r.role !== 'scribe').slice(0, 100),
          teams: gateway.visibleTasks('teams', listTeams(cwd)).map(teamListItem),
          deletedTaskCount: gateway.deletedTasks().length,
          approvals: commandGate.pending(),
          workspaces: listWorkspaces(),
          workspaceJobs: workspaceJobs(),
          modelTests: testResults(),
          modelJobs: testJobs(),
          policyDefs: {
            access: ACCESS.map(({ id, label, desc }) => ({ id, label, desc })),
            groups: GROUPS,
            rules: allRules().map(({ id, label, desc, group, custom, bash, text }) => ({ id, label, desc, group: group || 'safe', custom: !!custom, hard: isEnforceable(id), bash: bash || [], text: custom ? text : '' })),
          },
          sessions: { shared: getConfig().sessionsDir, dir: runsDir(cwd) },
        });
      }
      if (m === 'GET' && parts[1] === 'export') {
        const md = url.searchParams.get('format') === 'md';
        const bundle = exportSession(cwd, { key: url.searchParams.has('task') ? url.searchParams.get('task') : undefined });
        const taskSuffix = bundle.scope ? '-' + bundle.scope.key.replace(':', '-') : '';
        res.writeHead(200, { 'content-type': `${md ? 'text/markdown' : 'application/json'}; charset=utf-8`, 'content-disposition': `attachment; filename="${md ? 'ao-session-report' : 'ao-session'}-${bundle.project}${taskSuffix}.${md ? 'md' : 'json'}"`, 'cache-control': 'no-store' });
        return res.end(md ? bundle.markdown : JSON.stringify(bundle));
      }
      if (m === 'POST' && parts[1] === 'import') return json(res, 200, importSession(cwd, await readBody(req)));
      // Optional file-store sync uses its own credential boundary; it does not
      // share the SSH Vault connection or expose credentials in session state.
      if (parts[1] === 'session' && parts[2] === 'remote') {
        if (m === 'GET' && !parts[3]) return json(res, 200, remoteSync.status());
        if (m === 'POST' && parts[3] === 'config' && !parts[4]) return json(res, 200, remoteSync.configure(await readBody(req)));
        if (m === 'POST' && parts[3] === 'sync' && !parts[4]) return json(res, 200, await remoteSync.sync());
        return json(res, 404, { error: 'Not found' });
      }
      // Bản ghi phiên do AI tổng hợp + đẩy/kéo qua git.
      if (parts[1] === 'session') {
        if (m === 'POST' && parts[2] === 'refresh') {
          const b = await readBody(req);
          refreshSession(cwd, { rebuild: !!b.rebuild, key: typeof b.key === 'string' && b.key ? b.key : undefined }).catch(() => {}); // chạy nền; lỗi nằm trong bản ghi của task
        } else if (m === 'POST' && parts[2] === 'config') {
          setConfig({ session: await readBody(req) });
          clearFailure(cwd);
        }
        else if (m === 'POST' && parts[2] === 'push') return json(res, 200, await pushSession(cwd));
        else if (m === 'POST' && parts[2] === 'pull') return json(res, 200, await pullSession(cwd));
        else if (m !== 'GET') return json(res, 404, { error: 'Not found' });
        return json(res, 200, { ...sessionInfo(cwd, { key: url.searchParams.get('key') || '' }), markdown: url.searchParams.get('md') === '1' ? renderMarkdown(cwd) : undefined });
      }
      // Skills đóng gói sẵn (./skills) và của riêng người dùng (~/.agent-orchestrator/skills).
      if (m === 'GET' && parts[1] === 'skills' && !parts[2]) return json(res, 200, { skills: listSkills().map(({ dir, ...s }) => ({ ...s, path: dir })) });
      if (m === 'GET' && parts[1] === 'skills' && parts[2] && !parts[3]) { const s = getSkill(parts[2]); return s ? json(res, 200, { ...s, path: s.dir, dir: undefined }) : json(res, 404, { error: 'Skill not found' }); }
      // Trình xem ảnh/video/âm thanh do agent tạo ra. Chỉ trang của chính app được dùng (trang web khác không nhúng được).
      if (m === 'GET' && parts[1] === 'media' && !parts[2]) {
        const site = req.headers['sec-fetch-site'];
        if (site && !['same-origin', 'none'].includes(site)) return json(res, 403, { error: 'Forbidden' });
        const runId = url.searchParams.get('run') || '';
        const meta = /^[A-Za-z0-9_-]+$/.test(runId) ? readMeta(cwd, runId) : null;
        const media = findMedia(url.searchParams.get('path') || '', [meta?.workdir, cwd]);
        const head = { 'content-type': media.type, 'accept-ranges': 'bytes', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox" };
        // Range requests let the browser seek in long videos without loading the whole file.
        const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
        if (range && media.size) {
          let start = range[1] ? +range[1] : Math.max(0, media.size - (+range[2] || 0)), end = range[1] && range[2] ? Math.min(+range[2], media.size - 1) : media.size - 1;
          if (start > end || start >= media.size) { res.writeHead(416, { 'content-range': `bytes */${media.size}` }); return res.end(); }
          res.writeHead(206, { ...head, 'content-range': `bytes ${start}-${end}/${media.size}`, 'content-length': end - start + 1 });
          return fs.createReadStream(media.file, { start, end }).pipe(res);
        }
        res.writeHead(200, { ...head, 'content-length': media.size });
        return fs.createReadStream(media.file).pipe(res);
      }
      // Artifacts tab: files tasks produced, in <project>/artifacts/<conversation>/.
      // Setup › Command rules: the read-only rules this repository enforces, and a live check of one command.
      if (parts[1] === 'command-rules') {
        if (m === 'GET' && !parts[2]) return json(res, 200, commandRulesCatalog());
        if (m === 'POST' && parts[2] === 'check' && !parts[3]) {
          const b = await readBody(req), command = String(b.command || '').slice(0, 20_000), shell = b.shell === 'powershell' ? 'powershell' : 'bash';
          const verdict = classifyCommand(command, { shell });
          return json(res, 200, { command, shell, ...verdict, parts: verdict.readOnly ? null : explainCommand(command, { shell }) });
        }
        return json(res, 404, { error: 'Not found' });
      }
      if (parts[1] === 'artifacts') {
        if (m === 'GET' && !parts[2]) {
          const data = artifacts.list();
          for (const f of data.folders) {
            const team = f.key ? readTeam(cwd, f.key) : null, run = f.key && !team ? readMeta(cwd, f.key) : null;
            Object.assign(f, team ? { task: 'team:' + team.id, title: team.title || team.goal || f.key, status: team.status }
              : run ? { task: run.id, title: withoutAttachments(run.conversationTitle || run.goal) || f.key, status: run.status } : { task: '', title: f.key || 'Other files', status: '' });
          }
          return json(res, 200, data);
        }
        if (m === 'GET' && (parts[2] === 'file' || parts[2] === 'folder') && !parts[3]) {
          const site = req.headers['sec-fetch-site'];
          if (site && !['same-origin', 'none'].includes(site)) return json(res, 403, { error: 'Forbidden' });
          const disposition = (name, kind) => `${kind}; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`;
          if (parts[2] === 'folder') return streamDownload(res, artifacts.folderArchive(url.searchParams.get('path') || ''));
          const f = artifacts.file(url.searchParams.get('path')), download = url.searchParams.get('download') === '1';
          // Previews run sandboxed (no scripts, no access to this app); PDFs need the browser's own viewer.
          const head = { 'content-type': download ? 'application/octet-stream' : f.type, 'accept-ranges': 'bytes', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
            'content-disposition': disposition(f.name, download ? 'attachment' : 'inline'), ...(f.type === 'application/pdf' && !download ? {} : { 'content-security-policy': "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox" }) };
          const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
          if (range && f.size && !download) {
            let start = range[1] ? +range[1] : Math.max(0, f.size - (+range[2] || 0)), end = range[1] && range[2] ? Math.min(+range[2], f.size - 1) : f.size - 1;
            if (start > end || start >= f.size) { res.writeHead(416, { 'content-range': `bytes */${f.size}` }); return res.end(); }
            res.writeHead(206, { ...head, 'content-range': `bytes ${start}-${end}/${f.size}`, 'content-length': end - start + 1 });
            return fs.createReadStream(f.full, { start, end }).pipe(res);
          }
          res.writeHead(200, { ...head, 'content-length': f.size });
          return fs.createReadStream(f.full).pipe(res);
        }
        if (m === 'POST' && parts[2] === 'delete' && !parts[3]) {
          const b = await readBody(req), paths = Array.isArray(b.paths) ? b.paths : [b.path];
          if (!paths.length || paths.length > 1000) throw new Error('Choose what to delete');
          return json(res, 200, { deleted: paths.map((p) => artifacts.remove(p)) });
        }
        if (m === 'POST' && parts[2] === 'open' && !parts[3]) {
          const b = await readBody(req);
          artifacts.open(b.path, { reveal: b.reveal === true });
          return json(res, 200, { ok: true });
        }
        return json(res, 404, { error: 'Not found' });
      }
      // Duyệt thư mục trên máy này (chọn thư mục tham khảo, đính kèm file) và lưu file đính kèm của khung chat.
      if (m === 'GET' && parts[1] === 'fs' && !parts[2]) return json(res, 200, listDir(url.searchParams.get('path') || '', { files: url.searchParams.get('files') === '1' }));
      if (m === 'POST' && parts[1] === 'attachments' && !parts[2]) {
        const b = await readBody(req);
        return json(res, 200, b.source ? copyAttachment(cwd, b.source) : saveAttachment(cwd, b));
      }
      // Thư mục tham khảo: mở từ máy, hoặc clone từ git.
      if (parts[1] === 'workspaces') {
        if (m === 'GET' && !parts[2]) return json(res, 200, { workspaces: listWorkspaces() });
        if (m === 'POST' && !parts[2]) {
          const b = await readBody(req);
          return json(res, 200, b.url ? { job: addGit(b) } : { workspace: addLocal(b) });
        }
        if (m === 'POST' && parts[3] === 'pull') return json(res, 200, await pullWorkspace(parts[2]));
        if (m === 'POST' && parts[2]) return json(res, 200, { workspace: setWorkspace(parts[2], await readBody(req)) });
        if (m === 'DELETE' && parts[2]) return json(res, 200, removeWorkspace(parts[2], { deleteFiles: url.searchParams.get('files') === '1' }));
      }
      // Quy tắc tự viết (dùng chung mọi dự án trên máy này).
      if (parts[1] === 'rules') {
        const rules = getConfig().rules || [];
        if (m === 'POST' && !parts[2]) {
          const r = cleanRule(await readBody(req), true);
          if (BUILTIN_RULES.some((b) => b.id === r.id)) throw new Error(`A built-in rule named "${r.id}" already exists. Choose a different name`);
          setConfig({ rules: [...rules.filter((x) => x.id !== r.id), r] });
          return json(res, 200, { rule: r });
        }
        if (m === 'DELETE' && parts[2]) {
          setConfig({ rules: rules.filter((x) => x.id !== parts[2]) });
          return json(res, 200, { ok: true });
        }
        if (m === 'GET') return json(res, 200, { rules });
      }
      if (m === 'POST' && parts[1] === 'config') {
        const b = await readBody(req);
        const cfg = setConfig({ sessionsDir: b.sessionsDir });
        return json(res, 200, { ...cfg, moved: cfg.sessionsDir ? migrateLocalRuns(cwd) : 0 });
      }
      if (m === 'POST' && parts[1] === 'vault' && parts[2] === 'unlock') {
        const { password, create } = await readBody(req);
        // Két chưa có thì đây là lúc đặt mật khẩu két (giao diện bắt gõ hai lần để tránh gõ nhầm);
        // két đã có thì việc giải mã được chính là phép kiểm tra.
        const vs = vaultState(user.id);
        if (String(password || '').length < 6) throw new Error('Vault password must contain at least 6 characters');
        if (!(vs.backend === 'hashicorp' ? vs.localExists : vs.exists) && !create) throw new Error('No local vault exists. Create a vault password first');
        unlock(user.id, password);
        return json(res, 200, vaultState(user.id));
      }
      if (m === 'POST' && parts[1] === 'vault' && parts[2] === 'lock') { lock(user.id); return json(res, 200, vaultState(user.id)); }
      // Nơi lưu bí mật SSH: kho cục bộ mã hoá hoặc HashiCorp Vault.
      if (parts[1] === 'secrets') {
        if (m === 'POST' && parts[2] === 'config') {
          setConfig({ vault: await readBody(req) });
          hcDisconnect(user.id); // đổi cấu hình thì phải kết nối lại
        } else if (m === 'POST' && parts[2] === 'connect') await hcConnect(user.id, await readBody(req));
        else if (m === 'POST' && parts[2] === 'disconnect') hcDisconnect(user.id);
        else if (m === 'POST' && parts[2] === 'migrate') return json(res, 200, { copied: await migrateLocalToHc(user.id) });
        else if (m !== 'GET') return json(res, 404, { error: 'Not found' });
        return json(res, 200, { config: getConfig().vault, state: vaultState(user.id), envToken: !!process.env.VAULT_TOKEN });
      }
      if (parts[1] === 'ssh' && parts[2] === 'hosts') {
        if (m === 'POST' && !parts[3]) return json(res, 200, { host: sshHosts.upsert(user.id, await readBody(req)) });
        if (m === 'POST' && parts[3] === 'order' && !parts[4]) return json(res, 200, { order: sshHosts.reorder(user.id, (await readBody(req)).ids) });
        // Bulk actions from the Inventory tab: { ids, action: 'group' | 'delete' | 'login', group, credentialId }.
        if (m === 'POST' && parts[3] === 'bulk' && !parts[4]) {
          const b = await readBody(req), ids = Array.isArray(b.ids) ? b.ids.filter((id) => typeof id === 'string').slice(0, 5000) : [];
          if (!ids.length) throw new Error('Select at least one host');
          if (b.action === 'group') return json(res, 200, { done: sshHosts.setGroupMany(user.id, ids, b.group), errors: [] });
          const errors = []; let done = 0;
          if (b.action === 'delete') {
            for (const id of ids) { try { sshHosts.remove(user.id, id); done++; } catch (e) { errors.push({ id, error: e.message }); } }
            await purgeRemovedSshCredentials(user.id).catch(() => {});
            return json(res, 200, { done, errors, pendingCredentialRemoval: sshHosts.load(user.id).pendingRemoval.length > 0 });
          }
          if (b.action === 'login') {
            if (!vaultState(user.id).unlocked) throw new Error('Unlock the vault (Credentials) to assign logins');
            const credentialId = typeof b.credentialId === 'string' ? b.credentialId : '';
            for (const id of ids) {
              const host = sshHosts.load(user.id).hosts.find((h) => h.id === id);
              if (!host) { errors.push({ id, error: 'SSH host not found' }); continue; }
              try { await assignLogin(user.id, host, credentialId); done++; } catch (e) { errors.push({ id, error: e.message }); }
            }
            return json(res, 200, { done, errors });
          }
          throw new Error('Unknown bulk action');
        }
        if (m === 'POST' && parts[3] && parts[4] === 'group' && !parts[5]) return json(res, 200, { host: sshHosts.setGroup(user.id, parts[3], (await readBody(req)).group) });
        if (m === 'DELETE' && parts[3]) {
          sshHosts.remove(user.id, parts[3]);
          await purgeRemovedSshCredentials(user.id).catch(() => {});
          return json(res, 200, { ok: true, pendingCredentialRemoval: sshHosts.load(user.id).pendingRemoval.length > 0 });
        }
        return json(res, 404, { error: 'Not found' });
      }
      // Host groups (PROD, PROD/WEB...): create, rename or move (with subgroups and hosts), delete (contents move up a level).
      if (m === 'POST' && parts[1] === 'ssh' && parts[2] === 'groups' && !parts[4]) {
        const body = await readBody(req);
        if (!parts[3]) return json(res, 200, { group: sshHosts.addGroup(user.id, body.group) });
        if (parts[3] === 'rename') return json(res, 200, { group: sshHosts.renameGroup(user.id, body.from, body.to) });
        if (parts[3] === 'delete') return json(res, 200, { group: sshHosts.deleteGroup(user.id, body.group) });
        return json(res, 404, { error: 'Not found' });
      }
      // Inventory file (CSV): export all or ?ids=a,b; import { text, update, apply } previews unless apply is true.
      if (m === 'GET' && parts[1] === 'ssh' && parts[2] === 'inventory' && parts[3] === 'export' && !parts[4]) {
        const ids = new Set((url.searchParams.get('ids') || '').split(',').filter(Boolean));
        const hosts = (await inventoryWithLogins(user.id)).filter((h) => !ids.size || ids.has(h.id));
        res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'cache-control': 'no-store', 'content-disposition': 'attachment; filename="ao-inventory.csv"' });
        return res.end('\uFEFF' + inventoryCsv(hosts)); // BOM: Excel opens UTF-8 (Vietnamese names) correctly
      }
      if (m === 'POST' && parts[1] === 'ssh' && parts[2] === 'inventory' && parts[3] === 'import' && !parts[4]) {
        const b = await readBody(req), parsed = parseInventory(b.text), apply = b.apply === true;
        const results = sshHosts.importRows(user.id, parsed.rows, { update: b.update !== false, dryRun: !apply });
        let creds = null;
        try { creds = await savedCredentials(user.id); } catch {}
        const rows = [];
        for (const r of results) {
          const src = parsed.rows.find((x) => x.line === r.line);
          const item = { line: r.line, action: r.action, error: r.error || '', name: src.name, address: `${src.user ? src.user + '@' : ''}${src.host || src.alias}${src.port ? ':' + src.port : ''}`,
            group: src.group ?? '', credential: src.credential, login: '', warning: '' };
          if (src.credential && ['add', 'update', 'same'].includes(r.action)) {
            const want = src.credential.toLowerCase(), c = creds?.find((x) => x.id === src.credential || x.label.toLowerCase() === want);
            if (!creds) item.warning = 'Vault locked: unlock Credentials to link this login';
            else if (!c) item.warning = `No saved login named "${src.credential}"`;
            else if (!apply) item.login = c.label;
            else {
              const host = sshHosts.load(user.id).hosts.find((h) => h.id === r.id);
              try { await assignLogin(user.id, host, c.id); item.login = c.label; } catch (e) { item.warning = e.message; }
            }
          }
          rows.push(item);
        }
        for (const e of parsed.errors) rows.push({ line: e.line, action: 'error', error: e.error, name: '', address: '', group: '', credential: '', login: '', warning: '' });
        rows.sort((a, b) => a.line - b.line);
        const summary = {}; for (const r of rows) summary[r.action] = (summary[r.action] || 0) + 1;
        return json(res, 200, { applied: apply, columns: parsed.columns, rows, summary, warnings: rows.filter((r) => r.warning).length });
      }
      if (m === 'GET' && parts[1] === 'ssh' && parts[2] === 'suggestions') return json(res, 200, sshHosts.suggestions(user.id));
      if (m === 'POST' && parts[1] === 'ssh' && parts[2] === 'import') return json(res, 200, { added: sshHosts.import(user.id, (await readBody(req)).hosts) });
      if (m === 'GET' && parts[1] === 'ssh' && !parts[2]) {
        let saved = [], credentials = [];
        let vaultError = '';
        try {
          saved = (await savedHosts(user.id)) || [];
          credentials = (await savedCredentials(user.id)) || [];
        } catch (e) {
          vaultError = e.message; // Vault không tới được thì vẫn hiện danh sách máy
        }
        let inventory = sshHosts.load(user.id, saved);
        if (vaultState(user.id).unlocked && inventory.pendingRemoval.length) {
          try { await purgeRemovedSshCredentials(user.id); saved = (await savedHosts(user.id)) || []; } catch (e) { vaultError = e.message; }
          inventory = sshHosts.load(user.id);
        }
        const attached = attachSavedHosts(inventory.hosts, saved.filter((s) => !inventory.pendingRemoval.some((h) => matchesRemovedSshHost(h, s, saved, inventory.hosts))));
        // A vault entry must never recreate a deleted inventory row.
        return json(res, 200, { hosts: attached.filter((h) => inventory.hosts.some((own) => own.id === h.id)), groups: inventory.groups || [],
          inventory: true, vault: { ...vaultState(user.id), error: vaultError }, keys: localKeys(), credentials });
      }
      if (m === 'POST' && parts[1] === 'ssh' && parts[2] === 'save') {
        const input = await readBody(req);
        await purgeRemovedSshCredentials(user.id);
        const previous = input.id ? sshHosts.load(user.id).hosts.find((h) => h.id === input.id) : null;
        if (input.id && !previous) throw new Error('SSH host not found');
        // A saved login decides the user. Validate the inventory row first so a duplicate
        // connection never overwrites another host's saved credentials.
        const row = { ...input, user: input.credentialId ? await credentialUser(user.id, input.credentialId) : input.user };
        sshHosts.upsert(user.id, row);
        try { await saveHost(user.id, row, { previousId: previous ? sshHostIdentity(previous) : '' }); }
        catch (e) { if (previous) sshHosts.upsert(user.id, previous); throw e; }
        return json(res, 200, { ok: true });
      }
      // Secrets for tasks: names and notes only; values are write-only from the UI.
      if (parts[1] === 'task-secrets') {
        if (m === 'GET' && !parts[2]) return json(res, 200, { secrets: (await savedSecrets(user.id)) || [], vault: vaultState(user.id) });
        if (m === 'POST' && !parts[2]) return json(res, 200, { secret: await saveSecret(user.id, await readBody(req)) });
        if (m === 'DELETE' && parts[2] && !parts[3]) { await deleteSecret(user.id, decodeURIComponent(parts[2])); return json(res, 200, { ok: true }); }
      }
      if (parts[1] === 'ssh' && parts[2] === 'credentials') {
        if (m === 'GET' && !parts[3]) return json(res, 200, { credentials: (await savedCredentials(user.id)) || [], vault: vaultState(user.id) });
        if (m === 'POST' && !parts[3]) return json(res, 200, { credential: await saveCredential(user.id, await readBody(req)) });
        if (m === 'DELETE' && parts[3]) return json(res, 200, { ok: true, detached: await deleteCredential(user.id, decodeURIComponent(parts[3])) });
        return json(res, 404, { error: 'Not found' });
      }
      if (m === 'POST' && parts[1] === 'ssh' && parts[2] === 'forget') {
        await forgetHost(user.id, await readBody(req));
        return json(res, 200, { ok: true });
      }
      if (m === 'POST' && parts[1] === 'ssh' && parts[2] === 'open') {
        const b = await readBody(req);
        return json(res, 200, { ok: true, session: await terminals.create(user.id, b) });
      }
      if (m === 'POST' && parts[1] === 'ssh' && parts[2] === 'test') return json(res, 200, await testSshConnection(user.id, await readBody(req), `http://127.0.0.1:${server.address().port}`));

      if (parts[1] === 'preferences') {
        if (m === 'GET') return json(res, 200, readPreferences(cwd));
        if (m === 'POST') return json(res, 200, savePreferences(cwd, await readBody(req)));
      }
      if (m === 'POST' && parts[1] === 'queue' && parts[3] === 'cancel') return json(res, 200, gateway.cancelQueued(parts[2]));
      if (['teams', 'runs'].includes(parts[1]) && parts[3] === 'settings') {
        if (m === 'GET' && !parts[4]) return json(res, 200, gateway.settings(parts[1], parts[2]));
        if (m === 'POST' && parts[4] === 'apply' && !parts[5]) return json(res, 200, await gateway.applySettings(parts[1], parts[2], await readBody(req), user.name));
        if (m === 'POST' && !parts[4]) return json(res, 200, await gateway.saveSettings(parts[1], parts[2], await readBody(req)));
      }
      if (m === 'POST' && ['teams', 'runs'].includes(parts[1]) && parts[3] === 'queue') {
        const kind = parts[1], target = kind === 'teams' ? readTeam(cwd, parts[2]) : readMeta(cwd, parts[2]);
        if (!target) throw new Error('Task not found');
        const b = await readBody(req);
        return json(res, 200, { queued: gateway.queue(kind, target.id, b.goal, user.name) });
      }
      if (m === 'GET' && ['teams', 'runs'].includes(parts[1]) && parts[3] === 'changes') {
        const isTeam = parts[1] === 'teams', target = isTeam ? readTeam(cwd, parts[2]) : readMeta(cwd, parts[2]);
        if (!target) throw new Error('Task not found');
        return json(res, 200, readChanges(isTeam ? teamArtifactsDir(cwd, target.id) : path.join(runsDir(cwd), target.id)));
      }
      // Lệnh đã chạy và kết quả: một run, hoặc từng bước của một nhóm (Lead lập kế hoạch → worker → tổng hợp).
      if (m === 'GET' && ['teams', 'runs'].includes(parts[1]) && parts[3] === 'commands' && !parts[4]) {
        const isTeam = parts[1] === 'teams', target = isTeam ? readTeam(cwd, parts[2]) : readMeta(cwd, parts[2]);
        if (!target) throw new Error('Task not found');
        const of = (runId) => runCommands(path.join(runsDir(cwd), runId));
        if (!isTeam) return json(res, 200, { groups: [{ runId: target.id, label: target.agentName, status: target.status, commands: of(target.id) }] });
        const groups = [[target.planRun, 'Lead · planning', target.lead?.agentName], ...(target.steps || []).map((s) => [s.runId, `${s.id} · ${s.title}`, target.workers?.[s.worker]?.agentName, s.hosts?.map((i) => target.hosts?.[i]?.label || target.hosts?.[i]?.name || target.hosts?.[i]?.host).filter(Boolean)]), [target.finalRun, 'Lead · synthesis', target.lead?.agentName]]
          .filter(([id]) => id).map(([runId, label, agentName, servers]) => ({ runId, label, agentName: agentName || '', servers: servers || [], status: readMeta(cwd, runId)?.status || '', commands: of(runId) }));
        return json(res, 200, { groups });
      }
      if (parts[1] === 'teams') {
        if (m === 'DELETE' && parts[2] && !parts[3]) return json(res, 200, gateway.deleteTask('teams', parts[2]));
        if (m === 'POST' && parts[3] === 'retry') {
          const b = await readBody(req);
          return json(res, 200, { id: await (b.turn === true ? gateway.retryTurn(parts[2], user.name) : gateway.retry(parts[2], b.stepId, user.name)) });
        }
        if (m === 'POST' && parts[3] === 'reply') {
          const b = await readBody(req);
          return json(res, 200, { id: await gateway.reply('teams', parts[2], b.goal, user.name) });
        }
        if (m === 'POST' && parts[3] === 'steps' && parts[4] && parts[5] === 'stop' && !parts[6]) {
          return json(res, 200, { ok: gateway.stopStep(parts[2], parts[4]) });
        }
        // Ask the worker of one step directly (read-only side chat; the Lead sees it).
        if (m === 'POST' && parts[3] === 'steps' && parts[4] && parts[5] === 'ask' && !parts[6]) {
          const b = await readBody(req);
          if (typeof b.question !== 'string' || !b.question.trim() || b.question.length > 20_000) throw new Error('Question must contain 1 to 20,000 characters');
          return json(res, 200, { id: await askStep(cwd, parts[2], parts[4], b.question, user.name, { act: b.act === true }) });
        }
        if (m === 'GET' && parts[3] === 'activity') {
          const t = readTeam(cwd, parts[2]);
          if (!t) return json(res, 404, { error: 'Team not found' });
          const runs = new Map([[t.planRun, 'Lead · planning'], ...t.steps.map(s => [s.runId, `${s.id} · ${s.title}`]), [t.finalRun, 'Lead · synthesis']].filter(([id]) => id));
          return json(res, 200, { events: (t.events || []).slice(-32), runs: [...runs].map(([id, label]) => {
            const r = readRun(cwd, id, { logTail: 96_000 });
            return r && { id, label, agent: r.meta.agentName, title: r.meta.goal, status: r.meta.status, activity: r.activity };
          }).filter(Boolean) });
        }
        if (m === 'POST' && !parts[2]) {
          const b = await readBody(req);
          return json(res, 200, { id: await gateway.start('teams', b, user.name) });
        }
        if (m === 'GET' && parts[2]) {
          const t = readTeam(cwd, parts[2]);
          if (!t) return json(res, 404, { error: 'Team not found' });
          // Every turn of this conversation (also the ones after the turn being viewed), oldest first,
          // so the UI can show each follow-up question and reopen how any earlier turn was handled.
          const conversation = teamConversation(cwd, t.id);
          const head = gateway.visibleTasks('teams', listTeams(cwd)).filter((x) => (x.thread || x.id) === (t.thread || t.id)).sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
          const turns = head && head.id !== t.id ? teamConversation(cwd, head.id) : conversation;
          const lineage = turns.find(x => x.id === t.id);
          // Completed worker answers are visible while the rest of the team is still running.
          // Keep them separate from the Lead's final answer and from persistent scheduling state.
          const stepResults = (t.steps || []).filter(s => s.runId && !['pending', 'running'].includes(s.status))
            .map(s => ({ stepId: s.id, runId: s.runId, output: readRun(cwd, s.runId, { logTail: 0 })?.output || '' }));
          return json(res, 200, { ...t, outOfDate: lineage?.outOfDate || false, outdatedSources: lineage?.outdatedSources || [], contextSources: lineage?.contextSources || [], conversation, stepResults, turns: turns.map(({ output, ...x }) => x), stepChats: readStepChats(cwd, t.id), followups: readFollowups(cwd).filter((x) => x.kind === 'teams' && x.thread === (t.thread || t.id)).slice(-10) });
        }
        if (m === 'POST' && parts[3] === 'recover') return json(res, 200, { id: gateway.recover(parts[2]) });
        if (m === 'POST' && parts[3] === 'cancel') return json(res, 200, { ok: gateway.cancel('teams', parts[2]) });
        if (m === 'POST' && parts[3] === 'pause' && !parts[4]) return json(res, 200, { ok: gateway.pause('teams', parts[2]) });
        if (m === 'POST' && parts[3] === 'resume' && !parts[4]) return json(res, 200, { id: await gateway.resume('teams', parts[2], user.name) });
        if (m === 'POST' && parts[3] === 'approve') {
          await gateway.approve('teams', parts[2]);
          return json(res, 200, { ok: true });
        }
      }
      if (parts[1] === 'runs') {
        if (m === 'DELETE' && parts[2] && !parts[3]) return json(res, 200, gateway.deleteTask('runs', parts[2]));
        if (m === 'GET' && parts[3] === 'log') {
          if (!readMeta(cwd, parts[2])) return json(res, 404, { error: 'Not found run' });
          const file = path.join(runsDir(cwd), parts[2], 'log.txt');
          if (!fs.existsSync(file)) return json(res, 404, { error: 'No log available' });
          res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'content-disposition': `attachment; filename="${parts[2]}.log"`, 'cache-control': 'no-store' });
          const stream = fs.createReadStream(file);
          stream.on('error', () => res.destroy());
          res.on('close', () => stream.destroy());
          return stream.pipe(res);
        }
        if (m === 'GET' && parts[3] === 'conversation') {
          const turns = [], seen = new Set();
          for (let id = parts[2]; id && !seen.has(id); ) {
            seen.add(id);
            const r = readRun(cwd, id, { logTail: 0 });
            if (!r) break;
            turns.unshift({ id, goal: r.meta.goal, question: r.meta.request?.goal || r.meta.goal, output: r.output, status: r.meta.status, startedAt: r.meta.startedAt, endedAt: r.meta.endedAt, resumeOf: r.meta.resumeOf || null });
            id = r.meta.continues;
          }
          // A resumed run continues the turn it resumed: one turn with the original question and the answers joined.
          const merged = [];
          for (const x of turns) {
            const prev = merged.at(-1);
            if (x.resumeOf && prev?.id === x.resumeOf) merged[merged.length - 1] = { ...x, goal: prev.goal, question: prev.question, startedAt: prev.startedAt, output: [prev.output, x.output].filter(Boolean).join('\n\n---\n*Resumed after a pause*\n\n') };
            else merged.push(x);
          }
          return json(res, 200, { turns: merged });
        }
        if (m === 'POST' && parts[3] === 'reply') {
          const b = await readBody(req);
          return json(res, 200, { id: await gateway.reply('runs', parts[2], b.goal, user.name) });
        }
        if (m === 'POST' && !parts[2]) {
          const b = await readBody(req);
          return json(res, 200, { id: await gateway.start('runs', b, `${user.name} (qua UI)`) });
        }
        if (m === 'GET' && parts[2]) {
          const run = readRun(cwd, parts[2]);
          return run ? json(res, 200, { ...run, commands: readCommandHistory(path.join(runsDir(cwd), parts[2])), followups: readFollowups(cwd).filter((x) => x.kind === 'runs' && x.thread === (run.meta.thread || run.meta.id)).slice(-10) }) : json(res, 404, { error: 'Not found run' });
        }
        if (m === 'POST' && parts[3] === 'cancel') return json(res, 200, { ok: gateway.cancel('runs', parts[2]) });
        if (m === 'POST' && parts[3] === 'pause' && !parts[4]) return json(res, 200, { ok: gateway.pause('runs', parts[2]) });
        if (m === 'POST' && parts[3] === 'resume' && !parts[4]) return json(res, 200, { id: await gateway.resume('runs', parts[2], user.name) });
        if (m === 'POST' && parts[3] === 'approve') {
          const meta = readRun(cwd, parts[2])?.meta;
          const agent = meta && getAgent(meta.agent);
          if (!agent) return json(res, 404, { error: 'Run or agent not found' });
          return json(res, 200, { id: await gateway.approve('runs', parts[2]) });
        }
      }

      if (parts[1] === 'agents') {
        if (m === 'POST' && !parts[2]) return json(res, 200, { agent: saveAgent(await readBody(req)) });
        const agent = parts[2] && getAgent(parts[2]);
        if (!agent) return json(res, 404, { error: 'Agent not found' });
        if (m === 'GET' && parts[3] === 'models' && !parts[4]) return json(res, 200, await agentModelChoices(agent, { cwd, refresh: url.searchParams.get('refresh') === '1' }));
        if (m === 'DELETE') {
          removeAgent(agent.id);
          return json(res, 200, { ok: true });
        }
        if (m === 'POST' && parts[3] === 'policy') return json(res, 200, { policy: setPolicy(agent.id, await readBody(req)) });
        if (m === 'POST' && parts[3] === 'models' && parts[4] === 'refresh' && agent.id === 'claude') {
          const status = await agentStatus(agent, { force: true });
          return json(res, 200, await claudeModelCatalog({ installed: status.installed, binaryPath: status.path, command: status.path ? `"${status.path}"` : 'claude', cwd, force: true }));
        }
        if (m === 'POST' && parts[3] === 'model') {
          const b = await readBody(req);
          // Thử một model, hoặc thử cả danh sách gợi ý (chạy nền).
          if (parts[4] === 'test') return json(res, 200, await testModel(agent.id, b.model));
          if (parts[4] === 'limit') return json(res, 200, { limit: await probeClaudeLimit() });
          if (parts[4] === 'test-all') return json(res, 200, testModels(agent.id, b.models || []));
          return json(res, 200, { model: setModel(agent.id, b.model) });
        }
        if (m === 'POST' && parts[3] === 'install') {
          if (!agent.install) return json(res, 400, { error: 'This agent has no installation command' });
          if (installs[agent.id]?.status !== 'running') runInstall(agent, cwd);
          return json(res, 200, { ok: true });
        }
        if (m === 'POST' && parts[3] === 'login') {
          if (!agent.login) return json(res, 400, { error: 'This agent has no sign-in command' });
          const ok = openTerminal(agent.login, cwd);
          return json(res, 200, { ok, command: agent.login, hint: agent.loginHint });
        }
      }

      if (m === 'POST' && parts[1] === 'init') return json(res, 200, initProject(cwd));
      json(res, 404, { error: 'Not found' });
    } catch (e) {
      json(res, e.code === 'AO_WORKSPACE_BUSY' ? 409 : 400, { error: e.message });
    }
  });

  // Keep idle connections open longer than clients do (fetch/undici and browsers reuse them for ~4-60 s).
  // Node's 5 s default could close a socket just as a client reused it, failing that request with
  // ECONNRESET. close() still drops idle connections at once.
  server.keepAliveTimeout = 65_000; server.headersTimeout = 66_000;
  server.gateway = gateway;
  server.remoteSync = remoteSync;
  server.telegram = telegram;
  server.terminals = terminals;
  const close = server.close.bind(server);
  server.close = (...args) => { remoteSync.close(); terminals.close(); return close(...args); };
  server.on('upgrade', (req, socket, head) => { try { terminals.upgrade(req, socket, head, currentUser().id); } catch { socket.destroy(); } });
  server.on('close', () => { remoteSync.close(); terminals.close(); telegram.stop().finally(() => gateway.close()); });

  let tries = 0;
  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE' && tries++ < 20) server.listen(++port, '127.0.0.1');
    else {
      console.error(e.message);
      process.exit(1);
    }
  });
  server.on('listening', () => {
    const { port: actualPort } = server.address();
    try { gateway.setUiPort(actualPort); } catch {}
    const link = `http://127.0.0.1:${actualPort}`;
    console.log(`Agent Orchestrator is running: ${link}\nProject: ${cwd}\n(Ctrl+C to stop)`);
    if (open) openUi(link);
  });
  server.listen(port, '127.0.0.1');
  // Tự cập nhật bản ghi phiên khi có việc mới xong (kể cả việc giao qua MCP/CLI trong lúc giao diện đang mở).
  if (autoSession) { const sessionTimer = setInterval(() => autoTick(cwd).catch(() => {}), 8000); sessionTimer.unref(); server.on('close', () => clearInterval(sessionTimer)); }
  return server;
}
