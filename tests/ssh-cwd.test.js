import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { createCwdSetup, cwdHookCommand } from '../src/ssh-cwd.js';
import { spawnTerminal } from '../src/ssh-terminal.js';
import { workerEnvironment } from '../src/runtime.js';

function setup(options = {}) {
  const sent = [], emitted = [];
  const hook = createCwdSetup({ writeInput: (data) => sent.push(data), emitOutput: (data) => emitted.push(data), ...options });
  hook.start(); const marker = /ao-cwd-([a-f0-9]{24})/.exec(sent[0])[1];
  return { hook, sent, emitted, end: `\x1b]777;ao-cwd-${marker}\x07` };
}

test('wrapped bootstrap echo never reaches the terminal, while OSC 7 and the final prompt survive', async () => {
  const { hook, sent, end } = setup();
  const echo = sent[0].replace(/(.{45})/g, '$1\r\n');
  const cwd = '\x1b]7;file://fixture/home/jdoe\x1b\\';
  let rendered = '';
  for (const char of echo + '\r\n' + cwd + end + '\r\n[ops@fixture ~] # ') rendered += hook.filter(char);
  assert.doesNotMatch(rendered, /__ao_cwd|PROMPT_COMMAND|history -d|ao-cwd-/);
  assert.ok(rendered.includes(cwd)); assert.match(rendered, /\[ops@fixture ~\] # $/);
  assert.doesNotMatch(rendered, /\x1b\[\d+A/, 'no guessed cursor movement for wrapped rows');
  assert.equal(hook.filter('ordinary command output'), 'ordinary command output');
  assert.equal(hook.start(), false, 'reconnects never install a second hook'); hook.cancel();
});

test('typing during setup is sent only after completion, and disconnect drops queued input', async () => {
  const { hook, sent, end } = setup();
  assert.equal(hook.queueInput('pwd\r'), true); assert.equal(sent.length, 1);
  hook.filter(end); assert.equal(sent.length, 1);
  await Promise.resolve(); assert.deepEqual(sent.slice(1), ['pwd\r']);
  const cancelled = setup(); cancelled.hook.queueInput('do-not-send-to-local-shell\r');
  cancelled.hook.filter(cancelled.end); cancelled.hook.cancel(); await Promise.resolve();
  assert.equal(cancelled.sent.length, 1);
});

test('failed setup is bounded, explains the failure and releases input without exposing the command', async () => {
  const { hook, sent, emitted } = setup({ timeoutMs: 5 });
  hook.queueInput('echo next\r'); hook.filter(sent[0]);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(emitted.join(''), /tracking could not be enabled/); assert.doesNotMatch(emitted.join(''), /__ao_cwd/);
  assert.equal(sent[1], 'echo next\r'); assert.equal(hook.filter('normal output'), 'normal output'); hook.cancel();
});

test('a server that reads the setup after the timeout still never shows its echo, and input is not held', async () => {
  const { hook, sent, end } = setup({ timeoutMs: 5 });
  hook.queueInput('ls\r');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(sent[1], 'ls\r', 'typing is released at the timeout');
  let rendered = '';
  for (const char of 'Last login: today\r\n[ops@slow ~] # ') rendered += hook.filter(char);
  assert.equal(rendered, 'Last login: today\r\n[ops@slow ~] # ', 'ordinary output is not delayed');
  const echo = sent[0].replace(/(.{45})/g, '$1\r\n');
  for (const char of echo + '\r\n\x1b]7;file://slow/root\x1b\\' + end + '\r\n[ops@slow ~] # ') rendered += hook.filter(char);
  assert.doesNotMatch(rendered, /__ao_cwd|PROMPT_COMMAND|ao-cwd-/);
  assert.ok(rendered.includes('\x1b]7;file://slow/root')); assert.match(rendered, /# $/);
  assert.equal(hook.filter('after'), 'after'); hook.cancel();
});

test('output that only looks like the start of a late echo is shown shortly, not held', async () => {
  const { hook, sent, emitted } = setup({ timeoutMs: 5 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(hook.filter('my_var_'), 'my_var', 'a possible echo start is held for a moment');
  await new Promise((resolve) => setTimeout(resolve, 260));
  assert.equal(emitted.at(-1), '_', 'and released when nothing follows'); assert.equal(sent.length, 1);
  assert.equal(hook.filter('next'), 'next'); hook.cancel();
});

const bash = process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash';
const probe = spawnSync(bash, ['-c', 'exit 0'], { windowsHide: true, timeout: 3000 });
test('the real bash hook reports cwd and preserves both scalar and array prompt commands', { skip: probe.status !== 0 && 'bash is unavailable' }, () => {
  const marker = 'a'.repeat(24), command = cwdHookCommand(marker).replace(/\r$/, '');
  for (const before of ["PROMPT_COMMAND='printf old-hook'", "PROMPT_COMMAND=('printf first-hook' 'printf second-hook')"]) {
    const result = spawnSync(bash, ['--noprofile', '--norc', '-c', before + '; ' + command + '; declare -p PROMPT_COMMAND'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes('\x1b]7;file://')); assert.ok(result.stdout.includes(`\x1b]777;ao-cwd-${marker}\x07`));
    assert.match(result.stdout, /__ao_cwd/);
    if (before.includes('first-hook')) { assert.match(result.stdout, /declare -a PROMPT_COMMAND/); assert.match(result.stdout, /first-hook/); assert.match(result.stdout, /second-hook/); }
    else assert.match(result.stdout, /old-hook/);
  }
});

test('a narrow native PTY hides the real interactive shell setup echo', { skip: probe.status !== 0 && 'bash is unavailable', timeout: 30_000 }, async (t) => {
  let proc, hook, abort, rendered = '', started = false;
  const done = new Promise((resolve, reject) => {
    abort = () => reject(t.signal.reason || new Error('PTY fixture aborted'));
    t.signal.addEventListener('abort', abort, { once: true });
    hook = createCwdSetup({ writeInput: (data) => proc.send({ type: 'input', data }), emitOutput: (data) => { rendered += data; } });
    proc = spawnTerminal({ file: bash, args: ['--noprofile', '--norc', '-i'], cwd: process.cwd(),
      env: workerEnvironment({ TERM: 'xterm-256color', PS1: '[cwd-fixture] # ' }), cols: 38, rows: 24 }, (message) => {
      if (message.type === 'error') return reject(new Error(message.message));
      if (message.type !== 'data') return;
      rendered += hook.filter(message.data);
      if (!started && rendered.includes('[cwd-fixture] # ')) { started = true; hook.start(); hook.queueInput("printf 'CWD_DONE_OK\\n'\r"); }
      else if (rendered.includes('CWD_DONE_OK')) resolve();
    }, () => { if (!rendered.includes('CWD_DONE_OK')) reject(new Error('Fixture shell exited before setup completed')); });
  });
  try {
    await done; await new Promise((resolve) => setTimeout(resolve, 30));
    assert.doesNotMatch(rendered, /__ao_cwd|PROMPT_COMMAND|history -d|ao-cwd-/);
    assert.ok(rendered.includes('\x1b]7;file://')); assert.ok(rendered.includes('CWD_DONE_OK'));
  } finally { t.signal.removeEventListener('abort', abort); hook.cancel(); proc?.close(); }
});
