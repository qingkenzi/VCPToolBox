'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const WORK = path.resolve(__dirname, '..');
const { preflightShellEnv, getRuntimeFingerprint } = require(path.join(WORK, 'Kernel', 'native-preflight.js'));
const { createTaskController } = require(path.join(WORK, 'runtime', 'tasks', 'controller.js'));
const toolkit = require(path.join(WORK, 'VCPToolkit.js'));

const bounded = (name, fn, timeout = 5000) => test(name, { timeout }, fn);

bounded('preflightShellEnv creates missing 0700 dirs and validates executable helper', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-preflight-ok-'));
  try {
    const dataDir = path.join(root, 'nested', 'tasks');
    const receiptDir = path.join(root, 'nested', 'receipts');
    const helperPath = path.join(root, 'fake-helper');
    fs.writeFileSync(helperPath, '#!/bin/sh\nexit 0\n', { mode: 0o700 });

    const res = preflightShellEnv({ dataDir, helperReceiptDir: receiptDir, helperPath });
    assert.equal(res.ok, true, JSON.stringify(res.issues));
    assert.deepEqual(res.issues, []);
    assert.equal(fs.existsSync(dataDir), true);
    assert.equal(fs.existsSync(receiptDir), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

bounded('preflightShellEnv reports actionable fixes for missing/non-exec helper and blocked receiptDir', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-preflight-fail-'));
  try {
    const blockerFile = path.join(root, 'not-a-dir');
    fs.writeFileSync(blockerFile, 'block', 'utf8');
    const nonExecHelper = path.join(root, 'helper-no-x');
    fs.writeFileSync(nonExecHelper, '#!/bin/sh\nexit 0\n', { mode: 0o644 });

    const r1 = preflightShellEnv({
      dataDir: path.join(root, 'tasks'),
      helperReceiptDir: path.join(blockerFile, 'receipts'),
      helperPath: nonExecHelper,
    });
    assert.equal(r1.ok, false);
    const receiptIssue = r1.issues.find((i) => i.name === 'taskController.helperReceiptDir');
    const helperIssue = r1.issues.find((i) => i.name === 'taskController.helperPath');
    assert.ok(receiptIssue, `expected helperReceiptDir issue: ${JSON.stringify(r1.issues)}`);
    assert.match(receiptIssue.fix, /mkdir -p -m 0700/);
    assert.ok(helperIssue, `expected helperPath issue: ${JSON.stringify(r1.issues)}`);
    assert.equal(helperIssue.code, 'EACCES');
    assert.match(helperIssue.fix, /chmod 0700/);

    const r2 = preflightShellEnv({
      helperPath: path.join(root, 'missing-helper'),
    });
    assert.equal(r2.ok, false);
    assert.equal(r2.issues[0].code, 'ENOENT');
    assert.match(r2.issues[0].fix, /build-helper\.cjs/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

bounded('controller.initialize auto-creates helperReceiptDir and fails closed if blocked', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-ctrl-receipt-'));
  const makeFakeDeps = () => ({
    store: {
      open: async () => ({ installId: 'inst-pf' }),
      close: async () => ({ closed: true }),
      getTask: async () => ({ task: null }),
      listUnresolved: async () => ({ tasks: [], limit: 100 }),
      createIntent: async () => { throw new Error('unexpected createIntent'); },
      markStartAttempted: async () => { throw new Error('unexpected markStartAttempted'); },
      recordStartOutcome: async () => { throw new Error('unexpected recordStartOutcome'); },
      recordStopRequest: async () => { throw new Error('unexpected recordStopRequest'); },
      applyEvidence: async () => { throw new Error('unexpected applyEvidence'); },
      importReceipt: async () => { throw new Error('unexpected importReceipt'); },
      expireConfirmed: async () => ({ tasks: [] }),
    },
    client: {
      connect: async () => ({}),
      probe: async () => ({ ok: true }),
      start: async () => { throw new Error('unexpected start'); },
      stop: async () => { throw new Error('unexpected stop'); },
      inspect: async () => null,
      subscribe: async () => () => {},
      resetFailed: async () => ({}),
      disconnect: async () => ({}),
    },
    reader: {
      readWindow: async () => ({ code: 'OK_END', records: [], complete: true }),
    },
  });

  try {
    const receiptDir = path.join(root, 'auto-receipts');
    const ctrl = createTaskController({
      ...makeFakeDeps(),
      clock: () => 1000,
      policy: {
        unitPrefix: 'vcp-pf-',
        installId: 'inst-pf',
        helperPath: '/tmp/unused-helper',
        helperReceiptDir: receiptDir,
        bootId: '11111111-1111-1111-1111-111111111111',
      },
    });
    assert.equal(fs.existsSync(receiptDir), false, 'construction must stay side-effect free');
    await ctrl.initialize();
    assert.equal(fs.existsSync(receiptDir), true, 'initialize must create missing helperReceiptDir');
    await ctrl.shutdown();

    const blocker = path.join(root, 'blocker');
    fs.writeFileSync(blocker, 'x', 'utf8');
    const badCtrl = createTaskController({
      ...makeFakeDeps(),
      clock: () => 1000,
      policy: {
        unitPrefix: 'vcp-pf-',
        installId: 'inst-pf',
        helperPath: '/tmp/unused-helper',
        helperReceiptDir: path.join(blocker, 'sub'),
        bootId: '11111111-1111-1111-1111-111111111111',
      },
    });
    await assert.rejects(
      () => badCtrl.initialize(),
      (err) => err && err.code === 'DEPENDENCY_UNAVAILABLE' && /Fix:/.test(err.message),
    );
    await badCtrl.shutdown().catch(() => {});
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

bounded('VCPToolkit.js gates Shell on missing helperPath without breaking file tools and exposes fingerprint', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-entry-pf-'));
  const sampleFile = path.join(root, 'sample.txt');
  fs.writeFileSync(sampleFile, 'preflight-read-ok\n', 'utf8');

  const inst = toolkit.createToolkitInstance({ clearRequireCacheOnShutdown: false });
  try {
    const fp = inst.getRuntimeFingerprint();
    assert.equal(fp.name, 'VCPToolkit-systemd262');
    assert.match(fp.version, /^\d+\.\d+\.\d+/);
    assert.equal(fp.nodeVersion, process.version);
    assert.equal(fp.nodeAbi, String(process.versions.modules));
    assert.match(fp.helperSha256, /^[0-9a-f]{12}$/);
    assert.deepEqual(toolkit.getRuntimeFingerprint(), fp);

    await inst.initialize({
      'taskController.enabled': true,
      'taskController.installId': 'inst-entry-pf',
      'taskController.dataDir': path.join(root, 'tasks'),
      'taskController.helperReceiptDir': path.join(root, 'receipts'),
      'taskController.helperPath': path.join(root, 'does-not-exist-helper'),
    });

    const gate = inst.getShellGate();
    assert.equal(gate.open, false);
    assert.equal(gate.mode, 'gated');
    assert.match(gate.reason, /taskController\.helperPath/);
    assert.match(gate.reason, /Fix:/);

    const readRes = await inst.processToolCall({ tool: 'ReadFile', path: sampleFile });
    assert.equal(readRes.status, 'success', JSON.stringify(readRes));
    assert.match(readRes.result.output, /preflight-read-ok/);

    const shellRes = await inst.processToolCall({ tool: 'ShellRun', command: 'echo hi' });
    assert.equal(shellRes.status, 'error');
    assert.equal(shellRes.code, 'DEPENDENCY_UNAVAILABLE');
  } finally {
    await inst.shutdown().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});