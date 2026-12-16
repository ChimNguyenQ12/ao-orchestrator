import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { once } from 'node:events';
import { test, after } from 'node:test';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-ui-state-'));
process.env.AO_HOME = path.join(temp, 'home'); process.env.AO_SESSIONS_DIR = ''; process.env.AO_DEPTH = '0';
const { setConfig } = await import('../src/config.js');
const { startServer } = await import('../src/server.js');
setConfig({ session: { auto: false, inject: false } });
const cwd = path.join(temp, 'project'); fs.mkdirSync(cwd);
const server = startServer({ cwd, port: 0, version: 'test', open: false, autoSession: false });
await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;
after(async () => {
  await new Promise((r) => server.close(r));
  assert.equal(path.dirname(temp), os.tmpdir()); assert.ok(path.basename(temp).startsWith('ao-ui-state-'));
  fs.rmSync(temp, { recursive: true, force: true });
});

// Like the browser's Storage: stored keys are the object's own properties, the methods are on its prototype.
class FakeStorage {
  getItem(k) { return Object.hasOwn(this, k) ? this[k] : null; }
  setItem(k, v) { this[k] = String(v); }
  removeItem(k) { delete this[k]; }
}
// Runs the served script against that storage, as the page does before its own scripts.
async function load(storage) {
  const posted = [];
  const code = await (await fetch(base + '/api/ui-state.js')).text();
  const localStorage = Object.assign(new FakeStorage(), storage);
  vm.runInNewContext(code, { localStorage, fetch: (url, init) => { posted.push(JSON.parse(init.body)); return Promise.resolve(); } });
  for (const k of Object.keys(storage)) delete storage[k];
  Object.assign(storage, localStorage);
  return posted;
}

test('SSH tabs are kept by this computer\'s Orchestrator: adopted from the browser once, then restored into any browser', async () => {
  // First visit: the browser's existing SSH tabs are uploaded; other keys are not.
  const first = { 'ao.ssh.spaces': '[{"id":"main","name":"PROD"}]', 'ao.ssh.layout': 'grid', 'ao-theme': 'dark' };
  const posted = await load(first);
  assert.deepEqual(posted, [{ values: { 'ao.ssh.spaces': '[{"id":"main","name":"PROD"}]', 'ao.ssh.layout': 'grid' } }]);
  const up = await fetch(base + '/api/ui-state', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(posted[0]) });
  assert.equal(up.status, 200);

  // Another browser on the same computer, with stale tabs of its own: it gets this computer's tabs.
  const other = { 'ao.ssh.spaces': '[{"id":"x","name":"OLD"}]', 'ao.ssh.follow': '0', 'ao-theme': 'light' };
  assert.deepEqual(await load(other), []);
  assert.deepEqual(other, { 'ao.ssh.spaces': '[{"id":"main","name":"PROD"}]', 'ao.ssh.layout': 'grid', 'ao-theme': 'light' });

  // Changes merge; null removes; only ao.ssh.* keys are accepted.
  await fetch(base + '/api/ui-state', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ values: { 'ao.ssh.layout': null, 'ao.ssh.reopen': '{}' } }) });
  assert.deepEqual((await (await fetch(base + '/api/ui-state')).json()).values, { 'ao.ssh.spaces': '[{"id":"main","name":"PROD"}]', 'ao.ssh.reopen': '{}' });
  const refused = await fetch(base + '/api/ui-state', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ values: { 'ao-theme': 'x' } }) });
  assert.notEqual(refused.status, 200);
  assert.ok(fs.existsSync(path.join(temp, 'home', 'ui-state')), 'stored in this machine\'s Orchestrator home, not the shared sessions folder');
});
