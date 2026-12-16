// Hai trục khác nhau, không chồng nhau:
//   1. QUYỀN (access) — mức CLI thật sự cấp cho agent. Do chính CLI thực thi (--permission-mode,
//      --allowedTools, --sandbox). Mỗi task đúng một mức.
//   2. QUY TẮC (rules) — ràng buộc thêm bên trong mức quyền đó. Quy tắc nào có `bash` thì được dịch
//      thành cờ cấm lệnh của CLI (chặn thật); quy tắc còn lại là ràng buộc ghi vào gói bàn giao.
// Đặt được ở agent (mặc định) hoặc ở từng task; thiết lập ở agent luôn thắng thiết lập ở task.
import { getConfig } from './config.js';

export const ACCESS = [
  { id: 'read', label: 'Read-only', desc: 'Read and analyze without changing files or system state', text: 'READ-ONLY — do not create, modify or delete any file, and do not run commands that change anything.' },
  { id: 'write', label: 'Read and edit files', desc: 'Create and edit project files without system-changing shell commands', text: 'You MAY create and edit files inside the project root. Do not run shell commands that change the system.' },
  { id: 'full', label: 'Full access', desc: 'Edit files and run shell commands as your local user', text: 'FULL ACCESS — you may edit files and run shell commands as needed for this task.' },
];

export const GROUPS = [
  { id: 'flow', label: 'Workflow', desc: 'The sequence agents follow' },
  { id: 'safe', label: 'General safety', desc: 'Limits for all task types' },
  { id: 'ops', label: 'Infrastructure / Ops', desc: 'Rules for servers, clusters, and cloud infrastructure' },
  { id: 'custom', label: 'Custom', desc: 'Your custom rules' },
];

// `bash` = các tiền tố lệnh bị cấm; runner dịch sang cờ cấm của CLI (hiện Claude Code hỗ trợ).
export const BUILTIN_RULES = [
  { id: 'ask', group: 'flow', label: 'Approve plan first', desc: 'The agent investigates and plans, then waits for your approval' },
  {
    id: 'askCmd',
    group: 'flow',
    label: 'Approve system-changing commands',
    desc: 'With Full access: read-only commands run directly; any other command on a server (and Claude\'s local commands) waits for your approval, showing which machine it runs on',
    text: 'Commands that could change a machine wait for the user to approve them in the Orchestrator; read-only commands run right away. ' +
      'If a command is denied, do not retry it or work around it — explain what you wanted to do and why.',
  },
  {
    id: 'serverReadOnly',
    group: 'flow',
    label: 'Read-only on servers',
    desc: 'With Full access: read-only commands run on the servers; any other server command is refused automatically, without asking. The agent never holds the server credentials. On this computer it keeps Full access (it can still write report files). If "Approve system-changing commands" is also ticked, that wins: changes wait for your approval instead.',
    text: 'Read-only on servers: only read-only commands run on the remote machines; any command that could change one is refused automatically. ' +
      'Do not try to change the servers. If a change is needed, list the exact command and the reason in your report; the user decides. You may still ask the user to confirm the approach.',
  },
  {
    // No handoff text of its own: the server section of the handoff explains sudo mode when the gate runs it.
    id: 'serverSudo',
    group: 'flow',
    label: 'Run as root on servers (sudo)',
    desc: 'With Full access: every server command runs as root through sudo, like AWX privilege escalation. The Orchestrator answers sudo with the saved login password of each server; the agent never sees it. Without a saved password, sudo must allow the user without one (NOPASSWD). Approval and read-only rules still apply. Off by default.',
  },
  {
    id: 'runbook',
    group: 'flow',
    label: 'Record all executed commands',
    desc: 'The final report lists commands and results for review and reproduction',
    // A fixed heading lets the Orchestrator keep this list out of what other agents receive (team results, synthesis).
    text: 'End your final report with a section headed exactly "## Commands run": every command you ran, in order, one line each with its outcome; the same command run on several servers is one line listing them. Someone must be able to audit and repeat your work from that list alone. Do not repeat the list elsewhere in the report.',
  },
  {
    id: 'noDelete',
    group: 'safe',
    label: 'No deletion',
    desc: 'Do not delete, move, or rename files or run destructive commands',
    text: 'Do NOT delete, move or rename any existing file or directory. Do not run destructive commands (rm, del, rmdir, Remove-Item, git clean, git reset --hard, DROP/TRUNCATE).',
  },
  { id: 'noGit', group: 'safe', label: 'No commits or pushes', desc: 'Do not change Git history or remotes', text: 'Do NOT run git commit, git push, git merge, git rebase, or otherwise change git history or remotes.' },
  {
    id: 'scopeFiles',
    group: 'safe',
    label: 'Edit listed files only',
    desc: 'Only modify the listed relevant files',
    text: 'Only modify the files listed under "Relevant files". Do not create or edit any other file.',
  },
  { id: 'noInstall', group: 'safe', label: 'No installations', desc: 'Do not install, upgrade, or remove packages or software', text: 'Do NOT install, upgrade or remove packages, tools or system software.' },
  {
    id: 'opsNoApply',
    group: 'ops',
    label: 'No infrastructure changes',
    desc: 'Inspect state without apply, destroy, scale, or drain operations',
    text:
      'You may INSPECT infrastructure, but MUST NOT change it. Forbidden: terraform/terragrunt/pulumi apply|destroy|import, kubectl apply|delete|scale|patch|replace|edit|drain|cordon, helm install|upgrade|uninstall|rollback, ansible-playbook without --check, and any cloud CLI write operation (aws/gcloud/az create|delete|update|put|set). ' +
      'If the task cannot be finished without a change, stop and report the exact commands you would have run.',
    bash: [
      'terraform apply', 'terraform destroy', 'terraform import', 'terraform state', 'terragrunt apply', 'terragrunt destroy', 'pulumi up', 'pulumi destroy',
      'kubectl apply', 'kubectl delete', 'kubectl scale', 'kubectl patch', 'kubectl replace', 'kubectl edit', 'kubectl drain', 'kubectl cordon', 'kubectl create',
      'helm install', 'helm upgrade', 'helm uninstall', 'helm rollback', 'ansible-playbook',
    ],
  },
  {
    id: 'opsPlanFirst',
    group: 'ops',
    label: 'Dry-run first',
    desc: 'Include plan, dry-run, or check output before changes',
    text:
      'Before any change, run and show the dry run first: `terraform plan`, `kubectl --dry-run=server`, `helm diff` or `helm --dry-run`, `ansible-playbook --check`. ' +
      'Include that output in your report. Never apply a change whose dry run you have not shown.',
  },
  {
    id: 'opsNoProd',
    group: 'ops',
    label: 'Avoid production',
    desc: 'Verify the environment first; stop if uncertain',
    text:
      'Never act against production. BEFORE doing anything, determine and report the active environment (`kubectl config current-context`, `terraform workspace show`, `aws configure list`, `gcloud config list`, the active profile or namespace). ' +
      'If it is production, or you cannot tell which environment you are in, stop and report instead of running anything.',
  },
  {
    id: 'opsNoRestart',
    group: 'ops',
    label: 'No service restarts',
    desc: 'Do not restart, stop, reload, or fail over running services',
    text: 'Do NOT restart, stop, reload or fail over any running service or container. If a restart is required for the task, stop and report that instead.',
    bash: ['systemctl', 'service ', 'pm2 restart', 'pm2 stop', 'pm2 delete', 'docker restart', 'docker stop', 'docker kill', 'docker rm', 'docker-compose down', 'docker compose down', 'kubectl rollout restart', 'nginx -s', 'apachectl', 'supervisorctl'],
  },
  {
    id: 'opsNoSecrets',
    group: 'ops',
    label: 'Do not access secrets',
    desc: 'Do not read or change secrets; redact sensitive values in reports',
    text:
      'Do NOT read, print, copy or modify secrets: .env files, private keys, kubeconfig credentials, cloud credentials, Vault tokens, CI variables. ' +
      'Refer to a secret by its name only, and write any secret-looking value in your report as [redacted].',
    bash: ['kubectl get secret', 'kubectl describe secret', 'vault read', 'vault kv get', 'aws secretsmanager', 'aws ssm get-parameter', 'gcloud secrets', 'az keyvault secret'],
  },
  {
    id: 'opsBackupFirst',
    group: 'ops',
    label: 'Back up before changes',
    desc: 'Save the previous state and recovery steps before changes',
    text:
      'Before changing any configuration, data or resource, save the current state first (copy the file, `kubectl get -o yaml`, export, snapshot) and say in your report exactly where that copy is and how to roll back.',
  },
];

export const allRules = () => [...BUILTIN_RULES, ...(getConfig().rules || [])];
export const RULES = BUILTIN_RULES; // tương thích với mã cũ

const ACCESS_IDS = ACCESS.map((a) => a.id);

export function cleanPolicy(p) {
  const ids = allRules().map((r) => r.id);
  const rules = Array.isArray(p?.rules) ? ids.filter((id) => p.rules.includes(id)) : [];
  return { access: ACCESS_IDS.includes(p?.access) ? p.access : '', rules };
}

// Quyền khoá của agent ghi đè task, nhưng không được vượt trần quyền của nhóm (nếu có).
// Quy tắc agent bật thì task không tắt được.
export function resolvePolicy(agentPolicy, taskPolicy, { maxAccess } = {}) {
  const a = cleanPolicy(agentPolicy);
  const t = cleanPolicy(taskPolicy);
  const ids = allRules().map((r) => r.id);
  const requested = a.access || t.access || 'read';
  const ceiling = ACCESS_IDS.includes(maxAccess) ? maxAccess : 'full';
  return {
    access: ACCESS_IDS[Math.min(ACCESS_IDS.indexOf(requested), ACCESS_IDS.indexOf(ceiling))],
    rules: ids.filter((id) => a.rules.includes(id) || t.rules.includes(id)),
    locked: { access: !!a.access, rules: a.rules },
  };
}

/**
 * Quy tắc nào CLI chặn được thật, dịch sang cờ cấm lệnh của agent.
 * Hai nguồn: danh sách riêng của agent (agent.deny[ruleId], có biến thể Windows/PowerShell)
 * và `bash` của chính quy tắc (dùng chung cho mọi agent kiểu Claude).
 */
export function denyPatterns(ruleIds, agent) {
  if (!agent?.denyFlag || !agent?.format?.startsWith('claude')) return { rules: [], patterns: [] };
  const defs = allRules();
  const rules = [];
  const patterns = [];
  for (const id of ruleIds) {
    const own = agent.deny?.[id];
    const bash = defs.find((r) => r.id === id)?.bash;
    if (own?.length) patterns.push(...own);
    else if (bash?.length) patterns.push(...bash.map((b) => `Bash(${b.trim()}*)`), ...bash.map((b) => `Bash(${b.trim()} *)`));
    else continue;
    rules.push(id);
  }
  // cmd.exe giới hạn dòng lệnh ~8191 ký tự; cắt bớt để không bao giờ chạm vào đó.
  return { rules, patterns: [...new Set(patterns)].slice(0, 150) };
}

// Quy tắc này có được CLI chặn thật không (để giao diện đánh dấu).
export const isEnforceable = (id) => {
  const r = allRules().find((x) => x.id === id);
  return !!(r?.bash?.length || ['noDelete', 'noGit', 'noInstall', 'askCmd', 'serverReadOnly'].includes(id));
};

export const accessLabel = (id) => ACCESS.find((a) => a.id === id)?.label || id;
export const ruleLabel = (id) => allRules().find((r) => r.id === id)?.label || id;
