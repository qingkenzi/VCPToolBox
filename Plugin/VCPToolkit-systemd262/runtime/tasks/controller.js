'use strict';
/**
 * runtime/tasks/controller.js — 任务控制器（执行手册 §10、C 批规格 §2）。
 *
 * createTaskController({ store, client, reader, clock, ids, policy })
 * 构造无 I/O（只保存依赖，不连 bus、不开库、不启 helper）；全部平台动作在
 * initialize() / run() / awaitTask() / kill() / shutdown() 中发生。
 *
 * 编排顺序（C 批规格 §2.2，单写者 + per-handle 互斥 + CAS）：
 *   校验 → 生成身份 → 缓存 bootId → store.createIntent（提交失败绝不请求 systemd）
 *   → markStartAttempted → 先 client.subscribe 再 client.start → 短任务 receipt 竞态
 *   → 有界等待（D-Bus 事件 + 有等待者时共享有界查询；tick 不产生返回边界）
 *   → receipt/snapshot 归并（reducer + applyEvidence/importReceipt，CAS 重试一次）
 *   → protocol-v1 结果（§2.3/§2.4 合同）。
 *
 * 结果合同要点：
 *  - complete/partialReason 只放 meta；handle 进 task+data；cursor/nextAction/commitState 放 data。
 *  - nextAction 是结构化「照抄执行」唯一来源（§2.3 G3）；已受理即 resubmitAllowed=false（G4）。
 *  - 三个维度分开：任务终结 / 窗口是否读完（partialReason=limit）/ 历史完整性不承诺（§2.4）。
 *  - 活跃任务读到 EOF 保留可续接锚点（EOF ≠ 任务结束）；零进展返回不复用同一 cursor。
 *  - 错误码在返回前完成 §2.7 受控映射（mapControllerError），不把内部码交给归一化抹掉。
 *
 * 取消归因（§2.6）：kill 在内部记录 StopUnit 发送结果（confirmed/uncertain/not_sent）。
 * 仅意图落库而无发送确认时，完整/不完整输出均不得宣称任务 cancelled：state 降为 unknown，
 * termination=requested/unknown，保留原 cause 与日志位置；nextAction 要求交人工。
 * 本次调用被取消与物理任务取消是两个维度，不能由顶层 CANCELLED 推断任务已停止。
 *
 * 依赖注入：
 *  - store   真实 createTaskStore（锁/SQLite/额度在 store 侧，controller 不绕过）。
 *  - client  真实 createSystemdClient（connect/probe/start/inspect/stop/subscribe）。
 *  - reader  真实 createJournalReader（readWindow）；缺失 → DEPENDENCY_UNAVAILABLE。
 *  - clock   () => 毫秒时间源；测试与实机同一语义。
 *  - ids     { handle(), unit(handle), stopRequestId() } 可覆盖；默认由 policy.unitPrefix 派生。
 *  - policy  见 @typedef ControllerPolicy。
 *
 * 公开方法（规格 §2 固定六个，全部 Promise 化）：
 *   initialize() / run(args, ctx) / awaitTask(args, ctx) / kill(args, ctx) /
 *   beginShutdown() / shutdown()
 */

const fs = require('node:fs');
const crypto = require('node:crypto');

const {
  TASK_STATE,
  START_OUTCOME,
  TERMINATION,
  PARTIAL_REASON,
  LIMITS,
  isTerminalFinal,
} = require('./dto.js');
const { buildTransientSpec, toBusProperties } = require('./spec.js');
const { reduceTask } = require('./reducer.js');
const { parseReceiptBytes, identityOf, toEvidence } = require('./receipt.js');
const { encodeCursor, decodeCursor } = require('./cursor.js');
const { validateRequestId, requestFingerprint } = require('./request.js');
const { createCallBudget } = require('../deadline.js');
const { getDbusCallStats, setDbusCounterEnabled } = require('./systemd-dbus.js');
const { createWatchLoop } = require('./watch-loop.js');

/**
 * @typedef {object} ControllerPolicy
 * @property {string} unitPrefix        unit 前缀（本批测试必须为 vcp-g0-；生产由部署注入）
 * @property {string} installId         安装实例 ID（测试用专用值）
 * @property {string} helperPath        绝对路径：C helper 二进制（receipt 写出者）
 * @property {string} helperReceiptDir  绝对路径：receipt 目录
 * @property {string} [cwd]             任务默认 cwd（绝对路径）
 * @property {number} [hostTimeoutMs]   宿主 direct 期限（默认 120000，与 manifest communication.timeout 对齐）
 * @property {number} [reserveMs]       为序列化/清理预留的固定余量（默认 2000）
 * @property {number} [pollIntervalMs]  有等待者时的共享有界查询间隔（默认 300，≥250）
 * @property {number} [stopWaitMs]      kill 后有限等待上限（默认 stopGraceMs+5000）
 * @property {number} [defaultAwaitTimeoutS] 未传 timeout 时的续查建议秒数（默认 30，G1 维持）
 * @property {string} [bootId]          显式 bootId（缺省读 /proc/sys/kernel/random/boot_id）
 * @property {number} [maxConcurrent]   并发额度（透传 store.createIntent，默认 16）
 * @property {number} [maxPendingOperations] 待处理额度（默认 64）
 * @property {number} [stopGraceMs] [runtimeLimitMs] [memoryMaxBytes] [memorySwapMaxBytes] [tasksMax] [cpuPercent]
 * @property {number} [readMaxRecords]  单窗口记录上限（默认 200，helper 上限 1024）
 * @property {string} [cursorSecret]    cursor HMAC secret（与 reader 一致，用于锚点铸造）
 */

function errWith(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function absPath(p, name) {
  if (typeof p !== 'string' || !p.startsWith('/') || p.includes('\0')) {
    throw new TypeError(`createTaskController: policy.${name} must be an absolute path`);
  }
  return p;
}

// 纯逻辑层（错误映射 / 结果构造 / 快照归因）已按职责拆至 runtime/tasks/results.js（stage5）。
// 本文件仅保留编排（run/awaitTask/kill/initialize/shutdown）与依赖注入；对外导出签名不变。
const {
  mapControllerError,
  classifyStartError,
  buildNextAction,
  buildPendingData,
  filterAgentDataSurface,
  exitFactsFor,
  terminalOutcome,
  buildCancelledResult,
  buildErrorResult,
  invocationToHex,
  snapshotEvidenceFromUnit,
  demoteCancelled,
  cgroupPopulated,
  cgroupCpuUsageMs,
  isTransientInspectError,
  DEFAULTS,
  SIGNAL_BY_NUMBER,
  isPlainObject,
} = require('./results.js');

// ────────────────────────────── 控制器 ──────────────────────────────

/**
 * 构造任务控制器（无 I/O）。
 * @param {object} options
 * @param {object} options.store   createTaskStore 实例（open 前可用）
 * @param {object} options.client  createSystemdClient 实例
 * @param {object} options.reader  createJournalReader 实例（含真实 sd-journal backend）
 * @param {Function} [options.clock]
 * @param {object} [options.ids]
 * @param {ControllerPolicy} options.policy
 */
function createTaskController({ store, client, reader, clock, monotoncNowSelf, monotonicNow: monotonicNowOpt, ids, policy, cgroupRoot: cgroupRootOpt } = {}) {
  if (!isPlainObject(policy)) throw new TypeError('createTaskController: policy required');
  const unitPrefix = typeof policy.unitPrefix === 'string' && /^[A-Za-z0-9_.:-]+$/.test(policy.unitPrefix)
    ? policy.unitPrefix
    : (() => { throw new TypeError('createTaskController: policy.unitPrefix required (tests: vcp-g0-)'); })();
  if (typeof policy.installId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(policy.installId)) {
    throw new TypeError('createTaskController: policy.installId required (受控字符集)');
  }
  absPath(policy.helperPath, 'helperPath');
  absPath(policy.helperReceiptDir, 'helperReceiptDir');
  if (!store || typeof store.open !== 'function') throw new TypeError('createTaskController: real store required');
  if (!client || typeof client.start !== 'function') throw new TypeError('createTaskController: real client required');
  if (!reader || typeof reader.readWindow !== 'function') throw new TypeError('createTaskController: real reader required');

  const now = typeof clock === 'function' ? clock : () => Date.now();
  // DR-01：等待/期限一律用单调时钟，与墙钟（now，仅用于账本时间戳）严格分离。
  // 默认 performance.now；测试可注入 monotonicNow 精确控时。绝不与 wall clock 混比。
  const monotonicNow = typeof monotonicNowOpt === 'function'
    ? monotonicNowOpt
    : (() => {
      if (typeof performance !== 'undefined' && typeof performance.now === 'function') return performance.now.bind(performance);
      return () => Number(process.hrtime.bigint() / 1000000n);
    })();
  // B-5（2026-10-10）：cgroup 回收证据的读取根（测试可注入临时目录；默认真实 cgroupfs）。
  const cgroupRoot = (typeof cgroupRootOpt === 'string' && cgroupRootOpt.length > 0)
    ? cgroupRootOpt.replace(/\/+$/, '')
    : '/sys/fs/cgroup';
  const hostTimeoutMs = positive(policy.hostTimeoutMs, DEFAULTS.hostTimeoutMs);
  const reserveMs = positive(policy.reserveMs, DEFAULTS.reserveMs);
  const pollIntervalMs = Math.max(250, positive(policy.pollIntervalMs, DEFAULTS.pollIntervalMs));
  const stopWaitMs = positive(policy.stopWaitMs, (policy.stopGraceMs || LIMITS.DEFAULT_STOP_GRACE_MS) + 5000);
  const defaultAwaitTimeoutS = positive(policy.defaultAwaitTimeoutS, DEFAULTS.defaultAwaitTimeoutS);
  const maxAwaitTimeoutS = Math.min(90, Math.max(defaultAwaitTimeoutS, Math.floor((hostTimeoutMs - reserveMs) / 1000) - 20));
  const emptyTimeoutStreak = new Map();
  const readLimits = {
    maxRecords: Math.min(1024, positive(policy.readMaxRecords, DEFAULTS.readMaxRecords)),
    maxBytes: positive(policy.readMaxBytes, DEFAULTS.readMaxBytes),
    maxMessageBytes: 64 * 1024,
  };
  const reservation = {
    maxConcurrent: Number.isInteger(policy.maxConcurrent) ? policy.maxConcurrent : LIMITS.DEFAULT_MAX_CONCURRENT,
    maxPendingOperations: Number.isInteger(policy.maxPendingOperations) ? policy.maxPendingOperations : LIMITS.DEFAULT_MAX_PENDING_OPERATIONS,
  };
  const idGen = {
    handle: (ids && typeof ids.handle === 'function')
      ? ids.handle
      : () => `sh-${crypto.randomUUID()}`,
    unit: (ids && typeof ids.unit === 'function')
      ? ids.unit
      : (handle) => `${unitPrefix}${handle.replace(/^sh-/, '')}.service`,
    stopRequestId: (ids && typeof ids.stopRequestId === 'function')
      ? ids.stopRequestId
      : () => `sr-${crypto.randomUUID()}`,
  };

  // ── D 批 §3.2：client 方法调用数埋点（controller 是 client 唯一调用方）──
  // 只读计数，挂内存态；**不进协议结果、不进模型可见输出**（规格 §3.2 / §4.1）。
  // 阶段：init（initialize 至 ready）/ run（业务调用）/ cleanup（终态清理链）。
  // 明示：方法调用数 ≠ D-Bus 总线请求数（一次 inspect 内部发多条 Properties.Get）。
  const clientCalls = { byMethod: {}, byPhase: {}, total: 0 };
  let callPhase = 'init';
  // 必须与 client 的真实方法集一致：initialize() 的 connect/probe 也会经计数层
  const CLIENT_METHODS = ['connect', 'probe', 'start', 'stop', 'inspect', 'subscribe', 'resetFailed', 'disconnect', 'snapshot'];
  const countedClient = new Proxy(client, {
    get(target, prop, recv) {
      const val = Reflect.get(target, prop, recv);
      if (typeof prop !== 'string' || typeof val !== 'function') return val;
      if (!CLIENT_METHODS.includes(prop)) return val.bind(target);
      return (...args) => {
        clientCalls.total += 1;
        clientCalls.byMethod[prop] = (clientCalls.byMethod[prop] || 0) + 1;
        clientCalls.byPhase[callPhase] = (clientCalls.byPhase[callPhase] || 0) + 1;
        return val.apply(target, args);
      };
    },
  });
  const setPhase = (p) => { callPhase = p; };
  client = countedClient; // 后续所有 client.* 均经计数层（含 initialize 的 connect/probe）

  // D 批 §3.2 补测：D-Bus **真实总线请求数**（与上「方法调用数」区分）。
  // 计数在 systemd-dbus.js 发送边界，controller 只是开关 + 读数口。
  // 仅证据/基准场景显式打开（enabled 由 policy.dbusCallCounter 控制，默认关）。
  if (policy.dbusCallCounter === true) setDbusCounterEnabled(true);

  // ── 生命周期状态 ──
  let initPromise = null;
  let initError = null;
  let ready = false;
  let bootId = null;
  let closing = false;
  let beginShutdownPromise = null;
  let shutdownPromise = null;
  let activeCalls = 0;
  let drainResolve = null;
  /** 本实例已确认发送成功的 handle（§2.6 归因：仅本实例可证明 StopUnit 已发）。 */
  const confirmedStops = new Set();
  const recoveryReport = { imported: [], duplicates: [], conflicts: [], deviations: [] };
  // §4.6：仅在 recover() 期间累积 recoveryReport —— 正常期 reconcile 的偏差不搭便车，
  // 否则常驻服务长时间运行会让该数组单调增长（内存泄漏）。
  let recovering = false;

  // ── R06：自主观察泵（构造零 IO；recover 可登记，initialize 成功后 start） ──
  // observe 走私有 reconcileCore，**不得**再调用 requestObservation（防等待自身死锁）。
  // subscribe 由控制器注入，归观察泵释放。
  let watchLoop = null;
  function observeHandle(handle) {
    // 与前台 reconcile 共用同一 per-handle 锁，保留单写者串行；不调用 requestObservation（防自等待）。
    return withHandleLock(handle, () => reconcileCore(handle));
  }
  function subscribeForWatch(handle, { onEvent } = {}) {
    let rowRef = null;
    const p = (async () => {
      rowRef = await getRow(handle);
      if (!rowRef) return null;
      return client.subscribe({
        unit: rowRef.unit, handle: rowRef.handle, installId: rowRef.install_id, bootId: rowRef.boot_id,
      }, () => { wakeAll(); if (typeof onEvent === 'function') onEvent(); });
    })();
    // 同步返回 unsubscribe 包装（内部等订阅建立后释放）
    return () => { p.then((u) => { if (typeof u === 'function') u(); }).catch(() => {}); };
  }
  watchLoop = createWatchLoop({
    observe: observeHandle,
    subscribe: subscribeForWatch,
    maxPending: Number.isInteger(policy.maxPendingObservations) ? policy.maxPendingObservations : 64,
    onFault: (f) => {
      // 诊断唯一出口：stderr；不进协议结果
      try { process.stderr.write(`[vcp-watch] ${f.kind}${f.handle ? ` ${f.handle}` : ''}${f.error ? `: ${f.error}` : ''}\n`); } catch { /* ignore */ }
    },
  });

  // ── D-① 机制 A：failed unit 常态清理（生命周期驱动，非调用驱动）──
  // 推进主体是 controller 生命周期：run 返回 background / 前台超时 / 等待取消之后，
  // 即使模型不再发起任何工具调用，也继续推进「终态确认 → 收据导入 → settle → reset」。
  // 约束：仅本实例 LIFECYCLE_OWNED 的 handle；同 handle 至多一条在途（去重）；
  // 总预算有界；Timer 一律 unref()；beginShutdown() 后可取消；shutdown() 前排空或登记。
  const CLEANUP_MAX_ATTEMPTS = 3;          // 每 handle 至多重试次数（含 settle 有界等待）
  const CLEANUP_SETTLE_DELAY_MS = 150;     // settle 观察窗：等 ExecStopPost 落 unit 失败态
  const CLEANUP_TICK_MS = 250;             // 队列推进节拍
  const cleanupQueue = new Map();          // handle -> { attempts, row, timer }
  let cleanupTimer = null;
  let cleanupCancelled = false;
  const cleanupStats = { attempted: 0, reset: 0, failed: 0, skipped: 0 };

  // ── W2（Nova 改进 2026-10-09）：任务记录到期清扫（协议 §7「保留到清理期限」+ §13「资源到期清理」）──
  // 现状缺陷：store.expireConfirmed 早已实现并导出，但生命周期内无任何触发点 → 7 天 TTL 从不生效。
  // 本清扫为生命周期驱动：initialize 后启动（unref 计时器），beginShutdown 停止；
  // 分页删除“已确认终态且过期”的任务行；失败不上浮（诊断走 stderr）。
  const EXPIRY_SWEEP_INTERVAL_MS = Number.isInteger(policy.expirySweepIntervalMs) && policy.expirySweepIntervalMs > 0
    ? policy.expirySweepIntervalMs
    : 60 * 60 * 1000;
  const EXPIRY_SWEEP_PAGE = 200;
  const EXPIRY_SWEEP_MAX_PAGES = 8;
  let expiryTimer = null;

  function scheduleExpirySweep() {
    if (expiryTimer || closing) return;
    expiryTimer = setTimeout(() => { expiryTimer = null; void runExpirySweep(); }, EXPIRY_SWEEP_INTERVAL_MS);
    if (typeof expiryTimer.unref === 'function') expiryTimer.unref();
  }

  async function runExpirySweep() {
    if (closing) return;
    try {
      for (let i = 0; i < EXPIRY_SWEEP_MAX_PAGES; i += 1) {
        const res = await store.expireConfirmed({ now: Date.now(), after: -1, afterHandle: '', limit: EXPIRY_SWEEP_PAGE });
        const removed = res && Number.isInteger(res.removed) ? res.removed : 0;
        // W2：物理清理对应 receipt 文件（DB 行已删；文件为已确认终态的取证副本，安全删除）。
        // best-effort：不存在/权限问题不上浮（孤儿文件不影响正确性，幂等）。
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
  const DEDUP_CAP = 4096;
  // DR-02：记录已经完成收尾的 handle，避免重复终态观察反复入队清理（有界）。
  const cleanupSettled = makeBoundedSet(DEDUP_CAP);
  // DR-02：是否已对某 handle 做过“终态后停止观察”，避免重复 stopWatching（有界）。
  const watchFinalized = makeBoundedSet(DEDUP_CAP);

  /** 仅清理本 controller 生命周期内创建、且终态已确认的 unit（§1.2 限定）。 */
  /**
   * §4.4「幂等 = 成功」的判定：ResetFailedUnit 的目标 unit 已被 systemd GC /
   * 从未加载时，D-Bus 回 org.freedesktop.systemd1.NoSuchUnit，dbus-next 侧表现
   * 为 Error 携带 NoSuchUnit / 'not loaded'。清理目标本就不存在 ⇒ 无需动作，
   * 应归入 reset 成功，而非 failed（历史实现把这条每天刷 150+ 次 stderr）。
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
  function cleanupEligible(row) {
    if (!row || typeof row.handle !== 'string') return false;
    // 只对本 plugin 前缀 unit 生效（§1.4 不误伤）
    if (typeof row.unit !== 'string' || !row.unit.startsWith(unitPrefix)) return false;
    if (!isTerminalFinal(row.state)) return false;
    // §4.4：清理 = 幂等的 reset-failed（unit 已 GC/inactive/非 failed 时 systemd 侧亦视为成功），
    // 不删任务行、不删文件。能到达终态的路径均已做过身份匹配（receipt 或 同身份 snapshot），
    // 故此处**不**要求 receipt_digest——直接要求它会把 snapshot 终态路径的清理永久堵死。
    return true;
  }

  function scheduleCleanupTick() {
    if (cleanupTimer || cleanupCancelled) return;
    cleanupTimer = setTimeout(() => { cleanupTimer = null; void runCleanupQueue(); }, CLEANUP_TICK_MS);
    if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();
  }

  /**
   * 入队一个待清理 handle（终态确认后调用）。去重：同 handle 已有在途则不重复入队。
   * DR-02：已完成收尾的 handle 不再重复入队（否则终态任务会持续重复 reset）。
   * 失败不上浮：本函数不抛、不写协议结果、不改任务返回。
   */
  function enqueueCleanup(row) {
    if (cleanupCancelled || !cleanupEligible(row)) return;
    if (cleanupSettled.has(row.handle)) return; // 已完成收尾，不再重复
    if (cleanupQueue.has(row.handle)) return;   // 同 handle 至多一条在途（去重）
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
      // 终态任务不再需要活跃观察（继续注册会持续消耗查询/订阅/清理资源）。
      try { if (watchLoop && typeof watchLoop.stopWatching === 'function') watchLoop.stopWatching(row.handle); } catch { /* 诊断不阻断 */ }
    }
    enqueueCleanup(row);
  }

  /** 推进队首一条；失败有界重试，超限即放弃并计数（不静默、不上浮）。 */
  async function runCleanupQueue() {
    if (cleanupCancelled || cleanupQueue.size === 0) return;
    setPhase('cleanup');              // D 批 §3.2：清理链阶段计费
    const [handle, entry] = cleanupQueue.entries().next().value;
    cleanupQueue.delete(handle);   // 取出即出队，避免长占
    const row = entry.row;
    entry.attempts += 1;
    // DR-02：已收尾则直接结束（防同一 handle 被重复排入）。
    if (cleanupSettled.has(handle)) {
      if (cleanupQueue.size > 0) scheduleCleanupTick();
      return;
    }
    try {
      cleanupStats.attempted += 1;
      // settle：确认 unit 已落 failed/inactive（ExecStopPost 结束后 failed 态才置位）
      let settled = false;
      for (let i = 0; i < 2 && !settled; i += 1) {
        try {
          const snap = await client.inspect({ unit: row.unit, handle: row.handle, installId: row.install_id, bootId: row.boot_id });
          if (snap && (snap.activeState === 'failed' || snap.activeState === 'inactive')) settled = true;
        } catch (inspectErr) {
          // A①：传输层瞬态故障不得误判为「unit 已消失」，交由外层走有界重试。
          if (isTransientInspectError(inspectErr)) throw inspectErr;
          /* unit 已 GC / 非瞬态不可读：视为已无需清理（幂等），不再重试 */
          settled = true;
        }
        if (!settled) await new Promise((r) => { const t = setTimeout(r, CLEANUP_SETTLE_DELAY_MS); if (t.unref) t.unref(); });
      }
      await client.resetFailed({ unit: row.unit, handle: row.handle, installId: row.install_id, bootId: row.boot_id });
      cleanupStats.reset += 1;
      cleanupSettled.add(handle); // DR-02：确认收尾完成，不再重复
    } catch (e) {
      // 幂等容错：unit 已 GC / 已 inactive / 非 failed → 不报错、不重试风暴
      if (isIdempotentResetMiss(e)) {
        // §4.4 兑现：目标 unit 已不存在 = 无需清理 = 成功。
        cleanupStats.reset += 1;
        cleanupSettled.add(handle);
      } else if (entry.attempts < CLEANUP_MAX_ATTEMPTS) {
        cleanupQueue.set(handle, entry);   // 有界重试（次数上限内）
      } else {
        cleanupSettled.add(handle);        // DR-02：重试耗尽即终止，不再持续重复清理
        cleanupStats.failed += 1;
        // 诊断唯一出口：宿主机 stderr（不进协议结果、不进模型可见输出）
        try {
          process.stderr.write(`[vcp-cleanup] reset-failed failed for ${row.unit}: ${e && e.code ? e.code : ''} ${e && e.message ? e.message : e}\n`);
        } catch { /* 诊断失败不得反向影响 */ }
      }
    }
    if (cleanupQueue.size > 0) scheduleCleanupTick();
  }

  // ── 等待基础设施（§0.4-4：D-Bus 事件 + 有等待者时共享有界查询；tick 不产生返回边界）──
  const wakeSet = new Set();
  let tickTimer = null;
  let waiters = 0;
  let waitTicksTotal = 0; // n_wait 埋点（机械轮数，内部事件等待不计）

  function wakeAll() {
    const rs = [...wakeSet];
    wakeSet.clear();
    for (const r of rs) r();
  }
  function nextWake() {
    return new Promise((resolve) => { wakeSet.add(resolve); });
  }
  function enterWait() {
    if (waiters++ === 0) {
      tickTimer = setInterval(() => { waitTicksTotal += 1; wakeAll(); }, pollIntervalMs);
      if (typeof tickTimer.unref === 'function') tickTimer.unref();
    }
  }
  function exitWait() {
    if (--waiters === 0 && tickTimer) { clearInterval(tickTimer); tickTimer = null; }
  }

  // ── per-handle 单写者互斥（读—归并—写 串行化；等待睡眠不持锁）──
  const handleChains = new Map();
  async function withHandleLock(handle, fn) {
    const prev = handleChains.get(handle) || Promise.resolve();
    let release = null;
    const cur = new Promise((resolve) => { release = resolve; });
    const tail = prev.then(() => cur, () => cur);
    handleChains.set(handle, tail);
    try { await prev; } catch { /* 前驱失败不阻断 */ }
    try {
      return await fn();
    } finally {
      release();
      // 尾链自清（无后继时移除，避免 map 泄漏）
      Promise.resolve(tail).then(() => {
        if (handleChains.get(handle) === tail) handleChains.delete(handle);
      }, () => {});
    }
  }

  /** store.getTask 返回 {task}，统一解包为裸行（null=未登记）。 */
  async function getRow(handle) {
    const r = await store.getTask(handle);
    return (r && r.task) || null;
  }

  /** CAS 写入：遇 REVISION_CONFLICT → 重读、重跑、重试一次（§2.2 单写者约束）。 */
  async function casWrite(handle, producePatch, commit) {
    let row = await getRow(handle);
    if (!row) throw errWith('NOT_FOUND', `unknown handle ${handle}`);
    for (let attempt = 0; attempt < 2; attempt++) {
      const patch = producePatch(row);
      if (!patch || Object.keys(patch).length === 0) return { changed: false, task: row };
      try {
        const res = await commit(handle, patch, row.revision);
        return res || { changed: true, task: (await getRow(handle)) };
      } catch (e) {
        if (e && e.code === 'REVISION_CONFLICT' && attempt === 0) {
          row = await getRow(handle);
          if (!row) throw errWith('NOT_FOUND', `unknown handle ${handle}`);
          continue;
        }
        throw e;
      }
    }
    throw errWith('REVISION_CONFLICT', `revision conflict persisted for ${handle}`);
  }

  function positive(v, dflt) {
    return Number.isSafeInteger(v) && v > 0 ? v : dflt;
  }

  function receiptPath(handle) {
    return `${policy.helperReceiptDir}/${handle}.receipt.json`;
  }

  /**
   * DR-01 统一等待期限（单调时钟域）：min(当前单调时刻 + 请求等待窗口, softDeadline)。
   * soft 已由 createCallBudget 扣过 reserve，此处不得再次扣，避免双重扣减。
   * 无 budget（内部/测试）时只受请求等待窗口约束。
   */
  function waitDeadline(waitMs, budget) {
    const soft = budget && Number.isFinite(budget.softDeadlineMonotonicMs)
      ? budget.softDeadlineMonotonicMs
      : Infinity;
    return Math.min(monotonicNow() + Math.max(0, waitMs), soft);
  }

  // ───────────────────── receipt / snapshot 归并 ─────────────────────

  /**
   * 尝试读取并幂等导入 receipt 文件（真实 fs；原子发布，不存在/解析失败 → 本 tick 跳过）。
   * @returns {Promise<object|null>} 新行
   */
  async function tryImportReceipt(row) {
    const p = receiptPath(row.handle);
    let buf;
    try {
      buf = await fs.promises.readFile(p);
    } catch {
      return null;
    }
    let parsed;
    try {
      parsed = parseReceiptBytes(buf);
    } catch (e) {
      // 损坏/未完整：不导入、不猜；同身份冲突在 importReceipt 内部裁决
      recoveryReport.deviations.push({ handle: row.handle, kind: 'receipt_parse_failed', detail: String(e && e.message) });
      return null;
    }
    const r = parsed.receipt;
    if (r.handle !== row.handle || r.installId !== policy.installId) {
      recoveryReport.deviations.push({ handle: row.handle, kind: 'receipt_identity_mismatch', detail: `${r.handle}/${r.installId}` });
      return null;
    }
    const evidence = toEvidence(r, { receiptDigest: parsed.digest });
    const isOldBoot = typeof r.bootId === 'string' && r.bootId !== row.boot_id;
    const patch = reduceTask(row, isOldBoot
      ? { kind: 'boot_change', oldBootReceipt: { ...evidence, bootId: r.bootId } }
      : evidence);
    const res = await store.importReceipt({
      identity: identityOf(r),
      handle: row.handle,
      digest: parsed.digest,
      importedAt: now(),
      patch,
    });
    if (res && res.conflict) {
      recoveryReport.conflicts.push({
        handle: row.handle,
        existingDigest: res.existingDigest,
        incomingDigest: res.incomingDigest,
      });
      return res.task || row;
    }
    if (res && res.imported) {
      recoveryReport.imported.push({ handle: row.handle, digest: parsed.digest, state: res.task && res.task.state });
    } else if (res && res.duplicate) {
      recoveryReport.duplicates.push({ handle: row.handle });
    }
    return res && res.task ? res.task : row;
  }

  /**
   * 单次对账（持 handle 锁）
   */
  async function reconcile(handle, deadlineMonotonicMs) {
    return withHandleLock(handle, () => reconcileCore(handle, deadlineMonotonicMs));
  }

  /** no-progress 固定元组 JSON（R06-12）：排除 revision/时间/nonce。 */
  function progressKeyOf(row) {
    return JSON.stringify([
      row.state, row.systemd_invocation_id, row.receipt_digest, row.start_outcome,
      row.termination, row.stop_dispatch_state, row.service_result, row.exit_kind, row.exit_status,
    ]);
  }

  /**
   * 对账核心（不持锁；watch-loop 的 observe 直接调用，防止重入自身请求观察）。
   * 恢复期间不发任何 Start/Stop（只读 + 归并）。
   */
  async function reconcileCore(handle, deadlineMonotonicMs) {
    let row = await getRow(handle);
    if (!row) throw errWith('NOT_FOUND', `unknown handle ${handle}`);
    if (isTerminalFinal(row.state)) {
      finalizeTerminal(row);
      return row;
    }

    // 1) receipt（权威结束事实）——导入前检查身份（R06）
    const afterReceipt = await tryImportReceipt(row);
    if (afterReceipt) row = afterReceipt;
    if (isTerminalFinal(row.state)) {
      await trackProgress(row);
      finalizeTerminal(row);
      return row;
    }

    // 2) 同 boot：inspect 补 invocation / 终结兜底快照
    if (row.boot_id === bootId) {
      let snap = null;
      try {
        snap = await client.inspect({
          unit: row.unit, handle: row.handle, installId: row.install_id, bootId: row.boot_id,
        }, undefined, { deadlineMonotonicMs });
      } catch {
        snap = null;
      }
      if (snap) {
        const inv = invocationToHex(snap.invocationId);
        // R06：身份不可改绑。已有不同非空值 → 不写回、不接收退出结果，标 identity_mismatch。
        if (inv && row.systemd_invocation_id && row.systemd_invocation_id !== inv) {
          if (recovering) recoveryReport.deviations.push({ handle, kind: 'identity_mismatch', expected: row.systemd_invocation_id, observed: inv });
          try {
            const res = await casWrite(handle, (cur) => (isTerminalFinal(cur.state) ? {} : {
              state: TASK_STATE.UNKNOWN, cause: 'identity_mismatch', uncertainty_reason: 'identity_mismatch', recovery_stalled: true,
            }), (h, patch, rev) => store.applyEvidence(h, patch, { expectedRevision: rev }));
            row = res.task;
          } catch { /* keep */ }
          return row;
        }
        if (inv && !row.systemd_invocation_id) {
          try {
            const res = await casWrite(handle, () => ({ systemd_invocation_id: inv }), (h, patch, rev) =>
              store.applyEvidence(h, patch, { expectedRevision: rev }));
            row = res.task;
          } catch { /* 存储暂不可用：下个 tick 重试 */ }
        }
        const ev = snapshotEvidenceFromUnit(row, snap);
        if (ev) {
          try {
            const res = await casWrite(handle, (cur) => reduceTask(cur, ev), (h, patch, rev) =>
              store.applyEvidence(h, patch, { expectedRevision: rev }));
            row = res.task;
          } catch { /* 归并失败不吞事实：行保持原状 */ }
        }
      }
    }
    row = await trackProgress(row);
    finalizeTerminal(row);
    return row;
  }

  /**
   * R06-12：unknown 连续无事实进展计数（固定元组）。真实新事实清零；
   * 连续 3 次无进展 → recovery_stalled=true。不改 unknown 为成功/失败。
   */
  async function trackProgress(row) {
    if (row.state !== TASK_STATE.UNKNOWN) return row;
    const key = progressKeyOf(row);
    const changed = row.recovery_progress_key !== key;
    const prev = Number.isInteger(row.recovery_no_progress) ? row.recovery_no_progress : 0;
    const nextCount = changed ? 0 : prev + 1;
    const stalled = nextCount >= 3;
    if (changed || nextCount !== prev || (stalled !== !!row.recovery_stalled)) {
      try {
        const res = await casWrite(row.handle, () => ({
          recovery_progress_key: key,
          recovery_no_progress: nextCount,
          ...(stalled ? { recovery_stalled: true } : {}),
        }), (h, patch, rev) => store.applyEvidence(h, patch, { expectedRevision: rev }));
        return res.task || row;
      } catch { /* 存储暂不可用：下 tick 重试 */ }
    }
    return row;
  }

  // ───────────────────── 日志窗口与锚点（§2.4） ─────────────────────

  function identityForRow(row) {
    return {
      installId: row.install_id,
      bootId: row.boot_id,
      unit: row.unit,
      systemdInvocationId: row.systemd_invocation_id || null,
      handle: row.handle,
    };
  }

  /**
   * 读取输出窗口。返回 { output, cursor, limited, encoding, error? }。
   * 错误码（LOG_UNAVAILABLE/CURSOR_EXPIRED/INVALID_CURSOR…）以 error 形式抛给调用方按 §2.7 映射。
   */
  async function readOutputWindow(row, requestCursor, tailLines = null) {
    const identity = identityForRow(row);
    if (!identity.systemdInvocationId) {
      // invocation 未观测到：不能按 unit 猜日志 → 空窗口；零进展锚点仍按 §2.4 重铸 n+1
      return {
        output: '', cursor: computeAnchor(row, requestCursor, { records: [], nextCursor: null }),
        limited: false, complete: false, headSkipped: false, encoding: 'none', records: 0, invocationPending: true,
      };
    }
    const checkRes = (res) => {
      switch (res.code) {
        case 'OK':
        case 'OK_LIMIT':
        case 'OK_END':
          return;
        case 'EXTERNAL_CANCEL':
          throw errWith('ABORTED', 'read cancelled');
        default:
          throw errWith(
            res.code === 'MISSING_INVOCATION' || res.code === 'INCONSISTENT_END' ? 'LOG_UNAVAILABLE' : res.code,
            `journal read: ${res.code}${res.reason ? ` (${res.reason})` : ''}`,
          );
      }
    };
    if (Number.isSafeInteger(tailLines) && tailLines > 0) {
      const scanLimits = {
        maxRecords: 1024,
        maxBytes: LIMITS.DEFAULT_JOURNAL_READ_MAX_BYTES,
        maxMessageBytes: readLimits.maxMessageBytes,
      };
      const MAX_TAIL_SCAN_PAGES = 32;
      const tailBuf = [];
      let headSkipped = false;
      let cur = null;
      let lastRes = null;
      for (let page = 0; page < MAX_TAIL_SCAN_PAGES; page += 1) {
        const res = await reader.readWindow(identity, cur, scanLimits);
        checkRes(res);
        lastRes = res;
        for (const rec of (res.records || [])) {
          const b = rec.message instanceof Buffer ? rec.message : Buffer.from(String(rec.message ?? ''), 'utf8');
          if (b.length === 0) continue;
          tailBuf.push({ ...rec, message: b });
          if (tailBuf.length > tailLines) {
            tailBuf.shift();
            headSkipped = true;
          }
        }
        if (res.complete === true || !res.nextCursor) break;
        cur = res.nextCursor;
      }
      // 受单页字节上限约束，从尾部保留最新记录
      let keptBytes = 0;
      let startIdx = tailBuf.length;
      for (let i = tailBuf.length - 1; i >= 0; i -= 1) {
        const need = tailBuf[i].message.length + 1;
        if (startIdx < tailBuf.length && keptBytes + need > readLimits.maxBytes) {
          headSkipped = true;
          break;
        }
        keptBytes += need;
        startIdx = i;
      }
      const kept = tailBuf.slice(startIdx);
      const eofTerminal = lastRes && lastRes.complete === true && isTerminalFinal(row.state);
      const bufs = [];
      let nonUtf8 = false;
      for (let ri = 0; ri < kept.length; ri += 1) {
        const rec = kept[ri];
        let b = rec.message;
        if (kept.length === 1 && b.length > readLimits.maxBytes) {
          let cutOff = b.length - readLimits.maxBytes;
          while (cutOff < b.length && (b[cutOff] & 0xc0) === 0x80) cutOff += 1;
          b = b.subarray(cutOff);
          headSkipped = true;
        }
        if (rec.encoding === 'non-utf8') nonUtf8 = true;
        bufs.push(b);
        const isLast = ri === kept.length - 1;
        if (!rec.cut && !(isLast && eofTerminal)) bufs.push(Buffer.from('\n'));
      }
      const output = Buffer.concat(bufs).toString('utf8');
      const anchorRes = lastRes || { records: [], nextCursor: null, complete: true };
      const anchor = computeAnchor(row, null, anchorRes);
      const eofReached = Boolean(lastRes && lastRes.complete === true);
      return {
        output,
        cursor: anchor,
        limited: !eofReached || headSkipped,
        complete: eofReached && !headSkipped,
        eofReached,
        headSkipped,
        encoding: nonUtf8 ? 'non-utf8' : (bufs.length ? 'utf8' : 'none'),
        records: kept.length,
        invocationPending: false,
      };
    }
    const res = await reader.readWindow(identity, requestCursor ?? null, readLimits);
    checkRes(res);
    const recs = res.records || [];
    // 窗口已读尽（endOfLog）且任务已终态：末记录不再回补 '\n'——
    // 无法从冻结 helper（无 line_break 字段）区分 echo/printf，取“不给终态输出追加字节”，
    // 其余情况（活跃任务 EOF / limit 截断）必须回补，否则跨窗口/跨记录会撞行。
    const eofTerminal = res.complete === true && isTerminalFinal(row.state);
    const bufs = [];
    let nonUtf8 = false;
    let deliveredRecords = 0;
    for (let ri = 0; ri < recs.length; ri += 1) {
      const rec = recs[ri];
      const b = rec.message instanceof Buffer ? rec.message : Buffer.from(String(rec.message ?? ''), 'utf8');
      if (rec.encoding === 'non-utf8') nonUtf8 = true;
      if (b.length === 0) continue;
      deliveredRecords += 1;
      bufs.push(b);
      // journald 对 stdout 记录已剥离尾换行（_LINE_BREAK=eof），原始 MESSAGE 不含分隔符；
      // 在记录边界回补 '\n'（同 journalctl -o cat 呈现）。cut 记录（跨窗口分片）不补，
      // 否则会在一条记录中间插入换行。
      const isLast = ri === recs.length - 1;
      if (!rec.cut && !(isLast && eofTerminal)) bufs.push(Buffer.from('\n'));
    }
    const output = Buffer.concat(bufs).toString('utf8');
    const anchor = computeAnchor(row, requestCursor, res);
    return {
      output,
      cursor: anchor,
      limited: res.partialReason === PARTIAL_REASON.LIMIT,
      complete: res.complete === true, // 窗口读尽（endOfLog 且无预算截断）；不等同任务终结
      headSkipped: false,
      encoding: nonUtf8 ? 'non-utf8' : (bufs.length ? 'utf8' : 'none'),
      records: deliveredRecords,
      ...(res.partialReason === PARTIAL_REASON.LIMIT && Number.isInteger(res.remainingLines) ? { remainingLines: res.remainingLines } : {}),
      ...(res.partialReason === PARTIAL_REASON.LIMIT && Number.isInteger(res.remainingBytes) ? { remainingBytes: res.remainingBytes } : {}),
      invocationPending: false,
    };
  }

  /**
   * 锚点计算（§2.4 不变式 2/3）：
   *  - reader 给出 nextCursor → 用它（已交付前缀的推进）；
   *  - 活跃任务 EOF（nextCursor=null）→ 铸造稳定锚点（末记录 + 完整长度 / 同 jc + n+1），
   *    禁止返回 null 诱导从头部重读；
   *  - 活跃任务零记录 → 复用请求 cursor（不递增 nonce，避免制造假进展）；
   *  - 已终结**且可靠读尽**（且无请求 cursor）→ null。
   *  - DR-05：已终结但读取失败/取消/预算截断（未可靠读尽）时，不得因“任务终态”就清空位置：
   *    保留原请求 cursor，否则照抄续接会退回头部、重复已交付正文。
   */
  function computeAnchor(row, requestCursor, res) {
    const active = !isTerminalFinal(row.state);
    if (res.nextCursor != null) return res.nextCursor;
    // DR-05：只有确实读过一次窗口且读到 EOF，才能认为“终结且读尽”。
    // reliableEof 缺失时按“非可靠”处理（保守：宁可保留位置也不倒退）。
    // 正常成功路径传入的 res.complete===true 即为可靠读尽；错误/超时路径传入的占位对象不含 complete。
    const reliableEof = res.reliableEof === true || res.complete === true;
    if (!active) {
      if (!reliableEof) {
        // 读取失败/取消/截断：保留原位置（无则 null，不得伪造推进）。
        if (requestCursor) return requestCursor;
        return null;
      }
      if (requestCursor) return requestCursor; // 终结但调用者仍有位置：继续按位置读，不从头开始
      return null; // 终结且可靠读尽：complete 窗口
    }
    const identity = identityForRow(row);
    const records = res.records || [];
    if (records.length > 0) {
      const last = records[records.length - 1];
      let req = null;
      if (requestCursor) {
        try { req = decodeCursor(requestCursor, { cursorSecret: policy.cursorSecret }); } catch { req = null; }
      }
      const baseOff = (req && req.jc === last.journalCursor) ? req.off : 0;
      const msgLen = (last.message instanceof Buffer ? last.message : Buffer.from(String(last.message ?? ''), 'utf8')).length;
      return encodeCursor({
        h: identity.handle,
        b: identity.bootId,
        i: identity.systemdInvocationId,
        jc: last.journalCursor,
        off: baseOff + msgLen,
        n: (req ? req.n : 0) + 1,
      }, { cursorSecret: policy.cursorSecret });
    }
    if (requestCursor) {
      // R06：零进展时保留原请求 cursor（不递增 nonce 制造假推进）。
      return requestCursor;
    }
    return null; // 无位置可锚定（尚无任何记录）
  }

  // ───────────────────── 有界等待（唯一返回边界） ─────────────────────

  /**
   * 在 deadline 前反复对账，直到终结/到期/取消/关闭。tick 不产生返回边界（§2.4 J1/J2）。
   * @returns {Promise<{row:object, outcome:'terminal'|'timeout'|'aborted'|'closing', ticks:number}>}
   */
  async function boundedWait(handle, deadline, signal) {
    const entryTicks = waitTicksTotal;
    enterWait();
    // P1-5：abort 监听器只注册一次。原实现每轮迭代都 addEventListener 且从不移除——
    // 默认 30s 等待 / 300ms 轮询 ≈ 100 个监听器挂在同一个 signal 上，
    // 会触发 MaxListenersExceededWarning 并持续占用内存。
    let onAbort = null;
    const aborted = (signal && typeof signal.addEventListener === 'function')
      ? new Promise((resolve) => { onAbort = resolve; signal.addEventListener('abort', onAbort, { once: true }); })
      : null;
    try {
      for (;;) {
        let row;
        try {
          row = await reconcile(handle, deadline);
        } catch (e) {
          if (e && e.code === 'NOT_FOUND') throw e;
          row = await getRow(handle).catch(() => null);
          if (!row) throw e;
        }
        if (isTerminalFinal(row.state)) return { row, outcome: 'terminal', ticks: waitTicksTotal - entryTicks };
        if (closing) return { row, outcome: 'closing', ticks: waitTicksTotal - entryTicks };
        if (signal && signal.aborted) return { row, outcome: 'aborted', ticks: waitTicksTotal - entryTicks };
        if (monotonicNow() >= deadline) return { row, outcome: 'timeout', ticks: waitTicksTotal - entryTicks };
        const remaining = Math.max(1, deadline - monotonicNow());
        await Promise.race([
          nextWake(),
          new Promise((resolve) => { const t = setTimeout(resolve, remaining); if (t.unref) t.unref(); }),
          aborted,
        ].filter(Boolean));
      }
    } finally {
      if (onAbort && signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
      exitWait();
    }
  }

  // ───────────────────── 业务结果组装 ─────────────────────

  function awaitArgs(handle, cursor, timeoutS = defaultAwaitTimeoutS) {
    const args = { handle, timeout: timeoutS };
    if (cursor) args.cursor = cursor;
    return args;
  }

  /** commitState（§2.3 data.commitState）：未知提交 / 未提交 / 已接受。 */
  function commitStateOf(row) {
    if (row.start_outcome === START_OUTCOME.UNCERTAIN) return 'unknown';
    if (row.start_outcome === START_OUTCOME.NOT_SENT || !row.start_outcome) return null;
    return 'submitted';
  }

  /**
   * 组装最终结果（终结或未终结）。
   * @param {object} p
   * @param {object} p.row            最新行
   * @param {string|null} p.requestCursor
   * @param {string} p.partialReason  未终结时的 meta.partialReason（timeout/running/unknown/limit…）
   * @param {object} [p.extraData]
   * @param {string} [p.hint]
   */
  /**
   * B-5（2026-10-10）：取该任务 unit 的 cgroup 是否仍有 populate 进程。
   * 证据不可得（inspect 抛错 / 无 ControlGroup 属性 / 读取未知错误）→ null，
   * **不据此降级**（保持既有行为，只把可确证的坏情况拦下）。
   * @returns {Promise<boolean|null>}
   */
  const warnedMissingProps = new Set();
  function warnMissingControlGroup(row, snap) {
    const missing = snap && Array.isArray(snap.missing) ? snap.missing : null;
    if (!missing || missing.length === 0) return; // 无 missing 记录 = 属性本就为空，非故障
    const hit = missing.filter((m) => typeof m === 'string' && m.endsWith('.ControlGroup'));
    if (hit.length === 0) return;
    const key = `${row.unit}|ControlGroup`;
    if (warnedMissingProps.has(key)) return;
    warnedMissingProps.add(key);
    try {
      process.stderr.write(
        `[vcp-inspect] ${row.unit}: ControlGroup 读取失败（${hit.join(', ')}）；`
        + 'B-5 cgroup 回收护栏与 cpuMs 心跳将降级不可用。\n'
      );
    } catch { /* ignore */ }
  }

  async function cgroupStillPopulated(row) {
    let snap = null;
    try {
      snap = await client.inspect({ unit: row.unit, handle: row.handle, installId: row.install_id, bootId: row.boot_id });
    } catch {
      return null;
    }
    if (!snap || typeof snap.controlGroup !== 'string' || snap.controlGroup.length === 0) {
      warnMissingControlGroup(row, snap);
      return null;
    }
    return cgroupPopulated(snap.controlGroup, { root: cgroupRoot });
  }

  async function cgroupCpuMs(row) {
    let snap = null;
    try {
      snap = await client.inspect({ unit: row.unit, handle: row.handle, installId: row.install_id, bootId: row.boot_id });
    } catch {
      return null;
    }
    if (!snap || typeof snap.controlGroup !== 'string' || snap.controlGroup.length === 0) {
      warnMissingControlGroup(row, snap);
      return null;
    }
    return cgroupCpuUsageMs(snap.controlGroup, { root: cgroupRoot });
  }

  async function finalizeResult({ row, requestCursor, tailLines = null, partialReason, extraData = {}, hint = '', budget = null }) {
    let win;
    try {
      // R08：最终日志读取受剩余预算约束（waitRead）；没有剩余预算就直接返回未读完的可恢复结果。
      const doRead = () => readOutputWindow(row, requestCursor, tailLines);
      if (budget && budget.remainingMs() <= 0) {
        win = {
          output: '', cursor: computeAnchor(row, requestCursor, { records: [], nextCursor: null }),
          limited: false, complete: false, encoding: 'unavailable', records: 0, invocationPending: true, readError: 'TIMEOUT',
        };
      } else if (budget) {
        win = await budget.waitRead(doRead);
      } else {
        win = await doRead();
      }
    } catch (e) {
      // 日志通道故障不抹任务状态：降级为空窗口 + 记录原因（错误码只在“必须读日志”时上抛）
      if (e.code === 'INVALID_CURSOR' || e.code === 'CURSOR_EXPIRED') throw e;
      win = {
        output: '', cursor: computeAnchor(row, requestCursor, { records: [], nextCursor: null }),
        limited: false,
        encoding: 'unavailable', records: 0, invocationPending: true, readError: e.code || 'LOG_UNAVAILABLE',
        cancelled: e.code === 'ABORTED',
      };
    }
    // journald stdout 转发竞态兕底：任务已终结且零记录时，短暂等待后重读一次
    // （内部重试，不增加模型往返；输出真正为空时仅多 200ms，不改返回边界）
    if (
      isTerminalFinal(row.state)
      && win.records === 0
      && !win.readError
      && !win.invocationPending
      && !requestCursor
    ) {
      await new Promise((r) => { setTimeout(r, 200); });
      try {
        win = await readOutputWindow(row, null, tailLines);
      } catch (e) {
        if (e.code === 'INVALID_CURSOR' || e.code === 'CURSOR_EXPIRED') throw e;
        win = {
          output: '', cursor: null, limited: false, complete: false,
          encoding: 'unavailable', records: 0, invocationPending: true,
          readError: e.code || 'LOG_UNAVAILABLE',
          cancelled: e.code === 'ABORTED',
        };
      }
    }
    const terminal = isTerminalFinal(row.state);
    const outcome = terminalOutcome(row);
    // 取消归因与输出完整性正交：两个结果出口共用同一确认事实，不能等日志读尽才降级。
    const stopSent = (extraData && extraData.stopUnit)
      || (confirmedStops.has(row.handle) ? 'confirmed' : 'unconfirmed');
    // 日志通道故障 或 终结但身份从未采集 → 不以空输出冒充读尽
    // §4.3：读取被取消（ABORTED）仍属“结果不完整”（readFailed=true）——否则会被误判为
    // “读取完整”而产生空洞成功（succeeded + 空输出）。仅在 **归因文案** 上分流：
    // 取消 ≠ 日志通道故障（前者立即重试、后者待恢复）。
    const readFailed = !!win.readError || (win.invocationPending === true && terminal);
    // 窗口是否读尽 = reader.complete（预算截断 或 helper 自身记录上限均会为 false）
    const windowDone = win.complete !== false;

    if (terminal) {
      emptyTimeoutStreak.delete(row.handle);
    }
    if (!terminal || !windowDone || readFailed) {
      // 未终结 / 终结但窗口未读完（limit=窗口维度）/ 日志通道故障（不以空输出冒充读尽）
      const reason = readFailed ? PARTIAL_REASON.UNKNOWN : (terminal ? PARTIAL_REASON.LIMIT : (partialReason || PARTIAL_REASON.UNKNOWN));
      let nextTimeoutS = defaultAwaitTimeoutS;
      let heartbeatExtra = null;
      if (!terminal && !readFailed && reason === PARTIAL_REASON.TIMEOUT && win.records === 0) {
        const streak = (emptyTimeoutStreak.get(row.handle) || 0) + 1;
        emptyTimeoutStreak.set(row.handle, streak);
        nextTimeoutS = Math.min(maxAwaitTimeoutS, defaultAwaitTimeoutS * Math.min(streak + 1, 3));
        const elapsedSec = Number.isFinite(row.created_at) ? Math.max(0, Math.floor((now() - row.created_at) / 1000)) : null;
        const cpuMs = await cgroupCpuMs(row);
        heartbeatExtra = {
          ...(Number.isInteger(elapsedSec) ? { elapsedSec } : {}),
          ...(Number.isInteger(cpuMs) ? { cpuMs } : {}),
        };
      } else if (!terminal && win.records > 0) {
        emptyTimeoutStreak.delete(row.handle);
      }
      if (readFailed) {
        hint = win.cancelled
          ? '本次读取被取消（任务未受影响）：凭 nextAction.args 立即重试即可。'
          : '日志通道不可用：任务状态仍有效；凭 nextAction.args 续读，通道恢复后可重试。';
      }
      const tailTerminalEof = terminal && !readFailed && Number.isSafeInteger(tailLines) && win.eofReached === true && win.headSkipped === true;
      let nextAction = null;
      if (tailTerminalEof) {
        nextAction = buildNextAction({
          kind: 'none',
          resubmitAllowed: false,
          hint: '已返回尾部输出（头部已跳过）。',
        });
      } else if ((terminal || requestCursor || (win.limited && !Number.isSafeInteger(tailLines))) && win.cursor) {
        // reread = 有已保留未交付内容（limit 截断）/ 已终结但窗口未读完 / 调用者携 cursor 续读；
        // 活跃任务当前窗口已读尽（endOfLog 且无 requestCursor）→ await 轮询（§2.3：等新日志）。
        nextAction = buildNextAction({
          kind: 'reread',
          tool: 'ShellAwait',
          args: { ...awaitArgs(row.handle, win.cursor, nextTimeoutS), cursor: win.cursor },
          resubmitAllowed: false,
          hint: hint || (terminal
            ? '任务已终结，输出尚未读完：带上 nextAction.args 原样续读。'
            : '不要重跑命令：凭 nextAction.args 续读。'),
        });
      }
      if (!nextAction) {
        nextAction = buildNextAction({
          kind: 'await',
          tool: 'ShellAwait',
          args: awaitArgs(row.handle, win.cursor, nextTimeoutS),
          resubmitAllowed: false,
          hint: hint || '不要重跑命令：凭 nextAction.args 续查。',
        });
      }
      const data = buildPendingData({
        handle: row.handle,
        cursor: tailTerminalEof ? null : win.cursor,
        commitState: commitStateOf(row),
        nextAction,
        extra: {
          // DRC：encoding 属内部读取元数据，不进模型面（只留 records 作为“本次交付几条”的定位）。
          records: win.records,
          ...(reason === PARTIAL_REASON.LIMIT && !tailTerminalEof && Number.isInteger(win.remainingLines) ? { remainingLines: win.remainingLines } : {}),
          ...(reason === PARTIAL_REASON.LIMIT && !tailTerminalEof && Number.isInteger(win.remainingBytes) ? { remainingBytes: win.remainingBytes } : {}),
          ...(heartbeatExtra || {}),
          ...exitFactsFor(row),
          ...extraData,
        },
      });
      const result = {
        protocolVersion: 1,
        status: 'success',
        output: win.output,
        data,
        meta: { complete: false, partialReason: reason },
        task: { state: row.state, handle: row.handle, termination: row.termination },
      };
      // DRC：日志通道原始错误码（logUnavailable）属诊断过程，其结论已在 meta.partialReason 与
      // nextAction.hint 中表达 → 不再写入模型面（readError 仍用于上方 readFailed 判定）。
      return outcome.status === 'cancelled' && stopSent !== 'confirmed'
        ? demoteCancelled(result, stopSent, row)
        : result;
    }

    // ── 任务终结且窗口读尽 ──
    const base = {
      protocolVersion: 1,
      output: win.output,
      data: filterAgentDataSurface({
        handle: row.handle,
        cursor: null,
        commitState: commitStateOf(row),
        // records 保留；encoding/waitTicks 属内部机械量；extraData 里的 stopUnit（原始归因）被过滤，kill 保留。
        records: win.records,
        // W1（Nova 改进）：退出码/信号穿透（协议 §4「保留退出码」）—— 决策相关量。
        ...exitFactsFor(row),
        ...extraData,
      }),
      meta: { complete: true },
      task: { state: row.state, handle: row.handle, termination: row.termination },
    };
    if (outcome.status === 'cancelled') {
      // 与不完整输出出口相同的归因闸门：只有停止发送已确认才宣称任务 cancelled。
      if (stopSent === 'confirmed') {
        // B-5：再要一份 cgroup 回收证据——“停止已确认”≠“整棵树已回收”。
        // 仅在**确证仍 populated**时降级；证据不可得（null）不改变既有行为。
        const stillPopulated = await cgroupStillPopulated(row);
        if (stillPopulated === true) {
          return demoteCancelled(base, 'confirmed', row,
            '停止命令已确认，但该 unit 的 cgroup 仍报告 populated=1（进程树未回收完毕）：不得宣称 cancelled，需再等待或运维核对。');
        }
        base.status = 'cancelled';
        // 结构化终止原因（与文案同源）：exit-code / signal / core-dump / timeout / unknown
        base.data.cause = row.cause || PARTIAL_REASON.UNKNOWN;
        base.error = { code: 'CANCELLED', message: `任务已终止（state=cancelled, cause=${row.cause || 'cancelled'}）`, retryable: false };
        return base;
      }
      return demoteCancelled(base, stopSent, row);
    }
    if (outcome.code) {
      base.status = 'error';
      // 结构化终止原因（与文案同源）：exit-code / signal / core-dump / timeout / unknown
      base.data.cause = row.cause || PARTIAL_REASON.UNKNOWN;
      const msg = win.output
        ? `${outcome.code === 'TIMEOUT' ? '任务超过执行期限被终止' : '命令以非零状态结束'}（state=${row.state}${row.cause ? `, cause=${row.cause}` : ''}）；输出见 output。`
        : `命令以非零状态结束（state=${row.state}${row.cause ? `, cause=${row.cause}` : ''}），无输出。`;
      base.error = { code: outcome.code, message: win.output ? `${msg}\n${truncate(win.output, 8192)}` : msg, retryable: false };
      return base;
    }
    base.status = 'success';
    // 此出口仅对应 succeeded；兼容旧账本残留的 unknown，不在读取时改写历史行。
    base.data.cause = null;
    return base;
  }

  function truncate(s, n) {
    if (typeof s !== 'string') return '';
    if (s.length <= n) return s;
    // 不切断代理对（emoji / 生僻字）：截点落在高代理时回退一位。
    let end = n;
    const code = s.charCodeAt(end - 1);
    if (code >= 0xD800 && code <= 0xDBFF) end -= 1;
    return `${s.slice(0, end)}\n…[truncated]`;
  }

  // §2.6 归因降级为模块级纯函数 demoteCancelled（导出供 controller.test.js 逐字段断言）

  // ───────────────────── 参数校验（controller 侧强类型） ─────────────────────

  // ───────────────────── 参数校验（controller 侧强类型） ─────────────────────

  function validateRunArgs(args) {
    if (!isPlainObject(args)) throw errWith('INVALID_ARGUMENT', 'args must be an object');
    if (typeof args.command !== 'string' || args.command.length === 0) {
      throw errWith('INVALID_ARGUMENT', 'field "command" must be a non-empty string');
    }
    if (Buffer.byteLength(args.command, 'utf8') > 1 << 20) {
      throw errWith('INVALID_ARGUMENT', 'field "command" exceeds 1MiB');
    }
    if (args.cwd !== undefined) {
      if (typeof args.cwd !== 'string' || !args.cwd.startsWith('/') || args.cwd.includes('..')) {
        throw errWith('INVALID_ARGUMENT', 'field "cwd" must be an absolute path without ".."');
      }
    }
    if (args.timeout !== undefined && (!Number.isSafeInteger(args.timeout))) {
      throw errWith('INVALID_ARGUMENT', 'field "timeout" must be an integer number of seconds');
    }
    if (args.background !== undefined && typeof args.background !== 'boolean') {
      throw errWith('INVALID_ARGUMENT', 'field "background" must be a boolean');
    }
  }

  function validateHandleArg(args) {
    if (!isPlainObject(args)) throw errWith('INVALID_ARGUMENT', 'args must be an object');
    const hasHandle = typeof args.handle === 'string' && args.handle.length > 0;
    const hasRequestId = typeof args.requestId === 'string' && args.requestId.length > 0;
    if (args.requestId !== undefined && !hasRequestId) {
      throw errWith('INVALID_ARGUMENT', 'field "requestId" must be a non-empty string');
    }
    // R07：handle 与 requestId 必须且只能提供一个（严格二选一）。
    if (hasHandle === hasRequestId) {
      throw errWith('INVALID_ARGUMENT', 'provide exactly one of "handle" or "requestId"');
    }
    if (args.cursor !== undefined && args.cursor !== null && typeof args.cursor !== 'string') {
      throw errWith('INVALID_ARGUMENT', 'field "cursor" must be a string');
    }
    if (args.timeout !== undefined && !Number.isSafeInteger(args.timeout)) {
      throw errWith('INVALID_ARGUMENT', 'field "timeout" must be an integer number of seconds');
    }
  }

  function validateKillArg(args) {
    if (!isPlainObject(args)) throw errWith('INVALID_ARGUMENT', 'args must be an object');
    if (typeof args.handle !== 'string' || args.handle.length === 0) {
      throw errWith('INVALID_ARGUMENT', 'field "handle" must be a non-empty string');
    }
  }

  // ───────────────────── 生命周期 ─────────────────────

  function readBootId() {
    if (typeof policy.bootId === 'string' && policy.bootId) return policy.bootId;
    return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  }

  /** 恢复对账（§2.2 恢复顺序）：分页导入 receipt → 同 boot 对账 unit → 订阅并补快照。 */
  async function recover() {
    let after = -1;
    let afterHandle = '';
    const pageSize = 100;
    const unresolved = [];
    for (;;) {
      const page = await store.listUnresolved({ after, afterHandle, limit: pageSize });
      const tasks = page.tasks || [];
      if (tasks.length === 0) break;
      for (const t of tasks) unresolved.push(t);
      const last = tasks[tasks.length - 1];
      after = last.created_at;
      afterHandle = last.handle;
      if (tasks.length < pageSize) break;
    }
    for (const row of unresolved) {
      // ① receipt 幂等导入（含旧 boot：凭匹配旧 boot 的 receipt 收敛；否则 unknown）
      try {
        const afterImp = await tryImportReceipt(row);
        if (afterImp && isTerminalFinal(afterImp.state)) continue;
      } catch (e) {
        recoveryReport.deviations.push({ handle: row.handle, kind: 'receipt_import_failed', detail: String(e && e.message) });
      }
      if (isTerminalFinal(row.state)) continue;
      // ② 同 boot：只读对账 + 订阅（恢复期间绝不重发 Start/Stop）
      if (row.boot_id !== bootId) {
        // boot 变化：无匹配旧 boot receipt → 按 §8 收敛 unknown（不访问同名新 invocation）
        try {
          await casWrite(row.handle, (cur) => (isTerminalFinal(cur.state) ? {}
            : reduceTask(cur, { kind: 'boot_change' })), (h, patch, rev) =>
            store.applyEvidence(h, patch, { expectedRevision: rev }));
          recoveryReport.deviations.push({ handle: row.handle, kind: 'boot_changed', detail: 'no matching old-boot receipt; unknown' });
        } catch (e) {
          recoveryReport.deviations.push({ handle: row.handle, kind: 'boot_reconcile_failed', detail: String(e && e.message) });
        }
        continue;
      }
      try {
        await client.subscribe({
          unit: row.unit, handle: row.handle, installId: row.install_id, bootId: row.boot_id,
        }, () => wakeAll());
      } catch { /* 订阅失败：receipt/快照轮询仍在 */ }
      // R06：登记入自主观察泵（仅本 install 且 unit 前缀匹配）——start 之前它只登记不调度。
      if (typeof row.unit === 'string' && row.unit.startsWith(unitPrefix) && row.install_id === policy.installId) {
        watchLoop.watchHandle(row.handle);
      }
      try {
        const afterRec = await reconcile(row.handle);
        if (!isTerminalFinal(afterRec.state)) {
          recoveryReport.deviations.push({ handle: row.handle, kind: 'unresolved_after_recovery', state: afterRec.state });
        }
      } catch (e) {
        recoveryReport.deviations.push({ handle: row.handle, kind: 'reconcile_failed', detail: String(e && e.message) });
      }
    }
    return recoveryReport;
  }

  function initialize() {
    if (initPromise) return initPromise;
    if (closing) return Promise.reject(errWith('RUNTIME_CLOSED', 'controller is shutting down'));
    initPromise = (async () => {
      await store.open();               // flock(EX) + SQLite（installId 核对在 store.open 内）
      bootId = readBootId();            // 读取 bootId
      await client.connect();           // 真实 system bus
      const probe = await client.probe(); // Manager 可用 + 统一层级（B批 §2.1）
      const report = await recover();   // 恢复对账完成后才开放 Shell 能力
      setPhase('run');                  // D 批 §3.2：业务阶段计费起点
      ready = true;
      watchLoop.start();                // R06：显式启动自主观察泵
      scheduleExpirySweep();            // W2（Nova 改进）：启动到期清扫（unref 计时器）
      return { bootId, probe, recovery: report };
    })().catch((e) => {
      initError = e;
      ready = false;
      throw e;
    });
    return initPromise;
  }

  /** 业务方法受理门：确保初始化已开始并等待其 settle（幂等）。 */
  async function ensureReady() {
    if (closing) throw errWith('RUNTIME_CLOSED', 'controller is shutting down');
    if (initError) throw initError;
    if (!initPromise) await initialize();
    try {
      await initPromise;
    } catch (e) {
      throw e; // 受控错误上抛，由业务方法转 protocol-v1 错误结果
    }
    if (!ready) throw errWith('DEPENDENCY_UNAVAILABLE', 'controller not ready');
    if (closing) throw errWith('RUNTIME_CLOSED', 'controller is shutting down');
  }

  function beginShutdown() {
    if (beginShutdownPromise) return beginShutdownPromise;
    closing = true;               // 单向：立即停止受理
    cleanupCancelled = true;      // D-①：清理链可取消
    if (cleanupTimer) { clearTimeout(cleanupTimer); cleanupTimer = null; }
    if (expiryTimer) { clearTimeout(expiryTimer); expiryTimer = null; }   // W2：停止到期清扫
    watchLoop.beginWatchShutdown(); // R06：停止新观察、取消 timer/订阅
    wakeAll();                    // 唤醒/结束已有等待
    beginShutdownPromise = Promise.resolve({ closing: true });
    return beginShutdownPromise;
  }

  function shutdown() {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      const notify = beginShutdown();       // 共享同一通知
      await notify;
      if (initPromise) { try { await initPromise; } catch { /* 失败也继续收尾 */ } }
      // 排空 activeCalls（不杀任务）
      if (activeCalls > 0) {
        await new Promise((resolve) => { drainResolve = resolve; });
      }
      // R06：等在途观察收尾（不写账本），再关 store/总线
      try { await watchLoop.drainWatchWork(); } catch { /* ignore */ }
      // D-①：清理链收尾——把未完成项如实登记（不阻塞关闭、不上浮）
      if (cleanupQueue.size > 0) {
        recoveryReport.deviations.push({
          kind: 'cleanup_incomplete_on_shutdown',
          pending: [...cleanupQueue.keys()],
        });
      }
      const failures = [];
      try { await store.close(); } catch (e) { failures.push(e); }
      try { await client.disconnect(); } catch (e) { failures.push(e); }
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, 'controller shutdown completed with errors.');
      return { closed: true };
    })();
    return shutdownPromise;
  }

  function trackCall(fn) {
    activeCalls += 1;
    const done = () => {
      activeCalls -= 1;
      if (activeCalls <= 0 && drainResolve) { const r = drainResolve; drainResolve = null; r(); }
    };
    return Promise.resolve().then(fn).then(
      (v) => { done(); return v; },
      (e) => { done(); throw e; },
    );
  }

  /**
   * 统一把内部异常转为 protocol-v1 错误结果（不把 message 交给 INTERNAL_ERROR 抹掉）。
   *
   * R11-A（确定性运行时边界不变量）：控制器是“任务型”接口，模型只照抄 data.nextAction；
   * 任何缺 nextAction 的错误结果都会逼模型自行发明恢复动作（多一次决策、多一次出错）。
   * 故在此兜底补齐唯一意图接口（C5 固定形态），使控制器**每条错误出口都带 data.nextAction**。
   * 显式已带 nextAction 的调用方不受影响（保留其更精确的 kind/tool/args/hint，单一事实源不外溢）。
   *
   * R11-A 修订（少出错）：可只读续接的前提是“任务确实存在”。NOT_FOUND 表示 handle
   * **不对应已登记任务**——此时给 await 会把模型导向续查一个不存在的任务（假进展）。
   * 故仅“携 handle 且错误非 NOT_FOUND（任务存在但有瞬时故障）”才给 await；NOT_FOUND 给 none。
   *
   * 注意：不变量只落在控制器边界；文件工具错误不得凭空长出 Shell 恢复件（见 R08-10），
   * 故不改共享的 normalizeProtocolV1 / buildErrorResult。
   */
  function toErrorResult(err, handle, extraData, meta) {
    const result = buildErrorResult({ err, handle: handle || null, data: extraData || {}, meta: meta || {} });
    if (!result.data.nextAction) {
      const rawCode = err && typeof err.code === 'string' ? err.code : '';
      const handleStr = typeof result.data.handle === 'string' ? result.data.handle : '';
      const resumable = handleStr.length > 0 && rawCode !== 'NOT_FOUND';
      if (resumable) {
        result.data.nextAction = buildNextAction({
          kind: 'await',
          tool: 'ShellAwait',
          args: { handle: handleStr, timeout: defaultAwaitTimeoutS },
          resubmitAllowed: false,
          hint: '错误后任务状态仍有效：凭 nextAction.args 用 ShellAwait 续查真实状态，不要重发 ShellRun。',
        });
      } else {
        result.data.nextAction = buildNextAction({
          kind: 'none',
          resubmitAllowed: false,
          hint: rawCode === 'NOT_FOUND'
            ? 'handle 不对应已登记任务（不据此推断任务未运行）：核对 handle/requestId，勿用新键重跑。'
            : '任务未登记 handle，无可靠自动续接：先消除本错误，再自行判断是否重发；不要用新请求键重跑。',
        });
      }
    }
    return result;
  }

  /** R07：请求键冲突/过期 → 公开 CONFLICT（不新增公开错误码）。 */
  function buildConflictRequestResult(requestId, internalCode, existing = null) {
    const expired = internalCode === 'REQUEST_EXPIRED';
    const existingHandle = !expired && existing && typeof existing.handle === 'string' && existing.handle ? existing.handle : null;
    const existingState = !expired && existing && typeof existing.state === 'string' && existing.state ? existing.state : null;
    const summarySuffix = existingHandle
      ? ` (existingHandle=${existingHandle}${existingState ? `, existingState=${existingState}` : ''})`
      : '';
    return {
      protocolVersion: 1,
      status: 'error',
      output: '',
      data: {
        requestId,
        ...(expired ? { requestExpired: true } : {}),
        ...(existingHandle ? { existingHandle } : {}),
        ...(existingState ? { existingState } : {}),
        nextAction: buildNextAction({ kind: 'needs_operator', resubmitAllowed: false, hint: expired
          ? '请求键已过期（任务墓碑仍在）：本次拒绝；停止自动动作，交人工核对。'
          : '同一请求键已映射到不同参数指纹：本次拒绝；停止自动动作，交人工核对。' }),
      },
      error: {
        code: 'CONFLICT',
        message: expired
          ? `ShellRun: requestId ${requestId} is expired (request tombstone retained); refusing to create a new task for the same key.`
          : `ShellRun: requestId ${requestId} already maps to a different command/fingerprint${summarySuffix}; refusing to submit again.`,
        retryable: false,
      },
      meta: { complete: true },
    };
  }

  // ───────────────────── run ─────────────────────

  async function run(args, context = {}) {
    return trackCall(() => {
      const budget = createCallBudget({ deadlineMonotonicMs: context.deadlineMonotonicMs, signal: context.signal });
      return runInner(args, { ...context, budget }).finally(() => budget.dispose());
    });
  }

  async function runInner(args, context) {
    const entry = now();
    const signal = context && context.signal ? context.signal : null;
    try {
      validateRunArgs(args);
    } catch (e) {
      return toErrorResult(e);
    }
    if (signal && signal.aborted) {
      // §2.2 步骤 0：已取消 → 不创建任务
      return buildCancelledResult({ message: 'cancelled before task creation' });
    }
    try {
      await ensureReady();
    } catch (e) {
      return toErrorResult(e);
    }

    const handle = idGen.handle();
    const unit = idGen.unit(handle);
    // 工作目录统一（确定性）：显式 args.cwd > context.cwd（框架注入，与 ReadFile/Search
    // 同一来源）> policy.cwd > '/'。原先忽略 context.cwd，导致“宿主 cwd / context.cwd”
    // 对 ReadFile/Search 生效、对 ShellRun 不生效 —— 同名概念两套语义，属不确定性。
    const ctxCwd = (context && typeof context.cwd === 'string' && context.cwd.length > 0) ? context.cwd : null;
    const cwd = args.cwd || ctxCwd || policy.cwd || '/';
    const background = args.background === true;
    const timeoutS = Number.isSafeInteger(args.timeout) ? args.timeout : defaultAwaitTimeoutS;
    const waitMs = background || timeoutS <= 0 ? 0 : timeoutS * 1000;

    // ── R07：请求键校验（先于任何副作用）──
    // 有显式 requestId 用它；否则用可信 context.operationId；两者皆无 → INVALID_ARGUMENT，Start=0。
    let requestId;
    try {
      if (typeof args.requestId === 'string') requestId = validateRequestId(args.requestId, { name: 'requestId' });
      else if (context && typeof context.operationId === 'string') requestId = validateRequestId(context.operationId, { name: 'context.operationId' });
      else {
        throw errWith('INVALID_ARGUMENT', 'ShellRun: no requestId (explicit "requestId" or trusted context.operationId) provided; refusing to mint an unrecoverable key.');
      }
    } catch (e) {
      return toErrorResult(e);
    }

    let unsub = null;
    let intentCreated = false; // 意图是否已提交（决定错误结果能否携带 handle 续查）
    try {
      // ── 构建 transient spec（纯校验，不发送）与指纹 ──
      let spec;
      try {
        spec = buildTransientSpec({
          installId: policy.installId, handle, unit, bootId, invocationId: null, command: args.command,
        }, {
          stopGraceMs: policy.stopGraceMs ?? LIMITS.DEFAULT_STOP_GRACE_MS,
          runtimeLimitMs: policy.runtimeLimitMs ?? LIMITS.DEFAULT_RUNTIME_LIMIT_MS,
          memoryMaxBytes: policy.memoryMaxBytes ?? 4 * 1024 * 1024 * 1024,
          memorySwapMaxBytes: policy.memorySwapMaxBytes ?? 0,
          tasksMax: policy.tasksMax ?? 256,
          cpuPercent: policy.cpuPercent ?? 200,
          slice: policy.slice,
          extraPath: policy.extraPath,
        }, {
          cwd, helperPath: policy.helperPath, helperReceiptDir: policy.helperReceiptDir,
        });
      } catch (e) {
        // spec 构建失败 = 请求从未上总线：未创建任何任务（不调 createIntent）
        return toErrorResult(e, null, { commitState: null, nextAction: buildNextAction({ kind: 'none', resubmitAllowed: true, hint: '任务未提交，修正参数后可重试。' }) });
      }
      const fingerprint = requestFingerprint(spec);

      // ── R08：createIntent 后检查预算（尚未发送 Start）──
      try { if (context.budget) context.budget.checkpoint(); } catch (budgetErr) {
        return toErrorResult(budgetErr, null, { requestId, commitState: null, nextAction: buildNextAction({ kind: 'none', resubmitAllowed: false, hint: '提交前被取消/超期：未发送 Start，未创建任务。' }) });
      }

      // ── 步骤 3：事务登记意图（带请求键/指纹）+ 容量预留（失败绝不请求 systemd）──
      let created;
      try {
        created = await store.createIntent({
          handle,
          install_id: policy.installId,
          boot_id: bootId,
          unit,
          state: TASK_STATE.QUEUED,
          created_at: entry,
          command: args.command,
          cwd,
          effective_policy_json: JSON.stringify({
            stopGraceMs: policy.stopGraceMs ?? LIMITS.DEFAULT_STOP_GRACE_MS,
            runtimeLimitMs: policy.runtimeLimitMs ?? LIMITS.DEFAULT_RUNTIME_LIMIT_MS,
            memoryMaxBytes: policy.memoryMaxBytes ?? null,
            tasksMax: policy.tasksMax ?? null,
            cpuPercent: policy.cpuPercent ?? null,
          }),
          expires_at: entry + ((Number.isInteger(policy.retentionDays) && policy.retentionDays > 0 ? policy.retentionDays : LIMITS.RETENTION_DAYS) * 86400000),
          request_id: requestId,
          request_fingerprint: fingerprint,
          request_fingerprint_version: LIMITS.REQUEST_FINGERPRINT_VERSION,
        }, reservation);
      } catch (e) {
        // 内部码 REQUEST_CONFLICT / REQUEST_EXPIRED → 公开 CONFLICT（不新增公开码）
        if (e && (e.code === 'REQUEST_CONFLICT' || e.code === 'REQUEST_EXPIRED')) {
          let existing = null;
          if (e.code === 'REQUEST_CONFLICT' && typeof store.lookupRequest === 'function') {
            try {
              const found = await store.lookupRequest(requestId);
              if (found && found.kind === 'found') {
                existing = {
                  handle: found.handle || (found.task && found.task.handle) || null,
                  state: (found.task && found.task.state) || null,
                };
              }
            } catch { /* best-effort */ }
          }
          return buildConflictRequestResult(requestId, e.code, existing);
        }
        // createIntent 回包丢失/超时：事务可能已提交 → 不能伪造 handle，也不能认定未创建。
        // R07：仍携带原 requestId，nextAction 用 ShellAwait/requestId，resubmitAllowed=false。
        return buildErrorResult({
          err: errWith('IO_ERROR', 'createIntent 提交结果不确定（超时/回包丢失）：不得重发，凭 requestId 续查。'),
          handle: null,
          data: {
            requestId,
            commitState: 'unknown',
            nextAction: buildNextAction({
              kind: 'await', tool: 'ShellAwait', args: { requestId, timeout: defaultAwaitTimeoutS },
              resubmitAllowed: false,
              hint: '不得重发命令：凭 nextAction.args.requestId 续查（提交状态未知）。',
            }),
          },
          meta: { partialReason: PARTIAL_REASON.UNKNOWN },
        });
      }
      intentCreated = true;

      // 同键同指纹：返回旧任务（一个 task、最多一次 Start；不再 markStart/Start）
      if (created.created === false) {
        const oldRow = created.task;
        watchLoop.requestObservation(oldRow.handle);
        const obs = await reconcile(oldRow.handle).catch(() => oldRow);
        // R11 §4.5：去重分支此前在 obs 非终态时丢弃刚对账到的新行、用回 oldRow，
        // 而 finalizeResult 会拿 row.systemd_invocation_id 读日志窗口 → 可能取到陈旧身份。
        // 统一用对账后的 obs（.catch 已兜底为 oldRow）。
        // 原 partialReason 三元式为死逻辑：finalizeResult 在终态时无条件覆盖该值（R11 §4.5）。
        const result = await finalizeResult({
          row: obs,
          requestCursor: null,
          partialReason: PARTIAL_REASON.RUNNING,
          extraData: { requestId, deduplicated: true },
          hint: '同一请求键已受理：返回原任务，不重复提交。',
        });
        return result;
      }
      let row = created.task;

      // ── 步骤 4：持久化启动尝试（崩溃窗口判定依据）──
      const attempted = await store.markStartAttempted(handle, {
        state: TASK_STATE.STARTING,
        startedAt: now(),
        expectedRevision: row.revision,
      });
      row = attempted.task;

      // ── R08：markStartAttempted 后、Start 之前检查取消/期限 ──
      if ((signal && signal.aborted) || (context.budget && context.budget.remainingMs() <= 0)) {
        try {
          await store.recordStartOutcome(handle, {
            startOutcome: START_OUTCOME.NOT_SENT, state: TASK_STATE.FAILED, uncertaintyReason: null,
            expectedRevision: row.revision, patch: { cause: 'start_not_sent_cancelled' },
          });
        } catch { /* best-effort */ }
        return buildCancelledResult({ handle, taskState: TASK_STATE.FAILED, message: 'cancelled before Start; start_outcome=not_sent' });
      }

      // ── 步骤 5：先建立观察，再发送 Start ──
      try {
        unsub = await client.subscribe({
          unit, handle, installId: policy.installId, bootId,
        }, () => wakeAll());
      } catch { /* 观察降级：receipt/共享查询仍在 */ }

      // ── 步骤 6：仅提交一次 Start ──
      let startRes = null;
      let startErr = null;
      try {
        startRes = await client.start({ unit, props: toBusProperties(spec) }, signal, { deadlineMonotonicMs: context.budget ? context.budget.softDeadlineMonotonicMs : undefined });
      } catch (e) {
        startErr = e;
      }
      if (startErr) {
        const kind = classifyStartError(startErr);
        if (kind === 'rejected') {
          await store.recordStartOutcome(handle, {
            startOutcome: START_OUTCOME.REJECTED,
            state: TASK_STATE.FAILED,
            uncertaintyReason: null,
            expectedRevision: row.revision,
            patch: { cause: 'start_rejected' },
          }).catch(() => {});
          return toErrorResult(Object.assign(
            errWith('INVALID_ARGUMENT', `systemd 拒绝创建任务单元（${startErr.name || startErr.code || 'rejected'}）：任务未创建、无副作用，可修正后重试。`),
            { code: 'INVALID_ARGUMENT' },
          ), handle, { commitState: null, nextAction: buildNextAction({ kind: 'none', resubmitAllowed: true, hint: '任务未提交，可重试。' }) });
        }
        // R08：底层 dispatchState='not_sent'（请求将在底层调用前被拒）→ 可安全重提；否则 uncertain 不得重发。
        const notSent = startErr && startErr.dispatchState === 'not_sent';
        if (notSent) {
          await store.recordStartOutcome(handle, {
            startOutcome: START_OUTCOME.NOT_SENT, state: TASK_STATE.FAILED, uncertaintyReason: null,
            expectedRevision: row.revision, patch: { cause: 'start_not_sent' },
          }).catch(() => {});
          return toErrorResult(Object.assign(
            errWith('CANCELLED', 'Start 未发送（取消/超期/底层门禁拒绝）：任务未创建、无副作用。'),
            { code: 'CANCELLED' },
          ), handle, { requestId, commitState: null, nextAction: buildNextAction({ kind: 'none', resubmitAllowed: false, hint: 'Start 未发送：可凭新一次调用重新提交。' }) });
        }
        // uncertain：回包丢失/超时/断线 → 禁止重发（手册 §6）
        await store.recordStartOutcome(handle, {
          startOutcome: START_OUTCOME.UNCERTAIN,
          state: TASK_STATE.UNKNOWN,
          uncertaintyReason: 'start_reply_uncertain',
          expectedRevision: row.revision,
          patch: { cause: 'unknown' },
        }).catch(() => {});
        return buildErrorResult({
          err: errWith('IO_ERROR', 'start 提交结果不确定（D-Bus 超时/回包丢失）：不得重发，凭 handle 续查。'),
          handle,
          data: {
            requestId,
            commitState: 'unknown',
            nextAction: buildNextAction({
              kind: 'await',
              tool: 'ShellAwait',
              args: { requestId, timeout: defaultAwaitTimeoutS },
              resubmitAllowed: false,
              hint: '不得重发命令：凭 nextAction.args.requestId 续查（commitState=unknown）。',
            }),
          },
          meta: { partialReason: PARTIAL_REASON.UNKNOWN },
        });
      }
      // 接受：记录 job 引用（job 只是 D-Bus 作业，不是任务主键）与状态
      const fresh = await getRow(handle);
      row = fresh || row;
      try {
        const rec = await store.recordStartOutcome(handle, {
          startOutcome: START_OUTCOME.ACCEPTED,
          state: TASK_STATE.RUNNING,
          expectedRevision: row.revision,
        });
        row = rec.task;
        // R06：新任务在已发送 Start/提交确认后登记自主观察（start 前不登记）。
        watchLoop.watchHandle(handle);
      } catch {
        // unit 已启动但回写失败：不杀任务、不重发；保留 handle 返回不确定（手册 §6）
        return buildErrorResult({
          err: errWith('IO_ERROR', '启动已提交但状态写入失败：不重发、不杀任务，凭 handle 续查。'),
          handle,
          data: {
            requestId,
            commitState: 'unknown',
            nextAction: buildNextAction({
              kind: 'await', tool: 'ShellAwait', args: { requestId, timeout: defaultAwaitTimeoutS },
              resubmitAllowed: false, hint: '不得重发命令：凭 nextAction.args.requestId 续查。',
            }),
          },
          meta: { partialReason: PARTIAL_REASON.UNKNOWN },
        });
      }

      // ── 步骤 7/8：短任务竞态 + 有界等待 ──
      // DR-01：统一单调时钟；soft 已扣 reserve，不得二次扣减，也不得再与墙钟比较。
      let deadline = waitDeadline(waitMs, context.budget);
      if (signal && signal.aborted) {
        return buildCancelledResult({ handle, taskState: row.state, message: 'wait cancelled; task keeps running' });
      }
      let waitOut = { row, outcome: waitMs === 0 ? 'immediate' : 'timeout', ticks: 0 };
      if (waitMs > 0) {
        waitOut = await boundedWait(handle, deadline, signal);
      } else {
        // 立即后台/仅受理：做一次 receipt 竞态与 invocation 观测
        waitOut.row = await reconcile(handle);
        waitOut.outcome = isTerminalFinal(waitOut.row.state) ? 'terminal' : 'immediate';
      }
      if (waitOut.outcome === 'aborted') {
        return buildCancelledResult({
          handle, taskState: waitOut.row.state,
          cursor: null, message: 'wait cancelled; task keeps running',
        });
      }
      const partialReason = waitOut.outcome === 'terminal' ? PARTIAL_REASON.LIMIT
        : (waitOut.outcome === 'closing' ? PARTIAL_REASON.UNKNOWN : (waitMs === 0 ? PARTIAL_REASON.RUNNING : PARTIAL_REASON.TIMEOUT));
      const result = await finalizeResult({
        row: waitOut.row,
        requestCursor: null,
        partialReason,
        extraData: { jobId: startRes && startRes.jobId ? String(startRes.jobId) : null, requestId },
        hint: waitOut.outcome === 'closing' ? '控制器已关闭；任务继续运行，可由新实例凭 nextAction.args 续查。' : '',
        budget: context.budget,
      });
      if (waitOut.outcome === 'closing' && result.meta.complete === false && result.data.nextAction) {
        result.data.nextAction = buildNextAction({
          kind: 'await',
          tool: 'ShellAwait',
          args: awaitArgs(waitOut.row.handle, null),
          resubmitAllowed: false,
          hint: '控制器已关闭；任务继续运行，可由新实例凭 nextAction.args 续查。',
        });
        result.data.cursor = null;
      }
      return result;
    } catch (e) {
      // 意图已提交后失败：保留 handle（创建了行；未提交则不携 handle，避免误导续查）
      if (!intentCreated) return toErrorResult(e, null);
      return toErrorResult(e, handle, {
        requestId,
        commitState: null,
        nextAction: buildNextAction({
          kind: 'await', tool: 'ShellAwait', args: { requestId, timeout: defaultAwaitTimeoutS },
          resubmitAllowed: false, hint: '提交状态未固化，凭 handle/requestId 续查（勿重发）。',
        }),
      });
    } finally {
      if (typeof unsub === 'function') { try { unsub(); } catch { /* ignore */ } }
    }
  }

  // ───────────────────── awaitTask ─────────────────────

  async function awaitTask(args, context = {}) {
    return trackCall(() => {
      const budget = createCallBudget({ deadlineMonotonicMs: context.deadlineMonotonicMs, signal: context.signal });
      return awaitTaskInner(args, { ...context, budget }).finally(() => budget.dispose());
    });
  }

  async function awaitTaskInner(args, context) {
    const entry = now();
    const signal = context && context.signal ? context.signal : null;
    try {
      validateHandleArg(args);
    } catch (e) {
      return toErrorResult(e);
    }
    if (signal && signal.aborted) {
      return buildCancelledResult({ message: 'await cancelled before start' });
    }
    try {
      await ensureReady();
    } catch (e) {
      return toErrorResult(e, typeof args.handle === 'string' ? args.handle : null);
    }

    // ── R07：handle/requestId 二选一。requestId 先 lookupRequest，找到后统一转到实际 handle。──
    let handle = typeof args.handle === 'string' ? args.handle : null;
    const requestCursor = args.cursor || null;
    const tailLines = Number.isSafeInteger(args.tail) && args.tail > 0 ? args.tail : null;
    if (requestCursor && tailLines != null) {
      return toErrorResult(errWith('INVALID_ARGUMENT', 'ShellAwait: "tail" and "cursor" are mutually exclusive.'), handle);
    }
    const timeoutS = Number.isSafeInteger(args.timeout) ? args.timeout : defaultAwaitTimeoutS;
    if (!handle && typeof args.requestId === 'string') {
      const requestId = args.requestId;
      // missing 时允许本次调用内最多 3 次只读定位，间隔 100ms。
      let lookup = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        lookup = await store.lookupRequest(requestId).catch((e) => ({ kind: 'error', error: e }));
        if (lookup && lookup.kind === 'found') break;
        if (lookup && lookup.kind === 'expired') break;
        if (attempt < 2) await new Promise((r) => { const t = setTimeout(r, 100); if (t.unref) t.unref(); });
      }
      if (!lookup || lookup.kind === 'missing' || lookup.kind === 'error') {
        return toErrorResult(
          errWith('NOT_FOUND', `requestId ${requestId} not located`),
          null,
          {
            requestId,
            nextAction: buildNextAction({ kind: 'needs_operator', resubmitAllowed: false, hint: '请求键暂未定位：提交状态未确认，不得当作可安全重提；停止自动动作，交人工。' }),
          },
        );
      }
      if (lookup.kind === 'expired') {
        return buildConflictRequestResult(requestId, 'REQUEST_EXPIRED');
      }
      handle = lookup.handle;
    }
    try {
      let row = await getRow(handle);
      if (!row) {
        // 查询不存在不推断未运行：明确参数错误
        return toErrorResult(errWith('NOT_FOUND', `handle ${handle}`), handle);
      }
      if (requestCursor) {
        let payload;
        try {
          payload = decodeCursor(requestCursor, { cursorSecret: policy.cursorSecret });
        } catch (e) {
          const reason = e && e.reason ? ` (${e.reason})` : '';
          return toErrorResult(errWith('INVALID_CURSOR', `cursor check: INVALID_CURSOR${reason}`), handle);
        }
        if (payload.h !== row.handle || payload.b !== row.boot_id) {
          return toErrorResult(errWith('INVALID_CURSOR', 'cursor check: INVALID_CURSOR (task_mismatch)'), handle);
        }
        if (row.systemd_invocation_id && payload.i !== row.systemd_invocation_id) {
          return toErrorResult(errWith('INVALID_CURSOR', 'cursor check: INVALID_CURSOR (invocation_mismatch)'), handle);
        }
      }
      if (isTerminalFinal(row.state)) {
        // §2.4 不变式 1：已终态也尊重 cursor——先交付窗口，再报终态（在 finalizeResult 内一体返回）
        return await finalizeResult({ row, requestCursor, tailLines, partialReason: PARTIAL_REASON.LIMIT, budget: context.budget });
      }
      if (timeoutS <= 0) {
        // 仅快照：一次对账 + 窗口，不等待
        row = await reconcile(handle);
        return await finalizeResult({
          row, requestCursor, tailLines,
          partialReason: isTerminalFinal(row.state) ? PARTIAL_REASON.LIMIT : PARTIAL_REASON.RUNNING,
          budget: context.budget,
        });
      }
      const deadline = waitDeadline(timeoutS * 1000, context.budget);
      const waitOut = await boundedWait(handle, deadline, signal);
      if (waitOut.outcome === 'aborted') {
        // 请求取消只取消本次等待：任务继续，cursor 与状态不变（§2.4 不变式 4）
        return buildCancelledResult({
          handle, taskState: waitOut.row.state, cursor: requestCursor,
          message: 'await cancelled; task keeps running',
        });
      }
      const partialReason = waitOut.outcome === 'terminal' ? PARTIAL_REASON.LIMIT
        : (waitOut.outcome === 'closing' ? PARTIAL_REASON.UNKNOWN : PARTIAL_REASON.TIMEOUT);
      const result = await finalizeResult({
        row: waitOut.row,
        requestCursor,
        tailLines,
        partialReason,
        hint: waitOut.outcome === 'closing' ? '控制器已关闭；任务继续运行，可由新实例凭 nextAction.args 续查。' : '',
        budget: context.budget,
      });
      if (waitOut.outcome === 'closing' && result.meta.complete === false && result.data.nextAction) {
        result.data.nextAction = buildNextAction({
          kind: 'await',
          tool: 'ShellAwait',
          args: awaitArgs(waitOut.row.handle, null),
          resubmitAllowed: false,
          hint: '控制器已关闭；任务继续运行，可由新实例凭 nextAction.args 续查。',
        });
        result.data.cursor = null;
      }
      return result;
    } catch (e) {
      return toErrorResult(e, handle);
    }
  }

  // ───────────────────── kill ─────────────────────

  async function kill(args, context = {}) {
    return trackCall(() => {
      const budget = createCallBudget({ deadlineMonotonicMs: context.deadlineMonotonicMs, signal: context.signal });
      return killInner(args, { ...context, budget }).finally(() => budget.dispose());
    });
  }

  async function killInner(args, context) {
    const entry = now();
    const signal = context && context.signal ? context.signal : null;
    try {
      validateKillArg(args);
    } catch (e) {
      return toErrorResult(e);
    }
    if (signal && signal.aborted) {
      return buildCancelledResult({ message: 'kill cancelled before stop request' });
    }
    try {
      await ensureReady();
    } catch (e) {
      return toErrorResult(e, typeof args.handle === 'string' ? args.handle : null);
    }

    const handle = args.handle;
    let unsub = null;
    try {
      const outcome = await withHandleLock(handle, async () => {
        let row = await getRow(handle);
        if (!row) return { error: errWith('NOT_FOUND', `handle ${handle}`) };
        if (isTerminalFinal(row.state)) {
          // 已终态幂等：不重复 StopUnit（§2.2 kill / §11 操作成功与历史失败分开）
          return { row, stopSent: 'not_needed', alreadyTerminal: true };
        }
        // DR-02：已知身份偏差（对账已标 identity_mismatch）→ 拒绝自动变更，不停靠同名新执行。
        // 这不是新增强制原子条件；仅“已发现不一致就不再按旧身份行动”（fail-closed）。
        if (row.cause === 'identity_mismatch' || row.uncertainty_reason === 'identity_mismatch') {
          return { identityMismatch: true, row };
        }
        // 事务记 stop 请求（CAS）；R06：stop_request_id 首次登记后幂等复用。
        const stopRequestId = row.stop_request_id || idGen.stopRequestId();
        const at = now();
        const res = await casWrite(handle, (cur) => (cur.stop_requested_at ? {}
          : { stop_requested_at: at, stop_request_id: stopRequestId, termination: TERMINATION.REQUESTED }),
        (h, patch, rev) => store.recordStopRequest(h, { at, stopRequestId, expectedRevision: rev, patch }));
        row = res.task;
        const effectiveStopReqId = row.stop_request_id || stopRequestId;

        // R06 停止证明：核对当前身份 → 持久化 dispatching → 检查取消/期限 → 只发送一次 StopUnit。
        // 已 dispatching/uncertain/acknowledged 时不换新请求、不重发。
        if (row.stop_dispatch_state !== 'not_sent' && row.stop_dispatch_state != null) {
          // 已有停止事实：不自动再次 Stop，只观察/返回已有事实。
          return { row, stopSent: row.stop_dispatch_state === 'acknowledged' ? 'confirmed' : 'uncertain', alreadyTerminal: false, noResend: true };
        }
        try {
          const res2 = await casWrite(handle, () => ({ stop_dispatch_state: 'dispatching' }),
            (h, patch, rev) => store.applyEvidence(h, patch, { expectedRevision: rev }));
          row = res2.task;
        } catch { /* 存储暂不可用：仍以 dispatching 意图继续，但 ack 验证会保守 */ }

        // 检查取消/期限（R08 接入预算；此处先做 signal）
        if (signal && signal.aborted) {
          return { row, stopSent: 'not_sent', alreadyTerminal: false, abortedBeforeSend: true };
        }

        // StopUnit（§2.6：显式记录发送结果）
        let stopSent = 'confirmed';
        let ackErr = null;
        try {
          await client.stop({
            unit: row.unit, handle: row.handle, installId: row.install_id, bootId: row.boot_id,
          }, signal, { deadlineMonotonicMs: context.budget ? context.budget.softDeadlineMonotonicMs : undefined });
        } catch (e) {
          ackErr = e;
          const code = e && e.code;
          if (code === 'IDENTITY_INVALID' || code === 'INVALID_ARGUMENT' || code === 'SPEC_INVALID') stopSent = 'not_sent';
          else stopSent = 'uncertain';
        }
        if (stopSent === 'confirmed') {
          confirmedStops.add(row.handle); // §2.6 本实例可证明 StopUnit 已发
          // 成功回包：持久化 acknowledged + ack 时间/请求/boot/invocation（与行内身份元组一致）
          try {
            const ack = await casWrite(handle, () => ({
              stop_dispatch_state: 'acknowledged',
              stop_ack_at: now(),
              stop_ack_request_id: effectiveStopReqId,
              stop_ack_invocation_id: row.systemd_invocation_id || null,
              stop_ack_boot_id: row.boot_id,
            }), (h, patch, rev) => store.applyEvidence(h, patch, { expectedRevision: rev }));
            row = ack.task;
          } catch (e) { ackErr = e; /* 持久化失败 → 不能宣称跨重启可证明；降 uncertain */ }
          if (ackErr) { stopSent = 'uncertain'; }
        } else {
          // 超时/断线：持久化 uncertain（能写时），不补发
          try {
            const u = await casWrite(handle, () => ({ stop_dispatch_state: 'uncertain' }),
              (h, patch, rev) => store.applyEvidence(h, patch, { expectedRevision: rev }));
            row = u.task;
          } catch { /* 存储不可用：内存 confirmedStops 仍不置位 */ }
        }
        return { row, stopSent, alreadyTerminal: false };
      });

      if (outcome.error) return toErrorResult(outcome.error, handle);
      let row = outcome.row;

      if (outcome.identityMismatch) {
        // DR-02：停止自动动作、交人工；不发送 StopUnit、不写 ack。
        return toErrorResult(
          errWith('CONFLICT', `handle ${handle} 的 systemd invocation 与登记不一致：不得按旧身份发送 StopUnit。`),
          handle,
          {
            commitState: commitStateOf(row),
            nextAction: buildNextAction({
              kind: 'needs_operator', resubmitAllowed: false,
              hint: 'systemd 身份与登记不一致：本任务的执行身份无法确认，停止自动停止/清理，交人工核对。',
            }),
          },
          { partialReason: PARTIAL_REASON.UNKNOWN },
        );
      }

      if (outcome.alreadyTerminal) {
        const result = await finalizeResult({
          row, requestCursor: null, partialReason: PARTIAL_REASON.LIMIT,
          extraData: { kill: 'already_terminal' }, budget: context.budget,
        });
        return result;
      }

      // 有限等待：job/receipt/快照 → 终态（停止请求已发出，等待取消不停止生效）
      let unsubEv = null;
      try {
        unsubEv = await client.subscribe({
          unit: row.unit, handle: row.handle, installId: row.install_id, bootId: row.boot_id,
        }, () => wakeAll());
      } catch { /* 降级 */ }
      unsub = unsubEv;
      const deadline = waitDeadline(stopWaitMs, context.budget);
      const waitOut = await boundedWait(handle, deadline, signal);
      if (waitOut.outcome === 'aborted') {
        // 本次 kill 等待被取消：StopUnit 已提交，不撤回（§2.4 不变式 4 只适用于观察类）
        return buildCancelledResult({
          handle, taskState: waitOut.row.state,
          message: 'kill wait cancelled; stop request already submitted',
        });
      }
      const stopWaitReason = waitOut.outcome === 'terminal' ? PARTIAL_REASON.LIMIT
        : (waitOut.outcome === 'closing' ? PARTIAL_REASON.UNKNOWN : PARTIAL_REASON.TIMEOUT);
      const result = await finalizeResult({
        row: waitOut.row,
        requestCursor: null,
        partialReason: stopWaitReason,
        extraData: {
          stopUnit: outcome.stopSent, // §2.6 显式记录 StopUnit 发送结果（内部归因闸门用；不进模型面）
          kill: 'stop_requested',
        },
        hint: waitOut.outcome === 'closing' ? '控制器已关闭；停止请求已发出，任务状态可由新实例凭 handle 续查。' : '',
        budget: context.budget,
      });
      return result; // 已含 §2.6 归因闸门（extraData.stopUnit/confirmedStops）
    } catch (e) {
      return toErrorResult(e, handle);
    } finally {
      if (typeof unsub === 'function') { try { unsub(); } catch { /* ignore */ } }
    }
  }

  return {
    initialize,
    run,
    awaitTask,
    kill,
    beginShutdown,
    shutdown,
    // D-① 清理链内省（仅 evidence/宿主诊断用；**不进协议结果、不进模型可见输出**）
    getCleanupStats: () => ({ ...cleanupStats, pending: cleanupQueue.size }),
    // R06：自主观察泵内省（仅诊断；不进协议结果）
    getWatchStats: () => watchLoop.getStats(),
    // D 批 §3.2：client 方法调用数内省（只读；不进协议结果、不进模型可见输出）。
    // 注意：方法调用数 ≠ D-Bus 总线请求数（一次 inspect 内发多条 Properties.Get）。
    getClientCallStats: () => ({
      total: clientCalls.total,
      byMethod: { ...clientCalls.byMethod },
      byPhase: { ...clientCalls.byPhase },
    }),
    // D 批 §3.2 补测：D-Bus 真实总线请求数（发送边界计数；与「方法调用数」区分）。
    getDbusCallStats: () => getDbusCallStats(),
    // A① 审计内省：ControlGroup 等关键属性读失败去重告警记录（仅诊断，不进协议结果）。
    getMissingPropDiagnostics: () => ({ warned: Array.from(warnedMissingProps) }),
  };
}

module.exports = {
  createTaskController,
  // 纯逻辑导出（controller.test.js 逐字段断言；不用于证明平台行为）。
  // 定义已迁至 runtime/tasks/results.js（stage5 拆分），此处保留对外签名不变。
  mapControllerError,
  classifyStartError,
  buildNextAction,
  buildPendingData,
  buildErrorResult,
  buildCancelledResult,
  snapshotEvidenceFromUnit,
  demoteCancelled,
  invocationToHex,
  terminalOutcome,
  SIGNAL_BY_NUMBER,
};
