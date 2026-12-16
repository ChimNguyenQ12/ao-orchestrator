import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { test, after } from 'node:test';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-artifacts-'));
process.env.AO_HOME = path.join(temp, 'home'); process.env.AO_DEPTH = '0'; process.env.AO_SESSIONS_DIR = '';
const { setConfig } = await import('../src/config.js');
const { saveAgent } = await import('../src/agents.js');
const { startServer } = await import('../src/server.js');
const { createArtifacts, artifactKind } = await import('../src/artifacts.js');
setConfig({ session: { auto: false, inject: false } });
const cwd = path.join(temp, 'project'); fs.mkdirSync(cwd);
// Fake agent: finds the artifacts folder in its handoff and writes a report there (no real account).
const cli = path.join(temp, 'fixture.cjs');
fs.writeFileSync(cli, `const fs=require('fs'),path=require('path');let p='';process.stdin.on('data',b=>p+=b);process.stdin.on('end',()=>{
  const m=/## Files you produce for the user[\\s\\S]*?\`([^\`]+)\`/.exec(p);
  if(m&&p.includes('MAKE-FILE')){fs.mkdirSync(m[1],{recursive:true});fs.writeFileSync(path.join(m[1],'ports.csv'),'host,port,open\\nans,22,no\\n');}
  fs.writeFileSync(process.argv[2],m?'saved in '+m[1]:'no artifacts folder');console.log('done');});`);
saveAgent({ id: 'fixture', name: 'Fixture', cmd: { read: `node "${cli}" {outfile}`, write: `node "${cli}" {outfile}`, full: `node "${cli}" {outfile}` } });
const server = startServer({ cwd, port: 0, version: 'test', open: false, autoSession: false, sshDiscovery: () => ({ hosts: [] }) });
await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}/api/`;
const call = async (route, body) => {
  const res = await fetch(base + route, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, headers: res.headers, bytes: Buffer.from(await res.arrayBuffer()) };
};
const api = async (route, body) => { const r = await call(route, body); assert.equal(r.status, 200, r.bytes.toString()); return JSON.parse(r.bytes.toString()); };
async function until(route, check) {
  for (const end = Date.now() + 20_000; Date.now() < end;) { const d = await api(route); if (check(d)) return d; await new Promise((r) => setTimeout(r, 40)); }
  throw new Error('Timed out: ' + route);
}
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  assert.equal(path.dirname(path.resolve(temp)), path.resolve(os.tmpdir())); assert.ok(path.basename(temp).startsWith('ao-artifacts-'));
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('file kinds drive the preview: spreadsheets, documents, media, text and other files', () => {
  assert.deepEqual(['a.xlsx', 'b.CSV', 'c.docx', 'd.pdf', 'e.png', 'f.mp4', 'g.mp3', 'h.md', 'i.zip', 'j.bin'].map(artifactKind),
    ['sheet', 'sheet', 'doc', 'pdf', 'image', 'video', 'audio', 'text', 'archive', 'other']);
  // Markdown, YAML, configs and well-known extensionless files (README, Dockerfile, hosts) preview as text.
  assert.deepEqual(['README', 'notes.markdown', 'app.yaml', 'nginx.conf', 'app.properties', 'Dockerfile', 'hosts', 'x.service', 'main.tf'].map(artifactKind), Array(9).fill('text'));
});

test('a task saves its deliverables in artifacts/<task>; the tab lists them with the task title', async () => {
  const { id } = await api('runs', { agent: 'fixture', goal: 'MAKE-FILE check ports of 15 VMs', access: 'write' });
  const run = await until('runs/' + id, (r) => r.meta.status === 'done');
  assert.equal(run.meta.artifacts, 'artifacts/' + id);
  assert.match(run.handoff, /## Files you produce for the user/);
  assert.equal(fs.readFileSync(path.join(cwd, 'artifacts', '.gitignore'), 'utf8'), '*\n', 'generated files stay out of git like .ao');
  const list = await api('artifacts');
  const folder = list.folders.find((f) => f.key === id);
  assert.equal(folder.title, 'MAKE-FILE check ports of 15 VMs'); assert.equal(folder.task, id);
  assert.deepEqual(folder.files.map((f) => [f.path, f.kind]), [[`${id}/ports.csv`, 'sheet']]);
  assert.ok(!list.folders.some((f) => f.files.some((x) => x.name === '.gitignore')), 'hidden files are not listed');
  // A follow-up in the same conversation writes to the same folder.
  const next = (await api(`runs/${id}/reply`, { goal: 'Anything else?' })).id;
  assert.equal((await until('runs/' + next, (r) => r.meta.status === 'done')).meta.artifacts, 'artifacts/' + id);
});

test('a task that produced nothing leaves no empty folder', async () => {
  const { id } = await api('runs', { agent: 'fixture', goal: 'Just answer a question', access: 'read' });
  await until('runs/' + id, (r) => r.meta.status === 'done');
  assert.equal(fs.existsSync(path.join(cwd, 'artifacts', id)), false);
});

test('preview, download, zip, delete; pages never run in the app and paths stay inside artifacts', async () => {
  const dir = path.join(cwd, 'artifacts', 'manual'); fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'page.html'), '<script>fetch("/api/state")</script>');
  fs.writeFileSync(path.join(dir, 'sub', 'clip.mp4'), Buffer.alloc(1000, 7));
  const page = await call('artifacts/file?path=manual/page.html');
  assert.equal(page.status, 200); assert.match(page.headers.get('content-type'), /^text\/plain/);
  assert.match(page.headers.get('content-security-policy'), /sandbox/); assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
  const dl = await call('artifacts/file?path=manual/page.html&download=1');
  assert.match(dl.headers.get('content-disposition'), /^attachment; filename="page\.html"/);
  const res = await fetch(base + 'artifacts/file?path=manual/sub/clip.mp4', { headers: { range: 'bytes=10-19' } });
  assert.equal(res.status, 206); assert.equal(res.headers.get('content-range'), 'bytes 10-19/1000'); assert.equal((await res.arrayBuffer()).byteLength, 10);
  assert.equal((await fetch(base + 'artifacts/file?path=manual/page.html', { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
  const zip = await call('artifacts/folder?path=manual');
  assert.equal(zip.status, 200); assert.ok(zip.bytes.length > 20);
  if (process.platform !== 'linux') assert.equal(zip.bytes.subarray(0, 2).toString(), 'PK');
  for (const bad of ['../package.json', '..%2F..%2Fsecret', '/etc/passwd', 'C:/Windows/win.ini', 'manual/../../x']) assert.equal((await call('artifacts/file?path=' + bad)).status, 400, bad);
  assert.equal((await call('artifacts/delete', { path: '../project' })).status, 400);
  assert.equal((await call('artifacts/delete', { path: '' })).status, 400, 'the artifacts root itself cannot be deleted');
  assert.deepEqual((await api('artifacts/delete', { paths: ['manual/page.html'] })).deleted, ['manual/page.html']);
  assert.equal(fs.existsSync(path.join(dir, 'page.html')), false);
  await api('artifacts/delete', { path: 'manual' });
  assert.equal(fs.existsSync(dir), false);
});

test('listing groups files by their top-level folder; files at the root form their own group', () => {
  const root = path.join(temp, 'list-only'); fs.mkdirSync(path.join(root, 'artifacts', 'a', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(root, 'artifacts', 'a', 'deep', 'x.png'), 'x'); fs.writeFileSync(path.join(root, 'artifacts', 'loose.txt'), 'y');
  const data = createArtifacts(root).list();
  assert.deepEqual(data.folders.map((f) => [f.key, f.files.map((x) => [x.path, x.dir])]).sort(),
    [['', [['loose.txt', '']]], ['a', [['a/deep/x.png', 'deep']]]]);
  assert.throws(() => createArtifacts(root).file('a/../../outside'), /Invalid path/);
});

test('a task whose message carries attached files is titled with the typed words only', async () => {
  const { withoutAttachments } = await import('../src/attached.js');
  const goal = 'Why does this page fail?\n\nAttached files — saved in the project; open them from disk (images included):\n- `.ao/attachments/2026-12-01/a.png` (3 KB)';
  assert.equal(withoutAttachments(goal), 'Why does this page fail?');
  assert.equal(withoutAttachments('No files here'), 'No files here');
  const { id } = await api('runs', { agent: 'fixture', goal, access: 'read' });
  const run = await until('runs/' + id, (r) => r.meta.status === 'done');
  assert.equal(run.meta.conversationTitle, 'Why does this page fail?');
  assert.match(run.meta.goal, /a\.png/, 'the agent still gets the file list');
});
