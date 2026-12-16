#!/usr/bin/env node
// Import Agent Skills (folders with a SKILL.md) from public GitHub repositories into ./skills/<source>/<skill>/.
// Usage: npm run skills:update [-- source-id ...]      (no ids = every source in skills/sources.json)
//
// Only redistributable skills are copied. A skill is kept when, in this order:
//   1. its own folder has a LICENSE/COPYING file with a permissive license, or
//   2. its SKILL.md front matter says `license: MIT | Apache-2.0 | BSD | ISC | CC0 | CC-BY…`, or
//   3. the repository root has such a license file.
// Anything proprietary, source-available or unlicensed is skipped and listed in the report.
// skills/core/ (written for this project) is never touched.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Output folder: ./skills in a source checkout; the app passes AO_SKILLS_DIR for an npm install (see src/skill-library.js).
const SKILLS = process.env.AO_SKILLS_DIR ? path.resolve(process.env.AO_SKILLS_DIR) : path.join(ROOT, 'skills');
const MAX_FILE = 1024 * 1024; // larger files (datasets, videos, archives) stay in the source repository
const SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv', 'dist', 'build']);
const PERMISSIVE_TEXT = /Apache License|MIT License|Permission is hereby granted, free of charge|BSD (2|3)-Clause|Redistribution and use in source and binary forms|ISC License|CC0|Creative Commons (Attribution|Zero)|Mozilla Public License/i;
// "All rights reserved" alone is not a restriction (BSD texts contain it); these words are.
const RESTRICTED_TEXT = /proprietary|confidential|non-?commercial|source[- ]available|Use of these Figma/i;
const PERMISSIVE_ID = /^(MIT|Apache[- ]?2(\.0)?|BSD[- ]?(2|3)[- ]?Clause|BSD|ISC|CC0(-1\.0)?|CC[- ]BY[- ]?4(\.0)?|MPL[- ]?2(\.0)?|Unlicense)$/i;

const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'skills', 'sources.json'), 'utf8'));
const only = process.argv.slice(2);
fs.mkdirSync(SKILLS, { recursive: true });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-skills-'));

function git(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  if (r.status !== 0) throw new Error((r.stderr || r.stdout || 'git failed').trim().split('\n').pop());
  return r.stdout.trim();
}
const licenseFile = (dir) => { try { return fs.readdirSync(dir).find((n) => /^(licen[cs]e|copying)(\.(md|txt))?$/i.test(n)) || ''; } catch { return ''; } };
function frontMatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const out = {};
  if (!m) return out;
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z_-]+):\s*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    let v = kv[2].trim();
    if (v === '>' || v === '|' || v === '>-' || v === '|-' || v === '') { const parts = []; while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) parts.push(lines[++i].trim()); v = parts.join(' '); }
    out[kv[1].toLowerCase()] = v.replace(/^["']|["']$/g, '');
  }
  return out;
}
// → { ok, license, reason }
function judge(skillDir, fm, rootLicense) {
  const own = licenseFile(skillDir);
  if (own) {
    const text = fs.readFileSync(path.join(skillDir, own), 'utf8');
    if (RESTRICTED_TEXT.test(text)) return { ok: false, reason: `restricted license in ${own}` };
    if (PERMISSIVE_TEXT.test(text)) return { ok: true, license: (/Apache License/i.test(text) ? 'Apache-2.0' : /MIT License|Permission is hereby granted/i.test(text) ? 'MIT' : 'permissive') + ` (${own})` };
    return { ok: false, reason: `unrecognized license in ${own}` };
  }
  const id = String(fm.license || '').trim();
  if (id && PERMISSIVE_ID.test(id)) return { ok: true, license: id };
  if (id && /proprietary|LICENSE\.txt has complete terms|all rights/i.test(id)) return { ok: false, reason: `front matter license: ${id}` };
  if (rootLicense) return { ok: true, license: `${rootLicense} (repository)` };
  return { ok: false, reason: 'no license' };
}
function rootLicenseOf(repoDir) {
  const f = licenseFile(repoDir);
  if (!f) return '';
  const text = fs.readFileSync(path.join(repoDir, f), 'utf8');
  if (/Apache License/i.test(text)) return 'Apache-2.0';
  if (/MIT License|Permission is hereby granted, free of charge/i.test(text)) return 'MIT';
  if (/Redistribution and use in source and binary forms/i.test(text)) return 'BSD';
  if (/CC0|Creative Commons Zero/i.test(text)) return 'CC0';
  return '';
}
function* findSkills(dir) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  if (entries.some((e) => e.isFile() && e.name === 'SKILL.md')) { yield dir; return; }
  for (const e of entries) if (e.isDirectory() && !SKIP_DIRS.has(e.name)) yield* findSkills(path.join(dir, e.name));
}
function copySkill(from, to) {
  let skipped = 0;
  const walk = (src, dst) => {
    fs.mkdirSync(dst, { recursive: true });
    for (const e of fs.readdirSync(src, { withFileTypes: true })) {
      if (SKIP_DIRS.has(e.name) || e.name === '.DS_Store') continue;
      const s = path.join(src, e.name), d = path.join(dst, e.name);
      if (e.isDirectory()) walk(s, d);
      else if (e.isFile()) { if (fs.statSync(s).size > MAX_FILE) { skipped++; continue; } fs.copyFileSync(s, d); }
    }
  };
  walk(from, to);
  return skipped;
}
const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 64);

const report = { kept: 0, skipped: [], duplicates: 0, bigFiles: 0 };
const seenContent = new Set();
for (const src of config.sources) {
  if (only.length && !only.includes(src.id)) continue;
  const repoDir = path.join(tmp, src.id);
  process.stdout.write(`\n${src.id}: cloning ${src.repo} … `);
  try { git(['clone', '-q', '--depth', '1', src.repo, repoDir], tmp); } catch (e) { console.log(`failed (${e.message})`); continue; }
  const commit = git(['rev-parse', 'HEAD'], repoDir);
  const rootLicense = rootLicenseOf(repoDir);
  const out = path.join(SKILLS, src.id);
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  const names = new Set(), rows = [];
  const roots = (src.paths?.length ? src.paths : ['.']).map((p) => path.join(repoDir, p));
  // Prefer canonical folders over tool-specific copies (.gemini/.codex/.cursor) when the same skill appears twice.
  const dirs = [...new Set(roots.flatMap((r) => [...findSkills(r)]))].sort((a, b) => (/[\\/]\./.test(path.relative(repoDir, a)) ? 1 : 0) - (/[\\/]\./.test(path.relative(repoDir, b)) ? 1 : 0) || a.localeCompare(b));
  for (const dir of dirs) {
    // A symlinked SKILL.md becomes a one-line text file with the link target when cloned on Windows: follow it.
    let text = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
    const link = !text.includes('\n') && /^\.{1,2}\/[^\s]+\.md$/.test(text.trim()) && path.resolve(dir, text.trim());
    if (link && link.startsWith(repoDir) && fs.existsSync(link)) text = fs.readFileSync(link, 'utf8');
    const fm = frontMatter(text);
    const folder = path.basename(dir);
    const named = slug(fm.name || folder);
    if (src.include && !src.include.includes(folder) && !src.include.includes(named)) continue;
    if (src.exclude?.includes(folder) || src.exclude?.includes(named)) continue;
    const verdict = judge(dir, fm, rootLicense);
    if (!verdict.ok) { report.skipped.push(`${src.id}/${folder}: ${verdict.reason}`); continue; }
    const hash = crypto.createHash('sha1').update(text.replace(/\r/g, '')).digest('hex');
    if (seenContent.has(hash)) { report.duplicates++; continue; }
    seenContent.add(hash);
    let id = slug(fm.name || folder) || slug(folder);
    while (names.has(id)) id += '-2';
    names.add(id);
    report.bigFiles += copySkill(dir, path.join(out, id));
    if (link) fs.writeFileSync(path.join(out, id, 'SKILL.md'), text);
    // Keep the license next to a skill that relied on the repository's root license.
    if (verdict.license.endsWith('(repository)')) fs.copyFileSync(path.join(repoDir, licenseFile(repoDir)), path.join(out, id, 'LICENSE.txt'));
    rows.push(`| ${id} | \`${path.relative(repoDir, dir).replace(/\\/g, '/')}\` | ${verdict.license} |`);
    report.kept++;
  }
  if (licenseFile(repoDir)) fs.copyFileSync(path.join(repoDir, licenseFile(repoDir)), path.join(out, 'LICENSE'));
  for (const n of ['THIRD_PARTY_NOTICES.md', 'NOTICE', 'NOTICE.md']) if (fs.existsSync(path.join(repoDir, n))) fs.copyFileSync(path.join(repoDir, n), path.join(out, n));
  fs.writeFileSync(path.join(out, 'SOURCE.md'), `# Source: ${src.id}\n\nImported by \`npm run skills:update\` on ${new Date().toISOString().slice(0, 10)}.\n\n- Repository: ${src.repo}\n- Commit: \`${commit}\`\n- Repository license: ${rootLicense || 'none at the root (each skill below has its own)'}\n\nEach skill keeps its original files and license; see the license column.\n\n| Skill | Path in the repository | License |\n|---|---|---|\n${rows.join('\n')}\n`);
  console.log(`${rows.length} skills`);
}
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\nImported ${report.kept} skills. Duplicates dropped: ${report.duplicates}. Files over 1 MB left out: ${report.bigFiles}.`);
if (report.skipped.length) {
  fs.writeFileSync(path.join(SKILLS, 'SKIPPED.md'), `# Skills not imported\n\nThese were found but not copied because their license does not allow redistribution (or none was given).\n\n${report.skipped.map((s) => `- ${s}`).join('\n')}\n`);
  console.log(`Skipped ${report.skipped.length} skills because of their license — see skills/SKIPPED.md.`);
}
