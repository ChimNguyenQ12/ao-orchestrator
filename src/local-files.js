// Duyệt thư mục trên chính máy chạy Orchestrator (web UI chỉ nghe loopback) và lưu file đính kèm của khung chat.
// File đính kèm được chép vào <dự án>/.ao/attachments/ để agent nào cũng đọc được bằng đường dẫn tương đối,
// không cần mở thêm quyền đọc ngoài dự án.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { aoDir } from './runner.js';

const MAX_ENTRIES = 2000;
export const MAX_ATTACHMENT = 25 * 1024 * 1024;

export const driveRoots = () => roots();
function roots() {
  if (process.platform !== 'win32') return ['/'];
  const out = [];
  for (let c = 65; c <= 90; c++) {
    const d = String.fromCharCode(c) + ':\\';
    try { if (fs.statSync(d).isDirectory()) out.push(d); } catch {}
  }
  return out;
}

/** Liệt kê một thư mục: thư mục con (và file nếu files=true). Ẩn mục không đọc được. */
export function listDir(input, { files = false } = {}) {
  const raw = String(input || '').trim();
  const dir = path.resolve(raw || os.homedir());
  let st;
  try { st = fs.statSync(dir); } catch { throw new Error(`Folder not found: ${dir}`); }
  if (!st.isDirectory()) throw new Error(`Not a folder: ${dir}`);
  let names = [];
  try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { throw new Error(`Cannot open ${dir}: ${e.code || e.message}`); }
  const entries = [];
  for (const d of names) {
    if (entries.length >= MAX_ENTRIES) break;
    let isDir = d.isDirectory();
    if (d.isSymbolicLink()) { try { isDir = fs.statSync(path.join(dir, d.name)).isDirectory(); } catch { continue; } }
    if (!isDir && !(files && (d.isFile() || d.isSymbolicLink()))) continue;
    entries.push({ name: d.name, path: path.join(dir, d.name), dir: isDir });
  }
  entries.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) : a.dir ? -1 : 1));
  const parent = path.dirname(dir);
  return { path: dir, parent: parent === dir ? '' : parent, home: os.homedir(), roots: roots(), sep: path.sep, entries, truncated: names.length > entries.length && entries.length >= MAX_ENTRIES };
}

/* ---------- Media viewer: images, videos and audio that agents produced ---------- */
// SVG is left out on purpose: it can carry scripts. Everything is also served with a sandbox CSP.
export const MEDIA_TYPES = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.avif': 'image/avif',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.ogv': 'video/ogg', '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.flac': 'audio/flac', '.aac': 'audio/aac',
};
/** Find a media file an agent mentioned: absolute, file://, ~/…, or relative to the run's folder or the project. */
export function findMedia(raw, bases) {
  let p = String(raw || '').trim().replace(/^["'`]|["'`]$/g, '');
  if (/^file:\/\//i.test(p)) { try { p = fileURLToPath(p); } catch { throw new Error('Invalid file link'); } }
  if (p.startsWith('~/') || p.startsWith('~\\')) p = path.join(os.homedir(), p.slice(2));
  const type = MEDIA_TYPES[path.extname(p).toLowerCase()];
  if (!type) throw new Error('Only images, videos and audio can be opened in the viewer');
  const candidates = path.isAbsolute(p) ? [p] : bases.filter(Boolean).map((b) => path.resolve(b, p));
  for (const file of candidates) {
    try { const st = fs.statSync(file); if (st.isFile()) return { file, type, size: st.size }; } catch {}
  }
  throw new Error(`File not found: ${p}`);
}

const safeName = (n) => (path.basename(String(n || '')).replace(/[^\p{L}\p{N}._ -]+/gu, '_').replace(/^[.\s]+/, '').slice(0, 120) || 'file');

function target(cwd, name) {
  const day = new Date().toISOString().slice(0, 10);
  const dir = path.join(aoDir(cwd), 'attachments', day);
  fs.mkdirSync(dir, { recursive: true });
  const base = safeName(name), ext = path.extname(base), stem = base.slice(0, base.length - ext.length);
  let file = path.join(dir, base);
  for (let i = 2; fs.existsSync(file); i++) file = path.join(dir, `${stem}-${i}${ext}`);
  return file;
}
const result = (cwd, file, size) => ({ path: path.relative(cwd, file).split(path.sep).join('/'), name: path.basename(file), size });

/** Lưu file gửi từ trình duyệt (base64, hoặc data: URL khi dán ảnh). */
export function saveAttachment(cwd, { name, data } = {}) {
  const b64 = String(data || '').replace(/^data:[^;,]*;base64,/, '');
  if (!b64 || !/^[A-Za-z0-9+/=\s]+$/.test(b64)) throw new Error('Attachment data is missing or invalid');
  const buf = Buffer.from(b64, 'base64');
  if (!buf.length) throw new Error('Attachment is empty');
  if (buf.length > MAX_ATTACHMENT) throw new Error('Attachments are limited to 25 MB each');
  const file = target(cwd, name);
  fs.writeFileSync(file, buf);
  return result(cwd, file, buf.length);
}

/** Chép một file có sẵn trên máy (chọn bằng trình duyệt thư mục) vào thư mục đính kèm. */
export function copyAttachment(cwd, source) {
  const src = path.resolve(String(source || ''));
  let st;
  try { st = fs.statSync(src); } catch { throw new Error(`File not found: ${src}`); }
  if (!st.isFile()) throw new Error('Select a file, or attach the folder as a reference folder');
  if (st.size > MAX_ATTACHMENT) throw new Error('Attachments are limited to 25 MB each');
  const file = target(cwd, path.basename(src));
  fs.copyFileSync(src, file);
  return result(cwd, file, st.size);
}
