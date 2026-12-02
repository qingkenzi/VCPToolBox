'use strict';
/**
 * tests/spec-resource-gate.test.cjs — B-4（2026-10-10）任务级资源闸门与 slice 归属。
 *
 * 背景：本机物理内存 3.9GiB（VCP 自身约 2.1GiB），而任务层默认曾为 4GiB/任务（超过整机）。
 * 现改为：单任务 1GiB；所有任务单元 `Slice=vcp.slice`，由 slice 层总闸兜底。
 * 本文件守护默认值与可覆盖性（config.env 可调，无需改码）。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const W = path.resolve(__dirname, '..');
const { buildTransientSpec } = require(path.join(W, 'runtime', 'tasks', 'spec.js'));

const INPUT = Object.freeze({ installId: 'inst-b4', handle: 'sh-1', unit: 'vcp-task-1.service', bootId: 'boot-b4', command: 'echo hi' });
const PATHS = Object.freeze({ cwd: '/', helperPath: '/tmp/vcp-b4-helper', helperReceiptDir: '/tmp/vcp-b4-receipts' });
const prop = (spec, name) => spec.properties.get(name).value;

test('B-4 默认：Slice=vcp.slice、单任务 1GiB、CPU 200%', () => {
  const spec = buildTransientSpec(INPUT, {}, PATHS);
  assert.equal(prop(spec, 'Slice'), 'vcp.slice');
  assert.equal(prop(spec, 'MemoryMax'), 1 * 1024 * 1024 * 1024);
  assert.equal(prop(spec, 'CPUQuotaPerSecUSec'), 200 * 10000);
  assert.equal(prop(spec, 'MemorySwapMax'), 0);
});

test('B-4 policy 可覆盖（config.env 调整路径）', () => {
  const spec = buildTransientSpec(INPUT, { memoryMaxBytes: 512 * 1024 * 1024, cpuPercent: 50, slice: 'vcp-test.slice' }, PATHS);
  assert.equal(prop(spec, 'Slice'), 'vcp-test.slice');
  assert.equal(prop(spec, 'MemoryMax'), 512 * 1024 * 1024);
  assert.equal(prop(spec, 'CPUQuotaPerSecUSec'), 50 * 10000);
});

test('B-4 非法 slice 名 fail-closed（不得以无总闸形态落地）', () => {
  for (const bad of ['notaslice', 'vcp.slice; rm -rf /', '', ' ', 'vcp.slice/../x']) {
    assert.throws(() => buildTransientSpec(INPUT, { slice: bad }, PATHS), /policy\.slice must be a slice unit name/);
  }
});
