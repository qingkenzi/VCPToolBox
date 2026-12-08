'use strict';
/**
 * T1-1b 无输出 200ms 空窗重读治理 & JobRemoved 监听器上限契约单测：
 *  1) 终态已带 receipt_digest 且首读零记录：跳过 200ms 盲等，仅读一次
 *  2) 终态无 receipt_digest（unit 快照抢先入终态）且首读零记录：保留兜底重读并拾取迟到记录
 *  3) 终态无 receipt_digest 但 budget 已耗尽或已取消：不盲等、不越界重读
 *  4) JOB_REMOVED_MAX_LISTENERS 覆盖 16 并发下前后台双订阅峰值
 */

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '..');
const { createResultBuilder } = require(path.join(ROOT, 'runtime/tasks/controller/result-builder.js'));
const { createCallBudget } = require(path.join(ROOT, 'runtime/deadline.js'));
const { JOB_REMOVED_MAX_LISTENERS } = require(path.join(ROOT, 'runtime/tasks/systemd-dbus.js'));

function makeTerminalRow(overrides = {}) {
  return {
    handle: 'sh-t11b-test',
    install_id: 'inst-t11b',
    boot_id: 'boot-t11b',
    unit: 'vcp-t11b-test.service',
    systemd_invocation_id: 'a'.repeat(32),
    state: 'succeeded',
    start_outcome: 'accepted',
    termination: 'not_requested',
    service_result: 'success',
    exit_kind: 'exited',
    exit_status: 0,
    cause: null,
    receipt_digest: null,
    created_at: Date.now() - 100,
    ...overrides,
  };
}

function makeBuilder(readOutputWindow) {
  return createResultBuilder({
    client: { inspect: async () => null },
    cgroupRoot: '/sys/fs/cgroup',
    now: () => Date.now(),
    defaultAwaitTimeoutS: 30,
    maxAwaitTimeoutS: 90,
    confirmedStops: new Set(),
    readOutputWindow,
    computeAnchor: () => null,
  });
}

test('T1-1b-01: 终态已带 receipt_digest 且零记录时跳过 200ms 盲等，仅读一次', async () => {
  let reads = 0;
  const rb = makeBuilder(async () => {
    reads += 1;
    return {
      output: '',
      cursor: null,
      limited: false,
      complete: true,
      headSkipped: false,
      encoding: 'none',
      records: 0,
      invocationPending: false,
    };
  });

  const t0 = performance.now();
  const res = await rb.finalizeResult({
    row: makeTerminalRow({ receipt_digest: 'sha256-present' }),
    requestCursor: null,
    partialReason: 'limit',
  });
  const elapsed = performance.now() - t0;

  assert.equal(reads, 1, '带 receipt_digest 时不得触发第二次 200ms 空窗重读');
  assert.ok(elapsed < 100, `跳过盲等后应在 100ms 内返回，实际 ${elapsed.toFixed(1)}ms`);
  assert.equal(res.status, 'success');
  assert.equal(res.output, '');
});

test('T1-1b-02: 终态尚无 receipt_digest 且首读零记录时保留兜底重读并拾取迟到日志', async () => {
  let reads = 0;
  const rb = makeBuilder(async () => {
    reads += 1;
    if (reads === 1) {
      return {
        output: '',
        cursor: null,
        limited: false,
        complete: true,
        headSkipped: false,
        encoding: 'none',
        records: 0,
        invocationPending: false,
      };
    }
    return {
      output: 'late-line\n',
      cursor: null,
      limited: false,
      complete: true,
      headSkipped: false,
      encoding: 'utf8',
      records: 1,
      invocationPending: false,
    };
  });

  const t0 = performance.now();
  const res = await rb.finalizeResult({
    row: makeTerminalRow({ receipt_digest: null }),
    requestCursor: null,
    partialReason: 'limit',
  });
  const elapsed = performance.now() - t0;

  assert.equal(reads, 2, '无 receipt_digest 时应执行一次兜底重读');
  assert.ok(elapsed >= 170, `兜底重读应包含短暂等待窗口，实际 ${elapsed.toFixed(1)}ms`);
  assert.equal(res.output, 'late-line\n');
});

test('T1-1b-03: 无 receipt_digest 但 budget 已取消时立刻退出，不盲等 200ms', async () => {
  let reads = 0;
  const ac = new AbortController();
  const rb = makeBuilder(async () => {
    reads += 1;
    // 首读返回零记录的同时触发取消，验证后续 200ms 等待与二次读均被跳过
    ac.abort();
    return {
      output: '',
      cursor: null,
      limited: false,
      complete: true,
      headSkipped: false,
      encoding: 'none',
      records: 0,
      invocationPending: false,
    };
  });

  const budget = createCallBudget({ signal: ac.signal, maxCallMs: 5000, reserveMs: 0 });
  const t0 = performance.now();
  try {
    await rb.finalizeResult({
      row: makeTerminalRow({ receipt_digest: null }),
      requestCursor: null,
      partialReason: 'limit',
      budget,
    });
  } finally {
    budget.dispose();
  }
  const elapsed = performance.now() - t0;

  assert.equal(reads, 1, '已取消后不得触发二次重读');
  assert.ok(elapsed < 100, `取消后不得盲等 200ms，实际 ${elapsed.toFixed(1)}ms`);
});

test('T1-1b-04: JOB_REMOVED_MAX_LISTENERS 覆盖 16 并发下前后台双订阅峰值', () => {
  assert.ok(
    JOB_REMOVED_MAX_LISTENERS >= 36,
    `JOB_REMOVED_MAX_LISTENERS 应 >= 36（16*2 + headroom），实际 ${JOB_REMOVED_MAX_LISTENERS}`
  );
});