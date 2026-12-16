import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { test, after } from 'node:test';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-conversation-settings-'));
process.env.AO_HOME = path.join(temp, 'home');
process.env.AO_DEPTH = '0'; process.env.AO_SESSIONS_DIR = '';
const { setConfig } = await import('../src/config.js');
const { saveAgent } = await import('../src/agents.js');
const { readRun } = await import('../src/runner.js');
const { startServer } = await import('../src/server.js');
const { createGateway } = await import('../src/gateway.js');
setConfig({ session: { auto: false, inject: false } });
const cwd = path.join(temp, 'project'); fs.mkdirSync(cwd);
const cli = path.join(temp, 'fixture.cjs');
fs.writeFileSync(cli, `
const fs = require('node:fs'); let packet = '';
process.stdin.on('data', b => packet += b);
process.stdin.on('end', () => {
  const output = packet.includes('Plan how a team of AI worker agents')
    ? JSON.stringify({ summary: 'Fixture plan', subtasks: [{ id: 's1', title: 'Check', goal: 'Fixture check', worker: 'W1', access: 'full', hosts: packet.includes('## Servers (SSH)') ? ['H1'] : [], depends_on: [] }] })
    : 'Fixture result';
  setTimeout(() => { fs.writeFileSync(process.argv[2], output); console.log(output); }, 250);
});`);
const command = `node "${cli}" {outfile}`;
for (const id of ['fixture', 'fixture2']) saveAgent({ id, name: id, cmd: { read: command, write: command, full: command } });
const server = startServer({ cwd, port: 0, version: 'test', open: false, autoSession: false, sshDiscovery: () => ({ hosts: [] }) });
await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}/api/`;
async function api(url, body) {
  const r = await fetch(base + url, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, data: await r.json() };
}
async function until(url, check) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const { data } = await api(url); if (check(data)) return data;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error('Timed out: ' + url);
}
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  assert.equal(path.dirname(path.resolve(temp)), path.resolve(os.tmpdir()));
  assert.ok(path.basename(temp).startsWith('ao-conversation-settings-'));
  fs.rmSync(temp, { recursive: true, force: true });
});

test('default and per-host credential choices survive task creation, saved settings and follow-ups', async () => {
  const { unlock, saveCredential } = await import('../src/vault.js');
  const { currentUser } = await import('../src/auth.js');
  const uid = currentUser().id;
  unlock(uid, 'fixture-vault-password');
  const first = await saveCredential(uid, { label: 'First fixture login', user: 'deploy', authMode: 'password', password: 'fixture-password' });
  const replacement = await saveCredential(uid, { label: 'Replacement fixture login', user: 'release', authMode: 'password', password: 'fixture-password' });
  for (const kind of ['runs', 'teams']) {
    const hostLoginSettings = { defaultCredentialId: first.id, hosts: [{ user: 'ops', credentialId: '' }, { user: 'admin', credentialId: first.id }] };
    const hosts = [{ host: 'default-fixture.invalid', user: 'ops', credentialId: first.id }, { host: 'override-fixture.invalid', user: 'admin', credentialId: first.id }];
    const body = { goal: 'Fixture credential inheritance', access: 'full', hosts, hostLoginSettings, ...(kind === 'runs' ? { agent: 'fixture' } : { lead: { agent: 'fixture' }, workers: [{ agent: 'fixture' }] }) };
    const created = await api(kind, body);
    assert.equal(created.status, 200, created.data.error);
    const id = created.data.id, url = `${kind}/${id}`;
    await until(url, x => kind === 'runs' ? x.meta.status === 'done' : ['done', 'failed'].includes(x.status));
    assert.deepEqual((await api(url + '/settings')).data.hostLoginSettings, hostLoginSettings);
    const updatedLogins = { ...hostLoginSettings, defaultCredentialId: replacement.id };
    const updatedHosts = [{ ...hosts[0], credentialId: replacement.id }, hosts[1]];
    const saved = await api(url + '/settings', { hosts: updatedHosts, hostLoginSettings: { ...updatedLogins, untrusted: 'discard' } });
    assert.equal(saved.status, 200, saved.data.error);
    assert.deepEqual(saved.data.hostLoginSettings, updatedLogins);
    assert.equal((await api(url + '/settings', { hosts: updatedHosts, hostLoginSettings: { ...updatedLogins, hosts: [] } })).status, 400);
    const reply = await api(url + '/reply', { goal: 'Continue with the selected credentials' });
    const next = await until(`${kind}/${reply.data.id}`, x => kind === 'runs' ? x.meta.status === 'done' : ['done', 'failed'].includes(x.status));
    assert.deepEqual((next.meta || next).hostLoginSettings, updatedLogins);
    assert.deepEqual((next.meta || next).hosts.map(h => h.credentialId), [replacement.id, first.id]);
    assert.deepEqual((await api(`${kind}/${reply.data.id}/settings`)).data.hostLoginSettings, updatedLogins);
    // Older clients can replace the targets without carrying stale inheritance metadata.
    const cleared = await api(url + '/settings', { hosts: [] });
    assert.equal(cleared.status, 200, cleared.data.error); assert.equal(cleared.data.hostLoginSettings, null);
  }
});

test('single replies apply changed permissions, folders, agent, model and selected SSH servers', async () => {
  const folder = path.join(temp, 'reference'); fs.mkdirSync(folder);
  const workspace = (await api('workspaces', { path: folder, label: 'Reference', write: true })).data.workspace;
  const { data: first } = await api('runs', { agent: 'fixture', goal: 'Original question', access: 'read', context: 'Old context' });
  await until('runs/' + first.id, (r) => r.meta.status === 'done');
  const selected = [{ host: 'selected.invalid', user: 'ops', port: '2222', label: 'Selected server' }];
  const settings = await api(`runs/${first.id}/settings`, { agent: 'fixture2', model: 'new-model', access: 'full', rules: ['noGit'], context: 'Updated context',
    constraints: 'Keep services running', expected: 'Report per server', workspaces: [{ id: workspace.id, write: true }], hosts: selected, cwd: 'UNTRUSTED', role: 'lead', approved: true });
  assert.equal(settings.status, 200, settings.data.error);
  assert.equal(settings.data.cwd, undefined); assert.equal(settings.data.approved, undefined);
  assert.equal((await api(`runs/${first.id}`)).data.meta.policy.access, 'read', 'old turn is unchanged');
  const reply = await api(`runs/${first.id}/reply`, { goal: 'Check selected server' });
  assert.equal(reply.status, 200, reply.data.error);
  const second = await until('runs/' + reply.data.id, (r) => r.meta.status === 'done');
  const history = (await api(`runs/${second.meta.id}/conversation`)).data.turns;
  assert.equal(history.at(-1).endedAt, second.meta.endedAt);
  assert.equal(history[0].endedAt, readRun(cwd, first.id).meta.endedAt);
  assert.equal(second.meta.agent, 'fixture2'); assert.equal(second.meta.model, 'new-model');
  assert.equal(second.meta.cwd, cwd); assert.equal(second.meta.role, 'worker');
  assert.equal(second.meta.policy.access, 'full'); assert.ok(second.meta.policy.rules.includes('noGit'));
  assert.equal(second.meta.workspaces[0].path, folder); assert.equal(second.meta.workspaces[0].write, true);
  assert.equal(second.meta.ssh.hosts[0].host, 'selected.invalid'); assert.equal(second.meta.ssh.hosts[0].port, '2222');
  assert.match(second.handoff, /Updated context/); assert.match(second.handoff, /Keep services running/); assert.match(second.handoff, /Original question/);
  // Clear selected servers and lower access through the original turn URL.
  assert.equal((await api(`runs/${first.id}/settings`, { access: 'read', hosts: [] })).status, 200);
  const thirdId = (await api(`runs/${first.id}/reply`, { goal: 'Local analysis' })).data.id;
  const third = await until('runs/' + thirdId, (r) => r.meta.status === 'done');
  assert.equal(third.meta.continues, second.meta.id); assert.equal(third.meta.thread, first.id);
  assert.equal(third.meta.policy.access, 'read'); assert.equal(third.meta.workspaces[0].write, false); assert.equal(third.meta.ssh, null);
  assert.deepEqual((await api(`runs/${thirdId}/settings`)).data.hosts, []);
});

test('context settings are validated, persisted and applied to subsequent replies without accepting a client session id', async () => {
  const first = await api('runs', { agent: 'fixture', goal: 'Context original question', access: 'read', nativeSession: { id: 'UNTRUSTED' } });
  const original = await until('runs/' + first.data.id, r => r.meta.status === 'done');
  assert.equal(original.meta.request.contextMode, 'resume'); assert.equal(original.meta.request.historyTurns, 12);
  assert.equal(original.meta.nativeSession, undefined);
  for (const invalid of [{ contextMode: 'invalid' }, { historyTurns: 0 }, { historyTurns: 101 }, { historyTurns: 1.5 }]) assert.equal((await api(`runs/${first.data.id}/settings`, invalid)).status, 400);
  const saved = await api(`runs/${first.data.id}/settings`, { contextMode: 'recent', historyTurns: 3 });
  assert.equal(saved.status, 200); assert.equal(saved.data.historyTurns, 3);
  const reply = await api(`runs/${first.data.id}/reply`, { goal: 'Context next question' });
  const next = await until('runs/' + reply.data.id, r => r.meta.status === 'done');
  assert.equal(next.meta.request.contextMode, 'recent'); assert.equal(next.meta.request.historyTurns, 3);
  assert.match(next.handoff, /Context original question/);
  assert.equal(original.meta.request.contextMode, 'resume', 'previous turns keep their original settings');
});

test('queued team replies load the latest saved roster, rules, folders and execution options', async () => {
  const folder = path.join(temp, 'team-reference'); fs.mkdirSync(folder);
  const workspace = (await api('workspaces', { path: folder, label: 'Team reference', write: true })).data.workspace;
  const first = (await api('teams', { goal: 'Original team question', context: 'First context', access: 'write', lead: { agent: 'fixture' }, workers: [{ agent: 'fixture' }, { agent: 'fixture' }], maxParallel: 2 })).data;
  const queued = (await api(`teams/${first.id}/queue`, { goal: 'Next team question' })).data.queued;
  const saved = await api(`teams/${first.id}/settings`, { access: 'read', rules: ['noGit'], context: 'Latest context', constraints: 'Latest constraint', expected: 'Latest result',
    workflow: 'analysis', maxParallel: 1, lead: { agent: 'fixture2', model: 'lead-next' }, workers: [{ agent: 'fixture2', model: 'worker-next' }], hosts: [], workspaces: [{ id: workspace.id, write: true }] });
  assert.equal(saved.status, 200, saved.data.error);
  const original = await until('teams/' + first.id, (t) => t.followups?.some((q) => q.id === queued.id && q.status === 'started'));
  assert.equal(original.access, 'write'); assert.equal(original.workers.length, 2);
  const nextId = original.followups.find((q) => q.id === queued.id).result;
  const next = await until('teams/' + nextId, (t) => ['done', 'failed'].includes(t.status));
  assert.equal(next.status, 'done', next.error);
  assert.equal(next.goal, 'Next team question'); assert.equal(next.continues, first.id);
  assert.equal(next.access, 'read'); assert.equal(next.workflow, 'analysis'); assert.equal(next.maxParallel, 1);
  assert.equal(next.lead.agent, 'fixture2'); assert.equal(next.lead.model, 'lead-next'); assert.equal(next.workers.length, 1);
  const worker = readRun(cwd, next.steps[0].runId);
  assert.equal(worker.meta.model, 'worker-next'); assert.equal(worker.meta.policy.ranAs, 'read');
  assert.equal(worker.meta.workspaces[0].path, folder); assert.equal(worker.meta.workspaces[0].write, false);
  assert.match(worker.handoff, /Latest context/); assert.match(worker.handoff, /Latest constraint/); assert.match(worker.handoff, /Latest result/);
  assert.match(worker.handoff, /Original team question/);
  assert.equal((await api(`teams/${first.id}/settings`)).data.workflow, 'analysis');
});

test('team follow-ups replace selected servers and can return to local read-only execution', async () => {
  const first = (await api('teams', { goal: 'Check original server', access: 'full', lead: { agent: 'fixture' }, workers: [{ agent: 'fixture' }],
    hosts: [{ host: 'old-team.invalid', user: 'ops' }] })).data;
  await until('teams/' + first.id, (t) => ['done', 'failed'].includes(t.status));
  assert.equal((await api(`teams/${first.id}/settings`, { hosts: [{ host: 'new-team.invalid', user: 'ops' }] })).status, 200);
  const reply = (await api(`teams/${first.id}/reply`, { goal: 'Check replacement server' })).data;
  const next = await until('teams/' + reply.id, (t) => ['done', 'failed'].includes(t.status));
  assert.equal(next.status, 'done', next.error); assert.equal(next.hosts[0].host, 'new-team.invalid');
  const worker = readRun(cwd, next.steps[0].runId);
  assert.equal(worker.meta.ssh.hosts[0].host, 'new-team.invalid'); assert.doesNotMatch(worker.handoff, /old-team\.invalid/);
  assert.equal((await api(`teams/${reply.id}/settings`, { hosts: [], access: 'read' })).status, 200);
  const localId = (await api(`teams/${reply.id}/reply`, { goal: 'Local review only' })).data.id;
  const local = await until('teams/' + localId, (t) => ['done', 'failed'].includes(t.status));
  assert.equal(local.turns.at(-1).endedAt, local.endedAt);
  assert.equal(local.turns.find(t => t.id === next.id).endedAt, next.endedAt);
  assert.equal(local.conversation.at(-1).endedAt, local.endedAt);
  assert.equal(local.status, 'done', local.error); assert.deepEqual(local.hosts, []);
  assert.equal(readRun(cwd, local.steps[0].runId).meta.ssh, null);
});

test('saved SSH Workspace metadata is refreshed for follow-ups without granting connection access', async () => {
  const { data: { host } } = await api('ssh/hosts', { host: 'inventory.invalid', user: 'ops', label: 'Workspace server', password: 'PRIVATE_SECRET' });
  const first = (await api('runs', { agent: 'fixture', goal: 'List your SSH connections', access: 'read' })).data;
  const turn = await until('runs/' + first.id, (r) => r.meta.status === 'done');
  assert.match(turn.handoff, /SSH Workspace inventory/); assert.match(turn.handoff, /Workspace server/); assert.match(turn.handoff, /inventory\.invalid/);
  assert.match(turn.handoff, /If none are assigned/); assert.doesNotMatch(turn.handoff, /PRIVATE_SECRET/);
  assert.equal(turn.meta.ssh, null);
  await api('ssh/hosts', { ...host, label: 'Renamed workspace server' });
  const next = (await api(`runs/${first.id}/reply`, { goal: 'Check inventory again' })).data;
  const updated = await until('runs/' + next.id, (r) => r.meta.status === 'done');
  assert.match(updated.handoff, /Renamed workspace server/); assert.equal(updated.meta.ssh, null);
  const team = (await api('teams', { goal: 'Explain your SSH inventory', access: 'read', lead: { agent: 'fixture' }, workers: [{ agent: 'fixture' }] })).data;
  const complete = await until('teams/' + team.id, (t) => ['done', 'failed'].includes(t.status));
  assert.equal(complete.status, 'done', complete.error);
  assert.match(readRun(cwd, complete.planRun).handoff, /Renamed workspace server/);
  assert.match(readRun(cwd, complete.steps[0].runId).handoff, /Renamed workspace server/);
  assert.equal(readRun(cwd, complete.steps[0].runId).meta.ssh, null);
});

test('settings cannot grant approval through JSON and survive a gateway restart', async () => {
  const first = (await api('runs', { agent: 'fixture', goal: 'Approval test', access: 'read' })).data;
  await until('runs/' + first.id, (r) => r.meta.status === 'done');
  const saved = await api(`runs/${first.id}/settings`, { access: 'write', rules: ['ask'], approved: true, internalApproval: true });
  assert.equal(saved.status, 200);
  const next = (await api(`runs/${first.id}/reply`, { goal: 'Needs approval' })).data;
  const awaiting = await until('runs/' + next.id, (r) => r.meta.status === 'done');
  assert.equal(awaiting.meta.awaitingApproval, true); assert.equal(awaiting.meta.policy.ranAs, 'read');
  assert.equal(awaiting.meta.approvedFrom, null);
  const separate = path.join(temp, 'restart'); fs.mkdirSync(separate);
  let gateway = createGateway({ cwd: separate, autoDrain: false, sshInventory: () => [] });
  const id = await gateway.start('runs', { agent: 'fixture', goal: 'Persistence', access: 'read' });
  while (readRun(separate, id).meta.status === 'running') await new Promise((resolve) => setTimeout(resolve, 30));
  await gateway.saveSettings('runs', id, { access: 'full', context: 'Persisted context' }); gateway.close();
  gateway = createGateway({ cwd: separate, autoDrain: false, sshInventory: () => [] });
  try { assert.equal(gateway.settings('runs', id).access, 'full'); assert.equal(gateway.settings('runs', id).context, 'Persisted context'); }
  finally { gateway.close(); }
});

test('SSH plan approval uses its assigned servers while changed settings apply to the following turn', async () => {
  const first = (await api('runs', { agent: 'fixture', goal: 'Check server with approval', access: 'full', rules: ['ask'],
    hosts: [{ host: 'planned.invalid', user: 'ops' }] })).data;
  await until('runs/' + first.id, (r) => r.meta.status === 'done');
  assert.equal((await api(`runs/${first.id}/settings`, { access: 'read', rules: [], hosts: [] })).status, 200);
  const approved = await api(`runs/${first.id}/approve`, {});
  assert.equal(approved.status, 200, approved.data.error);
  const executed = await until('runs/' + approved.data.id, (r) => r.meta.status === 'done');
  assert.equal(executed.meta.policy.ranAs, 'full');
  assert.equal(executed.meta.ssh.hosts[0].host, 'planned.invalid');
  assert.match(executed.handoff, /Remote machines \(SSH\)/);
  const next = (await api(`runs/${approved.data.id}/reply`, { goal: 'Now just read local files' })).data;
  const local = await until('runs/' + next.id, (r) => r.meta.status === 'done');
  assert.equal(local.meta.policy.ranAs, 'read'); assert.equal(local.meta.ssh, null);
});

test('Start task reasoning reaches native CLI arguments and persists through replies, approval and team members', async () => {
  // Every provider is a local fixture process; no real agent or account is called.
  for (const id of ['codex', 'claude']) saveAgent({ id, name: id + ' fixture', cmd: { read: command, write: command, full: command } });
  const first = await api('runs', { agent: 'codex', goal: 'Reason with high effort', access: 'read', reasoningEffort: 'high' });
  assert.equal(first.status, 200, first.data.error);
  let run = await until('runs/' + first.data.id, r => r.meta.status === 'done');
  assert.equal(run.meta.reasoningEffort, 'high'); assert.match(run.meta.command, /model_reasoning_effort=high/);
  const follow = await api(`runs/${first.data.id}/reply`, { goal: 'Keep the effort' });
  run = await until('runs/' + follow.data.id, r => r.meta.status === 'done');
  assert.equal(run.meta.reasoningEffort, 'high');
  assert.equal((await api(`runs/${run.meta.id}/settings`, { reasoningEffort: '' })).status, 200);
  const defaults = await api(`runs/${run.meta.id}/reply`, { goal: 'Use defaults' });
  run = await until('runs/' + defaults.data.id, r => r.meta.status === 'done');
  assert.equal(run.meta.reasoningEffort, ''); assert.doesNotMatch(run.meta.command, /model_reasoning_effort=/);
  const plan = await api('runs', { agent: 'claude', goal: 'Plan with max effort', access: 'write', reasoningEffort: 'max', rules: ['ask'] });
  const planned = await until('runs/' + plan.data.id, r => r.meta.status === 'done');
  assert.equal(planned.meta.awaitingApproval, true); assert.match(planned.meta.command, /--effort max/);
  const approved = await api(`runs/${plan.data.id}/approve`, {});
  run = await until('runs/' + approved.data.id, r => r.meta.status === 'done');
  assert.equal(run.meta.reasoningEffort, 'max'); assert.match(run.meta.command, /--effort max/);
  assert.equal((await api('runs', { agent: 'codex', goal: 'Invalid level', reasoningEffort: 'high;command' })).status, 400);
  assert.equal((await api('runs', { agent: 'fixture', goal: 'Unsupported provider', reasoningEffort: 'high' })).status, 400);
  const teamStart = await api('teams', { goal: 'Independent effort levels', access: 'read', lead: { agent: 'claude', reasoningEffort: 'high' }, workers: [{ agent: 'codex', reasoningEffort: 'ultra' }] });
  assert.equal(teamStart.status, 200, teamStart.data.error);
  const team = await until('teams/' + teamStart.data.id, t => ['done', 'failed'].includes(t.status));
  assert.equal(team.status, 'done', team.error);
  assert.equal(readRun(cwd, team.planRun).meta.reasoningEffort, 'high');
  assert.equal(readRun(cwd, team.finalRun).meta.reasoningEffort, 'high');
  assert.equal(readRun(cwd, team.steps[0].runId).meta.reasoningEffort, 'ultra');
  const settings = (await api(`teams/${team.id}/settings`)).data;
  assert.equal(settings.lead.reasoningEffort, 'high'); assert.equal(settings.workers[0].reasoningEffort, 'ultra');
  await api(`teams/${team.id}/settings`, { lead: { agent: 'claude', reasoningEffort: '' }, workers: [{ agent: 'codex', reasoningEffort: 'low' }] });
  const nextId = (await api(`teams/${team.id}/reply`, { goal: 'Continue with changed levels' })).data.id;
  const next = await until('teams/' + nextId, t => ['done', 'failed'].includes(t.status));
  assert.equal(next.status, 'done', next.error);
  assert.equal(readRun(cwd, next.planRun).meta.reasoningEffort, '');
  assert.equal(readRun(cwd, next.steps[0].runId).meta.reasoningEffort, 'low');
});
