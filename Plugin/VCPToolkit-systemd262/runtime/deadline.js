'use strict';
/**
 * runtime/deadline.js — 单调调用预算（R08）。
 *
 * createCallBudget({deadlineMonotonicMs, signal, maxCallMs=120000, reserveMs=2000, monotonicNow=performance.now})
 *   -> {softDeadlineMonotonicMs, signal, remainingMs(), checkpoint(), waitRead(factory), dispose()}
 *
 * 纪律（R08）：
 *  - 进入 processToolCall 时捕获无宿主期限情况下的本地 hard 期限（入口时刻 + maxCallMs），
 *    不能等 initialize 之后重新给 120 秒。
 *  - softDeadline = min(可信宿主 hard 期限, 入口时刻 + maxCallMs) - reserveMs。
 *    下层 IO 接收 softDeadlineMonotonicMs 作为其 deadlineMonotonicMs；禁止把 soft 再喂给
 *    createCallBudget 重复扣 reserve。
 *  - 不混用 Date.now 与 performance.now。
 *  - waitRead 仅用于只读操作：检查后再调用 factory，竞争预算/取消；迟到结果不得落库/改 cursor。
 *  - 文件/数据库写入不靠 Promise.race 伪装取消（写入超时是结果可能已提交）。
 */

const DEFAULT_MAX_CALL_MS = 120000;
const DEFAULT_RESERVE_MS = 2000;

function createCallBudget(options = {}) {
  const monotonicNow = typeof options.monotonicNow === 'function' ? options.monotonicNow : () => performance.now();
  const maxCallMs = Number.isFinite(options.maxCallMs) && options.maxCallMs > 0 ? options.maxCallMs : DEFAULT_MAX_CALL_MS;
  const reserveMs = Number.isFinite(options.reserveMs) && options.reserveMs >= 0 ? options.reserveMs : DEFAULT_RESERVE_MS;
  const entry = monotonicNow();
  const localHard = entry + maxCallMs;
  const hostHard = Number.isFinite(options.deadlineMonotonicMs) && options.deadlineMonotonicMs > 0
    ? options.deadlineMonotonicMs
    : Infinity;
  const softDeadlineMonotonicMs = Math.min(hostHard, localHard) - reserveMs;
  const signal = options.signal || null;
  let disposed = false;

  function isAborted() { return !!(signal && signal.aborted); }

  function remainingMs() {
    return Math.max(0, softDeadlineMonotonicMs - monotonicNow());
  }

  /**
   * 提交前检查点：未过期/未取消返回 true；否则抛受控错误（ABORTED / TIMEOUT）。
   */
  function checkpoint() {
    if (disposed) { const e = new Error('call budget disposed'); e.code = 'ABORTED'; throw e; }
    if (isAborted()) { const e = new Error('call aborted'); e.code = 'ABORTED'; throw e; }
    if (monotonicNow() >= softDeadlineMonotonicMs) {
      const e = new Error('call deadline exceeded'); e.code = 'TIMEOUT'; throw e;
    }
    return true;
  }

  /**
   * 只读等待：检查预算后再调用 factory；与剩余预算和取消竞争。
   * 迟到结果不得落库/改 cursor——由调用方在返回后判 budget 是否已过期。
   * @param {Function} factory () => Promise<any>
   * @returns {Promise<any>}
   */
  function waitRead(factory) {
    if (disposed) return Promise.reject(Object.assign(new Error('call budget disposed'), { code: 'ABORTED' }));
    if (isAborted()) return Promise.reject(Object.assign(new Error('call aborted'), { code: 'ABORTED' }));
    const remaining = remainingMs();
    if (remaining <= 0) return Promise.reject(Object.assign(new Error('call deadline exceeded'), { code: 'TIMEOUT' }));
    return new Promise((resolve, reject) => {
      let done = false;
      let timer = null;
      let onAbort = null;
      const cleanup = () => {
        if (timer) { clearTimeout(timer); timer = null; }
        if (onAbort && signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
        }
      };
      const finish = (fn, v) => { if (done) return; done = true; cleanup(); fn(v); };
      timer = setTimeout(() => finish(reject, Object.assign(new Error('call deadline exceeded'), { code: 'TIMEOUT' })), remaining);
      if (timer && typeof timer.unref === 'function') timer.unref();
      if (signal && typeof signal.addEventListener === 'function') {
        onAbort = () => finish(reject, Object.assign(new Error('call aborted'), { code: 'ABORTED' }));
        signal.addEventListener('abort', onAbort, { once: true });
      }
      // factory 迟到结果必须有处理器（不产生 unhandled rejection）
      Promise.resolve().then(factory).then(
        (v) => finish(resolve, v),
        (e) => finish(reject, e),
      );
    });
  }

  function dispose() {
    disposed = true;
  }

  return { softDeadlineMonotonicMs, signal, remainingMs, checkpoint, waitRead, dispose };
}

module.exports = { createCallBudget, DEFAULT_MAX_CALL_MS, DEFAULT_RESERVE_MS };
