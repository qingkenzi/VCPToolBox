'use strict';
/**
 * tests/controller-split.test.cjs — stage5 拆分契约守护。
 *
 * 拆分后 controller.js 只留编排，纯逻辑迁至 results.js。本测试保证：
 *  1) controller.js 仍导出全部历史纯函数名（对外签名不变，防下游 require 断裂）；
 *  2) 这些导出与 results.js 的定义**同一引用**（非重复实现 —— 单一事实源）；
 *  3) results.js 自身可独立加载且导出集合正确。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const controller = require(path.join(__dirname, '..', 'runtime', 'tasks', 'controller.js'));
const results = require(path.join(__dirname, '..', 'runtime', 'tasks', 'results.js'));

const PURE = [
  'mapControllerError',
  'classifyStartError',
  'buildNextAction',
  'buildPendingData',
  'buildErrorResult',
  'buildCancelledResult',
  'snapshotEvidenceFromUnit',
  'demoteCancelled',
  'invocationToHex',
  'terminalOutcome',
  'SIGNAL_BY_NUMBER',
];

test('controller.js 保留 createTaskController 与全部历史纯函数导出', () => {
  assert.equal(typeof controller.createTaskController, 'function');
  for (const name of PURE) {
    assert.ok(name in controller, `controller.js 缺少导出 ${name}（对外签名断裂）`);
  }
});

test('controller.js 的纯函数导出与 results.js 为同一引用（无重复实现）', () => {
  for (const name of PURE) {
    assert.equal(controller[name], results[name], `${name} 在 controller 与 results 间不是同一引用`);
  }
});

test('results.js 导出集合完整', () => {
  for (const name of [...PURE, 'DEFAULTS']) {
    assert.ok(name in results, `results.js 缺少导出 ${name}`);
  }
});

test('results.js 纯函数形态稳定（抽查行为）', () => {
  assert.equal(results.mapControllerError({ code: 'CURSOR_EXPIRED' }).code, 'INVALID_ARGUMENT');
  assert.equal(results.mapControllerError({ code: 'TIMEOUT' }).retryable, true);
  assert.throws(() => results.buildNextAction({ kind: 'await', tool: 'ShellRun' }), /requires tool ShellAwait/);
  assert.deepEqual(results.terminalOutcome({ state: 'succeeded' }), { status: 'success', code: null });
});
