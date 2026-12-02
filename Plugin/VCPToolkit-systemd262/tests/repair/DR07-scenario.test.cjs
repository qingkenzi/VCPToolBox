'use strict';
/**
 * tests/repair/DR07-scenario.test.cjs — DR-07 场景级验收（确定性门禁 + 认知循环指标）。
 *
 * 层级：L2/L3（真实 runtime/入口/controller；fake 平台，真实临时文件）。
 * 目的：把审查的“少调用、少决策、少出错”转成可测断言，而非印象。
 * 注意：fake 驱动器不能冒充真实模型性能基准；此处只验证确定性的机械门禁。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fsp = require('node:fs/promises');

const WORK = path.resolve(__dirname, '..', '..');
const { createRuntime } = require(path.join(WORK, 'runtime', 'runtime.js'));
const { createRegistry } = require(path.join(WORK, 'runtime', 'registry.js'));
const { createWriteFileAdapter } = require(path.join(WORK, 'runtime', 'adapters', 'writeFile.js'));
const { createEditFileAdapter } = require(path.join(WORK, 'runtime', 'adapters', 'editFile.js'));
const { createReadFileAdapter } = require(path.join(WORK, 'runtime', 'adapters', 'readFile.js'));
const { createSearchAdapter } = require(path.join(WORK, 'runtime', 'adapters', 'search.js'));
const { readExecute } = require(path.join(WORK, 'tools', 'ReadFile.js'));
const { writeExecute } = require(path.join(WORK, 'tools', 'WriteFile.js'));
const { editExecute } = require(path.join(WORK, 'tools', 'EditFile.js'));
const { searchExecute } = require(path.join(WORK, 'tools', 'Search.js'));
const { createTaskController } = require(path.join(WORK, 'runtime', 'tasks', 'controller.js'));

const bounded = (name, fn, timeout = 20000) => test(name, { timeout }, fn);
async function tmpDir() { return fsp.mkdtemp(path.join(os.tmpdir(), 'vcp-dr07-')); }
function fileRuntime(cwd) {
  return createRuntime({
    registry: createRegistry({
      ...createReadFileAdapter(readExecute),
      ...createWriteFileAdapter(writeExecute),
      ...createEditFileAdapter(editExecute),
      ...createSearchAdapter(searchExecute),
    }),
    config: { cwd, limits: { budget: { maxBytes: 4 * 1024 * 1024, maxLines: 20000 } } },
  });
}

// 场景 A：写后即验证，无需 Agent 再发一次固定 ReadFile 确认。
bounded('DR07-A 一次 Write 完成发布+验证（无需额外确认读取）', async () => {
  const dir = await tmpDir();
  const target = path.join(dir, 'a.txt');
  const runtime = fileRuntime(dir);
  await runtime.initialize();
  try {
    const w = await runtime.execute({ tool: 'WriteFile', path: 'a.txt', content: 'hello world' });
    assert.equal(w.status, 'success');
    assert.equal(w.result.data.mutation.state, 'committed');
    assert.equal(w.result.data.mutation.verified, true);
    assert.equal(w.result.data.mutation.durability, 'confirmed');
  } finally { await runtime.shutdown(); }
});

// 场景 B：一次读取即可得到编辑所需全部证据（正文 + 全文 Hash + 续接）。
bounded('DR07-B 一次 Read 给出 Hash 与结构化续接', async () => {
  const dir = await tmpDir();
  const target = path.join(dir, 'b.txt');
  await fsp.writeFile(target, 'one\ntwo\nthree\n', { flag: 'wx' });
  const runtime = fileRuntime(dir);
  await runtime.initialize();
  try {
    const r = await runtime.execute({ tool: 'ReadFile', path: 'b.txt' });
    assert.equal(r.status, 'success');
    assert.match(r.result.output, /[FILE_HASH: [0-9a-f]{64}]/);
    assert.equal(r.result.meta.complete, true);
    assert.equal(r.result.data.canReadWhole, true);
  } finally { await runtime.shutdown(); }
});

// 场景 C：Edit 使用同一次读取的 Hash 即可完成，无需再读。
bounded('DR07-C 用同一次 Read 的 Hash 直接 Edit（内部完成版本校验）', async () => {
  const dir = await tmpDir();
  const target = path.join(dir, 'c.txt');
  await fsp.writeFile(target, 'alpha\nbeta\n', { flag: 'wx' });
  const runtime = fileRuntime(dir);
  await runtime.initialize();
  try {
    const r = await runtime.execute({ tool: 'ReadFile', path: 'c.txt' });
    const hashMatch = r.result.output.match(/\[FILE_HASH: ([0-9a-f]{64})\]/);
    assert.ok(hashMatch, '应能从一次读取得到 Hash');
    const e = await runtime.execute({ tool: 'EditFile', path: 'c.txt', expectedHash: hashMatch[1], edits: [{ oldText: 'beta', newText: 'gamma' }] });
    assert.equal(e.status, 'success');
    assert.equal(e.result.data.mutation.verified, true);
    assert.equal(await fsp.readFile(target, 'utf8'), 'alpha\ngamma\n');
  } finally { await runtime.shutdown(); }
});

// 场景 D：Search 无匹配时是“干净的完整结果”，不伪造可执行续接。
bounded('DR07-D Search 完整无匹配时 nextAction 不伪造推进', async () => {
  const dir = await tmpDir();
  await fsp.writeFile(path.join(dir, 'd.txt'), 'nothing here\n', { flag: 'wx' });
  const res = await searchExecute({ pattern: 'zzz-not-present', path: dir, literal: true }, { budget: { maxBytes: 1024 * 1024, maxLines: 5000 } });
  assert.equal(res.data.matchCount, 0);
  assert.equal(res.meta.complete, true);
  assert.equal(res.data.nextAction, undefined, '完整无匹配不应给续接');
});

// 场景 E：确定性门禁 —— 未发送却确认=0；终态后观察退出。
bounded('DR07-E 终态后观察/清理有界（确定性门禁）', async () => {
  const tasks = new Map();
  const calls = { start: 0, inspect: 0, reset: 0 };
  function seed(handle, extra = {}) {
    const row = {
      handle, unit: `vcp-dr07-${handle.slice(3)}.service`, install_id: 'inst-dr07', boot_id: 'boot-dr07',
      revision: 0, created_at: 1, command: 'F', cwd: '/', state: 'running', start_attempted: true,
      start_outcome: 'accepted', termination: 'not_requested', stop_dispatch_state: 'not_sent',
      systemd_invocation_id: null, cause: null, recovery_stalled: false, recovery_no_progress: 0,
      recovery_progress_key: null, exit_status: null, ...extra,
    };
    tasks.set(handle, row); return row;
  }
  const store = {
    async open() {}, async close() {}, async listUnresolved() { return { tasks: [] }; },
    async getTask(h) { return { task: tasks.has(h) ? { ...tasks.get(h) } : null }; },
    async applyEvidence(h, patch, { expectedRevision } = {}) {
      const row = tasks.get(h); if (!row) throw Object.assign(new Error('missing'), { code: 'NOT_FOUND' });
      if (Number.isInteger(expectedRevision) && row.revision !== expectedRevision) throw Object.assign(new Error('CAS'), { code: 'REVISION_CONFLICT' });
      Object.assign(row, patch); row.revision += 1; return { changed: true, task: { ...row } };
    },
    async createIntent(t) { return { created: true, task: seed(t.handle, { ...t, start_attempted: false, start_outcome: 'not_sent' }) }; },
    async markStartAttempted(h, o) { return store.applyEvidence(h, { state: o.state || 'starting', start_attempted: true, started_at: o.startedAt }, { expectedRevision: o.expectedRevision }); },
    async recordStartOutcome(h, o) { return store.applyEvidence(h, { ...o.patch, state: o.state, start_outcome: o.startOutcome, uncertainty_reason: o.uncertaintyReason ?? null }, { expectedRevision: o.expectedRevision }); },
    async recordStopRequest() { throw new Error('unused'); },
    async lookupRequest() { return { kind: 'missing' }; },
    async importReceipt() { return { imported: false, duplicate: true, task: null }; },
  };
  const client = {
    async connect() {}, async probe() { return { ok: true }; }, async disconnect() {},
    async start() { calls.start += 1; return { jobId: 'j' }; }, async stop() { return {}; },
    async inspect(id) { calls.inspect += 1; return { unit: id.unit, invocationId: 'a'.repeat(32), loadState: 'loaded', activeState: 'failed', result: 'exit-code', execMainCode: 0, execMainStatus: 0 }; },
    async subscribe() { return () => {}; }, async resetFailed() { calls.reset += 1; return {}; },
  };
  const reader = { async readWindow() { return { code: 'OK_END', records: [], complete: true, nextCursor: null }; } };
  const ctrl = createTaskController({
    store, client, reader, ids: { handle: () => 'sh-dr07' },
    policy: { unitPrefix: 'vcp-dr07-', installId: 'inst-dr07', bootId: 'boot-dr07', helperPath: '/tmp/h', helperReceiptDir: '/tmp/r', cwd: '/', defaultAwaitTimeoutS: 1, pollIntervalMs: 50, stopWaitMs: 10 },
  });
  await ctrl.initialize();
  try {
    const r = await ctrl.run({ command: 'F', requestId: 'dr07', background: true });
    const handle = r.data.handle;
    assert.equal(calls.start, 1, 'Start 恰好一次');
    assert.equal(tasks.get(handle).start_outcome, 'accepted');
    await new Promise((res) => setTimeout(res, 900));
    assert.equal(tasks.get(handle).state, 'failed');
    const stats = ctrl.getWatchStats();
    assert.equal(stats.registered, 0, '终态后观察应退出');
    const resetOnce = calls.reset;
    await new Promise((res) => setTimeout(res, 900));
    assert.equal(calls.reset, resetOnce, '终态清理不得持续重复');
  } finally { await ctrl.shutdown(); }
});
