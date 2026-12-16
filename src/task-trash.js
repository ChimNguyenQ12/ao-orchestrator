// Reversible deletion of conversation history only. Never delete project files, worktrees or servers.
import path from 'node:path';
import { readJson, atomicJson } from './storage.js';
import { readMeta, listRuns, runsDir } from './runner.js';
import { readTeam, listTeams, cancelTeam } from './team.js';
import { readFollowups, cancelFollowup } from './followups.js';
import { withoutAttachments } from './attached.js';

const END = ['done', 'partial', 'failed', 'timeout', 'cancelled', 'lost'];
export function createTaskTrash(cwd) {
  const file = () => path.join(path.dirname(runsDir(cwd)), 'task-trash.json');
  const records = () => readJson(file(), {});
  const get = (kind, id) => kind === 'teams' ? readTeam(cwd, id) : kind === 'runs' ? readMeta(cwd, id) : null;
  const all = (kind) => kind === 'teams' ? listTeams(cwd, 100_000) : listRuns(cwd, 100_000);
  // A team worker's run belongs to its team's conversation. `teams` (id → key) lets one listing read each
  // team file once instead of once per worker run: these files are large and the listing runs on every poll.
  function recordKey(kind, target, teams) {
    if (!target) return '';
    if (kind === 'runs' && target.team) {
      if (!teams) return recordKey('teams', readTeam(cwd, target.team));
      if (!teams.has(target.team)) teams.set(target.team, recordKey('teams', readTeam(cwd, target.team)));
      return teams.get(target.team);
    }
    return `${kind}:${target.thread || target.id}`;
  }
  function isDeleted(kind, id, data = records(), teams) {
    const target = typeof id === 'string' ? get(kind, id) : id;
    return !!data[recordKey(kind, target, teams)];
  }
  function remove(kind, id) {
    const target = get(kind, id);
    if (!target || isDeleted(kind, target)) throw new Error('Task not found');
    if (target.sshSession) throw new Error('Manage this conversation from its SSH session');
    if (kind === 'runs' && target.team) throw new Error('Delete the team conversation instead of an individual worker');
    const thread = target.thread || target.id;
    const turns = all(kind).filter(t => (t.thread || t.id) === thread);
    if (turns.some(t => kind === 'teams' ? !END.includes(t.status) && t.status !== 'awaiting' : t.status === 'running')) throw new Error('Stop the task before deleting its conversation');
    const queued = readFollowups(cwd).filter(q => q.kind === kind && q.thread === thread);
    if (queued.some(q => q.status === 'sending')) throw new Error('A follow-up is starting. Wait for it or stop the task before deleting');
    for (const q of queued.filter(q => ['pending', 'failed'].includes(q.status))) cancelFollowup(cwd, q.id);
    if (kind === 'teams') for (const t of turns.filter(t => t.status === 'awaiting')) cancelTeam(cwd, t.id);
    const latest = turns.sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0] || target;
    const item = { kind, thread, id: latest.id, title: withoutAttachments(latest.title || latest.conversationTitle || latest.goal),
      deletedAt: new Date().toISOString(), turns: turns.length };
    const data = records(); data[`${kind}:${thread}`] = item; atomicJson(file(), data);
    return item;
  }
  return { isDeleted, remove,
    filter(kind, items) { const data = records(), teams = new Map(); return Object.keys(data).length ? items.filter(t => !isDeleted(kind, t, data, teams)) : items; },
    list() { return Object.values(records()).sort((a, b) => b.deletedAt.localeCompare(a.deletedAt)); },
    restore(kind, thread) {
      const data = records(), key = `${kind}:${thread}`, item = data[key];
      if (!item || !get(kind, item.id)) throw new Error('Deleted task history is not available');
      delete data[key]; atomicJson(file(), data); return item;
    },
  };
}
