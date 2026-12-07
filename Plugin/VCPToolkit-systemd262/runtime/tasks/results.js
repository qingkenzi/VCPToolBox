'use strict';
/**
 * runtime/tasks/results.js — 任务控制器的纯逻辑层（结果构造 / 错误映射 / 快照归因）。
 *
 * 从 controller.js 按职责拆出（stage5，纯搬运，行为零变更）：
 *   - §2.7 错误码受控映射：mapControllerError / classifyStartError；
 *   - §2.3 结果构造：buildNextAction / buildPendingData / terminalOutcome /
 *     buildCancelledResult / buildErrorResult；
 *   - §2.6 snapshot→evidence 与取消归因降级：invocationToHex /
 *     snapshotEvidenceFromUnit / demoteCancelled。
 *   - 附带其唯一依赖的本地常量 DEFAULTS / SIGNAL_BY_NUMBER 与纯谓词 isPlainObject。
 *
 * 硬约束：本文件全部为**纯函数 / 纯常量**，无 I/O、无平台调用、无进程状态；
 * controller.js 仅负责编排（run/awaitTask/kill/initialize/shutdown）。
 */

const { TASK_STATE, TERMINATION, PARTIAL_REASON, isTerminalFinal } = require('./dto.js');

const DEFAULTS = Object.freeze({
  hostTimeoutMs: 120000,
  reserveMs: 2000,
  pollIntervalMs: 300,
  defaultAwaitTimeoutS: 30,
  readMaxRecords: 160,
  readMaxBytes: 12288,
  readTailSlackLines: 5,
  readTailSlackBytes: 512,
});

/** kill 外部信号号 → 信号名（snapshot 映射用；未映射 → null，不猜）。 */
const SIGNAL_BY_NUMBER = Object.freeze({
  1: 'HUP', 2: 'INT', 3: 'QUIT', 4: 'ILL', 5: 'TRAP', 6: 'ABRT',
  7: 'BUS', 8: 'FPE', 9: 'KILL', 11: 'SEGV', 13: 'PIPE', 15: 'TERM',
});

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// ────────────────────────────── §2.7 错误码受控映射（纯） ──────────────────────────────

/**
 * 内部错误码 → protocol-v1 公开码 + 可行动 message（纯函数，单元测试逐行断言）。
 * 归一化后不得出现 INTERNAL_ERROR 冒充下表场景（否则恢复件被抹 = 每次多一轮诊断环）。
 * @param {{code?: string, message?: string}} err
 * @returns {{ code: string, message: string, retryable: boolean }}
 */
function mapControllerError(err) {
  const code = err && typeof err.code === 'string' ? err.code : '';
  const raw = err && typeof err.message === 'string' ? err.message : '';
  switch (code) {
    case 'CURSOR_EXPIRED':
      return {
        code: 'INVALID_ARGUMENT',
        message: `cursor 已失效（日志轮转或位置不可用）：丢弃该 cursor，按可用范围从头重新读取（nextAction 不带 cursor 的续读即可）。${raw}`,
        retryable: false,
      };
    case 'INVALID_CURSOR':
    case 'CURSOR_VERSION':
      return {
        code: 'INVALID_ARGUMENT',
        message: `cursor 非法或未绑定本任务：使用上一次返回的 nextAction.args 原样续查。${raw}`,
        retryable: false,
      };
    case 'LOG_UNAVAILABLE':
      return {
        code: 'DEPENDENCY_UNAVAILABLE',
        message: '日志通道不可用（sd-journal 读取失败/超限显式失败）：任务状态不受影响，凭 handle 用 ShellAwait 续查。',
        retryable: true,
      };
    case 'STORE_LOCKED':
      return {
        code: 'DEPENDENCY_UNAVAILABLE',
        message: 'Shell 后端被另一实例持有（数据目录独占锁冲突）：Shell 能力暂不可用；ReadFile/WriteFile/EditFile/Search 不受影响。',
        retryable: false,
      };
    case 'STORE_NOT_OPEN':
    case 'STORE_CLOSED':
    case 'WORKER_START_FAILED':
    case 'WORKER_CRASHED':
    case 'WORKER_EXITED':
    case 'WORKER_TIMEOUT':
    case 'WORKER_POST_FAILED':
    case 'SCHEMA_TOO_NEW':
      return {
        code: 'IO_ERROR',
        message: '存储不可用，状态未固化：不要重发提交；凭 handle 续查（ShellAwait），待后端恢复。',
        retryable: false,
      };
    case 'REVISION_CONFLICT':
      return {
        code: 'IO_ERROR',
        message: '状态未固化（并发修订冲突，已重读重试仍失败）：凭 handle 续查，勿重发提交。',
        retryable: false,
      };
    case 'CONCURRENCY_LIMIT':
    case 'PENDING_LIMIT':
      return {
        code: 'IO_ERROR',
        message: '并发/待处理额度已满：任务未创建、未提交 systemd（无副作用），可稍后重试。',
        retryable: true,
      };
    case 'QUEUE_LIMIT':
      return {
        code: 'IO_ERROR',
        message: '存储队列繁忙：本次未写入、未提交 systemd（无副作用），可稍后重试。',
        retryable: true,
      };
    case 'IO_ERROR':
    case 'EIO':
    case 'ENOSPC':
    case 'EDQUOT':
    case 'EPERM':
    case 'EACCES':
    // E-9：任务存储的写引擎是 better-sqlite3，其原生错误码经
    //   store-worker normalizeError（原样透传 err.code）
    //   → store decorateError（原样透传，不归一化）
    // 到达本映射表。原表只覆盖 POSIX 码（EIO/ENOSPC/EDQUOT…），未覆盖 SQLITE_*，
    // 致真实存储写失败落入 default → INTERNAL_ERROR 且 message 被抹空，
    // 违反本函数自述「不得出现 INTERNAL_ERROR 冒充下表场景」（§2.7/§3.5）。
    // 以下按 SQLite 主错误码（sqlite3 前 8 位）穷举，语义均归"存储写入失败"。
    case 'SQLITE_IOERR':
    case 'SQLITE_BUSY':
    case 'SQLITE_LOCKED':
    case 'SQLITE_FULL':
    case 'SQLITE_READONLY':
    case 'SQLITE_CANTOPEN':
    case 'SQLITE_CORRUPT':
    case 'SQLITE_NOTADB':
      return {
        code: 'IO_ERROR',
        message: '存储写入失败，状态未固化：凭 handle 续查，勿重发提交。',
        retryable: false,
      };
    case 'INVALID_ARGUMENT':
    case 'SPEC_INVALID':
    case 'IDENTITY_INVALID':
    case 'INVALID_NAME':
      return {
        code: 'INVALID_ARGUMENT',
        message: `参数非法：${raw || '字段不符合合同'}（见允许形态后修正）`,
        retryable: false,
      };
    case 'NOT_FOUND':
      return {
        code: 'INVALID_ARGUMENT',
        message: `handle/requestId 不对应本会话已登记任务（不据此推断任务未运行）：${raw}`,
        retryable: false,
      };
    case 'ABORTED':
    case 'CANCELLED':
    case 'ABORT_ERR':
      return { code: 'CANCELLED', message: '操作被取消。', retryable: false };
    case 'DEPENDENCY_UNAVAILABLE':
    case 'PROBE_FAILED':
      return {
        code: 'DEPENDENCY_UNAVAILABLE',
        message: `依赖不可用：${raw || 'systemd 连接/探测失败'}`,
        retryable: false,
      };
    // 原生模块 dlopen / 解释器 ABI 不匹配（E-11）：归为依赖不可用，给可行动指向。
    // 否则 ERR_DLOPEN_FAILED 落入 default → INTERNAL_ERROR 且 message 被抹空，
    // 调用方（含 Agent）只看到“框架坏了”，无法知道是解释器/ABI 问题。
    case 'ERR_DLOPEN_FAILED':
    case 'MODULE_NOT_FOUND':
    case 'ERR_MODULE_LOAD':
      return {
        code: 'DEPENDENCY_UNAVAILABLE',
        message: `Shell 后端原生依赖不可用（宿主 node ${process.version}, ABI ${process.versions.modules}）：${raw || 'dlopen 失败'}。` +
          'ReadFile/WriteFile/EditFile/Search 不受影响。',
        retryable: false,
      };
    case 'CONNECTION_CLOSED':
      return {
        code: 'DEPENDENCY_UNAVAILABLE',
        message: '与 systemd 的连接已关闭：凭 handle 续查，勿重发提交。',
        retryable: false,
      };
    case 'RUNTIME_CLOSED':
      return { code: 'RUNTIME_CLOSED', message: '控制器已进入关闭流程，停止受理新调用。', retryable: false };
    case 'TIMEOUT':
      return {
        code: 'TIMEOUT',
        message: '平台查询超时：任务状态未变，凭 handle 用 ShellAwait 续查。',
        retryable: true,
      };
    default:
      return { code: 'INTERNAL_ERROR', message: '', retryable: false };
  }
}

/**
 * client.start 失败分类（§2.2 步骤 6 / 手册 §6 故障判定表，纯函数）：
 *  - 'rejected'：可确认请求未创建 unit（客户端校验拒绝 / systemd manager 明确拒绝）→ 安全错误；
 *  - 'uncertain'：超时/断线/中止/未知传输错误 → start_outcome=uncertain，禁止重发。
 * @returns {'rejected'|'uncertain'}
 */
function classifyStartError(err) {
  const code = err && err.code;
  // 客户端侧校验（spec/identity）在上总线之前抛出：绝未发送 → 确认未创建
  if (code === 'SPEC_INVALID' || code === 'IDENTITY_INVALID' || code === 'INVALID_ARGUMENT') return 'rejected';
  const name = err && typeof err.name === 'string' ? err.name : '';
  // systemd manager 返回的方法错误 = 请求已处理且被拒绝（unit 未创建）
  if (name.startsWith('org.freedesktop.systemd1.')) return 'rejected';
  // D-Bus 传输层错误（NoReply/Disconnected/Timeout）与未知错误：无法确认是否已创建
  return 'uncertain';
}

/**
 * A①（2026-12-05 fail-open 审计）：判断 inspect 失败是否属「传输层瞬态故障」。
 *
 * 背景：清理链（runCleanupQueue）原先对所有 inspect 异常一律 `settled = true`，
 * 注释写的是「unit 已 GC / 暂不可读：视为已无需清理」。但 D-Bus 瞬时故障
 * （TIMEOUT / 连接断开 / 调用中止）同样会落进同一个 catch，被误判为
 * 「unit 已消失、无需清理」→ 残留 unit 就此漏清。
 *
 * 判据反转（保守优先）：**只在明确是瞬态故障时**才返回 true（保持未收尾、走有界重试）；
 * 其余未知错误维持既有宽容行为（视为幂等成功），避免收紧过度引发新的重试风暴。
 *
 * @param {any} err inspect 抛出的错误
 * @returns {boolean} true = 瞬态故障，不得当作「unit 已消失」
 */
function isTransientInspectError(err) {
  if (!err) return false;
  const code = err.code;
  if (code === 'TIMEOUT' || code === 'CONNECTION_CLOSED' || code === 'RUNTIME_CLOSED' || code === 'ABORTED') {
    return true;
  }
  const name = typeof err.name === 'string' ? err.name : '';
  if (/^org\.freedesktop\.DBus\.Error\.(NoReply|Disconnected|Timeout|NoNetwork|LimitedResources|FileNotFound)$/.test(name)) {
    return true;
  }
  const msg = typeof err.message === 'string' ? err.message : '';
  if (/timed out|connection (is )?closed|disconnected/i.test(msg)) return true;
  return false;
}

// ────────────────────────────── §2.3 结果构造（纯） ──────────────────────────────

/** C5：needs_operator 的 hint 不得包含"继续动作/重提"指引（契约级 fail-closed）。 */
const NEEDS_OPERATOR_ACTION_HINT =
  /可重试|重新提交|重发|新的请求键|可凭新一次调用|可安全重试|再次查询|再次读|续查|再试/;

/**
 * DRC（Decision-Relevance Criterion）—— 模型面 `data` 的**唯一事实源**（R11-D 机制）。
 *
 * 判据：字段属模型面 ⟺「Agent 最优下一步语义决策」依赖其取值；否则为物理/机械量，须下沉。
 * 纪律：新增键必须显式登记于此（并同步 `plugin-manifest.json`），否则被 assertAgentDataSurface 拒绝。
 * 注：Shell 与文件工具两套面共存（合同 §1.4：共享字段 ≠ 共享实现）。本集只约束控制器结果。
 */
const AGENT_DATA_KEYS = new Set([
  // 引用 / 导航：决定「下一步调什么」
  'handle',
  'cursor',
  'nextAction',
  'requestId',
  // 场景结论：决定「任务怎样了 / 我该怎样」
  'commitState',
  'cause',
  'kill',
  // 结果完整性 / 只读定位
  'records',
  'requestExpired',
  // W1（Nova 改进 2026-10-09）：Shell 终止事实 —— 数字退出码 / 信号名。
  // 协议 §4 要求“保留退出码”；二者属“能改变 Agent 恢复策略”的决策相关量
  // （127=命令不存在→不重试；137=OOM→可重试），故登记为模型面。
  'exitCode',
  'signal',
  // 262 实战优化（2026-12-05）：
  // - remainingLines / remainingBytes：limit 分页剩余体量，辅助决策续翻还是直切 tail；
  // - elapsedSec / cpuMs：长任务空超时活性心跳，区分正常推进与假死挂起；
  // - existingHandle / existingState：CONFLICT 撞键时原任务摘要，辅助决策对账还是换新键。
  'remainingLines',
  'remainingBytes',
  'remainingLowerBound',
  'elapsedSec',
  'cpuMs',
  'existingHandle',
  'existingState',
]);

/**
 * DRC 过滤：只保留已登记的模型面键。未登记键（encoding / waitTicks / attribution / stopUnit /
 * logUnavailable 等内部机械量或诊断过程）在此被剥离，绝不进入协议结果与模型面。
 * 此即“fail-closed”在**模型面**的含义：未声明的键永远到不了 Agent。
 */
function filterAgentDataSurface(data) {
  if (!isPlainObject(data)) return data;
  const out = {};
  for (const k of Object.keys(data)) {
    if (AGENT_DATA_KEYS.has(k)) out[k] = data[k];
  }
  return out;
}

/** 诊断/测试用：列出未登记的键（不修改输入）。 */
function unknownAgentDataKeys(data) {
  return isPlainObject(data) ? Object.keys(data).filter((k) => !AGENT_DATA_KEYS.has(k)) : [];
}

/**
 * 构造 nextAction（受控结构；args 为唯一「照抄执行」来源，G3）。
 * @param {{kind:'await'|'reread'|'none'|'needs_operator', tool?:string|null,
 *          args?:object|null, resubmitAllowed:boolean, hint?:string}} spec
 */
function buildNextAction({ kind, tool = null, args = null, resubmitAllowed = false, hint = '' }) {
  if (!['await', 'reread', 'none', 'needs_operator'].includes(kind)) {
    throw new TypeError(`buildNextAction: unknown kind "${kind}"`);
  }
  if (kind === 'await' || kind === 'reread') {
    if (tool !== 'ShellAwait') throw new TypeError(`buildNextAction: ${kind} requires tool ShellAwait`);
    // R07：恢复引用可以是 handle，也可以是 requestId（C5：args 必含 handle 或 requestId）。
    if (!isPlainObject(args) ||
        (typeof args.handle !== 'string' && typeof args.requestId !== 'string')) {
      throw new TypeError(`buildNextAction: ${kind} requires args.handle or args.requestId`);
    }
  } else {
    tool = null;
    args = null;
    // C5：needs_operator 必须停止自动动作、交人工；hint 携带动作/重提指引即违约，拒收。
    if (kind === 'needs_operator' && typeof hint === 'string' && hint && NEEDS_OPERATOR_ACTION_HINT.test(hint)) {
      throw new TypeError(
        'buildNextAction: needs_operator hint must not instruct an action/resubmit; it must stop automatic actions.'
      );
    }
  }
  const out = { kind, tool, args, resubmitAllowed: resubmitAllowed === true };
  if (typeof hint === 'string' && hint) out.hint = hint;
  return out;
}

/**
 * 未终结/uncertain 返回体的 data 部分（J2 成套携带；G4：已受理一律 resubmitAllowed=false）。
 * @param {{handle:string, cursor:string|null, commitState:'unknown'|'submitted'|null,
 *          nextAction:object, extra?:object}} p
 */
function buildPendingData({ handle, cursor, commitState, nextAction, extra = {} }) {
  if (typeof handle !== 'string' || !handle) throw new TypeError('buildPendingData: handle required');
  if (!isPlainObject(nextAction)) throw new TypeError('buildPendingData: nextAction required');
  const data = {
    handle,
    cursor: cursor === undefined ? null : cursor,
    commitState: commitState === undefined ? null : commitState,
    nextAction,
  };
  // DRC fail-closed：extra 只接受已声明的模型面键；未声明键（encoding/records/waitTicks 等内部机械量）
  // 在此静默丢弃（不在协议层抛错，避免把畸形结果透传给 Agent）。
  for (const k of Object.keys(extra)) {
    if (!AGENT_DATA_KEYS.has(k)) continue;
    data[k] = extra[k];
  }
  return data;
}

/** 终态是否为「ShellRun/Await 观察到非零完成」→ COMMAND_FAILED 且保留输出（§11）。 */
function terminalOutcome(row) {
  switch (row.state) {
    case TASK_STATE.SUCCEEDED: return { status: 'success', code: null };
    case TASK_STATE.FAILED: return { status: 'error', code: 'COMMAND_FAILED' };
    case TASK_STATE.TIMED_OUT: return { status: 'error', code: 'TIMEOUT' };
    case TASK_STATE.CANCELLED: return { status: 'cancelled', code: 'CANCELLED' };
    default: return { status: 'success', code: null }; // unknown：由调用方按 pending 处理
  }
}

/** 取消（本次等待/启动前取消）返回体：顶层 error/CANCELLED 由 wrap 保证。
 *  无 handle = 任务未创建（无副作用，可安全重试）；有 handle = 任务继续运行，凭续接引用续查。 */
function buildCancelledResult({ handle = null, cursor = null, message, taskState = null }) {
  const data = {
    cursor: cursor === undefined ? null : cursor,
    commitState: null,
    nextAction: handle
      ? buildNextAction({
          kind: 'await',
          tool: 'ShellAwait',
          args: { handle, timeout: DEFAULTS.defaultAwaitTimeoutS, ...(cursor ? { cursor } : {}) },
          resubmitAllowed: false,
          hint: '任务未被取消，仅本次调用被取消；凭 nextAction.args 续查。',
        })
      : buildNextAction({ kind: 'none', resubmitAllowed: true, hint: '任务未创建，无副作用，可安全重试。' }),
  };
  if (handle) data.handle = handle;
  const result = {
    protocolVersion: 1,
    status: 'cancelled',
    output: '',
    data,
    meta: { complete: false, partialReason: handle ? PARTIAL_REASON.RUNNING : PARTIAL_REASON.UNKNOWN },
    error: { code: 'CANCELLED', message: message || 'The operation was cancelled.', retryable: false },
  };
  if (handle) result.task = { state: taskState || 'running', handle };
  return result;
}

/**
 * §2.7/§2.6：把任意内部错误转成 protocol-v1 错误结果（返回而非 throw，保住 message 透传）。
 * @param {{tool?:string, err:Error, handle?:string|null, data?:object, meta?:object}} p
 */
function buildErrorResult({ err, handle = null, data = {}, meta = {}, taskState = null }) {
  const mapped = mapControllerError(err);
  const result = {
    protocolVersion: 1,
    status: 'error',
    output: '',
    data: filterAgentDataSurface(data), // DRC：未登记键（如内部机械量）一律剥除
    meta: { complete: false, ...meta },
    error: { code: mapped.code, message: mapped.message, retryable: mapped.retryable },
  };
  // C1 不变量（与 runtime/result.js 同款）：complete===false 时必须有 partialReason，
  // 否则违反协议；调用方漏传时此处兜底为 unknown（不改变既有调用方的取值）。
  if (result.meta.complete === false && !result.meta.partialReason) {
    result.meta.partialReason = PARTIAL_REASON.UNKNOWN;
  }
  if (handle && result.data.handle === undefined) result.data.handle = handle;
  if (handle && taskState) result.task = { state: taskState, handle };
  // 意图未登记（handle 未固化）时不得承诺“凭 handle 续查”：文案必须与实际可行动一致（§2.7）
  if (!handle && mapped.code === 'IO_ERROR' && /凭 handle/.test(result.error.message)) {
    result.error.message = '存储写入失败，任务未记录、未提交 systemd（无副作用）：可稍后重试。';
  }
  if (mapped.code === 'INTERNAL_ERROR') {
    // 统一文案，不外传内部诊断（result.js 同款口径）
    result.error.message = '';
  }
  return result;
}

// ────────────────────────────── snapshot → evidence（纯） ──────────────────────────────

/** D-Bus InvocationID（ay 字节数组/Buffer/带杠字符串）→ 32hex。 */
function invocationToHex(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') {
    const s = v.replace(/-/g, '').toLowerCase();
    return /^[0-9a-f]{1,64}$/.test(s) ? s : null;
  }
  if (Buffer.isBuffer(v) || v instanceof Uint8Array || Array.isArray(v)) {
    const b = Buffer.from(v);
    return b.length > 0 ? b.toString('hex') : null;
  }
  return null;
}

/**
 * 同身份 systemd 快照 → 可归并 evidence（纯；receipt 缺失时的兜底事实，§8）。
 *
 * 实机依据（G0 采样）：ExecMainCode 0=成功退出 1=退出码失败 2=被信号 3=core-dump；
 * ExecMainStatus = 退出码或信号号。serviceResult 以 unit Result 原值透传。
 *
 * 硬约束（C 批 §2.6/§4）：stop_requested 行不适用——被停止任务的 unit 属性可能是
 * success/0 而 receipt 为 killed/TERM，快照先行会抢先确认 succeeded、吞掉 cancelled
 * 归因；停止行只认 receipt。
 *
 * @returns {object|null} evidence 或 null（不可用/未终结/不适用）
 */
function snapshotEvidenceFromUnit(row, snap) {
  if (!isPlainObject(row) || !isPlainObject(snap)) return null;
  if (row.stop_requested_at !== null && row.stop_requested_at !== undefined) return null;
  if (isTerminalFinal(row.state)) return null;
  if (!snap.unit || snap.unit !== row.unit) return null;
  if (snap.loadState === 'not-found' || snap.loadState === 'not-loaded') return null;
  if (snap.activeState !== 'inactive' && snap.activeState !== 'failed') return null; // 未终结
  const serviceResult = typeof snap.result === 'string' && snap.result ? snap.result : null;
  if (!serviceResult) return null; // 无结果属性 → 证据不足，不猜
  const inv = invocationToHex(snap.invocationId);
  if (!inv) return null; // 无 invocation：同身份身份不明，拒绝按 unit 猜（§8）
  const code = Number.isInteger(snap.execMainCode) ? snap.execMainCode : null;
  const st = Number.isInteger(snap.execMainStatus) ? snap.execMainStatus : null;
  let exitKind = null;
  let exitStatus = null;
  if (code === 0 || code === 1) {
    exitKind = 'exited';
    exitStatus = st === null ? (code === 0 ? '0' : null) : String(st);
  } else if (code === 2) {
    exitKind = 'killed';
    exitStatus = st === null ? null : (SIGNAL_BY_NUMBER[st] || null);
  } else if (code === 3) {
    exitKind = 'dumped';
    exitStatus = st === null ? null : (SIGNAL_BY_NUMBER[st] || null);
  }
  return {
    kind: 'snapshot',
    unit: row.unit,
    systemdInvocationId: inv,
    serviceResult,
    exitKind,
    exitStatus,
    bootId: row.boot_id,
  };
}

/**
 * §2.6 归因降级（纯函数）：StopUnit 未确认生效 → 不得对外宣称 cancelled。
 * 保留：reducer 原始判定在 data.attribution.reducedState；意图登记事实在 stopRequested。
 * @param {object} result 已组装的 protocol-v1 终结结果（state=cancelled）
 * @param {'confirmed'|'uncertain'|'not_sent'|'not_needed'|'unconfirmed'} stopSent
 * @param {object} row 最新任务行
 */
/**
 * B-5（2026-10-10）：`hint` 为可选覆盖（cgroup 未回收等**另一类**归因不足）。
 * 缺省文案与既有行为完全一致（不改变旧调用点语义）。
 */
function demoteCancelled(result, stopSent, row, hint) {
  result.status = 'success';
  delete result.error;
  result.task = {
    ...result.task,
    state: TASK_STATE.UNKNOWN,
    termination: stopSent === 'uncertain' ? TERMINATION.UNKNOWN : TERMINATION.REQUESTED,
  };
  result.meta = { ...result.meta, complete: false, partialReason: PARTIAL_REASON.UNVERIFIED_TERMINATION };
  result.data = {
    ...result.data,
    // DRC：只保留“结论”（真实 cause，如 'signal'）+ 唯一意图接口（nextAction）。
    // 原始归因枚举（attribution.stopUnit/reducedState/stopRequested）属**过程**，其结论已在
    // task.termination 与 nextAction 中表达 → 下沉，不进模型面（D-D）。
    // 保留 reducer 已判定的真实 cause，不抹成 'unknown'：归因不足指的是“谁发的停止信号”，
    // 不是“进程为何退出”，两者不可混淆。
    cause: row.cause || PARTIAL_REASON.UNKNOWN,
    nextAction: buildNextAction({
      kind: 'needs_operator',
      resubmitAllowed: false,
      hint: hint || '终止归因无法证明：停止意图已登记但 StopUnit 未确认生效，需运维核对。',
    }),
  };
  return result;
}

/**
 * B-5（2026-10-10）：cgroup 回收**独立证据**（纯函数，可注入 fs/root 便于单测）。
 *
 * 依据：systemd 停止 transient unit 时（KillMode=control-group + ExitType=cgroup），
 * 只有整棵 cgroup 树回收完毕、cgroup 被移除后，unit 才进入 inactive/failed。
 * 因此“unit 已终态”**不等于**“cgroup 已空”；本函数把后者变成可读证据。
 *
 * 读 `<cgroupRoot><controlGroup>/cgroup.events`：
 *   - `populated 0`  → false（空，回收完成）
 *   - `populated 1`  → true （仍有进程，**不得宣称 cancelled**）
 *   - 文件/目录不存在 → false（systemd 已删除该 cgroup ⇒ 空）
 *   - 其它错误或入参非法 → null（未知；**不据此降级**，保持既有行为）
 *
 * @param {string} controlGroup unit 的 ControlGroup 属性（cgroupfs 绝对路径，如 /system.slice/x.service）
 * @param {{fs?:object, root?:string}} [opts]
 * @returns {boolean|null}
 */
function cgroupPopulated(controlGroup, opts = {}) {
  const fsMod = opts.fs || require('node:fs');
  const root = typeof opts.root === 'string' && opts.root.length > 0 ? opts.root.replace(/\/+$/, '') : '/sys/fs/cgroup';
  if (typeof controlGroup !== 'string' || controlGroup.length === 0 || controlGroup[0] !== '/') return null;
  let text;
  try {
    text = fsMod.readFileSync(`${root}${controlGroup}/cgroup.events`, 'utf8');
  } catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return false; // cgroup 已被 systemd 删除 ⇒ 空
    return null; // 权限/IO 等未知 → 不降级
  }
  const m = /^populated\s+([01])\s*$/m.exec(text);
  if (!m) return null;
  return m[1] === '1';
}

/**
 * 262 实战优化（2026-12-05）：读取 unit 的 cgroup v2 累计 CPU 耗时（毫秒，纯函数可注入 fs/root）。
 * 读 `<cgroupRoot><controlGroup>/cpu.stat` 中的 `usage_usec`，不可用或缺失时返回 null。
 */
function cgroupCpuUsageMs(controlGroup, opts = {}) {
  const fsMod = opts.fs || require('node:fs');
  const root = typeof opts.root === 'string' && opts.root.length > 0 ? opts.root.replace(/\/+$/, '') : '/sys/fs/cgroup';
  if (typeof controlGroup !== 'string' || controlGroup.length === 0 || controlGroup[0] !== '/') return null;
  let text;
  try {
    text = fsMod.readFileSync(`${root}${controlGroup}/cpu.stat`, 'utf8');
  } catch {
    return null;
  }
  const m = /^usage_usec\s+(\d+)\s*$/m.exec(text);
  if (!m) return null;
  const usec = Number(m[1]);
  return Number.isFinite(usec) && usec >= 0 ? Math.floor(usec / 1000) : null;
}

/**
 * W1（Nova 改进 2026-10-09）：Shell 终止事实 → 模型面字段（协议 §4“保留退出码与有效输出”）。
 *
 * 源 = reducer 落库的 exit_kind / exit_status（§6 receipt 值域契约）：
 *   - exit_kind='exited'          → { exitCode: <number> }（含 0）
 *   - exit_kind='killed'/'dumped' → { signal: <信号名> }
 *   - 其余 / 缺证据               → {}（不伪造）
 * 纯函数：无 I/O、无平台调用，可独立单测。
 */
function exitFactsFor(row) {
  if (!isPlainObject(row)) return {};
  const kind = row.exit_kind;
  const status = row.exit_status;
  if (kind === 'exited' && status !== null && status !== undefined) {
    const n = Number(status);
    return Number.isSafeInteger(n) ? { exitCode: n } : {};
  }
  if ((kind === 'killed' || kind === 'dumped') && typeof status === 'string' && status) {
    return { signal: status };
  }
  return {};
}

module.exports = {
  // R01：纯谓词 isPlainObject 既在文件内使用，也必须对外导出——controller.js 直接解构
  // 导入它；缺失会导致真实构造 createTaskController 抛 "isPlainObject is not a function"
  // （审计基线的构造阻断）。不新造第二份实现：本处即文件内已定义的同一函数。
  isPlainObject,
  mapControllerError,
  classifyStartError,
  buildNextAction,
  buildPendingData,
  AGENT_DATA_KEYS,
  filterAgentDataSurface,
  unknownAgentDataKeys,
  terminalOutcome,
  buildCancelledResult,
  buildErrorResult,
  invocationToHex,
  snapshotEvidenceFromUnit,
  demoteCancelled,
  cgroupPopulated,
  cgroupCpuUsageMs,
  isTransientInspectError,
  exitFactsFor,
  DEFAULTS,
  SIGNAL_BY_NUMBER,
};
