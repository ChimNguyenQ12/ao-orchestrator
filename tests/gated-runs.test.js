import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { parseCommands } from '../src/commands.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-gated-'));
process.env.AO_HOME = path.join(temp, 'home');
process.env.AO_DEPTH = '0'; process.env.AO_SESSIONS_DIR = '';
const { setConfig } = await import('../src/config.js');
const { startRun, setCommandGate, readRun } = await import('../src/runner.js');
setConfig({ session: { auto: false, inject: false } });

// A fake gate records what the runner asked for; the CLI is node itself, so nothing real is called.
const opened = [];
setCommandGate({ open(o) { opened.push(o); const bin = path.join(o.dir, 'gate-bin'); fs.mkdirSync(bin, { recursive: true });
  return { token: 't', env: { AO_GATE_URL: 'http://127.0.0.1:1/api/gate/t' }, bin, settingsFile: o.hook ? path.join(o.dir, 'gate-settings.json') : '', close() {} }; } });
const project = path.join(temp, 'project'); fs.mkdirSync(project);
const cli = `"${process.execPath}" -e "process.stdin.resume();process.stdin.on('end',()=>console.log('ok'))"`;
const agent = (extra) => ({ id: 'fixture', name: 'Fixture', cmd: { read: cli, write: cli, full: cli }, policy: { access: '', rules: [] }, ...extra });
const gated = { cwd: project, goal: 'Restart the service', access: 'full', rules: ['askCmd'], memory: false };

test('a CLI that cannot ask before each command is refused instead of running unchecked', () => {
  assert.throws(() => startRun({ ...gated, agent: agent() }), /cannot ask before each command/);
  assert.equal(opened.length, 0);
});

test('Codex with approvals runs through the app-server driver; Claude gets the PreToolUse hook', async () => {
  const codex = startRun({ ...gated, team: 'team-codex', agent: agent({ id: 'codex', name: 'Codex', approvals: 'app-server' }), model: 'gpt-x', reasoningEffort: 'high',
    workspaces: [{ id: 'this-computer', label: 'This computer', path: 'C:/', computer: true, write: true }] });
  assert.match(codex.meta.command, /codex-driver\.js" --bin .* --outfile .* --cwd .* --model "?gpt-x"? --effort "?high"?/);
  assert.equal(codex.meta.gated, true); assert.equal(opened.at(-1).local, true); assert.equal(opened.at(-1).hook, false);
  assert.equal(codex.meta.workspaces[0].write, true, 'explicit Full access with command approval keeps whole-computer scope');
  assert.equal(opened.at(-1).allowAdmin, process.platform === 'win32');
  assert.equal(opened.at(-1).cwd, project);
  if (process.platform === 'win32') assert.match(readRun(project, codex.id).handoff, /ao-admin --encoded-command/);
  assert.doesNotMatch(codex.meta.command, /--add-dir/, 'the approval driver must not provision ACLs on drive roots');
  assert.equal(opened.at(-1).teamId, 'team-codex');
  await codex.done;
  const claude = startRun({ ...gated, agent: agent({ id: 'claude', name: 'Claude', format: 'claude' }) });
  assert.match(claude.meta.command, /--settings .*gate-settings\.json/); assert.equal(opened.at(-1).hook, true);
  await claude.done;
  const plain = startRun({ cwd: project, goal: 'Look', access: 'full', rules: [], memory: false, agent: agent({ id: 'codex', approvals: 'app-server' }) });
  assert.doesNotMatch(plain.meta.command, /codex-driver/, 'without the rule, Codex keeps its normal command'); await plain.done;
});

test('Gemini streams visible progress and keeps the final answer as plain text', async () => {
  const fixture = path.join(temp, 'gemini-stream.cjs');
  fs.writeFileSync(fixture, `
    const events = [
      { type:'init', session_id:'fixture' },
      { type:'message', role:'user', content:'PRIVATE PROMPT' },
      { type:'message', role:'assistant', delta:true, content:'Checking the file.' },
      { type:'tool_use', tool_name:'run_shell_command', tool_id:'tool-1', parameters:{command:'node --version'} },
      { type:'tool_result', tool_id:'tool-1', status:'success', output:'Fixture result' },
      { type:'message', role:'assistant', delta:true, content:'Check ' },
      { type:'message', role:'assistant', delta:true, content:'passed.' },
      { type:'result', status:'success' }
    ];
    process.stdin.resume();
    process.stdin.on('end', () => events.forEach(e => console.log(JSON.stringify(e))));
  `);
  const run = startRun({ cwd: project, goal: 'Check fixture', access: 'read', rules: [], memory: false,
    agent: agent({ id: 'gemini', format: 'gemini-stream', cmd: { read: `"${process.execPath}" "${fixture}"` } }) });
  assert.equal((await run.done).status, 'done');
  const result = readRun(project, run.id);
  assert.equal(result.output, 'Check passed.');
  assert.deepEqual(result.activity.filter(e => e.kind === 'progress').map(e => e.detail), ['Checking the file.', 'Check passed.']);
  assert.ok(result.activity.some(e => e.title === 'Run command' && e.detail === 'node --version' && e.more?.output === 'Fixture result'));
  assert.doesNotMatch(JSON.stringify(result.activity), /PRIVATE PROMPT/);
  assert.deepEqual(parseCommands(result.log).map(({ command, status, output }) => ({ command, status, output })),
    [{ command: 'node --version', status: 'ok', output: 'Fixture result' }]);
});

// Last in this file: it swaps the fake gate for one that reports approval waits.
test('time spent waiting for the user\'s approval does not count toward the run timeout', { timeout: 30_000 }, async () => {
  // The agent works for ~4 s against a 3 s limit; the gate reports that almost all of it was spent waiting for approval.
  const script = path.join(temp, 'slow-agent.cjs');
  fs.writeFileSync(script, `process.stdin.resume(); process.stdin.on('end', () => setTimeout(() => console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'rendered' })), 4000));`);
  const slow = `"${process.execPath}" "${script}"`;
  const claude = agent({ id: 'claude', name: 'Claude', format: 'claude', cmd: { read: slow, write: slow, full: slow } });
  let since = Date.now();
  setCommandGate({ open(o) { const bin = path.join(o.dir, 'gate-bin'); fs.mkdirSync(bin, { recursive: true }); since = Date.now();
    return { token: 't', env: {}, bin, settingsFile: path.join(o.dir, 'gate-settings.json'), close() {} }; }, waitedMs: () => Math.max(0, Date.now() - since - 500) });
  const waited = await startRun({ ...gated, agent: claude, timeoutMin: 0.05 }).done;
  assert.equal(waited.status, 'done', 'not cut off while waiting for approval: ' + JSON.stringify({ error: waited.error, exit: waited.exitCode }));
  // Without approvals the same work hits the limit, and says so.
  const plain = await startRun({ cwd: project, goal: 'Render', access: 'full', rules: [], memory: false, agent: claude, timeoutMin: 0.05 }).done;
  assert.equal(plain.status, 'timeout');
  assert.match(plain.error, /^Timed out after \d+ minutes of work/);
});

test('a command left waiting for approval too long stops the run with that reason', { timeout: 30_000 }, async () => {
  const script = path.join(temp, 'waiting-agent.cjs');
  fs.writeFileSync(script, `process.stdin.resume(); process.stdin.on('end', () => setTimeout(() => {}, 20000));`);
  const cmd = `"${process.execPath}" "${script}"`;
  const claude = agent({ id: 'claude', name: 'Claude', format: 'claude', cmd: { read: cmd, write: cmd, full: cmd } });
  let since = Date.now();
  setCommandGate({ open(o) { const bin = path.join(o.dir, 'gate-bin'); fs.mkdirSync(bin, { recursive: true }); since = Date.now();
    return { token: 't', env: {}, bin, settingsFile: path.join(o.dir, 'gate-settings.json'), close() {} }; },
    waitedMs: () => Date.now() - since, oldestPending: () => ({ ms: Date.now() - since, command: 'systemctl restart nginx', where: 'web1 (ops@10.0.0.5)' }) });
  process.env.AO_APPROVAL_TIMEOUT_MIN = '0.03'; // ~2 s
  try {
    const m = await startRun({ ...gated, agent: claude, timeoutMin: 5 }).done;
    assert.equal(m.status, 'timeout');
    assert.match(m.error, /^Timed out waiting for approval: this command waited \d+ minutes for your decision on web1 \(ops@10\.0\.0\.5\) and was not approved or denied: systemctl restart nginx/);
  } finally { delete process.env.AO_APPROVAL_TIMEOUT_MIN; }
});

test('task rule "Run as root on servers" opens the gate with per-server sudo passwords; off by default and only with Full access', async () => {
  const ssh = { configFile: path.join(temp, 'task-ssh.conf'), env: {}, hosts: [{ alias: 'web1', host: '10.0.0.5', user: 'ops' }, { alias: 'db1', host: '10.0.0.6', user: 'dba' }],
    loginPassword: (alias) => ({ web1: 'TASK_SUDO_WEB', db1: '' })[alias] || '' };
  const base = { cwd: project, goal: 'Restart nginx', memory: false, ssh, hosts: ssh.hosts };
  // Earlier tests replaced the recording gate; record again.
  setCommandGate({ open(o) { opened.push(o); const bin = path.join(o.dir, 'gate-bin'); fs.mkdirSync(bin, { recursive: true });
    return { token: 't', env: { AO_GATE_URL: 'http://127.0.0.1:1/api/gate/t' }, bin, settingsFile: o.hook ? path.join(o.dir, 'gate-settings.json') : '', close() {} }; } });
  const before = opened.length;
  const off = startRun({ ...base, access: 'full', rules: [], agent: agent() });
  assert.equal(opened.length, before, 'no sudo, no approval: the agent keeps the plain SSH config'); assert.equal(off.meta.sudo, undefined); await off.done;
  const auto = startRun({ ...base, access: 'full', rules: ['serverSudo'], agent: agent() });
  const o = opened.at(-1);
  assert.equal(o.autoApprove, true); assert.equal(o.readOnly, false);
  assert.equal(o.sudo.passwordFor('web1'), 'TASK_SUDO_WEB'); assert.equal(o.sudo.passwordFor('db1'), '', 'no saved password: sudo -n');
  const r = readRun(project, auto.id);
  assert.equal(r.meta.sudo, true); assert.match(r.handoff, /Sudo mode is on/); assert.match(r.handoff, /ao-ssh <alias>/);
  assert.ok(!JSON.stringify(r.meta).includes('TASK_SUDO_WEB') && !r.handoff.includes('TASK_SUDO_WEB')); await auto.done;
  const approved = startRun({ ...base, access: 'full', rules: ['askCmd', 'serverSudo'], agent: agent({ id: 'claude', name: 'Claude', format: 'claude' }) });
  assert.equal(opened.at(-1).autoApprove, false, 'approval still asks before changes'); assert.ok(opened.at(-1).sudo); await approved.done;
  const count = opened.length;
  const write = startRun({ ...base, access: 'write', rules: ['serverSudo'], agent: agent() });
  const plan = startRun({ ...base, access: 'full', rules: ['ask', 'serverSudo'], agent: agent() });
  assert.equal(opened.length, count, 'needs Full access; the plan step runs without sudo'); await Promise.all([write.done, plan.done]);
});
