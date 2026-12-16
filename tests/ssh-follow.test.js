import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

function workspace() {
  const timers = new Map(); let nextTimer = 0;
  const context = { window: {}, WebSocket: { OPEN: 1 },
    setTimeout(fn) { timers.set(++nextTimer, fn); return nextTimer; },
    clearTimeout(id) { timers.delete(id); },
    localStorage: { getItem() { return null; } }, URL };
  vm.runInNewContext(fs.readFileSync(new URL('../ui/ssh-workspace.js', import.meta.url), 'utf8'), context);
  const ui = Object.create(context.window.SSHWorkspace.prototype);
  const sent = [];
  const s = { info: { id: 'one' }, loginPhase: true, loginTail: '', loginLine: "jdoe@fixture.invalid's password:",
    screenTail: '', userTyped: false, cwd: '', term: { cols: 80 },
    socket: { readyState: 1, send(raw) { const message=JSON.parse(raw);sent.push(message.type==='input'?message.data:message); } } };
  return { ui, s, sent, flush() { const pending = [...timers.values()]; timers.clear(); for (const fn of pending) fn(); } };
}

test('typing the SSH password still allows terminal folder tracking after login', () => {
  const { ui, s, sent, flush } = workspace();
  ui.sendInput(s, 'fixture-password\r', true);
  assert.equal(s.userTyped, false);
  const output = '\r\nLast login: Mon Nov 16\r\n[jdoe@fixture ~] # ';
  ui.trackLogin(s, output); s.screenTail = output;
  assert.equal(s.loginPhase, false);
  ui.scheduleFollow(s); flush();
  assert.equal(s.followSent, true);
  assert.equal(sent[1].type, 'followCwd');
  assert.equal(sent[1].data, undefined, 'the browser never types the bootstrap shell command');
  ui.onCwd(s, 'file://fixture/home/jdoe');
  assert.equal(s.cwd, '/home/jdoe');
});

test('folder hook does not append a command while the user is typing in the shell', () => {
  const { ui, s, sent, flush } = workspace();
  s.loginPhase = false; s.screenTail = '[jdoe@fixture ~] # ';
  ui.scheduleFollow(s);
  ui.sendInput(s, 'echo pending', true); flush();
  assert.equal(s.userTyped, true);
  assert.deepEqual(sent, ['echo pending']);
  assert.equal(s.followSent, undefined);
});

test('reported terminal folder reloads Files only while follow is enabled', () => {
  const { ui, s } = workspace(); const paths = [];
  s.files = { hidden: false }; s.followBox = { checked: true };
  ui.filesLoad = (_session, dir) => paths.push(dir);
  ui.onCwd(s, 'file://fixture/home/jdoe');
  assert.deepEqual(paths, ['/home/jdoe']);
  s.followBox.checked = false;
  ui.onCwd(s, 'file://fixture/var/log');
  assert.equal(s.cwd, '/var/log');
  assert.deepEqual(paths, ['/home/jdoe']);
});
