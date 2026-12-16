import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, after } from 'node:test';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-step-chat-'));
process.env.AO_HOME = path.join(temp, 'home');
process.env.AO_DEPTH = '0'; process.env.AO_SESSIONS_DIR = '';
const { setConfig } = await import('../src/config.js');
const { saveAgent } = await import('../src/agents.js');
const { startTeam, readTeam, askStep, readStepChats, continueTeam } = await import('../src/team.js');
const { readRun } = await import('../src/runner.js');
setConfig({ session: { auto: false, inject: false } });

// Fake CLI: the Lead plans one step; every packet is kept so the test can see what each agent was told.
const cli = path.join(temp, 'fake.cjs');
fs.writeFileSync(cli, `
const fs=require('node:fs'); let packet='';
process.stdin.on('data',b=>packet+=b);
process.stdin.on('end',()=>{
  const out=process.env.AO_TEST_OUT, n=fs.readdirSync(out).filter(f=>f.startsWith('packet-')).length;
  fs.writeFileSync(out+'/packet-'+String(n).padStart(3,'0')+'.txt',packet);
  if(packet.includes('Plan how a team of AI worker agents') && packet.includes('INSTALL-ON-SERVERS')) { console.log(JSON.stringify({summary:'p',subtasks:[{id:'s1',title:'Install on H1',goal:'INSTALL on H1',worker:'W1',access:'full',hosts:['H1'],depends_on:[]}]})); return; }
  if(packet.includes('Plan how a team of AI worker agents')) { console.log(JSON.stringify({summary:'p',subtasks:[{id:'s1',title:'Check disks',goal:'CHECK-DISKS on all hosts',worker:'W1',access:'read',depends_on:[]}]})); return; }
  if(packet.includes('The workers have finished')) { console.log('FINAL ANSWER'); return; }
  const goal=(packet.split('## Goal\\n')[1]||'').split('\\n')[0];
  console.log('WORKER SAYS: '+goal);
});
`);
const command = `node "${cli}"`;
saveAgent({ id: 'fixture', name: 'Fixture', cmd: { read: command, write: command, full: command } });
const cwd = path.join(temp, 'proj'); fs.mkdirSync(cwd); process.env.AO_TEST_OUT = cwd;
const packets = () => fs.readdirSync(cwd).filter((f) => f.startsWith('packet-')).sort().map((f) => fs.readFileSync(path.join(cwd, f), 'utf8'));
const settle = async (check, what) => { for (const end = Date.now() + 30_000; Date.now() < end; await new Promise((r) => setTimeout(r, 40))) { const v = check(); if (v) return v; } throw new Error('Timeout: ' + what); };

after(() => {
  assert.ok(path.basename(temp).startsWith('ao-step-chat-'));
  fs.rmSync(temp, { recursive: true, force: true });
});

test('the user can ask a step\'s worker directly; it continues its own conversation, read-only, and the Lead sees it', { timeout: 60_000 }, async () => {
  const id = startTeam({ cwd, goal: 'Check the servers', lead: { agent: 'fixture' }, workers: [{ agent: 'fixture' }], access: 'write', memory: false });
  const t = await settle(() => { const x = readTeam(cwd, id); return ['done', 'partial', 'failed'].includes(x?.status) && x; }, 'team end');
  assert.equal(t.status, 'done', t.error);
  await assert.rejects(askStep(cwd, id, 'nope', 'hi'), /Step not found/);

  const q1 = await askStep(cwd, id, 's1', 'Why is sda3 only 48G?');
  const r1 = await settle(() => { const r = readRun(cwd, q1); return r?.meta.status === 'done' && r; }, 'first answer');
  assert.equal(r1.meta.policy.ranAs, 'read', 'side questions never change anything');
  assert.equal(r1.meta.stepChat, true);
  assert.equal(r1.meta.teamStepId, 's1');
  assert.equal(r1.meta.continues, t.steps[0].runId, 'the worker continues its own conversation');
  assert.match(r1.handoff, /WORKER SAYS: CHECK-DISKS/, 'it remembers what it did');
  assert.match(r1.handoff, /talking|asking you directly/);
  assert.match(r1.output, /Why is sda3 only 48G/);

  const q2 = await askStep(cwd, id, 's1', 'And on wk02?');
  await assert.rejects(askStep(cwd, id, 's1', 'too fast'), /still answering/);
  const r2 = await settle(() => { const r = readRun(cwd, q2); return r?.meta.status === 'done' && r; }, 'second answer');
  assert.equal(r2.meta.continues, q1, 'the side chat goes on from the last question');
  assert.deepEqual(readStepChats(cwd, id).map((c) => [c.stepId, c.runId]), [['s1', q1], ['s1', q2]]);

  // Acting is refused for a read-only step: its worker never had more than read access.
  await assert.rejects(askStep(cwd, id, 's1', 'Fix it', 'you', { act: true }), /read-only, so its worker cannot act/);

  // The next team turn: the Lead receives the side conversation as part of the history.
  const next = continueTeam(cwd, id, 'Now extend the disks', 'you');
  await settle(() => packets().some((p) => p.includes('Now extend the disks') && p.includes('Plan how a team')), 'next plan');
  const plan = packets().find((p) => p.includes('Now extend the disks') && p.includes('Plan how a team'));
  assert.match(plan, /side questions to workers/);
  assert.match(plan, /Why is sda3 only 48G\?[\s\S]*Worker answered: WORKER SAYS: Why is sda3 only 48G\?/);
  await settle(() => ['done', 'partial', 'failed'].includes(readTeam(cwd, next)?.status), 'next turn end');
});

test('on a server step with Full access, the user can ask its worker to act there, under the team\'s rules', { timeout: 60_000 }, async () => {
  const id = startTeam({ cwd, goal: 'INSTALL-ON-SERVERS', lead: { agent: 'fixture' }, workers: [{ agent: 'fixture' }], access: 'full', rules: ['runbook'], memory: false,
    hosts: [{ host: '10.0.0.7', user: 'ops', port: '22', label: 'wk01' }] });
  const t = await settle(() => { const x = readTeam(cwd, id); return ['done', 'partial', 'failed'].includes(x?.status) && x; }, 'server team end');
  assert.equal(t.status, 'done', t.error);
  assert.deepEqual(t.steps[0].hosts, [0]);

  const ask = await askStep(cwd, id, 's1', 'Check df -h again on wk01');
  assert.equal((await settle(() => { const r = readRun(cwd, ask); return r?.meta.status === 'done' && r; }, 'question')).meta.ssh, null, 'a plain question gets no server access');

  const act = await askStep(cwd, id, 's1', 'Run df -h on wk01 and extend the LV', 'you', { act: true });
  const r = await settle(() => { const x = readRun(cwd, act); return x?.meta.status === 'done' && x; }, 'action');
  assert.equal(r.meta.policy.ranAs, 'full', 'acts with the step\'s own access');
  assert.ok(r.meta.ssh?.hosts?.length === 1, 'reaches only the step\'s servers');
  assert.ok(r.meta.policy.rules.includes('runbook'), 'the team\'s rules still apply');
  assert.match(r.handoff, /Remote machines \(SSH\)/);
  assert.match(r.handoff, /You may act with your subtask's access on your servers only: wk01/);
  assert.equal(readStepChats(cwd, id).at(-1).act, true);
});
