import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { test, after } from 'node:test';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-inventory-'));
process.env.AO_HOME = path.join(temp, 'home'); process.env.AO_SESSIONS_DIR = '';
const { createSshHostStore, sshHostIdentity } = await import('../src/ssh-hosts.js');
const { startServer } = await import('../src/server.js');
const { currentUser } = await import('../src/auth.js');
const { unlock, lock, saveHost, savedHosts } = await import('../src/vault.js');
const { setConfig } = await import('../src/config.js');
setConfig({ session: { auto: false, inject: false } });
const host = { name: '', host: 'one.fixture.invalid', user: 'tester', port: '22', sources: ['known_hosts'] };
after(() => {
  assert.equal(path.dirname(path.resolve(temp)), path.resolve(os.tmpdir())); assert.ok(path.basename(temp).startsWith('ao-inventory-'));
  fs.rmSync(temp, { recursive: true, force: true });
});

test('inventory seeds once, persists deletions and imports suggestions only on explicit request', () => {
  const root = path.join(temp, 'store'), sshFile = path.join(temp, 'known_hosts');
  const original = 'one.fixture.invalid ssh-ed25519 FIXTURE\n'; fs.writeFileSync(sshFile, original);
  let reads = 0, discovered = [host];
  const discover = () => { reads++; assert.equal(fs.readFileSync(sshFile, 'utf8'), original); return { hosts: discovered, hashed: 1 }; };
  const store = createSshHostStore({ root, discover });
  const first = store.load('owner'); assert.equal(first.hosts.length, 1); assert.equal(reads, 1);
  discovered = [host, { ...host, host: 'two.fixture.invalid' }];
  assert.equal(store.load('owner').hosts.length, 1); assert.equal(reads, 1);
  store.remove('owner', first.hosts[0].id); assert.equal(store.load('owner').hosts.length, 0);
  const restarted = createSshHostStore({ root, discover }); assert.equal(restarted.load('owner').hosts.length, 0);
  assert.equal(restarted.suggestions('owner').hosts.length, 2);
  assert.equal(restarted.import('owner', [sshHostIdentity(discovered[1])]), 1);
  assert.equal(restarted.load('owner').hosts[0].host, 'two.fixture.invalid');
  assert.equal(fs.readFileSync(sshFile, 'utf8'), original);
});

test('manual hosts need no vault, metadata is allowlisted, profiles are separate and corrupt data fails closed', () => {
  const root = path.join(temp, 'manual'), store = createSshHostStore({ root, discover: () => ({ hosts: [] }) });
  const added = store.upsert('owner', { ...host, label: 'My host', password: 'DO-NOT-STORE', token: 'DO-NOT-STORE', command: 'injected' });
  const file = path.join(root, 'ssh-hosts', 'owner.json');
  assert.ok(!fs.readFileSync(file, 'utf8').includes('DO-NOT-STORE')); assert.equal(added.command, undefined);
  store.upsert('owner', { ...added, user: 'new-user', label: 'Renamed' }); assert.equal(store.load('owner').hosts.length, 1);
  assert.equal(store.load('another').hosts.length, 0);
  assert.throws(() => store.remove('another', added.id), /not found/);
  assert.throws(() => store.upsert('owner', { ...host, host: '-oProxyCommand=bad' }), /Invalid/);
  assert.throws(() => store.load('../outside'), /Invalid profile/);
  fs.writeFileSync(file, '{broken'); assert.throws(() => store.load('owner'), /Could not read/); assert.equal(fs.readFileSync(file, 'utf8'), '{broken');
});

test('deleting a locked vault host does not resurrect it on unlock and purges application credentials', async () => {
  const cwd = path.join(temp, 'project'); fs.mkdirSync(cwd);
  const uid = currentUser().id; unlock(uid, 'fixture-master'); await saveHost(uid, { ...host, password: 'fixture-password', authMode: 'password' }); lock(uid);
  const server = startServer({ cwd, port: 0, version: 'test', open: false, autoSession: false, sshDiscovery: () => ({ hosts: [{ ...host, user: '' }] }) });
  await once(server, 'listening'); const base = `http://127.0.0.1:${server.address().port}/api/`;
  const api = async (route, method = 'GET', body) => {
    const res = await fetch(base + route, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const data = await res.json(); assert.equal(res.status, 200, JSON.stringify(data)); return data;
  };
  try {
    const first = await api('ssh'); assert.equal(first.hosts.length, 1);
    const removed = await api('ssh/hosts/' + first.hosts[0].id, 'DELETE'); assert.equal(removed.pendingCredentialRemoval, true);
    assert.equal((await api('ssh')).hosts.length, 0);
    unlock(uid, 'fixture-master'); assert.equal((await api('ssh')).hosts.length, 0); assert.deepEqual(await savedHosts(uid), []);
    assert.equal((await api('ssh')).hosts.length, 0);
    const manual = await api('ssh/hosts', 'POST', { ...host, label: 'Independent host', password: 'NOT-METADATA' });
    assert.ok(manual.host.id); assert.equal((await api('ssh')).hosts[0].label, 'Independent host');
    assert.ok(!fs.readFileSync(path.join(temp, 'home', 'ssh-hosts', uid + '.json'), 'utf8').includes('NOT-METADATA'));
    await saveHost(uid, { ...host, password: 'keep-this-explicit-login' });
    const anonymous = await api('ssh/hosts', 'POST', { ...host, user: '' });
    await api('ssh/hosts/' + anonymous.host.id, 'DELETE');
    assert.equal((await savedHosts(uid)).length, 1, 'Deleting a different anonymous row must preserve this explicit login');
    assert.equal((await api('ssh')).hosts.length, 1);
  } finally { await new Promise((resolve) => server.close(resolve)); }
});

test('host order is saved from drag-and-drop: listed IDs first, unknown IDs ignored, other hosts keep their order', async () => {
  const store = createSshHostStore({ root: path.join(temp, 'order-store'), discover: () => ({ hosts: [] }) });
  const [a, b, c] = ['a', 'b', 'c'].map((n) => store.upsert('owner', { host: n + '.fixture.invalid' }).id);
  assert.deepEqual(store.reorder('owner', [c, 'missing', a, c]), [c, a, b]);
  assert.deepEqual(store.load('owner').hosts.map((h) => h.id), [c, a, b]);
  assert.throws(() => store.reorder('owner', 'not-a-list'), /list of host IDs/);
  assert.throws(() => store.reorder('owner', [1]), /list of host IDs/);

  const cwd = path.join(temp, 'order-project'); fs.mkdirSync(cwd);
  const server = startServer({ cwd, port: 0, version: 'test', open: false, autoSession: false, sshDiscovery: () => ({ hosts: [] }) });
  await once(server, 'listening'); const base = `http://127.0.0.1:${server.address().port}/api/`;
  const api = async (route, method = 'GET', body) => (await fetch(base + route, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })).json();
  try {
    for (const n of ['x', 'y']) await api('ssh/hosts', 'POST', { host: n + '.order.invalid' });
    const before = (await api('ssh')).hosts.filter((h) => h.host.endsWith('.order.invalid')).map((h) => h.id);
    const reversed = [...before].reverse();
    await api('ssh/hosts/order', 'POST', { ids: reversed });
    assert.deepEqual((await api('ssh')).hosts.filter((h) => h.host.endsWith('.order.invalid')).map((h) => h.id), reversed);
  } finally { await new Promise((resolve) => server.close(resolve)); }
});
