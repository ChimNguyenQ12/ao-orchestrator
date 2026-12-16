import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { test, after } from 'node:test';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-session-sync-'));
process.env.AO_HOME = path.join(temp, 'home');
process.env.AO_SESSIONS_DIR = '';
delete process.env.AO_SYNC_MASTER_KEY; delete process.env.AO_SYNC_PASSWORD;
const { setConfig } = await import('../src/config.js');
const { setProfile } = await import('../src/auth.js');
const { createSessionSync } = await import('../src/session-sync.js');
const { runsDir } = await import('../src/runner.js');
setConfig({ session: { auto: false, inject: false } });
const masterKey = 'fixture-sync-master-key', password = 'fixture-sync-admin-password';
const authorization = 'Basic ' + Buffer.from(masterKey + ':' + password).toString('base64');
const objects = new Map(), calls = [];
let listingShape = rows => ({ files: rows.map(key => ({ key })) }), override = null;
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const key = decodeURIComponent(url.pathname.replace(/^\/api\/store\/?/, ''));
  calls.push({ method: req.method, key, url: req.url });
  if (req.headers.authorization !== authorization) { res.writeHead(401); return res.end('No access: ' + masterKey); }
  if (override && await override(req, res, key, url)) return;
  if (req.method === 'GET' && !key) { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify(listingShape([...objects.keys()].filter(k => k.startsWith(url.searchParams.get('prefix') || ''))))); }
  if (req.method === 'GET') {
    if (!objects.has(key)) { res.writeHead(404); return res.end('Missing'); }
    res.setHeader('content-type', 'application/json'); return res.end(objects.get(key));
  }
  if (req.method === 'PUT') {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    objects.set(key, Buffer.concat(chunks).toString()); res.writeHead(201); return res.end('{}');
  }
  res.writeHead(405); res.end();
});
server.listen(0, '127.0.0.1'); await once(server, 'listening');
const endpoint = `http://127.0.0.1:${server.address().port}/api/store`;
const managers = new Set();
function model(...entries) {
  const rows = new Map(entries.map(([id, rev = 1, output = id]) => [id, { rev, output }]));
  return {
    rows,
    exportBundle() { return { format: 'agent-orchestrator-session', version: 3, project: 'fixture', exportedAt: new Date().toISOString(), markdown: 'Volatile ' + Math.random(),
      runs: [...rows].sort(([a], [b]) => a.localeCompare(b)).map(([id, row]) => ({ meta: { id, goal: id, startedAt: '2026-01-01T00:00:00Z', rev: row.rev, status: 'done' }, output: row.output })), teams: [] }; },
    importBundle(cwd, bundle) { for (const r of bundle.runs) if (!rows.has(r.meta.id) || rows.get(r.meta.id).rev < r.meta.rev) rows.set(r.meta.id, { rev: r.meta.rev, output: r.output }); }
  };
}
function manager(name, state = model(), options = {}) {
  const cwd = path.join(temp, name); fs.mkdirSync(cwd, { recursive: true });
  const sync = createSessionSync({ cwd, exportBundle: state.exportBundle, importBundle: state.importBundle, ...options });
  managers.add(sync); return { sync, state, cwd };
}
const enable = (sync, file = 'session.json') => sync.configure({ enabled: true, endpoint, file, intervalSec: 3600, masterKey, password });
const puts = () => calls.filter(c => c.method === 'PUT').length;
after(async () => {
  for (const sync of managers) sync.close();
  await new Promise(resolve => server.close(resolve));
  assert.equal(path.dirname(temp), os.tmpdir()); assert.ok(path.basename(temp).startsWith('ao-session-sync-'));
  fs.rmSync(temp, { recursive: true, force: true });
});

test('sync defaults to disabled and configuration/status never persist or disclose credentials', async () => {
  const { sync, cwd } = manager('disabled');
  const before = calls.length;
  assert.equal(sync.status().enabled, false); await sync.sync(); assert.equal(calls.length, before);
  assert.throws(() => sync.configure({ enabled: true }), /both/);
  enable(sync);
  const status = JSON.stringify(sync.status()), config = fs.readFileSync(path.join(path.dirname(runsDir(cwd)), 'session-sync.json'), 'utf8');
  for (const secret of [masterKey, password, authorization]) { assert.equal(status.includes(secret), false); assert.equal(config.includes(secret), false); }
  sync.configure({ masterKey: '', password: '' }); assert.equal(sync.status().hasCredentials, true);
  sync.configure({ enabled: false, forgetCredentials: true }); assert.equal(sync.status().hasCredentials, false);
  await sync.sync(); assert.equal(calls.length, before);
  enable(sync); sync.configure({ forgetCredentials: true });
  assert.equal(sync.status().enabled, false); assert.equal(sync.status().hasCredentials, false);
});

test('raw JSON aggregate stays compatible with file put/get; paths are encoded and secrets are scrubbed', async () => {
  const { sync } = manager('encoded', model(['encoded', 1, 'Private ' + password]));
  const file = 'folder name/phiên & state.json'; enable(sync, file);
  const result = await sync.sync(); assert.equal(result.busy, false); assert.equal(result.stats.uploadedFiles, 2);
  assert.ok(objects.has(file)); assert.equal(objects.get(file).includes(password), false);
  const written = calls.filter(c => c.method === 'PUT').slice(-2);
  assert.ok(written[0].key.startsWith(file + '.devices/')); assert.equal(written[1].key, file);
  assert.match(written[1].url, /folder%20name/); assert.match(written[1].url, /%26/);
  assert.equal(JSON.parse(objects.get(file)).format, 'agent-orchestrator-session');
  const savedId = sync.status().deviceId; sync.close();
  const recreated = manager('encoded'); assert.equal(recreated.sync.status().deviceId, savedId); assert.equal(recreated.sync.status().hasCredentials, false);
  recreated.sync.close();
});

test('two devices preserve concurrent ABC/DEF then updated ABC/XYZ via durable shards and converge', async () => {
  const a = manager('device-a', model(['ABC'])), b = manager('device-b', model(['DEF']));
  enable(a.sync, 'concurrent.json'); enable(b.sync, 'concurrent.json');
  assert.notEqual(a.sync.status().deviceId, b.sync.status().deviceId);
  await Promise.all([a.sync.sync(), b.sync.sync()]);
  await Promise.all([a.sync.sync(), b.sync.sync()]);
  assert.deepEqual([...a.state.rows.keys()].sort(), ['ABC', 'DEF']); assert.deepEqual([...b.state.rows.keys()].sort(), ['ABC', 'DEF']);
  a.state.rows.set('ABC', { rev: 2, output: 'ABC updated' }); b.state.rows.set('XYZ', { rev: 1, output: 'XYZ' });
  await Promise.all([a.sync.sync(), b.sync.sync()]); await Promise.all([a.sync.sync(), b.sync.sync()]);
  for (const state of [a.state, b.state]) { assert.deepEqual([...state.rows.keys()].sort(), ['ABC', 'DEF', 'XYZ']); assert.equal(state.rows.get('ABC').output, 'ABC updated'); }
  await a.sync.sync(); await b.sync.sync(); const before = puts();
  await a.sync.sync(); await b.sync.sync(); assert.equal(puts(), before, 'volatile markdown/exportedAt must not cause endless uploads');
});

test('corrupt shared files, unsupported listings, missing shards and authentication failures never upload', async () => {
  const { sync } = manager('failure', model(['safe'])); enable(sync, 'failure.json');
  for (const bad of ['not JSON', 'null', '{}', JSON.stringify({ format: 'agent-orchestrator-session', runs: [{ meta: { id: '../invalid' } }] })]) {
    objects.set('failure.json', bad); const before = puts(); await assert.rejects(sync.sync()); assert.equal(puts(), before);
  }
  objects.delete('failure.json');
  listingShape = () => ({ unexpected: [] }); let before = puts(); await assert.rejects(sync.sync(), /listing/); assert.equal(puts(), before);
  listingShape = () => ['failure.json.devices/missing.json']; before = puts(); await assert.rejects(sync.sync(), /could not be downloaded/); assert.equal(puts(), before);
  listingShape = rows => ({ keys: rows });
  override = (req, res) => { res.writeHead(403); res.end(password); return true; };
  before = puts(); await assert.rejects(sync.sync(), /rejected/); assert.equal(puts(), before); assert.equal(sync.status().error.includes(password), false);
  override = null; listingShape = rows => ({ files: rows.map(key => ({ key })) });
});

test('malformed team, chat and record structures abort before the first local import or upload', async () => {
  let imports = 0;
  const state = model(['untouched']);
  const { sync } = manager('structural-validation', state, { importBundle: () => { imports++; } });
  enable(sync, 'malformed.json');
  const good = state.exportBundle();
  const goodTeam = { id: 'remote-team', goal: 'Remote team', startedAt: '2026-01-01T00:00:00Z', lead: {}, workers: [{}], steps: [{ id: 's1', dependsOn: [], worker: 0 }] };
  const malformed = [
    { teams: [{ id: 'remote-team' }] },
    { teams: [{ ...goodTeam, steps: [null] }] },
    { teams: [{ ...goodTeam, events: {} }] },
    { teams: [{ ...goodTeam, workers: [null] }] },
    { teams: [{ ...goodTeam, steps: [{ id: '../outside' }] }] },
    { record: { summary: [] } },
    { tasks: { 'run:remote': { summary: { overview: 'Would be discarded' } } } },
    { stepChats: { 'remote-team': 'Not an array' } },
    { runs: [{ meta: { id: 'valid', goal: 'Valid', startedAt: '2026-01-01T00:00:00Z' }, output: {} }] },
    { runs: [{ meta: { id: 'valid', goal: 'Valid' } }] },
    { runs: [{ meta: { id: 'valid', goal: 'Valid', startedAt: 'invalid date' } }] },
    { runs: [{ meta: { id: 'valid', goal: [], startedAt: '2026-01-01T00:00:00Z' } }] },
    { runs: [{ meta: { id: 'valid', goal: 'Valid', startedAt: '2026-01-01T00:00:00Z', request: [] } }] },
    { teams: [{ ...goodTeam, goal: {} }] },
    { teams: [{ ...goodTeam, endedAt: 'invalid date' }] }
  ];
  for (const patch of malformed) {
    objects.set('malformed.json', JSON.stringify({ ...good, ...patch }));
    const before = puts(); await assert.rejects(sync.sync(), /not a valid session bundle/);
    assert.equal(imports, 0); assert.equal(puts(), before); assert.deepEqual([...state.rows.keys()], ['untouched']);
  }
  objects.set('malformed.json', JSON.stringify({ ...good, runs: [...good.runs, { meta: { id: 'remote-valid', goal: 'Valid', startedAt: '2026-01-01T00:00:00Z' }, output: 'Would import too early' }] }));
  objects.set('malformed.json.devices/corrupt.json', JSON.stringify({ ...good, teams: [{ ...goodTeam, steps: [null] }] }));
  const before = puts(); await assert.rejects(sync.sync(), /not a valid session bundle/);
  assert.equal(imports, 0); assert.equal(puts(), before);
});

test('replica provenance, cleared process IDs and imported live-state markers do not cause repeated uploads', async () => {
  const native = { format: 'agent-orchestrator-session', project: 'native-folder', host: 'native-host', runs: [
    { meta: { id: 'replica', goal: 'Replica', startedAt: '2026-01-01T00:00:00Z', status: 'running', ownerPid: 123, childPid: 456 }, output: 'Partial output', _snapshot: { fingerprint: 'native', updatedAt: '2026-01-01' } }
  ], teams: [{ id: 'replica-team', goal: 'Replica team', startedAt: '2026-01-01T00:00:00Z', status: 'running', error: '', lead: {}, workers: [{}], steps: [{ id: 's1', worker: 0, dependsOn: [] }], ownerPid: 123, _snapshot: { fingerprint: 'native' } }], context: { 'AGENTS.md': 'Local instructions' } };
  native.runs.push(...['chat-a', 'chat-b'].map(id => ({ meta: { id, goal: id, startedAt: '2026-01-01T00:00:00Z', status: 'done', team: 'replica-team', stepChat: true, teamStepId: 's1' }, output: id })));
  native.stepChats = { 'replica-team': ['chat-a', 'chat-b'].map(runId => ({ stepId: 's1', runId, at: '2026-01-01T00:00:00Z', question: runId })) };
  const replica = structuredClone(native); replica.project = 'different-folder'; replica.host = 'different-host';
  replica.context['AGENTS.md'] = 'Other local instructions';
  replica.stepChats['replica-team'].reverse();
  Object.assign(replica.runs[0].meta, { ownerPid: null, childPid: null, status: 'lost', _sessionSync: { fingerprint: 'replica', updatedAt: '2026-01-01' } });
  replica.runs[0]._snapshot.fingerprint = 'replica';
  Object.assign(replica.teams[0], { status: 'lost', ownerPid: null, error: 'The team was still running when exported from another computer.', _sessionSync: { fingerprint: 'replica' } });
  const a = manager('native-copy', model(), { exportBundle: () => native, importBundle: () => {} });
  const b = manager('replica-copy', model(), { exportBundle: () => replica, importBundle: () => {} });
  enable(a.sync, 'normalized.json'); enable(b.sync, 'normalized.json');
  await a.sync.sync(); await b.sync.sync(); const before = puts();
  native.runs[0]._snapshot.updatedAt = '2026-02-01';
  await a.sync.sync(); await b.sync.sync(); assert.equal(puts(), before);
});

test('accepted listing shapes converge and traversal entries fail closed', async () => {
  const { sync } = manager('listing', model(['listing'])); enable(sync, 'listing.json'); await sync.sync();
  for (const shape of [rows => rows, rows => ({ files: rows.map(name => ({ name })) }), rows => ({ entries: rows.map(path => ({ path })) }), rows => ({ items: rows.map(key => ({ key })) })]) {
    listingShape = shape; await sync.sync();
  }
  listingShape = () => ['listing.json.devices/../outside.json']; const before = puts(); await assert.rejects(sync.sync(), /invalid file key/); assert.equal(puts(), before);
  listingShape = rows => ({ files: rows.map(key => ({ key })) });
});

test('duplicate sync requests coalesce; disabling aborts pending pulls and prevents later publishes', async () => {
  let release, started;
  const began = new Promise(resolve => { started = resolve; });
  const fetchImpl = async (url, options) => {
    started();
    await new Promise((resolve, reject) => { release = resolve; options.signal.addEventListener('abort', () => reject(new Error(password)), { once: true }); });
    return fetch(url, options);
  };
  const { sync } = manager('abort', model(['abort']), { fetchImpl }); enable(sync, 'abort.json');
  const before = puts(), first = sync.sync(), duplicate = sync.sync(); assert.equal(first, duplicate);
  await began; assert.equal(sync.status().busy, true);
  sync.configure({ enabled: false }); release();
  await assert.rejects(first, /cancelled/); assert.equal(puts(), before); assert.equal(sync.status().busy, false); assert.equal(sync.status().error, '');
});

test('endpoint changes cancel an in-flight operation and never forward credentials through redirects', async () => {
  let started;
  const began = new Promise(resolve => { started = resolve; });
  let writes = 0;
  const fetchImpl = (url, options) => {
    assert.equal(options.redirect, 'error'); if (options.method === 'PUT') writes++;
    started(); return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error(masterKey)), { once: true }));
  };
  const { sync } = manager('endpoint-change', model(['endpoint']), { fetchImpl }); enable(sync);
  const pending = sync.sync(); await began;
  sync.configure({ endpoint: endpoint + '/replacement' }); await assert.rejects(pending, /cancelled/); assert.equal(writes, 0);
  for (const url of ['http://example.com/api/store', 'https://user:pass@example.com/api/store', 'https://example.com/?x=1', 'https://example.com/#key', 'https://example.com/\n']) assert.throws(() => sync.configure({ endpoint: url }));
  sync.close();
});

test('download size limits and deadlines fail without exposing response bodies or writing snapshots', async () => {
  const oversized = manager('oversized', model(), { fetchImpl: async () => new Response('{}', { headers: { 'content-length': String(33 * 1024 * 1024) } }) });
  enable(oversized.sync); await assert.rejects(oversized.sync.sync(), /size limit/);
  let writes = 0;
  const timed = manager('deadline', model(), { requestTimeoutMs: 30, fetchImpl: (url, options) => {
    if (options.method === 'PUT') writes++;
    return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error(password)), { once: true }));
  } });
  enable(timed.sync); await assert.rejects(timed.sync.sync(), /cancelled/); assert.equal(writes, 0);
  assert.equal(timed.sync.status().error.includes(password), false);
});

test('profile and sessions-directory changes disable synchronization and discard old credentials', async () => {
  const first = manager('profile-change', model(['private-profile'])); enable(first.sync);
  setProfile({ id: 'another-sync-profile' });
  assert.equal(first.sync.status().enabled, false); assert.equal(first.sync.status().hasCredentials, false);
  const before = calls.length; await first.sync.sync(); assert.equal(calls.length, before);
  enable(first.sync); setConfig({ sessionsDir: path.join(temp, 'other-session-root') });
  assert.equal(first.sync.status().enabled, false); assert.equal(first.sync.status().hasCredentials, false);
  await first.sync.sync(); assert.equal(calls.length, before);
  first.sync.close();
});
