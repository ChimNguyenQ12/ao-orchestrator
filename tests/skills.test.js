import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, after } from 'node:test';

// Only the project's own core skills are tracked in git, so the tests rely on those.
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-skills-'));
process.env.AO_HOME = path.join(temp, 'home');
fs.mkdirSync(path.join(temp, 'home', 'skills', 'release-notes'), { recursive: true });
fs.writeFileSync(path.join(temp, 'home', 'skills', 'release-notes', 'SKILL.md'), '---\nname: release-notes\ndescription: >\n  Write release notes\n  from merged pull requests.\n---\n# Release notes\nGroup changes by area.\n');
const { listSkills, getSkill, mentionedSkills, cleanSkillIds, skillsForHandoff } = await import('../src/skills.js');
const { buildHandoff } = await import('../src/runner.js');
after(() => {
  assert.ok(path.basename(temp).startsWith('ao-skills-'));
  fs.rmSync(temp, { recursive: true, force: true });
});

test('skills come from the project and the user folder, with name, description and license', () => {
  const list = listSkills();
  const drawio = list.find((s) => s.id === 'drawio');
  assert.ok(drawio && drawio.collection === 'core' && drawio.license === 'MIT' && /draw\.io/.test(drawio.description));
  const mine = list.find((s) => s.id === 'release-notes');
  assert.equal(mine.collection, 'mine');
  assert.equal(mine.description, 'Write release notes from merged pull requests.', 'folded YAML descriptions are joined');
  assert.ok(getSkill('server-health-check').files.includes('SKILL.md'));
  assert.equal(getSkill('nope'), null);
});

test('@skill mentions pick real skills only; emails and unknown names are ignored', () => {
  assert.deepEqual(mentionedSkills('Draw it with @drawio, then check (@server-health-check). Mail ops@drawio.example, @unknown'), ['drawio', 'server-health-check']);
  assert.deepEqual(cleanSkillIds(['DRAWIO', 'x', 'drawio']), ['drawio']);
});

test('chosen skills go into the handoff with their folder', () => {
  const skills = skillsForHandoff(['drawio', 'release-notes']);
  const h = buildHandoff({ id: 'r1', agent: { name: 'X' }, from: 'you', goal: 'Diagram the cluster', cwd: temp, workdir: temp, access: 'write', rules: [], skills });
  assert.match(h, /## Skills to use/);
  assert.match(h, /### Skill: drawio — folder `[^`]*core[\\/]drawio`/);
  assert.match(h, /mxGraphModel/, 'the skill instructions themselves are included');
  assert.match(h, /### Skill: release-notes/);
  assert.ok(h.indexOf('## Skills to use') < h.indexOf('## Goal'));
  assert.doesNotMatch(buildHandoff({ id: 'r2', agent: { name: 'X' }, from: 'you', goal: 'x', cwd: temp, workdir: temp, access: 'read', rules: [] }), /Skills to use/);
});
