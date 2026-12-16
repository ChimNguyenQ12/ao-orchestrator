import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, after } from 'node:test';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-ssh-connect-'));
process.env.AO_HOME = path.join(temp, 'home'); process.env.AO_SESSIONS_DIR = ''; process.env.AO_DEPTH = '0';
const { runSshCommand } = await import('../src/ssh-connect.js');
const { unlock, saveHost, saveCredential, prepareHosts, answerAskpass } = await import('../src/vault.js');
after(() => {
  assert.equal(path.dirname(path.resolve(temp)), path.resolve(os.tmpdir()));
  assert.ok(path.basename(temp).startsWith('ao-ssh-connect-')); fs.rmSync(temp, { recursive: true, force: true });
});

test('non-interactive SSH commands use a strict invocation for exactly one target', async () => {
  let seen;
  const result = await runSshCommand('nobody', { host: 'a.invalid', user: 'ops', port: '2222' }, 'df -h', 'http://127.0.0.1:1', { run: async (args, env) => { seen = { args, env }; return { code: 0, output: 'ok' }; } });
  assert.equal(result.output, 'ok');
  assert.equal(seen.args.at(-1), 'df -h'); assert.equal(seen.args.at(-2), 'a.invalid');
  for (const o of ['BatchMode=yes', 'StrictHostKeyChecking=yes', 'PermitLocalCommand=no']) assert.ok(seen.args.includes(o), o);
  await assert.rejects(runSshCommand('nobody', { host: 'a.invalid' }, 'df\nrm -rf /', 'http://127.0.0.1:1'), /Invalid command/);
  const denied = await runSshCommand('nobody', { host: 'a.invalid' }, 'df', 'http://127.0.0.1:1', { run: async () => ({ code: 255, output: 'ops@a.invalid: Permission denied (publickey,password).' }) });
  assert.match(denied.sshError, /save a login for this host/i); assert.equal(denied.needsPassword, true);
});

test('a task can choose a saved login per server', async () => {
  unlock('tasks', 'master-fixture');
  const cred = await saveCredential('tasks', { label: 'Ops', user: 'ops', authMode: 'password', password: 'task-fixture-password' });
  await saveHost('tasks', { host: 'b.invalid', user: 'root', port: '22', authMode: 'password', keyMode: 'none', password: 'root-password' });
  const own = await prepareHosts('tasks', [{ host: 'b.invalid', user: 'root', port: '22' }], 'http://127.0.0.1:1');
  assert.equal(own.hosts[0].user, 'root');
  const picked = await prepareHosts('tasks', [{ host: 'b.invalid', user: 'root', port: '22', credentialId: cred.id }], 'http://127.0.0.1:1');
  assert.equal(picked.hosts[0].user, 'ops'); assert.equal(picked.hosts[0].credentialId, cred.id);
  assert.match(fs.readFileSync(picked.configFile, 'utf8'), /User ops/);
  const token = new URL(picked.env.AO_ASKPASS_URL).searchParams.get('token');
  assert.equal(answerAskpass(token, "ops@b.invalid's password:"), 'task-fixture-password');
  await assert.rejects(prepareHosts('tasks', [{ host: 'b.invalid', credentialId: 'missing' }], 'http://127.0.0.1:1'), /not found/);
  await assert.rejects(prepareHosts('locked-user', [{ host: 'b.invalid', credentialId: cred.id }], 'http://127.0.0.1:1'), /Unlock the vault/);
});
