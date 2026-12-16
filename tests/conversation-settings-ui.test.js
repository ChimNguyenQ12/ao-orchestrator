import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

const html = fs.readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8');
const section = (start, end) => {
  const from = html.indexOf(start), to = html.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, 'UI source section exists');
  return html.slice(from, to);
};
// Exercise the real form handlers with a small DOM fixture; no agent CLI or browser account is used.
function harness() {
  const elements = new Map();
  const $ = (id) => {
    if (!elements.has(id)) elements.set(id, { value: '', checked: false, style: {}, hidden: false, textContent: '', setAttribute() {}, scrollIntoView() {}, parentElement: { scrollTop: 0, classList: { toggle() {} } } });
    return elements.get(id);
  };
  const saved = { mode: 'team', access: 'write', rules: ['noGit'], context: 'Existing context', files: ['src/example.js'], constraints: 'Existing constraint', expected: 'Existing result',
    lead: { agent: 'fixture' }, workers: [{ agent: 'fixture' }], maxParallel: 2, workflow: 'custom', workingFolder: '', workspaces: [{ id: 'saved-folder', write: true }], hosts: [{ host: 'saved.invalid', user: 'ops' }] };
  const calls = [], notices = [];
  const context = vm.createContext({ $, console, calls, notices, saved, JSON, Promise, taskSync: [], renderSync() {},
    state: { agents: [{ id: 'fixture', status: { installed: true }, policy: {} }], runs: [], teams: [{ id: 'original', status: 'running' }] }, cmdSide: { remove() {} }, syncStudio() {},
    sel: 'team:original', curView: 'tasks', detail: null, teamView: null, editingSettings: null, composeBackup: null, settingsSaving: '', mode: 'single', workers: [{ agent: 'fixture' }], task: { access: 'read', rules: [] }, taskWs: [], taskHosts: [], workflow: 'custom',
    bindModel() {}, renderTaskReasoning() {}, renderWorkers() {}, renderTaskPolicy() {}, renderWorkflowHelp() {}, renderWs() {}, renderHosts() {}, syncReply() {}, saveDraft() {},
    async loadSsh() {}, async refresh() {}, async openSel() {}, async rememberSettings() {},
    esc: value => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'),
    toast(text) { notices.push(text); }, guard: (fn) => fn,
    async api(path, method, body) { calls.push({ path, method, body }); return method === 'POST' ? body : structuredClone(saved); },
  });
  $('fMode').querySelector = (selector) => ({ click() { context.mode = selector.includes('team') ? 'team' : 'single'; } });
  $('fAgent').value = 'fixture'; $('tLead').value = 'fixture'; $('tPar').value = '3'; $('fGoal').value = 'Unsent new task';
  vm.runInContext(section('function formSettings()', 'function renderPresets()'), context);
  vm.runInContext(section('function showPane()', 'let sendingReply = false;'), context);
  vm.runInContext(section('let startingTask = false;', "$('btnInit').onclick"), context);
  return { $, context, calls, notices };
}

test('settings form restores saved configuration and returns the edited goal as a follow-up draft', async () => {
  const { $, context, calls } = harness();
  $('replyText').value = 'Next question';
  await $('replySettings').onclick();
  assert.equal(context.editingSettings, 'team:original');
  assert.equal($('composeTitle').textContent, 'Task settings'); assert.equal($('btnRun').textContent, 'Save for next turn');
  assert.equal($('compose').style.display, ''); assert.equal($('detail').style.display, 'none');
  assert.equal($('fContext').value, 'Existing context'); assert.equal($('fGoal').value, 'Next question');
  assert.equal(context.taskHosts[0].host, 'saved.invalid'); assert.equal(context.taskWs[0].id, 'saved-folder');
  context.task.access = 'full'; context.taskHosts = [{ host: 'replacement.invalid', user: 'admin' }];
  context.taskWs = [{ id: 'replacement-folder', write: false }];
  $('fContext').value = 'Updated context'; $('fGoal').value = 'Inspect the replacement server'; $('tPar').value = '1';
  await $('btnRun').onclick();
  const write = calls.find((c) => c.method === 'POST');
  assert.equal(write.path, 'teams/original/settings');
  assert.equal(write.body.access, 'full'); assert.equal(write.body.context, 'Updated context');
  assert.equal(write.body.hosts[0].host, 'replacement.invalid'); assert.equal(write.body.workspaces[0].id, 'replacement-folder');
  assert.equal(write.body.maxParallel, 1);
  assert.equal(context.editingSettings, null); assert.equal(context.sel, 'team:original');
  assert.equal($('replyText').value, 'Inspect the replacement server');
  assert.equal($('fGoal').value, 'Unsent new task', 'new task form is restored separately');
  assert.equal($('detail').style.display, '');
  assert.equal(calls.filter((c) => c.method === 'POST').length, 1, 'saving does not launch a turn');
});

test('reopening task settings restores default credentials and preserves explicit per-host choices', () => {
  const { $, context } = harness();
  context.savedLogins = {
    mode: 'single', agent: 'fixture', access: 'full',
    hosts: [{ host: 'one.invalid', user: 'deploy', credentialId: 'shared' }, { host: 'two.invalid', user: 'deploy', credentialId: 'shared' }],
    hostLoginSettings: { defaultCredentialId: 'shared', hosts: [{ user: 'ops', credentialId: '' }, { user: 'admin', credentialId: 'shared' }] },
  };
  vm.runInContext('applyTaskConfig(savedLogins)', context);
  assert.equal($('fHostDefaultLogin').value, 'shared');
  assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(taskHosts.map(h => h.credentialId))', context)), ['', 'shared']);
  $('fHostDefaultLogin').value = 'replacement';
  const next = JSON.parse(vm.runInContext('JSON.stringify(formSettings())', context));
  assert.deepEqual(next.hosts.map(h => h.credentialId), ['replacement', 'shared']);
  assert.deepEqual(next.hosts.map(h => h.user), ['ops', 'admin']);
});

test('context defaults to resume, with an editable recent-turn limit that persists through next-turn settings', async () => {
  const { $, context, calls } = harness();
  await $('replySettings').onclick();
  assert.equal($('fContextMode').value, 'resume'); assert.equal($('fHistoryTurns').value, '12');
  assert.equal($('fHistoryTurnsRow').hidden, true);
  $('fContextMode').value = 'recent'; context.renderContextOptions();
  assert.equal($('fHistoryTurnsRow').hidden, false); assert.equal($('fHistoryTurns').disabled, false);
  $('fHistoryTurns').value = '7'; await $('btnRun').onclick();
  const saved = calls.find(c => c.method === 'POST' && c.path === 'teams/original/settings');
  assert.equal(saved.body.contextMode, 'recent'); assert.equal(saved.body.historyTurns, 7);
});

test('back discards unsaved configuration changes without losing the reply draft', async () => {
  const { $, context, calls } = harness();
  $('replyText').value = 'Keep this draft';
  await $('replySettings').onclick();
  $('fContext').value = 'Unsaved change'; $('fGoal').value = 'Unsaved goal';
  $('settingsBack').onclick();
  assert.equal(context.editingSettings, null); assert.equal(context.mode, 'single');
  assert.equal($('replyText').value, 'Keep this draft'); assert.equal($('fGoal').value, 'Unsent new task');
  assert.ok(!calls.some((c) => c.method === 'POST'));
});

test('a failed settings save leaves the edits open and re-enables saving', async () => {
  const { $, context } = harness(); await $('replySettings').onclick();
  $('fGoal').value = 'Retain unsent edits';
  context.api = async () => { throw new Error('Settings validation failed'); };
  await $('btnRun').onclick();
  assert.equal(context.editingSettings, 'team:original'); assert.equal($('btnRun').disabled, false);
  assert.equal($('fGoal').value, 'Retain unsent edits'); assert.equal($('compose').inert, false);
  assert.equal($('settingsError').hidden, false); assert.match($('settingsError').textContent, /Settings validation failed/);
});

test('working folder and its lock survive editing conversation settings', async () => {
  const { $, context, calls } = harness();
  context.saved.hosts = []; context.saved.workingFolder = 'saved-folder'; context.saved.lockWorkspace = true;
  await $('replySettings').onclick();
  assert.equal($('fWorkingFolder').value, 'saved-folder');
  assert.equal($('fLockWorkspace').checked, true);
  await $('btnRun').onclick();
  const saved = calls.find((c) => c.method === 'POST').body;
  assert.equal(saved.workingFolder, 'saved-folder');
  assert.equal(saved.lockWorkspace, true);
  assert.equal($('fLockWorkspace').checked, false, 'an earlier draft keeps its own checkbox state');
});

test('pending team steps display the actual folder contention reason', () => {
  const context = vm.createContext({});
  vm.runInContext(section('function waitReason(', '// The approval links'), context);
  const step = { id: 's1', status: 'pending', dependsOn: [], waitingFor: { message: 'Waiting for App A to release the working folder' } };
  const result = context.waitReason({ status: 'running', steps: [step] }, step);
  assert.equal(result.short, 'waiting for folder');
  assert.equal(result.long, step.waitingFor.message);
});
