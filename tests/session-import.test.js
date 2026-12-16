import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { test, after } from 'node:test';
import '../ui/workspace.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-session-import-'));
process.env.AO_HOME = path.join(temp, 'home');
process.env.AO_SESSIONS_DIR = '';
const { setConfig } = await import('../src/config.js');
const { exportSession, importSession, sessionInfo, readTask } = await import('../src/session.js');
const { readRun, runsDir } = await import('../src/runner.js');
const { readTeam, readStepChats } = await import('../src/team.js');
const { startServer } = await import('../src/server.js');
setConfig({ session: { auto: false, inject: false } });
after(() => {
  assert.equal(path.dirname(temp), os.tmpdir());
  assert.ok(path.basename(temp).startsWith('ao-session-import-'));
  fs.rmSync(temp, { recursive: true, force: true });
});
const project = name => { const dir = path.join(temp, name); fs.mkdirSync(dir); return dir; };
const time = '2026-11-21T03:00:00.000Z';
const run = (id, host, more = {}) => ({ meta: { id, host, goal: 'Task ' + id, agentName: 'Fixture', status: 'done', startedAt: time, endedAt: time, ...more }, handoff: 'Packet ' + id, output: 'Answer ' + id });
const team = (id, host) => ({ id, host, goal: 'Team ' + id, status: 'done', startedAt: time, endedAt: time, lead: { agentName: 'Fixture' }, workers: [], steps: [] });
const bundle = (host, runs, teams = []) => ({ format: 'agent-orchestrator-session', version: 3, host, runs, teams,
  tasks: Object.fromEntries(runs.filter(r => !r.meta.team).map(r => ['run:' + r.meta.id, { summary: { overview: 'Summary ' + r.meta.id }, covered: [r.meta.id], updatedAt: time, by: { agentName: 'Fixture', host } }])) });

test('machine A and B coexist after import, with shared conversation turns appended and duplicates preserved', () => {
  const cwd = project('merge');
  const a = bundle('machine-A', [run('a1', 'machine-A'), run('shared', 'machine-A'), run('team-a-run', 'machine-A', { team: 'team-a' })], [team('team-a', 'machine-A')]);
  importSession(cwd, a);
  fs.writeFileSync(path.join(cwd, 'AGENTS.md'), 'Local instructions must survive import.');
  const b = bundle('machine-B', [run('b1', 'machine-B'), run('shared', 'machine-B', { goal: 'Duplicate must not overwrite A' }),
    run('shared-turn-b', 'machine-B', { thread: 'shared', continues: 'shared', startedAt: '2026-11-21T04:00:00.000Z' }), run('team-b-run', 'machine-B', { team: 'team-b' })],
  [team('team-b', 'machine-B'), { ...team('team-a', 'machine-B'), goal: 'Duplicate team must not overwrite A' }]);
  b.context = { 'AGENTS.md': 'Remote instructions' };
  const result = importSession(cwd, '\uFEFF' + JSON.stringify(b));
  assert.equal(result.mode, 'merge'); assert.equal(result.added, 3); assert.equal(result.skipped, 1); assert.equal(result.teams, 1);
  assert.equal(readRun(cwd, 'a1').output, 'Answer a1');
  assert.equal(readRun(cwd, 'b1').meta.host, 'machine-B');
  assert.equal(readRun(cwd, 'shared').meta.host, 'machine-A');
  assert.equal(readRun(cwd, 'shared').meta.goal, 'Task shared');
  assert.equal(readRun(cwd, 'shared-turn-b').meta.continues, 'shared');
  assert.equal(readTeam(cwd, 'team-a').goal, 'Team team-a');
  assert.equal(readTeam(cwd, 'team-b').host, 'machine-B');
  assert.equal(fs.readFileSync(path.join(cwd, 'AGENTS.md'), 'utf8'), 'Local instructions must survive import.');
  assert.equal(readTask(cwd, 'run:a1').summary.overview, 'Summary a1');
  assert.equal(readTask(cwd, 'run:b1').summary.overview, 'Summary b1');
  const info = sessionInfo(cwd);
  assert.equal(info.runs, 6);
  assert.equal(info.tasks.find(t => t.key === 'run:shared').runs, 2);
  const repeat = importSession(cwd, b);
  assert.equal(repeat.added, 0); assert.equal(repeat.skipped, 4); assert.equal(repeat.teams, 0);
  assert.equal(exportSession(cwd).runs.length, 6);
});

test('reimport updates same-ID artifacts and team snapshots, adds new tasks, and remains idempotent', () => {
  const a = project('updated-a'), b = project('updated-b');
  importSession(a, bundle('machine-A', [run('abc', 'machine-A'), run('plan-update', 'machine-A', { team: 'team-update' })], [team('team-update', 'machine-A')]));
  importSession(b, bundle('machine-B', [run('def', 'machine-B')]));
  const firstExport = exportSession(a);
  importSession(b, firstExport);
  const dir = path.join(runsDir(a), 'abc'), meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json')));
  const changedAt = new Date(Date.now() + 1000).toISOString();
  fs.writeFileSync(path.join(dir, 'output.md'), 'Updated ABC answer');
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ ...meta, updatedAt: changedAt }));
  const teamFile = path.join(path.dirname(runsDir(a)), 'teams', 'team-update.json');
  const oldTeam = JSON.parse(fs.readFileSync(teamFile));
  fs.writeFileSync(teamFile, JSON.stringify({ ...oldTeam, updatedAt: changedAt, summary: 'Updated team result' }));
  const extra = bundle('machine-A', [run('xyz', 'machine-A'), run('abc-next', 'machine-A', { thread: 'abc', continues: 'abc', startedAt: changedAt })]);
  extra.tasks['run:abc'] = { summary: { overview: 'Updated ABC record' }, covered: ['abc', 'abc-next'], updatedAt: new Date(Date.now() + 2000).toISOString() };
  importSession(a, extra);
  const updated = exportSession(a), result = importSession(b, updated);
  assert.equal(result.added, 2); assert.equal(result.updated, 1); assert.equal(result.updatedTeams, 1);
  assert.equal(readRun(b, 'abc').output, 'Updated ABC answer');
  assert.equal(readTeam(b, 'team-update').summary, 'Updated team result');
  assert.equal(readRun(b, 'def').output, 'Answer def');
  assert.equal(readTask(b, 'run:abc').summary.overview, 'Updated ABC record');
  assert.equal(sessionInfo(b).tasks.find(t => t.key === 'run:abc').runs, 2);
  const repeated = importSession(b, updated);
  assert.equal(repeated.added, 0); assert.equal(repeated.updated, 0); assert.equal(repeated.updatedTeams, 0);
  const stale = importSession(b, firstExport);
  assert.equal(stale.updated, 0); assert.equal(stale.updatedTeams, 0);
  assert.equal(readRun(b, 'abc').output, 'Updated ABC answer');
});

test('a stale snapshot re-exported later does not overwrite local edits and divergent branches keep stable task IDs', () => {
  const a = project('divergent-a'), b = project('divergent-b'), relay = project('divergent-relay');
  importSession(a, bundle('machine-A', [run('root', 'machine-A')]));
  const base = exportSession(a); importSession(b, base); importSession(relay, base);
  const dir = path.join(runsDir(b), 'root');
  fs.writeFileSync(path.join(dir, 'output.md'), 'Locally corrected root result');
  importSession(a, bundle('machine-A', [run('branch-a', 'machine-A', { thread: 'root', continues: 'root' })]));
  importSession(b, bundle('machine-B', [run('branch-b', 'machine-B', { thread: 'root', continues: 'root' })]));
  const stale = exportSession(relay); stale.exportedAt = new Date(Date.now() + 5000).toISOString();
  assert.equal(importSession(b, stale).updated, 0);
  importSession(b, exportSession(a)); importSession(a, exportSession(b));
  for (const cwd of [a, b]) {
    assert.deepEqual(exportSession(cwd).runs.map(r => r.meta.id).sort(), ['branch-a', 'branch-b', 'root']);
    assert.equal(readRun(cwd, 'root').output, 'Locally corrected root result');
    assert.equal(sessionInfo(cwd).tasks.filter(t => t.key === 'run:root').length, 1);
    assert.equal(sessionInfo(cwd).tasks.find(t => t.key === 'run:root').runs, 3);
  }
});

test('changed same-ID output invalidates an old summary even when its coverage IDs have not changed', () => {
  const cwd = project('invalidate-summary');
  importSession(cwd, bundle('machine-A', [run('covered', 'machine-A')]));
  const next = bundle('machine-A', [run('covered', 'machine-A', { updatedAt: '2026-11-21T05:00:00.000Z' })]);
  next.runs[0].output = 'Replacement result under the same run ID';
  const result = importSession(cwd, next);
  assert.equal(result.updated, 1);
  assert.deepEqual(readTask(cwd, 'run:covered').covered, []);
  assert.equal(sessionInfo(cwd).tasks.find(t => t.key === 'run:covered').unsummarized, 1);
  assert.equal(importSession(cwd, next).records, 0);
  assert.deepEqual(readTask(cwd, 'run:covered').covered, [], 'reimporting an old record cannot restore stale coverage');
  const newerRecord = { ...next, tasks: { 'run:covered': { summary: { overview: 'Corrected record' }, covered: ['covered'], updatedAt: '2026-11-21T06:00:00.000Z' } } };
  importSession(cwd, newerRecord);
  assert.deepEqual(readTask(cwd, 'run:covered').covered, ['covered']);
});

test('same-ID updates cannot replace an actively owned local run or retarget a conversation', () => {
  const cwd = project('protected-local');
  const local = run('active', os.hostname(), { status: 'running', endedAt: null, ownerPid: process.pid, childPid: process.pid });
  importSession(cwd, bundle(os.hostname(), [local]));
  const file = path.join(runsDir(cwd), 'active', 'meta.json');
  fs.writeFileSync(file, JSON.stringify(local.meta));
  const newer = bundle(os.hostname(), [run('active', os.hostname(), { updatedAt: new Date(Date.now() + 10000).toISOString() })]);
  newer.runs[0].output = 'Do not overwrite live output';
  assert.equal(importSession(cwd, newer).updated, 0);
  assert.equal(readRun(cwd, 'active').meta.status, 'running');
  fs.writeFileSync(file, JSON.stringify({ ...local.meta, status: 'done', awaitingApproval: true, ownerPid: null, childPid: null }));
  assert.equal(importSession(cwd, newer).updated, 0);
  assert.equal(readRun(cwd, 'active').meta.awaitingApproval, true, 'remote snapshots cannot replace a local plan awaiting approval');
  assert.equal(readRun(cwd, 'active').output, 'Answer active');
  fs.writeFileSync(file, JSON.stringify({ ...local.meta, status: 'done', ownerPid: null, childPid: null }));
  newer.runs[0].meta.thread = 'unrelated-task';
  assert.equal(importSession(cwd, newer).updated, 0);
  assert.equal(readRun(cwd, 'active').meta.thread, undefined);
});

test('Markdown reports and invalid JSON are rejected before any session data is modified', () => {
  const cwd = project('invalid');
  importSession(cwd, bundle('machine-A', [run('keep', 'machine-A')]));
  const before = fs.readFileSync(path.join(cwd, '.ao', 'SESSION.md'), 'utf8');
  for (const text of ['# Session record\nReport only', '{ invalid json']) {
    assert.throws(() => importSession(cwd, text), /session .json.*Markdown/);
  }
  assert.throws(() => importSession(cwd, '{"hello":"world"}'), /Export sessions/);
  assert.equal(fs.readFileSync(path.join(cwd, '.ao', 'SESSION.md'), 'utf8'), before);
  assert.equal(readRun(cwd, 'keep').output, 'Answer keep');
});

test('a single-task export contains all its conversation turns and only its own record, and merges into another machine', () => {
  const cwd = project('single-export'), target = project('single-target');
  const source = bundle('machine-A', [run('first', 'machine-A'), run('next', 'machine-A', { thread: 'first', continues: 'first' }), run('UNRELATED', 'machine-A')]);
  source.record = { summary: { overview: 'UNRELATED_PROJECT_SUMMARY' }, covered: ['UNRELATED'], updatedAt: time };
  importSession(cwd, source);
  const exported = exportSession(cwd, { key: 'run:next' });
  assert.equal(exported.scope.key, 'run:first');
  assert.deepEqual(exported.runs.map(r => r.meta.id).sort(), ['first', 'next']);
  assert.deepEqual(Object.keys(exported.tasks), ['run:first']);
  assert.deepEqual(exported.teams, []);
  assert.equal(exported.record.summary, null);
  assert.ok(!JSON.stringify(exported).includes('UNRELATED'));
  assert.deepEqual(exportSession(cwd, { key: 'run:first' }).runs.map(r => r.meta.id).sort(), ['first', 'next']);
  const liveCompatibility = AOWorkspace.taskSession(exportSession(cwd), 'run:next');
  assert.deepEqual(liveCompatibility.runs.map(r => r.meta.id).sort(), ['first', 'next']);
  assert.ok(!JSON.stringify(liveCompatibility).includes('UNRELATED'));
  assert.throws(() => AOWorkspace.taskSession(exportSession(cwd), 'run:missing'), /not found/);
  importSession(target, bundle('machine-B', [run('local-only', 'machine-B')]));
  const merged = importSession(target, JSON.stringify(exported));
  assert.equal(merged.added, 2);
  assert.equal(sessionInfo(target).tasks.find(t => t.key === 'run:first').runs, 2);
  assert.equal(readRun(target, 'local-only').output, 'Answer local-only');
  assert.equal(readRun(target, 'UNRELATED'), null);
  for (const key of ['', 'project', 'run:../outside', 'run:missing']) assert.throws(() => exportSession(cwd, { key }), /task|Task/);
});

test('a team-task export follows the entire team thread, including worker side chats and reused runs', () => {
  const cwd = project('team-export');
  const source = bundle('machine-A', [run('plan-a', 'machine-A', { team: 'team-first', role: 'lead' }),
    run('worker-a', 'machine-A', { team: 'team-first' }), run('side-chat', 'machine-A', { team: 'team-first', stepChat: true, teamStepId: 's1', request: { goal: 'Keep this side question' } }),
    run('final-a', 'machine-A', { team: 'team-next', role: 'lead' }), run('OTHER_TASK', 'machine-A')],
  [{ ...team('team-first', 'machine-A'), planRun: 'plan-a', steps: [{ id: 's1', runId: 'worker-a', title: 'Work', status: 'done', worker: 0 }], workers: [{ agentName: 'Fixture' }] },
    { ...team('team-next', 'machine-A'), thread: 'team-first', continues: 'team-first', finalRun: 'final-a', steps: [{ id: 's1', runId: 'worker-a', title: 'Reused', status: 'done', worker: 0 }], workers: [{ agentName: 'Fixture' }] }]);
  source.tasks['team:team-first'] = { summary: { overview: 'Team record' }, covered: ['plan-a', 'worker-a', 'final-a'], updatedAt: time };
  source.stepChats = { 'team-first': [{ stepId: 's1', runId: 'side-chat', question: 'Keep this side question', at: time, from: 'Fixture', act: false },
    { stepId: 's1', runId: 'OTHER_TASK', question: 'Wrong team must not be imported' }] };
  importSession(cwd, source);
  const target = project('team-target');
  const oldServerBundle = exportSession(cwd); delete oldServerBundle.stepChats;
  const recoveredChats = AOWorkspace.taskSession(oldServerBundle, 'team:team-next');
  assert.equal(recoveredChats.stepChats['team-first'][0].question, 'Keep this side question');
  for (const key of ['team:team-first', 'team:team-next', 'run:worker-a']) {
    const exported = exportSession(cwd, { key });
    assert.equal(exported.scope.key, 'team:team-first');
    assert.deepEqual(exported.teams.map(t => t.id).sort(), ['team-first', 'team-next']);
    assert.deepEqual(exported.runs.map(r => r.meta.id).sort(), ['final-a', 'plan-a', 'side-chat', 'worker-a']);
    assert.deepEqual(Object.keys(exported.tasks), ['team:team-first']);
    assert.ok(!JSON.stringify(exported).includes('OTHER_TASK'));
    const liveCompatibility = AOWorkspace.taskSession(exportSession(cwd), key);
    assert.deepEqual(liveCompatibility.runs.map(r => r.meta.id).sort(), exported.runs.map(r => r.meta.id).sort());
    assert.ok(!JSON.stringify(liveCompatibility).includes('OTHER_TASK'));
    assert.equal(exported.stepChats['team-first'][0].question, 'Keep this side question');
    const result = importSession(target, exported);
    assert.equal(result.chats, key === 'team:team-first' ? 1 : 0);
    assert.equal(readStepChats(target, 'team-first').length, 1);
    assert.equal(readStepChats(target, 'team-first')[0].question, 'Keep this side question');
  }
});

test('side-chat merge order converges by timestamp and run ID while retaining the newest 200 exchanges', () => {
  const a = project('chat-order-a'), b = project('chat-order-b'), id = 'chat-order';
  const rows = Array.from({ length: 205 }, (_, i) => {
    const runId = 'chat-' + String(i).padStart(3, '0');
    return { stepId: 's1', runId, question: 'Question ' + i, at: new Date(Date.parse(time) + Math.floor(i / 2) * 1000).toISOString(), from: 'Fixture', act: false };
  });
  const source = bundle('machine-A', rows.map(row => run(row.runId, 'machine-A', { team: id, stepChat: true, teamStepId: 's1', request: { goal: row.question } })),
    [{ ...team(id, 'machine-A'), workers: [{ agentName: 'Fixture' }], steps: [{ id: 's1', runId: null, title: 'Work', status: 'done', worker: 0 }] }]);
  importSession(a, { ...source, stepChats: { [id]: rows.slice().reverse() } });
  importSession(b, { ...source, stepChats: { [id]: rows } });
  assert.deepEqual(readStepChats(a, id), readStepChats(b, id));
  assert.equal(readStepChats(a, id).length, 200);
  assert.equal(readStepChats(a, id)[0].runId, 'chat-005');
  assert.equal(readStepChats(a, id).at(-1).runId, 'chat-204');
  assert.equal(exportSession(a).runs.length, 205, 'older source conversations remain in full history');
  assert.equal(importSession(a, { ...source, stepChats: { [id]: rows } }).chats, 0, 'old dropped exchanges do not count as new on every poll');
  assert.deepEqual(readStepChats(a, id), readStepChats(b, id));
});

test('HTTP JSON exports import unchanged as a merge; Markdown downloads are explicitly reports', async () => {
  const cwd = project('http');
  importSession(cwd, bundle('machine-A', [run('http-a', 'machine-A')]));
  const server = startServer({ cwd, port: 0, version: 'test', open: false, autoSession: false });
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api/`;
  const post = body => fetch(base + 'import', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const response = await fetch(base + 'export?format=json');
    assert.match(response.headers.get('content-disposition'), /ao-session-http.json/);
    assert.match(response.headers.get('content-type'), /application\/json/);
    const original = await response.text();
    const repeated = await post(original); assert.equal(repeated.status, 200);
    assert.equal((await repeated.json()).skipped, 1);
    const added = await post(JSON.stringify(bundle('machine-B', [run('http-b', 'machine-B', { thread: 'http-a', continues: 'http-a' })])));
    assert.equal((await added.json()).added, 1);
    const conversation = await (await fetch(base + 'runs/http-b/conversation')).json();
    assert.deepEqual(conversation.turns.map(t => [t.id, t.output]), [['http-a', 'Answer http-a'], ['http-b', 'Answer http-b']]);
    importSession(cwd, bundle('machine-B', [run('http-unrelated', 'machine-B')]));
    const scoped = await fetch(base + 'export?format=json&task=run%3Ahttp-b');
    assert.match(scoped.headers.get('content-disposition'), /ao-session-http-run-http-a.json/);
    assert.deepEqual((await scoped.json()).runs.map(r => r.meta.id).sort(), ['http-a', 'http-b']);
    assert.equal((await fetch(base + 'export?task=run%3Amissing')).status, 400);
    assert.equal((await fetch(base + 'export?task=')).status, 400);
    const report = await fetch(base + 'export?format=md');
    assert.match(report.headers.get('content-disposition'), /ao-session-report-http.md/);
    const invalid = await post(await report.text());
    assert.equal(invalid.status, 400); assert.match((await invalid.json()).error, /Markdown/);
    assert.equal(exportSession(cwd).runs.length, 3);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('CLI export and import use the same JSON format and keep both machines, without calling agents', () => {
  const source = project('cli-source'), target = project('cli-target');
  importSession(source, bundle('machine-A', [run('cli-a', 'machine-A')]));
  importSession(target, bundle('machine-B', [run('cli-b', 'machine-B')]));
  const cli = path.resolve('bin/ao.js'), file = path.join(temp, 'session.json');
  const invoke = (cwd, args) => spawnSync(process.execPath, [cli, ...args], { cwd, env: process.env, encoding: 'utf8', windowsHide: true, timeout: 15000 });
  const exported = invoke(source, ['export', file]); assert.equal(exported.status, 0, exported.stderr);
  const imported = invoke(target, ['import', file]); assert.equal(imported.status, 0, imported.stderr);
  assert.equal(exportSession(target).runs.length, 2);
  const taskFile = path.join(temp, 'task-only.json');
  const scoped = invoke(target, ['export', taskFile, '--task', 'run:cli-a']); assert.equal(scoped.status, 0, scoped.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(taskFile, 'utf8')).runs.map(r => r.meta.id), ['cli-a']);
  assert.equal(invoke(target, ['export', '--task']).status, 1);
  const wrong = path.join(temp, 'wrong.md');
  assert.equal(invoke(source, ['export', wrong]).status, 1);
  assert.equal(fs.existsSync(wrong), false);
});

test('merging one task from a full export adds only that task and its missing turns; an older copy removes nothing', () => {
  const source = project('task-merge-source'), target = project('task-merge-target');
  importSession(source, bundle('machine-A', [run('t1', 'machine-A'), run('t2', 'machine-A', { thread: 't1', continues: 't1' }),
    run('t3', 'machine-A', { thread: 't1', continues: 't2' }), run('other', 'machine-A')]));
  const full = exportSession(source);
  // The receiving computer already has the first turn and a task of its own.
  importSession(target, bundle('machine-B', [run('t1', 'machine-A'), run('mine', 'machine-B')]));
  // "Merge task…" on run:t1 keeps only that conversation from the file.
  const scoped = AOWorkspace.taskSession(full, 'run:t1');
  assert.deepEqual(scoped.runs.map((r) => r.meta.id).sort(), ['t1', 't2', 't3']);
  const merged = importSession(target, scoped);
  assert.equal(merged.added, 2); assert.equal(merged.skipped, 1);
  assert.equal(readRun(target, 'other'), null, 'another task in the file is not merged');
  assert.ok(readRun(target, 'mine'), 'local-only work is kept');
  // An older, smaller copy of the task never removes turns.
  importSession(target, AOWorkspace.taskSession({ ...full, runs: full.runs.filter((r) => r.meta.id === 't1') }, 'run:t1'));
  assert.deepEqual(['t1', 't2', 't3', 'mine'].map((id) => !!readRun(target, id)), [true, true, true, true]);
  assert.throws(() => AOWorkspace.taskSession(full, 'run:missing'), /not found/);
});
