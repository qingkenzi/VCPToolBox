'use strict';
/**
 * tests/shelllist.test.cjs — ShellList 只读枚举工具（会话作用域隔离）。
 *
 * 覆盖：
 *  1) 参数严格解码：state active(默认)/terminal/all；limit 正整数 1..100 默认 20；
 *     adapter 层复用 decodeSafePositiveInt 兼容纯十进制正整数字符串（如 VCP 文本宏 "5"），
 *     非法 state、非纯十进制/带空白/小数/0/越界字符串与 null/布尔 → INVALID_ARGUMENT；
 *     controller 层仅接收已解码安全整数。
 *  2) active/terminal/all 过滤、createdAt DESC 排序、limit 截断、紧凑字段与 command 单行截断。
 *  3) 跨会话隔离：A/B 互不可见；无会话调用方只见 '' 任务；旧库历史 NULL 行对任何调用方不可见。
 *  4) v3 → v4 平滑迁移：旧任务保留且不泄露，新列/索引存在，重复打开幂等。
 *  5) 端到端闭环：ShellRun(background) 后不记 handle → ShellList 找回 hnd-<8hex> 短别名
 *     → 直接传 ShellAwait / ShellKill 成功执行。
 *  6) Shell 门禁关闭时 ShellList 返回 DEPENDENCY_UNAVAILABLE（四文件工具不受影响）。
 *
 * 层级：真实 store（临时 SQLite）+ 真实 controller（fake client/reader，不触达 systemd）。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const WORK = path.resolve(__dirname, '..');
const { createTaskStore } = require(path.join(WORK, 'runtime', 'tasks', 'store.js'));
const { createTaskController } = require(path.join(WORK, 'runtime', 'tasks', 'controller.js'));
const { sessionScopeHash } = require(path.join(WORK, 'runtime', 'tasks', 'request.js'));
const { MIGRATIONS } = require(path.join(WORK, 'runtime', 'tasks', 'schema.js'));
const shellAdapter = require(path.join(WORK, 'runtime', 'adapters', 'shell.js'));
const { createAliasStore } = require(path.join(WORK, 'runtime', 'session', 'alias-store.js'));
const { createRegistry } = require(path.join(WORK, 'runtime', 'registry.js'));
const { createRuntime } = require(path.join(WORK, 'runtime', 'runtime.js'));
const { createSessionState } = require(path.join(WORK, 'runtime', 'session-state.js'));
const { projectProtocolV1ForAI } = require(path.join(WORK, 'runtime', 'ai-projection.js'));
const { createToolkitInstance } = require(path.join(WORK, 'VCPToolkit.js'));

const bounded = (name, fn, timeout = 25000) => test(name, { timeout }, fn);

const POLICY = Object.freeze({
  unitPrefix: 'vcp-g0-',
  installId: 'inst-shelllist',
  helperPath: '/tmp/vcp-shelllist-helper',
  helperReceiptDir: '/tmp/vcp-shelllist-receipts',
  bootId: 'boot-shelllist',
  defaultAwaitTimeoutS: 1,
  stopWaitMs: 50,
});

const HASH_A = sessionScopeHash('sess-A');
const HASH_B = sessionScopeHash('sess-B');

function makeClient() {
  const calls = { start: 0, stop: 0 };
  return {
    calls,
    async connect() {},
    async probe() { return { ok: true }; },
    async start() { calls.start += 1; return { jobId: 'job-shelllist' }; },
    async stop() { calls.stop += 1; return {}; },
    async inspect() { return null; },
    async subscribe() { return () => {}; },
    async resetFailed() { return {}; },
    async disconnect() { return {}; },
  };
}

function makeReader() {
  return { async readWindow() { return { code: 'OK_END', records: [], nextCursor: null, complete: true }; } };
}

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-shelllist-')); }
function rm(dir) { fs.rmSync(dir, { recursive: true, force: true }); }

function makeStore(dir) {
  return createTaskStore({ dataDir: dir, installId: POLICY.installId });
}

async function makeController(store) {
  const client = makeClient();
  const ctrl = createTaskController({ store, client, reader: makeReader(), clock: () => Date.now(), policy: POLICY });
  await ctrl.initialize();
  return { client, ctrl };
}

/** 每用例独立临时库；无论成败都关闭 store/controller（lock helper 不得挂住事件循环）。 */
function withFixture(fn) {
  return async () => {
    const dir = tmp();
    const store = makeStore(dir);
    let ctrl = null;
    try {
      const made = await makeController(store);
      ctrl = made.ctrl;
      await fn({ dir, store, client: made.client, ctrl });
    } finally {
      if (ctrl) await ctrl.shutdown().catch(() => {});
      await store.close().catch(() => {});
      rm(dir);
    }
  };
}

function task(handle, { createdAt, sessionKey = '', state = 'queued', requestId } = {}) {
  const out = {
    handle,
    install_id: POLICY.installId,
    boot_id: POLICY.bootId,
    unit: `vcp-g0-${handle.replace(/^sh-/, '')}.service`,
    state,
    created_at: createdAt,
    command: 'echo hi',
    cwd: '/',
    effective_policy_json: '{}',
    session_key: sessionKey,
  };
  if (requestId) {
    out.request_id = requestId;
    out.request_fingerprint = `fp-${requestId}`;
    out.request_fingerprint_version = 1;
    out.request_session_key = sessionKey || null;
  }
  return out;
}

// ───────────────────────── 1. 解码严格性 ─────────────────────────

test('SHELLLIST-01 参数解码：state/limit 严格校验（兼容纯十进制整数字符串，拒绝非法形态与越界）', () => {
  const { decodeShellListArgs } = shellAdapter;
  assert.deepEqual(decodeShellListArgs({}), {});
  assert.deepEqual(decodeShellListArgs({ state: 'active', limit: 20 }), { state: 'active', limit: 20 });
  assert.deepEqual(decodeShellListArgs({ state: 'terminal', limit: 1 }), { state: 'terminal', limit: 1 });
  assert.deepEqual(decodeShellListArgs({ state: 'all', limit: 100 }), { state: 'all', limit: 100 });
  // VCP 文本宏入口传参均为字符串：兼容纯十进制正整数字符串 1..100
  assert.deepEqual(decodeShellListArgs({ state: 'all', limit: '5' }), { state: 'all', limit: 5 });
  assert.deepEqual(decodeShellListArgs({ state: 'active', limit: '1' }), { state: 'active', limit: 1 });
  assert.deepEqual(decodeShellListArgs({ state: 'terminal', limit: '100' }), { state: 'terminal', limit: 100 });
  // 丢弃无关字段（含 raw args 伪造的会话键）
  assert.deepEqual(decodeShellListArgs({ junk: 1, sessionKey: 'sess-A' }), {});

  for (const bad of [{ state: 'nope' }, { state: '' }, { state: null }, { state: 1 }, { state: true }]) {
    assert.throws(() => decodeShellListArgs(bad), (e) => e.code === 'INVALID_ARGUMENT', JSON.stringify(bad));
  }
  for (const bad of [
    { limit: '' }, { limit: '0' }, { limit: '101' }, { limit: '-1' }, { limit: '2.5' },
    { limit: ' 20' }, { limit: '20 ' }, { limit: '1e2' }, { limit: 'abc' },
    { limit: 2.5 }, { limit: 0 }, { limit: 101 }, { limit: -1 },
    { limit: null }, { limit: true }, { limit: Number.NaN }, { limit: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    assert.throws(() => decodeShellListArgs(bad), (e) => e.code === 'INVALID_ARGUMENT', JSON.stringify(bad));
  }
  assert.throws(() => decodeShellListArgs(null), (e) => e.code === 'INVALID_ARGUMENT');
  assert.throws(() => decodeShellListArgs([]), (e) => e.code === 'INVALID_ARGUMENT');
});

bounded('SHELLLIST-02 controller 层同样严格拒绝非法参数', withFixture(async ({ ctrl }) => {
  for (const bad of [{ state: 'nope' }, { limit: '20' }, { limit: 2.5 }, { limit: 0 }, { limit: 101 }]) {
    const r = await ctrl.listTasks(bad, { sessionKey: 'sess-A' });
    assert.equal(r.status, 'error', JSON.stringify(bad));
    assert.equal(r.error.code, 'INVALID_ARGUMENT', JSON.stringify(bad));
  }
}));

// ───────────────────────── 2. 过滤 / 排序 / 紧凑字段 ─────────────────────────

bounded('SHELLLIST-03 active(默认)/terminal/all 过滤与 createdAt DESC + limit', withFixture(async ({ store, ctrl }) => {
  await store.createIntent(task('sh-1', { createdAt: 1000, sessionKey: HASH_A, requestId: 'sl-r1' }), { maxConcurrent: 16, maxPendingOperations: 64 });
  await store.createIntent(task('sh-2', { createdAt: 2000, sessionKey: HASH_A, requestId: 'sl-r2' }), { maxConcurrent: 16, maxPendingOperations: 64 });
  await store.createIntent(task('sh-3', { createdAt: 3000, sessionKey: HASH_A, requestId: 'sl-r3' }), { maxConcurrent: 16, maxPendingOperations: 64 });
  await store.applyEvidence('sh-3', {
    state: 'succeeded', exit_kind: 'exited', exit_status: '0', service_result: 'success', cause: null,
  }, { expectedRevision: 0, now: 3100 });

  const def = await ctrl.listTasks({}, { sessionKey: 'sess-A' });
  assert.equal(def.status, 'success', JSON.stringify(def));
  assert.equal(def.data.state, 'active');
  assert.equal(def.data.limit, 20);
  assert.equal(def.data.count, 2);
  assert.deepEqual(def.data.tasks.map((t) => t.handle), ['sh-2', 'sh-1'], '默认 active 且 createdAt DESC');
  assert.equal(def.data.tasks[0].requestId, 'sl-r2');
  assert.equal(def.data.tasks[0].state, 'queued');
  assert.equal(def.data.tasks[0].command, 'echo hi');
  assert.equal(def.data.tasks[0].cwd, '/');
  assert.equal(def.data.tasks[0].createdAt, 2000);
  assert.equal(Object.hasOwn(def.data.tasks[0], 'startedAt'), false, '未启动不得伪造 startedAt');
  assert.equal(Object.hasOwn(def.data.tasks[0], 'finishedAt'), false, '未终态不得伪造 finishedAt');

  const terminal = await ctrl.listTasks({ state: 'terminal' }, { sessionKey: 'sess-A' });
  assert.deepEqual(terminal.data.tasks.map((t) => t.handle), ['sh-3']);
  assert.equal(terminal.data.tasks[0].finishedAt, 3100);
  assert.equal(terminal.data.tasks[0].exitCode, 0);
  assert.equal(Object.hasOwn(terminal.data.tasks[0], 'signal'), false);

  const all = await ctrl.listTasks({ state: 'all' }, { sessionKey: 'sess-A' });
  assert.deepEqual(all.data.tasks.map((t) => t.handle), ['sh-3', 'sh-2', 'sh-1']);

  const limited = await ctrl.listTasks({ state: 'all', limit: 1 }, { sessionKey: 'sess-A' });
  assert.equal(limited.data.limit, 1);
  assert.deepEqual(limited.data.tasks.map((t) => t.handle), ['sh-3'], 'limit 取最近 N 条');
}));

bounded('SHELLLIST-04 command 单行安全截断（不撑爆预算、不回吐日志正文）', withFixture(async ({ store, ctrl }) => {
  const longCommand = `printf 'a\\nb\\n'; ${'echo x; '.repeat(60)}`;
  await store.createIntent({
    ...task('sh-long', { createdAt: 1000, sessionKey: HASH_A }),
    command: longCommand,
  }, { maxConcurrent: 16, maxPendingOperations: 64 });

  const r = await ctrl.listTasks({ state: 'all' }, { sessionKey: 'sess-A' });
  const row = r.data.tasks[0];
  assert.ok(row.command.length > 0);
  assert.ok(row.command.length <= 161, `command 必须被截断：len=${row.command.length}`);
  assert.equal(/[\r\n]/.test(row.command), false, 'command 必须是单行');
  assert.ok(row.command.endsWith('…'));
  assert.equal(Object.hasOwn(row, 'output'), false);
  assert.equal(Object.hasOwn(row, 'log'), false);
  assert.equal(Object.hasOwn(row, 'records'), false);
}));

// ───────────────────────── 3. 会话隔离 + 4. v3→v4 迁移 ─────────────────────────

bounded('SHELLLIST-05 跨会话隔离：A/B 互不可见、无会话只见 ""、历史 NULL 不可见（v3→v4）', async () => {
  const dir = tmp();
  const Database = require(path.join(WORK, 'node_modules', 'better-sqlite3'));
  let store = null;
  let ctrl = null;
  try {
    // 手工构造真实 v3 库（含一条历史任务，session_key 列尚不存在）。
    const raw = new Database(path.join(dir, 'tasks.db'));
    raw.exec(MIGRATIONS[1]);
    raw.exec(MIGRATIONS[2]);
    raw.exec(MIGRATIONS[3]);
    raw.pragma('user_version = 3');
    raw.prepare("INSERT INTO metadata(key,value) VALUES ('install_id',?),('schema_version','3')").run(POLICY.installId);
    raw.prepare(
      `INSERT INTO tasks(handle,install_id,boot_id,unit,state,created_at,command,cwd,effective_policy_json)
       VALUES ('sh-legacy',?,?,'vcp-g0-legacy.service','running',500,'echo legacy','/','{}')`,
    ).run(POLICY.installId, POLICY.bootId);
    raw.close();

    store = makeStore(dir);
    await store.open();
    assert.equal((await store.stats()).schemaVersion, 4, 'v3 库必须平滑升级到 v4');
    assert.equal((await store.getTask('sh-legacy')).task.state, 'running', '升级不得丢失历史任务');

    const verify = new Database(path.join(dir, 'tasks.db'), { readonly: true });
    assert.ok(
      verify.prepare('PRAGMA table_info(tasks)').all().some((c) => c.name === 'session_key'),
      'v4 必须新增 tasks.session_key 列',
    );
    const legacyScope = verify.prepare("SELECT session_key FROM tasks WHERE handle='sh-legacy'").get().session_key;
    verify.close();
    assert.equal(legacyScope, null, '旧库历史行必须保持 NULL（不猜测作用域）');

    const made = await makeController(store);
    ctrl = made.ctrl;

    await store.createIntent(task('sh-A', { createdAt: 1000, sessionKey: HASH_A, requestId: 'iso-a' }), { maxConcurrent: 16, maxPendingOperations: 64 });
    await store.createIntent(task('sh-B', { createdAt: 2000, sessionKey: HASH_B, requestId: 'iso-b' }), { maxConcurrent: 16, maxPendingOperations: 64 });
    await store.createIntent(task('sh-none', { createdAt: 3000, sessionKey: '', requestId: 'iso-n' }), { maxConcurrent: 16, maxPendingOperations: 64 });

    const listA = await ctrl.listTasks({ state: 'all' }, { sessionKey: 'sess-A' });
    assert.deepEqual(listA.data.tasks.map((t) => t.handle), ['sh-A'], 'A 会话只见本会话任务');
    const listB = await ctrl.listTasks({ state: 'all' }, { sessionKey: 'sess-B' });
    assert.deepEqual(listB.data.tasks.map((t) => t.handle), ['sh-B'], 'B 会话只见本会话任务');
    const listNone = await ctrl.listTasks({ state: 'all' }, {});
    assert.deepEqual(listNone.data.tasks.map((t) => t.handle), ['sh-none'], '无会话调用方只见无作用域任务');

    for (const list of [listA, listB, listNone]) {
      assert.equal(list.data.tasks.some((t) => t.handle === 'sh-legacy'), false, '历史 NULL 行对任何调用方不可见');
    }

    // store 层同口径：sessionKey=null 只匹配 ''，绝不到达 NULL 或哈希行。
    const storeNone = await store.listTasks({ state: 'all', sessionKey: null, limit: 100 });
    assert.deepEqual(storeNone.tasks.map((t) => t.handle), ['sh-none']);

    await store.close();
    store = null;
    // 重复打开不重复迁移。
    const store2 = makeStore(dir);
    await store2.open();
    assert.equal((await store2.stats()).schemaVersion, 4);
    assert.deepEqual((await store2.listTasks({ state: 'all', sessionKey: HASH_A, limit: 100 })).tasks.map((t) => t.handle), ['sh-A']);
    await store2.close();
  } finally {
    if (ctrl) await ctrl.shutdown().catch(() => {});
    if (store) await store.close().catch(() => {});
    rm(dir);
  }
});

// ───────────────────────── 5. 端到端闭环（短别名） ─────────────────────────

bounded('SHELLLIST-06 ShellRun→ShellList(hnd-8hex)→ShellAwait/ShellKill 闭环', async () => {
  const dir = tmp();
  const store = makeStore(dir);
  const { client, ctrl } = await makeController(store);
  const aliasStore = createAliasStore();
  const adapters = shellAdapter.createShellAdapters(ctrl, {
    issueHandleAlias: aliasStore.issueHandleAlias,
    resolveHandleAlias: aliasStore.resolveHandleAlias,
  });
  const registry = createRegistry({
    ShellRun: adapters.ShellRun,
    ShellAwait: adapters.ShellAwait,
    ShellKill: adapters.ShellKill,
    ShellList: adapters.ShellList,
  });
  const runtime = createRuntime({ registry, services: { async initialize() {} }, config: {} });
  await runtime.initialize();
  const host = {
    sessionKey: 'sess-E2E',
    pluginName: 'VCPToolkit-systemd262',
    deadlineMonotonicMs: performance.now() + 60000,
  };
  try {
    const run = await runtime.execute(
      { tool: 'ShellRun', command: 'sleep 10', background: true, requestId: 'e2e-alias-1' },
      host,
    );
    assert.equal(run.status, 'success', JSON.stringify(run));
    // 刻意不保存 run.result.data.handle：模拟“忘记返回值”。

    const list = await runtime.execute({ tool: 'ShellList', state: 'active', limit: 5 }, host);
    assert.equal(list.status, 'success', JSON.stringify(list));
    const found = list.result.data.tasks.find((t) => t.requestId === 'e2e-alias-1');
    assert.ok(found, 'ShellList 必须能找回刚创建的后台任务');
    assert.match(found.handle, /^hnd-[0-9a-f]{8}$/, 'ShellList 必须签发 hnd-<8hex> 短别名');

    // 短别名可直接传 ShellAwait（无需原始长 handle）。
    const awaited = await runtime.execute({ tool: 'ShellAwait', handle: found.handle, timeout: 0 }, host);
    assert.equal(awaited.status, 'success', JSON.stringify(awaited));
    assert.equal(awaited.result.task.state, 'running');

    // 短别名可直接传 ShellKill。
    const killed = await runtime.execute({ tool: 'ShellKill', handle: found.handle }, host);
    assert.equal(killed.status, 'success', JSON.stringify(killed));
    assert.equal(killed.result.data.kill, 'stop_requested');
    assert.equal(client.calls.stop, 1, '短别名必须解析回真实 handle 并触发 Stop');

    // 原始 handle 未泄露给调用方，但库内仍可凭 requestId 定位。
    const raw = await store.lookupRequest('e2e-alias-1', { sessionKey: sessionScopeHash('sess-E2E') });
    assert.equal(raw.kind, 'found');
    assert.notEqual(found.handle, raw.handle, 'ShellList 不得回吐原始长 handle');
  } finally {
    await runtime.shutdown().catch(() => {});
    await ctrl.shutdown().catch(() => {});
    await store.close().catch(() => {});
    rm(dir);
  }
});

// ───────────────────────── 6. Shell 门禁关闭 ─────────────────────────

bounded('SHELLLIST-07 Shell 门禁关闭时返回 DEPENDENCY_UNAVAILABLE（不影响文件工具）', async () => {
  const tk = createToolkitInstance();
  try {
    await tk.initialize({});
    const gate = tk.getShellGate();
    assert.equal(gate.open, false, '默认配置应关闭 Shell 门（taskController.enabled=false）');
    const r = await tk.processToolCall({ tool: 'ShellList', state: 'active' }, {});
    assert.equal(r.status, 'error', JSON.stringify(r));
    assert.equal(r.code, 'DEPENDENCY_UNAVAILABLE', JSON.stringify(r));
    assert.equal(r.result.error.code, 'DEPENDENCY_UNAVAILABLE');
    assert.equal(r.result.data.shellUnavailable, true);
    assert.match(r.result.data.reasonCode, /^SHELL_BACKEND_UNAVAILABLE$/);
  } finally {
    await tk.shutdown().catch(() => {});
  }
});

bounded('SHELLLIST-08 Shell 门禁关闭时 ShellRun/ShellAwait/ShellKill 与 ShellList 同口径', async () => {
  const tk = createToolkitInstance();
  try {
    await tk.initialize({});
    for (const tool of ['ShellRun', 'ShellAwait', 'ShellKill', 'ShellList']) {
      const r = await tk.processToolCall({ tool, command: 'echo x', timeout: 0 }, {});
      assert.equal(r.status, 'error', tool);
      assert.equal(r.code, 'DEPENDENCY_UNAVAILABLE', tool);
    }
  } finally {
    await tk.shutdown().catch(() => {});
  }
});

// ───────────────────────── 7. 短别名与投影/入站对齐 ─────────────────────────

test('SHELLLIST-09 ai-projection 不得剥除 data.tasks 与已签发的短别名', () => {
  const aliasStore = createAliasStore();
  const receipt = {
    protocolVersion: 1,
    tool: 'ShellList',
    status: 'success',
    output: '',
    data: {
      state: 'active',
      limit: 5,
      count: 2,
      hasMore: false,
      tasks: [
        { handle: 'hnd-0123abcd', requestId: 'p-1', state: 'running', command: 'sleep 1', cwd: '/', createdAt: 1000 },
        { handle: 'sh-raw-projection-handle', requestId: 'p-2', state: 'running', command: 'sleep 2', cwd: '/', createdAt: 1100 },
      ],
    },
    meta: { invocationId: 'inv-x', complete: true },
  };
  const parts = projectProtocolV1ForAI(receipt, {
    issueCursorAlias: aliasStore.issueCursorAlias,
    issueHandleAlias: aliasStore.issueHandleAlias,
  });
  const headerPart = parts.find((p) => p.text.startsWith('[header]\n'));
  assert.ok(headerPart, '必须输出 [header]');
  const header = JSON.parse(headerPart.text.slice('[header]\n'.length));
  assert.equal(header.data.tasks.length, 2);
  assert.equal(header.data.tasks[0].handle, 'hnd-0123abcd', '已签发的短别名必须原样保留（幂等 no-op）');
  assert.match(header.data.tasks[1].handle, /^hnd-[0-9a-f]{8}$/, '未签发的长 handle 必须由投影层补签发');
  assert.notEqual(header.data.tasks[1].handle, 'sh-raw-projection-handle', '不得回吐原始长 handle');
  assert.equal(header.data.state, 'active');
  assert.equal(header.data.limit, 5);
  assert.equal(header.data.hasMore, false, 'ai-projection 不得把 hasMore: false 当默认值裁掉');
  assert.equal(parts.some((p) => p.text.startsWith('[output]')), false, '空 output 不应产生空块');
});

test('SHELLLIST-10 session-state 入站将 hnd-<8hex> 还原为原始 handle（ShellAwait/ShellKill 共用）', () => {
  const ss = createSessionState();
  const raw = 'sh-raw-handle-0123456789';
  const alias = ss.issueHandleAlias(raw);
  assert.match(alias, /^hnd-[0-9a-f]{8}$/);
  const prepared = ss.prepareInboundArgs({ tool: 'ShellAwait', handle: alias }, 'scope-e2e', '/');
  assert.equal(prepared.ok, true);
  assert.equal(prepared.effectiveArgs.handle, raw);
  // 解析不是一次性消耗：后续 ShellKill 仍可使用同一别名。
  const preparedKill = ss.prepareInboundArgs({ tool: 'ShellKill', handle: alias }, 'scope-e2e', '/');
  assert.equal(preparedKill.ok, true);
  assert.equal(preparedKill.effectiveArgs.handle, raw);
});

// ───────────────────────── 8. hasMore 哨兵行边界 ─────────────────────────

bounded('SHELLLIST-11 hasMore 边界：空/未满/超限/恰好满页/跨状态与跨会话隔离/limit=101 拒', withFixture(async ({ store, ctrl }) => {
  // 1) 会话内 0 条 -> count:0, hasMore:false
  const empty = await ctrl.listTasks({ state: 'all', limit: 20 }, { sessionKey: 'sess-A' });
  assert.equal(empty.status, 'success', JSON.stringify(empty));
  assert.equal(empty.data.count, 0);
  assert.equal(empty.data.hasMore, false);

  // 2) 会话内 1 条, limit:20 -> count:1, hasMore:false
  await store.createIntent(task('sh-hm-1', { createdAt: 1000, sessionKey: HASH_A, requestId: 'hm-r1' }), { maxConcurrent: 16, maxPendingOperations: 64 });
  const one = await ctrl.listTasks({ state: 'active', limit: 20 }, { sessionKey: 'sess-A' });
  assert.equal(one.status, 'success', JSON.stringify(one));
  assert.equal(one.data.count, 1);
  assert.equal(one.data.hasMore, false);

  // 3) 会话内 >=2 条, limit:1 -> count:1, hasMore:true
  await store.createIntent(task('sh-hm-2', { createdAt: 2000, sessionKey: HASH_A, requestId: 'hm-r2' }), { maxConcurrent: 16, maxPendingOperations: 64 });
  const more = await ctrl.listTasks({ state: 'active', limit: 1 }, { sessionKey: 'sess-A' });
  assert.equal(more.status, 'success', JSON.stringify(more));
  assert.equal(more.data.count, 1);
  assert.equal(more.data.hasMore, true);
  assert.deepEqual(more.data.tasks.map((t) => t.handle), ['sh-hm-2']);

  // 4) 刚好满页无更多：会话内恰好 2 条, limit:2 -> count:2, hasMore:false
  const exact = await ctrl.listTasks({ state: 'active', limit: 2 }, { sessionKey: 'sess-A' });
  assert.equal(exact.status, 'success', JSON.stringify(exact));
  assert.equal(exact.data.count, 2);
  assert.equal(exact.data.hasMore, false);

  // 5) 跨状态与跨会话不误报：将 sh-hm-2 置终态，并在 sess-B 另建 1 条 active；
  //    查 sess-A 的 active(limit:1) 必须 count:1, hasMore:false
  await store.applyEvidence('sh-hm-2', {
    state: 'succeeded', exit_kind: 'exited', exit_status: '0', service_result: 'success', cause: null,
  }, { expectedRevision: 0, now: 2100 });
  await store.createIntent(task('sh-hm-b1', { createdAt: 2200, sessionKey: HASH_B, requestId: 'hm-rb1' }), { maxConcurrent: 16, maxPendingOperations: 64 });

  const scopedActive = await ctrl.listTasks({ state: 'active', limit: 1 }, { sessionKey: 'sess-A' });
  assert.equal(scopedActive.status, 'success', JSON.stringify(scopedActive));
  assert.equal(scopedActive.data.count, 1);
  assert.equal(scopedActive.data.hasMore, false);
  assert.deepEqual(scopedActive.data.tasks.map((t) => t.handle), ['sh-hm-1']);

  // 6) limit:101 仍报 INVALID_ARGUMENT
  const over = await ctrl.listTasks({ state: 'all', limit: 101 }, { sessionKey: 'sess-A' });
  assert.equal(over.status, 'error');
  assert.equal(over.error.code, 'INVALID_ARGUMENT');
}));
