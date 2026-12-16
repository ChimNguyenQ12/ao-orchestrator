// Skills: folders with a SKILL.md (the Agent Skills format) shipped in ./skills/<collection>/<skill>/ and, optionally,
// the user's own in ~/.agent-orchestrator/skills/<skill>/. Mention one as @skill-id in a goal or follow-up: its
// instructions go into the agent's handoff and its folder is opened read-only so scripts and references can be used.
import fs from 'node:fs';
import path from 'node:path';
import { HOME_DIR } from './info.js';
import { BUNDLED_SKILLS, SKILL_LIBRARY } from './skill-library.js';

const REPO_SKILLS = BUNDLED_SKILLS;
const USER_SKILLS = path.join(HOME_DIR, 'skills');
const MAX_PER_SKILL = 24_000; // characters of SKILL.md put into one handoff
const MAX_TOTAL = 60_000;
const MAX_SKILLS = 6;

function frontMatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  const out = {};
  if (!m) return { meta: out, body: text };
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z_-]+):\s*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    let v = kv[2].trim();
    if (['>', '|', '>-', '|-', ''].includes(v)) { const parts = []; while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) parts.push(lines[++i].trim()); v = parts.join(' '); }
    out[kv[1].toLowerCase()] = v.replace(/^["']|["']$/g, '');
  }
  return { meta: out, body: text.slice(m[0].length) };
}
const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 64);

let cache = { at: 0, list: [] };
/** Every available skill: { id, name, description, collection, license, dir }. Re-read at most every 15 s. */
export function listSkills() {
  if (Date.now() - cache.at < 15_000) return cache.list;
  const list = [], ids = new Set();
  const add = (dir, collection) => {
    let text;
    try { text = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8'); } catch { return; }
    const { meta } = frontMatter(text);
    let id = slug(path.basename(dir));
    if (ids.has(id)) id = slug(`${collection}-${id}`);
    if (!id || ids.has(id)) return;
    ids.add(id);
    // The skill's own LICENSE file wins; some front matter "license" fields name the license of a library it uses.
    list.push({ id, name: meta.name || path.basename(dir), description: String(meta.description || '').slice(0, 600), collection, license: licenseOf(dir, collection) || meta.license || '', dir });
  };
  const dirs = (p) => { try { return fs.readdirSync(p, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return []; } };
  // Own skills first, then the project's core skills, so their names win over imported ones.
  for (const s of dirs(USER_SKILLS)) add(path.join(USER_SKILLS, s), 'mine');
  const collections = dirs(REPO_SKILLS).sort((a, b) => (a === 'core' ? -1 : b === 'core' ? 1 : a.localeCompare(b)));
  for (const c of collections) for (const s of dirs(path.join(REPO_SKILLS, c)).sort()) add(path.join(REPO_SKILLS, c, s), c);
  // An npm install keeps the downloaded skills outside its package folder (see skill-library.js).
  if (SKILL_LIBRARY !== REPO_SKILLS) for (const c of dirs(SKILL_LIBRARY).filter((c) => c !== 'core').sort()) for (const s of dirs(path.join(SKILL_LIBRARY, c)).sort()) add(path.join(SKILL_LIBRARY, c, s), c);
  cache = { at: Date.now(), list };
  return list;
}
function licenseOf(dir, collection) {
  for (const d of collection === 'mine' || collection === 'core' ? [dir] : [dir, path.dirname(dir)]) {
    for (const n of ['LICENSE.txt', 'LICENSE', 'LICENSE.md']) {
      try { const t = fs.readFileSync(path.join(d, n), 'utf8'); return /Apache License/i.test(t) ? 'Apache-2.0' : /MIT License|Permission is hereby granted/i.test(t) ? 'MIT' : /Redistribution and use in source and binary forms/i.test(t) ? 'BSD' : 'see LICENSE'; } catch {}
    }
  }
  return collection === 'core' ? 'MIT' : '';
}

export function getSkill(id) {
  const s = listSkills().find((x) => x.id === id);
  if (!s) return null;
  const text = fs.readFileSync(path.join(s.dir, 'SKILL.md'), 'utf8');
  const files = [];
  const walk = (d, rel = '') => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (files.length >= 200) return; const r = rel ? `${rel}/${e.name}` : e.name; if (e.isDirectory()) walk(path.join(d, e.name), r); else files.push(r); } };
  try { walk(s.dir); } catch {}
  let source = '';
  try { source = fs.readFileSync(path.join(path.dirname(s.dir), 'SOURCE.md'), 'utf8'); } catch {}
  return { ...s, content: text, files, source: /Repository: (\S+)/.exec(source)?.[1] || (s.collection === 'core' ? 'Written for Agent Orchestrator' : '') };
}

/** Skill ids mentioned as @id in text (only real skills; at most 6). */
export function mentionedSkills(text) {
  const known = new Set(listSkills().map((s) => s.id));
  const out = [];
  for (const m of String(text || '').matchAll(/(?:^|[\s(,;])@([a-z0-9][a-z0-9-]{0,63})\b/gi)) {
    const id = m[1].toLowerCase();
    if (known.has(id) && !out.includes(id)) out.push(id);
  }
  return out.slice(0, MAX_SKILLS);
}
export const cleanSkillIds = (v) => { const known = new Set(listSkills().map((s) => s.id)); return [...new Set((Array.isArray(v) ? v : []).map((x) => String(x).toLowerCase()).filter((x) => known.has(x)))].slice(0, MAX_SKILLS); };

/** The skills for a handoff: their instructions (bounded) and folders. */
export function skillsForHandoff(ids) {
  const out = [];
  let budget = MAX_TOTAL;
  for (const id of cleanSkillIds(ids)) {
    const s = getSkill(id);
    if (!s) continue;
    const { body } = frontMatter(s.content);
    const room = Math.min(MAX_PER_SKILL, budget);
    if (room < 2000) break;
    const text = body.length > room ? `${body.slice(0, room)}\n…(truncated — read the full SKILL.md in the skill folder)` : body;
    budget -= text.length;
    out.push({ id: s.id, name: s.name, description: s.description, dir: s.dir, text, files: s.files.filter((f) => f !== 'SKILL.md').slice(0, 40) });
  }
  return out;
}
