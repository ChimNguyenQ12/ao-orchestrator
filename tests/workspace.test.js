import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { test, after } from 'node:test';
import { parseActivity } from '../src/activity.js';
import { spawnSync } from 'node:child_process';
import { beginChanges, finishChanges } from '../src/changes.js';
import '../ui/workspace.js';
import { normalizeClaudeModels, queryClaudeModels } from '../src/claude-catalog.js';

// Real runner/server lifecycle with deterministic local CLIs, isolated from user accounts.
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-workspace-'));
process.env.AO_HOME = path.join(temp, 'home');
process.env.AO_DEPTH = '0';
process.env.AO_SESSIONS_DIR = '';
const cwd = path.join(temp, 'project');
fs.mkdirSync(cwd);
const { setConfig } = await import('../src/config.js');
const { saveAgent, setPolicy } = await import('../src/agents.js');
const { readRun, runsDir } = await import('../src/runner.js');
const { startServer } = await import('../src/server.js');
setConfig({ session: { auto: false, inject: false } });
const cli = path.join(temp, 'worker.cjs');
fs.writeFileSync(cli, `
const fs = require('node:fs');
let packet = '';
process.stdin.on('data', b => packet += b);
process.stdin.on('end', () => {
  const planning = packet.includes('Plan how a team of AI worker agents');
  const subtasks = [
    {id:'s1',title:'Tạo file',goal:'Create fixture result',worker:'W1',access:'write',depends_on:[]},
    {id:'s2',title:'Kiểm tra',goal:'Inspect fixture result',worker:'W2',access:'read',depends_on:['s1']}
  ];
  if (packet.includes('Parallel scenario')) {
    subtasks[0].access='read';
    subtasks[0].goal='Analyse fixture independently';
    subtasks[1].depends_on=[];
    subtasks.push({id:'s3',title:'Đối chiếu',goal:'Review parallel results',worker:'W1',access:'read',depends_on:['s1','s2']});
  }
  const output = planning ? JSON.stringify({summary:'Hai worker có bàn giao',subtasks}) : 'Kết quả kiểm thử từ worker';
  console.log(JSON.stringify({type:'assistant',message:{content:[{type:'tool_use',name:'Read',input:{file_path:'fixture.txt'}}]}}));
  setTimeout(() => {
    if (packet.includes('Create fixture result')) fs.writeFileSync('fixture.txt','worker wrote this');
    if (process.argv[3] === 'fail' && packet.includes('Inspect fixture result')) process.exit(1);
    fs.writeFileSync(process.argv[2], output);
    console.log(JSON.stringify({type:'result',result:output}));
  }, packet.includes('Stop scenario') && !planning && !packet.includes('The workers have finished') ? 2500 : packet.includes('Incremental results') && packet.includes('Inspect fixture result') && !planning ? 1200 : 220);
});
`);
const command = `node "${cli}" {outfile}`;
saveAgent({ id: 'fixture', name: 'Fixture worker', cmd: { read: command, write: command, full: command } });
saveAgent({ id: 'broken', name: 'Broken worker', cmd: { read: command + ' fail', write: command + ' fail' } });
const server = startServer({ cwd, port: 0, version: 'test', open: false });
await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}/api/`;
async function api(url, body) {
  const r = await fetch(base + url, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, data: await r.json() };
}
async function wait(url, done) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const { data } = await api(url);
    if (done(data)) return data;
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  throw new Error('Timed out: ' + url);
}
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(temp, { recursive: true, force: true });
});

test('activity shows observable tool calls, bounded and without analysis/prompt text', () => {
  const raw = ['user', 'PRIVATE PROMPT', 'thinking', 'PRIVATE REASONING', 'exec', 'node --check app.js', 'succeeded in 12ms:',
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'PRIVATE REASONING' }, { type: 'tool_use', name: 'Read', input: { file_path: 'app.js' } }] } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'file_change', changes: [{ path: 'app.js' }] } })].join('\n');
  const events = parseActivity(raw);
  assert.equal(events.length, 4);
  assert.ok(events.some((e) => e.title === 'Read' && e.detail === 'app.js'));
  assert.ok(!JSON.stringify(events).includes('PRIVATE'));
  assert.deepEqual(parseActivity('user\nA concise final report\nexec\nPRIVATE PROMPT\nthinking\nWorking on it'), []);
  assert.equal(parseActivity(raw, 2).length, 2);
});

test('Claude catalog includes fresh CLI aliases and pinned IDs without sending an inference prompt', async () => {
  const rows = [{ value: 'fable', resolvedModel: 'claude-fable-5-2', displayName: 'Fable 5.2' }, { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5' }];
  const models = normalizeClaudeModels([...rows, { value: 'unsafe;command' }]);
  assert.deepEqual(models.map((m) => m.id), ['fable', 'claude-fable-5-2', 'opus', 'claude-opus-5-5']);
  const protocolCli = path.join(temp, 'catalog.cjs');
  const requests = path.join(temp, 'catalog-requests.jsonl');
  fs.writeFileSync(protocolCli, `
const fs=require('fs'),readline=require('readline');
readline.createInterface({input:process.stdin}).on('line',line=>{
  fs.appendFileSync(${JSON.stringify(requests)},line+'\\n');
  const e=JSON.parse(line);
  console.log(JSON.stringify({type:'control_response',response:{subtype:'success',request_id:e.request_id,response:{models:${JSON.stringify(rows)},claude_code_version:'2.1.fixture'}}}));
});`);
  const result = await queryClaudeModels({ command: `node "${protocolCli}"`, cwd, timeoutMs: 3000 });
  assert.equal(result.version, '2.1.fixture');
  assert.ok(result.models.some((m) => m.id === 'claude-fable-5-2'));
  const sent = fs.readFileSync(requests, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'control_request');
  assert.equal(sent[0].request.subtype, 'initialize');
});

test('single task replies retain settings, history and existing isolated workdir; full log downloads are uncut', async () => {
  const { data: first } = await api('runs', { agent: 'fixture', goal: 'Original request', model: 'fixture-model', access: 'write', rules: ['noGit'] });
  await wait('runs/' + first.id, (r) => r.meta.status === 'done');
  const logFile = path.join(runsDir(cwd), first.id, 'log.txt');
  const full = 'START\n' + 'log line\n'.repeat(40000) + 'END\n';
  fs.writeFileSync(logFile, full);
  assert.equal(readRun(cwd, first.id, { logTail: 0 }).log, '');
  assert.ok(readRun(cwd, first.id).log.length <= 200000);
  const download = await fetch(base + 'runs/' + first.id + '/log');
  assert.equal(await download.text(), full);
  assert.match(download.headers.get('content-disposition'), /attachment/);
  // A saved worktree must be reused, rather than starting in the main project or a fresh worktree.
  const workdir = path.join(temp, 'existing-worktree'); fs.mkdirSync(workdir);
  const metaFile = path.join(runsDir(cwd), first.id, 'meta.json');
  const meta = JSON.parse(fs.readFileSync(metaFile));
  fs.writeFileSync(metaFile, JSON.stringify({ ...meta, branch: 'ao/existing', workdir }));
  // Changing the agent default must not silently expand an existing conversation's access.
  setPolicy('fixture', { access: 'full', rules: [] });
  const reply = await api(`runs/${first.id}/reply`, { goal: 'Follow-up request' });
  assert.equal(reply.status, 200);
  const duplicate = await api(`runs/${first.id}/reply`, { goal: 'Duplicate' });
  assert.equal(duplicate.status, 400);
  const second = await wait('runs/' + reply.data.id, (r) => r.meta.status === 'done');
  assert.equal(second.meta.continues, first.id);
  assert.equal(second.meta.thread, first.id);
  assert.equal(second.meta.model, 'fixture-model');
  assert.equal(second.meta.workdir, workdir);
  assert.equal(second.meta.policy.ranAs, 'write');
  assert.ok(second.meta.policy.rules.includes('noGit'));
  assert.match(second.handoff, /Original request/);
  assert.match(second.handoff, /Kết quả kiểm thử/);
  const { data } = await api(`runs/${reply.data.id}/conversation`);
  assert.deepEqual(data.turns.map((x) => x.goal), ['Original request', 'Follow-up request']);
  setPolicy('fixture', { access: '', rules: [] });
});

test('team hands dependency output to workers and continues as one conversation with the same roster and limits', async () => {
  const config = { goal: 'Original team goal', context: 'Original background', lead: { agent: 'fixture' }, workers: [{ agent: 'fixture' }, { agent: 'fixture' }], access: 'write', maxParallel: 2 };
  const first = (await api('teams', config)).data;
  const team = await wait('teams/' + first.id, (t) => ['done', 'failed'].includes(t.status));
  assert.equal(team.status, 'done', team.error);
  assert.equal(fs.readFileSync(path.join(cwd, 'fixture.txt'), 'utf8'), 'worker wrote this');
  assert.equal(team.steps[0].ranAs, 'write');
  assert.equal(team.steps[1].ranAs, 'read');
  const check = readRun(cwd, team.steps[1].runId);
  assert.match(check.handoff, /Result of earlier subtask/);
  assert.match(check.handoff, /Kết quả kiểm thử/);
  const activity = (await api(`teams/${first.id}/activity`)).data;
  assert.ok(activity.events.some((e) => e.kind === 'dispatch'));
  assert.ok(activity.events.some((e) => e.kind === 'return'));
  assert.ok(activity.runs.some((r) => r.activity.some((e) => e.title === 'Read')));
  const second = await api(`teams/${first.id}/reply`, { goal: 'Continue team work' });
  assert.equal(second.status, 200);
  assert.equal((await api(`teams/${first.id}/reply`, { goal: 'Duplicate round' })).status, 400);
  const next = await wait('teams/' + second.data.id, (t) => ['done', 'failed'].includes(t.status));
  assert.equal(next.status, 'done', next.error);
  assert.equal(next.thread, first.id);
  assert.equal(next.continues, first.id);
  assert.equal(next.access, 'write');
  assert.equal(next.maxParallel, 2);
  assert.deepEqual(next.workers, team.workers);
  assert.equal(next.context, 'Original background');
  assert.match(next.historyContext, /Original team goal/);
  assert.match(readRun(cwd, next.planRun).handoff, /Original team goal/);
  assert.equal(next.baseContext, 'Original background');
  assert.deepEqual(next.conversation.map((x) => x.goal), ['Original team goal', 'Continue team work']);
});

test('partial team results remain visible and can be continued', async () => {
  const { data } = await api('teams', { goal: 'Partial result', lead: { agent: 'fixture' }, workers: [{ agent: 'fixture' }, { agent: 'broken' }], access: 'write' });
  const team = await wait('teams/' + data.id, (t) => ['partial', 'failed', 'done'].includes(t.status));
  assert.equal(team.status, 'partial', team.error);
  assert.ok(team.conversation[0].output);
  const reply = await api(`teams/${team.id}/reply`, { goal: 'Continue partial work' });
  assert.equal(reply.status, 200);
  const next = await wait('teams/' + reply.data.id, (t) => ['partial', 'failed', 'done'].includes(t.status));
  assert.equal(next.status, 'partial');
});

test('completed step answers are returned while other workers are still running, before Lead synthesis', async () => {
  const { data } = await api('teams', { goal: 'Incremental results', lead: { agent: 'fixture' }, workers: [{ agent: 'fixture' }, { agent: 'fixture' }], access: 'write' });
  const partial = await wait('teams/' + data.id, t => t.status === 'running' && t.steps[0]?.status === 'done' && t.steps[1]?.status === 'running');
  assert.equal(partial.finalRun, null);
  assert.equal(partial.steps[1].status, 'running');
  assert.deepEqual(partial.stepResults, [{ stepId: 's1', runId: partial.steps[0].runId, output: 'Kết quả kiểm thử từ worker' }]);
  assert.equal(partial.conversation.at(-1).output, '', 'worker answers do not become the Lead answer');
  const finished = await wait('teams/' + data.id, t => ['done', 'failed'].includes(t.status));
  assert.equal(finished.status, 'done', finished.error);
  assert.deepEqual(finished.stepResults.map(r => r.stepId), ['s1', 's2']);
  assert.ok(finished.stepResults.every(r => r.output === 'Kết quả kiểm thử từ worker'));
  assert.ok(finished.conversation.at(-1).output);
});

test('independent workers overlap while dependent review waits for both results', async () => {
  const { data } = await api('teams', { goal: 'Parallel scenario', lead: { agent: 'fixture' }, workers: [{ agent: 'fixture' }, { agent: 'fixture' }], access: 'write', maxParallel: 2 });
  const team = await wait('teams/' + data.id, (t) => ['done', 'failed'].includes(t.status));
  assert.equal(team.status, 'done', team.error);
  const [one, two, review] = team.steps;
  assert.ok(Date.parse(two.startedAt) < Date.parse(one.endedAt), 'independent workers must overlap');
  assert.ok(Date.parse(review.startedAt) >= Math.max(Date.parse(one.endedAt), Date.parse(two.endedAt)));
  const run = readRun(cwd, review.runId);
  assert.equal((run.handoff.match(/Result of earlier subtask/g) || []).length, 2);
});

test('team approval holds workers until the plan is approved', async () => {
  const { data } = await api('teams', { goal: 'Approved team work', lead: { agent: 'fixture' }, workers: [{ agent: 'fixture' }, { agent: 'fixture' }], access: 'write', rules: ['ask'] });
  const planned = await wait('teams/' + data.id, (t) => t.status === 'awaiting');
  assert.ok(planned.steps.every((s) => !s.runId));
  assert.equal((await api(`teams/${data.id}/reply`, { goal: 'Skip approval' })).status, 400);
  await api(`teams/${data.id}/approve`, {});
  const team = await wait('teams/' + data.id, (t) => ['done', 'failed'].includes(t.status));
  assert.equal(team.status, 'done', team.error);
});

test('approval and agent permission limits are preserved', async () => {
  const plan = (await api('runs', { agent: 'fixture', goal: 'Plan before write', access: 'write', rules: ['ask'] })).data;
  await wait('runs/' + plan.id, (r) => r.meta.status === 'done');
  assert.equal((await api(`runs/${plan.id}/reply`, { goal: 'Do it anyway' })).status, 400);
  setPolicy('fixture', { access: 'read', rules: [] });
  const first = (await api('teams', { goal: 'Worker locked read', lead: { agent: 'fixture' }, workers: [{ agent: 'fixture' }, { agent: 'fixture' }], access: 'write' })).data;
  const team = await wait('teams/' + first.id, (t) => t.status === 'failed');
  assert.match(team.error, /below/);
  setPolicy('fixture', { access: '', rules: [] });
});

test('retry preserves completed work and reruns only the failed step and its dependants', async () => {
  saveAgent({ id: 'broken', name: 'Broken worker', cmd: { read: command + ' fail', write: command + ' fail' } });
  const first = (await api('teams', { goal: 'Parallel scenario: recover one failed worker', lead: { agent: 'fixture' }, workers: [{ agent: 'fixture' }, { agent: 'broken' }], access: 'write' })).data;
  const old = await wait('teams/' + first.id, (t) => t.status === 'partial');
  saveAgent({ id: 'broken', name: 'Broken worker', cmd: { read: command, write: command } });
  const reply = await api(`teams/${old.id}/retry`, { stepId: 's3' });
  assert.equal(reply.status, 200);
  const next = await wait('teams/' + reply.data.id, (t) => ['done', 'failed'].includes(t.status));
  assert.equal(next.status, 'done', next.error);
  assert.equal(next.planRun, old.planRun, 'must not regenerate the plan');
  assert.equal(next.steps[0].runId, old.steps[0].runId, 'successful worker must not run again');
  assert.equal(next.steps[0].reused, true);
  assert.notEqual(next.steps[1].runId, old.steps[1].runId);
  assert.equal(next.steps[2].status, 'done', 'blocked review retries its failed prerequisite too');
  assert.equal(next.thread, old.thread);
  assert.match(readRun(cwd, next.steps[2].runId).handoff, /Result of earlier subtask/);
});

test('retry turn plans the same question again; a completed step can also run again', async () => {
  const first = (await api('teams', { goal: 'Parallel scenario: retry the whole turn', lead: { agent: 'fixture' }, workers: [{ agent: 'fixture' }, { agent: 'fixture' }], access: 'write' })).data;
  const old = await wait('teams/' + first.id, (t) => ['done', 'partial', 'failed'].includes(t.status));
  const again = await api(`teams/${old.id}/retry`, { turn: true });
  assert.equal(again.status, 200, JSON.stringify(again.data));
  const next = await wait('teams/' + again.data.id, (t) => ['done', 'partial', 'failed'].includes(t.status));
  assert.equal(next.goal, old.goal); assert.equal(next.retryOf, old.id); assert.equal(next.continues, old.id); assert.equal(next.thread, old.thread);
  assert.notEqual(next.planRun, old.planRun, 'a turn retry plans again');
  assert.ok(next.steps.every((s) => !s.reused), 'nothing from the earlier attempt is reused');
  const done = next.steps.find((s) => s.status === 'done' && !next.steps.some((x) => x.dependsOn.includes(s.id)));
  const step = await api(`teams/${next.id}/retry`, { stepId: done.id });
  assert.equal(step.status, 200, JSON.stringify(step.data));
  const rerun = await wait('teams/' + step.data.id, (t) => ['done', 'partial', 'failed'].includes(t.status));
  assert.notEqual(rerun.steps.find((s) => s.id === done.id).runId, done.runId, 'the completed step ran again');
  assert.equal(rerun.planRun, next.planRun, 'a step retry keeps the plan');
  assert.equal((await api(`teams/${next.id}/retry`, { stepId: 'nope' })).status, 400);
  const historical = await api(`teams/${old.id}/retry`, { turn: true });
  assert.equal(historical.status, 200);
  const latest = await wait('teams/' + historical.data.id, (t) => ['done', 'partial', 'failed'].includes(t.status));
  assert.equal(latest.retryOf, old.id, 'retry targets the card that was clicked');
  assert.equal(latest.continues, rerun.id, 'historical retries append after the latest attempt');
  assert.ok(latest.turns.some((t) => t.id === next.id) && latest.turns.some((t) => t.id === rerun.id), 'later turns stay in the history');
  const viewedOld = (await api('teams/' + old.id)).data;
  assert.equal(viewedOld.turns.at(-1).id, latest.id, 'opening an old card can still navigate to the newest attempt');
});

test('retrying an earlier turn never reruns downstream turns; their graph metadata becomes outdated and manual retry uses the newer source', async () => {
  const first = (await api('teams', { goal: 'LINEAGE_A', access: 'read', lead: { agent: 'fixture' }, workers: [{ agent: 'fixture' }] })).data;
  const a = await wait('teams/' + first.id, t => t.status === 'done' && t.endedAt);
  fs.writeFileSync(path.join(runsDir(cwd), a.finalRun, 'output.md'), 'ORIGINAL_A_RESULT');
  await api(`teams/${a.id}/settings`, { contextMode: 'recent', historyTurns: 1 });
  const bId = (await api(`teams/${a.id}/reply`, { goal: 'LINEAGE_B' })).data.id;
  const b = await wait('teams/' + bId, t => t.status === 'done' && t.endedAt);
  const cId = (await api(`teams/${b.id}/reply`, { goal: 'LINEAGE_C' })).data.id;
  const c = await wait('teams/' + cId, t => t.status === 'done' && t.endedAt);
  const teamsDir = path.join(path.dirname(runsDir(cwd)), 'teams');
  const originalB = fs.readFileSync(path.join(teamsDir, b.id + '.json'), 'utf8');
  const originalC = fs.readFileSync(path.join(teamsDir, c.id + '.json'), 'utf8');
  const countTeams = () => fs.readdirSync(teamsDir).filter(name => name.endsWith('.json')).length;
  const before = countTeams();
  const a2Id = (await api(`teams/${a.id}/retry`, { turn: true })).data.id;
  const a2 = await wait('teams/' + a2Id, t => t.status === 'done' && t.endedAt);
  fs.writeFileSync(path.join(runsDir(cwd), a2.finalRun, 'output.md'), 'UPDATED_A_RESULT');
  assert.equal(countTeams(), before + 1, 'only the selected turn gets a new attempt');
  const staleB = (await api('teams/' + b.id)).data, staleC = (await api('teams/' + c.id)).data;
  assert.equal(staleB.status, 'done'); assert.equal(staleB.outOfDate, true);
  assert.ok(staleB.outdatedSources.some(x => x.sourceId === a.id && x.latestId === a2.id));
  assert.equal(staleC.outOfDate, true, 'a recent source can itself be outdated');
  assert.equal(staleB.finalRun, b.finalRun); assert.equal(staleC.finalRun, c.finalRun);
  assert.equal(fs.readFileSync(path.join(teamsDir, b.id + '.json'), 'utf8'), originalB);
  assert.equal(fs.readFileSync(path.join(teamsDir, c.id + '.json'), 'utf8'), originalC);
  const b2Id = (await api(`teams/${b.id}/retry`, { turn: true })).data.id;
  const b2 = await wait('teams/' + b2Id, t => t.status === 'done' && t.endedAt);
  assert.deepEqual(b2.contextSources, [a2.id]); assert.equal(b2.outOfDate, false);
  assert.match(b2.historyContext, /UPDATED_A_RESULT/); assert.doesNotMatch(b2.historyContext, /ORIGINAL_A_RESULT/);
  assert.match(readRun(cwd, b2.planRun).handoff, /UPDATED_A_RESULT/);
  assert.equal((await api('teams/' + c.id)).data.outOfDate, true, 'manual retry B does not rerun C');
  assert.equal(countTeams(), before + 2);
  const nextId = (await api(`teams/${b2.id}/reply`, { goal: 'LINEAGE_NEW_QUESTION' })).data.id;
  const next = await wait('teams/' + nextId, t => t.status === 'done' && t.endedAt);
  assert.equal(next.retryOf, null, 'a follow-up after a retry is a new question');
});

test('stopping one worker cancels its step, blocks dependants and keeps independent work running', async () => {
  const first = (await api('teams', { goal: 'Parallel scenario: Stop scenario', lead: { agent: 'fixture' }, workers: [{ agent: 'fixture' }, { agent: 'fixture' }], access: 'read', maxParallel: 2 })).data;
  const running = await wait('teams/' + first.id, (t) => t.steps?.slice(0, 2).length === 2 && t.steps.slice(0, 2).every((s) => s.runId && readRun(cwd, s.runId)?.meta.childPid));
  assert.equal((await api(`teams/${first.id}/steps/nope/stop`, {})).status, 400);
  assert.equal((await api(`teams/${first.id}/steps/s3/stop`, {})).status, 400, 'pending steps cannot be stopped as running workers');
  const stopped = await api(`teams/${first.id}/steps/s1/stop`, { runId: running.steps[1].runId, approved: true });
  assert.equal(stopped.status, 200); assert.equal(stopped.data.ok, true);
  const settled = await wait('teams/' + first.id, (t) => t.steps?.[0]?.status === 'cancelled');
  assert.equal(readRun(cwd, running.steps[0].runId).meta.status, 'cancelled');
  assert.equal(settled.steps[1].runId, running.steps[1].runId, 'transport fields cannot redirect Stop to another worker');
  const done = await wait('teams/' + first.id, (t) => ['done', 'partial', 'failed'].includes(t.status));
  assert.equal(done.status, 'partial', done.error);
  assert.equal(done.steps[1].status, 'done', 'independent work completes');
  assert.equal(done.steps[2].status, 'skipped', 'dependants do not launch');
  assert.equal(done.steps[2].runId, null);
  assert.equal((await api(`teams/${first.id}/steps/s2/stop`, {})).status, 400, 'completed steps cannot be stopped');
});

test('messages queued during a run start in order after its result and carry the conversation', async () => {
  const first = (await api('runs', { agent: 'fixture', goal: 'Queue original', access: 'read' })).data;
  const one = await api(`runs/${first.id}/queue`, { goal: 'Queued one' });
  const two = await api(`runs/${first.id}/queue`, { goal: 'Queued two' });
  assert.equal(one.data.queued.status, 'pending'); assert.equal(two.data.queued.status, 'pending');
  const result = await wait('runs/' + first.id, (r) => r.followups?.filter((x) => x.status === 'started').length === 2);
  const [a,b] = result.followups;
  const end = await wait('runs/' + b.result, (r) => r.meta.status === 'done');
  assert.equal(end.meta.continues, a.result);
  assert.match(end.handoff, /Queued one/);
  assert.match(end.handoff, /Queue original/);
  const cancel = await api(`runs/${first.id}/queue`, { goal: 'Cancel this queue item' });
  assert.equal((await api('queue/' + cancel.data.queued.id + '/cancel', {})).data.status, 'cancelled');
});

test('team queue starts a new round only after all current workers finish', async () => {
  const first = (await api('teams', { goal: 'Team queue original', lead: { agent: 'fixture' }, workers: [{ agent: 'fixture' }, { agent: 'fixture' }], access: 'write' })).data;
  await api(`teams/${first.id}/queue`, { goal: 'Team queued followup' });
  const old = await wait('teams/' + first.id, (t) => t.followups?.some((x) => x.status === 'started'));
  const item = old.followups[0];
  const next = await wait('teams/' + item.result, (t) => ['done', 'failed'].includes(t.status));
  assert.equal(next.status, 'done', next.error);
  assert.ok(Date.parse(next.startedAt) >= Date.parse(old.endedAt));
  assert.deepEqual(next.conversation.map((x) => x.goal), ['Team queue original','Team queued followup']);
});

test('project preferences retain roster and templates without storing the task goal', async () => {
  const settings = { mode: 'team', lead: { agent: 'fixture', model: 'lead-model' }, workers: [{ agent: 'fixture', model: 'worker-model' }], access: 'write', workflow: 'code-review', maxParallel: 2, goal: 'Do not retain this goal' };
  const saved = await api('preferences', { defaults: settings, template: { label: 'My code team', settings } });
  assert.equal(saved.status, 200);
  const prefs = (await api('preferences')).data;
  assert.deepEqual(prefs.defaults.workers, settings.workers);
  assert.equal(prefs.defaults.goal, undefined);
  assert.equal(prefs.templates[0].label, 'My code team');
});

test('diff compares against the dirty working tree at task start and includes new files', () => {
  const project = path.join(temp, 'diff-project'); fs.mkdirSync(project);
  assert.equal(spawnSync('git', ['init'], { cwd: project, windowsHide: true }).status, 0);
  fs.writeFileSync(path.join(project, 'file.txt'), 'original\n');
  assert.equal(spawnSync('git', ['add', 'file.txt'], { cwd: project, windowsHide: true }).status, 0);
  fs.writeFileSync(path.join(project, 'file.txt'), 'pre-existing dirty change\n');
  const artifacts = path.join(project, '.ao', 'artifacts'); beginChanges(project, artifacts);
  fs.writeFileSync(path.join(project, 'file.txt'), 'pre-existing dirty change\nnew task line\n');
  fs.writeFileSync(path.join(project, 'added.txt'), 'new file\n');
  const changes = finishChanges(project, artifacts);
  assert.deepEqual(changes.files.map((x) => x.path).sort(), ['added.txt', 'file.txt']);
  assert.match(changes.diff, /\+new task line/);
  assert.doesNotMatch(changes.diff, /ao-workspace-/);
  assert.doesNotMatch(changes.diff, /\+pre-existing dirty change/);
});

test('Markdown hides disclosure wrappers without losing answers or code examples', () => {
  const render = globalThis.AOWorkspace.markdown;
  const html = render('<details open>\n<summary>Repair result</summary>\n\n**Done**\n\n</details>\n\\</details>\n&lt;/details&gt;\n<DETAILS><SUMMARY>Notes</SUMMARY>Preserved</DETAILS>');
  assert.match(html, /Repair result/);
  assert.match(html, /<strong>Done<\/strong>/);
  assert.match(html, /Notes\s+Preserved/);
  assert.doesNotMatch(html, /details|summary|&lt;|<p>\s*<\/p>/i);
  assert.equal(render('Answer\n</details>\n\nNext paragraph'), '<p>Answer</p><p>Next paragraph</p>');
  assert.doesNotMatch(render('- Done </details>\n\n> Still visible </summary>'), /details|summary|&lt;/);
  assert.equal(render('`</details>`'), '<p><code>&lt;/details&gt;</code></p>');
  assert.equal(render('```html\n<details>\n<summary>Example</summary>\n</details>\n```'), '<pre><code>&lt;details&gt;\n&lt;summary&gt;Example&lt;/summary&gt;\n&lt;/details&gt;</code></pre>');
  const unsafe = render('<details onclick="alert(1)"><summary>Safe</summary><img src=x onerror=alert(1)></details>');
  assert.match(unsafe, /Safe/);
  assert.match(unsafe, /&lt;img/);
  assert.doesNotMatch(unsafe, /<img|onclick|details|summary/);
  assert.match(render('<details-extra>Preserved</details-extra>'), /&lt;details-extra&gt;Preserved&lt;\/details-extra&gt;/);
});

test('Markdown and graph render model text safely and expose actual dependency edges', () => {
  const html = globalThis.AOWorkspace.markdown('# Result\n\n**Done**\n\n- one\n- two\n\n```js\nconst x=1;\n```\n\n<img src=x onerror=alert(1)>\n\n[bad](javascript:alert)');
  assert.match(html, /<h2>Result<\/h2>/); assert.match(html, /<strong>Done<\/strong>/); assert.match(html, /<ul>/);
  assert.doesNotMatch(html, /<img|href="javascript:/);
  const graph = globalThis.AOWorkspace.graph({ status: 'running', lead: { agentName: '<unsafe>' }, workers: [{ agentName: 'Worker' }], steps: [{ id: 's1', title: 'First', worker: 0, status: 'done', dependsOn: [] }, { id: 's2', title: 'Second', worker: 0, status: 'running', dependsOn: ['s1'] }] });
  assert.match(graph, /handoff graph/); assert.match(graph, /graph-edge live/); assert.doesNotMatch(graph, /<unsafe>/);
});
