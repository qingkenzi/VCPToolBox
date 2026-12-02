'use strict';
/**
 * tests/repair/DR01-contract.test.cjs — DR-01 单调预算与真实派发事实（DR01-01..DR01-06）。
 *
 * 层级：L2（真实 controller + 真实 systemd client wrapper + fake manager/store/reader）。
 * 不触真实 systemd / system bus。断言依据为修复方案 RE: D01、D02。
 *
 * 冻结纪律：本文件在实现修复前先写，针对当前候选应针对性失败；
 * 实现者不得修改本文件断言。审计探针中断言“Start=0 但 accepted”，
 * 那是缺陷复现器；此处断言的是修复后的目标合同。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const WORK = path.resolve(__dirname, '..', '..');
const { createTaskController } = require(path.join(WORK, 'runtime', 'tasks', 'controller.js'));
const { createSystemdClient } = require(path.join(WORK, 'runtime', 'tasks', 'systemd.js'));

const bounded = (name, fn, timeout = 8000) => test(name, { timeout }, fn);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const POLICY = {
  unitPrefix: 'vcp-dr01-', installId: 'inst-dr01', bootId: 'boot-dr01',
  helperPath: '/tmp/vcp-dr01-helper', helperReceiptDir: '/tmp/vcp-dr01-receipts',
  cwd: '/', defaultAwaitTimeoutS: 1, pollIntervalMs: 50, stopWaitMs: 10,
};

function fixture({ wrappedClient = false, subscribeMs = 0, startHangs = false, terminalSnapshot = null, clock = null, clientTimeoutMs = 60 } = {}) {
  const tasks = new Map(); const requests = new Map();
  const calls = { start: 0, stop: [], inspect: 0, reset: 0 };
  let sequence = 0; let snapshot = () => null;
  let resolveStart = null;
  function seed(handle, extra = {}) {
    const row = {
      handle, unit: `${POLICY.unitPrefix}${handle.slice(3)}.service`,
      install_id: POLICY.installId, boot_id: POLICY.bootId, revision: 0, created_at: 1,
      command: 'FAKE_ONLY', cwd: '/', state: 'running', start_attempted: true, start_outcome: 'accepted',
      termination: 'not_requested', stop_requested_at: null, stop_request_id: null, stop_dispatch_state: 'not_sent',
      systemd_invocation_id: null, receipt_digest: null, service_result: null, exit_kind: null, exit_status: null,
      cause: null, recovery_stalled: false, recovery_no_progress: 0, recovery_progress_key: null, ...extra,
    };
    tasks.set(handle, row); return row;
  }
  const store = {
    async open() {}, async close() {},
    async listUnresolved() { return { tasks: [] }; },
    async getTask(h) { return { task: tasks.has(h) ? { ...tasks.get(h) } : null }; },
    async lookupRequest(r) { const x = requests.get(r); if (!x) return { kind: 'missing' }; return { kind: 'found', handle: x.handle }; },
    async createIntent(task) {
      const old = requests.get(task.request_id);
      if (old) { assert.equal(old.fingerprint, task.request_fingerprint); return { created: false, task: { ...tasks.get(old.handle) } }; }
      const row = seed(task.handle, { ...task, start_attempted: false, start_outcome: 'not_sent' });
      requests.set(task.request_id, { handle: task.handle, fingerprint: task.request_fingerprint });
      return { created: true, task: { ...row } };
    },
    async applyEvidence(h, patch, { expectedRevision } = {}) {
      const row = tasks.get(h); if (!row) throw Object.assign(new Error('missing'), { code: 'NOT_FOUND' });
      if (Number.isInteger(expectedRevision) && row.revision !== expectedRevision) throw Object.assign(new Error('CAS'), { code: 'REVISION_CONFLICT' });
      Object.assign(row, patch); row.revision += 1; return { changed: true, task: { ...row } };
    },
    async markStartAttempted(h, o) { return store.applyEvidence(h, { state: o.state, start_attempted: true, started_at: o.startedAt }, { expectedRevision: o.expectedRevision }); },
    async recordStartOutcome(h, o) { return store.applyEvidence(h, { ...o.patch, state: o.state, start_outcome: o.startOutcome, uncertainty_reason: o.uncertaintyReason ?? null }, { expectedRevision: o.expectedRevision }); },
    async recordStopRequest(h, o) { return store.applyEvidence(h, { ...o.patch, stop_requested_at: o.at, stop_request_id: o.stopRequestId, termination: 'requested' }, { expectedRevision: o.expectedRevision }); },
    async importReceipt() { return { imported: false, duplicate: true, task: null }; },
  };
  const manager = {
    async start() { calls.start += 1; if (startHangs) return new Promise((res) => { resolveStart = res; }); return { jobId: 'fake-job' }; },
    async stopUnit(identity) { calls.stop.push({ ...identity }); return { jobObjectPath: 'fake-stop' }; },
    async inspect(identity) { calls.inspect += 1; return snapshot(identity); },
    async subscribe() { if (subscribeMs) await sleep(subscribeMs); return () => {}; },
    async resetFailedUnit() { calls.reset += 1; return {}; },
  };
  const client = wrappedClient
    ? createSystemdClient({ connectFactory: async () => ({ manager, bus: { disconnect() {} } }), probeFactory: async () => ({ ok: true }), timeoutMs: clientTimeoutMs })
    : {
      async connect() {}, async probe() { return { ok: true }; }, async disconnect() {},
      start: manager.start, stop: manager.stopUnit, inspect: manager.inspect, subscribe: manager.subscribe, resetFailed: manager.resetFailedUnit,
    };
  const reader = { async readWindow() { return { code: 'OK_END', records: [], complete: true, nextCursor: null }; } };
  const ctrl = createTaskController({ store, client, reader, ids: { handle: () => `sh-dr01-${++sequence}` }, policy: POLICY, ...(clock ? { clock } : {}) });
  return { ctrl, tasks, calls, seed, reader, setSnapshot(fn) { snapshot = fn; }, releaseStart: () => resolveStart && resolveStart({ jobId: 'late-job' }) };
}

// DR01-01：软期限在订阅期间耗尽 → Start 实际 0 次，账本不得 accepted/running，结果不得 submitted。
bounded('DR01-01 软期限耗尽后的未发送 Start 不得记为 accepted/running/submitted', async () => {
  // 客户端硬超时必须大于订阅耗时，才能让“订阅迟到 + soft 已过期”这一路径真正发生。
  const x = fixture({ wrappedClient: true, subscribeMs: 150, clientTimeoutMs: 5000 });
  try {
    await x.ctrl.initialize();
    const r = await x.ctrl.run({ command: 'FAKE_ONLY', requestId: 'deadline-run', background: true }, { deadlineMonotonicMs: performance.now() + 2100 });
    const handle = r.data && r.data.handle;
    assert.equal(x.calls.start, 0, '物理 Start 必须为 0 次');
    if (handle && x.tasks.get(handle)) {
      const row = x.tasks.get(handle);
      assert.notEqual(row.start_outcome, 'accepted', '未发送不得记 accepted');
      assert.notEqual(row.state, 'running', '未发送不得记 running');
    }
    assert.notEqual(r.data && r.data.commitState, 'submitted', '未发送不得声称已提交');
  } finally { await x.ctrl.shutdown(); }
});

// DR01-02：软期限耗尽后的未发送 Stop 不得写入 acknowledged/ack 时间。
bounded('DR01-02 未能发送的 Stop 不得写入 acknowledged 与 ack 身份', async () => {
  const x = fixture({ wrappedClient: true });
  try {
    await x.ctrl.initialize();
    const handle = 'sh-dr01-stop';
    x.seed(handle, { state: 'running', systemd_invocation_id: 'a'.repeat(32) });
    await x.ctrl.kill({ handle }, { deadlineMonotonicMs: performance.now() + 100 });
    assert.equal(x.calls.stop.length, 0, '物理 Stop 必须为 0 次');
    const row = x.tasks.get(handle);
    assert.notEqual(row.stop_dispatch_state, 'acknowledged', '未发送不得记 acknowledged');
    assert.ok(!row.stop_ack_at, '未发送不得写 ack 时间');
  } finally { await x.ctrl.shutdown(); }
});

// DR01-03：真正进入发送后才超时 → uncertain，且迟到回包不触发第二次派发。
bounded('DR01-03 已进入发送后超时 → uncertain；迟到回包不触发第二次 Start', async () => {
  const x = fixture({ wrappedClient: true, startHangs: true });
  try {
    await x.ctrl.initialize();
    // 宿主窗口足够大：Start 一定进入物理发送，再由 systemd client 自身 60ms 硬超时命中。
    const r = await x.ctrl.run({ command: 'FAKE_ONLY', requestId: 'hang-run', background: true }, { deadlineMonotonicMs: performance.now() + 60000 });
    const handle = r.data && r.data.handle;
    assert.equal(x.calls.start, 1, 'Start 物理调用应为 1 次（已进入发送）');
    assert.notEqual(r.status, 'success', '发送回包不确定不得冒充成功');
    if (handle && x.tasks.get(handle)) {
      assert.equal(x.tasks.get(handle).start_outcome, 'uncertain', '回包不确定必须记 uncertain');
      assert.equal(x.tasks.get(handle).state, 'unknown', '回包不确定必须记 unknown');
    }
    x.releaseStart();
    await sleep(50);
    assert.equal(x.calls.start, 1, '迟到回包不得触发第二次 Start');
  } finally { await x.ctrl.shutdown(); }
});

// DR01-04：任务在等待窗口内终结 → 一次 Run 交付终态，不因时钟混用提前 timeout。
bounded('DR01-04 等待窗口内终结的任务一次 Run 交付终态（不得误报 timeout）', async () => {
  const x = fixture({ terminalSnapshot: true });
  x.setSnapshot((id) => ({ unit: id.unit, invocationId: 'b'.repeat(32), loadState: 'loaded', activeState: 'failed', result: 'exit-code', execMainCode: 0, execMainStatus: 0 }));
  try {
    await x.ctrl.initialize();
    const t0 = performance.now();
    const r = await x.ctrl.run({ command: 'FAKE_ONLY', requestId: 'short-run', timeout: 1 });
    const elapsed = performance.now() - t0;
    assert.notEqual(r.meta.partialReason, 'timeout', '任务已终态不得再报 timeout');
    assert.ok(elapsed < 900, `应在等待窗口内返回终态，实际 ${Math.round(elapsed)}ms`);
  } finally { await x.ctrl.shutdown(); }
});

// DR01-05：Await 等待时长受剩余软预算约束，不越界。
bounded('DR01-05 Await 等待不超过剩余软预算', async () => {
  const x = fixture();
  try {
    await x.ctrl.initialize();
    const handle = 'sh-dr01-await';
    x.seed(handle, { state: 'running' });
    const t0 = performance.now();
    await x.ctrl.awaitTask({ handle, timeout: 5 }, { deadlineMonotonicMs: performance.now() + 300 });
    const elapsed = performance.now() - t0;
    assert.ok(elapsed < 1200, `Await 不应越过剩余软预算，实际 ${Math.round(elapsed)}ms`);
  } finally { await x.ctrl.shutdown(); }
});

// DR01-06：墙钟大幅前跳/后跳不影响等待判定；timeout=0/background 不被误拒。
bounded('DR01-06 墙钟跳变不影响等待判定；background 不被误拒', async () => {
  // 注入剧烈跳变的墙钟：若实现错误地用墙钟做等待判定，会立即误判过期。
  let wall = 1000;
  const x = fixture({ clock: () => { wall += 999999999; return wall; } });
  try {
    await x.ctrl.initialize();
    const r = await x.ctrl.run(
      { command: 'FAKE_ONLY', requestId: 'wall-run', background: true, timeout: 0 },
      { deadlineMonotonicMs: performance.now() + 60000 },
    );
    assert.equal(r.status, 'success', 'background + timeout=0 不得被误拒');
    assert.equal(x.calls.start, 1, 'background 也必须物理 Start 一次');
  } finally { await x.ctrl.shutdown(); }
});
