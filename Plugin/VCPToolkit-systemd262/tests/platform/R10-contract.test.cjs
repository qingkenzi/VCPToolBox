'use strict';
/**
 * tests/platform/R10-contract.test.cjs — R10 维护者授权的平台验证（L4）。
 *
 * ⚠️ 真实 systemd / D-Bus。**不进入默认测试 glob**（package.json 的 test 只跑
 * tests/*.test.cjs 与 tests/repair/*.test.cjs）；只能由维护者显式运行：
 *
 *   R10=1 /usr/local/bin/node --test tests/platform/R10-contract.test.cjs
 *
 * 隔离纪律：
 *  - 必须提供 R10=1（否则整体 skip），杜绝误跑。
 *  - 独立 dataDir / installId / receiptDir 与唯一 unit 前缀 vcp-r10-<runid>-。
 *  - 只清理本次 runid 记录中的测试 unit/文件；绝不触碰生产 unit/config/state。
 *  - 冻结 native 摘要：不通过换二进制让平台测试通过。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { createRequire } = require('node:module');

const WORK = path.resolve(__dirname, '..', '..');
// DR-00/纯插件化：平台测试禁止硬编码仓库外/生产路径。
// 所有外部位置必须由环境变量显式提供；未授权或未提供时**显式跳过**（不静默绿、不冒充覆盖）。
const SOURCE = process.env.R10_SOURCE_DIR || null;      // 生产插件目录（只读比对用）
const R10ROOT = process.env.R10_ROOT || null;           // 平台验收隔离根
const HELPER = SOURCE ? path.join(SOURCE, 'native', 'vcp-task-helper') : null;

const AUTHORIZED = process.env.R10 === '1' && !!SOURCE && !!R10ROOT;
const SKIP_REASON = process.env.R10 !== '1'
  ? 'R10 未授权（需 R10=1 且 R10_SOURCE_DIR/R10_ROOT）'
  : (!SOURCE || !R10ROOT ? 'R10 缺少 R10_SOURCE_DIR 或 R10_ROOT' : null);
const RUNID = `${Date.now()}`;
const PREFIX = `vcp-r10-${RUNID}-`;
const INSTALL_ID = `r10${RUNID}`;
// DR-00/纯插件化：未授权时**不产生任何副作用**（不建目录、不 sha256、不碰生产路径）。
// 仅当 R10=1 且显式提供 R10_SOURCE_DIR/R10_ROOT 时才准备平台环境。
const DATA_DIR = R10ROOT ? path.join(R10ROOT, 'data', RUNID) : null;
const RECEIPT_DIR = R10ROOT ? path.join(R10ROOT, 'receipts', RUNID) : null;
const EVIDENCE = R10ROOT ? path.join(R10ROOT, 'evidence', RUNID) : null;
if (AUTHORIZED) {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  fs.mkdirSync(RECEIPT_DIR, { recursive: true, mode: 0o700 });
  fs.mkdirSync(EVIDENCE, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(EVIDENCE, 'runid.txt'), `RUNID=${RUNID}\nPREFIX=${PREFIX}\nINSTALL_ID=${INSTALL_ID}\n`);
  execFileSync('bash', ['-c', `sha256sum ${JSON.stringify(HELPER)} ${JSON.stringify(path.join(SOURCE, 'native', 'rg'))} > ${JSON.stringify(path.join(EVIDENCE, 'native.sha256'))}`]);
} else {
  // 未授权：用 node:test 的顶层 skip 语义显式记录，不静默通过，也不崩溃。
  test('R10 平台验收未授权（需 R10=1 且 R10_SOURCE_DIR/R10_ROOT）', { skip: SKIP_REASON || 'R10 not authorized' }, () => {});
}

const { createTaskStore } = require(path.join(WORK, 'runtime/tasks/store.js'));
const { createDbusSystemdClient } = require(path.join(WORK, 'runtime/tasks/systemd-dbus.js'));
const { createJournalReader, createHelperBackend } = require(path.join(WORK, 'runtime/tasks/journal.js'));
const { createTaskController } = require(path.join(WORK, 'runtime/tasks/controller.js'));

const POLICY = Object.freeze({
  unitPrefix: PREFIX, installId: INSTALL_ID,
  helperPath: HELPER, helperReceiptDir: RECEIPT_DIR,
  defaultAwaitTimeoutS: 8, stopWaitMs: 8000, pollIntervalMs: 250,
});
const bounded = (name, fn, timeout = 60000) => test(name, { timeout, skip: !AUTHORIZED ? 'R10 not authorized (set R10=1)' : false }, fn);

function makeController() {
  const store = createTaskStore({ dataDir: DATA_DIR, installId: INSTALL_ID });
  const client = createDbusSystemdClient();
  const reader = createJournalReader({ backend: createHelperBackend({ helperPath: HELPER, timeoutMs: 15000 }) });
  const ctrl = createTaskController({ store, client, reader, clock: () => Date.now(), policy: POLICY });
  return { store, client, reader, ctrl };
}
function unitList() {
  try { return execFileSync('systemctl', ['list-units', `${PREFIX}*`, '--all', '--no-legend'], { encoding: 'utf8' }).split('\n').filter(Boolean); } catch { return []; }
}
function save(name, obj) { fs.writeFileSync(path.join(EVIDENCE, name), JSON.stringify(obj, null, 2)); }

// ───────────────────────── R10-01 ─────────────────────────
bounded('R10-01 独立账本：短成功/非零退出/后台完成，状态/receipt/输出与平台事实一致，unit 可追溯', async () => {
  const { store, ctrl } = makeController();
  const ev = [];
  try {
    await ctrl.initialize();
    const ok = await ctrl.run({ command: 'printf "r10-ok\\n"', timeout: 8, requestId: `${RUNID}-ok` }, {});
    ev.push({ case: 'short-success', status: ok.status, state: ok.task && ok.task.state, output: ok.output, handle: ok.data && ok.data.handle });
    assert.equal(ok.status, 'success');
    assert.equal(ok.task.state, 'succeeded');
    assert.match(ok.data.handle, /^sh-/);
    assert.ok(ok.output.includes('r10-ok'));
    // unit 可追溯：账本行的 unit 必须以测试前缀命名，且在维护单元清单中
    const row = (await store.getTask(ok.data.handle)).task;
    assert.ok(row.unit.startsWith(PREFIX), `unit 必须以测试前缀命名：${row.unit}`);
    assert.match(row.unit, /^[A-Za-z0-9_.:-]+\.service$/);
    ev.push({ case: 'unit-traceable', unit: row.unit });

    const bad = await ctrl.run({ command: 'printf "r10-boom\\n"; exit 3', timeout: 8, requestId: `${RUNID}-bad` }, {});
    ev.push({ case: 'non-zero', status: bad.status, state: bad.task && bad.task.state, code: bad.error && bad.error.code, output: bad.output });
    assert.equal(bad.status, 'error');
    assert.equal(bad.task.state, 'failed');
    assert.equal(bad.error.code, 'COMMAND_FAILED');
    assert.ok(bad.output.includes('r10-boom'));

    const bg = await ctrl.run({ command: 'sleep 2; printf "r10-bg\\n"', background: true, requestId: `${RUNID}-bg` }, {});
    ev.push({ case: 'background-accepted', complete: bg.meta.complete, state: bg.task && bg.task.state });
    assert.equal(bg.meta.complete, false);
    const awa = await ctrl.awaitTask({ handle: bg.data.handle, timeout: 20 }, {});
    ev.push({ case: 'background-done', complete: awa.meta.complete, state: awa.task && awa.task.state, output: awa.output });
    assert.equal(awa.meta.complete, true);
    assert.equal(awa.task.state, 'succeeded');
    assert.ok(awa.output.includes('r10-bg'));

    const rec = path.join(RECEIPT_DIR, `${bg.data.handle}.receipt.json`);
    assert.ok(fs.existsSync(rec), 'receipt 应已写出');
    ev.push({ case: 'receipt-present', file: path.basename(rec) });
  } finally {
    await ctrl.shutdown().catch(() => {});
    save('R10-01.json', ev);
  }
});

// ───────────────────────── R10-02 ─────────────────────────
bounded('R10-02 真实 Stop→确认终止→新 controller 恢复：不重发 Start/Stop，证明保留', async () => {
  const { ctrl } = makeController();
  let handle = null;
  const ev = [];
  try {
    await ctrl.initialize();
    const r = await ctrl.run({ command: 'sleep 60', background: true, requestId: `${RUNID}-kill` }, {});
    handle = r.data.handle;
    assert.equal(r.task.state, 'running');
    const k = await ctrl.kill({ handle, timeout: 10 }, {});
    ev.push({ case: 'kill', status: k.status, state: k.task && k.task.state, termination: k.task && k.task.termination });
    assert.equal(k.task.state, 'cancelled');
    assert.equal(k.task.termination, 'confirmed');
  } finally {
    await ctrl.shutdown().catch(() => {});
  }
  const { store, ctrl: ctrl2 } = makeController();
  try {
    const before = unitList().length;
    await ctrl2.initialize();
    const after = unitList().length;
    const t = (await store.getTask(handle)).task;
    ev.push({ case: 'recover', unitsBefore: before, unitsAfter: after, state: t.state, termination: t.termination, stopDispatch: t.stop_dispatch_state, ack: t.stop_ack_at });
    assert.equal(t.state, 'cancelled', '恢复后保持已确认终止');
    assert.equal(t.stop_dispatch_state, 'acknowledged', '停止证明跨重启保留');
    assert.ok(t.stop_ack_at, 'ack 时间保留');
  } finally {
    await ctrl2.shutdown().catch(() => {});
    save('R10-02.json', ev);
  }
});

// ───────────────────────── R10-03 ─────────────────────────
bounded('R10-03 短任务/日志分页/真实宿主超时：handle 可恢复，不重复提交、不从头误读', async () => {
  const { ctrl } = makeController();
  const ev = [];
  try {
    await ctrl.initialize();
    const cmd = 'seq -f "line-%g-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" 1 500';
    const r = await ctrl.run({ command: cmd, timeout: 8, requestId: `${RUNID}-page` }, {});
    let last = r;
    ev.push({ case: 'page-1', complete: r.meta.complete, state: r.task && r.task.state, records: r.data && r.data.records, hasCursor: !!(r.data && r.data.cursor) });
    let cur = r.data;
    let rounds = 0;
    while (cur && cur.cursor && rounds < 40) {
      const n = await ctrl.awaitTask({ handle: r.data.handle, cursor: cur.cursor, timeout: 10 }, {});
      cur = n.data;
      last = n;
      rounds++;
    }
    const fin = last;
    ev.push({ case: 'page-final', rounds, complete: fin.meta.complete, state: fin.task && fin.task.state, records: fin.data && fin.data.records, cursor: fin.data && fin.data.cursor });
    assert.equal(fin.task.state, 'succeeded');
    assert.equal(fin.meta.complete, true);

    // 真实宿主超时链（宿主侧断言）——**仅在显式提供宿主路径时执行**。
    // 纯插件化：插件 test-suite 不硬编码宿主路径；未提供即记为未覆盖，不冒充通过。
    const hostPath = process.env.R10_HOST_PLUGIN || null;
    if (!hostPath) {
      ev.push({ case: 'host-timeout', code: 'SKIPPED_NO_HOST_PLUGIN' });
    } else {
    const hostSrc = fs.readFileSync(hostPath, 'utf8');
    const start = hostSrc.indexOf('_executeDirectToolCallWithTimeout(');
    let i = hostSrc.indexOf('{', start), depth = 0, end = -1;
    for (; i < hostSrc.length; i++) { const ch = hostSrc[i]; if (ch === '{') depth++; else if (ch === '}') { depth--; if (depth === 0) { end = i + 1; break; } } }
    const hostObj = new Function('require', `return { ${hostSrc.slice(start, end)} };`)(createRequire(hostPath));
    const hang = { async processToolCall() { return new Promise(() => {}); } };
    let tj = null;
    try {
      await hostObj._executeDirectToolCallWithTimeout({ name: 'VCPToolkit-systemd262', communication: { timeout: 25 } }, 'ShellRun', hang, { requestId: `${RUNID}-host`, tool: 'ShellRun' }, {});
    } catch (e) { tj = JSON.parse(e.message); assert.equal(e.code, 'DIRECT_TOOL_TIMEOUT'); }
    ev.push({ case: 'host-timeout', code: tj && tj.code, requestId: tj && tj.result.data.requestId, kind: tj && tj.result.data.nextAction.kind });
    assert.equal(tj.code, 'TIMEOUT');
    assert.equal(tj.result.data.requestId, `${RUNID}-host`);
    assert.equal(tj.result.data.nextAction.kind, 'await');
    }
  } finally {
    await ctrl.shutdown().catch(() => {});
    save('R10-03.json', ev);
  }
});

// ───────────────────────── R10-04 ─────────────────────────
bounded('R10-04 schema 升级（v3+）+ 备份/回退演练：备份一致；旧程序拒开新版库；不直接恢复旧库丢活任务', async () => {
  const ev = [];
  const Database = require(path.join(WORK, 'node_modules', 'better-sqlite3'));
  const dbFile = path.join(DATA_DIR, 'tasks.db');
  assert.ok(fs.existsSync(dbFile), '真实当前版本库应存在');
  const backupFile = path.join(EVIDENCE, 'tasks.backup.db');
  {
    const db = new Database(dbFile);
    db.pragma('wal_checkpoint(TRUNCATE)');
    await db.backup(backupFile);
    db.close();
  }
  assert.ok(fs.existsSync(backupFile));
  {
    const db = new Database(backupFile, { readonly: true });
    const v = Number(db.pragma('user_version', { simple: true }));
    const cols = db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name);
    const hasReq = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='task_requests'").get();
    ev.push({ case: 'backup', userVersion: v, hasStopDispatch: cols.includes('stop_dispatch_state'), hasRequestTable: !!hasReq });
    db.close();
    assert.ok(v >= 3, `备份库版本必须 >= v3（当前 v4 为合法）：${v}`);
    assert.ok(cols.includes('stop_dispatch_state'));
    assert.ok(hasReq);
  }
  // 旧程序（baseline，SCHEMA_VERSION=1）拒开新版库
  // 旧程序对照：使用环境变量指定的 baseline 目录；未提供时**仍写出本测试证据**，不静默丢档。
  if (!process.env.R10_BASELINE_DIR) {
    ev.push({ case: 'old-program', refusedCode: 'SKIPPED_NO_BASELINE' });
    ev.push({ case: 'rollback-policy', note: '先冻结受理→维护者交接→版本兼容评估→优先前滚；禁止直接恢复旧快照丢活任务' });
    save('R10-04.json', ev);
    return;
  }
  const baselineStore = require(path.join(process.env.R10_BASELINE_DIR, 'runtime', 'tasks', 'schema.js')).SCHEMA_VERSION;
  // 先探测“旧程序”真实 schema 版本：只有严格 v1 才能验证“拒开新版库”。
  if (baselineStore !== 1) {
    ev.push({ case: 'old-program', refusedCode: 'SKIPPED_BASELINE_NOT_V1', baselineSchemaVersion: baselineStore });
    ev.push({ case: 'rollback-policy', note: '先冻结受理→维护者交接→版本兼容评估→优先前滚；禁止直接恢复旧快照丢活任务' });
    save('R10-04.json', ev);
    return;
  }
  const openBaselineStore = require(path.join(process.env.R10_BASELINE_DIR, 'runtime', 'tasks', 'store.js')).createTaskStore;
  const bdir = fs.mkdtempSync(path.join(R10ROOT, 'data', `oldprobe-${RUNID}-`));
  fs.copyFileSync(backupFile, path.join(bdir, 'tasks.db'));
  const oldStore = openBaselineStore({ dataDir: bdir, installId: INSTALL_ID });
  let refused = null;
  try { await oldStore.open(); } catch (e) { refused = e && e.code; }
  await oldStore.close().catch(() => {});
  ev.push({ case: 'old-program', refusedCode: refused });
  assert.equal(refused, 'SCHEMA_TOO_NEW', '旧程序必须拒绝打开更新版本库（不得静默降级）');
  ev.push({ case: 'rollback-policy', note: '先冻结受理→维护者交接→版本兼容评估→优先前滚；禁止直接恢复旧快照丢活任务' });
  save('R10-04.json', ev);
});

// ───────────────────────── R10-05 ─────────────────────────
bounded('R10-05 收尾审计：仅操作测试清单；生产任务/配置未被测试清理；平台测试有物理日志', async () => {
  const ev = [];
  const units = unitList();
  ev.push({ case: 'test-units', count: units.length, sample: units.slice(0, 5) });
  for (const line of units) assert.ok(line.includes(PREFIX), `不得有非本测试前缀的 unit：${line}`);
  const cfg = fs.statSync(path.join(SOURCE, 'config.env'));
  ev.push({ case: 'prod-config', mtime: cfg.mtime.toISOString() });
  const prodUnits = execFileSync('systemctl', ['list-units', 'vcp-task-*', '--all', '--no-legend'], { encoding: 'utf8' }).trim();
  ev.push({ case: 'prod-units', count: prodUnits ? prodUnits.split('\n').length : 0 });
  const need = ['R10-01.json', 'R10-02.json', 'R10-03.json', 'R10-04.json'];
  const missing = need.filter((f) => { const p = path.join(EVIDENCE, f); return !fs.existsSync(p) || fs.statSync(p).size === 0; });
  ev.push({ case: 'evidence-files', missing });
  save('R10-05.json', ev);
  assert.deepEqual(missing, [], `缺少物理日志：${missing.join(',')}`);
});

// 收尾：仅清理本测试前缀 unit（若残留），保留证据
test('R10-teardown 仅清理本次测试 unit（前缀限定），保留证据', { skip: !AUTHORIZED }, async () => {
  try {
    execFileSync('bash', ['-c', `systemctl list-units '${PREFIX}*' --all --no-legend 2>/dev/null | awk '{print $1}' | xargs -r -n1 systemctl stop 2>/dev/null; systemctl list-units '${PREFIX}*' --all --no-legend 2>/dev/null | awk '{print $1}' | xargs -r -n1 systemctl reset-failed 2>/dev/null; true`]);
  } catch { /* ignore */ }
  const left = unitList();
  save('teardown.json', { left });
  assert.equal(left.length, 0, `本测试前缀不应有残留 unit：${left.join('|')}`);
});
