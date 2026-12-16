import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

const html = fs.readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8');
const source = html.slice(html.indexOf('// Remote session sync has its own'), html.indexOf('function closeSessionPicker('));
assert.ok(source.includes('function loadSessionRemote('));
function harness() {
  const elements = new Map(), calls = [], notices = [], timers = [];
  const $ = id => {
    if (!elements.has(id)) elements.set(id, { value: '', checked: false, disabled: false, hidden: false, textContent: '', open: false });
    return elements.get(id);
  };
  let status = { enabled: false, endpoint: 'https://fixture.invalid/api/store', file: 'ao-session.json', intervalSec: 10, deviceId: 'fixture', hasCredentials: false, busy: false, lastSyncAt: '', error: '' };
  const context = vm.createContext({ $, Promise, JSON, Number, Date, setupView: 'session', document: { hidden: false }, lastSess: 'old', day: x => x,
    setInterval(fn, interval) { timers.push({ fn, interval }); }, toast: x => notices.push(x),
    async refresh() { calls.push({ path: 'refresh' }); }, async loadSession() { calls.push({ path: 'loadSession' }); },
    async api(path, method = 'GET', body) {
      calls.push({ path, method, body });
      if (method === 'POST' && path.endsWith('/config')) {
        const { masterKey, password, forgetCredentials, ...config } = body;
        status = { ...status, ...config, hasCredentials: forgetCredentials ? false : !!(masterKey && password) || status.hasCredentials };
      }
      if (path.endsWith('/sync')) status = { ...status, lastSyncAt: '2026-11-22T01:00:00Z' };
      return { ...status };
    },
  });
  vm.runInContext(source, context);
  return { $, context, calls, notices, timers, setStatus: next => { status = { ...status, ...next }; } };
}

test('optional sync saves masked credentials without retaining them in the form or config status', async () => {
  const { $, context, calls } = harness();
  await context.loadSessionRemote();
  assert.equal($('ssRemoteEndpoint').value, 'https://fixture.invalid/api/store');
  assert.equal($('sessionRemoteSync').disabled, true);
  $('ssRemoteEnabled').checked = true; $('ssRemoteMasterKey').value = 'fixture-master'; $('ssRemotePassword').value = 'fixture-admin';
  await context.saveSessionRemote();
  const write = calls.find(c => c.path.endsWith('/config'));
  assert.deepEqual(JSON.parse(JSON.stringify(write.body)), { enabled: true, endpoint: 'https://fixture.invalid/api/store', file: 'ao-session.json', intervalSec: 10, masterKey: 'fixture-master', password: 'fixture-admin' });
  assert.equal($('ssRemoteMasterKey').value, ''); assert.equal($('ssRemotePassword').value, '');
  assert.equal($('sessionRemoteSync').disabled, false);
  assert.doesNotMatch($('sessionRemoteStatus').textContent, /fixture-master|fixture-admin/);
  $('ssRemoteInterval').value = '15'; await context.saveSessionRemote();
  const writes = calls.filter(c => c.path.endsWith('/config'));
  assert.ok(!Object.hasOwn(writes[1].body, 'masterKey') && !Object.hasOwn(writes[1].body, 'password'), 'empty credentials keep existing in-memory values');
  assert.equal($('sessionRemoteSummary').textContent, 'On · every 15s');
});

test('polling preserves drafts and stale responses cannot restore forgotten credentials', async () => {
  const { $, context, setStatus } = harness();
  setStatus({ enabled: true, hasCredentials: true }); await context.loadSessionRemote();
  $('ssRemoteFile').value = 'draft.json'; $('ssRemotePassword').value = 'unsaved-password';
  setStatus({ lastSyncAt: '2026-11-22T01:00:00Z' }); await context.loadSessionRemote(true);
  assert.equal($('ssRemoteFile').value, 'draft.json'); assert.equal($('ssRemotePassword').value, 'unsaved-password');
  let resolveRead;
  const originalApi = context.api;
  context.api = (path, method, body) => method === 'POST' ? originalApi(path, method, body) : new Promise(resolve => { resolveRead = resolve; });
  const pending = context.loadSessionRemote(true);
  await context.saveSessionRemote(true);
  resolveRead({ enabled: true, hasCredentials: true, intervalSec: 10 }); await pending;
  assert.equal($('ssRemoteEnabled').checked, false); assert.equal($('sessionRemoteSync').disabled, true);
  assert.equal($('ssRemotePassword').value, ''); assert.equal($('sessionRemoteForget').disabled, true);
});

test('sync only runs when enabled with saved credentials and refreshes merged session history', async () => {
  const { $, context, calls, timers, setStatus } = harness();
  await context.loadSessionRemote(); await $('sessionRemoteSync').onclick();
  assert.ok(!calls.some(c => c.path.endsWith('/sync')));
  setStatus({ enabled: true, hasCredentials: true }); await context.loadSessionRemote(true);
  await $('sessionRemoteSync').onclick();
  assert.ok(calls.some(c => c.path === 'session/remote/sync' && c.method === 'POST'));
  assert.ok(calls.some(c => c.path === 'refresh') && calls.some(c => c.path === 'loadSession'));
  assert.match($('sessionRemoteStatus').textContent, /Last sync:/);
  assert.equal(timers[0].interval, 5000);
  const count = calls.length; $('studioSetup').open = false; timers[0].fn();
  assert.equal(calls.length, count, 'a closed Sessions view does not poll');
});

test('validation and server failures retain edits, expose safe error text and re-enable controls', async () => {
  const { $, context, calls } = harness(); await context.loadSessionRemote();
  $('ssRemoteInterval').value = '2'; await context.saveSessionRemote();
  assert.match($('sessionRemoteError').textContent, /at least 5 seconds/);
  assert.ok(!calls.some(c => c.method === 'POST'));
  $('ssRemoteInterval').value = '10'; $('ssRemoteMasterKey').value = 'retry-key';
  context.api = async () => { throw new Error('Failed <img src=x onerror=alert(1)>'); };
  await context.saveSessionRemote();
  assert.equal($('ssRemoteMasterKey').value, 'retry-key'); assert.equal($('sessionRemoteFields').disabled, false);
  assert.equal($('sessionRemoteError').hidden, false); assert.equal($('sessionRemoteError').textContent, 'Failed <img src=x onerror=alert(1)>');
});

test('a recovered status poll clears its temporary network error', async () => {
  const { $, context } = harness();
  const originalApi = context.api;
  context.api = async () => { throw new Error('Status is temporarily unavailable'); };
  await context.loadSessionRemote();
  assert.match($('sessionRemoteError').textContent, /temporarily unavailable/);
  context.api = originalApi; await context.loadSessionRemote(true);
  assert.equal($('sessionRemoteError').hidden, true);
});
