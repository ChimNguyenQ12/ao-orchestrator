import { createHash } from 'node:crypto';

const time = value => { const n = Date.parse(value || ''); return Number.isFinite(n) ? n : 0; };
const ordered = value => Array.isArray(value) ? value.map(ordered) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, ordered(value[key])])) : value;
const clean = value => Object.fromEntries(Object.entries(value || {}).filter(([key]) => !['_sessionSync', '_snapshot'].includes(key)));
const payload = (kind, value) => kind === 'run'
  ? { meta: clean(value.meta), handoff: String(value.handoff || ''), output: String(value.output || '') }
  : clean(value);
export const snapshotFingerprint = (kind, value) => createHash('sha256').update(JSON.stringify(ordered(payload(kind, value)))).digest('hex');

function lifecycleTime(kind, value) {
  const meta = kind === 'run' ? value.meta || {} : value || {};
  const base = Math.max(time(meta.updatedAt), time(meta.endedAt), time(meta.startedAt));
  return kind === 'team' && Array.isArray(meta.events) ? meta.events.reduce((at, event) => Math.max(at, time(event?.at)), base) : base;
}
export function snapshotRevision(kind, value, modifiedAt = 0) {
  const fingerprint = snapshotFingerprint(kind, value), meta = kind === 'run' ? value.meta : value;
  for (const revision of [value._snapshot, meta?._sessionSync]) {
    if (revision?.fingerprint === fingerprint && time(revision.updatedAt)) return { fingerprint, updatedAt: revision.updatedAt };
  }
  return { fingerprint, updatedAt: new Date(Math.max(lifecycleTime(kind, value), modifiedAt)).toISOString() };
}
export function rememberSnapshot(kind, value, source) {
  const meta = kind === 'run' ? value.meta : value;
  meta._sessionSync = { fingerprint: snapshotFingerprint(kind, value), updatedAt: snapshotRevision(kind, source).updatedAt };
  return value;
}

function extendsValue(old, next) {
  if (old === null || old === undefined || old === '') return true;
  if (typeof old !== 'object' || old === null) return old === next;
  if (Array.isArray(old)) return Array.isArray(next) && old.every((value, i) => extendsValue(value, next[i]));
  return next && typeof next === 'object' && Object.entries(old).every(([key, value]) => extendsValue(value, next[key]));
}

// Stable IDs identify a snapshot, not a new conversation. A different origin or
// parent is a collision and must not move local history into another task.
export function shouldUpdateSnapshot(kind, local, incoming, { modifiedAt = 0 } = {}) {
  const a = kind === 'run' ? local.meta : local, b = kind === 'run' ? incoming.meta : incoming;
  if ((a.host || '') !== (b.host || '') || (a.thread || a.id) !== (b.thread || b.id) ||
      (a.continues || '') !== (b.continues || '') || (a.team || '') !== (b.team || '') ||
      a.startedAt && b.startedAt && a.startedAt !== b.startedAt) return false;
  if (snapshotFingerprint(kind, local) === snapshotFingerprint(kind, incoming)) return false;
  const oldAt = time(snapshotRevision(kind, local, modifiedAt).updatedAt), newAt = time(snapshotRevision(kind, incoming).updatedAt);
  if (newAt !== oldAt) return newAt > oldAt;
  // Exports made before revision stamps can still fill missing artifacts and
  // append output/events. Conflicting replacements at the same age stay local.
  const old = payload(kind, local), next = payload(kind, incoming);
  if (kind === 'run') {
    return next.handoff.startsWith(old.handoff) && next.output.startsWith(old.output) && extendsValue(old.meta, next.meta);
  }
  return extendsValue(old, next);
}
