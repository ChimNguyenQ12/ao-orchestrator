import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, after } from 'node:test';
import { contextSettings, nativeResume, resumeCommand } from '../src/conversation-context.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-context-'));
process.env.AO_HOME = path.join(temp, 'home');
process.env.AO_DEPTH = '0'; process.env.AO_SESSIONS_DIR = '';
const { setConfig } = await import('../src/config.js');
const { saveAgent, getAgent } = await import('../src/agents.js');
const { startRun, readRun, runsDir } = await import('../src/runner.js');
const { startTeam, readTeam, continueTeam } = await import('../src/team.js');
setConfig({ session: { auto: false, inject: false } });

// Persist CLI prompts and a pretend tool result outside Orchestrator's transcript.
// Only explicit --resume / exec resume can recover that tool result.
const fake = path.join(temp, 'cli.mjs'), sessions = path.join(temp, 'sessions');
fs.mkdirSync(sessions);
fs.writeFileSync(fake, `
import fs from 'node:fs'; import path from 'node:path'; import { randomUUID } from 'node:crypto';
const args = process.argv.slice(2), adapter = args[args.indexOf('--adapter') + 1];
const dir = args[args.indexOf('--store') + 1];
const resumeAt = adapter === 'codex' ? args.indexOf('resume') : args.indexOf('--resume');
const resumed = resumeAt >= 0 ? args[resumeAt + 1] : '';
const id = resumed || randomUUID(), file = path.join(dir, id + '.json');
if (resumed && !fs.existsSync(file)) throw new Error('Missing explicit session');
let packet = ''; for await (const chunk of process.stdin) packet += chunk;
const state = resumed ? JSON.parse(fs.readFileSync(file)) : { packets: [], tool: 'RETAINED_TOOL_RESULT' };
state.packets.push(packet); fs.writeFileSync(file, JSON.stringify(state));
const goal = packet.slice(packet.lastIndexOf('\\n## Goal\\n') + 9);
const result = goal.startsWith('Plan how a team of AI worker agents')
  ? JSON.stringify({ summary: 'Context fixture plan', subtasks: [{ id: 's1', title: 'Inspect', goal: 'Inspect context fixture', worker: 'W1', access: 'read', depends_on: [] }] })
  : 'Session turns: ' + state.packets.length + ' ' + (resumed ? state.tool : 'NEW_SESSION');
const out = args.indexOf('-o'); if (out >= 0) fs.writeFileSync(args[out + 1], result);
const emit = event => console.log(JSON.stringify(event));
if (adapter === 'codex') { emit({ type: 'thread.started', thread_id: id }); emit({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }); }
if (adapter === 'claude') { emit({ type: 'system', subtype: 'init', session_id: id }); emit({ type: 'result', session_id: id, result }); }
if (adapter === 'gemini') { emit({ type: 'init', session_id: id }); emit({ type: 'message', role: 'assistant', content: result }); emit({ type: 'result', status: 'success' }); }
`);
for (const adapter of ['codex', 'claude', 'gemini']) {
  const command = `node "${fake}" --adapter ${adapter} --store "${sessions}" ${adapter === 'codex' ? 'exec ' : ''}-o {outfile} -`;
  saveAgent({ id: adapter, name: `Fake ${adapter}`, cmd: { read: command, write: command, full: command } });
}
const project = name => { const dir = path.join(temp, name); fs.mkdirSync(dir); return dir; };
const run = async (cwd, adapter, goal, extra = {}) => {
  const started = startRun({ cwd, agent: getAgent(adapter), goal, access: 'read', memory: false, ...extra });
  const meta = await started.done; assert.equal(meta.status, 'done', meta.error);
  return readRun(cwd, started.id);
};
const finishedTeam = async (cwd, id) => {
  for (const deadline = Date.now() + 20_000; Date.now() < deadline; await new Promise(r => setTimeout(r, 30))) {
    const t = readTeam(cwd, id);
    if (['done', 'partial', 'failed'].includes(t.status)) { assert.equal(t.status, 'done', t.error); return t; }
  }
  throw new Error('Team timed out');
};
after(() => fs.rmSync(temp, { recursive: true, force: true }));

for (const adapter of ['codex', 'claude', 'gemini']) test(`${adapter} resumes its explicit session by default; recent mode starts fresh; switching back restores full saved history`, async () => {
  const cwd = project(adapter);
  const first = await run(cwd, adapter, 'FIRST_PRIVATE_QUESTION');
  assert.ok(first.meta.nativeSession?.id);
  const second = await run(cwd, adapter, 'SECOND_QUESTION', { continueRun: first.meta.id });
  assert.equal(second.meta.contextHandling, 'resume');
  assert.equal(second.meta.nativeSession.id, first.meta.nativeSession.id);
  assert.match(second.output, /Session turns: 2 RETAINED_TOOL_RESULT/);
  assert.doesNotMatch(second.handoff, /FIRST_PRIVATE_QUESTION|Your earlier result/);
  assert.match(second.handoff, /Session continuation/);
  assert.doesNotMatch(second.meta.command, /--last|--continue/);

  const recent = await run(cwd, adapter, 'THIRD_QUESTION', { continueRun: second.meta.id, contextMode: 'recent', historyTurns: 1 });
  assert.equal(recent.meta.contextHandling, 'recent');
  assert.notEqual(recent.meta.nativeSession.id, second.meta.nativeSession.id);
  assert.match(recent.handoff, /SECOND_QUESTION/); assert.doesNotMatch(recent.handoff, /FIRST_PRIVATE_QUESTION/);
  assert.match(recent.handoff, /Session turns: 2 RETAINED_TOOL_RESULT/);
  const inherited = await run(cwd, adapter, 'FOURTH_QUESTION', { continueRun: recent.meta.id });
  assert.equal(inherited.meta.request.contextMode, 'recent'); assert.equal(inherited.meta.request.historyTurns, 1);
  assert.doesNotMatch(inherited.handoff, /SECOND_QUESTION/);

  const full = await run(cwd, adapter, 'FIFTH_QUESTION', { continueRun: inherited.meta.id, contextMode: 'resume' });
  assert.equal(full.meta.contextHandling, 'replay', 'a recent session cannot restore missing history by native resume alone');
  assert.match(full.handoff, /FIRST_PRIVATE_QUESTION/); assert.match(full.handoff, /FOURTH_QUESTION/);
  const resumed = await run(cwd, adapter, 'SIXTH_QUESTION', { continueRun: full.meta.id });
  assert.equal(resumed.meta.contextHandling, 'resume');
  assert.equal(resumed.meta.nativeSession.id, full.meta.nativeSession.id);
});

test('full replay keeps more than twelve turns and uncut results; recent count is editable above twelve', async () => {
  const cwd = project('legacy');
  const root = runsDir(cwd); fs.mkdirSync(root, { recursive: true });
  for (let i = 0; i < 16; i++) {
    const dir = path.join(root, 'legacy-' + i); fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ id: 'legacy-' + i, agent: 'codex', agentName: 'Old agent', goal: 'LEGACY_QUESTION_' + i, request: {}, status: 'done', continues: i ? 'legacy-' + (i - 1) : null, thread: 'legacy-0' }));
    fs.writeFileSync(path.join(dir, 'output.md'), 'RESULT_' + i + ' ' + 'x'.repeat(6000) + ' END_RESULT_' + i);
  }
  const full = await run(cwd, 'codex', 'FULL_NEXT', { continueRun: 'legacy-15' });
  assert.equal(full.meta.contextHandling, 'replay');
  assert.match(full.handoff, /LEGACY_QUESTION_0\b/); assert.match(full.handoff, /END_RESULT_0\b/);
  assert.equal((full.handoff.match(/Your earlier result/g) || []).length, 16);
  const recent = await run(cwd, 'codex', 'RECENT_NEXT', { continueRun: 'legacy-15', contextMode: 'recent', historyTurns: 14 });
  assert.doesNotMatch(recent.handoff, /LEGACY_QUESTION_[01]\b|END_RESULT_/);
  assert.match(recent.handoff, /LEGACY_QUESTION_2\b/); assert.match(recent.handoff, /RESULT_15\b/);
  assert.equal((recent.handoff.match(/Your earlier result/g) || []).length, 14);
  assert.match(recent.handoff, /Truncated for token savings/);
});

test('team Lead resumes planning and synthesis across turns; workers start independent sessions', async () => {
  const cwd = project('team');
  const first = await finishedTeam(cwd, startTeam({ cwd, goal: 'First team question', lead: { agent: 'codex' }, workers: [{ agent: 'codex' }], memory: false }));
  const plan = readRun(cwd, first.planRun), final = readRun(cwd, first.finalRun);
  assert.equal(final.meta.nativeSession.id, plan.meta.nativeSession.id);
  const next = await finishedTeam(cwd, continueTeam(cwd, first.id, 'Second team question', 'tester'));
  const nextPlan = readRun(cwd, next.planRun);
  assert.equal(nextPlan.meta.nativeSession.id, final.meta.nativeSession.id);
  assert.equal(nextPlan.meta.contextHandling, 'resume');
  assert.doesNotMatch(nextPlan.handoff, /\*\*Your earlier result:\*\*|## Conversation so far/);
  assert.notEqual(readRun(cwd, next.steps[0].runId).meta.nativeSession.id, readRun(cwd, first.steps[0].runId).meta.nativeSession.id);
  const recent = await finishedTeam(cwd, continueTeam(cwd, next.id, 'Third team question', 'tester', null, { contextMode: 'recent', historyTurns: 1 }));
  const recentPlan = readRun(cwd, recent.planRun);
  assert.notEqual(recentPlan.meta.nativeSession.id, nextPlan.meta.nativeSession.id);
  assert.match(recentPlan.handoff, /Second team question/); assert.doesNotMatch(recentPlan.handoff, /First team question/);
});

test('native sessions never cross agent, host or working directory, and command flags remain on the Codex parent', () => {
  const previous = { agent: 'codex', nativeSession: { adapter: 'codex', id: 'session-one', host: 'this-host', workdir: '/project' } };
  const args = { agent: { id: 'codex', sessionAdapter: 'codex' }, previous, host: 'this-host', workdir: '/project', contextMode: 'resume' };
  assert.equal(nativeResume(args), 'session-one');
  for (const changed of [{ host: 'other-host' }, { workdir: '/other' }, { agent: { id: 'other', sessionAdapter: 'codex' } }, { contextMode: 'recent' }, { previous: { ...previous, status: 'running' } }]) assert.equal(nativeResume({ ...args, ...changed }), '');
  assert.equal(resumeCommand('codex exec --sandbox read-only --json -o answer - --add-dir folder', 'codex', 'session-one'), 'codex exec --sandbox read-only --json -o answer --add-dir folder resume session-one -');
  for (const input of [{ contextMode: 'invalid' }, { historyTurns: 0 }, { historyTurns: 101 }, { historyTurns: 1.5 }]) assert.throws(() => contextSettings(input));
});
