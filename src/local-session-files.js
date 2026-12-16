// Files panel for a local terminal pane: the same list/download/upload/push API as an SSH session's
// Files panel, on this computer's disk with the user's own OS permissions.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { checkName } from './ssh-files.js';

// Forward slashes keep paths readable in the browser and valid for Node on every OS.
const slash = (p) => p.replace(/\\/g, '/');
export function checkLocalPath(p, home = os.homedir()) {
  let v = String(p ?? '').trim();
  if (!v || v.length > 4096 || /[\0\r\n]/.test(v)) throw new Error('Enter a folder path');
  if (v === '~' || v.startsWith('~/')) v = path.join(home, v.slice(2));
  if (/^[A-Za-z]:$/.test(v)) v += '/'; // "C:" alone means the drive's current folder to Windows; the browser means its root
  if (!path.isAbsolute(v)) throw new Error('Use an absolute path, or ~ for the home folder');
  return path.resolve(v);
}

// A read stream shaped like the child process the SSH download route already streams.
function streamChild(open) {
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.exitCode = null;
  const stream = open();
  child.kill = () => stream.destroy();
  stream.on('error', (e) => { child.stderr.end(e.message); child.stdout.end(); child.exitCode = 1; child.emit('close', 1); });
  stream.on('end', () => { child.exitCode = 0; child.emit('close', 0); });
  stream.pipe(child.stdout);
  return child;
}

export function createLocalFiles({ home = os.homedir(), tar = 'tar' } = {}) {
  const resolve = (p) => checkLocalPath(p, home);
  return {
    async list(dir) {
      const p = resolve(dir);
      let names;
      try { names = await fs.promises.readdir(p, { withFileTypes: true }); }
      catch (e) { throw new Error(`Cannot open folder: ${e.code === 'ENOENT' ? 'not found' : e.code === 'EPERM' || e.code === 'EACCES' ? 'permission denied' : e.message}`); }
      const entries = [];
      for (const d of names.slice(0, 5000)) {
        let st = null;
        try { st = await fs.promises.stat(path.join(p, d.name)); } catch {}
        const link = d.isSymbolicLink() ? (() => { try { return slash(fs.readlinkSync(path.join(p, d.name))); } catch { return ''; } })() : '';
        entries.push({ name: d.name, type: d.isSymbolicLink() ? 'link' : st?.isDirectory() ? 'dir' : 'file', size: st?.isFile() ? st.size : 0,
          modified: st ? st.mtime.toISOString().slice(0, 16).replace('T', ' ') : '', owner: '', link });
      }
      entries.sort((a, b) => (a.type === 'dir' ? 0 : 1) - (b.type === 'dir' ? 0 : 1) || a.name.localeCompare(b.name));
      return { path: slash(p), entries };
    },
    async size(file) { return (await fs.promises.stat(resolve(file))).size; },
    // A file streams as is; a folder streams as .tar.gz (tar ships with Windows 10+, macOS and Linux).
    async download(target, { folder = false } = {}) {
      const p = resolve(target);
      const base = path.basename(p) || 'root';
      if (folder) return { child: spawn(tar, ['-czf', '-', '-C', path.dirname(p), base], { windowsHide: true }), name: `${base}.tar.gz`, type: 'application/gzip' };
      const st = await fs.promises.stat(p);
      if (!st.isFile()) throw new Error('Not a file');
      return { child: streamChild(() => fs.createReadStream(p)), name: base, type: 'application/octet-stream' };
    },
    // An existing file is never replaced unless overwrite is set.
    async upload(dir, name, stream, { overwrite = false } = {}) {
      const target = path.join(resolve(dir), checkName(name));
      await new Promise((ok, fail) => {
        const out = fs.createWriteStream(target, { flags: overwrite ? 'w' : 'wx' });
        out.on('error', (e) => { stream.unpipe?.(out); fail(e); });
        out.on('finish', ok);
        stream.on('error', (e) => out.destroy(e));
        stream.pipe(out);
      }).catch((e) => {
        if (e.code === 'EEXIST') { const err = new Error(`${name} already exists`); err.exists = true; throw err; }
        throw new Error(`Upload failed: ${e.message}`);
      });
      return { ok: true };
    },
    async push(file, { url, method = 'PUT', headers = {} } = {}, { request } = {}) {
      const p = resolve(file);
      let u;
      try { u = new URL(String(url)); } catch { throw new Error('Enter a valid http:// or https:// URL'); }
      if (!/^https?:$/.test(u.protocol)) throw new Error('Enter a valid http:// or https:// URL');
      const m = String(method).toUpperCase();
      if (!['PUT', 'POST'].includes(m)) throw new Error('Method must be PUT or POST');
      const length = await this.size(p);
      const send = request || ((opts, cb) => (u.protocol === 'https:' ? https : http).request(u, opts, cb));
      return new Promise((ok, fail) => {
        const req = send({ method: m, headers: { 'content-type': 'application/octet-stream', ...headers, 'content-length': String(length) }, timeout: 10 * 60_000 }, (res) => {
          let body = '';
          res.on('data', (b) => { if (body.length < 2000) body += b; });
          res.on('end', () => ok({ status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300, body: body.slice(0, 2000), bytes: length }));
        });
        req.on('error', (e) => fail(new Error(`Upload to ${u.host} failed: ${e.message}`)));
        req.on('timeout', () => req.destroy(new Error('timed out')));
        fs.createReadStream(p).on('error', (e) => req.destroy(e)).pipe(req);
      });
    },
  };
}
