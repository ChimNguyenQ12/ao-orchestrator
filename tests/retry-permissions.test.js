import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { test, after } from 'node:test';
import { taskOutcome } from '../src/task-outcome.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-retry-permissions-'));
process.env.AO_HOME = path.join(temp, 'home'); process.env.AO_SESSIONS_DIR = ''; process.env.AO_DEPTH = '0';
const { setConfig } = await import('../src/config.js');
const { saveAgent } = await import('../src/agents.js');
const { readRun } = await import('../src/runner.js');
const { startServer } = await import('../src/server.js');
setConfig({ session: { auto: false, inject: false } });
const cli = path.join(temp, 'fixture.cjs');
fs.writeFileSync(cli, `const fs=require('node:fs');let p='';process.stdin.on('data',b=>p+=b);process.stdin.on('end',()=>{
 const goal=(p.split('## Goal\\n')[1]||'').split('\\n\\n## ')[0];
 let output=p.includes('Plan how a team of AI worker agents')?JSON.stringify({summary:'Fixture',subtasks:[{id:'s1',title:'Install fixture',goal:'INSTALL-FIXTURE',worker:'W1',access:'write',depends_on:[]},{id:'s2',title:'Inspect fixture',goal:'READ-FIXTURE',worker:'W1',access:'read',depends_on:['s1']}]})
 :goal.startsWith('PARTIAL-FIXTURE')?'Guide written.\\n<!-- ao-task-outcome {"status":"partial","reason":"Guide written, not deployed"} -->'
 :goal.startsWith('BLOCKED-FIXTURE')?'Not installed.\\n<!-- ao-task-outcome {"status":"blocked","reason":"Fixture install could not finish"} -->':'Fixture success';
 const at=process.argv.indexOf('--fixture-output');fs.writeFileSync(process.argv[at+1],output);console.log(JSON.stringify({type:'result',result:output}));
});`);
const command = `"${process.execPath}" "${cli}" --fixture-output {outfile}`;
// Override all commands of the Claude preset in this temporary AO_HOME so its
// real hook capability is retained without ever invoking a real AI CLI.
saveAgent({ id: 'claude', name: 'Fixture', cmd: { read: command, write: command, full: command } });
const cwd = path.join(temp, 'project'); fs.mkdirSync(cwd);
const server = startServer({ cwd, port: 0, version: 'test', open: false, autoSession: false });
await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}/api/`;
async function api(route, body) {
 const res=await fetch(base+route,body===undefined?{}:{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
 const data=await res.json();assert.equal(res.status,200,JSON.stringify(data));return data;
}
async function finish(route) {
 for(const end=Date.now()+15000;Date.now()<end;){const data=await api(route);if(data.endedAt||data.meta?.endedAt)return data;await new Promise(r=>setTimeout(r,30));}
 throw Error('Fixture timed out');
}
after(async()=>{await new Promise(r=>server.close(r));assert.equal(path.dirname(temp),os.tmpdir());assert.ok(path.basename(temp).startsWith('ao-retry-permissions-'));fs.rmSync(temp,{recursive:true,force:true});});

test('Retry uses saved Full/approval permissions and gates mutating steps without elevating read-only reviewers', async()=>{
 const first=await api('teams',{goal:'Install fixture',lead:{agent:'claude'},workers:[{agent:'claude'}],access:'write',rules:['askCmd']});
 const old=await finish('teams/'+first.id);assert.equal(readRun(cwd,old.steps[0].runId).meta.gated,false);
 await api(`teams/${old.id}/settings`,{access:'full',rules:['askCmd','runbook'],workspaces:[{id:'this-computer',write:true}]});
 const retried=await api(`teams/${old.id}/retry`,{turn:true,access:'read',approved:true,role:'lead'});
 const next=await finish('teams/'+retried.id);
 assert.equal(next.goal,old.goal);assert.equal(next.access,'full');assert.equal(next.steps[0].access,'full');assert.equal(next.steps[1].access,'read');
 const worker=readRun(cwd,next.steps[0].runId);assert.ok(worker,JSON.stringify(next.steps));assert.equal(worker.meta.gated,true);assert.ok(worker.meta.policy.enforced.includes('askCmd'));
 if(process.platform==='win32')assert.match(worker.handoff,/ao-admin --encoded-command/);
 const stepRetry=await api(`teams/${next.id}/retry`,{stepId:'s1',access:'read'});
 const step=await finish('teams/'+stepRetry.id);assert.equal(readRun(cwd,step.steps[0].runId).meta.gated,true);
 await api(`teams/${step.id}/settings`,{access:'read',rules:[],workspaces:[]});
 const lowered=await api(`teams/${step.id}/retry`,{stepId:'s1',access:'full',approved:true});
 const low=await finish('teams/'+lowered.id);assert.equal(low.access,'read');assert.equal(low.steps[0].access,'read');assert.equal(readRun(cwd,low.steps[0].runId).meta.gated,false);
});

test('a zero-exit worker that explicitly reports a blocked outcome is not marked Done',async()=>{
 const started=await api('runs',{agent:'claude',goal:'BLOCKED-FIXTURE',access:'read'});
 const run=await finish('runs/'+started.id);assert.equal(run.meta.exitCode,0);assert.equal(run.meta.status,'failed');
 assert.equal(run.meta.failureKind,'incomplete');assert.equal(run.meta.outcome.status,'blocked');assert.match(run.meta.error,/Fixture install could not finish/);
 assert.equal(run.output,'Not installed.');assert.equal(taskOutcome('Log mentions blocked but task recovered'),null);
 assert.equal(taskOutcome('OK\n<!-- ao-task-outcome {"status":"complete","reason":"Verified"} -->').status,'complete');
});

test('a zero-exit worker that reports a partial outcome is Partially complete, not an error',async()=>{
 const started=await api('runs',{agent:'claude',goal:'PARTIAL-FIXTURE',access:'read'});
 const run=await finish('runs/'+started.id);assert.equal(run.meta.exitCode,0);assert.equal(run.meta.status,'partial');
 assert.equal(run.meta.failureKind,undefined);assert.equal(run.meta.outcome.status,'partial');assert.match(run.meta.error,/not deployed/);
 assert.equal(run.output,'Guide written.');
});
