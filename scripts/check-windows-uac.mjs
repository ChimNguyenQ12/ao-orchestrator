// Manual, read-only smoke check. The native Windows UAC prompt may require
// consent. No installer, configuration change or AI account is used.
import { executeAdministrator } from '../src/windows-elevation.js';

const result = await executeAdministrator({
  command: "$identity=[Security.Principal.WindowsIdentity]::GetCurrent(); $principal=[Security.Principal.WindowsPrincipal]::new($identity); Write-Output ('AO_UAC_PROBE administrator=' + $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)); Write-Output 'UTF8 Tiếng Việt'; [Console]::Error.WriteLine('AO_UAC_PROBE_STDERR'); exit 7",
  cwd: process.cwd(), timeoutMs: 120_000,
  onState(state) { console.log('UAC_PROBE_PHASE=' + state); },
});
console.log(JSON.stringify(result));
if (result.exitCode !== 7 || !result.stdout.includes('administrator=True') || !result.stdout.includes('Tiếng Việt') || result.stderr.trim() !== 'AO_UAC_PROBE_STDERR') process.exitCode = 1;
