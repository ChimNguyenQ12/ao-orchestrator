import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { test, after } from 'node:test';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-inventory-file-'));
process.env.AO_HOME = path.join(temp, 'home'); process.env.AO_SESSIONS_DIR = '';
const { parseInventory, inventoryCsv, parseCsv } = await import('../src/ssh-inventory-file.js');
const { createSshHostStore } = await import('../src/ssh-hosts.js');
const { startServer } = await import('../src/server.js');
const { currentUser } = await import('../src/auth.js');
const { unlock, saveCredential, savedHosts } = await import('../src/vault.js');
const { setConfig } = await import('../src/config.js');
setConfig({ session: { auto: false, inject: false } });
after(() => {
  assert.equal(path.dirname(path.resolve(temp)), path.resolve(os.tmpdir())); assert.ok(path.basename(temp).startsWith('ao-inventory-file-'));
  fs.rmSync(temp, { recursive: true, force: true });
});

test('CSV import reads comma, semicolon and tab (pasted from Excel) files with quoted cells, BOM and header synonyms', () => {
  const comma = '﻿name,host,port,user,group,credential\r\n"Web, primary",10.0.0.1,2222,ops,PROD/WEB,ops-login\r\n# a comment\r\n\r\nDB 1,db1.fixture.invalid,,root,"PROD/DB",\r\n';
  const a = parseInventory(comma);
  assert.deepEqual(a.errors, []);
  assert.deepEqual(a.rows.map((r) => [r.line, r.name, r.host, r.port, r.user, r.group, r.credential]),
    [[2, 'Web, primary', '10.0.0.1', '2222', 'ops', 'PROD/WEB', 'ops-login'], [5, 'DB 1', 'db1.fixture.invalid', '', 'root', 'PROD/DB', '']]);
  const tab = parseInventory('Hostname\tUsername\tFolder\nstage1.fixture.invalid\tadmin\tSTAGE\n');
  assert.deepEqual(tab.rows.map((r) => [r.host, r.user, r.group]), [['stage1.fixture.invalid', 'admin', 'STAGE']]);
  const semi = parseInventory('ip;port;login\n10.1.1.1;22;shared\n');
  assert.deepEqual(semi.rows.map((r) => [r.host, r.port, r.credential, r.group]), [['10.1.1.1', '22', 'shared', undefined]]);
  assert.deepEqual(parseCsv('a,"multi\nline ""quoted""",c').map((r) => r.cells), [['a', 'multi\nline "quoted"', 'c']]);
});

test('CSV import reports bad rows by line and requires a header with a host column', () => {
  const r = parseInventory('host,port\nok.fixture.invalid,22\n,22\nbad.fixture.invalid,22x\n');
  assert.equal(r.rows.length, 1);
  assert.deepEqual(r.errors, [{ line: 3, error: 'No host' }, { line: 4, error: 'Invalid port: 22x' }]);
  assert.throws(() => parseInventory('10.0.0.1,22\n10.0.0.2,22'), /header/);
  assert.throws(() => parseInventory('   \n'), /empty/);
});

test('CSV export round-trips through import and neutralises spreadsheet formulas', () => {
  const hosts = [{ label: '=cmd|calc', host: 'x.fixture.invalid', port: '22', user: 'ops', group: 'PROD/WEB', saved: { credential: { label: 'ops; shared' } } },
    { name: 'jump', label: 'Jump "box"', host: 'jump.fixture.invalid', port: '', user: '', group: '' }];
  const csv = inventoryCsv(hosts);
  assert.match(csv, /^name,host,port,user,group,credential,ssh_alias\r\n/);
  assert.match(csv, /'=cmd\|calc/);
  const back = parseInventory(csv).rows;
  assert.deepEqual(back.map((r) => [r.name, r.host, r.port, r.user, r.group, r.credential, r.alias]),
    [['=cmd|calc', 'x.fixture.invalid', '22', 'ops', 'PROD/WEB', 'ops; shared', ''], ['Jump "box"', 'jump.fixture.invalid', '', '', '', '', 'jump']]);
});

test('importRows adds, updates, skips, keeps groups when the file has no group column, and rejects duplicates', () => {
  const store = createSshHostStore({ root: path.join(temp, 'store'), discover: () => ({ hosts: [] }) });
  const existing = store.upsert('owner', { host: 'a.fixture.invalid', user: 'ops', group: 'PROD', label: 'A' });
  const rows = parseInventory('name,host,user,group\nA2,a.fixture.invalid,ops,STAGE\nB,b.fixture.invalid,ops,STAGE/DB\nB again,b.fixture.invalid,ops,STAGE\nBad,-oProxyCommand=x,ops,\n').rows;
  const preview = store.importRows('owner', rows, { dryRun: true });
  assert.deepEqual(preview.map((r) => r.action), ['update', 'add', 'error', 'error']);
  assert.match(preview[2].error, /Same connection as line 3/);
  assert.equal(store.load('owner').hosts.length, 1, 'a preview changes nothing');
  store.importRows('owner', rows);
  const byHost = Object.fromEntries(store.load('owner').hosts.map((h) => [h.host, h]));
  assert.equal(byHost['a.fixture.invalid'].id, existing.id); assert.equal(byHost['a.fixture.invalid'].group, 'STAGE'); assert.equal(byHost['a.fixture.invalid'].label, 'A2');
  assert.equal(byHost['b.fixture.invalid'].group, 'STAGE/DB');
  // No group column: hosts keep theirs. update=false: existing rows are skipped.
  assert.deepEqual(store.importRows('owner', parseInventory('host,user\na.fixture.invalid,ops\n').rows).map((r) => r.action), ['same']);
  assert.equal(store.load('owner').hosts.find((h) => h.id === existing.id).group, 'STAGE');
  assert.deepEqual(store.importRows('owner', parseInventory('host,user,group\na.fixture.invalid,ops,X\n').rows, { update: false }).map((r) => r.action), ['skip']);
  assert.equal(store.setGroupMany('owner', store.load('owner').hosts.map((h) => h.id), 'ALL/One'), 2);
  assert.ok(store.load('owner').hosts.every((h) => h.group === 'ALL/One'));
});

test('inventory API: preview then apply an import, link logins by name, export CSV, bulk move, login and delete', async () => {
  const cwd = path.join(temp, 'project'); fs.mkdirSync(cwd);
  const uid = currentUser().id; unlock(uid, 'fixture-master');
  const login = await saveCredential(uid, { label: 'ops-login', user: 'opsuser', password: 'fixture-secret', authMode: 'password' });
  const server = startServer({ cwd, port: 0, version: 'test', open: false, autoSession: false, sshDiscovery: () => ({ hosts: [] }) });
  await once(server, 'listening'); const base = `http://127.0.0.1:${server.address().port}/api/`;
  const call = async (route, body, method) => {
    const res = await fetch(base + route, { method: method || (body === undefined ? 'GET' : 'POST'), headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, text: await res.text() };
  };
  const api = async (route, body, method) => { const r = await call(route, body, method); assert.equal(r.status, 200, r.text); return JSON.parse(r.text); };
  try {
    const text = 'name,host,port,user,group,credential\nWEB 1,web1.inv.invalid,,root,PROD/WEB,ops-login\nWEB 2,web2.inv.invalid,2222,root,PROD/WEB,\nDB,db.inv.invalid,,root,PROD/DB,missing-login\n,,,,,\nBroken,bad.inv.invalid,abc,root,,\n';
    const preview = await api('ssh/inventory/import', { text });
    assert.equal(preview.applied, false); assert.deepEqual(preview.summary, { add: 3, error: 1 });
    assert.equal(preview.rows.find((r) => r.name === 'WEB 1').login, 'ops-login');
    assert.match(preview.rows.find((r) => r.name === 'DB').warning, /No saved login named "missing-login"/);
    assert.equal((await api('ssh')).hosts.length, 0, 'preview does not import');
    const applied = await api('ssh/inventory/import', { text, apply: true });
    assert.equal(applied.applied, true);
    let list = (await api('ssh')).hosts;
    assert.equal(list.length, 3);
    const web1 = list.find((h) => h.host === 'web1.inv.invalid');
    assert.equal(web1.user, 'opsuser', 'the saved login decides the user'); assert.equal(web1.saved.credential.id, login.id); assert.equal(web1.group, 'PROD/WEB');
    // Export: BOM + header + the login label, no secret.
    const exported = await call('ssh/inventory/export');
    assert.equal(exported.status, 200); assert.ok(exported.text.startsWith('name,host,port,user,group,credential,ssh_alias'));
    // fetch's text() drops the BOM; check the bytes Excel will read.
    const raw = new Uint8Array(await (await fetch(base + 'ssh/inventory/export')).arrayBuffer());
    assert.deepEqual([...raw.slice(0, 3)], [0xef, 0xbb, 0xbf]);
    assert.match(exported.text, /WEB 1,web1\.inv\.invalid,,opsuser,PROD\/WEB,ops-login,/); assert.ok(!exported.text.includes('fixture-secret'));
    const one = await call('ssh/inventory/export?ids=' + web1.id);
    assert.equal(one.text.trim().split('\r\n').length, 2);
    // Bulk: move two hosts, assign the login to them, remove it, delete one.
    const ids = list.filter((h) => h.host !== 'web1.inv.invalid').map((h) => h.id);
    assert.equal((await api('ssh/hosts/bulk', { ids, action: 'group', group: 'STAGE' })).done, 2);
    assert.ok((await api('ssh')).hosts.filter((h) => ids.includes(h.id)).every((h) => h.group === 'STAGE'));
    const assigned = await api('ssh/hosts/bulk', { ids, action: 'login', credentialId: login.id });
    assert.equal(assigned.done, 2); assert.deepEqual(assigned.errors, []);
    list = (await api('ssh')).hosts;
    assert.ok(list.filter((h) => ids.includes(h.id)).every((h) => h.saved?.credential?.id === login.id && h.user === 'opsuser'));
    assert.equal((await api('ssh/hosts/bulk', { ids: [ids[0]], action: 'login', credentialId: '' })).done, 1);
    assert.equal((await api('ssh')).hosts.find((h) => h.id === ids[0]).saved, null);
    const removed = await api('ssh/hosts/bulk', { ids: [ids[1]], action: 'delete' });
    assert.equal(removed.done, 1); assert.equal((await api('ssh')).hosts.length, 2);
    assert.ok(!(await savedHosts(uid)).some((h) => h.host === 'db.inv.invalid'), 'deleting a host removes its saved login link');
    assert.equal((await call('ssh/hosts/bulk', { ids: [], action: 'group', group: 'X' })).status, 400);
    assert.equal((await call('ssh/hosts/bulk', { ids: [web1.id], action: 'explode' })).status, 400);
    assert.equal((await call('ssh/inventory/import', { text: '1.2.3.4,22' })).status, 400);
  } finally { await new Promise((resolve) => server.close(resolve)); }
});
