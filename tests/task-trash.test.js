import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { test, after } from 'node:test';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-task-trash-'));
process.env.AO_HOME = path.join(temp, 'home'); process.env.AO_DEPTH = '0'; process.env.AO_SESSIONS_DIR = ''; process.env.CODEX_HOME = path.join(temp, 'codex');
const { setConfig } = await import('../src/config.js');
const { saveAgent, removeAgent } = await import('../src/agents.js');
const { startServer } = await import('../src/server.js');
const { createTaskTrash } = await import('../src/task-trash.js');
const { queueFollowup, updateFollowup, readFollowups } = await import('../src/followups.js');
setConfig({ session: { auto: false, inject: false } });
for (const id of ['claude', 'codex', 'gemini']) removeAgent(id);
const cwd = path.join(temp, 'project'); fs.mkdirSync(cwd);
const cli = path.join(temp, 'fixture.cjs');
fs.writeFileSync(cli, `
const fs=require('fs');let packet='';process.stdin.on('data',b=>packet+=b);process.stdin.on('end',()=>{
const output=packet.includes('Plan how a team of AI worker agents')?JSON.stringify({summary:'Fixture',subtasks:[{id:'s1',title:'Review',goal:'Review fixture',worker:'W1',access:'read',depends_on:[]}]}):'Fixture answer';
setTimeout(()=>{fs.writeFileSync(process.argv[2],output);console.log(output);},packet.includes('SLOW')?5000:100);
});`);
const command = `node "${cli}" {outfile}`;
saveAgent({ id: 'fixture', name: 'Fixture', cmd: { read: command, write: command, full: command } });
const server = startServer({ cwd, port: 0, version: 'test', open: false, autoSession: false, sshDiscovery: () => ({ hosts: [] }) });
await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}/api/`;
async function api(url, body, method) {
  const res = await fetch(base + url, { method: method || (body === undefined ? 'GET' : 'POST'), headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: await res.json() };
}
async function until(url, check) {
  const end = Date.now() + 20_000;
  while (Date.now() < end) { const r = await api(url); if (check(r.data)) return r.data; await new Promise(resolve => setTimeout(resolve, 30)); }
  throw new Error('Timeout: ' + url);
}
const run = async (goal) => { const { data } = await api('runs', { agent: 'fixture', goal, access: 'read' }); await until('runs/' + data.id, r => r.meta.status === 'done'); return data.id; };
after(async () => {
  await new Promise(resolve => server.close(resolve));
  assert.equal(path.dirname(path.resolve(temp)), path.resolve(os.tmpdir()));
  assert.ok(path.basename(temp).startsWith('ao-task-trash-')); fs.rmSync(temp, { recursive: true, force: true });
});

test('deleting a task hides its entire conversation, preserves project files/settings, and restores history', async () => {
  fs.writeFileSync(path.join(cwd, 'keep.txt'), 'Keep this project file');
  const first = await run('First request');
  await api(`runs/${first}/settings`, { context: 'Saved next-turn context' });
  const next = (await api(`runs/${first}/reply`, { goal: 'Second request' })).data.id;
  await until('runs/' + next, r => r.meta.status === 'done');
  const removed = await api('runs/' + first, undefined, 'DELETE');
  assert.equal(removed.status, 200, removed.data.error); assert.equal(removed.data.turns, 2); assert.equal(removed.data.id, next);
  assert.equal((await api('runs/' + first)).status, 404); assert.equal((await api('runs/' + next)).status, 404);
  assert.equal((await api(`runs/${next}/reply`, { goal: 'Must restore first' })).status, 404);
  assert.ok(!(await api('state')).data.runs.some(r => [first, next].includes(r.id)));
  assert.equal(fs.readFileSync(path.join(cwd, 'keep.txt'), 'utf8'), 'Keep this project file');
  assert.ok(createTaskTrash(cwd).list().some(t => t.thread === first), 'deleted state survives recreating its service');
  const restored = await api(`task-trash/runs/${first}/restore`, {});
  assert.equal(restored.status, 200); assert.equal(restored.data.id, next);
  assert.deepEqual((await api(`runs/${next}/conversation`)).data.turns.map(t => t.goal), ['First request', 'Second request']);
  assert.equal((await api(`runs/${next}/settings`)).data.context, 'Saved next-turn context');
});

test('deleting a team hides all rounds and worker results, then restores them together', async () => {
  const first = (await api('teams', { goal: 'First team request', lead: { agent: 'fixture' }, workers: [{ agent: 'fixture' }], access: 'read' })).data.id;
  await until('teams/' + first, t => ['done', 'failed'].includes(t.status));
  const next = (await api(`teams/${first}/reply`, { goal: 'Next team request' })).data.id;
  const team = await until('teams/' + next, t => ['done', 'failed'].includes(t.status));
  assert.equal(team.status, 'done', team.error);
  const worker = team.steps[0].runId;
  assert.equal((await api('runs/' + worker, undefined, 'DELETE')).status, 400, 'workers belong to their team conversation');
  assert.equal((await api('teams/' + first, undefined, 'DELETE')).status, 200);
  assert.equal((await api('teams/' + next)).status, 404); assert.equal((await api('runs/' + worker)).status, 404);
  // retry/recover may be async: accept a synchronous throw or a rejected promise.
  await assert.rejects(async () => server.gateway.retry(next, 's1', 'fixture'), /Task not found/);
  await assert.rejects(async () => server.gateway.recover(next), /Task not found/);
  assert.ok(!(await api('state')).data.teams.some(t => [first, next].includes(t.id)));
  assert.equal((await api(`task-trash/teams/${first}/restore`, {})).status, 200);
  assert.equal((await api('runs/' + worker)).status, 200); assert.equal((await api('teams/' + next)).data.conversation.length, 2);
});

test('running tasks must be stopped first; deleting cancels queued follow-ups and does not restart them on restore', async () => {
  const first = (await api('runs', { agent: 'fixture', goal: 'SLOW request', access: 'read' })).data.id;
  assert.equal((await api('runs/' + first, undefined, 'DELETE')).status, 400);
  const queued = (await api(`runs/${first}/queue`, { goal: 'Queued follow-up' })).data.queued;
  await api(`runs/${first}/cancel`, {}); await until('runs/' + first, r => r.meta.status === 'cancelled');
  assert.equal((await api('runs/' + first, undefined, 'DELETE')).status, 200);
  assert.equal(readFollowups(cwd).find(q => q.id === queued.id).status, 'cancelled');
  await api(`task-trash/runs/${first}/restore`, {});
  assert.equal(readFollowups(cwd).find(q => q.id === queued.id).status, 'cancelled');
});

test('a sending follow-up blocks deletion, and deletion preserves request-id deduplication', async () => {
  const id = await server.gateway.start('runs', { agent: 'fixture', goal: 'Idempotent task', access: 'read' }, 'fixture', 'stable-request');
  await until('runs/' + id, r => r.meta.status === 'done');
  const queued = queueFollowup(cwd, { kind: 'runs', target: id, thread: id, goal: 'Starting' });
  updateFollowup(cwd, queued.id, { status: 'sending' });
  assert.throws(() => server.gateway.deleteTask('runs', id), /follow-up is starting/);
  updateFollowup(cwd, queued.id, { status: 'pending' }); server.gateway.deleteTask('runs', id);
  assert.equal(await server.gateway.start('runs', { agent: 'fixture', goal: 'Duplicate request', access: 'read' }, 'fixture', 'stable-request'), id);
  assert.equal((await api('runs/' + id)).status, 404);
  assert.equal((await api('runs/not-a-real-task', undefined, 'DELETE')).status, 400);
});

test('deleting a team awaiting approval cancels its plan and restoring does not launch workers', async () => {
  const { readTeam } = await import('../src/team.js');
  const id = (await api('teams', { goal: 'Review after approval', lead: { agent: 'fixture' }, workers: [{ agent: 'fixture' }], access: 'write', rules: ['ask'] })).data.id;
  await until('teams/' + id, t => t.status === 'awaiting');
  assert.equal((await api('teams/' + id, undefined, 'DELETE')).status, 200);
  assert.equal((await api(`teams/${id}/approve`, {})).status, 404);
  const end = Date.now() + 5000;
  while (readTeam(cwd, id).status !== 'cancelled' && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(readTeam(cwd, id).status, 'cancelled');
  await api(`task-trash/teams/${id}/restore`, {});
  const restored = (await api('teams/' + id)).data;
  assert.equal(restored.status, 'cancelled');
  assert.ok(restored.steps.every(s => !s.runId));
});
