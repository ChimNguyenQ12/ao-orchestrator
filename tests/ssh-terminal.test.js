import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { test, after } from 'node:test';
import { WebSocket } from 'ws';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-terminal-'));
process.env.AO_HOME = path.join(temp, 'home'); process.env.AO_SESSIONS_DIR = '';
const { createSshTerminals, spawnTerminal, localCwdFrom, defaultLocalShell, localTerminalEnvironment } = await import('../src/ssh-terminal.js');
const { startServer } = await import('../src/server.js');
const { setConfig } = await import('../src/config.js');
setConfig({ session: { auto: false, inject: false } });
const host = { host: 'fixture.invalid', user: 'tester', port: '2222' };
async function until(fn, ms = 12_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return; await new Promise((r) => setTimeout(r, 25)); }
  throw new Error('Terminal fixture timed out');
}
function fakeProcesses() {
  const workers = [];
  return { workers, spawn(config, message, exit) {
    const worker = { config, message, exit, input: [], closed: false,
      send(value) { this.input.push(value); }, close() { this.closed = true; exit(0); } };
    workers.push(worker); queueMicrotask(() => message({ type: 'ready' })); return worker;
  } };
}
async function harness(options = {}) {
  const fake = fakeProcesses();
  const server = http.createServer();
  const service = createSshTerminals({ cwd: temp, baseUrl: () => `http://127.0.0.1:${server.address().port}`, spawn: fake.spawn, ...options });
  server.on('upgrade', (req, socket, head) => service.upgrade(req, socket, head, 'owner'));
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const sockets = [];
  async function connect(id, since = 0, kind = 'ssh') {
    const socket = new WebSocket(`${base.replace('http:', 'ws:')}/api/${kind}/sessions/${id}/socket?since=${since}`, { origin: base });
    const messages = []; socket.on('message', (raw) => messages.push(JSON.parse(raw))); sockets.push(socket);
    await once(socket, 'open'); await until(() => messages.some((m) => m.type === 'state'));
    return { socket, messages };
  }
  return { service, fake, base, connect, async close() { for (const ws of sockets) ws.terminate(); service.close(); await new Promise((resolve) => server.close(resolve)); } };
}
after(() => {
  assert.equal(path.dirname(path.resolve(temp)), path.resolve(os.tmpdir()));
  assert.ok(path.basename(temp).startsWith('ao-terminal-'));
  // Windows keeps a closed shell's working folder locked for a moment after the shell ends.
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
});

test('simultaneous SSH terminals isolate input, resize, replay and owner access', async () => {
  const h = await harness();
  try {
    const a = await h.service.create('owner', { ...host, cols: 110, rows: 35, command: 'UNTRUSTED', file: 'UNTRUSTED', env: { INJECTED: 'bad' } });
    const b = await h.service.create('owner', { ...host, user: 'second' });
    assert.equal(h.service.list('other').length, 0);
    assert.throws(() => h.service.remove('other', a.id), /not found/);
    assert.ok(h.fake.workers[0].config.file.toLowerCase().endsWith(process.platform === 'win32' ? 'ssh.exe' : 'ssh'));
    assert.ok(!h.fake.workers[0].config.args.includes('UNTRUSTED'));
    assert.equal(h.fake.workers[0].config.env.INJECTED, undefined);
    const ca = await h.connect(a.id), cb = await h.connect(b.id);
    h.fake.workers[0].message({ type: 'data', data: '\x1b[32mfirst λ\x1b[0m' });
    h.fake.workers[1].message({ type: 'data', data: 'second' });
    await until(() => ca.messages.some((m) => m.type === 'data') && cb.messages.some((m) => m.type === 'data'));
    assert.equal(ca.messages.find((m) => m.type === 'data').data, '\x1b[32mfirst λ\x1b[0m');
    assert.equal(cb.messages.find((m) => m.type === 'data').data, 'second');
    ca.socket.send(JSON.stringify({ type: 'input', data: 'echo paste\r' }));
    ca.socket.send(JSON.stringify({ type: 'resize', cols: 1000, rows: 1 }));
    await until(() => h.fake.workers[0].input.length === 2);
    assert.deepEqual(h.fake.workers[0].input, [{ type: 'input', data: 'echo paste\r' }, { type: 'resize', cols: 400, rows: 5 }]);
    assert.equal(h.fake.workers[1].input.length, 0);
    ca.socket.terminate();
    h.fake.workers[0].message({ type: 'data', data: 'while detached' });
    const resumed = await h.connect(a.id, 1);
    await until(() => resumed.messages.some((m) => m.type === 'data'));
    assert.deepEqual(resumed.messages.filter((m) => m.type === 'data').map((m) => m.data), ['while detached']);
    h.service.remove('owner', a.id);
    assert.equal(h.fake.workers[0].closed, true); assert.equal(h.fake.workers[1].closed, false);
  } finally { await h.close(); }
  assert.ok(h.fake.workers.every((w) => w.closed));
});

test('local terminals use only the server folder/shell, isolate SSH routes and retain interactive input on reconnect', async () => {
  const h = await harness({ localShell: () => ({ file: 'fixture-shell', args: ['--interactive'] }), maxSessions: 1 });
  try {
    const a = h.service.createLocal('owner', { cwd: 'UNTRUSTED', file: 'UNTRUSTED', command: 'UNTRUSTED', env: { INJECTED: 'bad' } });
    assert.equal(a.kind, 'local'); assert.equal(a.cwd, path.resolve(temp));
    assert.equal(h.fake.workers[0].config.file, 'fixture-shell');
    assert.deepEqual(h.fake.workers[0].config.args, ['--interactive']);
    assert.equal(h.fake.workers[0].config.env.INJECTED, undefined);
    assert.equal(h.service.list('owner').length, 0); assert.equal(h.service.list('other', 'local').length, 0);
    // The pane's agent may work on this computer, but SSH-only routes (target, file login secrets) stay closed.
    assert.equal(h.service.agentTarget('owner', a.id).kind, 'local');
    assert.throws(() => h.service.target('owner', a.id), /not found/);
    assert.throws(() => h.service.setSecret('owner', a.id, 'x'), /not found/);
    assert.throws(() => h.service.agentTarget('other', a.id), /not found/);
    assert.throws(() => h.service.createLocal('owner'), /At most 1/);
    await assert.rejects(h.service.create('owner', host), /At most 1/);
    const client = await h.connect(a.id, 0, 'terminal');
    client.socket.send(JSON.stringify({ type: 'input', data: 'vim\r\x1b:q!\r' }));
    client.socket.send(JSON.stringify({ type: 'resize', cols: 120, rows: 40 }));
    await until(() => h.fake.workers[0].input.length === 2);
    assert.equal(h.fake.workers[0].input[0].data, 'vim\r\x1b:q!\r');
    h.fake.workers[0].message({ type: 'data', data: '\x1b[2Jinteractive editor' });
    await until(() => client.messages.some((m) => m.type === 'data'));
    client.socket.terminate();
    const replay = await h.connect(a.id, 0, 'terminal');
    await until(() => replay.messages.some((m) => m.type === 'data'));
    assert.match(replay.messages.find((m) => m.type === 'data').data, /interactive editor/);
    const wrong = new WebSocket(`${h.base.replace('http:', 'ws:')}/api/ssh/sessions/${a.id}/socket`, { origin: h.base });
    wrong.on('error', () => {});
    const rejected = new Promise((resolve) => wrong.on('unexpected-response', (_r, res) => { resolve(res.statusCode); res.resume(); wrong.terminate(); }));
    assert.equal(await rejected, 404);
    h.fake.workers[0].message({ type: 'exit', exitCode: 0 });
    await until(() => replay.messages.some((m) => m.type === 'exit'));
    assert.equal(h.fake.workers.length, 1, 'a local shell must not start another shell after exit');
  } finally { await h.close(); }
});

test('local PowerShell terminals initialize UTF-8 and text reading defaults in their own process', async () => {
  const h = await harness({ localShell: () => ({ file: 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe', args: ['-NoLogo'] }) });
  try {
    h.service.createLocal('owner');
    const args = h.fake.workers[0].config.args;
    const script = args[args.indexOf('-Command') + 1];
    assert.match(script, /Console\]::OutputEncoding/);
    assert.match(script, /Get-Content:Encoding'\]='utf8'/);
    assert.ok(args.includes('-NoExit'));
    assert.doesNotMatch(script, /Set-ExecutionPolicy|\$PROFILE|chcp/);
  } finally { await h.close(); }
});

test('local shells report their folder: PowerShell/cmd with OSC 9;9, Git Bash and WSL with OSC 7', () => {
  const E = '\x1b';
  assert.equal(localCwdFrom(`${E}]9;9;"C:\\Users\\x y"${E}\\PS C:\\Users\\x y> `), 'C:\\Users\\x y');
  assert.equal(localCwdFrom(`${E}]9;9;D:\\work${E}\\D:\\work>`), 'D:\\work', 'cmd sends the folder without quotes');
  assert.equal(localCwdFrom(`${E}]7;file://pc/c/Users/dev\x07$ `), 'C:\\Users\\dev', 'Git Bash /c/... becomes a Windows path');
  assert.equal(localCwdFrom(`${E}]7;file://pc/home/me/a%20b\x07`, { wsl: true }), '/home/me/a b');
  assert.equal(localCwdFrom(`${E}]7;file://pc/usr/bin\x07`), '', 'without the Git Bash layout, a folder outside the drives is unknown');
  const msys = { root: 'C:\\Program Files\\Git', tmp: 'C:\\Users\\me\\AppData\\Local\\Temp' };
  assert.equal(localCwdFrom(`${E}]7;file://pc/tmp/a%20b\x07`, { msys }), 'C:\\Users\\me\\AppData\\Local\\Temp\\a b', 'Git Bash /tmp is the Windows temp folder');
  assert.equal(localCwdFrom(`${E}]7;file://pc/usr/bin\x07`, { msys }), 'C:\\Program Files\\Git\\usr\\bin');
  assert.equal(localCwdFrom(`${E}]9;9;"C:\\a"${E}\\ ... ${E}]9;9;"C:\\b"${E}\\`), 'C:\\b', 'the latest report wins');
});

test('split/duplicate starts in the source pane\'s current folder; only the owner\'s own pane counts', async () => {
  const h = await harness({ localShell: () => ({ file: 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe', args: ['-NoLogo'] }) });
  try {
    const sub = path.join(temp, 'deep folder'); fs.mkdirSync(sub, { recursive: true });
    const a = h.service.createLocal('owner');
    const hook = h.fake.workers[0].config.args.at(-1);
    assert.match(hook, /function global:prompt/, 'PowerShell reports its folder after each prompt');
    h.fake.workers[0].message({ type: 'data', data: `\x1b]9;9;"${sub}"\x1b\\PS ${sub}> ` });
    assert.equal(h.service.list('owner', 'local').find((s) => s.id === a.id).cwd, sub);
    h.service.createLocal('owner', { from: a.id });
    assert.equal(h.fake.workers[1].config.cwd, sub, 'the duplicate opens where the source pane is now');
    h.service.createLocal('intruder', { from: a.id });
    assert.equal(h.fake.workers[2].config.cwd, path.resolve(temp), 'another user cannot borrow a pane\'s folder');
    h.fake.workers[0].message({ type: 'data', data: `\x1b]9;9;"${path.join(temp, 'gone')}"\x1b\\` });
    h.service.createLocal('owner', { from: a.id });
    assert.equal(h.fake.workers[3].config.cwd, path.resolve(temp), 'a folder that no longer exists falls back to the project');
    // SSH: the new session goes to the source session's folder once its shell reports where it is.
    const first = await h.service.create('owner', host);
    const ssh1 = h.fake.workers.at(-1);
    ssh1.message({ type: 'data', data: '\x1b]7;file://srv/var/log/it\'s\x07' });
    await h.service.create('owner', { ...host, from: first.id });
    const ssh2 = h.fake.workers.at(-1);
    ssh2.message({ type: 'data', data: 'Welcome\r\n\x1b]7;file://srv/home/tester\x07$ ' });
    assert.deepEqual(ssh2.input.filter((x) => x.type === 'input').map((x) => x.data), [" cd -- '/var/log/it'\\''s'\r"]);
    ssh2.message({ type: 'data', data: '\x1b]7;file://srv/var/log/it%27s\x07$ ' });
    assert.equal(ssh2.input.filter((x) => x.type === 'input').length, 1, 'only once');
  } finally { await h.close(); }
});

test('local terminal HTTP API rejects foreign origins and ignores client shell configuration', async () => {
  if (!defaultLocalShell()) return;
  const fake = fakeProcesses();
  const server = startServer({ cwd: temp, port: 0, version: 'test', open: false, autoSession: false, terminalSpawn: fake.spawn });
  await once(server, 'listening'); const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const info = await (await fetch(`${base}/api/terminal`)).json();
    assert.equal(info.cwd, path.resolve(temp)); assert.deepEqual(info.sessions, []);
    const foreign = await fetch(`${base}/api/terminal/sessions`, { method: 'POST', headers: { origin: 'https://evil.invalid' }, body: '{}' });
    assert.equal(foreign.status, 403); assert.equal(fake.workers.length, 0);
    const response = await fetch(`${base}/api/terminal/sessions`, { method: 'POST', headers: { origin: base }, body: JSON.stringify({ cwd: 'UNTRUSTED', file: 'UNTRUSTED', args: ['UNTRUSTED'], cols: 90, rows: 25 }) });
    const a = await response.json(); assert.equal(response.status, 200, JSON.stringify(a));
    assert.equal(fake.workers[0].config.cwd, temp); assert.notEqual(fake.workers[0].config.file, 'UNTRUSTED');
    assert.equal((await (await fetch(`${base}/api/ssh/sessions`)).json()).sessions.length, 0);
    assert.equal((await fetch(`${base}/api/terminal/sessions/${a.id}`, { method: 'DELETE', headers: { origin: base } })).status, 200);
    assert.equal(fake.workers[0].closed, true);
    // A shell is picked by id from the server's own list; an unknown id starts nothing.
    assert.ok(info.shells.length >= 1 && info.shells.every((s) => s.id && s.label && !('file' in s)));
    const unknown = await fetch(`${base}/api/terminal/sessions`, { method: 'POST', headers: { origin: base }, body: JSON.stringify({ shell: 'C:/Windows/evil.exe' }) });
    assert.equal(unknown.status, 400); assert.equal(fake.workers.length, 1);
    // Local panes live in the shared terminal workspace; the old standalone terminal page is gone.
    for (const asset of ['ssh-workspace.js', 'ssh-workspace.css', 'studio.js', 'studio.css']) assert.equal((await fetch(`${base}/assets/${asset}`)).status, 200);
    for (const asset of ['local-terminal.js', 'local-terminal.css']) assert.equal((await fetch(`${base}/assets/${asset}`)).status, 404);
  } finally { await new Promise((resolve) => server.close(resolve)); }
});

test('installed Vim edits a file inside a native local PTY', { skip: !localTerminalEnvironment().editor || !defaultLocalShell(), timeout: 60_000 }, async () => {
  const file = path.join(temp, 'vim-proof.txt');
  let output = '', ended = false;
  const shell = defaultLocalShell(), local = localTerminalEnvironment();
  const worker = spawnTerminal({ file: shell.file, args: shell.args, cwd: temp, env: local.env, cols: 100, rows: 30 }, (m) => { if (m.type === 'data') output += m.data; if (m.type === 'error') output += m.message; }, () => { ended = true; });
  try {
    await until(() => /PS .*?>|[$#] /.test(output));
    worker.send({ type: 'input', data: 'vim -u NONE -i NONE -n vim-proof.txt\r' });
    try { await until(() => /\[New/.test(output)); }
    catch (e) { throw new Error(`${e.message}: ${output.slice(-1500)}`); }
    worker.send({ type: 'input', data: 'iAO Vim interactive proof' });
    await until(() => output.includes('AO Vim interactive proof'));
    worker.send({ type: 'input', data: '\x1b' });
    await new Promise((r) => setTimeout(r, 120));
    worker.send({ type: 'input', data: ':wq\r' });
    try { await until(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes('AO Vim interactive proof')); }
    catch (e) { throw new Error(`${e.message}: ${output.slice(-2500)}`); }
    // The saved file is the proof. Closing the terminal (instead of typing `exit` into a shell
    // that may still be busy when the whole suite runs in parallel) keeps the test stable.
  } finally { worker.close(); await until(() => ended, 25_000); }
});

test('SSH sockets reject foreign origins, unknown sessions, binary and invalid input', async () => {
  const h = await harness();
  try {
    const a = await h.service.create('owner', host);
    for (const [id, origin, expected] of [[a.id, 'https://evil.invalid', 403], ['00000000-0000-0000-0000-000000000000', h.base, 404], [a.id, undefined, 403]]) {
      const ws = new WebSocket(`${h.base.replace('http:', 'ws:')}/api/ssh/sessions/${id}/socket`, { origin });
      const status = await new Promise((resolve, reject) => { ws.on('unexpected-response', (_req, res) => { resolve(res.statusCode); res.resume(); ws.terminate(); }); ws.on('error', () => {}); ws.on('open', () => reject(new Error('Unexpected connection'))); });
      assert.equal(status, expected);
    }
    const binary = await h.connect(a.id); binary.socket.send(Buffer.from('input'));
    assert.equal((await once(binary.socket, 'close'))[0], 1003);
    const bad = await h.connect(a.id); bad.socket.send(JSON.stringify({ type: 'execute', command: 'arbitrary' }));
    assert.equal((await once(bad.socket, 'close'))[0], 1008);
    assert.equal(h.fake.workers[0].input.length, 0);
  } finally { await h.close(); }
});

test('cwd setup is hidden from live output and replay, and typing waits for its completion', async () => {
  const h = await harness();
  try {
    const a = await h.service.create('owner', host), client = await h.connect(a.id);
    client.socket.send(JSON.stringify({ type: 'followCwd', data: 'UNTRUSTED SHELL CODE' }));
    await until(() => h.fake.workers[0].input.some((x) => x.type === 'input'));
    const command = h.fake.workers[0].input.find((x) => x.type === 'input').data;
    assert.match(command, /__ao_cwd/); assert.doesNotMatch(command, /UNTRUSTED/);
    const marker = /ao-cwd-([a-f0-9]{24})/.exec(command)[1];
    client.socket.send(JSON.stringify({ type: 'input', data: 'pwd\r' }));
    h.fake.workers[0].message({ type: 'data', data: command.slice(0, 100) });
    h.fake.workers[0].message({ type: 'data', data: command.slice(100) + '\r\n\x1b]7;file://fixture/home/ops\x1b\\\x1b]777;ao-cwd-' + marker.slice(0, 12) });
    assert.equal(h.fake.workers[0].input.length, 1);
    h.fake.workers[0].message({ type: 'data', data: marker.slice(12) + '\x07\r\n[ops@fixture ~] # ' });
    await until(() => h.fake.workers[0].input.some((x) => x.data === 'pwd\r'));
    await until(() => client.messages.some((m) => m.type === 'data'));
    const shown = client.messages.filter((m) => m.type === 'data').map((m) => m.data).join('');
    assert.doesNotMatch(shown, /__ao_cwd|PROMPT_COMMAND|ao-cwd-/); assert.match(shown, /file:\/\/fixture\/home\/ops/);
    assert.equal(h.service.agentTarget('owner', a.id).cwd, '/home/ops');
    const replay = await h.connect(a.id);
    assert.doesNotMatch(replay.messages.filter((m) => m.type === 'data').map((m) => m.data).join(''), /__ao_cwd|PROMPT_COMMAND/);
  } finally { await h.close(); }
});

test('session limits, bounded history and detached timeout release SSH processes', async () => {
  const h = await harness({ maxSessions: 1, reconnectGraceMs: 250 });
  try {
    const a = await h.service.create('owner', host);
    await assert.rejects(h.service.create('owner', host), /At most 1/);
    h.fake.workers[0].message({ type: 'data', data: 'x'.repeat(1024 * 1024) });
    const client = await h.connect(a.id, 1);
    await until(() => client.messages.some((m) => m.type === 'data'));
    assert.ok(client.messages.some((m) => m.type === 'reset'));
    assert.ok(client.messages.filter((m) => m.type === 'data').reduce((n, m) => n + Buffer.byteLength(m.data), 0) <= 512 * 1024);
    client.socket.terminate();
    await until(() => h.service.list('owner').length === 0);
    assert.equal(h.fake.workers[0].closed, true);
  } finally { await h.close(); }
});

test('HTTP Connect returns an embedded SSH session and server shutdown closes live sockets', async () => {
  const cwd = path.join(temp, 'project'); fs.mkdirSync(cwd);
  const fake = fakeProcesses();
  const server = startServer({ cwd, port: 0, version: 'test', open: false, autoSession: false, terminalSpawn: fake.spawn });
  await once(server, 'listening'); const base = `http://127.0.0.1:${server.address().port}`;
  let ws;
  try {
    for (const asset of ['xterm.js', 'xterm.css', 'fit.js', 'ssh-workspace.js', 'ssh-workspace.css']) assert.equal((await fetch(`${base}/assets/${asset}`)).status, 200);
    const response = await fetch(`${base}/api/ssh/open`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(host) });
    const data = await response.json(); assert.equal(response.status, 200, JSON.stringify(data));
    assert.ok(data.session.id); assert.equal(data.command, undefined);
    const listed = await (await fetch(`${base}/api/ssh/sessions`)).json(); assert.equal(listed.sessions.length, 1);
    ws = new WebSocket(`${base.replace('http:', 'ws:')}/api/ssh/sessions/${data.session.id}/socket`, { origin: base });
    await once(ws, 'open');
    const closed = once(ws, 'close'); await new Promise((resolve) => server.close(resolve)); await closed;
    assert.equal(fake.workers[0].closed, true);
  } finally { ws?.terminate(); if (server.listening) await new Promise((resolve) => server.close(resolve)); }
});

test('native PTY provides TTY input, ANSI output, resize and process cleanup without real SSH accounts', { timeout: 20_000 }, async () => {
  const fixture = path.join(temp, 'pty-fixture.cjs');
  fs.writeFileSync(fixture, `process.stdin.setRawMode(true); process.stdin.resume(); process.stdout.write('\\x1b[32mPTY_READY:'+process.stdin.isTTY+'\\x1b[0m\\r\\n'); process.stdin.on('data',d=>{ process.stdout.write('ECHO:'+d+':SIZE:'+process.stdout.columns+'x'+process.stdout.rows+'\\r\\n'); if(d.toString().includes('exit'))process.exit(0); });`);
  let text = '', pid, ended = false;
  const worker = spawnTerminal({ file: process.execPath, args: [fixture], cwd: temp, env: { ...process.env }, cols: 80, rows: 24 }, (m) => {
    if (m.type === 'data') text += m.data; if ((m.type === 'ready' || m.type === 'pid') && m.pid > 0) pid = m.pid;
    if (m.type === 'error') text += m.message;
  }, () => { ended = true; });
  try {
    await until(() => text.includes('PTY_READY:true'));
    assert.match(text, /\x1b\[/);
    worker.send({ type: 'resize', cols: 120, rows: 32 });
    await new Promise((resolve) => setTimeout(resolve, 150));
    worker.send({ type: 'input', data: 'paste-marker' });
    await until(() => text.includes('ECHO:paste-marker:SIZE:120x32'));
    worker.send({ type: 'input', data: 'exit' }); await until(() => ended);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  } finally { worker.close(); }
});

test('a failed or cancelled SSH login ends with a plain explanation instead of a bare exit code', async () => {
  const { explainSshExit } = await import('../src/ssh-terminal.js');
  const prompt = "deploy@192.0.2.10's password: \r\n";
  assert.match(explainSshExit({ exitCode: 255, output: prompt + 'Connection closed by 192.0.2.10 port 22\r\n' }), /wrong password.*SSH password/);
  assert.match(explainSshExit({ exitCode: 255, output: prompt + 'Permission denied, please try again.\r\n' + prompt + 'Permission denied (publickey,password).\r\n', authMode: 'password' }), /^Login failed: wrong password, or the server refused this user\.$/);
  assert.match(explainSshExit({ exitCode: 255, output: "Enter passphrase for key 'C:/k': \r\nBad passphrase\r\nConnection closed" }), /passphrase is wrong/);
  assert.match(explainSshExit({ exitCode: 255, output: 'ssh: connect to host x port 22: Connection refused\r\n' }), /Could not connect/);
  assert.match(explainSshExit({ exitCode: 255, output: '\x1b[32mlong session\x1b[0m\r\nConnection to x closed by remote host.\r\n' }), /lost/);
  // Who ended it: the server itself, or the network; ssh's own line is quoted.
  assert.match(explainSshExit({ exitCode: 255, output: 'Connection to x closed by remote host.\r\n' }), /server closed the connection.*cannot keep.*ssh said: "Connection to x closed by remote host/);
  assert.match(explainSshExit({ exitCode: 255, output: 'client_loop: send disconnect: Connection reset\r\n' }), /network .* dropped.*client_loop: send disconnect: Connection reset.*Reconnect/);
  assert.match(explainSshExit({ exitCode: 255, output: 'Timeout, server x not responding.\r\n' }), /stopped answering/);
  const { sshArgs } = await import('../src/ssh.js');
  const args = sshArgs({ host: 'h', user: 'u' }).join(' ');
  assert.match(args, /ServerAliveInterval=30/); assert.match(args, /ServerAliveCountMax=6/);
  assert.equal(explainSshExit({ exitCode: 0, output: prompt + 'Connection closed' }), '');
  assert.equal(explainSshExit({ exitCode: 1, output: 'exit 1' }), '');
  assert.equal(explainSshExit({ exitCode: 1, cancelled: true }), 'Login cancelled.');

  const h = await harness({ localShell: () => null });
  try {
    const a = await h.service.create('owner', host);
    const client = await h.connect(a.id);
    h.fake.workers[0].message({ type: 'data', data: prompt });
    await until(() => client.messages.some((m) => m.type === 'data'));
    client.socket.send(JSON.stringify({ type: 'cancel' }));
    await until(() => client.messages.some((m) => m.type === 'exit'));
    assert.equal(h.fake.workers[0].closed, true);
    assert.equal(client.messages.find((m) => m.type === 'exit').message, 'Login cancelled.');
    const late = await h.connect(a.id);
    await until(() => late.messages.some((m) => m.type === 'exit'));
    assert.equal(late.messages.find((m) => m.type === 'exit').message, 'Login cancelled.');

    const b = await h.service.create('owner', host);
    const second = await h.connect(b.id);
    h.fake.workers[1].message({ type: 'data', data: prompt });
    h.fake.workers[1].message({ type: 'data', data: 'Connection closed by 192.0.2.10 port 22\r\n' });
    h.fake.workers[1].message({ type: 'exit', exitCode: 255 });
    await until(() => second.messages.some((m) => m.type === 'exit'));
    assert.match(second.messages.find((m) => m.type === 'exit').message, /wrong password/);
  } finally { await h.close(); }
});

test('when SSH ends the pane continues in a local shell; exiting that shell ends the session', async () => {
  const h = await harness({ localShell: () => ({ file: 'local-shell', args: ['-l'] }) });
  try {
    const a = await h.service.create('owner', host);
    const client = await h.connect(a.id);
    h.fake.workers[0].message({ type: 'data', data: "tester@fixture.invalid's password: \r\n" });
    h.fake.workers[0].message({ type: 'data', data: 'Connection closed by fixture.invalid port 2222\r\n' });
    h.fake.workers[0].message({ type: 'exit', exitCode: 255 });
    h.fake.workers[0].exit(255); // the same ssh process also reports its exit; it must not end the new shell
    await until(() => client.messages.some((m) => m.type === 'state' && m.session.phase === 'local'));
    assert.equal(h.fake.workers.length, 2);
    assert.equal(h.fake.workers[1].config.file, 'local-shell'); assert.equal(h.fake.workers[1].config.cwd, os.homedir());
    const shown = client.messages.filter((m) => m.type === 'data').map((m) => m.data).join('');
    assert.match(shown, /wrong password/); assert.match(shown, /Local shell on this computer/);
    assert.ok(!client.messages.some((m) => m.type === 'exit'));
    assert.equal(h.service.list('owner')[0].status, 'local');

    client.socket.send(JSON.stringify({ type: 'input', data: 'ssh other\r' }));
    client.socket.send(JSON.stringify({ type: 'cancel' }));
    await until(() => h.fake.workers[1].input.some((x) => x.type === 'input' && x.data === 'ssh other\r'));
    assert.equal(h.fake.workers[1].closed, false, 'cancel never kills the local shell');

    h.fake.workers[1].message({ type: 'exit', exitCode: 0 });
    await until(() => client.messages.some((m) => m.type === 'exit'));
    assert.equal(h.fake.workers.length, 2, 'the local shell is not replaced again');
    assert.equal(client.messages.find((m) => m.type === 'exit').message, '');

    const b = await h.service.create('owner', host);
    h.service.remove('owner', b.id);
    assert.equal(h.fake.workers.length, 3, 'closing a pane never starts a local shell');
  } finally { await h.close(); }
});

test('first connection: after the user accepts the host key, the saved login signs in without asking for the password', async () => {
  // A fake vault: the host is unknown on the first prepare, known once ssh saved its key.
  let known = false, prepares = 0;
  const prepareLogin = async (uid, input) => {
    prepares++;
    const target = { name: '', host: input.host, user: input.user, port: input.port };
    return known ? { target, keyFile: '', authMode: 'password', hasPassword: true, saved: true, env: { SSH_ASKPASS: 'askpass-helper', SSH_ASKPASS_REQUIRE: 'force', AO_ASKPASS_URL: 'http://fixture/askpass' } }
      : { target, keyFile: '', authMode: 'password', hasPassword: true, saved: true, needsHostVerification: true, env: { SSH_ASKPASS_REQUIRE: 'never' } };
  };
  const h = await harness({ prepareLogin, localShell: () => null });
  try {
    const s = await h.service.create('owner', host);
    const first = h.fake.workers[0];
    assert.equal(first.config.env.SSH_ASKPASS_REQUIRE, 'never', 'the first ssh leaves the host key question to the user');
    // A password prompt alone (no host key accepted) never triggers a new sign-in.
    first.message({ type: 'data', data: "tester@fixture.invalid's password: " });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(h.fake.workers.length, 1);
    // The user typed "yes": ssh saves the key, then asks for the password.
    known = true;
    first.message({ type: 'data', data: "\r\nWarning: Permanently added '[fixture.invalid]:2222' (ED25519) to the list of known hosts.\r\ntester@fixture.invalid's password: " });
    await until(() => h.fake.workers.length === 2);
    const second = h.fake.workers[1];
    assert.equal(second.config.env.SSH_ASKPASS_REQUIRE, 'force'); assert.equal(second.config.env.SSH_ASKPASS, 'askpass-helper');
    assert.ok(first.closed, 'the ssh waiting for a typed password is stopped');
    assert.ok(!first.input.some((m) => /fixture-secret/.test(JSON.stringify(m))), 'no password is typed into the terminal');
    assert.equal(h.service.list('owner').find((x) => x.id === s.id).status, 'running', 'the pane stays open on the new ssh');
    // It happens once per session.
    second.message({ type: 'data', data: "Warning: Permanently added 'x' (ED25519)\r\nPassword: " });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(h.fake.workers.length, 2); assert.equal(prepares, 2);
  } finally { await h.close(); }
});

test('first connection: if the host key is still unknown after the prompt, the user keeps typing the password', async () => {
  const prepareLogin = async (uid, input) => ({ target: { name: '', host: input.host, user: input.user, port: input.port }, keyFile: '', authMode: 'password',
    hasPassword: true, saved: true, needsHostVerification: true, env: { SSH_ASKPASS_REQUIRE: 'never' } });
  const h = await harness({ prepareLogin, localShell: () => null });
  try {
    await h.service.create('owner', host);
    h.fake.workers[0].message({ type: 'data', data: "Warning: Permanently added 'x' (ED25519) to the list of known hosts.\r\ntester@fixture.invalid's password: " });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(h.fake.workers.length, 1); assert.equal(h.fake.workers[0].closed, false);
  } finally { await h.close(); }
});
