import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { createCommandGate } from '../src/command-gate.js';
import { unwrapCommand } from '../src/codex-driver.js';
import { parseActivity } from '../src/activity.js';

const FAKE = path.resolve('tests/fixtures/fake-codex-app-server.mjs');
const DRIVER = path.resolve('src/codex-driver.js');

test('Codex shell wrappers are unwrapped so the inner command is judged', () => {
  assert.deepEqual(unwrapCommand("bash -lc 'ls -la /etc'"), { command: 'ls -la /etc', shell: 'bash' });
  assert.deepEqual(unwrapCommand('/bin/zsh -lc "git status"'), { command: 'git status', shell: 'bash' });
  assert.deepEqual(unwrapCommand('"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -Command "Get-ChildItem"'), { command: 'Get-ChildItem', shell: 'powershell' });
  assert.deepEqual(unwrapCommand(['bash', '-lc', 'rm -rf x']), { command: "rm -rf x", shell: 'bash' });
  assert.equal(unwrapCommand('npm test').command, 'npm test');
  // Codex quotes for a POSIX shell even on Windows: '"'"' and '\'' both stand for a single quote.
  assert.deepEqual(unwrapCommand(`powershell.exe -NoProfile -Command '$p = '"'"'C:\\x\\out.md'"'"'; Get-Content $p'`), { command: "$p = 'C:\\x\\out.md'; Get-Content $p", shell: 'powershell' });
  assert.deepEqual(unwrapCommand(`bash -lc 'echo '\\''hi'\\'''`), { command: "echo 'hi'", shell: 'bash' });
  assert.deepEqual(unwrapCommand(['C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', '-NoProfile', '-Command', "Get-Content 'a b.txt'"]), { command: "Get-Content 'a b.txt'", shell: 'powershell' });
  assert.deepEqual(unwrapCommand(`bash -lc 'ls' ; rm -rf /`), { command: "'ls' ; rm -rf /", shell: 'bash' }, 'extra words after the script are judged, not dropped');
});

async function harness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-codex-'));
  const work = path.join(dir, 'work'); fs.mkdirSync(work);
  const gate = createCommandGate({ baseUrl: () => 'http://x' });
  const g = gate.open({ dir, runId: 'run-codex', teamId: 'team-codex', title: 'Codex task', agentName: 'Codex', local: true, hook: false });
  const server = http.createServer(async (req, res) => {
    const parts = new URL(req.url, 'http://x').pathname.split('/').filter(Boolean);
    let body = ''; for await (const c of req) body += c;
    try { res.end(JSON.stringify(parts[3] === 'request' ? gate.request(parts[2], JSON.parse(body)) : await gate.wait(parts[2], parts[4], 200))); }
    catch (e) { res.statusCode = 400; res.end(JSON.stringify({ error: e.message })); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const record = path.join(dir, 'record.jsonl'), outfile = path.join(dir, 'last.md');
  const run = (env = {}, args = []) => new Promise((resolve) => {
    const child = spawn(process.execPath, [DRIVER, '--bin', `"${process.execPath}" "${FAKE}"`, '--outfile', outfile, '--cwd', work, '--model', 'gpt-x', ...args],
      { cwd: work, env: { ...process.env, FAKE_CODEX_RECORD: record, AO_GATE_URL: `http://127.0.0.1:${server.address().port}/api/gate/${g.token}`, ...env }, windowsHide: true });
    let stdout = '', stderr = '';
    child.stdout.on('data', (b) => (stdout += b)); child.stderr.on('data', (b) => (stderr += b));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end('# HANDOFF\nDo the task.');
  });
  const records = () => fs.readFileSync(record, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  return { gate, g, run, records, outfile, close() { g.close(); server.close(); } };
}

for (const resume of [false, true]) test(`Codex app-server ${resume ? 'resumes' : 'starts'} a session with current command approvals and MCP restrictions`, { timeout: 30_000 }, async () => {
  const h = await harness();
  try {
    const decide = (async () => {
      const seen = [];
      while (seen.length < 2) {
        const p = h.gate.pending().find((x) => !seen.includes(x.id));
        if (!p) { await new Promise((r) => setTimeout(r, 30)); continue; }
        assert.equal(p.teamId, 'team-codex');
        seen.push(p.id);
        h.gate.decide(p.id, p.command.startsWith('Remove-Item'), 'tester'); // approve the command, deny the outside edit
      }
    })();
    const [r] = await Promise.all([h.run({}, resume ? ['--resume', 't1'] : []), decide]);
    assert.equal(r.code, 0, r.stderr);
    const rec = h.records();
    const main = rec.find((x) => x.argv?.includes('mcp_servers.node_repl.enabled=false'));
    assert.ok(main, 'the working app-server starts with the machine\'s MCP servers switched off');
    for (const f of ['apps', 'plugins', 'computer_use', 'browser_use']) assert.ok(main.argv.includes(`features.${f}=false`), f);
    const start = rec.find((x) => resume ? x.threadResume : x.threadStart)[resume ? 'threadResume' : 'threadStart'];
    assert.equal(start.approvalPolicy, 'untrusted'); assert.equal(start.model, 'gpt-x');
    if (resume) assert.equal(start.threadId, 't1');
    assert.match(r.stdout, /"type":"thread.started","thread_id":"t1"/);
    assert.deepEqual(rec.find((x) => x.decisions).decisions, { read: 'accept', change: 'accept', editInside: 'accept', editOutside: 'decline', permissions: 'refused' });
    assert.match(fs.readFileSync(h.outfile, 'utf8'), /^Final answer/);
    assert.match(r.stdout, /"type":"item.started".*ls -la \/etc/); assert.match(r.stdout, /tokens used: 1234/);
    const activity = parseActivity(r.stdout);
    assert.deepEqual(activity.filter(e => e.kind === 'summary').map(e => e.detail), ['The fixture needs validation.']);
    assert.ok(activity.some(e => e.kind === 'plan' && e.detail.includes('Inspect fixture files')));
    assert.ok(activity.some(e => e.kind === 'progress' && e.detail.startsWith('Final answer')));
    assert.doesNotMatch(r.stdout, /PRIVATE REASONING/);
    const history = JSON.parse(fs.readFileSync(path.join(path.dirname(h.outfile), 'commands.json'), 'utf8'));
    assert.ok(history.some((x) => x.command === 'Remove-Item C:\\temp\\x' && x.where === 'this computer (local)' && x.decidedBy === 'tester'));
    assert.ok(history.some((x) => x.command === 'ls -la /etc' && x.auto));
  } finally { h.close(); }
});

test('without a gate, or when MCP tools cannot be switched off, Codex is never started without approvals', { timeout: 30_000 }, async () => {
  const h = await harness();
  try {
    const noGate = await h.run({ AO_GATE_URL: '' });
    assert.equal(noGate.code, 3); assert.match(noGate.stderr, /refusing to run Codex without command approvals/);
    // A Codex that ignores the switch-off keeps its MCP tools: the driver stops before any turn.
    const fake = fs.readFileSync(FAKE, 'utf8').replace("process.argv.includes('mcp_servers.node_repl.enabled=false')", 'false');
    const stubborn = path.join(path.dirname(h.outfile), 'stubborn.mjs'); fs.writeFileSync(stubborn, fake);
    const r = await new Promise((resolve) => {
      const child = spawn(process.execPath, [DRIVER, '--bin', `"${process.execPath}" "${stubborn}"`, '--outfile', h.outfile, '--cwd', path.dirname(h.outfile)],
        { env: { ...process.env, AO_GATE_URL: `http://127.0.0.1:1/api/gate/${h.g.token}` }, windowsHide: true });
      let stderr = ''; child.stderr.on('data', (b) => (stderr += b)); child.on('close', (code) => resolve({ code, stderr })); child.stdin.end('x');
    });
    assert.equal(r.code, 3); assert.match(r.stderr, /MCP tools are still enabled \(node_repl\)/);
  } finally { h.close(); }
});
