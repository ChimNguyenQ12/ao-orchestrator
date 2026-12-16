import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { createWindowsElevation, elevationScripts } from '../src/windows-elevation.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-elevation-test-')), calls = [];
  const execute = createWindowsElevation({ platform: 'win32', tempRoot: root, spawnProcess(exe, args, options) {
    const child = new EventEmitter(); child.stderr = new PassThrough();
    const launcher = Buffer.from(args.at(-1), 'base64').toString('utf16le');
    const call = { exe, args, options, launcher, job: null, child, closed: false,
      finish(code, stdout = '', stderr = '', accepted = false) {
        if (this.closed) return; this.closed = true;
        if (accepted) fs.writeFileSync(path.join(this.job.stage, 'accepted'), 'accepted');
        fs.writeFileSync(path.join(this.job.stage, 'stdout'), stdout); fs.writeFileSync(path.join(this.job.stage, 'stderr'), stderr);
        child.emit('close', code);
      } };
    child.stdin = { on() {}, end(data) { call.job = JSON.parse(data); } };
    calls.push(call); return child;
  } });
  t.after(() => {
    for (const call of calls) if (!call.closed) call.finish(125);
    assert.equal(path.dirname(root), os.tmpdir()); assert.ok(path.basename(root).startsWith('ao-elevation-test-'));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { execute, calls, root };
}

test('approved text is transported as data; the UAC launcher cannot be changed by quoting, Unicode or cwd', t => {
  const command = `Write-Output 'Tiếng Việt'; Write-Output "quoted"; $x='literal \\ path'`;
  const scripts = elevationScripts({ command, cwd: "D:/space and 'quote", stage: 'C:/temp/stage', powershell: 'C:/Windows/powershell.exe', deadline: new Date().toISOString() });
  assert.doesNotMatch(scripts.launcher, /Tiếng Việt/); assert.doesNotMatch(scripts.elevated, /Tiếng Việt/);
  const payload = JSON.parse(Buffer.from(scripts.elevated.match(/FromBase64String\('([^']+)'\)/)[1], 'base64').toString('utf8'));
  assert.equal(payload.command, command);
  assert.match(scripts.launcher, /-Verb RunAs/); assert.doesNotMatch(scripts.launcher, /-Verb RunAs[^\n]*-RedirectStandard/);
  assert.match(scripts.elevated, /IsInRole/); assert.match(scripts.elevated, /Test-Path -LiteralPath \$cancel/);
  assert.doesNotMatch(scripts.elevated, /StandardInputEncoding/, 'Windows PowerShell 5.1 uses .NET Framework without this property');
  assert.match(scripts.elevated, /StandardInput.BaseStream.Write/);
  assert.ok(Buffer.from(scripts.elevated, 'utf16le').toString('base64').length < 30_000);
  if (process.platform === 'win32') for (const script of Object.values(scripts)) {
    const parse = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      "$text=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($env:AO_PS_PARSE)); $tokens=$null; $errors=$null; [void][Management.Automation.Language.Parser]::ParseInput($text,[ref]$tokens,[ref]$errors); if($errors.Count){$errors|ForEach-Object{$_.Message};exit 1}"],
    { env: { ...process.env, AO_PS_PARSE: Buffer.from(script, 'utf16le').toString('base64') }, encoding: 'utf8', windowsHide: true, timeout: 10000 });
    assert.equal(parse.status, 0, parse.stdout + parse.stderr);
  }
});

test('elevation returns stdout, stderr and the actual process exit code, with a separate UAC phase', async t => {
  const h = fixture(t), phases = [];
  const result = h.execute({ command: 'Write-Output ready', cwd: h.root, onState: state => phases.push(state) });
  assert.deepEqual(phases, ['awaiting-uac']);
  assert.equal(h.calls[0].options.windowsHide, true);
  assert.ok(!('AO_GATE_URL' in h.calls[0].options.env));
  h.calls[0].finish(7, '\uFEFFTiếng Việt', 'failure details', true);
  assert.deepEqual(await result, { exitCode: 7, stdout: 'Tiếng Việt', stderr: 'failure details' });
});

test('declining UAC returns cancellation and does not claim the command ran', async t => {
  const h = fixture(t), result = h.execute({ command: 'Write-Output ready', cwd: h.root });
  h.calls[0].finish(1223);
  const done = await result;
  assert.equal(done.cancelled, true); assert.equal(done.exitCode, 1223); assert.match(done.stderr, /not run/);
});

test('cancellation while UAC is open leaves a cancel marker until the launcher exits', async t => {
  const h = fixture(t), controller = new AbortController();
  const result = h.execute({ command: 'Write-Output ready', cwd: h.root, signal: controller.signal });
  controller.abort(); const done = await result;
  assert.equal(done.cancelled, true); assert.equal(done.exitCode, 125);
  assert.ok(fs.existsSync(path.join(h.calls[0].job.stage, 'cancel')), 'a late UAC approval must find cancellation');
  h.calls[0].finish(125); await tick();
});

test('a UAC timeout also preserves the cancel marker; a pre-cancelled request never launches', async t => {
  const h = fixture(t);
  const timed = await h.execute({ command: 'Write-Output ready', cwd: h.root, timeoutMs: 20 });
  assert.equal(timed.exitCode, 124); assert.ok(fs.existsSync(path.join(h.calls[0].job.stage, 'cancel')));
  h.calls[0].finish(124);
  const controller = new AbortController(); controller.abort();
  assert.equal((await h.execute({ command: 'Write-Output ready', cwd: h.root, signal: controller.signal })).cancelled, true);
  assert.equal(h.calls.length, 1);
});

test('non-Windows hosts never try to elevate', async () => {
  const execute = createWindowsElevation({ platform: 'linux', spawnProcess() { throw new Error('must not spawn'); } });
  assert.match((await execute({ command: 'anything', cwd: '.' })).stderr, /only available on Windows/);
});

test('oversized commands fail before opening a UAC prompt instead of overflowing a Windows command line', async t => {
  const h = fixture(t);
  const done = await h.execute({ command: 'Write-Output "' + 'x'.repeat(20000) + '"', cwd: h.root });
  assert.equal(h.calls.length, 0); assert.equal(done.exitCode, 1); assert.match(done.stderr, /command-line limit/);
});
