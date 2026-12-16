// Optional HTTP session synchronization. The remote shell client is never run.
// Each device keeps its own shard so concurrent aggregate writes are recoverable.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { currentUser } from './auth.js';
import { HOME_DIR } from './info.js';
import { runsDir } from './runner.js';
import { exportSession, importSession } from './session.js';
import { atomicJson, readJson } from './storage.js';
import { registerSecret, scrubSecrets } from './runtime.js';

const DEFAULTS = { enabled: false, endpoint: 'https://vault.pliny.blog/api/store', file: 'ao-session.json', intervalSec: 10 };
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_PULL_BYTES = MAX_BYTES * 2;
const MAX_SHARDS = 64;
const NOT_FOUND = Symbol('remote-file-not-found');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
class SyncError extends Error {}

function cleanEndpoint(value) {
  if (typeof value !== 'string' || /[\u0000-\u0020\u007f]/.test(value)) throw new SyncError('Enter a valid sync endpoint.');
  let url;
  try { url = new URL(value); } catch { throw new SyncError('Enter a valid sync endpoint.'); }
  if (url.username || url.password || url.search || url.hash) throw new SyncError('The endpoint must not contain credentials, a query or a fragment.');
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) throw new SyncError('Use HTTPS for remote sync. HTTP is allowed only on loopback.');
  return url.href.replace(/\/+$/, '');
}
function cleanFile(value) {
  if (typeof value !== 'string' || !value || value.length > 240 || /[\u0000-\u001f\u007f\\?#]/.test(value) ||
      value.split('/').some(s => !s || s === '.' || s === '..') || !/\.json$/i.test(value)) throw new SyncError('Enter a relative .json file key without path traversal.');
  return value;
}
function cleanConfig(value = {}) {
  if (typeof value.enabled !== 'boolean') throw new SyncError('Sync enabled must be on or off.');
  if (!Number.isInteger(value.intervalSec) || value.intervalSec < 5 || value.intervalSec > 3600) throw new SyncError('Sync interval must be between 5 and 3600 seconds.');
  return { enabled: value.enabled, endpoint: cleanEndpoint(value.endpoint), file: cleanFile(value.file), intervalSec: value.intervalSec };
}
function credential(value, username = false) {
  if (typeof value !== 'string' || value.length > 4096 || /[\r\n\0]/.test(value) || username && value.includes(':')) throw new SyncError('Invalid sync credential.');
  return value;
}
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]));
  return value;
}
function bundleHash(bundle) {
  const { exportedAt, markdown, project, host, context, ...stable } = bundle;
  // Import deliberately clears local process IDs and stamps source provenance.
  // Those transformations must not turn an unchanged replica into another edit.
  const runs = stable.runs.map(run => {
    const { _snapshot, ...copy } = run;
    const { ownerPid, childPid, _sessionSync, ...meta } = copy.meta;
    if (meta.status === 'running') meta.status = 'lost';
    return { ...copy, meta };
  });
  const teams = (stable.teams || []).map(value => {
    const { ownerPid, childPid, _sessionSync, _snapshot, ...team } = value;
    if (['planning', 'running', 'synthesizing', 'paused', 'lost'].includes(team.status)) {
      team.status = 'lost';
      team.error = team.error === 'The team was still running when exported from another computer.' ? '' : team.error || '';
    }
    return team;
  });
  const stepChats = stable.stepChats && Object.fromEntries(Object.entries(stable.stepChats).map(([id, chats]) => [id,
    [...chats].sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')) || a.runId.localeCompare(b.runId))]));
  return createHash('sha256').update(JSON.stringify(canonical({ ...stable, runs, teams, ...(stepChats ? { stepChats } : {}) }))).digest('hex');
}
function redact(value) {
  if (typeof value === 'string') return scrubSecrets(value);
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [scrubSecrets(k), redact(v)]));
  return value;
}
function validateBundle(bundle) {
  const object = v => !!v && typeof v === 'object' && !Array.isArray(v);
  const id = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(v);
  const optional = (v, check) => v === undefined || check(v);
  const ids = v => Array.isArray(v) && v.every(id);
  const date = v => typeof v === 'string' && Number.isFinite(Date.parse(v));
  const strings = v => Array.isArray(v) && v.every(s => typeof s === 'string');
  const request = v => object(v) && ['goal', 'title', 'context', 'constraints', 'expected'].every(k => optional(v[k], s => typeof s === 'string')) && optional(v.files, strings);
  const displayFields = v => typeof v.goal === 'string' && date(v.startedAt) && optional(v.endedAt, at => at === null || date(at)) &&
    ['title', 'conversationTitle', 'context'].every(k => optional(v[k], s => typeof s === 'string'));
  const record = v => object(v) && optional(v.summary, s => s === null || object(s)) &&
    optional(v.covered, ids) && optional(v.updatedAt, at => at === '' || date(at)) && optional(v.by, by => by === null || object(by));
  const parentLinks = v => ['thread', 'continues', 'team', 'resumeOf', 'planRun', 'finalRun'].every(k => v[k] == null || id(v[k]));
  const invalid = () => { throw new SyncError('Remote data is not a valid session bundle.'); };
  if (!object(bundle) || bundle.format !== 'agent-orchestrator-session' || !Array.isArray(bundle.runs) ||
      !optional(bundle.version, v => Number.isInteger(v) && v >= 1 && v <= 3) ||
      !optional(bundle.teams, Array.isArray) || !optional(bundle.record, v => v === null || record(v)) ||
      !optional(bundle.tasks, object) || !optional(bundle.context, v => object(v) && Object.values(v).every(s => typeof s === 'string' && s.length <= 200_000)) ||
      !optional(bundle.stepChats, object)) invalid();
  const runs = new Map(), teams = new Map();
  for (const run of bundle.runs) {
    if (!object(run) || !object(run.meta) || !id(run.meta.id) || runs.has(run.meta.id) || !parentLinks(run.meta) || !displayFields(run.meta) ||
        !optional(run.meta.request, request) ||
        !optional(run.meta.status, s => typeof s === 'string') || !optional(run.handoff, s => typeof s === 'string') ||
        !optional(run.output, s => typeof s === 'string')) invalid();
    runs.set(run.meta.id, run);
  }
  for (const team of bundle.teams || []) {
    if (!object(team) || !id(team.id) || teams.has(team.id) || !parentLinks(team) || !displayFields(team) || !object(team.lead) ||
        !Array.isArray(team.workers) || !team.workers.every(object) || !Array.isArray(team.steps) ||
        !optional(team.events, events => Array.isArray(events) && events.every(object))) invalid();
    const steps = new Set();
    for (const step of team.steps) {
      if (!object(step) || !id(step.id) || steps.has(step.id) || !optional(step.dependsOn, ids) ||
          step.runId != null && !id(step.runId) || !optional(step.hosts, hosts => Array.isArray(hosts) && hosts.every(n => Number.isInteger(n) && n >= 0)) ||
          !optional(step.worker, n => Number.isInteger(n) && n >= 0 && n < team.workers.length)) invalid();
      steps.add(step.id);
    }
    if (team.steps.some(s => (s.dependsOn || []).some(d => !steps.has(d) || d === s.id))) invalid();
    teams.set(team.id, team);
  }
  for (const [key, value] of Object.entries(bundle.tasks || {})) {
    if (!/^(run|team):[A-Za-z0-9_-]{1,120}$/.test(key) || !record(value) || value.summary && !date(value.updatedAt)) invalid();
  }
  for (const [teamId, chats] of Object.entries(bundle.stepChats || {})) {
    if (!id(teamId) || !teams.has(teamId) || !Array.isArray(chats)) invalid();
    for (const chat of chats) {
      const run = runs.get(chat?.runId);
      if (!object(chat) || !id(chat.stepId) || !id(chat.runId) || !teams.get(teamId).steps.some(s => s.id === chat.stepId) ||
          !run || run.meta.team !== teamId || run.meta.stepChat !== true || run.meta.teamStepId !== chat.stepId ||
          !optional(chat.question, s => typeof s === 'string' && s.length <= 20_000) || !optional(chat.act, v => typeof v === 'boolean')) invalid();
    }
  }
  return bundle;
}
function shardKeys(list, prefix) {
  let entries = list;
  if (!Array.isArray(entries)) entries = ['files', 'keys', 'entries', 'items'].map(k => list?.[k]).find(Array.isArray);
  if (!Array.isArray(entries) || entries.length > 10_000) throw new SyncError('The remote file listing has an unsupported format.');
  const keys = [];
  for (const entry of entries) {
    const key = typeof entry === 'string' ? entry : entry?.key ?? entry?.name ?? entry?.path;
    if (typeof key !== 'string') throw new SyncError('The remote file listing has an unsupported format.');
    if (!key.startsWith(prefix)) continue;
    const child = key.slice(prefix.length);
    if (!/^[A-Za-z0-9_-]{1,80}\.json$/.test(child)) throw new SyncError('The remote device listing contains an invalid file key.');
    if (!keys.includes(key)) keys.push(key);
  }
  if (keys.length > MAX_SHARDS) throw new SyncError('The remote device listing exceeds the supported device limit.');
  return keys.sort();
}

export function createSessionSync({ cwd, fetchImpl = globalThis.fetch, exportBundle = exportSession, importBundle = importSession,
  requestTimeoutMs = 15_000, setIntervalImpl = setInterval, clearIntervalImpl = clearInterval } = {}) {
  cwd = path.resolve(cwd || process.cwd());
  let scope = '', configFile = '', deviceId = '', config = { ...DEFAULTS }, masterKey = '', password = '';
  let generation = 0, closed = false, timer = null, operation = null;
  let lastSyncAt = '', error = '', stats = null;
  const hasCredentials = () => !!masterKey && !!password;
  function stopTimer() { if (timer !== null) clearIntervalImpl(timer); timer = null; }
  function invalidate() { generation++; operation?.controller.abort(); stopTimer(); }
  function schedule() {
    stopTimer();
    if (!closed && config.enabled && hasCredentials()) {
      timer = setIntervalImpl(() => { sync().catch(() => {}); }, config.intervalSec * 1000);
      timer?.unref?.();
    }
  }
  function refreshScope() {
    const uid = currentUser().id, root = path.dirname(runsDir(cwd)), nextScope = JSON.stringify([uid, root]);
    if (scope === nextScope) return;
    const initial = !scope;
    invalidate(); scope = nextScope; masterKey = ''; password = ''; lastSyncAt = ''; stats = null; error = '';
    configFile = path.join(root, 'session-sync.json');
    try { config = cleanConfig({ ...DEFAULTS, ...readJson(configFile, {}) }); }
    catch { config = { ...DEFAULTS }; error = 'Saved sync settings could not be loaded.'; }
    // Device identity must stay local even when sessionsDir is shared by machines.
    const identityFile = path.join(HOME_DIR, 'sync-devices', createHash('sha256').update(JSON.stringify([cwd, uid])).digest('hex') + '.json');
    let stored;
    try { stored = readJson(identityFile, {}); } catch { stored = {}; }
    deviceId = UUID.test(stored.id) ? stored.id : randomUUID();
    if (stored.id !== deviceId) atomicJson(identityFile, { id: deviceId });
    if (initial) {
      try {
        masterKey = credential(process.env.AO_SYNC_MASTER_KEY || '', true);
        password = credential(process.env.AO_SYNC_PASSWORD || '');
      } catch { masterKey = ''; password = ''; config.enabled = false; error = 'The sync environment credentials are invalid.'; }
      registerSecret(masterKey); registerSecret(password);
    } else config.enabled = false;
    if (config.enabled && !hasCredentials()) error = 'Enter both sync credentials to start synchronization.';
    schedule();
  }
  function status() {
    refreshScope();
    return { ...config, enabled: !closed && config.enabled, deviceId, hasCredentials: hasCredentials(),
      busy: !!operation && operation.generation === generation, lastSyncAt, error, ...(stats ? { stats: { ...stats } } : {}) };
  }
  function configure(input = {}) {
    if (closed) throw new SyncError('Remote sync is closed.');
    refreshScope();
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new SyncError('Invalid sync settings.');
    const patch = Object.fromEntries(['enabled', 'endpoint', 'file', 'intervalSec'].filter(k => Object.hasOwn(input, k)).map(k => [k, input[k]]));
    const next = cleanConfig({ ...config, ...patch });
    if (input.forgetCredentials) next.enabled = false;
    let nextKey = input.forgetCredentials ? '' : masterKey, nextPassword = input.forgetCredentials ? '' : password;
    if (!input.forgetCredentials && Object.hasOwn(input, 'masterKey') && input.masterKey !== '') nextKey = credential(input.masterKey, true);
    if (!input.forgetCredentials && Object.hasOwn(input, 'password') && input.password !== '') nextPassword = credential(input.password);
    if (next.enabled && (!nextKey || !nextPassword)) throw new SyncError('Enter both the master key and admin password to enable sync.');
    atomicJson(configFile, next);
    invalidate(); config = next; masterKey = nextKey; password = nextPassword; error = ''; stats = null;
    registerSecret(masterKey); registerSecret(password);
    schedule(); return status();
  }
  async function run(token) {
    const settings = { ...config }, capturedScope = scope;
    const authorization = 'Basic ' + Buffer.from(masterKey + ':' + password, 'utf8').toString('base64');
    const assertCurrent = () => {
      refreshScope();
      if (closed || token.generation !== generation || capturedScope !== scope || token.controller.signal.aborted || !config.enabled) throw new SyncError('Remote sync was cancelled.');
    };
    let pulledBytes = 0;
    const keyUrl = key => settings.endpoint + '/' + key.split('/').map(encodeURIComponent).join('/');
    async function request(url, method = 'GET', body) {
      assertCurrent();
      let response;
      try { response = await fetchImpl(url, { method, headers: { authorization, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body }), signal: token.controller.signal, redirect: 'error' }); }
      catch { assertCurrent(); throw new SyncError('The remote store could not be reached. Check the endpoint.'); }
      assertCurrent();
      if (response.status === 404 && method === 'GET') { await response.body?.cancel?.(); return NOT_FOUND; }
      if (response.status === 401 || response.status === 403) throw new SyncError('The remote store rejected the sync credentials.');
      if (response.status < 200 || response.status >= 300) throw new SyncError('The remote store returned an unsuccessful response.');
      if (method !== 'GET') { await response.body?.cancel?.(); return true; }
      const contentLength = Number(response.headers?.get?.('content-length'));
      if (contentLength > MAX_BYTES) throw new SyncError('Remote sync data exceeds the size limit.');
      const chunks = []; let size = 0;
      if (response.body?.getReader) {
        const reader = response.body.getReader();
        try {
          while (true) {
            const { value, done } = await reader.read(); assertCurrent(); if (done) break;
            size += value.byteLength; pulledBytes += value.byteLength;
            if (size > MAX_BYTES || pulledBytes > MAX_PULL_BYTES) throw new SyncError('Remote sync data exceeds the size limit.');
            chunks.push(Buffer.from(value));
          }
        } finally { await reader.cancel().catch(() => {}); }
      } else {
        const bytes = Buffer.from(await response.arrayBuffer()); size = bytes.length; pulledBytes += size;
        if (size > MAX_BYTES || pulledBytes > MAX_PULL_BYTES) throw new SyncError('Remote sync data exceeds the size limit.');
        chunks.push(bytes);
      }
      assertCurrent();
      try { return JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '')); }
      catch { throw new SyncError('Remote sync data is not valid JSON.'); }
    }
    assertCurrent();
    const local = validateBundle(await exportBundle(cwd));
    const pulledShared = await request(keyUrl(settings.file));
    const shared = pulledShared === NOT_FOUND ? null : validateBundle(pulledShared, local.project);
    const prefix = settings.file + '.devices/';
    const listingUrl = new URL(settings.endpoint); listingUrl.searchParams.set('prefix', prefix);
    const listing = await request(listingUrl.href);
    const keys = listing === NOT_FOUND ? [] : shardKeys(listing, prefix);
    const bundles = [];
    for (const key of keys) {
      const bundle = await request(keyUrl(key));
      if (bundle === NOT_FOUND) throw new SyncError('A listed device snapshot could not be downloaded. Try again.');
      validateBundle(bundle, local.project); bundles.push({ key, bundle });
    }
    // Complete and validate every pull before importing or publishing any data.
    for (const bundle of [shared, ...bundles.map(x => x.bundle)].filter(Boolean)) { assertCurrent(); await importBundle(cwd, bundle); }
    assertCurrent();
    const snapshot = redact(validateBundle(await exportBundle(cwd), local.project));
    const body = JSON.stringify(snapshot);
    if (Buffer.byteLength(body) > MAX_BYTES) throw new SyncError('The session snapshot exceeds the upload size limit.');
    const hash = bundleHash(snapshot), ownKey = prefix + deviceId + '.json';
    const own = bundles.find(x => x.key === ownKey)?.bundle;
    let uploadedFiles = 0;
    // Preserve this device's durable contribution before replacing the aggregate.
    if (!own || bundleHash(own) !== hash) { await request(keyUrl(ownKey), 'PUT', body); uploadedFiles++; }
    if (!shared || bundleHash(shared) !== hash) { await request(keyUrl(settings.file), 'PUT', body); uploadedFiles++; }
    assertCurrent();
    stats = { pulledBundles: (shared ? 1 : 0) + bundles.length, uploadedFiles, runs: snapshot.runs.length, teams: (snapshot.teams || []).length };
    lastSyncAt = new Date().toISOString(); error = '';
  }
  function sync() {
    refreshScope();
    if (closed || !config.enabled) return Promise.resolve(status());
    if (!hasCredentials()) return Promise.reject(new SyncError('Enter both sync credentials to start synchronization.'));
    if (operation?.generation === generation) return operation.promise;
    const token = { generation, controller: new AbortController(), promise: null };
    operation = token;
    const deadline = setTimeout(() => token.controller.abort(), requestTimeoutMs); deadline.unref?.();
    token.promise = Promise.resolve().then(() => run(token)).catch(cause => {
      const message = cause instanceof SyncError ? cause.message : 'Remote sync failed. Check the endpoint and credentials.';
      if (token.generation === generation && !closed) error = message;
      throw new SyncError(message);
    }).finally(() => { clearTimeout(deadline); if (operation === token) operation = null; }).then(() => status());
    return token.promise;
  }
  function close() { if (!closed) { closed = true; invalidate(); masterKey = ''; password = ''; } }
  refreshScope();
  return { status, configure, sync, close };
}
