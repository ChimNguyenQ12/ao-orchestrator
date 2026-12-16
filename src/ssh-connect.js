import { spawn, spawnSync } from 'node:child_process';
import { prepare, passwordAskpass } from './vault.js';
import { sshArgs } from './ssh.js';

/**
 * Arguments for one non-interactive command on exactly this host: saved login (askpass) or a password
 * typed for this session, strict host keys, no forwarding. The command is built by the caller.
 */
export async function execArgs(uid, input, command, baseUrl, { password = '' } = {}) {
  if (typeof command !== 'string' || !command.trim() || command.length > 8000 || /[\r\n\0]/.test(command)) throw new Error('Invalid command');
  const prep = await prepare(uid, input, baseUrl);
  const env = password && !prep.env.SSH_ASKPASS ? passwordAskpass(password, baseUrl) : prep.env;
  const args = sshArgs(prep.target, prep.keyFile, { authMode: prep.authMode, hasPassword: prep.hasPassword || !!password, interactive: false });
  if (!env.SSH_ASKPASS) args.unshift('-o', 'BatchMode=yes');
  args.unshift('-o', 'PermitLocalCommand=no', '-o', 'ClearAllForwardings=yes');
  args.push(command);
  return { args, env, prep };
}

// A streaming ssh child (download, upload, push). stdin is a pipe for uploads.
export async function sshProcess(uid, input, command, baseUrl, options = {}) {
  const { args, env } = await execArgs(uid, input, command, baseUrl, options);
  return spawn('ssh', args, { env: { ...process.env, ...env }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
}

function execute(args, env) {
  return new Promise((resolve) => {
    const child = spawn('ssh', args, { env: { ...process.env, ...env }, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '', settled = false;
    const finish = (result) => { if (settled) return; settled = true; clearTimeout(timer); resolve(result); };
    const timer = setTimeout(() => {
      if (child.pid) {
        if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        else { try { process.kill(-child.pid, 'SIGTERM'); } catch {} }
      }
      finish({ code: -1, stderr, timeout: true });
    }, 25_000);
    child.stderr.on('data', (b) => { stderr = (stderr + b).slice(-16_000); });
    child.on('error', (e) => finish({ code: -1, stderr, error: e.code }));
    child.on('close', (code) => finish({ code, stderr }));
  });
}

export function connectionResult({ code, stderr = '', timeout, error }) {
  if (code === 0) return { ok: true, status: 'connected', message: 'SSH authentication succeeded.' };
  if (error === 'ENOENT') return { ok: false, status: 'missing-client', message: 'OpenSSH is not installed or ssh is missing from PATH.' };
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Offending .* key|host key .* has changed/i.test(stderr)) return { ok: false, status: 'host-key-changed', message: 'The host key has changed. Verify it with your server administrator. The application will not remove or accept the new key automatically.' };
  if (/Host key verification failed|No .*host key is known|authenticity of host/i.test(stderr)) return { ok: false, status: 'host-key-unknown', message: 'Host key is not verified. Click Connect, compare the terminal fingerprint with your server and confirm. Enter your password or passphrase in the terminal on the first connection; saved credentials work after verification.' };
  if (/Permission denied|Authentication failed|Too many authentication failures|incorrect passphrase|invalid format|no such identity/i.test(stderr)) return { ok: false, status: 'authentication-failed', message: 'Authentication failed. Check the username, SSH password or key/passphrase. For password-only login, select "SSH password". The server must also allow password authentication.' };
  if (/Could not resolve hostname|Name or service not known|No such host is known/i.test(stderr)) return { ok: false, status: 'dns-failed', message: 'Could not resolve the hostname. Check the host or alias in ~/.ssh/config.' };
  if (timeout || /timed out/i.test(stderr)) return { ok: false, status: 'timeout', message: 'SSH connection timed out. Check the host, port, VPN and firewall.' };
  if (/Connection refused|No route to host|Network is unreachable|Connection reset|Connection closed/i.test(stderr)) return { ok: false, status: 'network-failed', message: 'Could not connect to SSH. Check the server SSH service, host, port and network.' };
  return { ok: false, status: 'failed', message: `SSH login failed (exit ${code ?? 'unknown'}). Click Connect to see the terminal message.` };
}

function capture(args, env, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn('ssh', args, { env: { ...process.env, ...env }, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '', truncated = false, settled = false;
    const add = (b) => { if (output.length < 64_000) output += b; else truncated = true; };
    const finish = (result) => { if (settled) return; settled = true; clearTimeout(timer); resolve({ ...result, output: output.slice(0, 64_000), truncated }); };
    const timer = setTimeout(() => {
      if (child.pid) {
        if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        else { try { process.kill(-child.pid, 'SIGTERM'); } catch {} }
      }
      finish({ code: -1, timeout: true });
    }, timeoutMs);
    child.stdout.on('data', add); child.stderr.on('data', add);
    child.on('error', (e) => finish({ code: -1, error: e.code }));
    child.on('close', (code) => finish({ code }));
  });
}

/**
 * Runs one non-interactive command on exactly this host with its saved login (askpass), never
 * accepting an unknown host key. Used by the per-session assistant.
 */
export async function runSshCommand(uid, input, command, baseUrl, { run = capture, timeoutMs = 25_000, password = '' } = {}) {
  const { args, env, prep } = await execArgs(uid, input, command, baseUrl, { password });
  const result = await run(args, env, timeoutMs);
  // ssh's own failures (255) are explained without exposing prompts; remote exit codes pass through.
  if (result.code === 255 || result.code === -1) {
    const diagnosis = connectionResult({ code: result.code, stderr: result.output || '', timeout: result.timeout, error: result.error });
    const denied = diagnosis.status === 'authentication-failed' || (!prep.saved && /Permission denied/i.test(result.output || ''));
    if (!diagnosis.ok && diagnosis.status !== 'failed') return { ...result, needsPassword: denied, sshError: denied
      ? (password ? 'The password was not accepted.' : 'Could not log in without a prompt. Enter the password in the Files panel for this session, or save a login for this host (Edit → Log in as).')
      : diagnosis.message };
  }
  return result;
}

// Executes only "exit 0" after authentication. Raw server output/password prompts
// never go back to the browser. Host-key verification remains strict.
export async function testSshConnection(uid, input, baseUrl, { run = execute } = {}) {
  const prep = await prepare(uid, input, baseUrl);
  const args = sshArgs(prep.target, prep.keyFile, { authMode: prep.authMode, hasPassword: prep.hasPassword, interactive: false });
  if (!prep.env.SSH_ASKPASS) args.unshift('-o', 'BatchMode=yes');
  args.unshift('-o', 'PermitLocalCommand=no', '-o', 'ClearAllForwardings=yes');
  args.push('exit 0');
  return connectionResult(await run(args, prep.env));
}
