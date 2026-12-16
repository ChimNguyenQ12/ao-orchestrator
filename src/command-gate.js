// Approve system-changing commands ("askCmd" rule).
// Agents never hold SSH credentials in this mode: they call a local `ssh`/`scp` shim that asks this
// gate, and the gate runs the command itself with the prepared SSH config once it is read-only or
// the user approved it. Claude's local shell commands are asked through a PreToolUse hook.
// Read-only means: every part of the command is on an allowlist. Anything unknown waits for a human.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { executeAdministrator } from './windows-elevation.js';
import { scrubSecrets } from './runtime.js';

const IS_WIN = process.platform === 'win32';
const CLIENT = fileURLToPath(new URL('./gate-client.js', import.meta.url));

/* ---------------- Shell command classification ---------------- */

// Split a POSIX-ish command line into simple commands (words with quotes removed).
// Anything the lexer cannot reason about (substitution, unsafe redirection, assignments) is unsafe.
// ps: PowerShell rules — a backslash is an ordinary character (Windows paths), never an escape; PowerShell's
// own escape (backtick) is treated as unsafe. Lexing PowerShell with POSIX escapes could hide a second command.
export function lex(input, { ps = false } = {}) {
  const segments = [], raws = []; // raws[i]: the source text of segments[i], for showing a command part by part
  let words = [], word = '', inWord = false, unsafe = '', rawStart = 0;
  const s = String(input);
  const flush = () => { if (inWord) words.push(word); word = ''; inWord = false; };
  const end = (pos = s.length) => { flush(); if (words.length) { segments.push(words); raws.push(s.slice(rawStart, pos).trim()); } words = []; };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\' && !ps) { if (i + 1 < s.length) { word += s[++i]; inWord = true; } continue; }
    if (c === "'") { const j = s.indexOf("'", i + 1); if (j < 0) return { segments, unsafe: 'unterminated quote' }; word += s.slice(i + 1, j); inWord = true; i = j; continue; }
    if (c === '"') {
      let j = i + 1;
      for (; j < s.length && s[j] !== '"'; j++) {
        if (s[j] === '\\' && !ps) { j++; continue; }
        if (s[j] === '`' || (s[j] === '$' && s[j + 1] === '(')) unsafe ||= 'command substitution';
      }
      if (j >= s.length) return { segments, unsafe: 'unterminated quote' };
      word += ps ? s.slice(i + 1, j) : s.slice(i + 1, j).replace(/\\(["\\$`])/g, '$1'); inWord = true; i = j; continue;
    }
    if (c === '`' || (c === '$' && s[i + 1] === '(')) { unsafe ||= 'command substitution'; word += c; inWord = true; continue; }
    if (ps) {
      // PowerShell: (…) groups, @(…) arrays and {…} script blocks hold commands of their own, so they are
      // split into segments and each is judged. A "(" right after a member name is a method call: never read-only.
      if (c === '(' && inWord && word !== '@') { unsafe ||= /\./.test(word) ? 'method call' : 'expression'; continue; }
      if (c === '(' || c === ')' || c === '{' || c === '}') { if (word === '@') { word = ''; inWord = false; } end(i); rawStart = i + 1; continue; }
      // "& x" runs x: the next segment is marked so that "& $variable" (runs anything) is not read-only.
      if (c === '&' && s[i + 1] !== '&') { end(i); rawStart = i + 1; words = ['&']; continue; }
    }
    if ((c === '<' || c === '>') && s[i + 1] === '(') { unsafe ||= 'process substitution'; continue; }
    if (c === '\n' || c === ';') { end(i); rawStart = i + 1; continue; }
    if (c === '|' || c === '&') {
      // 2>&1 / >&2 are part of a redirection, handled below; here & and | separate commands.
      end(i); if (s[i + 1] === c || (c === '|' && s[i + 1] === '&')) i++; rawStart = i + 1; continue;
    }
    if (c === '>' || (c === '<' && s[i + 1] !== '<')) {
      const fd = inWord && /^\d+$/.test(word) ? word : '';
      if (fd) { word = ''; inWord = false; } else flush();
      if (c === '<') { i++; while (s[i] === ' ') i++; let t = ''; while (i < s.length && !/[\s;|&<>]/.test(s[i])) t += s[i++]; i--; continue; }
      let j = i + 1;
      if (s[j] === '>' || s[j] === '|') j++;
      let target = '';
      if (s[j] === '&') { j++; while (/\d|-/.test(s[j] || '')) target += s[j++]; target = '&' + target; }
      else { while (s[j] === ' ') j++; while (j < s.length && !/[\s;|&<>]/.test(s[j])) target += s[j++]; }
      if (!['&1', '&2', '&-', '/dev/null'].includes(target)) unsafe ||= 'writes to a file';
      i = j - 1; continue;
    }
    if (c === '<') { unsafe ||= 'here-document'; i++; continue; }
    if (/\s/.test(c)) { flush(); continue; }
    if ((c === '(' || c === ')' || c === '{' || c === '}') && !inWord) { unsafe ||= 'subshell or group'; continue; }
    word += c; inWord = true;
  }
  end();
  return { segments, raws, unsafe };
}

const PLAIN = new Set(['cat', 'head', 'tail', 'ls', 'll', 'pwd', 'whoami', 'id', 'groups', 'hostname', 'uname', 'uptime', 'date', 'df', 'du', 'free',
  'ps', 'pgrep', 'pidof', 'ss', 'netstat', 'lsblk', 'lscpu', 'lsmem', 'lsof', 'lspci', 'lsusb', 'who', 'w', 'last', 'stat', 'file', 'wc', 'sort',
  'uniq', 'cut', 'tr', 'grep', 'egrep', 'fgrep', 'rg', 'zgrep', 'zcat', 'echo', 'printf', 'diff', 'cmp', 'md5sum', 'sha1sum', 'sha256sum',
  'which', 'whereis', 'basename', 'dirname', 'realpath', 'readlink', 'tree', 'column', 'nl', 'jq', 'getent', 'dig', 'nslookup', 'host',
  'test', '[', 'true', 'false', 'cd', 'sleep', 'vmstat', 'iostat', 'mpstat', 'sar', 'nproc', 'arch', 'tac', 'rev', 'strings', 'od', 'xxd',
  'hexdump', 'base64', 'lsmod', 'blkid', 'findmnt', 'getenforce', 'sestatus', 'curl-config', 'openssl-version', 'java-version', 'locale']);
// PowerShell (Claude's PowerShell tool on Windows): reading cmdlets only.
const PS_READ = /^(get-[a-z]+|select-string|select-object|where-object|foreach-object|sort-object|measure-object|format-(list|table|wide)|out-string|test-path|test-connection|resolve-path|convertto-json|convertfrom-json|write-output|write-host|split-path|join-path|compare-object|group-object|cd|set-location|dir|ls|cat|type|gci|gc|pwd|echo|where|findstr|%|\?|select|sort|measure)$/i;

const sub = (args) => args.find((a) => !a.startsWith('-'));
const PS_VALUE = String.raw`(?:'(?:[^']|'')*'|"[^"$\x60]*"|\$(?:true|false|null)|\$[\w:]+(?:\.[A-Za-z_]\w*)*|-?\d+(?:\.\d+)?)`;
const PS_LITERAL_ASSIGN = new RegExp(String.raw`^\$(?!env:(?:path|pathext|psmodulepath|comspec)\b)[\w:]+\s*[+]?=\s*${PS_VALUE}(?:\s*\+\s*${PS_VALUE})*\s*$`, 'i');
// iptables -S / -L [chain] with display options only; any rule or policy command needs approval.
function iptablesRead(a) {
  let list = false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    if (['-S', '-L', '--list', '--list-rules'].includes(x) || /^-[nvxL]*[SL][nvx]*$/.test(x)) list = true;
    else if (['-n', '-v', '-vv', '-x', '--numeric', '--verbose', '--exact', '--line-numbers', '-w', '--wait'].includes(x) || /^-[nvx]+$/.test(x)) continue;
    else if (x === '-t' || x === '--table') i++;
    else if (x.startsWith('-')) return false;
  }
  return list;
}
// Query modes only: `command <program>` executes that program, unlike -v/-V.
function commandQuery(a) {
  let query = false, i = 0;
  for (; i < a.length && a[i].startsWith('-'); i++) {
    if (a[i] === '--') { i++; break; }
    if (!/^-[pVv]+$/.test(a[i])) return false;
    query ||= /[Vv]/.test(a[i]);
  }
  return query && i < a.length;
}
function firewallRead(a) {
  const queries = ['--state', '--version', '--help', '--get-default-zone', '--get-zones', '--get-active-zones', '--get-services',
    '--list-all', '--list-all-zones', '--list-services', '--list-ports', '--list-protocols', '--list-source-ports', '--list-rich-rules',
    '--list-interfaces', '--list-sources', '--list-forward-ports', '--list-icmp-blocks', '--query-masquerade', '--query-forward', '--query-panic'];
  const selectors = ['--zone', '--policy'];
  const valueQueries = ['--query-service', '--query-port', '--query-protocol', '--query-source-port', '--query-interface', '--query-source', '--query-icmp-block'];
  let query = false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i], option = x.split('=')[0];
    if (queries.includes(x)) query = true;
    else if (['--permanent', '--quiet', '-q'].includes(x)) continue;
    else if (selectors.includes(option) || valueQueries.includes(option)) {
      const value = x.includes('=') ? x.slice(x.indexOf('=') + 1) : a[++i];
      if (!value || value.startsWith('-')) return false;
      if (valueQueries.includes(option)) query = true;
    } else return false;
  }
  return query;
}
function chronycRead(a) {
  let i = 0;
  while (/^-[nN46c]+$/.test(a[i] || '')) i++;
  const [query, ...rest] = a.slice(i);
  if (['sources', 'sourcestats'].includes(query)) return !rest.length || (rest.length === 1 && rest[0] === '-v');
  if (query === 'manual') return rest.length === 1 && rest[0] === 'list';
  return ['tracking', 'activity', 'rtcdata', 'smoothing', 'serverstats'].includes(query) && !rest.length;
}
function ntpqRead(a) {
  let peers = false;
  for (const x of a) {
    if (x === '--peers' || /^-[46npw]*p[46npw]*$/.test(x)) peers = true;
    else if (x === '--numeric' || /^-[46nw]+$/.test(x)) continue;
    else if (x.startsWith('-') || !/^[A-Za-z0-9_.:\[\]-]+$/.test(x)) return false;
  }
  return peers;
}
const SHELLS = new Set(['bash', 'sh', 'dash', 'zsh']);
const flagged = (args, list) => args.some((a) => list.some((f) => a === f || a.startsWith(f + '=')));
const SPECIAL = {
  find: (a) => !flagged(a, ['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls']) || 'find with -exec/-delete',
  sed: (a) => (!a.some((x) => /^-[a-zA-Z]*i/.test(x) || x.startsWith('--in-place')) && !a.some((x) => /(^|[;\s}])[wWe](\s|$)/.test(x))) || 'sed that edits files',
  awk: (a) => !a.some((x) => /system|getline|>|\|/.test(x)) || 'awk that runs commands or writes',
  systemctl: (a) => { const s = sub(a); return !s || ['status', 'show', 'cat', 'list-units', 'list-unit-files', 'list-timers', 'list-sockets', 'is-active', 'is-enabled', 'is-failed', 'list-dependencies', 'is-system-running', 'get-default', 'list-jobs', 'list-paths', 'list-automounts'].includes(s) || `systemctl ${s}`; },
  service: (a) => (a.length === 2 && a[1] === 'status') || a[0] === '--status-all' || 'service control',
  journalctl: (a) => !a.some((x) => /^--(vacuum|rotate|flush|sync|relinquish|setup-keys)/.test(x)) || 'journal maintenance',
  dmesg: (a) => !a.some((x) => /^-[a-zA-Z]*[cCDEn]/.test(x) || /^--(clear|read-clear|console)/.test(x)) || 'dmesg that changes the kernel log',
  top: (a) => a.some((x) => /^-[a-zA-Z]*b/.test(x)) || 'interactive top (use top -b -n 1)',
  ping: (a) => a.some((x) => /^-[a-zA-Z]*c/.test(x)) || 'ping without -c never ends',
  env: (a) => !a.length || 'env running another program',
  printenv: () => true,
  mount: (a) => !a.length || (a.length === 1 && a[0] === '-l') || 'mount',
  crontab: (a) => (a.length === 1 && a[0] === '-l') || a.join(' ') === '-l -u' || (a[0] === '-l' && a[1] === '-u') || (a[0] === '-u' && a[2] === '-l' && a.length === 3) || 'crontab change',
  nginx: (a) => (a.length && a.every((x) => ['-t', '-T', '-v', '-V', '-q'].includes(x))) || 'nginx control',
  ip: (a) => { const w = a.filter((x) => !x.startsWith('-')); return w.length <= 1 || ['show', 'list', 'ls', 'lst', 'get'].includes(w[1]) || `ip ${w.slice(0, 2).join(' ')}`; },
  timedatectl: (a) => { const s = sub(a); return !s || s === 'status' || s === 'show' || s.startsWith('list-') || `timedatectl ${s}`; },
  hostnamectl: (a) => { const s = sub(a); return !s || s === 'status' || `hostnamectl ${s}`; },
  docker: (a) => {
    const w = a.filter((x) => !x.startsWith('-'));
    const top = ['ps', 'images', 'logs', 'inspect', 'stats', 'version', 'info', 'top', 'port', 'diff', 'history'];
    const nested = { compose: ['ps', 'logs', 'config', 'ls', 'images', 'top', 'version'], container: ['ls', 'inspect', 'logs', 'top', 'port', 'diff', 'stats'], image: ['ls', 'inspect', 'history'], network: ['ls', 'inspect'], volume: ['ls', 'inspect'], system: ['df', 'info'], context: ['ls', 'inspect', 'show'] };
    return top.includes(w[0]) || nested[w[0]]?.includes(w[1]) || `docker ${w.slice(0, 2).join(' ')}`;
  },
  'docker-compose': (a) => ['ps', 'logs', 'config', 'images', 'top', 'version'].includes(sub(a)) || 'docker-compose change',
  kubectl: (a) => {
    const w = a.filter((x) => !x.startsWith('-'));
    const top = ['get', 'describe', 'logs', 'top', 'version', 'explain', 'api-resources', 'api-versions', 'cluster-info', 'events', 'diff'];
    const nested = { config: ['view', 'current-context', 'get-contexts', 'get-clusters'], auth: ['can-i', 'whoami'], rollout: ['status', 'history'] };
    return top.includes(w[0]) || nested[w[0]]?.includes(w[1]) || `kubectl ${w.slice(0, 2).join(' ')}`;
  },
  helm: (a) => { const w = a.filter((x) => !x.startsWith('-')); return ['list', 'ls', 'status', 'get', 'history', 'version', 'show', 'search', 'template', 'lint', 'diff', 'env'].includes(w[0]) || (w[0] === 'repo' && w[1] === 'list') || `helm ${w.slice(0, 2).join(' ')}`; },
  // Inspection commands often used before an install (swap, kernel settings, firewall, AppArmor).
  swapon: (a) => (a.length && a.every((x) => ['--show', '-s', '--summary', '--noheadings', '--bytes', '--raw'].includes(x) || x.startsWith('--show='))) || 'swapon change',
  sysctl: (a) => !a.some((x) => /^-[a-zA-Z]*[wpf]/.test(x) || /^--(write|load|system)/.test(x) || x.includes('=')) || 'sysctl change',
  'aa-status': () => true,
  apparmor_status: () => true,
  ufw: (a) => { const w = a.filter((x) => !x.startsWith('-')); return (w[0] === 'status' && w.slice(1).every((x) => ['verbose', 'numbered'].includes(x))) || (w[0] === 'app' && w[1] === 'list') || (w[0] === 'show' && w.length === 2) || `ufw ${w.slice(0, 2).join(' ')}`; },
  nft: (a) => { const w = a.filter((x) => !x.startsWith('-')); return (w[0] === 'list' && !a.some((x) => /^-[a-zA-Z]*f/.test(x) || x === '--file')) || `nft ${w[0] || ''}`.trim(); },
  // ffprobe only reads media; ffmpeg only when it prints information instead of writing a file.
  ffprobe: () => true,
  ffmpeg: (a) => (a.length && a.every((x) => /^-(hide_banner|version|buildconf|formats|demuxers|muxers|devices|codecs|decoders|encoders|bsfs|protocols|filters|pix_fmts|layouts|sample_fmts|colors|hwaccels|h|help|loglevel|v)$/.test(x) || /^(quiet|panic|fatal|error|warning|info|verbose|debug)$/.test(x))) || 'ffmpeg that writes output',
  iptables: (a) => iptablesRead(a) || 'iptables change',
  ip6tables: (a) => iptablesRead(a) || 'ip6tables change',
  'firewall-cmd': (a) => firewallRead(a) || 'firewall-cmd outside query-only options',
  chronyc: (a) => chronycRead(a) || 'chronyc outside monitoring commands',
  ntpq: (a) => ntpqRead(a) || 'ntpq outside peer-list queries',
  git: (a) => {
    const w = a.filter((x) => !x.startsWith('-')), rest = a.slice(a.indexOf(w[0]) + 1);
    if (['status', 'log', 'diff', 'show', 'rev-parse', 'describe', 'blame', 'ls-files', 'shortlog', 'ls-remote', 'grep'].includes(w[0])) return true;
    if (w[0] === 'branch' || w[0] === 'tag') return rest.every((x) => ['-a', '-r', '-v', '-vv', '--list', '-l', '--all', '--remotes'].includes(x)) || `git ${w[0]} change`;
    if (w[0] === 'remote') return !rest.length || rest.every((x) => x === '-v') || rest[0] === 'show' || 'git remote change';
    if (w[0] === 'config') return rest.some((x) => ['--get', '--list', '-l', '--get-all'].includes(x)) || 'git config change';
    return `git ${w[0] || ''}`.trim();
  },
};

/* ---------------- The rules, described for people (Setup › Command rules) ----------------
   Every entry of SPECIAL above needs a line here; a test fails when one is missing, so the page
   always shows the rules this file enforces. The live check on that page runs classifyCommand itself. */
const SPECIAL_NOTES = {
  find: 'Searching only; not with -exec, -execdir, -ok, -delete or -fprint',
  sed: 'Printing only; not -i / --in-place, and no w, W or e commands in the script',
  awk: 'Text processing only; not when the program uses system(), getline, > or |',
  systemctl: 'status, show, cat, list-*, is-*, get-default, list-dependencies; not start/stop/restart/enable/…',
  service: '<name> status, or --status-all',
  journalctl: 'Reading logs; not --vacuum*, --rotate, --flush, --sync, --relinquish, --setup-keys',
  dmesg: 'Reading the kernel log; not -c/-C/-D/-E/-n or --clear/--console',
  top: 'Batch mode only (top -b -n 1); interactive top never ends',
  ping: 'With -c <count>; ping without a count never ends',
  env: 'Printing the environment; not env running another program',
  printenv: 'Always (prints variables)',
  mount: 'Listing only: mount, or mount -l',
  crontab: 'Listing only: crontab -l (optionally -u <user>)',
  nginx: 'Checks only: -t, -T, -v, -V, -q',
  ip: 'Show/list forms: ip a, ip route show, ip link list…; not add/del/set/flush',
  timedatectl: 'status, show, list-*; not set-*',
  hostnamectl: 'status; not set-hostname',
  docker: 'ps, images, logs, inspect, stats, version, info, top, port, diff, history and the same in compose/container/image/network/volume/system; not run/exec/rm/stop…',
  'docker-compose': 'ps, logs, config, images, top, version',
  kubectl: 'get, describe, logs, top, version, explain, api-resources, events, diff, config view…, auth can-i, rollout status/history; not apply/delete/edit/scale…',
  helm: 'list, status, get, history, version, show, search, template, lint, diff, env, repo list',
  swapon: 'Showing swap only: --show, -s, --summary',
  sysctl: 'Reading values; not -w, -p, -f, --system or name=value',
  'aa-status': 'Always (AppArmor status)',
  apparmor_status: 'Always (AppArmor status)',
  ufw: 'status [verbose|numbered], app list, show <report>',
  nft: 'list …; not when reading a file (-f)',
  ffprobe: 'Always (reads media information)',
  ffmpeg: 'Printing information only (-version, -formats, -codecs…); never when it writes a file',
  iptables: 'Listing rules: -S / -L with display options (-n, -v, -x, --line-numbers, -t <table>)',
  ip6tables: 'Listing rules: -S / -L with display options (-n, -v, -x, --line-numbers, -t <table>)',
  'firewall-cmd': 'Query options only: --state, --list-*, --get-*, --query-* (with --zone / --permanent)',
  chronyc: 'Monitoring: tracking, sources [-v], sourcestats [-v], activity, rtcdata, smoothing, serverstats, manual list',
  ntpq: 'Peer list only: ntpq -p / --peers (with -n, -4, -6, -w)',
  git: 'status, log, diff, show, rev-parse, describe, blame, ls-files, shortlog, ls-remote, grep; branch/tag/remote listing; config --get/--list',
};
/** The read-only rules as data for people: what runs without approval and what always needs it. */
export function commandRulesCatalog() {
  const missing = Object.keys(SPECIAL).filter((name) => !SPECIAL_NOTES[name]);
  if (missing.length) throw new Error('Describe these command rules in SPECIAL_NOTES: ' + missing.join(', '));
  return {
    source: 'src/command-gate.js',
    always: [...PLAIN].filter((n) => !SPECIAL[n]).sort((a, b) => a.localeCompare(b)),
    conditional: Object.keys(SPECIAL).sort((a, b) => a.localeCompare(b)).map((name) => ({ name, allows: SPECIAL_NOTES[name] })),
    wrappers: [
      { name: 'sudo', note: 'Judged by the command it runs (sudo -n/-u/-H/-E); sudo -l only lists rights. Any other sudo option asks.' },
      { name: 'timeout, nice, ionice, time', note: 'Judged by the command they run' },
      { name: 'bash -c / sh -c / zsh -c / dash -c', note: 'Judged by the script inside, e.g. a port probe: timeout 3 bash -c "</dev/tcp/10.0.0.5/22"' },
      { name: 'command -v / -V', note: 'Looking a program up; running one through command asks' },
    ],
    powershell: 'On Windows (Claude\'s PowerShell): Get-* cmdlets, Select-String/Object, Where-Object, ForEach-Object, Sort/Measure-Object, Format-*, Test-Path, Test-Connection, Resolve-Path, ConvertTo/From-Json, Write-Output … and the programs above. Method calls, writes and dynamic calls ask.',
    combined: 'Commands joined with ; && || | or new lines are judged part by part. The whole command runs without approval only when every part is read-only; one changing part makes it need approval (or be refused in Read-only on servers).',
    alwaysAsk: [
      { what: 'Any program not listed here', why: 'unknown commands are treated as changing' },
      { what: 'Writing to a file: > or >> (except to /dev/null)', why: 'writes to a file' },
      { what: 'Command substitution: $(…) or `…`', why: 'it can hide another command' },
      { what: 'Process substitution: <(…) or >(…)', why: 'it can hide another command' },
      { what: 'Here-documents: << and <<<', why: 'they feed a hidden script to a command' },
      { what: 'Subshells and groups: ( … ) and { … }', why: 'they can hide another command' },
      { what: 'Variable assignments before a command: VAR=x cmd', why: 'they can change what a program does' },
      { what: 'Uploading with scp (downloading is a read)', why: 'it changes the server' },
      { what: 'Administrator commands (ao-admin, Windows UAC)', why: 'always reviewed one by one' },
    ],
  };
}

// Only transport arguments that survive .cmd quoting unchanged may skip the
// outer shell approval. The decoded Administrator script is always asked again.
const adminTransport = args => args.length === 2 && (
  (args[0] === '--encoded-command' && /^[A-Za-z0-9+/]+={0,2}$/.test(args[1])) ||
  (args[0] === '--file' && /^[A-Za-z0-9_:.\\/-]+$/.test(args[1])) ||
  (args[0] === '--command' && /^[A-Za-z0-9_ .:\\/-]+$/.test(args[1])));
function classifyWords(words, { shell, sshShim }) {
  if (!words.length) return true;
  if (shell === 'powershell') {
    if (words[0] === '&') {
      words = words.slice(1);
      // "& (…)", "& {…}" or "& $x": runs whatever the expression yields.
      if (!words.length || /^[$(]/.test(words[0])) return 'call operator on an expression';
    }
    // A property read ((Get-Command x).Source → ".Source") or a value expression ($_.Line, $x -eq 'y').
    if (words.length === 1 && /^\.[A-Za-z_][\w.]*$/.test(words[0])) return true;
    if (/^\$[\w:]+(\.[A-Za-z_]\w*)*$/.test(words[0])) {
      if (!words.some((w) => /^([+\-*/]?=|\+\+|--)$/.test(w))) return true;
      // "$x = <command>": the variable only lives in this process; judge the command on the right.
      // Changing PATH-like variables decides which program later commands run, so that always asks.
      if (/^\$env:(path|pathext|psmodulepath|comspec)$/i.test(words[0])) return `changes ${words[0]}`;
      if (words[1] === '=' && words.length > 2 && !words.slice(2).some((w) => /^([+\-*/]?=|\+\+|--)$/.test(w))) return classifyWords(words.slice(2), { shell, sshShim });
      return 'assignment';
    }
    // Read cmdlets, plus plain read-only programs (whoami.exe, hostname …) and git/kubectl/… with the same checks.
    const exe = words[0].split(/[\\/]/).pop().toLowerCase().replace(/\.(exe|cmd)$/, '');
    // The gate shims ask again for the remote command itself (same as in bash below).
    if (sshShim && (exe === 'ao-ssh' || exe === 'ao-scp')) return true;
    if (sshShim && exe === 'ao-admin' && adminTransport(words.slice(1))) return true;
    if (PS_READ.test(words[0])) return true;
    if (SPECIAL[exe] && !['sed', 'awk', 'env', 'printenv'].includes(exe)) return SPECIAL[exe](words.slice(1));
    return (PLAIN.has(exe) && !['echo', 'printf', 'test', '[', 'cd'].includes(exe)) || exe;
  }
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) return 'environment assignment';
  const name = words[0].split('/').pop(), args = words.slice(1);
  if (name === 'command') return commandQuery(args) || 'command outside -v/-V lookup';
  if (name === 'sudo') {
    let i = 0;
    for (; i < args.length && args[i].startsWith('-'); i++) {
      // sudo -l / -ll only lists what this user may run.
      if (/^-[nHE]*l{1,2}[nHE]*$/.test(args[i]) && args.slice(i + 1).every((x) => /^-[nHE]+$/.test(x))) return true;
      if (!['-n', '-u', '-H', '-E'].includes(args[i]) && !/^-[nHE]+$/.test(args[i])) return `sudo ${args[i]}`;
      if (args[i] === '-u') i++;
    }
    return args.length > i ? classifyWords(args.slice(i), { shell, sshShim }) : 'sudo';
  }
  if (name === 'timeout' || name === 'nice' || name === 'ionice' || name === 'time') {
    let i = 0; while (i < args.length && (args[i].startsWith('-') || /^\d+[smhd]?$/.test(args[i]))) i++;
    return classifyWords(args.slice(i), { shell, sshShim });
  }
  // The gate shims ask again for the remote command itself. Plain ssh/scp may be the system binary, so they are asked here.
  if (sshShim && (name === 'ao-ssh' || name === 'ao-scp')) return true;
  if (sshShim && name === 'ao-admin' && adminTransport(args)) return true;
  // bash -c '<script>': judge the script itself (e.g. a port probe `timeout 3 bash -c '</dev/tcp/h/443'`).
  if (SHELLS.has(name)) {
    const c = args.findIndex((x) => /^-[elx]*c[elx]*$/.test(x));
    if (c >= 0 && args.slice(0, c).every((x) => /^-[elx]+$/.test(x)) && args.length === c + 2) {
      const inner = classifyCommand(args[c + 1], { shell: 'bash', sshShim });
      return inner.readOnly || `${name} -c (${inner.reason})`;
    }
    return `${name}`;
  }
  if (SPECIAL[name]) return SPECIAL[name](args);
  return PLAIN.has(name) || name;
}

/**
 * The command split into its parts (separated by ; && || | or new lines), each judged on its own, so an approval
 * can show which part needs it. null when the command cannot be split safely (then it is judged as a whole).
 */
export function explainCommand(command, { shell = 'bash', sshShim = false } = {}) {
  const { segments, raws, unsafe } = lex(String(command || ''), { ps: shell === 'powershell' });
  if (unsafe || segments.length < 2) return null;
  return segments.map((words, i) => {
    const verdict = classifyWords(words, { shell, sshShim });
    return { text: raws[i], readOnly: verdict === true, reason: verdict === true ? '' : `not on the read-only list: ${verdict}` };
  });
}

/** → { readOnly, reason } ; reason explains why a command needs approval. */
export function classifyCommand(command, { shell = 'bash', sshShim = false } = {}) {
  const text = String(command || '').trim();
  if (!text) return { readOnly: false, reason: 'empty command' };
  const { segments, raws, unsafe } = lex(text, { ps: shell === 'powershell' });
  if (unsafe) return { readOnly: false, reason: unsafe };
  for (let i = 0; i < segments.length; i++) {
    const words = segments[i];
    // PowerShell "$name = 'text' + $other": a value, not a command (quotes are only visible in the source text).
    if (shell === 'powershell' && PS_LITERAL_ASSIGN.test(raws[i] || '')) continue;
    const verdict = classifyWords(words, { shell, sshShim });
    if (verdict !== true) return { readOnly: false, reason: `not on the read-only list: ${verdict}` };
  }
  return { readOnly: true, reason: 'read-only' };
}

/* ---------------- Approval service ---------------- */

const FINAL = ['done', 'failed', 'denied', 'approved', 'cancelled'];
const where = (h) => h ? `${h.alias} (${h.user ? h.user + '@' : ''}${h.host}${h.port && String(h.port) !== '22' ? ':' + h.port : ''})` : 'this computer (local)';
// A local command that wraps ao-ssh/ao-scp: name the servers it forwards to, so the approval says where the work happens.
function forwardsTo(command, shell) {
  const { segments } = lex(command, { ps: shell === 'powershell' });
  const out = new Set();
  for (const w of segments) {
    const name = (w[0] || '').split(/[\\/]/).pop().toLowerCase().replace(/\.(exe|cmd)$/, '');
    if (name === 'ao-ssh' && w[1]) out.add(w[1].replace(/^[^@]*@/, ''));
    if (name === 'ao-scp') for (const a of w.slice(1)) { const m = /^(?:[^@/:]+@)?([A-Za-z0-9._-]{2,}):/.exec(a); if (m) out.add(m[1]); }
  }
  return [...out];
}
const clip = (s, n) => (s.length > n ? s.slice(0, n) + `\n… [${s.length - n} more characters]` : s);

// Sudo mode: the whole command runs as root. The password goes to sudo on stdin (never on a command line
// or to the agent); "exec </dev/null" keeps it away from the command when sudo needs no password.
const shQuote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;
export function sudoCommand(command, { password = false } = {}) {
  return `sudo ${password ? "-S -p ''" : '-n'} -- sh -c ${shQuote(`exec </dev/null\n${command}`)}`;
}

function runSsh(ssh, args, timeoutMs, { input = '' } = {}) {
  return new Promise((resolve) => {
    let stdout = '', stderr = '', done = false;
    const child = spawn(IS_WIN ? 'ssh.exe' : 'ssh', args, { env: { ...process.env, ...ssh.env }, windowsHide: true, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    if (input) { child.stdin.on('error', () => {}); child.stdin.end(input); }
    const finish = (exitCode, error = '') => { if (done) return; done = true; clearTimeout(timer); resolve({ exitCode, stdout, stderr: stderr + error }); };
    const timer = setTimeout(() => { child.kill(); finish(124, '\n[Orchestrator] Command timed out.'); }, timeoutMs);
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (b) => { stdout = (stdout + b).slice(-1_000_000); });
    child.stderr.on('data', (b) => { stderr = (stderr + b).slice(-200_000); });
    child.on('error', (e) => finish(127, e.message));
    child.on('close', (code) => finish(code ?? 1));
  });
}

export function createCommandGate({ baseUrl, execute = runSsh, executeAdmin = executeAdministrator, platform = process.platform, commandTimeoutMs = 15 * 60_000 } = {}) {
  const sessions = new Map(); // token → session
  const items = new Map();    // id → item
  const listeners = new Set();
  // Everything that leaves the gate (approval UI, commands.json, the agent's answer) has saved secrets redacted;
  // the item itself keeps the real command, which is what runs.
  const scrubDeep = (v) => typeof v === 'string' ? scrubSecrets(v) : Array.isArray(v) ? v.map(scrubDeep) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrubDeep(x)])) : v;
  const view = (item) => { const { waiters, ...x } = item; return scrubDeep(x); };
  const persist = (s) => {
    try {
      const rows = s.items.slice(-300).filter((x) => items.has(x)).map((x) => { const it = view(items.get(x)); return { ...it, stdout: clip(it.stdout || '', 4000), stderr: clip(it.stderr || '', 2000) }; });
      fs.writeFileSync(path.join(s.dir, 'commands.json'), JSON.stringify(rows, null, 1));
    } catch {}
  };
  function changed(item) {
    const s = sessions.get(item.token) || item.session;
    if (s) persist(s);
    for (const resolve of item.waiters.splice(0)) resolve();
    for (const l of listeners) { try { l(view(item)); } catch {} }
  }
  async function run(item) {
    const s = item.session;
    item.status = 'running'; changed(item);
    const password = item.asRoot ? s.sudoPassword(item.host?.alias) : '';
    const r = await execute(s.ssh, item.sshArgs, commandTimeoutMs, password ? { input: password + '\n' } : {});
    // A server that echoes stdin back must not leak the sudo password into the transcript.
    const hide = (text) => scrubSecrets(password.length >= 4 ? String(text || '').split(password).join('[sudo password]') : text);
    Object.assign(item, { status: r.exitCode === 0 ? 'done' : 'failed', exitCode: r.exitCode, stdout: hide(r.stdout), stderr: hide(r.stderr), endedAt: new Date().toISOString() });
    changed(item);
  }
  async function runAdmin(item) {
    item.status = 'running'; item.phase = 'awaiting-uac'; changed(item);
    try {
      const r = await executeAdmin({ command: item.command, cwd: item.session.cwd, timeoutMs: commandTimeoutMs, signal: item.controller.signal,
        onState(phase) { if (item.status === 'running') { item.phase = phase; changed(item); } } });
      if (item.status === 'cancelled') return;
      Object.assign(item, { status: r.cancelled ? 'cancelled' : r.exitCode === 0 ? 'done' : 'failed', phase: '', exitCode: r.exitCode,
        stdout: scrubSecrets(r.stdout), stderr: scrubSecrets(r.stderr), endedAt: new Date().toISOString() });
    } catch (error) {
      if (item.status === 'cancelled') return;
      Object.assign(item, { status: 'failed', phase: '', exitCode: 1, stderr: scrubSecrets(error.message), endedAt: new Date().toISOString() });
    }
    changed(item);
  }

  // local: the agent's own commands on this computer are asked here too; hook: write Claude's PreToolUse settings for that.
  // readOnly ("Read-only on servers"): read-only commands run, every other server command is refused at once.
  // sudo ({ password }): every server command runs as root through sudo, like AWX "privilege escalation".
  // autoApprove (Auto mode): the gate only holds the credentials; changing server commands run without asking.
  function open({ dir, runId, teamId, title = '', agentName = '', ssh = null, local = false, hook = local, cwd = dir, allowAdmin = false, readOnly = false, sudo = null, autoApprove = false }) {
    if (!baseUrl?.()) throw new Error('Approving each command needs the Orchestrator web app running');
    const token = randomBytes(24).toString('hex');
    const hosts = ssh?.hosts || [];
    const s = { token, dir, runId, teamId, title, agentName, ssh, hosts, local, readOnly: readOnly === true, autoApprove: autoApprove === true && readOnly !== true, sudo: !!sudo,
      cwd: fs.realpathSync(cwd), allowAdmin: platform === 'win32' && local && allowAdmin === true, items: [], closed: false };
    // One password for a session agent ({ password }) or one per server for tasks ({ passwordFor(alias) }).
    const sudoPassword = (alias) => String((typeof sudo?.passwordFor === 'function' ? sudo.passwordFor(alias) : sudo?.password) || '');
    Object.defineProperty(s, 'sudoPassword', { enumerable: false, value: sudoPassword });
    sessions.set(token, s);
    const bin = path.join(dir, 'gate-bin');
    fs.mkdirSync(bin, { recursive: true });
    // ao-ssh/ao-scp cannot be shadowed by a system ssh earlier on PATH (Git Bash, macOS path_helper);
    // the ssh/scp shims only catch habit where this folder does come first.
    for (const [name, kind] of [['ao-ssh', 'ssh'], ['ao-scp', 'scp'], ['ssh', 'ssh'], ['scp', 'scp'], ...(s.allowAdmin ? [['ao-admin', 'admin']] : [])]) {
      fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nexec "${process.execPath.replace(/\\/g, '/')}" "${CLIENT.replace(/\\/g, '/')}" ${kind} "$@"\n`, { mode: 0o755 });
      if (IS_WIN) fs.writeFileSync(path.join(bin, name + '.cmd'), `@echo off\r\n"${process.execPath}" "${CLIENT}" ${kind} %*\r\n`);
    }
    const env = { AO_GATE_URL: `${baseUrl()}/api/gate/${token}`, BASH_DEFAULT_TIMEOUT_MS: '1800000', BASH_MAX_TIMEOUT_MS: '1800000', MCP_TOOL_TIMEOUT: '1800000' };
    let settingsFile = '';
    if (local && hook) {
      settingsFile = path.join(dir, 'gate-settings.json');
      const hook = { type: 'command', command: `"${process.execPath.replace(/\\/g, '/')}" "${CLIENT.replace(/\\/g, '/')}" hook`, timeout: 1800 };
      fs.writeFileSync(settingsFile, JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash|PowerShell', hooks: [hook] }] } }, null, 2));
    }
    return {
      token, env, bin, settingsFile,
      close() {
        s.closed = true;
        for (const id of s.items) {
          const it = items.get(id);
          if (it?.status === 'pending' || (it?.kind === 'admin' && it.status === 'running')) {
            it.status = 'cancelled'; it.decidedAt ||= new Date().toISOString(); it.endedAt = new Date().toISOString();
            it.controller?.abort(); changed(it);
          }
        }
        sessions.delete(token);
        // Keep finished items briefly for the UI; drop them from memory later.
        setTimeout(() => { for (const id of s.items) items.delete(id); }, 10 * 60_000).unref?.();
      },
    };
  }

  function hostFor(s, name) {
    const n = String(name || '').replace(/^[^@]*@/, '');
    return s.hosts.find((h) => h.alias === n) || s.hosts.find((h) => h.host === n) || null;
  }

  // input: { kind: 'ssh', host, command } | { kind: 'scp', args: [src, dst], flags } | { kind: 'local', shell, command }
  function request(token, input = {}) {
    const s = sessions.get(token);
    if (!s || s.closed) throw Object.assign(new Error('This command approval session has ended'), { status: 403 });
    if (s.items.filter((id) => items.get(id)?.status === 'pending').length >= 20) throw new Error('Too many commands are waiting for approval');
    const kind = ['ssh', 'scp', 'local', 'admin'].includes(input.kind) ? input.kind : '';
    if (!kind) throw new Error('Unknown command kind');
    let host = null, command = String(input.command || '').slice(0, 20_000), sshArgs = null, verdict;
    if (kind === 'admin') {
      if (!s.allowAdmin) throw new Error('Administrator commands require Windows, Full access with command approval, and writable This computer scope.');
      if (input.shell && input.shell !== 'powershell') throw new Error('Administrator commands use PowerShell on Windows.');
      if (typeof input.command !== 'string' || !command.trim() || input.command.length > 20_000) throw new Error('Pass a PowerShell command of at most 20000 characters.');
      verdict = { readOnly: false, reason: 'Administrator privileges requested. Approve this command, then accept Windows UAC on this computer.' };
    } else if (kind === 'local') {
      if (!s.local) throw new Error('Local commands are not routed through this gate');
      verdict = classifyCommand(command, { shell: input.shell === 'powershell' ? 'powershell' : 'bash', sshShim: true });
    } else {
      if (!s.ssh) throw new Error('This task has no servers assigned');
      if (kind === 'ssh') {
        host = hostFor(s, input.host);
        if (!host) throw new Error(`Unknown server "${input.host}". Use one of: ${s.hosts.map((h) => h.alias).join(', ')}`);
        if (!command.trim()) throw new Error('Interactive shells are not available. Pass the command to run, e.g. ssh <alias> "uptime"');
        sshArgs = ['-F', s.ssh.configFile, '-T', host.alias, s.sudo ? sudoCommand(command, { password: !!s.sudoPassword(host.alias) }) : command];
        verdict = classifyCommand(command);
      } else {
        const args = Array.isArray(input.args) ? input.args.map(String) : [];
        if (args.length !== 2 || args.some((a) => a.startsWith('-'))) throw new Error('scp needs exactly one source and one destination');
        const remote = args.map((a) => /^[A-Za-z]:[\\/]/.test(a) ? null : /^(?:[^@/:]+@)?([A-Za-z0-9._-]+):(.*)$/.exec(a));
        if (remote.filter(Boolean).length !== 1) throw new Error('scp must copy between this computer and exactly one assigned server');
        const at = remote.findIndex(Boolean), m = remote[at];
        host = hostFor(s, m[1]);
        if (!host) throw new Error(`Unknown server "${m[1]}"`);
        const local = args[1 - at];
        if (!path.isAbsolute(local)) throw new Error('Local scp paths must be absolute');
        const rpath = `${host.alias}:${m[2]}`;
        const flags = (Array.isArray(input.flags) ? input.flags : []).filter((f) => ['-r', '-p', '-q', '-C'].includes(f));
        sshArgs = ['-F', s.ssh.configFile, ...flags, ...(at === 0 ? [rpath, local] : [local, rpath])];
        command = `scp ${flags.join(' ')} ${at === 0 ? `${rpath} ${local}` : `${local} ${rpath}`}`.replace(/  +/g, ' ');
        verdict = at === 0 ? { readOnly: true, reason: 'download only' } : { readOnly: false, reason: 'uploads a file to the server' };
      }
    }
    const via = kind === 'local' ? forwardsTo(command, input.shell) : [];
    const item = { id: randomUUID(), runId: s.runId, ...(s.teamId ? { teamId: s.teamId } : {}), title: s.title, agentName: s.agentName, kind, command,
      where: kind === 'admin' ? 'this computer (Administrator · Windows UAC)' : via.length ? `this computer → ${via.join(', ')} (through ao-ssh)` : where(host) + (kind === 'ssh' && s.sudo ? ' as root (sudo)' : ''), forwardsTo: via,
      ...(kind === 'ssh' && s.sudo ? { asRoot: true } : {}),
      ...(kind === 'admin' ? { privilege: 'administrator', cwd: s.cwd, phase: '' } : {}),
      parts: verdict.readOnly || kind === 'scp' || kind === 'admin' ? null : explainCommand(command, { shell: kind === 'local' && input.shell === 'powershell' ? 'powershell' : 'bash', sshShim: kind === 'local' }),
      host: host && { alias: host.alias, host: host.host, user: host.user || '', port: host.port || '' }, readOnly: verdict.readOnly, reason: verdict.reason,
      auto: verdict.readOnly, status: 'pending', exitCode: null, stdout: '', stderr: '', createdAt: new Date().toISOString(), decidedAt: null, decidedBy: null, endedAt: null, waiters: [] };
    Object.defineProperty(item, 'session', { enumerable: false, value: s });
    Object.defineProperty(item, 'sshArgs', { enumerable: false, value: sshArgs });
    Object.defineProperty(item, 'token', { enumerable: false, value: token });
    if (kind === 'admin') Object.defineProperty(item, 'controller', { enumerable: false, value: new AbortController() });
    items.set(item.id, item); s.items.push(item.id);
    if (s.readOnly && !verdict.readOnly && kind !== 'local') {
      // Read-only on servers: refused without asking; the agent is told why and reports what it wanted to run.
      item.status = 'denied'; item.auto = true; item.refused = 'read-only'; item.decidedAt = item.createdAt; item.decidedBy = 'auto (read-only on servers)';
      changed(item);
    } else if (verdict.readOnly || (s.autoApprove && (kind === 'ssh' || kind === 'scp'))) {
      item.decidedAt = item.createdAt; item.decidedBy = verdict.readOnly ? 'auto (read-only)' : 'auto (Auto mode)'; item.auto = true;
      if (kind === 'local') { item.status = 'approved'; changed(item); } else run(item);
    } else changed(item);
    return view(item);
  }
  async function wait(token, id, ms = 25_000) {
    const item = items.get(id);
    if (!item || item.token !== token) throw Object.assign(new Error('Command not found'), { status: 404 });
    if (FINAL.includes(item.status)) return view(item);
    await new Promise((resolve) => { item.waiters.push(resolve); setTimeout(resolve, Math.min(Math.max(ms, 0), 30_000)).unref?.(); });
    return view(item);
  }

  function decide(id, approve, by = 'you') {
    const item = items.get(id);
    if (!item || item.status !== 'pending') throw new Error('This command is no longer waiting for approval');
    item.decidedAt = new Date().toISOString(); item.decidedBy = by;
    if (!approve) { item.status = 'denied'; changed(item); return view(item); }
    if (item.kind === 'admin') runAdmin(item);
    else if (item.kind === 'local') { item.status = 'approved'; changed(item); } else run(item);
    return view(item);
  }

  // Approve or deny several waiting commands at once — only the ids the user saw, never ones that arrived later.
  function decideMany(ids, approve, by = 'you') {
    let done = 0, skipped = 0;
    for (const id of (Array.isArray(ids) ? ids : []).slice(0, 200)) {
      if (items.get(String(id))?.status !== 'pending' || (approve && items.get(String(id))?.kind === 'admin')) { skipped++; continue; }
      decide(String(id), approve, by); done++;
    }
    return { done, skipped };
  }

  // How long a run's commands have waited for a human decision (auto-approved reads count as 0).
  function waitedMs(runId) {
    let ms = 0;
    for (const it of items.values()) {
      if (it.runId !== runId || it.auto) continue;
      const end = it.decidedAt ? Date.parse(it.decidedAt) : it.status === 'pending' ? Date.now() : Date.parse(it.createdAt);
      ms += Math.max(0, end - Date.parse(it.createdAt));
    }
    return ms;
  }

  // The command of this run that has waited longest for a decision right now: { ms, command, where } or null.
  function oldestPending(runId) {
    let best = null;
    for (const it of items.values()) {
      if (it.runId !== runId || it.status !== 'pending') continue;
      const ms = Date.now() - Date.parse(it.createdAt);
      if (!best || ms > best.ms) best = { ms, command: scrubSecrets(it.command), where: it.where };
    }
    return best;
  }

  return {
    open, request, wait, decide, decideMany, waitedMs, oldestPending,
    pending: () => [...items.values()].filter((x) => x.status === 'pending').map(view),
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
}

export function readCommandHistory(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'commands.json'), 'utf8')); } catch { return []; }
}
