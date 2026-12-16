import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, after } from 'node:test';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-runtime-'));
process.env.AO_HOME = path.join(temp, 'home');
process.env.AO_DEPTH = '0'; process.env.AO_SESSIONS_DIR = '';
const { setConfig } = await import('../src/config.js');
const { saveAgent, getAgent, setPolicy } = await import('../src/agents.js');
const { startRun, readRun, readMeta, listRuns, runsDir, approveRun } = await import('../src/runner.js');
const { startTeam, readTeam, recoverTeam, approveTeam } = await import('../src/team.js');
const { createGateway } = await import('../src/gateway.js');
const { createTelegram, splitMessage } = await import('../src/telegram.js');
const { startServer, runningUiLink } = await import('../src/server.js');
const { TMP_DIR } = await import('../src/vault.js');
const { pidAlive } = await import('../src/storage.js');
setConfig({ session: { auto: false, inject: false } });

const cli = path.join(temp, 'worker.cjs');
fs.writeFileSync(cli, `
const fs=require('node:fs'); let packet='';
process.stdin.on('data',b=>packet+=b);
process.stdin.on('end',()=>{
  const goal=packet.split('## Goal\\n')[1]?.split('\\n\\n## ')[0]||'';
  if(packet.includes('Plan how a team of AI worker agents')) {
    let steps=[{id:'s1',title:'First',goal:'WRITE-FIRST',worker:'W1',access:'write',depends_on:[]},{id:'s2',title:'Second',goal:'WRITE-SECOND',worker:'W1',access:'write',depends_on:[]}];
    if(packet.includes('cycle-plan')){steps[0].depends_on=['s2'];steps[1].depends_on=['s1'];}
    if(packet.includes('crash-recovery')){steps[1].goal='SLOW-READ';steps[1].access='read';steps[1].depends_on=['s1'];}
    if(packet.includes('sandbox-blocked-team')){steps[0].goal='SANDBOX-ERROR';steps[1].depends_on=['s1'];}
    console.log(JSON.stringify({summary:'fixture',subtasks:steps})); return;
  }
  if(goal.includes('WRITE-FIRST')||goal.includes('WRITE-SECOND')) {
    const file=goal.includes('WRITE-FIRST')?'first.txt':'second.txt';
    fs.appendFileSync(file,'written\\n');
  }
  if(goal==='ENV-PROBE') {
    console.log(JSON.stringify({telegram:!!process.env.AO_TELEGRAM_BOT_TOKEN,vault:!!process.env.VAULT_TOKEN,syncKey:!!process.env.AO_SYNC_MASTER_KEY,syncPassword:!!process.env.AO_SYNC_PASSWORD})); return;
  }
  if(goal==='TERMINAL-ERROR') {console.log(JSON.stringify({type:'result',is_error:true,subtype:'error_max_turns',result:'SIMULATED FAILURE'}));return;}
  if(goal==='CODEX-ERROR') {console.log(JSON.stringify({type:'turn.failed',error:{message:'SIMULATED CODEX FAILURE'}}));return;}
  if(goal==='SANDBOX-ERROR') {
    console.log(JSON.stringify({type:'item.completed',item:{type:'command_execution',exit_code:-1,status:'failed',aggregated_output:'Failed to create unified exec process: helper_unknown_error: setup refresh had errors'}}));
    console.log(JSON.stringify({type:'turn.completed'})); return;
  }
  setTimeout(()=>console.log('fixture result: '+goal),goal.includes('SLOW')?1000:180);
});
`);
const command = `node "${cli}"`;
saveAgent({ id: 'fixture', name: 'Fixture', cmd: { read: command, write: command, full: command } });
const project = (name) => { const dir = path.join(temp, name); fs.mkdirSync(dir); return dir; };
async function until(fn, message = 'condition') {
  const end = Date.now() + 15_000;
  while (Date.now() < end) { const value = await fn(); if (value) return value; await new Promise((r) => setTimeout(r, 30)); }
  throw new Error('Timeout: ' + message);
}
const finishRun = (cwd, id) => until(() => { const r=readRun(cwd,id); return r && r.meta.status !== 'running' && r; });
const finishTeam = (cwd,id) => until(() => { const t=readTeam(cwd,id); return ['done','partial','failed'].includes(t?.status) && t; });

after(() => {
  const resolved=path.resolve(temp);
  assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
  assert.ok(path.basename(resolved).startsWith('ao-runtime-'));
  fs.rmSync(resolved, { recursive: true, force: true });
});

test('HTTP cannot inject internal approval, role, cwd or team; approved execution preserves model and original goal', async () => {
  const cwd = project('approval');
  const server = startServer({cwd,port:0,version:'test',open:false,autoSession:false}); await once(server,'listening');
  const base=`http://127.0.0.1:${server.address().port}/api/`;
  try {
    const response=await fetch(base+'runs',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({
      agent:'fixture',goal:'Original goal',title:'Short display title',model:'pinned-model',access:'write',rules:['ask'],
      approvedFrom:'forged',role:'lead',team:'forged',cwd:temp,accessCeiling:'full',requestId:'forged',
    })});
    assert.equal(response.status,200);
    const {id}=await response.json(); const run=await finishRun(cwd,id);
    assert.equal(run.meta.policy.ranAs,'read'); assert.equal(run.meta.awaitingApproval,true);
    assert.equal(run.meta.approvedFrom,null); assert.equal(run.meta.team,null); assert.equal(run.meta.cwd,cwd);
    assert.equal(run.meta.role,'worker'); assert.equal(run.meta.requestId,null);
    const approved=await fetch(base+`runs/${id}/approve`,{method:'POST'}); assert.equal(approved.status,200);
    const final=await finishRun(cwd,(await approved.json()).id);
    assert.equal(final.meta.model,'pinned-model'); assert.equal(final.meta.policy.ranAs,'write');
    assert.equal(final.meta.request.goal,'Original goal');
    assert.equal((await fetch(base+`runs/${id}/approve`,{method:'POST'})).status,400);
  } finally { await new Promise((r)=>server.close(r)); }
});

test('isolation fails closed and explicit agent errors never become done', async () => {
  const cwd=project('fail-closed'); const agent=getAgent('fixture');
  assert.throws(()=>startRun({cwd,agent,goal:'No git here',access:'write',isolate:true}),/Stopped/);
  assert.equal(fs.existsSync(path.join(cwd,'first.txt')),false);
  for (const goal of ['TERMINAL-ERROR','CODEX-ERROR']) {
    const meta=await startRun({cwd,agent:{...agent,format:'claude'},goal,access:'read'}).done;
    assert.equal(meta.status,'failed'); assert.match(meta.error,/SIMULATED/);
  }
});

test('a single task can start alongside another writer and reports their overlap', async () => {
  const cwd=project('lease'); const agent=getAgent('fixture');
  const a=startRun({cwd,agent,goal:'SLOW-WRITER',access:'write'});
  const b=startRun({cwd,agent,goal:'Second writer',access:'write'});
  const run=readRun(cwd,b.id);
  assert.deepEqual(run.meta.directoryOverlaps,[{runId:a.id,title:'SLOW-WRITER',directory:fs.realpathSync(cwd)}]);
  assert.doesNotMatch(run.handoff,/SLOW-WRITER/);
  assert.equal(readRun(cwd,a.id).meta.status,'running');
  assert.deepEqual((await Promise.all([a.done,b.done])).map(m=>m.status),['done','done']);
  const next=await startRun({cwd,agent,goal:'Third writer',access:'write'}).done;
  assert.equal(next.status,'done'); assert.equal(next.directoryOverlaps,undefined);
});

test('zero-exit sandbox failures are failed runs and stop dependent team steps', async () => {
  const cwd = project('sandbox-failure');
  const meta = await startRun({ cwd, agent: getAgent('fixture'), goal: 'SANDBOX-ERROR', access: 'write', memory: false }).done;
  assert.equal(meta.exitCode, 0); assert.equal(meta.status, 'failed'); assert.equal(meta.failureKind, 'sandbox');
  assert.match(meta.error, /setup refresh had errors/);
  const id = startTeam({ cwd, goal: 'sandbox-blocked-team', lead: { agent: 'fixture' }, workers: [{ agent: 'fixture' }], access: 'write', memory: false });
  const team = await finishTeam(cwd, id);
  assert.equal(team.status, 'failed'); assert.equal(team.steps[0].status, 'failed');
  assert.equal(team.steps[1].status, 'skipped'); assert.equal(team.steps[1].runId, null);
});

test('old false-Done runs and teams are repaired from structured evidence while output and completed work are preserved', async () => {
  const cwd = project('legacy-sandbox');
  const id = startTeam({ cwd, goal: 'Two writers', lead: { agent: 'fixture' }, workers: [{ agent: 'fixture' }], access: 'write', memory: false });
  const team = await finishTeam(cwd, id); assert.equal(team.status, 'done');
  const worker = team.steps[0].runId, dir = path.join(runsDir(cwd), worker);
  const before = readRun(cwd, worker).output;
  const legacy = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
  delete legacy.outcomeVersion; fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(legacy));
  fs.writeFileSync(path.join(dir, 'log.txt'), JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', exit_code: -1, status: 'failed', aggregated_output: 'Failed to create unified exec process: helper_unknown_error: setup refresh had errors' } }));
  assert.equal(readMeta(cwd, worker).status, 'failed');
  const repaired = readTeam(cwd, id);
  assert.equal(repaired.status, 'partial'); assert.equal(repaired.steps[0].status, 'failed');
  assert.equal(repaired.steps[1].status, 'done'); assert.equal(readRun(cwd, worker).output, before);
  assert.equal(readTeam(cwd, id).status, 'partial');
});

test('Windows Codex commands omit writable drive roots and keep named folder permissions in command and handoff', { skip: process.platform !== 'win32' }, async () => {
  const cwd = project('codex-scope'), writable = project('codex-reference');
  const fixture = { ...getAgent('fixture'), id: 'codex', sessionAdapter: 'codex', dirFlag: '--add-dir', dirWriteOnly: true };
  const run = startRun({ cwd, agent: fixture, goal: 'Inspect fixture scope', access: 'write', memory: false,
    workspaces: [{ id: 'computer', computer: true, label: 'This computer', path: 'C:/', write: true }, { id: 'named', label: 'Named folder', path: writable, write: true }] });
  assert.doesNotMatch(run.meta.command, /--add-dir "C:\/"/);
  assert.ok(run.meta.command.includes(writable)); assert.match(run.meta.note, /whole drives are read-only/);
  assert.equal(run.meta.workspaces[0].write, false);
  const handoff = readRun(cwd, run.id).handoff;
  assert.match(handoff, /Effective filesystem scope/); assert.match(handoff, /explicitly writable reference folders/);
  assert.match(handoff, /you MAY edit files here/);
  assert.doesNotMatch(handoff, /You may change files outside the project where the goal needs it/);
  assert.equal((await run.done).status, 'done');
  assert.throws(() => startRun({ cwd, agent: fixture, goal: 'Invalid root', access: 'write', workingDirectory: path.parse(cwd).root }), /project subfolder/);
});

test('team serializes writes, validates cycles before dispatch, and another process can inspect a live team', async () => {
  const cwd=project('team');
  const id=startTeam({cwd,goal:'Two writers',lead:{agent:'fixture'},workers:[{agent:'fixture'}],access:'write',maxParallel:3,memory:false});
  await until(()=>readTeam(cwd,id)?.steps.some((s)=>s.status==='running'));
  const moduleUrl=pathToFileURL(path.resolve('src/team.js')).href;
  const inspected=spawnSync(process.execPath,['--input-type=module','-e',`const {readTeam}=await import(${JSON.stringify(moduleUrl)});console.log(readTeam(${JSON.stringify(cwd)},${JSON.stringify(id)}).status)`],{encoding:'utf8',windowsHide:true});
  assert.equal(inspected.status,0,inspected.stderr); assert.notEqual(inspected.stdout.trim(),'lost');
  const t=await finishTeam(cwd,id); assert.equal(t.status,'done',t.error);
  assert.ok(Date.parse(t.steps[1].startedAt)>=Date.parse(t.steps[0].endedAt));
  const cycle=startTeam({cwd,goal:'cycle-plan',lead:{agent:'fixture'},workers:[{agent:'fixture'}],access:'write'});
  const failed=await finishTeam(cwd,cycle); assert.equal(failed.status,'failed'); assert.match(failed.error,/dependency cycle/);
  assert.equal(listRuns(cwd).filter((r)=>r.team===cycle&&r.role==='worker').length,0);
});

test('real coordinator crash retains completed work and recovery waits for approval', async () => {
  const cwd=project('recovery');
  const script=path.join(temp,'crash.mjs');
  const moduleUrl=pathToFileURL(path.resolve('src/team.js')).href;
  fs.writeFileSync(script,`const {startTeam,readTeam}=await import(${JSON.stringify(moduleUrl)}); const cwd=${JSON.stringify(cwd)}; const id=startTeam({cwd,goal:'crash-recovery',lead:{agent:'fixture'},workers:[{agent:'fixture'}],access:'write',memory:false}); console.log(id);setInterval(()=>{const t=readTeam(cwd,id);if(t.steps[0]?.status==='done'&&t.steps[1]?.status==='running')process.exit(0)},20);`);
  const child=spawn(process.execPath,[script],{windowsHide:true,stdio:['ignore','pipe','pipe']});
  let out='',err='';child.stdout.on('data',(b)=>out+=b); child.stderr.on('data',(b)=>err+=b);
  const [code]=await once(child,'exit'); assert.equal(code,0,err);
  const id=out.trim();const lost=readTeam(cwd,id);assert.equal(lost.status,'lost');
  const firstRun=lost.steps[0].runId;
  await until(()=>!pidAlive(readRun(cwd,lost.steps[1].runId)?.meta.childPid),'orphan CLI exit');
  assert.equal(recoverTeam(cwd,id),id);
  const awaiting=readTeam(cwd,id);assert.equal(awaiting.status,'awaiting');assert.equal(awaiting.steps[0].reused,true);
  assert.equal(fs.readFileSync(path.join(cwd,'first.txt'),'utf8'),'written\n');
  await new Promise((r)=>setTimeout(r,250));assert.equal(readTeam(cwd,id).status,'awaiting');
  approveTeam(cwd,id);
  const done=await finishTeam(cwd,id);assert.equal(done.status,'done',done.error);assert.equal(done.steps[0].runId,firstRun);
  assert.equal(fs.readFileSync(path.join(cwd,'first.txt'),'utf8'),'written\n');
});

test('gateway restarts reconcile a sending follow-up without creating a duplicate run', async () => {
  const cwd=project('queue-recovery');let gateway=createGateway({cwd,autoDrain:false});
  const id=await gateway.start('runs',{agent:'fixture',goal:'Initial'});await finishRun(cwd,id);
  const queued=gateway.queue('runs',id,'Follow-up','test');
  const follow=await gateway.reply('runs',id,'Follow-up','test',`queue:${queued.id}`);await finishRun(cwd,follow);
  const {updateFollowup}=await import('../src/followups.js');updateFollowup(cwd,queued.id,{status:'sending'});
  gateway.close();gateway=createGateway({cwd,autoDrain:false});
  try {await gateway.drain(); assert.equal(gateway.followups()[0].result,follow);assert.equal(listRuns(cwd).length,2);}
  finally{gateway.close();}
});

test('worker environment excludes bot/Vault/sync credentials and project gateway has one owner', async () => {
  const cwd=project('environment');
  process.env.AO_TELEGRAM_BOT_TOKEN='123456789:abcdefghijklmnopqrstuvwxyzABCDE';process.env.VAULT_TOKEN='fixture-vault-token';
  process.env.AO_SYNC_MASTER_KEY='fixture-sync-key';process.env.AO_SYNC_PASSWORD='fixture-sync-password';
  try {
    const run=startRun({cwd,agent:getAgent('fixture'),goal:'ENV-PROBE'});await run.done;
    assert.deepEqual(JSON.parse(readRun(cwd,run.id).output),{telegram:false,vault:false,syncKey:false,syncPassword:false});
  } finally {delete process.env.AO_TELEGRAM_BOT_TOKEN;delete process.env.VAULT_TOKEN;delete process.env.AO_SYNC_MASTER_KEY;delete process.env.AO_SYNC_PASSWORD;}
  const gateway=createGateway({cwd,autoDrain:false});
  try{assert.throws(()=>createGateway({cwd}),{code:'AO_LEASE_BUSY'});}finally{gateway.close();}
});

test('running ao ui again reuses the current project server at its listening port', async () => {
  const cwd = project('existing-ui');
  const server = startServer({ cwd, port: 0, version: 'test', open: false, autoSession: false });
  await once(server, 'listening');
  try {
    const port = server.address().port;
    const owner = JSON.parse(fs.readFileSync(path.join(path.dirname(runsDir(cwd)), 'gateway.lock'), 'utf8'));
    assert.equal(owner.port, port);
    fs.mkdirSync(TMP_DIR, { recursive: true });
    const activeKeyFile = path.join(TMP_DIR, 'key-launch-fixture');
    fs.writeFileSync(activeKeyFile, 'fixture');
    const cli = path.resolve('bin/ao.js');
    const child = spawn(process.execPath, [cli, 'ui', '--no-open'], { cwd, windowsHide: true });
    let stdout = '', stderr = '';
    child.stdout.on('data', (data) => { stdout += data; });
    child.stderr.on('data', (data) => { stderr += data; });
    const [code] = await once(child, 'close');
    assert.equal(code, 0, stderr);
    assert.ok(stdout.includes(`http://127.0.0.1:${port}`), stdout);
    assert.ok(fs.existsSync(activeKeyFile), 'reopening leaves the running server’s key files alone');

    assert.equal(await runningUiLink({ cwd: temp, port, owner }), '', 'a different project does not reuse this URL');
    assert.equal(await runningUiLink({ cwd, port, owner: { ...owner, pid: owner.pid + 1 } }), '', 'the server must own the gateway');
  } finally { await new Promise((resolve) => server.close(resolve)); }
});

const fakeToken='123456789:abcdefghijklmnopqrstuvwxyzABCDE';
const owner='123456789';
function telegramFixture(gateway, options={}) {
  const sent=[];
  const api=async(method,payload)=>{
    if(method==='getMe')return{id:987654321,username:'fixture_bot',is_bot:true};
    if(method==='getWebhookInfo')return{url:''};
    if(method==='getUpdates')return[];
    if(method==='sendMessage'){sent.push(payload);return{message_id:sent.length};}
    return true;
  };
  const adapter=createTelegram({gateway,transport:options.transport||api,autoStart:false,pollingEnabled:false,deliveryIntervalMs:0});
  return {adapter,sent,api};
}
const message=(id,text,uid=owner,type='private')=>({update_id:id,message:{message_id:id,from:{id:Number(uid),is_bot:false},chat:{id:Number(uid),type},text}});
const callback=(id,value,uid=owner)=>({update_id:id,callback_query:{id:String(id),from:{id:Number(uid)},message:{chat:{id:Number(uid),type:'private'}},data:value}});

test('Telegram rejects strangers/groups, deduplicates input, and keeps token out of config/output', async()=>{
  const cwd=project('telegram');const gateway=createGateway({cwd,autoDrain:false});const {adapter,sent}=telegramFixture(gateway);
  try{
    const status=await adapter.configure({ownerId:owner,token:fakeToken,agent:'fixture',access:'read',enabled:true});assert.equal(status.running,true,status.error);
    assert.ok(!JSON.stringify(status).includes(fakeToken));
    await adapter.receive([message(1,'Forbidden','234567890'),message(2,'Forbidden',owner,'group'),message(3,'Read the project'),message(3,'Duplicate')]);
    await adapter.tick();const run=adapter.status().current;assert.ok(run);
    assert.equal(listRuns(cwd).length,1);await finishRun(cwd,run.id);await adapter.tick();
    assert.ok(sent.some((x)=>x.text.includes('Completed')));assert.ok(sent.every((x)=>String(x.chat_id)===owner));
    await adapter.receive([message(4,`Explain ${fakeToken}`)]);await adapter.tick();await finishRun(cwd,adapter.status().current.id);await adapter.tick();
    assert.ok(!JSON.stringify(sent).includes(fakeToken));
    const configs=fs.readdirSync(path.join(temp,'home','telegram')).filter((x)=>x.endsWith('.json'));
    assert.ok(configs.every((f)=>!fs.readFileSync(path.join(temp,'home','telegram',f),'utf8').includes(fakeToken)));
  }finally{await adapter.stop();gateway.close();}
});

test('Telegram approval is bound to the owner and exact plan, single use, and restart preserves pending delivery', async()=>{
  const cwd=project('telegram-approval');
  assert.equal(spawnSync('git',['init'],{cwd,windowsHide:true}).status,0);
  fs.writeFileSync(path.join(cwd,'README.md'),'fixture\n');
  assert.equal(spawnSync('git',['add','README.md'],{cwd,windowsHide:true}).status,0);
  assert.equal(spawnSync('git',['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-m','fixture'],{cwd,windowsHide:true}).status,0);
  const gateway=createGateway({cwd,autoDrain:false});let fixture=telegramFixture(gateway);let adapter=fixture.adapter;
  try{
    await adapter.configure({ownerId:owner,token:fakeToken,agent:'fixture',access:'write',enabled:true});
    await adapter.receive([message(10,'Implement a small change')]);await adapter.tick();
    const current=adapter.status().current;await finishRun(cwd,current.id);await adapter.tick();
    const planMessage=fixture.sent.find((x)=>x.reply_markup);assert.ok(planMessage);const value=planMessage.reply_markup.inline_keyboard[0][0].callback_data;
    await adapter.receive([callback(11,value,'234567890')]);await adapter.tick();assert.equal(listRuns(cwd).length,1);
    // A changed plan invalidates the displayed approval button.
    fs.appendFileSync(path.join(runsDir(cwd),current.id,'output.md'),'\nChanged plan');
    await adapter.receive([callback(12,value)]);await adapter.tick();assert.equal(listRuns(cwd).length,1);
    const newest=fixture.sent.filter((x)=>x.reply_markup).at(-1).reply_markup.inline_keyboard[0][0].callback_data;
    assert.notEqual(newest,value);
    await adapter.receive([callback(13,newest),callback(14,newest)]);await adapter.tick();
    assert.equal(listRuns(cwd).length,2);const execution=adapter.status().current;const result=await finishRun(cwd,execution.id);
    assert.equal(result.meta.policy.ranAs,'write');assert.ok(result.meta.branch);assert.notEqual(result.meta.workdir,cwd);
    await adapter.stop();fixture=telegramFixture(gateway);adapter=fixture.adapter;
    await adapter.configure({ownerId:owner,token:fakeToken,agent:'fixture',access:'write',enabled:true});await adapter.tick();
    assert.ok(fixture.sent.some((x)=>x.text.includes('Completed')));assert.equal(listRuns(cwd).length,2);
  }finally{await adapter.stop();gateway.close();}
});

test('Telegram crash after dispatch cannot turn a repeated inbox item into a second task', async()=>{
  const cwd=project('telegram-replay');const gateway=createGateway({cwd,autoDrain:false});let fixture=telegramFixture(gateway), adapter=fixture.adapter;
  try{
    await adapter.configure({ownerId:owner,token:fakeToken,agent:'fixture',enabled:true});
    await adapter.receive([message(20,'SLOW analysis')]);await adapter.tick();await finishRun(cwd,adapter.status().current.id);await adapter.stop();
    const file=path.join(path.dirname(runsDir(cwd)),'telegram.json');const state=JSON.parse(fs.readFileSync(file));state.inbox[0].status='processing';fs.writeFileSync(file,JSON.stringify(state));
    fixture=telegramFixture(gateway);adapter=fixture.adapter;await adapter.configure({ownerId:owner,token:fakeToken,agent:'fixture',enabled:true});await adapter.tick();
    assert.equal(listRuns(cwd).length,1);assert.equal(gateway.followups().length,0);
  }finally{await adapter.stop();gateway.close();}
});

test('Telegram retry_after persists failed delivery for restart and messages split without losing Unicode', async()=>{
  const cwd=project('telegram-backoff');const gateway=createGateway({cwd,autoDrain:false});const fixture=telegramFixture(gateway);let calls=0;
  const adapter=telegramFixture(gateway,{transport:async(method,payload)=>{
    if(method==='sendMessage'){calls++;const e=new Error('Too many requests');e.code=429;e.retryAfter=60;throw e;}
    return fixture.api(method,payload);
  }}).adapter;
  try{
    await adapter.configure({ownerId:owner,token:fakeToken,agent:'fixture',enabled:true});await adapter.receive([message(30,'/help')]);await adapter.tick();await adapter.tick();
    assert.equal(calls,1);assert.ok(adapter.status().deliveries>0);
    const state=JSON.parse(fs.readFileSync(path.join(path.dirname(runsDir(cwd)),'telegram.json')));assert.ok(state.outbox[0].nextAt>Date.now()+50_000);
    const text='Hello 🧑‍💻 tiếng Việt\n'.repeat(1500);assert.equal(splitMessage(text).join(''),text);assert.ok(splitMessage(text).every((x)=>x.length<=3800));
  }finally{await adapter.stop();gateway.close();}
});

test('Telegram cancel removes queued follow-ups and /team uses the shared team runtime', async()=>{
  const cwd=project('telegram-queue');const gateway=createGateway({cwd,autoDrain:false});const {adapter}=telegramFixture(gateway);
  try{
    await adapter.configure({ownerId:owner,token:fakeToken,agent:'fixture',enabled:true});
    await adapter.receive([message(40,'SLOW original')]);await adapter.tick();const first=adapter.status().current;
    await adapter.receive([message(41,'Queued instruction')]);await adapter.tick();assert.equal(gateway.followups()[0].status,'pending');
    await adapter.receive([message(42,'/cancel')]);await adapter.tick();await finishRun(cwd,first.id);await gateway.drain();
    assert.equal(gateway.followups()[0].status,'cancelled');assert.equal(adapter.status().current,null);assert.equal(listRuns(cwd).length,1);
    await adapter.receive([message(43,'/team fixture'),message(44,'Team analysis')]);await adapter.tick();
    const current=adapter.status().current;assert.equal(current.kind,'teams');const team=await finishTeam(cwd,current.id);assert.equal(team.status,'done',team.error);
    await adapter.tick();
  }finally{await adapter.stop();gateway.close();}
});

test('Telegram retires deleted conversations and keeps accepting new tasks', async()=>{
  const cwd=project('telegram-deleted');const gateway=createGateway({cwd,autoDrain:false});const {adapter,sent}=telegramFixture(gateway);
  try{
    await adapter.configure({ownerId:owner,token:fakeToken,agent:'fixture',access:'read',enabled:true});
    await adapter.receive([message(60,'First task')]);await adapter.tick();
    const first=adapter.status().current.id;await finishRun(cwd,first);
    gateway.deleteTask('runs',first);await adapter.tick();
    assert.equal(adapter.status().current,null);assert.equal(adapter.status().error,'');
    await adapter.receive([message(61,'Next task')]);await adapter.tick();
    const next=adapter.status().current.id;assert.notEqual(next,first);
    await finishRun(cwd,next);await adapter.tick();
    assert.ok(sent.some(x=>x.text.includes('Completed')));assert.equal(adapter.status().error,'');
  }finally{await adapter.stop();gateway.close();}
});

test('Telegram discovers private sender IDs without granting access or acknowledging updates', async()=>{
  const cwd=project('telegram-discovery');const gateway=createGateway({cwd,autoDrain:false});const fixture=telegramFixture(gateway);
  const adapter=telegramFixture(gateway,{transport:async(method,payload)=>method==='getUpdates'
    ? [message(50,'/start'),message(51,'group',owner,'group')]:fixture.api(method,payload)}).adapter;
  try{
    const found=await adapter.discover(fakeToken);assert.equal(found.candidates.length,1);assert.equal(found.candidates[0].id,owner);
    assert.equal(adapter.status().config.ownerId,'');assert.equal(adapter.status().running,false);assert.equal(listRuns(cwd).length,0);
    const status=await adapter.configure({ownerId:owner,agent:'fixture',enabled:true});assert.equal(status.running,true,status.error);
  }finally{await adapter.stop();gateway.close();}
});

test('cancel marker survives a coordinator exit before final metadata is saved', async()=>{
  const cwd=project('cancel-recovery');const run=startRun({cwd,agent:getAgent('fixture'),goal:'Finished fixture'});await run.done;
  const dir=path.join(runsDir(cwd),run.id), file=path.join(dir,'meta.json');const meta=JSON.parse(fs.readFileSync(file));
  fs.writeFileSync(file,JSON.stringify({...meta,status:'running',ownerPid:0}));fs.writeFileSync(path.join(dir,'cancelled'),'');
  assert.equal(readRun(cwd,run.id).meta.status,'cancelled');
});
