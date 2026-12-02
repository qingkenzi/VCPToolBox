'use strict';
/**
 * tests/repair/R05b-expired-revoke.test.cjs
 * 乙方案（墓碑失效可重建）验收：R05b-01 守地基、R05b-02 验新行为。
 * 层级：L3（真实临时 SQLite + worker；不触生产账本）。
 * 注意：断言失败时 store.close() 必须仍在 finally 内执行，否则 worker 泄漏导致 node --test 挂死。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const WORK = path.resolve(__dirname, '..', '..');
const { createTaskStore } = require(path.join(WORK, 'runtime', 'tasks', 'store.js'));
const bounded = (name, fn, timeout = 20000) => test(name, { timeout }, fn);
function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-r05b-')); }
function rm(d) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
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
function rawDb(dir) {
  const Database = require(path.join(WORK, 'node_modules', 'better-sqlite3'));
  return new Database(path.join(dir, 'tasks.db'), { readonly: true });
}
// 断言失败也必须释放 worker，否则 node --test 永久挂起
async function releaseStore(store) {
  if (!store) return;
  try { await store.close(); } catch { /* ignore */ }
}

bounded('R05b-01 listExpired硬条件：非终态即便已过期不清理；终态但未到期亦不清理', async () => {
  const dir = tmp();
  let store = null;
  try {
    store = await openStore(dir);
    await store.createIntent(intent('sh-a', { request_id: 'req-a', request_fingerprint: 'fp-a', expires_at: 1 }), { maxConcurrent: 16, maxPendingOperations: 64 });
    await store.createIntent(intent('sh-b', { request_id: 'req-b', request_fingerprint: 'fp-b', expires_at: Date.now() + 86400000 }), { maxConcurrent: 16, maxPendingOperations: 64 });
    await store.applyEvidence('sh-b', { state: 'succeeded' }, { expectedRevision: 0 });
    const exp = await store.expireConfirmed({ now: Date.now(), after: -1, afterHandle: '', limit: 100 });
    assert.equal(exp.removed, 0, '两类任务均不得进入清理集合');
    assert.equal(exp.handles.length, 0, 'handles应为空');
    assert.equal((await store.lookupRequest('req-a')).kind, 'found', 'A：非终态任务仍存活');
    assert.equal((await store.lookupRequest('req-b')).kind, 'found', 'B：终态未到期任务仍存活');
    const db = rawDb(dir);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM tasks').get().n, 2, '两条任务均未被删除');
    db.close();
  } finally {
    await releaseStore(store);
    rm(dir);
  }
});

bounded('R05b-02 expireConfirmed删除终态task后，同requestId换指纹可重建（墓碑覆盖而非并存）', async () => {
  const dir = tmp();
  let store = null;
  try {
    store = await openStore(dir);
    await store.createIntent(intent('sh-1', { request_id: 'req-1', request_fingerprint: 'fp-1', expires_at: 1 }), { maxConcurrent: 16, maxPendingOperations: 64 });
    await store.applyEvidence('sh-1', { state: 'succeeded' }, { expectedRevision: 0 });
    const exp = await store.expireConfirmed({ now: Date.now(), after: -1, afterHandle: '', limit: 100 });
    assert.equal(exp.removed, 1, '前置：终态任务应被清理');
    assert.equal((await store.lookupRequest('req-1')).kind, 'expired', '前置：墓碑应为expired');
    const created = await store.createIntent(intent('sh-2', { request_id: 'req-1', request_fingerprint: 'fp-2' }), { maxConcurrent: 16, maxPendingOperations: 64 });
    assert.equal(created.created, true, '同键换指纹应允许建新任务');
    assert.equal(created.task.handle, 'sh-2');
    const look = await store.lookupRequest('req-1');
    assert.equal(look.kind, 'found', '墓碑应指向新任务');
    assert.equal(look.handle, 'sh-2', '墓碑handle应被覆盖为新任务');
    const db = rawDb(dir);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM task_requests').get().n, 1, 'req-1应恰好1行，不得并存');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM tasks').get().n, 1, 'tasks应只剩新任务');
    assert.equal(db.prepare("SELECT fingerprint FROM task_requests WHERE request_id='req-1'").get().fingerprint, 'fp-2', '指纹应已更新为新值');
    db.close();
  } finally {
    await releaseStore(store);
    rm(dir);
  }
});