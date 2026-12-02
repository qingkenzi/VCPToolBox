'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { decodeReadArgs } = require('../runtime/decode.js');
const { readExecute } = require('../tools/ReadFile.js');

test('decodeReadArgs: 支持 paths 数组与 JSON 字符串，并正确继承默认 offset/limit', () => {
  const fromArray = decodeReadArgs({
    paths: ['a.txt', { path: 'b.txt', offset: '5', limit: 10 }],
    offset: 2,
    limit: '20',
  });
  assert.deepEqual(fromArray, {
    paths: [
      { path: 'a.txt', offset: 2, limit: 20 },
      { path: 'b.txt', offset: 5, limit: 10 },
    ],
  });

  const fromJson = decodeReadArgs({
    paths: JSON.stringify(['x.js', { path: 'y.js', expectedHash: 'A'.repeat(64) }]),
  });
  assert.deepEqual(fromJson, {
    paths: [
      { path: 'x.js' },
      { path: 'y.js', expectedHash: 'a'.repeat(64) },
    ],
  });
});

test('decodeReadArgs: 拒绝 paths 与 path/expectedHash 混传、空数组及超限批次', () => {
  assert.throws(() => decodeReadArgs({ path: 'a.txt', paths: ['b.txt'] }), (e) => e.code === 'INVALID_ARGUMENT');
  assert.throws(() => decodeReadArgs({ paths: ['a.txt'], expectedHash: 'a'.repeat(64) }), (e) => e.code === 'INVALID_ARGUMENT');
  assert.throws(() => decodeReadArgs({ paths: [] }), (e) => e.code === 'INVALID_ARGUMENT');
  assert.throws(() => decodeReadArgs({ paths: Array.from({ length: 21 }, (_, i) => `f${i}.txt`) }), (e) => e.code === 'INVALID_ARGUMENT');
  assert.throws(() => decodeReadArgs({ paths: 'not-json' }), (e) => e.code === 'INVALID_ARGUMENT');
});

test('readExecute(batch): 批量读取多文件并返回 hashes 映射，单项缺失不丢弃其余结果', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-read-batch-'));
  try {
    fs.writeFileSync(path.join(root, 'one.txt'), 'line1\nline2\n');
    fs.writeFileSync(path.join(root, 'two.txt'), 'alpha\nbeta\ngamma\n');

    const res = await readExecute({
      paths: ['one.txt', 'missing.txt', { path: 'two.txt', offset: 2, limit: 1 }],
    }, { cwd: root });

    assert.equal(res.status, 'success');
    assert.equal(res.data.batch, true);
    assert.equal(res.data.total, 3);
    assert.equal(res.data.succeeded, 2);
    assert.equal(res.data.failed, 1);
    assert.equal(res.data.files[0].status, 'success');
    assert.equal(res.data.files[1].status, 'error');
    assert.equal(res.data.files[1].error.code, 'NOT_FOUND');
    assert.equal(res.data.files[2].status, 'success');
    assert.equal(res.data.files[2].outputLines, 1);
    assert.equal(res.data.files[2].truncated, true);
    assert.equal(Object.keys(res.data.hashes).length, 2);
    assert.match(res.output, /line1/);
    assert.match(res.output, /\[ERROR: NOT_FOUND\]/);
    assert.match(res.output, /beta/);
    assert.equal(res.meta.complete, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readExecute(batch): 共享预算耗尽后后续项标记 budget_exhausted 且置 complete=false', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-read-budget-'));
  try {
    fs.writeFileSync(path.join(root, 'big.txt'), 'x'.repeat(1400) + '\n');
    fs.writeFileSync(path.join(root, 'rest.txt'), 'should be skipped\n');

    const res = await readExecute({
      paths: ['big.txt', 'rest.txt'],
    }, { cwd: root, budget: { maxBytes: 1024, maxLines: 100 } });

    assert.equal(res.status, 'success');
    assert.equal(res.data.truncated, true);
    assert.equal(res.meta.complete, false);
    assert.equal(res.data.files[1].status, 'skipped');
    assert.equal(res.data.files[1].reason, 'budget_exhausted');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
