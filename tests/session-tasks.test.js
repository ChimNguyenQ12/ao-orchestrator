import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, after } from 'node:test';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-session-tasks-'));
process.env.AO_HOME = path.join(temp, 'home');
process.env.AO_DEPTH = '0'; process.env.AO_SESSIONS_DIR = '';
const { setConfig } = await import('../src/config.js');
const { saveAgent, getAgent } = await import('../src/agents.js');
const { startRun, readRun } = await import('../src/runner.js');
const { startTeam, readTeam } = await import('../src/team.js');
const { refreshSession, readTask, sessionInfo, sessionBrief, exportSession, importSession } = await import('../src/session.js');
const { cleanSessionKeys } = await import('../src/session-keys.js');
setConfig({ session: { auto: false, inject: true, agent: 'fixture' } });

// Fake CLI: keeps every handoff packet; as a scribe it records the task's goal markers; as a Lead it plans one step.
const cli = path.join(temp, 'fake.cjs');
fs.writeFileSync(cli, `
const fs=require('node:fs'); let packet='';
process.stdin.on('data',b=>packet+=b);
process.stdin.on('end',()=>{
  const out=process.env.AO_TEST_OUT;
  const goal=(packet.split('## Goal\\n')[1]||'').split('\\n')[0];
  fs.writeFileSync(out+'/packet-'+goal.replace(/[^A-Za-z0-9]/g,'').slice(0,40)+'.txt',packet);
  if(packet.includes('SESSION RECORD of ONE TASK')) {
    const marks=[...new Set(packet.match(/MARK[A-Z]+/g)||[])].join(' ');
    console.log('\`\`\`json\\n'+JSON.stringify({overview:'Record of '+marks,position:'done',tasks:[{title:'t',status:'done'}]})+'\\n\`\`\`'); return;
  }
  if(packet.includes('Plan how a team of AI worker agents')) { console.log(JSON.stringify({summary:'p',subtasks:[{id:'s1',title:'Do',goal:'TEAMSTEP',worker:'W1',access:'read',depends_on:[]}]})); return; }
  console.log('ANSWER for '+goal);
});
`);
const command = `node "${cli}"`;
saveAgent({ id: 'fixture', name: 'Fixture', cmd: { read: command, write: command, full: command } });
const cwd = path.join(temp, 'proj'); fs.mkdirSync(cwd); process.env.AO_TEST_OUT = cwd;
const packet = (goal) => fs.readFileSync(path.join(cwd, 'packet-' + goal.replace(/[^A-Za-z0-9]/g, '').slice(0, 40) + '.txt'), 'utf8');
const run = async (opts) => { const r = startRun({ cwd, agent: getAgent('fixture'), ...opts }); await r.done; return r.id; };

after(() => {
  assert.ok(path.basename(temp).startsWith('ao-session-tasks-'));
  fs.rmSync(temp, { recursive: true, force: true });
});

test('only valid task keys are accepted for "read earlier tasks first"', () => {
  assert.deepEqual(cleanSessionKeys(['run:a-1', 'team:b_2', 'project', 'bad', 'run:../x', 'run:a-1', 7]), ['run:a-1', 'team:b_2', 'project']);
  assert.equal(cleanSessionKeys(Array.from({ length: 9 }, (_, i) => 'run:r' + i)).length, 5);
  assert.deepEqual(cleanSessionKeys('run:a'), []);
});

let alpha;
test('a new task starts with an empty memory; it reads an earlier task only when asked', { timeout: 60_000 }, async () => {
  alpha = await run({ goal: 'MARKALPHA investigate disks' });
  await run({ goal: 'MARKBETA unrelated task' });
  assert.doesNotMatch(packet('MARKBETA unrelated task'), /MARKALPHA|ANSWER for MARKALPHA/, 'a fresh task must not inherit earlier tasks');

  const gamma = await run({ goal: 'MARKGAMMA continue the disk work', syncFrom: [`run:${alpha}`] });
  const p = packet('MARKGAMMA continue the disk work');
  assert.match(p, /## Session record \(background\)/);
  assert.match(p, /Earlier task the user asked you to read first: MARKALPHA investigate disks/);
  assert.match(p, /ANSWER for MARKALPHA investigate disks/, 'without an AI summary the raw conversation is used');
  assert.deepEqual(readRun(cwd, gamma).meta.request.syncFrom, [`run:${alpha}`]);

  // A follow-up in the same conversation keeps reading the chosen earlier task.
  await run({ goal: 'MARKDELTA next turn', continueRun: gamma });
  assert.match(packet('MARKDELTA next turn'), /Earlier task the user asked you to read first: MARKALPHA/);
});

test('each task gets its own AI record; synced tasks use that record', { timeout: 60_000 }, async () => {
  const r = await refreshSession(cwd);
  assert.ok(r.updated >= 3, JSON.stringify(r));
  assert.match(readTask(cwd, `run:${alpha}`).summary.overview, /^Record of MARKALPHA$/, 'the alpha record holds only alpha');
  const info = sessionInfo(cwd, { key: `run:${alpha}` });
  assert.equal(info.tasks.length, 3); // alpha, beta, gamma+delta conversation
  assert.equal(info.selected.summary.overview, 'Record of MARKALPHA');
  assert.equal(info.pending, 0);
  assert.match(sessionBrief(cwd, { key: 'run:new', from: [`run:${alpha}`] }), /Record of MARKALPHA/);
  assert.equal(sessionBrief(cwd, { key: 'run:new', from: [] }), '');
  assert.match(fs.readFileSync(path.join(cwd, '.ao', 'SESSION.md'), 'utf8'), /### MARKALPHA investigate disks[\s\S]*Record of MARKALPHA/);
});

test('team runs share one task record and can read an earlier task', { timeout: 60_000 }, async () => {
  const id = startTeam({ cwd, goal: 'MARKTEAM rollout', syncFrom: [`run:${alpha}`], lead: { agent: 'fixture' }, workers: [{ agent: 'fixture' }] });
  let t;
  for (const end = Date.now() + 30_000; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) { t = readTeam(cwd, id); if (['done', 'partial', 'failed'].includes(t?.status)) break; }
  assert.equal(t.status, 'done', t.error);
  assert.deepEqual(t.syncFrom, [`run:${alpha}`]);
  assert.match(packet('TEAMSTEP'), /Record of MARKALPHA/, 'workers read the chosen earlier task too');
  const info = sessionInfo(cwd);
  const team = info.tasks.find((x) => x.key === `team:${t.thread}`);
  assert.equal(team.runs, 3, 'plan, worker and synthesis belong to one team task');
});

test('per-task records travel in the session bundle', () => {
  const bundle = exportSession(cwd);
  assert.equal(bundle.version, 3);
  assert.ok(bundle.tasks[`run:${alpha}`]);
  const other = path.join(temp, 'other'); fs.mkdirSync(other);
  const r = importSession(other, bundle);
  assert.ok(r.records >= 3);
  assert.equal(readTask(other, `run:${alpha}`).summary.overview, 'Record of MARKALPHA');
});
