'use strict';
/**
 * Shell 结果合同回归：取消归因与日志完整性正交；成功清除旧 cause。
 * 真实 adapter/controller/reducer/normalizer + 内存 store、fake client/reader。
 * 不连接 D-Bus、不执行命令、不启动 helper；唯一磁盘 I/O 是临时空 receipt 目录。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTaskController } = require('../runtime/tasks/controller.js');
const { reduceTask } = require('../runtime/tasks/reducer.js');
const { createShellAdapters } = require('../runtime/adapters/shell.js');
const { normalizeProtocolV1 } = require('../runtime/result.js');
const { encodeCursor } = require('../runtime/tasks/cursor.js');

const HANDLE = 'sh-result-contract';
const UNIT = 'vcp-g0-result-contract.service';
const BOOT = 'boot-result-contract';
const INVOCATION = 'a'.repeat(32);

function taskRow(overrides = {}) {
  return {
    handle: HANDLE, unit: UNIT, install_id: 'inst-result-contract', boot_id: BOOT,
    systemd_invocation_id: INVOCATION, revision: 1, created_at: 1,
    state: 'running', command: 'never executed by the fake client', cwd: '/',
    start_outcome: 'accepted', cause: null, uncertainty_reason: null,
    termination: 'not_requested', stop_requested_at: null, stop_request_id: null,
    stop_dispatch_state: 'not_sent', stop_ack_at: null, receipt_digest: null,
    ...overrides,
  };
}

function receipt(overrides = {}) {
  return {
    kind: 'receipt', unit: UNIT, bootId: BOOT, systemdInvocationId: INVOCATION,
    serviceResult: 'success', exitKind: 'exited', exitStatus: '0',
    receiptDigest: 'fixture-receipt', ...overrides,
  };
}

function cancelledRow() {
  const row = taskRow({ stop_requested_at: 1, stop_request_id: 'stop-fixture', stop_dispatch_state: 'uncertain' });
  return { ...row, ...reduceTask(row, receipt({ serviceResult: 'signal', exitKind: 'killed', exitStatus: 'TERM' })) };
}

function fixture(t, { initial = taskRow(), window = 'partial', stopReply = 'uncertain', snapshot = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-shell-result-'));
  const row = { ...initial };
  const calls = { start: 0, stop: 0, read: 0 };
  const patchRow = (patch, expectedRevision) => {
    if (expectedRevision !== undefined) assert.equal(expectedRevision, row.revision);
    Object.assign(row, patch);
    row.revision += 1;
    return { changed: true, task: { ...row } };
  };
  const store = {
    async open() {}, async close() {},
    async getTask(handle) { return { task: handle === row.handle ? { ...row } : null }; },
    async listUnresolved() { return { tasks: [] }; },
    async createIntent() { return { created: false, task: { ...row } }; },
    async lookupRequest() { return { kind: 'found', handle: row.handle, task: { ...row } }; },
    async applyEvidence(_h, patch, { expectedRevision } = {}) { return patchRow(patch, expectedRevision); },
    async recordStopRequest(_h, { at, stopRequestId, patch, expectedRevision }) {
      return patchRow({ ...patch, stop_requested_at: at, stop_request_id: stopRequestId, termination: 'requested' }, expectedRevision);
    },
    async importReceipt() { throw new Error('fixture receipt directory must remain empty'); },
  };
  const client = {
    async connect() {}, async probe() { return { ok: true }; }, async disconnect() {},
    async subscribe() { return () => {}; }, async resetFailed() {},
    async inspect() { return snapshot; },
    async start() { calls.start += 1; throw new Error('tests must never submit a new command'); },
    async stop() {
      calls.stop += 1;
      // 已登记停止意图，观察到信号终态，但 Stop 的回包可能丢失。
      patchRow(reduceTask(row, receipt({ serviceResult: 'signal', exitKind: 'killed', exitStatus: 'TERM' })));
      if (stopReply === 'uncertain') throw Object.assign(new Error('fake lost reply'), { code: 'TIMEOUT' });
      return {};
    },
  };
  const cursor = encodeCursor({ h: HANDLE, b: BOOT, i: INVOCATION, jc: 'previous-record', off: 3, n: 1 });
  const nextCursor = encodeCursor({ h: HANDLE, b: BOOT, i: INVOCATION, jc: 'next-record', off: 6, n: 2 });
  const reader = {
    async readWindow() {
      calls.read += 1;
      if (window === 'unavailable') return { code: 'LOG_UNAVAILABLE' };
      if (window === 'cancelled') return { code: 'EXTERNAL_CANCEL' };
      if (window === 'idle') return { code: 'OK_END', records: [], nextCursor: null, complete: true };
      return {
        code: window === 'done' ? 'OK_END' : 'OK_LIMIT',
        records: [{ journalCursor: 'next-record', message: Buffer.from('output'), encoding: 'utf8' }],
        nextCursor: window === 'done' ? null : nextCursor,
        complete: window === 'done', partialReason: window === 'done' ? undefined : 'limit',
      };
    },
  };
  const ctrl = createTaskController({
    store, client, reader,
    policy: {
      unitPrefix: 'vcp-g0-', installId: row.install_id, bootId: BOOT,
      helperPath: path.join(dir, 'unused-helper'), helperReceiptDir: dir,
      stopWaitMs: 300, stopGraceMs: 200,
    },
  });
  t.after(async () => {
    try { await ctrl.shutdown(); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    assert.equal(calls.start, 0, 'no command may be submitted by these tests');
  });
  const adapters = createShellAdapters(ctrl);
  return {
    row, calls, cursor, nextCursor,
    async call(tool, args, context = {}) {
      const adapter = adapters[tool];
      const raw = await adapter.execute(adapter.decode(args), context);
      return normalizeProtocolV1(tool, raw, 'test-invocation');
    },
  };
}

function assertUnverified(result) {
  assert.equal(result.task.state, 'unknown', 'unconfirmed cancellation must not escape through a partial result');
  assert.equal(result.task.complete, false);
  assert.ok(['unknown', 'requested'].includes(result.task.termination));
  assert.equal(result.status, 'success');
  assert.equal(result.error, undefined);
  assert.equal(result.meta.complete, false);
  assert.equal(result.meta.partialReason, 'unverified_termination');
  assert.equal(result.data.nextAction.kind, 'needs_operator');
  assert.equal(result.data.nextAction.tool, null);
  assert.equal(result.data.nextAction.args, null);
  assert.equal(result.data.nextAction.resubmitAllowed, false);
  assert.equal(result.data.cause, 'cancelled');
}

for (const kind of ['receipt', 'snapshot', 'boot_change']) {
  test(`success clears stale unknown cause via ${kind}`, () => {
    const row = taskRow({ state: 'unknown', cause: 'unknown', uncertainty_reason: 'start_reply_uncertain', start_outcome: 'uncertain' });
    const evidence = kind === 'boot_change' ? { kind, oldBootReceipt: receipt() } : receipt({ kind });
    const patch = reduceTask(row, evidence);
    assert.equal(patch.state, 'succeeded');
    assert.equal(patch.cause, null);
    assert.equal(patch.uncertainty_reason, null);
    assert.equal(row.cause, 'unknown', 'reducer must not mutate its input');
    assert.deepEqual(reduceTask({ ...row, ...patch }, evidence), {}, 'reapplying terminal evidence is idempotent');
  });
}

test('failure and causal cancellation retain their non-null causes', () => {
  const row = taskRow({ state: 'unknown', cause: 'unknown' });
  for (const serviceResult of ['exit-code', 'oom-kill', 'timeout']) {
    const patch = reduceTask(row, receipt({ serviceResult, exitStatus: '1' }));
    assert.equal(patch.cause, serviceResult);
    assert.equal(patch.state, serviceResult === 'timeout' ? 'timed_out' : 'failed');
  }
  assert.equal(cancelledRow().cause, 'cancelled');
  const terminal = taskRow({ state: 'failed', cause: 'exit-code' });
  assert.deepEqual(reduceTask(terminal, receipt()), {}, 'late success cannot overwrite a confirmed failure');
});

test('successful historical row exposes cause=null without rewriting stored history', async (t) => {
  const f = fixture(t, { initial: taskRow({ state: 'succeeded', cause: 'unknown' }), window: 'done' });
  const r = await f.call('ShellAwait', { handle: HANDLE, timeout: 0 });
  assert.equal(r.task.state, 'succeeded');
  assert.equal(r.task.complete, true);
  assert.equal(r.meta.complete, true);
  assert.equal(r.data.cause, null);
  assert.equal(f.row.cause, 'unknown', 'do not migrate existing task rows during a result read');
});

test('Await snapshot reconciliation clears unknown cause in both ledger and response', async (t) => {
  const f = fixture(t, {
    initial: taskRow({ state: 'unknown', cause: 'unknown', start_outcome: 'uncertain' }), window: 'done',
    snapshot: { unit: UNIT, invocationId: INVOCATION, activeState: 'inactive', loadState: 'loaded', result: 'success', execMainCode: 1, execMainStatus: 0 },
  });
  const r = await f.call('ShellAwait', { handle: HANDLE, timeout: 0 });
  assert.equal(r.task.state, 'succeeded');
  assert.equal(r.data.cause, null);
  assert.equal(f.row.cause, null);
});

for (const window of ['partial', 'unavailable', 'cancelled', 'done']) {
  test(`uncertain Stop + receipt cannot claim cancellation when logs are ${window}`, async (t) => {
    const f = fixture(t, { window });
    const r = await f.call('ShellKill', { handle: HANDLE });
    assertUnverified(r);
    assert.equal(r.data.kill, 'stop_requested');
    assert.equal(r.data.handle, HANDLE);
    assert.equal(f.calls.stop, 1);
    assert.equal(f.row.stop_dispatch_state, 'uncertain');
    assert.equal(f.row.state, 'cancelled', 'result demotion must not mutate ledger history');
    if (window === 'partial') {
      assert.equal(r.output, 'output\n');
      assert.equal(r.data.cursor, f.nextCursor);
      assert.equal(r.data.records, 1);
    }
    const again = await f.call('ShellKill', { handle: HANDLE });
    assertUnverified(again);
    assert.equal(again.data.kill, 'already_terminal');
    assert.equal(f.calls.stop, 1, 'do not resend a stop after an uncertain reply');
  });
}

for (const tool of ['ShellRun', 'ShellAwait', 'ShellKill']) {
  test(`${tool} applies cancellation attribution before returning a partial window`, async (t) => {
    const f = fixture(t, { initial: cancelledRow() });
    const args = tool === 'ShellRun'
      ? { command: f.row.command, requestId: 'existing-request', background: true }
      : { handle: HANDLE, ...(tool === 'ShellAwait' ? { cursor: f.cursor, timeout: 0 } : {}) };
    const r = await f.call(tool, args);
    assertUnverified(r);
    assert.equal(r.data.cursor, f.nextCursor);
    assert.equal(r.data.records, 1);
    assert.equal(f.calls.stop, 0);
  });
}

for (const window of ['unavailable', 'cancelled']) {
  test(`unverified Await preserves the input cursor on ${window} reads`, async (t) => {
    const f = fixture(t, { initial: cancelledRow(), window });
    const r = await f.call('ShellAwait', { handle: HANDLE, cursor: f.cursor, timeout: 0 });
    assertUnverified(r);
    assert.equal(r.data.cursor, f.cursor);
  });
}

test('expired read budget cannot bypass cancellation attribution or discard cursor', async (t) => {
  const f = fixture(t, { initial: cancelledRow() });
  const r = await f.call('ShellAwait', { handle: HANDLE, cursor: f.cursor, timeout: 0 }, { deadlineMonotonicMs: performance.now() - 1 });
  assertUnverified(r);
  assert.equal(r.data.cursor, f.cursor);
  assert.equal(f.calls.read, 0);
});

test('missing invocation cannot bypass cancellation attribution', async (t) => {
  const f = fixture(t, { initial: { ...cancelledRow(), systemd_invocation_id: null } });
  const r = await f.call('ShellAwait', { handle: HANDLE, timeout: 0 });
  assertUnverified(r);
  assert.equal(f.calls.read, 0);
});

for (const window of ['partial', 'unavailable', 'done']) {
  test(`confirmed Stop + receipt retains cancellation when logs are ${window}`, async (t) => {
    const f = fixture(t, { window, stopReply: 'confirmed' });
    const r = await f.call('ShellKill', { handle: HANDLE });
    assert.equal(r.task.state, 'cancelled');
    assert.equal(r.task.complete, true);
    assert.equal(r.meta.complete, window === 'done');
    assert.equal(r.status, window === 'done' ? 'cancelled' : 'success');
    assert.notEqual(r.data.nextAction && r.data.nextAction.kind, 'needs_operator');
    assert.equal(f.calls.stop, 1);
    const again = await f.call('ShellAwait', { handle: HANDLE, timeout: 0 });
    assert.equal(again.task.state, 'cancelled', 'same controller retains confirmed stop proof');
    assert.equal(f.calls.stop, 1);
  });
}

for (const window of ['partial', 'done']) {
  test(`failed task completeness is independent of ${window} output completeness`, async (t) => {
    const f = fixture(t, { initial: taskRow({ state: 'failed', cause: 'exit-code' }), window });
    const r = await f.call('ShellAwait', { requestId: 'existing-request', timeout: 0 });
    assert.equal(r.task.state, 'failed');
    assert.equal(r.task.complete, true);
    assert.equal(r.meta.complete, window === 'done');
    assert.equal(r.status, window === 'done' ? 'error' : 'success');
    if (window === 'partial') {
      assert.equal(r.meta.partialReason, 'limit');
      assert.equal(r.data.nextAction.args.cursor, f.nextCursor);
    } else {
      assert.equal(r.error.code, 'COMMAND_FAILED');
      assert.equal(r.data.cause, 'exit-code');
    }
  });
}

test('Shell prompt distinguishes task success, output completeness and recovery identity', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'plugin-manifest.json'), 'utf8'));
  const description = manifest.capabilities.invocationCommands[0].description;
  assert.match(description, /requestId\?/);
  assert.match(description, /ShellAwait \/ ShellKill \/ ShellList 仅解析本会话任务/);
  assert.match(description, /ShellKill\(handle\s*\|\s*requestId\)/);
  assert.match(description, /task\.complete.*终态/);
  assert.match(description, /meta\.complete.*输出完整/);
  assert.match(description, /字段缺失不等于 null/);
  assert.match(description, /只读续读\/对账/);
});

test('running EOF is not task success; missing cause is not explicit null', async (t) => {
  const f = fixture(t, { window: 'idle' });
  const r = await f.call('ShellAwait', { handle: HANDLE, cursor: f.cursor, timeout: 0 });
  assert.equal(r.status, 'success');
  assert.equal(r.task.state, 'running');
  assert.equal(r.task.complete, false);
  assert.equal(r.meta.complete, false);
  assert.equal(Object.hasOwn(r.data, 'cause'), false);
  assert.equal(r.data.cursor, f.cursor, 'no new records must not manufacture cursor progress');
});
