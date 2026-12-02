'use strict';
/**
 * tests/protocol-v1-fields.test.cjs — §4 旁挂字段透传与校验（W-B23，2026-10-10）。
 *
 * 背景：normalizeProtocolV1 此前只读 output/data/meta/task/error，
 * 静默丢弃 §4 声明的 warnings / continuation / artifacts 与 error.action。
 * 本文件守护修复后的两条性质：
 *   A. 合法形状：原样进入内部结果，并经 toHostResult 对 Agent 可见；
 *   B. 非法形状：fail-closed 拒收，不得静默丢弃或部分透传。
 * 层级：L1（纯函数，无 I/O、无 systemd）。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const WORK = path.resolve(__dirname, '..');
const { normalizeProtocolV1, toHostResult } = require(path.join(WORK, 'runtime', 'result.js'));

const ok = (extra = {}) => normalizeProtocolV1('ReadFile', {
  protocolVersion: 1, status: 'success', output: 'body', data: { path: '/x' }, ...extra,
}, 'inv-1');

test('W-B23 warnings：透传且只保留 {code,message}', () => {
  const r = ok({ warnings: [{ code: 'TRUNCATED', message: 'cut', internal: 'should-drop' }] });
  assert.deepEqual(r.warnings, [{ code: 'TRUNCATED', message: 'cut' }]);
  const host = toHostResult(r);
  assert.equal(host.status, 'success');
  assert.deepEqual(host.result.warnings, [{ code: 'TRUNCATED', message: 'cut' }]);
});

test('W-B23 warnings：非法形状 fail-closed', () => {
  assert.throws(() => ok({ warnings: { code: 'X', message: 'y' } }), /warnings must be an array/);
  assert.throws(() => ok({ warnings: ['x'] }), /warnings\[0\] must be a plain object/);
  assert.throws(() => ok({ warnings: [{ message: 'y' }] }), /warnings\[0\]\.code must be a non-empty string/);
  assert.throws(() => ok({ warnings: [{ code: '', message: 'y' }] }), /warnings\[0\]\.code must be a non-empty string/);
  assert.throws(() => ok({ warnings: [{ code: 'X', message: 1 }] }), /warnings\[0\]\.message must be a string/);
});

test('W-B23 continuation：透传 tool+args，args 缺省为 {}', () => {
  const r = ok({ continuation: { tool: 'ReadFile', args: { path: '/x', offset: 201 } } });
  assert.deepEqual(r.continuation, { tool: 'ReadFile', args: { path: '/x', offset: 201 } });
  const noArgs = ok({ continuation: { tool: 'ReadFile' } });
  assert.deepEqual(noArgs.continuation, { tool: 'ReadFile', args: {} });
});

test('W-B23 continuation：非法形状 fail-closed', () => {
  assert.throws(() => ok({ continuation: 'ReadFile' }), /continuation must be an object/);
  assert.throws(() => ok({ continuation: {} }), /continuation\.tool must be a non-empty string/);
  assert.throws(() => ok({ continuation: { tool: '' } }), /continuation\.tool must be a non-empty string/);
  assert.throws(() => ok({ continuation: { tool: 'ReadFile', args: [] } }), /continuation\.args must be a plain object/);
});

test('W-B23 artifacts：对象数组透传（单条内部形状暂不约束）', () => {
  const r = ok({ artifacts: [{ kind: 'file', path: '/big', bytes: 10 }, { kind: 'log', path: '/l' }] });
  assert.deepEqual(r.artifacts, [{ kind: 'file', path: '/big', bytes: 10 }, { kind: 'log', path: '/l' }]);
  assert.equal(Array.isArray(r.artifacts), true);
});

test('W-B23 artifacts：非法形状 fail-closed', () => {
  assert.throws(() => ok({ artifacts: { kind: 'file' } }), /artifacts must be an array/);
  assert.throws(() => ok({ artifacts: ['/p'] }), /artifacts\[0\] must be a plain object/);
});

test('W-B23 error.action：error/cancelled 透传，非法形状 fail-closed', () => {
  const err = normalizeProtocolV1('EditFile', {
    protocolVersion: 1, status: 'error', output: '', data: {},
    error: { code: 'CONFLICT', message: 'file changed', retryable: false, action: 're-read then retry' },
  }, 'inv-2');
  assert.equal(err.error.action, 're-read then retry');
  const host = toHostResult(err);
  assert.equal(host.status, 'error');
  assert.equal(host.result.error.action, 're-read then retry');

  const cancelled = normalizeProtocolV1('ShellKill', {
    protocolVersion: 1, status: 'cancelled', output: '', data: {},
    error: { code: 'CANCELLED', message: 'x', action: 'await remaining output' },
  }, 'inv-3');
  assert.equal(cancelled.error.code, 'CANCELLED');
  assert.equal(cancelled.error.action, 'await remaining output');

  assert.throws(() => normalizeProtocolV1('ReadFile', {
    protocolVersion: 1, status: 'error', output: '', data: {}, error: { code: 'IO_ERROR', message: 'x', action: 3 },
  }, 'inv-4'), /error\.action must be a non-empty string/);
});

test('W-B23 缺省字段不伪造（不出现空 warnings/continuation/artifacts/action）', () => {
  const r = ok();
  assert.equal('warnings' in r, false);
  assert.equal('continuation' in r, false);
  assert.equal('artifacts' in r, false);
  const e = normalizeProtocolV1('ReadFile', {
    protocolVersion: 1, status: 'error', output: '', data: {}, error: { code: 'IO_ERROR', message: 'x' },
  }, 'inv-5');
  assert.equal('action' in e.error, false);
  // 旧行为（完整结果对象）不得回归：data/meta/task/error 语义不变
  assert.equal(r.status, 'success');
  assert.equal(r.meta.complete, true);
  assert.equal(r.meta.invocationId, 'inv-1');
  assert.equal(r.tool, 'ReadFile');
});
