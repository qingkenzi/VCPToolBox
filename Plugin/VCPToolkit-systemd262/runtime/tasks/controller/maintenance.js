'use strict';
/**
 * runtime/tasks/controller/maintenance.js
 * 生命周期驱动的后台维护子模块：
 *  - D-① 机制 A：failed unit 常态清理队列（幂等 reset-failed + 有界重试 + 有界去重集）
 *  - W2：任务记录到期清扫（store.expireConfirmed + 物理回收对应 receipt 文件）
 */

const fs = require('node:fs');
const { isTerminalFinal } = require('../dto.js');
const { isTransientInspectError } = require('../results.js');

const CLEANUP_MAX_ATTEMPTS = 3;          // 每 handle 至多重试次数（含 settle 有界等待）
const CLEANUP_SETTLE_DELAY_MS = 150;     // settle 观察窗：等 ExecStopPost 落 unit 失败态
const CLEANUP_TICK_MS = 250;             // 队列推进节拍
const EXPIRY_SWEEP_PAGE = 200;
const EXPIRY_SWEEP_MAX_PAGES = 8;
const DEDUP_CAP = 4096;

/**
 * DR-02：有界记忆集合（FIFO 淘汰）。
 * 用于“已收尾/已停止观察”这类只需短期幂等的去重事实：
 * 既避免同一 handle 被重复清理/重复 stopWatching，也不随历史任务数无界增长。
 */
function makeBoundedSet(cap) {
  const set = new Set();
  return {
    has: (v) => set.has(v),
    add(v) {
      if (set.has(v)) return;
      set.add(v);
      if (set.size > cap) { const oldest = set.values().next().value; set.delete(oldest); }
    },
    delete: (v) => set.delete(v),
    clear: () => set.clear(),
    get size() { return set.size; },
  };
}

/**
 * §4.4「幂等 = 成功」的判定：ResetFailedUnit 的目标 unit 已被 systemd GC /
 * 从未加载时，D-Bus 回 org.freedesktop.systemd1.NoSuchUnit。清理目标本就不存在 ⇒ 归入成功。
 */
function isIdempotentResetMiss(e) {
  if (!e) return false;
  const msg = String(e.message || '');
  const code = String(e.code || '');
  return code === 'NoSuchUnit'
    || /NoSuchUnit/.test(msg)
    || /not loaded/i.test(msg)
    || /No such unit/i.test(msg);
}

function createMaintenance({ store, client, watchLoop, unitPrefix, policy, receiptPath, setPhase, isClosing }) {
  const cleanupQueue = new Map();          // handle -> { attempts, row }
  let cleanupTimer = null;
  let cleanupCancelled = false;
  const cleanupStats = { attempted: 0, reset: 0, failed: 0, skipped: 0 };

  const EXPIRY_SWEEP_INTERVAL_MS = Number.isInteger(policy.expirySweepIntervalMs) && policy.expirySweepIntervalMs > 0
    ? policy.expirySweepIntervalMs
    : 60 * 60 * 1000;
  let expiryTimer = null;

  // DR-02：记录已经完成收尾 / 停止观察的 handle（有界）。
  const cleanupSettled = makeBoundedSet(DEDUP_CAP);
  const watchFinalized = makeBoundedSet(DEDUP_CAP);

  function scheduleExpirySweep() {
    if (expiryTimer || isClosing()) return;
    expiryTimer = setTimeout(() => { expiryTimer = null; void runExpirySweep(); }, EXPIRY_SWEEP_INTERVAL_MS);
    if (typeof expiryTimer.unref === 'function') expiryTimer.unref();
  }

  async function runExpirySweep() {
    if (isClosing()) return;
    try {
      for (let i = 0; i < EXPIRY_SWEEP_MAX_PAGES; i += 1) {
        const res = await store.expireConfirmed({ now: Date.now(), after: -1, afterHandle: '', limit: EXPIRY_SWEEP_PAGE });
        const removed = res && Number.isInteger(res.removed) ? res.removed : 0;
        // W2：物理清理对应 receipt 文件（DB 行已删；文件为已确认终态的取证副本，安全删除）。
        if (res && Array.isArray(res.handles)) {
          for (const h of res.handles) {
            try { fs.unlinkSync(receiptPath(h)); } catch { /* 已删/不存在：忽略 */ }
          }
        }
        if (removed < EXPIRY_SWEEP_PAGE) break;
      }
    } catch (e) {
      try { process.stderr.write(`[vcp-expiry] sweep failed: ${e && e.code ? e.code : ''} ${e && e.message ? e.message : e}\n`); } catch { /* ignore */ }
    } finally {
      scheduleExpirySweep();
    }
  }

  function cleanupEligible(row) {
    if (!row || typeof row.handle !== 'string') return false;
    // 只对本 plugin 前缀 unit 生效（§1.4 不误伤）
    if (typeof row.unit !== 'string' || !row.unit.startsWith(unitPrefix)) return false;
    if (!isTerminalFinal(row.state)) return false;
    return true;
  }

  function scheduleCleanupTick() {
    if (cleanupTimer || cleanupCancelled) return;
    cleanupTimer = setTimeout(() => { cleanupTimer = null; void runCleanupQueue(); }, CLEANUP_TICK_MS);
    if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();
  }

  function enqueueCleanup(row) {
    if (cleanupCancelled || !cleanupEligible(row)) return;
    if (cleanupSettled.has(row.handle)) return;
    if (cleanupQueue.has(row.handle)) return;
    cleanupQueue.set(row.handle, { attempts: 0, row });
    scheduleCleanupTick();
  }

  /**
   * DR-02：任务进入可信终态后的有界收尾：停止观察 + 入队一次性清理。
   * 幂等（每 handle 只执行一次收尾动作），不改变任务结果与协议返回。
   */
  function finalizeTerminal(row) {
    if (!row || typeof row.handle !== 'string') return;
    if (!isTerminalFinal(row.state)) return;
    if (!watchFinalized.has(row.handle)) {
      watchFinalized.add(row.handle);
      try { if (watchLoop && typeof watchLoop.stopWatching === 'function') watchLoop.stopWatching(row.handle); } catch { /* 诊断不阻断 */ }
    }
    enqueueCleanup(row);
  }

  /** 推进队首一条；失败有界重试，超限即放弃并计数（不静默、不上浮）。 */
  async function runCleanupQueue() {
    if (cleanupCancelled || cleanupQueue.size === 0) return;
    setPhase('cleanup');
    const [handle, entry] = cleanupQueue.entries().next().value;
    cleanupQueue.delete(handle);
    const row = entry.row;
    entry.attempts += 1;
    if (cleanupSettled.has(handle)) {
      if (cleanupQueue.size > 0) scheduleCleanupTick();
      return;
    }
    try {
      cleanupStats.attempted += 1;
      let settled = false;
      for (let i = 0; i < 2 && !settled; i += 1) {
        try {
          const snap = await client.inspect({ unit: row.unit, handle: row.handle, installId: row.install_id, bootId: row.boot_id });
          if (snap && (snap.activeState === 'failed' || snap.activeState === 'inactive')) settled = true;
        } catch (inspectErr) {
          // A①：传输层瞬态故障不得误判为「unit 已消失」，交由外层走有界重试。
          if (isTransientInspectError(inspectErr)) throw inspectErr;
          settled = true;
        }
        if (!settled) await new Promise((r) => { const t = setTimeout(r, CLEANUP_SETTLE_DELAY_MS); if (t.unref) t.unref(); });
      }
      await client.resetFailed({ unit: row.unit, handle: row.handle, installId: row.install_id, bootId: row.boot_id });
      cleanupStats.reset += 1;
      cleanupSettled.add(handle);
    } catch (e) {
      if (isIdempotentResetMiss(e)) {
        cleanupStats.reset += 1;
        cleanupSettled.add(handle);
      } else if (entry.attempts < CLEANUP_MAX_ATTEMPTS) {
        cleanupQueue.set(handle, entry);
      } else {
        cleanupSettled.add(handle);
        cleanupStats.failed += 1;
        try {
          process.stderr.write(`[vcp-cleanup] reset-failed failed for ${row.unit}: ${e && e.code ? e.code : ''} ${e && e.message ? e.message : e}\n`);
        } catch { /* 诊断失败不得反向影响 */ }
      }
    }
    if (cleanupQueue.size > 0) scheduleCleanupTick();
  }

  function cancel() {
    cleanupCancelled = true;
    if (cleanupTimer) { clearTimeout(cleanupTimer); cleanupTimer = null; }
    if (expiryTimer) { clearTimeout(expiryTimer); expiryTimer = null; }
  }

  return {
    scheduleExpirySweep,
    finalizeTerminal,
    cancel,
    getPendingHandles: () => [...cleanupQueue.keys()],
    getStats: () => ({ ...cleanupStats, pending: cleanupQueue.size }),
  };
}

module.exports = {
  createMaintenance,
  makeBoundedSet,
  isIdempotentResetMiss,
};