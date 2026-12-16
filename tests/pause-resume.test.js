import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, after } from 'node:test';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-pause-'));
process.env.AO_HOME = path.join(temp, 'home');
process.env.AO_DEPTH = '0'; process.env.AO_SESSIONS_DIR = '';
const { setConfig } = await import('../src/config.js');
const { saveAgent, getAgent } = await import('../src/agents.js');
const { startTeam, readTeam, pauseTeam, resumeTeam } = await import('../src/team.js');
const { startRun, readRun, pauseRun } = await import('../src/runner.js');
setConfig({ session: { auto: false, inject: false } });

// Fake CLI: plans two steps; "SLOW" work takes a while, unless the agent is told to continue after a pause.
const cli = path.join(temp, 'fake.cjs');
fs.writeFileSync(cli, `
let p=''; process.stdin.on('data',b=>p+=b); process.stdin.on('end',()=>{
  if(p.includes('Plan how a team')) { console.log(JSON.stringify({summary:'p',subtasks:[{id:'s1',title:'Render',goal:'SLOW render',worker:'W1',access:'read',depends_on:[]},{id:'s2',title:'Check',goal:'check output',worker:'W1',access:'read',depends_on:['s1']}]})); return; }
  if(p.includes('The workers have finished')) { console.log('FINAL'); return; }
  if(p.includes('Continue this task from where you stopped')) { console.log('CONTINUED'); return; }
  if(p.includes('SLOW')) { setTimeout(()=>console.log('slow done'), 15000); return; }
  console.log('quick');
});`);
const command = `node "${cli}"`;
saveAgent({ id: 'fixture', name: 'Fixture', cmd: { read: command, write: command, full: command } });
const cwd = path.join(temp, 'proj'); fs.mkdirSync(cwd);
const until = async (fn, what) => { for (const end = Date.now() + 30_000; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) { const v = fn(); if (v) return v; } throw new Error('Timeout: ' + what); };
after(() => { assert.ok(path.basename(temp).startsWith('ao-pause-')); fs.rmSync(temp, { recursive: true, force: true }); });

test('pausing a team stops its agents but keeps the turn; resuming continues the same turn', { timeout: 60_000 }, async () => {
  const id = startTeam({ cwd, goal: 'Make the video', lead: { agent: 'fixture' }, workers: [{ agent: 'fixture' }], access: 'read', memory: false, lockWorkspace: true });
  const running = await until(() => { const t = readTeam(cwd, id); return t?.steps?.[0]?.status === 'running' && t; }, 's1 running');
  const firstRun = running.steps[0].runId;
  const other = { cwd, agent: getAgent('fixture'), goal: 'Read the project', memory: false };
  assert.throws(() => startRun(other), { code: 'AO_WORKSPACE_BUSY' });
  assert.throws(() => resumeTeam(cwd, id), /not paused/);
  pauseTeam(cwd, id);
  const paused = await until(() => { const t = readTeam(cwd, id); return t?.status === 'paused' && t; }, 'paused');
  assert.equal(paused.steps[0].status, 'paused');
  assert.equal(paused.steps[1].status, 'pending', 'steps not started yet stay planned');
  assert.equal(paused.error, '');
  assert.equal(readRun(cwd, firstRun).meta.status, 'paused');
  assert.equal(readTeam(cwd, id).status, 'paused', 'a paused team is not mistaken for an interrupted one');
  assert.equal((await startRun(other).done).status, 'done');

  assert.equal(resumeTeam(cwd, id), id, 'the same turn continues');
  const done = await until(() => { const t = readTeam(cwd, id); return ['done', 'partial', 'failed'].includes(t?.status) && t; }, 'done');
  assert.equal(done.status, 'done', done.error);
  const resumed = readRun(cwd, done.steps[0].runId);
  assert.notEqual(done.steps[0].runId, firstRun);
  assert.equal(resumed.meta.continues, firstRun, 'the worker continues its own conversation');
  assert.equal(resumed.meta.resumeOf, firstRun);
  assert.equal(resumed.meta.request.lockWorkspace, true);
  assert.match(resumed.output, /CONTINUED/);
  assert.ok(done.events.some((e) => e.kind === 'pause') && done.events.some((e) => e.kind === 'resume'));
});

test('pausing a single run marks it paused (not cancelled or failed)', { timeout: 30_000 }, async () => {
  const run = startRun({ cwd, agent: getAgent('fixture'), goal: 'SLOW job', memory: false });
  await until(() => readRun(cwd, run.id)?.meta.childPid, 'child started');
  assert.equal(pauseRun(cwd, run.id), true);
  const m = await run.done;
  assert.equal(m.status, 'paused');
  assert.equal(pauseRun(cwd, run.id), false, 'only a running task can be paused');
});

test('resuming a paused single task continues its conversation, marked as the same turn', { timeout: 30_000 }, async () => {
  const { createGateway } = await import('../src/gateway.js');
  const project = path.join(temp, 'gw'); fs.mkdirSync(project);
  const gateway = createGateway({ cwd: project, autoDrain: false });
  try {
    const id = await gateway.start('runs', { agent: 'fixture', goal: 'SLOW job', memory: false });
    await until(() => readRun(project, id)?.meta.childPid, 'child started');
    await assert.rejects(gateway.resume('runs', id), /not paused/);
    gateway.pause('runs', id);
    await until(() => readRun(project, id)?.meta.status === 'paused', 'paused');
    const next = await gateway.resume('runs', id);
    const r = await until(() => { const x = readRun(project, next); return x?.meta.status === 'done' && x; }, 'resumed run done');
    assert.equal(r.meta.resumeOf, id);
    assert.equal(r.meta.continues, id);
    assert.match(r.output, /CONTINUED/);
  } finally { gateway.close?.(); }
});
