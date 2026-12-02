'use strict';
/**
 * tests/audit-fixes.test.cjs — 2026-11-29 审计修复回归守护（P1-1 / P1-2 / P2-1 / P2-2 / P2-3）。
 *
 * 守护范围：
 *   1. P1-1: ShellAwait 对运行中任务传入非法/跨任务 cursor 时 0ms fail-fast，不阻塞满 timeout，
 *            且返回的 nextAction 不带 cursor；
 *   2. P1-2: normalizeProtocolV1 对 status='cancelled' 保留受控非空 error.message，
 *            空串仍回落安全文案，且不扩大非白名单 error 码的透传面；
 *   3. P2-1: cursor.js / journal.js 保留受控枚举 reason，不再被 INVALID_CURSOR 吞掉；
 *   4. P2-2: decodeSearchArgs 对 limit 实行严格校验（1..10000），与 tools/Search.js 单一事实源；
 *   5. P2-3: EditFile 缺失/空/非法 edits 附带受控类型诊断 (got ...)。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const W = path.resolve(__dirname, '..');
const { createTaskController } = require(path.join(W, 'runtime', 'tasks', 'controller.js'));
const { encodeCursor, decodeCursor, cursorFor } = require(path.join(W, 'runtime', 'tasks', 'cursor.js'));
const { createJournalReader } = require(path.join(W, 'runtime', 'tasks', 'journal.js'));
const { normalizeProtocolV1 } = require(path.join(W, 'runtime', 'result.js'));
const { decodeSearchArgs } = require(path.join(W, 'runtime', 'adapters', 'search.js'));
const { editExecute } = require(path.join(W, 'tools', 'EditFile.js'));

const bounded = (name, fn, timeout = 5000) => test(name, { timeout }, fn);

const POLICY = Object.freeze({
  unitPrefix: 'vcp-af-',
  installId: 'inst-af',
  helperPath: '/tmp/vcp-af-helper',
  helperReceiptDir: '/tmp/vcp-af-receipts',
  bootId: 'boot-af',
  pollIntervalMs: 200,
  defaultAwaitTimeoutS: 30,
  maxPendingObservations: 64,
  stopWaitMs: 2000,
  stopGraceMs: 200,
  cursorSecret: 'audit-fix-test-secret',
});

function makeRunningController(rowOverrides = {}) {
  const row = {
    handle: 'sh-running-1',
    unit: 'vcp-af-running-1.service',
    install_id: POLICY.installId,
    boot_id: POLICY.bootId,
    systemd_invocation_id: 'inv-aaa',
    state: 'running',
    termination: 'not_requested',
    revision: 1,
    ...rowOverrides,
  };
  const store = {
    async open() { return { installId: POLICY.installId }; },
    async close() { return { closed: true }; },
    async getTask(h) { return { task: h === row.handle ? { ...row } : null }; },
    async getTaskByUnit() { return { task: null }; },
    async listUnresolved() { return { tasks: [], limit: 100 }; },
    async applyEvidence(_h, patch) { Object.assign(row, patch); row.revision += 1; return { changed: true, task: { ...row } }; },
    async importReceipt() { return { imported: false, duplicate: true, task: null }; },
    async expireConfirmed() { return { removed: 0, handles: [] }; },
    async stats() { return { active: 1, unresolved: 1 }; },
  };
  const client = {
    async connect() {},
    async probe() { return { ok: true }; },
    async start() { return { jobPath: '/job/1' }; },
    async stop() { return { jobPath: '/job/2' }; },
    async resetFailed() {},
    async subscribe() { return () => {}; },
    async inspect() { return { activeState: 'active', subState: 'running', invocationId: row.systemd_invocation_id }; },
    async disconnect() {},
  };
  const reader = {
    async readWindow() { return { code: 'OK_END', records: [], nextCursor: null, complete: true }; },
  };
  return createTaskController({ store, client, reader, policy: POLICY });
}

// ── P1-1: ShellAwait cursor fail-fast ───────────────────────────────
bounded('P1-1 ShellAwait 损坏/篡改/跨任务/错 invocation cursor 立即 fail-fast（不阻塞 30s）', async () => {
  const ctrl = makeRunningController();
  await ctrl.initialize();
  try {
    const otherTaskCursor = encodeCursor({
      h: 'sh-other-task', b: POLICY.bootId, i: 'inv-aaa', jc: 'jc-1', off: 0, n: 1,
    }, { cursorSecret: POLICY.cursorSecret });

    const wrongInvCursor = encodeCursor({
      h: 'sh-running-1', b: POLICY.bootId, i: 'inv-bbb', jc: 'jc-1', off: 0, n: 1,
    }, { cursorSecret: POLICY.cursorSecret });

    const cases = [
      { cursor: 'not-a-valid-cursor', expectReason: 'malformed' },
      { cursor: 'v1.eyJ2IjoxfQ.badmac', expectReason: 'checksum_mismatch' },
      { cursor: otherTaskCursor, expectReason: 'task_mismatch' },
      { cursor: wrongInvCursor, expectReason: 'invocation_mismatch' },
    ];

    for (const { cursor, expectReason } of cases) {
      const t0 = Date.now();
      const res = await ctrl.awaitTask({ handle: 'sh-running-1', cursor, timeout: 30 });
      const elapsed = Date.now() - t0;

      assert.ok(elapsed < 500, `cursor=${expectReason} 不应阻塞等待，实际耗时 ${elapsed}ms`);
      assert.equal(res.status, 'error');
      assert.equal(res.error.code, 'INVALID_ARGUMENT');
      assert.match(res.error.message, new RegExp(`\\(${expectReason}\\)`), `应透传原因 ${expectReason}`);
      assert.equal(res.data.nextAction.kind, 'await');
      assert.equal(res.data.nextAction.args.handle, 'sh-running-1');
      assert.equal(res.data.nextAction.args.cursor, undefined, '恢复 nextAction 不应再携带坏 cursor');
    }
  } finally {
    await ctrl.shutdown();
  }
});

// ── P1-2: CANCELLED 受控终止文案保留 ────────────────────────────────
test('P1-2 normalizeProtocolV1 对 status=cancelled 保留受控非空文案，空串回落安全文案', () => {
  const terminated = normalizeProtocolV1('ShellKill', {
    protocolVersion: 1,
    status: 'cancelled',
    output: '',
    data: { kill: 'stop_requested' },
    meta: { complete: true },
    task: { state: 'cancelled', handle: 'sh-1', termination: 'confirmed' },
    error: { code: 'CANCELLED', message: '任务已终止（state=cancelled, cause=cancelled）', retryable: false },
  }, 'inv-p1-2a');
  assert.equal(terminated.error.code, 'CANCELLED');
  assert.equal(terminated.error.message, '任务已终止（state=cancelled, cause=cancelled）');

  const aborted = normalizeProtocolV1('ShellKill', {
    protocolVersion: 1,
    status: 'cancelled',
    output: '',
    data: {},
    meta: { complete: false, partialReason: 'unknown' },
    error: { code: 'CANCELLED', message: 'kill cancelled before stop request', retryable: false },
  }, 'inv-p1-2b');
  assert.equal(aborted.error.message, 'kill cancelled before stop request');

  const blank = normalizeProtocolV1('ShellKill', {
    protocolVersion: 1,
    status: 'cancelled',
    output: '',
    data: {},
    meta: { complete: false, partialReason: 'unknown' },
    error: { code: 'CANCELLED', message: '   ', retryable: false },
  }, 'inv-p1-2c');
  assert.equal(blank.error.message, 'The operation was cancelled.');

  // 非白名单 error 码仍须走安全文案，不泄露内部路径
  const ioErr = normalizeProtocolV1('ReadFile', {
    protocolVersion: 1,
    status: 'error',
    output: '',
    data: {},
    meta: { complete: true },
    error: { code: 'IO_ERROR', message: 'EACCES: /secret/internal/path', retryable: false },
  }, 'inv-p1-2d');
  assert.equal(ioErr.error.message, 'A file I/O error occurred.');
});

// ── P2-1: cursor.js / journal.js 保留受控枚举 reason ────────────────
bounded('P2-1 cursor.js 与 journal.js 保留受控枚举 reason，不再被 INVALID_CURSOR 吞掉', async () => {
  const opts = { cursorSecret: 'test-sec' };
  const id = { installId: 'i1', bootId: 'b1', unit: 'u1.service', systemdInvocationId: 'inv1', handle: 'h1' };

  assert.throws(() => decodeCursor('', opts), (e) => e.code === 'INVALID_CURSOR' && e.reason === 'token_invalid');
  assert.throws(() => decodeCursor('bad', opts), (e) => e.code === 'INVALID_CURSOR' && e.reason === 'malformed');
  assert.throws(() => decodeCursor('v1.abc.def', opts), (e) => e.code === 'INVALID_CURSOR' && e.reason === 'checksum_mismatch');

  const otherTok = encodeCursor({ h: 'h2', b: 'b1', i: 'inv1', jc: 'j1', off: 0, n: 1 }, opts);
  assert.throws(() => cursorFor(id, otherTok, opts), (e) => e.code === 'INVALID_CURSOR' && e.reason === 'task_mismatch');

  const invTok = encodeCursor({ h: 'h1', b: 'b1', i: 'inv2', jc: 'j1', off: 0, n: 1 }, opts);
  assert.throws(() => cursorFor(id, invTok, opts), (e) => e.code === 'INVALID_CURSOR' && e.reason === 'invocation_mismatch');

  const reader = createJournalReader({
    cursorSecret: 'test-sec',
    backend: { async read() { return { records: [], endOfLog: true }; } },
  });
  const r1 = await reader.readWindow(id, 'v1.abc.def');
  assert.equal(r1.code, 'INVALID_CURSOR');
  assert.equal(r1.reason, 'checksum_mismatch');

  const r2 = await reader.readWindow(id, otherTok);
  assert.equal(r2.code, 'INVALID_CURSOR');
  assert.equal(r2.reason, 'task_mismatch');
});

// ── P2-2: Search.limit 严格校验（单一事实源） ───────────────────────
test('P2-2 decodeSearchArgs 对 limit 实行 1..10000 严格校验，与 Search.js 单一事实源', () => {
  assert.equal(decodeSearchArgs({ pattern: 'p' }).limit, undefined);
  assert.equal(decodeSearchArgs({ pattern: 'p', limit: 1 }).limit, 1);
  assert.equal(decodeSearchArgs({ pattern: 'p', limit: '50' }).limit, 50);
  assert.equal(decodeSearchArgs({ pattern: 'p', limit: 10000 }).limit, 10000);
  assert.equal(decodeSearchArgs({ pattern: 'p', limit: '10000' }).limit, 10000);

  for (const badVal of [null, 0, -5, 1.5, '1.5', 'abc', '', ' 10 ', 10001, 99999, '10001', true]) {
    assert.throws(
      () => decodeSearchArgs({ pattern: 'p', limit: badVal }),
      (e) => e.code === 'INVALID_ARGUMENT',
      `limit=${JSON.stringify(badVal)} 应抛出 INVALID_ARGUMENT`,
    );
  }
});

// ── P2-3: EditFile 缺失/非法 edits 附带类型诊断 ─────────────────────
bounded('P2-3 EditFile 缺失/空数组/非法类型 edits 附带受控类型诊断', async () => {
  const dummyHash = 'a'.repeat(64);
  const cases = [
    { edits: undefined, expect: '(got undefined)' },
    { edits: null, expect: '(got null)' },
    { edits: [], expect: '(got empty array)' },
    { edits: 123, expect: '(got number)' },
  ];
  for (const { edits, expect } of cases) {
    await assert.rejects(
      () => editExecute({ path: 'x.txt', edits, expectedHash: dummyHash }, { cwd: W }),
      (e) => e.code === 'INVALID_ARGUMENT' && e.message.includes(expect),
      `edits=${JSON.stringify(edits)} 应包含 ${expect}`,
    );
  }
});