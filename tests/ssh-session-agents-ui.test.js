import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

class Element {
  constructor(tag) { this.tag = tag; this.children = []; this.value = ''; this.hidden = false; this.scrollHeight = 200; this.scrollTop = 0; this.clientHeight = 200;
    const classes = new Set(); this.classList = { add: (s) => classes.add(s), remove: (s) => classes.delete(s), contains: (s) => classes.has(s), toggle(s, on) { if (on) classes.add(s); else classes.delete(s); } }; }
  append(...children) { for (const child of children) { child.parent = this; this.children.push(child); if (this.tag === 'select' && !this.value) this.value = child.value; } }
  replaceChildren(...children) { this.children = []; this.append(...children); }
  setAttribute(name, value) { this[name] = value; }
  addEventListener() {} focus() {} querySelectorAll() { return []; }
}
const state = (id, extra = {}) => ({ sessionId: id, available: true, directory: '/srv/app', settings: {},
  agents: [{ id: 'fixture', name: 'Fixture', installed: true }, { id: 'missing', name: 'Missing', installed: false }], turns: [], busy: false, awaitingApproval: false, ...extra });
function harness() {
  const timers = new Map(); let n = 0;
  const context = { window: {}, WebSocket: { OPEN: 1 }, URL, document: { createElement: (tag) => new Element(tag), createTextNode: (text) => ({ textContent: text }) },
    setTimeout(fn) { timers.set(++n, fn); return n; }, clearTimeout(id) { timers.delete(id); } };
  vm.runInNewContext(fs.readFileSync(new URL('../ui/ssh-workspace.js', import.meta.url), 'utf8'), context);
  const ui = Object.create(context.window.SSHWorkspace.prototype), calls = [];
  ui.sessions = new Map(); ui.fit = () => {}; ui.notify = () => {};
  ui.api = async (path, method, body) => { calls.push({ path, method, body });
    if(path.startsWith('agents/'))return {agent:path.split('/')[1],defaultModel:'',models:[{id:'next-model',name:'Next Model'}]};
    return state(path.split('/')[2]); };
  function session(id) {
    const s = { info: { id, title: id, target: { host: id + '.invalid', user: 'ops' } }, main: new Element('div'), aiToggle: new Element('button'), filesToggle: new Element('button'), cwd: '' };
    ui.sessions.set(id, s); ui.buildAssistant(s); s.ai.hidden = false; return s;
  }
  return { ui, calls, session, timers };
}

test('each sidebar uses configured CLI agents and sends only to its own session', async () => {
  const { ui, session, calls } = harness(), a = session('one'), b = session('two');
  await Promise.all([ui.refreshAi(a), ui.refreshAi(b)]);
  assert.equal(a.aiAgent.value, 'fixture'); assert.equal(a.aiDirectory.value, '/srv/app'); assert.equal(a.aiSend.disabled, false);
  assert.equal(a.aiModelPick.tag, 'select');
  assert.ok(a.aiModelPick.children.some(o => o.value === 'next-model' && o.textContent === 'Next Model'));
  assert.equal(a.aiAgent.children.find((e) => e.value === 'missing').disabled, true);
  a.aiModelPick.value = 'next-model'; a.aiInput.value = 'Inspect services';
  await ui.aiAsk(a, a.aiInput.value);
  const request = calls.find((c) => c.method === 'POST');
  assert.equal(request.path, 'ssh/sessions/one/agent'); assert.equal(request.body.agent, 'fixture');
  assert.equal(request.body.model, 'next-model'); assert.equal(request.body.directory, '/srv/app');
  assert.equal(a.aiInput.value, ''); assert.equal(b.aiModelPick.value, '');
  assert.ok(!calls.some((c) => c.path === 'assistant'));
});

test('model dropdown keeps a saved selection, shows friendly names and preserves the selection after refresh', async () => {
  const { ui, session } = harness(), a = session('one');
  const agents = [{ id: 'fixture', name: 'Fixture', installed: true, model: 'default-model' }];
  const result = { agent: 'fixture', defaultModel: 'default-model', models: [{ id: 'default-model', name: 'Default Friendly Name' }, { id: 'saved-model', name: 'Saved Friendly Name' }] };
  ui.api = async (path) => path.startsWith('agents/') ? result : state('one', { agents, settings: { agent: 'fixture', model: 'saved-model' } });
  await ui.refreshAi(a); await new Promise(resolve => setImmediate(resolve));
  assert.equal(a.aiModelPick.value, 'saved-model');
  assert.equal(a.aiModelPick.children.find(o => o.value === '').textContent, 'Default · Default Friendly Name');
  assert.equal(a.aiModelPick.children.find(o => o.value === 'saved-model').textContent, 'Saved Friendly Name');
  await ui.loadAiModels(a, true); assert.equal(a.aiModelPick.value, 'saved-model');
});

test('switching agents loads that agent model choices and ignores a late response for the previous agent', async () => {
  const { ui, session } = harness(), a = session('one'); let resolveFirst;
  ui.api = (path) => path.includes('first/models') ? new Promise(resolve => { resolveFirst = resolve; }) : Promise.resolve({ agent: 'second', models: [{ id: 'second-model', name: 'Second Model' }] });
  const agents = [{ id: 'first', name: 'First', installed: true }, { id: 'second', name: 'Second', installed: true }];
  ui.aiRender(a, state('one', { agents }));
  a.aiAgent.value = 'second'; a.aiAgent.onchange(); await new Promise(resolve => setImmediate(resolve));
  assert.ok(a.aiModelPick.children.some(o => o.value === 'second-model'));
  a.aiModelPick.value = 'second-model'; resolveFirst({ agent: 'first', models: [{ id: 'first-model', name: 'First Model' }] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(a.aiModelPick.value, 'second-model'); assert.ok(!a.aiModelPick.children.some(o => o.value === 'first-model'));
});

test('failed model refresh keeps the existing dropdown selection and allows retry', async () => {
  const { ui, session } = harness(), a = session('one'); await ui.refreshAi(a);
  await new Promise(resolve => setImmediate(resolve));
  a.aiModelPick.value = 'next-model'; ui.api = async () => { throw new Error('Metadata query failed'); };
  await ui.loadAiModels(a, true);
  assert.equal(a.aiModelPick.value, 'next-model'); assert.equal(a.aiModelsRefresh.disabled, false);
  assert.match(a.aiModelsNote.textContent, /Current selection kept/);
});

test('reasoning dropdown shows the selected model capabilities, explains Default and sends the chosen level', async () => {
  const { ui, session } = harness(), a = session('one'), requests = [];
  const agents = [{ id: 'codex', name: 'Codex fixture', installed: true }];
  const catalog = { agent: 'codex', cliDefaultModel: 'model-one', configuredReasoningEffort: 'high', models: [{ id: 'model-one', name: 'Model One', isDefault: true, defaultReasoningEffort: 'medium',
    reasoningEfforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }] }] };
  ui.api = async (path, method, body) => { requests.push({ path, method, body }); return path.startsWith('agents/') ? catalog : state('one', { agents, settings: { agent: 'codex', reasoningEffort: 'medium' } }); };
  await ui.refreshAi(a); await new Promise(resolve => setImmediate(resolve));
  assert.equal(a.aiEffortPick.tag, 'select'); assert.equal(a.aiEffortPick.value, 'medium');
  assert.match(a.aiEffortPick.children.find(o => o.value === '').textContent, /CLI setting: High/);
  assert.ok(a.aiEffortPick.children.some(o => o.value === 'low' && o.textContent.includes('Light')));
  assert.match(a.aiEffortNote.textContent, /Model default: Medium/);
  a.aiEffortPick.value = 'high'; a.aiInput.value = 'Inspect with deeper reasoning'; await ui.aiAsk(a, a.aiInput.value);
  assert.equal(requests.find(r => r.method === 'POST').body.reasoningEffort, 'high');
  ui.aiRender(a, state('one', { agents, busy: true })); assert.equal(a.aiEffortPick.disabled, true);
});

test('changing to a model that does not support the selected effort resets it to Default', async () => {
  const { ui, session } = harness(), a = session('one');
  const agents = [{ id: 'codex', name: 'Codex', installed: true }];
  ui.api = async () => ({ agent: 'codex', cliDefaultModel: 'first', models: [
    { id: 'first', name: 'First', reasoningEfforts: [{ id: 'low' }, { id: 'high' }] },
    { id: 'second', name: 'Second', reasoningEfforts: [{ id: 'low' }] },
    { id: 'no-reasoning', name: 'No reasoning', reasoningEfforts: [] }] });
  ui.aiRender(a, state('one', { agents })); await new Promise(resolve => setImmediate(resolve));
  a.aiEffortPick.value = 'high'; a.aiModelPick.value = 'second'; a.aiModelPick.onchange();
  assert.equal(a.aiEffortPick.value, ''); assert.ok(!a.aiEffortPick.children.some(o => o.value === 'high'));
  a.aiEffortPick.value = 'low'; a.aiModelPick.value = 'no-reasoning'; a.aiModelPick.onchange(); assert.equal(a.aiEffortPick.value, '');
});

test('busy state offers Stop, preserves drafts and schedules only that session polling', async () => {
  const { ui, session, timers } = harness(), a = session('one'), b = session('two');
  ui.aiRender(a, state('one', { runId: 'r1', busy: true, turns: [{ id: 'r1', question: 'Check', agent: 'Fixture', status: 'running', activity: [] }] }));
  assert.equal(a.aiStop.hidden, false); assert.equal(a.aiSend.disabled, true); assert.equal(a.aiAgent.disabled, true);
  a.aiInput.value = 'Next draft'; ui.scheduleAi(a); assert.equal(timers.size, 1);
  await ui.aiAsk(a, a.aiInput.value); assert.equal(a.aiInput.value, 'Next draft');
  ui.aiRender(b, state('two')); assert.equal(b.aiSend.disabled, false);
  ui.toggleAssistant(a); assert.equal(a.ai.hidden, true); assert.equal(timers.size, 0);
});

test('Files and Agent share the right area and terminal folder follows unless explicitly overridden', async () => {
  const { ui, session } = harness(), a = session('one'); await ui.refreshAi(a);
  a.files = new Element('aside'); a.files.hidden = true; a.filesPath = '/srv/app';
  ui.toggleFiles(a); assert.equal(a.files.hidden, false); assert.equal(a.ai.hidden, true);
  ui.toggleAssistant(a); assert.equal(a.files.hidden, true); assert.equal(a.ai.hidden, false);
  ui.onCwd(a, 'file://one.invalid/srv/next'); assert.equal(a.aiDirectory.value, '/srv/next');
  a.aiDirectoryEdited = true; a.aiDirectory.value = '/manual';
  ui.onCwd(a, 'file://one.invalid/srv/other'); assert.equal(a.aiDirectory.value, '/manual');
});

test('stale polls cannot overwrite a newly submitted run and failed sends keep the draft', async () => {
  const { ui, session } = harness(), a = session('one'); await ui.refreshAi(a);
  let finishPoll;
  ui.api = (path, method) => method === 'POST' ? Promise.resolve(state('one', { runId: 'new', busy: true })) : new Promise((resolve) => { finishPoll = resolve; });
  const polling = ui.refreshAi(a); a.aiInput.value = 'New question'; await ui.aiAsk(a, a.aiInput.value);
  finishPoll(state('one', { runId: 'old' })); await polling; assert.equal(a.aiState.runId, 'new');
  ui.aiRender(a, state('one')); a.aiInput.value = 'Keep on failure'; ui.api = async () => { throw new Error('Agent is unavailable'); };
  await ui.aiAsk(a, a.aiInput.value); assert.equal(a.aiInput.value, 'Keep on failure'); assert.equal(a.aiError.textContent, 'Agent is unavailable');
});

test('sudo checkbox is sent with the question, settings fold into a summary, and local terminals never send sudo', async () => {
  const { ui, session, calls } = harness(), a = session('one');
  ui.api = async (path, method, body) => { calls.push({ path, method, body }); return path.startsWith('agents/') ? { models: [] } : state('one', { settings: { mode: 'act', sudo: true }, sudoPasswordSet: true }); };
  await ui.refreshAi(a);
  assert.equal(a.aiSudo.checked, true, 'the saved sudo choice is restored'); assert.equal(a.aiSudoClear.hidden, false);
  assert.match(a.aiLoginSummary.textContent, /separate sudo password/); assert.equal(a.aiSudoSplit.hidden, true, 'already split');
  await ui.aiAsk(a, 'Restart nginx');
  assert.equal(calls.find((c) => c.method === 'POST' && c.path === 'ssh/sessions/one/agent').body.sudo, true);
  ui.setAiSetupCollapsed(a, true);
  assert.equal(a.aiSetup.hidden, true); assert.equal(a.aiSummary.hidden, false); assert.match(a.aiSummary.textContent, /Auto · root \(sudo\)/);
  ui.setAiSetupCollapsed(a, false); assert.equal(a.aiSetup.hidden, false); assert.equal(a.aiSummary.hidden, true);
  const local = { info: { id: 'loc', title: 'loc', kind: 'local', target: {} }, local: true, main: new Element('div'), aiToggle: new Element('button'), filesToggle: new Element('button'), cwd: '' };
  ui.sessions.set('loc', local); ui.buildAssistant(local); local.ai.hidden = false;
  ui.api = async (path, method, body) => { calls.push({ path, method, body }); return path.startsWith('agents/') ? { models: [] } : state('loc', { local: true }); };
  await ui.refreshAi(local); local.aiSudo.checked = true; await ui.aiAsk(local, 'List files');
  assert.equal(calls.filter((c) => c.path === 'ssh/sessions/loc/agent' && c.method === 'POST').at(-1).body.sudo, undefined);
});
