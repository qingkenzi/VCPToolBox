'use strict';
/**
 * tests/normalize-code.test.cjs — 错误码归一的四条不变量（I1~I4）。
 *
 * 守护对象：runtime/result.js::normalizeCode 与其两张表
 *   ALLOWED_ERROR_CODES（规范码全集） / NATIVE_CODE_TRANSLATION（原生码→规范码）。
 * 目的：把「顺序不可颠倒」的隐式契约变成可执行断言，防未来改动把幂等或闭合破坏。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const RESULT = path.join(__dirname, '..', 'runtime', 'result.js');
const {
  normalizeCode,
  ALLOWED_ERROR_CODES,
  NATIVE_CODE_TRANSLATION,
} = require(RESULT);

test('I4 幂等：全部规范码经 normalizeCode 恒等返回', () => {
  for (const code of ALLOWED_ERROR_CODES) {
    assert.equal(normalizeCode(code), code, `规范码 ${code} 必须幂等`);
  }
});

test('I4 幂等：CONFLICT（CAS 专用码）不被抹为 INTERNAL_ERROR', () => {
  // EditFile expectedHash 并发冲突依赖此码，回归护栏。
  assert.equal(normalizeCode('CONFLICT'), 'CONFLICT');
});

test('I3 翻译：常见 Node/系统原生码 → 规范码', () => {
  assert.equal(normalizeCode('ENOENT'), 'NOT_FOUND');
  assert.equal(normalizeCode('ENOTDIR'), 'INVALID_ARGUMENT'); // W-5
  assert.equal(normalizeCode('EACCES'), 'PERMISSION_DENIED');
  assert.equal(normalizeCode('EPERM'), 'PERMISSION_DENIED');
  assert.equal(normalizeCode('ERR_INVALID_ARG_TYPE'), 'INVALID_ARGUMENT');
  assert.equal(normalizeCode('ABORT_ERR'), 'CANCELLED');
  assert.equal(normalizeCode('ETIMEDOUT'), 'TIMEOUT');
  assert.equal(normalizeCode('ERR_DLOPEN_FAILED'), 'DEPENDENCY_UNAVAILABLE');
  assert.equal(normalizeCode('MODULE_NOT_FOUND'), 'DEPENDENCY_UNAVAILABLE');
});

test('I1 闭合：未知/非法输入一律 INTERNAL_ERROR', () => {
  assert.equal(normalizeCode(undefined), 'INTERNAL_ERROR');
  assert.equal(normalizeCode(null), 'INTERNAL_ERROR');
  assert.equal(normalizeCode(123), 'INTERNAL_ERROR');
  assert.equal(normalizeCode({}), 'INTERNAL_ERROR');
  assert.equal(normalizeCode(''), 'INTERNAL_ERROR');
  assert.equal(normalizeCode('NOT_A_REAL_CODE'), 'INTERNAL_ERROR');
});

test('原型链防护：继承属性名不得被当作翻译码', () => {
  // hasOwnProperty 存在于 Object.prototype；NATIVE_CODE_TRANSLATION 查表必须用 hasOwnProperty。
  assert.equal(normalizeCode('hasOwnProperty'), 'INTERNAL_ERROR');
  assert.equal(normalizeCode('toString'), 'INTERNAL_ERROR');
  assert.equal(normalizeCode('constructor'), 'INTERNAL_ERROR');
});

test('不变量：翻译表每个输出都必须落在 ALLOWED_ERROR_CODES 内', () => {
  for (const native of Object.keys(NATIVE_CODE_TRANSLATION)) {
    const out = normalizeCode(native);
    assert.ok(ALLOWED_ERROR_CODES.has(out),
      `原生码 ${native} 翻译为 ${out}，不在规范码全集内（两张表失同步）`);
  }
});
