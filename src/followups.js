import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { runsDir } from './runner.js';

const fileOf = (cwd) => path.join(path.dirname(runsDir(cwd)), 'followups.json');
export function readFollowups(cwd) {
  try { return JSON.parse(fs.readFileSync(fileOf(cwd), 'utf8')); } catch { return []; }
}
function save(cwd, items) {
  fs.mkdirSync(path.dirname(fileOf(cwd)), { recursive: true });
  const temp = fileOf(cwd) + '.tmp'; fs.writeFileSync(temp, JSON.stringify(items)); fs.renameSync(temp, fileOf(cwd));
}
export function queueFollowup(cwd, input) {
  const goal = String(input.goal || '').trim();
  if (!goal || goal.length > 20_000) throw new Error('Message must contain 1 to 20,000 characters');
  const items = readFollowups(cwd);
  if (items.filter((x) => x.thread === input.thread && ['pending', 'sending'].includes(x.status)).length >= 5) throw new Error('Each conversation can have at most 5 queued messages');
  const item = { ...input, goal, id: randomUUID(), status: 'pending', createdAt: new Date().toISOString() };
  items.push(item);
  const active = items.filter((x) => ['pending', 'sending'].includes(x.status));
  const history = items.filter((x) => !['pending', 'sending'].includes(x.status)).slice(-300);
  save(cwd, [...history, ...active].sort((a,b) => a.createdAt.localeCompare(b.createdAt))); return item;
}
export function updateFollowup(cwd, id, patch) {
  const items = readFollowups(cwd), item = items.find((x) => x.id === id);
  if (!item) throw new Error('Message not found');
  Object.assign(item, patch); save(cwd, items); return item;
}
export function cancelFollowup(cwd, id) {
  const item = readFollowups(cwd).find((x) => x.id === id);
  if (!item || !['pending', 'failed'].includes(item.status)) throw new Error('This message has already been processed');
  return updateFollowup(cwd, id, { status: 'cancelled' });
}
