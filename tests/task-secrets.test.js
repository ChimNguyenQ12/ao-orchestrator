import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { test, after } from 'node:test';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-task-secrets-'));
process.env.AO_HOME = path.join(temp, 'home'); process.env.AO_SESSIONS_DIR = ''; process.env.AO_DEPTH = '0';
const { secretRefs, secretsHandoff } = await import('../src/secret-refs.js');
const vault = await import('../src/vault.js');
const { scrubSecrets } = await import('../src/runtime.js');
const { setConfig } = await import('../src/config.js');
const { saveAgent } = await import('../src/agents.js');
const { readRun } = await import('../src/runner.js');
const { startServer } = await import('../src/server.js');
const { runCommands } = await import('../src/commands.js');
setConfig({ session: { auto: false, inject: false } });

const VALUE = 'Fixture-p@ss/with spaces%&"quote';
// The fake agent reads its secret the way the handoff says, then (wrongly) prints it, to prove redaction.
const cli = path.join(temp, 'fixture.cjs');
fs.writeFileSync(cli, `const fs=require('node:fs');const {execSync}=require('node:child_process');let p='';process.stdin.on('data',b=>p+=b);process.stdin.on('end',()=>{
 let out;
 try { const v=execSync('ao-secret demo',{encoding:'utf8'}); const u=execSync('ao-secret demo --user',{encoding:'utf8'}); out='match='+(v===${JSON.stringify(VALUE)})+' user='+u+' leaked='+v; }
 catch(e){ out='ao-secret failed: '+String(e.stderr||e.message).trim(); }
 const at=process.argv.indexOf('--fixture-output');fs.writeFileSync(process.argv[at+1],out);console.log(JSON.stringify({type:'result',result:out}));
});`);
const command = `"${process.execPath}" "${cli}" --fixture-output {outfile}`;
saveAgent({ id: 'claude', name: 'Fixture', cmd: { read: command, write: command, full: command } });
const cwd = path.join(temp, 'project'); fs.mkdirSync(cwd);
const server = startServer({ cwd, port: 0, version: 'test', open: false, autoSession: false });
await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}/api/`;
async function call(route, body, method = body === undefined ? 'GET' : 'POST') {
  const res = await fetch(base + route, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}
async function finish(id) {
  for (const end = Date.now() + 15000; Date.now() < end; await new Promise((r) => setTimeout(r, 30))) { const r = readRun(cwd, id); if (r?.meta.endedAt) return r; }
  throw Error('Fixture timed out');
}
after(async () => {
  await new Promise((r) => server.close(r));
  assert.equal(path.dirname(temp), os.tmpdir()); assert.ok(path.basename(temp).startsWith('ao-task-secrets-'));
  fs.rmSync(temp, { recursive: true, force: true });
});

test('references are parsed by name and the handoff explains ao-secret without any value', () => {
  assert.deepEqual(secretRefs('login {{secret:siem-ro}} then {{ secret:siem-ro }} and {{secret:api.key_2}}', null, ['{{secret:Bad}}']), ['siem-ro', 'api.key_2']);
  const text = secretsHandoff(['siem-ro']);
  assert.match(text, /ao-secret siem-ro/); assert.match(text, /vault is locked/);
});

test('secrets are encrypted, listed without values, redacted, and unusable once the vault is locked', async () => {
  const uid = 'secrets-unit';
  vault.unlock(uid, 'master-fixture');
  await vault.saveSecret(uid, { name: 'demo', value: VALUE, note: 'fixture' });
  await assert.rejects(vault.saveSecret(uid, { name: 'demo', value: 'other' }), /already exists/);
  await assert.rejects(vault.saveSecret(uid, { name: 'Bad Name', value: 'x' }), /Secret name/);
  assert.deepEqual((await vault.savedSecrets(uid)).map((s) => Object.keys(s).sort()), [['createdAt', 'name', 'note', 'updatedAt', 'username']]);
  await vault.saveSecret(uid, { name: 'token-only', value: 'tok-123456' });
  await vault.saveSecret(uid, { name: 'with-user', username: 'super/reader', value: 'pw-123456' });
  assert.deepEqual(vault.secretsWithUser(uid, ['token-only', 'with-user']), ['with-user']);
  await vault.saveSecret(uid, { name: 'with-user', value: 'pw-654321', replace: true });
  assert.equal((await vault.savedSecrets(uid)).find((s) => s.name === 'with-user').username, 'super/reader', 'replacing the password keeps the username');
  await assert.rejects(vault.saveSecret(uid, { name: 'bad-user', username: 'a\nb', value: 'x' }), /Username must be a single line/);
  assert.ok(!fs.readFileSync(path.join(temp, 'home', 'vault', `${uid}.json`), 'utf8').includes(VALUE));
  assert.equal(scrubSecrets(`curl -u u:${VALUE}`), 'curl -u u:[redacted]');

  assert.throws(() => vault.checkSecretNames(uid, ['missing']), /No saved secret named "missing"/);
  vault.setSecretBaseUrl(() => base.replace(/\/api\/$/, '')); // the test server's own address, as the app sets it
  const runDir = path.join(temp, 'unit-run'); fs.mkdirSync(runDir);
  const grant = vault.grantSecrets(uid, ['demo', 'with-user'], runDir);
  assert.ok(fs.existsSync(path.join(grant.bin, process.platform === 'win32' ? 'ao-secret.cmd' : 'ao-secret')));
  const token = new URL(grant.env.AO_SECRET_URL).searchParams.get('token');
  assert.equal(await vault.answerSecret(token, 'demo'), VALUE);
  assert.equal(await vault.answerSecret(token, 'with-user', 'user'), 'super/reader');
  await assert.rejects(vault.answerSecret(token, 'demo', 'user'), /no username saved/);
  assert.equal(scrubSecrets('super/reader'), 'super/reader', 'a username is not redacted like a password');
  await assert.rejects(vault.answerSecret(token, 'other'), /not referenced in this task/);
  vault.lock(uid);
  await assert.rejects(vault.answerSecret(token, 'demo'), /vault is locked/);
  assert.throws(() => vault.checkSecretNames(uid, ['demo']), /vault is locked/i);
  assert.deepEqual(vault.availableSecretNames(uid, ['demo']), []);
  vault.unlock(uid, 'master-fixture');
  assert.equal(await vault.answerSecret(token, 'demo'), VALUE);
  grant.revoke();
  await assert.rejects(vault.answerSecret(token, 'demo'), /has ended/);
});

test('a task reads {{secret:demo}} through ao-secret; the value never reaches the handoff, meta, log or output', async () => {
  assert.equal((await call('vault/unlock', { password: 'master-fixture', create: true })).status, 200);
  const saved = await call('task-secrets', { name: 'demo', username: 'console-user', value: VALUE, note: 'web console' });
  assert.equal(saved.status, 200, JSON.stringify(saved.data)); assert.equal(saved.data.secret.value, undefined);
  const list = await call('task-secrets');
  assert.deepEqual(list.data.secrets.map((s) => s.name), ['demo']); assert.ok(!JSON.stringify(list.data).includes(VALUE));

  const started = await call('runs', { agent: 'claude', goal: 'Log in with {{secret:demo}}', access: 'read' });
  assert.equal(started.status, 200, JSON.stringify(started.data));
  const run = await finish(started.data.id);
  assert.equal(run.meta.status, 'done', run.meta.error);
  assert.match(run.output, /^match=true user=console-user leaked=\[redacted\]$/);
  assert.match(run.handoff, /## Saved secrets/); assert.match(run.handoff, /`demo` \(\{\{secret:demo\}\}\) — username \+ password\/token/);
  assert.match(run.handoff, /ao-secret demo --user/);
  const scan = (dir) => { for (const n of fs.readdirSync(dir)) { const p = path.join(dir, n); if (fs.statSync(p).isDirectory()) scan(p); else assert.ok(!fs.readFileSync(p, 'utf8').includes(VALUE), `${p} contains the secret`); } };
  scan(path.join(cwd, '.ao'));

  // Locking the vault seals every secret: a task that needs one does not start.
  assert.equal((await call('vault/lock', {})).status, 200);
  const refused = await call('runs', { agent: 'claude', goal: 'Again {{secret:demo}}', access: 'read' });
  assert.notEqual(refused.status, 200); assert.match(refused.data.error, /vault is locked/i);
  // A plain question in the same conversation still runs; the old reference is simply not offered.
  const plain = await call(`runs/${started.data.id}/reply`, { goal: 'Plain question' });
  assert.equal(plain.status, 200, JSON.stringify(plain.data));
  const plainRun = await finish(plain.data.id);
  assert.match(plainRun.output, /^ao-secret failed/); assert.doesNotMatch(plainRun.output, /match=/); assert.doesNotMatch(plainRun.handoff, /## Saved secrets/);
});

test('the command gate records and shows a command with its secret redacted, but keeps the real command to run', async () => {
  const { createCommandGate } = await import('../src/command-gate.js');
  const gate = createCommandGate({ baseUrl: () => 'http://127.0.0.1:1' });
  const dir = path.join(temp, 'gated'); fs.mkdirSync(dir);
  const s = gate.open({ dir, runId: 'r1', local: true, hook: false, cwd: dir });
  const shown = gate.request(s.token, { kind: 'local', shell: 'bash', command: `curl -u "u:${VALUE}" https://x` });
  assert.equal(shown.command, 'curl -u "u:[redacted]" https://x');
  assert.ok(!fs.readFileSync(path.join(dir, 'commands.json'), 'utf8').includes(VALUE));
  assert.ok(!JSON.stringify(gate.pending()).includes(VALUE));
  s.close();
});

test('a local command that wraps several ao-ssh calls shows its own result instead of staying "running"', () => {
  const dir = path.join(temp, 'wrapped'); fs.mkdirSync(dir);
  const wrapped = 'ao-ssh web-1 "uptime"; echo ===; ao-ssh web-2 "uptime"';
  const event = (o) => JSON.stringify(o) + '\n';
  fs.writeFileSync(path.join(dir, 'log.txt'),
    event({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: wrapped } }] } }) +
    event({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'up 1 day\n===\nup 2 days' }] } }) +
    event({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'ao-ssh web-1 "df -h"' } }] } }) +
    event({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't3', name: 'PowerShell', input: { command: 'Get-Date' } }] } }) +
    event({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't3', content: 'today' }] } }));
  fs.writeFileSync(path.join(dir, 'commands.json'), JSON.stringify([
    { id: 'l1', kind: 'local', command: wrapped, status: 'approved', decidedBy: 'you' },
    { id: 's1', kind: 'ssh', command: 'uptime', status: 'done', exitCode: 0, stdout: 'up 1 day' },
    { id: 's2', kind: 'ssh', command: 'df -h', status: 'done', exitCode: 0, stdout: '/dev/sda1' },
    { id: 'l2', kind: 'local', command: 'Get-Date', status: 'approved', auto: true },
  ]));
  const rows = runCommands(dir);
  assert.equal(rows.filter((r) => r.status === 'running').length, 0, JSON.stringify(rows));
  assert.equal(rows.find((r) => r.command === wrapped).output, 'up 1 day\n===\nup 2 days');
  assert.equal(rows.find((r) => r.command === 'Get-Date').output, 'today');
  assert.ok(!rows.some((r) => r.command === 'ao-ssh web-1 "df -h"'), 'a plain ao-ssh call is shown by its server row');
});
