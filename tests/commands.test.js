import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { test, after } from 'node:test';
import { parseCommands, runCommands } from '../src/commands.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-commands-'));
after(() => {
  assert.ok(path.basename(temp).startsWith('ao-commands-'));
  fs.rmSync(temp, { recursive: true, force: true });
});
const j = (o) => JSON.stringify(o);

test('Claude Bash calls are paired with their results; other tools are ignored', () => {
  const log = [
    j({ type: 'assistant', message: { content: [{ type: 'text', text: 'checking' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'df -h /' } }, { type: 'tool_use', id: 't2', name: 'Read', input: { file_path: 'a.js' } }] } }),
    j({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: '/dev/sda3 97G 8.4G' }] }, { type: 'tool_result', tool_use_id: 't2', content: 'file body' }] } }),
    j({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't3', name: 'Bash', input: { command: 'systemctl --failed' } }] } }),
    j({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't3', is_error: true, content: 'Exit code 3\nunit failed' }] } }),
    j({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't4', name: 'Bash', input: { command: 'sleep 99' } }] } }),
  ].join('\n');
  assert.deepEqual(parseCommands(log), [
    { command: 'df -h /', status: 'ok', exitCode: 0, output: '/dev/sda3 97G 8.4G', source: 'claude' },
    { command: 'systemctl --failed', status: 'error', exitCode: 3, output: 'Exit code 3\nunit failed', source: 'claude' },
    { command: 'sleep 99', status: 'running', exitCode: null, output: '', source: 'claude' },
  ]);
});

test('Codex JSON events (CLI --json and the app-server driver) keep output and exit code', () => {
  const log = [
    j({ type: 'item.started', item: { id: 'c1', type: 'command_execution', command: 'lsblk' } }),
    j({ type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: 'lsblk', exit_code: 0, aggregated_output: 'sda 100G\n' } }),
    j({ type: 'item.started', item: { type: 'command_execution', command: 'false' } }),
    j({ type: 'item.completed', item: { type: 'command_execution', command: 'false', exit_code: 1 } }),
    j({ type: 'item.completed', item: { id: 'c3', type: 'command_execution', command: 'rm -rf /tmp/x', exit_code: 1, status: 'declined' } }),
  ].join('\n');
  assert.deepEqual(parseCommands(log).map((c) => [c.command, c.status, c.exitCode, c.output]), [
    ['lsblk', 'ok', 0, 'sda 100G'], ['false', 'error', 1, ''], ['rm -rf /tmp/x', 'denied', 1, ''],
  ]);
});

test('Codex text stream: command, exit status and output until the next section', () => {
  const log = ['codex', 'Checking disks.', 'exec', "bash -lc 'df -h' in /home/ops", ' succeeded in 12ms:', 'Filesystem Size', '/dev/sda3 97G', 'exec', "bash -lc 'cat /nope' in C:\\work", ' exited 1 in 5ms:', 'cat: /nope: No such file', 'codex', 'Done.', 'tokens used: 1200'].join('\n');
  assert.deepEqual(parseCommands(log).map((c) => [c.command, c.status, c.exitCode, c.output]), [
    ["bash -lc 'df -h'", 'ok', 0, 'Filesystem Size\n/dev/sda3 97G'],
    ["bash -lc 'cat /nope'", 'error', 1, 'cat: /nope: No such file'],
  ]);
});

test('gated server commands replace the ao-ssh wrapper calls and keep where they ran', () => {
  const dir = path.join(temp, 'run'); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'log.txt'), [
    j({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a', name: 'Bash', input: { command: 'ao-ssh cp01 "df -h"' } }, { type: 'tool_use', id: 'b', name: 'Bash', input: { command: 'git status' } }] } }),
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'commands.json'), j([
    { command: 'df -h', where: 'ops@cp01', status: 'done', exitCode: 0, stdout: '/ 97G', stderr: '', createdAt: '2026-11-18T10:00:00Z' },
    { command: 'reboot', where: 'ops@cp01', status: 'denied', exitCode: null, stdout: '', stderr: '' },
  ]));
  assert.deepEqual(runCommands(dir).map((c) => [c.command, c.status, c.where || '', c.output]), [
    ['git status', 'running', '', ''], ['df -h', 'ok', 'ops@cp01', '/ 97G'], ['reboot', 'denied', 'ops@cp01', ''],
  ]);
  assert.deepEqual(runCommands(path.join(temp, 'missing')), []);
});

test('a local command approved through the gate shows its approval and the result the agent logged, once', () => {
  const dir = path.join(temp, 'local-run'); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'log.txt'), [
    j({ type: 'item.started', item: { id: 'c1', type: 'command_execution', command: 'npm install' } }),
    j({ type: 'approval.pending', command: 'npm install' }),
    j({ type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: 'npm install', exit_code: 0, aggregated_output: 'added 12 packages' } }),
    j({ type: 'item.started', item: { id: 'c2', type: 'command_execution', command: 'ffmpeg -i a.mp4 b.mp4' } }),
    j({ type: 'approval.pending', command: 'ffmpeg -i a.mp4 b.mp4' }),
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'commands.json'), j([
    { id: 'g1', kind: 'local', command: 'npm install', where: 'this computer (local)', status: 'approved', decidedBy: 'reviewer', reason: 'not on the read-only list: npm' },
    { id: 'g2', kind: 'local', command: 'ffmpeg -i a.mp4 b.mp4', where: 'this computer (local)', status: 'pending', reason: 'ffmpeg that writes output', parts: null },
  ]));
  assert.deepEqual(runCommands(dir).map((c) => [c.id, c.command, c.status, c.approval, c.output]), [
    ['g1', 'npm install', 'ok', 'approved by reviewer', 'added 12 packages'],
    ['g2', 'ffmpeg -i a.mp4 b.mp4', 'pending', 'waiting', ''],
  ]);
});

test('Administrator history preserves UAC phase and cwd without duplicating its transport wrapper', () => {
  const dir = path.join(temp, 'admin-run'); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'log.txt'), j({ type: 'item.started', item: { type: 'command_execution', command: 'ao-admin --encoded-command Zml4dHVyZQ==' } }));
  fs.writeFileSync(path.join(dir, 'commands.json'), j([{ id: 'admin1', kind: 'admin', command: 'Write-Output fixture', cwd: 'D:/fixture', status: 'running', phase: 'awaiting-uac', decidedBy: 'owner' }]));
  const commands = runCommands(dir);
  assert.equal(commands.length, 1);
  assert.equal(commands[0].command, 'Write-Output fixture');
  assert.equal(commands[0].privilege, 'administrator');
  assert.equal(commands[0].cwd, 'D:/fixture');
  assert.equal(commands[0].phase, 'awaiting-uac');
  assert.equal(commands[0].status, 'running');
});

test('switching a task to Full access ticks command approval and command recording, unless unticked', () => {
  const html = fs.readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8');
  const src = html.slice(html.indexOf('const FULL_DEFAULT_RULES'), html.indexOf("$('fAccess').onclick"));
  const ctx = vm.createContext({ task: { access: 'read', rules: [] } });
  vm.runInContext(src, ctx);
  vm.runInContext("useAccess('full')", ctx);
  assert.deepEqual([...ctx.task.rules], ['askCmd', 'runbook']);
  vm.runInContext("task.rules = ['askCmd']; task.declined = { runbook: true }; task.access = 'read'; useAccess('full')", ctx);
  assert.deepEqual([...ctx.task.rules], ['askCmd'], 'an unticked rule stays off for this task');
});
