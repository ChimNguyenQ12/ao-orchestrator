import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, after } from 'node:test';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-preferences-'));
process.env.AO_HOME = path.join(temp, 'home');
const { savePreferences, readPreferences } = await import('../src/preferences.js');
after(() => {
  assert.equal(path.dirname(path.resolve(temp)), path.resolve(os.tmpdir()));
  assert.ok(path.basename(temp).startsWith('ao-preferences-')); fs.rmSync(temp, { recursive: true, force: true });
});

test('saved setups persist in the project and exclude goals, conversation context, folders and SSH targets', () => {
  const cwd = path.join(temp, 'scope'); fs.mkdirSync(cwd);
  const settings = { mode: 'team', lead: { agent: 'fixture', model: 'lead-model' }, workers: [{ agent: 'fixture', model: 'worker-model' }], access: 'write', rules: ['noGit'], maxParallel: 2, workflow: 'code-review',
    goal: 'PRIVATE_GOAL', context: 'PRIVATE_CONTEXT', files: ['PRIVATE_FILE'], hosts: [{ host: 'private.invalid', password: 'PRIVATE_PASSWORD' }], workspaces: [{ id: 'private-folder', path: '/private' }] };
  const result = savePreferences(cwd, { template: { label: 'My review team', settings } });
  const file = path.join(cwd, '.ao', 'ui-preferences.json'), saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(result.templates.length, 1); assert.equal(saved.templates[0].settings.workflow, 'code-review');
  assert.deepEqual(saved.templates[0].settings.workers, settings.workers); assert.deepEqual(saved.templates[0].settings.rules, ['noGit']);
  for (const field of ['goal', 'context', 'files', 'hosts', 'workspaces']) assert.equal(saved.templates[0].settings[field], undefined);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /PRIVATE_|private\.invalid/);
});

test('updating a saved name retains its identity; deleting it keeps defaults and other saved setups', () => {
  const cwd = path.join(temp, 'update'); fs.mkdirSync(cwd);
  let prefs = savePreferences(cwd, { defaults: { agent: 'fixture', access: 'read' }, template: { label: 'First', settings: { access: 'read' } } });
  const id = prefs.templates[0].id;
  prefs = savePreferences(cwd, { template: { label: 'First', settings: { access: 'write', workflow: 'analysis' } } });
  assert.equal(prefs.templates.length, 1); assert.equal(prefs.templates[0].id, id); assert.equal(prefs.templates[0].settings.access, 'write');
  savePreferences(cwd, { template: { label: 'Second', settings: {} } });
  savePreferences(cwd, { deleteTemplate: id }); prefs = readPreferences(cwd);
  assert.deepEqual(prefs.templates.map(t => t.label), ['Second']); assert.equal(prefs.defaults.access, 'read'); assert.equal(prefs.defaults.agent, 'fixture');
});

test('saving a thirteenth setup never silently removes another setup', () => {
  const cwd = path.join(temp, 'limit'); fs.mkdirSync(cwd);
  for (let i = 0; i < 12; i++) savePreferences(cwd, { template: { label: 'Setup ' + i, settings: {} } });
  assert.throws(() => savePreferences(cwd, { template: { label: 'Extra', settings: {} } }), /Delete one/);
  assert.equal(readPreferences(cwd).templates.length, 12);
  savePreferences(cwd, { deleteTemplate: readPreferences(cwd).templates[0].id });
  assert.equal(savePreferences(cwd, { template: { label: 'Extra', settings: {} } }).templates.length, 12);
});

test('saved setups retain independent reasoning levels for the single agent, lead and workers', () => {
  const cwd = path.join(temp, 'reasoning'); fs.mkdirSync(cwd);
  const settings = { agent: 'codex', reasoningEffort: 'high', lead: { agent: 'claude', reasoningEffort: 'max' }, workers: [{ agent: 'codex', reasoningEffort: 'ultra' }, { agent: 'claude', reasoningEffort: 'low' }] };
  const prefs = savePreferences(cwd, { defaults: settings, template: { label: 'Reasoning', settings } });
  for (const saved of [prefs.defaults, prefs.templates[0].settings]) {
    assert.equal(saved.reasoningEffort, 'high'); assert.equal(saved.lead.reasoningEffort, 'max');
    assert.deepEqual(saved.workers.map(w => w.reasoningEffort), ['ultra', 'low']);
  }
});

test('saved setups and defaults retain context mode and the editable turn limit', () => {
  const cwd = path.join(temp, 'context'); fs.mkdirSync(cwd);
  const settings = { contextMode: 'recent', historyTurns: 7 };
  const prefs = savePreferences(cwd, { defaults: settings, template: { label: 'Save tokens', settings } });
  for (const saved of [prefs.defaults, prefs.templates[0].settings]) {
    assert.equal(saved.contextMode, 'recent'); assert.equal(saved.historyTurns, 7);
  }
});
