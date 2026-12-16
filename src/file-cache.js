import fs from 'node:fs';

// Files that every poll reads again but that rarely change (run meta.json, team files). Their text is kept while
// the file's identity, size and modification time stay the same, so a poll costs a stat instead of a read.
// Callers still parse their own copy: nothing shared can be changed by one caller under another.
// Writers replace these files by rename, which gives a new identity and time, so a change is always seen.
const cache = new Map();
const MAX_FILES = 4000, MAX_BYTES = 64 * 1024 * 1024;
let bytes = 0;

export function readTextCached(file) {
  const st = fs.statSync(file); // a missing file throws, like readFileSync
  const hit = cache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size && hit.ino === st.ino) {
    cache.delete(file); cache.set(file, hit); // most recently used last
    return hit.text;
  }
  const text = fs.readFileSync(file, 'utf8');
  if (hit) { cache.delete(file); bytes -= hit.text.length; }
  if (st.size <= 4 * 1024 * 1024) {
    cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, text }); bytes += text.length;
    while (cache.size > MAX_FILES || bytes > MAX_BYTES) { const [key, old] = cache.entries().next().value; cache.delete(key); bytes -= old.text.length; }
  }
  return text;
}

export function clearTextCache() { cache.clear(); bytes = 0; }
