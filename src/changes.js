import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

function normalizeDiff(dir, diff) {
  for (const root of [path.join(dir, 'before'), path.join(dir, 'after')]) {
    for (const spelling of [root, root.replaceAll('\\', '/'), root.replaceAll('\\', '\\\\')]) diff = diff.split(spelling).join('');
  }
  return diff.replace(/([ab])\/\//g, '$1/');
}

function snapshot(cwd) {
  const git = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 4_000_000 });
  if (git.status !== 0) return { available: false, files: {} };
  const files = {}; let budget = 8_000_000;
  for (const name of [...new Set(git.stdout.split('\0').filter(Boolean))].slice(0, 3000)) {
    if (name.split(/[\\/]/).some((p) => ['.ao', '.git', 'node_modules'].includes(p))) continue;
    const file = path.resolve(cwd, name);
    if (!file.startsWith(path.resolve(cwd) + path.sep)) continue;
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile() || st.size > 2_000_000) continue;
      const bytes = fs.readFileSync(file);
      const text = bytes.length <= 250_000 && bytes.length <= budget && !bytes.includes(0) ? bytes.toString('utf8') : null;
      if (text !== null) budget -= bytes.length;
      files[name] = { hash: crypto.createHash('sha256').update(bytes).digest('hex'), text };
    } catch {}
  }
  return { available: true, files };
}

export function beginChanges(cwd, dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'baseline.json'), JSON.stringify(snapshot(cwd)));
}

export function finishChanges(cwd, dir) {
  let before;
  try { before = JSON.parse(fs.readFileSync(path.join(dir, 'baseline.json'), 'utf8')); } catch { return; }
  const after = snapshot(cwd), files = [];
  const oldDir = path.join(dir, 'before'), newDir = path.join(dir, 'after');
  fs.mkdirSync(oldDir, { recursive: true }); fs.mkdirSync(newDir, { recursive: true });
  for (const name of new Set([...Object.keys(before.files), ...Object.keys(after.files)])) {
    const a = before.files[name], b = after.files[name];
    if (a?.hash === b?.hash) continue;
    const binary = (a && a.text === null) || (b && b.text === null);
    files.push({ path: name, status: !a ? 'added' : !b ? 'deleted' : 'modified', binary: !!binary });
    if (binary || files.length > 100) continue;
    for (const [root, item] of [[oldDir, a], [newDir, b]]) if (item) {
      const file = path.join(root, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, item.text);
    }
  }
  const git = files.length ? spawnSync('git', ['diff', '--no-index', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', '--', oldDir, newDir], { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 2_000_000 }) : null;
  let diff = git?.stdout || '';
  diff = normalizeDiff(dir, diff);
  const result = { available: before.available && after.available, files, truncated: diff.length > 500_000 || files.length > 100, diff: diff.slice(0, 500_000), at: new Date().toISOString() };
  fs.writeFileSync(path.join(dir, 'changes.json'), JSON.stringify(result));
  return result;
}

export function readChanges(dir) {
  try { const result = JSON.parse(fs.readFileSync(path.join(dir, 'changes.json'), 'utf8')); return { ...result, diff: normalizeDiff(dir, result.diff || '') }; }
  catch { return { available: false, files: [], diff: '', pending: fs.existsSync(path.join(dir, 'baseline.json')) }; }
}
