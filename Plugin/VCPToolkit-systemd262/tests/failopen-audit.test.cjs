'use strict';
/**
 * tests/failopen-audit.test.cjs — 2026-12-05 fail-open 家族审计的修复回归。
 *
 * 覆盖两处：
 *  A① controller.runCleanupQueue：inspect 抛「瞬态故障」时不得当作「unit 已消失」，
 *      应保持未收尾并走有界重试；非瞬态（如 unit 确已不存在）维持宽容放行。
 *  根因 controller 的 missing 诊断：inspect 报 ControlGroup 读失败时必须留下 stderr 告警
 *      （去重），否则「属性读失败」永远不可观测——这正是 262 接口迁移后护栏静默失效的成因。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const W = path.resolve(__dirname, '..');
const { isTransientInspectError } = require(path.join(W, 'runtime', 'tasks', 'results.js'));
const { createTaskController } = require(path.join(W, 'runtime', 'tasks', 'controller.js'));

const UNIT = 'vcp-task-audit.service';
const HANDLE = 'sh-audit';
const BOOT = 'boot-audit';
const INVOCATION = 'c'.repeat(32);

test('isTransientInspectError：瞬态故障为 true，其余为 false', () => {
  const mk = (o) => Object.assign(new Error(o.message || 'x'), o);
  // 瞬态：应保持未收尾
  for (const code of ['TIMEOUT', 'CONNECTION_CLOSED', 'RUNTIME_CLOSED', 'ABORTED']) {
    assert.equal(isTransientInspectError(mk({ code })), true, `${code} 应判为瞬态`);
  }
  assert.equal(isTransientInspectError(mk({ name: 'org.freedesktop.DBus.Error.NoReply' })), true);
  assert.equal(isTransientInspectError(mk({ name: 'org.freedesktop.DBus.Error.Disconnected' })), true);
  assert.equal(isTransientInspectError(mk({ message: 'Get(Unit.X) timed out after 3000ms' })), true);
  assert.equal(isTransientInspectError(mk({ message: 'connection is closed' })), true);
  // 非瞬态：维持既有宽容行为
  assert.equal(isTransientInspectError(mk({ code: 'IDENTITY_INVALID' })), false);
  assert.equal(isTransientInspectError(mk({ name: 'org.freedesktop.systemd1.NoSuchUnit' })), false);
  assert.equal(isTransientInspectError(mk({ message: 'unit not found' })), false);
  assert.equal(isTransientInspectError(null), false);
  assert.equal(isTransientInspectError(undefined), false);
});

/** 造一个最小控制器环境；inspect 行为由参数注入。 */
function makeEnv({ inspectImpl }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-audit-'));
  const row = {
    handle: HANDLE, unit: UNIT, install_id: 'inst-audit', boot_id: BOOT,
    systemd_invocation_id: INVOCATION, revision: 1, created_at: 1,
    // 关键：必须是 running（非终态）。终态会走 finalizeResult 的成功出口，
    // 根本不触碰 cgroup 探针；只有 running + 空超时才进 cpuMs 心跳分支。
    state: 'running', command: 'echo hi', cwd: '/',
    start_outcome: 'accepted', cause: null, termination: 'not_requested',
    stop_requested_at: null, stop_request_id: null, stop_dispatch_state: 'not_sent',
    stop_ack_at: null, receipt_digest: null, exit_kind: null, exit_status: null,
  };
  const inspectCalls = [];
  const store = {
    async open() {}, async close() {},
    async getTask(h) { return { task: h === row.handle ? { ...row } : null }; },
    async listUnresolved() { return { tasks: [] }; },
    async applyEvidence(_h, patch) { Object.assign(row, patch); return { changed: true, task: { ...row } }; },
  };
  const client = {
    async connect() {}, async probe() { return { ok: true }; }, async disconnect() {},
    async subscribe() { return () => {}; },
    async resetFailed() { return { reset: 'done' }; },
    async start() { throw new Error('must not start'); },
    async stop() { throw new Error('must not stop'); },
    async inspect(id) { inspectCalls.push(id); return inspectImpl(inspectCalls.length); },
  };
  const reader = { async readWindow() { return { code: 'OK_END', records: [], nextCursor: null, complete: true }; } };
  const ctrl = createTaskController({
    store, client, reader, clock: () => Date.now(),
    policy: { unitPrefix: 'vcp-task-', installId: row.install_id, bootId: BOOT, helperPath: path.join(dir, 'h'), helperReceiptDir: dir },
  });
  return { ctrl, row, dir, inspectCalls };
}

test('根因：inspect 报 ControlGroup 读失败时，cgroup 探针留下去重 stderr 告警', async (t) => {
  const { ctrl, dir } = makeEnv({
    inspectImpl: () => ({
      unit: UNIT, activeState: 'active', subState: 'running',
      controlGroup: undefined,
      missing: ['org.freedesktop.systemd1.Unit.ControlGroup', 'org.freedesktop.systemd1.Service.ControlGroup'],
    }),
  });
  t.after(async () => {
    try { await ctrl.shutdown(); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  const chunks = [];
  const origWrite = process.stderr.write;
  process.stderr.write = (s) => { chunks.push(String(s)); return true; };
  try {
    // 必须 timeout>0：timeout<=0 走 RUNNING 快照分支，不进 TIMEOUT 空超时心跳路径。
    await ctrl.awaitTask({ handle: HANDLE, timeout: 1 });
  } finally {
    process.stderr.write = origWrite;
  }
  const hits = chunks.filter((s) => s.includes('[vcp-inspect]') && s.includes('ControlGroup'));
  assert.ok(hits.length >= 1, '必须留下 ControlGroup 读失败告警');
  assert.ok(hits[0].includes('B-5'), '告警应点明护栏降级后果，便于排障');
  // 去重：同一 unit 同一属性只报一次
  const diag = ctrl.getMissingPropDiagnostics();
  assert.equal(diag.warned.filter((k) => k === `${UNIT}|ControlGroup`).length, 1);
});

test('根因：missing 为空（属性本就为空）时不误报告警', async (t) => {
  const { ctrl, dir } = makeEnv({
    inspectImpl: () => ({ unit: UNIT, activeState: 'active', subState: 'running', controlGroup: undefined, missing: [] }),
  });
  t.after(async () => {
    try { await ctrl.shutdown(); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  const chunks = [];
  const origWrite = process.stderr.write;
  process.stderr.write = (s) => { chunks.push(String(s)); return true; };
  try {
    await ctrl.awaitTask({ handle: HANDLE, timeout: 1 });
  } finally {
    process.stderr.write = origWrite;
  }
  assert.equal(chunks.filter((s) => s.includes('[vcp-inspect]')).length, 0, '无 missing 记录不应告警');
});