import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

// Terminal key ownership in the SSH workspace, with a fake DOM: no browser, terminal or SSH account.
const store = new Map();
const context = { window: { dispatchEvent() {} }, Event: class {}, WebSocket: { OPEN: 1 }, requestAnimationFrame: () => {},
  localStorage: { setItem: (k, v) => store.set(k, String(v)), getItem: (k) => store.get(k) ?? null },
  document: { getElementById: () => ({ style: { setProperty() {}, getPropertyValue: () => '' } }) } };
// Shortcuts load first, as in the page.
vm.runInNewContext(fs.readFileSync(new URL('../ui/shortcuts.js', import.meta.url), 'utf8'), context);
vm.runInNewContext(fs.readFileSync(new URL('../ui/ssh-workspace.js', import.meta.url), 'utf8'), context);
const keys = context.window.AOShortcuts;

function press(code, mods = {}) {
  const calls = [];
  const ui = Object.create(context.window.SSHWorkspace.prototype);
  Object.assign(ui, { copy: () => calls.push('copy'), readClipboard: () => calls.push('paste'), split: () => calls.push('split'), zoom: () => calls.push('zoom'), sendInput: () => calls.push('send') });
  const s = { closed: false, loginPhase: false, term: { hasSelection: () => true } };
  const e = { type: 'keydown', code, key: code.replace(/^Key/, '').toLowerCase(), ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...mods, prevented: false, preventDefault() { this.prevented = true; } };
  const passToTerminal = ui.handleKey(s, e);
  return { passToTerminal, calls, prevented: e.prevented };
}

test('Ctrl+C and Ctrl+V reach the shell (interrupt, vim visual block) even with text selected', () => {
  for (const code of ['KeyC', 'KeyV']) {
    const r = press(code, { ctrlKey: true });
    assert.equal(r.passToTerminal, true, `${code} must go to xterm, which sends the control character`);
    assert.deepEqual(r.calls, [], `${code} must not copy or paste`);
    // Blocking the browser default stops a native copy/paste event from firing as well.
    assert.equal(r.prevented, true);
  }
});

test('a Ctrl+C copy binding saved by an older version is ignored: Ctrl+C still interrupts, copy is back on Ctrl+Shift+C', () => {
  store.set('ao.shortcuts', JSON.stringify({ copy: 'Ctrl+KeyC' }));
  try {
    const r = press('KeyC', { ctrlKey: true });
    assert.equal(r.passToTerminal, true); assert.deepEqual(r.calls, []);
    assert.equal(keys.get().copy, 'Ctrl+Shift+KeyC');
    assert.deepEqual(press('KeyC', { ctrlKey: true, shiftKey: true }).calls, ['copy']);
    assert.match(keys.invalid('Ctrl+KeyC'), /interrupts/, 'Setup › Shortcuts refuses Ctrl+C');
  } finally { store.delete('ao.shortcuts'); }
});

test('other shell shortcuts pass through: Ctrl+D, Ctrl+Z, Ctrl+R, Ctrl+A, Ctrl+L', () => {
  for (const code of ['KeyD', 'KeyZ', 'KeyR', 'KeyA', 'KeyL']) {
    const r = press(code, { ctrlKey: true });
    assert.equal(r.passToTerminal, true, code); assert.deepEqual(r.calls, [], code);
  }
});

test('copy and paste stay on Ctrl+Shift+C / Ctrl+Shift+V and Shift+Insert, besides right-click and the buttons', () => {
  assert.deepEqual(press('KeyC', { ctrlKey: true, shiftKey: true }).calls, ['copy']);
  // Returning false lets the browser raise its native paste event, which the pane sends to the PTY.
  assert.equal(press('KeyV', { ctrlKey: true, shiftKey: true }).passToTerminal, false);
  assert.equal(press('Insert', { shiftKey: true }).passToTerminal, false);
});

test('opening the socket sends the fitted size, so the shell wraps at the same column as xterm', () => {
  const sent = [];
  class FakeSocket { constructor(url) { this.url = url; this.readyState = 1; } send(text) { sent.push(JSON.parse(text)); } }
  const ctx = { ...context, WebSocket: Object.assign(FakeSocket, { OPEN: 1 }), location: { protocol: 'http:', host: 'fixture.invalid' } };
  vm.runInNewContext(fs.readFileSync(new URL('../ui/ssh-workspace.js', import.meta.url), 'utf8'), ctx);
  const ui = Object.create(ctx.window.SSHWorkspace.prototype);
  // xterm fitted the pane (113×33) before the socket existed, so its resize event never reached the PTY.
  Object.assign(ui, { destroyed: false, sessions: new Map(), fit() {}, renderTabs() {} });
  const s = { info: { id: 'one', kind: 'local' }, seq: 0, closed: false, state: {}, term: { cols: 113, rows: 33 } };
  ui.sessions.set('one', s);
  ui.connect(s); s.socket.onopen();
  assert.deepEqual(sent, [{ type: 'resize', cols: 113, rows: 33 }]);
});

test('split stays on Ctrl+Shift+D by default; Ctrl+D (EOF, logout, vim scroll) reaches the shell', () => {
  assert.deepEqual(press('KeyD', { ctrlKey: true, shiftKey: true }).calls, ['split']);
  const plain = press('KeyD', { ctrlKey: true });
  assert.equal(plain.passToTerminal, true); assert.deepEqual(plain.calls, []);
});

test('the user can rebind keys: Ctrl+D splits, copy can be turned off, paste can use another key', () => {
  try {
    keys.set('split', 'Ctrl+KeyD');
    assert.deepEqual(press('KeyD', { ctrlKey: true }).calls, ['split']);
    assert.equal(press('KeyD', { ctrlKey: true, shiftKey: true }).calls.length, 0, 'the old key no longer splits');
    keys.set('copy', '');
    assert.deepEqual(press('KeyC', { ctrlKey: true, shiftKey: true }).calls, [], 'a turned-off shortcut goes to the terminal');
    keys.set('paste', 'Alt+KeyV');
    const r = press('KeyV', { altKey: true });
    assert.deepEqual(r.calls, ['paste'], 'a non-V paste key reads the clipboard itself'); assert.equal(r.passToTerminal, false);
    assert.equal(press('Insert', { shiftKey: true }).passToTerminal, true, 'Shift+Insert is an alias of the default paste key only');
  } finally { keys.resetAll(); }
  assert.deepEqual(press('KeyD', { ctrlKey: true, shiftKey: true }).calls, ['split']);
});

test('shortcut settings explain risky keys and refuse keys that would type characters', () => {
  assert.match(keys.warnings('Ctrl+KeyD').join(' '), /EOF: logs out/);
  assert.match(keys.warnings('Ctrl+KeyT').join(' '), /Browsers keep this key/);
  assert.equal(keys.warnings('Ctrl+Shift+KeyD').length, 0);
  assert.match(keys.invalid('KeyD'), /modifier/); assert.match(keys.invalid('Shift+KeyD'), /types a character/);
  assert.equal(keys.invalid('F5'), ''); assert.equal(keys.invalid('Ctrl+Alt+KeyS'), '');
  assert.equal(keys.label('Ctrl+Shift+ArrowLeft'), 'Ctrl + Shift + ←');
  assert.equal(keys.match({ code: 'NumpadAdd', ctrlKey: true, altKey: false, shiftKey: false, metaKey: false }), 'fontBigger');
});

test('the copy key with nothing selected stops the command instead of showing "Select terminal text"', () => {
  const ui = Object.create(context.window.SSHWorkspace.prototype), calls = [];
  Object.assign(ui, { copy: () => calls.push('copy'), sendInput: (s, text) => calls.push(['send', text]) });
  const key = (selected) => {
    calls.length = 0;
    const e = { type: 'keydown', code: 'KeyC', key: 'C', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, preventDefault() {} };
    assert.equal(ui.handleKey({ closed: false, loginPhase: false, term: { hasSelection: () => selected } }, e), false);
    return JSON.parse(JSON.stringify(calls));
  };
  assert.deepEqual(key(true), ['copy'], 'with a selection, Ctrl+Shift+C copies');
  assert.deepEqual(key(false), [['send', '\u0003']], 'without one, it interrupts like Ctrl+C');
});
