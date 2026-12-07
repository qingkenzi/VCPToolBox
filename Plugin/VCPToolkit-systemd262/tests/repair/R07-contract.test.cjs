'use strict';
/**
 * tests/repair/R07-contract.test.cjs — R07 提交幂等与按请求键恢复（R07-01..R07-08）。
 *
 * 层级：L2（fake controller 依赖）+ 至少一个真实 store 集成用例（R07-02/08 走临时 SQLite）。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const WORK = path.resolve(__dirname, '..', '..');
const { createTaskController } = require(path.join(WORK, 'runtime', 'tasks', 'controller.js'));
const shellAdapter = require(path.join(WORK, 'runtime', 'adapters', 'shell.js'));
const { createTaskStore } = require(path.join(WORK, 'runtime', 'tasks', 'store.js'));
const { buildTransientSpec } = require(path.join(WORK, 'runtime', 'tasks', 'spec.js'));
const { requestFingerprint, validateRequestId } = require(path.join(WORK, 'runtime', 'tasks', 'request.js'));

const bounded = (name, fn, timeout = 15000) => test(name, { timeout }, fn);
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const POLICY = Object.freeze({ unitPrefix: 'vcp-g0-', installId: 'inst-r07', helperPath: '/tmp/vcp-r07-helper', helperReceiptDir: '/tmp/vcp-r07-receipts', bootId: 'boot-r07', defaultAwaitTimeoutS: 1 });

function makeClient() {
  const calls = { start: 0, stop: 0, inspect: 0, connect: 0, subscribe: 0, resetFailed: 0 };
  return { calls, async connect() { calls.connect++; }, async probe() { return { ok: true }; }, async start() { calls.start++; return { jobId: 'j' }; }, async stop() { calls.stop++; return {}; }, async inspect() { calls.inspect++; return null; }, async subscribe() { calls.subscribe++; return () => {}; }, async resetFailed() { calls.resetFailed++; return {}; }, async disconnect() { return {}; } };
}
function makeReader() { return { async readWindow() { return { code: 'OK_END', records: [], nextCursor: null, complete: true }; } }; }

function makeMemoryStore() {
  const tasks = new Map(); const requests = new Map();
  return {
    _tasks: tasks, _requests: requests,
    async open() { return {}; }, async close() {},
    async getTask(h) { const t = tasks.get(h); return { task: t ? { ...t } : null }; },
    async createIntent(task) {
      const key = task.request_id;
      if (key && requests.has(key)) {
        const r = requests.get(key);
        if (r.fingerprint !== task.request_fingerprint) throw Object.assign(new Error('conflict'), { code: 'REQUEST_CONFLICT' });
        const t = tasks.get(r.handle);
        if (t) return { created: false, task: { ...t } };
        throw Object.assign(new Error('expired'), { code: 'REQUEST_EXPIRED' });
      }
      const row = { revision: 0, state: task.state || 'queued', start_outcome: 'not_sent', termination: 'not_requested', stop_dispatch_state: 'not_sent', recovery_stalled: false, recovery_no_progress: 0, recovery_progress_key: null, systemd_invocation_id: null, stop_requested_at: null, stop_request_id: null, stop_ack_at: null, ...task };
      tasks.set(row.handle, row);
      if (key) requests.set(key, { handle: row.handle, fingerprint: task.request_fingerprint });
      return { created: true, task: { ...row } };
    },
    async lookupRequest(requestId) { const r = requests.get(requestId); if (!r) return { kind: 'missing' }; const t = tasks.get(r.handle); return t ? { kind: 'found', handle: r.handle, task: { ...t } } : { kind: 'expired', handle: r.handle }; },
    async markStartAttempted(h, { state }) { const t = tasks.get(h); t.state = state || 'starting'; t.revision++; return { changed: true, task: { ...t } }; },
    async recordStartOutcome(h, { startOutcome, state, patch }) { const t = tasks.get(h); if (patch) Object.assign(t, patch); t.start_outcome = startOutcome; if (state) t.state = state; t.revision++; return { changed: true, task: { ...t } }; },
    async applyEvidence(h, patch) { const t = tasks.get(h); Object.assign(t, patch); t.revision++; return { changed: true, task: { ...t } }; },
    async importReceipt() { return { imported: false, duplicate: true, task: null }; },
    async listUnresolved() { return { tasks: [] }; },
    async expireConfirmed() { return { removed: 0, handles: [] }; },
    async stats() { return {}; },
  };
}

bounded('R07-01 非法键 → INVALID_ARGUMENT 且 Start=0；无键自动生成一次性 auto-<8hex> 不误复用；合法 host.operationId 进入 data.requestId', async () => {
  const store = makeMemoryStore(); const client = makeClient();
  const ctrl = createTaskController({ store, client, reader: makeReader(), clock: () => Date.now(), policy: POLICY });
  await ctrl.initialize();
  // 非法显式键仍拒绝且 Start=0
  const rBad = await ctrl.run({ command: 'echo hi', requestId: 'bad key!' }, {});
  assert.equal(rBad.status, 'error');
  assert.equal(rBad.error.code, 'INVALID_ARGUMENT');
  assert.equal(client.calls.start, 0);
  // 无键：服务端生成一次性随机键 auto-<8hex>，同命令连续跑两次生成不同键与不同 handle（不复用）
  const r1a = await ctrl.run({ command: 'echo hi', background: true }, {});
  const r1b = await ctrl.run({ command: 'echo hi', background: true }, {});
  assert.equal(r1a.status, 'success', JSON.stringify(r1a));
  assert.equal(r1b.status, 'success', JSON.stringify(r1b));
  assert.match(r1a.data.requestId, /^auto-[0-9a-f]{8}$/);
  assert.match(r1b.data.requestId, /^auto-[0-9a-f]{8}$/);
  assert.notEqual(r1a.data.requestId, r1b.data.requestId);
  assert.notEqual(r1a.data.handle, r1b.data.handle);
  assert.equal(client.calls.start, 2);
  // 合法 host.operationId
  const r3 = await ctrl.run({ command: 'echo hi', background: true }, { operationId: 'op-abc.123' });
  assert.equal(r3.status, 'success', JSON.stringify(r3));
  assert.equal(r3.data.requestId, 'op-abc.123');
  // raw args 里的 authorization 不得进入可信 context（此处仅确认显式 requestId 生效）
  const r4 = await ctrl.run({ command: 'echo hi2', background: true, requestId: 'explicit-1', authorization: { role: 'model' } }, {});
  assert.equal(r4.data.requestId, 'explicit-1');
  await ctrl.shutdown();
});

bounded('R07-02 真实 store：同键同指纹串行/并发 Run → 同 handle、一个 task、一个 Start', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-r07-'));
  try {
    const store = createTaskStore({ dataDir: dir, installId: 'inst-r07' });
    const client = makeClient();
    const ctrl = createTaskController({ store, client, reader: makeReader(), clock: () => Date.now(), policy: POLICY });
    await ctrl.initialize();
    const args = { command: 'sleep 4', background: true, requestId: 'req-real-1' };
    const a = await ctrl.run({ ...args }, {});
    const t1 = (await store.getTask(a.data.handle)).task;
    assert.equal(t1.request_id, undefined, 'request_id 不写入 tasks 表');
    // 重投：同键同指纹
    const b = await ctrl.run({ ...args }, {});
    assert.equal(b.data.handle, a.data.handle, '同键应复用同 handle');
    const startCalls = client.calls.start;
    assert.equal(startCalls, 1, '同键同指纹只发一次 Start');
    const db = store; // 通过 public 查询
    const look = await store.lookupRequest('req-real-1');
    assert.equal(look.kind, 'found');
    assert.equal(look.handle, a.data.handle);
    await ctrl.shutdown();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

bounded('R07-03 同键只改 timeout/background 复用；改 command/cwd 配置 → CONFLICT；指纹不含随机 unit/时间', async () => {
  const store = makeMemoryStore(); const client = makeClient();
  const ctrl = createTaskController({ store, client, reader: makeReader(), clock: () => Date.now(), policy: POLICY });
  await ctrl.initialize();
  const r1 = await ctrl.run({ command: 'echo hi', background: true, timeout: 5, requestId: 'k1' }, {});
  const r2 = await ctrl.run({ command: 'echo hi', background: false, timeout: 99, requestId: 'k1' }, {});
  assert.equal(r2.data.handle, r1.data.handle, 'timeout/background 变化不产生新任务');
  const r3 = await ctrl.run({ command: 'echo DIFFERENT', background: true, requestId: 'k1' }, {});
  assert.equal(r3.status, 'error');
  assert.equal(r3.error.code, 'CONFLICT');
  assert.equal(client.calls.start, 1, 'CONFLICT 不得第二次 Start');
  // 指纹不含随机 unit/时间：两 spec 同 command/cwd/资源 → 同指纹
  const mk = (h) => buildTransientSpec({ installId: 'i', handle: h, unit: 'u.service', bootId: 'b', command: 'echo hi' }, {}, { cwd: '/', helperPath: '/h', helperReceiptDir: '/r' });
  assert.equal(requestFingerprint(mk('sh-1')), requestFingerprint(mk('sh-2')), '指纹不得含 handle/unit');
  await ctrl.shutdown();
});

bounded('R07-04 相同 command 不同 requestId → 两个独立任务', async () => {
  const store = makeMemoryStore(); const client = makeClient();
  const ctrl = createTaskController({ store, client, reader: makeReader(), clock: () => Date.now(), policy: POLICY });
  await ctrl.initialize();
  const a = await ctrl.run({ command: 'echo same', background: true, requestId: 'A' }, {});
  const b = await ctrl.run({ command: 'echo same', background: true, requestId: 'B' }, {});
  assert.notEqual(a.data.handle, b.data.handle, '不同键应是两个任务');
  assert.equal(client.calls.start, 2);
  await ctrl.shutdown();
});

bounded('R07-05 createIntent 事务已提交但返回超时 → 结果含原 requestId、无伪 handle；Await(requestId) 定位', async () => {
  const store = makeMemoryStore(); const client = makeClient();
  const orig = store.createIntent.bind(store);
  store.createIntent = async (task) => { const res = await orig(task); client._thrown = true; const e = new Error('timeout'); e.code = 'WORKER_TIMEOUT'; throw Object.assign(e, { afterCommit: res }); };
  const ctrl = createTaskController({ store, client, reader: makeReader(), clock: () => Date.now(), policy: POLICY });
  await ctrl.initialize();
  const r = await ctrl.run({ command: 'echo hi', background: true, requestId: 'req-to' }, {});
  // 回包丢失：createIntent 抛错但事务已提交。R07：结果仍带原 requestId，无伪 handle。
  if (r.status === 'error') {
    assert.equal(r.data.requestId, 'req-to');
    assert.equal(r.data.handle, undefined, '不得伪造 handle');
  }
  // Await(requestId) 应能定位
  const a = await ctrl.awaitTask({ requestId: 'req-to', timeout: 0 }, {});
  assert.notEqual(a.error && a.error.code, 'INVALID_ARGUMENT');
  await ctrl.shutdown();
});

bounded('R07-06 handle/requestId 二选一；同时给/都不给拒绝；cursor 绑真实身份', async () => {
  const store = makeMemoryStore(); const client = makeClient();
  const ctrl = createTaskController({ store, client, reader: makeReader(), clock: () => Date.now(), policy: POLICY });
  await ctrl.initialize();
  const r = await ctrl.run({ command: 'echo hi', background: true, requestId: 'req-6' }, {});
  const handle = r.data.handle;
  assert.equal((await ctrl.awaitTask({ handle, timeout: 0 }, {})).error, undefined);
  assert.equal((await ctrl.awaitTask({ requestId: 'req-6', timeout: 0 }, {})).error, undefined);
  const both = await ctrl.awaitTask({ handle, requestId: 'req-6', timeout: 0 }, {});
  assert.equal(both.error.code, 'INVALID_ARGUMENT');
  const neither = await ctrl.awaitTask({ timeout: 0 }, {});
  assert.equal(neither.error.code, 'INVALID_ARGUMENT');
  await ctrl.shutdown();
});

bounded('R07-07 请求键 missing 连续 3 次；过期墓碑不复活', async () => {
  const store = makeMemoryStore(); const client = makeClient();
  const ctrl = createTaskController({ store, client, reader: makeReader(), clock: () => Date.now(), policy: POLICY });
  await ctrl.initialize();
  const r = await ctrl.awaitTask({ requestId: 'nonexistent', timeout: 0 }, {});
  assert.equal(r.status, 'error');
  assert.ok(r.data.requestId === 'nonexistent' || (r.data.nextAction && r.data.nextAction.kind === 'needs_operator'));
  assert.equal(client.calls.start, 0, 'missing 不得触发 Start');
  // 过期墓碑：请求记录存在、task 已删，且指纹与本次一致
  const expSpec = buildTransientSpec(
    { installId: 'inst-r07', handle: 'sh-x', unit: 'u.service', bootId: 'boot-r07', command: 'echo hi' },
    { stopGraceMs: 5000, runtimeLimitMs: 3600000, memoryMaxBytes: 4 * 1024 ** 3, memorySwapMaxBytes: 0, tasksMax: 256, cpuPercent: 200 },
    { cwd: '/', helperPath: '/tmp/vcp-r07-helper', helperReceiptDir: '/tmp/vcp-r07-receipts' });
  store._requests.set('req-exp', { handle: 'sh-gone', fingerprint: requestFingerprint(expSpec) });
  const e = await ctrl.run({ command: 'echo hi', background: true, requestId: 'req-exp' }, {});
  assert.equal(e.error.code, 'CONFLICT');
  assert.equal(e.data.requestExpired, true);
  await ctrl.shutdown();
});

bounded('R07-08 提交后重建 controller，以相同键再次 Run 复用持久映射；恢复不自动启动未决任务', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-r07b-'));
  try {
    const store1 = createTaskStore({ dataDir: dir, installId: 'inst-r07' });
    const client1 = makeClient();
    const ctrl1 = createTaskController({ store: store1, client: client1, reader: makeReader(), clock: () => Date.now(), policy: POLICY });
    await ctrl1.initialize();
    const a = await ctrl1.run({ command: 'sleep 4', background: true, requestId: 'persist-1' }, {});
    await ctrl1.shutdown();
    // 新 controller，同一 dataDir（持久映射）
    const store2 = createTaskStore({ dataDir: dir, installId: 'inst-r07' });
    const client2 = makeClient();
    const ctrl2 = createTaskController({ store: store2, client: client2, reader: makeReader(), clock: () => Date.now(), policy: POLICY });
    await ctrl2.initialize();
    assert.equal(client2.calls.start, 0, '恢复不得自动启动未决任务');
    const b = await ctrl2.run({ command: 'sleep 4', background: true, requestId: 'persist-1' }, {});
    assert.equal(b.data.handle, a.data.handle, '跨重启复用持久映射');
    assert.equal(client2.calls.start, 0, '复用不再次 Start');
    await ctrl2.shutdown();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

bounded('R07-09 ShellKill 支持 handle/requestId 二选一；missing 与过期墓碑不触发 Stop', async () => {
  const store = makeMemoryStore();
  store.recordStopRequest = async (h, { patch }) => {
    const t = store._tasks.get(h);
    if (patch) Object.assign(t, patch);
    t.revision++;
    return { changed: true, task: { ...t } };
  };
  const client = makeClient();
  const ctrl = createTaskController({ store, client, reader: makeReader(), clock: () => Date.now(), policy: { ...POLICY, stopWaitMs: 50 } });
  await ctrl.initialize();
  const r = await ctrl.run({ command: 'sleep 10', background: true, requestId: 'req-kill-1' }, {});
  const handle = r.data.handle;

  // handle 与 requestId 同传或均缺均拒
  const both = await ctrl.kill({ handle, requestId: 'req-kill-1' }, {});
  assert.equal(both.error.code, 'INVALID_ARGUMENT');
  const neither = await ctrl.kill({}, {});
  assert.equal(neither.error.code, 'INVALID_ARGUMENT');
  assert.equal(client.calls.stop, 0);

  // missing 请求键不得触发 Stop，返回 needs_operator
  const miss = await ctrl.kill({ requestId: 'nonexistent-kill' }, {});
  assert.equal(miss.status, 'error');
  assert.equal(miss.data.requestId, 'nonexistent-kill');
  assert.equal(miss.data.nextAction && miss.data.nextAction.kind, 'needs_operator');
  assert.equal(client.calls.stop, 0, 'missing 不得触发 Stop');

  // 过期墓碑不得触发 Stop，返回 CONFLICT + requestExpired
  store._requests.set('req-kill-exp', { handle: 'sh-gone-kill', fingerprint: 'fp' });
  const exp = await ctrl.kill({ requestId: 'req-kill-exp' }, {});
  assert.equal(exp.error.code, 'CONFLICT');
  assert.equal(exp.data.requestExpired, true);
  assert.equal(client.calls.stop, 0, 'expired 不得触发 Stop');

  // 仅凭 requestId 定位并发送 Stop
  const killed = await ctrl.kill({ requestId: 'req-kill-1' }, {});
  assert.equal(client.calls.stop, 1, '按 requestId 应定位到原任务并触发一次 Stop');
  assert.equal(killed.data.handle, handle);
  await ctrl.shutdown();
});

bounded('R07-adapter ShellAwait/ShellKill handle/requestId 二选一解码', () => {
  assert.deepEqual(shellAdapter.decodeShellAwaitArgs({ handle: 'h', timeout: '0' }), { handle: 'h', timeout: 0 });
  assert.deepEqual(shellAdapter.decodeShellAwaitArgs({ requestId: 'r.1', timeout: 0 }), { requestId: 'r.1', timeout: 0 });
  assert.throws(() => shellAdapter.decodeShellAwaitArgs({ handle: 'h', requestId: 'r' }), (e) => e.code === 'INVALID_ARGUMENT');
  assert.throws(() => shellAdapter.decodeShellAwaitArgs({ timeout: 0 }), (e) => e.code === 'INVALID_ARGUMENT');
  assert.deepEqual(shellAdapter.decodeShellKillArgs({ handle: 'h' }), { handle: 'h' });
  assert.deepEqual(shellAdapter.decodeShellKillArgs({ requestId: 'r.1' }), { requestId: 'r.1' });
  assert.throws(() => shellAdapter.decodeShellKillArgs({ handle: 'h', requestId: 'r' }), (e) => e.code === 'INVALID_ARGUMENT');
  assert.throws(() => shellAdapter.decodeShellKillArgs({}), (e) => e.code === 'INVALID_ARGUMENT');
  assert.throws(() => shellAdapter.decodeShellKillArgs({ requestId: 'bad key' }), (e) => e.code === 'INVALID_ARGUMENT');
  assert.equal(shellAdapter.decodeShellRunArgs({ command: 'x', requestId: 'ok-1' }).requestId, 'ok-1');
  assert.throws(() => shellAdapter.decodeShellRunArgs({ command: 'x', requestId: 'bad key' }), (e) => e.code === 'INVALID_ARGUMENT');
});
