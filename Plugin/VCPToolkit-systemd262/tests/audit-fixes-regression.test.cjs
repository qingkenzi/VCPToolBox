'use strict';
/**
 * tests/audit-fixes-regression.test.cjs — 审计修复批次回归测试（P1-2 / P2-1 / P2-2 / P2-3）。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const W = path.resolve(__dirname, '..');
const { encodeCursor, decodeCursor, cursorFor } = require(path.join(W, 'runtime', 'tasks', 'cursor.js'));
const { normalizeProtocolV1 } = require(path.join(W, 'runtime', 'result.js'));
const { decodeSearchArgs } = require(path.join(W, 'runtime', 'adapters', 'search.js'));
const { editExecute } = require(path.join(W, 'tools', 'EditFile.js'));

// ── P1-2：status=cancelled 受控非空文案保留 ──────────────────────────────
test('P1-2 normalizeProtocolV1：status=cancelled 保留受控非空 error.message，空串回落默认文案', () => {
  const confirmed = normalizeProtocolV1('ShellKill', {
    protocolVersion: 1,
    status: 'cancelled',
    output: '',
    data: { kill: 'stop_requested' },
    meta: { complete: true },
    task: { state: 'cancelled', handle: 'h-1', termination: 'confirmed' },
    error: { code: 'CANCELLED', message: '任务已终止（state=cancelled, cause=cancelled）', retryable: false },
  }, 'inv-p1-2a');
  assert.equal(confirmed.error.code, 'CANCELLED');
  assert.equal(confirmed.error.message, '任务已终止（state=cancelled, cause=cancelled）');

  const fallback = normalizeProtocolV1('ShellKill', {
    protocolVersion: 1,
    status: 'cancelled',
    output: '',
    data: {},
    error: { code: 'CANCELLED', message: '   ', retryable: false },
  }, 'inv-p1-2b');
  assert.equal(fallback.error.message, 'The operation was cancelled.');
});

// ── P2-1：INVALID_CURSOR 枚举化 reason ───────────────────────────────────
test('P2-1 cursor：各类非法游标携带受控 reason', () => {
  assert.throws(() => decodeCursor(''), (e) => e.code === 'INVALID_CURSOR' && e.reason === 'token_invalid');
  assert.throws(() => decodeCursor('bad-token'), (e) => e.code === 'INVALID_CURSOR' && e.reason === 'malformed');

  const identity = { handle: 'h-a', bootId: 'boot-1', systemdInvocationId: 'inv-1' };
  const valid = encodeCursor({ h: 'h-a', b: 'boot-1', i: 'inv-1', jc: 'jc-1', off: 0, n: 1 });
  const parts = valid.split('.');
  const badMac = `${parts[0]}.${parts[1]}.${'A'.repeat(parts[2].length)}`;
  assert.throws(() => decodeCursor(badMac), (e) => e.code === 'INVALID_CURSOR' && e.reason === 'checksum_mismatch');

  assert.throws(
    () => cursorFor({ ...identity, handle: 'h-other' }, valid),
    (e) => e.code === 'INVALID_CURSOR' && e.reason === 'task_mismatch',
  );
  assert.throws(
    () => cursorFor({ ...identity, systemdInvocationId: 'inv-other' }, valid),
    (e) => e.code === 'INVALID_CURSOR' && e.reason === 'invocation_mismatch',
  );
});

// ── P2-2：Search.limit 严格校验（单一事实源） ────────────────────────────
test('P2-2 decodeSearchArgs：limit 严格校验 1..10000，拒绝非法值', () => {
  assert.equal(decodeSearchArgs({ pattern: 'x' }).limit, undefined);
  assert.equal(decodeSearchArgs({ pattern: 'x', limit: 1 }).limit, 1);
  assert.equal(decodeSearchArgs({ pattern: 'x', limit: '10000' }).limit, 10000);

  for (const badLimit of [0, -5, 1.5, 'abc', '', null, 10001, '10001']) {
    assert.throws(
      () => decodeSearchArgs({ pattern: 'x', limit: badLimit }),
      (e) => e.code === 'INVALID_ARGUMENT',
      `应拒绝 limit=${JSON.stringify(badLimit)}`,
    );
  }
});

// ── P2-3：EditFile 缺失/非法 edits 附带类型诊断 ──────────────────────────
test('P2-3 EditFile：edits 缺失/空数组/类型错误时附带受控类型诊断', async () => {
  const hash = '0'.repeat(64);
  const cases = [
    { args: { path: 'a.txt', expectedHash: hash }, match: /\(got undefined\)/ },
    { args: { path: 'a.txt', edits: null, expectedHash: hash }, match: /\(got null\)/ },
    { args: { path: 'a.txt', edits: [], expectedHash: hash }, match: /\(got empty array\)/ },
    { args: { path: 'a.txt', edits: 123, expectedHash: hash }, match: /\(got number\)/ },
  ];
  for (const { args, match } of cases) {
    await assert.rejects(
      () => editExecute(args, { cwd: W }),
      (e) => e.code === 'INVALID_ARGUMENT' && match.test(e.message),
    );
  }
});