'use strict';
/**
 * tests/budget-limits.test.cjs — 会话预算解析（VCPToolkit.js::buildBudgetLimits）。
 *
 * 守护对象：budget.* 扁平键 / 嵌套对象 → { budget: { maxBytes, maxLines } }。
 * 契约：非法/缺失一律回落框架默认（50KB/2000 行），不报错、不阻塞启动；
 *       超硬顶（2MB / 100000 行）截断。这是「预算不阻塞业务」的回归护栏。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { buildBudgetLimits, BUDGET_DEFAULT } = require(path.join(__dirname, '..', 'VCPToolkit.js'));

const CAP_BYTES = 2 * 1024 * 1024;
const CAP_LINES = 100000;

test('缺省/空 config → 框架默认，且 budgetSource=default', () => {
  assert.deepEqual(buildBudgetLimits(), { budget: { ...BUDGET_DEFAULT }, budgetSource: 'default' });
  assert.deepEqual(buildBudgetLimits({}), { budget: { ...BUDGET_DEFAULT }, budgetSource: 'default' });
  assert.deepEqual(buildBudgetLimits(null), { budget: { ...BUDGET_DEFAULT }, budgetSource: 'default' });
});

test('扁平键解析：字节带单位 + 行数', () => {
  const r = buildBudgetLimits({ 'budget.maxBytes': '224KB', 'budget.maxLines': '5540' });
  assert.equal(r.budget.maxBytes, 224 * 1024);
  assert.equal(r.budget.maxLines, 5540);
});

test('字节单位换算：B / KB / MB / GB 大小写不敏感', () => {
  assert.equal(buildBudgetLimits({ 'budget.maxBytes': '1KB' }).budget.maxBytes, 1024);
  assert.equal(buildBudgetLimits({ 'budget.maxBytes': '1MB' }).budget.maxBytes, 1024 * 1024);
  assert.equal(buildBudgetLimits({ 'budget.maxBytes': '1kb' }).budget.maxBytes, 1024);
  assert.equal(buildBudgetLimits({ 'budget.maxBytes': '2048' }).budget.maxBytes, 2048);
  assert.equal(buildBudgetLimits({ 'budget.maxBytes': 4096 }).budget.maxBytes, 4096);
});

test('扁平键优先于嵌套对象', () => {
  const r = buildBudgetLimits({
    budget: { maxBytes: 1111, maxLines: 22 },
    'budget.maxBytes': '8KB',
    'budget.maxLines': '99',
  });
  assert.equal(r.budget.maxBytes, 8 * 1024);
  assert.equal(r.budget.maxLines, 99);
});

test('嵌套对象（无扁平键）生效', () => {
  const r = buildBudgetLimits({ budget: { maxBytes: 4096, maxLines: 50 } });
  assert.equal(r.budget.maxBytes, 4096);
  assert.equal(r.budget.maxLines, 50);
});

test('非法字节值 → 回落默认字节，不影响行数', () => {
  for (const bad of ['', '  ', 'abc', '12XB', '-5', '0', 'NaN', '1.2.3MB']) {
    const r = buildBudgetLimits({ 'budget.maxBytes': bad, 'budget.maxLines': '100' });
    assert.equal(r.budget.maxBytes, BUDGET_DEFAULT.maxBytes, `"${bad}" 应回落默认字节`);
    assert.equal(r.budget.maxLines, 100);
  }
});

test('非法行数值 → 回落默认行数，不影响字节', () => {
  for (const bad of ['', ' ', '1.5', '-3', '0', 'abc', '1e3']) {
    const r = buildBudgetLimits({ 'budget.maxBytes': '4KB', 'budget.maxLines': bad });
    assert.equal(r.budget.maxLines, BUDGET_DEFAULT.maxLines, `"${bad}" 应回落默认行数`);
    assert.equal(r.budget.maxBytes, 4096);
  }
});

test('超硬顶截断：字节与行数各自封顶，且 budgetSource=clamped', () => {
  const r = buildBudgetLimits({ 'budget.maxBytes': '10MB', 'budget.maxLines': '999999' });
  assert.equal(r.budget.maxBytes, CAP_BYTES);
  assert.equal(r.budget.maxLines, CAP_LINES);
  assert.equal(r.budgetSource, 'clamped');
});

test('budgetSource 归因：config / clamped / default 三态覆盖', () => {
  // 正常配置 → config
  assert.equal(buildBudgetLimits({ 'budget.maxBytes': '224KB', 'budget.maxLines': '5540' }).budgetSource, 'config');
  // 含非法项但至少一项有效 → config（非法项单独回落，不整份降级）
  assert.equal(buildBudgetLimits({ 'budget.maxBytes': '224KB', 'budget.maxLines': 'bad' }).budgetSource, 'config');
  // 任一超硬顶 → clamped
  assert.equal(buildBudgetLimits({ 'budget.maxBytes': '10MB' }).budgetSource, 'clamped');
  assert.equal(buildBudgetLimits({ 'budget.maxLines': '999999' }).budgetSource, 'clamped');
  // 两项均无效/缺失 → default
  assert.equal(buildBudgetLimits({ 'budget.maxBytes': 'bad', 'budget.maxLines': '' }).budgetSource, 'default');
});

test('返回值形态稳定：{ budget, budgetSource }，budget 恒为正整数对', () => {
  const r = buildBudgetLimits({ 'budget.maxBytes': '224KB', 'budget.maxLines': '5540' });
  assert.deepEqual(Object.keys(r).sort(), ['budget', 'budgetSource']);
  assert.deepEqual(Object.keys(r.budget).sort(), ['maxBytes', 'maxLines']);
  assert.ok(['config', 'clamped', 'default'].includes(r.budgetSource));
  assert.ok(Number.isSafeInteger(r.budget.maxBytes) && r.budget.maxBytes > 0);
  assert.ok(Number.isSafeInteger(r.budget.maxLines) && r.budget.maxLines > 0);
});
