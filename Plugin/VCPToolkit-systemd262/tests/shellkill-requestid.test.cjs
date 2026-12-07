'use strict';
/**
 * tests/shellkill-requestid.test.cjs — ShellKill 可选 requestId 寻址别名（R07 对称）。
 *
 * 覆盖（a-f）：
 *   a) 凭 requestId 成功终止运行中任务；
 *   b) 凭 requestId 对已终态任务调用 ShellKill 保持 already_terminal 幂等（不补发 Stop）；
 *   c) handle 与 requestId 同传拒绝（严格互斥，INVALID_ARGUMENT）；
 *   d) 两者皆缺拒绝（INVALID_ARGUMENT）；
 *   e) 跨会话相同 requestId 不可见、不可误杀（ShellKill 与 ShellAwait 共用同一作用域路径）；
 *   f) 未知 requestId 正确报错且不误判任务未运行；
 *   g) 跨会话同键 ShellRun 不泄漏他会话 handle；
 *   h) runtime 端到端：hostContext.sessionKey 透传且跨会话不可误杀；
 *   i) 无会话调用方（无 sessionKey）不可定位/误杀会话作用域任务；
 *   j) 旧库 NULL 作用域墓碑仍可定位（重启恢复兼容）。
 *
 * 层级：真实 store（临时 SQLite）+ fake client/reader（不触达 systemd）。
 * 会话作用域：context.sessionKey 经 SHA-256 后写入请求账本；不同 sessionKey 互不可见。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const WORK = path.resolve(__dirname, '..');
const { createTaskController } = require(path.join(WORK, 'runtime', 'tasks', 'controller.js'));
const { createTaskStore } = require(path.join(WORK, 'runtime', 'tasks', 'store.js'));
const { sessionScopeHash } = require(path.join(WORK, 'runtime', 'tasks', 'request.js'));
const shellAdapter = require(path.join(WORK, 'runtime', 'adapters', 'shell.js'));
const { createRegistry } = require(path.join(WORK, 'runtime', 'registry.js'));
const { createRuntime } = require(path.join(WORK, 'runtime', 'runtime.js'));

const bounded = (name, fn, timeout = 15000) => test(name, { timeout }, fn);

const POLICY = Object.freeze({
  unitPrefix: 'vcp-g0-',
  installId: 'inst-kill-req',
  helperPath: '/tmp/vcp-kill-req-helper',
  helperReceiptDir: '/tmp/vcp-kill-req-receipts',
  bootId: 'boot-kill-req',
  defaultAwaitTimeoutS: 1,
  stopWaitMs: 50,
});

function makeClient() {
  const calls = { start: 0, stop: 0 };
  return {
    calls,
    async connect() {},
    async probe() { return { ok: true }; },
    async start() { calls.start += 1; return { jobId: 'job-kill-req' }; },
    async stop() { calls.stop += 1; return {}; },
    async inspect() { return null; },
    async subscribe() { return () => {}; },
    async resetFailed() { return {}; },
    async disconnect() { return {}; },
  };
}

function makeReader() {
  return {
    async readWindow() {
      return { code: 'OK_END', records: [], nextCursor: null, complete: true };
    },
  };
}

/** 每个用例独立临时库；返回 controller/store/client 与幂等清理。 */
async function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-kill-req-'));
  const store = createTaskStore({ dataDir: dir, installId: POLICY.installId });
  const client = makeClient();
  const ctrl = createTaskController({
    store, client, reader: makeReader(), clock: () => Date.now(), policy: POLICY,
  });
  await ctrl.initialize();
  return {
    dir, store, client, ctrl,
    async dispose() {
      await ctrl.shutdown().catch(() => {});
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

bounded('KILL-REQ-a 凭 requestId 成功终止运行中任务', async () => {
  const f = await fixture();
  try {
    const run = await f.ctrl.run({ command: 'sleep 10', background: true, requestId: 'kill-a-1' }, {});
    assert.equal(run.status, 'success', JSON.stringify(run));
    const handle = run.data.handle;
    assert.ok(handle, 'run 必须返回 handle');

    const kill = await f.ctrl.kill({ requestId: 'kill-a-1' }, {});
    assert.equal(kill.status, 'success', JSON.stringify(kill));
    assert.equal(kill.data.handle, handle, 'requestId 必须解析到原任务 handle');
    assert.equal(kill.data.kill, 'stop_requested');
    assert.equal(f.client.calls.stop, 1, '凭 requestId 应只发一次 Stop');
  } finally {
    await f.dispose();
  }
});

bounded('KILL-REQ-b 已终态任务经 requestId 仍 already_terminal 且不补发 Stop', async () => {
  const f = await fixture();
  try {
    const run = await f.ctrl.run({ command: 'echo done', background: true, requestId: 'kill-b-1' }, {});
    const handle = run.data.handle;
    const row = (await f.store.getTask(handle)).task;
    // 模拟任务已自然进入终态（不经过 Stop）。
    await f.store.applyEvidence(
      handle,
      { state: 'succeeded', exit_kind: 'exited', exit_status: 0, finished_at: Date.now() },
      { expectedRevision: row.revision },
    );

    const kill = await f.ctrl.kill({ requestId: 'kill-b-1' }, {});
    assert.equal(kill.status, 'success', JSON.stringify(kill));
    assert.equal(kill.data.handle, handle);
    assert.equal(kill.data.kill, 'already_terminal', '已终态必须保持既有幂等语义');
    assert.equal(f.client.calls.stop, 0, '已终态不得补发 Stop');
  } finally {
    await f.dispose();
  }
});

bounded('KILL-REQ-c handle 与 requestId 同传拒绝（严格互斥）', async () => {
  const f = await fixture();
  try {
    const run = await f.ctrl.run({ command: 'sleep 10', background: true, requestId: 'kill-c-1' }, {});
    const both = await f.ctrl.kill({ handle: run.data.handle, requestId: 'kill-c-1' }, {});
    assert.equal(both.status, 'error');
    assert.equal(both.error.code, 'INVALID_ARGUMENT');
    assert.equal(f.client.calls.stop, 0, '参数非法不得触发 Stop');
    // adapter 层同样拒绝（禁止静默择一）
    assert.throws(
      () => shellAdapter.decodeShellKillArgs({ handle: 'h', requestId: 'r' }),
      (e) => e.code === 'INVALID_ARGUMENT',
    );
  } finally {
    await f.dispose();
  }
});

bounded('KILL-REQ-d handle 与 requestId 皆缺拒绝', async () => {
  const f = await fixture();
  try {
    const neither = await f.ctrl.kill({}, {});
    assert.equal(neither.status, 'error');
    assert.equal(neither.error.code, 'INVALID_ARGUMENT');
    assert.equal(f.client.calls.stop, 0);
    assert.throws(() => shellAdapter.decodeShellKillArgs({}), (e) => e.code === 'INVALID_ARGUMENT');
    assert.throws(
      () => shellAdapter.decodeShellKillArgs({ handle: null, requestId: null }),
      (e) => e.code === 'INVALID_ARGUMENT',
    );
  } finally {
    await f.dispose();
  }
});

bounded('KILL-REQ-e 跨会话相同 requestId 不可见且不误杀', async () => {
  const f = await fixture();
  try {
    const run = await f.ctrl.run(
      { command: 'sleep 20', background: true, requestId: 'kill-e-shared' },
      { sessionKey: 'sess-A' },
    );
    assert.equal(run.status, 'success', JSON.stringify(run));
    const handle = run.data.handle;

    // store 层：会话作用域不同的查询一律 missing（不泄露 handle/task）。
    const lookA = await f.store.lookupRequest('kill-e-shared', { sessionKey: sessionScopeHash('sess-A') });
    assert.equal(lookA.kind, 'found');
    const lookB = await f.store.lookupRequest('kill-e-shared', { sessionKey: sessionScopeHash('sess-B') });
    assert.equal(lookB.kind, 'missing', '跨会话必须不可见');

    // ShellKill：B 会话不得命中，更不得误杀。
    const killB = await f.ctrl.kill({ requestId: 'kill-e-shared' }, { sessionKey: 'sess-B' });
    assert.equal(killB.status, 'error', JSON.stringify(killB));
    assert.equal(f.client.calls.stop, 0, '跨会话不得触发 Stop');
    assert.equal(killB.data.requestId, 'kill-e-shared');
    assert.equal(killB.data.nextAction.kind, 'needs_operator');
    assert.match(killB.error.message, /不据此推断任务未运行/);

    // ShellAwait：同一作用域路径，同样不可见（不伪造 handle）。
    const awaitB = await f.ctrl.awaitTask({ requestId: 'kill-e-shared', timeout: 0 }, { sessionKey: 'sess-B' });
    assert.equal(awaitB.status, 'error', JSON.stringify(awaitB));
    assert.equal(awaitB.data.nextAction.kind, 'needs_operator');

    // 同会话 A 仍可正常定位并终止，证明隔离不是"一律拒绝"。
    const killA = await f.ctrl.kill({ requestId: 'kill-e-shared' }, { sessionKey: 'sess-A' });
    assert.equal(killA.status, 'success', JSON.stringify(killA));
    assert.equal(killA.data.handle, handle);
    assert.equal(f.client.calls.stop, 1, '本会话仍应恰好发送一次 Stop');
  } finally {
    await f.dispose();
  }
});

bounded('KILL-REQ-f 未知 requestId 报错且不误判任务未运行', async () => {
  const f = await fixture();
  try {
    const r = await f.ctrl.kill({ requestId: 'kill-f-unknown' }, {});
    assert.equal(r.status, 'error', JSON.stringify(r));
    assert.equal(f.client.calls.stop, 0, '未知请求键不得触发 Stop');
    assert.equal(r.data.requestId, 'kill-f-unknown', '必须回显原 requestId');
    assert.equal(r.data.nextAction.kind, 'needs_operator');
    assert.equal(r.data.nextAction.resubmitAllowed, false);
    assert.match(r.data.nextAction.hint, /不得当作可安全重提/);
    // 现有契约：NOT_FOUND 对外归一为 INVALID_ARGUMENT，且 message 明示不推断任务未运行。
    assert.equal(r.error.code, 'INVALID_ARGUMENT');
    assert.match(r.error.message, /不据此推断任务未运行/);
    assert.match(r.error.message, /not located/);
  } finally {
    await f.dispose();
  }
});

bounded('KILL-REQ-g 跨会话同键 ShellRun 不泄漏他会话 handle', async () => {
  const f = await fixture();
  try {
    const a = await f.ctrl.run({ command: 'sleep 10', background: true, requestId: 'kill-g-shared' }, { sessionKey: 'sess-A' });
    assert.equal(a.status, 'success', JSON.stringify(a));
    const b = await f.ctrl.run({ command: 'sleep 10', background: true, requestId: 'kill-g-shared' }, { sessionKey: 'sess-B' });
    assert.equal(b.status, 'error', JSON.stringify(b));
    assert.equal(b.error.code, 'CONFLICT');
    assert.match(b.error.message, /其他会话/);
    assert.equal(b.data.nextAction.kind, 'none');
    assert.equal(b.data.nextAction.resubmitAllowed, true, '撞键未创建任务：应允许换新 requestId 重提');
    assert.equal(b.data && b.data.handle, undefined, '不得向他会话泄漏 handle');
    assert.equal(b.data && b.data.existingHandle, undefined, '不得向他会话泄漏 existingHandle');
    assert.equal(f.client.calls.start, 1, '跨会话同键不得再次 Start');
  } finally {
    await f.dispose();
  }
});

bounded('KILL-REQ-i 无会话调用方不可定位/误杀会话作用域任务', async () => {
  const f = await fixture();
  try {
    const run = await f.ctrl.run(
      { command: 'sleep 10', background: true, requestId: 'kill-i-1' },
      { sessionKey: 'sess-A' },
    );
    assert.equal(run.status, 'success', JSON.stringify(run));

    // 无 sessionKey 的调用方（宿主其它工具/人工入口）不得命中作用域任务。
    const killNone = await f.ctrl.kill({ requestId: 'kill-i-1' }, {});
    assert.equal(killNone.status, 'error', JSON.stringify(killNone));
    assert.equal(f.client.calls.stop, 0, '无会话调用方不得误杀');
    const awaitNone = await f.ctrl.awaitTask({ requestId: 'kill-i-1', timeout: 0 }, {});
    assert.equal(awaitNone.status, 'error');

    // 无会话同键 Run 也不得复用他会话任务。
    const runNone = await f.ctrl.run({ command: 'echo x', background: true, requestId: 'kill-i-1' }, {});
    assert.equal(runNone.status, 'error', JSON.stringify(runNone));
    assert.equal(runNone.error.code, 'CONFLICT');
    assert.equal(f.client.calls.start, 1, '无会话同键不得再次 Start');

    // 本会话仍可正常定位并终止。
    const killA = await f.ctrl.kill({ requestId: 'kill-i-1' }, { sessionKey: 'sess-A' });
    assert.equal(killA.status, 'success', JSON.stringify(killA));
    assert.equal(f.client.calls.stop, 1);
  } finally {
    await f.dispose();
  }
});

bounded('KILL-REQ-j 旧库（v2 含数据）→v3 迁移：历史 NULL 墓碑仍可按 requestId 定位', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-kill-legacy-'));
  try {
    // 手工构造真实 v2 库（含一条活任务 + 一条请求墓碑），验证 v3 增量迁移不丢数据。
    const Database = require(path.join(WORK, 'node_modules', 'better-sqlite3'));
    const { MIGRATIONS } = require(path.join(WORK, 'runtime', 'tasks', 'schema.js'));
    const raw = new Database(path.join(dir, 'tasks.db'));
    raw.exec(MIGRATIONS[1]);
    raw.exec(MIGRATIONS[2]);
    raw.pragma('user_version = 2');
    raw.prepare("INSERT INTO metadata(key,value) VALUES ('install_id',?),('schema_version','2')").run(POLICY.installId);
    raw.prepare(
      `INSERT INTO tasks(handle,install_id,boot_id,unit,state,created_at,command,cwd,effective_policy_json)
       VALUES ('sh-legacy-1',?,?,'vcp-g0-legacy1.service','running',?,'sleep 1','/','{}')`,
    ).run(POLICY.installId, POLICY.bootId, Date.now());
    raw.prepare(
      `INSERT INTO task_requests(install_id,request_id,fingerprint_version,fingerprint,handle,created_at)
       VALUES (?,?,'1','fp-legacy','sh-legacy-1',?)`,
    ).run(POLICY.installId, 'legacy-1', Date.now());
    raw.close();

    const store = createTaskStore({ dataDir: dir, installId: POLICY.installId });
    await store.open();
    assert.equal((await store.stats()).schemaVersion, 4, 'v2 库必须平滑升级到当前 v4');
    const verify = new Database(path.join(dir, 'tasks.db'), { readonly: true });
    assert.equal(Number(verify.pragma('user_version', { simple: true })), 4, 'DB 头必须为 v4');
    assert.ok(
      verify.prepare('PRAGMA table_info(task_requests)').all().some((c) => c.name === 'session_key'),
      'v3 必须新增 session_key 列',
    );
    verify.close();
    const task = await store.getTask('sh-legacy-1');
    assert.equal(task.task && task.task.state, 'running', '升级不得丢失活任务');
    const look = await store.lookupRequest('legacy-1', { sessionKey: sessionScopeHash('sess-X') });
    assert.equal(look.kind, 'found', '历史 NULL 墓碑必须保持全局可见（重启恢复窗口）');
    await store.close();

    // 重复打开不重复迁移。
    const store2 = createTaskStore({ dataDir: dir, installId: POLICY.installId });
    await store2.open();
    assert.equal((await store2.stats()).schemaVersion, 4);
    await store2.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

bounded('KILL-REQ-h runtime 端到端：hostContext.sessionKey 透传且跨会话不可误杀', async () => {
  const f = await fixture();
  try {
    const adapters = shellAdapter.createShellAdapters(f.ctrl);
    const registry = createRegistry({
      ShellRun: adapters.ShellRun, ShellAwait: adapters.ShellAwait, ShellKill: adapters.ShellKill,
    });
    const runtime = createRuntime({ registry, services: { async initialize() {} }, config: {} });
    await runtime.initialize();
    const host = (sessionKey) => ({
      sessionKey, pluginName: 'VCPToolkit-systemd262', deadlineMonotonicMs: performance.now() + 60000,
    });

    const run = await runtime.execute(
      { tool: 'ShellRun', command: 'sleep 10', background: true, requestId: 'kill-h-1' },
      host('sess-A'),
    );
    assert.equal(run.status, 'success', JSON.stringify(run));

    const killB = await runtime.execute({ tool: 'ShellKill', requestId: 'kill-h-1' }, host('sess-B'));
    assert.equal(killB.status, 'error', JSON.stringify(killB));
    assert.equal(f.client.calls.stop, 0, 'runtime 路径也不得跨会话误杀');

    const killA = await runtime.execute({ tool: 'ShellKill', requestId: 'kill-h-1' }, host('sess-A'));
    assert.equal(killA.status, 'success', JSON.stringify(killA));
    assert.equal(killA.result.data.handle, run.result.data.handle);
    assert.equal(f.client.calls.stop, 1);
    await runtime.shutdown();
  } finally {
    await f.dispose();
  }
});
