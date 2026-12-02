'use strict';
/**
 * tests/decode-primitives.test.cjs — B-6（2026-10-10）入参解码唯一事实源与「两种形态」守护。
 *
 * 宿主契约：AI 文本入口的工具参数**一律是字符串**（templates: timeout="30"、background="true"、
 * edits="[{...}]"）；宿主注入的附属字段才是原生值。故每个参数都必须同时接受原生值与等价文本形态。
 *
 * 本文件守护两条：
 *   A. 共享原语（runtime/decode.js）对两种形态的接受/拒绝边界；
 *   B. 各 adapter/工具确实走同一实现（同码 INVALID_ARGUMENT，无口径漂移）。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const W = path.resolve(__dirname, '..');
const d = require(path.join(W, 'runtime', 'decode.js'));
const { decodeWriteArgs } = require(path.join(W, 'runtime', 'adapters', 'writeFile.js'));
const { decodeSearchArgs } = require(path.join(W, 'runtime', 'adapters', 'search.js'));
const { decodeShellRunArgs, decodeShellAwaitArgs, decodeShellKillArgs } = require(path.join(W, 'runtime', 'adapters', 'shell.js'));
const { decodeEditArgs } = require(path.join(W, 'runtime', 'adapters', 'editFile.js'));
const { prepareEditArguments } = require(path.join(W, 'tools', 'EditFile.js'));

const bad = (fn) => assert.throws(fn, (e) => e.code === 'INVALID_ARGUMENT');

test('B-6 decodeStrictBool：原生与 "true"/"false" 两种形态都收，歧义形态拒绝', () => {
  assert.equal(d.decodeStrictBool(true, 'T', 'x'), true);
  assert.equal(d.decodeStrictBool(false, 'T', 'x'), false);
  assert.equal(d.decodeStrictBool('true', 'T', 'x'), true);
  assert.equal(d.decodeStrictBool('false', 'T', 'x'), false);
  assert.equal(d.decodeStrictBool(undefined, 'T', 'x'), undefined);
  for (const v of ['1', '0', 1, 0, '', 'TRUE', 'True', null, {}]) bad(() => d.decodeStrictBool(v, 'T', 'x'));
});

test('B-6 decodeSafePositiveInt / decodeNonNegativeInt：数字与十进制字符串都收', () => {
  assert.equal(d.decodeSafePositiveInt(5, 'T', 'n'), 5);
  assert.equal(d.decodeSafePositiveInt('5', 'T', 'n'), 5);
  assert.equal(d.decodeSafePositiveInt(undefined, 'T', 'n'), undefined);
  for (const v of [null, 0, -1, 1.5, '1.5', '', ' 5 ', '1e3', '0x10', 'abc']) bad(() => d.decodeSafePositiveInt(v, 'T', 'n'));

  assert.equal(d.decodeNonNegativeInt(0, 'T', 'n'), 0);
  assert.equal(d.decodeNonNegativeInt('0', 'T', 'n'), 0);
  assert.equal(d.decodeNonNegativeInt('3', 'T', 'n'), 3);
  assert.equal(d.decodeNonNegativeInt(undefined, 'T', 'n'), undefined);
  for (const v of [null, -1, '1.5', '', ' 1 ', 'abc']) bad(() => d.decodeNonNegativeInt(v, 'T', 'n'));
});

test('B-6 decodeJsonContainer：原生对象/数组原样，JSON 字符串解析，坏 JSON 拒绝', () => {
  const arr = [{ oldText: 'a', newText: 'b' }];
  const obj = { oldText: 'a', newText: 'b' };
  assert.equal(d.decodeJsonContainer(arr, 'T', 'x'), arr, '原生数组必须原样返回（同一引用）');
  assert.equal(d.decodeJsonContainer(obj, 'T', 'x'), obj, '原生对象必须原样返回（同一引用）');
  assert.deepEqual(d.decodeJsonContainer('[{"oldText":"a","newText":"b"}]', 'T', 'x'), arr);
  assert.deepEqual(d.decodeJsonContainer('{"oldText":"a","newText":"b"}', 'T', 'x'), obj);
  assert.equal(d.decodeJsonContainer(undefined, 'T', 'x'), undefined);
  assert.throws(() => d.decodeJsonContainer('{oops', 'T', 'x'), (e) => e.code === 'INVALID_ARGUMENT' && /invalid JSON/.test(e.message));
});

test('B-6 各 adapter 的布尔/整数参数两种形态都收（文本形态=AI 入口真实形态）', () => {
  assert.equal(decodeWriteArgs({ path: 'f', content: '', overwrite: 'true' }).overwrite, true);
  assert.equal(decodeWriteArgs({ path: 'f', content: '', overwrite: true }).overwrite, true);
  assert.equal(decodeWriteArgs({ path: 'f', content: '' }).overwrite, false);

  const s1 = decodeSearchArgs({ pattern: 'p', ignoreCase: 'true', literal: 'false', context: '3', limit: '50' });
  assert.equal(s1.ignoreCase, true);
  assert.equal(s1.literal, false);
  assert.equal(s1.context, 3);
  assert.equal(s1.limit, 50);
  assert.equal(decodeSearchArgs({ pattern: 'p', limit: 10000 }).limit, 10000);
  assert.equal(decodeSearchArgs({ pattern: 'p' }).context, 0);
  assert.equal(decodeSearchArgs({ pattern: 'p' }).limit, undefined);
  bad(() => decodeSearchArgs({ pattern: 'p', ignoreCase: '1' }));
  bad(() => decodeSearchArgs({ pattern: 'p', context: '-1' }));
  for (const v of [0, -5, 'abc', 1.5, '1.5', 10001, '10001', null]) {
    bad(() => decodeSearchArgs({ pattern: 'p', limit: v }));
  }

  const r1 = decodeShellRunArgs({ command: 'echo hi', timeout: '30', background: 'true' });
  assert.equal(r1.timeout, 30);
  assert.equal(r1.background, true);
  const r2 = decodeShellRunArgs({ command: 'echo hi', timeout: 30, background: true });
  assert.equal(r2.timeout, 30);
  assert.equal(r2.background, true);
  bad(() => decodeShellRunArgs({ command: 'x', background: '1' }));
  bad(() => decodeShellRunArgs({ command: 'x', timeout: '1.5' }));
  assert.equal(decodeShellAwaitArgs({ handle: 'h', timeout: '0' }).timeout, 0);
  assert.equal(decodeShellKillArgs({ handle: 'h' }).handle, 'h');
});

test('B-6 EditFile.edits：三种形态（原生数组/单个对象/JSON 字符串）都归一到数组', () => {
  const one = [{ oldText: 'a', newText: 'b' }];
  assert.deepEqual(prepareEditArguments({ path: 'f', edits: one }).edits, one);
  assert.deepEqual(prepareEditArguments({ path: 'f', edits: '[{"oldText":"a","newText":"b"}]' }).edits, one);
  assert.deepEqual(prepareEditArguments({ path: 'f', edits: '{"oldText":"a","newText":"b"}' }).edits, one);
  assert.deepEqual(prepareEditArguments({ path: 'f', edits: { oldText: 'a', newText: 'b' } }).edits, one);
  bad(() => prepareEditArguments({ path: 'f', edits: '{oops' }));
});

test('B-6 adapter 层不透支：EditFile.edits 仍在 adapter 原样透传（单层归一）', () => {
  const raw = '[{"oldText":"a","newText":"b"}]';
  const decoded = decodeEditArgs({ path: 'f', edits: raw });
  assert.equal(decoded.edits, raw, 'adapter 不做第二层归一，避免双层实现');
  assert.equal(decoded.path, 'f');
});
