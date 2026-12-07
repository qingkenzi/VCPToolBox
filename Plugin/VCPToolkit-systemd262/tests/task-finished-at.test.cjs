'use strict';
/**
 * tests/task-finished-at.test.cjs — P1：tasks.finished_at 终态首次落库。
 *
 * 覆盖：
 *  a) succeeded / failed / cancelled / timed_out 首次进入终态均写入真实毫秒时间戳，
 *     且 finished_at >= created_at（started_at 非空时 >= started_at）；
 *  b) 启动拒绝（recordStartOutcome rejected→failed）路径同样落库；
 *  c) 幂等护栏：重复对账（空 patch）与迟到的终态 patch 都不得覆写已有非空 finished_at；
 *  d) 单调下限：即使注入的时钟回拨，也不会写出早于 created_at/started_at 的终态时间；
 *  e) controller 实际路径使用注入 clock（与 created_at/started_at 同源），非 worker 墙钟。
 *
 * 层级：真实 store（临时 SQLite + worker）+ 真实 controller（fake client/reader，不触达 systemd）。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const WORK = path.resolve(__dirname, '..');
const { createTaskStore } = require(path.join(WORK, 'runtime', 'tasks', 'store.js'));
const { createTaskController } = require(path.join(WORK, 'runtime', 'tasks', 'controller.js'));
const { reduceTask } = require(path.join(WORK, 'runtime', 'tasks', 'reducer.js'));

const bounded = (name, fn, timeout = 20000) => test(name, { timeout }, fn);

const POLICY = Object.freeze({
  unitPrefix: 'vcp-g0-',
  installId: 'inst-finished-at',
  helperPath: '/tmp/vcp-finished-at-helper',
  helperReceiptDir: '/tmp/vcp-finished-at-receipts',
  bootId: 'boot-finished-at',
  defaultAwaitTimeoutS: 1,
});

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-finished-at-')); }
function rm(dir) { fs.rmSync(dir, { recursive: true, force: true }); }

function intent(handle, createdAt, extra = {}) {
  return {
    handle,
    install_id: POLICY.installId,
    boot_id: POLICY.bootId,
    unit: `vcp-g0-${handle.replace(/^sh-/, '')}.service`,
    state: 'queued',
    created_at: createdAt,
    command: 'echo hi',
    cwd: '/',
    effective_policy_json: '{}',
    ...extra,
  };
}

/** 每个用例独立临时库；无论断言成败都关闭 store（否则 lock helper 会挂住事件循环）。 */
function withStore(fn) {
  return async () => {
    const dir = tmp();
    const store = createTaskStore({ dataDir: dir, installId: POLICY.installId });
    try {
      await store.open();
      await fn(store, dir);
    } finally {
      await store.close().catch(() => {});
      rm(dir);
    }
  };
}

/** 读行（带 revision）。 */
async function rowOf(store, handle) {
  return (await store.getTask(handle)).task;
}

bounded('FINISHED-A 成功终态：finished_at 落库且 >= created_at/started_at', withStore(async (store) => {
  await store.createIntent(intent('sh-a', 1000), { maxConcurrent: 16, maxPendingOperations: 64 });
  await store.markStartAttempted('sh-a', { state: 'starting', startedAt: 1200, expectedRevision: 0 });

  const rec = await store.applyEvidence('sh-a', {
    state: 'succeeded', exit_kind: 'exited', exit_status: '0', service_result: 'success', cause: null,
  }, { expectedRevision: 1, now: 5000 });

  assert.equal(rec.changed, true);
  assert.equal(rec.task.state, 'succeeded');
  assert.equal(rec.task.finished_at, 5000, '必须使用传入的同源时钟值');
  assert.ok(rec.task.finished_at >= rec.task.created_at);
  assert.ok(rec.task.finished_at >= rec.task.started_at);
  assert.equal(rec.task.started_at, 1200, 'started_at 必须由 markStartAttempted 回填');
}));

bounded('FINISHED-B 失败终态：finished_at 落库且 >= created_at', withStore(async (store) => {
  await store.createIntent(intent('sh-b', 2000), { maxConcurrent: 16, maxPendingOperations: 64 });
  const rec = await store.applyEvidence('sh-b', { state: 'failed', cause: 'exit-code' }, { expectedRevision: 0, now: 2500 });
  assert.equal(rec.task.state, 'failed');
  assert.equal(rec.task.finished_at, 2500);
  assert.ok(rec.task.finished_at >= rec.task.created_at);
}));

bounded('FINISHED-C 取消终态：reducer 因果取消路径落库 finished_at', withStore(async (store) => {
  await store.createIntent(intent('sh-c', 3000), { maxConcurrent: 16, maxPendingOperations: 64 });
  await store.markStartAttempted('sh-c', { state: 'starting', startedAt: 3100, expectedRevision: 0 });
  await store.recordStopRequest('sh-c', { at: 3200, stopRequestId: 'sr-c', expectedRevision: 1 });

  const row = await rowOf(store, 'sh-c');
  const patch = reduceTask(row, {
    kind: 'receipt',
    unit: row.unit,
    systemdInvocationId: 'a'.repeat(32),
    serviceResult: 'signal',
    exitKind: 'killed',
    exitStatus: 'TERM',
    receiptDigest: 'd'.repeat(64),
  });
  assert.equal(patch.state, 'cancelled');
  const rec = await store.applyEvidence('sh-c', patch, { expectedRevision: row.revision, now: 4000 });
  assert.equal(rec.task.state, 'cancelled');
  assert.equal(rec.task.finished_at, 4000);
  assert.ok(rec.task.finished_at >= rec.task.started_at);
}));

bounded('FINISHED-D 超时终态与启动拒绝路径：均落库', withStore(async (store) => {
  await store.createIntent(intent('sh-d', 3500), { maxConcurrent: 16, maxPendingOperations: 64 });
  const rec = await store.applyEvidence('sh-d', { state: 'timed_out', cause: 'timeout' }, { expectedRevision: 0, now: 3600 });
  assert.equal(rec.task.finished_at, 3600);

  await store.createIntent(intent('sh-d2', 3700), { maxConcurrent: 16, maxPendingOperations: 64 });
  const rejected = await store.recordStartOutcome('sh-d2', {
    startOutcome: 'rejected', state: 'failed', uncertaintyReason: null,
    expectedRevision: 0, now: 4500, patch: { cause: 'start_rejected' },
  });
  assert.equal(rejected.task.state, 'failed');
  assert.equal(rejected.task.finished_at, 4500, '启动拒绝进入终态也必须落库');
}));

bounded('FINISHED-E 幂等：重复对账与迟到终态 patch 不得覆写首次 finished_at', withStore(async (store) => {
  await store.createIntent(intent('sh-e', 7000), { maxConcurrent: 16, maxPendingOperations: 64 });
  const first = await store.applyEvidence('sh-e', { state: 'succeeded', exit_kind: 'exited', exit_status: '0' }, { expectedRevision: 0, now: 7100 });
  assert.equal(first.task.finished_at, 7100);

  // 重复对账：reducer 对已确认终态返回空 patch（真实 reconcile 路径）。
  let row = await rowOf(store, 'sh-e');
  const repeatPatch = reduceTask(row, {
    kind: 'receipt', unit: row.unit, systemdInvocationId: 'b'.repeat(32),
    serviceResult: 'success', exitKind: 'exited', exitStatus: '0',
  });
  assert.deepEqual(repeatPatch, {}, '已确认终态不得被 receipt 再次改写');
  const afterRepeat = await store.applyEvidence('sh-e', repeatPatch, { expectedRevision: row.revision, now: 9999 });
  assert.equal(afterRepeat.changed, false, '空 patch 不得推进 revision / 改写时间');
  assert.equal(afterRepeat.task.finished_at, 7100);

  // 迟到的终态证据即使显式携带 finished_at 也不得覆写。
  row = await rowOf(store, 'sh-e');
  const late = await store.applyEvidence('sh-e', {
    state: 'succeeded', cause: 'late-evidence', finished_at: 123456,
  }, { expectedRevision: row.revision, now: 9999 });

  assert.equal(late.changed, true);
  assert.equal(late.task.finished_at, 7100, '已有非空 finished_at 必须保持不变');
  assert.equal(late.task.cause, 'late-evidence', '其它字段仍可正常归并');
}));

bounded('FINISHED-F 单调下限：时钟回拨不得写出早于 created_at/started_at 的值', withStore(async (store) => {
  await store.createIntent(intent('sh-f', 5000), { maxConcurrent: 16, maxPendingOperations: 64 });
  await store.markStartAttempted('sh-f', { state: 'starting', startedAt: 6000, expectedRevision: 0 });
  const rec = await store.applyEvidence('sh-f', { state: 'failed', cause: 'clock-skew' }, { expectedRevision: 1, now: 1000 });
  assert.equal(rec.task.finished_at, 6000, '必须钳制到 max(created_at, started_at)');
}));

bounded('FINISHED-H receipt 首导终态：finished_at = importedAt；重复导入不覆写', withStore(async (store) => {
  await store.createIntent(intent('sh-h', 8000), { maxConcurrent: 16, maxPendingOperations: 64 });
  const row = await rowOf(store, 'sh-h');
  const patch = reduceTask(row, {
    kind: 'receipt', unit: row.unit, systemdInvocationId: 'c'.repeat(32),
    serviceResult: 'success', exitKind: 'exited', exitStatus: '0', receiptDigest: 'e'.repeat(64),
  });
  assert.equal(patch.state, 'succeeded');
  const res = await store.importReceipt({
    identity: 'receipt-h', handle: 'sh-h', digest: 'e'.repeat(64), importedAt: 8100, patch,
  });
  assert.equal(res.imported, true);
  assert.equal(res.task.state, 'succeeded');
  assert.equal(res.task.finished_at, 8100, 'receipt 首导终态必须落库 importedAt');

  // 同身份同内容重复导入：duplicate，不改写任何字段。
  const row2 = await rowOf(store, 'sh-h');
  const dup = await store.importReceipt({
    identity: 'receipt-h', handle: 'sh-h', digest: 'e'.repeat(64), importedAt: 9999, patch: {},
  });
  assert.equal(dup.duplicate, true);
  assert.equal(dup.task.finished_at, 8100);
  assert.equal(row2.revision, (await rowOf(store, 'sh-h')).revision);
}));

bounded('FINISHED-I 非终态 patch 不得写入 finished_at（避免 state=running 但带终态时间）', withStore(async (store) => {
  await store.createIntent(intent('sh-i', 9000), { maxConcurrent: 16, maxPendingOperations: 64 });
  const rec = await store.applyEvidence('sh-i', {
    state: 'running', cause: 'late-but-not-terminal', finished_at: 12345,
  }, { expectedRevision: 0, now: 9500 });
  assert.equal(rec.task.state, 'running');
  assert.equal(rec.task.finished_at, null, '非终态迁移里的 finished_at 必须被忽略');
}));

// ── controller 真实路径（同源时钟） ──
function makeClient() {
  return {
    async connect() {},
    async probe() { return { ok: true }; },
    async start() { return { jobId: 'job-finished-at' }; },
    async stop() { return {}; },
    async inspect(payload) {
      return {
        unit: payload.unit,
        loadState: 'loaded',
        activeState: 'inactive',
        result: 'success',
        invocationId: 'ab'.repeat(16),
        execMainCode: 0,
        execMainStatus: 0,
      };
    },
    async subscribe() { return () => {}; },
    async resetFailed() { return {}; },
    async disconnect() { return {}; },
  };
}

function makeReader() {
  return { async readWindow() { return { code: 'OK_END', records: [], nextCursor: null, complete: true }; } };
}

bounded('FINISHED-G controller 使用注入 clock（同源），不在 worker 侧取墙钟', async () => {
  const dir = tmp();
  let tick = 1000;
  const clock = () => { tick += 1; return tick; };
  const store = createTaskStore({ dataDir: dir, installId: POLICY.installId });
  const ctrl = createTaskController({
    store, client: makeClient(), reader: makeReader(), clock, policy: POLICY,
  });
  try {
    await ctrl.initialize();
    const run = await ctrl.run({ command: 'echo done', background: true, requestId: 'fin-g-1' }, {});
    assert.equal(run.status, 'success', JSON.stringify(run));
    const handle = run.data.handle;
    const row = (await store.getTask(handle)).task;
    assert.equal(row.state, 'succeeded');
    assert.ok(Number.isSafeInteger(row.started_at) && row.started_at > 0, 'started_at 必须回填');
    assert.ok(Number.isSafeInteger(row.finished_at), `finished_at 必须为整数毫秒：${row.finished_at}`);
    assert.ok(row.finished_at >= row.created_at);
    assert.ok(row.finished_at >= row.started_at);
    assert.ok(row.finished_at <= tick, 'finished_at 必须来自注入的 clock（不得是 worker 墙钟）');
    assert.ok(row.finished_at > row.created_at, '终态时刻应晚于创建时刻');
  } finally {
    await ctrl.shutdown().catch(() => {});
    rm(dir);
  }
});
