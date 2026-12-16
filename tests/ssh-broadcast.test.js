import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

const context = { window: {}, WebSocket: { OPEN: 1 } };
vm.runInNewContext(fs.readFileSync(new URL('../ui/ssh-workspace.js', import.meta.url), 'utf8'), context);
function workspace() {
  const ui = Object.create(context.window.SSHWorkspace.prototype);
  Object.assign(ui, { sessions: new Map(), broadcastEnabled: false, broadcastTargets: new Set(), broadcastReason: '', notices: [], renderBroadcast() {}, notify(text) { this.notices.push(text); } });
  for (const id of ['one', 'two', 'three']) {
    const sent = [], s = { info: { id, title: id }, closed: false, sent, socket: { readyState: 1, send(raw) { sent.push(JSON.parse(raw).data); } } };
    s.term = { paste(text) { ui.sendInput(s, s.bracketed ? '\x1b[200~' + text + '\x1b[201~' : text, !s.directInput); }, focus() {} };
    ui.sessions.set(id, s);
  }
  return ui;
}

test('broadcast requires explicit start with at least two connected recipients', () => {
  const ui = workspace(), first = ui.sessions.get('one');
  assert.equal(ui.broadcastEnabled, false);
  ui.selectBroadcastTargets(['one']); assert.equal(ui.startBroadcast(), false);
  ui.sendInput(first, 'local\r', true); assert.deepEqual(first.sent, ['local\r']);
  assert.deepEqual(ui.sessions.get('two').sent, []);
  ui.selectBroadcastTargets(['one', 'two']); assert.equal(ui.startBroadcast(), true);
  ui.sendInput(first, 'echo shared\r', true);
  assert.deepEqual(first.sent, ['local\r', 'echo shared\r']);
  assert.deepEqual(ui.sessions.get('two').sent, ['echo shared\r']);
  assert.deepEqual(ui.sessions.get('three').sent, []);
});

test('selected terminals share control keys and Unicode; unselected terminals and device replies stay local', () => {
  const ui = workspace(), [one, two, three] = [...ui.sessions.values()];
  ui.selectBroadcastTargets(['one', 'two']); ui.startBroadcast();
  for (const key of ['\x1b[D', '\x7f', '\x03', 'tiếng Việt 🚀', '\r']) ui.sendInput(one, key, true);
  assert.deepEqual(one.sent, two.sent); assert.equal(three.sent.length, 0);
  ui.sendInput(three, 'private\r', true); assert.deepEqual(three.sent, ['private\r']);
  ui.sendInput(one, '\x1b[5;12R'); assert.equal(one.sent.at(-1), '\x1b[5;12R');
  assert.equal(two.sent.length, 5);
  const large = 'x'.repeat(4095) + '🚀'; ui.sendInput(one, large, true);
  assert.equal(one.sent.slice(-2).join(''), large); assert.equal(two.sent.slice(-2).join(''), large);
  assert.ok(one.sent.every((chunk) => !/[\ud800-\udbff]$/.test(chunk)));
});

test('paste is delivered once per recipient with each terminal own bracketed-paste mode', () => {
  const ui = workspace(), [one, two, three] = [...ui.sessions.values()];
  one.bracketed = true; ui.selectBroadcastTargets(['one', 'two']); ui.startBroadcast();
  ui.paste(one, 'first\nsecond');
  assert.deepEqual(one.sent, ['\x1b[200~first\nsecond\x1b[201~']);
  assert.deepEqual(two.sent, ['first\nsecond']); assert.deepEqual(three.sent, []);
  ui.stopBroadcast(); ui.paste(one, 'single'); assert.equal(two.sent.length, 1);
});

test('an unavailable selected session stops broadcast before any input is sent or queued', () => {
  const ui = workspace(), [one, two] = [...ui.sessions.values()];
  ui.selectBroadcastTargets(['one', 'two']); ui.startBroadcast(); two.socket.readyState = 3;
  ui.sendInput(one, 'not-partially-sent\r', true);
  assert.deepEqual(one.sent, []); assert.deepEqual(two.sent, []); assert.equal(ui.broadcastEnabled, false);
  assert.match(ui.broadcastReason, /Input was not sent/);
  two.socket.readyState = 1; assert.deepEqual(two.sent, [], 'Reconnect must not replay typed input');
  ui.startBroadcast(); two.closed = true; ui.paste(one, 'also-not-sent'); assert.deepEqual(one.sent, []);
});

test('recipient changes stop broadcasting and new sessions are never implicitly added', () => {
  const ui = workspace(), first = ui.sessions.get('one');
  ui.selectBroadcastTargets(['one', 'two']); ui.startBroadcast();
  ui.selectBroadcastTargets(['one', 'three']); assert.equal(ui.broadcastEnabled, false);
  ui.sendInput(first, 'local again', true); assert.deepEqual(ui.sessions.get('three').sent, []);
  assert.equal(ui.startBroadcast(), true); ui.sendInput(first, 'new group', true);
  assert.deepEqual(ui.sessions.get('three').sent, ['new group']); assert.deepEqual(ui.sessions.get('two').sent, []);
});
