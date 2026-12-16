import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

const html = fs.readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8');
const source = html.slice(html.indexOf('async function refreshSyncedSelection()'), html.indexOf('const openSel =', html.indexOf('async function refreshSyncedSelection()')));
function harness(team = false) {
  const loaded = { id: 'selected', status: 'done', _sessionSync: { fingerprint: 'old' } };
  const incoming = { ...loaded, _sessionSync: { fingerprint: 'updated' } };
  const calls = [];
  const context = vm.createContext({ calls, curView: 'tasks', sel: team ? 'team:selected' : 'selected', editingSettings: null, settingsSaving: '',
    detail: team ? null : { meta: loaded }, teamView: team ? { team: loaded } : null,
    state: { runs: team ? [] : [incoming], teams: team ? [incoming] : [] }, async loadDetail(options) { calls.push(options); } });
  vm.runInContext(source, context);
  return { context, calls, loaded, incoming };
}

for (const team of [false, true]) test(`sync refresh reloads the selected completed ${team ? 'team' : 'run'} without following another turn`, async () => {
  const { context, calls, loaded, incoming } = harness(team);
  await context.refreshSyncedSelection();
  assert.equal(calls.length, 1); assert.equal(calls[0].fromSync, true);
  assert.equal(context.sel, team ? 'team:selected' : 'selected');
  loaded._sessionSync = incoming._sessionSync; await context.refreshSyncedSelection();
  assert.equal(calls.length, 1, 'unchanged fingerprints do not reload');
});

test('sync refresh ignores other IDs, running work, settings edits and saves in progress', async () => {
  const { context, calls, loaded, incoming } = harness();
  incoming.id = 'another-turn'; await context.refreshSyncedSelection();
  incoming.id = 'selected'; loaded.status = 'running'; await context.refreshSyncedSelection();
  loaded.status = 'done'; context.editingSettings = 'selected'; await context.refreshSyncedSelection();
  context.editingSettings = null; context.settingsSaving = 'apply'; await context.refreshSyncedSelection();
  context.settingsSaving = ''; context.curView = 'ssh'; await context.refreshSyncedSelection();
  assert.equal(calls.length, 0);
});
