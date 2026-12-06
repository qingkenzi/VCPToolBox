'use strict';
/**
 * tests/p0-p2-fixes.test.cjs — 262 实战痛点修复专项回归（P0-1 / P0-2 / P1 / P2）。
 *
 * 覆盖：
 *  - P0-1：spec.js 使用 ExecStartEx + ['no-env-expand']，杜绝 systemd 抢先展开 $VAR/${VAR}。
 *  - P0-2：ShellAwait.tail 参数校验与互斥约束、终态尾部直读（不伪造 complete）、
 *          160 行 / 6000 字节双阈值默认预算。
 *  - P1  ：控制器 closing 降级分支返回单通道 await + 清理裸 cursor。
 *  - P2  ：空字节记录不计入 data.records；连续空超时按 30→60→90 阶梯退避并在有输出时复位。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { buildTransientSpec } = require('../runtime/tasks/spec.js');
const { decodeShellAwaitArgs, createShellAdapters } = require('../runtime/adapters/shell.js');
const { DEFAULTS, AGENT_DATA_KEYS, cgroupCpuUsageMs } = require('../runtime/tasks/results.js');
const { createTaskController } = require('../runtime/tasks/controller.js');
const { createJournalReader } = require('../runtime/tasks/journal.js');
const { normalizeProtocolV1 } = require('../runtime/result.js');
const { encodeCursor } = require('../runtime/tasks/cursor.js');

const HANDLE = 'sh-p0p2-fix';
const UNIT = 'vcp-g0-p0p2-fix.service';
const BOOT = 'boot-p0p2-fix';
const INVOCATION = 'b'.repeat(32);

function makeRow(overrides = {}) {
  return {
    handle: HANDLE, unit: UNIT, install_id: 'inst-p0p2', boot_id: BOOT,
    systemd_invocation_id: INVOCATION, revision: 1, created_at: 1,
    state: 'running', command: 'echo test', cwd: '/',
    start_outcome: 'accepted', cause: null, uncertainty_reason: null,
    termination: 'not_requested', stop_requested_at: null, stop_request_id: null,
    stop_dispatch_state: 'not_sent', stop_ack_at: null, receipt_digest: null,
    ...overrides,
  };
}

function makeFixture(t, { initial = makeRow(), readWindow, onInspect, monotonicNow } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-p0p2-'));
  const row = { ...initial };
  const store = {
    async open() {}, async close() {},
    async getTask(h) { return { task: h === row.handle ? { ...row } : null }; },
    async listUnresolved() { return { tasks: [] }; },
    async createIntent() { return { created: false, task: { ...row } }; },
    async lookupRequest() { return { kind: 'found', handle: row.handle, task: { ...row } }; },
    async applyEvidence(_h, patch) { Object.assign(row, patch); row.revision += 1; return { changed: true, task: { ...row } }; },
    async importReceipt() { throw new Error('unexpected importReceipt'); },
  };
  let ctrlRef = null;
  const client = {
    async connect() {}, async probe() { return { ok: true }; }, async disconnect() {},
    async subscribe() { return () => {}; }, async resetFailed() {},
    async inspect() { return onInspect ? onInspect(ctrlRef) : null; },
    async start() { throw new Error('must not start'); },
    async stop() { throw new Error('must not stop'); },
  };
  const reader = {
    async readWindow(identity, cursor, limits) {
      return readWindow(identity, cursor, limits);
    },
  };
  const ctrl = createTaskController({
    store, client, reader, monotonicNow,
    policy: {
      unitPrefix: 'vcp-g0-', installId: row.install_id, bootId: BOOT,
      helperPath: path.join(dir, 'unused-helper'), helperReceiptDir: dir,
      stopWaitMs: 300, stopGraceMs: 200,
    },
  });
  ctrlRef = ctrl;
  t.after(async () => {
    try { await ctrl.shutdown(); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  const adapters = createShellAdapters(ctrl);
  return {
    ctrl, row,
    async call(tool, args, ctx = {}) {
      const adapter = adapters[tool];
      const raw = await adapter.execute(adapter.decode(args), ctx);
      return normalizeProtocolV1(tool, raw, 'test-inv');
    },
  };
}

// ───────────────────────── P0-1 ─────────────────────────

test('P0-1: buildTransientSpec 使用 ExecStartEx(a(sasas)) 并携带 no-env-expand 标志', () => {
  const cmd = 'P=http; echo "${P}://127.0.0.1" | awk \'{print $1}\'; printf \'%s %u\\n\' ok';
  const spec = buildTransientSpec(
    { installId: 'inst-p0', handle: 'sh-p0', unit: 'vcp-task-p0.service', bootId: 'boot-p0', command: cmd },
    {},
    { cwd: '/tmp', helperPath: '/tmp/h', helperReceiptDir: '/tmp/r' },
  );
  assert.equal(spec.properties.has('ExecStart'), false);
  const prop = spec.properties.get('ExecStartEx');
  assert.ok(prop, 'ExecStartEx property must exist');
  assert.equal(prop.signature, 'a(sasas)');
  assert.deepEqual(prop.value[0][2], ['no-env-expand']);
  assert.equal(prop.value[0][1][prop.value[0][1].length - 1], cmd);
});

// ───────────────────────── P0-2 ─────────────────────────

test('P0-2: decodeShellAwaitArgs 支持 tail(1..500) 并与 cursor 互斥', () => {
  assert.deepEqual(decodeShellAwaitArgs({ handle: 'h1', tail: 20 }), { handle: 'h1', timeout: 30, tail: 20 });
  assert.deepEqual(decodeShellAwaitArgs({ requestId: 'req-1', tail: '500', timeout: '0' }), { requestId: 'req-1', timeout: 0, tail: 500 });
  for (const bad of [0, -1, 501, '0', '501', '1.5', '', null, true, {}]) {
    assert.throws(() => decodeShellAwaitArgs({ handle: 'h1', tail: bad }), (e) => e.code === 'INVALID_ARGUMENT');
  }
  assert.throws(
    () => decodeShellAwaitArgs({ handle: 'h1', cursor: 'c1', tail: 10 }),
    (e) => e.code === 'INVALID_ARGUMENT',
  );
});

test('P0-2 / Wave 1: 默认窗口预算为 160 行 / 12288 字节，并配置 5 行 / 512 字节尾余宽容', () => {
  assert.equal(DEFAULTS.readMaxRecords, 160);
  assert.equal(DEFAULTS.readMaxBytes, 12288);
  assert.equal(DEFAULTS.readTailSlackLines, 5);
  assert.equal(DEFAULTS.readTailSlackBytes, 512);
});

test('Wave 1: journal.readWindow 尾余宽容在 endOfLog 且剩余≤阈值时并入本页，超阈值或非末尾仍分页', async () => {
  const identity = { handle: HANDLE, installId: 'inst-p0p2', bootId: BOOT, unit: UNIT, systemdInvocationId: INVOCATION };
  const recs = [
    { journalCursor: 'jc-s1', message: Buffer.from('a'.repeat(10)), encoding: 'utf8' },
    { journalCursor: 'jc-s2', message: Buffer.from('b'.repeat(10)), encoding: 'utf8' },
    { journalCursor: 'jc-s3', message: Buffer.from('c'.repeat(10)), encoding: 'utf8' },
  ];

  const readerEnd = createJournalReader({
    backend: { async read() { return { records: recs, nextJournalCursor: null, endOfLog: true }; } },
  });
  // 1. endOfLog=true 且剩余 1 行 / 10 字节 <= 尾余阈值（5 行 / 512 字节）→ 直接并入本页吐完
  const absorbed = await readerEnd.readWindow(identity, null, {
    maxRecords: 10, maxBytes: 25, maxMessageBytes: 1024, tailSlackLines: 5, tailSlackBytes: 512,
  });
  assert.equal(absorbed.code, 'OK_END');
  assert.equal(absorbed.complete, true);
  assert.equal(absorbed.partialReason, null);
  assert.equal(absorbed.nextCursor, null);
  assert.equal(absorbed.records.length, 3);

  // 2. 剩余字节超出 tailSlackBytes → 不吸收，仍按 limit 分页
  const overSlack = await readerEnd.readWindow(identity, null, {
    maxRecords: 10, maxBytes: 25, maxMessageBytes: 1024, tailSlackLines: 5, tailSlackBytes: 5,
  });
  assert.equal(overSlack.code, 'OK_LIMIT');
  assert.equal(overSlack.complete, false);
  assert.equal(overSlack.records.length, 2);
  assert.equal(overSlack.remainingLines, 1);
  assert.equal(overSlack.remainingBytes, 10);

  // 3. endOfLog=false（后方仍有未读日志）→ 不触发尾余吸收，继续分页
  const readerMore = createJournalReader({
    backend: { async read() { return { records: recs, nextJournalCursor: 'jc-next', endOfLog: false }; } },
  });
  const notEnd = await readerMore.readWindow(identity, null, {
    maxRecords: 10, maxBytes: 25, maxMessageBytes: 1024, tailSlackLines: 5, tailSlackBytes: 512,
  });
  assert.equal(notEnd.code, 'OK_LIMIT');
  assert.equal(notEnd.complete, false);
  assert.equal(notEnd.records.length, 2);
  assert.ok(notEnd.nextCursor);
});

test('P0-2: ShellAwait(tail) 终态跨页直读尾部 N 行且头部跳过时不伪造 complete', async (t) => {
  const page2Cursor = encodeCursor({ h: HANDLE, b: BOOT, i: INVOCATION, jc: 'jc-16', off: 0, n: 1 });
  const pages = {
    null: {
      code: 'OK_LIMIT',
      records: Array.from({ length: 15 }, (_, idx) => ({
        journalCursor: `jc-${idx + 1}`,
        message: Buffer.from(`line-${idx + 1}`),
        encoding: 'utf8',
      })),
      nextCursor: page2Cursor,
      complete: false,
      partialReason: 'limit',
    },
    [page2Cursor]: {
      code: 'OK_END',
      records: Array.from({ length: 10 }, (_, idx) => ({
        journalCursor: `jc-${idx + 16}`,
        message: Buffer.from(`line-${idx + 16}`),
        encoding: 'utf8',
      })),
      nextCursor: null,
      complete: true,
    },
  };
  const f = makeFixture(t, {
    initial: makeRow({ state: 'succeeded' }),
    readWindow: async (_id, cur) => pages[cur === null ? 'null' : cur],
  });

  // 1. tail < 总行数：只返回最后 5 行，meta.complete=false，不泄漏游标
  const rTail = await f.call('ShellAwait', { handle: HANDLE, tail: 5, timeout: 0 });
  assert.equal(rTail.output, 'line-21\nline-22\nline-23\nline-24\nline-25');
  assert.equal(rTail.data.records, 5);
  assert.equal(rTail.meta.complete, false);
  assert.equal(rTail.meta.partialReason, 'limit');
  assert.equal(rTail.data.nextAction.kind, 'none');
  assert.equal(rTail.data.cursor, null);

  // 2. tail >= 总行数：完整交付且 meta.complete=true
  const rAll = await f.call('ShellAwait', { handle: HANDLE, tail: 50, timeout: 0 });
  assert.equal(rAll.data.records, 25);
  assert.equal(rAll.meta.complete, true);
  assert.equal(rAll.data.nextAction, undefined);
});

// ───────────────────────── P1 ─────────────────────────

test('P1: 控制器 closing 降级分支返回单通道 await 且不泄漏裸 cursor', async (t) => {
  const rawCur = encodeCursor({ h: HANDLE, b: BOOT, i: INVOCATION, jc: 'jc-1', off: 5, n: 1 });
  const f = makeFixture(t, {
    initial: makeRow({ state: 'running' }),
    onInspect: (ctrl) => {
      ctrl.beginShutdown();
      return null;
    },
    readWindow: async () => ({
      code: 'OK',
      records: [{ journalCursor: 'jc-1', message: Buffer.from('hello'), encoding: 'utf8' }],
      nextCursor: rawCur,
      complete: false,
    }),
  });
  const r = await f.call('ShellAwait', { handle: HANDLE, timeout: 5 });
  assert.equal(r.meta.complete, false);
  assert.equal(r.data.cursor, null);
  assert.equal(r.data.nextAction.kind, 'await');
  assert.equal(r.data.nextAction.tool, 'ShellAwait');
  assert.equal(r.data.nextAction.args.handle, HANDLE);
  assert.equal(r.data.nextAction.args.cursor, undefined);
});

// ───────────────────────── P2 ─────────────────────────

test('P2: 空字节记录不计入 records，连续空超时按 30→60→90 阶梯退避且有输出即复位', async (t) => {
  let tick = 1000;
  let emitContent = false;
  const f = makeFixture(t, {
    initial: makeRow({ state: 'running' }),
    monotonicNow: () => {
      tick += 5000;
      return tick;
    },
    readWindow: async () => (emitContent
      ? {
          code: 'OK_END',
          records: [{ journalCursor: 'jc-2', message: Buffer.from('progress'), encoding: 'utf8' }],
          nextCursor: null,
          complete: true,
        }
      : {
          code: 'OK_END',
          records: [{ journalCursor: 'jc-1', message: Buffer.alloc(0), encoding: 'utf8' }],
          nextCursor: null,
          complete: true,
        }),
  });

  const r1 = await f.call('ShellAwait', { handle: HANDLE, timeout: 1 });
  assert.equal(r1.meta.partialReason, 'timeout');
  assert.equal(r1.data.records, 0);
  assert.equal(r1.data.nextAction.args.timeout, 60);

  const r2 = await f.call('ShellAwait', { handle: HANDLE, timeout: 1 });
  assert.equal(r2.data.records, 0);
  assert.equal(r2.data.nextAction.args.timeout, 90);

  const r3 = await f.call('ShellAwait', { handle: HANDLE, timeout: 1 });
  assert.equal(r3.data.records, 0);
  assert.equal(r3.data.nextAction.args.timeout, 90);

  emitContent = true;
  const r4 = await f.call('ShellAwait', { handle: HANDLE, timeout: 1 });
  assert.equal(r4.data.records, 1);
  assert.equal(r4.output, 'progress\n');
  assert.equal(r4.data.nextAction.args.timeout, 30);
});

test('P0-2: journal.readWindow 优先在记录边界收手，仅单行本身超限时才分片续读', async () => {
  const identity = {
    handle: HANDLE,
    installId: 'inst-p0p2',
    bootId: BOOT,
    unit: UNIT,
    systemdInvocationId: INVOCATION,
  };

  // 1. 窗口已有完整记录且下一条超剩余字节预算 → 在记录边界收手，不腰斩第二行
  const calls1 = [];
  const allRecs = [
    { journalCursor: 'jc-1', message: Buffer.from('a'.repeat(40)), encoding: 'utf8' },
    { journalCursor: 'jc-2', message: Buffer.from('b'.repeat(40)), encoding: 'utf8' },
  ];
  const reader1 = createJournalReader({
    backend: {
      async read({ startJournalCursor, startOffset }) {
        calls1.push({ startJournalCursor, startOffset });
        const idx = startJournalCursor ? allRecs.findIndex((r) => r.journalCursor === startJournalCursor) : 0;
        return {
          records: idx >= 0 ? allRecs.slice(idx) : [],
          endOfLog: true,
        };
      },
    },
  });

  const w1 = await reader1.readWindow(identity, null, { maxRecords: 10, maxBytes: 60, maxMessageBytes: 1024 });
  assert.equal(w1.code, 'OK_LIMIT');
  assert.equal(w1.records.length, 1);
  assert.equal(w1.records[0].journalCursor, 'jc-1');
  assert.equal(w1.records[0].cut, false);
  assert.equal(w1.records[0].message.toString('utf8'), 'a'.repeat(40));
  assert.ok(w1.nextCursor);

  const w2 = await reader1.readWindow(identity, w1.nextCursor, { maxRecords: 10, maxBytes: 60, maxMessageBytes: 1024 });
  assert.equal(w2.code, 'OK_END');
  assert.equal(w2.records.length, 1);
  assert.equal(w2.records[0].journalCursor, 'jc-2');
  assert.equal(w2.records[0].cut, false);
  assert.equal(w2.records[0].message.toString('utf8'), 'b'.repeat(40));
  assert.equal(w2.nextCursor, null);
  assert.deepEqual(calls1[1], { startJournalCursor: 'jc-2', startOffset: 0 });

  // 2. 单行本身超 maxBytes（records.length === 0）→ 正常分片续读且无损拼合
  const calls2 = [];
  const bigLine = '0123456789'.repeat(10);
  const bigRec = { journalCursor: 'jc-big', message: Buffer.from(bigLine), encoding: 'utf8' };
  const reader2 = createJournalReader({
    backend: {
      async read({ startJournalCursor, startOffset }) {
        calls2.push({ startJournalCursor, startOffset });
        return { records: [bigRec], endOfLog: true };
      },
    },
  });

  const s1 = await reader2.readWindow(identity, null, { maxRecords: 10, maxBytes: 60, maxMessageBytes: 1024 });
  assert.equal(s1.code, 'OK_LIMIT');
  assert.equal(s1.records.length, 1);
  assert.equal(s1.records[0].cut, true);
  assert.equal(s1.records[0].encoding, 'utf8-partial');
  assert.ok(s1.nextCursor);

  const s2 = await reader2.readWindow(identity, s1.nextCursor, { maxRecords: 10, maxBytes: 60, maxMessageBytes: 1024 });
  assert.equal(s2.code, 'OK_END');
  assert.equal(s2.records.length, 1);
  assert.equal(s2.records[0].cut, false);
  assert.equal(s2.nextCursor, null);
  assert.equal(calls2[1].startJournalCursor, 'jc-big');
  assert.equal(calls2[1].startOffset, 60);
  assert.equal(
    s1.records[0].message.toString('utf8') + s2.records[0].message.toString('utf8'),
    bigLine,
  );

  // 3. 多行累计计入每行换行符 (+1 字节)，防止贴线超支触发宿主 6000 字符截断
  const tightRecs = [
    { journalCursor: 'jc-t1', message: Buffer.from('x'.repeat(30)), encoding: 'utf8' },
    { journalCursor: 'jc-t2', message: Buffer.from('y'.repeat(30)), encoding: 'utf8' },
  ];
  const reader3 = createJournalReader({
    backend: {
      async read({ startJournalCursor }) {
        const idx = startJournalCursor ? tightRecs.findIndex((r) => r.journalCursor === startJournalCursor) : 0;
        return { records: idx >= 0 ? tightRecs.slice(idx) : [], endOfLog: true };
      },
    },
  });
  const t1 = await reader3.readWindow(identity, null, { maxRecords: 10, maxBytes: 60, maxMessageBytes: 1024 });
  assert.equal(t1.code, 'OK_LIMIT');
  assert.equal(t1.records.length, 1);
  assert.equal(t1.records[0].journalCursor, 'jc-t1');
  assert.ok(t1.nextCursor);

  const t2 = await reader3.readWindow(identity, t1.nextCursor, { maxRecords: 10, maxBytes: 60, maxMessageBytes: 1024 });
  assert.equal(t2.code, 'OK_END');
  assert.equal(t2.records.length, 1);
  assert.equal(t2.records[0].journalCursor, 'jc-t2');
});

// ───────────────────────── 262opt-1~4（2026-12-05 实战优化回归） ─────────────────────────

test('262opt-1: journal.readWindow 与 controller 在 limit 分页时透传 remainingLines/remainingBytes，读尽省略', async (t) => {
  const identity = { handle: HANDLE, installId: 'inst-p0p2', bootId: BOOT, unit: UNIT, systemdInvocationId: INVOCATION };
  const recs = [
    { journalCursor: 'jc-r1', message: Buffer.from('a'.repeat(30)), encoding: 'utf8' },
    { journalCursor: 'jc-r2', message: Buffer.from('b'.repeat(20)), encoding: 'utf8' },
    { journalCursor: 'jc-r3', message: Buffer.from('c'.repeat(15)), encoding: 'utf8' },
  ];
  const reader = createJournalReader({
    backend: {
      async read({ startJournalCursor }) {
        const idx = startJournalCursor ? recs.findIndex((r) => r.journalCursor === startJournalCursor) : 0;
        return { records: idx >= 0 ? recs.slice(idx) : [], endOfLog: true };
      },
    },
  });
  const w1 = await reader.readWindow(identity, null, { maxRecords: 10, maxBytes: 40, maxMessageBytes: 1024 });
  assert.equal(w1.code, 'OK_LIMIT');
  assert.equal(w1.remainingLines, 2);
  assert.equal(w1.remainingBytes, 35);
  const w2 = await reader.readWindow(identity, w1.nextCursor, { maxRecords: 10, maxBytes: 200, maxMessageBytes: 1024 });
  assert.equal(w2.code, 'OK_END');
  assert.equal(w2.remainingLines, undefined);
  assert.equal(w2.remainingBytes, undefined);

  const f = makeFixture(t, {
    initial: makeRow({ state: 'succeeded' }),
    readWindow: async () => ({
      code: 'OK_LIMIT',
      records: [{ journalCursor: 'jc-r1', message: Buffer.from('line1'), encoding: 'utf8', cut: false }],
      nextCursor: encodeCursor({ h: HANDLE, b: BOOT, i: INVOCATION, jc: 'jc-r2', off: 0, n: 1 }),
      complete: false,
      partialReason: 'limit',
      remainingLines: 2,
      remainingBytes: 35,
    }),
  });
  const res = await f.call('ShellAwait', { handle: HANDLE, timeout: 1 });
  assert.equal(res.data.remainingLines, 2);
  assert.equal(res.data.remainingBytes, 35);
});

test('262opt-2: journal 剥离 UTF-8 ANSI CSI 序列；spec 注入 NO_COLOR/TERM 并合并 extraPath', async () => {
  const identity = { handle: HANDLE, installId: 'inst-p0p2', bootId: BOOT, unit: UNIT, systemdInvocationId: INVOCATION };
  const reader = createJournalReader({
    backend: {
      async read() {
        return {
          records: [
            { journalCursor: 'jc-a1', message: Buffer.from('\x1b[31;1mERR\x1b[0m ok', 'utf8'), encoding: 'utf8' },
            { journalCursor: 'jc-a2', message: Buffer.from([0x1b, 0x5b, 0x33, 0x31, 0x6d, 0xff]), encoding: 'non-utf8' },
          ],
          endOfLog: true,
        };
      },
    },
  });
  const w = await reader.readWindow(identity, null, { maxRecords: 10, maxBytes: 1024, maxMessageBytes: 1024 });
  assert.equal(w.records[0].message.toString('utf8'), 'ERR ok');
  assert.equal(w.records[1].encoding, 'non-utf8');
  assert.equal(w.records[1].message[0], 0x1b);

  const spec = buildTransientSpec(
    { installId: 'inst-p0', handle: 'sh-p0', unit: 'vcp-task-p0.service', bootId: 'boot-p0', command: 'echo hi' },
    { extraPath: '/opt/custom/bin' },
    { cwd: '/tmp', helperPath: '/tmp/h', helperReceiptDir: '/tmp/r' },
  );
  const envProp = spec.properties.get('Environment');
  assert.ok(envProp && Array.isArray(envProp.value));
  assert.ok(envProp.value.includes('NO_COLOR=1'));
  assert.ok(envProp.value.includes('TERM=dumb'));
  assert.ok(envProp.value.some((v) => v.startsWith('PATH=/opt/custom/bin')));
});

test('262opt-3: cgroupCpuUsageMs 读取 cpu.stat，空超时心跳透传 elapsedSec 与 cpuMs', async (t) => {
  const fakeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-cg-'));
  const cgDir = path.join(fakeRoot, 'vcp.slice', 'test.service');
  fs.mkdirSync(cgDir, { recursive: true });
  fs.writeFileSync(path.join(cgDir, 'cpu.stat'), 'usage_usec 1234567\nuser_usec 1000000\n');
  t.after(() => fs.rmSync(fakeRoot, { recursive: true, force: true }));
  assert.equal(cgroupCpuUsageMs('/vcp.slice/test.service', { root: fakeRoot }), 1234);
  assert.equal(cgroupCpuUsageMs('/vcp.slice/missing', { root: fakeRoot }), null);

  let tick = 1000;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-hb-'));
  const row = makeRow({ state: 'running', created_at: Date.now() - 5000 });
  const ctrl = createTaskController({
    store: {
      async open() {}, async close() {},
      async getTask() { return { task: { ...row } }; },
      async listUnresolved() { return { tasks: [] }; },
    },
    client: {
      async connect() {}, async probe() { return { ok: true }; }, async disconnect() {},
      async subscribe() { return () => {}; }, async resetFailed() {},
      async inspect() { return { unit: UNIT, activeState: 'active', subState: 'running', controlGroup: '/vcp.slice/test.service' }; },
      async start() { throw new Error('must not start'); },
      async stop() { throw new Error('must not stop'); },
    },
    reader: { async readWindow() { return { code: 'OK_END', records: [], nextCursor: null, complete: true }; } },
    monotonicNow: () => { tick += 5000; return tick; },
    cgroupRoot: fakeRoot,
    policy: { unitPrefix: 'vcp-g0-', installId: row.install_id, bootId: BOOT, helperPath: path.join(dir, 'h'), helperReceiptDir: dir },
  });
  t.after(async () => {
    try { await ctrl.shutdown(); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  const r = await ctrl.awaitTask({ handle: HANDLE, timeout: 1 });
  assert.equal(r.meta.partialReason, 'timeout');
  assert.ok(Number.isInteger(r.data.elapsedSec) && r.data.elapsedSec >= 4);
  assert.equal(r.data.cpuMs, 1234);
});

test('262opt-4: REQUEST_CONFLICT 透传 existingHandle/existingState，DRC 白名单包含全部新增键', async (t) => {
  for (const k of ['remainingLines', 'remainingBytes', 'elapsedSec', 'cpuMs', 'existingHandle', 'existingState']) {
    assert.equal(AGENT_DATA_KEYS.has(k), true, `AGENT_DATA_KEYS missing ${k}`);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-conf-'));
  const ctrl = createTaskController({
    store: {
      async open() {}, async close() {},
      async listUnresolved() { return { tasks: [] }; },
      async createIntent() { const e = new Error('conflict'); e.code = 'REQUEST_CONFLICT'; throw e; },
      async lookupRequest() { return { kind: 'found', handle: 'sh-old-1', task: { handle: 'sh-old-1', state: 'succeeded' } }; },
    },
    client: {
      async connect() {}, async probe() { return { ok: true }; }, async disconnect() {},
      async subscribe() { return () => {}; }, async resetFailed() {},
      async inspect() { return null; },
      async start() { throw new Error('must not start'); },
      async stop() { throw new Error('must not stop'); },
    },
    reader: { async readWindow() { return { code: 'OK_END', records: [], nextCursor: null, complete: true }; } },
    policy: { unitPrefix: 'vcp-g0-', installId: 'inst-p0p2', bootId: BOOT, helperPath: path.join(dir, 'h'), helperReceiptDir: dir },
  });
  t.after(async () => {
    try { await ctrl.shutdown(); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  await ctrl.initialize();
  const r = await ctrl.run({ command: 'echo new', requestId: 'req-dup-1' });
  assert.equal(r.status, 'error');
  assert.equal(r.error.code, 'CONFLICT');
  assert.equal(r.data.existingHandle, 'sh-old-1');
  assert.equal(r.data.existingState, 'succeeded');
  assert.match(r.error.message, /sh-old-1/);
  assert.equal(r.data.nextAction.kind, 'needs_operator');
  assert.equal(r.data.nextAction.resubmitAllowed, false);
});

test('262opt-5: createTaskController 透传 policy.slice 与 policy.extraPath 至 client.start', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-pass-'));
  const tasks = new Map();
  let started = null;
  const store = {
    async open() {}, async close() {},
    async getTask(h) { const row = tasks.get(h); return { task: row ? { ...row } : null }; },
    async lookupRequest() { return { kind: 'missing' }; },
    async listUnresolved() { return { tasks: [] }; },
    async expireConfirmed() { return { removed: 0, handles: [] }; },
    async stats() { return {}; },
    async createIntent(task) {
      const row = {
        revision: 0, state: task.state || 'queued', start_outcome: 'not_sent',
        termination: 'not_requested', stop_dispatch_state: 'not_sent',
        recovery_stalled: false, recovery_no_progress: 0, recovery_progress_key: null,
        systemd_invocation_id: null, stop_requested_at: null, stop_request_id: null, stop_ack_at: null,
        ...task,
      };
      tasks.set(row.handle, row);
      return { created: true, task: { ...row } };
    },
    async markStartAttempted(h, { state }) {
      const row = tasks.get(h); row.state = state || 'starting'; row.revision += 1;
      return { changed: true, task: { ...row } };
    },
    async recordStartOutcome(h, { startOutcome, state, patch }) {
      const row = tasks.get(h); if (patch) Object.assign(row, patch);
      row.start_outcome = startOutcome; if (state) row.state = state; row.revision += 1;
      return { changed: true, task: { ...row } };
    },
    async applyEvidence(h, patch) {
      const row = tasks.get(h); Object.assign(row, patch); row.revision += 1;
      return { changed: true, task: { ...row } };
    },
    async importReceipt() { return { imported: false, duplicate: true, task: null }; },
  };
  const client = {
    async connect() {}, async probe() { return { ok: true }; }, async disconnect() {},
    async subscribe() { return () => {}; }, async resetFailed() {},
    async inspect() { return null; }, async stop() { return {}; },
    async start(req) { started = req; return { jobId: 'job-pass-1' }; },
  };
  const ctrl = createTaskController({
    store,
    client,
    reader: { async readWindow() { return { code: 'OK_END', records: [], nextCursor: null, complete: true }; } },
    policy: {
      unitPrefix: 'vcp-g0-', installId: 'inst-p0p2', bootId: BOOT,
      helperPath: path.join(dir, 'h'), helperReceiptDir: dir,
      slice: 'custom-test.slice',
      extraPath: '/opt/custom-pass/bin',
    },
  });
  t.after(async () => {
    try { await ctrl.shutdown(); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  await ctrl.initialize();
  await ctrl.run({ command: 'echo pass', cwd: dir, requestId: 'req-pass-1', background: true });

  assert.ok(started && Array.isArray(started.props), 'client.start must receive encoded bus properties');
  const propVal = (name) => {
    const hit = started.props.find(([k]) => k === name);
    if (!hit) return undefined;
    const v = hit[1];
    return v && Object.prototype.hasOwnProperty.call(v, 'value') ? v.value : v && v._v;
  };
  assert.equal(propVal('Slice'), 'custom-test.slice');
  const env = propVal('Environment');
  assert.ok(Array.isArray(env));
  assert.ok(env.includes('NO_COLOR=1'));
  assert.ok(env.includes('TERM=dumb'));
  assert.ok(env.some((e) => e.startsWith('PATH=/opt/custom-pass/bin')));
});

test('262opt-6: ShellAwait.quiet 校验/互斥、运行中静默等终态与终态 tail 交付', async (t) => {
  assert.deepEqual(decodeShellAwaitArgs({ handle: 'h1', quiet: true }), { handle: 'h1', quiet: true, timeout: 90 });
  assert.deepEqual(decodeShellAwaitArgs({ handle: 'h1', quiet: 'true', tail: '20', timeout: '45' }), { handle: 'h1', quiet: true, timeout: 45, tail: 20 });
  assert.deepEqual(decodeShellAwaitArgs({ handle: 'h1', quiet: false }), { handle: 'h1', timeout: 30 });
  assert.throws(() => decodeShellAwaitArgs({ handle: 'h1', quiet: true, cursor: 'c1' }), (e) => e.code === 'INVALID_ARGUMENT');
  assert.throws(() => decodeShellAwaitArgs({ handle: 'h1', quiet: 'yes' }), (e) => e.code === 'INVALID_ARGUMENT');

  let tick = 1000;
  let readCalls = 0;
  const row = makeRow({ state: 'running', created_at: Date.now() - 3000 });
  const f = makeFixture(t, {
    initial: row,
    monotonicNow: () => { tick += 5000; return tick; },
    readWindow: async () => {
      readCalls += 1;
      return {
        code: 'OK_END',
        records: [
          { journalCursor: 'jc-q1', message: Buffer.from('step-1'), encoding: 'utf8' },
          { journalCursor: 'jc-q2', message: Buffer.from('final-ok'), encoding: 'utf8' },
        ],
        nextCursor: null,
        complete: true,
      };
    },
  });

  // 运行中静默超时：不读日志、不吐中间碎流、保留 quiet/tail 与最大等待窗口
  const rPending = await f.call('ShellAwait', { handle: HANDLE, quiet: true, tail: 1, timeout: 1 });
  assert.equal(readCalls, 0);
  assert.equal(rPending.output, '');
  assert.equal(rPending.data.records, 0);
  assert.equal(rPending.meta.partialReason, 'timeout');
  assert.equal(rPending.data.nextAction.kind, 'await');
  assert.equal(rPending.data.nextAction.args.quiet, true);
  assert.equal(rPending.data.nextAction.args.tail, 1);
  assert.equal(rPending.data.nextAction.args.timeout, 90);
  assert.ok(Number.isInteger(rPending.data.elapsedSec));

  // 终态后立刻读取并按 tail 交付尾部摘要（终态事实源 = reducer 落库的 exit_kind/exit_status）
  f.row.state = 'succeeded';
  f.row.exit_kind = 'exited';
  f.row.exit_status = '0';
  const rDone = await f.call('ShellAwait', { handle: HANDLE, quiet: true, tail: 1, timeout: 90 });
  assert.equal(readCalls, 1);
  assert.equal(rDone.output, 'final-ok');
  assert.equal(rDone.data.records, 1);
  assert.equal(rDone.data.exitCode, 0);

  // closing 降级分支：同样不读日志、保留 quiet/tail 与 maxAwaitTimeoutS，且不泄漏裸 cursor
  let closingReads = 0;
  const fClosing = makeFixture(t, {
    initial: makeRow({ state: 'running' }),
    onInspect: (ctrl) => { ctrl.beginShutdown(); return null; },
    readWindow: async () => { closingReads += 1; return { code: 'OK', records: [], nextCursor: null, complete: false }; },
  });
  const rClosing = await fClosing.call('ShellAwait', { handle: HANDLE, quiet: true, tail: 2, timeout: 5 });
  assert.equal(closingReads, 0);
  assert.equal(rClosing.meta.complete, false);
  assert.equal(rClosing.data.cursor, null);
  assert.equal(rClosing.data.nextAction.kind, 'await');
  assert.equal(rClosing.data.nextAction.args.quiet, true);
  assert.equal(rClosing.data.nextAction.args.tail, 2);
  assert.equal(rClosing.data.nextAction.args.timeout, 90);
  assert.equal(rClosing.data.nextAction.args.cursor, undefined);
});

test('262opt-7: ReadFile 批量读剩余字节不足 1024B 时停止放行并标 budget_exhausted', async (t) => {
  const { readExecute } = require('../tools/ReadFile.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-rfb-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const f1 = path.join(dir, 'a.txt');
  const f2 = path.join(dir, 'b.txt');
  fs.writeFileSync(f1, 'A'.repeat(4800));
  fs.writeFileSync(f2, 'B'.repeat(800));

  const res = await readExecute({ paths: [f1, f2] }, { cwd: dir, budget: { maxBytes: 5600, maxLines: 500 } });
  assert.equal(res.status, 'success');
  assert.equal(res.data.files[0].status, 'success');
  assert.equal(res.data.files[1].status, 'skipped');
  assert.equal(res.data.files[1].reason, 'budget_exhausted');
  assert.ok(Buffer.byteLength(res.output, 'utf8') < 6000);

  // 块头/块间空行必须计入共享预算：构造「不计块头会放行、计入块头才跳过」的临界场景。
  // 单项 output = 正文 C + "\n\n[FILE_HASH: <64hex>]"(79B)；首项块头 H = "=== [1/2] <path> (1/1 lines) ===\n"。
  // 取 C = (5600-1024-79) - floor(H/2)：不计 H 时余量 = 1024+floor(H/2) >= 1024（会放行），
  // 计入 H 后余量 = 1024-ceil(H/2) < 1024（必须跳过）。
  const f3 = path.join(dir, 'c.txt');
  const f4 = path.join(dir, 'd.txt');
  const headerLen = Buffer.byteLength(`=== [1/2] ${f3} (1/1 lines) ===\n`, 'utf8');
  const criticalBytes = 5600 - 1024 - 79 - Math.floor(headerLen / 2);
  assert.ok(criticalBytes > 0 && criticalBytes + 79 + headerLen <= 5600);
  fs.writeFileSync(f3, 'C'.repeat(criticalBytes));
  fs.writeFileSync(f4, 'D'.repeat(600));
  const resCritical = await readExecute({ paths: [f3, f4] }, { cwd: dir, budget: { maxBytes: 5600, maxLines: 500 } });
  assert.equal(resCritical.data.files[0].status, 'success');
  assert.equal(resCritical.data.files[1].status, 'skipped');
  assert.equal(resCritical.data.files[1].reason, 'budget_exhausted');

  // 多文件批量（首项吃满正文预算 + 11 项跳过）：总输出仍必须小于 6000 字节，
  // 不因逐项追加 skipped 块而撞穿外层汇总截断线；跳过项在 data.files 中完整可查。
  const many = [path.join(dir, 'big.txt')];
  fs.writeFileSync(many[0], 'E'.repeat(5600));
  for (let i = 0; i < 11; i += 1) {
    const p = path.join(dir, `skip-${i}.txt`);
    fs.writeFileSync(p, 'F'.repeat(100));
    many.push(p);
  }
  const resMany = await readExecute({ paths: many }, { cwd: dir, budget: { maxBytes: 5600, maxLines: 500 } });
  assert.equal(resMany.status, 'success');
  assert.equal(resMany.data.files[0].status, 'success');
  assert.equal(resMany.data.files.filter((f) => f.status === 'skipped').length, 11);
  assert.ok(resMany.data.files.slice(1).every((f) => f.reason === 'budget_exhausted'));
  assert.ok(Buffer.byteLength(resMany.output, 'utf8') < 6000);
});

test('262opt-8: journal.readWindow 在 endOfLog=false 时标记 remainingLowerBound 并透传至 DRC', async (t) => {
  assert.equal(AGENT_DATA_KEYS.has('remainingLowerBound'), true);
  const identity = { handle: HANDLE, installId: 'inst-p0p2', bootId: BOOT, unit: UNIT, systemdInvocationId: INVOCATION };
  const recs = [
    { journalCursor: 'jc-l1', message: Buffer.from('a'.repeat(30)), encoding: 'utf8' },
    { journalCursor: 'jc-l2', message: Buffer.from('b'.repeat(20)), encoding: 'utf8' },
  ];
  const readerMore = createJournalReader({
    backend: { async read() { return { records: recs, nextJournalCursor: 'jc-l3', endOfLog: false }; } },
  });
  const wMore = await readerMore.readWindow(identity, null, { maxRecords: 10, maxBytes: 40, maxMessageBytes: 1024 });
  assert.equal(wMore.code, 'OK_LIMIT');
  assert.equal(wMore.remainingLines, 1);
  assert.equal(wMore.remainingBytes, 20);
  assert.equal(wMore.remainingLowerBound, true);

  const readerEnd = createJournalReader({
    backend: { async read() { return { records: recs, endOfLog: true }; } },
  });
  const wEnd = await readerEnd.readWindow(identity, null, { maxRecords: 10, maxBytes: 40, maxMessageBytes: 1024 });
  assert.equal(wEnd.code, 'OK_LIMIT');
  assert.equal(wEnd.remainingLowerBound, undefined);

  const f = makeFixture(t, {
    initial: makeRow({ state: 'succeeded' }),
    readWindow: async () => ({
      code: 'OK_LIMIT',
      records: [{ journalCursor: 'jc-l1', message: Buffer.from('line1'), encoding: 'utf8', cut: false }],
      nextCursor: encodeCursor({ h: HANDLE, b: BOOT, i: INVOCATION, jc: 'jc-l2', off: 0, n: 1 }),
      complete: false,
      partialReason: 'limit',
      remainingLines: 1,
      remainingBytes: 20,
      remainingLowerBound: true,
    }),
  });
  const res = await f.call('ShellAwait', { handle: HANDLE, timeout: 1 });
  assert.equal(res.data.remainingLines, 1);
  assert.equal(res.data.remainingBytes, 20);
  assert.equal(res.data.remainingLowerBound, true);
});