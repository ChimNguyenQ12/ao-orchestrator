// Nhiệm vụ nhóm: một Lead (agent + model bất kỳ) tự chia mục tiêu thành việc con, chương trình này chạy
// các worker song song theo thứ tự phụ thuộc, rồi Lead tổng hợp kết quả. Mỗi bước là một run bình thường
// (cùng gói bàn giao, quyền, quy tắc), nên xem lại được từng bước trong giao diện.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getAgent, cleanModel } from './agents.js';
import { startRun, readRun, readMeta, cancelRun, pauseRun, RESUME_GOAL, runsDir, extractJson, validateRunAdapter } from './runner.js';
import { cleanPolicy, resolvePolicy, accessLabel } from './policy.js';
import { beginChanges, finishChanges } from './changes.js';
import { INTERNAL_APPROVAL } from './runtime.js';
import { pidAlive } from './storage.js';
import { registerWorkspaceAccess, workspacePaths } from './workspace-locks.js';
import { prepareHosts } from './vault.js';
import { currentUser } from './auth.js';
import { cleanSessionKeys } from './session-keys.js';
import { cleanSkillIds, mentionedSkills } from './skills.js';
import { reasoningArgument } from './reasoning.js';
import { contextSettings, historyText } from './conversation-context.js';
import { annotateTurns, latestTurnResults, retryContextSources } from './turn-lineage.js';
import { rememberSnapshot, shouldUpdateSnapshot } from './session-merge.js';
import { readTextCached } from './file-cache.js';
import { withoutAttachments } from './attached.js';

const HOST = os.hostname();
const MAX_STEPS = 8;
const MAX_HOSTS = 32; // servers per team
const STEP_HOSTS = 16; // servers one worker may reach
const REMOTE_MIN = Math.max(60, Number(process.env.AO_TIMEOUT_MIN) || 0); // installs on several servers take a while
// Address of this app's askpass endpoint; the gateway sets it (the port is known only after listen).
let askpassBase = () => '';
export const setTeamBaseUrl = (fn) => { askpassBase = fn; };
const hostRef = (i) => `H${i + 1}`;
const hostLine = (h) => `${h.label ? h.label + ' — ' : ''}${h.user ? h.user + '@' : ''}${h.name || h.host}${h.port && String(h.port) !== '22' ? ':' + h.port : ''}`;
const ORDER = ['read', 'write', 'full'];
const END = ['done', 'partial', 'failed', 'cancelled', 'lost'];
const teamSessionKey = (t) => `team:${t.thread || t.id}`;
const active = new Map(); // teamId → { cancelled, approve() } — chỉ trong tiến trình đang điều phối
export const teamIsActive = (id) => active.has(id);

const teamsDir = (cwd) => path.join(path.dirname(runsDir(cwd)), 'teams');
const fileOf = (cwd, id) => path.join(teamsDir(cwd), `${id}.json`);
const validId = (id) => /^[A-Za-z0-9_-]+$/.test(id || '');
export const teamArtifactsDir = (cwd, id) => validId(id) ? path.join(teamsDir(cwd), id) : null;
function teamId() {
  return new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15) + '-team-' + Math.random().toString(36).slice(2, 8);
}

function save(cwd, t) {
  fs.mkdirSync(teamsDir(cwd), { recursive: true });
  const tmp = fileOf(cwd, t.id) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(t, null, 2));
  fs.renameSync(tmp, fileOf(cwd, t.id));
}

export function readTeam(cwd, id) {
  if (!validId(id)) return null;
  let t;
  try {
    t = JSON.parse(readTextCached(fileOf(cwd, id)));
  } catch {
    return null;
  }
  if (t.status === 'done') {
    let corrected = false;
    for (const step of t.steps || []) if (step.status === 'done' && step.runId) {
      const run = readMeta(cwd, step.runId);
      if (run?.status === 'failed' && run.failureKind === 'sandbox') {
        step.status = 'failed'; step.error = run.error; corrected = true;
      }
    }
    if (corrected) {
      t.status = t.steps.some(step => step.status === 'done') ? 'partial' : 'failed';
      t.error = 'Windows sandbox initialization failed in one or more workers. Review the failed steps and retry after correcting their filesystem scope.';
      try { save(cwd, t); } catch {}
    }
  }
  // Đang chạy dở mà tiến trình điều phối không còn (tool bị tắt) → mất dấu. "Chờ duyệt" thì vẫn duyệt lại được.
  if (!END.includes(t.status) && !['awaiting', 'paused'].includes(t.status) && !active.has(id)) {
    const foreign = t.host !== HOST;
    if ((!foreign && !pidAlive(t.ownerPid)) || (foreign && Date.now() - Date.parse(t.startedAt) > 3 * 3_600_000)) {
      t.status = 'lost';
      t.error = 'The application stopped unexpectedly and orchestration was interrupted.';
      try {
        save(cwd, t);
      } catch {}
    }
  }
  return t;
}

export function listTeams(cwd, limit = 60) {
  let names = [];
  try {
    names = fs.readdirSync(teamsDir(cwd)).filter((n) => n.endsWith('.json'));
  } catch {}
  return names
    .sort()
    .reverse()
    .slice(0, limit)
    .map((n) => readTeam(cwd, n.slice(0, -5)))
    .filter(Boolean);
}

// Mang nhóm sang máy khác cùng với các run của nó.
export const exportTeams = (cwd) => listTeams(cwd, 100_000);
export function importTeams(cwd, list, { details = false } = {}) {
  let added = 0, updated = 0, skipped = 0;
  for (const t of Array.isArray(list) ? list : []) {
    if (!validId(t?.id) || !Array.isArray(t.steps)) continue;
    // Nhóm đang chạy dở ở máy kia thì ở máy này không ai điều phối tiếp.
    const live = !END.includes(t.status) && t.status !== 'awaiting';
    const incoming = { ...t, ownerPid: null, ...(live ? { status: 'lost', error: 'The team was still running when exported from another computer.' } : {}) };
    rememberSnapshot('team', incoming, t);
    const existed = fs.existsSync(fileOf(cwd, t.id));
    if (existed) {
      let local;
      try { local = JSON.parse(fs.readFileSync(fileOf(cwd, t.id), 'utf8')); } catch { skipped++; continue; }
      const localLive = active.has(t.id) || local.host === HOST && (['paused', 'awaiting'].includes(local.status) || !END.includes(local.status) && pidAlive(local.ownerPid));
      if (localLive || !shouldUpdateSnapshot('team', local, incoming, { modifiedAt: fs.statSync(fileOf(cwd, t.id)).mtimeMs })) { skipped++; continue; }
    }
    delete incoming._snapshot;
    save(cwd, incoming);
    if (existed) updated++; else added++;
  }
  return details ? { added, updated, skipped } : added;
}

const describe = (m) => `${m.agentName}${m.model ? ` · model ${m.model}` : ''}`;
// What another agent needs from a step's report: its findings. The "## Commands run" list (Record all executed
// commands) stays in the step's own answer for the user; passing it on only costs every later agent tokens.
export function resultForAgents(text) {
  const out = String(text || '').replace(/(^|\n)##\s+Commands run\b[^\n]*\n[\s\S]*?(?=\n##\s|\n<!--|$)/i, '$1_(Command list omitted here; it is in this step\'s own report.)_\n');
  return out.trimEnd();
}

function member(input, what) {
  const agent = getAgent(String(input?.agent || ''));
  if (!agent) throw new Error(`${what}: select an agent`);
  if (input.model && !cleanModel(input.model)) throw new Error(`${what}: invalid model name`);
  reasoningArgument(agent, input.reasoningEffort);
  return { agent: agent.id, agentName: agent.name, model: cleanModel(input.model) || agent.model || '', ...(input.reasoningEffort !== undefined ? { reasoningEffort: input.reasoningEffort } : {}) };
}

function planPrompt(t) {
  const workers = t.workers.map((w, i) => `- W${i + 1}: ${describe(w)}`).join('\n');
  return (
    `Plan how a team of AI worker agents should accomplish the user's goal below. Keep this planning pass brief: inspect only what is needed to choose task boundaries, then let the workers design, implement, and verify the solution.\n\n` +
    `## User's goal\n${t.goal}\n\n` +
    `## Available workers\n${workers}\n\n` +
    `## How to plan\n` +
    `- Split the goal into at most ${MAX_STEPS} subtasks. If the goal is small or cannot be usefully split, return exactly one subtask.\n` +
    `- For a local application, prefer a small plan: one implementation step, an independent review when useful or required, and a fixes step if needed. Add more steps only for a concrete benefit; do not split a tightly coupled local application just to use every worker.\n` +
    `- Avoid a separate design-only step when the implementer can make those decisions. Use one only when a shared contract or substantial uncertainty must be resolved before implementation. Do not repeat the same investigation in both this planning pass and a design subtask.\n` +
    `- Deliver what THIS turn asks for, in the form it asks for. Do not add files, spreadsheets or reports the user did not request in this turn: a format used in an earlier turn is not a request. When the user asks a question, the answer is the deliverable.\n` +
    `- Do not add a subtask that only gathers, merges or summarizes the other results: you (the Lead) integrate every result yourself after the workers finish. Add a final dependent subtask only when it produces something the user asked for, such as a requested file.\n` +
    `- Keep each subtask to what the user's question needs. Ask for the checks that answer it, not every check that could be made, and for a concise report.\n` +
    `- Each worker sees ONLY its own subtask text plus the results of the subtasks it depends on. Write every "goal" as complete, self-contained instructions (what to do, where, and what to report back).\n` +
    `- Requests about "available SSH" or "SSH đang có" refer to the SSH Workspace inventory in your handoff. Inventory can be listed or explained without connecting. Only servers explicitly assigned below may be checked remotely; if none are assigned, report the available connections and ask the user to select servers in task settings before a remote check.\n` +
    `- Dependencies determine when a step is ready, not whether it can run in parallel. Local file-changing steps run one at a time in the shared checkout, even when their file lists or folders are disjoint. Keep related local edits together; splitting backend and frontend does not make them faster here. Independent read-only steps and steps on disjoint SSH servers can overlap within the parallelism limit. Never claim parallel execution for local edits.\n` +
    `- Give each subtask the lowest access it needs: "read" (analyse only), "write" (create/edit files)${t.access === 'full' ? ', or "full" (edit files and run shell commands)' : ''}. Nothing above "${t.access}" is allowed.\n` +
    (t.access === 'read' ? '' :
      `- Permissions for THIS turn: the user set team access to "${t.access}"` +
      (t.workspaces?.some((w) => w.write && !w.computer) ? `; workers with "write" access may edit these folders: ${t.workspaces.filter((w) => w.write && !w.computer).map((w) => w.path).join(', ')}` : '') +
      `. Your own planning pass is read-only, but that does not limit the workers. These settings replace any earlier turn's: if earlier results or the session record say the work was blocked by read-only access, that no longer applies — plan the actual work with "write"${t.access === 'full' ? '/"full"' : ''} steps instead of another read-only check.\n`) +
    `- Use different workers where a second opinion or a different model's strength helps (for example one writes, another reviews).\n` +
    `- Do NOT do the work yourself in this step.`
    + (t.hosts?.length ? `\n\n## Servers (SSH)\n${t.hosts.map((h, i) => `- ${hostRef(i)}: ${hostLine(h)}`).join('\n')}\n\n` +
      `- The work happens on these servers, not on this computer. Give every subtask that touches servers a "hosts" list (for example ["H1","H2","H3"]); its worker can reach ONLY those servers, through a ready SSH config.\n` +
      `- Spread the servers across workers so they work in parallel, for example 10 servers over 3 workers as 4/3/3. Subtasks with disjoint server lists run at the same time.\n` +
      `- Never give one server to two subtasks that could run at the same time and change it; order them with "depends_on" instead. At most ${STEP_HOSTS} servers per subtask.\n` +
      `- Subtasks with servers use access "full". Make each goal say exactly what to install or check on its servers, how to verify it, and to report per server what was done and what failed.\n` +
      `- Workers on servers must not edit files in the local project; use a separate read-only or "write" subtask without servers for local files.` : '')
    + (t.skills?.length ? `\n- The user asked the team to use these skills: ${t.skills.join(', ')}. Every worker receives their instructions; split the work so each subtask can follow the relevant skill, and name the skill in the subtask goal.` : '')
    + (t.workflow === 'code-review' ? '\n- Include an independent review subtask that depends on all implementation subtasks; its worker must receive their outputs and inspect the changed files.' : t.workflow === 'analysis' ? '\n- Ask workers to analyse independently in read-only mode, then compare their findings.' : '')
  );
}

const PLAN_FORMAT =
  'Reply with ONLY one JSON object in a ```json code block, exactly in this shape:\n' +
  '```json\n{\n  "summary": "one or two sentences on the approach",\n  "subtasks": [\n    { "id": "s1", "title": "short title", "goal": "full self-contained instructions", "worker": "W1", "access": "read", "files": ["optional/relative/path"], "hosts": [], "depends_on": [] }\n  ]\n}\n```';

// "H3", 3, or a server's label/name/host → index in t.hosts.
function stepHosts(raw, t) {
  const list = t.hosts || [];
  if (!list.length || !Array.isArray(raw)) return [];
  const out = new Set();
  for (const r of raw) {
    const v = String(r).trim(), n = /^H?(\d+)$/i.exec(v);
    const i = n ? Number(n[1]) - 1 : list.findIndex((h) => [h.label, h.name, h.host].filter(Boolean).some((x) => x.toLowerCase() === v.toLowerCase()));
    if (i >= 0 && i < list.length) out.add(i);
  }
  return [...out].sort((a, b) => a - b).slice(0, STEP_HOSTS);
}

function stepAccess(want, t) {
  // Full + per-command approval is an explicitly selected execution mode.
  // A mutating subtask planned as Write must not silently fall back into the
  // network-restricted, ungated CLI just because the Lead used that label.
  const requested = want === 'write' && t.access === 'full' && (t.rules || []).includes('askCmd') ? 'full' : want;
  return ORDER[Math.min(ORDER.indexOf(requested), ORDER.indexOf(t.access))];
}
function parsePlan(text, t) {
  const plan = extractJson(text);
  if (!plan) throw new Error('Lead did not return a valid JSON plan. Check its response in the "Plan" step.');
  const list = Array.isArray(plan.subtasks) ? plan.subtasks.slice(0, MAX_STEPS) : [];
  if (!list.length) throw new Error('The Lead plan contains no steps.');
  const ids = new Set();
  const steps = list.map((s, i) => {
    let id = String(s.id || `s${i + 1}`).replace(/[^A-Za-z0-9_-]/g, '') || `s${i + 1}`;
    while (ids.has(id)) id += 'x';
    ids.add(id);
    const wi = Math.min(Math.max((parseInt(String(s.worker || '').replace(/\D/g, ''), 10) || 1) - 1, 0), t.workers.length - 1);
    const hosts = stepHosts(s.hosts, t);
    // Reaching a server needs a shell; the team itself was started with Full access when it has servers.
    const want = hosts.length ? 'full' : ORDER.includes(s.access) ? s.access : 'read';
    return {
      hosts,
      id,
      title: String(s.title || `Step ${i + 1}`).slice(0, 120),
      goal: String(s.goal || s.title || '').trim(),
      worker: wi,
      // Không vượt mức quyền người dùng đặt cho cả nhóm.
      access: stepAccess(want, t),
      requestedAccess: want,
      files: Array.isArray(s.files) ? s.files.map(String).slice(0, 30) : [],
      dependsOn: Array.isArray(s.depends_on) ? s.depends_on.map(String) : [],
      status: 'pending',
      runId: null,
      startedAt: null,
      endedAt: null,
    };
  });
  for (const s of steps) {
    if (s.dependsOn.some((d) => d === s.id || !ids.has(d))) throw new Error(`Invalid dependency in step ${s.id}`);
    s.dependsOn = [...new Set(s.dependsOn)];
  }
  const visited = new Set(), visiting = new Set();
  const visit = (id) => {
    if (visiting.has(id)) throw new Error('The plan has a dependency cycle. No workers were started.');
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dep of steps.find((s) => s.id === id).dependsOn) visit(dep);
    visiting.delete(id); visited.add(id);
  };
  for (const s of steps) visit(s.id);
  if (steps.some((s) => !s.goal)) throw new Error('A step in the Lead plan has no goal.');
  return { summary: String(plan.summary || ''), steps };
}

/**
 * opts: { cwd, goal, context, files, lead: {agent, model}, workers: [{agent, model}], access, rules, maxParallel, from }
 * Trả về ngay id của nhóm; việc điều phối chạy nền trong tiến trình này.
 */
export function startTeam(opts) {
  const cwd = path.resolve(opts.cwd || process.cwd());
  if (!opts.goal?.trim()) throw new Error('Goal is required');
  const lead = member(opts.lead, 'Lead');
  const workers = (opts.workers || []).slice(0, 6).map((w, i) => member(w, `Worker ${i + 1}`));
  if (!workers.length) workers.push({ ...lead }); // không chọn worker thì Lead tự giao cho chính loại agent của mình
  const p = cleanPolicy({ access: opts.access || 'read', rules: opts.rules });
  // Servers were validated by the gateway (vault.checkHosts); keep only connection fields, never secrets.
  const hosts = (Array.isArray(opts.hosts) ? opts.hosts : []).slice(0, MAX_HOSTS).map((h) => ({
    name: String(h.name || ''), host: String(h.host || ''), user: String(h.user || ''), port: String(h.port || ''),
    credentialId: String(h.credentialId || ''), label: String(h.label || '').slice(0, 80) }));
  if (hosts.length && p.access !== 'full') throw new Error('A team that works on servers needs Full access');
  if (hosts.length && opts.lockWorkspace === true) throw new Error('Working folder locks apply to local tasks');
  const d = new Date();
  const t = {
    id: teamId(),
    ...contextSettings(opts),
    previousLeadRun: opts.previousLeadRun || null,
    historyContext: opts.historyContext || '',
    contextSources: Array.isArray(opts.contextSources) ? [...opts.contextSources] : undefined,
    requestId: opts.requestId || null,
    goal: opts.goal.trim(),
    title: withoutAttachments(String(opts.title || opts.goal)).trim() || 'Attached files',
    context: String(opts.context || ''),
    baseContext: String(opts.baseContext ?? opts.context ?? ''),
    files: Array.isArray(opts.files) ? opts.files : [],
    // Thư mục tham khảo áp cho cả Lead lẫn mọi worker của nhóm.
    workspaces: Array.isArray(opts.workspaces) ? opts.workspaces : [],
    workingFolder: opts.workingFolder || '',
    workingDirectory: opts.workingDirectory || null,
    lockWorkspace: opts.lockWorkspace === true,
    hosts,
    hostLoginSettings: opts.hostLoginSettings,
    sshInventory: opts.sshInventory || [],
    constraints: opts.constraints || '',
    expected: opts.expected || '',
    timeoutMin: opts.timeoutMin,
    lead,
    workers,
    access: p.access || 'read',
    rules: p.rules,
    maxParallel: Math.min(Math.max(Number(opts.maxParallel) || 3, 1), 6),
    workflow: ['code-review', 'analysis'].includes(opts.workflow) ? opts.workflow : 'custom',
    // Task cũ người dùng chọn cho cả nhóm đọc trước (bản ghi phiên của chúng).
    syncFrom: cleanSessionKeys(opts.syncFrom),
    // Skills the user mentioned for this turn (@skill): every member gets their instructions.
    skills: cleanSkillIds(opts.skills),
    memory: opts.memory !== false,
    from: opts.from || 'you',
    status: 'planning',
    summary: '',
    steps: [],
    planRun: null,
    finalRun: null,
    error: '',
    host: HOST,
    startedAt: d.toISOString(),
    endedAt: null,
    continues: opts.continueTeam || null,
    thread: opts.thread || null,
    retryOf: opts.retryOf || null,
    events: [],
  };
  t.thread ||= t.id;
  event(t, 'plan', 'Lead received the goal and is planning');
  launchTeam(cwd, t, orchestrate);
  return t.id;
}

function reserveTeamWorkspace(cwd, t) {
  const workdir = t.workingDirectory || cwd;
  return registerWorkspaceAccess({ paths: workspacePaths(workdir, t.workspaces, t.files),
    lockedFolder: t.lockWorkspace === true ? workdir : null, taskId: `team:${t.id}`, runId: t.id, title: t.title || t.goal });
}

function launchTeam(cwd, t, work) {
  const ctl = { cancelled: false, approve: null, workspace: reserveTeamWorkspace(cwd, t) };
  t.ownerPid = process.pid;
  try { save(cwd, t); } catch (error) { ctl.workspace?.release(); throw error; }
  try { beginChanges(t.workingDirectory || cwd, teamArtifactsDir(cwd, t.id)); } catch {}
  active.set(t.id, ctl);
  work(cwd, t, ctl)
    .catch((e) => {
      if (ctl.pausing && !ctl.cancelled) { t.status = 'paused'; t.error = ''; event(t, 'pause', 'Paused. Resume to continue this turn where it stopped.'); return; }
      t.status = ctl.cancelled ? 'cancelled' : 'failed';
      t.error = e.message;
      event(t, ctl.cancelled ? 'cancel' : 'error', e.message);
    })
    .finally(() => {
      t.endedAt = new Date().toISOString();
      if (ctl.workspace) {
        try { t.changes = finishChanges(t.workingDirectory || cwd, teamArtifactsDir(cwd, t.id))?.files || []; } catch {}
      }
      ctl.workspace?.release();
      active.delete(t.id);
      save(cwd, t);
    });
}

export function retryTeamStep(cwd, id, stepId, from, settings = {}) {
  const old = readTeam(cwd, id);
  if (!old || !END.includes(old.status)) throw new Error('Retry steps after the team has stopped or completed');
  const serverScope = list => (list || []).map(h => [h.host, h.user || '', String(h.port || '')]);
  if (settings.hosts && JSON.stringify(serverScope(settings.hosts)) !== JSON.stringify(serverScope(old.hosts)) ||
      Object.hasOwn(settings, 'workingDirectory') && path.resolve(settings.workingDirectory || cwd) !== path.resolve(old.workingDirectory || cwd)) {
    throw new Error('Servers or working folder changed. Retry the whole turn to re-plan instead of reusing results from another scope.');
  }
  if (listTeams(cwd, 100_000).some((t) => (t.thread || t.id) === (old.thread || old.id) && !END.includes(t.status))) throw new Error('The team already has an active run');
  const step = old.steps.find((s) => s.id === stepId);
  // Any step can run again once the turn has stopped, including a completed one whose result you want redone.
  if (!step) throw new Error('Step not found');
  const affected = new Set();
  const include = (id) => {
    if (affected.has(id)) return;
    affected.add(id);
    for (const dep of old.steps.find((s) => s.id === id)?.dependsOn || []) if (old.steps.find((s) => s.id === dep)?.status !== 'done') include(dep);
  };
  include(stepId);
  for (let changed = true; changed;) {
    changed = false;
    for (const s of old.steps) if (!affected.has(s.id) && s.dependsOn.some((d) => affected.has(d))) { affected.add(s.id); changed = true; }
  }
  const head = listTeams(cwd, 100_000).filter(t => (t.thread || t.id) === (old.thread || old.id)).sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0] || old;
  const t = { ...structuredClone(old), ...settings, id: teamId(), continues: head.id, contextSources: teamConversation(cwd, head.id).find(t => t.id === old.id)?.contextSources || [], thread: old.thread || old.id, recoveryOf: old.id, retriedStep: stepId, status: 'running', finalRun: null, error: '', events: [], changes: [], from, startedAt: new Date().toISOString(), endedAt: null };
  for (const s of t.steps) {
    if (affected.has(s.id)) Object.assign(s, { access: stepAccess(s.requestedAccess || s.access, t), previousRun: s.runId, runId: null, status: 'pending', startedAt: null, endedAt: null, error: '', reused: false, attempt: (s.attempt || 1) + 1 });
    else if (s.status === 'done') s.reused = true;
  }
  event(t, 'retry', `Retry ${step.title}; keep ${t.steps.filter((s) => s.reused).length} completed results`);
  launchTeam(cwd, t, execute);
  return t.id;
}

// Retry a whole turn: the Lead plans the same question again with that turn's context and settings, under the
// agent permissions in force now. Nothing from the earlier attempt is reused; it stays in the conversation as a turn.
export function retryTeamTurn(cwd, id, from, settings = {}) {
  const old = readTeam(cwd, id);
  if (!old || !END.includes(old.status)) throw new Error('Retry the turn after the team has stopped or completed');
  const turns = listTeams(cwd, 100_000).filter((t) => (t.thread || t.id) === (old.thread || old.id));
  if (turns.some((t) => !END.includes(t.status))) throw new Error('The team already has an active run');
  const head = turns.sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0] || old;
  const history = teamConversation(cwd, head.id);
  const contextSources = retryContextSources(history, old.id);
  const byId = new Map(history.map(t => [t.id, t]));
  const historyContext = teamHistoryContext(cwd, contextSources.map(id => byId.get(id)).filter(Boolean), (settings.contextMode || old.contextMode) === 'recent');
  return startTeam({ ...old, ...settings, previousLeadRun: null, cwd, goal: old.goal, title: old.title, from, requestId: null, continueTeam: head.id, thread: old.thread || old.id,
    context: old.baseContext ?? old.context, baseContext: old.baseContext ?? old.context, contextSources, historyContext, retryOf: old.id });
}

// Cancel only the worker assigned to this step. The scheduler keeps independent
// work running and blocks dependants once the cancelled worker has settled.
export function stopTeamStep(cwd, id, stepId) {
  const t = readTeam(cwd, id);
  if (!t) throw new Error('Team not found');
  const s = (t.steps || []).find((s) => s.id === stepId);
  if (!s) throw new Error('Step not found');
  if (t.status !== 'running' || s.status !== 'running' || !s.runId) throw new Error('Only a running step can be stopped');
  const run = readRun(cwd, s.runId, { logTail: 0 });
  if (run?.meta.team !== id || run?.meta.teamStepId !== stepId) throw new Error('Worker does not belong to this step');
  return cancelRun(cwd, s.runId);
}

function event(t, kind, title, extra = {}) {
  (t.events ||= []).push({ at: new Date().toISOString(), kind, title, ...extra });
}

export function teamConversation(cwd, id, limit = Infinity) {
  const turns = [], seen = new Set();
  for (let next = id; next && !seen.has(next); ) {
    seen.add(next);
    const t = readTeam(cwd, next);
    if (!t) break;
    const output = t.finalRun ? readRun(cwd, t.finalRun, { logTail: 0 })?.output || '' : '';
    const steps = t.steps || [];
    turns.unshift({ id: t.id, goal: t.goal, output, status: t.status, startedAt: t.startedAt, endedAt: t.endedAt, summary: t.summary || '',
      steps: steps.length, done: steps.filter((s) => s.status === 'done').length, contextMode: t.contextMode, historyTurns: t.historyTurns, contextSources: t.contextSources, recoveryOf: t.recoveryOf || null, retriedStep: t.retriedStep || null, retryOf: t.retryOf || null });
    next = t.continues;
  }
  return annotateTurns(turns).slice(-limit);
}

function teamHistoryContext(cwd, turns, recent) {
  if (!turns.length) return '';
  const history = historyText(turns.map(x => {
    const team = readTeam(cwd, x.id), side = team ? stepChatsText(cwd, team, 4000) : '';
    return { meta: { id: x.id, goal: x.goal, agentName: 'Team' }, output: (x.output || '(No final answer)') + (side ? `\nUser's side questions to workers in this turn:\n${side}` : '') };
  }), recent);
  return `Conversation so far (background only):\n${history}`;
}

/* ---------- Side chat with the worker of one step ---------- */
// Kept in its own file (not the team JSON, which the orchestrating process rewrites) so the two never overwrite each other.
const chatsFile = (cwd, id) => path.join(teamArtifactsDir(cwd, id), 'step-chats.json');
export function readStepChats(cwd, id) {
  if (!validId(id)) return [];
  try { const list = JSON.parse(fs.readFileSync(chatsFile(cwd, id), 'utf8')); return Array.isArray(list) ? list : []; } catch { return []; }
}
function saveStepChats(cwd, id, list) {
  fs.mkdirSync(path.dirname(chatsFile(cwd, id)), { recursive: true });
  fs.writeFileSync(chatsFile(cwd, id) + '.tmp', JSON.stringify(list, null, 1));
  fs.renameSync(chatsFile(cwd, id) + '.tmp', chatsFile(cwd, id));
}
function addStepChat(cwd, id, entry) {
  saveStepChats(cwd, id, [...readStepChats(cwd, id), entry].slice(-200));
}
// Historical exchanges are appended by run ID. Import never starts a worker or
// replaces an existing exchange; only chats belonging to the saved team qualify.
export function importStepChats(cwd, incoming) {
  let added = 0;
  for (const [id, entries] of Object.entries(incoming && typeof incoming === 'object' ? incoming : {})) {
    if (!validId(id) || !Array.isArray(entries)) continue;
    const team = readTeam(cwd, id);
    if (!team) continue;
    const list = readStepChats(cwd, id), known = new Set(list.map(c => c.runId));
    const original = JSON.stringify(list), originalIds = new Set(known);
    for (const entry of entries) {
      if (!entry || !validId(entry.runId) || known.has(entry.runId) || !team.steps.some(s => s.id === entry.stepId)) continue;
      const run = readMeta(cwd, entry.runId);
      if (run?.team !== id || !run.stepChat || run.teamStepId !== entry.stepId) continue;
      list.push({ stepId: entry.stepId, runId: entry.runId, question: String(entry.question || '').slice(0, 20_000),
        at: String(entry.at || ''), from: String(entry.from || ''), act: entry.act === true });
      known.add(entry.runId);
    }
    // Both devices must agree which exchange is last, regardless of import
    // direction. Match normal side-chat retention: keep the newest 200.
    const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
    const ordered = list.sort((a, b) => compare(String(a.at || ''), String(b.at || '')) || compare(a.runId, b.runId)).slice(-200);
    added += ordered.filter(c => !originalIds.has(c.runId)).length;
    if (JSON.stringify(ordered) !== original) saveStepChats(cwd, id, ordered);
  }
  return added;
}
// The side questions and answers of one team turn, as text for the Lead.
function stepChatsText(cwd, t, max = 8000) {
  const chats = readStepChats(cwd, t.id);
  if (!chats.length) return '';
  const text = chats.map((c) => {
    const s = t.steps.find((x) => x.id === c.stepId);
    const answer = readRun(cwd, c.runId, { logTail: 0 })?.output || '(no answer yet)';
    return `- About ${c.stepId}${s ? ` "${s.title}"` : ''} (${describe(t.workers[s?.worker] || {})}) — user ${c.act ? 'asked the worker to act' : 'asked'}: ${c.question.slice(0, 1500)}\n  Worker ${c.act ? 'did / reported' : 'answered'}: ${answer.slice(0, 2500).replace(/\n/g, '\n  ')}`;
  }).join('\n');
  return text.length > max ? text.slice(-max) : text;
}

/**
 * The user asks the worker of one step a question directly. The worker continues its own conversation (it remembers
 * the subtask and what it did). The exchange is saved for the Lead and later steps.
 * act=false: read-only Q&A. act=true: the worker may act with the step's own access and servers; command approval
 * follows the team's rules (e.g. "Approve system-changing commands"). Acting is refused while the step itself, or
 * another step on the same servers / editing the same project, is still running.
 */
export async function askStep(cwd, id, stepId, question, from = 'you', { act = false } = {}) {
  const t = readTeam(cwd, id);
  if (!t) throw new Error('Team not found');
  const s = (t.steps || []).find((x) => x.id === stepId);
  if (!s) throw new Error('Step not found');
  if (!s.runId) throw new Error('This step has not started yet. Ask once its worker has begun.');
  if (!String(question || '').trim()) throw new Error('Enter a question');
  const last = readStepChats(cwd, t.id).filter((c) => c.stepId === stepId).at(-1);
  if (last && readRun(cwd, last.runId, { logTail: 0 })?.meta?.status === 'running') throw new Error('The worker is still answering your previous question');
  const w = t.workers[s.worker];
  const agent = getAgent(w?.agent);
  if (!agent) throw new Error('This step\'s agent no longer exists');
  const servers = (s.hosts || []).map((i) => t.hosts?.[i]).filter(Boolean);
  let access = 'read', ssh = null;
  if (act) {
    if (s.access === 'read') throw new Error(`Step ${s.id} is read-only, so its worker cannot act. Ask without "Let the worker act", or send the request to the team.`);
    if (s.status === 'running') throw new Error(`Step ${s.id} is still running. Wait until it finishes before asking its worker to act (questions without acting are fine now).`);
    const busy = (t.steps || []).find((x) => x.id !== s.id && x.status === 'running' && clash(x, s));
    if (busy) throw new Error(`Step ${busy.id} is running on the same ${remote(busy) && remote(s) ? 'servers' : 'project files'}. Wait until it finishes before asking ${s.id}'s worker to act.`);
    // The scheduler does not know about side requests: a waiting step that overlaps could start at any moment.
    const next = !END.includes(t.status) && (t.steps || []).find((x) => x.id !== s.id && x.status === 'pending' && clash(x, s));
    if (next) throw new Error(`Step ${next.id} is still due to run on the same ${remote(next) && remote(s) ? 'servers' : 'project files'}. Wait until the team turn finishes before asking ${s.id}'s worker to act.`);
    access = s.access;
    if (servers.length) {
      ssh = await prepareHosts(currentUser().id, servers, askpassBase(), { ttlMs: (REMOTE_MIN + 5) * 60_000, max: STEP_HOSTS });
      if (!ssh) throw new Error('The servers for this step could not be prepared');
    }
  }
  const scope = act
    ? `The user may ask you to check or change things for this subtask. You may act with your subtask's access${servers.length ? ` on your servers only: ${servers.map(hostLine).join('; ')}` : ''}. ` +
      `Stay within the subtask's scope; commands that need approval wait for the user, as set by the team's rules. Report exactly what you ran and the results.`
    : `This is a read-only side conversation: do not change files or systems.`;
  const run = startRun({ cwd, artifactsKey: t.thread || t.id, workingFolder: t.workingFolder, workingDirectory: t.workingDirectory, agent, model: w.model, reasoningEffort: w.reasoningEffort, memory: t.memory, sessionKey: teamSessionKey(t), syncFrom: t.syncFrom || [],
    continueRun: last?.runId || s.runId, reuseWorkdir: false,
    title: `${act ? 'Request' : 'Question'} about ${s.id} · ${s.title}`.slice(0, 160), goal: String(question).trim(),
    context: `You are the worker who handled subtask ${s.id} "${s.title}" of a team task. The user is talking to you directly about that subtask. ` +
      `Answer from the work above and the project files.${s.status === 'running' ? ' Your subtask is still running in another process; answer from what you have so far.' : ''} ` +
      `${scope} The Lead of the team will see this exchange.\n\nTeam goal (orientation only): ${t.goal}`,
    access, accessCeiling: access, rules: t.rules.filter((r) => r !== 'ask'), workspaces: t.workspaces, constraints: t.constraints,
    sshInventory: servers.length ? servers : t.sshInventory, timeoutMin: t.timeoutMin,
    ...(ssh ? { ssh, timeoutMin: t.timeoutMin || REMOTE_MIN, scratchWorkdir: true } : {}),
    skills: mentionedSkills(question),
    team: t.id, lockWorkspace: t.lockWorkspace, workspaceTitle: t.title, teamStepId: s.id, workerIndex: s.worker, parentRunId: s.runId, stepChat: true, approvedFrom: t.id, [INTERNAL_APPROVAL]: true, from });
  addStepChat(cwd, t.id, { stepId: s.id, runId: run.id, question: String(question).trim().slice(0, 20_000), at: new Date().toISOString(), from, act: !!act });
  return run.id;
}

// Each reply starts a new round with the same roster, limits and prior results.
export function continueTeam(cwd, id, goal, from, requestId = null, settings = {}) {
  const t = readTeam(cwd, id);
  if (!t) throw new Error('Team not found');
  if (!END.includes(t.status)) throw new Error('Wait for the team to finish or stop it before continuing');
  if (listTeams(cwd, 100_000).some((x) => (x.thread || x.id) === (t.thread || t.id) && !END.includes(x.status))) throw new Error('This conversation already has an active run');
  const options = contextSettings({ ...t, ...settings });
  const turns = teamConversation(cwd, id);
  const sources = latestTurnResults(turns).slice(options.contextMode === 'recent' ? -options.historyTurns : 0);
  const contextSources = sources.map(t => t.id);
  const previous = turns.find(x => x.id === id), retained = new Set([id, ...(previous?.contextSources || [])]);
  const canResume = options.contextMode !== 'recent' && !previous?.outOfDate && contextSources.every(id => retained.has(id));
  const historyContext = teamHistoryContext(cwd, sources, options.contextMode === 'recent');
  const baseContext = settings.context ?? t.baseContext ?? t.context;
  // Skills apply to the turn that mentions them, not to every later turn.
  return startTeam({ ...t, ...settings, ...options, retryOf: null, previousLeadRun: canResume ? t.finalRun || t.planRun : null, historyContext, contextSources, skills: settings.skills || [], cwd, goal, requestId, title: t.title || turns[0]?.goal, from, continueTeam: id, thread: t.thread || t.id,
    context: baseContext, baseContext });
}

const leadRun = (cwd, t, extra) =>
  startRun({ cwd, artifactsKey: t.thread || t.id, contextMode: t.contextMode, historyTurns: t.historyTurns, fallbackContext: t.historyContext, workingFolder: t.workingFolder, workingDirectory: t.workingDirectory, lockWorkspace: t.lockWorkspace, workspaceTitle: t.title, agent: getAgent(t.lead.agent), model: t.lead.model, reasoningEffort: t.lead.reasoningEffort, memory: t.memory, sessionKey: teamSessionKey(t), syncFrom: t.syncFrom || [], skills: t.skills || [], role: 'lead', access: 'read', accessCeiling: 'read', teamAccess: t.access, team: t.id, approvedFrom: t.id, [INTERNAL_APPROVAL]: true, from: t.from, context: t.context, constraints: t.constraints, expected: t.expected, workspaces: t.workspaces, sshInventory: t.sshInventory, ...extra });

async function orchestrate(cwd, t, ctl) {
  // 1. Lead lập kế hoạch
  const plan = leadRun(cwd, t, { continueRun: t.previousLeadRun, title: `Plan: ${t.title || t.goal}`, goal: planPrompt(t), files: t.files, expected: PLAN_FORMAT });
  t.planRun = plan.id;
  save(cwd, t);
  const pm = await plan.done;
  if (ctl.pausing) throw new Error('Paused');
  if (ctl.cancelled) throw new Error('Cancelled');
  if (pm.status !== 'done') throw new Error(`Lead could not create a plan (${pm.status}). Check the "Plan" step log.`);
  const parsed = parsePlan(readRun(cwd, plan.id).output, t);
  t.summary = parsed.summary;
  t.steps = parsed.steps;
  event(t, 'handoff', `Lead created ${t.steps.length} steps`, { runId: plan.id });

  // 2. "Duyệt trước khi làm" (đặt ở task, hoặc ở agent của Lead hay của bất kỳ worker nào): dừng lại chờ người dùng duyệt kế hoạch
  const members = [t.lead, ...t.workers].map((m) => getAgent(m.agent)).filter(Boolean);
  if (t.rules.includes('ask') || members.some((a) => a.policy.rules.includes('ask'))) {
    await waitForPlanApproval(cwd, t, ctl);
  }
  await execute(cwd, t, ctl);
}

async function waitForPlanApproval(cwd, t, ctl) {
  t.status = 'awaiting';
  event(t, 'approval', 'Waiting for your plan approval');
  save(cwd, t);
  ctl.workspace?.release();
  ctl.workspace = null;
  await new Promise((resolve) => {
    ctl.approve = () => {
      if (!ctl.cancelled) ctl.workspace = reserveTeamWorkspace(cwd, t);
      resolve();
    };
  });
  if (ctl.cancelled) throw new Error('Cancelled');
}

const remote = (s) => (s.hosts || []).length > 0;
export function clash(a, b) {
  if (remote(a) && remote(b)) return a.hosts.some((h) => b.hosts.includes(h));
  if (remote(a) || remote(b)) return (remote(a) ? b : a).access !== 'read';
  return a.access !== 'read' || b.access !== 'read';
}

async function execute(cwd, t, ctl) {
  t.status = 'running';
  save(cwd, t);
  const byId = Object.fromEntries(t.steps.map((s) => [s.id, s]));
  const running = new Map();
  const rules = t.rules.filter((r) => r !== 'ask'); // việc duyệt đã diễn ra ở mức kế hoạch

  const launch = async (s) => {
    const w = t.workers[s.worker];
    const servers = (s.hosts || []).map((i) => t.hosts?.[i]).filter(Boolean);
    const deps = s.dependsOn
      .map((d) => byId[d])
      .filter((x) => x?.runId)
      .map((x) => `### Result of earlier subtask "${x.title}" (by ${describe(t.workers[x.worker])})\n${resultForAgents(readRun(cwd, x.runId)?.output).slice(0, 8000)}`);
    const context = [
      `You are one worker in a team. The team's overall goal (for orientation only — do just your own subtask):\n${t.goal}`,
      servers.length && `Your servers: ${servers.map(hostLine).join('; ')}. Other workers handle other servers at the same time — never touch a server that is not yours, and do not edit files in the local project. Report the result per server.`,
      t.context && `Background from the user:\n${t.context}`,
      t.historyContext,
      deps.length && deps.join('\n\n'),
      stepChatsText(cwd, t, 4000) && `The user's side questions to other workers in this turn (background; may contain corrections):\n${stepChatsText(cwd, t, 4000)}`,
    ].filter(Boolean).join('\n\n');
    // Mark the step as started before awaiting SSH preparation so the scheduler never launches it twice.
    s.status = 'running';
    try {
      const agent = getAgent(w.agent);
      if (!agent) throw new Error(`Agent no longer exists: "${w.agent}"`);
      const effective = resolvePolicy(agent.policy, { access: s.access, rules }, { maxAccess: s.access });
      if (ORDER.indexOf(effective.access) < ORDER.indexOf(s.access)) {
        throw new Error(`${agent.name} is locked to access level "${accessLabel(effective.access)}", below "${accessLabel(s.access)}" required by this step. Set agent access to "Follow task" or select a different worker.`);
      }
      // Each worker gets an SSH config with only its own servers; secrets stay behind the askpass token.
      const ssh = servers.length ? await prepareHosts(currentUser().id, servers, askpassBase(), { ttlMs: (REMOTE_MIN + 5) * 60_000, max: STEP_HOSTS }) : null;
      if (servers.length && !ssh) throw new Error('The servers for this step could not be prepared');
      if (ctl.cancelled || ctl.pausing) throw new Error(ctl.pausing ? 'Paused' : 'Cancelled');
      const dependsOnRuns = s.dependsOn.map((id) => byId[id]?.runId).filter(Boolean);
      // Resuming after a pause: the worker continues its own conversation instead of starting the subtask over.
      const resume = s.resumeFrom ? { continueRun: s.resumeFrom, reuseWorkdir: false, resumeOf: s.resumeFrom, goal: `${RESUME_GOAL}

Your subtask (unchanged):
${s.goal}` } : {};
      const run = startRun({ cwd, artifactsKey: t.thread || t.id, contextMode: t.contextMode, historyTurns: t.historyTurns, workingFolder: t.workingFolder, workingDirectory: t.workingDirectory, agent, model: w.model, reasoningEffort: w.reasoningEffort, memory: t.memory, sessionKey: teamSessionKey(t), syncFrom: t.syncFrom || [], skills: t.skills || [], title: s.title, goal: s.goal, context, files: [...new Set([...(t.files || []), ...(s.files || [])])], access: s.access, accessCeiling: s.access, rules, workspaces: t.workspaces, constraints: t.constraints, expected: t.expected, sshInventory: t.hosts?.length ? servers : t.sshInventory, timeoutMin: t.timeoutMin, team: t.id, teamStepId: s.id, workerIndex: s.worker, parentRunId: t.planRun, dependsOn: s.dependsOn, dependsOnRuns, approvedFrom: t.id, [INTERNAL_APPROVAL]: true, from: `Lead ${describe(t.lead)}`,
        lockWorkspace: t.lockWorkspace, workspaceTitle: t.title, ...(ssh ? { ssh, timeoutMin: t.timeoutMin || REMOTE_MIN, scratchWorkdir: true } : {}), ...resume });
      s.runId = run.id;
      delete s.resumeFrom;
      delete s.waitingFor;
      s.directoryOverlaps = run.meta.directoryOverlaps;
      s.status = 'running';
      s.ranAs = run.meta.policy.ranAs;
      s.startedAt = run.meta.startedAt;
      event(t, 'dispatch', `Lead → W${s.worker + 1}: ${s.title}`, { runId: run.id, stepId: s.id });
      running.set(s.id, run.done.then((m) => {
        // Paused by the user: the step waits to be resumed in this same turn.
        if (m.status === 'paused' || (ctl.pausing && m.status !== 'done')) {
          Object.assign(s, { status: 'paused', error: '', endedAt: m.endedAt || new Date().toISOString() });
          event(t, 'pause', `${s.title} paused`, { runId: run.id, stepId: s.id });
          running.delete(s.id); save(cwd, t); return;
        }
        s.status = m.status === 'done' ? 'done' : m.status === 'cancelled' ? 'cancelled' : 'failed';
        // Show why on the step (e.g. "Timed out waiting for approval: …").
        if (s.status !== 'done') s.error = m.error || (m.status === 'timeout' ? 'Timed out' : `Ended with ${m.status}`);
        s.ranAs = m.policy?.ranAs || s.access;
        s.endedAt = m.endedAt || new Date().toISOString();
        event(t, 'return', `W${s.worker + 1} → Lead: ${s.title}`, { runId: run.id, stepId: s.id, status: s.status });
        running.delete(s.id);
        save(cwd, t);
      }));
    } catch (e) {
      if (ctl.pausing && !ctl.cancelled) {
        Object.assign(s, { status: s.runId ? 'paused' : 'pending', error: '' });
        return;
      }
      s.status = 'failed';
      s.error = e.message;
      event(t, 'error', `${s.title}: ${e.message}`, { stepId: s.id });
      s.endedAt = new Date().toISOString();
    }
  };

  for (;;) {
    if (ctl.cancelled || ctl.pausing) break;
    for (const s of t.steps) {
      if (s.status === 'pending' && s.dependsOn.some((d) => ['failed', 'skipped', 'cancelled'].includes(byId[d].status))) {
        s.status = 'skipped';
        s.endedAt = new Date().toISOString();
      }
    }
    const ready = t.steps.filter((s) => s.status === 'pending' && s.dependsOn.every((d) => byId[d].status === 'done'));
    for (const s of ready) {
      if (running.size >= t.maxParallel || ctl.pausing) break;
      // Local readers overlap; a local writer is exclusive, including against readers. Server steps
      // overlap with each other when their servers are disjoint, and with local readers.
      if ([...running.keys()].some((id) => clash(byId[id], s))) continue;
      await launch(s);
    }
    save(cwd, t);
    if (!running.size) break;
    await Promise.race(running.values());
  }
  if (ctl.pausing && !ctl.cancelled) {
    // Let the stopped agents settle; steps not started yet simply stay pending for the resume.
    await Promise.allSettled(running.values());
    throw new Error('Paused');
  }
  if (ctl.cancelled) {
    await Promise.allSettled(running.values());
    for (const s of t.steps) if (s.status === 'pending') { s.status = 'cancelled'; s.endedAt = new Date().toISOString(); }
    throw new Error('Cancelled');
  }
  for (const s of t.steps) if (s.status === 'pending') {
    s.status = 'skipped'; // phụ thuộc vòng
    s.endedAt = new Date().toISOString();
  }

  // 3. Lead tổng hợp
  const finished = t.steps.filter((s) => s.status === 'done');
  if (!finished.length) {
    const firstError = t.steps.find((s) => s.error);
    throw new Error(`No steps completed${firstError ? `: ${firstError.id} — ${firstError.error}` : ', so there is nothing to synthesize.'}`);
  }
  t.status = 'synthesizing';
  event(t, 'synthesis', 'Lead is synthesizing worker results');
  save(cwd, t);
  const results = t.steps
    .map((s) => `### ${s.id} — ${s.title}\nWorker: ${describe(t.workers[s.worker])} · status: ${s.status}${s.error ? ` (${s.error})` : ''}\n\n${s.runId ? (resultForAgents(readRun(cwd, s.runId)?.output) || '(no output)').slice(0, 12_000) : '(not run)'}`)
    .join('\n\n---\n\n');
  const final = leadRun(cwd, t, {
    title: `Synthesis: ${t.title || t.goal}`,
    continueRun: t.previousSynthesisRun || t.planRun,
    parentRunId: t.planRun,
    dependsOnRuns: t.steps.map((s) => s.runId).filter(Boolean),
    goal:
      `The workers have finished. Integrate their results into the final answer for the user.\n\n## User's goal\n${t.goal}\n\n## Worker results\n${results}\n\n` +
      (stepChatsText(cwd, t) ? `## The user's side questions to workers during this turn\nThe user talked to some workers directly. Take these questions, answers and any corrections into account.\n${stepChatsText(cwd, t)}\n\n` : '') +
      `## What to produce\nThe final answer to the user's goal. Check the workers' results against each other and against the project files where it matters; ` +
      `point out disagreements, failed or skipped subtasks, and anything still left to do. Do not just paste the results together. ` +
      `Answer what the user asked, as long as that needs and no longer. Do not list the workers' commands again: each step's report already has them.`,
    expected: 'Use Markdown headings in the user\'s language for: work completed, files changed, validation, and open issues. Integrate results; clearly identify failed or skipped subtasks.',
  });
  t.finalRun = final.id;
  delete t.previousSynthesisRun;
  save(cwd, t);
  const fm = await final.done;
  if (ctl.pausing) throw new Error('Paused');
  if (ctl.cancelled) throw new Error('Cancelled');
  if (fm.status !== 'done') throw new Error(`Lead could not synthesize results (${fm.status}). Individual step results are still available.`);
  t.status = finished.length === t.steps.length ? 'done' : 'partial';
  event(t, 'complete', t.status === 'done' ? 'Team completed' : 'Team partially completed. Review the unfinished steps', { runId: final.id });
}

// Người dùng duyệt kế hoạch của Lead.
export function approveTeam(cwd, id) {
  const ctl = active.get(id);
  if (ctl?.approve && !ctl.cancelled) { ctl.approve(); ctl.approve = null; return; }
  // Tool đã khởi động lại trong lúc chờ duyệt: chạy tiếp từ kế hoạch đã lưu.
  const t = readTeam(cwd, id);
  if (!t || t.status !== 'awaiting') throw new Error('This team has no plan awaiting approval');
  if (active.has(id) || (t.ownerPid !== process.pid && pidAlive(t.ownerPid))) throw new Error('This team is being orchestrated by another process');
  launchTeam(cwd, t, execute);
}

// Reconcile durable run results. Interrupted steps require a fresh human approval;
// completed steps are retained and never repeated automatically.
export function recoverTeam(cwd, id) {
  const t = readTeam(cwd, id);
  if (!t || t.status !== 'lost' || t.host !== HOST) throw new Error('Only interrupted teams on this computer can be recovered');
  for (const rid of [t.planRun, t.finalRun, ...t.steps.map((s) => s.runId)].filter(Boolean)) {
    const meta = readRun(cwd, rid)?.meta;
    if (meta?.childPid && pidAlive(meta.childPid)) throw new Error('The previous agent is still running. Stop that process before recovering.');
  }
  if (!t.steps.length) {
    const plan = t.planRun && readRun(cwd, t.planRun);
    if (plan?.meta.status !== 'done') throw new Error('No complete plan is available. Create a new task using the previous goal.');
    Object.assign(t, parsePlan(plan.output, t));
  }
  for (const s of t.steps) {
    const meta = s.runId && readRun(cwd, s.runId)?.meta;
    if (meta?.status === 'done') { s.status = 'done'; s.reused = true; }
    else Object.assign(s, { status: 'pending', previousRun: s.runId, runId: null, error: '', startedAt: null, endedAt: null });
  }
  t.status = 'awaiting'; t.ownerPid = null; t.error = '';
  event(t, 'recovery', 'Results recovered. Awaiting approval before running the remaining steps');
  save(cwd, t);
  return t.id;
}

/** Pause a running team turn: its agents stop; the turn stays open to be resumed. */
export function pauseTeam(cwd, id) {
  const t = readTeam(cwd, id), ctl = active.get(id);
  if (!t || !ctl || !['planning', 'running', 'synthesizing'].includes(t.status)) throw new Error('Only a team that is working can be paused');
  ctl.pausing = true;
  for (const rid of [t.planRun, t.finalRun, ...(t.steps || []).filter((s) => s.status === 'running').map((s) => s.runId)]) if (rid) pauseRun(cwd, rid);
  return true;
}

// Gateway-only input: connection/workspace references have already been resolved
// and checked. This preflight is also called before pausing, so an unsupported
// topology change never interrupts the currently working team.
export function validateTeamResumeSettings(cwd, id, overrides = {}) {
  const t = readTeam(cwd, id);
  if (!t) throw new Error('Team not found');
  const fields = ['access', 'rules', 'lead', 'workers', 'workspaces', 'hosts', 'workingDirectory', 'workingFolder', 'lockWorkspace',
    'contextMode', 'historyTurns', 'memory', 'timeoutMin', 'context', 'files', 'constraints', 'expected', 'syncFrom', 'maxParallel', 'hostLoginSettings'];
  const next = Object.fromEntries(fields.filter(k => Object.hasOwn(overrides, k)).map(k => [k, structuredClone(overrides[k])]));
  const incompatible = what => { throw new Error(`${what} cannot change while applying settings to the current team turn. Save for the next turn instead.`); };
  if (overrides.lead) {
    next.lead = member(overrides.lead, 'Lead');
    if (next.lead.agent !== t.lead.agent) incompatible('Lead agent');
  }
  if (Object.hasOwn(overrides, 'workers')) {
    if (!Array.isArray(overrides.workers) || overrides.workers.length !== t.workers.length) incompatible('Worker count');
    next.workers = overrides.workers.map((w, i) => member(w, `Worker ${i + 1}`));
    if (next.workers.some((w, i) => w.agent !== t.workers[i].agent)) incompatible('Worker agents');
  }
  const serverScope = hosts => (hosts || []).map(h => [h.name || '', h.host, h.user || '', String(h.port || ''), h.credentialId || '']);
  if (Object.hasOwn(overrides, 'hosts') && JSON.stringify(serverScope(overrides.hosts)) !== JSON.stringify(serverScope(t.hosts))) incompatible('Servers or SSH logins');
  if (Object.hasOwn(overrides, 'workingDirectory') && path.resolve(overrides.workingDirectory || cwd) !== path.resolve(t.workingDirectory || cwd) ||
      Object.hasOwn(overrides, 'workingFolder') && (overrides.workingFolder || '') !== (t.workingFolder || '')) incompatible('Working folder');
  if (Object.hasOwn(overrides, 'workflow') && (overrides.workflow || 'custom') !== t.workflow) incompatible('Workflow');
  if (overrides.isolate) incompatible('Isolated branch');
  if (Object.hasOwn(overrides, 'access') || Object.hasOwn(overrides, 'rules')) {
    const policy = cleanPolicy({ access: overrides.access ?? t.access, rules: overrides.rules ?? t.rules });
    if (!policy.access) throw new Error('Invalid team access');
    next.access = policy.access; next.rules = policy.rules;
  }
  if (Object.hasOwn(overrides, 'contextMode') || Object.hasOwn(overrides, 'historyTurns')) Object.assign(next, contextSettings({ ...t, ...next }));
  if (Object.hasOwn(overrides, 'maxParallel')) next.maxParallel = Math.min(6, Math.max(1, Number(overrides.maxParallel) || 3));
  if (Object.hasOwn(overrides, 'syncFrom')) next.syncFrom = cleanSessionKeys(overrides.syncFrom);
  const candidate = { ...t, ...next };
  if (candidate.hosts?.length && candidate.access !== 'full') throw new Error('A team that works on servers needs Full access');
  const workdir = candidate.workingDirectory || cwd;
  const leadAgent = getAgent(candidate.lead.agent);
  if (!leadAgent) throw new Error('The Lead agent is no longer available');
  const leadPolicy = resolvePolicy(leadAgent.policy, { access: 'read', rules: candidate.rules }, { maxAccess: 'read' });
  validateRunAdapter(leadAgent, { access: 'read', rules: leadPolicy.rules, reasoningEffort: candidate.lead.reasoningEffort, workingDirectory: workdir });
  for (const s of candidate.steps || []) if (['pending', 'paused', 'running'].includes(s.status)) {
    const worker = candidate.workers[s.worker], agent = worker && getAgent(worker.agent);
    if (!agent) throw new Error('A planned worker is no longer available');
    const access = stepAccess(s.requestedAccess || s.access, candidate);
    const effective = resolvePolicy(agent.policy, { access, rules: candidate.rules }, { maxAccess: access });
    if (ORDER.indexOf(effective.access) < ORDER.indexOf(access)) throw new Error(`${agent.name} is locked below the access required by ${s.id}. Change the agent access before applying.`);
    validateRunAdapter(agent, { access: effective.access, rules: effective.rules, reasoningEffort: worker.reasoningEffort, workingDirectory: s.hosts?.length ? undefined : workdir });
  }
  // No plan exists yet: validate every potential worker against the new ceiling
  // rather than discover a missing binary or approval adapter after replanning.
  if (!candidate.steps?.length) for (const worker of candidate.workers) {
    const agent = getAgent(worker.agent);
    if (!agent) throw new Error('A planned worker is no longer available');
    const policy = resolvePolicy(agent.policy, { access: candidate.access, rules: candidate.rules }, { maxAccess: candidate.access });
    validateRunAdapter(agent, { access: policy.access, rules: policy.rules, reasoningEffort: worker.reasoningEffort, workingDirectory: candidate.hosts?.length ? undefined : workdir });
  }
  return next;
}

/**
 * Resume a paused turn where it stopped: finished steps are kept, paused steps continue their own worker
 * conversation, steps not started run as planned; a pause during planning or synthesis repeats that phase.
 */
export function resumeTeam(cwd, id, from = 'you', settingsOverrides) {
  const t = readTeam(cwd, id);
  if (!t || t.status !== 'paused') throw new Error('This team is not paused');
  if (active.has(id)) throw new Error('This team is already being resumed');
  const applying = settingsOverrides !== undefined;
  if (applying) {
    const next = validateTeamResumeSettings(cwd, id, settingsOverrides);
    if (!t.steps?.length && t.planRun) next.previousLeadRun = t.planRun;
    if (t.steps?.length && t.finalRun) next.previousSynthesisRun = t.finalRun;
    Object.assign(t, next);
    if (Object.hasOwn(next, 'context')) t.baseContext = next.context;
    for (const s of t.steps || []) if (['pending', 'paused'].includes(s.status)) s.access = stepAccess(s.requestedAccess || s.access, t);
    event(t, 'settings', `Current turn settings applied by ${from}`);
  }
  for (const s of t.steps || []) if (s.status === 'paused') Object.assign(s, { status: 'pending', resumeFrom: s.runId, previousRun: s.runId, error: '', endedAt: null });
  Object.assign(t, { status: t.steps?.length ? 'running' : 'planning', error: '', endedAt: null, finalRun: t.steps?.length ? null : t.finalRun });
  event(t, 'resume', `Resumed by ${from}`);
  const needsApproval = applying && (t.rules.includes('ask') || [t.lead, ...t.workers].some(m => getAgent(m.agent)?.policy.rules.includes('ask')));
  const continueSteps = needsApproval ? async (cwd, t, ctl) => { await waitForPlanApproval(cwd, t, ctl); await execute(cwd, t, ctl); } : execute;
  launchTeam(cwd, t, t.steps?.length ? continueSteps : orchestrate);
  return t.id;
}

export function cancelTeam(cwd, id) {
  const t = readTeam(cwd, id);
  if (!t || END.includes(t.status)) return false;
  const ctl = active.get(id);
  if (ctl) {
    ctl.cancelled = true;
    ctl.approve?.();
  } else {
    t.status = 'cancelled';
    t.endedAt = new Date().toISOString();
    save(cwd, t);
  }
  for (const rid of [t.planRun, t.finalRun, ...t.steps.map((s) => s.runId)]) if (rid) cancelRun(cwd, rid);
  return true;
}
