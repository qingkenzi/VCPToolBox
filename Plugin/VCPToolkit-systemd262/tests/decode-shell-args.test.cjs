'use strict';
/**
 * tests/decode-shell-args.test.cjs — Shell 三入口入参解码（runtime/adapters/shell.js）。
 *
 * 契约（§2.5 外部输入边界）：VCP 文本入口字段一律字符串。
 *  - timeout：缺省 30；安全整数或纯十进制整数字符串（可负）；<=0 合法。
 *    拒绝：小数、布尔、null、空串、带空白、指数/十六进制、Infinity/NaN、非安全整数。
 *  - background：严格 bool 或 "true"/"false"；其余拒绝（不做真值转换）。
 *  - handle：非空字符串，不 trim。
 * 附带 decodeEditArgs（runtime/adapters/editFile.js）与 decodeReadArgs（runtime/decode.js）关键边界。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const shell = require(path.join(__dirname, '..', 'runtime', 'adapters', 'shell.js'));
const { decodeEditArgs } = require(path.join(__dirname, '..', 'runtime', 'adapters', 'editFile.js'));
const { decodeReadArgs } = require(path.join(__dirname, '..', 'runtime', 'decode.js'));

const { decodeShellRunArgs, decodeShellAwaitArgs, decodeShellKillArgs, decodeTimeoutSeconds } = shell;

// ───────────────────────── timeout ─────────────────────────

test('timeout：缺省为 30', () => {
  assert.equal(decodeTimeoutSeconds(undefined, 'T'), 30);
  assert.equal(decodeShellRunArgs({ command: 'x' }).timeout, 30);
});

test('timeout：安全整数与十进制整数字符串均接受', () => {
  assert.equal(decodeTimeoutSeconds(30, 'T'), 30);
  assert.equal(decodeTimeoutSeconds('30', 'T'), 30);
  assert.equal(decodeTimeoutSeconds('-1', 'T'), -1);
  assert.equal(decodeTimeoutSeconds('0', 'T'), 0);
  assert.equal(decodeTimeoutSeconds(0, 'T'), 0);
});

test('timeout：拒绝小数/布尔/null/空串/空白/指数/十六进制/NaN/Infinity/非安全整数', () => {
  for (const bad of ['3.0', '3.5', true, false, null, '', ' 30', '30 ', '1e3', '0x10', 'Infinity', 'NaN', {}, []]) {
    assert.throws(() => decodeTimeoutSeconds(bad, 'T'), (e) => e.code === 'INVALID_ARGUMENT',
      `timeout=${JSON.stringify(bad)} 应拒绝`);
  }
  assert.throws(() => decodeTimeoutSeconds(1.5, 'T'), (e) => e.code === 'INVALID_ARGUMENT');
  assert.throws(() => decodeTimeoutSeconds(NaN, 'T'), (e) => e.code === 'INVALID_ARGUMENT');
  assert.throws(() => decodeTimeoutSeconds(Infinity, 'T'), (e) => e.code === 'INVALID_ARGUMENT');
  assert.throws(() => decodeTimeoutSeconds(Number.MAX_SAFE_INTEGER + 1, 'T'), (e) => e.code === 'INVALID_ARGUMENT');
});

// ───────────────────────── ShellRun ─────────────────────────

test('ShellRun：command 必填字符串，不 trim', () => {
  assert.equal(decodeShellRunArgs({ command: '  ls  ' }).command, '  ls  ');
  assert.throws(() => decodeShellRunArgs({}), (e) => e.code === 'INVALID_ARGUMENT');
  assert.throws(() => decodeShellRunArgs({ command: 123 }), (e) => e.code === 'INVALID_ARGUMENT');
});

test('ShellRun：cwd 可选非空字符串', () => {
  assert.equal(decodeShellRunArgs({ command: 'x', cwd: '/tmp' }).cwd, '/tmp');
  assert.throws(() => decodeShellRunArgs({ command: 'x', cwd: '' }), (e) => e.code === 'INVALID_ARGUMENT');
  assert.throws(() => decodeShellRunArgs({ command: 'x', cwd: 5 }), (e) => e.code === 'INVALID_ARGUMENT');
});

test('ShellRun：background 严格布尔或 "true"/"false"，不做真值转换', () => {
  assert.equal(decodeShellRunArgs({ command: 'x', background: true }).background, true);
  assert.equal(decodeShellRunArgs({ command: 'x', background: 'false' }).background, false);
  assert.equal(decodeShellRunArgs({ command: 'x' }).background, undefined);
  for (const bad of [1, 0, '1', '0', '', 'TRUE', 'yes', null]) {
    assert.throws(() => decodeShellRunArgs({ command: 'x', background: bad }),
      (e) => e.code === 'INVALID_ARGUMENT', `background=${JSON.stringify(bad)} 应拒绝`);
  }
});

test('ShellRun：args 必须是普通对象（非数组/非 null）', () => {
  assert.throws(() => decodeShellRunArgs([]), (e) => e.code === 'INVALID_ARGUMENT');
  assert.throws(() => decodeShellRunArgs(null), (e) => e.code === 'INVALID_ARGUMENT');
});

// ───────────────────────── ShellAwait ─────────────────────────

test('ShellAwait：handle 必填非空字符串；cursor 可选非空字符串', () => {
  assert.deepEqual(decodeShellAwaitArgs({ handle: 'h1' }), { handle: 'h1', timeout: 30 });
  assert.deepEqual(decodeShellAwaitArgs({ handle: 'h1', timeout: '5', cursor: 'c1' }),
    { handle: 'h1', timeout: 5, cursor: 'c1' });
  for (const bad of ['', 123, null, undefined]) {
    assert.throws(() => decodeShellAwaitArgs({ handle: bad }), (e) => e.code === 'INVALID_ARGUMENT');
  }
  assert.throws(() => decodeShellAwaitArgs({ handle: 'h', cursor: '' }), (e) => e.code === 'INVALID_ARGUMENT');
});

// ───────────────────────── ShellKill ─────────────────────────

test('ShellKill：handle 与 requestId 严格二选一，且丢弃其余字段', () => {
  assert.deepEqual(decodeShellKillArgs({ handle: 'h', junk: 1 }), { handle: 'h' });
  assert.deepEqual(decodeShellKillArgs({ requestId: 'req-kill_01:ok', junk: 1 }), { requestId: 'req-kill_01:ok' });
  assert.throws(() => decodeShellKillArgs({}), (e) => e.code === 'INVALID_ARGUMENT');
  assert.throws(() => decodeShellKillArgs({ handle: 'h', requestId: 'req-1' }), (e) => e.code === 'INVALID_ARGUMENT');
  assert.throws(() => decodeShellKillArgs({ handle: '' }), (e) => e.code === 'INVALID_ARGUMENT');
  assert.throws(() => decodeShellKillArgs({ requestId: '' }), (e) => e.code === 'INVALID_ARGUMENT');
  assert.throws(() => decodeShellKillArgs({ requestId: 'bad id with space' }), (e) => e.code === 'INVALID_ARGUMENT');
});

// ───────────────────────── EditFile / ReadFile 边界 ─────────────────────────

test('decodeEditArgs：path 必填；expectedHash 形态校验；三种 edits 形态原样透传', () => {
  assert.throws(() => decodeEditArgs({}), (e) => e.code === 'INVALID_ARGUMENT');
  assert.throws(() => decodeEditArgs({ path: '' }), (e) => e.code === 'INVALID_ARGUMENT');
  assert.throws(() => decodeEditArgs({ path: 'f', expectedHash: '' }), (e) => e.code === 'INVALID_ARGUMENT');
  assert.throws(() => decodeEditArgs({ path: 'f', expectedHash: 123 }), (e) => e.code === 'INVALID_ARGUMENT');
  // 形态原样透传（语义比对在工具内）
  const d = decodeEditArgs({ path: 'f', edits: [{ oldText: 'a', newText: 'b' }], junk: 1 });
  assert.deepEqual(d, { path: 'f', edits: [{ oldText: 'a', newText: 'b' }] });
  assert.deepEqual(decodeEditArgs({ path: 'f', oldText: 'a', newText: 'b' }), { path: 'f', oldText: 'a', newText: 'b' });
  assert.deepEqual(decodeEditArgs({ path: 'f', expectedHash: 'abc123' }), { path: 'f', expectedHash: 'abc123' });
});

test('decodeReadArgs：path 必填；offset/limit 为正安全整数或十进制字符串；null 必须拒绝', () => {
  assert.deepEqual(decodeReadArgs({ path: 'f' }), { path: 'f' });
  assert.deepEqual(decodeReadArgs({ path: 'f', offset: '5', limit: 10 }), { path: 'f', offset: 5, limit: 10 });
  assert.throws(() => decodeReadArgs({ path: '' }), (e) => e.code === 'INVALID_ARGUMENT');
  assert.throws(() => decodeReadArgs({ path: 'f', offset: null }), (e) => e.code === 'INVALID_ARGUMENT');
  assert.throws(() => decodeReadArgs({ path: 'f', offset: 0 }), (e) => e.code === 'INVALID_ARGUMENT');
  assert.throws(() => decodeReadArgs({ path: 'f', limit: -1 }), (e) => e.code === 'INVALID_ARGUMENT');
  assert.throws(() => decodeReadArgs({ path: 'f', offset: '1.5' }), (e) => e.code === 'INVALID_ARGUMENT');
});
