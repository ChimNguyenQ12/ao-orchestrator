import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test, after } from 'node:test';
import { POWERSHELL_UTF8, WINDOWS_ENCODING_HANDOFF } from '../src/windows-encoding.js';
import '../ui/workspace.js';

const { readableOutput } = globalThis.AOWorkspace;
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-encoding-'));
after(() => fs.rmSync(temp, { recursive: true, force: true }));
const wrong = (text) => new TextDecoder('windows-1252').decode(Buffer.from(text, 'utf8'));

test('command output display recovers Vietnamese, Windows punctuation and emoji without changing correct Unicode', () => {
  const correct = 'Tạo ứng dụng ChimDesk — giả định bản đầu dùng máy Windows làm host. Đặng Nguyễn, 你好 😀';
  for (const raw of [wrong(correct), wrong(wrong(correct))]) {
    const shown = readableOutput(raw);
    assert.equal(shown.text, correct); assert.equal(shown.repaired, true);
  }
  assert.equal(readableOutput('Correct tiếng Việt, café, Âu Á, 你好 😀').repaired, false);
  assert.equal(readableOutput('Partial: ' + wrong('kết quả') + ' / đúng tiếng Việt').text, 'Partial: kết quả / đúng tiếng Việt');
  assert.equal(readableOutput('Broken \ufffd or invalid \u00c3x').text, 'Broken \ufffd or invalid \u00c3x');
  assert.equal(readableOutput('literal C:\\Windows\\foo.json {"ok":true}').repaired, false);
  assert.match(WINDOWS_ENCODING_HANDOFF, /Get-Content -Encoding utf8/);
});

test('actual Windows PowerShell reads BOM-less UTF-8 and emits UTF-8 to redirected stdout after bootstrap', { skip: process.platform !== 'win32' }, () => {
  const correct = 'Tạo ứng dụng ChimDesk — Tiếng Việt: Đặng Nguyễn, 你好 😀';
  const file = path.join(temp, 'vietnamese.txt'); fs.writeFileSync(file, correct, 'utf8');
  const run = (script) => spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, AO_UTF8_FIXTURE: file }, encoding: 'utf8', windowsHide: true, timeout: 15_000,
  });
  const result = run(POWERSHELL_UTF8 + ' [Console]::Write((Get-Content -Raw -LiteralPath $env:AO_UTF8_FIXTURE));');
  assert.equal(result.status, 0, result.stderr); assert.equal(result.stdout, correct);
  // Use the explicit executable rather than relying on the user's PATH.
  const throughNode = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', POWERSHELL_UTF8 + ' Get-Content -Raw -LiteralPath $env:AO_UTF8_FIXTURE | & $env:AO_UTF8_NODE -e "process.stdin.pipe(process.stdout)";'], {
    env: { ...process.env, AO_UTF8_FIXTURE: file, AO_UTF8_NODE: process.execPath }, encoding: 'utf8', windowsHide: true, timeout: 15_000,
  });
  assert.equal(throughNode.status, 0, throughNode.stderr); assert.equal(throughNode.stdout.trim(), correct);
});
