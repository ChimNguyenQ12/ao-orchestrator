import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, after } from 'node:test';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-team-ssh-'));
process.env.AO_HOME = path.join(temp, 'home');
process.env.AO_DEPTH = '0'; process.env.AO_SESSIONS_DIR = '';
const { setConfig } = await import('../src/config.js');
const { saveAgent } = await import('../src/agents.js');
const { startTeam, readTeam, clash } = await import('../src/team.js');
const { createGateway } = await import('../src/gateway.js');
setConfig({ session: { auto: false, inject: false } });

// Lead: splits 10 servers over 3 workers, plus a 4th step that reuses H1 and so must wait for it.
// Worker: saves its handoff packet so the test can see which servers it was given.
const cli = path.join(temp, 'worker.cjs');
fs.writeFileSync(cli, `
const fs=require('node:fs'); let packet='';
process.stdin.on('data',b=>packet+=b);
process.stdin.on('end',()=>{
  const goal=packet.split('## Goal\\n')[1]?.split('\\n\\n## ')[0]||'';
  if(packet.includes('Plan how a team of AI worker agents')) {
    fs.writeFileSync(process.env.AO_TEST_OUT+'/plan-packet.txt',packet);
    console.log(JSON.stringify({summary:'split servers',subtasks:[
      {id:'a',title:'Install on group A',goal:'INSTALL-A',worker:'W1',access:'read',hosts:['H1','H2','H3','H4'],depends_on:[]},
      {id:'b',title:'Install on group B',goal:'INSTALL-B',worker:'W2',access:'full',hosts:['H5','H6','H7'],depends_on:[]},
      {id:'c',title:'Install on group C',goal:'INSTALL-C',worker:'W3',access:'full',hosts:['H8','H9','web-10','H99'],depends_on:[]},
      {id:'d',title:'Second pass on H1',goal:'INSTALL-D',worker:'W1',access:'full',hosts:['H1'],depends_on:[]}]})); return;
  }
  if(goal.startsWith('INSTALL-')) fs.writeFileSync(process.env.AO_TEST_OUT+'/'+goal+'.txt',packet);
  setTimeout(()=>console.log('fixture result: '+goal),goal.startsWith('INSTALL-')?900:50);
});
`);
const command = `node "${cli}"`;
saveAgent({ id: 'fixture', name: 'Fixture', cmd: { read: command, write: command, full: command } });
const servers = Array.from({ length: 10 }, (_, i) => ({ host: `10.0.0.${i + 1}`, user: 'ops', port: '22', label: i === 9 ? 'web-10' : '' }));
async function until(fn, message = 'condition') {
  const end = Date.now() + 20_000;
  while (Date.now() < end) { const value = await fn(); if (value) return value; await new Promise((r) => setTimeout(r, 30)); }
  throw new Error('Timeout: ' + message);
}
after(() => {
  assert.ok(path.basename(temp).startsWith('ao-team-ssh-'));
  fs.rmSync(temp, { recursive: true, force: true });
});

test('steps on disjoint servers run in parallel; a shared server or a local writer serializes', () => {
  const step = (access, hosts = []) => ({ access, hosts });
  assert.equal(clash(step('full', [0, 1]), step('full', [2, 3])), false);
  assert.equal(clash(step('full', [0, 1]), step('full', [1])), true);
  assert.equal(clash(step('full', [0]), step('read')), false);
  assert.equal(clash(step('full', [0]), step('write')), true);
  assert.equal(clash(step('read'), step('read')), false);
  assert.equal(clash(step('write'), step('read')), true);
});

test('the Lead splits servers between workers and each worker reaches only its own servers', { timeout: 60_000 }, async () => {
  const cwd = path.join(temp, 'infra'); fs.mkdirSync(cwd); process.env.AO_TEST_OUT = cwd;
  assert.throws(() => startTeam({ cwd, goal: 'x', lead: { agent: 'fixture' }, workers: [{ agent: 'fixture' }], access: 'write', hosts: servers }), /needs Full access/);
  const gateway = createGateway({ cwd, baseUrl: () => 'http://127.0.0.1:9', autoDrain: false });
  try {
    await assert.rejects(gateway.start('teams', { goal: 'x', lead: { agent: 'fixture' }, workers: [{ agent: 'fixture' }], access: 'full', hosts: [{ host: '-oProxyCommand=evil' }] }), /Invalid host/);
    await assert.rejects(gateway.start('teams', { goal: 'x', lead: { agent: 'fixture' }, workers: [{ agent: 'fixture' }], access: 'full', hosts: [{ host: 'a', credentialId: 'nope' }] }), /Unlock the vault/);
    const id = await gateway.start('teams', { goal: 'Install the monitoring agent on all servers', lead: { agent: 'fixture' },
      workers: [{ agent: 'fixture' }, { agent: 'fixture' }, { agent: 'fixture' }], access: 'full', maxParallel: 4, memory: false, hosts: servers });
    const t = await until(() => { const x = readTeam(cwd, id); return ['done', 'partial', 'failed'].includes(x?.status) && x; }, 'team end');
    assert.equal(t.status, 'done', t.error + JSON.stringify(t.steps.map((s) => [s.id, s.status, s.error])));
    assert.equal(t.hosts.length, 10); assert.ok(!JSON.stringify(t.hosts).includes('password'));

    const plan = fs.readFileSync(path.join(cwd, 'plan-packet.txt'), 'utf8');
    assert.match(plan, /## Servers \(SSH\)/); assert.match(plan, /- H10: web-10 — ops@10\.0\.0\.10/);

    const [a, b, c, d] = t.steps;
    assert.deepEqual([a.hosts, b.hosts, c.hosts, d.hosts], [[0, 1, 2, 3], [4, 5, 6], [7, 8, 9], [0]]);
    assert.deepEqual(t.steps.map((s) => s.access), ['full', 'full', 'full', 'full'], 'server steps run with Full access');
    const packetA = fs.readFileSync(path.join(cwd, 'INSTALL-A.txt'), 'utf8');
    assert.match(packetA, /## Remote machines \(SSH\)/);
    for (const n of [1, 2, 3, 4]) assert.ok(packetA.includes(`ops@10.0.0.${n}`), `A has 10.0.0.${n}`);
    for (const n of [5, 8, 10]) assert.ok(!packetA.includes(`ops@10.0.0.${n}:`) && !packetA.includes(`ops@10.0.0.${n}\n`), `A must not see 10.0.0.${n}`);
    const packetC = fs.readFileSync(path.join(cwd, 'INSTALL-C.txt'), 'utf8');
    assert.ok(packetC.includes('ops@10.0.0.10') && !packetC.includes('ops@10.0.0.1\n'));
    assert.match(packetC, /Other workers handle other servers at the same time/);

    const span = (s) => [Date.parse(s.startedAt), Date.parse(s.endedAt)];
    const overlap = (x, y) => span(x)[0] < span(y)[1] && span(y)[0] < span(x)[1];
    assert.ok(overlap(a, b) && overlap(b, c) && overlap(a, c), 'disjoint server groups run in parallel');
    assert.ok(!overlap(a, d), 'two steps on the same server never run at the same time');
  } finally { gateway.close?.(); }
});

test('a single agent keeps more than 8 servers across follow-ups and settings changes', { timeout: 60_000 }, async () => {
  const { readMeta } = await import('../src/runner.js');
  const cwd = path.join(temp, 'alone'); fs.mkdirSync(cwd); process.env.AO_TEST_OUT = cwd;
  const gateway = createGateway({ cwd, baseUrl: () => 'http://127.0.0.1:9', autoDrain: false });
  const ended = (id) => until(() => { const m = readMeta(cwd, id); return m && m.status !== 'running' && m; }, 'run end ' + id);
  try {
    const first = await gateway.start('runs', { agent: 'fixture', goal: 'Check disk usage on all servers', access: 'full', memory: false, hosts: servers });
    assert.equal((await ended(first)).status, 'done');
    // The second and third turns used to fail with "Select at most 8 servers" for a single agent.
    const second = await gateway.reply('runs', first, 'Now check memory');
    assert.equal((await ended(second)).status, 'done');
    const third = await gateway.reply('runs', second, 'And the load average');
    assert.equal((await ended(third)).status, 'done');
    await gateway.saveSettings('runs', third, { hosts: [...servers, { host: '10.0.0.11', user: 'ops', port: '22' }] });
    assert.equal(gateway.settings('runs', third).hosts.length, 11);
    await assert.rejects(gateway.saveSettings('runs', third, { hosts: Array.from({ length: 33 }, (_, i) => ({ host: `10.1.0.${i + 1}`, user: 'ops' })) }), /at most 32 servers/);
  } finally { gateway.close?.(); }
});
