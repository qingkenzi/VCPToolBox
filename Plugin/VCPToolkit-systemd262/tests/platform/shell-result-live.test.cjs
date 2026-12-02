'use strict';
/**
 * 显式授权的真实 systemd 回归，不进入默认 npm test。
 * VCP_SHELL_LIVE=1 VCP_SHELL_LIVE_ROOT=/tmp/<private-root> \
 *   /usr/local/bin/node --test tests/platform/shell-result-live.test.cjs
 *
 * 独立 SQLite/receipt/cwd、唯一测试 unit 前缀、15 秒物理运行上限。
 * 只停止本进程记录的测试 unit；不访问生产账本，不改宿主/配置/原生二进制。
 * 丢回包场景只在测试端包装真实客户端：先真实执行，再丢弃返回值。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const { createTaskStore } = require('../../runtime/tasks/store.js');
const { createDbusSystemdClient } = require('../../runtime/tasks/systemd-dbus.js');
const { createJournalReader, createHelperBackend } = require('../../runtime/tasks/journal.js');
const { createTaskController } = require('../../runtime/tasks/controller.js');
const { createShellAdapters } = require('../../runtime/adapters/shell.js');
const { normalizeProtocolV1 } = require('../../runtime/result.js');

const ROOT = process.env.VCP_SHELL_LIVE_ROOT;
const AUTHORIZED = process.env.VCP_SHELL_LIVE === '1' && ROOT && path.isAbsolute(ROOT);
const WORK = path.resolve(__dirname, '..', '..');
const HELPER = path.join(WORK, 'native', 'vcp-task-helper');
const RUN_ID = `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
const tick = ms => new Promise(resolve => setTimeout(resolve, ms));
const quote = text => `'${text.replace(/'/g, "'\\''")}'`;

function live(name, fn) {
  test(name, { timeout: 30000, skip: AUTHORIZED ? false : 'requires VCP_SHELL_LIVE=1 and an absolute VCP_SHELL_LIVE_ROOT' }, fn);
}

async function fixture(t, label, policyOverrides = {}) {
  assert.ok(AUTHORIZED, 'real platform calls require explicit authorization');
  assert.ok(Number(process.versions.node.split('.')[0]) >= 24, 'use the native-compatible Node 24+');
  fs.mkdirSync(ROOT, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(path.join(ROOT, `${label}-`));
  const prefix = `vcp-shell-live-${RUN_ID}-${label}-`;
  const installId = `live-${RUN_ID}-${label}`;
  const receiptDir = path.join(dir, 'receipts');
  fs.mkdirSync(receiptDir, { mode: 0o700 });
  const units = new Set();
  const events = [];
  const counts = { start: 0, stop: 0 };
  const faults = { startReply: false, stopReply: false };
  const helperHash = crypto.createHash('sha256').update(fs.readFileSync(HELPER)).digest('hex');
  const store = createTaskStore({ dataDir: path.join(dir, 'data'), installId });
  const client = createDbusSystemdClient();
  const start = client.start.bind(client);
  client.start = async (...args) => {
    const unit = args[0].unit;
    assert.ok(unit.startsWith(prefix), 'never submit a unit outside this test prefix');
    units.add(unit);
    counts.start += 1;
    const result = await start(...args);
    if (faults.startReply) {
      faults.startReply = false;
      throw Object.assign(new Error('test-only lost Start reply after real dispatch'), { code: 'CONNECTION_CLOSED' });
    }
    return result;
  };
  const stop = client.stop.bind(client);
  client.stop = async (...args) => {
    assert.ok(units.has(args[0].unit), 'never stop a unit not submitted by this fixture');
    counts.stop += 1;
    const result = await stop(...args);
    if (faults.stopReply) {
      faults.stopReply = false;
      throw Object.assign(new Error('test-only lost Stop reply after real dispatch'), { code: 'CONNECTION_CLOSED' });
    }
    return result;
  };
  const reader = createJournalReader({ backend: createHelperBackend({ helperPath: HELPER, timeoutMs: 5000 }) });
  const ctrl = createTaskController({
    store, client, reader,
    policy: {
      unitPrefix: prefix, installId, helperPath: HELPER, helperReceiptDir: receiptDir, cwd: dir,
      defaultAwaitTimeoutS: 2, stopWaitMs: 5000, stopGraceMs: 500, runtimeLimitMs: 15000,
      memoryMaxBytes: 128 * 1024 * 1024, memorySwapMaxBytes: 0, tasksMax: 32, cpuPercent: 50,
      ...policyOverrides,
    },
  });
  t.after(async () => {
    try {
      await ctrl.shutdown();
    } finally {
      const cleanup = [];
      for (const unit of units) {
        assert.ok(unit.startsWith(prefix));
        for (const operation of ['stop', 'reset-failed']) {
          const result = spawnSync('systemctl', [operation, unit], { encoding: 'utf8', timeout: 8000 });
          cleanup.push({ unit, operation, status: result.status });
        }
      }
      const remaining = execFileSync('systemctl', ['list-units', `${prefix}*`, '--all', '--no-legend', '--plain'], { encoding: 'utf8', timeout: 8000 }).trim();
      events.push({ cleanup, remaining, counts });
      fs.writeFileSync(path.join(dir, 'evidence.json'), JSON.stringify({ prefix, installId, node: process.version, helperHash, events }, null, 2));
      assert.equal(remaining, '', 'all units belonging to this fixture must be gone');
      assert.equal(crypto.createHash('sha256').update(fs.readFileSync(HELPER)).digest('hex'), helperHash, 'do not modify the native helper');
    }
  });
  const adapters = createShellAdapters(ctrl);
  const f = {
    dir, store, counts, faults, events,
    async call(tool, args) {
      const adapter = adapters[tool];
      const raw = await adapter.execute(adapter.decode(args), {});
      const result = normalizeProtocolV1(tool, raw, `live-${events.length}`);
      events.push({ tool, args, result });
      return result;
    },
  };
  await ctrl.initialize();
  return f;
}

async function drain(f, initial) {
  let result = initial;
  let output = result.output;
  for (let attempt = 0; !result.meta.complete && attempt < 12; attempt += 1) {
    const action = result.data.nextAction;
    assert.ok(action && ['await', 'reread'].includes(action.kind), 'only execute the returned read-only continuation');
    assert.equal(action.tool, 'ShellAwait');
    result = await f.call(action.tool, action.args);
    output += result.output;
  }
  assert.equal(result.meta.complete, true, 'bounded continuation must finish');
  return { result, output };
}

async function noisyTask(f, key) {
  const marker = path.join(f.dir, `${key}.ready`);
  const command = `for ((i=1; i<=600; i++)); do printf 'live-line-%04d\\n' "$i"; done; printf ready > ${quote(marker)}; exec sleep 12`;
  const result = await f.call('ShellRun', { requestId: key, command, background: true });
  assert.equal(result.meta.complete, false);
  assert.ok(result.data.handle);
  for (let attempt = 0; !fs.existsSync(marker) && attempt < 100; attempt += 1) await tick(25);
  assert.ok(fs.existsSync(marker), 'the real task must finish emitting its pagination fixture before stopping');
  // helper 默认每批 64 条，controller 的 200 是上限，不是保证的批大小。
  // 先确认真实 sd-journal 可读且有位置，再由停止后的断言验证仍有未读页。
  let sample;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    sample = await f.call('ShellAwait', { handle: result.data.handle, timeout: 0 });
    if (sample.data.records > 0 && sample.data.cursor) break;
    await tick(25);
  }
  assert.ok(sample.data.records > 0 && sample.data.cursor, 'the native reader must return records and a continuation cursor');
  return result.data.handle;
}

live('live wait timeout does not kill; explicit requestId deduplicates the real command', async t => {
  const f = await fixture(t, 'wait');
  const missing = await f.call('ShellRun', { command: 'printf must-not-run' });
  assert.equal(missing.error.code, 'INVALID_ARGUMENT');
  assert.equal(f.counts.start, 0);
  const marker = path.join(f.dir, 'once.txt');
  const command = `printf 'once\\n' >> ${quote(marker)}; printf 'live-wait-before\\n'; sleep 2; printf 'live-wait-after\\n'`;
  const first = await f.call('ShellRun', { command, requestId: 'wait-once', timeout: '1' });
  assert.equal(first.meta.complete, false);
  assert.equal(first.meta.partialReason, 'timeout');
  assert.equal(first.task.complete, false);
  const done = await drain(f, first);
  assert.equal(done.result.task.state, 'succeeded');
  assert.equal(done.result.data.cause, null);
  assert.match(done.output, /live-wait-before/);
  assert.match(done.output, /live-wait-after/);
  const again = await f.call('ShellRun', { command, requestId: 'wait-once', timeout: 0, background: true });
  assert.equal(again.data.handle, first.data.handle);
  const conflict = await f.call('ShellRun', { command: 'printf different', requestId: 'wait-once' });
  assert.equal(conflict.error.code, 'CONFLICT');
  assert.equal(f.counts.start, 1);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'once\n', 'the side effect must physically happen only once');
});

live('live physical RuntimeMax limit is distinct from the caller wait timeout', async t => {
  const f = await fixture(t, 'limit', { runtimeLimitMs: 750 });
  const first = await f.call('ShellRun', { command: 'printf "physical-limit\\n"; exec sleep 30', requestId: 'physical-limit', timeout: 5 });
  const { result } = await drain(f, first);
  assert.equal(result.task.state, 'timed_out');
  assert.equal(result.task.complete, true);
  assert.equal(result.error.code, 'TIMEOUT');
  assert.equal(result.data.cause, 'timeout');
});

live('real Start with a test-only lost reply recovers via requestId and clears unknown cause', async t => {
  const f = await fixture(t, 'recover');
  f.faults.startReply = true;
  const first = await f.call('ShellRun', { command: 'sleep 0.4; printf "live-recovered\\n"', requestId: 'lost-start-reply', background: true });
  assert.equal(first.data.commitState, 'unknown');
  assert.equal(first.data.nextAction.tool, 'ShellAwait');
  assert.equal(first.data.nextAction.args.requestId, 'lost-start-reply');
  assert.equal(first.data.nextAction.resubmitAllowed, false);
  const before = (await f.store.getTask(first.data.handle)).task;
  assert.equal(before.cause, 'unknown');
  const { result, output } = await drain(f, first);
  assert.equal(result.task.state, 'succeeded');
  assert.equal(result.data.cause, null);
  assert.equal((await f.store.getTask(first.data.handle)).task.cause, null);
  assert.match(output, /live-recovered/);
  assert.equal(f.counts.start, 1, 'recovery must never dispatch Start again');
});

live('real Stop with a test-only lost reply cannot expose cancelled through a partial journal window', async t => {
  const f = await fixture(t, 'uncertain');
  const handle = await noisyTask(f, 'noisy-uncertain');
  f.faults.stopReply = true;
  const result = await f.call('ShellKill', { handle });
  assert.equal(result.task.state, 'unknown');
  assert.equal(result.task.complete, false);
  assert.equal(result.meta.complete, false);
  assert.equal(result.meta.partialReason, 'unverified_termination');
  assert.equal(result.data.nextAction.kind, 'needs_operator');
  assert.equal(result.data.nextAction.resubmitAllowed, false);
  assert.ok(result.data.cursor, 'preserve the unread output position');
  assert.ok(result.data.records > 0);
  assert.match(result.output, /live-line-0001/);
  const row = (await f.store.getTask(handle)).task;
  assert.equal(row.stop_dispatch_state, 'uncertain');
  assert.equal(row.state, 'cancelled', 'the public demotion does not rewrite the observed ledger terminal state');
  assert.equal(f.counts.stop, 1);
});

live('real confirmed cancellation keeps task.complete=true while journal pages remain unread', async t => {
  const f = await fixture(t, 'confirmed');
  const handle = await noisyTask(f, 'noisy-confirmed');
  const first = await f.call('ShellKill', { handle });
  assert.equal(first.task.state, 'cancelled');
  assert.equal(first.task.complete, true);
  assert.equal(first.meta.complete, false);
  assert.equal(first.data.nextAction.kind, 'reread');
  const { result, output } = await drain(f, first);
  assert.equal(result.task.state, 'cancelled');
  assert.equal(result.error.code, 'CANCELLED');
  const delivered = output.split('\n').filter(line => /^live-line-\d{4}$/.test(line));
  assert.deepEqual(delivered, Array.from({ length: 600 }, (_, i) => `live-line-${String(i + 1).padStart(4, '0')}`), 'native pagination must neither duplicate nor omit records');
  const again = await f.call('ShellKill', { handle });
  assert.equal(again.data.kill, 'already_terminal');
  assert.equal(f.counts.stop, 1, 'a terminal kill is idempotent');
});
