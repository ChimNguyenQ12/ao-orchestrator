// Shared application service for local HTTP and messaging adapters.
// Transport input is allow-listed here; internal approval/role/paths never come
// from a spread of an HTTP body or Telegram update.
import path from 'node:path';
import { createHash } from 'node:crypto';
import { getAgent, cleanModel } from './agents.js';
import { currentUser } from './auth.js';
import { cleanPolicy, resolvePolicy } from './policy.js';
import { startRun, readRun, readMeta, listRuns, cancelRun, pauseRun, RESUME_GOAL, approveRun, runsDir, validateRunAdapter } from './runner.js';
import { startTeam, readTeam, listTeams, cancelTeam, approveTeam, continueTeam, recoverTeam, retryTeamStep, retryTeamTurn, stopTeamStep, setTeamBaseUrl, pauseTeam, resumeTeam, validateTeamResumeSettings, teamIsActive } from './team.js';
import { resolveWorkspaces, resolveWorkingFolder } from './workspace.js';
import { prepareHosts, checkHosts, MAX_TASK_HOSTS } from './vault.js';
import { readFollowups, queueFollowup, updateFollowup, cancelFollowup } from './followups.js';
import { acquireLease, readJson, atomicJson } from './storage.js';
import { createSshHostStore } from './ssh-hosts.js';
import { createSshSessionAgents } from './ssh-session-agents.js';
import { createTaskTrash } from './task-trash.js';
import { cleanSessionKeys } from './session-keys.js';
import { cleanSkillIds, mentionedSkills } from './skills.js';
import { reasoningArgument } from './reasoning.js';
import { contextSettings } from './conversation-context.js';

const END = ['done', 'partial', 'failed', 'timeout', 'cancelled', 'lost'];
const FIELDS = ['goal', 'title', 'context', 'files', 'constraints', 'expected', 'model', 'reasoningEffort', 'access', 'rules', 'isolate', 'workingFolder', 'lockWorkspace', 'continueRun', 'memory', 'timeoutMin', 'syncFrom', 'skills', 'contextMode', 'historyTurns'];
function taskInput(input = {}) {
  const out = Object.fromEntries(FIELDS.filter((key) => Object.hasOwn(input, key)).map((key) => [key, input[key]]));
  Object.assign(out, contextSettings(input));
  // UI inheritance metadata contains references only; runtime hosts are still checked separately.
  if (Object.hasOwn(input, 'hostLoginSettings')) out.hostLoginSettings = null;
  if (input.hostLoginSettings != null) {
    const logins = input.hostLoginSettings;
    const ref = value => typeof value === 'string' && value.length <= 160 && !/[\r\n\0]/.test(value);
    if (!logins || !ref(logins.defaultCredentialId) || !Array.isArray(logins.hosts) || logins.hosts.length > 32 ||
      logins.hosts.length !== (input.hosts || []).length || logins.hosts.some((h, i) => !h || !ref(h.credentialId) || !ref(h.user) ||
        (h.credentialId || logins.defaultCredentialId) !== (input.hosts[i]?.credentialId || ''))) throw new Error('Invalid host login settings');
    out.hostLoginSettings = { defaultCredentialId: logins.defaultCredentialId, hosts: logins.hosts.map(h => ({ credentialId: h.credentialId, user: h.user })) };
  }
  if (typeof out.goal !== 'string' || !out.goal.trim() || out.goal.length > 20_000) throw new Error('Goal must contain 1 to 20,000 characters');
  for (const key of ['title', 'context', 'constraints', 'expected']) if (out[key] !== undefined && (typeof out[key] !== 'string' || out[key].length > 100_000)) throw new Error(`${key} is invalid`);
  if (out.files !== undefined && (!Array.isArray(out.files) || out.files.length > 100 || out.files.some((x) => typeof x !== 'string'))) throw new Error('Invalid file list');
  if (out.workingFolder !== undefined && (typeof out.workingFolder !== 'string' || out.workingFolder.length > 160)) throw new Error('Invalid working folder');
  if (out.lockWorkspace !== undefined && typeof out.lockWorkspace !== 'boolean') throw new Error('Lock working folder must be on or off');
  out.lockWorkspace ??= false;
  if (out.timeoutMin !== undefined && (!Number.isFinite(out.timeoutMin) || out.timeoutMin < 0.05 || out.timeoutMin > 120)) throw new Error('Runtime must be between 0.05 and 120 minutes');
  out.access = cleanPolicy({ access: out.access || (input.mode === 'write' ? 'write' : 'read') }).access || 'read';
  // Task cũ được chọn đọc trước: chỉ nhận khoá bản ghi hợp lệ, tối đa 5.
  if (out.syncFrom !== undefined) out.syncFrom = cleanSessionKeys(out.syncFrom);
  // Skills: the ones picked in the UI plus every @skill written in the message (works from Telegram and MCP too).
  out.skills = cleanSkillIds([...(Array.isArray(out.skills) ? out.skills : []), ...mentionedSkills(out.goal)]);
  return out;
}

export function createGateway({ cwd, baseUrl = () => '', autoDrain = true, sshInventory = (uid) => createSshHostStore().load(uid).hosts, resolveSshSession }) {
  cwd = path.resolve(cwd);
  const lease = acquireLease(path.join(path.dirname(runsDir(cwd)), 'gateway.lock'), 'Project gateway');
  setTeamBaseUrl(baseUrl);
  let closed = false, draining = false;
  const sessionAgents = createSshSessionAgents({ cwd, baseUrl, resolveSession: resolveSshSession });
  const taskTrash = createTaskTrash(cwd);
  const requireTask = (target) => { if (target?.sshSession) throw new Error('Continue or approve this agent from its SSH session panel'); };
  const get = (kind, id) => { const target = kind === 'teams' ? readTeam(cwd, id) : kind === 'runs' ? readMeta(cwd, id) : null; return target && !taskTrash.isDeleted(kind, target) ? target : null; };
  const all = (kind) => kind === 'teams' ? listTeams(cwd, 100_000) : listRuns(cwd, 100_000);
  const latest = (kind, thread) => taskTrash.filter(kind, all(kind).filter((x) => (x.thread || x.id) === thread)).sort((a,b) => b.startedAt.localeCompare(a.startedAt))[0];
  const busy = (kind, target) => kind === 'teams' ? !END.includes(target.status) : target.status === 'running' || target.awaitingApproval && !target.approvedRun && target.status === 'done';
  const settingsFile = path.join(path.dirname(runsDir(cwd)), 'conversation-settings.json');
  const applying = new Map();
  const threadKey = (kind, target) => `${currentUser().id}:${kind}:${target.thread || target.id}`;
  function assertNotApplying(kind, id) {
    const target = get(kind, id);
    if (target && applying.has(threadKey(kind, target))) throw new Error('Settings are being applied to this conversation. Wait for it to finish.');
  }
  function settingsTarget(kind, id) {
    const target = get(kind, id);
    if (!target) throw new Error('Task not found');
    requireTask(target);
    return latest(kind, target.thread || target.id) || target;
  }
  function settings(kind, id) {
    const t = settingsTarget(kind, id);
    const seed = kind === 'teams'
      ? { context: t.baseContext ?? t.context, files: t.files, constraints: t.constraints || '', expected: t.expected || '', lead: t.lead, workers: t.workers,
          access: t.access, rules: t.rules, workingFolder: t.workingFolder || '', lockWorkspace: t.lockWorkspace === true, maxParallel: t.maxParallel, workflow: t.workflow, syncFrom: t.syncFrom || [], workspaces: t.workspaces, hosts: t.hosts, memory: t.memory, timeoutMin: t.timeoutMin }
      : { ...t.request, lockWorkspace: t.request?.lockWorkspace === true, agent: t.agent, model: t.model, access: t.policy?.access || 'read', rules: t.policy?.rules || [], hosts: t.hosts ?? t.ssh?.hosts ?? [] };
    return { ...contextSettings(t), ...(t.hostLoginSettings ? { hostLoginSettings: t.hostLoginSettings } : {}), ...seed, ...readJson(settingsFile, {})[`${kind}:${t.thread || t.id}`], mode: kind === 'teams' ? 'team' : 'single' };
  }
  async function validateSettings(kind, id, input) {
    const t = settingsTarget(kind, id), merged = { ...settings(kind, id), ...input };
    if (Object.hasOwn(input, 'hosts') && !Object.hasOwn(input, 'hostLoginSettings')) merged.hostLoginSettings = null;
    const { goal, continueRun, title, skills, ...clean } = taskInput({ ...merged, goal: 'Validate conversation settings' });
    const member = (m) => {
      if (!getAgent(m?.agent)) throw new Error('Select a valid agent');
      if (m.model && !cleanModel(m.model)) throw new Error('Invalid model name');
      reasoningArgument(getAgent(m.agent), m.reasoningEffort);
      return { agent: m.agent, model: cleanModel(m.model) || '', ...(m.reasoningEffort !== undefined ? { reasoningEffort: m.reasoningEffort } : {}) };
    };
    const next = { ...clean, rules: cleanPolicy(clean).rules, isolate: !!clean.isolate, memory: clean.memory !== false,
      hosts: await checkHosts(currentUser().id, merged.hosts || [], { max: MAX_TASK_HOSTS }),
      workspaces: [...new Map(resolveWorkspaces(merged.workspaces, { canWrite: true }).map(({ id, write }) => [id, { id, write }])).values()] };
    if (next.hosts.length && next.access !== 'full') throw new Error('SSH tasks require Full access');
    resolveWorkingFolder(next.workingFolder, resolveWorkspaces(next.workspaces, { canWrite: true }), { write: next.access !== 'read' });
    if (next.hosts.length && next.workingFolder) throw new Error('A local working folder cannot be combined with SSH servers');
    if (next.hosts.length && next.lockWorkspace) throw new Error('Working folder locks apply to local tasks');
    if (kind === 'teams') {
      next.lead = member(merged.lead);
      if (!Array.isArray(merged.workers) || !merged.workers.length || merged.workers.length > 6) throw new Error('Select 1 to 6 workers');
      next.workers = merged.workers.map(member);
      next.maxParallel = Math.min(6, Math.max(1, Number(merged.maxParallel) || 3));
      next.workflow = ['code-review', 'analysis'].includes(merged.workflow) ? merged.workflow : 'custom';
    } else Object.assign(next, member({ agent: merged.agent, model: merged.model, reasoningEffort: merged.reasoningEffort }));
    if (!get(kind, t.id)) throw new Error('Task not found');
    return { target: t, next };
  }
  function persistSettings(kind, target, next) {
    const allSettings = readJson(settingsFile, {});
    allSettings[`${kind}:${target.thread || target.id}`] = next;
    atomicJson(settingsFile, allSettings);
  }
  async function saveSettings(kind, id, input) {
    assertNotApplying(kind, id);
    const { target, next } = await validateSettings(kind, id, input);
    assertNotApplying(kind, id);
    persistSettings(kind, target, next);
    return settings(kind, id);
  }
  async function applySettings(kind, id, input, from = currentUser().name) {
    if (closed) throw new Error('Gateway has stopped');
    const original = settingsTarget(kind, id);
    if (kind === 'runs' && original.team) throw new Error('Apply settings from the parent team, not an individual worker');
    const key = threadKey(kind, original);
    assertNotApplying(kind, id);
    const operation = { cancelled: false };
    applying.set(key, operation);
    let saved = false;
    try {
      const { target, next } = await validateSettings(kind, original.id, input);
      let current = settingsTarget(kind, target.id);
      if (current.id !== target.id) throw new Error('The active turn changed. Open Settings again before applying.');
      const canApply = t => kind === 'teams' ? ['planning', 'running', 'synthesizing', 'paused'].includes(t.status) : ['running', 'paused'].includes(t.status);
      const awaiting = t => kind === 'teams' ? t.status === 'awaiting' : t.awaitingApproval && !t.approvedRun && t.status === 'done';
      if (awaiting(current)) throw new Error('This task is awaiting plan approval. Save for the next turn or review its plan first.');
      if (!canApply(current)) {
        persistSettings(kind, target, next);
        return { id: current.id, applied: false, settings: settings(kind, current.id) };
      }
      // The entire configuration is validated before stopping a live process.
      const opts = taskInput({ ...next, goal: kind === 'teams' ? target.goal : RESUME_GOAL, skills: target.request?.skills || target.skills || [] });
      if (kind === 'runs') {
        let source = target;
        const seen = new Set();
        while (source.resumeOf && !seen.has(source.id)) {
          seen.add(source.id);
          const previous = get('runs', source.resumeOf);
          if (!previous) break;
          source = previous;
        }
        // Recent-history mode may retain only another continuation message.
        // Always carry the real question independently of that history window.
        const originalGoal = source.request?.goal || source.goal;
        opts.context = [opts.context, `## Original request for this turn\n${originalGoal}`].filter(Boolean).join('\n\n');
      }
      const workspaces = resolveWorkspaces(next.workspaces, { canWrite: opts.access !== 'read' });
      const workingDirectory = resolveWorkingFolder(opts.workingFolder, workspaces, { write: opts.access !== 'read' });
      const hosts = next.hosts || [];
      let teamSettings, agent, ssh;
      if (kind === 'teams') {
        teamSettings = { ...opts, lead: next.lead, workers: next.workers, hosts, workspaces, workingDirectory,
          maxParallel: next.maxParallel, workflow: next.workflow, hostLoginSettings: next.hostLoginSettings };
        if (canApply(current)) teamSettings = validateTeamResumeSettings(cwd, current.id, teamSettings);
      } else {
        agent = getAgent(next.agent);
        const policy = resolvePolicy(agent.policy, opts, { maxAccess: opts.access });
        if (hosts.length && policy.access !== 'full') throw new Error('SSH tasks require Full access');
        validateRunAdapter(agent, { access: policy.access, rules: policy.rules, reasoningEffort: opts.reasoningEffort, workingDirectory: hosts.length ? undefined : workingDirectory });
        ssh = hosts.length ? await prepareHosts(currentUser().id, hosts, baseUrl(), { ttlMs: ((opts.timeoutMin || 20) + 5) * 60_000 }) : null;
        if (hosts.length && !ssh) throw new Error('An SSH connection is required to continue');
      }
      if (closed || operation.cancelled) throw new Error('Applying settings was cancelled');
      current = settingsTarget(kind, target.id);
      if (current.id !== target.id) throw new Error('The active turn changed. Open Settings again before applying.');
      if (awaiting(current)) throw new Error('This task is awaiting plan approval. Review its plan first.');
      persistSettings(kind, target, next); saved = true;
      if (!canApply(current)) return { id: current.id, applied: false, settings: settings(kind, current.id) };
      if (current.status !== 'paused') {
        if (kind === 'teams') pauseTeam(cwd, current.id); else pauseRun(cwd, current.id);
      }
      const deadline = Date.now() + 30_000;
      while (true) {
        if (closed || operation.cancelled) throw new Error('Applying settings was cancelled; the task was not resumed');
        current = get(kind, target.id);
        if (!current) throw new Error('Task no longer exists; it was not resumed');
        if (current.status === 'paused' && (kind !== 'teams' || !teamIsActive(current.id))) break;
        if (!canApply(current) && (kind !== 'teams' || !teamIsActive(current.id))) return { id: current.id, applied: false, settings: settings(kind, current.id) };
        if (Date.now() >= deadline) throw new Error('Timed out waiting for the agent to stop. No replacement agent was started. Apply again once the task is Paused.');
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      let resultId;
      if (kind === 'teams') resultId = resumeTeam(cwd, current.id, from, teamSettings);
      else resultId = startRun({ ...opts, agent, cwd, from, hosts, ssh, workspaces, workingDirectory, sshInventory: inventory(),
        title: current.goal, accessCeiling: opts.access, continueRun: current.id, resumeOf: current.id,
        reuseWorkdir: opts.isolate === !!current.request?.isolate && (opts.workingFolder || '') === (current.request?.workingFolder || '') && workingDirectory === (current.workingDirectory || cwd) }).id;
      return { id: resultId, applied: true, settings: settings(kind, resultId) };
    } catch (error) {
      if (saved) error.message = `Settings saved. ${error.message}`;
      throw error;
    } finally { applying.delete(key); }
  }
  // Retry keeps the original question, but explicit settings saved for this
  // conversation must also govern retries. Never take runtime grants from a
  // retry request body, and revalidate workspace/server references before use.
  async function retrySettings(id) {
    const target = get('teams', id);
    if (!target) throw new Error('Task not found');
    const saved = readJson(settingsFile, {})[`teams:${target.thread || target.id}`];
    if (!saved) return {};
    const opts = taskInput({ ...saved, goal: target.goal });
    const hosts = await checkHosts(currentUser().id, saved.hosts || [], { max: MAX_TASK_HOSTS });
    const workspaces = resolveWorkspaces(saved.workspaces, { canWrite: opts.access !== 'read' });
    const workingDirectory = resolveWorkingFolder(opts.workingFolder, workspaces, { write: opts.access !== 'read' });
    if (hosts.length && opts.access !== 'full') throw new Error('SSH tasks require Full access');
    if (hosts.length && (opts.workingFolder || opts.lockWorkspace)) throw new Error('A local working folder or lock cannot be combined with SSH servers');
    if (!get('teams', id)) throw new Error('Task not found');
    return { access: opts.access, rules: cleanPolicy(opts).rules, workspaces, hosts, workingDirectory,
      hostLoginSettings: opts.hostLoginSettings,
      workingFolder: opts.workingFolder || '', lockWorkspace: opts.lockWorkspace,
      memory: opts.memory !== false, timeoutMin: opts.timeoutMin, ...contextSettings(saved) };
  }
  // Only connection metadata enters handoffs. Credentials and terminal sessions stay in the app.
  const inventory = () => sshInventory(currentUser().id).map(({ name, host, user, port, label }) => ({ name, host, user, port, label }));

  async function start(kind, input, from = currentUser().name, requestId = null) {
    if (closed) throw new Error('Gateway has stopped');
    if (requestId) {
      const existing = all(kind).find((x) => x.requestId === requestId);
      if (existing) return existing.id;
    }
    const opts = taskInput(input);
    const workspaces = resolveWorkspaces(input.workspaces, { canWrite: opts.access !== 'read' });
    opts.workingDirectory = resolveWorkingFolder(opts.workingFolder, workspaces, { write: opts.access !== 'read' });
    if (opts.workingFolder && input.hosts?.length) throw new Error('A local working folder cannot be combined with SSH servers');
    if (opts.lockWorkspace && input.hosts?.length) throw new Error('Working folder locks apply to local tasks');
    if (opts.continueRun && taskTrash.isDeleted('runs', opts.continueRun)) throw new Error('Restore the deleted conversation before continuing');
    if (opts.continueRun) { assertNotApplying('runs', opts.continueRun); requireTask(readMeta(cwd, opts.continueRun)); }
    if (kind === 'teams') {
      // Servers for the whole team: validated here (host format, saved logins); each step gets its own subset.
      const hosts = input.hosts === undefined ? [] : await checkHosts(currentUser().id, input.hosts);
      if (hosts.length && opts.access !== 'full') throw new Error('A team that works on servers needs Full access');
      return startTeam({ ...opts, cwd, from, requestId, hosts, sshInventory: inventory(),
        lead: input.lead, workers: input.workers, maxParallel: input.maxParallel,
        workflow: input.workflow, workspaces });
    }
    if (kind !== 'runs') throw new Error('Invalid job type');
    const agent = getAgent(input.agent);
    if (!agent) throw new Error('Select a valid agent');
    const policy = resolvePolicy(agent.policy, opts, { maxAccess: opts.access });
    const hosts = input.hosts === undefined ? [] : await checkHosts(currentUser().id, input.hosts, { max: MAX_TASK_HOSTS });
    let ssh = null;
    if (hosts.length) {
      if (policy.access !== 'full') throw new Error('SSH tasks require Full access');
      ssh = await prepareHosts(currentUser().id, hosts, baseUrl(), { ttlMs: ((opts.timeoutMin || 20) + 5) * 60_000 });
      if (!ssh) throw new Error('SSH host not recognized');
    }
    // Recheck after awaited preparation before any side effect.
    if (requestId) { const existing = all(kind).find((x) => x.requestId === requestId); if (existing) return existing.id; }
    if (opts.continueRun && taskTrash.isDeleted('runs', opts.continueRun)) throw new Error('Restore the deleted conversation before continuing');
    if (opts.continueRun) assertNotApplying('runs', opts.continueRun);
    return startRun({ ...opts, agent, cwd, from, requestId, ssh, hosts, sshInventory: inventory(), accessCeiling: opts.access,
      workspaces: resolveWorkspaces(input.workspaces, { canWrite: policy.access !== 'read' }) }).id;
  }

  async function reply(kind, id, goal, from = currentUser().name, requestId = null, extra = {}) {
    assertNotApplying(kind, id);
    if (requestId) { const existing = all(kind).find((x) => x.requestId === requestId); if (existing) return existing.id; }
    let target = get(kind, id);
    if (!target) throw new Error('Task not found');
    requireTask(target);
    if (busy(kind, target) || busy(kind, latest(kind, target.thread || target.id))) throw new Error('Conversation is running or awaiting approval');
    target = settingsTarget(kind, id); id = target.id;
    // A follow-up uses only the skills it mentions itself; earlier turns' skills do not carry over.
    const config = settings(kind, id), opts = taskInput({ ...config, skills: [], goal });
    const workspaces = resolveWorkspaces(config.workspaces, { canWrite: opts.access !== 'read' });
    opts.workingDirectory = resolveWorkingFolder(opts.workingFolder, workspaces, { write: opts.access !== 'read' });
    const hosts = await checkHosts(currentUser().id, config.hosts || [], { max: MAX_TASK_HOSTS });
    assertNotApplying(kind, id);
    if (!get(kind, id)) throw new Error('Task not found');
    if (hosts.length && opts.access !== 'full') throw new Error('SSH tasks require Full access');
    if (hosts.length && opts.workingFolder) throw new Error('A local working folder cannot be combined with SSH servers');
    if (hosts.length && opts.lockWorkspace) throw new Error('Working folder locks apply to local tasks');
    if (kind === 'teams') return continueTeam(cwd, id, opts.goal, from, requestId, { ...opts, hosts, workspaces, lead: config.lead, workers: config.workers,
      workflow: config.workflow, maxParallel: config.maxParallel, sshInventory: inventory() });
    const agent = getAgent(config.agent);
    if (!agent) throw new Error('Agent does not exist');
    const access = opts.access;
    const policy = resolvePolicy(agent.policy, opts, { maxAccess: access });
    if (hosts.length && policy.access !== 'full') throw new Error('SSH tasks require Full access');
    const ssh = hosts.length ? await prepareHosts(currentUser().id, hosts, baseUrl(), { ttlMs: ((opts.timeoutMin || 20) + 5) * 60_000 }) : null;
    if (hosts.length && !ssh) throw new Error('An SSH connection is required to continue');
    assertNotApplying(kind, id);
    if (!get(kind, id)) throw new Error('Task not found');
    if (busy(kind, latest(kind, target.thread || target.id))) throw new Error('Conversation is running');
    return startRun({ ...opts, agent, cwd, from, requestId, ssh, hosts, workspaces, sshInventory: inventory(),
      reuseWorkdir: opts.isolate === !!target.request?.isolate && (opts.workingFolder || '') === (target.request?.workingFolder || '') && (opts.workingDirectory || cwd) === (target.workingDirectory || cwd), accessCeiling: access, continueRun: id, ...(extra.resumeOf ? { resumeOf: extra.resumeOf } : {}) }).id;
  }

  function snapshot(kind, id) {
    const target = get(kind, id);
    if (!target) throw new Error('Task not found');
    const run = kind === 'runs' ? readRun(cwd, id, { logTail: 0 }) : target.finalRun ? readRun(cwd, target.finalRun, { logTail: 0 }) : null;
    const awaiting = kind === 'teams' ? target.status === 'awaiting' : target.status === 'done' && target.awaitingApproval && !target.approvedRun;
    const plan = kind === 'teams' ? (target.planRun && readRun(cwd, target.planRun, { logTail: 0 })?.output || '') : run?.output || '';
    const fingerprint = createHash('sha256').update(JSON.stringify(kind === 'teams'
      ? { goal: target.goal, access: target.access, rules: target.rules, steps: target.steps, lead: target.lead, workers: target.workers, workspaces: target.workspaces, plan,
          ...(target.lockWorkspace ? { lockWorkspace: true, workingDirectory: target.workingDirectory || cwd } : {}) }
      : { goal: target.goal, request: target.request, policy: target.policy, plan })).digest('hex');
    return { kind, id, thread: target.thread || id, status: target.status, awaiting, fingerprint,
      goal: target.goal, output: run?.output || '', plan, error: target.error || '', target };
  }
  async function approve(kind, id, fingerprint) {
    assertNotApplying(kind, id);
    const s = snapshot(kind, id);
    requireTask(s.target);
    if (!s.awaiting || (fingerprint && s.fingerprint !== fingerprint)) throw new Error('Plan has changed or is no longer awaiting approval');
    if (kind === 'teams') { approveTeam(cwd, id); return id; }
    // Approval executes this plan's settings, even if next-turn settings have since changed.
    const hosts = await checkHosts(currentUser().id, s.target.hosts ?? s.target.ssh?.hosts ?? [], { max: MAX_TASK_HOSTS });
    const ssh = hosts.length ? await prepareHosts(currentUser().id, hosts, baseUrl(), { ttlMs: ((s.target.request?.timeoutMin || 20) + 5) * 60_000 }) : null;
    assertNotApplying(kind, id);
    if (!get(kind, id)) throw new Error('Task not found');
    return approveRun(cwd, id, getAgent(s.target.agent), { hosts, ssh, sshInventory: inventory() }).id;
  }
  function queue(kind, id, goal, from, requestId) {
    const target = get(kind, id);
    if (!target) throw new Error('Task not found');
    requireTask(target);
    const old = requestId && readFollowups(cwd).find((x) => x.requestId === requestId);
    return old || queueFollowup(cwd, { kind, target: id, thread: target.thread || id, goal, from, requestId });
  }
  async function drain() {
    if (closed || draining) return;
    draining = true;
    try {
      const waiting = new Set();
      for (const item of readFollowups(cwd).filter((x) => ['pending', 'sending'].includes(x.status))) {
        const thread = `${item.kind}:${item.thread}`;
        if (waiting.has(thread)) continue;
        if (item.status === 'pending' && Date.now() - Date.parse(item.createdAt) < 300) continue;
        const requestId = `queue:${item.id}`;
        const existing = all(item.kind).find((x) => x.requestId === requestId);
        if (existing) { updateFollowup(cwd, item.id, { status: 'started', result: existing.id }); continue; }
        if (item.status === 'sending') { updateFollowup(cwd, item.id, { status: 'failed', error: 'Sending was interrupted. Check the history before retrying.' }); continue; }
        const target = latest(item.kind, item.thread);
        if (!target) { updateFollowup(cwd, item.id, { status: 'failed', error: 'Original job no longer exists' }); continue; }
        if (applying.has(threadKey(item.kind, target))) continue;
        if (busy(item.kind, target)) continue;
        if (!['done', 'partial'].includes(target.status)) { updateFollowup(cwd, item.id, { status: 'failed', error: 'The previous turn failed or was interrupted. Check it before continuing.' }); continue; }
        updateFollowup(cwd, item.id, { status: 'sending' });
        try {
          const id = await reply(item.kind, target.id, item.goal, item.from, requestId);
          updateFollowup(cwd, item.id, { status: 'started', result: id, error: '', appliedAt: new Date().toISOString() });
        } catch (e) {
          if (e.code === 'AO_WORKSPACE_BUSY') {
            waiting.add(thread);
            updateFollowup(cwd, item.id, { status: 'pending', error: e.message });
          } else updateFollowup(cwd, item.id, { status: 'failed', error: e.message });
        }
      }
    } finally { draining = false; }
  }
  const timer = autoDrain ? setInterval(() => drain().catch(() => {}), 500) : null;
  timer?.unref();
  return { cwd, start, reply, snapshot, approve, queue, drain, latest, settings, saveSettings, applySettings,
    setUiPort(port) { lease.update({ port }); },
    isDeleted: taskTrash.isDeleted, visibleTasks: taskTrash.filter, deletedTasks: taskTrash.list,
    deleteTask(kind, id) { assertNotApplying(kind, id); return taskTrash.remove(kind, id); }, restoreTask: taskTrash.restore,
    sessionAgent(uid, id, action = 'state', input = {}) {
      if (closed) throw new Error('Gateway has stopped');
      if (action === 'state') return sessionAgents.state(uid, id);
      if (action === 'ask') return sessionAgents.ask(uid, id, Object.fromEntries(['question', 'agent', 'model', 'reasoningEffort', 'mode', 'directory', 'sudo', 'attachments', 'workspaces', 'syncFrom'].filter((k) => Object.hasOwn(input, k)).map((k) => [k, input[k]])));
      if (action === 'approve') return sessionAgents.approve(uid, id, input.runId);
      if (action === 'stop') return sessionAgents.stop(uid, id, input.runId);
      if (action === 'reset') return sessionAgents.reset(uid, id);
      throw new Error('Invalid SSH session agent action');
    },
    dropSessionAgent(uid, id) { sessionAgents.drop(uid, id); },
    detachSessionAgent(uid, id, info) { sessionAgents.detach(uid, id, info); },
    adoptSessionAgent(uid, from, id) { return sessionAgents.adopt(uid, from, id); },
    followups() { return readFollowups(cwd); },
    findRequest(requestId) {
      for (const kind of ['runs', 'teams']) { const target = all(kind).find((x) => x.requestId === requestId); if (target) return { kind, id: target.id }; }
      const queued = readFollowups(cwd).find((x) => x.requestId === requestId);
      return queued ? { queued } : null;
    },
    cancelThread(kind, id) {
      const target = get(kind, id);
      if (!target) return;
      const thread = target.thread || id;
      const operation = applying.get(threadKey(kind, target)); if (operation) operation.cancelled = true;
      for (const item of readFollowups(cwd).filter((x) => x.kind === kind && x.thread === thread && ['pending', 'failed'].includes(x.status))) cancelFollowup(cwd, item.id);
      for (const t of all(kind).filter((x) => (x.thread || x.id) === thread && busy(kind, x))) {
        if (kind === 'teams') cancelTeam(cwd, t.id); else cancelRun(cwd, t.id);
      }
    },
    cancel(kind, id) {
      const target = get(kind, id), operation = target && applying.get(threadKey(kind, target));
      if (operation) operation.cancelled = true;
      return kind === 'teams' ? cancelTeam(cwd, id) : cancelRun(cwd, id);
    },
    // Pause stops the agents but keeps the turn; resume continues that same turn where it stopped.
    pause(kind, id) {
      assertNotApplying(kind, id);
      if (kind === 'teams') return pauseTeam(cwd, id);
      const m = get('runs', id);
      if (!m || m.status !== 'running') throw new Error('Only a running task can be paused');
      return pauseRun(cwd, id);
    },
    async resume(kind, id, from = currentUser().name) {
      assertNotApplying(kind, id);
      if (kind === 'teams') return resumeTeam(cwd, id, from);
      const m = get('runs', id);
      if (!m || m.status !== 'paused') throw new Error('This task is not paused');
      return reply('runs', id, RESUME_GOAL, from, null, { resumeOf: id });
    },
    cancelQueued(id) { return cancelFollowup(cwd, id); },
    async retry(id, stepId, from) { assertNotApplying('teams', id); const config = await retrySettings(id); assertNotApplying('teams', id); return retryTeamStep(cwd, id, stepId, from, config); },
    async retryTurn(id, from) { assertNotApplying('teams', id); const config = await retrySettings(id); assertNotApplying('teams', id); return retryTeamTurn(cwd, id, from, config); },
    stopStep(id, stepId) { assertNotApplying('teams', id); if (!get('teams', id)) throw new Error('Task not found'); return stopTeamStep(cwd, id, stepId); },
    recover(id) { if (!get('teams', id)) throw new Error('Task not found'); return recoverTeam(cwd, id); },
    recovery() { return { teams: taskTrash.filter('teams', listTeams(cwd)).filter((x) => x.status === 'lost').map((x) => x.id), runs: taskTrash.filter('runs', listRuns(cwd)).filter((x) => !x.team && !x.sshSession && x.status === 'lost').map((x) => x.id) }; },
    close() { closed = true; sessionAgents.close(); if (timer) clearInterval(timer); lease.release(); },
  };
}
