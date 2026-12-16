// Artifacts tab: the files tasks produced for the user, kept in <project>/artifacts/<conversation>/.
// Lists, serves (preview / download), deletes and opens them with the computer's default app.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { artifactsRoot } from './runner.js';

const EXT = {
  image: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'avif', 'ico'],
  video: ['mp4', 'webm', 'mov', 'mkv', 'm4v', 'ogv'],
  audio: ['mp3', 'wav', 'ogg', 'oga', 'm4a', 'flac', 'aac'],
  pdf: ['pdf'],
  sheet: ['xlsx', 'xlsm', 'xls', 'ods', 'csv', 'tsv'],
  doc: ['docx', 'doc', 'odt', 'rtf'],
  slides: ['pptx', 'ppt', 'odp'],
  text: ['txt', 'md', 'markdown', 'rst', 'adoc', 'log', 'out', 'json', 'jsonl', 'ndjson', 'yaml', 'yml', 'xml', 'html', 'htm', 'ini', 'conf', 'cfg', 'config', 'cnf', 'properties', 'env',
    'toml', 'hcl', 'tf', 'tfvars', 'j2', 'jinja', 'tpl', 'service', 'timer', 'socket', 'repo', 'list', 'rules', 'sh', 'bash', 'zsh', 'ps1', 'psm1', 'psd1', 'bat', 'cmd',
    'py', 'js', 'mjs', 'cjs', 'ts', 'go', 'java', 'kt', 'rs', 'rb', 'php', 'pl', 'lua', 'c', 'h', 'cpp', 'cs', 'sql', 'diff', 'patch', 'mmd', 'dot', 'puml', 'csr', 'crt'],
  archive: ['zip', '7z', 'tar', 'gz', 'tgz', 'rar', 'bz2', 'xz'],
};
const KIND = Object.fromEntries(Object.entries(EXT).flatMap(([k, list]) => list.map((e) => [e, k])));
// Text files known by name rather than extension (README, Dockerfile, hosts, nginx.conf.d entries…).
const TEXT_NAMES = /^(readme|license|licence|changelog|notice|authors|dockerfile|containerfile|makefile|jenkinsfile|vagrantfile|procfile|gemfile|hosts|crontab|inventory|sshd_config|ssh_config)$/i;
export const artifactKind = (name) => {
  const ext = path.extname(name).slice(1).toLowerCase();
  if (!ext && TEXT_NAMES.test(path.basename(name))) return 'text';
  return ext === 'csv' || ext === 'tsv' ? 'sheet' : KIND[ext] || 'other';
};
const MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml', avif: 'image/avif', ico: 'image/x-icon',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska', m4v: 'video/mp4', ogv: 'video/ogg',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', m4a: 'audio/mp4', flac: 'audio/flac', aac: 'audio/aac', pdf: 'application/pdf',
};
// Text-like files (HTML and SVG source included) are shown as plain text: an agent-made page never runs in the app's origin.
export function artifactType(name) {
  const ext = path.extname(name).slice(1).toLowerCase(), kind = artifactKind(name);
  if (kind === 'text' || ext === 'csv' || ext === 'tsv') return 'text/plain; charset=utf-8';
  return MIME[ext] || 'application/octet-stream';
}
const MAX_FILES = 5000, MAX_DEPTH = 8;
const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';

export function createArtifacts(cwd) {
  const root = () => artifactsRoot(cwd);
  // A path relative to the artifacts folder, never outside it (no "..", no absolute path, no link escaping it).
  function resolve(rel, { allowRoot = false } = {}) {
    const p = String(rel ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (p.length > 1024 || /[\0\r\n]/.test(p) || p.split('/').some((s) => s === '..')) throw new Error('Invalid path');
    if (!p && !allowRoot) throw new Error('Choose a file or folder');
    const base = path.resolve(root()), full = path.resolve(base, p);
    if (full !== base && !full.startsWith(base + path.sep)) throw new Error('Invalid path');
    if (!fs.existsSync(full)) throw new Error('Not found: ' + p);
    const real = fs.realpathSync(full), realBase = fs.realpathSync(base);
    if (real !== realBase && !real.startsWith(realBase + path.sep)) throw new Error('Invalid path');
    return full;
  }
  const rel = (full) => path.relative(root(), full).split(path.sep).join('/');

  /** Top-level folders (one per conversation) with their files, newest first; files at the root come under key "". */
  function list() {
    const base = root(), groups = new Map();
    if (!fs.existsSync(base)) return { root: base, folders: [], truncated: false };
    let count = 0, truncated = false;
    const walk = (dir, depth, key) => {
      let entries = [];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (e.name.startsWith('.')) continue; // .gitignore and other hidden files
        const full = path.join(dir, e.name);
        if (e.isDirectory()) { if (depth < MAX_DEPTH) walk(full, depth + 1, key ?? e.name); if (key === null && !groups.has(e.name)) groups.set(e.name, []); continue; }
        if (!e.isFile()) continue;
        if (++count > MAX_FILES) { truncated = true; return; }
        let st; try { st = fs.statSync(full); } catch { continue; }
        const k = key ?? '';
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push({ path: rel(full), name: e.name, dir: path.relative(key === null ? base : path.join(base, k), path.dirname(full)).split(path.sep).join('/'),
          size: st.size, modified: st.mtime.toISOString(), kind: artifactKind(e.name) });
      }
    };
    walk(base, 0, null);
    const folders = [...groups].map(([key, files]) => {
      files.sort((a, b) => b.modified.localeCompare(a.modified));
      let st = null; try { st = fs.statSync(key ? path.join(base, key) : base); } catch {}
      return { key, files, size: files.reduce((n, f) => n + f.size, 0), modified: files[0]?.modified || st?.mtime.toISOString() || '' };
    }).filter((f) => f.files.length || f.key);
    folders.sort((a, b) => b.modified.localeCompare(a.modified));
    return { root: base, folders, truncated };
  }
  function file(relPath) {
    const full = resolve(relPath), st = fs.statSync(full);
    if (!st.isFile()) throw new Error('Not a file');
    return { full, name: path.basename(full), size: st.size, type: artifactType(full) };
  }
  function remove(relPath) {
    const full = resolve(relPath);
    fs.rmSync(full, { recursive: true, force: true });
    return rel(full);
  }
  // Opens with the default app (Excel, a video player...) or shows it in the file manager, on this computer.
  function open(relPath, { reveal = false } = {}) {
    if (reveal && !relPath) fs.mkdirSync(root(), { recursive: true });
    const full = resolve(relPath, { allowRoot: reveal });
    if (/"/.test(full)) throw new Error('Cannot open a path that contains quotes');
    // explorer.exe wants /select,"C:\path with spaces" exactly, so its argument is passed verbatim.
    const [cmd, args] = process.platform === 'win32' ? ['explorer.exe', [reveal ? `/select,"${full}"` : `"${full}"`]]
      : process.platform === 'darwin' ? ['open', reveal ? ['-R', full] : [full]] : ['xdg-open', [reveal ? path.dirname(full) : full]];
    spawn(cmd, args, { detached: true, stdio: 'ignore', windowsVerbatimArguments: process.platform === 'win32' }).on('error', () => {}).unref();
  }
  // A folder downloads as .zip (tar.exe on Windows and macOS write zip) or .tar.gz on Linux.
  function folderArchive(relPath) {
    const full = resolve(relPath, { allowRoot: true });
    if (!fs.statSync(full).isDirectory()) throw new Error('Not a folder');
    const base = path.basename(full) || 'artifacts', zip = process.platform !== 'linux';
    const args = zip ? ['--format', 'zip', '-cf', '-', '-C', path.dirname(full), base] : ['-czf', '-', '-C', path.dirname(full), base];
    return { child: spawn(tar, args, { windowsHide: true }), name: `${base}.${zip ? 'zip' : 'tar.gz'}`, type: zip ? 'application/zip' : 'application/gzip' };
  }
  return { root, list, file, remove, open, folderArchive, resolve };
}
