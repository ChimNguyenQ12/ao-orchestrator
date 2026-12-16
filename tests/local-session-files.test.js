import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test, after } from 'node:test';
import { createLocalFiles, checkLocalPath } from '../src/local-session-files.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-local-files-'));
after(() => { assert.ok(path.basename(temp).startsWith('ao-local-files-')); fs.rmSync(temp, { recursive: true, force: true }); });
const read = (child) => new Promise((resolve) => { const parts = []; child.stdout.on('data', (b) => parts.push(b)); child.on('close', (code) => resolve({ code, data: Buffer.concat(parts) })); });

test('local pane files: list, download, upload without clobbering, folder archive', async () => {
  fs.mkdirSync(path.join(temp, 'sub'));
  fs.writeFileSync(path.join(temp, 'a.txt'), 'hello');
  const files = createLocalFiles({ home: temp });
  const listing = await files.list('~');
  assert.equal(listing.path, temp.replace(/\\/g, '/'));
  assert.deepEqual(listing.entries.map((e) => [e.name, e.type]), [['sub', 'dir'], ['a.txt', 'file']]);
  assert.equal(listing.entries[1].size, 5);

  const file = await files.download(`${listing.path}/a.txt`);
  assert.equal(file.name, 'a.txt');
  assert.deepEqual(await read(file.child), { code: 0, data: Buffer.from('hello') });
  await assert.rejects(files.download(`${listing.path}/sub`), /Not a file/);

  await files.upload(listing.path, 'b.txt', Readable.from([Buffer.from('new')]));
  assert.equal(fs.readFileSync(path.join(temp, 'b.txt'), 'utf8'), 'new');
  await assert.rejects(files.upload(listing.path, 'b.txt', Readable.from([Buffer.from('other')])), (e) => e.exists === true);
  assert.equal(fs.readFileSync(path.join(temp, 'b.txt'), 'utf8'), 'new', 'an existing file is never replaced by accident');
  await files.upload(listing.path, 'b.txt', Readable.from([Buffer.from('other')]), { overwrite: true });
  assert.equal(fs.readFileSync(path.join(temp, 'b.txt'), 'utf8'), 'other');
  await assert.rejects(files.upload(listing.path, '../escape.txt', Readable.from([])), /Invalid file name/);

  const folder = await files.download(`${listing.path}/sub`, { folder: true });
  assert.equal(folder.name, 'sub.tar.gz');
  const archive = await read(folder.child);
  assert.equal(archive.code, 0); assert.equal(archive.data[0], 0x1f, 'gzip stream');
});

test('local paths must be absolute; a bare drive letter means the drive root', () => {
  assert.throws(() => checkLocalPath('relative/dir'), /absolute/);
  assert.throws(() => checkLocalPath(''), /folder path/);
  if (process.platform === 'win32') assert.equal(checkLocalPath('C:'), 'C:\\');
});
