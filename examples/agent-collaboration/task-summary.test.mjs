// Test cho examples/agent-collaboration/task-summary.mjs
// Viết dựa trên hợp đồng đã chốt, không dựa vào implementation.
// Chạy: node --test examples/agent-collaboration/task-summary.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarizeTasks } from './task-summary.mjs';

const EXPECTED_KEYS = ['done', 'failed', 'pending', 'running', 'total', 'unknown'];

test('array rỗng trả về toàn bộ số 0', () => {
  const result = summarizeTasks([]);
  assert.deepEqual(result, {
    total: 0,
    done: 0,
    running: 0,
    pending: 0,
    failed: 0,
    unknown: 0,
  });
});

test('status trộn: đếm đúng từng loại done/running/pending/failed', () => {
  const tasks = [
    { id: 1, status: 'done' },
    { id: 2, status: 'running' },
    { id: 3, status: 'done' },
    { id: 4, status: 'pending' },
    { id: 5, status: 'failed' },
    { id: 6, status: 'done' },
    { id: 7, status: 'running' },
    { id: 8, status: 'pending' },
    { id: 9, status: 'done' },
    { id: 10, status: 'pending' },
  ];
  // done 4, running 2, pending 3, failed 1 — mỗi loại số lượng khác nhau
  const result = summarizeTasks(tasks);
  assert.equal(result.total, 10);
  assert.equal(result.done, 4);
  assert.equal(result.running, 2);
  assert.equal(result.pending, 3);
  assert.equal(result.failed, 1);
  assert.equal(result.unknown, 0);
});

test('unknown: null, undefined, {}, sai hoa/thường, có khoảng trắng, status không phải chuỗi, phần tử là chuỗi', () => {
  const tasks = [
    null,
    undefined,
    {},
    { id: 'no-status' },
    { status: 'DONE' },
    { status: 'Running' },
    { status: ' done' },
    { status: 'done ' },
    { status: 1 },
    { status: true },
    { status: null },
    { status: ['done'] },
    { status: { value: 'done' } },
    'done',
    42,
    { status: 'archived' },
    { status: '' },
    // một phần tử hợp lệ để chắc hàm vẫn đếm đúng khi trộn
    { status: 'failed' },
  ];
  const result = summarizeTasks(tasks);
  assert.equal(result.total, tasks.length);
  assert.equal(result.done, 0);
  assert.equal(result.running, 0);
  assert.equal(result.pending, 0);
  assert.equal(result.failed, 1);
  assert.equal(result.unknown, tasks.length - 1);
});

test('throw TypeError khi tasks không phải array', () => {
  const invalidInputs = [
    null,
    undefined,
    {},
    { length: 2, 0: { status: 'done' }, 1: { status: 'done' } },
    'done',
    '',
    0,
    123,
  ];
  for (const input of invalidInputs) {
    assert.throws(
      () => summarizeTasks(input),
      TypeError,
      `phải throw TypeError với input: ${String(input)}`,
    );
  }
  // gọi không có tham số cũng là undefined
  assert.throws(() => summarizeTasks(), TypeError);
});

test('không mutate đầu vào', () => {
  const tasks = [
    { id: 1, status: 'done', meta: { owner: 'a' } },
    { id: 2, status: 'running' },
    { id: 3 },
    null,
    { id: 4, status: 'DONE' },
    { id: 5, status: 'failed' },
  ];
  const snapshot = structuredClone(tasks);

  summarizeTasks(tasks);
  assert.deepEqual(tasks, snapshot);
  assert.equal(tasks.length, snapshot.length);

  // Đóng băng array và từng phần tử: hàm không được ghi, nên không được throw
  const frozen = Object.freeze(
    [
      { status: 'done' },
      { status: 'pending' },
      {},
      { status: 'x' },
    ].map((t) => Object.freeze(t)),
  );
  const frozenSnapshot = structuredClone(frozen);
  let result;
  assert.doesNotThrow(() => {
    result = summarizeTasks(frozen);
  });
  assert.deepEqual(frozen, frozenSnapshot);
  assert.deepEqual(result, {
    total: 4,
    done: 1,
    running: 0,
    pending: 1,
    failed: 0,
    unknown: 2,
  });
});

test('input lớn 10.000 phần tử: đếm đúng và giữ bất biến total', () => {
  // Quy luật theo i % 10:
  //   0..3 -> done (4000), 4..5 -> running (2000), 6 -> pending (1000),
  //   7 -> failed (1000), 8 -> null (unknown), 9 -> { status: 'DONE' } (unknown)
  const N = 10_000;
  const tasks = Array.from({ length: N }, (_, i) => {
    const r = i % 10;
    if (r <= 3) return { id: i, status: 'done' };
    if (r <= 5) return { id: i, status: 'running' };
    if (r === 6) return { id: i, status: 'pending' };
    if (r === 7) return { id: i, status: 'failed' };
    if (r === 8) return null;
    return { id: i, status: 'DONE' };
  });

  const result = summarizeTasks(tasks);
  assert.equal(result.total, N);
  assert.equal(result.done, 4000);
  assert.equal(result.running, 2000);
  assert.equal(result.pending, 1000);
  assert.equal(result.failed, 1000);
  assert.equal(result.unknown, 2000);
  assert.equal(
    result.total,
    result.done + result.running + result.pending + result.failed + result.unknown,
  );
});

test('kết quả có đúng 6 khóa và mọi giá trị là số nguyên không âm', () => {
  const inputs = [[], [{ status: 'done' }, null, { status: 'running' }]];
  for (const tasks of inputs) {
    const result = summarizeTasks(tasks);
    assert.deepEqual(Object.keys(result).sort(), EXPECTED_KEYS);
    for (const key of EXPECTED_KEYS) {
      assert.ok(
        Number.isInteger(result[key]) && result[key] >= 0,
        `${key} phải là số nguyên không âm, nhận được ${result[key]}`,
      );
    }
  }
});

test('mỗi lần gọi độc lập, không giữ trạng thái giữa các lần gọi', () => {
  const tasks = [{ status: 'done' }, { status: 'pending' }];
  const first = summarizeTasks(tasks);
  const second = summarizeTasks(tasks);
  assert.deepEqual(first, second);
  assert.deepEqual(second, {
    total: 2,
    done: 1,
    running: 0,
    pending: 1,
    failed: 0,
    unknown: 0,
  });
});
