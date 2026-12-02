'use strict';
/**
 * tests/repair/R12-contract.test.cjs — R11-A：控制器错误出口**必带** data.nextAction（意图接口不漏）。
 *
 * 定位依据（框架第一性定位）：VCPToolkit 是"确定性运行时"——下沉机械编排、上浮意图接口。
 * 控制器是**任务型**接口，模型只照抄 data.nextAction；任何缺 nextAction 的错误出口都会
 * 逼模型自行发明恢复动作（多一次决策、多一次出错），违反"少调用/少决策/少出错"公理。
 * 本测试把"控制器每条错误出口 = 必带 nextAction（C5 固定形态）"钉死。
 *
 * 边界（不得越界）：文件工具错误不得凭空长出 Shell 恢复件（见 R08-10），
 * 故本不变量只在控制器 toErrorResult 落地，**不落**共享 normalizeProtocolV1 / buildErrorResult；
 * A5 专门锁这个边界，防止将来有人把不变量上移到共享层而误伤文件工具。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const W = path.resolve(__dirname, '..', '..');
const { createTaskController } = require(path.join(W, 'runtime', 'tasks', 'controller.js'));
const results = require(path.join(W, 'runtime', 'tasks', 'results.js'));

const POLICY = Object.freeze({
  unitPrefix: 'vcp-g0-', installId: 'inst-r12', helperPath: '/tmp/vcp-r12-helper',
  helperReceiptDir: '/tmp/vcp-r12-receipts', bootId: 'boot-r12', pollIntervalMs: 250,
  defaultAwaitTimeoutS: 17, maxPendingObservations: 64, stopWaitMs: 300, stopGraceMs: 200,
});

function makeStore() {
  return {
    async open() { return { installId: POLICY.installId }; },
    async close() { return { closed: true }; },
    async getTask() { return { task: null }; },
    async getTaskByUnit() { return { task: null }; },
    async listUnresolved() { return { tasks: [], limit: 100 }; },
    async lookupRequest() { return { kind: 'missing' }; },
    async importReceipt() { return { imported: false, duplicate: true, task: null }; },
    async stats() { return { active: 0, unresolved: 0 }; },
    async expireConfirmed() { return { removed: 0, handles: [] }; },
  };
}
function makeClient() {
  return {
    async connect() {}, async probe() { return { ok: true }; },
    async start() { return { jobId: 'job-1' }; }, async stop() { return {}; },
    async inspect() { return null; }, async subscribe() { return () => {}; },
    async resetFailed() { return {}; }, async disconnect() { return {}; },
  };
}
const READER = { async readWindow() { return { code: 'OK_END', records: [], nextCursor: null, complete: true }; } };
const makeCtrl = () => createTaskController({
  store: makeStore(), client: makeClient(), reader: READER, clock: () => Date.now(), policy: POLICY,
});

// 终态 succeeded 行（含 invocation，使 readOutputWindow 真走向 reader）
function terminalRow(over = {}) {
  return {
    revision: 1, state: 'succeeded', unit: 'vcp-g0-t', handle: 'h1', install_id: POLICY.installId,
    boot_id: POLICY.bootId, start_outcome: 'accepted', termination: 'confirmed', stop_dispatch_state: 'not_sent',
    systemd_invocation_id: 'a'.repeat(32), receipt_digest: null, stop_requested_at: null,
    recovery_stalled: false, recovery_no_progress: 0, recovery_progress_key: null, cause: null, ...over,
  };
}

test('R11-A1 无 handle 的错误出口 → nextAction 必在，且 kind=none、resubmitAllowed=false（不虚构 ShellAwait）', async () => {
  const ctrl = makeCtrl();
  const r = await ctrl.run({ tool: 'ShellRun' }); // 缺 command → INVALID_ARGUMENT，无副作用、无 handle
  assert.equal(r.status, 'error');
  assert.ok(r.data && r.data.nextAction, '错误出口必须带 data.nextAction');
  assert.equal(r.data.nextAction.kind, 'none');
  assert.equal(r.data.nextAction.resubmitAllowed, false);
  assert.equal(typeof r.data.nextAction.hint, 'string');
  // 无 handle 时不得虚构只读续接（would-be 假进展）
  assert.equal(r.data.nextAction.tool, null);
  assert.equal(r.data.nextAction.args, null);
});

test('R11-A2 NOT_FOUND（handle 不存在）→ nextAction=none，不虚构向不存在任务的续查', async () => {
  const ctrl = makeCtrl();
  const r = await ctrl.awaitTask({ handle: 'h-unknown' }); // 无此 handle → NOT_FOUND → INVALID_ARGUMENT
  assert.equal(r.status, 'error');
  const na = r.data.nextAction;
  assert.ok(na, '错误出口必须带 nextAction');
  assert.equal(na.kind, 'none', '任务不存在时不得给 await（假进展）');
  assert.equal(na.tool, null);
  assert.equal(na.args, null);
  assert.match(na.hint, /不对应已登记任务|不据此推断/);
});

test('R11-A3 kill 的错误出口同样带 nextAction（跨动词一致；handle 不存在 → none）', async () => {
  const ctrl = makeCtrl();
  const r = await ctrl.kill({ handle: 'h-unknown' }); // getRow 为空 → NOT_FOUND → INVALID_ARGUMENT
  assert.equal(r.status, 'error');
  assert.ok(r.data && r.data.nextAction, 'kill 错误出口必须带 data.nextAction');
  assert.equal(r.data.nextAction.kind, 'none');
});

test('R11-A4 调用方已显式携带 nextAction 时不得被覆盖（更精确者胜，单一事实源不外溢）', async () => {
  const ctrl = makeCtrl();
  // awaitTask(requestId 缺失) 路径显式构造 needs_operator（停止自动动作、交人工）
  const r = await ctrl.awaitTask({ requestId: 'no-such-key' });
  assert.equal(r.status, 'error');
  assert.equal(r.data.nextAction.kind, 'needs_operator', '显式 nextAction 必须保留未被兜底覆盖');
  assert.equal(r.data.nextAction.resubmitAllowed, false);
});

test('R11-A5 边界：不变量只在控制器落点 —— 共享 buildErrorResult 不擅自添加 nextAction', () => {
  const raw = results.buildErrorResult({ err: Object.assign(new Error('boom'), { code: 'IO_ERROR' }), handle: null });
  assert.equal(raw.data.nextAction, undefined,
    '共享构造器不得凭空长出恢复件（否则文件工具错误会违反 R08-10）');
});

test('R11-A6 任务存在但遇瞬时故障 → nextAction=await，保留可续查 handle（区分 NOT_FOUND）', async () => {
  // 已登记 handle 的瞬时故障（如存储读失败）：任务可能仍在运行 → 应给只读续查，而非 none
  const store = makeStore();
  store.getTask = async () => { throw Object.assign(new Error('store read failed'), { code: 'IO_ERROR' }); };
  const ctrl = createTaskController({ store, client: makeClient(), reader: READER, clock: () => Date.now(), policy: POLICY });
  const r = await ctrl.awaitTask({ handle: 'h-registered' });
  assert.equal(r.status, 'error');
  const na = r.data.nextAction;
  assert.ok(na, '错误出口必须带 nextAction');
  assert.equal(na.kind, 'await', '任务存在（非 NOT_FOUND）→ 保留只读续查');
  assert.equal(na.tool, 'ShellAwait');
  assert.equal(na.args.handle, 'h-registered');
  assert.equal(na.resubmitAllowed, false);
});

// ── R11-D：DRC（模型面 data 只收“能改变 Agent 决策”的字段）机制 ─────────────
test('R11-D1 DRC fail-closed：未登记键被剥离，已登记键保留', () => {
  const r = results.buildErrorResult({
    err: Object.assign(new Error('x'), { code: 'IO_ERROR' }),
    data: {
      commitState: 'unknown', records: 3,
      nextAction: results.buildNextAction({ kind: 'none', hint: 'h' }),
      waitTicks: 9, logUnavailable: 'ABORTED', attribution: { stopUnit: 'x' }, encoding: 'utf8',
    },
  });
  assert.equal(r.data.waitTicks, undefined, 'waitTicks 内部机械量必须下沉');
  assert.equal(r.data.logUnavailable, undefined, 'logUnavailable 诊断原码必须下沉');
  assert.equal(r.data.attribution, undefined, 'attribution 原始枚举必须下沉');
  assert.equal(r.data.encoding, undefined, 'encoding 内部读取元数据必须下沉');
  assert.equal(r.data.commitState, 'unknown');
  assert.equal(r.data.records, 3);
  assert.ok(r.data.nextAction);
});

test('R11-D2 DRC 唯一事实源：保留集含决策相关键、不含内部机械量', () => {
  const keys = [...results.AGENT_DATA_KEYS];
  for (const good of ['handle', 'cursor', 'nextAction', 'requestId', 'commitState', 'cause', 'kill', 'records']) {
    assert.ok(keys.includes(good), `${good} 应在保留集`);
  }
  for (const bad of ['waitTicks', 'attribution', 'logUnavailable', 'stopUnit', 'encoding']) {
    assert.ok(!keys.includes(bad), `${bad} 不应在保留集（属物理/诊断，须下沉）`);
  }
});

test('R11-D3 端到端：控制器错误结果的 data 不含内部机械量', async () => {
  const ctrl = makeCtrl();
  const r = await ctrl.awaitTask({ handle: 'h-x' }); // 错误出口
  for (const bad of ['waitTicks', 'attribution', 'logUnavailable', 'encoding', 'stopUnit']) {
    assert.equal(r.data[bad], undefined, `错误结果 data 不应含 ${bad}`);
  }
});

// ── §4.2/§4.3/§4.4/§4.6 契约 ──────────────────────────────────────────────
test('R11-E1 §4.2 对账 inspect 透传 deadlineMonotonicMs（有界等待边界）', async () => {
  const seen = [];
  const store = makeStore();
  store.getTask = async () => ({ task: terminalRow({ state: 'running', termination: 'not_requested' }) });
  const client = makeClient();
  client.inspect = async (_identity, _signal, options) => { seen.push(options); return null; };
  const ctrl = createTaskController({ store, client, reader: READER, clock: () => Date.now(), policy: POLICY });
  await ctrl.awaitTask({ handle: 'h1', timeout: 1 });
  assert.ok(seen.length > 0, 'inspect 应被调用');
  assert.ok(seen[0] && 'deadlineMonotonicMs' in seen[0], 'inspect 必须收到 deadlineMonotonicMs');
});

test('R11-E2 §4.3 读取被取消（EXTERNAL_CANCEL）→ 归因为“本次读取被取消”，不谎称通道故障', async () => {
  const reader = { async readWindow() { return { code: 'EXTERNAL_CANCEL', records: [], nextCursor: null }; } };
  const store = makeStore();
  store.getTask = async () => ({ task: terminalRow() });
  const ctrl = createTaskController({ store, client: makeClient(), reader, clock: () => Date.now(), policy: POLICY });
  const r = await ctrl.awaitTask({ handle: 'h1', timeout: 0 });
  const hint = r.data.nextAction && r.data.nextAction.hint;
  assert.ok(hint, '应给出 nextAction.hint');
  assert.match(hint, /本次读取被取消|任务未受影响/, '取消应归因为“本次读取被取消”');
  assert.doesNotMatch(hint, /日志通道不可用/, '不得把取消误报为通道故障');
});

test('R11-E3 §4.6 recoveryReport 仅在 recover 期间累积（正常期不搭便车）', async () => {
  // 正常期 identity_mismatch 不应污染 recoveryReport 的 deviations
  const store = makeStore();
  store.getTask = async () => ({ task: terminalRow({ state: 'running', termination: 'not_requested', systemd_invocation_id: 'b'.repeat(32) }) });
  const client = makeClient();
  client.inspect = async () => ({ unit: 'vcp-g0-t', invocationId: 'c'.repeat(32), activeState: 'active' });
  const ctrl = createTaskController({ store, client, reader: READER, clock: () => Date.now(), policy: POLICY });
  await ctrl.awaitTask({ handle: 'h1', timeout: 0 }); // 触发 reconcileCore + identity_mismatch
  // 通过 initialize 返回值观察 recoveryReport（仅 recover 期累积）
  const init = await ctrl.initialize().catch((e) => ({ err: e }));
  const devs = (init && init.recovery && init.recovery.deviations) || [];
  assert.ok(Array.isArray(devs), 'recovery.deviations 应为数组');
  assert.equal(devs.filter((d) => d.kind === 'identity_mismatch').length, 0,
    '正常期的 identity_mismatch 不得进入 recoveryReport（仅 recover 期累积）');
});

test('R11-E4 §4.4 cleanupEligible：终态 unit 可清理（含 snapshot 路径，无 receipt_digest）', async () => {
  // 首次 getTask 返非终态 → awaitTask 进入 reconcile；reconcileCore 内再取时终态 → enqueueCleanup
  let getTaskCalls = 0;
  const store = makeStore();
  store.getTask = async () => {
    getTaskCalls += 1;
    return {
      task: getTaskCalls === 1
        ? terminalRow({ state: 'running', termination: 'not_requested', receipt_digest: null })
        : terminalRow({ receipt_digest: null }), // snapshot 终态路径：无 receipt
    };
  };
  const client = makeClient();
  let resetCalled = 0;
  client.inspect = async () => ({ unit: 'vcp-g0-t', activeState: 'failed' });
  client.resetFailed = async () => { resetCalled += 1; return { reset: 'done' }; };
  const ctrl = createTaskController({ store, client, reader: READER, clock: () => Date.now(), policy: POLICY });
  await ctrl.awaitTask({ handle: 'h1', timeout: 0 }); // reconcile→终态→enqueueCleanup
  await new Promise((r) => setTimeout(r, 500));       // 等 cleanup 节拍
  assert.ok(resetCalled > 0, '无 receipt 的 snapshot 终态也应被清理（未被 receipt 前置条件堵死）');
});
