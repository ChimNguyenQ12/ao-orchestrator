import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, after } from 'node:test';
import { findMedia } from '../src/local-files.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-media-'));
after(() => {
  assert.ok(path.basename(temp).startsWith('ao-media-'));
  fs.rmSync(temp, { recursive: true, force: true });
});
globalThis.window = globalThis;
await import('../ui/workspace.js');
const { markdown, mediaOf } = globalThis.AOWorkspace;

test('agent output: media links and bare paths become clickable; other text is untouched', () => {
  const html = markdown('Rendered `out/final.mp4` and saved D:\\clips\\scene-01.png and ./thumbs/a.webp.\nSee https://cdn.example.com/v/clip.webm?sig=1 and [docs](https://example.com/page). Notes in notes.md, version 1.2.png? no.');
  assert.match(html, /<code>out\/final\.mp4<\/code>/);
  assert.match(html, /<code>D:\\clips\\scene-01\.png<\/code>/);
  assert.match(html, /<code>\.\/thumbs\/a\.webp<\/code>/);
  assert.match(html, /<a href="https:\/\/cdn\.example\.com\/v\/clip\.webm\?sig=1"/);
  assert.match(html, /<a href="https:\/\/example\.com\/page"[^>]*>docs<\/a>/);
  assert.doesNotMatch(html, /<code>notes\.md<\/code>/);
  assert.deepEqual(mediaOf('out/final.mp4'), { kind: 'video', name: 'final.mp4' });
  assert.deepEqual(mediaOf('https://x.test/a/voice.m4a?x=1'), { kind: 'audio', name: 'voice.m4a' });
  assert.equal(mediaOf('logo.svg'), null, 'SVG is not opened in the viewer');
  assert.equal(mediaOf('src/app.js'), null);
});

test('the server finds media relative to the run folder, then the project; nothing but media', () => {
  const project = path.join(temp, 'proj'), run = path.join(temp, 'run');
  fs.mkdirSync(path.join(project, 'out'), { recursive: true }); fs.mkdirSync(path.join(run, 'out'), { recursive: true });
  fs.writeFileSync(path.join(project, 'out', 'a.mp4'), 'project');
  fs.writeFileSync(path.join(run, 'out', 'a.mp4'), 'run!');
  fs.writeFileSync(path.join(project, 'secret.txt'), 'x');
  assert.equal(findMedia('out/a.mp4', [run, project]).file, path.join(run, 'out', 'a.mp4'));
  assert.equal(findMedia('out/a.mp4', [null, project]).size, 7);
  assert.equal(findMedia(path.join(project, 'out', 'a.mp4'), [run]).type, 'video/mp4');
  assert.equal(findMedia('file:///' + path.join(project, 'out', 'a.mp4').replace(/\\/g, '/'), []).file.toLowerCase(), path.join(project, 'out', 'a.mp4').toLowerCase());
  assert.throws(() => findMedia('secret.txt', [project]), /Only images, videos and audio/);
  assert.throws(() => findMedia('logo.svg', [project]), /Only images/);
  assert.throws(() => findMedia('out/missing.png', [project]), /File not found/);
});
