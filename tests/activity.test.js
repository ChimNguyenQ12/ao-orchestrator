import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseActivity } from '../src/activity.js';

const line = (o) => JSON.stringify(o);
const use = (id, name, input) => line({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
const out = (id, content, is_error = false) => line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error }] } });

test('each step is one line; edits, writes, command output and long messages go into its details', () => {
  const long = 'Lý do sửa: '.padEnd(900, 'x');
  const raw = [
    line({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'PRIVATE REASONING' }, { type: 'text', text: long }] } }),
    use('e1', 'Edit', { file_path: 'src/a.js', old_string: 'const a = 1;', new_string: 'const a = 2;' }),
    out('e1', 'The file src/a.js has been updated. PRIVATE FILE DUMP'),
    use('w1', 'Write', { file_path: 'notes.md', content: '# Notes\nline 2' }),
    out('w1', 'File created'),
    use('b1', 'Bash', { command: 'npm test' }),
    out('b1', 'Exit code 1\n1 failing', true),
    use('r1', 'Read', { file_path: 'src/b.js', offset: 10, limit: 20 }),
    out('r1', 'PRIVATE FILE CONTENT'),
    line({ type: 'result', result: 'done' }),
  ].join('\n');
  const ev = parseActivity(raw);
  assert.deepEqual(ev.map((e) => `${e.kind}:${e.title}`), ['progress:Assistant message', 'file:Edit', 'file:Write', 'error:Run command', 'tool:Read'], 'no separate result or "Agent responded" rows');
  assert.ok(ev[0].detail.length < 700 && ev[0].more.text === long, 'a long message shows its start; the full text is in details');
  assert.deepEqual(ev[1].more.edits, [{ file: 'src/a.js', before: 'const a = 1;', after: 'const a = 2;' }]);
  assert.equal(ev[2].more.content, '# Notes\nline 2');
  assert.equal(ev[3].more.output, 'Exit code 1\n1 failing'); assert.equal(ev[3].more.exitCode, 1);
  assert.equal(ev[4].detail, 'src/b.js (lines 10–29)'); assert.equal(ev[4].more, undefined, 'what a read returned is not repeated');
  assert.ok(!JSON.stringify(ev).includes('PRIVATE'));
});

test('a Codex command is one row with its exit code and output; large content is bounded', () => {
  const raw = [
    line({ type: 'item.started', item: { id: 'c1', type: 'command_execution', command: 'ls -la' } }),
    line({ type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: 'ls -la', exit_code: 0, aggregated_output: 'a\nb' } }),
    use('w2', 'Write', { file_path: 'big.txt', content: 'y'.repeat(50_000) }),
  ].join('\n');
  const ev = parseActivity(raw);
  assert.equal(ev.length, 2);
  assert.deepEqual([ev[0].kind, ev[0].detail, ev[0].more.output, ev[0].more.exitCode], ['tool', 'ls -la', 'a\nb', 0]);
  assert.ok(ev[1].more.content.length < 4200 && /more characters/.test(ev[1].more.content));
});
