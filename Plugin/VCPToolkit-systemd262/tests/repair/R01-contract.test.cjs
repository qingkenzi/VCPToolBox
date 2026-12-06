'use strict';
/**
 * tests/repair/R01-contract.test.cjs — R01 构造与能力隔离验收矩阵（R01-01..R01-06）。
 *
 * 说明：本文件在实现修复前先冻结，针对上一批（R00）候选运行应**针对性失败**；
 * 实现者只改白名单源码，不得改本文件断言。
 *
 * 层级：
 *  - R01-01/02/04：真实候选 createTaskController + fake store/client/reader（L2，无真实平台）。
 *  - R01-03：真实插件入口 VCPToolkit.processToolCall（临时目录，绝不触生产）。
 *  - R01-05/06：真实 native-preflight + 可注入 sqlite 构造器（L1/L2）。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const WORK = path.resolve(__dirname, '..', '..');
const { createTaskController } = require(path.join(WORK, 'runtime', 'tasks', 'controller.js'));
const results = require(path.join(WORK, 'runtime', 'tasks', 'results.js'));
const preflight = require(path.join(WORK, 'Kernel', 'native-preflight.js'));

const bounded = (name, fn, timeout = 4000) => test(name, { timeout }, fn);

const POLICY = Object.freeze({
  unitPrefix: 'vcp-g0-',
  installId: 'test-install-r01',
  helperPath: '/tmp/vcp-r01-helper',
  helperReceiptDir: '/tmp/vcp-r01-receipts',
  bootId: '11111111-1111-1111-1111-111111111111',
});

/** 计数式 fake 依赖：任何构造期调用都会被记为 IO（并使断言失败）。 */
function makeDeps() {
  const io = { store: 0, client: 0, reader: 0, spawn: 0 };
  const store = {
    open: async () => { io.store++; return { installId: POLICY.installId }; },
    close: async () => { io.store++; return { closed: true }; },
    getTask: async () => { io.store++; return { task: null }; },
    listUnresolved: async () => { io.store++; return { tasks: [], limit: 100 }; },
    createIntent: async () => { io.store++; throw new Error('unexpected createIntent'); },
    markStartAttempted: async () => { io.store++; throw new Error('unexpected markStartAttempted'); },
    recordStartOutcome: async () => { io.store++; throw new Error('unexpected recordStartOutcome'); },
    recordStopRequest: async () => { io.store++; throw new Error('unexpected recordStopRequest'); },
    applyEvidence: async () => { io.store++; throw new Error('unexpected applyEvidence'); },
    importReceipt: async () => { io.store++; throw new Error('unexpected importReceipt'); },
    expireConfirmed: async () => { io.store++; return { tasks: [] }; },
  };
  const client = {
    connect: async () => { io.client++; return {}; },
    probe: async () => { io.client++; return { ok: true }; },
    start: async () => { io.client++; throw new Error('unexpected start'); },
    stop: async () => { io.client++; throw new Error('unexpected stop'); },
    inspect: async () => { io.client++; return null; },
    subscribe: async () => { io.client++; return () => {}; },
    resetFailed: async () => { io.client++; return {}; },
    disconnect: async () => { io.client++; return {}; },
  };
  const reader = {
    readWindow: async () => { io.reader++; return { code: 'OK_END', records: [], complete: true }; },
  };
  return { store, client, reader, io };
}

/** 简单可注入时钟。 */
const clock = () => 1000;

bounded('R01-01 合法依赖直接构造：不抛 isPlainObject，六方法存在，构造零 IO', () => {
  const { store, client, reader, io } = makeDeps();
  let ctrl;
  assert.doesNotThrow(() => {
    ctrl = createTaskController({ store, client, reader, clock, policy: POLICY });
  }, 'createTaskController 不得因内部 isPlainObject 未导出而抛 TypeError');
  for (const m of ['initialize', 'run', 'awaitTask', 'kill', 'beginShutdown', 'shutdown']) {
    assert.equal(typeof ctrl[m], 'function', `缺少方法 ${m}`);
  }
  // 构造（未 initialize）不得产生任何 open/connect/spawn/状态 IO
  assert.equal(io.store, 0, '构造期不得访问 store');
  assert.equal(io.client, 0, '构造期不得访问 client');
  assert.equal(io.reader, 0, '构造期不得访问 reader');
  // isPlainObject 必须由 results.js 唯一导出（防重复实现）
  assert.equal(typeof results.isPlainObject, 'function', 'results.js 必须导出 isPlainObject');
});

bounded('R01-02 并发 initialize 至多一次；重复 shutdown 幂等；失败后 shutdown 释放资源', async () => {
  const { store, client, reader, io } = makeDeps();
  const ctrl = createTaskController({ store, client, reader, clock, policy: POLICY });
  await Promise.all([ctrl.initialize(), ctrl.initialize()]);
  // open 一次（store.open 计数 +1），connect 一次，probe 一次
  const afterInit = { ...io };
  await Promise.all([ctrl.initialize(), ctrl.initialize()]);
  assert.deepEqual(io, afterInit, '重复 initialize 不得再次产生 IO');
  await Promise.all([ctrl.shutdown(), ctrl.shutdown()]);
  assert.equal(typeof ctrl.initialize, 'function');
  const closedOnce = { ...io };
  await ctrl.shutdown();
  assert.deepEqual(io, closedOnce, '重复 shutdown 不得再次产生 IO');
});

bounded('R01-02b 失败后的 shutdown：已取得资源至多释放一次，不复活', async () => {
  const { store, client, reader, io } = makeDeps();
  client.connect = async () => { io.client++; throw Object.assign(new Error('bus down'), { code: 'DEPENDENCY_UNAVAILABLE' }); };
  const ctrl = createTaskController({ store, client, reader, clock, policy: POLICY });
  await assert.rejects(() => ctrl.initialize());
  await ctrl.shutdown();
  // store.open 成功 → close 必须被调用一次；client.connect 失败 → disconnect 仍收尾
  assert.equal(io.store, 2, 'store.open + store.close 各一次');
  assert.equal(io.client, 2, 'client.connect(失败) + client.disconnect 各一次');
  // 失败后不允许 initialize 复活
  await assert.rejects(() => ctrl.initialize());
});

bounded('R01-03 真实入口：Shell 配置缺失 → 门关闭，四文件工具仍可用，Shell 三入口 DEPENDENCY_UNAVAILABLE', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-r01-entry-'));
  const file = path.join(root, 'hello.txt');
  fs.writeFileSync(file, 'hello-r01', 'utf8');
  const entryPath = path.join(WORK, 'VCPToolkit.js');
  delete require.cache[require.resolve(entryPath)];
  const entry = require(entryPath);
  try {
    // enabled=true 但缺 installId/helperPath/helperReceiptDir → 装配应失败并被能力门捕获
    await entry.initialize({ 'taskController.enabled': true });
    const read = await entry.processToolCall({ tool: 'ReadFile', path: file });
    assert.equal(read.status, 'success', `四文件工具必须仍可用，实际=${JSON.stringify(read)}`);
    assert.match(read.result.output, /hello-r01/);
    for (const tool of ['ShellRun', 'ShellAwait', 'ShellKill']) {
      const shell = await entry.processToolCall({ tool, command: 'true', handle: 'h' });
      assert.equal(shell.status, 'error', `${tool} 应返回结构化错误`);
      assert.equal(shell.code, 'DEPENDENCY_UNAVAILABLE', `${tool} 应为 DEPENDENCY_UNAVAILABLE`);
    }
  } finally {
    await entry.shutdown().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});

bounded('R01-04 createConfiguredTaskController 先验证配置再构造依赖；构造期不建 receipt 目录', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-r01-cfg-'));
  const receiptDir = path.join(root, 'receipts-must-not-exist-yet');
  const entryPath = path.join(WORK, 'VCPToolkit.js');
  delete require.cache[require.resolve(entryPath)];
  const entry = require(entryPath);
  try {
    // 缺 installId → 抛错，且未构造依赖/未建目录
    assert.throws(
      () => entry.createConfiguredTaskController({
        'taskController.enabled': true,
        'taskController.dataDir': path.join(root, 'data'),
        'taskController.helperPath': '/tmp/vcp-r01-helper',
        'taskController.helperReceiptDir': receiptDir,
      }),
      /installId/,
    );
    assert.equal(fs.existsSync(receiptDir), false, '配置校验失败不得创建 receipt 目录');
    // 齐键 → 构造成功，但构造期仍不建目录（移到 initialize）
    const ctrl = entry.createConfiguredTaskController({
      'taskController.enabled': true,
      'taskController.installId': 'test-install-r01',
      'taskController.dataDir': path.join(root, 'data'),
      'taskController.helperPath': '/tmp/vcp-r01-helper',
      'taskController.helperReceiptDir': receiptDir,
    });
    assert.equal(typeof ctrl.run, 'function');
    assert.equal(fs.existsSync(receiptDir), false, '构造阶段不得有物理副作用（mkdir receipt 目录）');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

bounded('R01-05 真实 sqlite 预检：require+:memory:+SELECT 1+close；构造抛 ERR_DLOPEN_FAILED → 预检失败', () => {
  // 正常路径：真实 better-sqlite3
  const ok = preflight.preflightNative(['better-sqlite3']);
  assert.equal(ok.ok, true, `真实 better-sqlite3 预检应通过：${JSON.stringify(ok.failures)}`);
  // 注入构造器：new Database 抛 ERR_DLOPEN_FAILED → 预检失败而非 ok；且必须是 :memory: 且 finally close
  const calls = { opened: [], closed: 0 };
  const FakeDatabase = function FakeDatabase(name) {
    calls.opened.push(name);
    throw Object.assign(new Error('dlopen failed'), { code: 'ERR_DLOPEN_FAILED' });
  };
  const bad = preflight.preflightNative(['better-sqlite3'], { DatabaseCtor: FakeDatabase });
  assert.equal(bad.ok, false, 'new Database 抛错必须让预检失败');
  assert.deepEqual(calls.opened, [':memory:'], '只允许打开 :memory:，不得触碰生产库');
});

bounded('R01-05b sqlite 探针正常路径必须 SELECT 1 且 finally close', () => {
  const db = { prepared: [], closed: 0 };
  const FakeDatabase = function FakeDatabase(name) {
    assert.equal(name, ':memory:');
    return {
      prepare(sql) { db.prepared.push(sql); return { get: () => ({ 1: 1 }) }; },
      close() { db.closed++; },
    };
  };
  const r = preflight.preflightNative(['better-sqlite3'], { DatabaseCtor: FakeDatabase });
  assert.equal(r.ok, true);
  assert.ok(db.prepared.some((s) => /SELECT 1/i.test(s)), '必须实际执行 SELECT 1');
  assert.equal(db.closed, 1, '必须 finally close');
});

bounded('R01-06 失败归因：Node ABI / 架构ELF / 系统库 / 模块缺失 四类文本分类与行动不同', () => {
  // 规格 R01："失败归因区分 Node ABI、架构/ELF、系统库、模块缺失、其他"。
  const cases = [
    ['NODE_MODULE_VERSION 137 vs 127 mismatch', 'abi-mismatch'],
    ['was compiled against a different Node.js version', 'abi-mismatch'],
    ['invalid ELF header', 'arch-mismatch'],
    ['wrong ELF class: ELFCLASS32', 'arch-mismatch'],
    ['symbol lookup error: undefined symbol: uv_foo', 'syslib-mismatch'],
    ["libc.so.6: version `GLIBC_2.38' not found", 'syslib-mismatch'],
    ["Cannot find module 'better-sqlite3'", 'not-found'],
    ['MODULE_NOT_FOUND', 'not-found'],
  ];
  for (const [text, kind] of cases) {
    assert.equal(preflight.classifyFailure({ rawMessage: text }).kind, kind, `分类错误: ${text}`);
  }
  const mk = (name, rawMessage, code = 'ERR_DLOPEN_FAILED') => preflight.describeNativeFailure([{ name, code, rawMessage }]);
  const abi = mk('better-sqlite3', 'NODE_MODULE_VERSION 137 mismatch');
  const arch = mk('better-sqlite3', 'invalid ELF header');
  const syslib = mk('better-sqlite3', 'undefined symbol: foo');
  const notFound = mk('better-sqlite3', "Cannot find module 'better-sqlite3'", 'MODULE_NOT_FOUND');
  // 四类行动提示必须两两不同
  assert.equal(new Set([abi, arch, syslib, notFound]).size, 4, '四类归因行动提示必须各不相同');
  assert.match(abi, /npm rebuild/i, 'ABI 分类必须明确劝阻 npm rebuild');
  assert.match(abi, /SAME Node|same Node|同一/, 'ABI 分类必须指向“同一 Node”');
  assert.match(notFound, /npm install/i, '未安装分类必须指向 npm install');
  // 架构/系统库同样不得建议在未知 PATH 节点下盲目 rebuild
  assert.doesNotMatch(arch, /just run npm rebuild/i);
  assert.match(arch, /architect|ELF|platform/i, '架构分类需点明 ELF/平台');
  assert.match(syslib, /system librar|toolchain|GLIBC/i, '系统库分类需点明系统库/工具链');
});
