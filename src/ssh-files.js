// Duyệt và chuyển file trên máy của một phiên SSH, kiểu MobaXterm, mà không cài gì lên máy đó:
// chỉ dùng kết nối SSH không tương tác với các lệnh sẵn có (cd, ls, cat, tar, wc).
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { connectionResult } from './ssh-connect.js';

const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

export function checkRemotePath(p) {
  const v = String(p ?? '').trim();
  if (!v || v.length > 4096 || /[\0\r\n]/.test(v) || !(v.startsWith('/') || v === '~' || v.startsWith('~/'))) throw new Error('Use an absolute path, or ~ for the home folder');
  return v;
}
// "~" and "~/x" are resolved by the remote shell; everything else is quoted literally.
const cdTo = (dir) => dir === '~' ? 'cd' : dir.startsWith('~/') ? `cd && cd -- ${q(dir.slice(2))}` : `cd -- ${q(dir)}`;
const fileArg = (p) => p === '~' ? '"$HOME"' : p.startsWith('~/') ? `"$HOME"/${q(p.slice(2))}` : q(p);
export function checkName(name) {
  const v = String(name ?? '');
  if (!v || v === '.' || v === '..' || v.length > 255 || /[/\\\0\r\n]/.test(v)) throw new Error('Invalid file name');
  return v;
}

const LS = /^([-dlcbps])[rwxsStT-]{9}[.+@]?\s+\d+\s+(\S+)\s+(\S+)\s+(\d+|\d+,\s*\d+)\s+([A-Z][a-z]{2}\s+\d{1,2}\s+(?:\d{4}|\d{1,2}:\d{2}))\s(.*)$/;
export function parseListing(output) {
  const lines = String(output || '').split('\n').map((l) => l.replace(/\r$/, ''));
  const dir = lines.shift() || '/';
  const entries = [];
  for (const line of lines) {
    const m = LS.exec(line);
    if (!m) {
      if (!line.trim() || /^total\s+\d+\s*$/.test(line)) continue;
      throw new Error('Cannot parse folder listing. The server returned an unsupported listing format.');
    }
    let name = m[6], link = '';
    if (m[1] === 'l' && name.includes(' -> ')) [name, link] = [name.slice(0, name.indexOf(' -> ')), name.slice(name.indexOf(' -> ') + 4)];
    if (name === '.' || name === '..') continue;
    entries.push({ name, type: m[1] === 'd' ? 'dir' : m[1] === 'l' ? 'link' : 'file', size: /,/.test(m[4]) ? 0 : Number(m[4]), modified: m[5].replace(/\s+/g, ' '), owner: m[2], link });
  }
  entries.sort((a, b) => (a.type === 'dir' ? 0 : 1) - (b.type === 'dir' ? 0 : 1) || a.name.localeCompare(b.name));
  return { path: dir, entries };
}

/**
 * files = { spawn(command) → ChildProcess } bound to one session's target and login.
 */
export function createSessionFiles(files) {
  function collect(command, { timeoutMs = 20_000, input } = {}) {
    return new Promise((resolve, reject) => {
      Promise.resolve(files.spawn(command)).then((child) => {
        let out = '', err = '';
        const timer = setTimeout(() => { child.kill(); }, timeoutMs);
        child.stdout.on('data', (b) => { if (out.length < 4_000_000) out += b; });
        child.stderr.on('data', (b) => { err = (err + b).slice(-8000); });
        child.on('error', (e) => { clearTimeout(timer); reject(e); });
        child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err }); });
        if (input !== undefined) child.stdin.end(input); else child.stdin.end();
      }, reject);
    });
  }
  const fail = (r, what) => {
    if (r.code === 255) {
      const d = connectionResult({ code: 255, stderr: r.err });
      const e = new Error(d.status === 'authentication-failed' || /Permission denied/i.test(r.err) ? 'Enter the password for this session to browse files.' : d.message);
      e.needsPassword = d.status === 'authentication-failed' || /Permission denied/i.test(r.err);
      throw e;
    }
    throw new Error(`${what}: ${(r.err || r.out).trim().split('\n').slice(-2).join(' ') || 'exit ' + r.code}`);
  };
  return {
    async list(dir) {
      // Domain owner/group names can contain spaces (e.g. "domain users"). Numeric IDs keep
      // these columns unambiguous; pin date/name formatting despite the remote environment.
      const r = await collect(`${cdTo(checkRemotePath(dir))} && pwd && LC_ALL=C TIME_STYLE=locale QUOTING_STYLE=literal command ls -lan`);
      if (r.code !== 0) fail(r, 'Cannot open folder');
      return parseListing(r.out);
    },
    async size(file) {
      const r = await collect(`wc -c < ${fileArg(checkRemotePath(file))}`);
      if (r.code !== 0) fail(r, 'Cannot read file');
      return Number(r.out.trim()) || 0;
    },
    // A file streams as is; a folder streams as .tar.gz. Returns { child, name, type }.
    async download(target, { folder = false } = {}) {
      const p = checkRemotePath(target);
      const base = p === '~' ? 'home' : path.posix.basename(p.replace(/\/+$/, '')) || 'root';
      if (folder) {
        const command = p === '~' ? 'tar -czf - -C "$HOME" .'
          : p.startsWith('~/') ? `tar -czf - -C ${fileArg(p)}/.. -- ${q(base)}`
            : `tar -czf - -C ${q(path.posix.dirname(p.replace(/\/+$/, '')) || '/')} -- ${q(base)}`;
        return { child: await files.spawn(command), name: `${base}.tar.gz`, type: 'application/gzip' };
      }
      return { child: await files.spawn(`cat -- ${fileArg(p)}`), name: base, type: 'application/octet-stream' };
    },
    // noclobber unless overwrite: an existing file is never replaced by accident.
    async upload(dir, name, stream, { overwrite = false } = {}) {
      const target = `${fileArg(checkRemotePath(dir))}/${q(checkName(name))}`;
      const child = await files.spawn(`${overwrite ? '' : 'set -C; '}cat > ${target}`);
      let err = '';
      child.stderr.on('data', (b) => { err = (err + b).slice(-4000); });
      stream.pipe(child.stdin);
      stream.on('error', () => child.kill());
      const code = await new Promise((resolve) => { child.on('close', resolve); child.on('error', () => resolve(-1)); });
      if (code !== 0) {
        if (/exist|clobber/i.test(err)) { const e = new Error(`${name} already exists`); e.exists = true; throw e; }
        fail({ code, err, out: '' }, 'Upload failed');
      }
      return { ok: true };
    },
    // Sends a remote file to an HTTP endpoint from this computer, so the server needs no internet access or tools.
    async push(file, { url, method = 'PUT', headers = {} } = {}, { request } = {}) {
      const p = checkRemotePath(file);
      let u;
      try { u = new URL(String(url)); } catch { throw new Error('Enter a valid http:// or https:// URL'); }
      if (!/^https?:$/.test(u.protocol)) throw new Error('Enter a valid http:// or https:// URL');
      const m = String(method).toUpperCase();
      if (!['PUT', 'POST'].includes(m)) throw new Error('Method must be PUT or POST');
      const length = await this.size(p);
      const { child } = await this.download(p);
      const send = request || ((opts, cb) => (u.protocol === 'https:' ? https : http).request(u, opts, cb));
      return new Promise((resolve, reject) => {
        let sshErr = '';
        child.stderr.on('data', (b) => { sshErr = (sshErr + b).slice(-2000); });
        const req = send({ method: m, headers: { 'content-type': 'application/octet-stream', ...headers, 'content-length': String(length) }, timeout: 10 * 60_000 }, (res) => {
          let body = '';
          res.on('data', (b) => { if (body.length < 2000) body += b; });
          res.on('end', () => resolve({ status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300, body: body.slice(0, 2000), bytes: length }));
        });
        req.on('error', (e) => { child.kill(); reject(new Error(`Upload to ${u.host} failed: ${e.message}`)); });
        req.on('timeout', () => req.destroy(new Error('timed out')));
        child.on('close', (code) => { if (code !== 0) req.destroy(new Error(sshErr.trim() || `ssh exit ${code}`)); });
        child.stdout.pipe(req);
      });
    },
  };
}

export function cleanHeaders(text) {
  const out = {};
  for (const line of String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 20)) {
    const i = line.indexOf(':');
    const name = line.slice(0, i).trim(), value = line.slice(i + 1).trim();
    if (i < 1 || !/^[A-Za-z0-9-]{1,64}$/.test(name) || /[\r\n\0]/.test(value) || value.length > 4000) throw new Error(`Invalid header: ${line.slice(0, 40)}`);
    if (/^(host|content-length|transfer-encoding|connection)$/i.test(name)) continue;
    out[name.toLowerCase()] = value;
  }
  return out;
}
