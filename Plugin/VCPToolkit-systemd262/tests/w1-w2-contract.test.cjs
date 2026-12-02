'use strict';
// W1/W2 改进守护（Nova 2026-10-09）：退出码穿透 + 到期清扫发条
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const W = path.resolve(__dirname, '..');
const results = require(path.join(W, 'runtime', 'tasks', 'results.js'));
const { createTaskController } = require(path.join(W, 'runtime', 'tasks', 'controller.js'));

test('W1 exitFactsFor pure', () => {
  const f = results.exitFactsFor;
  assert.deepEqual(f({ exit_kind: 'exited', exit_status: '128' }), { exitCode: 128 });
  assert.deepEqual(f({ exit_kind: 'exited', exit_status: 0 }), { exitCode: 0 });
  assert.deepEqual(f({ exit_kind: 'exited', exit_status: '0' }), { exitCode: 0 });
  assert.deepEqual(f({ exit_kind: 'killed', exit_status: 'TERM' }), { signal: 'TERM' });
  assert.deepEqual(f({ exit_kind: 'dumped', exit_status: 'SEGV' }), { signal: 'SEGV' });
  assert.deepEqual(f({ exit_kind: null, exit_status: null }), {});
  assert.deepEqual(f({ exit_kind: 'exited', exit_status: null }), {});
  assert.deepEqual(f({ exit_kind: 'exited', exit_status: 'abc' }), {});
});

test('W1 DRC registered keys', () => {
  const keys = [...results.AGENT_DATA_KEYS];
  assert.ok(keys.includes('exitCode'));
  assert.ok(keys.includes('signal'));
  const r = results.buildErrorResult({ err: Object.assign(new Error('x'), { code: 'COMMAND_FAILED' }), data: { cause: 'exit-code', exitCode: 128 } });
  assert.equal(r.data.exitCode, 128);
});

const POLICY = { unitPrefix: 'vcp-w1-', installId: 'inst-w1', helperPath: '/tmp/h', helperReceiptDir: '/tmp/r', bootId: 'b', pollIntervalMs: 250, defaultAwaitTimeoutS: 17, maxPendingObservations: 64, stopWaitMs: 300, stopGraceMs: 200 };
function row(over = {}) {
  return { revision: 1, state: 'failed', unit: 'vcp-w1-t', handle: 'h1', install_id: POLICY.installId, boot_id: POLICY.bootId, start_outcome: 'accepted', termination: 'not_requested', stop_dispatch_state: 'not_sent', systemd_invocation_id: 'a'.repeat(32), receipt_digest: null, stop_requested_at: null, recovery_stalled: false, recovery_no_progress: 0, recovery_progress_key: null, cause: 'exit-code', exit_kind: 'exited', exit_status: '128', service_result: 'exit-code', ...over };
}
function store(getRow, extra = {}) {
  return { async open() {}, async close() {}, async getTask() { return { task: getRow }; }, async getTaskByUnit() { return { task: null }; }, async listUnresolved() { return { tasks: [], limit: 100 }; }, async lookupRequest() { return { kind: 'missing' }; }, async importReceipt() { return { imported: false, duplicate: true, task: null }; }, async stats() { return { active: 0, unresolved: 0 }; }, async expireConfirmed() { return { removed: 0, handles: [] }; }, ...extra };
}
const client = { async connect() {}, async probe() { return { ok: true }; }, async start() { return {}; }, async stop() { return {}; }, async inspect() { return null; }, async subscribe() { return () => {}; }, async resetFailed() { return {}; }, async disconnect() {} };
const reader = { async readWindow() { return { code: 'OK_END', records: [], nextCursor: null, complete: true }; } };

test('W1 e2e failed(exited,128) exitCode', async () => {
  const ctrl = createTaskController({ store: store(row()), client, reader, clock: () => Date.now(), policy: POLICY });
  const r = await ctrl.awaitTask({ handle: 'h1', timeout: 0 });
  assert.equal(r.status, 'error');
  assert.equal(r.data.exitCode, 128);
  assert.equal(r.data.cause, 'exit-code');
});

test('W1 e2e killed(TERM) signal', async () => {
  const ctrl = createTaskController({ store: store(row({ cause: 'signal', exit_kind: 'killed', exit_status: 'TERM', service_result: 'signal' })), client, reader, clock: () => Date.now(), policy: POLICY });
  const r = await ctrl.awaitTask({ handle: 'h1', timeout: 0 });
  assert.equal(r.status, 'error');
  assert.equal(r.data.signal, 'TERM');
});

test('W2 expiry sweep wired after initialize', async () => {
  let calls = 0;
  const s = store(row(), { async expireConfirmed() { calls += 1; return { removed: 0, handles: [] }; } });
  const ctrl = createTaskController({ store: s, client, reader, clock: () => Date.now(), policy: { ...POLICY, expirySweepIntervalMs: 30 } });
  await ctrl.initialize();
  await new Promise((r) => setTimeout(r, 120));
  assert.ok(calls >= 1, 'expiry sweep must fire');
  await ctrl.beginShutdown();
});

test('W2 sweep deletes receipt file for removed handles', async () => {
  const os = require('node:os');
  const fs = require('node:fs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w2-receipt-'));
  const h = 'h-del-1';
  const rp = path.join(dir, h + '.receipt.json');
  fs.writeFileSync(rp, '{}');
  let n = 0;
  const s = store(row(), { async expireConfirmed() { n += 1; return n === 1 ? { removed: 1, handles: [h] } : { removed: 0, handles: [] }; } });
  const ctrl = createTaskController({ store: s, client, reader, clock: () => Date.now(), policy: { ...POLICY, helperReceiptDir: dir, expirySweepIntervalMs: 30 } });
  await ctrl.initialize();
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(fs.existsSync(rp), false, 'receipt file must be deleted');
  await ctrl.beginShutdown();
});

test('W2 retentionDays dynamic policy injection into expires_at', async () => {
  let savedTask = null;
  const s = store(row(), {
    async createIntent(task) {
      savedTask = task;
      return { created: true, task: { ...task, revision: 0 } };
    },
    async markStartAttempted(handle, patch) {
      return { task: { handle, revision: 1, ...patch } };
    },
  });
  const baseTime = 1000000;
  const customPolicy = { ...POLICY, retentionDays: 3 };
  const ctrl = createTaskController({ store: s, client, reader, clock: () => baseTime, policy: customPolicy });
  const res = await ctrl.run({ command: 'echo hi', requestId: 'req-ret-1' });
  assert.ok(savedTask, 'task must be captured');
  assert.equal(savedTask.expires_at, baseTime + 3 * 86400000, 'expires_at must scale with custom retentionDays');
});