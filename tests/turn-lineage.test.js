import assert from 'node:assert/strict';
import { test } from 'node:test';
import { annotateTurns, latestTurnResults, retryContextSources } from '../src/turn-lineage.js';

const turn = (id, goal, contextSources, extra = {}) => ({ id, goal, status: 'done', contextSources, ...extra });
const original = () => [turn('a1', 'Question A', []), turn('b1', 'Question B', ['a1']), turn('c1', 'Question C', ['b1']), turn('independent', 'Independent question', [])];

test('retrying one turn marks exact and transitive context dependants outdated without changing their results or unrelated turns', () => {
  const rows = [...original(), turn('a2', 'Question A', [], { retryOf: 'a1' })];
  const before = JSON.stringify(rows), result = annotateTurns(rows), byId = new Map(result.map(t => [t.id, t]));
  assert.equal(byId.get('b1').outOfDate, true);
  assert.deepEqual(byId.get('b1').outdatedSources, [{ sourceId: 'a1', latestId: 'a2' }]);
  assert.deepEqual(byId.get('c1').outdatedSources, [{ sourceId: 'a1', latestId: 'a2', viaId: 'b1' }]);
  for (const id of ['a1', 'a2', 'independent']) assert.equal(byId.get(id).outOfDate, false);
  assert.equal(byId.get('b1').status, 'done'); assert.equal(JSON.stringify(rows), before);
  assert.deepEqual(latestTurnResults(result).map(t => t.id), ['b1', 'c1', 'independent', 'a2']);
});

test('manual retry upgrades only its own context sources; later turns stay outdated until manually refreshed', () => {
  let rows = [...original(), turn('a2', 'Question A', [], { retryOf: 'a1' })];
  let result = annotateTurns(rows);
  assert.deepEqual(retryContextSources(result, 'b1'), ['a2']);
  rows.push(turn('b2', 'Question B', retryContextSources(result, 'b1'), { retryOf: 'b1' }));
  result = annotateTurns(rows);
  assert.equal(result.find(t => t.id === 'b2').outOfDate, false);
  assert.equal(result.find(t => t.id === 'c1').outOfDate, true);
  rows.push(turn('c2', 'Question C', retryContextSources(result, 'c1'), { retryOf: 'c1' }));
  assert.equal(annotateTurns(rows).find(t => t.id === 'c2').outOfDate, false);
});

test('pending or failed attempts do not supersede usable results; a step retry can produce a newer result', () => {
  for (const status of ['planning', 'running', 'paused', 'failed', 'cancelled']) {
    const result = annotateTurns([...original(), turn('a2', 'Question A', [], { retryOf: 'a1', status })]);
    assert.equal(result.find(t => t.id === 'b1').outOfDate, false, status);
    assert.equal(result.find(t => t.id === 'a1').latestAttemptId, 'a1');
  }
  const result = annotateTurns([...original(), turn('a2', 'Question A', [], { recoveryOf: 'a1', status: 'partial' })]);
  assert.equal(result.find(t => t.id === 'b1').outOfDate, true);
});

test('legacy turns infer historical context without confusing transcript order with inheritance', () => {
  const rows = [{ id: 'a1', goal: 'A', status: 'done' }, { id: 'b1', goal: 'B', status: 'done' },
    { id: 'c1', goal: 'C', status: 'done', contextMode: 'recent', historyTurns: 1 },
    { id: 'a2', goal: 'A', retryOf: 'a1', status: 'done' },
    { id: 'd1', goal: 'D', retryOf: 'a1', status: 'done', contextMode: 'recent', historyTurns: 1 }];
  const result = annotateTurns(rows);
  assert.deepEqual(result[1].contextSources, ['a1']);
  assert.deepEqual(result[3].contextSources, []);
  assert.equal(result[1].outOfDate, true);
  assert.equal(result[4].logicalTurnId, 'd1', 'a legacy follow-up with a different question is not a retry');
  assert.deepEqual(result[2].contextSources, ['b1']);
  assert.equal(result[2].outOfDate, true, 'staleness propagates through its single recent source');
  assert.deepEqual(result[4].contextSources, ['a2'], 'recent context uses the most recent result attempt');
});
