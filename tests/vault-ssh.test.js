import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { test, after } from 'node:test';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-ssh-tests-'));
process.env.AO_HOME = path.join(temp, 'home'); process.env.AO_SESSIONS_DIR = ''; process.env.AO_DEPTH = '0';
const { unlock, lock, saveHost, savedHosts, vaultState, prepare, prepareHosts, answerAskpass } = await import('../src/vault.js');
const { sshArgs, sshCommand, attachSavedHosts } = await import('../src/ssh.js');
const { testSshConnection, connectionResult } = await import('../src/ssh-connect.js');
const { startServer } = await import('../src/server.js');
const { setConfig } = await import('../src/config.js');
setConfig({ session: { auto: false, inject: false } });
const target = { host: 'fixture.invalid', user: 'tester', port: '2222' };
const tokenOf = (env) => new URL(env.AO_ASKPASS_URL).searchParams.get('token');
const key = path.join(temp, 'key with spaces');
const keyPassphrase = 'fixture key passphrase ! % & tiếng Việt';
const generated = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', keyPassphrase, '-f', key], { windowsHide: true, encoding: 'utf8' });
assert.equal(generated.status, 0, generated.stderr);
const known = path.join(temp, 'known_hosts');
fs.writeFileSync(known, `[fixture.invalid]:2222 ${fs.readFileSync(key + '.pub', 'utf8')}`);
after(() => {
  assert.equal(path.dirname(path.resolve(temp)), path.resolve(os.tmpdir()));
  assert.ok(path.basename(temp).startsWith('ao-ssh-tests-'));
  fs.rmSync(temp, { recursive: true, force: true });
});

test('creating an empty encrypted vault persists and reopens without resetting its password', () => {
  unlock('empty', 'master-fixture');
  assert.equal(vaultState('empty').exists, true); assert.equal(vaultState('empty').unlocked, true);
  const file = path.join(temp, 'home', 'vault', 'empty.json'); const bytes = fs.readFileSync(file, 'utf8');
  assert.ok(!bytes.includes('master-fixture')); lock('empty');
  assert.throws(() => unlock('empty', 'wrong-master'), /Incorrect vault password/); assert.equal(fs.readFileSync(file, 'utf8'), bytes);
  unlock('empty', 'master-fixture'); assert.equal(vaultState('empty').unlocked, true);
});

test('a damaged vault is never replaced with an empty one', () => {
  const file = path.join(temp, 'home', 'vault', 'damaged.json'); fs.writeFileSync(file, '{broken');
  assert.throws(() => unlock('damaged', 'fixture'), /original file is unchanged/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{broken');
});

test('password, key and key passphrase can coexist, are encrypted, and can be cleared separately', async () => {
  unlock('both', 'master-fixture');
  await saveHost('both', { ...target, keyMode: 'path', keyPath: key, password: 'ssh-fixture-password', passphrase: keyPassphrase, authMode: 'auto' });
  const [host] = await savedHosts('both'); assert.equal(host.hasPassword, true); assert.equal(host.hasPassphrase, true); assert.ok(host.key);
  assert.ok(!JSON.stringify(host).includes('ssh-fixture-password')); assert.ok(!JSON.stringify(host).includes(keyPassphrase));
  const bytes = fs.readFileSync(path.join(temp, 'home', 'vault', 'both.json'), 'utf8');
  assert.ok(!bytes.includes('ssh-fixture-password')); assert.ok(!bytes.includes(keyPassphrase));
  await saveHost('both', { ...target, label: 'Edited label', keyMode: 'keep' }); assert.equal((await savedHosts('both'))[0].hasPassword, true);
  await saveHost('both', { ...target, password: '' });
  assert.equal((await savedHosts('both'))[0].hasPassword, false); assert.equal((await savedHosts('both'))[0].hasPassphrase, true);
});

test('saved alias user and port override the old SSH config when opening a terminal', async () => {
  unlock('alias', 'master-fixture');
  await saveHost('alias', { ...target, name: 'fixture-alias', user: 'old-user', password: 'fixture-password' });
  await saveHost('alias', { ...target, name: 'fixture-alias', user: 'new-user', port: '2200', authMode: 'password' });
  const prep = await prepare('alias', { ...target, name: 'fixture-alias', user: 'old-user' }, 'http://127.0.0.1:12345');
  assert.equal(prep.target.user, 'new-user'); assert.equal(prep.target.port, '2200');
  const args = sshArgs(prep.target, prep.keyFile, { authMode: prep.authMode, hasPassword: prep.hasPassword });
  const emptyConfig = path.join(temp, 'empty-config'); fs.writeFileSync(emptyConfig, '');
  const config = spawnSync('ssh', ['-G', '-F', emptyConfig, ...args], { encoding: 'utf8', windowsHide: true });
  assert.equal(config.status, 0, config.stderr);
  assert.match(config.stdout, /^user new-user$/m); assert.match(config.stdout, /^port 2200$/m); assert.match(config.stdout, /^hostname fixture\.invalid$/m);
  assert.match(config.stdout, /^pubkeyauthentication (?:false|no)$/m);
  assert.ok(sshCommand(prep.target).includes('-l new-user')); assert.ok(sshCommand(prep.target).includes('-p 2200'));
});

test('a username-less known_hosts row picks the unique saved login, never an arbitrary account', () => {
  const row = { name: '', host: 'fixture.invalid', user: '', port: '', sources: ['known_hosts'] };
  const saved = { id: 'root@fixture.invalid:22', host: row.host, user: 'root', port: '' };
  const merged = attachSavedHosts([row], [saved]); assert.equal(merged.length, 1); assert.equal(merged[0].user, 'root'); assert.equal(merged[0].saved.id, saved.id);
  const ambiguous = attachSavedHosts([row], [saved, { ...saved, id: 'other@fixture.invalid:22', user: 'other' }]);
  assert.equal(ambiguous.length, 3); assert.equal(ambiguous.at(-1).saved, null);
});

test('interactive first connection leaves host-key confirmation and secret entry to the terminal', async () => {
  unlock('interactive', 'master-fixture'); await saveHost('interactive', { ...target, password: 'fixture-password', authMode: 'password' });
  const empty = path.join(temp, 'no-known-hosts'); fs.writeFileSync(empty, '');
  const first = await prepare('interactive', target, 'http://127.0.0.1:12345', { interactive: true, knownHostsFile: empty });
  assert.equal(first.needsHostVerification, true); assert.equal(first.env.SSH_ASKPASS_REQUIRE, 'never'); assert.equal(first.env.AO_ASKPASS_URL, undefined);
  const next = await prepare('interactive', target, 'http://127.0.0.1:12345', { interactive: true, knownHostsFile: known });
  assert.equal(next.needsHostVerification, false); assert.equal(next.env.SSH_ASKPASS_REQUIRE, 'force');
  assert.ok(sshArgs(next.target).includes('StrictHostKeyChecking=ask'));
});

test('real OpenSSH consumes the saved encrypted-key passphrase via the helper on this OS', async () => {
  unlock('native-key', 'master-fixture'); await saveHost('native-key', { ...target, keyMode: 'path', keyPath: key, passphrase: keyPassphrase, authMode: 'key' });
  let requests = 0;
  const server = http.createServer((req, res) => { const url = new URL(req.url, 'http://localhost'); requests++; res.end(answerAskpass(url.searchParams.get('token'), url.searchParams.get('prompt'))); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const prep = await prepare('native-key', target, `http://127.0.0.1:${server.address().port}`, { interactive: true, knownHostsFile: known });
    const child = spawn('ssh-keygen', ['-y', '-f', prep.keyFile], { windowsHide: true, env: { ...process.env, ...prep.env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '', error = ''; child.stdout.on('data', (b) => { output += b; }); child.stderr.on('data', (b) => { error += b; });
    const timer = setTimeout(() => child.kill(), 8000); const [code] = await once(child, 'close'); clearTimeout(timer);
    assert.equal(code, 0, error); assert.ok(output.startsWith('ssh-ed25519 ')); assert.equal(requests, 1);
  } finally { await new Promise((resolve) => server.close(resolve)); }
});

test('password-only mode ignores keys and both/key modes generate native OpenSSH-compatible options', async () => {
  unlock('modes', 'master-fixture'); await saveHost('modes', { ...target, keyMode: 'path', keyPath: key, password: 'fixture-password', authMode: 'password' });
  const prep = await prepare('modes', target, 'http://127.0.0.1:12345'); assert.equal(prep.keyFile, '');
  assert.equal(answerAskpass(tokenOf(prep.env), "tester@fixture.invalid's password:"), 'fixture-password');
  for (const mode of ['password', 'key', 'auto']) {
    const emptyConfig = path.join(temp, 'modes-config'); fs.writeFileSync(emptyConfig, '');
    const args = sshArgs(target, key, { authMode: mode, hasPassword: true, interactive: false });
    const result = spawnSync('ssh', ['-G', '-F', emptyConfig, ...args], { encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr); assert.match(result.stdout, /^stricthostkeychecking true$/m);
    if (mode === 'password') assert.match(result.stdout, /^pubkeyauthentication (?:false|no)$/m);
    if (mode === 'key') assert.match(result.stdout, /^passwordauthentication (?:false|no)$/m);
    if (mode === 'auto') assert.match(result.stdout, /^preferredauthentications publickey,password,keyboard-interactive$/m);
  }
});

test('multi-host task credentials match the correct user/host and do not guess OTP or unknown targets', async () => {
  unlock('multi', 'master-fixture');
  await saveHost('multi', { ...target, user: 'alice', password: 'alice-fixture', keyMode: 'path', keyPath: key, passphrase: keyPassphrase });
  await saveHost('multi', { ...target, user: 'bob', password: 'bob-fixture' });
  const prep = await prepareHosts('multi', [{ ...target, user: 'alice' }, { ...target, user: 'bob' }], 'http://127.0.0.1:12345'); const token = tokenOf(prep.env);
  assert.equal(answerAskpass(token, "alice@fixture.invalid's password:"), 'alice-fixture');
  assert.equal(answerAskpass(token, "bob@fixture.invalid's password:"), 'bob-fixture');
  assert.equal(answerAskpass(token, "alice@fixture.invalid.evil's password:"), '');
  assert.equal(answerAskpass(token, 'Password:'), ''); assert.equal(answerAskpass(token, 'Verification code:'), '');
  assert.equal(answerAskpass(token, 'Are you sure you want to continue connecting (yes/no/[fingerprint])?'), '');
  assert.equal(answerAskpass(token, `Enter passphrase for key '${key.replace(/\\/g, '/')}':`), keyPassphrase);
  const config = fs.readFileSync(prep.configFile, 'utf8'); assert.ok(config.includes('StrictHostKeyChecking yes')); assert.ok(config.includes('BatchMode no')); assert.ok(!config.includes('alice-fixture'));
  const effective = spawnSync('ssh', ['-G', '-F', prep.configFile, prep.hosts[0].alias], { encoding: 'utf8', windowsHide: true });
  assert.equal(effective.status, 0, effective.stderr); assert.match(effective.stdout, /^user alice$/m); assert.match(effective.stdout, /^port 2222$/m);
  const identity = effective.stdout.split(/\r?\n/).find((line) => line.startsWith('identityfile ')).slice('identityfile '.length);
  assert.equal(identity.replace(/\\/g, '/'), key.replace(/\\/g, '/'));
});

test('connection diagnostics distinguish host-key, authentication and network failures without raw credentials', async () => {
  assert.equal(connectionResult({ code: 255, stderr: 'Host key verification failed.' }).status, 'host-key-unknown');
  assert.equal(connectionResult({ code: 255, stderr: 'WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!' }).status, 'host-key-changed');
  assert.equal(connectionResult({ code: 255, stderr: 'Permission denied (publickey,password).' }).status, 'authentication-failed');
  assert.equal(connectionResult({ code: 255, stderr: 'Connection refused' }).status, 'network-failed');
  assert.equal(connectionResult({ code: -1, timeout: true }).status, 'timeout');
  const result = await testSshConnection('modes', target, 'http://127.0.0.1:12345', { run: async (args, env) => {
    assert.equal(args.at(-1), 'exit 0'); assert.ok(args.includes('StrictHostKeyChecking=yes')); assert.ok(!args.includes('fixture-password'));
    assert.equal(answerAskpass(tokenOf(env), "tester@fixture.invalid's password:"), 'fixture-password'); return { code: 0 };
  } }); assert.equal(result.ok, true);
});

test('HTTP saves SSH password settings and reports a local refused connection inline', async () => {
  const cwd = path.join(temp, 'project'); fs.mkdirSync(cwd);
  const server = startServer({ cwd, port: 0, version: 'test', open: false, autoSession: false }); await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api/`;
  const api = async (route, body) => { const r = await fetch(base + route, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}); assert.equal(r.status, 200, await r.clone().text()); return r.json(); };
  try {
    assert.equal((await api('vault/unlock', { password: 'master-fixture', create: true })).exists, true);
    const socket = net.createServer(); socket.listen(0, '127.0.0.1'); await once(socket, 'listening'); const port = String(socket.address().port); await new Promise((r) => socket.close(r));
    const host = { host: '127.0.0.1', user: 'fixture', port, password: 'not-real-password', authMode: 'password', keyMode: 'none' };
    await api('ssh/save', host); const state = await api('ssh'); const saved = state.hosts.find((x) => x.host === host.host && x.port === host.port && x.saved);
    assert.ok(saved); assert.equal(saved.saved.authMode, 'password'); assert.equal(saved.saved.hasPassword, true); assert.ok(!JSON.stringify(state).includes(host.password));
    const checked = await api('ssh/test', { host: host.host, user: host.user, port }); assert.equal(checked.ok, false); assert.equal(checked.status, 'network-failed');
  } finally { await new Promise((r) => server.close(r)); }
});

test('a credential store login is reused by several hosts, keeps secrets encrypted and detaches on delete', async () => {
  const { saveCredential, savedCredentials, deleteCredential } = await import('../src/vault.js');
  unlock('store', 'master-fixture');
  await assert.rejects(saveCredential('store', { user: 'bad user', password: 'x' }), /valid SSH user/);
  await assert.rejects(saveCredential('store', { user: 'deploy' }), /password or choose a key/);
  const cred = await saveCredential('store', { label: 'Deploy', user: 'deploy', authMode: 'password', password: 'store-fixture-password' });
  assert.equal(cred.hasPassword, true); assert.ok(!JSON.stringify(cred).includes('store-fixture-password'));
  await assert.rejects(saveCredential('store', { id: cred.id, user: 'other' }), /cannot change/);
  const a = { host: 'a.invalid', port: '22' }, b = { host: 'b.invalid', port: '2200' };
  assert.equal((await saveHost('store', { ...a, user: 'ignored', credentialId: cred.id })).user, 'deploy');
  await saveHost('store', { ...b, credentialId: cred.id });
  const hosts = await savedHosts('store');
  assert.deepEqual(hosts.map((h) => [h.user, h.credential?.label, h.hasPassword, h.authMode]), [['deploy', 'Deploy', true, 'password'], ['deploy', 'Deploy', true, 'password']]);
  assert.equal((await savedCredentials('store'))[0].hosts, 2);
  const prep = await prepare('store', { ...b, user: 'deploy' }, 'http://127.0.0.1:12345');
  assert.equal(prep.target.user, 'deploy'); assert.equal(prep.authMode, 'password');
  assert.equal(answerAskpass(tokenOf(prep.env), "deploy@b.invalid's password:"), 'store-fixture-password');
  // Rotating the stored password updates every host that uses it.
  await saveCredential('store', { id: cred.id, password: 'rotated-fixture-password' });
  const rotated = await prepare('store', { ...a, user: 'deploy' }, 'http://127.0.0.1:12345');
  assert.equal(answerAskpass(tokenOf(rotated.env), "deploy@a.invalid's password:"), 'rotated-fixture-password');
  const bytes = fs.readFileSync(path.join(temp, 'home', 'vault', 'store.json'), 'utf8');
  assert.ok(!bytes.includes('rotated-fixture-password')); assert.ok(!bytes.includes('deploy'));
  assert.equal(await deleteCredential('store', cred.id), 2);
  assert.deepEqual((await savedHosts('store')).map((h) => [h.credential, h.hasPassword]), [[null, false], [null, false]]);
});

test('changing the user or port of a saved host moves its secrets instead of orphaning them', async () => {
  unlock('move', 'master-fixture');
  await saveHost('move', { ...target, password: 'move-fixture-password', authMode: 'password', keyMode: 'none' });
  await saveHost('move', { ...target, user: 'renamed', port: '2223', keyMode: 'keep' }, { previousId: 'tester@fixture.invalid:2222' });
  const hosts = await savedHosts('move');
  assert.deepEqual(hosts.map((h) => [h.id, h.hasPassword, h.authMode]), [['renamed@fixture.invalid:2223', true, 'password']]);
  await saveHost('move', { ...target, password: 'other', keyMode: 'none' });
  await assert.rejects(saveHost('move', { ...target, keyMode: 'keep' }, { previousId: 'renamed@fixture.invalid:2223' }), /already exist/);
});

test('HTTP saves a host with a saved login and the inventory takes the login user', async () => {
  const cwd = path.join(temp, 'project-store'); fs.mkdirSync(cwd);
  const server = startServer({ cwd, port: 0, version: 'test', open: false, autoSession: false, sshDiscovery: () => ({ hosts: [], hashed: 0, localUser: 'x', configPath: '' }) }); await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api/`;
  const api = async (route, body, method = body ? 'POST' : 'GET') => { const r = await fetch(base + route, { method, ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) }); assert.equal(r.status, 200, await r.clone().text()); return r.json(); };
  try {
    await api('vault/unlock', { password: 'master-fixture', create: true });
    const { credential } = await api('ssh/credentials', { label: 'Ops', user: 'ops', authMode: 'password', password: 'http-store-password' });
    await api('ssh/save', { host: 'c.invalid', port: '22', user: '', label: 'C', credentialId: credential.id });
    let state = await api('ssh');
    const row = state.hosts.find((h) => h.host === 'c.invalid');
    assert.equal(row.user, 'ops'); assert.equal(row.saved.credential.label, 'Ops');
    assert.equal(state.credentials[0].hosts, 1); assert.ok(!JSON.stringify(state).includes('http-store-password'));
    // Switching the same inventory row to its own login moves the vault entry with it.
    await api('ssh/save', { id: row.id, host: 'c.invalid', port: '22', user: 'admin', label: 'C', authMode: 'password', keyMode: 'none', password: 'own-password' });
    state = await api('ssh');
    const moved = state.hosts.filter((h) => h.host === 'c.invalid');
    assert.equal(moved.length, 1); assert.equal(moved[0].user, 'admin'); assert.equal(moved[0].saved.credential, null); assert.equal(moved[0].saved.hasPassword, true);
    assert.equal(state.credentials[0].hosts, 0);
    assert.equal((await api('ssh/credentials/' + credential.id, null, 'DELETE')).detached, 0);
  } finally { await new Promise((r) => server.close(r)); }
});
