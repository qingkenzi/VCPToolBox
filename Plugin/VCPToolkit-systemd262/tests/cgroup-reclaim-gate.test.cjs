'use strict';
/**
 * tests/cgroup-reclaim-gate.test.cjs — B-5（2026-10-10）cancelled 归因的 cgroup 回收证据门。
 *
 * 背景：停止归因此前只到「StopUnit 已确认发出」（stopSent='confirmed'）就宣称 cancelled；
 * 「整棵 cgroup 树回收完毕」没有独立证据。本文件守护：
 *   A. 纯函数 cgroupPopulated 的证据矩阵（populated 1/0 / cgroup 已删除 / 未知）；
 *   B. demoteCancelled 的 hint 覆盖不改变缺省文案；
 *   C. 端到端：确证 cgroup 仍 populated → **不得**宣称 cancelled；
 *      确证 cgroup 已回收（目录不存在）→ 维持 cancelled（不误伤）。
 *
 * 层级：L2（真实 controller + fake store/client/reader；cgroupRoot 注入临时目录，不碰真实 cgroupfs）。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const W = path.resolve(__dirname, '..');
const { createTaskController } = require(path.join(W, 'runtime', 'tasks', 'controller.js'));
const { cgroupPopulated, demoteCancelled } = require(path.join(W, 'runtime', 'tasks', 'results.js'));

const bounded = (name, fn, timeout = 10000) => test(name, { timeout }, fn);

const POLICY = Object.freeze({
  unitPrefix: 'vcp-g0-', installId: 'inst-b5',
  helperPath: '/tmp/vcp-b5-helper', helperReceiptDir: '/tmp/vcp-b5-receipts',
  bootId: 'boot-b5', pollIntervalMs: 200, defaultAwaitTimeoutS: 1, maxPendingObservations: 64,
  stopWaitMs: 2000, stopGraceMs: 200,
});

// ── 纯函数：证据矩阵 ──
test('B-5 cgroupPopulated：populated 1/0、cgroup 已删除、未知四态', () => {
  const fake = (content, err) => ({ readFileSync() { if (err) throw err; return content; } });
  const enoent = Object.assign(new Error('gone'), { code: 'ENOENT' });
  const eacces = Object.assign(new Error('denied'), { code: 'EACCES' });

  assert.equal(cgroupPopulated('/x.slice/u.service', { fs: fake('populated 1\n') }), true);
  assert.equal(cgroupPopulated('/x.slice/u.service', { fs: fake('populated 0\n') }), false);
  assert.equal(cgroupPopulated('/x.slice/u.service', { fs: fake(null, enoent) }), false, 'ENOENT ⇒ cgroup 已删除 ⇒ 空');
  assert.equal(cgroupPopulated('/x.slice/u.service', { fs: fake(null, eacces) }), null, '未知错误 ⇒ null（不降级）');
  assert.equal(cgroupPopulated('/x.slice/u.service', { fs: fake('garbage\n') }), null, '读不懂 ⇒ null');
  assert.equal(cgroupPopulated('relative/path', { fs: fake('populated 1\n') }), null);
  assert.equal(cgroupPopulated('', { fs: fake('populated 1\n') }), null);
  assert.equal(cgroupPopulated(null, { fs: fake('populated 1\n') }), null);
});

test('B-5 demoteCancelled：hint 可覆盖，缺省文案不变', () => {
  const row = { cause: 'signal' };
  const mk = () => ({ status: 'cancelled', error: { code: 'CANCELLED' }, task: { state: 'cancelled', handle: 'h', termination: 'confirmed' }, meta: { complete: true }, data: {} });
  const dflt = demoteCancelled(mk(), 'confirmed', row, undefined);
  assert.match(dflt.data.nextAction.hint, /停止意图已登记但 StopUnit 未确认生效/);
  const over = demoteCancelled(mk(), 'confirmed', row, '自定义归因不足文案');
  assert.equal(over.data.nextAction.hint, '自定义归因不足文案');
  assert.equal(over.task.state, 'unknown');
  assert.equal(over.meta.partialReason, 'unverified_termination');
});

// ── 端到端夹具（照 R06 的 fake 形态） ──
function makeMemoryStore() {
  const tasks = new Map();
  return {
    _tasks: tasks,
    async open() { return { installId: POLICY.installId }; },
    async close() { return { closed: true }; },
    async getTask(h) { const t = tasks.get(h); return { task: t ? { ...t } : null }; },
    async getTaskByUnit() { return { task: null }; },
    async listUnresolved() { return { tasks: [], limit: 100 }; },
    async recordStopRequest(h, { at, stopRequestId, patch }) { const t = tasks.get(h); if (patch) Object.assign(t, patch); t.stop_requested_at = at; t.stop_request_id = stopRequestId; t.termination = 'requested'; t.revision += 1; return { changed: true, task: { ...t } }; },
    async applyEvidence(h, patch, { expectedRevision } = {}) { const t = tasks.get(h); if (!t) throw Object.assign(new Error('nf'), { code: 'NOT_FOUND' }); if (Number.isInteger(expectedRevision) && t.revision !== expectedRevision) throw Object.assign(new Error('cs'), { code: 'REVISION_CONFLICT' }); Object.assign(t, patch); t.revision += 1; return { changed: true, task: { ...t } }; },
    async importReceipt() { return { imported: false, duplicate: true, task: null }; },
    async expireConfirmed() { return { removed: 0, handles: [] }; },
    async stats() { return { active: tasks.size, unresolved: tasks.size }; },
    _set(h, patch) { Object.assign(tasks.get(h), patch); tasks.get(h).revision += 1; },
  };
}
function makeClient() {
  let snap = null;
  const calls = { stop: 0, inspect: 0 };
  return {
    calls,
    async connect() {}, async probe() { return { ok: true }; }, async start() { return { jobId: 'j' }; },
    async inspect() { calls.inspect += 1; return snap; },
    async subscribe() { return () => {}; },
    async resetFailed() { return { reset: 'done' }; },
    async disconnect() {},
    async stop() { calls.stop += 1; return { jobObjectPath: '/j' }; },
    _snap(v) { snap = v; },
  };
}
function makeReader() { return { async readWindow() { return { code: 'OK_END', records: [], nextCursor: null, complete: true }; } }; }

function seedRunning(store, h, extra = {}) {
  store._tasks.set(h, {
    handle: h, install_id: 'inst-b5', boot_id: 'boot-b5', unit: `vcp-g0-${h.replace(/^sh-/, '')}.service`,
    state: 'running', revision: 1, created_at: 1, command: 'x', cwd: '/', start_outcome: 'accepted',
    termination: 'not_requested', stop_dispatch_state: 'not_sent', stop_requested_at: null, stop_request_id: null,
    systemd_invocation_id: 'a'.repeat(32), ...extra,
  });
}

function makeEnv({ populated, unitControlGroup, handle = 'sh-b5' }) {
  const store = makeMemoryStore();
  const client = makeClient();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-b5-cg-'));
  client._snap({ controlGroup: unitControlGroup });
  const ctrl = createTaskController({ store, client, reader: makeReader(), clock: () => Date.now(), policy: POLICY, cgroupRoot: root });
  // 模拟 StopUnit 后 receipt/reducer 落终态：state=cancelled + termination=confirmed。
  client.stop = async () => {
    client.calls.stop += 1;
    store._set(handle, { state: 'cancelled', cause: 'signal', exit_kind: 'killed', exit_status: 'TERM', termination: 'confirmed' });
    return { jobObjectPath: '/j' };
  };
  if (populated) {
    fs.mkdirSync(path.join(root, unitControlGroup), { recursive: true });
    fs.writeFileSync(path.join(root, unitControlGroup, 'cgroup.events'), 'populated 1\n');
  }
  return { store, client, ctrl, root };
}

bounded('B-5 e2e：cgroup populated=1 ⇒ 不得宣称 cancelled（降为 unknown + 指定文案）', async () => {
  const cg = '/vcp.slice/vcp-g0-b5.service';
  const { store, client, ctrl, root } = makeEnv({ populated: true, unitControlGroup: cg });
  try {
    seedRunning(store, 'sh-b5');
    await ctrl.initialize();
    const r = await ctrl.kill({ handle: 'sh-b5', timeout: 0 }, {});
    assert.equal(r.status, 'success', JSON.stringify(r));
    assert.equal(r.task.state, 'unknown');
    assert.equal(r.meta.complete, false);
    assert.equal(r.meta.partialReason, 'unverified_termination');
    assert.match(r.data.nextAction.hint, /populated=1/);
    assert.ok(client.calls.inspect >= 1, 'cancelled 归因必须取 cgroup 证据');
    await ctrl.shutdown();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

bounded('B-5 e2e：cgroup 已回收（目录不存在）⇒ 维持 cancelled，不误伤', async () => {
  const cg = '/vcp.slice/vcp-g0-b5.service';
  const { store, ctrl, root } = makeEnv({ populated: false, unitControlGroup: cg });
  try {
    seedRunning(store, 'sh-b5');
    await ctrl.initialize();
    const r = await ctrl.kill({ handle: 'sh-b5', timeout: 0 }, {});
    assert.equal(r.status, 'cancelled', JSON.stringify(r));
    assert.equal(r.error.code, 'CANCELLED');
    await ctrl.shutdown();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

bounded('B-5 e2e：证据不可得（inspect 无 controlGroup）⇒ 不降级，维持 cancelled', async () => {
  const { store, ctrl, root } = makeEnv({ populated: false, unitControlGroup: null });
  try {
    seedRunning(store, 'sh-b5');
    await ctrl.initialize();
    const r = await ctrl.kill({ handle: 'sh-b5', timeout: 0 }, {});
    assert.equal(r.status, 'cancelled', JSON.stringify(r));
    await ctrl.shutdown();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
