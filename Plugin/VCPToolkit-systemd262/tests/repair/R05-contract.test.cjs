'use strict';
/**
 * tests/repair/R05-contract.test.cjs — R05 schema v2 与事务化事实（R05-01..R05-09）。
 *
 * 层级：L3（真实临时 SQLite + worker；不触生产账本）。
 * 在上一批候选上应针对性失败；实现者不得修改本文件。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const WORK = path.resolve(__dirname, '..', '..');
const { createTaskStore } = require(path.join(WORK, 'runtime', 'tasks', 'store.js'));
const dto = require(path.join(WORK, 'runtime', 'tasks', 'dto.js'));
const schema = require(path.join(WORK, 'runtime', 'tasks', 'schema.js'));

const bounded = (name, fn, timeout = 20000) => test(name, { timeout }, fn);
function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-r05-')); }
function rm(d) { fs.rmSync(d, { recursive: true, force: true }); }

function intent(handle, extra = {}) {
  return {
    handle, install_id: 'inst-r05', boot_id: 'boot-a', unit: `vcp-task-${handle.replace(/^sh-/, '')}.service`,
    state: 'queued', created_at: Date.now(), command: 'echo hi', cwd: '/', effective_policy_json: '{}', ...extra,
  };
}
async function openStore(dir) {
  const store = createTaskStore({ dataDir: dir, installId: 'inst-r05' });
  await store.open();
  return store;
}
// 用真实 better-sqlite3 直连读 schema 事实（只读临时库）
function rawDb(dir) {
  const Database = require(path.join(WORK, 'node_modules', 'better-sqlite3'));
  return new Database(path.join(dir, 'tasks.db'), { readonly: true });
}

bounded('R05-01 含数据的 v1 临时库→当前版本：老数据保留、新列缺省正确、版本一致、迁移仅一次、无伪造', async () => {
  const dir = tmp();
  try {
    // 手工建 v1 库并塞一条任务
    const Database = require(path.join(WORK, 'node_modules', 'better-sqlite3'));
    const { MIGRATIONS } = schema;
    const raw = new Database(path.join(dir, 'tasks.db'));
    raw.exec(MIGRATIONS[1]);
    raw.pragma('user_version = 1');
    raw.prepare(`INSERT INTO metadata(key,value) VALUES ('install_id','inst-r05'),('schema_version','1')`).run();
    raw.prepare(`INSERT INTO tasks(handle,install_id,boot_id,unit,state,created_at,command,cwd,effective_policy_json) VALUES ('sh-old','inst-r05','boot-a','vcp-task-old.service','succeeded',1,'echo','/','{}')`).run();
    raw.close();

    const store = await openStore(dir);
    const t = await store.getTask('sh-old');
    assert.ok(t && t.task, '老数据必须保留');
    assert.equal(t.task.state, 'succeeded');
    assert.equal(t.task.stop_dispatch_state, 'not_sent', '新列缺省正确');
    assert.equal(t.task.recovery_stalled, false);
    assert.equal(t.task.recovery_no_progress, 0);
    assert.equal(t.task.stop_request_id, null, '不得伪造历史 requestId');
    assert.equal(t.task.stop_ack_at, null, '不得伪造历史 ack');
    const stats = await store.stats();
    // Schema v4（ShellList）为当前版本；断言与 schema 常量同源，避免再次升级造成假失败。
    assert.equal(stats.schemaVersion, schema.SCHEMA_VERSION);
    await store.close();

    const db = rawDb(dir);
    assert.equal(Number(db.pragma('user_version', { simple: true })), schema.SCHEMA_VERSION);
    // 重复打开不重复迁移（幂等）
    db.close();
    const store2 = await openStore(dir);
    assert.equal((await store2.stats()).schemaVersion, schema.SCHEMA_VERSION);
    await store2.close();
  } finally { rm(dir); }
});

bounded('R05-02 迁移中途抛错 → DDL 与 metadata 整体回滚，无半 v2', async () => {
  const dir = tmp();
  try {
    // 人为制造一个 v2 迁移会在中途失败：先建一个空的 tasks 表但缺列，且预先加 stop_dispatch_state 冲突
    const Database = require(path.join(WORK, 'node_modules', 'better-sqlite3'));
    const raw = new Database(path.join(dir, 'tasks.db'));
    raw.exec(schema.MIGRATIONS[1]);
    raw.pragma('user_version = 1');
    // 预先添加 stop_dispatch_state 使 v2 迁移的 ALTER 抛 duplicate column
    raw.exec('ALTER TABLE tasks ADD COLUMN stop_dispatch_state TEXT');
    raw.prepare(`INSERT INTO metadata(key,value) VALUES ('install_id','inst-r05'),('schema_version','1')`).run();
    raw.close();

    const store = createTaskStore({ dataDir: dir, installId: 'inst-r05' });
    await assert.rejects(() => store.open());
    // 版本必须仍是 1（整体回滚）
    const db = rawDb(dir);
    assert.equal(Number(db.pragma('user_version', { simple: true })), 1, '失败不得留下半 v2');
    db.close();
    await store.close().catch(() => {});
  } finally { rm(dir); }
});

bounded('R05-03 新列写入/读回：recovery_stalled 布尔；计数为 number；stop_dispatch_state 仍 string', async () => {
  const dir = tmp();
  try {
    const store = await openStore(dir);
    await store.createIntent(intent('sh-1'), { maxConcurrent: 16, maxPendingOperations: 64 });
    await store.applyEvidence('sh-1', { recovery_stalled: true, recovery_no_progress: 3, stop_dispatch_state: 'dispatching' }, { expectedRevision: 0 });
    const t = (await store.getTask('sh-1')).task;
    assert.equal(t.recovery_stalled, true, '布尔转换');
    assert.equal(typeof t.recovery_no_progress, 'number');
    assert.equal(t.recovery_no_progress, 3);
    assert.equal(t.stop_dispatch_state, 'dispatching', 'stop_dispatch_state 不得被布尔转换');
    assert.equal(typeof t.stop_dispatch_state, 'string');
    // 负数计数应被拒绝
    await assert.rejects(() => store.applyEvidence('sh-1', { recovery_no_progress: -1 }, { expectedRevision: t.revision }));
    await store.close();
  } finally { rm(dir); }
});

bounded('R05-04 并发相同 requestId/指纹：tasks=1、task_requests=1，一个 created=true 其余 false，同 handle', async () => {
  const dir = tmp();
  try {
    const store = await openStore(dir);
    const base = intent('sh-dup', { request_id: 'req-1', request_fingerprint: 'fp-abc' });
    const results = await Promise.all([
      store.createIntent({ ...base }, { maxConcurrent: 16, maxPendingOperations: 64 }),
      store.createIntent({ ...base }, { maxConcurrent: 16, maxPendingOperations: 64 }),
      store.createIntent({ ...base }, { maxConcurrent: 16, maxPendingOperations: 64 }),
    ]);
    const created = results.filter((r) => r.created === true);
    assert.equal(created.length, 1, '恰好一个 created=true');
    assert.ok(results.every((r) => r.task.handle === 'sh-dup'));
    const db = rawDb(dir);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM tasks').get().n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM task_requests').get().n, 1);
    db.close();
    const look = await store.lookupRequest('req-1');
    assert.equal(look.kind, 'found');
    assert.equal(look.handle, 'sh-dup');
    await store.close();
  } finally { rm(dir); }
});

bounded('R05-05 同键不同指纹→REQUEST_CONFLICT 且无写入；额度满时同键同指纹仍返原行', async () => {
  const dir = tmp();
  try {
    const store = await openStore(dir);
    const base = intent('sh-1', { request_id: 'req-x', request_fingerprint: 'fp-1' });
    await store.createIntent({ ...base }, { maxConcurrent: 1, maxPendingOperations: 64 });
    // 同键不同指纹
    await assert.rejects(
      () => store.createIntent(intent('sh-2', { request_id: 'req-x', request_fingerprint: 'fp-2' }), { maxConcurrent: 16, maxPendingOperations: 64 }),
      (e) => e.code === 'REQUEST_CONFLICT');
    // 额度已满（maxConcurrent=1 且已有 queued），但同键同指纹必须仍找到原行，不因 quota 拒绝
    const again = await store.createIntent({ ...base }, { maxConcurrent: 1, maxPendingOperations: 64 });
    assert.equal(again.created, false);
    assert.equal(again.task.handle, 'sh-1');
    // 不同键且额度满 → 拒绝
    await assert.rejects(
      () => store.createIntent(intent('sh-3', { request_id: 'req-y', request_fingerprint: 'fp-y' }), { maxConcurrent: 1, maxPendingOperations: 64 }),
      (e) => e.code === 'CONCURRENCY_LIMIT');
    const db = rawDb(dir);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM tasks').get().n, 1, '冲突不得新增任务');
    db.close();
    await store.close();
  } finally { rm(dir); }
});

bounded('R05-06 插 tasks 后、插 request 前失败 → 全部回滚，无只有 task 无映射的已提交半状态', async () => {
  const dir = tmp();
  try {
    const store = await openStore(dir);
    // 预置：task_requests 已占用新 handle 的 UNIQUE，使 createIntent 的“插 request”步失败
    const Database = require(path.join(WORK, 'node_modules', 'better-sqlite3'));
    const raw = new Database(path.join(dir, 'tasks.db'));
    raw.prepare("INSERT INTO task_requests(install_id,request_id,fingerprint_version,fingerprint,handle,created_at) VALUES ('inst-r05','req-pre',1,'fp','sh-b',0)").run();
    raw.close();
    await assert.rejects(
      () => store.createIntent(intent('sh-b', { request_id: 'req-b', request_fingerprint: 'fp-b' }), { maxConcurrent: 16, maxPendingOperations: 64 }));
    const db = rawDb(dir);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM tasks WHERE handle='sh-b'").get().n, 0, '不得留下只有 task 无映射的半状态');
    db.close();
    await store.close();
  } finally { rm(dir); }
});

bounded('R05-07 expireConfirmed 删除终态 task 后，同 requestId 仍请求过期，不重建', async () => {
  const dir = tmp();
  try {
    const store = await openStore(dir);
    await store.createIntent(intent('sh-1', { request_id: 'req-1', request_fingerprint: 'fp-1', expires_at: 1 }), { maxConcurrent: 16, maxPendingOperations: 64 });
    await store.applyEvidence('sh-1', { state: 'succeeded' }, { expectedRevision: 0 });
    const exp = await store.expireConfirmed({ now: Date.now(), after: -1, afterHandle: '', limit: 100 });
    assert.equal(exp.removed, 1, '应删除过期终态任务');
    const look = await store.lookupRequest('req-1');
    assert.equal(look.kind, 'expired', '墓碑应保留为 expired');
    await assert.rejects(
      () => store.createIntent(intent('sh-2', { request_id: 'req-1', request_fingerprint: 'fp-1' }), { maxConcurrent: 16, maxPendingOperations: 64 }),
      (e) => e.code === 'REQUEST_EXPIRED');
    const db = rawDb(dir);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM task_requests').get().n, 1, '墓碑不得被删除');
    db.close();
    await store.close();
  } finally { rm(dir); }
});

bounded('R05-08 maxConcurrent=1：第一行 unknown 阻止新任务；真终态释放', async () => {
  const dir = tmp();
  try {
    const store = await openStore(dir);
    await store.createIntent(intent('sh-1'), { maxConcurrent: 1, maxPendingOperations: 64 });
    await store.applyEvidence('sh-1', { state: 'unknown' }, { expectedRevision: 0 });
    await assert.rejects(
      () => store.createIntent(intent('sh-2'), { maxConcurrent: 1, maxPendingOperations: 64 }),
      (e) => e.code === 'CONCURRENCY_LIMIT', 'unknown 不释放额度');
    await store.applyEvidence('sh-1', { state: 'succeeded' }, { expectedRevision: 1 });
    const ok = await store.createIntent(intent('sh-2'), { maxConcurrent: 1, maxPendingOperations: 64 });
    assert.equal(ok.created, true, '真终态释放额度');
    await store.close();
  } finally { rm(dir); }
});

bounded('R05-09 身份/终态保护与 SCHEMA_TOO_NEW', async () => {
  const dir = tmp();
  try {
    const store = await openStore(dir);
    await store.createIntent(intent('sh-1'), { maxConcurrent: 16, maxPendingOperations: 64 });
    let t = (await store.getTask('sh-1')).task;
    const created0 = t.created_at;
    // 通用 patch 改 install_id/boot_id/handle/created_at 不应生效
    await store.applyEvidence('sh-1', { install_id: 'evil', boot_id: 'evil', handle: 'evil', created_at: 999 }, { expectedRevision: t.revision });
    t = (await store.getTask('sh-1')).task;
    assert.equal(t.install_id, 'inst-r05', 'install_id 不得被 patch 改写');
    assert.equal(t.boot_id, 'boot-a');
    assert.equal(t.handle, 'sh-1');
    assert.equal(t.created_at, created0, 'created_at 不得被通用 patch 改写');
    assert.notEqual(t.created_at, 999);
    // InvocationID null→首值可；不同非空值替换被拒
    await store.applyEvidence('sh-1', { systemd_invocation_id: 'aaaa' }, { expectedRevision: t.revision });
    const tInv = (await store.getTask('sh-1')).task;
    assert.equal(tInv.systemd_invocation_id, 'aaaa');
    await assert.rejects(
      () => store.applyEvidence('sh-1', { systemd_invocation_id: 'bbbb' }, { expectedRevision: tInv.revision }),
      (e) => e.code === 'IDENTITY_INVALID');
    // 终态 → running patch 不得复活
    await store.applyEvidence('sh-1', { state: 'cancelled' }, { expectedRevision: tInv.revision });
    const afterCancel = (await store.getTask('sh-1')).task;
    await assert.rejects(
      () => store.applyEvidence('sh-1', { state: 'running' }, { expectedRevision: afterCancel.revision }),
      (e) => e.code === 'TERMINAL_REVIVAL');
    await store.close();

    // SCHEMA_TOO_NEW：写一个 user_version=99
    const Database = require(path.join(WORK, 'node_modules', 'better-sqlite3'));
    const raw = new Database(path.join(dir, 'tasks.db'));
    raw.pragma('user_version = 99');
    raw.close();
    const store2 = createTaskStore({ dataDir: dir, installId: 'inst-r05' });
    await assert.rejects(() => store2.open(), (e) => e.code === 'SCHEMA_TOO_NEW');
    await store2.close().catch(() => {});
  } finally { rm(dir); }
});
