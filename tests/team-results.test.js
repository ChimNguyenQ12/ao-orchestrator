import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, after } from 'node:test';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-team-results-'));
process.env.AO_HOME = path.join(temp, 'home'); process.env.AO_SESSIONS_DIR = ''; process.env.AO_DEPTH = '0';
const { resultForAgents } = await import('../src/team.js');
after(() => { assert.ok(path.basename(temp).startsWith('ao-team-results-')); fs.rmSync(temp, { recursive: true, force: true }); });

test('a step\'s "Commands run" list stays in its own report and is not passed to other agents', () => {
  const report = '## Kết quả\nPort 22 FILTERED từ ans.\n\n## Commands run\n1. `ao-ssh ans "nc -zv 10.0.0.1 22"` → timeout\n2. `ao-ssh ans "ping -c1 10.0.0.1"` → ok\n\n## Việc còn mở\nNhờ team network mở rule.';
  const out = resultForAgents(report);
  assert.match(out, /Port 22 FILTERED/); assert.match(out, /## Việc còn mở\nNhờ team network/);
  assert.doesNotMatch(out, /nc -zv|ping -c1/); assert.match(out, /Command list omitted/);
  assert.equal(resultForAgents('## Commands run\n- `ls` → ok'), "_(Command list omitted here; it is in this step's own report.)_");
  assert.equal(resultForAgents('No list here.'), 'No list here.');
  assert.equal(resultForAgents(undefined), '');
});
