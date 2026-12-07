'use strict';
/**
 * tests/config-assembly-passthrough.test.cjs — Wave 4 装配层贯通护栏。
 *
 * 守护目标：
 *  1. plugin-manifest.json 中声明的每一个 taskController.* 配置键都必须在本贯通测试清单中登记，
 *     防止日后新增配置键时只写底层单测、漏接装配层（如 2026-12-05 的 extraPath/slice 断链）。
 *  2. 真实穿过 VCPToolkit.js::createConfiguredTaskController -> controller.js -> spec.js，
 *     验证扁平 config.env 形态键完整送达 store / reader / controller / systemd StartTransientUnit props。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PLUGIN_DIR = path.resolve(__dirname, '..');
const MANIFEST_PATH = path.join(PLUGIN_DIR, 'plugin-manifest.json');
const TOOLKIT_PATH = path.join(PLUGIN_DIR, 'VCPToolkit.js');

const COVERED_TC_KEYS = Object.freeze([
  'taskController.enabled',
  'taskController.dataDir',
  'taskController.installId',
  'taskController.helperPath',
  'taskController.helperReceiptDir',
  'taskController.unitPrefix',
  'taskController.memoryMaxBytes',
  'taskController.memorySwapMaxBytes',
  'taskController.cpuPercent',
  'taskController.tasksMax',
  'taskController.stopGraceMs',
  'taskController.runtimeLimitMs',
  'taskController.slice',
  'taskController.extraPath',
  'taskController.retentionDays',
  'taskController.requestRetentionDays',
  'taskController.expirySweepIntervalMs',
  'taskController.cursorSecret',
]);

test('Wave 4: plugin-manifest.json 全部 taskController.* 配置键均已纳入装配层贯通清单', () => {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  const schemaKeys = Object.keys(manifest.configSchema || {})
    .filter((k) => k.startsWith('taskController.'))
    .sort();
  assert.deepEqual(
    schemaKeys,
    [...COVERED_TC_KEYS].sort(),
    '新增或删减 plugin-manifest.json 中的 taskController.* 配置键时，必须同步更新本贯通测试！',
  );
});

test('Wave 4: VCPToolkit.js -> controller.js -> spec.js 全量配置键贯通实测', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-asm-pass-'));
  const helperPath = path.join(tmpDir, 'fake-helper');
  const receiptDir = path.join(tmpDir, 'receipts');
  const dataDir = path.join(tmpDir, 'tasks-db');
  fs.mkdirSync(receiptDir, { recursive: true });
  fs.writeFileSync(helperPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const storeModPath = require.resolve(path.join(PLUGIN_DIR, 'runtime', 'tasks', 'store.js'));
  const dbusModPath = require.resolve(path.join(PLUGIN_DIR, 'runtime', 'tasks', 'systemd-dbus.js'));
  const journalModPath = require.resolve(path.join(PLUGIN_DIR, 'runtime', 'tasks', 'journal.js'));
  const controllerModPath = require.resolve(path.join(PLUGIN_DIR, 'runtime', 'tasks', 'controller.js'));

  const origCache = {
    [storeModPath]: require.cache[storeModPath],
    [dbusModPath]: require.cache[dbusModPath],
    [journalModPath]: require.cache[journalModPath],
    [controllerModPath]: require.cache[controllerModPath],
  };

  const realJournal = require(journalModPath);
  const realController = require(controllerModPath);

  const captured = {
    storeOpts: null,
    helperBackendOpts: null,
    readerOpts: null,
    controllerOpts: null,
    createdIntent: null,
    startedReq: null,
  };

  const tasks = new Map();
  const fakeStoreModule = {
    createTaskStore(opts) {
      captured.storeOpts = opts;
      return {
        async open() {},
        async close() {},
        async getTask(h) { const row = tasks.get(h); return { task: row ? { ...row } : null }; },
        async lookupRequest() { return { kind: 'missing' }; },
        async listUnresolved() { return { tasks: [] }; },
        async expireConfirmed() { return { removed: 0, handles: [] }; },
        async stats() { return {}; },
        async createIntent(task) {
          captured.createdIntent = { ...task };
          const row = {
            revision: 0,
            state: task.state || 'queued',
            start_outcome: 'not_sent',
            termination: 'not_requested',
            stop_dispatch_state: 'not_sent',
            recovery_stalled: false,
            recovery_no_progress: 0,
            recovery_progress_key: null,
            systemd_invocation_id: null,
            stop_requested_at: null,
            stop_request_id: null,
            stop_ack_at: null,
            ...task,
          };
          tasks.set(row.handle, row);
          return { created: true, task: { ...row } };
        },
        async markStartAttempted(h, { state }) {
          const row = tasks.get(h);
          row.state = state || 'starting';
          row.revision += 1;
          return { changed: true, task: { ...row } };
        },
        async recordStartOutcome(h, { startOutcome, state, patch }) {
          const row = tasks.get(h);
          if (patch) Object.assign(row, patch);
          row.start_outcome = startOutcome;
          if (state) row.state = state;
          row.revision += 1;
          return { changed: true, task: { ...row } };
        },
        async applyEvidence(h, patch) {
          const row = tasks.get(h);
          Object.assign(row, patch);
          row.revision += 1;
          return { changed: true, task: { ...row } };
        },
        async importReceipt() { return { imported: false, duplicate: true, task: null }; },
      };
    },
  };

  const fakeDbusModule = {
    ...require(dbusModPath),
    createDbusSystemdClient() {
      return {
        async connect() {},
        async probe() { return { ok: true }; },
        async disconnect() {},
        async subscribe() { return () => {}; },
        async resetFailed() {},
        async inspect() { return null; },
        async stop() { return {}; },
        async start(req) {
          captured.startedReq = req;
          return { jobId: 'job-asm-1' };
        },
      };
    },
  };

  const fakeJournalModule = {
    ...realJournal,
    createHelperBackend(opts) {
      captured.helperBackendOpts = opts;
      return {
        async read() { return { records: [], nextJournalCursor: null, endOfLog: true }; },
      };
    },
    createJournalReader(opts) {
      captured.readerOpts = opts;
      return realJournal.createJournalReader(opts);
    },
  };

  const spyControllerModule = {
    ...realController,
    createTaskController(opts) {
      captured.controllerOpts = opts;
      return realController.createTaskController(opts);
    },
  };

  const installMock = (id, exportsObj) => {
    require.cache[id] = { id, filename: id, loaded: true, exports: exportsObj };
  };
  installMock(storeModPath, fakeStoreModule);
  installMock(dbusModPath, fakeDbusModule);
  installMock(journalModPath, fakeJournalModule);
  installMock(controllerModPath, spyControllerModule);

  let ctrl = null;
  t.after(async () => {
    try {
      if (ctrl) await ctrl.shutdown();
    } finally {
      for (const [id, orig] of Object.entries(origCache)) {
        if (orig) require.cache[id] = orig;
        else delete require.cache[id];
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  const { createConfiguredTaskController } = require(TOOLKIT_PATH);
  const testSecret = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
  ctrl = createConfiguredTaskController({
    'taskController.enabled': true,
    'taskController.dataDir': dataDir,
    'taskController.installId': 'inst-asm-01',
    'taskController.helperPath': helperPath,
    'taskController.helperReceiptDir': receiptDir,
    'taskController.unitPrefix': 'vcp-asm-',
    'taskController.memoryMaxBytes': '536870912',
    'taskController.memorySwapMaxBytes': '268435456',
    'taskController.cpuPercent': '150',
    'taskController.tasksMax': '128',
    'taskController.stopGraceMs': '7000',
    'taskController.runtimeLimitMs': '1800000',
    'taskController.slice': 'vcp-asm-test.slice',
    'taskController.extraPath': '/opt/asm-custom/bin',
    'taskController.retentionDays': '14',
    'taskController.requestRetentionDays': '45',
    'taskController.expirySweepIntervalMs': '7200000',
    'taskController.cursorSecret': testSecret,
  });
  assert.ok(ctrl, 'enabled=true must return a configured controller');

  // 1. 核对装配层对 store / helper / reader / controller policy 的注入
  assert.deepEqual(captured.storeOpts, { dataDir, installId: 'inst-asm-01', helperPath });
  assert.equal(captured.helperBackendOpts.helperPath, helperPath);
  assert.equal(captured.readerOpts.cursorSecret, testSecret);
  assert.equal(captured.controllerOpts.policy.cursorSecret, testSecret);
  assert.equal(captured.controllerOpts.policy.retentionDays, 14);
  assert.equal(captured.controllerOpts.policy.requestRetentionDays, 45);
  assert.equal(captured.controllerOpts.policy.expirySweepIntervalMs, 7200000);

  // 2. 穿过 controller.initialize() -> controller.run() -> buildTransientSpec() -> client.start()
  await ctrl.initialize();
  await ctrl.run({ command: 'echo asm-ok', cwd: tmpDir, requestId: 'req-asm-pass-01', background: true });

  assert.ok(captured.createdIntent, 'store.createIntent must be invoked');
  assert.equal(captured.createdIntent.install_id, 'inst-asm-01');
  assert.equal(
    captured.createdIntent.expires_at - captured.createdIntent.created_at,
    14 * 86400000,
    'retentionDays must drive tasks.expires_at',
  );

  assert.ok(captured.startedReq && Array.isArray(captured.startedReq.props), 'client.start must receive bus props');
  assert.ok(captured.startedReq.unit.startsWith('vcp-asm-'), `unit must use configured prefix (got ${captured.startedReq.unit})`);

  const propVal = (name) => {
    const hit = captured.startedReq.props.find(([k]) => k === name);
    if (!hit) return undefined;
    const v = hit[1];
    return v && Object.prototype.hasOwnProperty.call(v, 'value') ? v.value : v && v._v;
  };

  assert.equal(Number(propVal('MemoryMax')), 536870912);
  assert.equal(Number(propVal('MemorySwapMax')), 268435456);
  assert.equal(Number(propVal('TasksMax')), 128);
  assert.equal(Number(propVal('TimeoutStopUSec')), 7000 * 1000);
  assert.equal(Number(propVal('RuntimeMaxUSec')), 1800000 * 1000);
  assert.equal(Number(propVal('CPUQuotaPerSecUSec')), 150 * 10000);
  assert.equal(propVal('Slice'), 'vcp-asm-test.slice');

  const env = propVal('Environment');
  assert.ok(Array.isArray(env));
  assert.ok(env.includes('NO_COLOR=1'));
  assert.ok(env.includes('TERM=dumb'));
  assert.ok(env.some((entry) => entry.startsWith('PATH=/opt/asm-custom/bin')));

  const execStopPost = propVal('ExecStopPost');
  assert.ok(Array.isArray(execStopPost) && execStopPost.length === 1);
  assert.equal(execStopPost[0][0], helperPath);
  const stopArgv = execStopPost[0][1];
  assert.ok(stopArgv.includes(receiptDir), 'ExecStopPost argv must include helperReceiptDir');
  assert.ok(stopArgv.includes('inst-asm-01'), 'ExecStopPost argv must include installId');
});

test('P0 Shell 输出窗口对齐 budget.maxBytes：更紧预算自动收敛 readMaxBytes 并关闭字节尾余，未配置/显式覆盖保持原语义', () => {
  const osMod = require('node:os');
  const pathMod = require('node:path');
  const fsMod = require('node:fs');
  const tmpDir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'vcp-shell-budget-'));
  const pluginDir = pathMod.dirname(TOOLKIT_PATH);
  const controllerPath = require.resolve(pathMod.join(pluginDir, 'runtime', 'tasks', 'controller.js'));
  const origController = require.cache[controllerPath];
  const capturedPolicies = [];

  require.cache[controllerPath] = {
    id: controllerPath,
    filename: controllerPath,
    loaded: true,
    exports: {
      createTaskController(opts) {
        capturedPolicies.push(opts.policy);
        return { initialize: async () => {}, shutdown: async () => {}, beginShutdown: () => {} };
      },
    },
  };

  try {
    const { createConfiguredTaskController } = require(TOOLKIT_PATH);
    const baseCfg = {
      'taskController.enabled': true,
      'taskController.installId': 'inst-budget-align',
      'taskController.dataDir': pathMod.join(tmpDir, 'tasks'),
      'taskController.helperPath': pathMod.join(tmpDir, 'helper'),
      'taskController.helperReceiptDir': pathMod.join(tmpDir, 'receipts'),
    };

    // 1. VCP 5600B：自动收敛 readMaxBytes=5600 且 readTailSlackBytes=0
    createConfiguredTaskController({ ...baseCfg, 'budget.maxBytes': '5600' });
    assert.equal(capturedPolicies[0].readMaxBytes, 5600);
    assert.equal(capturedPolicies[0].readTailSlackBytes, 0);

    // 2. DSH 7400B：自动收敛 readMaxBytes=7400 且 readTailSlackBytes=0
    createConfiguredTaskController({ ...baseCfg, 'budget.maxBytes': 7400 });
    assert.equal(capturedPolicies[1].readMaxBytes, 7400);
    assert.equal(capturedPolicies[1].readTailSlackBytes, 0);

    // 3. 未配置或 >= 12288：不覆写 policy.readMaxBytes（保持 DEFAULTS=12288）
    createConfiguredTaskController({ ...baseCfg });
    assert.equal(capturedPolicies[2].readMaxBytes, undefined);
    assert.equal(capturedPolicies[2].readTailSlackBytes, undefined);
    createConfiguredTaskController({ ...baseCfg, 'budget.maxBytes': 16384 });
    assert.equal(capturedPolicies[3].readMaxBytes, undefined);

    // 4. 显式传入 taskController.policy.readMaxBytes 时不覆盖
    createConfiguredTaskController({
      ...baseCfg,
      'budget.maxBytes': 5600,
      taskController: { policy: { readMaxBytes: 9000, readTailSlackBytes: 128 } },
    });
    assert.equal(capturedPolicies[4].readMaxBytes, 9000);
    assert.equal(capturedPolicies[4].readTailSlackBytes, 128);
  } finally {
    if (origController) require.cache[controllerPath] = origController;
    else delete require.cache[controllerPath];
    fsMod.rmSync(tmpDir, { recursive: true, force: true });
  }
});
