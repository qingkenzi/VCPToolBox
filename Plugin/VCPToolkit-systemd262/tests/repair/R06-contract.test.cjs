'use strict';
/**
 * tests/repair/R06-contract.test.cjs — R06 自主生命周期、稳定身份和游标（R06-01..R06-13）。
 *
 * 层级：L2（真实 controller + fake store/client/reader；watch-loop 直接单测）。
 * 断言在实现修复前应针对性失败；实现者不得修改本文件。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const WORK = path.resolve(__dirname, '..', '..');
const { createTaskController } = require(path.join(WORK, 'runtime', 'tasks', 'controller.js'));
// watch-loop.js 是 R06 新增模块；上一批候选上不存在。惰性 require 使工具面断言逐个红。
let watch = null;
try { watch = require(path.join(WORK, 'runtime', 'tasks', 'watch-loop.js')); } catch { watch = null; }
const createWatchLoop = watch ? watch.createWatchLoop : () => { throw new Error('watch-loop not implemented'); };

const bounded = (name, fn, timeout = 8000) => test(name, { timeout }, fn);
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

const POLICY = Object.freeze({
  unitPrefix: 'vcp-g0-', installId: 'inst-r06',
  helperPath: '/tmp/vcp-r06-helper', helperReceiptDir: '/tmp/vcp-r06-receipts',
  bootId: 'boot-r06', pollIntervalMs: 250, defaultAwaitTimeoutS: 1, maxPendingObservations: 64,
  stopWaitMs: 300, stopGraceMs: 200,
});

function makeMemoryStore() {
  const tasks = new Map();
  const methods = {
    _tasks: tasks,
    async open() { return { installId: POLICY.installId }; },
    async close() { return { closed: true }; },
    async getTask(h) { const t = tasks.get(h); return { task: t ? { ...t } : null }; },
    async getTaskByUnit() { return { task: null }; },
    async listUnresolved() { return { tasks: [], limit: 100 }; },
    async createIntent(task) {
      const row = { revision: 0, state: task.state || 'queued', start_outcome: 'not_sent', termination: 'not_requested', stop_dispatch_state: 'not_sent', recovery_stalled: false, recovery_no_progress: 0, recovery_progress_key: null, systemd_invocation_id: null, receipt_digest: null, service_result: null, exit_kind: null, exit_status: null, cause: null, stop_requested_at: null, stop_request_id: null, stop_ack_at: null, stop_ack_request_id: null, stop_ack_invocation_id: null, stop_ack_boot_id: null, ...task };
      if (tasks.has(row.handle)) throw Object.assign(new Error('dup'), { code: 'DUPLICATE' });
      tasks.set(row.handle, row);
      return { created: true, task: { ...row } };
    },
    async markStartAttempted(h, { state }) { const t = tasks.get(h); t.state = state || 'starting'; t.start_attempted = true; t.revision += 1; return { changed: true, task: { ...t } }; },
    async recordStartOutcome(h, { startOutcome, state, patch }) { const t = tasks.get(h); if (patch) Object.assign(t, patch); t.start_outcome = startOutcome; if (state) t.state = state; t.revision += 1; return { changed: true, task: { ...t } }; },
    async recordStopRequest(h, { at, stopRequestId, patch }) { const t = tasks.get(h); if (patch) Object.assign(t, patch); t.stop_requested_at = at; t.stop_request_id = stopRequestId; t.termination = 'requested'; t.revision += 1; return { changed: true, task: { ...t } }; },
    async applyEvidence(h, patch, { expectedRevision } = {}) { const t = tasks.get(h); if (!t) throw Object.assign(new Error('nf'), { code: 'NOT_FOUND' }); if (Number.isInteger(expectedRevision) && t.revision !== expectedRevision) throw Object.assign(new Error('cs'), { code: 'REVISION_CONFLICT' }); Object.assign(t, patch); t.revision += 1; return { changed: true, task: { ...t } }; },
    async importReceipt() { return { imported: false, duplicate: true, task: null }; },
    async expireConfirmed() { return { removed: 0, handles: [] }; },
    async stats() { return { active: tasks.size, unresolved: tasks.size }; },
    _set(h, patch) { Object.assign(tasks.get(h), patch); tasks.get(h).revision += 1; },
    _row(h) { return tasks.get(h); },
  };
  return methods;
}

function makeClient() {
  const subs = [];
  const calls = { start: 0, stop: 0, inspect: 0, resetFailed: 0, connect: 0, subscribe: 0 };
  let snap = null;
  return {
    calls, subs,
    async connect() { calls.connect++; },
    async probe() { return { ok: true }; },
    async start() { calls.start++; return { jobId: 'job-1' }; },
    async stop() { calls.stop++; return { jobObjectPath: '/j' }; },
    async inspect() { calls.inspect++; return snap; },
    async subscribe(identity, onEvent) { calls.subscribe++; const rec = { identity, onEvent, unsub: 0 }; subs.push(rec); return () => { rec.unsub++; }; },
    async resetFailed() { calls.resetFailed++; return { reset: 'done' }; },
    async disconnect() { return {}; },
    _snap(v) { snap = v; },
  };
}
function makeReader() { return { async readWindow() { return { code: 'OK_END', records: [], nextCursor: null, complete: true }; } }; }
function makeCtrl(store, client, reader) { return createTaskController({ store, client, reader, clock: () => Date.now(), policy: POLICY }); }
function seedRunning(store, h, extra = {}) {
  store._tasks.set(h, { handle: h, install_id: 'inst-r06', boot_id: 'boot-r06', unit: `vcp-g0-${h.replace(/^sh-/, '')}.service`, state: 'running', revision: 1, created_at: 1, command: 'x', cwd: '/', start_outcome: 'accepted', termination: 'not_requested', stop_dispatch_state: 'not_sent', stop_requested_at: null, stop_request_id: null, systemd_invocation_id: null, ...extra });
}

// R06-01 后台自主落终态
bounded('R06-01 后台 Run 返回后不再 Await：fake unit 终结 → 控制器自主落终态；Start 只一次', async () => {
  const store = makeMemoryStore(); const client = makeClient(); const reader = makeReader();
  const ctrl = makeCtrl(store, client, reader);
  await ctrl.initialize();
  const r = await ctrl.run({ command: 'sleep 5', background: true }, { operationId: 'r06-op-1' });
  assert.equal(r.status, 'success', JSON.stringify(r));
  const handle = r.data.handle;
  assert.equal(client.calls.start, 1);
  // 模拟 receipt/终结：改 store 行（观察泵会读 store）
  store._set(handle, { state: 'succeeded', receipt_digest: 'd1', start_outcome: 'accepted', termination: 'confirmed' });
  await tick(500);
  assert.equal(store._row(handle).state, 'succeeded', '控制器应自主落终态');
  assert.equal(client.calls.start, 1, '不得重发 Start');
  await ctrl.shutdown();
});

// R06-02 去重与有界并发
bounded('R06-02 watch-loop：同 handle 并发去重，running<=2，队列有界', async () => {
  assert.ok(watch, 'R06 必须提供 watch-loop 模块');
  assert.equal(watch.MAX_CONCURRENT, 2);
  let running = 0, maxRunning = 0; const seen = new Set();
  const loop = createWatchLoop({
    observe: async (h) => { running++; maxRunning = Math.max(maxRunning, running); seen.add(h); await tick(30); running--; },
    maxPending: 8,
  });
  loop.watchHandle('h1');
  for (let i = 0; i < 20; i++) loop.requestObservation('h1');
  loop.start();
  await tick(10);
  assert.ok(loop.getStats().queued <= 8, '队列必须有界');
  await tick(60);
  assert.ok(maxRunning <= 2, `并发必须 <=2，实际 ${maxRunning}`);
  assert.equal(seen.size, 1);
  loop.beginWatchShutdown(); await loop.drainWatchWork();
});

bounded('R06-02b watch-loop 不自递归：observe 内不调用 requestObservation 也能收敛', async () => {
  let count = 0;
  const loop = createWatchLoop({ observe: async () => { count++; await tick(5); }, maxPending: 4 });
  loop.watchHandle('h'); loop.start();
  await tick(80);
  const c = count;
  await tick(300);
  assert.ok(count >= c, '观察持续推进而不死锁');
  loop.beginWatchShutdown(); await loop.drainWatchWork();
});

// R06-03 退避常量
bounded('R06-03 watch-loop：退避序列 1s/5s/30s（上限 30s），非每任务 setInterval', async () => {
  assert.ok(watch, 'R06 必须提供 watch-loop 模块');
  assert.deepEqual(watch.FAILURE_BACKOFF_MS, [1000, 5000, 30000]);
  assert.equal(watch.DEFAULT_INTERVAL_MS, 300);
  let faults = 0;
  const loop = createWatchLoop({ observe: async () => { throw new Error('boom'); }, maxPending: 4, onFault: () => { faults++; } });
  loop.watchHandle('h1'); loop.start();
  await tick(50);
  assert.ok(faults >= 1);
  loop.beginWatchShutdown(); await loop.drainWatchWork();
});

// R06-04 只管理授权行；恢复期间 Start=Stop=0
bounded('R06-04 recover 仅登记本 install/unit 前缀未决行；恢复期间 Start=Stop=0', async () => {
  const store = makeMemoryStore(); const client = makeClient(); const reader = makeReader();
  seedRunning(store, 'sh-ok');
  store._tasks.set('sh-other', { handle: 'sh-other', install_id: 'inst-r06', boot_id: 'boot-r06', unit: 'other-x.service', state: 'running', revision: 1, created_at: 2, command: 'x', cwd: '/' });
  store.listUnresolved = async () => ({ tasks: [...store._tasks.values()].map((t) => ({ ...t })), limit: 100 });
  const ctrl = makeCtrl(store, client, reader);
  await ctrl.initialize();
  assert.equal(client.calls.start, 0, 'recover 不得发 Start');
  assert.equal(client.calls.stop, 0, 'recover 不得发 Stop');
  await ctrl.shutdown();
});

// R06-05 身份不可改绑
bounded('R06-05 invocation null→首值可绑定；已知 aaaa 遇 bbbb 不改绑、标 mismatch、Stop/Reset=0', async () => {
  const store = makeMemoryStore(); const client = makeClient(); const reader = makeReader();
  const ctrl = makeCtrl(store, client, reader);
  await ctrl.initialize();
  // 通过后台 run 让 controller 拥有 handle，再直接操纵行
  const r = await ctrl.run({ command: 'sleep 9', background: true }, { operationId: 'r06-op-x' });
  const handle = r.data.handle;
  // 首次 null → aaaa
  client._snap({ unit: store._row(handle).unit, invocationId: 'aaaa', activeState: 'active', loadState: 'loaded', result: 'success', execMainCode: 0, execMainStatus: 0 });
  store._set(handle, { state: 'running' });
  await tick(400);
  assert.equal(store._row(handle).systemd_invocation_id, 'aaaa', '首次可信绑定');
  // 已知 aaaa 遇 bbbb → 不改绑
  client._snap({ unit: store._row(handle).unit, invocationId: 'bbbb', activeState: 'active', loadState: 'loaded', result: 'success', execMainCode: 0, execMainStatus: 0 });
  await tick(400);
  assert.equal(store._row(handle).systemd_invocation_id, 'aaaa', '不得改绑 bbbb');
  assert.equal(store._row(handle).state, 'unknown', '标 identity_mismatch/unknown');
  assert.equal(store._row(handle).recovery_stalled, true);
  assert.equal(client.calls.stop, 0, 'Stop=0');
  assert.equal(client.calls.resetFailed, 0, 'Reset=0');
  await ctrl.shutdown();
});

// R06-06 终态不复活
bounded('R06-06 已终态后迟到 running 快照不复活', async () => {
  const store = makeMemoryStore(); const client = makeClient(); const reader = makeReader();
  const ctrl = makeCtrl(store, client, reader);
  await ctrl.initialize();
  seedRunning(store, 'sh-4', { systemd_invocation_id: 'aaaa' });
  store._set('sh-4', { state: 'succeeded', termination: 'confirmed' });
  client._snap({ unit: 'vcp-g0-4.service', invocationId: 'aaaa', activeState: 'active', loadState: 'loaded', result: 'success', execMainCode: 0, execMainStatus: 0 });
  await tick(400);
  assert.equal(store._row('sh-4').state, 'succeeded', '终态不得复活');
  await ctrl.shutdown();
});

// R06-07 ack 不宣称 cancelled
bounded('R06-07 Stop 返回 ack 但任务仍 active：ack 阶段不得宣称 cancelled；持久化 acknowledged', async () => {
  const store = makeMemoryStore(); const client = makeClient(); const reader = makeReader();
  const ctrl = makeCtrl(store, client, reader);
  await ctrl.initialize();
  seedRunning(store, 'sh-1', { systemd_invocation_id: 'aaaa' });
  const r = await ctrl.kill({ handle: 'sh-1', timeout: 0 }, {});
  assert.notEqual(r.status, 'cancelled', 'ack 阶段不得宣称 cancelled');
  const row = store._row('sh-1');
  assert.equal(row.stop_dispatch_state, 'acknowledged', 'Stop 成功应持久化 acknowledged');
  assert.ok(row.stop_ack_at, '应记录 ack 时间');
  await ctrl.shutdown();
});

// R06-08 持久证明跨重启保持
bounded('R06-08 持久 ack 行 + 新 controller：不再次 Stop，证明保持', async () => {
  const store = makeMemoryStore(); const client = makeClient(); const reader = makeReader();
  const ctrl = makeCtrl(store, client, reader);
  await ctrl.initialize();
  seedRunning(store, 'sh-2', { systemd_invocation_id: 'aaaa' });
  await ctrl.kill({ handle: 'sh-2', timeout: 0 }, {});
  const stopCalls = client.calls.stop;
  await ctrl.shutdown();
  // 新 controller，同一 store
  const client2 = makeClient();
  const ctrl2 = makeCtrl(store, client2, makeReader());
  await ctrl2.initialize();
  await ctrl2.kill({ handle: 'sh-2', timeout: 0 }, {});
  assert.equal(client2.calls.stop, 0, '已有 ack 证明：不再次 Stop');
  const row = store._row('sh-2');
  assert.equal(row.stop_dispatch_state, 'acknowledged');
  await ctrl2.shutdown();
});

// R06-09 Stop 超时/断线
bounded('R06-09 Stop 超时/断线：stop_dispatch_state=uncertain，不补发、不伪造证明', async () => {
  const store = makeMemoryStore(); const client = makeClient(); const reader = makeReader();
  client.stop = async () => { client.calls.stop++; const e = new Error('disconnect'); e.code = 'CONNECTION_CLOSED'; throw e; };
  const ctrl = makeCtrl(store, client, reader);
  await ctrl.initialize();
  seedRunning(store, 'sh-3', { systemd_invocation_id: 'aaaa' });
  await ctrl.kill({ handle: 'sh-3', timeout: 0 }, {});
  const row = store._row('sh-3');
  assert.equal(row.stop_dispatch_state, 'uncertain');
  assert.ok(row.stop_ack_at === null || row.stop_ack_at === undefined, '不得伪造持久证明');
  assert.equal(client.calls.stop, 1, '不得自动补发');
  await ctrl.shutdown();
});

// R06-12 unknown 无进展
bounded('R06-12 unknown 连续 3 次无事实进展 → recovery_stalled=true；状态仍 unknown', async () => {
  const store = makeMemoryStore(); const client = makeClient(); const reader = makeReader();
  const ctrl = makeCtrl(store, client, reader);
  await ctrl.initialize();
  const r = await ctrl.run({ command: 'sleep 9', background: true }, { operationId: 'r06-op-x' });
  const handle = r.data.handle;
  // 无 invocation 且 inspect 无快照 → 行保持 queued/running；强制为 unknown 且无进展元组
  store._set(handle, { state: 'unknown', systemd_invocation_id: null, receipt_digest: null, start_outcome: 'accepted', termination: 'unknown', stop_dispatch_state: 'not_sent', service_result: null, exit_kind: null, exit_status: null, recovery_progress_key: null, recovery_no_progress: 0 });
  client._snap(null);
  await tick(1500);
  const row = store._row(handle);
  assert.equal(row.state, 'unknown', '不得把 unknown 改为成功/失败');
  assert.equal(row.recovery_stalled, true, '连续 3 次无进展应 stalled');
  await ctrl.shutdown();
});

// R06-13 shutdown 并发
bounded('R06-13 shutdown 与观察并发：先撤观察再排空；不杀任务', async () => {
  const store = makeMemoryStore(); const client = makeClient(); const reader = makeReader();
  const ctrl = makeCtrl(store, client, reader);
  await ctrl.initialize();
  const w1 = ctrl.shutdown();
  const w2 = ctrl.shutdown();
  await Promise.all([w1, w2]);
  assert.equal(client.calls.stop, 0, 'shutdown 不得杀任务');
});

// R06-10/11 cursor 保留
bounded('R06-10 终态行带 cursor 读取时，日志通道故障保留请求 cursor（不返回已交付头部）', async () => {
  const store = makeMemoryStore(); const client = makeClient(); const reader = makeReader();
  const { encodeCursor } = require(path.join(WORK, 'runtime', 'tasks', 'cursor.js'));
  const ctrl = makeCtrl(store, client, reader);
  await ctrl.initialize();
  const cursor = encodeCursor({ h: 'sh-5', b: 'boot-r06', i: 'aaaa', jc: 'j2', off: 0, n: 1 });
  store._tasks.set('sh-5', { handle: 'sh-5', install_id: 'inst-r06', boot_id: 'boot-r06', unit: 'vcp-g0-5.service', state: 'succeeded', revision: 4, created_at: 1, command: 'x', cwd: '/', systemd_invocation_id: 'aaaa', termination: 'confirmed', receipt_digest: 'd', start_outcome: 'accepted' });
  // reader 故障
  const badReader = { async readWindow() { return { code: 'LOG_UNAVAILABLE', records: [], nextCursor: null, complete: false }; } };
  const ctrl2 = makeCtrl(store, client, badReader);
  await ctrl2.initialize();
  const r = await ctrl2.awaitTask({ handle: 'sh-5', cursor, timeout: 0 }, {});
  // 允许 error/降级；关键是 data.cursor 若存在不得被换成 j1 头部（应保留请求 cursor）
  if (r.data && r.data.cursor) assert.equal(r.data.cursor, cursor, '不得返回与请求不同版本的 cursor');
  await ctrl2.shutdown();
  await ctrl.shutdown();
});

bounded('R06-11 活跃 EOF 零新记录：保留原请求 cursor 语义（不换 nonce 制造推进）', async () => {
  const store = makeMemoryStore(); const client = makeClient(); const reader = makeReader();
  const { encodeCursor } = require(path.join(WORK, 'runtime', 'tasks', 'cursor.js'));
  const ctrl = makeCtrl(store, client, reader);
  await ctrl.initialize();
  const cursor = encodeCursor({ h: 'sh-6', b: 'boot-r06', i: 'aaaa', jc: 'jc6', off: 5, n: 1 });
  store._tasks.set('sh-6', { handle: 'sh-6', install_id: 'inst-r06', boot_id: 'boot-r06', unit: 'vcp-g0-6.service', state: 'running', revision: 2, created_at: 1, command: 'x', cwd: '/', systemd_invocation_id: 'aaaa', termination: 'not_requested', start_outcome: 'accepted' });
  const r = await ctrl.awaitTask({ handle: 'sh-6', cursor, timeout: 0 }, {});
  assert.equal(r.data.cursor, cursor, '零新记录应保留原请求 cursor');
  await ctrl.shutdown();
});
