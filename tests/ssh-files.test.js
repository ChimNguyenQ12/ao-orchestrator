import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once, EventEmitter } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { Readable, PassThrough } from 'node:stream';
import { test, after } from 'node:test';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-files-'));
process.env.AO_HOME = path.join(temp, 'home'); process.env.AO_SESSIONS_DIR = ''; process.env.AO_DEPTH = '0';
const { createSessionFiles, parseListing, checkRemotePath, checkName, cleanHeaders } = await import('../src/ssh-files.js');
const { startServer } = await import('../src/server.js');
const { setConfig } = await import('../src/config.js');
setConfig({ session: { auto: false, inject: false } });

// A local POSIX shell plays the remote server: the panel only relies on cd, ls, cat, tar and wc.
const bash = spawnSync('bash', ['-c', 'command -v tar && command -v ls'], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
const skip = bash.status !== 0 && 'bash with tar is not available';
const sh = (command, env = {}) => spawn('bash', ['-c', command], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
const run = (command) => spawnSync('bash', ['-c', command], { encoding: 'utf8', windowsHide: true, timeout: 10000 }).stdout?.trim() || '';
const fixture = skip ? '' : run(`d=$(mktemp -d); mkdir "$d/sub dir"; printf 'hello' > "$d/a b.txt"; printf 'x' > "$d/it's.log"; ln -s "a b.txt" "$d/link" 2>/dev/null; echo "$d"`);
after(() => {
  if (fixture) run(`rm -rf '${fixture}'`);
  fs.rmSync(temp, { recursive: true, force: true });
});
const read = (stream) => new Promise((resolve) => { const chunks = []; stream.on('data', (c) => chunks.push(c)); stream.on('end', () => resolve(Buffer.concat(chunks))); });

test('listing parses ls -la, including spaces, symlinks and devices', () => {
  const out = parseListing(`/var/log\ntotal 12\ndrwxr-xr-x  2 root root 4096 Nov 16 08:40 .\ndrwxr-xr-x 14 root root 4096 Jan  2  2025 ..\n-rw-r--r--  1 root adm  1234 Nov 16 08:40 my file.log\nlrwxrwxrwx  1 root root    7 Nov 16 08:40 cur -> my file.log\ndrwxr-x---. 2 root root 4096 Nov 16 08:40 nginx\ncrw-rw-rw-  1 root root 1, 3 Nov 16 08:40 null\n`);
  assert.equal(out.path, '/var/log');
  assert.deepEqual(out.entries.map((e) => [e.name, e.type, e.size]), [['nginx', 'dir', 4096], ['cur', 'link', 7], ['my file.log', 'file', 1234], ['null', 'file', 0]]);
  assert.equal(out.entries[1].link, 'my file.log');
});

test('listing uses numeric IDs so domain users are not silently hidden on refresh', async () => {
  const seen = [];
  const files = createSessionFiles({ spawn(command) {
    seen.push(command);
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => {};
    child.stdin.on('finish', () => {
      const group = /\bls -lan\b/.test(command) ? '100123 100513' : 'jdoe domain users';
      child.stdout.end(`/home\ntotal 12\ndrwxr-xr-x 2 1000 1000 4096 Oct 22 12:20 linuxroot\ndrwx------ 2 ${group} 4096 Nov 16 18:00 jdoe\ndrwxr-xr-x 2 1001 1001 4096 Nov 12 14:19 ops-admin\n`);
      child.stderr.end(); child.emit('close', 0);
    });
    return child;
  } });
  for (let refresh = 0; refresh < 3; refresh++) {
    const listed = await files.list('/home');
    assert.equal(listed.path, '/home');
    assert.deepEqual(listed.entries.map((e) => e.name), ['jdoe', 'linuxroot', 'ops-admin']);
  }
  assert.ok(seen.every((command) => command.includes('LC_ALL=C TIME_STYLE=locale QUOTING_STYLE=literal command ls -lan')));
});

test('unsupported listing rows report an error instead of showing a partial folder', () => {
  assert.throws(() => parseListing('/home\ndrwx------ 2 jdoe domain users 4096 Nov 16 18:00 jdoe\n'), /Cannot parse folder listing/);
  assert.throws(() => parseListing('/home\ndrwx------ 2 1000 1000 4096 2026-11-16 18:00 jdoe\n'), /Cannot parse folder listing/);
  assert.deepEqual(parseListing('/home\ntotal 0\n').entries, []);
});

test('paths and names are validated before any command is built', () => {
  for (const p of ['relative', '', 'a\nb', '/x\0']) assert.throws(() => checkRemotePath(p));
  for (const p of ['/', '~', '~/logs', "/var/it's here"]) assert.equal(checkRemotePath(p), p);
  for (const n of ['a/b', '..', '.', '', 'x\ny']) assert.throws(() => checkName(n));
  assert.deepEqual(cleanHeaders('Authorization: Bearer abc\nX-Tag: 1\nContent-Length: 9'), { authorization: 'Bearer abc', 'x-tag': '1' });
  assert.throws(() => cleanHeaders('Bad Header: x'));
});

test('browse, download, upload without clobbering, and folder archives over a shell', { skip }, async () => {
  const files = createSessionFiles({ spawn: sh });
  const listed = await files.list(fixture);
  assert.equal(listed.path, fixture);
  assert.deepEqual(listed.entries.filter((e) => e.name !== 'link').map((e) => e.name), ['sub dir', 'a b.txt', "it's.log"]);
  await assert.rejects(files.list(fixture + '/missing'), /Cannot open folder/);

  const file = await files.download(`${fixture}/a b.txt`);
  assert.equal(file.name, 'a b.txt'); assert.equal((await read(file.child.stdout)).toString(), 'hello');
  const quoted = await files.download(`${fixture}/it's.log`);
  assert.equal((await read(quoted.child.stdout)).toString(), 'x');
  const folder = await files.download(`${fixture}/sub dir`, { folder: true });
  assert.equal(folder.name, 'sub dir.tar.gz'); assert.deepEqual([...(await read(folder.child.stdout)).subarray(0, 2)], [0x1f, 0x8b]);

  await files.upload(fixture, 'new.txt', Readable.from([Buffer.from('uploaded')]));
  assert.equal(run(`cat '${fixture}/new.txt'`), 'uploaded');
  await assert.rejects(files.upload(fixture, 'new.txt', Readable.from([Buffer.from('again')])), (e) => e.exists === true);
  assert.equal(run(`cat '${fixture}/new.txt'`), 'uploaded', 'an existing file is never replaced without overwrite');
  await files.upload(fixture, 'new.txt', Readable.from([Buffer.from('replaced')]), { overwrite: true });
  assert.equal(run(`cat '${fixture}/new.txt'`), 'replaced');
  await assert.rejects(files.upload(fixture, '../escape', Readable.from([])), /Invalid file name/);
});

test('listing ignores inherited date and filename quoting preferences', { skip }, async () => {
  const files = createSessionFiles({ spawn: (command) => sh(command, { TIME_STYLE: 'long-iso', QUOTING_STYLE: 'shell-always' }) });
  const listed = await files.list(fixture);
  assert.ok(listed.entries.some((e) => e.name === 'a b.txt'));
  assert.ok(listed.entries.some((e) => e.name === "it's.log"));
});

test('push streams a remote file to an HTTP endpoint from this computer with its length and headers', { skip }, async () => {
  const received = [];
  const target = http.createServer(async (req, res) => { received.push({ method: req.method, headers: req.headers, body: (await read(req)).toString() }); res.writeHead(201); res.end('stored'); });
  target.listen(0, '127.0.0.1'); await once(target, 'listening');
  try {
    const files = createSessionFiles({ spawn: sh });
    const r = await files.push(`${fixture}/a b.txt`, { url: `http://127.0.0.1:${target.address().port}/bucket/a.txt`, method: 'PUT', headers: { authorization: 'Bearer t' } });
    assert.deepEqual([r.ok, r.status, r.body, r.bytes], [true, 201, 'stored', 5]);
    assert.equal(received[0].method, 'PUT'); assert.equal(received[0].body, 'hello');
    assert.equal(received[0].headers['content-length'], '5'); assert.equal(received[0].headers.authorization, 'Bearer t');
    await assert.rejects(files.push(`${fixture}/a b.txt`, { url: 'file:///etc/passwd' }), /valid http/);
    await assert.rejects(files.push(`${fixture}/a b.txt`, { url: 'http://x', method: 'DELETE' }), /PUT or POST/);
  } finally { target.close(); }
});

test('HTTP files routes are scoped to a live session and report conflicts', { skip }, async () => {
  const cwd = path.join(temp, 'project'); fs.mkdirSync(cwd);
  const terminalSpawn = (config, message, exit) => { queueMicrotask(() => message({ type: 'ready' })); return { send() {}, close() { exit(0); } }; };
  const seen = [];
  const server = startServer({ cwd, port: 0, version: 'test', open: false, autoSession: false, terminalSpawn, sshFiles: (t, command) => { seen.push(t.host); return sh(command); } });
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api/`;
  try {
    const opened = await (await fetch(base + 'ssh/open', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ host: 'files.invalid', user: 'ops' }) })).json();
    const id = opened.session.id;
    assert.notEqual((await fetch(`${base}ssh/sessions/00000000-0000-0000-0000-000000000000/files?path=/`)).status, 200);
    const list = await (await fetch(`${base}ssh/sessions/${id}/files?path=${encodeURIComponent(fixture)}`)).json();
    assert.ok(list.entries.some((e) => e.name === 'a b.txt'));
    const dl = await fetch(`${base}ssh/sessions/${id}/files/download?path=${encodeURIComponent(fixture + '/a b.txt')}`);
    assert.equal(dl.status, 200); assert.match(dl.headers.get('content-disposition'), /attachment; filename="a b\.txt"/); assert.equal(await dl.text(), 'hello');
    const missing = await fetch(`${base}ssh/sessions/${id}/files/download?path=${encodeURIComponent(fixture + '/nope')}`);
    assert.equal(missing.status, 400);
    const up = (overwrite) => fetch(`${base}ssh/sessions/${id}/files/upload?dir=${encodeURIComponent(fixture)}&name=http.txt${overwrite ? '&overwrite=1' : ''}`, { method: 'PUT', body: 'via http' });
    assert.equal((await up()).status, 200);
    assert.equal((await up()).status, 409);
    assert.equal((await up(true)).status, 200);
    assert.equal(run(`cat '${fixture}/http.txt'`), 'via http');
    assert.ok(seen.every((h) => h === 'files.invalid'), 'every command targets the session host');
  } finally { await new Promise((r) => server.close(r)); }
});
