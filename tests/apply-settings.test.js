import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { test, after } from 'node:test';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-apply-settings-'));
process.env.AO_HOME = path.join(temp, 'home');
process.env.AO_DEPTH = '0'; process.env.AO_SESSIONS_DIR = '';
const { setConfig } = await import('../src/config.js');
const { saveAgent } = await import('../src/agents.js');
const { readRun, runsDir, listRuns } = await import('../src/runner.js');
const { startServer } = await import('../src/server.js');
setConfig({ session: { auto: false, inject: false } });
const cwd = path.join(temp, 'project'); fs.mkdirSync(cwd);
const cli = path.join(temp, 'fixture.cjs');
fs.writeFileSync(cli, `const fs=require('node:fs');let p='';process.stdin.on('data',b=>p+=b);process.stdin.on('end',()=>{
 const goal=(p.split('## Goal\\n')[1]||'').split('\\n\\n## ')[0];
 const planning=p.includes('Plan how a team of AI worker agents');
 const output=planning?JSON.stringify({summary:'Fixture',subtasks:[
 {id:'s1',title:'Finished work',goal:'QUICK-FIXTURE',worker:'W1',access:'write',depends_on:[]},
 {id:'s2',title:'Continue work',goal:'SLOW-FIXTURE',worker:'W1',access:'write',depends_on:['s1']},
 {id:'s3',title:'Review',goal:'QUICK-FIXTURE',worker:'W1',access:'read',depends_on:['s2']}]}):'Fixture complete';
 const index=process.argv.indexOf('--fixture-output');
 console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'Fixture started'}}));
 const delay=!planning && goal.includes('SLOW-FIXTURE') && !goal.includes('Continue this task from where you stopped')?1200:p.includes('REPEAT-APPLY-ORIGINAL')?500:30;
 setTimeout(()=>{fs.writeFileSync(process.argv[index+1],output);console.log(JSON.stringify({type:'result',result:output}));},delay);
});`);
const command = `"${process.execPath}" "${cli}" --fixture-output {outfile}`;
// Keep the real Claude adapter's permission/model/effort flags, but execute only
// this local fake CLI. No real agent, Telegram or SSH account is contacted.
saveAgent({ id: 'claude', name: 'Fixture', cmd: { read: command, write: command, full: command } });
const server = startServer({ cwd, port: 0, version: 'test', open: false, autoSession: false, sshDiscovery: () => ({ hosts: [] }) });
await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}/api/`;
async function request(route, body) {
  const response = await fetch(base + route, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: response.status, data: await response.json() };
}
async function api(route, body) { const r = await request(route, body); assert.equal(r.status, 200, JSON.stringify(r.data)); return r.data; }
async function until(route, check) {
  for (const end = Date.now() + 20_000; Date.now() < end;) {
    const data = await api(route); if (check(data)) return data;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  throw new Error('Timed out: ' + route);
}
const finish = id => until('runs/' + id, r => !!r.meta.endedAt);
after(async () => {
  await new Promise(resolve => server.close(resolve));
  assert.equal(path.dirname(temp), os.tmpdir()); assert.ok(path.basename(temp).startsWith('ao-apply-settings-'));
  fs.rmSync(temp, { recursive: true, force: true });
});

test('Apply now restarts a single current turn with model, reasoning, permission and folders, preserving the original question', async () => {
  const folder = path.join(temp, 'reference'); fs.mkdirSync(folder);
  const workspace = (await api('workspaces', { label: 'Reference', path: folder, write: true })).workspace;
  const original = await api('runs', { agent: 'claude', model: 'old-model', access: 'read', goal: 'SLOW-FIXTURE original question', memory: false });
  const applied = await api(`runs/${original.id}/settings/apply`, { model: 'new-model', reasoningEffort: 'high', access: 'write',
    rules: ['noGit'], workspaces: [{ id: workspace.id, write: true }], timeoutMin: 1, role: 'lead', approved: true, cwd: 'UNTRUSTED' });
  assert.equal(applied.applied, true); assert.notEqual(applied.id, original.id);
  const result = await finish(applied.id), old = readRun(cwd, original.id);
  assert.equal(old.meta.status, 'paused');
  assert.equal(result.meta.resumeOf, original.id); assert.equal(result.meta.continues, original.id);
  assert.equal(result.meta.model, 'new-model'); assert.equal(result.meta.reasoningEffort, 'high');
  assert.equal(result.meta.policy.access, 'write'); assert.equal(result.meta.policy.ranAs, 'write');
  assert.equal(result.meta.role, 'worker'); assert.equal(result.meta.cwd, cwd);
  assert.equal(result.meta.workspaces[0].write, true); assert.equal(result.meta.workspaces[0].path, folder);
  assert.match(result.meta.command, /new-model/); assert.match(result.meta.command, /--effort high/);
  assert.match(result.handoff, /SLOW-FIXTURE original question/);
  const conversation = await api(`runs/${applied.id}/conversation`);
  assert.equal(conversation.turns.length, 1); assert.equal(conversation.turns[0].question, 'SLOW-FIXTURE original question');
});

test('invalid settings leave a working run and its saved configuration untouched', async () => {
  const first = await api('runs', { agent: 'claude', goal: 'SLOW-FIXTURE validate first', access: 'write' });
  const invalid = await request(`runs/${first.id}/settings/apply`, { reasoningEffort: 'invalid' });
  assert.equal(invalid.status, 400);
  assert.equal(fs.existsSync(path.join(runsDir(cwd), first.id, 'paused')), false);
  assert.equal((await api(`runs/${first.id}/settings`)).access, 'write');
  assert.equal((await finish(first.id)).meta.status, 'done');
  const finished = await api(`runs/${first.id}/settings/apply`, { model: 'saved-for-next' });
  assert.equal(finished.applied, false); assert.equal(finished.id, first.id);
});

test('repeated Apply with one recent turn retains the original request independently of replay history', async () => {
  const original = 'SLOW-FIXTURE REPEAT-APPLY-ORIGINAL create the actual project';
  const first = await api('runs', { agent: 'claude', goal: original, access: 'read', contextMode: 'recent', historyTurns: 1 });
  const next = await api(`runs/${first.id}/settings/apply`, { model: 'second-model' });
  const again = await api(`runs/${next.id}/settings/apply`, { model: 'third-model' });
  assert.equal(again.applied, true);
  const result = await finish(again.id);
  assert.match(result.handoff, /Original request for this turn/);
  assert.ok(result.handoff.includes(original));
  assert.equal(result.meta.model, 'third-model');
  assert.equal((await api(`runs/${again.id}/conversation`)).turns.length, 1);
});

test('concurrent Apply calls do not start duplicate agents; lowering permissions reaches the resumed run', async () => {
  const first = await api('runs', { agent: 'claude', goal: 'SLOW-FIXTURE concurrent', access: 'full' });
  const before = listRuns(cwd, 1000).length;
  const one = request(`runs/${first.id}/settings/apply`, { access: 'read', model: 'lowered' });
  const two = request(`runs/${first.id}/settings/apply`, { access: 'write', model: 'duplicate' });
  const responses = await Promise.all([one, two]);
  assert.equal(responses.filter(x => x.status === 200).length, 1);
  assert.match(responses.find(x => x.status === 400).data.error, /being applied/);
  const next = await finish(responses.find(x => x.status === 200).data.id);
  assert.equal(next.meta.policy.access, 'read'); assert.equal(next.meta.policy.ranAs, 'read');
  assert.equal(listRuns(cwd, 1000).length, before + 1);
});

test('Apply now cannot bypass fresh plan approval with JSON grants', async () => {
  const first = await api('runs', { agent: 'claude', goal: 'SLOW-FIXTURE approval', access: 'read' });
  const applied = await api(`runs/${first.id}/settings/apply`, { access: 'full', rules: ['ask', 'askCmd'], approved: true, planOnly: false });
  const plan = await finish(applied.id);
  assert.equal(plan.meta.policy.access, 'full'); assert.equal(plan.meta.policy.ranAs, 'read');
  assert.equal(plan.meta.awaitingApproval, true);
  assert.equal((await request(`runs/${applied.id}/settings/apply`, { access: 'full' })).status, 400);
});

test('unsupported command approval adapters are rejected before pausing', async () => {
  saveAgent({ id: 'custom-fixture', name: 'Custom fixture', cmd: { read: command, write: command, full: command } });
  const first = await api('runs', { agent: 'custom-fixture', goal: 'SLOW-FIXTURE adapter', access: 'read' });
  const invalid = await request(`runs/${first.id}/settings/apply`, { access: 'full', rules: ['askCmd'] });
  assert.equal(invalid.status, 400); assert.match(invalid.data.error, /cannot ask before each command/);
  assert.equal(fs.existsSync(path.join(runsDir(cwd), first.id, 'paused')), false);
  assert.equal((await api(`runs/${first.id}/settings`)).access, 'read');
  assert.equal((await finish(first.id)).meta.status, 'done');
});

test('Stop while Apply is waiting prevents a replacement agent and wins over the pause marker', async () => {
  const first = await api('runs', { agent: 'claude', goal: 'SLOW-FIXTURE stop during apply', access: 'read' });
  const applying = request(`runs/${first.id}/settings/apply`, { access: 'write' });
  await until('runs/' + first.id, () => fs.existsSync(path.join(runsDir(cwd), first.id, 'paused')));
  const count = listRuns(cwd, 1000).length;
  await api(`runs/${first.id}/cancel`, {});
  const result = await applying;
  assert.equal(result.status, 400); assert.match(result.data.error, /cancelled/);
  assert.equal((await finish(first.id)).meta.status, 'cancelled');
  assert.equal(listRuns(cwd, 1000).length, count);
});

test('team Apply keeps done steps and applies new settings to unfinished workers in the same turn', async () => {
  const first = await api('teams', { goal: 'Team fixture', lead: { agent: 'claude' }, workers: [{ agent: 'claude', model: 'old-worker' }], access: 'write', memory: false });
  const old = await until('teams/' + first.id, t => t.steps?.[0]?.status === 'done' && t.steps[1]?.status === 'running');
  const invalid = await request(`teams/${first.id}/settings/apply`, { workers: [{ agent: 'claude' }, { agent: 'claude' }] });
  assert.equal(invalid.status, 400); assert.match(invalid.data.error, /Worker count/);
  assert.equal((await api('teams/' + first.id)).workers.length, 1);
  const applied = await api(`teams/${first.id}/settings/apply`, { access: 'read', workers: [{ agent: 'claude', model: 'new-worker', reasoningEffort: 'high' }] });
  assert.equal(applied.id, first.id); assert.equal(applied.applied, true);
  const done = await until('teams/' + first.id, t => ['done', 'partial', 'failed'].includes(t.status));
  assert.equal(done.status, 'done', done.error);
  assert.equal(done.steps[0].runId, old.steps[0].runId);
  assert.notEqual(done.steps[1].runId, old.steps[1].runId);
  for (const s of done.steps.slice(1)) {
    const worker = readRun(cwd, s.runId);
    assert.equal(worker.meta.model, 'new-worker'); assert.equal(worker.meta.reasoningEffort, 'high');
    assert.equal(worker.meta.policy.ranAs, 'read');
  }
});
