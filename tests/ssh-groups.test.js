import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { test, after } from 'node:test';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-groups-'));
process.env.AO_HOME = path.join(temp, 'home'); process.env.AO_SESSIONS_DIR = '';
const { createSshHostStore, cleanSshGroup } = await import('../src/ssh-hosts.js');
const { startServer } = await import('../src/server.js');
const { setConfig } = await import('../src/config.js');
setConfig({ session: { auto: false, inject: false } });
after(() => {
  assert.equal(path.dirname(path.resolve(temp)), path.resolve(os.tmpdir())); assert.ok(path.basename(temp).startsWith('ao-groups-'));
  fs.rmSync(temp, { recursive: true, force: true });
});

test('group paths are trimmed, nested at most four levels and reject control characters', () => {
  assert.equal(cleanSshGroup('  PROD /  WEB  //'), 'PROD/WEB');
  assert.equal(cleanSshGroup(undefined), '');
  assert.throws(() => cleanSshGroup('a/b/c/d/e'), /four levels/);
  assert.throws(() => cleanSshGroup('x'.repeat(41)), /1-40/);
  assert.throws(() => cleanSshGroup('bad\x07name'), /printable/);
});

test('hosts keep their group across edits that omit it; rename moves subgroups and hosts; delete moves them up', () => {
  const store = createSshHostStore({ root: path.join(temp, 'store'), discover: () => ({ hosts: [] }) });
  const sol = store.upsert('owner', { host: 'web1.fixture.invalid', group: 'PROD/WEB' });
  const db = store.upsert('owner', { host: 'db1.fixture.invalid', group: 'PROD/DB' });
  const loose = store.upsert('owner', { host: 'loose.fixture.invalid' });
  assert.equal(loose.group, '');
  // A save without a group field (vault save, older client) must not ungroup the host.
  assert.equal(store.upsert('owner', { id: sol.id, host: sol.host, label: 'Web 1' }).group, 'PROD/WEB');
  assert.equal(store.upsert('owner', { host: db.host }).group, 'PROD/DB');
  assert.equal(store.upsert('owner', { id: db.id, host: db.host, group: '' }).group, '');
  store.setGroup('owner', db.id, 'PROD/DB');

  assert.equal(store.addGroup('owner', ' STAGE '), 'STAGE'); store.addGroup('owner', 'STAGE'); store.addGroup('owner', 'PROD/WEB/Empty');
  assert.deepEqual(store.load('owner').groups, ['STAGE', 'PROD/WEB/Empty']);
  assert.throws(() => store.addGroup('owner', ' / '), /group name/);

  store.renameGroup('owner', 'PROD/WEB', 'STAGE/Search');
  const byHost = () => Object.fromEntries(store.load('owner').hosts.map((h) => [h.host, h.group]));
  assert.equal(byHost()['web1.fixture.invalid'], 'STAGE/Search');
  assert.equal(byHost()['db1.fixture.invalid'], 'PROD/DB');
  assert.deepEqual(store.load('owner').groups, ['STAGE', 'STAGE/Search/Empty']);
  assert.throws(() => store.renameGroup('owner', 'STAGE', 'STAGE/inner'), /into itself/);

  store.deleteGroup('owner', 'STAGE');
  assert.equal(byHost()['web1.fixture.invalid'], 'Search');
  assert.deepEqual(store.load('owner').groups, ['Search/Empty']);
  store.deleteGroup('owner', 'PROD/DB');
  assert.equal(byHost()['db1.fixture.invalid'], 'PROD');
  assert.throws(() => store.setGroup('owner', 'missing', 'X'), /not found/);
});

test('group API: create, move a host, rename and delete; GET /api/ssh returns hosts with groups', async () => {
  const cwd = path.join(temp, 'project'); fs.mkdirSync(cwd);
  const server = startServer({ cwd, port: 0, version: 'test', open: false, autoSession: false, sshDiscovery: () => ({ hosts: [] }) });
  await once(server, 'listening'); const base = `http://127.0.0.1:${server.address().port}/api/`;
  const call = async (route, method = 'GET', body) => {
    const res = await fetch(base + route, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, data: await res.json() };
  };
  const api = async (...args) => { const r = await call(...args); assert.equal(r.status, 200, JSON.stringify(r.data)); return r.data; };
  try {
    const { host } = await api('ssh/hosts', 'POST', { host: 'app.groups.invalid', group: 'PROD' });
    assert.equal((await api('ssh/groups', 'POST', { group: 'PROD/WEB' })).group, 'PROD/WEB');
    await api(`ssh/hosts/${host.id}/group`, 'POST', { group: 'PROD/WEB' });
    let list = await api('ssh');
    assert.equal(list.hosts.find((h) => h.id === host.id).group, 'PROD/WEB'); assert.ok(list.groups.includes('PROD/WEB'));
    await api('ssh/groups/rename', 'POST', { from: 'PROD', to: 'Production' });
    list = await api('ssh'); assert.equal(list.hosts.find((h) => h.id === host.id).group, 'Production/WEB');
    await api('ssh/groups/delete', 'POST', { group: 'Production/WEB' });
    list = await api('ssh'); assert.equal(list.hosts.find((h) => h.id === host.id).group, 'Production');
    assert.notEqual((await call('ssh/groups', 'POST', { group: 'a/b/c/d/e' })).status, 200);
    assert.equal((await call('ssh/groups/unknown', 'POST', {})).status, 404);
  } finally { await new Promise((resolve) => server.close(resolve)); }
});
