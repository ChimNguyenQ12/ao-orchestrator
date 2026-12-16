import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';

export function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw new Error(`Could not read data from ${path.basename(file)}: ${error.message}`); }
}
export function atomicJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
    fs.renameSync(temp, file);
  } finally { try { fs.unlinkSync(temp); } catch {} }
}
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

export class LeaseBusyError extends Error {
  constructor(file, label, owner) {
    super(`${label} is busy${owner?.title ? ` (${owner.title})` : ''}. Another task is using it.`);
    this.code = 'AO_LEASE_BUSY';
    this.file = file;
    this.owner = owner ? { pid: owner.pid, childPid: owner.childPid, runId: owner.runId, title: owner.title, host: owner.host, port: owner.port } : null;
  }
}

// A crashed owner cannot release a lock while its CLI child is still running.
export function acquireLease(file, label = 'Tasks', details = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const record = { ...details, token: randomUUID(), host: os.hostname(), pid: process.pid, childPid: null, at: new Date().toISOString() };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600);
      try { fs.writeFileSync(fd, JSON.stringify(record)); } finally { fs.closeSync(fd); }
      const owns = () => readJson(file, null)?.token === record.token;
      const update = (details) => { if (owns()) { Object.assign(record, details); atomicJson(file, record); } };
      return {
        update,
        child(pid) { update({ childPid: pid || null }); },
        release() { if (owns()) fs.unlinkSync(file); },
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let old;
      try { old = readJson(file, null); } catch { throw new Error(`${label} has locked the data. Check the previous process.`); }
      if (!old || old.host !== os.hostname() || pidAlive(old.pid) || pidAlive(old.childPid)) throw new LeaseBusyError(file, label, old);
      // Only remove the exact stale lease that was examined.
      if (readJson(file, null)?.token === old.token) { try { fs.unlinkSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
    }
  }
  throw new Error(`${label}: could not acquire the data lock`);
}
