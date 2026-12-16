import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { test, after } from 'node:test';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-session-agents-'));
process.env.AO_HOME = path.join(temp, 'home'); process.env.AO_SESSIONS_DIR = ''; process.env.AO_DEPTH = '0';
const { setConfig } = await import('../src/config.js');
const { saveAgent, setPolicy } = await import('../src/agents.js');
const { readRun } = await import('../src/runner.js');
const { prepareHosts, answerAskpass, unlock, saveHost } = await import('../src/vault.js');
const { currentUser } = await import('../src/auth.js');
const { startServer } = await import('../src/server.js');
setConfig({ session: { auto: false, inject: false } });
const cwd = path.join(temp, 'project'); fs.mkdirSync(cwd);
const remoteRoot = path.join(temp, 'remote'); fs.mkdirSync(remoteRoot);
const fakeSsh = path.join(temp, 'fake-ssh.cjs');
// This SSH fixture reads the actual generated config and modifies only a simulated remote tree.
fs.writeFileSync(fakeSsh, `
const fs=require('fs'),path=require('path');
const config=fs.readFileSync(process.argv[2],'utf8'),host=/HostName (\\S+)/.exec(config)[1];
const dir=path.join(${JSON.stringify(remoteRoot)},host);fs.mkdirSync(dir,{recursive:true});
fs.writeFileSync(path.join(dir,'changed.txt'),'changed by fixture SSH');console.log('Remote change on '+host);
`);
const cli = path.join(temp, 'agent.cjs');
fs.writeFileSync(cli, `
const fs=require('fs'),cp=require('child_process');let packet='';
process.stdin.on('data',b=>packet+=b);process.stdin.on('end',()=>{
 const config=/ssh -F "([^"]+)"/.exec(packet)?.[1];
 const plan=packet.includes('## PLAN ONLY'),read=packet.includes('- Access: READ-ONLY');
 setTimeout(()=>{
   let output=plan?'Plan: change the fixture remote file':read?'Discussion without remote commands':cp.spawnSync(process.execPath,[${JSON.stringify(fakeSsh)},config],{encoding:'utf8'}).stdout;
   fs.writeFileSync(process.argv[2],output);console.log(output);
 },packet.includes('SLOW')?5000:160);
});`);
const command = `node "${cli}" {outfile}`;
for (const id of ['fixture', 'fixture2']) saveAgent({ id, name: id, cmd: { read: command, write: command, full: command } });
const workers = [];
const terminalSpawn = (config, message, exit) => {
  const worker = { config, message, exit, send() {}, close() { exit(0); } }; workers.push(worker);
  queueMicrotask(() => message({ type: 'ready' })); return worker;
};
const server = startServer({ cwd, port: 0, version: 'test', open: false, autoSession: false, terminalSpawn, sshDiscovery: () => ({ hosts: [] }) });
await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}/api/`;
async function api(url, body, method) {
  const res = await fetch(base + url, { method: method || (body === undefined ? 'GET' : 'POST'), headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: await res.json() };
}
async function open(host) { return (await api('ssh/open', { host, user: 'ops', port: '2222' })).data.session; }
const route = (s) => `ssh/sessions/${s.id}/agent`;
async function until(fn) {
  const end = Date.now() + 15_000;
  while (Date.now() < end) { const value = await fn(); if (value) return value; await new Promise((r) => setTimeout(r, 30)); }
  throw new Error('Timed out waiting for session agent');
}
const finished = (s) => until(async () => { const { data } = await api(route(s)); return data.turns?.length && !data.busy && data; });
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  assert.equal(path.dirname(path.resolve(temp)), path.resolve(os.tmpdir()));
  assert.ok(path.basename(temp).startsWith('ao-session-agents-')); fs.rmSync(temp, { recursive: true, force: true });
});

test('CLI agents run concurrently in separate SSH sessions and change only their assigned simulated servers', async () => {
  const [a, b] = await Promise.all([open('a.invalid'), open('b.invalid')]);
  const [ra, rb] = await Promise.all([
    api(route(a), { agent: 'fixture', question: 'Change remote A', mode: 'act', hosts: [{ host: 'UNTRUSTED' }], cwd: 'UNTRUSTED', ssh: { configFile: 'UNTRUSTED' }, approved: true }),
    api(route(b), { agent: 'fixture2', question: 'Change remote B', mode: 'act' }),
  ]);
  assert.equal(ra.status, 200, ra.data.error); assert.equal(rb.status, 200, rb.data.error);
  const ma = readRun(cwd, ra.data.runId), mb = readRun(cwd, rb.data.runId);
  assert.equal(ma.meta.sshSession.id, a.id); assert.equal(mb.meta.sshSession.id, b.id);
  assert.equal(ma.meta.ssh.hosts[0].host, 'a.invalid'); assert.equal(mb.meta.ssh.hosts[0].host, 'b.invalid');
  assert.notEqual(ma.meta.workdir, cwd); assert.notEqual(ma.meta.workdir, mb.meta.workdir);
  assert.equal(ma.meta.cwd, cwd); assert.doesNotMatch(ma.handoff, /UNTRUSTED|b\.invalid/);
  const [sa, sb] = await Promise.all([finished(a), finished(b)]);
  assert.match(sa.turns[0].output, /a\.invalid/); assert.match(sb.turns[0].output, /b\.invalid/);
  assert.ok(fs.existsSync(path.join(remoteRoot, 'a.invalid', 'changed.txt'))); assert.ok(fs.existsSync(path.join(remoteRoot, 'b.invalid', 'changed.txt')));
  // Without a chosen mode, a fresh session agent asks before system-changing commands. A CLI that has no way
  // to ask first is refused with a clear message instead of running unchecked.
  const [c] = await Promise.all([open('c.invalid')]);
  const guarded = await api(route(c), { agent: 'fixture', question: 'Look around' });
  assert.equal(guarded.status, 400); assert.match(guarded.data.error, /cannot ask before each command.*Auto/);
  assert.equal((await api(`runs/${ra.data.runId}/reply`, { goal: 'Wrong conversation' })).status, 400);
  assert.equal((await api(`runs/${ra.data.runId}/settings`, {})).status, 400);
  const taskList = (await api('state')).data.runs; assert.ok(!taskList.some((r) => r.id === ra.data.runId));
  assert.equal((await api(route(a), { agent: 'fixture2', model: 'fixture-model', question: 'Follow-up on A', mode: 'discuss' })).status, 200);
  const continued = await finished(a), follow = readRun(cwd, continued.runId);
  assert.equal(follow.meta.continues, ra.data.runId); assert.equal(follow.meta.agent, 'fixture2'); assert.equal(follow.meta.model, 'fixture-model');
  assert.match(follow.handoff, /Change remote A/); assert.equal((await api(route(b))).data.turns.length, 1);
});

test('plan approval is session-bound, cannot be granted through JSON, and executes once', async () => {
  const [a, b] = await Promise.all([open('plan.invalid'), open('other-plan.invalid')]);
  const started = await api(route(a), { agent: 'fixture', question: 'Plan the remote change', mode: 'plan', approved: true, internalApproval: true });
  const plan = await finished(a); assert.equal(plan.awaitingApproval, true);
  assert.ok(!fs.existsSync(path.join(remoteRoot, 'plan.invalid', 'changed.txt')));
  assert.equal((await api(route(a), { question: 'Another message' })).status, 400);
  assert.equal((await api(route(b) + '/approve', { runId: started.data.runId })).status, 400);
  assert.equal((await api(`runs/${started.data.runId}/approve`, {})).status, 400);
  const approved = await api(route(a) + '/approve', { runId: started.data.runId });
  assert.equal(approved.status, 200, approved.data.error);
  assert.equal((await api(route(a) + '/approve', { runId: started.data.runId })).status, 400);
  const result = await finished(a), run = readRun(cwd, result.runId);
  assert.equal(run.meta.sshSession.id, a.id); assert.equal(run.meta.policy.ranAs, 'full');
  assert.notEqual(run.meta.workdir, cwd); assert.ok(fs.existsSync(path.join(remoteRoot, 'plan.invalid', 'changed.txt')));
  const reset = (await api(route(a), undefined, 'DELETE')).data;
  assert.equal(reset.turns.length, 0); assert.equal(reset.settings.agent, 'fixture'); assert.equal(reset.settings.mode, 'plan');
});

test('terminal OSC 7 reports a remote working directory across output chunks', async () => {
  const a = await open('directory.invalid'), worker = workers.at(-1);
  worker.message({ type: 'data', data: '\x1b]7;file://directory.invalid/srv/app%20' });
  worker.message({ type: 'data', data: "files/it's-here\x1b\\" });
  assert.equal((await api(route(a))).data.directory, "/srv/app files/it's-here");
  const result = await api(route(a), { agent: 'fixture', question: 'Explain this folder', mode: 'discuss' });
  const run = readRun(cwd, result.data.runId);
  assert.equal(run.meta.sshSession.directory, "/srv/app files/it's-here");
  assert.ok(run.handoff.includes("cd -- '/srv/app files/it'\\''s-here' &&"));
  await finished(a);
});

test('stop, terminal disconnect and closing a session cancel its agent without affecting another session', async () => {
  const [a, b] = await Promise.all([open('cancel.invalid'), open('keep.invalid')]);
  const slow = await api(route(a), { agent: 'fixture', question: 'SLOW change', mode: 'act' });
  assert.equal((await api(route(a), { question: 'Duplicate' })).status, 400);
  assert.equal((await api(route(a), undefined, 'DELETE')).status, 400);
  await api(route(b), { agent: 'fixture', question: 'Continue independently', mode: 'act' });
  assert.equal((await api(route(a) + '/stop', { runId: slow.data.runId })).status, 200);
  await until(() => readRun(cwd, slow.data.runId).meta.status === 'cancelled');
  assert.equal((await finished(b)).turns[0].status, 'done');
  const again = await api(route(a), { question: 'SLOW another change', mode: 'act' });
  assert.equal((await api(`ssh/sessions/${a.id}`, undefined, 'DELETE')).status, 200);
  await until(() => readRun(cwd, again.data.runId).meta.status === 'cancelled');
  assert.equal((await api(route(a))).status, 400);
  const local = await open('local-fallback.invalid'), worker = workers.at(-1);
  const running = await api(route(local), { agent: 'fixture', question: 'SLOW before disconnect', mode: 'act' });
  worker.message({ type: 'exit', exitCode: 0 });
  await until(() => readRun(cwd, running.data.runId).meta.status === 'cancelled');
  assert.equal((await api(route(local))).data.available, false);
  assert.equal((await api(route(local), { question: 'Cannot use local fallback' })).status, 400);
});

test('session passwords stay out of metadata, work only for the exact target and can be revoked', async () => {
  const uid = currentUser().id;
  const ssh = await prepareHosts(uid, [{ host: 'password.invalid', user: 'ops', port: '2222' }], base, { password: 'SESSION_FIXTURE_SECRET', exactTarget: true });
  const token = new URL(ssh.env.AO_ASKPASS_URL).searchParams.get('token');
  assert.equal(answerAskpass(token, "ops@password.invalid's password:"), 'SESSION_FIXTURE_SECRET');
  assert.equal(answerAskpass(token, "ops@other.invalid's password:"), '');
  assert.ok(!JSON.stringify(ssh.hosts).includes('SESSION_FIXTURE_SECRET')); assert.ok(!fs.readFileSync(ssh.configFile, 'utf8').includes('SESSION_FIXTURE_SECRET'));
  assert.match(fs.readFileSync(ssh.configFile, 'utf8'), /BatchMode no/); ssh.revoke();
  assert.equal(answerAskpass(token, "ops@password.invalid's password:"), '');
  unlock(uid, 'fixture-vault-password');
  await saveHost(uid, { name: 'alias', host: 'changed.invalid', user: 'other', password: 'UNRELATED_FIXTURE_SECRET' });
  const exact = await prepareHosts(uid, [{ name: 'alias', host: 'original.invalid', user: 'ops' }], base, { exactTarget: true });
  assert.equal(exact.hosts[0].host, 'original.invalid'); assert.equal(exact.hosts[0].user, 'ops'); assert.equal(exact.env.AO_ASKPASS_URL, undefined);
  const a = await open('session-password.invalid'); server.terminals.setSecret(uid, a.id, 'SESSION_FIXTURE_SECRET');
  const run = await api(route(a), { agent: 'fixture', question: 'Use the session login', mode: 'discuss' });
  const meta = readRun(cwd, run.data.runId).meta;
  assert.equal(meta.ssh.hosts[0].hasSecret, true);
  assert.ok(!JSON.stringify(meta).includes('SESSION_FIXTURE_SECRET')); await finished(a);
});

test('agent limits and malformed session requests fail before starting a run', async () => {
  const a = await open('limits.invalid'); setPolicy('fixture', { access: 'read', rules: [] });
  assert.equal((await api(route(a), { agent: 'fixture', question: 'Cannot get shell access' })).status, 400);
  assert.equal((await api(route(a), { agent: 'fixture', question: 'Discussion', mode: 'discuss', directory: 'relative' })).status, 400);
  assert.equal((await api(route(a))).data.turns.length, 0);
  setPolicy('fixture', { access: '', rules: [] });
  assert.equal((await api('ssh/sessions/00000000-0000-0000-0000-000000000000/agent', { agent: 'fixture', question: 'Unknown session' })).status, 400);
});

test('removed local-model endpoints are unavailable and cannot delete an SSH session', async () => {
  const a = await open('subscription-only.invalid');
  assert.equal((await api('assistant')).status, 404);
  assert.equal((await api('assistant/config', { model: 'removed' })).status, 404);
  assert.equal((await api(`ssh/sessions/${a.id}/assistant`, { question: 'Use a local model' })).status, 404);
  assert.equal((await api(`ssh/sessions/${a.id}/assistant`, undefined, 'DELETE')).status, 404);
  assert.equal((await api(route(a))).status, 200);
});

test('model choices endpoint returns the configured agent default without an inference request', async () => {
  const { setModel } = await import('../src/agents.js');
  setModel('fixture', 'configured-fixture-model');
  try {
    const choices = await api('agents/fixture/models');
    assert.equal(choices.status, 200); assert.equal(choices.data.defaultModel, 'configured-fixture-model');
    assert.ok(choices.data.models.some(m => m.id === 'configured-fixture-model'));
    assert.equal((await api('agents/missing-agent/models')).status, 404);
  } finally { setModel('fixture', ''); }
});

test('reasoning selection reaches the CLI, persists on follow-ups and approval, and Default removes the override', async () => {
  // Override every Codex command with the local fixture; no real Codex account is used.
  saveAgent({ id: 'codex', name: 'Codex fixture', cmd: { read: command, write: command, full: command } });
  const a = await open('reasoning.invalid');
  const first = await api(route(a), { agent: 'codex', question: 'Discuss with high reasoning', mode: 'discuss', reasoningEffort: 'high' });
  assert.equal(first.status, 200, first.data.error); await finished(a);
  const run = readRun(cwd, first.data.runId);
  assert.match(run.meta.command, /-c model_reasoning_effort=high/); assert.equal(run.meta.reasoningEffort, 'high');
  assert.equal(run.meta.request.reasoningEffort, 'high'); assert.equal((await api(route(a))).data.settings.reasoningEffort, 'high');
  const follow = await api(route(a), { question: 'Continue without changing the level' }); await finished(a);
  assert.match(readRun(cwd, follow.data.runId).meta.command, /model_reasoning_effort=high/);
  const plan = await api(route(a), { question: 'Make a plan', mode: 'plan', reasoningEffort: 'medium', approved: true }); await finished(a);
  const approved = await api(route(a) + '/approve', { runId: plan.data.runId }); await finished(a);
  assert.equal(approved.status, 200, approved.data.error);
  assert.match(readRun(cwd, approved.data.runId).meta.command, /model_reasoning_effort=medium/);
  const defaults = await api(route(a), { question: 'Use the CLI default', mode: 'discuss', reasoningEffort: '' }); await finished(a);
  assert.doesNotMatch(readRun(cwd, defaults.data.runId).meta.command, /model_reasoning_effort=/);
  assert.equal((await api(route(a))).data.settings.reasoningEffort, '');
  assert.equal((await api(route(a), { question: 'Invalid input', reasoningEffort: 'high;anything' })).status, 400);
  assert.equal((await api(route(a), { agent: 'fixture', question: 'Unsupported agent', reasoningEffort: 'high' })).status, 400);
});

test('sudo mode routes server commands through the gate as root and keeps every sudo password out of the run', async () => {
  const uid = currentUser().id;
  // Earlier tests used up the terminal limit; their sessions are finished.
  for (const s of server.terminals.list(uid)) server.terminals.remove(uid, s.id);
  const a = await open('sudo.invalid'); server.terminals.setSecret(uid, a.id, 'LOGIN_FIXTURE_SECRET');
  const saved = await api(route(a) + '/sudo-password', { password: 'SUDO_FIXTURE_SECRET' });
  assert.equal(saved.status, 200, saved.data.error); assert.equal(saved.data.sudoPasswordSet, true);
  assert.ok(!JSON.stringify(saved.data).includes('SUDO_FIXTURE_SECRET'), 'the password is never returned');
  assert.equal((await api(route(a), { agent: 'fixture', question: 'x', mode: 'act', sudo: 'yes' })).status, 400, 'sudo must be a boolean');
  const run = await api(route(a), { agent: 'fixture', question: 'Restart the service as root', mode: 'act', sudo: true });
  assert.equal(run.status, 200, run.data.error);
  const r = readRun(cwd, run.data.runId);
  assert.equal(r.meta.sudo, true); assert.equal(r.meta.ssh.configFile, '', 'the agent gets the gate, not the SSH config');
  assert.match(r.handoff, /ao-ssh <alias>/); assert.match(r.handoff, /Sudo mode is on/); assert.match(r.handoff, /cd ~ops/);
  for (const text of [JSON.stringify(r.meta), r.handoff]) assert.ok(!/SUDO_FIXTURE_SECRET|LOGIN_FIXTURE_SECRET/.test(text));
  const state = await finished(a);
  assert.equal(state.settings.sudo, true); assert.equal(state.turns[0].asRoot, true);
  const cleared = await api(route(a) + '/sudo-password', { password: '' });
  assert.equal(cleared.data.sudoPasswordSet, false);
  const plain = await api(route(a), { agent: 'fixture', question: 'Without sudo', mode: 'act', sudo: false });
  const p = readRun(cwd, plain.data.runId); assert.equal(p.meta.sudo, undefined); assert.match(p.handoff, /ssh -F "/); await finished(a);
});

test('the terminal agent takes pasted images, read-only reference folders and earlier tasks; nothing else becomes readable', async () => {
  const s = await open('refs.invalid');
  // A pasted image goes through the attachments API, which keeps it inside the project's .ao/attachments.
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000201a5d3f06a0000000049454e44ae426082', 'hex');
  const img = (await api('attachments', { name: 'screen.png', data: 'data:image/png;base64,' + png.toString('base64') })).data;
  assert.match(img.path, /^\.ao\/attachments\/.+\/screen\.png$/);
  const docs = path.join(temp, 'runbooks'); fs.mkdirSync(docs);
  const folder = (await api('workspaces', { path: docs })).data.workspace;
  // Files outside .ao/attachments and unknown folders are refused before anything starts.
  for (const bad of [['../outside.png'], ['package.json'], [path.join(temp, 'home', 'x.png')]]) {
    const r = await api(route(s), { agent: 'fixture', question: 'Look', mode: 'discuss', attachments: bad });
    assert.equal(r.status, 400, JSON.stringify(bad)); assert.match(r.data.error, /Attach files|not found/);
  }
  const r = await api(route(s), { agent: 'fixture', question: 'What is wrong in this screenshot?', mode: 'discuss',
    attachments: [img.path], workspaces: [{ id: folder.id, write: true }, { id: 'missing-folder' }], syncFrom: ['run:20260101-000000-claude-abcd', 'bad key'] });
  assert.equal(r.status, 200, r.data.error);
  const run = readRun(cwd, r.data.runId);
  assert.match(run.meta.request.goal, /What is wrong in this screenshot\?\n\nAttached files — saved in the project; open them from disk \(images included\):\n- `\.ao\/attachments\/.+\/screen\.png` \(\d+ B\)/);
  assert.deepEqual(run.meta.request.files, [path.join(cwd, img.path)]);
  const ws = run.meta.request.workspaces;
  assert.deepEqual(ws.map((w) => [w.id, w.write]), [[folder.id, false], ['attachments', false]], 'folders are read-only; unknown ones are dropped');
  assert.equal(ws[1].path, path.join(cwd, '.ao', 'attachments'));
  assert.deepEqual(run.meta.request.syncFrom, ['run:20260101-000000-claude-abcd']);
  assert.match(run.handoff, /runbooks/); assert.match(run.handoff, /READ-ONLY/);
  const state = await finished(s);
  assert.deepEqual(state.turns[0].folders, [folder.label]); assert.equal(state.turns[0].readFirst.length, 1);
  // A message may be only an image.
  const only = await api(route(s), { agent: 'fixture', question: '', mode: 'discuss', attachments: [img.path] });
  assert.equal(only.status, 200, only.data.error);
  assert.match(readRun(cwd, only.data.runId).meta.request.goal, /^Please look at the attached files\./);
  await finished(s);
});

test('a dropped SSH connection keeps the agent conversation; ↻ Reconnect continues it in the new session', async () => {
  const s = await open('flaky.invalid'), worker = workers.at(-1);
  const first = await api(route(s), { agent: 'fixture', question: 'Inspect before the network drops', mode: 'act' });
  assert.equal(first.status, 200, first.data.error);
  // The network drops while the agent works: ssh exits 255. The turn is not cancelled and stays in the panel.
  worker.message({ type: 'data', data: 'client_loop: send disconnect: Connection reset\r\n' });
  worker.message({ type: 'exit', exitCode: 255 });
  await until(() => readRun(cwd, first.data.runId).meta.status === 'done');
  const kept = (await api(route(s))).data;
  assert.equal(kept.available, false); assert.equal(kept.turns.length, 1); assert.equal(kept.turns[0].status, 'done');
  // ↻ Reconnect opens a new session from the old pane: the conversation moves there and continues.
  const again = (await api('ssh/open', { host: 'flaky.invalid', user: 'ops', port: '2222', from: s.id })).data.session;
  const moved = (await api(route(again))).data;
  assert.deepEqual(moved.turns.map((t) => t.id), [first.data.runId]);
  assert.equal((await api(route(s))).data.turns.length, 0, 'the old pane no longer holds it');
  const next = await api(route(again), { question: 'Carry on', mode: 'discuss' });
  assert.equal(next.status, 200, next.data.error);
  assert.equal(readRun(cwd, next.data.runId).meta.continues, first.data.runId);
  await finished(again);
  // A duplicate of a live pane starts its own conversation.
  const dup = (await api('ssh/open', { host: 'flaky.invalid', user: 'ops', port: '2222', from: again.id })).data.session;
  assert.equal((await api(route(dup))).data.turns.length, 0);
  assert.equal((await api(route(again))).data.turns.length, 2);
});
