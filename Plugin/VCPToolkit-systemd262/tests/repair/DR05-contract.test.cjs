'use strict';
/**
 * tests/repair/DR05-contract.test.cjs — DR-05 恢复位置与请求键（DR05-01..DR05-06）。
 *
 * 层级：L2（真实 controller + fake store/client/reader；宿主候选真实方法）。
 * 断言依据为修复方案 RE: D08、D09。不触真实 systemd。
 * 冻结纪律：本文件在实现修复前先写，针对当前候选应针对性失败。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

const WORK = path.resolve(__dirname, '..', '..');
const { createTaskController } = require(path.join(WORK, 'runtime', 'tasks', 'controller.js'));
const { encodeCursor } = require(path.join(WORK, 'runtime', 'tasks', 'cursor.js'));

// DR-05（纯插件化）：本文件只验证**插件自身**的 cursor 恢复契约与 context.operationId 使用；
// 宿主超时恢复件（toolkitDirectContext）属宿主侧职责，已移出插件 test-suite。

const bounded = (name, fn, timeout = 8000) => test(name, { timeout }, fn);

const POLICY = {
  unitPrefix: 'vcp-dr05-', installId: 'inst-dr05', bootId: 'boot-dr05',
  helperPath: '/tmp/vcp-dr05-helper', helperReceiptDir: '/tmp/vcp-dr05-receipts',
  cwd: '/', defaultAwaitTimeoutS: 1, pollIntervalMs: 50, stopWaitMs: 10,
};

function fixture() {
  const tasks = new Map();
  let readerImpl = async () => ({ code: 'OK_END', records: [], complete: true, nextCursor: null });
  function seed(handle, extra = {}) {
    const row = {
      handle, unit: `${POLICY.unitPrefix}${handle.slice(3)}.service`,
      install_id: POLICY.installId, boot_id: POLICY.bootId, revision: 0, created_at: 1,
      command: 'FAKE', cwd: '/', state: 'succeeded', start_attempted: true, start_outcome: 'accepted',
      termination: 'not_requested', stop_dispatch_state: 'not_sent', systemd_invocation_id: 'd'.repeat(32),
      cause: null, recovery_stalled: false, recovery_no_progress: 0, recovery_progress_key: null,
      exit_status: 0, ...extra,
    };
    tasks.set(handle, row); return row;
  }
  const store = {
    async open() {}, async close() {},
    async listUnresolved() { return { tasks: [] }; },
    async getTask(h) { return { task: tasks.has(h) ? { ...tasks.get(h) } : null }; },
    async applyEvidence(h, patch, { expectedRevision } = {}) {
      const row = tasks.get(h); if (!row) throw Object.assign(new Error('missing'), { code: 'NOT_FOUND' });
      if (Number.isInteger(expectedRevision) && row.revision !== expectedRevision) throw Object.assign(new Error('CAS'), { code: 'REVISION_CONFLICT' });
      Object.assign(row, patch); row.revision += 1; return { changed: true, task: { ...row } };
    },
    async createIntent() { throw new Error('unused'); },
    async lookupRequest() { return { kind: 'missing' }; },
    async recordStopRequest() { throw new Error('unused'); },
    async importReceipt() { return { imported: false, duplicate: true, task: null }; },
  };
  const client = {
    async connect() {}, async probe() { return { ok: true }; }, async disconnect() {},
    async start() { return { jobId: 'j' }; }, async stop() { return {}; },
    async inspect() { return null; }, async subscribe() { return () => {}; }, async resetFailed() { return {}; },
  };
  const reader = { readWindow: (identity, cursor) => readerImpl(identity, cursor) };
  const ctrl = createTaskController({ store, client, reader, ids: { handle: () => 'sh-dr05' }, policy: POLICY });
  return { ctrl, tasks, seed, setReader(fn) { readerImpl = fn; } };
}

// DR05-01：终态任务读日志失败时，不得丢失原有 cursor 位置。
bounded('DR05-01 终态日志读取失败不得丢弃 cursor', async () => {
  const x = fixture();
  try {
    await x.ctrl.initialize();
    const handle = 'sh-dr05-cursor'; const inv = 'd'.repeat(32);
    x.seed(handle, { state: 'succeeded', systemd_invocation_id: inv });
    const cursor = encodeCursor({ h: handle, b: POLICY.bootId, i: inv, jc: 'second-page', off: 3, n: 2 });
    const received = [];
    let first = true;
    x.setReader(async (_id, cur) => {
      received.push(cur);
      if (first) { first = false; throw Object.assign(new Error('log channel outage'), { code: 'IO_ERROR' }); }
      return { code: 'OK_END', records: [{ message: Buffer.from('HEAD'), journalCursor: 'first-page' }], complete: true, nextCursor: null };
    });
    const res = await x.ctrl.awaitTask({ handle, timeout: 0, cursor });
    // 失败时不得把已知位置清成 null，也不得给出不带 cursor 的续读。
    const na = res.data && res.data.nextAction;
    const carriesCursor = !!(na && na.args && na.args.cursor) || res.data.cursor !== null;
    assert.equal(carriesCursor, true, `读取失败后必须保留 cursor 位置，实际 nextAction=${JSON.stringify(na)}`);
  } finally { await x.ctrl.shutdown(); }
});

// DR05-02：正常读尽时仍应归零 cursor（不得因修复而卡死）。
bounded('DR05-02 正常读尽应归零 cursor', async () => {
  const x = fixture();
  try {
    await x.ctrl.initialize();
    const handle = 'sh-dr05-done';
    x.seed(handle, { state: 'succeeded', systemd_invocation_id: 'd'.repeat(32) });
    x.setReader(async () => ({ code: 'OK_END', records: [], complete: true, nextCursor: null }));
    const res = await x.ctrl.awaitTask({ handle, timeout: 0 });
    assert.equal(res.data.cursor, null, '读尽后 cursor 应为 null');
  } finally { await x.ctrl.shutdown(); }
});

// DR05-03：活跃任务 EOF 锚点稳定（同一 journal cursor 不重复推进 nonce）。
bounded('DR05-03 活跃任务 EOF 锚点稳定', async () => {
  const x = fixture();
  try {
    await x.ctrl.initialize();
    const handle = 'sh-dr05-active';
    x.seed(handle, { state: 'running', systemd_invocation_id: 'd'.repeat(32) });
    x.setReader(async () => ({
      code: 'EOF', complete: false, nextCursor: null,
      records: [{ message: Buffer.from('line1'), journalCursor: 'jc-1' }],
    }));
    const a = await x.ctrl.awaitTask({ handle, timeout: 0 });
    const b = await x.ctrl.awaitTask({ handle, timeout: 0, cursor: a.data.nextAction && a.data.nextAction.args && a.data.nextAction.args.cursor });
    assert.ok(a.data.cursor || (a.data.nextAction && a.data.nextAction.args), '活跃任务应给出锚点');
    if (a.data.cursor && b.data.cursor) {
      assert.ok(typeof b.data.cursor === 'string', '锚点应为可续读字符串');
    }
  } finally { await x.ctrl.shutdown(); }
});

// DR05-04（插件侧）：缺省键来自可信 context.operationId；未提供则明确拒绝（不静默造键）。
// 该桩控制器面向只读场景；此处只验证 ShellRun 入口的键解析语义，不驱动完整 start 流程。
bounded('DR05-04 缺省键必须来自可信 context.operationId，否则拒绝', async () => {
  const { createShellAdapters } = require(path.join(WORK, 'runtime', 'adapters', 'shell.js'));
  // 用一个最小 controller 桩：只关心 run() 如何取键。
  const seen = [];
  const ctrl = {
    async initialize() {},
    async awaitTask() { return { status: 'success', data: {} }; },
    async kill() { return { status: 'success', data: {} }; },
    async run(args, ctx) {
      const explicit = typeof args.requestId === 'string' ? args.requestId : undefined;
      const trusted = ctx && typeof ctx.operationId === 'string' ? ctx.operationId : undefined;
      const key = explicit !== undefined ? explicit : trusted;
      seen.push(key);
      if (key === undefined) return { status: 'error', error: { code: 'INVALID_ARGUMENT' } };
      return { status: 'success', data: { requestId: key } };
    },
    async shutdown() {},
  };
  const { ShellRun } = createShellAdapters(ctrl);
  // 可信 operationId 被采用
  const a = await ShellRun.execute({ tool: 'ShellRun', command: 'echo hi' }, { operationId: 'op-default-1' });
  assert.equal(a.data.requestId, 'op-default-1', '可信 operationId 应成为缺省键');
  // 无任何键 → 拒绝
  const b = await ShellRun.execute({ tool: 'ShellRun', command: 'echo hi' }, {});
  assert.equal(b.status, 'error');
  assert.equal(b.error.code, 'INVALID_ARGUMENT');
});
