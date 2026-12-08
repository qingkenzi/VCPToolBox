'use strict';
/**
 * T1-1 唤醒与调度修复契约单测（含故障注入）：
 *  1) watch-loop：即时请求抢占 300ms 周期定时器（保持单 timer 纪律）
 *  2) watch-loop：在途 handle 收到新事件不并发、收尾立即补跑一次
 *  3) watch-loop：并发槽位释放后队列非空立即续排（不等 300ms）
 *  4) watch-loop：重复/乱序/已停 handle 故障注入，不复活、不越界、可收敛
 *  5) controller：receipt 落盘即时唤醒 boundedWait（含 reconcile 在途到达不丢唤醒）
 *  6) controller：事件漏发/监听失效故障注入下，仍凭轮询兜底在有界时间内收敛且不重复执行
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '..');
const { createWatchLoop, DEFAULT_INTERVAL_MS, MAX_CONCURRENT } = require(path.join(ROOT, 'runtime/tasks/watch-loop.js'));
const { createTaskController } = require(path.join(ROOT, 'runtime/tasks/controller.js'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('T1-1-01 watch-loop: 即时请求抢占已排定 300ms 定时器，且维持单 timer 纪律', async () => {
  assert.equal(DEFAULT_INTERVAL_MS, 300);
  let activeTimers = 0;
  let maxActiveTimers = 0;
  const wrappedTimers = {
    setTimeout(fn, ms) {
      activeTimers += 1;
      maxActiveTimers = Math.max(maxActiveTimers, activeTimers);
      const t = setTimeout(() => {
        activeTimers -= 1;
        fn();
      }, ms);
      return t;
    },
    clearTimeout(t) {
      activeTimers = Math.max(0, activeTimers - 1);
      clearTimeout(t);
    },
  };

  let calls = 0;
  const timestamps = [];
  const loop = createWatchLoop({
    observe: async () => {
      calls += 1;
      timestamps.push(Date.now());
    },
    maxPending: 8,
    timers: wrappedTimers,
  });

  loop.watchHandle('h1');
  loop.start();
  await sleep(30);
  assert.equal(calls, 1, '首次 start 应立即执行一次观察');

  // 此时 300ms 周期定时器已排定；立即触发新事件应抢占定时器
  const tReq = Date.now();
  loop.requestObservation('h1');
  await sleep(60);
  assert.equal(calls, 2, 'requestObservation 必须抢占 300ms 周期定时器立即执行');
  assert.ok(timestamps[1] - tReq < 120, `抢占延迟应远小于 300ms，实际 ${timestamps[1] - tReq}ms`);
  assert.ok(maxActiveTimers <= 1, `单 timer 纪律不得被破坏，最大并发 timer=${maxActiveTimers}`);

  loop.beginWatchShutdown();
  await loop.drainWatchWork();
});

test('T1-1-02 watch-loop: 在途期间收到新事件不并发，收尾后立即补跑一次', async () => {
  let running = 0;
  let maxRunning = 0;
  let calls = 0;
  let releaseFirst = null;
  const firstEntered = new Promise((r) => { releaseFirst = r; });
  let allowFirstFinish = null;
  const firstGate = new Promise((r) => { allowFirstFinish = r; });

  const loop = createWatchLoop({
    observe: async () => {
      calls += 1;
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      if (calls === 1) {
        releaseFirst();
        await firstGate;
      }
      running -= 1;
    },
    maxPending: 8,
  });

  loop.watchHandle('h-inflight');
  loop.start();
  await firstEntered;

  // 在途期间连发 5 次重复事件：不得并发，且仅补跑一次
  for (let i = 0; i < 5; i += 1) loop.requestObservation('h-inflight');
  assert.equal(maxRunning, 1, '同一 handle 在途时不得并发');

  const tFinish = Date.now();
  allowFirstFinish();
  await sleep(80);
  assert.equal(calls, 2, '在途期间收到的事件必须在收尾后立即补跑一次');
  assert.equal(maxRunning, 1, '全程不得并发');
  assert.ok(Date.now() - tFinish < 200, '补跑不得等待 300ms 周期');

  loop.beginWatchShutdown();
  await loop.drainWatchWork();
});

test('T1-1-03 watch-loop: 槽位释放后队列非空立即续排（不等 300ms）', async () => {
  assert.equal(MAX_CONCURRENT, 2);
  let maxRunning = 0;
  let running = 0;
  const done = [];
  const loop = createWatchLoop({
    observe: async (h) => {
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      await sleep(25);
      done.push(h);
      running -= 1;
    },
    maxPending: 8,
  });

  const t0 = Date.now();
  for (const h of ['h1', 'h2', 'h3', 'h4']) loop.watchHandle(h);
  loop.start();
  await sleep(160);

  assert.equal(done.length, 4, `4 个 25ms 任务（2 并发）应在 160ms 内全部完成，实际完成 ${done.length}`);
  assert.ok(Date.now() - t0 < 280, '不得退化为 300ms 周期等待');
  assert.ok(maxRunning <= 2, `默认并发上限应 <= 2，实际 ${maxRunning}`);

  loop.beginWatchShutdown();
  await loop.drainWatchWork();
});

test('T1-1-04 watch-loop: 故障注入（重复、乱序、已停 handle）不复活且可收敛', async () => {
  const seen = new Map();
  let releaseA = null;
  const aStarted = new Promise((r) => { releaseA = r; });
  let finishA = null;
  const aGate = new Promise((r) => { finishA = r; });

  const loop = createWatchLoop({
    observe: async (h) => {
      seen.set(h, (seen.get(h) || 0) + 1);
      if (h === 'h-stop' && seen.get(h) === 1) {
        releaseA();
        await aGate;
      }
    },
    maxPending: 8,
  });

  loop.watchHandle('h-stop');
  loop.watchHandle('h-live');
  loop.start();
  await aStarted;

  // 在途时先打脏，再显式 stopWatching，再注入大量乱序/重复/未知 handle 事件
  loop.requestObservation('h-stop');
  loop.stopWatching('h-stop');
  for (let i = 0; i < 20; i += 1) {
    loop.requestObservation('h-stop');
    loop.requestObservation('h-unknown-' + i);
    loop.requestObservation('h-live');
  }
  finishA();
  await sleep(80);

  assert.equal(seen.get('h-stop'), 1, 'stopWatching 后即便此前在途打脏，也不得补跑复活');
  assert.equal(seen.has('h-unknown-0'), false, '未注册 handle 不得被观察');
  assert.ok((seen.get('h-live') || 0) >= 1, '正常存活 handle 必须持续收敛');

  loop.beginWatchShutdown();
  await loop.drainWatchWork();
});

function makeControllerFixture({ pollIntervalMs = 2000, inspectDelayMs = 0, bootId = 'boot-t11' } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-t11-'));
  const receiptDir = path.join(tmpDir, 'receipts');
  fs.mkdirSync(receiptDir, { recursive: true, mode: 0o700 });

  const tasks = new Map();
  const requests = new Map();
  let startCount = 0;
  let inspectCount = 0;

  const store = {
    async open() { return { installId: 'inst-t11' }; },
    async close() { return { closed: true }; },
    async probe() { return { ok: true }; },
    async createIntent(task) {
      const row = {
        revision: 0,
        state: task.state || 'queued',
        start_outcome: 'not_sent',
        termination: 'not_requested',
        stop_dispatch_state: 'not_sent',
        recovery_stalled: false,
        recovery_no_progress: 0,
        recovery_progress_key: null,
        systemd_invocation_id: null,
        receipt_digest: null,
        service_result: null,
        exit_kind: null,
        exit_status: null,
        cause: null,
        stop_requested_at: null,
        stop_request_id: null,
        stop_ack_at: null,
        stop_ack_request_id: null,
        stop_ack_invocation_id: null,
        stop_ack_boot_id: null,
        ...task,
      };
      if (tasks.has(row.handle)) throw Object.assign(new Error('dup'), { code: 'DUPLICATE' });
      tasks.set(row.handle, row);
      if (row.request_id) requests.set(row.request_id, row.handle);
      return { created: true, task: { ...row } };
    },
    async markStartAttempted(handle, { state, startedAt, expectedRevision, patch } = {}) {
      const cur = tasks.get(handle);
      if (!cur) throw Object.assign(new Error('nf'), { code: 'NOT_FOUND' });
      if (Number.isInteger(expectedRevision) && cur.revision !== expectedRevision) throw Object.assign(new Error('rev'), { code: 'REVISION_CONFLICT' });
      const next = { ...cur, ...(patch || {}), state: state ?? cur.state, started_at: startedAt ?? cur.started_at, start_attempted: true, revision: cur.revision + 1 };
      tasks.set(handle, next);
      return { changed: true, task: { ...next } };
    },
    async recordStartOutcome(handle, { startOutcome, systemdInvocationId, state, uncertaintyReason, expectedRevision, patch } = {}) {
      const cur = tasks.get(handle);
      if (!cur) throw Object.assign(new Error('nf'), { code: 'NOT_FOUND' });
      if (Number.isInteger(expectedRevision) && cur.revision !== expectedRevision) throw Object.assign(new Error('rev'), { code: 'REVISION_CONFLICT' });
      const next = {
        ...cur,
        ...(patch || {}),
        start_outcome: startOutcome ?? cur.start_outcome,
        systemd_invocation_id: systemdInvocationId ?? cur.systemd_invocation_id,
        state: state ?? cur.state,
        uncertainty_reason: uncertaintyReason ?? cur.uncertainty_reason,
        revision: cur.revision + 1,
      };
      tasks.set(handle, next);
      return { changed: true, task: { ...next } };
    },
    async getTask(handle) {
      const cur = tasks.get(handle);
      return { task: cur ? { ...cur } : null };
    },
    async getTaskByUnit() {
      return { task: null };
    },
    async lookupRequest(requestId) {
      const h = requests.get(requestId);
      return h ? { task: { ...tasks.get(h) } } : { task: null };
    },
    async listUnresolved() {
      return { tasks: [], limit: 100 };
    },
    async applyEvidence(handle, patch, { expectedRevision } = {}) {
      const cur = tasks.get(handle);
      if (!cur) throw Object.assign(new Error('nf'), { code: 'NOT_FOUND' });
      if (Number.isInteger(expectedRevision) && cur.revision !== expectedRevision) throw Object.assign(new Error('rev'), { code: 'REVISION_CONFLICT' });
      const next = { ...cur, ...(patch || {}), revision: cur.revision + 1 };
      tasks.set(handle, next);
      return { changed: true, task: { ...next } };
    },
    async importReceipt({ handle, digest, patch }) {
      const cur = tasks.get(handle);
      if (!cur) throw Object.assign(new Error('nf'), { code: 'NOT_FOUND' });
      if (cur.receipt_digest && cur.receipt_digest === digest) {
        return { imported: false, duplicate: true, task: { ...cur } };
      }
      const next = { ...cur, ...(patch || {}), receipt_digest: digest, revision: cur.revision + 1 };
      tasks.set(handle, next);
      return { imported: true, duplicate: false, task: { ...next } };
    },
    async expireConfirmed() { return { removed: 0, handles: [] }; },
    async stats() { return { active: tasks.size, unresolved: tasks.size }; },
  };

  const client = {
    async connect() {},
    async disconnect() {},
    async probe() { return { ok: true, unifiedCgroup: true }; },
    async start(spec) {
      startCount += 1;
      return { jobId: 'job-1', unit: spec.unit, jobPath: '/org/freedesktop/systemd1/job/1', invocationId: 'a'.repeat(32) };
    },
    async inspect(id) {
      inspectCount += 1;
      if (inspectDelayMs > 0) await sleep(inspectDelayMs);
      return {
        unit: id.unit,
        loadState: 'loaded',
        activeState: 'active',
        subState: 'running',
        invocationId: 'a'.repeat(32),
        result: 'success',
        execMainCode: 0,
        execMainStatus: 0,
      };
    },
    async subscribe() { return () => {}; },
    async stop() { return { stopSent: 'confirmed' }; },
    async resetFailed() {},
  };

  const reader = {
    async readWindow() {
      return { code: 'OK_END', records: [{ message: Buffer.from('ok-line'), encoding: 'utf8', cut: false }], nextCursor: null, complete: true };
    },
  };

  const controller = createTaskController({
    store,
    client,
    reader,
    policy: {
      unitPrefix: 'vcp-t11-',
      installId: 'inst-t11',
      helperPath: '/bin/true',
      helperReceiptDir: receiptDir,
      bootId,
      pollIntervalMs,
    },
  });

  function writeReceipt(handle, unit) {
    const payload = {
      version: 1,
      installId: 'inst-t11',
      handle,
      bootId,
      unit,
      systemdInvocationId: 'a'.repeat(32),
      serviceResult: 'success',
      exitKind: 'exited',
      exitStatus: '0',
      writtenRealtime: null,
      writtenMonotonic: null,
    };
    const tmp = path.join(receiptDir, `.${handle}.tmp`);
    const dst = path.join(receiptDir, `${handle}.receipt.json`);
    fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
    fs.renameSync(tmp, dst);
  }

  return {
    controller,
    receiptDir,
    tasks,
    writeReceipt,
    getStartCount: () => startCount,
    getInspectCount: () => inspectCount,
    cleanup() { fs.rmSync(tmpDir, { recursive: true, force: true }); },
  };
}

test('T1-1-05 controller: receipt 落盘即时唤醒 boundedWait（含 reconcile 在途到达不丢唤醒）', async () => {
  // 故意将 pollIntervalMs 拉长到 2000ms，并将 inspect 延迟 60ms，制造“receipt 在 reconcile 在途到达”竞态
  const fx = makeControllerFixture({ pollIntervalMs: 2000, inspectDelayMs: 60 });
  try {
    await fx.controller.initialize();
    const t0 = Date.now();
    const runPromise = fx.controller.run({ command: 'echo ok', cwd: '/tmp', timeout: 5, requestId: 't11-req-wake' });

    // 等待任务行落库并进入首个 inspect 在途窗口，然后写入 receipt
    let handle = null;
    let unit = null;
    for (let i = 0; i < 40; i += 1) {
      if (fx.tasks.size > 0) {
        const row = [...fx.tasks.values()][0];
        handle = row.handle;
        unit = row.unit;
        break;
      }
      await sleep(5);
    }
    assert.ok(handle, '任务意图必须已创建');
    await sleep(20); // 此时处于 60ms inspect 在途期间
    fx.writeReceipt(handle, unit);

    const res = await runPromise;
    const elapsed = Date.now() - t0;
    assert.equal(res.status, 'success');
    assert.equal(res.task.state, 'succeeded');
    assert.equal(fx.getStartCount(), 1, '不得重复执行');
    assert.ok(elapsed < 500, `receipt 在途到达应立即唤醒收敛（poll=2000ms），实际耗时 ${elapsed}ms`);
  } finally {
    await fx.controller.shutdown();
    fx.cleanup();
  }
});

test('T1-1-06 controller: 故障注入（fs.watch 失效/事件漏发）仍凭轮询兜底有界收敛且不重复执行', async () => {
  const origWatch = fs.watch;
  fs.watch = () => { throw Object.assign(new Error('EMFILE simulated'), { code: 'EMFILE' }); };
  const fx = makeControllerFixture({ pollIntervalMs: 250, inspectDelayMs: 0 });
  try {
    await fx.controller.initialize();
    const t0 = Date.now();
    const runPromise = fx.controller.run({ command: 'echo fallback', cwd: '/tmp', timeout: 5, requestId: 't11-req-drop' });

    let handle = null;
    let unit = null;
    for (let i = 0; i < 40; i += 1) {
      if (fx.tasks.size > 0) {
        const row = [...fx.tasks.values()][0];
        handle = row.handle;
        unit = row.unit;
        break;
      }
      await sleep(5);
    }
    assert.ok(handle, '任务意图必须已创建');
    await sleep(40);
    fx.writeReceipt(handle, unit);

    const res = await runPromise;
    const elapsed = Date.now() - t0;
    assert.equal(res.status, 'success');
    assert.equal(res.task.state, 'succeeded');
    assert.equal(fx.getStartCount(), 1, '事件漏发后不得重复执行');
    assert.ok(elapsed < 1200, `事件漏发时必须在轮询兜底内有界收敛，实际 ${elapsed}ms`);
  } finally {
    fs.watch = origWatch;
    await fx.controller.shutdown();
    fx.cleanup();
  }
});