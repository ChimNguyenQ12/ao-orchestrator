import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, after } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-local-concurrency-'));
process.env.AO_HOME = path.join(temp, 'home');
process.env.AO_DEPTH = '0'; process.env.AO_SESSIONS_DIR = '';
const { setConfig } = await import('../src/config.js');
const { saveAgent } = await import('../src/agents.js');
const { createGateway } = await import('../src/gateway.js');
const { readRun, listRuns, runsDir } = await import('../src/runner.js');
const { readTeam } = await import('../src/team.js');
const { addLocal } = await import('../src/workspace.js');
const { registerWorkspaceAccess } = await import('../src/workspace-locks.js');
const { acquireLease, atomicJson } = await import('../src/storage.js');
const { startServer } = await import('../src/server.js');
const { readFollowups } = await import('../src/followups.js');
setConfig({ session: { auto: false, inject: false } });

const cli = path.join(temp, 'fixture.cjs');
fs.writeFileSync(cli, `
const fs=require('node:fs'); let packet='';
process.stdin.on('data',b=>packet+=b);
process.stdin.on('end',()=>{
  if(packet.includes('Plan how a team of AI worker agents')) {
    console.log(JSON.stringify({summary:'local task',subtasks:[{id:'s1',title:'Write fixture',goal:'FIXTURE-WRITE',worker:'W1',access:'write',depends_on:[]}]})); return;
  }
  const finish=()=>console.log(JSON.stringify({cwd:process.cwd(),result:'fixture complete'}));
  const goal=packet.split('## Goal\\n')[1]?.split('\\n\\n## ')[0]||'';
  if((goal==='FIXTURE-WRITE' || goal.startsWith('FIXTURE-HOLD')) && process.env.AO_FIXTURE_RELEASE) {
    if(goal==='FIXTURE-WRITE') fs.writeFileSync('worker-'+process.env.AO_RUN_ID+'.txt','started');
    let elapsed=0; const timer=setInterval(()=>{elapsed+=25;if(fs.existsSync(process.env.AO_FIXTURE_RELEASE)||elapsed>=12000){clearInterval(timer);finish();}},25);
  } else finish();
});`);
const command = `node "${cli}"`;
saveAgent({ id: 'fixture', name: 'Fixture', cmd: { read: command, write: command, full: command } });
const folder = (name) => { const dir = path.join(temp, name); fs.mkdirSync(dir, { recursive: true }); return dir; };
const teamOptions = { goal: 'Local application', access: 'write', lead: { agent: 'fixture' }, workers: [{ agent: 'fixture' }], maxParallel: 6, memory: false };
async function until(check) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) { const value = await check(); if (value) return value; await new Promise((resolve) => setTimeout(resolve, 25)); }
  throw new Error('Condition not reached');
}
const finished = (cwd, id) => until(() => { const t = readTeam(cwd, id); return ['done', 'failed', 'cancelled', 'paused'].includes(t?.status) && t; });
const runFinished = (cwd, id) => until(() => { const r = readRun(cwd, id); return r?.meta.status !== 'running' && r; });
after(() => {
  assert.equal(path.dirname(path.resolve(temp)), path.resolve(os.tmpdir()));
  assert.ok(path.basename(temp).startsWith('ao-local-concurrency-'));
  fs.rmSync(temp, { recursive: true, force: true });
});

test('teams with separate writable folders run concurrently without warnings', async () => {
  const cwd = folder('independent-store'), a = addLocal({ path: folder('app-a'), label: 'App A', write: true }), b = addLocal({ path: folder('app-b'), label: 'App B', write: true });
  const release = path.join(temp, 'independent-release'); process.env.AO_FIXTURE_RELEASE = release;
  const gateway = createGateway({ cwd, autoDrain: false });
  const ids = [];
  try {
    ids.push(await gateway.start('teams', { ...teamOptions, workingFolder: a.id, workspaces: [{ id: a.id, write: true }] }));
    ids.push(await gateway.start('teams', { ...teamOptions, workingFolder: b.id, workspaces: [{ id: b.id, write: true }, { id: a.id, write: false }] }));
    await until(() => ids.every((id) => readTeam(cwd, id)?.steps[0]?.runId));
    const workers = ids.map((id) => readRun(cwd, readTeam(cwd, id).steps[0].runId));
    assert.ok(workers.every((r) => r.meta.status === 'running'));
    assert.deepEqual(workers.map((r) => r.meta.workdir), [a.path, b.path]);
    assert.ok(workers.every((r) => r.meta.cwd === cwd));
    assert.ok(workers.every((r) => !r.meta.directoryOverlaps));
    fs.writeFileSync(release, 'release');
    for (const id of ids) assert.equal((await finished(cwd, id)).status, 'done');
    for (const [index, id] of ids.entries()) {
      const t = readTeam(cwd, id), run = readRun(cwd, t.steps[0].runId);
      assert.equal(JSON.parse(run.output).cwd, [a.path, b.path][index]);
      assert.equal(gateway.settings('teams', id).workingFolder, [a.id, b.id][index]);
      assert.equal(listRuns(cwd).find((r) => r.id === t.planRun).workdir, [a.path, b.path][index]);
    }
    const next = await gateway.reply('teams', ids[0], 'Continue the local task');
    ids.push(next);
    assert.equal((await finished(cwd, next)).workingDirectory, a.path);
    await assert.rejects(gateway.start('teams', { ...teamOptions, workingFolder: a.path, workspaces: [{ id: a.id, write: true }] }), /selected reference folder/);
    await assert.rejects(gateway.start('teams', { ...teamOptions, workingFolder: a.id, workspaces: [{ id: a.id, write: false }] }), /must allow edits/);
    await assert.rejects(gateway.start('teams', { ...teamOptions, access: 'full', workingFolder: a.id, workspaces: [{ id: a.id, write: true }], hosts: [{ host: 'example.invalid' }] }), /cannot be combined/);
  } finally {
    fs.writeFileSync(release, 'release');
    await Promise.all(ids.map((id) => finished(cwd, id))); gateway.close(); delete process.env.AO_FIXTURE_RELEASE;
  }
});

test('single task working folder is validated, preserved on approval, and can change on the next turn', async () => {
  const cwd = folder('single-store'), a = addLocal({ path: folder('single-a'), label: 'Single A', write: true }), b = addLocal({ path: folder('single-b'), label: 'Single B', write: true });
  fs.writeFileSync(path.join(a.path, 'reference.txt'), 'reference in the working folder');
  const gateway = createGateway({ cwd, autoDrain: false });
  try {
    const id = await gateway.start('runs', { agent: 'fixture', goal: 'Check local files', access: 'write', rules: ['ask'], files: ['reference.txt'], workingFolder: a.id, workspaces: [{ id: a.id, write: true }], cwd: b.path, workingDirectory: b.path });
    const plan = await runFinished(cwd, id);
    assert.equal(plan.meta.workdir, a.path); assert.equal(plan.meta.cwd, cwd);
    assert.match(plan.handoff, /reference in the working folder/);
    await gateway.saveSettings('runs', id, { workingFolder: b.id, workspaces: [{ id: b.id, write: true }], rules: [] });
    const approvedId = await gateway.approve('runs', id);
    assert.equal((await runFinished(cwd, approvedId)).meta.workdir, a.path, 'approval executes the original plan in its original folder');
    const replyId = await gateway.reply('runs', id, 'Use the updated working folder');
    assert.equal((await runFinished(cwd, replyId)).meta.workdir, b.path);
    assert.equal(gateway.settings('runs', replyId).workingFolder, b.id);
  } finally { gateway.close(); }
});

test('separate teams keep working when they share a working folder or a writable reference', async () => {
  const cwd = folder('shared-store');
  const a = addLocal({ path: folder('shared-a'), label: 'App A', write: true });
  const b = addLocal({ path: folder('shared-b'), label: 'App B', write: true });
  const ref = addLocal({ path: folder('shared-reference'), label: 'Shared reference', write: true });
  const release = path.join(temp, 'shared-release'); process.env.AO_FIXTURE_RELEASE = release;
  const gateway = createGateway({ cwd, autoDrain: false });
  const ids = [];
  const start = async (working, refs) => {
    const id = await gateway.start('teams', { ...teamOptions, workingFolder: working.id,
      workspaces: [working, ...refs].map((w) => ({ id: w.id, write: true })) });
    ids.push(id);
    const step = await until(() => { const s = readTeam(cwd, id)?.steps[0]; return s?.runId && s; });
    await until(() => fs.existsSync(path.join(working.path, `worker-${step.runId}.txt`)));
    return step;
  };
  try {
    const first = await start(a, [ref]);
    const sharedReference = await start(b, [ref]);
    const sameWorkingFolder = await start(a, []);
    for (const [step, directory] of [[sharedReference, ref.path], [sameWorkingFolder, a.path]]) {
      const expected = [{ runId: first.runId, title: first.title, directory }];
      assert.deepEqual(step.directoryOverlaps, expected);
      assert.deepEqual(readRun(cwd, step.runId).meta.directoryOverlaps, expected);
      assert.equal(step.waitingFor, undefined);
    }
    assert.ok(ids.every((id) => readTeam(cwd, id).steps[0].status === 'running'));
    assert.ok([a, b, ref].every((w) => !fs.existsSync(path.join(w.path, '.ao', 'write.lock'))));
    fs.writeFileSync(release, 'release');
    for (const id of ids) assert.equal((await finished(cwd, id)).status, 'done');
  } finally {
    fs.writeFileSync(release, 'release');
    await Promise.all(ids.map((id) => finished(cwd, id))); gateway.close(); delete process.env.AO_FIXTURE_RELEASE;
  }
});

test('the HTTP working folder lock blocks conflicting tasks and releases on completion', async () => {
  const cwd = folder('lock-store'), parent = folder('lock-tree');
  const work = addLocal({ path: folder('lock-tree/project'), label: 'Locked project', write: true });
  const child = addLocal({ path: folder('lock-tree/project/subfolder'), label: 'Child folder', write: true });
  const other = addLocal({ path: folder('lock-other'), label: 'Other project', write: true });
  const assignments = (w) => ({ workingFolder: w.id, workspaces: [{ id: w.id, write: true }] });
  const existingRelease = path.join(temp, 'existing-release'), lockRelease = path.join(temp, 'lock-release');
  const server = startServer({ cwd, port: 0, version: 'test', open: false, autoSession: false });
  await once(server, 'listening');
  const submitted = [];
  const send = async (opts) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/runs`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agent: 'fixture', goal: 'Use files', ...opts }),
    });
    const body = await response.json();
    if (body.id) submitted.push(body.id);
    return { status: response.status, ...body };
  };
  const lock = { ...assignments(work), lockWorkspace: true, title: 'Exclusive task', goal: 'FIXTURE-HOLD lock', access: 'write' };
  try {
    process.env.AO_FIXTURE_RELEASE = existingRelease;
    const reader = await send({ ...assignments(work), title: 'Existing reader', goal: 'FIXTURE-HOLD reader' });
    assert.equal(reader.status, 200);
    assert.equal((await send({ ...assignments(work), lockWorkspace: 'true' })).status, 400);
    const busy = await send(lock);
    assert.equal(busy.status, 409);
    assert.match(busy.error, /Cannot lock working folder.*Existing reader/);
    fs.writeFileSync(existingRelease, 'release');
    await runFinished(cwd, reader.id);

    process.env.AO_FIXTURE_RELEASE = lockRelease;
    const locked = await send(lock);
    assert.equal(locked.status, 200);
    assert.equal(readRun(cwd, locked.id).meta.request.lockWorkspace, true);
    const count = fs.readdirSync(runsDir(cwd)).length;
    for (const opts of [assignments(work), assignments(child), { ...assignments(work), access: 'write', isolate: true },
      { ...assignments(other), workspaces: [{ id: other.id }, { id: child.id, write: false }] },
      { ...assignments(other), files: [path.join(child.path, 'selected.txt')] }]) {
      const denied = await send(opts);
      assert.equal(denied.status, 409, denied.error);
      assert.ok(denied.error.includes(work.path));
      assert.match(denied.error, /is locked by "Exclusive task"/);
    }
    assert.equal(fs.readdirSync(runsDir(cwd)).length, count, 'blocked starts create no runs');
    const parentFolder = addLocal({ path: parent, label: 'Parent', write: true });
    assert.equal((await send(assignments(parentFolder))).status, 409);
    const independent = await send(assignments(other));
    assert.equal(independent.status, 200);
    assert.equal(readRun(cwd, independent.id).meta.request.lockWorkspace, false);
    fs.writeFileSync(lockRelease, 'release');
    assert.equal((await runFinished(cwd, locked.id)).meta.status, 'done');
    assert.equal((await send(assignments(work))).status, 200);
  } finally {
    for (const file of [existingRelease, lockRelease]) fs.writeFileSync(file, 'release');
    await Promise.all(submitted.map((id) => runFinished(cwd, id)));
    await new Promise((resolve) => server.close(resolve));
    delete process.env.AO_FIXTURE_RELEASE;
  }
});

test('a team reacquires its optional lock on approval and queued replies wait for it', async () => {
  const cwd = folder('team-lock'), gateway = createGateway({ cwd, autoDrain: false });
  const readerRelease = path.join(temp, 'team-reader-release'), workerRelease = path.join(temp, 'locked-worker-release');
  let team, reader;
  try {
    const seed = await gateway.start('runs', { agent: 'fixture', goal: 'Another conversation' });
    await runFinished(cwd, seed);
    team = await gateway.start('teams', { ...teamOptions, title: 'Exclusive team', lockWorkspace: true, rules: ['ask'] });
    await until(() => readTeam(cwd, team)?.status === 'awaiting');
    assert.equal(gateway.settings('teams', team).lockWorkspace, true);
    await gateway.saveSettings('teams', team, { lockWorkspace: false });

    process.env.AO_FIXTURE_RELEASE = readerRelease;
    reader = await gateway.start('runs', { agent: 'fixture', goal: 'FIXTURE-HOLD while approval is pending' });
    await assert.rejects(gateway.approve('teams', team), { code: 'AO_WORKSPACE_BUSY' });
    assert.equal(readTeam(cwd, team).status, 'awaiting');
    fs.writeFileSync(readerRelease, 'release');
    await runFinished(cwd, reader);

    process.env.AO_FIXTURE_RELEASE = workerRelease;
    await gateway.approve('teams', team);
    const step = await until(() => { const s = readTeam(cwd, team)?.steps[0]; return s?.runId && s; });
    assert.equal(readRun(cwd, step.runId).meta.request.lockWorkspace, true, 'approval uses the saved plan settings');
    await assert.rejects(gateway.start('teams', teamOptions), { code: 'AO_WORKSPACE_BUSY' });
    const queued = gateway.queue('runs', seed, 'Follow-up while locked');
    await until(async () => {
      await gateway.drain();
      return readFollowups(cwd).find((x) => x.id === queued.id && x.status === 'pending' && /Exclusive team/.test(x.error));
    });
    fs.writeFileSync(workerRelease, 'release');
    assert.equal((await finished(cwd, team)).status, 'done');
    await gateway.drain();
    const dispatched = readFollowups(cwd).find((x) => x.id === queued.id);
    assert.equal(dispatched.status, 'started');
    assert.equal(dispatched.error, '');
    await runFinished(cwd, dispatched.result);
  } finally {
    for (const file of [readerRelease, workerRelease]) fs.writeFileSync(file, 'release');
    if (reader) await runFinished(cwd, reader);
    if (team && readTeam(cwd, team)?.status === 'awaiting') gateway.cancel('teams', team);
    if (team) await finished(cwd, team);
    gateway.close(); delete process.env.AO_FIXTURE_RELEASE;
  }
});

test('two processes cannot both lock the same workspace', { timeout: 10_000 }, async () => {
  const registry = folder('simultaneous-registry'), cwd = folder('simultaneous-folder'), release = path.join(temp, 'simultaneous-release');
  const module = new URL('../src/workspace-locks.js', import.meta.url).href;
  const source = `
    import fs from 'node:fs';
    import { registerWorkspaceAccess } from ${JSON.stringify(module)};
    const cwd = ${JSON.stringify(cwd)};
    try {
      const held = registerWorkspaceAccess({ paths: [cwd], lockedFolder: cwd, taskId: String(process.pid) }, ${JSON.stringify(registry)});
      console.log('locked');
      try {
        const deadline = Date.now() + 5000;
        while (!fs.existsSync(${JSON.stringify(release)}) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
      } finally { held.release(); }
    } catch (error) { console.log(error.code || error.message); }
  `;
  const children = Array.from({ length: 2 }, () => spawn(process.execPath, ['--input-type=module', '-e', source], { windowsHide: true }));
  const closed = children.map((child) => once(child, 'close'));
  try {
    const outcomes = await Promise.all(children.map(async (child) => (await once(child.stdout, 'data'))[0].toString().trim()));
    assert.deepEqual(outcomes.sort(), ['AO_WORKSPACE_BUSY', 'locked']);
  } finally { fs.writeFileSync(release, 'release'); await Promise.all(closed); }
});

test('writer records warn across processes and recognize parents, legacy locks, and stale records', () => {
  const registry = folder('registry'), parent = folder('tree'), child = folder('tree/child'), other = folder('other');
  const writer = registerWorkspaceAccess({ paths: [child], writePaths: [child], runId: 'one', title: 'First worker' }, registry);
  try {
    const module = new URL('../src/workspace-locks.js', import.meta.url).href;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { registerWorkspaceAccess } from ${JSON.stringify(module)};
      const parent = ${JSON.stringify(parent)};
      const writer = registerWorkspaceAccess({ paths: [parent], writePaths: [parent] }, ${JSON.stringify(registry)});
      console.log(JSON.stringify(writer.overlaps));
      writer.release();
    `], { encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), [{ runId: 'one', title: 'First worker', directory: child }]);
    const parallel = registerWorkspaceAccess({ paths: [other], writePaths: [other], runId: 'other' }, registry);
    try { assert.deepEqual(parallel.overlaps, []); } finally { parallel.release(); }
  } finally { writer.release(); }
  const legacy = acquireLease(path.join(parent, '.ao', 'write.lock'), 'Previous writer', { runId: 'legacy', title: 'Previous worker' });
  try {
    const tracked = registerWorkspaceAccess({ paths: [child], writePaths: [child] }, registry);
    try { assert.deepEqual(tracked.overlaps, [{ runId: 'legacy', title: 'Previous worker', directory: child }]); }
    finally { tracked.release(); }
  } finally { legacy.release(); }
  const stale = path.join(registry, 'stale.json');
  atomicJson(stale, { host: os.hostname(), pid: 0, childPid: 0, roots: [parent] });
  fs.writeFileSync(path.join(registry, 'unreadable.json'), '{');
  const recovered = registerWorkspaceAccess({ paths: [child], writePaths: [child] }, registry);
  try { assert.deepEqual(recovered.overlaps, []); assert.equal(fs.existsSync(stale), false); }
  finally { recovered.release(); }
});
