import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, after } from 'node:test';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-bg-left-'));
process.env.AO_HOME = path.join(temp, 'home'); process.env.AO_DEPTH = '0'; process.env.AO_SESSIONS_DIR = '';
process.env.AO_RESULT_GRACE_MS = '400';
const { setConfig } = await import('../src/config.js');
const { startRun, readRun } = await import('../src/runner.js');
setConfig({ session: { auto: false, inject: false } });
const project = path.join(temp, 'project'); fs.mkdirSync(project);
const pidFile = path.join(temp, 'server.pid');
let serverPid = 0;
after(() => {
  try { if (serverPid) process.kill(serverPid); } catch {}
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

// Like Claude Code in -p mode: it starts a dev server in the background, prints its final result,
// then keeps waiting for that background command instead of exiting. No real account is used.
const cli = path.join(temp, 'fake-claude.cjs');
fs.writeFileSync(cli, `const cp=require('child_process'),fs=require('fs');
process.stdin.resume();process.stdin.on('end',()=>{
  const server=cp.spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
  fs.writeFileSync(${JSON.stringify(pidFile)},JSON.stringify({server:server.pid,cli:process.pid}));
  console.log(JSON.stringify({type:'system',subtype:'init',session_id:'s1'}));
  console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'Fixed the page. The demo server is running at http://127.0.0.1:3000.'}));
  setInterval(()=>{},1000); // waits for the background command forever
});`);
const command = `"${process.execPath}" "${cli}"`;
const agent = { id: 'claude', name: 'Claude', format: 'claude', cmd: { read: command, write: command, full: command }, policy: { access: '', rules: [] } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('a run completes after the final answer even when the CLI keeps waiting for a background program it started, and the CLI is stopped', { timeout: 30_000 }, async () => {
  const run = startRun({ cwd: project, agent, goal: 'Fix the page and restart the demo server', access: 'write', memory: false });
  const meta = await Promise.race([run.done, new Promise((_, no) => setTimeout(() => no(new Error('the run stayed "running"')), 20_000))]);
  assert.equal(meta.status, 'done', meta.error);
  const saved = readRun(project, run.id);
  assert.match(saved.output, /demo server is running/);
  assert.match(saved.meta.note, /kept waiting for commands it had started in the background.*stopped the CLI/);
  const pids = JSON.parse(fs.readFileSync(pidFile, 'utf8')); serverPid = pids.server;
  // The CLI is stopped, so it cannot start another turn on its own after the task ended.
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(alive(pids.cli), false, 'the agent CLI no longer runs');
});
