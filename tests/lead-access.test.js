import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, after } from 'node:test';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-lead-access-'));
process.env.AO_HOME = path.join(temp, 'home');
const { buildHandoff } = await import('../src/runner.js');
after(() => {
  assert.ok(path.basename(temp).startsWith('ao-lead-access-'));
  fs.rmSync(temp, { recursive: true, force: true });
});

const target = path.join(temp, 'target');
const base = { id: 'r1', agent: { name: 'Fixture' }, from: 'you', goal: 'Plan the move', cwd: temp, workdir: temp, rules: [], access: 'read' };
const saved = [{ id: 'target', label: 'target', path: target, write: true }];
// The runner strips write from a read-only run's folders but keeps the saved list as teamWorkspaces.
const ran = saved.map((w) => ({ ...w, write: false }));

test('the Lead\'s read-only pass is not presented as the team\'s permission', () => {
  const h = buildHandoff({ ...base, role: 'lead', teamAccess: 'write', workspaces: ran, teamWorkspaces: saved });
  assert.match(h, /Access: READ-ONLY/);
  assert.match(h, /NOT the team's permission/);
  assert.match(h, /workers may be given up to "write" access/);
  assert.match(h, /workers with "write" access MAY edit files here/);
  assert.doesNotMatch(h, /never in these folders/);
});

test('a read-only team and a read-only worker keep the plain read-only wording', () => {
  const lead = buildHandoff({ ...base, role: 'lead', teamAccess: 'read', workspaces: ran, teamWorkspaces: saved });
  assert.match(lead, /whole team is read-only/);
  assert.match(lead, /READ-ONLY: study it/);
  const worker = buildHandoff({ ...base, teamAccess: 'write', workspaces: ran, teamWorkspaces: saved });
  assert.doesNotMatch(worker, /NOT the team's permission|workers with "write"/);
  assert.match(worker, /READ-ONLY: study it/);
});

test('a continued run is told current settings replace earlier turns', () => {
  const previous = [{ meta: { agentName: 'Fixture', id: 'r0', goal: 'Move it' }, output: 'Blocked: sandbox is READ-ONLY' }];
  assert.match(buildHandoff({ ...base, previous }), /replace those of earlier turns/);
});
