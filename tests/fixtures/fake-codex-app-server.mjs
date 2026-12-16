// A stand-in for `codex app-server` (JSON lines over stdio). It records its arguments, asks for approval of a
// read command, a changing command and file edits, then reports what the client decided. No account is used.
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

const record = process.env.FAKE_CODEX_RECORD;
const log = (entry) => { if (record) fs.appendFileSync(record, JSON.stringify(entry) + '\n'); };
log({ argv: process.argv.slice(2) });
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
const pending = new Map();
let next = 100;
const ask = (method, params) => new Promise((resolve) => { const id = next++; pending.set(id, resolve); send({ id, method, params }); });
const disabled = process.argv.includes('mcp_servers.node_repl.enabled=false');

createInterface({ input: process.stdin }).on('line', async (line) => {
  const m = JSON.parse(line);
  if (m.id !== undefined && !m.method) { pending.get(m.id)?.(m.result ?? { error: m.error }); pending.delete(m.id); return; }
  if (m.method === 'initialize') return send({ id: m.id, result: { userAgent: 'fake' } });
  if (m.method === 'config/read') return send({ id: m.id, result: { config: { mcp_servers: { node_repl: { command: 'node' } } } } });
  if (m.method === 'thread/start') { log({ threadStart: m.params }); return send({ id: m.id, result: { thread: { id: 't1' }, approvalPolicy: m.params.approvalPolicy } }); }
  if (m.method === 'thread/resume') { log({ threadResume: m.params }); return send({ id: m.id, result: { thread: { id: m.params.threadId }, approvalPolicy: m.params.approvalPolicy } }); }
  if (m.method === 'mcpServerStatus/list') return send({ id: m.id, result: { data: [{ name: 'node_repl', tools: disabled ? {} : { run: {} } }] } });
  if (m.method === 'turn/start') {
    send({ id: m.id, result: { turn: { id: 'u1' } } });
    const decisions = {};
    const base = { threadId: 't1', turnId: 'u1', startedAtMs: Date.now() };
    send({ method: 'turn/plan/updated', params: { ...base, plan: [{ step: 'Inspect fixture files', status: 'inProgress' }] } });
    send({ method: 'item/reasoning/summaryTextDelta', params: { ...base, itemId: 'r1', summaryIndex: 0, delta: 'The fixture needs ' } });
    send({ method: 'item/reasoning/summaryTextDelta', params: { ...base, itemId: 'r1', summaryIndex: 0, delta: 'validation.' } });
    send({ method: 'item/reasoning/textDelta', params: { ...base, itemId: 'r1', contentIndex: 0, delta: 'PRIVATE REASONING' } });
    send({ method: 'item/completed', params: { item: { type: 'reasoning', id: 'r1', summary: ['The fixture needs validation.'], content: ['PRIVATE REASONING'] } } });
    decisions.read = (await ask('item/commandExecution/requestApproval', { ...base, itemId: 'c1', command: "bash -lc 'ls -la /etc'" })).decision;
    decisions.change = (await ask('item/commandExecution/requestApproval', { ...base, itemId: 'c2', command: 'powershell.exe -NoProfile -Command "Remove-Item C:\\temp\\x"' })).decision;
    send({ method: 'item/started', params: { item: { type: 'fileChange', id: 'f1', changes: [{ path: path.join(process.cwd(), 'src', 'a.js') }] } } });
    decisions.editInside = (await ask('item/fileChange/requestApproval', { ...base, itemId: 'f1' })).decision;
    send({ method: 'item/started', params: { item: { type: 'fileChange', id: 'f2', changes: [{ path: path.resolve(process.cwd(), '..', 'outside.txt') }] } } });
    decisions.editOutside = (await ask('item/fileChange/requestApproval', { ...base, itemId: 'f2' })).decision;
    const extra = await ask('item/permissions/requestApproval', { ...base, itemId: 'p1' });
    decisions.permissions = extra?.error ? 'refused' : 'granted';
    log({ decisions });
    send({ method: 'item/started', params: { item: { type: 'commandExecution', id: 'c1', command: "bash -lc 'ls -la /etc'" } } });
    send({ method: 'item/completed', params: { item: { type: 'commandExecution', id: 'c1', command: "bash -lc 'ls -la /etc'", exitCode: 0 } } });
    send({ method: 'item/completed', params: { item: { type: 'agentMessage', id: 'm1', text: `Final answer ${JSON.stringify(decisions)}` } } });
    send({ method: 'thread/tokenUsage/updated', params: { tokenUsage: { total: { totalTokens: 1234 } } } });
    send({ method: 'turn/completed', params: { threadId: 't1', turn: { id: 'u1', status: 'completed' } } });
  }
});
