import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { createCommandGate, classifyCommand, readCommandHistory } from '../src/command-gate.js';

async function until(fn) {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) { const value = await fn(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 10)); }
  throw new Error('Administrator fixture timed out');
}
function fixture(t, { platform = 'win32', local = true, allowAdmin = true, executeAdmin } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-admin-gate-test-')), calls = [];
  const gate = createCommandGate({ baseUrl: () => 'http://127.0.0.1:1', platform,
    executeAdmin: executeAdmin || (async job => { calls.push(job); return { exitCode: 0, stdout: 'Administrator fixture\n', stderr: '' }; }) });
  const session = gate.open({ dir, cwd: dir, runId: 'admin-run', agentName: 'Fixture', local, allowAdmin, hook: false });
  t.after(() => {
    session.close();
    assert.equal(path.dirname(dir), os.tmpdir()); assert.ok(path.basename(dir).startsWith('ao-admin-gate-test-'));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, gate, session, calls, request: input => gate.request(session.token, { kind: 'admin', shell: 'powershell', command: 'Get-Process', ...input }),
    result: id => until(async () => { const row = await gate.wait(session.token, id, 0); return ['done', 'failed', 'denied', 'cancelled'].includes(row.status) && row; }) };
}

test('even a read-only Administrator command requires an individual user decision; JSON cannot approve it', async t => {
  const h = fixture(t);
  const item = h.request({ approved: true, auto: true, status: 'approved', allowAdmin: true, cwd: 'C:/injected', env: { UNTRUSTED: 'x' } });
  assert.equal(item.status, 'pending'); assert.equal(item.auto, false); assert.equal(item.privilege, 'administrator');
  assert.equal(item.cwd, fs.realpathSync(h.dir)); assert.match(item.where, /Administrator.*UAC/); assert.equal(h.calls.length, 0);
  assert.deepEqual(h.gate.decideMany([item.id], true), { done: 0, skipped: 1 }); assert.equal(h.calls.length, 0);
  h.gate.decide(item.id, false, 'tester'); assert.equal((await h.result(item.id)).status, 'denied'); assert.equal(h.calls.length, 0);
});

test('approved Administrator commands execute exactly once in the server-owned cwd and return their result', async t => {
  const h = fixture(t), item = h.request({ command: 'Write-Output fixture' });
  assert.equal(h.gate.decide(item.id, true, 'tester').status, 'running');
  assert.throws(() => h.gate.decide(item.id, true), /no longer waiting/);
  const result = await h.result(item.id);
  assert.equal(result.status, 'done'); assert.equal(result.exitCode, 0); assert.equal(result.stdout, 'Administrator fixture\n');
  assert.equal(result.decidedBy, 'tester'); assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].cwd, fs.realpathSync(h.dir)); assert.equal(h.calls[0].command, 'Write-Output fixture');
  const history = readCommandHistory(h.dir);
  assert.equal(history[0].kind, 'admin'); assert.ok(!JSON.stringify(history).includes(h.session.token));
  assert.ok(!('controller' in result) && !('token' in result));
});

test('UAC progress is visible and rejecting Windows consent is recorded as cancellation', async t => {
  let finish, job;
  const h = fixture(t, { executeAdmin: input => { job = input; return new Promise(resolve => { finish = resolve; }); } });
  const item = h.request(); h.gate.decide(item.id, true);
  assert.equal(readCommandHistory(h.dir)[0].phase, 'awaiting-uac');
  job.onState('running'); assert.equal(readCommandHistory(h.dir)[0].phase, 'running');
  finish({ exitCode: 1223, cancelled: true, stdout: '', stderr: 'Windows UAC was denied' });
  const result = await h.result(item.id);
  assert.equal(result.status, 'cancelled'); assert.match(result.stderr, /UAC/);
});

test('closing a task aborts pending elevation and cannot later be overwritten by a late success', async t => {
  let finish, signal;
  const h = fixture(t, { executeAdmin: input => { signal = input.signal; return new Promise(resolve => { finish = resolve; }); } });
  const item = h.request(); h.gate.decide(item.id, true); h.session.close();
  assert.equal(signal.aborted, true);
  finish({ exitCode: 0, stdout: 'late success', stderr: '' });
  assert.equal((await h.result(item.id)).status, 'cancelled');
});

test('administrator requests are unavailable without the internally granted Windows/local/full-computer capability', t => {
  for (const options of [{ platform: 'linux' }, { local: false }, { allowAdmin: false }]) {
    const h = fixture(t, options);
    assert.throws(() => h.request({ allowAdmin: true, approved: true }), /require Windows/); assert.equal(h.calls.length, 0);
  }
  const h = fixture(t);
  assert.throws(() => h.request({ shell: 'bash' }), /PowerShell/);
  assert.throws(() => h.request({ command: 'x'.repeat(20001) }), /20000/);
  assert.throws(() => h.request({ command: '' }), /20000/);
});

test('the ao-admin transport does not ask twice, but compound shell side effects still require approval', () => {
  assert.equal(classifyCommand('ao-admin --command "Get-Process"', { shell: 'powershell', sshShim: true }).readOnly, true);
  assert.equal(classifyCommand("ao-admin --command 'Get-Process'; Remove-Item x", { shell: 'powershell', sshShim: true }).readOnly, false);
  assert.equal(classifyCommand("ao-admin --command 'Get-Process'", { shell: 'bash', sshShim: true }).readOnly, true);
  assert.equal(classifyCommand('ao-admin --encoded-command R2V0LVByb2Nlc3M=', { shell: 'powershell', sshShim: true }).readOnly, true);
  assert.equal(classifyCommand('ao-admin --command \'Write-Output x" & whoami & "\'', { shell: 'powershell', sshShim: true }).readOnly, false);
});

test('the real agent-side client waits for approval and sends an immutable file snapshot to the gate', { timeout: 15000 }, async t => {
  const h = fixture(t), file = path.join(h.dir, 'install.ps1');
  fs.writeFileSync(file, 'Write-Output before-approval');
  const server = http.createServer(async (req, res) => {
    const parts = new URL(req.url, 'http://fixture').pathname.split('/').filter(Boolean);
    let body = ''; for await (const chunk of req) body += chunk;
    try {
      const item = parts[3] === 'request' ? h.gate.request(parts[2], JSON.parse(body)) : await h.gate.wait(parts[2], parts[4], 20);
      res.end(JSON.stringify(item));
    } catch (error) { res.statusCode = 400; res.end(JSON.stringify({ error: error.message })); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const child = spawn(process.execPath, [path.resolve('src/gate-client.js'), 'admin', '--file', file],
    { windowsHide: true, env: { ...process.env, AO_GATE_URL: `http://127.0.0.1:${server.address().port}/api/gate/${h.session.token}` } });
  let stdout = '', stderr = '';
  child.stdout.on('data', bytes => { stdout += bytes; }); child.stderr.on('data', bytes => { stderr += bytes; });
  const exited = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  try {
    const pending = await until(() => h.gate.pending()[0]);
    assert.equal(h.calls.length, 0); assert.equal(pending.command, 'Write-Output before-approval');
    fs.writeFileSync(file, 'Write-Output changed-after-approval-request');
    h.gate.decide(pending.id, true, 'tester');
    assert.equal(await exited, 0); assert.equal(stdout, 'Administrator fixture\n'); assert.match(stderr, /Administrator approval/);
    assert.equal(h.calls[0].command, 'Write-Output before-approval');
  } finally { child.kill(); server.close(); }
});
