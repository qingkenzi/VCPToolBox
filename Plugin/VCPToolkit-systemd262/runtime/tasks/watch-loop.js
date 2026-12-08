'use strict';
/**
 * runtime/tasks/watch-loop.js — 有界的自主观察泵（R06）。
 *
 * 工厂构造零 IO；接口固定：
 *   createWatchLoop({observe, subscribe, maxPending=64, monotonicNow, timers, onFault})
 *     -> {start, watchHandle, requestObservation, stopWatching,
 *         beginWatchShutdown, drainWatchWork, getStats}
 *
 * 纪律（R06）：
 *  - 构造不启动 timer；recover 可用 watchHandle 登记，但 start 之前不得调度/订阅。
 *  - 整个观察泵只用一个可取消、unref 的一次性 timer；同时最多 2 个 reconcile。
 *    禁止每任务一个 setInterval。maxPending ∈ 1..1024，注册表不超过该值。
 *  - 前台 Run/Await/事件/后台泵共用每 handle 去重；在途观察不会被重复排队。
 *  - observe 由 controller 注入，内部走 reconcileCore（不能再调用 requestObservation，防自等待死锁）。
 *  - 正常间隔 300ms；连续故障退避 1s、5s、30s（上限 30s）。事件只提前唤醒，不制造重复在途。
 *  - beginWatchShutdown 停止新观察、取消 timer/订阅；迟到 unsubscribe 也立即处理。
 */

const DEFAULT_INTERVAL_MS = 300;
const FAILURE_BACKOFF_MS = [1000, 5000, 30000];
const MAX_CONCURRENT = 2;

function createWatchLoop(options = {}) {
  const observeFn = options.observe;
  const subscribeFn = options.subscribe;
  if (typeof observeFn !== 'function') throw new TypeError('createWatchLoop: observe must be a function');
  const monotonicNow = typeof options.monotonicNow === 'function' ? options.monotonicNow : () => Date.now();
  const timers = options.timers || { setTimeout, clearTimeout };
  const onFault = typeof options.onFault === 'function' ? options.onFault : () => {};
  const maxPending = clampPending(options.maxPending);
  const maxConcurrent = Number.isInteger(options.maxConcurrent) && options.maxConcurrent >= 1
    ? Math.min(options.maxConcurrent, 32)
    : MAX_CONCURRENT;

  // handle -> { unsub:Function|null, lastRun:number, failures:number }
  const registry = new Map();
  const inFlight = new Set();     // 正在 observe 的 handle（去重）
  const pendingRerun = new Set(); // 在途期间收到新事件，收尾后补跑一次（去重，不并发）
  const queue = [];               // 待观察 handle（有界）
  // DR-02：显式停止过的 handle（防迟到事件复活），有界 FIFO（不随历史任务数无界增长）。
  const STOPPED_CAP = 4096;
  const stopped = {
    _s: new Set(),
    has(v) { return this._s.has(v); },
    add(v) {
      if (this._s.has(v)) return;
      this._s.add(v);
      if (this._s.size > STOPPED_CAP) { this._s.delete(this._s.values().next().value); }
    },
    clear() { this._s.clear(); },
  };
  let running = 0;
  let started = false;
  let shuttingDown = false;
  let timer = null;
  let timerDueAt = null;        // 当前唯一 timer 的预计触发单调时刻（用于更早请求抢占）
  let lastReseedAt = 0;         // 上次周期 reseed 时刻（防止高频单点事件饿死其他 handle）
  let generation = 0;           // 关闭代际：迟到回调按此失效
  let consecutiveFailures = 0;

  function clampPending(v) {
    const n = Number.isInteger(v) ? v : 64;
    if (n < 1) return 1;
    if (n > 1024) return 1024;
    return n;
  }

  /** 注册一个 handle（recover 可先登记，start 前不调度）。 */
  function watchHandle(handle, { initialDelayMs } = {}) {
    if (shuttingDown) return;
    if (stopped.has(handle)) return; // DR-02：显式停止过的 handle 不得因再次 watchHandle 复活
    if (!registry.has(handle)) {
      // DR-02：maxPending 同时约束注册表规模，不得只限队列（否则已完成任务持续累积）。
      if (registry.size >= maxPending) {
        onFault({ kind: 'pending_overflow', handle, maxPending, scope: 'registry' });
        return;
      }
      const entry = { unsub: null, lastRun: 0, failures: 0, delay: initialDelayMs };
      registry.set(handle, entry);
      // 注册即尝试订阅（若已 start）；订阅归本泵所有，关闭时释放。
      ensureSubscribed(handle);
      enqueue(handle);
    }
  }

  /** 请求一次立即观察（前台/事件/后台共用，去重）。 */
  function requestObservation(handle) {
    if (shuttingDown) return;
    // DR-02：只观察已注册的 handle；stopWatching 过的 handle 不得因迟到事件/再次请求而复活。
    if (!registry.has(handle)) return;
    enqueue(handle);
  }

  function enqueue(handle) {
    if (shuttingDown) return;
    if (!registry.has(handle) || stopped.has(handle)) return;
    if (inFlight.has(handle)) {
      // T1-1：在途期间收到新事件，记脏以便本轮结束后立即补跑一次，避免白等 300ms 周期
      pendingRerun.add(handle);
      return;
    }
    if (queue.includes(handle)) {
      schedule(0);
      return;
    }
    if (queue.length >= maxPending) {
      onFault({ kind: 'pending_overflow', handle, maxPending });
      return;
    }
    queue.push(handle);
    schedule(0);
  }

  function ensureSubscribed(handle) {
    const entry = registry.get(handle);
    if (!entry || entry.unsub || shuttingDown) return;
    if (typeof subscribeFn !== 'function') return;
    try {
      const gen = generation;
      const unsub = subscribeFn(handle, { onEvent: () => {
        // DR-02：已 stopWatching 的 handle 的迟到事件不得复活观察。
        if (gen === generation && !stopped.has(handle)) requestObservation(handle);
      } });
      if (typeof unsub === 'function') {
        const wrapped = () => { if (gen !== generation) { try { unsub(); } catch { /* ignore */ } return; } try { unsub(); } catch { /* ignore */ } };
        entry.unsub = wrapped;
      }
    } catch (e) {
      onFault({ kind: 'subscribe_failed', handle, error: e && e.message });
    }
  }

  /** 删除观察（unsubscribe 并出注册表）。 */
  function stopWatching(handle) {
    // DR-02：显式记录已停止，使已排队/迟到的 onEvent 不再重新注册。
    stopped.add(handle);
    const entry = registry.get(handle);
    if (entry && typeof entry.unsub === 'function') {
      try { entry.unsub(); } catch { /* ignore */ }
    }
    registry.delete(handle);
    inFlight.delete(handle);
    pendingRerun.delete(handle);
    const i = queue.indexOf(handle);
    if (i >= 0) queue.splice(i, 1);
  }

  function schedule(delayMs) {
    if (shuttingDown) return;
    const delay = delayMs === undefined ? nextInterval() : Math.max(0, delayMs);
    const dueAt = monotonicNow() + delay;
    if (timer) {
      // T1-1：保持单 timer 纪律；仅当新请求更早（如事件触发 schedule(0) 抢占 300ms 周期）时取消重排
      if (timerDueAt !== null && dueAt >= timerDueAt) return;
      timers.clearTimeout(timer);
      timer = null;
      timerDueAt = null;
    }
    timerDueAt = dueAt;
    const gen = generation;
    const isPeriodic = delayMs === undefined;
    timer = timers.setTimeout(() => {
      timer = null;
      timerDueAt = null;
      if (gen !== generation) return;
      const nowMs = monotonicNow();
      if (isPeriodic || (nowMs - lastReseedAt >= nextInterval())) {
        lastReseedAt = nowMs;
        reseed();
      }
      void pump();
    }, delay);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  /** 每个周期把注册表中尚未在途的 handle 重新入队（周期观察），不产生重复在途。 */
  function reseed() {
    for (const handle of registry.keys()) {
      if (inFlight.has(handle) || queue.includes(handle)) continue;
      if (queue.length >= maxPending) { onFault({ kind: 'pending_overflow', handle, maxPending }); break; }
      queue.push(handle);
    }
  }

  function nextInterval() {
    if (consecutiveFailures > 0) {
      const idx = Math.min(consecutiveFailures - 1, FAILURE_BACKOFF_MS.length - 1);
      return FAILURE_BACKOFF_MS[idx];
    }
    return DEFAULT_INTERVAL_MS;
  }

  async function pump() {
    if (shuttingDown) return;
    while (running < maxConcurrent && queue.length > 0) {
      const handle = queue.shift();
      if (!registry.has(handle) || inFlight.has(handle)) continue;
      inFlight.add(handle);
      running += 1;
      const gen = generation;
      // 明火：observe 失败不得中断泵；按失败计数退避。
      Promise.resolve()
        .then(() => observeFn(handle, null))
        .then(() => { consecutiveFailures = 0; },
          (e) => {
            consecutiveFailures += 1;
            onFault({ kind: 'observe_failed', handle, error: e && e.message ? e.message : String(e) });
          })
        .finally(() => {
          running -= 1;
          inFlight.delete(handle);
          const needsRerun = pendingRerun.delete(handle);
          if (gen === generation && !shuttingDown) {
            const entry = registry.get(handle);
            if (entry) { entry.lastRun = monotonicNow(); }
            if (needsRerun && registry.has(handle) && !stopped.has(handle) && !queue.includes(handle)) {
              if (queue.length < maxPending) {
                queue.push(handle);
              } else {
                onFault({ kind: 'pending_overflow', handle, maxPending });
              }
            }
            // T1-1：槽位释放后若队列非空，立即 schedule(0) 续排，不再空等 300ms
            if (queue.length > 0) {
              schedule(0);
            } else if (running === 0 && registry.size > 0) {
              schedule();
            }
          }
        });
    }
    // 队列还有但并发已满：由 finally 续排；队列空且无在途 → 安排下个周期
    if (queue.length > 0 && running < maxConcurrent) schedule(0);
    else if (running === 0 && !timer && !shuttingDown && registry.size > 0) schedule();
  }

  /** 启动（controller.initialize 成功后显式调用）。 */
  function start() {
    if (shuttingDown) return;
    started = true;
    for (const handle of registry.keys()) { ensureSubscribed(handle); enqueue(handle); }
    if (registry.size > 0) schedule(0);
  }

  /** 停止新观察、取消 timer 与订阅；不等待在途。 */
  function beginWatchShutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    generation += 1; // 迟到回调失效
    stopped.clear();
    pendingRerun.clear();
    if (timer) { timers.clearTimeout(timer); timer = null; }
    timerDueAt = null;
    queue.length = 0;
    for (const [handle, entry] of registry) {
      if (typeof entry.unsub === 'function') { try { entry.unsub(); } catch { /* ignore */ } }
    }
  }

  /** 等在途观察收尾（不写账本的收尾）。 */
  async function drainWatchWork() {
    while (running > 0) {
      await new Promise((r) => { const t = timers.setTimeout(r, 5); if (t && t.unref) t.unref(); });
    }
  }

  function getStats() {
    return {
      registered: registry.size,
      queued: queue.length,
      running,
      started,
      shuttingDown,
      consecutiveFailures,
    };
  }

  return { start, watchHandle, requestObservation, stopWatching, beginWatchShutdown, drainWatchWork, getStats };
}

module.exports = { createWatchLoop, DEFAULT_INTERVAL_MS, FAILURE_BACKOFF_MS, MAX_CONCURRENT };
