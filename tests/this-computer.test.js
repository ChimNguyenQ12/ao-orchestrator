import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, after } from 'node:test';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-this-computer-'));
process.env.AO_HOME = path.join(temp, 'home');
const { resolveWorkspaces, computerRoots, THIS_COMPUTER } = await import('../src/workspace.js');
const { buildHandoff } = await import('../src/runner.js');
after(() => {
  assert.ok(path.basename(temp).startsWith('ao-this-computer-'));
  fs.rmSync(temp, { recursive: true, force: true });
});

test('"This computer" opens every drive; edits only when the task may write', () => {
  const roots = computerRoots();
  assert.ok(roots.length >= 1);
  for (const r of roots) assert.match(r, process.platform === 'win32' ? /^[A-Z]:\/$/ : /^\/$/, 'roots end in / so a quoted root cannot escape its quote');
  const rw = resolveWorkspaces([{ id: THIS_COMPUTER, write: true }, { id: THIS_COMPUTER }], { canWrite: true });
  assert.equal(rw.length, roots.length, 'picked once even if listed twice');
  assert.ok(rw.every((w) => w.computer && w.write && w.id === THIS_COMPUTER));
  assert.ok(resolveWorkspaces([{ id: THIS_COMPUTER, write: true }], { canWrite: false }).every((w) => !w.write), 'a read-only task cannot edit');

  const base = { id: 'r1', agent: { name: 'Fixture' }, from: 'you', goal: 'Find the render output', cwd: temp, workdir: temp, rules: [] };
  const write = buildHandoff({ ...base, access: 'full', workspaces: rw });
  assert.match(write, /## Scope: this whole computer/);
  assert.match(write, /You may change files outside the project/);
  assert.doesNotMatch(write, /## Reference folders/, 'drive roots are not listed as reference folders');
  if (process.platform === 'win32') assert.match(write, /## Windows text encoding[\s\S]*Get-Content -Encoding utf8/);
  assert.match(buildHandoff({ ...base, access: 'read', workspaces: rw }), /This task is read-only: look anywhere, change nothing/);
});
