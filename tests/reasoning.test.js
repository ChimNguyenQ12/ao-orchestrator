import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reasoningArgument, cleanReasoningEffort, REASONING_LEVELS } from '../src/reasoning.js';

test('explicit Codex reasoning sets the native configuration override; Default supplies no override', () => {
  assert.equal(reasoningArgument({ id: 'codex' }, ''), '');
  assert.equal(reasoningArgument({ id: 'codex' }), '');
  for (const effort of REASONING_LEVELS) assert.equal(reasoningArgument({ id: 'codex' }, effort), `-c model_reasoning_effort=${effort}`);
});

test('invalid reasoning values cannot inject CLI arguments or be silently ignored for another agent', () => {
  for (const value of ['high;command', 'high --flag', 'light', {}, null, 1]) {
    assert.equal(cleanReasoningEffort(value), '');
    assert.throws(() => reasoningArgument({ id: 'codex' }, value), /Invalid reasoning/);
  }
  assert.throws(() => reasoningArgument({ id: 'fixture' }, 'high'), /not available/);
});

test('Claude uses its session effort flag and rejects levels outside its CLI', () => {
  for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) assert.equal(reasoningArgument({ id: 'claude' }, effort), `--effort ${effort}`);
  assert.equal(reasoningArgument({ id: 'claude' }, ''), '');
  for (const effort of ['ultra', 'none', 'minimal', 'high;command']) assert.throws(() => reasoningArgument({ id: 'claude' }, effort), /Invalid reasoning/);
});
