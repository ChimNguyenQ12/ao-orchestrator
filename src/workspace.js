// Thư mục tham khảo: ngoài thư mục dự án đang mở, một task có thể được trỏ thêm vào các thư mục khác
// — mở sẵn trên máy, hoặc clone từ git. Agent đọc được (và sửa được, nếu bạn cho phép).
// Cơ chế thật nằm ở cờ của chính CLI: Claude Code và Codex dùng --add-dir, Gemini dùng --include-directories.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { HOME_DIR } from './info.js';
import { getConfig, setConfig, cleanWorkspace, isGitUrl } from './config.js';
import { driveRoots } from './local-files.js';

const CLONE_DIR = path.join(HOME_DIR, 'workspaces');
const jobs = new Map(); // id → { status, log, action }
export const workspaceJobs = () => Object.fromEntries(jobs);

export function listWorkspaces() {
  // Thư mục có thể đã bị xoá sau khi thêm — báo cho giao diện biết thay vì để task chết giữa chừng.
  return getConfig().workspaces.map((w) => ({ ...w, missing: !safeIsDir(w.path), job: jobs.get(w.id) || null }));
}

const safeIsDir = (p) => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

function save(list) {
  setConfig({ workspaces: list });
  return listWorkspaces();
}

function uniqueId(base, list) {
  let id = base;
  for (let i = 2; list.some((w) => w.id === id); i++) id = `${base}-${i}`;
  return id;
}

/** Thêm một thư mục có sẵn trên máy. */
export function addLocal({ path: p, label, write }) {
  const list = getConfig().workspaces;
  const w = cleanWorkspace({ path: p, label, write, source: 'local' }, true);
  const same = list.find((x) => path.resolve(x.path) === w.path);
  if (same) throw new Error(`This folder is already listed ("${same.label}")`);
  w.id = uniqueId(w.id, list);
  save([...list, w]);
  return w;
}

export function removeWorkspace(id, { deleteFiles } = {}) {
  const list = getConfig().workspaces;
  const w = list.find((x) => x.id === id);
  if (!w) throw new Error('Folder not found');
  // Chỉ xoá được file khi chính tool đã clone về; thư mục của bạn thì không bao giờ đụng tới.
  if (deleteFiles) {
    if (w.source !== 'git' || !path.resolve(w.path).startsWith(path.resolve(CLONE_DIR))) throw new Error('Only folders cloned by this application can be deleted from disk');
    fs.rmSync(w.path, { recursive: true, force: true });
  }
  save(list.filter((x) => x.id !== id));
  return { deleted: !!deleteFiles };
}

export function setWorkspace(id, patch) {
  const list = getConfig().workspaces;
  const i = list.findIndex((x) => x.id === id);
  if (i < 0) throw new Error('Folder not found');
  const next = [...list];
  next[i] = cleanWorkspace({ ...list[i], ...patch, id: list[i].id, path: list[i].path }, true);
  save(next);
  return next[i];
}

function git(args, cwd, onLog) {
  return new Promise((resolve) => {
    const child = spawn('git', args, { cwd, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    let out = '';
    const add = (b) => {
      out = (out + b).slice(-8000);
      onLog?.(String(b));
    };
    const timer = setTimeout(() => child.kill(), 10 * 60_000);
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: -1, out: e.code === 'ENOENT' ? 'Git is not installed on this computer' : e.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, out });
    });
  });
}

/** Clone một repo về làm thư mục tham khảo. Chạy nền; theo dõi qua workspaceJobs(). */
export function addGit({ url, branch, label, write }) {
  url = String(url || '').trim();
  if (!isGitUrl(url)) throw new Error('Git URL must use https://, ssh:// or git@host:path');
  if (/^https:\/\/[^/@\s]+:[^/@\s]+@/.test(url)) throw new Error('Keep passwords and tokens out of Git URLs. Use SSH or a Git credential manager');
  branch = /^[A-Za-z0-9._/][A-Za-z0-9._/-]{0,79}$/.test(String(branch || '')) ? String(branch) : '';
  const list = getConfig().workspaces;
  const name = String(label || '').trim() || (url.replace(/\.git$/, '').split(/[/:]/).pop() || 'repo');
  const w = cleanWorkspace({ path: path.join(CLONE_DIR, 'tmp'), label: name, write, source: 'git', url, branch }, false);
  w.id = uniqueId(w.id, list);
  w.path = path.join(CLONE_DIR, w.id);
  if (fs.existsSync(w.path)) throw new Error('A cloned folder with this name already exists. Choose a different label');

  jobs.set(w.id, { status: 'running', action: 'clone', log: `$ git clone ${url}\n` });
  (async () => {
    fs.mkdirSync(CLONE_DIR, { recursive: true });
    const args = ['clone', '--depth', '1', '--single-branch'];
    if (branch) args.push('-b', branch);
    args.push('--', url, w.path);
    const r = await git(args, CLONE_DIR, (t) => {
      const j = jobs.get(w.id);
      if (j) j.log = (j.log + t).slice(-6000);
    });
    const j = jobs.get(w.id);
    if (r.code === 0) {
      save([...getConfig().workspaces, w]);
      if (j) j.status = 'done';
      setTimeout(() => jobs.delete(w.id), 20_000).unref();
    } else {
      fs.rmSync(w.path, { recursive: true, force: true });
      if (j) {
        j.status = 'failed';
        j.log = (j.log + '\n' + r.out).slice(-6000);
      }
      setTimeout(() => jobs.delete(w.id), 120_000).unref();
    }
  })().catch(() => {});
  return { id: w.id, label: w.label, path: w.path };
}

/** Kéo bản mới nhất cho thư mục đã clone (không đụng thay đổi bạn đang sửa dở). */
export async function pullWorkspace(id) {
  const w = getConfig().workspaces.find((x) => x.id === id);
  if (!w) throw new Error('Folder not found');
  if (!safeIsDir(path.join(w.path, '.git'))) throw new Error('This folder is not a Git repository');
  const dirty = await git(['status', '--porcelain'], w.path);
  if (dirty.out.trim()) throw new Error('This folder has uncommitted changes. Resolve them before pulling');
  const r = await git(['pull', '--ff-only'], w.path);
  if (r.code) throw new Error(r.out.split('\n').filter(Boolean).slice(-2).join(' ').slice(0, 300) || 'git pull failed');
  return { out: r.out.trim().slice(-500) };
}

/** Từ lựa chọn của task → danh sách thư mục thật để đưa vào lệnh và gói bàn giao. */
// "This computer": not a saved folder but every drive of this machine (Windows: C:/, D:/ …; elsewhere /).
// The task may then work anywhere on this computer; what it may do is still limited by its access level and rules.
// Forward slashes keep a quoted Windows root ("C:/") from escaping its closing quote on the command line.
export const THIS_COMPUTER = 'this-computer';
// The transport selects a registered folder ID, never an arbitrary process cwd.
export function resolveWorkingFolder(id, workspaces, { write = false } = {}) {
  if (!id) return null;
  const folder = workspaces.find((w) => w.id === id && !w.computer);
  if (!folder || !safeIsDir(folder.path)) throw new Error('Choose an existing selected reference folder as the working folder');
  if (write && !folder.write) throw new Error('The working folder must allow edits for a task with write access');
  return fs.realpathSync(folder.path);
}
export function computerRoots() {
  return process.platform === 'win32' ? driveRoots().map((d) => d.replace(/\\$/, '/')) : ['/'];
}

export function resolveWorkspaces(picked, { canWrite }) {
  const all = getConfig().workspaces;
  const out = [], seen = new Set();
  for (const p of (Array.isArray(picked) ? picked : []).slice(0, 10)) {
    const id = typeof p === 'string' ? p : p?.id;
    if (seen.has(id)) continue;
    seen.add(id);
    if (id === THIS_COMPUTER) {
      const write = !!(typeof p === 'object' && p?.write) && canWrite;
      for (const root of computerRoots()) out.push({ id: THIS_COMPUTER, label: `This computer (${root})`, path: root, source: 'computer', computer: true, write });
      continue;
    }
    const w = all.find((x) => x.id === id);
    if (!w) continue;
    if (!safeIsDir(w.path)) throw new Error(`Reference folder "${w.label}" not found at ${w.path}`);
    const wantWrite = typeof p === 'object' && p?.write !== undefined ? !!p.write : w.write;
    out.push({ id: w.id, label: w.label, path: w.path, source: w.source, url: w.url, write: wantWrite && canWrite });
  }
  return out;
}
