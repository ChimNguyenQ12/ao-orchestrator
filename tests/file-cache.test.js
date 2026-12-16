import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, after } from 'node:test';
import { readTextCached } from '../src/file-cache.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-file-cache-'));
after(() => fs.rmSync(temp, { recursive: true, force: true }));

test('a polled file is read again only when it changed; a same-size replacement is still seen', () => {
  const file = path.join(temp, 'meta.json');
  fs.writeFileSync(file, '{"status":"running"}');
  assert.equal(readTextCached(file), '{"status":"running"}');
  // Writers replace meta/team files by rename: same length, new content.
  const tmp = file + '.tmp'; fs.writeFileSync(tmp, '{"status":"done!!!"}'); fs.renameSync(tmp, file);
  assert.equal(readTextCached(file), '{"status":"done!!!"}');
  // An in-place rewrite with a new modification time is seen too.
  fs.writeFileSync(file, '{"status":"failed"}'); fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
  assert.equal(readTextCached(file), '{"status":"failed"}');
  fs.rmSync(file);
  assert.throws(() => readTextCached(file), /ENOENT/, 'a deleted file is not served from memory');
});
