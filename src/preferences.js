import fs from 'node:fs';
import path from 'node:path';
import { cleanModel } from './agents.js';
import { cleanPolicy } from './policy.js';
import { randomUUID } from 'node:crypto';
import { cleanReasoningEffort } from './reasoning.js';
import { contextSettings } from './conversation-context.js';

const fileOf = (cwd) => path.join(cwd, '.ao', 'ui-preferences.json');
export function readPreferences(cwd) {
  try { return JSON.parse(fs.readFileSync(fileOf(cwd), 'utf8')); } catch { return { defaults: null, templates: [] }; }
}
function clean(input = {}) {
  const member = (x = {}) => ({ agent: /^[a-z0-9_-]{1,40}$/.test(x.agent || '') ? x.agent : '', model: cleanModel(x.model), ...(x.reasoningEffort !== undefined ? { reasoningEffort: cleanReasoningEffort(x.reasoningEffort) } : {}) });
  const policy = cleanPolicy({ access: input.access || 'read', rules: input.rules });
  return { mode: input.mode === 'team' ? 'team' : 'single', ...contextSettings(input), ...member(input), lead: member(input.lead), workers: (Array.isArray(input.workers) ? input.workers : []).slice(0, 6).map(member), access: policy.access || 'read', rules: policy.rules, maxParallel: Math.min(6, Math.max(1, Number(input.maxParallel) || 2)), workflow: ['code-review', 'analysis'].includes(input.workflow) ? input.workflow : 'custom' };
}
export function savePreferences(cwd, input) {
  const prefs = readPreferences(cwd);
  if (input.defaults) prefs.defaults = clean(input.defaults);
  if (input.template) {
    const label = String(input.template.label || '').trim().slice(0, 60);
    if (!label) throw new Error('Enter a saved setup name');
    const templates = Array.isArray(prefs.templates) ? prefs.templates : [];
    const existing = templates.find(t => t.label === label);
    if (!existing && templates.length >= 12) throw new Error('You can save up to 12 setups. Delete one before saving another.');
    const template = { id: existing?.id || randomUUID(), label, settings: clean(input.template.settings) };
    prefs.templates = [...templates.filter((x) => x.label !== label), template];
  }
  if (input.deleteTemplate) prefs.templates = (prefs.templates || []).filter((x) => x.id !== input.deleteTemplate);
  fs.mkdirSync(path.dirname(fileOf(cwd)), { recursive: true });
  const temp = fileOf(cwd) + '.tmp'; fs.writeFileSync(temp, JSON.stringify(prefs, null, 2)); fs.renameSync(temp, fileOf(cwd));
  return prefs;
}
