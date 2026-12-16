import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { test, after } from 'node:test';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-sync-server-'));
process.env.AO_HOME = path.join(temp, 'home'); process.env.AO_SESSIONS_DIR = ''; process.env.AO_DEPTH = '0';
const { setConfig } = await import('../src/config.js');
const { runsDir, readRun, listRuns } = await import('../src/runner.js');
const { exportSession } = await import('../src/session.js');
const { startServer } = await import('../src/server.js');
setConfig({ session: { auto: false, inject: false } });
const files = new Map(); let requests = 0;
const auth = 'Basic ' + Buffer.from('fixture-master:fixture-admin').toString('base64');
const store = http.createServer(async (req, res) => {
  requests++;
  if (req.headers.authorization !== auth) { res.writeHead(401); return res.end('Unauthorized'); }
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/api/store' && req.method === 'GET') {
    res.setHeader('content-type', 'application/json');
    return res.end(JSON.stringify({ files: [...files.keys()].filter(key => key.startsWith(url.searchParams.get('prefix') || '')).map(key => ({ key })) }));
  }
  const key = decodeURIComponent(url.pathname.slice('/api/store/'.length));
  if (req.method === 'GET') {
    if (!files.has(key)) { res.writeHead(404); return res.end('Not found'); }
    return res.end(files.get(key));
  }
  if (req.method === 'PUT') {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    files.set(key, Buffer.concat(chunks)); return res.end('Saved');
  }
  res.writeHead(405); res.end();
});
await new Promise(resolve => store.listen(0, '127.0.0.1', resolve));
const endpoint = `http://127.0.0.1:${store.address().port}/api/store`;
const projects = ['a', 'b'].map(name => { const dir = path.join(temp, name); fs.mkdirSync(dir); return dir; });
const servers = projects.map(cwd => startServer({ cwd, port: 0, version: 'test', open: false, autoSession: false, sshDiscovery: () => ({ hosts: [] }) }));
await Promise.all(servers.map(server => once(server, 'listening')));
async function api(index, route, body) {
  const res = await fetch(`http://127.0.0.1:${servers[index].address().port}/api/` + route, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json(); assert.equal(res.status, 200, JSON.stringify(data)); return data;
}
function seed(cwd, id, output, endedAt) {
  const dir = path.join(runsDir(cwd), id); fs.mkdirSync(dir, { recursive: true });
  const meta = { id, thread: id, agent: 'fixture', agentName: 'Fixture', role: 'worker', goal: id.toUpperCase(), request: { goal: id.toUpperCase() },
    status: 'done', startedAt: '2026-01-01T00:00:00Z', endedAt, exitCode: 0, outcomeVersion: 1, host: os.hostname(), cwd, policy: { access: 'read', ranAs: 'read', rules: [] } };
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta)); fs.writeFileSync(path.join(dir, 'output.md'), output);
  fs.writeFileSync(path.join(dir, 'handoff.md'), 'Fixture handoff');
}
after(async () => {
  await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
  await new Promise(resolve => store.close(resolve));
  assert.equal(path.dirname(temp), os.tmpdir()); assert.ok(path.basename(temp).startsWith('ao-sync-server-'));
  fs.rmSync(temp, { recursive: true, force: true });
});

test('two actual app servers sync ABC/DEF, then updated ABC and XYZ, without duplicate tasks or credential exports', async () => {
  seed(projects[0], 'abc', 'ABC original', '2026-01-01T00:01:00Z');
  seed(projects[1], 'def', 'DEF original', '2026-01-01T00:02:00Z');
  for (const i of [0, 1]) {
    const status = await api(i, 'session/remote'); assert.equal(status.enabled, false);
    const configured = await api(i, 'session/remote/config', { endpoint, file: 'shared.json', intervalSec: 3600, enabled: true, masterKey: 'fixture-master', password: 'fixture-admin' });
    assert.equal(configured.hasCredentials, true); assert.equal(configured.masterKey, undefined); assert.equal(configured.password, undefined);
  }
  await api(0, 'session/remote/sync', {});
  await api(1, 'session/remote/sync', {});
  await api(0, 'session/remote/sync', {});
  assert.deepEqual(listRuns(projects[0]).map(r => r.id).sort(), ['abc', 'def']);
  seed(projects[0], 'abc', 'ABC updated', '2026-01-01T00:03:00Z');
  seed(projects[0], 'xyz', 'XYZ added', '2026-01-01T00:04:00Z');
  await api(0, 'session/remote/sync', {});
  await api(1, 'session/remote/sync', {});
  for (const cwd of projects) {
    assert.deepEqual(listRuns(cwd).map(r => r.id).sort(), ['abc', 'def', 'xyz']);
    assert.equal(readRun(cwd, 'abc').output, 'ABC updated');
    const exported = JSON.stringify(exportSession(cwd));
    assert.ok(!exported.includes('fixture-master')); assert.ok(!exported.includes('fixture-admin'));
  }
  assert.ok(files.has('shared.json'));
  assert.equal([...files.keys()].filter(key => key.startsWith('shared.json.devices/')).length, 2);
  for (const i of [0, 1]) await api(i, 'session/remote/config', { enabled: false });
  const before = requests;
  const disabled = await fetch(`http://127.0.0.1:${servers[0].address().port}/api/session/remote/sync`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  await disabled.json();
  assert.equal(requests, before, 'disabled sync never contacts the store');
});
