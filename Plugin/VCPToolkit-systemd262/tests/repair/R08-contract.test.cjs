'use strict';
/**
 * tests/repair/R08-contract.test.cjs — R08 宿主期限、取消与超时恢复（R08-01..R08-10）。
 *
 * 层级：L2（真实 runtime→adapter→controller 链路 + 可注入 fake client；宿主模块单测；fake D-Bus manager）。
 * 不触真实 systemd。宿主 Plugin.js 的最终 JSON 在隔离副本上单测。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

const WORK = path.resolve(__dirname, '..', '..');
const { createRuntime } = require(path.join(WORK, 'runtime', 'runtime.js'));
const { createRegistry } = require(path.join(WORK, 'runtime', 'registry.js'));
const { createShellAdapters } = require(path.join(WORK, 'runtime', 'adapters', 'shell.js'));
const { createTaskController } = require(path.join(WORK, 'runtime', 'tasks', 'controller.js'));
// R08 新增：deadline.js 在上一批候选上不存在；惰性 require 让断言逐个红。
let deadlineMod = null;
try { deadlineMod = require(path.join(WORK, 'runtime', 'deadline.js')); } catch { deadlineMod = null; }
const createCallBudget = deadlineMod ? deadlineMod.createCallBudget : () => { throw new Error('deadline.js not implemented'); };
const { createSystemdClient } = require(path.join(WORK, 'runtime', 'tasks', 'systemd.js'));
const { createDbusAdapter } = require(path.join(WORK, 'runtime', 'tasks', 'systemd-dbus.js'));

// DR-00/DR-05 纯插件化：本文件及其余插件测试**不依赖任何宿主实现**，也不引用插件目录外的路径。
// 原先对宿主 modules/toolkitDirectContext.js 的断言已移除——宿主是否接线由宿主侧验收，
// 不属于插件 test-suite 的职责。插件只需保证「收到可信 context.operationId 时正确使用它」。

const bounded = (name, fn, timeout = 8000) => test(name, { timeout }, fn);
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const POLICY = Object.freeze({ unitPrefix: 'vcp-g0-', installId: 'inst-r08', helperPath: '/tmp/vcp-r08-helper', helperReceiptDir: '/tmp/vcp-r08-receipts', bootId: 'boot-r08', defaultAwaitTimeoutS: 1, stopWaitMs: 300, pollIntervalMs: 250 });

function makeStore() {
  const tasks = new Map(), reqs = new Map();
  return {
    _tasks: tasks, _reqs: reqs,
    async open() { return {}; }, async close() {},
    async getTask(h) { const t = tasks.get(h); return { task: t ? { ...t } : null }; },
    async createIntent(task) { const row = { revision: 0, state: task.state || 'queued', start_outcome: 'not_sent', termination: 'not_requested', stop_dispatch_state: 'not_sent', recovery_stalled: false, recovery_no_progress: 0, recovery_progress_key: null, systemd_invocation_id: null, stop_requested_at: null, stop_request_id: null, stop_ack_at: null, ...task }; tasks.set(row.handle, row); if (task.request_id) reqs.set(task.request_id, { handle: row.handle, fingerprint: task.request_fingerprint }); return { created: true, task: { ...row } }; },
    async lookupRequest(r) { const x = reqs.get(r); if (!x) return { kind: 'missing' }; const t = tasks.get(x.handle); return t ? { kind: 'found', handle: x.handle, task: { ...t } } : { kind: 'expired' }; },
    async markStartAttempted(h, { state }) { const t = tasks.get(h); t.state = state || 'starting'; t.revision++; return { changed: true, task: { ...t } }; },
    async recordStartOutcome(h, { startOutcome, state, patch }) { const t = tasks.get(h); if (patch) Object.assign(t, patch); t.start_outcome = startOutcome; if (state) t.state = state; t.revision++; return { changed: true, task: { ...t } }; },
    async recordStopRequest(h, { at, stopRequestId, patch }) { const t = tasks.get(h); if (patch) Object.assign(t, patch); t.stop_requested_at = at; t.stop_request_id = stopRequestId; t.termination = 'requested'; t.revision++; return { changed: true, task: { ...t } }; },
    async applyEvidence(h, patch) { const t = tasks.get(h); Object.assign(t, patch); t.revision++; return { changed: true, task: { ...t } }; },
    async importReceipt() { return { imported: false, duplicate: true, task: null }; },
    async listUnresolved() { return { tasks: [] }; },
    async expireConfirmed() { return { removed: 0, handles: [] }; },
  };
}
function makeClient() {
  const calls = { start: 0, stop: 0, inspect: 0, connect: 0, subscribe: 0, resetFailed: 0, disconnect: 0 };
  const subs = [];
  return {
    calls, subs,
    async connect() { calls.connect++; }, async probe() { return { ok: true }; },
    async start() { calls.start++; return { jobId: 'j' }; }, async stop() { calls.stop++; return {}; },
    async inspect() { calls.inspect++; return null; }, async subscribe(i, e) { calls.subscribe++; const r = { i, e, unsub: 0 }; subs.push(r); return () => { r.unsub++; }; },
    async resetFailed() { calls.resetFailed++; return {}; }, async disconnect() { calls.disconnect++; },
  };
}
const reader = { async readWindow() { return { code: 'OK_END', records: [], nextCursor: null, complete: true }; } };

function makeCtrl(store, client) { return createTaskController({ store, client, reader, clock: () => Date.now(), policy: POLICY }); }

// R08-04 已发送 Start 后取消/超时：任务继续、只一次 Start、返回原键
bounded('R08-04 已发送 Start 后等待取消：任务继续、Start 只一次、返回原 key、不 Stop', async () => {
  const store = makeStore(); const client = makeClient();
  // run 的 client.start 会挂起直到我们释放，模拟“已发送后等待被取消”
  let startResolve; client.start = async () => { client.calls.start++; return new Promise((r) => { startResolve = () => r({ jobId: 'j' }); }); };
  const ctrl = makeCtrl(store, client);
  await ctrl.initialize();
  const ac = new AbortController();
  const p = ctrl.run({ command: 'sleep 9', timeout: 30, requestId: 'cancel-key' }, { signal: ac.signal });
  await tick(20);
  // 发完 Start 前取消 → 这是 R08-03 场景（Start 未发）；此处先让 start 完成再取消等待
  startResolve();
  await tick(30);
  ac.abort();
  const r = await p;
  // 等待被取消：任务继续（非 cancelled 顶层），保留原 requestId/handle
  assert.ok(r.data.requestId === 'cancel-key' || r.data.handle, '应保留原键');
  assert.equal(client.calls.start, 1, '只有一次 Start');
  assert.equal(client.calls.stop, 0, '取消本次等待不得 Stop');
  await ctrl.shutdown();
});

// R08-03 提交前检查：markStartAttempted 后取消 → Start=0
bounded('R08-03 markStartAttempted 后取消 → 后续 Start=0，任务记录 start_outcome=not_sent/failed', async () => {
  const store = makeStore(); const client = makeClient();
  const ctrl = makeCtrl(store, client);
  await ctrl.initialize();
  const ac = new AbortController();
  // 拦截 markStartAttempted 以在其中 abort
  const origMark = store.markStartAttempted.bind(store);
  store.markStartAttempted = async (h, opts) => { const r = await origMark(h, opts); ac.abort(); return r; };
  const r = await ctrl.run({ command: 'sleep 9', timeout: 30, requestId: 'pre-key' }, { signal: ac.signal });
  assert.equal(client.calls.start, 0, '提交前取消不得 Start');
  const row = store._tasks.get(r.data.handle);
  assert.ok(row.start_outcome === 'not_sent' || row.state === 'failed', '应记 not_sent/failed');
  await ctrl.shutdown();
});

// R08-06 底层 withBudget：connect 返回后 abort / thunk 执行前 abort → 实际调用计数 0
bounded('R08-06 底层门禁：connect 返回后 abort / thunk 执行前 abort → StartTransientUnit/StopUnit 实际计数 0', async () => {
  const calls = { startTU: 0, stopU: 0 };
  const fakeDbusMgr = {
    async StartTransientUnit() { calls.startTU++; return '/job/1'; },
    async StopUnit() { calls.stopU++; return '/job/2'; },
  };
  const { SystemdManager } = createDbusAdapter({});
  const mgr = new SystemdManager({ bus: {}, obj: {}, mgr: fakeDbusMgr, props: {}, timeoutMs: 5000 });
  const ac = new AbortController(); ac.abort();
  await assert.rejects(() => mgr.start({ unit: 'vcp-g0-x.service', props: [] }, ac.signal, {}), (e) => e.dispatchState === 'not_sent');
  await assert.rejects(() => mgr.stopUnit({ unit: 'vcp-g0-x.service' }, ac.signal, {}), (e) => e.dispatchState === 'not_sent');
  assert.equal(calls.startTU, 0, 'abort 后不得实际发送 StartTransientUnit');
  assert.equal(calls.stopU, 0, 'abort 后不得实际发送 StopUnit');
  // 期限已过同样在 dispatch 前拒绝
  const mgr2 = new SystemdManager({ bus: {}, obj: {}, mgr: fakeDbusMgr, props: {}, timeoutMs: 5000 });
  await assert.rejects(() => mgr2.start({ unit: 'vcp-g0-x.service', props: [] }, null, { deadlineMonotonicMs: performance.now() - 1 }), (e) => e.dispatchState === 'not_sent');
});

// R08-07 真实 manager 方法已调用后 timeout/断线 → dispatchState=uncertain，不冒称 not_sent
bounded('R08-07 真实 manager 已调用后 timeout/断线 → dispatchState=uncertain，不冒称 not_sent', async () => {
  const calls = { startTU: 0 };
  const fakeDbusMgr = {
    async StartTransientUnit() { calls.startTU++; const e = new Error('io'); e.code = 'EIO'; throw e; },
  };
  const { SystemdManager } = createDbusAdapter({});
  const mgr = new SystemdManager({ bus: {}, obj: {}, mgr: fakeDbusMgr, props: {}, timeoutMs: 5000 });
  await assert.rejects(() => mgr.start({ unit: 'vcp-g0-x.service', props: [] }), (e) => e.dispatchState === 'uncertain');
  assert.equal(calls.startTU, 1, '实际发送已发生');
});

// R08-05 waitRead 有界返回；迟到结果不覆盖
bounded('R08-05 waitRead 受剩余预算约束；迟到结果不覆盖已返回结果', async () => {
  const budget = createCallBudget({ deadlineMonotonicMs: performance.now() + 60, maxCallMs: 1000, reserveMs: 10 });
  let late = false;
  const factory = () => new Promise((resolve) => setTimeout(() => { late = true; resolve('LATE'); }, 300));
  await assert.rejects(() => budget.waitRead(factory), (e) => e.code === 'TIMEOUT');
  await tick(350);
  assert.equal(late, true, '迟到 factory 仍执行但有处理器；结果不得覆盖已返回');
});

bounded('R08-00 插件测试不引用插件目录外的路径（纯插件不变量）', async () => {
  // 就地扫描插件 tests/ 目录：禁止 require 插件根之外的绝对路径（如上一轮的 /root/vcptoolkit-repair）。
  const pluginRoot = path.resolve(__dirname, '..', '..');
  const hits = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (!/\.cjs$/.test(e.name)) continue;
      const text = fs.readFileSync(p, 'utf8');
      for (const m of text.matchAll(/require\(\s*['"](\/[^'"]+)['"]\s*\)/g)) {
        if (!m[1].startsWith(pluginRoot)) hits.push(p + ' -> ' + m[1]);
      }
    }
  };
  walk(path.join(pluginRoot, 'tests'));
  assert.deepEqual(hits, [], '插件测试不得 require 插件目录外的绝对路径：' + hits.join('; '));
});

bounded('R08-10 插件只从可信 context 取 operationId；缺省生成一次性 auto-<8hex> 且忽略未受信任的 args.operationId', async () => {
  const store = makeStore(); const client = makeClient();
  const ctrl = createTaskController({ store, client, reader, clock: () => Date.now(), policy: POLICY });
  await ctrl.initialize();
  // 显式合法 requestId 进入 data.requestId
  const r1 = await ctrl.run({ command: 'echo hi', background: true, requestId: 'r1' }, {});
  assert.equal(r1.data.requestId, 'r1');
  // 可信 context.operationId 作为缺省键
  const r2 = await ctrl.run({ command: 'echo hi', background: true }, { operationId: 'op-1' });
  assert.equal(r2.data.requestId, 'op-1');
  // 两者皆无 → 服务端生成一次性 auto-<8hex>，且不得采信 args 中的伪造 operationId
  const r3 = await ctrl.run({ command: 'echo hi', background: true, operationId: 'untrusted-op' }, {});
  assert.equal(r3.status, 'success');
  assert.match(r3.data.requestId, /^auto-[0-9a-f]{8}$/);
  assert.notEqual(r3.data.requestId, 'untrusted-op');
  await ctrl.shutdown();
});

// R08-08（纯插件）：显式键、可信 operationId 与自动生成一次性键均被接受且可定位；非法显式键仍拒绝。
bounded('R08-08 显式键、可信 operationId 与缺省自动键都能被接受且可定位；非法键被拒绝', async () => {
  const store = makeStore(); const client = makeClient();
  const ctrl = createTaskController({ store, client, reader, clock: () => Date.now(), policy: POLICY });
  await ctrl.initialize();
  const a = await ctrl.run({ command: 'echo hi', background: true, requestId: 'rk-9' }, {});
  assert.equal(a.status, 'success');
  const b = await ctrl.run({ command: 'echo hi2', background: true }, { operationId: 'op-9' });
  assert.equal(b.status, 'success');
  const c = await ctrl.run({ command: 'echo hi3', background: true }, {});
  assert.equal(c.status, 'success');
  assert.match(c.data.requestId, /^auto-[0-9a-f]{8}$/);
  const look = await store.lookupRequest(c.data.requestId);
  assert.equal(look.kind, 'found');
  assert.equal(look.handle, c.data.handle);
  const bad = await ctrl.run({ command: 'echo hi4', background: true, requestId: 'bad key!' }, {});
  assert.equal(bad.status, 'error');
  assert.equal(bad.error.code, 'INVALID_ARGUMENT');
  await ctrl.shutdown();
});

// R08-11（审计补充）：生产默认 controller（不传 clock）+ 显式 host 期限（performance.now）→ 不得误超时
bounded('R08-11 生产默认（Date.now clock）+ 显式 host 期限：budget 用单调钟，不误报超时', async () => {
  const store = makeStore(); const client = makeClient();
  // 不传 clock：now()=Date.now()；budget 必须仍用 performance.now 纪元，不得与墙钟混比。
  const ctrl = createTaskController({ store, client, reader, policy: POLICY });
  await ctrl.initialize();
  const r = await ctrl.run({ command: 'echo x', background: true, requestId: 't1' }, { deadlineMonotonicMs: performance.now() + 60000 });
  assert.equal(r.status, 'success', '本地 hard 期限路径下不得首个 checkpoint 误超时');
  assert.equal(client.calls.start, 1, '应正常 Start 一次');
  await ctrl.shutdown();
  // 注入 Date.now clock + 显式期限（审计要求的交叉组合）
  const ctrl2 = createTaskController({ store, client, reader, clock: () => Date.now(), policy: POLICY });
  await ctrl2.initialize();
  const r2 = await ctrl2.run({ command: 'echo y', background: true, requestId: 't2' }, { deadlineMonotonicMs: performance.now() + 60000 });
  assert.equal(r2.status, 'success');
  assert.equal(client.calls.start, 2);
  await ctrl2.shutdown();
});

// R08-09 共享 client：一个取消不影响另一个/后台 watch；资源最终释放
bounded('R08-09 两个调用共享 client，一个取消；另一个继续；不 disconnect 共享总线', async () => {
  const store = makeStore(); const client = makeClient();
  const ctrl = makeCtrl(store, client);
  await ctrl.initialize();
  const a = await ctrl.run({ command: 'sleep 9', background: true, requestId: 'a1' }, {});
  const ac = new AbortController();
  const p2 = ctrl.run({ command: 'sleep 9', timeout: 30, requestId: 'b1' }, { signal: ac.signal });
  await tick(20);
  ac.abort();
  await p2.catch(() => {});
  assert.equal(client.calls.disconnect, 0, '取消一个调用不得 disconnect 共享总线');
  // 另一个任务仍在
  const t = await ctrl.awaitTask({ requestId: 'a1', timeout: 0 }, {});
  assert.notEqual(t.status === 'error' && t.error && t.error.code, 'INVALID_ARGUMENT');
  await ctrl.shutdown();
});

// R08-01/02 runtime 初始化迟于 host 期限 → Start=0
bounded('R08-01/02 runtime 初始化迟于 host 期限 → Start=0、无任务行', async () => {
  const store = makeStore(); const client = makeClient();
  const ctrl = makeCtrl(store, client);
  const services = { async initialize() { await tick(50); await ctrl.initialize(); } };
  const registry = createRegistry({ ShellRun: createShellAdapters(ctrl).ShellRun, ShellAwait: createShellAdapters(ctrl).ShellAwait, ShellKill: createShellAdapters(ctrl).ShellKill });
  const runtime = createRuntime({ registry, services, config: {} });
  const ac = new AbortController();
  const p = runtime.execute({ tool: 'ShellRun', command: 'sleep 9', requestId: 'late-1' }, { signal: ac.signal, deadlineMonotonicMs: performance.now() + 10 });
  await tick(5);
  ac.abort();
  const r = await p;
  assert.equal(r.status, 'error');
  assert.equal(client.calls.start, 0, '初始化迟于期限不得 Start');
  await runtime.shutdown();
});
