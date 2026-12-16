import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeClaudeModels } from '../src/claude-catalog.js';
import { agentModelChoices } from '../src/agent-models.js';

const agent = (id, extra = {}) => ({ id, cmd: { read: `"${process.execPath}" fixture` }, ...extra });

test('Codex model choices use native metadata, friendly names and the configured default', async () => {
  let request;
  const result = await agentModelChoices(agent('codex', { model: 'configured-model' }), { refresh: true,
    codex: async (options) => { request = options; return { live: true, cliDefaultModel: 'native-model', configuredReasoningEffort: 'high', models: [{ id: 'native-model', name: 'Native Model', isDefault: true,
      defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'Fast' }, { reasoningEffort: 'high', description: 'Deeper reasoning' }, { reasoningEffort: 'bad;command' }] }, { id: 'native-model', name: 'Duplicate' }, { id: 'bad;command', name: 'Invalid' }] }; } });
  assert.deepEqual(request, { installed: true, refresh: true });
  assert.equal(result.agent, 'codex'); assert.equal(result.defaultModel, 'configured-model');
  assert.deepEqual(result.models.map(m => m.id), ['native-model', 'configured-model']);
  assert.equal(result.models[0].name, 'Native Model'); assert.equal(result.models[0].isDefault, true);
  assert.equal(result.cliDefaultModel, 'native-model'); assert.equal(result.configuredReasoningEffort, 'high');
  assert.equal(result.models[0].defaultReasoningEffort, 'medium');
  assert.deepEqual(result.models[0].reasoningEfforts.map(e => e.id), ['low', 'high']);
});

test('Claude choices wait for native metadata and prefer its current list over preset aliases', async () => {
  const calls = [];
  const result = await agentModelChoices(agent('claude', { models: [{ id: 'old-alias', name: 'Old alias' }] }), {
    claude: async (options) => { calls.push(options); return options.force ? { live: true, models: [{ id: 'current-alias', name: 'Current Model' }] } : { loading: true, models: [] }; } });
  assert.equal(calls.length, 2); assert.equal(calls[1].force, true);
  assert.deepEqual(result.models, [{ id: 'current-alias', name: 'Current Model', isDefault: false }]);
});

test('agents without native metadata retain configured choices and do not query another provider', async () => {
  const fail = () => { throw new Error('Wrong provider queried'); };
  const custom = await agentModelChoices(agent('fixture', { model: 'configured', models: [{ id: 'extra', name: 'Extra Model' }] }), { codex: fail, claude: fail });
  assert.deepEqual(custom.models.map(m => m.id), ['extra', 'configured']);
  const absent = await agentModelChoices({ id: 'codex', cmd: { read: '/missing-agent-binary fixture' }, model: 'configured' }, { codex: fail });
  assert.deepEqual(absent.models.map(m => m.id), ['configured']);
});

test('Claude model capabilities survive normalization for aliases and pinned model IDs', async () => {
  const models = normalizeClaudeModels([
    { value: 'opus', resolvedModel: 'claude-opus-fixture', displayName: 'Opus Fixture', supportsEffort: true, supportedEffortLevels: ['low', 'high', 'max', 'ultra', 'high;command'] },
    { value: 'haiku', displayName: 'Haiku Fixture', supportsEffort: false, supportedEffortLevels: ['high'] },
  ]);
  const result = await agentModelChoices(agent('claude'), { claude: async () => ({ live: true, models }) });
  assert.deepEqual(result.models[0].reasoningEfforts.map(e => e.id), ['low', 'high', 'max']);
  assert.deepEqual(result.models[1].reasoningEfforts, result.models[0].reasoningEfforts);
  assert.deepEqual(result.models[2].reasoningEfforts, []);
});
