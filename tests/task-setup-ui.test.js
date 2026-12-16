import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

const html = fs.readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8');
const section = (from, to) => { const a = html.indexOf(from), b = html.indexOf(to, a + from.length); assert.ok(a >= 0 && b > a); return html.slice(a, b); };
function harness() {
  const elements = new Map();
  const $ = (id) => {
    if (!elements.has(id)) {
      const field = { id, checked: false, disabled: false, style: {}, textContent: '', _value: '', _html: '', open: false, focus() {}, showModal() { this.open = true; }, close() { this.open = false; } };
      Object.defineProperty(field, 'innerHTML', { get() { return this._html; }, set(value) { this._html = value; if (id === 'fPreset') { this.options = [...value.matchAll(/<option value="([^"]*)"/g)].map(m => m[1]); if (!this.options.includes(this._value)) this._value = ''; } } });
      Object.defineProperty(field, 'value', { get() { return this._value; }, set(value) { this._value = id === 'fPreset' && this.options && !this.options.includes(value) ? '' : value; } });
      elements.set(id, field);
    }
    return elements.get(id);
  };
  const calls = [], notices = [], historyCalls = [];
  const context = vm.createContext({ $, calls, notices, historyCalls, JSON, Promise, taskSync: [], renderSync() {},
    state: { agents: [{ id: 'fixture', name: 'Fixture', status: { installed: true }, policy: {} }] },
    mode: 'single', editingSettings: null, sel: 'current', detail: { meta: { id: 'current', thread: 'root' } }, teamView: null, detailKey: '', teamKey: '',
    workflow: 'custom', workers: [{ agent: 'fixture', model: '' }], task: { access: 'read', rules: [] }, taskWs: [{ id: 'folder' }], taskHosts: [{ host: 'keep.invalid' }],
    preferences: { defaults: null, templates: [{ id: 'saved-1', label: 'go go', settings: { mode: 'team', lead: { agent: 'fixture' }, workers: [{ agent: 'fixture' }], access: 'write', rules: ['noGit'], maxParallel: 2, workflow: 'code-review' } }] },
    esc: value => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'),
    accLabel: value => value, ruleLabel: value => value, day: value => value,
    bindModel() {}, renderTaskReasoning() {}, renderWorkers() {}, renderTaskPolicy() {}, renderWs() {}, renderHosts() {}, showPane() {}, closeSettings() {},
    guard: fn => fn, appConfirm: async () => true, toast: text => notices.push(text), async refresh() {},
    history: { replaceState: (...args) => historyCalls.push(args) },
  });
  context.api = async (path, method, body) => {
    calls.push({ path, method, body });
    if (path === 'preferences') {
      const prefs = structuredClone(context.preferences);
      if (body.template) prefs.templates.push({ id: 'new-setup', label: body.template.label, settings: body.template.settings });
      if (body.deleteTemplate) prefs.templates = prefs.templates.filter(t => t.id !== body.deleteTemplate);
      return prefs;
    }
    if (path === 'task-trash') return { tasks: [] };
    return { thread: 'root' };
  };
  $('fMode').querySelector = selector => ({ click() { context.mode = selector.includes('team') ? 'team' : 'single'; } });
  $('fAgent').value = 'fixture'; $('tLead').value = 'fixture'; $('tPar').value = '2'; $('fGoal').value = 'Keep this goal'; $('fContext').value = 'Keep this context';
  vm.runInContext(section('function renderWorkflowHelp()', 'function renderPresets()'), context);
  vm.runInContext(section('function renderPresets()', 'async function rememberSettings('), context);
  vm.runInContext(section('const deletingTasks = new Set();', "$('runs').onclick"), context);
  vm.runInContext('renderPresets(); renderWorkflowHelp();', context);
  return { $, context, calls, notices, historyCalls };
}

test('team approach is optional and only changes the planning pattern, while saved setups are a separate list', () => {
  const { $, context, calls } = harness();
  assert.equal($('fWorkflow').value, 'custom'); assert.match($('fWorkflowHelp').textContent, /do not have to choose/);
  assert.match($('fPreset').innerHTML, /No saved setup selected/); assert.match($('fPreset').innerHTML, /go go/);
  assert.doesNotMatch($('fPreset').innerHTML, /value="code-review"|value="analysis"/);
  $('fWorkflow').value = 'analysis'; $('fWorkflow').onchange();
  assert.equal(context.workflow, 'analysis'); assert.equal(context.mode, 'single'); assert.equal(context.task.access, 'read');
  assert.equal(calls.length, 0, 'choosing an approach never launches a task');
});

test('loading a saved setup fills configuration while keeping the goal, context and targets, and starts no task', () => {
  const { $, context, calls } = harness();
  $('fPreset').value = 'saved:saved-1'; $('fPreset').onchange();
  assert.equal(context.mode, 'team'); assert.equal(context.workflow, 'code-review'); assert.equal(context.task.access, 'write');
  assert.equal($('fGoal').value, 'Keep this goal'); assert.equal($('fContext').value, 'Keep this context');
  assert.equal(context.taskHosts[0].host, 'keep.invalid'); assert.equal(context.taskWs[0].id, 'folder');
  assert.equal(calls.length, 0); assert.equal($('deletePreset').disabled, false); assert.match($('prefNote').textContent, /nothing has started/);
});

test('saving previews configuration and leaves the new saved setup selected for later deletion', async () => {
  const { $, calls } = harness();
  $('savePreset').onclick(); assert.equal($('dlgPreset').open, true); assert.match($('presetSummary').innerHTML, /Fixture/);
  $('presetName').value = 'New setup'; await $('presetSave').onclick();
  assert.deepEqual(calls.map(c => c.path), ['preferences']);
  assert.equal(calls[0].body.template.settings.goal, undefined);
  assert.equal($('fPreset').value, 'saved:new-setup'); assert.equal($('deletePreset').disabled, false);
  assert.match($('prefNote').textContent, /Goal, folders and SSH targets were not saved/);
});

test('deleting a saved setup is separate from deleting tasks and keeps the current form intact', async () => {
  const { $, context, calls } = harness(); $('fPreset').value = 'saved:saved-1'; $('fPreset').onchange();
  context.appConfirm = () => false; await $('deletePreset').onclick(); assert.equal(calls.length, 0);
  context.appConfirm = () => true; await $('deletePreset').onclick();
  assert.equal(calls[0].body.deleteTemplate, 'saved-1'); assert.equal($('fPreset').value, ''); assert.equal($('deletePreset').disabled, true);
  assert.equal(context.mode, 'team'); assert.equal(context.task.access, 'write'); assert.equal($('fGoal').value, 'Keep this goal');
});

test('delete task confirms the history-only scope and returns the selected conversation to the compose screen', async () => {
  const { context, calls, historyCalls, notices } = harness(); let confirmation = '';
  context.appConfirm = text => { confirmation = text; return true; };
  await context.deleteTask('runs', 'current');
  assert.match(confirmation, /all its turns/); assert.match(confirmation, /Project files, branches and changes on servers are kept/);
  assert.equal(calls[0].path, 'runs/current'); assert.equal(calls[0].method, 'DELETE'); assert.equal(context.sel, null);
  assert.equal(historyCalls.at(-1)[2], '#tasks'); assert.match(notices[0], /Deleted tasks/);
});

test('canceling task deletion sends nothing and restoring uses the selected deleted conversation', async () => {
  const { $, context, calls } = harness(); context.appConfirm = () => false;
  await context.deleteTask('runs', 'current'); assert.equal(calls.length, 0); assert.equal(context.sel, 'current');
  const button = { dataset: { restoreKind: 'teams', restoreThread: 'team-thread' } };
  await $('deletedTasksBody').onclick({ target: { closest: () => button } });
  assert.equal(calls[0].path, 'task-trash/teams/team-thread/restore'); assert.equal(calls[0].method, 'POST');
  assert.match($('deletedTasksBody').innerHTML, /No deleted tasks/);
});
