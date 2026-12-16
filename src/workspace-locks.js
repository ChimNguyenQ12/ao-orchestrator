import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { acquireLease, atomicJson, pidAlive, readJson } from './storage.js';
import { HOME_DIR } from './info.js';
import { scrubSecrets } from './runtime.js';

const HOST = os.hostname();
const REGISTRY = path.join(HOME_DIR, 'directory-writers');
const WAIT = new Int32Array(new SharedArrayBuffer(4));
const active = (writer) => pidAlive(writer.pid) || pidAlive(writer.childPid);

function contains(parent, child) {
  const relative = path.relative(parent, child);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function overlap(a, b) {
  if (contains(a, b)) return b;
  return contains(b, a) ? a : null;
}

function canonicalPath(target) {
  try { return fs.realpathSync(target); }
  catch (error) {
    const parent = path.dirname(target);
    // New worktrees and files can be recorded before they exist.
    return error.code === 'ENOENT' && parent !== target ? path.join(canonicalPath(parent), path.basename(target)) : target;
  }
}

export function workspacePaths(workdir, workspaces = [], files = []) {
  const paths = (workspaces || []).map((w) => w?.path).filter(Boolean);
  if (workdir) paths.push(workdir);
  for (const file of files || []) {
    const name = String(file).trim();
    if (name && (workdir || path.isAbsolute(name))) paths.push(path.resolve(workdir || '', name));
  }
  return paths;
}

function localRecord(file, strict = false) {
  try {
    const writer = readJson(file, null);
    return writer?.host === HOST ? writer : null;
  } catch (error) {
    if (strict) throw error;
    return null;
  }
}

function removeRecord(file) {
  try { fs.unlinkSync(file); } catch {}
}

function acquireRegistry(registry) {
  const file = path.join(registry, 'registry.lock'), deadline = Date.now() + 1500;
  for (;;) {
    try { return acquireLease(file, 'Workspace registry'); }
    catch (error) {
      if (error.code && error.code !== 'AO_LEASE_BUSY') throw error;
      if (Date.now() >= deadline) throw new Error('Could not check workspace locks. Try starting the task again.');
      Atomics.wait(WAIT, 0, 0, 15);
    }
  }
}

function workspaceBusy(folder, owner, locked) {
  const name = scrubSecrets(owner.title || 'Another task');
  const directory = scrubSecrets(folder);
  const error = new Error(locked ? `Working folder "${directory}" is locked by "${name}".` : `Cannot lock working folder "${directory}" while "${name}" is using it.`);
  error.code = 'AO_WORKSPACE_BUSY';
  return error;
}

const storedPaths = (values) => Array.isArray(values) ? values.filter((v) => typeof v === 'string' && path.isAbsolute(v)) : [];
function findOverlaps(registry, ownFile, request) {
  const overlaps = new Map();
  const add = (file, writer, directory) => {
    const runId = writer.runId || null;
    const title = scrubSecrets(writer.title || '');
    overlaps.set(`${runId || file}\0${directory}`, { runId, title, directory: scrubSecrets(directory) });
  };
  const check = (file, record) => {
    if (request.taskId && request.taskId === record.taskId) return;
    const locked = typeof record.lockedFolder === 'string' && path.isAbsolute(record.lockedFolder) ? record.lockedFolder : null;
    if (locked && request.paths.some((dir) => overlap(dir, locked))) throw workspaceBusy(locked, record, true);
    const writes = storedPaths(record.roots);
    if (request.lockedFolder && storedPaths(record.paths ?? writes).some((dir) => overlap(dir, request.lockedFolder))) {
      throw workspaceBusy(request.lockedFolder, record, false);
    }
    for (const other of writes) {
      for (const dir of request.roots) {
        const directory = overlap(dir, other);
        if (directory) add(file, record, directory);
      }
    }
  };
  for (const name of fs.readdirSync(registry)) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(registry, name), strict = name.startsWith('access-');
    if (file === ownFile) continue;
    let record = localRecord(file, strict);
    if (!record) continue;
    if (!active(record)) {
      // The launcher may have recorded its child since the first read.
      record = localRecord(file, strict);
      if (!record) continue;
      if (!active(record)) { removeRecord(file); continue; }
    }
    check(file, record);
  }
  // Older installations can have a writer record in the workspace itself.
  for (const root of new Set([...request.roots, ...(request.lockedFolder ? [request.lockedFolder] : [])])) {
    for (let dir = root; ; dir = path.dirname(dir)) {
      const file = path.join(dir, '.ao', 'write.lock');
      const record = localRecord(file);
      if (record && active(record)) check(file, { ...record, roots: [dir] });
      if (dir === path.dirname(dir)) break;
    }
  }
  return [...overlaps.values()];
}

export function registerWorkspaceAccess({ paths, writePaths = [], lockedFolder, taskId, runId, title }, registry = REGISTRY) {
  const roots = [...new Set(writePaths.map(canonicalPath))];
  const lock = lockedFolder ? canonicalPath(lockedFolder) : null;
  const locations = [...new Set([...paths.map(canonicalPath), ...roots, ...(lock ? [lock] : [])])];
  if (!locations.length) return null;
  const file = path.join(registry, `access-${randomUUID()}.json`);
  const record = { taskId, runId, title: scrubSecrets(title).trim().split(/\r?\n/, 1)[0].slice(0, 160), paths: locations, roots, lockedFolder: lock,
    host: HOST, pid: process.pid, childPid: null };
  // Serialize registration across processes. Publish before scanning so simultaneous claims see each other.
  const guard = acquireRegistry(registry);
  let overlaps;
  try {
    atomicJson(file, record);
    overlaps = findOverlaps(registry, file, record);
  } catch (error) {
    removeRecord(file);
    throw error;
  } finally {
    try { guard.release(); } catch (error) { removeRecord(file); throw error; }
  }
  return {
    overlaps,
    child(pid) {
      if (!pid) return;
      record.childPid = pid;
      atomicJson(file, record);
    },
    release() { removeRecord(file); },
  };
}
