import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { POWERSHELL_UTF8 } from './windows-encoding.js';

const encoded = text => Buffer.from(text, 'utf16le').toString('base64');
const payloadExpression = value => `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(JSON.stringify(value)).toString('base64')}')) | ConvertFrom-Json`;

// The privileged program is passed as immutable encoded arguments, not as a
// user-writable .ps1 file that could change between approval and UAC consent.
export function elevationScripts({ command, cwd, stage, powershell, deadline }) {
  // The command child reads the approved script from a pipe. Nesting encoded
  // scripts in command-line arguments would exceed Windows' command-line limit.
  const commandScript = `$ProgressPreference='SilentlyContinue'; ${POWERSHELL_UTF8}\n$ErrorActionPreference='Stop'; $global:LASTEXITCODE=0\n$approvedCommand = [Console]::In.ReadToEnd() | ConvertFrom-Json\ntry {\n& ([ScriptBlock]::Create($approvedCommand.command))\nif (-not $?) { exit 1 }; exit $global:LASTEXITCODE\n} catch { [Console]::Error.WriteLine($_.ToString()); exit 1 }`;
  const job = { cwd, stage, powershell, deadline, command };
  const elevated = `${POWERSHELL_UTF8}
$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'
$job = ${payloadExpression(job)}
$cancel = Join-Path $job.stage 'cancel'
$deadline = [DateTime]::Parse($job.deadline).ToUniversalTime()
try {
  if (Test-Path -LiteralPath $cancel) { exit 125 }
  if ([DateTime]::UtcNow -ge $deadline) { exit 124 }
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = [Security.Principal.WindowsPrincipal]::new($identity)
  if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { exit 740 }
  [IO.File]::WriteAllText((Join-Path $job.stage 'accepted'), 'UAC accepted')
  $start = [Diagnostics.ProcessStartInfo]::new()
  $start.FileName = $job.powershell
  $start.Arguments = '-NoLogo -NoProfile -NonInteractive -OutputFormat Text -EncodedCommand ${encoded(commandScript)}'
  $start.WorkingDirectory = $job.cwd; $start.UseShellExecute = $false; $start.CreateNoWindow = $true
  $start.RedirectStandardInput = $true; $start.RedirectStandardOutput = $true; $start.RedirectStandardError = $true
  $child = [Diagnostics.Process]::new(); $child.StartInfo = $start
  [void]$child.Start()
  $outFile = [IO.File]::Open((Join-Path $job.stage 'stdout'), [IO.FileMode]::Create, [IO.FileAccess]::Write, [IO.FileShare]::Read)
  $errFile = [IO.File]::Open((Join-Path $job.stage 'stderr'), [IO.FileMode]::Create, [IO.FileAccess]::Write, [IO.FileShare]::Read)
  $copyOut = $child.StandardOutput.BaseStream.CopyToAsync($outFile)
  $copyErr = $child.StandardError.BaseStream.CopyToAsync($errFile)
  $commandBytes = [Text.Encoding]::UTF8.GetBytes((@{command=$job.command} | ConvertTo-Json -Compress))
  $child.StandardInput.BaseStream.Write($commandBytes, 0, $commandBytes.Length); $child.StandardInput.Close()
  while (-not $child.WaitForExit(200)) {
    $cancelled = Test-Path -LiteralPath $cancel
    if ($cancelled -or [DateTime]::UtcNow -ge $deadline) {
      & (Join-Path $env:SystemRoot 'System32\\taskkill.exe') /PID $child.Id /T /F | Out-Null
      $child.WaitForExit(); [void]$copyOut.Wait(2000); [void]$copyErr.Wait(2000); $outFile.Dispose(); $errFile.Dispose()
      if ($cancelled) { exit 125 }; exit 124
    }
  }
  $child.WaitForExit(); $copyOut.Wait(); $copyErr.Wait(); $outFile.Dispose(); $errFile.Dispose(); exit $child.ExitCode
} catch {
  [IO.File]::WriteAllText((Join-Path $job.stage 'stderr'), $_.ToString())
  exit 1
}`;
  const launcher = `${POWERSHELL_UTF8}
$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'
$job = [Console]::In.ReadToEnd() | ConvertFrom-Json
try {
  # Only the current user, SYSTEM and Administrators can read the output spool.
  $acl = [Security.AccessControl.DirectorySecurity]::new()
  $owner = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $acl.SetOwner($owner); $acl.SetAccessRuleProtection($true, $false)
  foreach ($sid in @($owner.Value, 'S-1-5-18', 'S-1-5-32-544')) {
    $identity = [Security.Principal.SecurityIdentifier]::new($sid)
    $rule = [Security.AccessControl.FileSystemAccessRule]::new($identity, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
    $acl.AddAccessRule($rule)
  }
  Set-Acl -LiteralPath $job.stage -AclObject $acl
  if (Test-Path -LiteralPath (Join-Path $job.stage 'cancel')) { exit 125 }
  $process = Start-Process -FilePath $job.powershell -Verb RunAs -ArgumentList ('-NoLogo -NoProfile -NonInteractive -OutputFormat Text -EncodedCommand ' + $job.elevated) -WindowStyle Hidden -Wait -PassThru
  exit $process.ExitCode
} catch {
  $errorObject = $_.Exception
  while ($errorObject) {
    if ($errorObject -is [ComponentModel.Win32Exception] -and $errorObject.NativeErrorCode -eq 1223) { exit 1223 }
    $errorObject = $errorObject.InnerException
  }
  [Console]::Error.WriteLine($_.ToString()); exit 1
}`;
  return { launcher, elevated, command: commandScript };
}

function launcherEnvironment() {
  const allowed = /^(PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|TEMP|TMP|USERPROFILE|USERNAME|USERDOMAIN|APPDATA|LOCALAPPDATA|HOMEDRIVE|HOMEPATH|PROGRAMFILES|PROGRAMFILES\(X86\)|PROGRAMW6432|PROGRAMDATA|PUBLIC|ALLUSERSPROFILE|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|OS)$/i;
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.test(key)));
}

export function createWindowsElevation({ platform = process.platform, spawnProcess = spawn, tempRoot = os.tmpdir() } = {}) {
  return function execute({ command, cwd, timeoutMs = 15 * 60_000, signal, onState = () => {} }) {
    if (platform !== 'win32') return Promise.resolve({ exitCode: 1, stdout: '', stderr: 'Administrator execution is only available on Windows.' });
    if (signal?.aborted) return Promise.resolve({ exitCode: 125, cancelled: true, stdout: '', stderr: 'The task was cancelled before Windows UAC opened.' });
    const root = fs.realpathSync(tempRoot);
    const stage = fs.mkdtempSync(path.join(root, 'ao-admin-'));
    const powershell = path.win32.join(process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const deadline = new Date(Date.now() + timeoutMs).toISOString();
    const scripts = elevationScripts({ command, cwd, stage, powershell, deadline });
    const launchData = JSON.stringify({ stage, powershell, elevated: encoded(scripts.elevated) });
    if (encoded(scripts.elevated).length > 30_000) {
      if (path.dirname(path.resolve(stage)) === root && path.basename(stage).startsWith('ao-admin-')) fs.rmSync(stage, { recursive: true, force: true });
      return Promise.resolve({ exitCode: 1, stdout: '', stderr: 'This Administrator script exceeds the Windows command-line limit. Split it into smaller, separately reviewed commands.' });
    }
    return new Promise(resolve => {
      let settled = false, cancelled = false, timedOut = false, accepted = false, errors = '';
      const read = name => {
        let fd;
        try {
          fd = fs.openSync(path.join(stage, name), 'r');
          const size = fs.fstatSync(fd).size, length = Math.min(size, 1_000_000), bytes = Buffer.alloc(length);
          const count = fs.readSync(fd, bytes, 0, length, size - length);
          return bytes.subarray(0, count).toString('utf8').replace(/^\uFEFF/, '');
        } catch { return ''; } finally { if (fd !== undefined) fs.closeSync(fd); }
      };
      const finish = result => { if (settled) return; settled = true; clearTimeout(timer); clearInterval(watcher); signal?.removeEventListener('abort', abort); resolve(result); };
      const cancel = () => { try { fs.writeFileSync(path.join(stage, 'cancel'), 'cancel'); } catch {} };
      const abort = () => { cancelled = true; cancel(); finish({ exitCode: 125, cancelled: true, stdout: read('stdout'), stderr: 'Administrator command cancelled. A late UAC approval will not start it.' }); };
      // Keep the cancel marker until the launcher exits. Deleting it while a UAC
      // prompt is open could let a late consent start an already-cancelled job.
      const cleanup = () => {
        if (path.dirname(path.resolve(stage)) !== root || !path.basename(stage).startsWith('ao-admin-')) return;
        fs.promises.rm(stage, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
      };
      const timer = setTimeout(() => { timedOut = true; cancel(); finish({ exitCode: 124, stdout: read('stdout'), stderr: 'Administrator command or Windows UAC timed out; late approval cannot start the command.' }); }, timeoutMs);
      const watcher = setInterval(() => {
        if (!accepted && fs.existsSync(path.join(stage, 'accepted'))) { accepted = true; onState('running'); }
      }, 150);
      signal?.addEventListener('abort', abort, { once: true });
      onState('awaiting-uac');
      if (signal?.aborted) { abort(); cleanup(); return; }
      let child;
      try {
        child = spawnProcess(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', encoded(scripts.launcher)],
          { cwd, env: launcherEnvironment(), windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
      } catch (error) { finish({ exitCode: 1, stdout: '', stderr: error.message }); cleanup(); return; }
      child.stderr?.on('data', bytes => { errors = (errors + bytes.toString()).slice(-8000); });
      child.once('error', error => { finish({ exitCode: 1, stdout: '', stderr: error.message }); cleanup(); });
      child.once('close', code => {
        const uacDenied = code === 1223 && !fs.existsSync(path.join(stage, 'accepted'));
        finish({ exitCode: code ?? 1, ...(cancelled || uacDenied ? { cancelled: true } : {}), stdout: read('stdout'),
          stderr: timedOut ? 'Administrator command timed out.' : uacDenied ? 'Windows UAC was cancelled or denied. The command was not run.' : [read('stderr'), errors].filter(Boolean).join('\n') });
        cleanup();
      });
      child.stdin.on('error', () => {});
      child.stdin.end(launchData);
      if (signal?.aborted) abort();
    });
  };
}

export const executeAdministrator = createWindowsElevation();
