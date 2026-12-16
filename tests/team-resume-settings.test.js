import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, after } from 'node:test';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-team-settings-'));
process.env.AO_HOME = path.join(temp, 'home');
process.env.AO_DEPTH = '0'; process.env.AO_SESSIONS_DIR = '';
const { setConfig } = await import('../src/config.js');
const { saveAgent, getAgent } = await import('../src/agents.js');
const { startRun, readRun, runsDir, setCommandGate } = await import('../src/runner.js');
const { readTeam, resumeTeam, approveTeam, teamIsActive, validateTeamResumeSettings } = await import('../src/team.js');
setConfig({ session: { auto: false, inject: false } });
const cli = path.join(temp, 'fixture.cjs');
fs.writeFileSync(cli, `let p='';process.stdin.on('data',b=>p+=b);process.stdin.on('end',()=>{
  if(p.includes('Plan how a team')) return console.log(JSON.stringify({summary:'Plan',subtasks:[{id:'s1',title:'Read',goal:'Read fixture',worker:'W1',access:'read',depends_on:[]}]}));
  console.log('SUCCESS '+JSON.stringify(process.argv.slice(2)));
});`);
const command = `"${process.execPath}" "${cli}"`;
saveAgent({ id: 'codex', name: 'Fixture Codex', cmd: { read: command, write: command, full: command }, modelFlag: '--fixture-model' });
const cwd = path.join(temp, 'project'); fs.mkdirSync(cwd);
const ref = path.join(temp, 'reference'); fs.mkdirSync(ref);
const teamsDir = path.join(path.dirname(runsDir(cwd)), 'teams'); fs.mkdirSync(teamsDir, { recursive: true });
const until = async fn => {
  for (const end = Date.now() + 15_000; Date.now() < end; await new Promise(r => setTimeout(r, 30))) { const result = fn(); if (result) return result; }
  throw new Error('Fixture timed out');
};
let count = 0;
async function seedTeam({ access = 'write', phase = 'worker' } = {}) {
  const previous = startRun({ cwd, agent: getAgent('codex'), goal: 'Previous fixture work', access: 'read', memory: false });
  await previous.done;
  const mfile = path.join(runsDir(cwd), previous.id, 'meta.json');
  const meta = JSON.parse(fs.readFileSync(mfile)); meta.status = 'paused'; fs.writeFileSync(mfile, JSON.stringify(meta));
  const t = { id: 'team-fixture-' + ++count, thread: 'team-fixture-' + count, goal: 'Fixture goal', title: 'Fixture',
    lead: { agent: 'codex', model: 'old-model' }, workers: [{ agent: 'codex', model: 'old-model' }], access, rules: [], hosts: [],
    workspaces: [], workingDirectory: cwd, workingFolder: '', context: 'old context', contextMode: 'resume', historyTurns: 12,
    workflow: 'custom', maxParallel: 1, memory: false, status: 'paused', planRun: previous.id, finalRun: phase === 'synthesis' ? previous.id : null,
    startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), steps: phase === 'plan' ? [] : [
      { id: 'done', title: 'Finished', goal: 'Already finished', status: 'done', worker: 0, access: 'read', requestedAccess: 'read', runId: previous.id, dependsOn: [], files: [] },
      ...(phase === 'synthesis' ? [] : [
        { id: 'work', title: 'Continue', goal: 'Fixture work', status: 'paused', worker: 0, access, requestedAccess: 'write', runId: previous.id, dependsOn: ['done'], files: [] },
        { id: 'review', title: 'Review', goal: 'Fixture review', status: 'pending', worker: 0, access: 'read', requestedAccess: 'read', runId: null, dependsOn: ['work'], files: [] }
      ])
    ], events: [] };
  fs.writeFileSync(path.join(teamsDir, t.id + '.json'), JSON.stringify(t));
  return t;
}
after(() => { assert.ok(path.basename(temp).startsWith('ao-team-settings-')); fs.rmSync(temp, { recursive: true, force: true }); });

test('team preflight rejects topology changes without mutating or starting the paused team', async () => {
  const t = await seedTeam(), file = path.join(teamsDir, t.id + '.json'), before = fs.readFileSync(file, 'utf8');
  for (const settings of [{ workers: [] }, { hosts: [{ host: 'fixture.invalid' }] }, { workingDirectory: ref }, { workflow: 'analysis' }, { isolate: true }]) {
    assert.throws(() => validateTeamResumeSettings(cwd, t.id, settings), /cannot change/);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    assert.equal(teamIsActive(t.id), false);
  }
});

test('team preflight checks approval adapters and installed Lead binaries before interrupting', async () => {
  saveAgent({ id: 'unsupported', name: 'Unsupported fixture', cmd: { read: command, write: command, full: command } });
  saveAgent({ id: 'missing', name: 'Missing fixture', cmd: { read: '"' + path.join(temp, 'missing-fixture-cli.exe') + '"' } });
  const t = await seedTeam(), file = path.join(teamsDir, t.id + '.json');
  t.workers = [{ agent: 'unsupported', model: 'fixture' }];
  fs.writeFileSync(file, JSON.stringify(t));
  const before = fs.readFileSync(file, 'utf8');
  setCommandGate({});
  try {
    assert.throws(() => validateTeamResumeSettings(cwd, t.id, { access: 'full', rules: ['askCmd'] }), /cannot ask before each command/);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    t.steps = []; fs.writeFileSync(file, JSON.stringify(t));
    assert.throws(() => validateTeamResumeSettings(cwd, t.id, { access: 'full', rules: ['askCmd'] }), /cannot ask before each command/, 'future workers are checked during paused planning too');
    t.lead = { agent: 'missing' }; fs.writeFileSync(file, JSON.stringify(t));
    assert.throws(() => validateTeamResumeSettings(cwd, t.id, {}), /Not installed/);
    assert.equal(teamIsActive(t.id), false);
  } finally { setCommandGate(null); }
});

test('applying model, reasoning, permissions and folders resumes only unfinished team work', async () => {
  for (const access of ['read', 'full']) {
    const t = await seedTeam({ access: access === 'read' ? 'write' : 'read' });
    const oldRun = t.steps[1].runId;
    resumeTeam(cwd, t.id, 'tester', { access, lead: { agent: 'codex', model: 'stronger-model', reasoningEffort: 'high' },
      workers: [{ agent: 'codex', model: 'stronger-model', reasoningEffort: 'high' }], workspaces: [{ id: 'ref', path: ref, label: 'Reference', write: true }],
      context: 'new context', constraints: 'New constraint', files: ['fixture-extra.md'] });
    const done = await until(() => { const x = readTeam(cwd, t.id); return !teamIsActive(t.id) && x.status === 'done' && x; });
    assert.equal(done.steps[0].runId, t.steps[0].runId);
    assert.notEqual(done.steps[1].runId, oldRun);
    const run = readRun(cwd, done.steps[1].runId);
    assert.equal(run.meta.continues, oldRun); assert.equal(run.meta.resumeOf, oldRun);
    assert.equal(run.meta.model, 'stronger-model'); assert.equal(run.meta.request.reasoningEffort, 'high');
    assert.equal(run.meta.policy.ranAs, access === 'read' ? 'read' : 'write');
    assert.equal(run.meta.workspaces[0].write, access !== 'read');
    assert.match(run.handoff, /new context/); assert.match(run.handoff, /New constraint/); assert.match(run.handoff, /fixture-extra\.md/);
    assert.equal(readRun(cwd, done.steps[2].runId).meta.policy.ranAs, 'read', 'read-only review is not elevated');
    assert.equal(readRun(cwd, done.finalRun).meta.model, 'stronger-model');
  }
});

test('apply requires fresh plan approval and carries paused Lead context across planning or synthesis', async () => {
  const t = await seedTeam();
  resumeTeam(cwd, t.id, 'tester', { rules: ['ask'] });
  const waiting = readTeam(cwd, t.id);
  assert.equal(waiting.status, 'awaiting'); assert.equal(waiting.steps[1].runId, t.steps[1].runId);
  assert.ok(teamIsActive(t.id));
  approveTeam(cwd, t.id);
  await until(() => !teamIsActive(t.id) && readTeam(cwd, t.id).status === 'done');
  for (const phase of ['plan', 'synthesis']) {
    const old = await seedTeam({ phase });
    resumeTeam(cwd, old.id, 'tester', { lead: { agent: 'codex', model: 'new-lead' } });
    const done = await until(() => { const x = readTeam(cwd, old.id); return !teamIsActive(old.id) && x.status === 'done' && x; });
    const run = readRun(cwd, phase === 'plan' ? done.planRun : done.finalRun);
    assert.equal(run.meta.continues, old.planRun);
    assert.equal(run.meta.model, 'new-lead');
    assert.equal(done.previousSynthesisRun, undefined, 'a consumed synthesis continuation does not affect later normal resumes');
    if (phase === 'synthesis') assert.equal(done.steps[0].runId, old.steps[0].runId);
  }
});
