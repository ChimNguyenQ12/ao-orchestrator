import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { classifyCommand, createCommandGate, explainCommand, commandRulesCatalog, sudoCommand } from '../src/command-gate.js';
import { buildHandoff, validateRunAdapter, setCommandGate } from '../src/runner.js';

test('only allowlisted read-only commands skip approval; anything unknown or writing waits', () => {
  const read = ['ls -la /var/log', 'cat /etc/hosts | grep web', 'systemctl status nginx', 'journalctl -u app --no-pager -n 50 2>&1 | tail -20',
    'cd /srv/app && git status', 'sudo tail -n 100 /var/log/syslog', 'kubectl get pods -A', 'docker ps -a', 'df -h; free -m', 'ls 2>/dev/null', 'top -b -n 1'];
  const change = ['systemctl restart nginx', 'rm -rf /tmp/x', 'echo hi > /etc/motd', 'cat a >> b', 'sed -i s/a/b/ f', 'find . -name x -delete',
    'kubectl delete pod x', 'docker compose up -d', 'ls $(pwd)', 'FOO=1 ls', 'sudo -s', 'bash -c "rm -f x"', 'bash','curl -X POST http://x', 'tee /etc/x', 'git push',
    'apt-get install -y x', 'cat <<EOF > f', 'top', 'unknowncmd'];
  for (const c of read) assert.equal(classifyCommand(c).readOnly, true, c);
  for (const c of change) assert.equal(classifyCommand(c).readOnly, false, c);
  assert.match(classifyCommand('systemctl restart nginx').reason, /systemctl restart/);
  // Locally, ao-ssh/ao-scp are the gate shims, which ask again for the remote command itself.
  assert.equal(classifyCommand('ao-ssh web1 "rm -rf /x"', { sshShim: true }).readOnly, true);
  assert.equal(classifyCommand('ssh web1 "ls"', { sshShim: true }).readOnly, false, 'plain ssh may be the system binary');
  assert.equal(classifyCommand('ssh web1 "rm -rf /x"').readOnly, false);
  assert.equal(classifyCommand('Get-ChildItem C:\\ | Select-Object Name', { shell: 'powershell' }).readOnly, true);
  assert.equal(classifyCommand('Remove-Item C:\\x', { shell: 'powershell' }).readOnly, false);
  for (const c of ['whoami', 'hostname.exe', 'git status', 'kubectl get pods']) assert.equal(classifyCommand(c, { shell: 'powershell' }).readOnly, true, c);
  for (const c of ['git push', 'Set-Content x hi', 'npm install', 'kubectl delete pod x']) assert.equal(classifyCommand(c, { shell: 'powershell' }).readOnly, false, c);
});

test('ao-ssh run through PowerShell is a pass-through; the remote command is judged on its own', () => {
  const ps = { shell: 'powershell', sshShim: true };
  // Seen from Codex on Windows: the local wrapper must not ask; the gate asks again for the remote part.
  assert.equal(classifyCommand(`ao-ssh app-node-03 'sudo -n -l; swapon --show; lsmod'`, ps).readOnly, true);
  assert.equal(classifyCommand(`ao-ssh.cmd cp01 'uptime'`, ps).readOnly, true);
  assert.equal(classifyCommand(`ao-ssh cp01 'uptime'; Remove-Item C:\\x`, ps).readOnly, false, 'a second local command still asks');
  // PowerShell does not escape with a backslash: \\" must not hide a following command inside a "string".
  assert.equal(classifyCommand('Get-ChildItem "C:\\temp\\"; Remove-Item C:\\x; echo "', { shell: 'powershell' }).readOnly, false);
  assert.equal(classifyCommand('Get-ChildItem "C:\\Program Files\\"', { shell: 'powershell' }).readOnly, true);
  assert.equal(classifyCommand('ao-ssh cp01 "`rm x`"', ps).readOnly, false, 'PowerShell escapes are not trusted');
});

test('PowerShell reads Codex writes on Windows run directly; method calls, writes and dynamic calls still ask', () => {
  const ps = (c) => classifyCommand(c, { shell: 'powershell', sshShim: true }).readOnly;
  // Taken from a real video task that timed out waiting for approvals of reads like these.
  for (const c of [
    "(Get-Command ffmpeg.exe).Source\n& ffmpeg.exe -hide_banner -filters | Select-String 'loudnorm|aformat' | ForEach-Object { $_.Line }\nGet-Content -LiteralPath render-explainer.mjs -Encoding UTF8 | Select-Object -Skip 170 -First 180\nGet-Content -LiteralPath package.json -Encoding UTF8",
    'Get-Command ffmpeg.exe,ffprobe.exe | Select-Object Name,Source', 'ffprobe -v error -show_format out.mp4', '@(Get-ChildItem out) | Measure-Object',
    'Get-ChildItem -Recurse | Where-Object { $_.Length -gt 1MB } | ForEach-Object { $_.FullName }', 'Get-Item x | % { $_.Name }',
    "$ErrorActionPreference = 'Stop'\n$projectDir = 'D:\\freelance\\miu-explainer'\nGet-ChildItem $projectDir", "$p = Get-Content x.json | ConvertFrom-Json; $p.scenes", '$n = 3; $label = "scene " + $n',
  ]) assert.equal(ps(c), true, c);
  for (const c of [
    '(Get-Item x).Delete()', 'Get-Item x | % { $_.Delete() }', '[IO.File]::WriteAllText("a", "b")', '& $cmd', '& (Get-Command rm)', 'Get-ChildItem | ForEach-Object { Remove-Item $_ }',
    '$p = Remove-Item x', "$env:Path = 'E:\\;' + $env:Path", "$env:PATHEXT += ';.PS1'", '$x = "a" + (Remove-Item y)', 'ffmpeg -i in.mp4 out.mp4', 'Get-Content x > y.txt', 'Invoke-Command { Get-Item x }', 'Start-Job { Get-Item x }', 'iex "rm x"',
  ]) assert.equal(ps(c), false, c);
  assert.match(classifyCommand('(Get-Item x).Delete()', { shell: 'powershell' }).reason, /method call/);
});

test('common inspection commands on servers run without approval; their changing forms still ask', () => {
  const remote = (c) => classifyCommand(c).readOnly;
  for (const c of ['sudo -n -l', 'sudo -n -ll', 'swapon --show', 'sysctl net.ipv4.ip_forward vm.panic_on_oom', 'sysctl -a', 'aa-status --enabled',
    'sudo -n ufw status', 'ufw status verbose', 'sudo -n nft list ruleset', 'sudo -n iptables -S', 'iptables -L INPUT -n -v --line-numbers', 'iptables -t nat -S',
    'timeout 3 bash -c "</dev/tcp/192.0.2.20/6443"; echo $?', "bash -lc 'df -h | grep sda'",
    "hostname; hostname -f; ip -4 addr show ens192; ip route; uname -r; nproc; free -m; df -hT /; lsblk; systemctl is-system-running; systemctl --failed --no-pager; sudo -n -l; swapon --show; grep swap /etc/fstab",
    "sudo -n -l; swapon --show; grep swap /etc/fstab; lsmod; sysctl net.ipv4.ip_forward; systemctl is-active apparmor; aa-status --enabled; sudo -n ufw status; sudo -n nft list ruleset; sudo -n iptables -S; ls -ld /etc/rancher"]) assert.equal(remote(c), true, c);
  for (const c of ['swapoff -a', 'swapon /swap.img', 'sysctl -w net.ipv4.ip_forward=1', 'sysctl net.ipv4.ip_forward=1', 'sysctl -p', 'ufw enable', 'ufw allow 22',
    'nft flush ruleset', 'nft -f rules.nft', 'iptables -A INPUT -j DROP', 'iptables -F', 'iptables -P INPUT DROP', 'sudo -l rm', "bash -c 'rm -rf /x'", 'bash script.sh', 'sh -c "ls" extra']) assert.equal(remote(c), false, c);
  assert.match(classifyCommand("bash -c 'systemctl restart x'").reason, /bash -c \(not on the read-only list: systemctl restart\)/);
});

test('a mixed command is shown part by part so the changing part stands out', () => {
  const parts = explainCommand("hostname; df -hT / && sudo -n swapoff -a | tee /tmp/x; systemctl restart kubelet\nfree -m");
  assert.deepEqual(parts.map((p) => [p.text, p.readOnly]), [
    ['hostname', true], ['df -hT /', true], ['sudo -n swapoff -a', false], ['tee /tmp/x', false], ['systemctl restart kubelet', false], ['free -m', true],
  ]);
  assert.match(parts[4].reason, /systemctl restart/);
  assert.equal(explainCommand('uptime'), null, 'a single command needs no breakdown');
  assert.equal(explainCommand('ls $(pwd); rm x'), null, 'commands that cannot be split safely are judged whole');
  const { gate, g } = fixture();
  const item = gate.request(g.token, { kind: 'ssh', host: 'web1', command: 'uptime; systemctl restart nginx' });
  assert.deepEqual(item.parts.map((p) => p.readOnly), [true, false]);
  assert.equal(gate.request(g.token, { kind: 'ssh', host: 'web1', command: 'uptime; df -h' }).parts, null, 'read-only commands run without an approval card');
});

test('network and clock inspection from the approval screenshot runs directly; mutation and wrapper bypasses still wait', async () => {
  const inspection = 'hostname; date -Is; command -v nc timeout bash dig nslookup python3 curl; cat /etc/resolv.conf; ss -lntup; sudo -n iptables -S; sudo -n nft list ruleset | head -200; firewall-cmd --list-all; ufw status; chronyc tracking; chronyc sources -v; timedatectl; ntpq -pn';
  const reads = [inspection, 'command -V rm', 'command -pv -- bash curl', 'firewall-cmd --permanent --zone=public --list-all',
    'sudo -n firewall-cmd --zone public --query-port=443/tcp', 'firewall-cmd --state', 'chronyc -n sources -v', 'chronyc -c sourcestats',
    'chronyc activity', 'chronyc manual list', 'ntpq -p -n localhost', 'ntpq --peers --numeric'];
  for (const c of reads) assert.equal(classifyCommand(c).readOnly, true, c);
  assert.ok(explainCommand(inspection).every(part => part.readOnly));
  const changes = ['command rm -f /tmp/x', 'command -p systemctl restart nginx', 'command -- rm -f /tmp/x',
    'firewall-cmd --reload', 'firewall-cmd --list-all --add-port=443/tcp', 'firewall-cmd --zone=public --remove-service=ssh',
    'firewall-cmd --runtime-to-permanent', 'firewall-cmd --zone --reload --list-all', 'firewall-cmd --list-all > rules.txt',
    'chronyc makestep', 'chronyc online', 'chronyc offline', 'chronyc add server time.invalid', 'chronyc manual on',
    'chronyc -m tracking makestep', 'chronyc tracking -m makestep', 'chronyc "tracking; makestep"', 'chronyc sources -v makestep', 'chronyc',
    'ntpq', 'ntpq -n', 'ntpq -pi', 'ntpq -pn -c "config driftfile /tmp/drift"', inspection + '; systemctl restart chronyd'];
  for (const c of changes) assert.equal(classifyCommand(c).readOnly, false, c);
  const { gate, g, ran } = fixture();
  try {
    const read = gate.request(g.token, { kind: 'ssh', host: 'web1', command: inspection });
    assert.equal(read.auto, true); assert.equal((await gate.wait(g.token, read.id)).status, 'done');
    assert.equal(ran.length, 1); assert.equal(gate.pending().length, 0);
    const change = gate.request(g.token, { kind: 'ssh', host: 'web1', command: inspection + '; firewall-cmd --reload' });
    assert.equal(change.auto, false); assert.equal(change.status, 'pending'); assert.equal(ran.length, 1);
  } finally { g.close(); }
});

test('Approve all / Deny all decide only the commands that were shown, and approvals name the forwarded server', async () => {
  const { gate, g } = fixture();
  const a = gate.request(g.token, { kind: 'ssh', host: 'web1', command: 'systemctl restart a' });
  const b = gate.request(g.token, { kind: 'ssh', host: 'web1', command: 'systemctl restart b' });
  const later = gate.request(g.token, { kind: 'ssh', host: 'web1', command: 'systemctl restart c' });
  assert.deepEqual(gate.decideMany([a.id, b.id, 'missing'], true, 'reviewer'), { done: 2, skipped: 1 });
  assert.equal((await gate.wait(g.token, a.id)).status, 'done');
  assert.deepEqual(gate.pending().map((x) => x.id), [later.id], 'a command that arrived later still waits');
  assert.deepEqual(gate.decideMany([later.id], false), { done: 1, skipped: 0 });
  assert.equal((await gate.wait(g.token, later.id)).status, 'denied');
  const wrapped = gate.request(g.token, { kind: 'local', shell: 'powershell', command: "ao-ssh web1 'uptime' | Out-File C:\\x.txt" });
  assert.equal(wrapped.status, 'pending');
  assert.equal(wrapped.where, 'this computer → web1 (through ao-ssh)');
});

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-gate-'));
  const ran = [];
  const gate = createCommandGate({ baseUrl: () => 'http://127.0.0.1:1', execute: async (ssh, args) => { ran.push(args); return { exitCode: 0, stdout: `ran ${args.at(-1)}\n`, stderr: '' }; } });
  const ssh = { configFile: 'cfg', env: { SSH_ASKPASS: 'secret-helper' }, hosts: [{ alias: 'web1', host: '10.0.0.5', user: 'ops', port: '2222' }] };
  const g = gate.open({ dir, runId: 'run-1', title: 'Fix nginx', agentName: 'Codex', ssh, local: true });
  return { dir, ran, gate, g };
}

test('read-only server commands run at once; changes wait, then run only after approval and record who approved', async () => {
  const { dir, ran, gate, g } = fixture();
  const read = gate.request(g.token, { kind: 'ssh', host: 'web1', command: 'uptime' });
  assert.equal((await gate.wait(g.token, read.id)).status, 'done');
  assert.deepEqual(ran[0], ['-F', 'cfg', '-T', 'web1', 'uptime']);
  const change = gate.request(g.token, { kind: 'ssh', host: 'ops@web1', command: 'systemctl restart nginx' });
  assert.equal(change.status, 'pending'); assert.equal(change.where, 'web1 (ops@10.0.0.5:2222)');
  assert.deepEqual(gate.pending().map((x) => x.id), [change.id]);
  assert.equal(ran.length, 1, 'nothing runs before approval');
  assert.ok(!('sshArgs' in gate.pending()[0]) && !JSON.stringify(gate.pending()).includes('secret-helper'), 'no credentials leave the gate');
  gate.decide(change.id, true, 'reviewer');
  const done = await gate.wait(g.token, change.id);
  assert.equal(done.status, 'done'); assert.equal(done.decidedBy, 'reviewer'); assert.equal(ran.length, 2);
  const denied = gate.request(g.token, { kind: 'ssh', host: 'web1', command: 'rm -rf /srv/app' });
  gate.decide(denied.id, false);
  assert.equal((await gate.wait(g.token, denied.id)).status, 'denied'); assert.equal(ran.length, 2);
  assert.throws(() => gate.decide(denied.id, true), /no longer waiting/);
  assert.throws(() => gate.request(g.token, { kind: 'ssh', host: 'db9', command: 'ls' }), /Unknown server/);
  assert.throws(() => gate.request('wrong-token', { kind: 'ssh', host: 'web1', command: 'ls' }), /ended/);
  const upload = gate.request(g.token, { kind: 'scp', args: [path.resolve('x.conf'), 'web1:/etc/x.conf'], flags: ['-r', '-o'] });
  assert.equal(upload.status, 'pending'); assert.match(upload.command, /^scp -r .*x\.conf web1:\/etc\/x\.conf$/);
  const local = gate.request(g.token, { kind: 'local', command: 'npm install left-pad' });
  assert.equal(local.status, 'pending');
  assert.equal(gate.request(g.token, { kind: 'local', command: 'git status' }).status, 'approved');
  g.close();
  assert.equal((await gate.wait(g.token, upload.id)).status, 'cancelled', 'ending the task never runs waiting commands');
  const history = JSON.parse(fs.readFileSync(path.join(dir, 'commands.json'), 'utf8'));
  assert.ok(history.some((x) => x.command === 'systemctl restart nginx' && x.decidedBy === 'reviewer' && x.status === 'done'));
  assert.ok(fs.existsSync(path.join(g.bin, 'ao-ssh')) && JSON.parse(fs.readFileSync(g.settingsFile, 'utf8')).hooks.PreToolUse[0].matcher.includes('Bash'));
});

test('the agent-side ssh shim and Claude hook wait for the human decision over HTTP', { timeout: 20_000 }, async () => {
  const { gate, g } = fixture();
  const server = http.createServer(async (req, res) => {
    const parts = new URL(req.url, 'http://x').pathname.split('/').filter(Boolean); // api gate <token> request|wait <id>
    let body = ''; for await (const c of req) body += c;
    try {
      const out = parts[3] === 'request' ? gate.request(parts[2], JSON.parse(body)) : await gate.wait(parts[2], parts[4], 200);
      res.end(JSON.stringify(out));
    } catch (e) { res.statusCode = 400; res.end(JSON.stringify({ error: e.message })); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const env = { ...process.env, AO_GATE_URL: `http://127.0.0.1:${server.address().port}/api/gate/${g.token}` };
  const run = (args, input) => new Promise((resolve) => {
    const child = spawn(process.execPath, [path.resolve('src/gate-client.js'), ...args], { env, windowsHide: true });
    let stdout = '', stderr = '';
    child.stdout.on('data', (b) => (stdout += b)); child.stderr.on('data', (b) => (stderr += b));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input || '');
  });
  const approveNext = (approve) => (async () => { for (;;) { const p = gate.pending()[0]; if (p) return gate.decide(p.id, approve, 'tester'); await new Promise((r) => setTimeout(r, 50)); } })();
  try {
    const read = await run(['ssh', '-F', 'ignored.conf', 'web1', 'uptime']);
    assert.equal(read.code, 0); assert.equal(read.stdout, 'ran uptime\n');
    const [restart] = await Promise.all([run(['ssh', 'web1', 'systemctl', 'restart', 'nginx']), approveNext(true)]);
    assert.equal(restart.code, 0); assert.match(restart.stderr, /Waiting for your approval .* web1 \(ops@10\.0\.0\.5:2222\): systemctl restart nginx/);
    const [denied] = await Promise.all([run(['ssh', 'web1', 'rm -rf /srv']), approveNext(false)]);
    assert.equal(denied.code, 126); assert.match(denied.stderr, /denied/);
    assert.equal((await run(['ssh', '-L', '80:x:80', 'web1', 'ls'])).code, 2, 'port forwarding is refused');
    const hook = async (command, approve) => {
      const [r] = await Promise.all([run(['hook'], JSON.stringify({ tool_name: 'Bash', tool_input: { command } })), approve === undefined ? null : approveNext(approve)]);
      return JSON.parse(r.stdout).hookSpecificOutput.permissionDecision;
    };
    assert.equal(await hook('ls -la'), 'allow');
    assert.equal(await hook('ao-ssh web1 "rm -rf /x"'), 'allow', 'remote commands are asked by the shim, not twice');
    assert.equal(await hook('npm install x', true), 'allow');
    assert.equal(await hook('rm -rf build', false), 'deny');
  } finally { g.close(); server.close(); }
});

test('the gated handoff gives the shim command form and never the SSH config path', () => {
  const ssh = { configFile: 'C:/secret/ssh-run.conf', hosts: [{ alias: 'web1', host: '10.0.0.5', user: 'ops' }] };
  const base = { id: 'r', agent: { name: 'Codex' }, from: 'you', goal: 'Restart nginx', access: 'full', grantedAccess: 'full', cwd: '.', workdir: '.', ssh };
  const gated = buildHandoff({ ...base, gated: true });
  assert.match(gated, /ao-ssh <alias> "<command>"/); assert.match(gated, /approves/i); assert.doesNotMatch(gated, /ssh-run\.conf/);
  assert.match(buildHandoff(base), /ssh-run\.conf/);
});

test('Read-only on servers: reads run, every change is refused at once without waiting for anyone', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-gate-'));
  const ran = [];
  const gate = createCommandGate({ baseUrl: () => 'http://127.0.0.1:1', execute: async (ssh, args) => { ran.push(args); return { exitCode: 0, stdout: 'ok\n', stderr: '' }; } });
  const ssh = { configFile: 'cfg', env: { SSH_ASKPASS: 'secret-helper' }, hosts: [{ alias: 'web1', host: '10.0.0.5', user: 'ops' }] };
  const g = gate.open({ dir, runId: 'run-ro', title: 'Check ports', agentName: 'Claude', ssh, readOnly: true });
  const read = gate.request(g.token, { kind: 'ssh', host: 'web1', command: 'ss -tlnp' });
  assert.equal((await gate.wait(g.token, read.id)).status, 'done');
  for (const command of ['systemctl restart sshd', 'sed -i s/a/b/ /etc/ssh/sshd_config', 'cat /etc/hosts; rm -rf /tmp/x']) {
    const change = gate.request(g.token, { kind: 'ssh', host: 'web1', command });
    assert.equal(change.status, 'denied', command); assert.equal(change.refused, 'read-only'); assert.equal(change.decidedBy, 'auto (read-only on servers)');
  }
  const upload = gate.request(g.token, { kind: 'scp', args: [path.resolve('x.conf'), 'web1:/etc/x.conf'] });
  assert.equal(upload.status, 'denied', 'uploads change the server too');
  const download = gate.request(g.token, { kind: 'scp', args: ['web1:/etc/hosts', path.resolve('hosts.copy')] });
  assert.equal((await gate.wait(g.token, download.id)).status, 'done', 'downloads are reads');
  assert.deepEqual(gate.pending(), [], 'nothing ever waits for approval');
  assert.equal(ran.length, 2, 'refused commands never run');
  const history = JSON.parse(fs.readFileSync(path.join(dir, 'commands.json'), 'utf8'));
  assert.ok(history.some((x) => x.command === 'systemctl restart sshd' && x.status === 'denied'), 'refusals are kept in the command history');
  g.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Read-only on servers: the handoff explains refusals; with approval also ticked, approval wins', () => {
  const ssh = { configFile: 'C:/secret/ssh-run.conf', hosts: [{ alias: 'web1', host: '10.0.0.5', user: 'ops' }] };
  const base = { id: 'r', agent: { name: 'Claude' }, from: 'you', goal: 'Check ports', access: 'full', grantedAccess: 'full', cwd: '.', workdir: '.', ssh };
  const ro = buildHandoff({ ...base, gated: true, serverReadOnly: true, rules: ['serverReadOnly'] });
  assert.match(ro, /Remote machines \(SSH\) — read-only/); assert.match(ro, /refused at once/); assert.match(ro, /Read-only on servers: only read-only commands run/);
  assert.doesNotMatch(ro, /ssh-run\.conf/, 'the agent never gets the SSH config');
  const both = buildHandoff({ ...base, gated: true, rules: ['askCmd', 'serverReadOnly'] });
  assert.match(both, /commands are approved by the user/); assert.doesNotMatch(both, /Read-only on servers: only read-only/);
  // The adapter check decides which mode runs: read-only only without approval, and any CLI can use it.
  const agent = { id: 'fixture', name: 'Fixture', cmd: { read: 'node', write: 'node', full: 'node' }, format: 'text' };
  setCommandGate({ open() {} });
  try {
  const roMode = validateRunAdapter(agent, { access: 'full', rules: ['serverReadOnly'] });
  assert.equal(roMode.readOnlyServers, true); assert.equal(roMode.gated, false); assert.equal(roMode.localApproval, '');
  const bothMode = validateRunAdapter({ ...agent, format: 'claude' }, { access: 'full', rules: ['askCmd', 'serverReadOnly'] });
  assert.equal(bothMode.readOnlyServers, false); assert.equal(bothMode.gated, true);
  assert.equal(validateRunAdapter(agent, { access: 'write', rules: ['serverReadOnly'] }).readOnlyServers, false, 'needs Full access');
  } finally { setCommandGate(null); }
});

test('Setup › Command rules shows exactly the rules the classifier enforces', () => {
  const c = commandRulesCatalog();
  assert.equal(c.source, 'src/command-gate.js');
  // Every listed program really runs without approval, and every conditional one has its forms described.
  for (const name of c.always) assert.equal(classifyCommand(name === '[' ? '[ -f x ]' : name).readOnly, true, name);
  for (const { name, allows } of c.conditional) assert.ok(allows && allows.length > 10, name);
  assert.ok(c.conditional.some((r) => r.name === 'systemctl' && /status/.test(r.allows)));
  assert.ok(!c.always.some((n) => c.conditional.some((r) => r.name === n)), 'a program appears in one list only');
  assert.ok(c.alwaysAsk.some((x) => /substitution/.test(x.what)) && c.wrappers.some((w) => /sudo/.test(w.name)));
});

test('Sudo mode: every server command runs as root, the password reaches sudo on stdin only and never the output', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-gate-'));
  const ran = [];
  const gate = createCommandGate({ baseUrl: () => 'http://127.0.0.1:1', execute: async (ssh, args, ms, opts = {}) => {
    ran.push({ args, input: opts.input || '' }); return { exitCode: 0, stdout: `echo SUDO_FIXTURE_PW back\n`, stderr: '' }; } });
  const ssh = { configFile: 'cfg', env: {}, hosts: [{ alias: 'web1', host: '10.0.0.5', user: 'ops' }] };
  const g = gate.open({ dir, runId: 'run-sudo', ssh, sudo: { password: 'SUDO_FIXTURE_PW' } });
  const read = gate.request(g.token, { kind: 'ssh', host: 'web1', command: "cat /etc/shadow | grep '^root'" });
  assert.equal(read.asRoot, true); assert.match(read.where, /as root \(sudo\)/);
  const done = await gate.wait(g.token, read.id);
  assert.equal(done.status, 'done'); assert.doesNotMatch(done.stdout, /SUDO_FIXTURE_PW/, 'an echoed password is hidden');
  assert.equal(ran[0].input, 'SUDO_FIXTURE_PW\n');
  assert.equal(ran[0].args.at(-1), sudoCommand("cat /etc/shadow | grep '^root'", { password: true }));
  assert.ok(!ran[0].args.some((a) => a.includes('SUDO_FIXTURE_PW')), 'the password is never on the command line');
  const change = gate.request(g.token, { kind: 'ssh', host: 'web1', command: 'systemctl restart nginx' });
  assert.equal(change.status, 'pending', 'sudo does not skip approval');
  assert.ok(!fs.readFileSync(path.join(dir, 'commands.json'), 'utf8').includes('SUDO_FIXTURE_PW'));
  g.close();
  // Without a password sudo -n fails fast instead of waiting for a prompt nobody can answer.
  const g2 = gate.open({ dir, runId: 'run-sudo-n', ssh, sudo: { password: '' } });
  await gate.wait(g2.token, gate.request(g2.token, { kind: 'ssh', host: 'web1', command: 'id' }).id);
  assert.match(ran.at(-1).args.at(-1), /^sudo -n -- sh -c 'exec <\/dev\/null\nid'$/); assert.equal(ran.at(-1).input, '');
  g2.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Auto mode through the gate runs changing server commands at once; read-only still refuses them', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-gate-'));
  const ran = [];
  const gate = createCommandGate({ baseUrl: () => 'http://127.0.0.1:1', execute: async (ssh, args) => { ran.push(args); return { exitCode: 0, stdout: 'ok\n', stderr: '' }; } });
  const ssh = { configFile: 'cfg', env: {}, hosts: [{ alias: 'web1', host: '10.0.0.5', user: 'ops' }] };
  const g = gate.open({ dir, runId: 'run-auto', ssh, sudo: { password: 'x' }, autoApprove: true });
  const change = gate.request(g.token, { kind: 'ssh', host: 'web1', command: 'systemctl restart nginx' });
  assert.equal((await gate.wait(g.token, change.id)).status, 'done'); assert.equal(change.decidedBy, 'auto (Auto mode)');
  assert.deepEqual(gate.pending(), []); g.close();
  const ro = gate.open({ dir, runId: 'run-auto-ro', ssh, readOnly: true, autoApprove: true });
  assert.equal(gate.request(ro.token, { kind: 'ssh', host: 'web1', command: 'rm -rf /srv' }).status, 'denied', 'read-only wins over auto');
  ro.close();
  assert.equal(ran.length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Sudo handoff tells the agent not to add sudo or ask for a password', () => {
  const ssh = { configFile: 'C:/secret/ssh-run.conf', hosts: [{ alias: 'web1', host: '10.0.0.5', user: 'ops' }] };
  const base = { id: 'r', agent: { name: 'Claude' }, from: 'you', goal: 'Restart', access: 'full', grantedAccess: 'full', cwd: '.', workdir: '.', ssh, gated: true };
  const auto = buildHandoff({ ...base, serverAuto: true, sudo: true });
  assert.match(auto, /Sudo mode is on/); assert.match(auto, /run immediately \(Auto mode\)/); assert.doesNotMatch(auto, /waits until the user approves/);
  assert.doesNotMatch(buildHandoff(base), /Sudo mode/);
});

test('Sudo mode for a task answers sudo with each server\'s own password', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-gate-'));
  const ran = [];
  const gate = createCommandGate({ baseUrl: () => 'http://127.0.0.1:1', execute: async (ssh, args, ms, opts = {}) => { ran.push({ host: args[3], input: opts.input || '', command: args.at(-1) }); return { exitCode: 0, stdout: '', stderr: '' }; } });
  const ssh = { configFile: 'cfg', env: {}, hosts: [{ alias: 'web1', host: '10.0.0.5', user: 'ops' }, { alias: 'db1', host: '10.0.0.6', user: 'dba' }] };
  const g = gate.open({ dir, runId: 'run-task-sudo', ssh, sudo: { passwordFor: (alias) => alias === 'web1' ? 'WEB_PW' : '' } });
  for (const host of ['web1', 'db1']) await gate.wait(g.token, gate.request(g.token, { kind: 'ssh', host, command: 'id' }).id);
  assert.deepEqual(ran.map((x) => [x.host, x.input, x.command.split(' -- ')[0]]), [['web1', 'WEB_PW\n', "sudo -S -p ''"], ['db1', '', 'sudo -n']]);
  g.close(); fs.rmSync(dir, { recursive: true, force: true });
});
