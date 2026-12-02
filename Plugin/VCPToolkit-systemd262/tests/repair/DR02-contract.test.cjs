'use strict';
/**
 * tests/repair/DR02-contract.test.cjs — DR-02 身份门禁与观察/清理生命周期（DR02-01..DR02-07）。
 *
 * 层级：L2（真实 controller + fake manager/store/reader；watch-loop 真实实例）。
 * 不触真实 systemd / system bus。断言依据为修复方案 RE: D03、D07。
 * 冻结纪律：本文件在实现修复前先写，针对当前候选应针对性失败。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const WORK = path.resolve(__dirname, '..', '..');
const { createTaskController } = require(path.join(WORK, 'runtime', 'tasks', 'controller.js'));
const { createWatchLoop } = require(path.join(WORK, 'runtime', 'tasks', 'watch-loop.js'));

const bounded = (name, fn, timeout = 8000) => test(name, { timeout }, fn);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const POLICY = {
  unitPrefix: 'vcp-dr02-', installId: 'inst-dr02', bootId: 'boot-dr02',
  helperPath: '/tmp/vcp-dr02-helper', helperReceiptDir: '/tmp/vcp-dr02-receipts',
  cwd: '/', defaultAwaitTimeoutS: 1, pollIntervalMs: 50, stopWaitMs: 10,
};

function fixture() {
  const tasks = new Map(); const requests = new Map();
  const calls = { start: 0, stop: [], inspect: 0, reset: 0 };
  let sequence = 0; let snapshot = () => null;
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
      if (old) return { created: false, task: { ...tasks.get(old.handle) } };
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
    async start() { calls.start += 1; return { jobId: 'fake-job' }; },
    async stopUnit(identity) { calls.stop.push({ ...identity }); return { jobObjectPath: 'fake-stop' }; },
    async inspect(identity) { calls.inspect += 1; return snapshot(identity); },
    async subscribe() { return () => {}; },
    async resetFailedUnit() { calls.reset += 1; return {}; },
  };
  const client = {
    async connect() {}, async probe() { return { ok: true }; }, async disconnect() {},
    start: manager.start, stop: manager.stopUnit, inspect: manager.inspect, subscribe: manager.subscribe, resetFailed: manager.resetFailedUnit,
  };
  const reader = { async readWindow() { return { code: 'OK_END', records: [], complete: true, nextCursor: null }; } };
  const ctrl = createTaskController({ store, client, reader, ids: { handle: () => `sh-dr02-${++sequence}` }, policy: POLICY });
  return { ctrl, tasks, calls, seed, setSnapshot(fn) { snapshot = fn; } };
}

// DR02-01：已确认 invocation 不匹配后再 Kill → Stop=0、不写新 ack。
bounded('DR02-01 identity_mismatch 后 Kill 不得发送 Stop、不得写 ack', async () => {
  const x = fixture();
  try {
    await x.ctrl.initialize();
    const handle = 'sh-dr02-ident'; const oldInv = 'a'.repeat(32); const newInv = 'b'.repeat(32);
    x.seed(handle, { systemd_invocation_id: oldInv });
    x.setSnapshot((id) => ({ unit: id.unit, invocationId: newInv, loadState: 'loaded', activeState: 'active', result: 'success' }));
    await x.ctrl.awaitTask({ handle, timeout: 0 });
    assert.equal(x.tasks.get(handle).cause, 'identity_mismatch', '前置：应先标记身份失配');
    const stopBefore = x.calls.stop.length;
    const res = await x.ctrl.kill({ handle });
    assert.equal(x.calls.stop.length, stopBefore, '身份失配后不得发送 StopUnit');
    const row = x.tasks.get(handle);
    assert.notEqual(row.stop_dispatch_state, 'acknowledged', '不得写 acknowledged');
    assert.ok(!row.stop_ack_at, '不得写 ack 时间');
    assert.ok(res && res.data && res.data.nextAction && res.data.nextAction.kind === 'needs_operator',
      '应返回停止自动动作、交人工的指令');
  } finally { await x.ctrl.shutdown(); }
});

// DR02-02：合法同身份 Kill 仍正常；已终态幂等不 Stop。
bounded('DR02-02 同身份 Kill 正常发送一次；已终态不 Stop', async () => {
  const x = fixture();
  try {
    await x.ctrl.initialize();
    const handle = 'sh-dr02-ok'; const inv = 'c'.repeat(32);
    x.seed(handle, { systemd_invocation_id: inv });
    x.setSnapshot((id) => ({ unit: id.unit, invocationId: inv, loadState: 'loaded', activeState: 'active', result: 'success' }));
    const stopBefore = x.calls.stop.length;
    await x.ctrl.kill({ handle });
    assert.equal(x.calls.stop.length, stopBefore + 1, '同身份 Kill 应发送一次 StopUnit');

    const done = 'sh-dr02-done';
    x.seed(done, { state: 'succeeded', systemd_invocation_id: inv });
    const stopBefore2 = x.calls.stop.length;
    await x.ctrl.kill({ handle: done });
    assert.equal(x.calls.stop.length, stopBefore2, '已终态不得再 Stop');
  } finally { await x.ctrl.shutdown(); }
});

// DR02-03：任务终态后观察注册应退出（不能持续观察已完成任务）。
bounded('DR02-03 任务终态后观察注册退出', async () => {
  const x = fixture();
  try {
    await x.ctrl.initialize();
    const r = await x.ctrl.run({ command: 'FAKE_ONLY', requestId: 'term-watch', background: true });
    const handle = r.data.handle;
    x.setSnapshot((id) => ({ unit: id.unit, invocationId: 'd'.repeat(32), loadState: 'loaded', activeState: 'failed', result: 'exit-code', execMainCode: 1, execMainStatus: 1 }));
    await sleep(900);
    assert.equal(x.tasks.get(handle).state, 'failed', '前置：任务应已达终态');
    const stats = x.ctrl.getWatchStats();
    assert.equal(stats.registered, 0, `终态任务不得继续注册观察，实际 registered=${stats.registered}`);
  } finally { await x.ctrl.shutdown(); }
});

// DR02-04：终态清理有界，不得随时间无限重复 reset。
bounded('DR02-04 终态清理有界：reset 次数收敛，不持续增长', async () => {
  const x = fixture();
  try {
    await x.ctrl.initialize();
    const r = await x.ctrl.run({ command: 'FAKE_ONLY', requestId: 'term-clean', background: true });
    const handle = r.data.handle;
    x.setSnapshot((id) => ({ unit: id.unit, invocationId: 'e'.repeat(32), loadState: 'loaded', activeState: 'failed', result: 'exit-code', execMainCode: 1, execMainStatus: 1 }));
    await sleep(900);
    const first = x.calls.reset;
    await sleep(900);
    const second = x.calls.reset;
    assert.ok(first >= 1, '终态后应至少清理一次');
    assert.equal(second, first, `已确认终态的清理不得持续重复，${first} -> ${second}`);
  } finally { await x.ctrl.shutdown(); }
});

// DR02-05：watch-loop maxPending 必须在注册时有界。
bounded('DR02-05 watch-loop maxPending 约束注册数', async () => {
  const loop = createWatchLoop({ observe: async () => {}, maxPending: 1 });
  loop.watchHandle('h-one');
  loop.watchHandle('h-two');
  const stats = loop.getStats();
  assert.equal(stats.registered, 1, `maxPending=1 时不得注册 2 个 handle，实际 ${stats.registered}`);
  loop.beginWatchShutdown();
  await loop.drainWatchWork();
});

// DR02-06：stopWatching 后迟到事件不得复活观察。
bounded('DR02-06 stopWatching 后不得复活观察', async () => {
  let events = [];
  const loop = createWatchLoop({ observe: async (h) => { events.push(h); }, maxPending: 8 });
  loop.watchHandle('h-a');
  loop.stopWatching('h-a');
  loop.requestObservation('h-a');
  assert.equal(loop.getStats().registered, 0, 'stopWatching 后不得因请求观察而复活');
  loop.beginWatchShutdown();
  await loop.drainWatchWork();
});

// DR02-07：终态后身份改变，清理不得 Reset 新 invocation。
bounded('DR02-07 终态后身份改变不得 Reset 当前 unit', async () => {
  const x = fixture();
  try {
    await x.ctrl.initialize();
    const handle = 'sh-dr02-reset'; const inv = 'f'.repeat(32);
    x.seed(handle, { state: 'failed', systemd_invocation_id: inv, cause: 'identity_mismatch' });
    x.setSnapshot((id) => ({ unit: id.unit, invocationId: '9'.repeat(32), loadState: 'loaded', activeState: 'active', result: 'success' }));
    const before = x.calls.reset;
    await x.ctrl.awaitTask({ handle, timeout: 0 });
    await sleep(700);
    assert.equal(x.calls.reset, before, '身份已失配的 unit 不得被 Reset');
  } finally { await x.ctrl.shutdown(); }
});
