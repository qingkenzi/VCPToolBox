'use strict';
/**
 * runtime/tasks/store.js
 * 任务存储的异步门面（手册 §5、§10）：createTaskStore(options) -> store。
 *
 * 公开接口（§10 固定）：
 *   open / close
 *   createIntent
 *   markStartAttempted
 *   recordStartOutcome
 *   getTask
 *   listUnresolved（分页）
 *   listTasks（ShellList：本会话作用域只读枚举）
 *   recordStopRequest
 *   applyEvidence
 *   importReceipt
 *   expireConfirmed（分页）
 *
 * 约束：
 * - 主线程不承受 SQLite 同步 I/O；全部转发到 store-worker 线程（§2.1）。
 * - 内部 worker 消息队列设上限，不能无限排队（§10）。
 * - 接口返回数据有 JSDoc 与 fixture（tests/framework/fixtures/）。
 * - 本模块不加载工具模块、不加载旧 Kernel。
 */

const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { acquireExclusiveLock } = require('./lock.js');

const WORKER_FILE = path.join(__dirname, 'store-worker.js');
const DEFAULT_QUEUE_LIMIT = 256;

/**
 * 创建任务存储门面。
 *
 * 所有权与线程分工（§2.1，含 A 批平台调整）：
 *  - 主线程（本模块）通过 native/vcp-task-helper 的常驻 lock 子进程持有 flock(EX)
 *    独占锁：锁的获取先于任何对账/启动/清理；拿不到锁即拒绝初始化。
 *  - worker 线程只承担 SQLite 同步 I/O，不参与锁（原因与管道 EOF 释锁机制见
 *    runtime/tasks/lock.js 顶部说明）。
 *
 * @param {object} options
 * @param {string} options.dataDir        私有数据目录（0700）
 * @param {string} options.installId      安装实例 ID（首次建立后持久）
 * @param {string} [options.helperPath]   native helper 绝对路径（锁子命令；缺省用随包 helper）
 * @param {number} [options.busyTimeoutMs] SQLite busy_timeout
 * @param {number} [options.queueLimit]   worker 待处理消息上限
 * @param {object} [options.workerOptions] 透传给 worker_threads.Worker（测试用）
 * @returns {object} store
 */
function createTaskStore(options = {}) {
  const dataDir = options.dataDir;
  const installId = options.installId;
  const queueLimit = Number.isInteger(options.queueLimit) && options.queueLimit > 0
    ? options.queueLimit
    : DEFAULT_QUEUE_LIMIT;
  // 单次调用硬超时：worker 卡死（同步 I/O 挂起、原生死循环）时不得让在途 Promise 永久悬挂，
  // 也不得让队列槽位被占满后所有后续调用一律 QUEUE_LIMIT（审核报告 P1-6）。
  // 0 或负数表示禁用（仅测试用）。默认 30s：全部操作都是 worker 内同步 SQLite，正常毫秒级完成。
  const callTimeoutMs = (typeof options.callTimeoutMs === 'number' && options.callTimeoutMs > 0)
    ? options.callTimeoutMs
    : 30000;

  let worker = null;
  let nextId = 1;
  const pending = new Map(); // id -> { resolve, reject }
  let opening = null;        // 共享打开过程
  let openResult = null;     // 打开结果
  let closed = false;
  let closing = null;
  let lockHandle = null;     // 主线程持有的 flock 句柄

  function ensureWorker() {
    if (worker) return worker;
    const w = new Worker(WORKER_FILE, {
      workerData: { dataDir, installId },
      ...(options.workerOptions || {}),
    });
    worker = w;
    w.unref(); // 不阻止宿主退出
    w.on('message', (msg) => {
      if (!msg || msg.id === 0) return; // 启动就绪帧
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      if (msg.ok) entry.resolve(msg.result);
      else entry.reject(decorateError(msg.error));
    });
    // worker 失效（崩溃/异常退出）：拒绝在途请求 **并使“已打开”状态失效**。
    // 原实现只清 pending 与 worker 引用，openResult 仍保留旧的“成功”结果：
    // 重建的 worker 未初始化 → 后续操作以误导性的 WORKER_ERROR 失败，
    // open() 因缓存不会重建、也无法自愈（审核报告 P1-5）。
    // 现在清空 openResult/opening：后续调用得到明确 STORE_NOT_OPEN，且 open() 可重新初始化。
    const onFatal = (raw) => {
      const e = decorateError(raw);
      for (const [, entry] of pending) entry.reject(e);
      pending.clear();
      if (!closed) { openResult = null; opening = null; }
      if (worker === w) worker = null; // 只清理自己，避免误清新 worker 的引用
    };
    w.on('error', (err) => onFatal({ code: 'WORKER_CRASHED', message: err && err.message ? err.message : String(err) }));
    w.on('exit', (code) => onFatal({ code: 'WORKER_EXITED', message: `Worker exited with code ${code}` }));
    return w;
  }

  /** 队列上限：超出即拒绝，避免无限排队（§10）。 */
  function reserveSlot() {
    if (pending.size >= queueLimit) {
      const e = new Error(`Store worker queue limit reached (${queueLimit}).`);
      e.code = 'QUEUE_LIMIT';
      throw e;
    }
  }

  function call(op, payload) {
    if (closed && op !== 'close') {
      const e = new Error('Task store is closed.');
      e.code = 'STORE_CLOSED';
      return Promise.reject(e);
    }
    let id;
    try {
      reserveSlot();
      id = nextId++;
    } catch (err) {
      return Promise.reject(err);
    }
    // ensureWorker 可能同步抛错（脚本缺失/EMFILE/资源耗尽）：
    // 异步门面必须返回 rejected Promise，不得同步 throw（审核报告 P1-7）。
    let w;
    try {
      w = ensureWorker();
    } catch (err) {
      return Promise.reject(decorateError({
        code: 'WORKER_START_FAILED',
        message: err && err.message ? String(err.message) : 'Failed to start store worker.',
      }));
    }
    return new Promise((resolve, reject) => {
      let done = false;
      let timer = null;
      const finish = (fn, value) => {
        if (done) return;
        done = true;
        if (timer) { clearTimeout(timer); timer = null; }
        fn(value);
      };
      pending.set(id, { resolve: (v) => finish(resolve, v), reject: (e) => finish(reject, e) });
      if (callTimeoutMs > 0) {
        timer = setTimeout(() => {
          pending.delete(id); // 释放队列槽位；迟到的回复因 id 已移除被忽略
          finish(reject, decorateError({
            code: 'WORKER_TIMEOUT',
            message: `Store operation "${op}" timed out after ${callTimeoutMs}ms.`,
          }));
        }, callTimeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      }
      try {
        w.postMessage({ id, op, payload });
      } catch (err) {
        pending.delete(id);
        finish(reject, decorateError({ code: 'WORKER_POST_FAILED', message: err && err.message ? String(err.message) : String(err) }));
      }
    });
  }

  function decorateError(raw) {
    const e = new Error(raw && raw.message ? raw.message : 'store operation failed');
    e.code = raw && raw.code ? raw.code : 'STORE_ERROR';
    if (raw && raw.detail !== undefined) e.detail = raw.detail;
    return e;
  }

  /**
   * 打开存储（幂等，并发共享）。
   * 顺序（§2.1）：先取独占锁 → 再启动 worker 打开库；任一步失败都释放已获资源。
   */
  function open() {
    if (openResult) return Promise.resolve(openResult);
    if (opening) return opening;
    opening = (async () => {
      // 锁在任何对账/启动/清理前获得；拿不到即拒绝初始化（不等待、不抢占）
      if (!lockHandle) {
        lockHandle = await acquireExclusiveLock(dataDir, { helperPath: options.helperPath });
      }
      try {
        const res = await call('open', { dataDir, installId, busyTimeoutMs: options.busyTimeoutMs });
        openResult = res;
        return res;
      } catch (err) {
        // 打开失败：释放锁与 worker，保持进程可继续（Shell 能力禁用由上层处理）
        await releaseLock();
        await terminateWorker();
        throw err;
      }
    })().catch((err) => { opening = null; throw err; });
    return opening;
  }

  async function releaseLock() {
    const handle = lockHandle;
    if (!handle) return;
    lockHandle = null;
    try { await handle.release(); } catch { /* ignore */ }
  }

  async function terminateWorker() {
    const w = worker;
    worker = null;
    if (!w) return;
    try { await w.terminate(); } catch { /* ignore */ }
  }

  /**
   * 未打开时的统一拒绝：异步接口必须返回 rejected Promise，
   * 不得同步 throw —— 否则调用方无法用 await/catch 统一处理。
   */
  function requireOpen() {
    if (!openResult) {
      const e = new Error('Task store is not open.');
      e.code = 'STORE_NOT_OPEN';
      throw e;
    }
  }

  /** 包裹同步前置检查与同步执行，把同步抛错统一转为 rejected Promise。 */
  function guarded(fn) {
    try {
      requireOpen();
      return fn();
    } catch (err) {
      return Promise.reject(err);
    }
  }

  return {
    open,

    /** 关闭：先让 worker 释放 SQLite，再终止 worker，最后释放主线程持有的锁。 */
    close() {
      if (closing) return closing;
      closed = true;
      closing = (async () => {
        const w = worker;
        let res = { closed: true };
        if (w) {
          worker = null;
          try {
            res = await new Promise((resolve) => {
              let done = false;
              const id = nextId++;
              pending.set(id, {
                resolve: (r) => { if (!done) { done = true; resolve(r); } },
                reject: () => { if (!done) { done = true; resolve(null); } },
              });
              try { w.postMessage({ id, op: 'close', payload: {} }); } catch { resolve(null); }
              const t = setTimeout(() => { if (!done) { done = true; pending.delete(id); resolve(null); } }, 2000);
              if (typeof t.unref === 'function') t.unref();
            }) || { closed: true };
          } catch {
            res = { closed: true };
          }
          try { await w.terminate(); } catch { /* ignore */ }
        }
        // 锁最后释放：进程退出时内核亦会释放（不依赖显式调用）
        await releaseLock();
        return res;
      })();
      return closing;
    },

    /**
     * 创建任务意图（§6 步骤 2）。
     * @param {object} task       { handle, install_id, boot_id, unit, state, created_at, command, cwd, effective_policy_json, expires_at? }
     * @param {object} [reservation] { maxConcurrent?, maxPendingOperations? }
     * @returns {Promise<{task: object}>}
     */
    createIntent(task, reservation) {
      return guarded(() => call('createIntent', { task, reservation }));
    },

    /**
     * 持久记录已尝试启动（§6 步骤 3）。
     * @returns {Promise<{changed: boolean, task: object}>}
     */
    markStartAttempted(handle, { state, startedAt, expectedRevision, patch, now } = {}) {
      return guarded(() => call('markStartAttempted', { handle, state, startedAt, expectedRevision, patch, now }));
    },

    /**
     * 记录启动结果（§5 start_outcome）。
     * @returns {Promise<{changed: boolean, task: object}>}
     */
    recordStartOutcome(handle, { startOutcome, systemdInvocationId, state, uncertaintyReason, expectedRevision, patch, now } = {}) {
      return guarded(() => call('recordStartOutcome', { handle, startOutcome, systemdInvocationId, state, uncertaintyReason, expectedRevision, patch, now }));
    },

    /** 读取单个任务。 */
    getTask(handle) {
      return guarded(() => call('getTask', { handle }));
    },

    /**
     * 请求键查找（R05/R07）：{kind:'missing'|'found'|'expired', handle?, task?}。
     * @param {string} requestId
     * @param {{sessionKey?: string|null}} [options] 会话作用域键（sessionScopeHash 结果）；
     *        缺省/空值表示无会话作用域：只能查到无作用域（''）或历史（NULL）墓碑，
     *        任何会话作用域墓碑均不可见。
     */
    lookupRequest(requestId, { sessionKey = null } = {}) {
      return guarded(() => call('lookupRequest', { requestId, sessionKey }));
    },

    /** 按 unit 读取任务（对账用）。 */
    getTaskByUnit(unit) {
      return guarded(() => call('getTaskByUnit', { unit }));
    },

    /**
     * 分页列出未决任务（§8 恢复顺序）。
     * @returns {Promise<{tasks: object[], limit: number}>}
     */
    listUnresolved({ after, afterHandle, limit } = {}) {
      return guarded(() => call('listUnresolved', { after, afterHandle, limit }));
    },

    /**
     * ShellList：本会话作用域内的只读任务枚举（v4）。
     * sessionKey 必须是 sessionScopeHash 派生的 64hex；null/缺省 = 无会话作用域（仅命中 '' 任务）。
     * @returns {Promise<{state:string, limit:number, hasMore:boolean, tasks:object[]}>}
     */
    listTasks({ state, limit, sessionKey = null } = {}) {
      return guarded(() => call('listTasks', { state, limit, sessionKey }));
    },

    /** 记录停止请求（§9）。 */
    recordStopRequest(handle, { at, stopRequestId, expectedRevision, patch, now } = {}) {
      return guarded(() => call('recordStopRequest', { handle, at, stopRequestId, expectedRevision, patch, now }));
    },

    /** 应用 reducer 产出的 patch（单事务，revision+1）。now：同源时钟毫秒值（终态首次落库用）。 */
    applyEvidence(handle, patch, { expectedRevision, now } = {}) {
      return guarded(() => call('applyEvidence', { handle, patch, expectedRevision, now }));
    },

    /**
     * 幂等导入 receipt（§5、§7）。
     * @returns {Promise<{imported: boolean, duplicate?: boolean, conflict?: boolean, task: object}>}
     */
    importReceipt({ identity, handle, digest, importedAt, patch }) {
      return guarded(() => call('importReceipt', { identity, handle, digest, importedAt, patch }));
    },

    /** 分页清理过期且已确认终态的任务（§5 保留期）。 */
    expireConfirmed({ now, after, afterHandle, limit } = {}) {
      return guarded(() => call('expireConfirmed', { now, after, afterHandle, limit }));
    },

    /** 统计信息（容量与诊断）。 */
    stats() {
      return guarded(() => call('stats', {}));
    },

    /** 健康探测。 */
    probe() {
      return guarded(() => call('probe', {}));
    },
  };
}

module.exports = { createTaskStore };
