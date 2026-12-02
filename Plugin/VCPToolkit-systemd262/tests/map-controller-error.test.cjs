'use strict';
/**
 * tests/map-controller-error.test.cjs — 任务控制器内部错误码 → protocol-v1 公开码（§2.7）。
 *
 * 守护对象：runtime/tasks/controller.js::mapControllerError（已导出，供逐字段断言）。
 * 核心红线（函数自述）：归一化后不得出现 INTERNAL_ERROR 冒充下表场景，
 * 否则「恢复件被抹 = 每次多一轮诊断环」。本测试把每个分支钉死。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { mapControllerError } = require(path.join(__dirname, '..', 'runtime', 'tasks', 'controller.js'));

const map = (code, message = 'raw') => mapControllerError({ code, message });

test('cursor 类：过期 → INVALID_ARGUMENT 且给出「丢弃重读」行动指令', () => {
  const r = map('CURSOR_EXPIRED', 'boom');
  assert.equal(r.code, 'INVALID_ARGUMENT');
  assert.equal(r.retryable, false);
  assert.match(r.message, /丢弃该 cursor/);
  assert.match(r.message, /boom/); // 原始信息保留（诊断价值）
});

test('cursor 类：非法/版本不匹配 → INVALID_ARGUMENT，指向 nextAction.args', () => {
  for (const code of ['INVALID_CURSOR', 'CURSOR_VERSION']) {
    const r = map(code);
    assert.equal(r.code, 'INVALID_ARGUMENT');
    assert.match(r.message, /nextAction\.args/);
  }
});

test('LOG_UNAVAILABLE → DEPENDENCY_UNAVAILABLE 且 retryable=true', () => {
  const r = map('LOG_UNAVAILABLE');
  assert.equal(r.code, 'DEPENDENCY_UNAVAILABLE');
  assert.equal(r.retryable, true);
  assert.match(r.message, /任务状态不受影响/);
});

test('STORE_LOCKED → DEPENDENCY_UNAVAILABLE，并声明其余四工具不受影响', () => {
  const r = map('STORE_LOCKED');
  assert.equal(r.code, 'DEPENDENCY_UNAVAILABLE');
  assert.match(r.message, /ReadFile\/WriteFile\/EditFile\/Search 不受影响/);
});

test('存储不可用族（STORE_*/WORKER_*/SCHEMA_TOO_NEW）→ IO_ERROR，且不承诺重发', () => {
  for (const code of ['STORE_NOT_OPEN', 'STORE_CLOSED', 'WORKER_START_FAILED', 'WORKER_CRASHED',
    'WORKER_EXITED', 'WORKER_TIMEOUT', 'WORKER_POST_FAILED', 'SCHEMA_TOO_NEW']) {
    const r = map(code);
    assert.equal(r.code, 'IO_ERROR', `${code} 应为 IO_ERROR`);
    assert.match(r.message, /不要重发提交/);
  }
});

test('REVISION_CONFLICT → IO_ERROR（状态未固化）', () => {
  const r = map('REVISION_CONFLICT');
  assert.equal(r.code, 'IO_ERROR');
  assert.match(r.message, /并发修订冲突/);
});

test('额度族：CONCURRENCY_LIMIT/PENDING_LIMIT → IO_ERROR retryable；QUEUE_LIMIT → IO_ERROR retryable', () => {
  for (const code of ['CONCURRENCY_LIMIT', 'PENDING_LIMIT']) {
    const r = map(code);
    assert.equal(r.code, 'IO_ERROR');
    assert.equal(r.retryable, true);
    assert.match(r.message, /无副作用/);
  }
  const q = map('QUEUE_LIMIT');
  assert.equal(q.code, 'IO_ERROR');
  assert.equal(q.retryable, true);
});

test('E-9 回归：SQLITE_* 主码必须归 IO_ERROR（不得落 default → INTERNAL_ERROR）', () => {
  for (const code of ['SQLITE_IOERR', 'SQLITE_BUSY', 'SQLITE_LOCKED', 'SQLITE_FULL',
    'SQLITE_READONLY', 'SQLITE_CANTOPEN', 'SQLITE_CORRUPT', 'SQLITE_NOTADB']) {
    const r = map(code);
    assert.equal(r.code, 'IO_ERROR', `${code} 不得被抹为 INTERNAL_ERROR`);
    assert.notEqual(r.message, ''); // message 不得为空
  }
});

test('POSIX 写错族（EIO/ENOSPC/EDQUOT/EPERM/EACCES/IO_ERROR）→ IO_ERROR', () => {
  for (const code of ['IO_ERROR', 'EIO', 'ENOSPC', 'EDQUOT', 'EPERM', 'EACCES']) {
    assert.equal(map(code).code, 'IO_ERROR');
  }
});

test('参数族（INVALID_ARGUMENT/SPEC_INVALID/IDENTITY_INVALID/INVALID_NAME）→ INVALID_ARGUMENT', () => {
  for (const code of ['INVALID_ARGUMENT', 'SPEC_INVALID', 'IDENTITY_INVALID', 'INVALID_NAME']) {
    assert.equal(map(code).code, 'INVALID_ARGUMENT');
  }
  assert.match(map('SPEC_INVALID', '').message, /字段不符合合同/); // 空 raw 用兜底文案
});

test('NOT_FOUND → INVALID_ARGUMENT（handle 不对应），且不据此断言任务未运行', () => {
  const r = map('NOT_FOUND', 'h');
  assert.equal(r.code, 'INVALID_ARGUMENT');
  assert.match(r.message, /不据此推断任务未运行/);
});

test('取消族（ABORTED/CANCELLED/ABORT_ERR）→ CANCELLED', () => {
  for (const code of ['ABORTED', 'CANCELLED', 'ABORT_ERR']) {
    const r = map(code);
    assert.equal(r.code, 'CANCELLED');
    assert.equal(r.message, '操作被取消。');
  }
});

test('依赖族（DEPENDENCY_UNAVAILABLE/PROBE_FAILED）→ DEPENDENCY_UNAVAILABLE', () => {
  for (const code of ['DEPENDENCY_UNAVAILABLE', 'PROBE_FAILED']) {
    assert.equal(map(code).code, 'DEPENDENCY_UNAVAILABLE');
  }
});

test('E-11 回归：原生 dlopen / 模块缺失 → DEPENDENCY_UNAVAILABLE 且带 ABI 诊断与「四工具不受影响」', () => {
  for (const code of ['ERR_DLOPEN_FAILED', 'MODULE_NOT_FOUND', 'ERR_MODULE_LOAD']) {
    const r = map(code);
    assert.equal(r.code, 'DEPENDENCY_UNAVAILABLE');
    assert.match(r.message, /ABI/);
    assert.match(r.message, /ReadFile\/WriteFile\/EditFile\/Search 不受影响/);
  }
});

test('CONNECTION_CLOSED → DEPENDENCY_UNAVAILABLE', () => {
  assert.equal(map('CONNECTION_CLOSED').code, 'DEPENDENCY_UNAVAILABLE');
});

test('RUNTIME_CLOSED → RUNTIME_CLOSED', () => {
  const r = map('RUNTIME_CLOSED');
  assert.equal(r.code, 'RUNTIME_CLOSED');
  assert.match(r.message, /停止受理/);
});

test('TIMEOUT → TIMEOUT retryable，且指向 ShellAwait 续查', () => {
  const r = map('TIMEOUT');
  assert.equal(r.code, 'TIMEOUT');
  assert.equal(r.retryable, true);
  assert.match(r.message, /ShellAwait/);
});

test('默认分支：未知码 → INTERNAL_ERROR 且 message 清空（不泄露内部诊断）', () => {
  for (const bad of ['SOMETHING_NEW', '', undefined, null]) {
    const r = mapControllerError({ code: bad, message: 'internal detail' });
    assert.equal(r.code, 'INTERNAL_ERROR');
    assert.equal(r.message, '');
    assert.equal(r.retryable, false);
  }
});

test('形态稳定：返回恒为 { code, message, retryable } 三字段', () => {
  const r = map('TIMEOUT');
  assert.deepEqual(Object.keys(r).sort(), ['code', 'message', 'retryable']);
  assert.equal(typeof r.code, 'string');
  assert.equal(typeof r.message, 'string');
  assert.equal(typeof r.retryable, 'boolean');
});
