import assert from 'node:assert/strict';
import { test } from 'node:test';
import { codexWorkspaceScope, windowsDriveRoot, sandboxFailure, sandboxFailureFromLog } from '../src/codex-sandbox.js';

const failure = { type: 'item.completed', item: { type: 'command_execution', exit_code: -1, status: 'failed', aggregated_output: 'Failed to create unified exec process: helper_unknown_error: setup refresh had errors' } };
const success = { type: 'item.completed', item: { type: 'command_execution', exit_code: 0, status: 'completed' } };

test('Windows Codex never provisions whole-drive writable roots, while named writable folders stay writable', () => {
  const selected = [
    { computer: true, path: 'C:/', write: true }, { computer: true, path: 'D:\\', write: true },
    { path: 'D:/freelance', write: true }, { path: 'E:/references', write: false },
  ];
  const result = codexWorkspaceScope({ sessionAdapter: 'codex' }, selected, { platform: 'win32' });
  assert.deepEqual(result.workspaces.map(w => w.write), [false, false, true, false]);
  assert.match(result.note, /whole drives are read-only/);
  assert.equal(selected[0].write, true, 'effective scope must not mutate saved preferences');
  assert.equal(windowsDriveRoot('C:\\'), true); assert.equal(windowsDriveRoot('D:/'), true);
  assert.equal(windowsDriveRoot('D:/freelance'), false); assert.equal(windowsDriveRoot('C:relative'), false);
});

test('normal folders, other agents, non-Windows and the existing approval driver keep their scope', () => {
  const folders = [{ path: 'D:/project', write: true }];
  assert.deepEqual(codexWorkspaceScope({ id: 'codex' }, folders, { platform: 'win32' }), { workspaces: folders, note: '' });
  const roots = [{ computer: true, path: 'C:/', write: true }];
  for (const [agent, options] of [[{ id: 'claude' }, { platform: 'win32' }], [{ id: 'codex' }, { platform: 'linux' }], [{ id: 'codex' }, { platform: 'win32', sandboxed: false }]]) {
    assert.deepEqual(codexWorkspaceScope(agent, roots, options), { workspaces: roots, note: '' });
  }
});

test('sandbox tool startup failure stays a failure even when the CLI completes its turn normally', () => {
  assert.match(sandboxFailure([failure, { type: 'turn.completed' }]), /helper_unknown_error/);
  assert.equal(sandboxFailureFromLog('not JSON\n' + JSON.stringify(failure)), failure.item.aggregated_output);
  assert.match(sandboxFailure([{ ...failure, item: { ...failure.item, aggregated_output: 'windows sandbox failed: permission path cannot be represented losslessly' } }]), /losslessly/);
});

test('successful recovery clears a startup failure; ordinary command failures and quoted examples do not fail the run', () => {
  assert.equal(sandboxFailure([failure, success]), '');
  assert.equal(sandboxFailure([{ ...failure, item: { ...failure.item, exit_code: 1, aggregated_output: '1 test failed' } }]), '');
  assert.equal(sandboxFailure([{ ...failure, item: { ...failure.item, exit_code: 1, aggregated_output: 'Test assertion failed: expected "windows sandbox failed: example"' } }]), '');
  assert.equal(sandboxFailure([{ type: 'item.completed', item: { type: 'agent_message', text: failure.item.aggregated_output } }]), '');
  assert.equal(sandboxFailure([success, failure]), failure.item.aggregated_output);
});
