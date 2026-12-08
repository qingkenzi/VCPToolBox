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
const { decodeCursor } = require('./cursor.js');
const { validateRequestId, generateAutoRequestId, requestFingerprint, sessionScopeHash } = require('./request.js');
const { createCallBudget } = require('../deadline.js');
const { getDbusCallStats, setDbusCounterEnabled } = require('./systemd-dbus.js');
const { createWatchLoop } = require('./watch-loop.js');
const { errWith, absPath, positive, validateRunArgs, validateHandleArg, validateKillArg, validateListArgs } = require('./controller/validators.js');
const { createMaintenance } = require('./controller/maintenance.js');
const { createOutputWindow } = require('./controller/output-window.js');
const { createResultBuilder } = require('./controller/result-builder.js');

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

// ───────────────────── ShellList 紧凑回执常量 ─────────────────────

/** ShellList 默认条数（与 adapter 默认对齐）。 */
const DEFAULT_LIST_LIMIT = 20;
/** 单条 command 的紧凑截断上限（单行、防预算被长命令撞爆）。 */
const LIST_COMMAND_MAX_CHARS = 160;

/**
 * 单行安全截断：控制符/换行折叠为空格，按码点截取，不切断代理对。
 * 不修改库中原文，仅影响本条紧凑回执。
 */
function compactCommandText(command) {
  if (typeof command !== 'string') return '';
  const flat = command.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  const points = Array.from(flat);
  if (points.length <= LIST_COMMAND_MAX_CHARS) return flat;
  return `${points.slice(0, LIST_COMMAND_MAX_CHARS).join('')}…`;
}

/**
 * 只回吐紧凑高价值字段（不回吐日志正文）：
 * handle / requestId / state / command / cwd / createdAt / startedAt / finishedAt / exitCode / signal。
 * handle 原样返回，由 adapter 统一签发 hnd-<8hex> 短别名（本层不依赖 session 存储）。
 */
function compactListTask(row) {
  if (!row || typeof row !== 'object') return row;
  const out = {
    handle: row.handle,
    state: row.state,
    command: compactCommandText(row.command),
    cwd: row.cwd,
    createdAt: row.created_at,
  };
  if (typeof row.request_id === 'string' && row.request_id.length > 0) out.requestId = row.request_id;
  if (Number.isSafeInteger(row.started_at)) out.startedAt = row.started_at;
  if (Number.isSafeInteger(row.finished_at)) out.finishedAt = row.finished_at;
  if (isTerminalFinal(row.state)) {
    if (row.exit_kind === 'exited' && typeof row.exit_status === 'string' && /^-?[0-9]+$/.test(row.exit_status)) {
      const code = Number(row.exit_status);
      if (Number.isSafeInteger(code)) out.exitCode = code;
    } else if ((row.exit_kind === 'killed' || row.exit_kind === 'dumped') && typeof row.exit_status === 'string') {
      out.signal = row.exit_status;
    }
  }
  return out;
}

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
  const readMaxRecords = Math.min(1024, positive(policy.readMaxRecords, DEFAULTS.readMaxRecords));
  const readMaxBytes = positive(policy.readMaxBytes, DEFAULTS.readMaxBytes);
  const defaultSlackEnabled = readMaxBytes >= 2048 && readMaxRecords >= 20;
  const readLimits = {
    maxRecords: readMaxRecords,
    maxBytes: readMaxBytes,
    maxMessageBytes: 64 * 1024,
    tailSlackLines: Number.isSafeInteger(policy.readTailSlackLines) && policy.readTailSlackLines >= 0
      ? policy.readTailSlackLines
      : (defaultSlackEnabled ? DEFAULTS.readTailSlackLines : 0),
    tailSlackBytes: Number.isSafeInteger(policy.readTailSlackBytes) && policy.readTailSlackBytes >= 0
      ? policy.readTailSlackBytes
      : (defaultSlackEnabled ? DEFAULTS.readTailSlackBytes : 0),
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
    ...(Number.isInteger(policy.watchMaxConcurrent) ? { maxConcurrent: policy.watchMaxConcurrent } : {}),
    onFault: (f) => {
      // 诊断唯一出口：stderr；不进协议结果
      try { process.stderr.write(`[vcp-watch] ${f.kind}${f.handle ? ` ${f.handle}` : ''}${f.error ? `: ${f.error}` : ''}\n`); } catch { /* ignore */ }
    },
  });

  // ── 后台维护子模块（D-① failed unit 清理链 + W2 到期清扫发条）──
  const maintenance = createMaintenance({
    store,
    client,
    watchLoop,
    unitPrefix,
    policy,
    receiptPath,
    setPhase,
    isClosing: () => closing,
  });
  const { finalizeTerminal } = maintenance;

  // ── 等待基础设施（§0.4-4：D-Bus/receipt 事件 + 有等待者时共享有界查询；tick 不产生返回边界）──
  const wakeSet = new Set();
  let wakeSeq = 0;      // T1-1：防止 reconcile 在途期间到达的事件唤醒丢失
  let tickTimer = null;
  let waiters = 0;
  let waitTicksTotal = 0; // n_wait 埋点（机械轮数，内部事件等待不计）
  let receiptWatcher = null;

  function wakeAll() {
    wakeSeq += 1;
    const rs = [...wakeSet];
    wakeSet.clear();
    for (const r of rs) r();
  }

  function stopReceiptWatcher() {
    const w = receiptWatcher;
    receiptWatcher = null;
    if (w) {
      try { w.close(); } catch { /* ignore */ }
    }
  }

  /** T1-1：监听 helperReceiptDir 落盘事件，仅用于即时唤醒前后台对账（终态仍由证据判定，轮询兜底）。 */
  function startReceiptWatcher() {
    if (closing || receiptWatcher) return;
    try {
      const w = fs.watch(policy.helperReceiptDir, { persistent: false }, (_eventType, filename) => {
        if (closing) return;
        const name = typeof filename === 'string'
          ? filename
          : (Buffer.isBuffer(filename) ? filename.toString('utf8') : '');
        if (!name) {
          wakeAll();
          return;
        }
        if (!name.endsWith('.receipt.json')) return;
        const handle = name.slice(0, -'.receipt.json'.length);
        if (!handle) return;
        wakeAll();
        watchLoop.requestObservation(handle);
      });
      if (typeof w.unref === 'function') w.unref();
      w.on('error', () => { stopReceiptWatcher(); });
      receiptWatcher = w;
    } catch {
      // inotify 不可用/配额不足时静默降级，D-Bus 订阅与轮询兜底仍在
      receiptWatcher = null;
    }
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
            }), (h, patch, rev) => store.applyEvidence(h, patch, { expectedRevision: rev, now: now() }));
            row = res.task;
          } catch { /* keep */ }
          return row;
        }
        if (inv && !row.systemd_invocation_id) {
          try {
            const res = await casWrite(handle, () => ({ systemd_invocation_id: inv }), (h, patch, rev) =>
              store.applyEvidence(h, patch, { expectedRevision: rev, now: now() }));
            row = res.task;
          } catch { /* 存储暂不可用：下个 tick 重试 */ }
        }
        const ev = snapshotEvidenceFromUnit(row, snap);
        if (ev) {
          try {
            const res = await casWrite(handle, (cur) => reduceTask(cur, ev), (h, patch, rev) =>
              store.applyEvidence(h, patch, { expectedRevision: rev, now: now() }));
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
        }), (h, patch, rev) => store.applyEvidence(h, patch, { expectedRevision: rev, now: now() }));
        return res.task || row;
      } catch { /* 存储暂不可用：下 tick 重试 */ }
    }
    return row;
  }

  // ───────────────────── 日志窗口与锚点（§2.4） ─────────────────────
  const { readOutputWindow, computeAnchor } = createOutputWindow({
    reader,
    readLimits,
    cursorSecret: policy.cursorSecret,
  });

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
        const seqBefore = wakeSeq;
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
        // T1-1：若 reconcile 在途期间收到新唤醒信号（receipt / D-Bus），不进入睡眠，立即补对账一次
        if (wakeSeq !== seqBefore) continue;
        const remaining = Math.max(1, deadline - monotonicNow());
        let waitTimer = null;
        try {
          await Promise.race([
            nextWake(),
            new Promise((resolve) => { waitTimer = setTimeout(resolve, remaining); if (waitTimer.unref) waitTimer.unref(); }),
            aborted,
          ].filter(Boolean));
        } finally {
          if (waitTimer) clearTimeout(waitTimer);
        }
      }
    } finally {
      if (onAbort && signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
      exitWait();
    }
  }

  // ───────────────────── 业务结果组装 ─────────────────────
  const resultBuilder = createResultBuilder({
    client,
    cgroupRoot,
    now,
    defaultAwaitTimeoutS,
    maxAwaitTimeoutS,
    confirmedStops,
    readOutputWindow,
    computeAnchor,
  });
  const {
    awaitArgs,
    commitStateOf,
    finalizeResult,
    toErrorResult,
    buildConflictRequestResult,
  } = resultBuilder;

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
            store.applyEvidence(h, patch, { expectedRevision: rev, now: now() }));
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
      try {
        fs.mkdirSync(policy.helperReceiptDir, { recursive: true, mode: 0o700 });
        fs.accessSync(policy.helperReceiptDir, fs.constants.R_OK | fs.constants.W_OK);
      } catch (dirErr) {
        const code = (dirErr && typeof dirErr.code === 'string') ? dirErr.code : 'EIO';
        throw errWith(
          'DEPENDENCY_UNAVAILABLE',
          `helperReceiptDir unavailable (${policy.helperReceiptDir}, ${code}). ` +
          `Fix: mkdir -p -m 0700 "${policy.helperReceiptDir}" && chmod 0700 "${policy.helperReceiptDir}"`,
        );
      }
      await store.open();               // flock(EX) + SQLite（installId 核对在 store.open 内）
      bootId = readBootId();            // 读取 bootId
      await client.connect();           // 真实 system bus
      const probe = await client.probe(); // Manager 可用 + 统一层级（B批 §2.1）
      const report = await recover();   // 恢复对账完成后才开放 Shell 能力
      setPhase('run');                  // D 批 §3.2：业务阶段计费起点
      ready = true;
      watchLoop.start();                // R06：显式启动自主观察泵
      startReceiptWatcher();            // T1-1：receipt 落盘事件即时唤醒前后台
      maintenance.scheduleExpirySweep(); // W2（Nova 改进）：启动到期清扫（unref 计时器）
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
    maintenance.cancel();         // D-① + W2：取消清理链并停止到期清扫
    stopReceiptWatcher();         // T1-1：释放 receipt 目录监听句柄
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
      const pendingCleanup = maintenance.getPendingHandles();
      if (pendingCleanup.length > 0) {
        recoveryReport.deviations.push({
          kind: 'cleanup_incomplete_on_shutdown',
          pending: pendingCleanup,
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
    // 有显式 requestId 用它；否则用可信 context.operationId；两者皆无 → 服务端生成一次性随机键 auto-<8hex>。
    let requestId;
    try {
      if (typeof args.requestId === 'string') requestId = validateRequestId(args.requestId, { name: 'requestId' });
      else if (context && typeof context.operationId === 'string') requestId = validateRequestId(context.operationId, { name: 'context.operationId' });
      else requestId = generateAutoRequestId();
    } catch (e) {
      return toErrorResult(e);
    }
    // R07 会话隔离：请求键的会话作用域键（宿主 sessionKey 的 SHA-256；无会话时为 null）。
    // 同时用于写入账本与后续 ShellAwait/ShellKill 的 requestId 定位，防止跨会话命中/误杀。
    const requestSessionKey = sessionScopeHash(context && context.sessionKey);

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
          request_session_key: requestSessionKey,
          // v4（ShellList）：任务行同步记录会话作用域，供只读枚举严格过滤。
          // 无 sessionKey 的调用方显式写 ''（而不是 NULL，NULL 只属于旧库历史行）。
          session_key: requestSessionKey ?? '',
        }, reservation);
      } catch (e) {
        // 内部码 REQUEST_CONFLICT / REQUEST_EXPIRED / REQUEST_SCOPE_CONFLICT → 公开 CONFLICT（不新增公开码）
        if (e && e.code === 'REQUEST_SCOPE_CONFLICT') {
          // 跨会话撞键：未创建任何任务，引导改用新 requestId（不泄漏他会话 handle）。
          return buildConflictRequestResult(requestId, 'REQUEST_SCOPE_CONFLICT');
        }
        if (e && (e.code === 'REQUEST_CONFLICT' || e.code === 'REQUEST_EXPIRED')) {
          let existing = null;
          if (e.code === 'REQUEST_CONFLICT' && typeof store.lookupRequest === 'function') {
            try {
              const found = await store.lookupRequest(requestId, { sessionKey: requestSessionKey });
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
            expectedRevision: row.revision, now: now(), patch: { cause: 'start_not_sent_cancelled' },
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
            now: now(),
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
            expectedRevision: row.revision, now: now(), patch: { cause: 'start_not_sent' },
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
    const quiet = args.quiet === true;
    if (requestCursor && tailLines != null) {
      return toErrorResult(errWith('INVALID_ARGUMENT', 'ShellAwait: "tail" and "cursor" are mutually exclusive.'), handle);
    }
    if (requestCursor && quiet) {
      return toErrorResult(errWith('INVALID_ARGUMENT', 'ShellAwait: "quiet" and "cursor" are mutually exclusive.'), handle);
    }
    const timeoutS = Number.isSafeInteger(args.timeout) ? args.timeout : (quiet ? maxAwaitTimeoutS : defaultAwaitTimeoutS);
    if (!handle && typeof args.requestId === 'string') {
      const resolved = await resolveRequestIdToHandle(args.requestId, context);
      if (resolved.errorResult) return resolved.errorResult;
      handle = resolved.handle;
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
        return await finalizeResult({ row, requestCursor, tailLines, quiet, partialReason: PARTIAL_REASON.LIMIT, budget: context.budget });
      }
      if (timeoutS <= 0) {
        // 仅快照：一次对账 + 窗口，不等待
        row = await reconcile(handle);
        return await finalizeResult({
          row, requestCursor, tailLines, quiet,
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
        quiet,
        partialReason,
        hint: waitOut.outcome === 'closing' ? '控制器已关闭；任务继续运行，可由新实例凭 nextAction.args 续查。' : '',
        budget: context.budget,
      });
      if (waitOut.outcome === 'closing' && result.meta.complete === false && result.data.nextAction) {
        result.data.nextAction = buildNextAction({
          kind: 'await',
          tool: 'ShellAwait',
          // 静默等终态沿用 maxAwaitTimeoutS 上限，其余保持既有 30s 默认（G1）。
          args: awaitArgs(waitOut.row.handle, null, quiet ? maxAwaitTimeoutS : defaultAwaitTimeoutS, { quiet, tailLines }),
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

  /**
   * R07：按 requestId 查请求墓碑并解析为 handle（ShellAwait / ShellKill 共用）。
   * missing 时允许本次调用内最多 3 次只读定位，间隔 100ms。
   * 会话隔离：sessionKey（sessionScopeHash 结果）限定查询作用域；跨会话墓碑视为 missing，
   * 不返回 handle、不触发 Stop。未命中仅表“本会话内未定位”，不推断任务未运行。
   */
  async function resolveRequestIdToHandle(requestId, context) {
    const sessionKey = sessionScopeHash(context && context.sessionKey);
    let lookup = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      lookup = await store.lookupRequest(requestId, { sessionKey }).catch((e) => ({ kind: 'error', error: e }));
      if (lookup && lookup.kind === 'found') break;
      if (lookup && lookup.kind === 'expired') break;
      if (attempt < 2) await new Promise((r) => { const t = setTimeout(r, 100); if (t.unref) t.unref(); });
    }
    if (!lookup || lookup.kind === 'missing' || lookup.kind === 'error') {
      return {
        errorResult: toErrorResult(
          errWith('NOT_FOUND', `requestId ${requestId} not located`),
          null,
          {
            requestId,
            nextAction: buildNextAction({ kind: 'needs_operator', resubmitAllowed: false, hint: '请求键在本会话内暂未定位：提交状态未确认，不得当作可安全重提；停止自动动作，交人工。' }),
          },
        ),
      };
    }
    if (lookup.kind === 'expired') {
      return { errorResult: buildConflictRequestResult(requestId, 'REQUEST_EXPIRED') };
    }
    return { handle: lookup.handle };
  }

  // ───────────────────── listTasks（ShellList） ─────────────────────

  /**
   * ShellList：本会话作用域内的只读任务枚举（v4）。
   * 严格只从可信 hostContext.sessionKey 经 sessionScopeHash 派生作用域；
   * 不读取任何 raw args 中的会话键，杜绝调用方通过参数伪造/越权。
   */
  async function listTasks(args = {}, context = {}) {
    return trackCall(() => listTasksInner(args, context));
  }

  async function listTasksInner(args, context) {
    try {
      validateListArgs(args);
    } catch (e) {
      return toErrorResult(e);
    }
    try {
      await ensureReady();
    } catch (e) {
      return toErrorResult(e);
    }
    const sessionKey = sessionScopeHash(context && context.sessionKey);
    const state = args.state === undefined ? 'active' : args.state;
    const limit = args.limit === undefined ? DEFAULT_LIST_LIMIT : args.limit;
    try {
      const res = await store.listTasks({ state, limit, sessionKey });
      const tasks = Array.isArray(res && res.tasks) ? res.tasks.map(compactListTask) : [];
      return {
        protocolVersion: 1,
        status: 'success',
        output: '',
        data: {
          state: res && res.state ? res.state : state,
          limit: res && Number.isSafeInteger(res.limit) ? res.limit : limit,
          count: tasks.length,
          hasMore: res && res.hasMore === true,
          tasks,
        },
        meta: { complete: true },
      };
    } catch (e) {
      return toErrorResult(e);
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

    let handle = typeof args.handle === 'string' ? args.handle : null;
    if (!handle && typeof args.requestId === 'string') {
      const resolved = await resolveRequestIdToHandle(args.requestId, context);
      if (resolved.errorResult) return resolved.errorResult;
      handle = resolved.handle;
    }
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
            (h, patch, rev) => store.applyEvidence(h, patch, { expectedRevision: rev, now: now() }));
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
            }), (h, patch, rev) => store.applyEvidence(h, patch, { expectedRevision: rev, now: now() }));
            row = ack.task;
          } catch (e) { ackErr = e; /* 持久化失败 → 不能宣称跨重启可证明；降 uncertain */ }
          if (ackErr) { stopSent = 'uncertain'; }
        } else {
          // 超时/断线：持久化 uncertain（能写时），不补发
          try {
            const u = await casWrite(handle, () => ({ stop_dispatch_state: 'uncertain' }),
              (h, patch, rev) => store.applyEvidence(h, patch, { expectedRevision: rev, now: now() }));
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
    listTasks,
    beginShutdown,
    shutdown,
    // D-① 清理链内省（仅 evidence/宿主诊断用；**不进协议结果、不进模型可见输出**）
    getCleanupStats: () => maintenance.getStats(),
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
    getMissingPropDiagnostics: () => resultBuilder.getMissingPropDiagnostics(),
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
