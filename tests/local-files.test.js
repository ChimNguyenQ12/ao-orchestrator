import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, after } from 'node:test';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-local-files-'));
process.env.AO_HOME = path.join(temp, 'home');
const { listDir, saveAttachment, copyAttachment } = await import('../src/local-files.js');
after(() => {
  assert.ok(path.basename(temp).startsWith('ao-local-files-'));
  fs.rmSync(temp, { recursive: true, force: true });
});

test('lists folders first, files only on request', () => {
  const dir = path.join(temp, 'browse');
  fs.mkdirSync(path.join(dir, 'zeta'), { recursive: true }); fs.mkdirSync(path.join(dir, 'Alpha'));
  fs.writeFileSync(path.join(dir, 'b.txt'), 'x');
  const folders = listDir(dir);
  assert.deepEqual(folders.entries.map((e) => e.name), ['Alpha', 'zeta']);
  assert.equal(folders.path, dir);
  assert.equal(folders.parent, temp);
  assert.ok(folders.roots.length >= 1);
  assert.deepEqual(listDir(dir, { files: true }).entries.map((e) => [e.name, e.dir]), [['Alpha', true], ['zeta', true], ['b.txt', false]]);
  assert.throws(() => listDir(path.join(dir, 'b.txt')), /Not a folder/);
  assert.throws(() => listDir(path.join(dir, 'missing')), /not found/);
});

test('pasted images and picked files are copied into the project attachments folder', () => {
  const cwd = path.join(temp, 'proj'); fs.mkdirSync(cwd);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  const a = saveAttachment(cwd, { name: '../../evil/shot.png', data: 'data:image/png;base64,' + png.toString('base64') });
  assert.match(a.path, /^\.ao\/attachments\/\d{4}-\d{2}-\d{2}\/shot\.png$/, 'the name cannot escape the attachments folder');
  assert.deepEqual(fs.readFileSync(path.join(cwd, a.path)), png);
  const b = saveAttachment(cwd, { name: 'shot.png', data: png.toString('base64') });
  assert.match(b.path, /shot-2\.png$/, 'existing files are never overwritten');
  assert.throws(() => saveAttachment(cwd, { name: 'x', data: '' }), /missing/);
  assert.throws(() => saveAttachment(cwd, { name: 'x', data: 'not base64!' }), /invalid/);

  const src = path.join(temp, 'notes.md'); fs.writeFileSync(src, '# hi');
  const c = copyAttachment(cwd, src);
  assert.equal(fs.readFileSync(path.join(cwd, c.path), 'utf8'), '# hi');
  assert.throws(() => copyAttachment(cwd, temp), /Select a file/);
});
