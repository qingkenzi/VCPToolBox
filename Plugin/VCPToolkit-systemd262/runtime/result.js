'use strict';
/**
 * runtime/result.js
 * 结果归一化：legacy 与 protocol-v1 两条转换路径（手册 §11 新旧结果桥接）。
 *
 * 路由规则（§11）：
 *  - registry entry 新增 resultKind='legacy'|'protocol-v1'，缺失默认 legacy。
 *  - runtime 按声明走唯一转换路径；不根据对象里是否有 status 猜类型。
 *  - protocol-v1 结果严格校验；runtime 填可信 tool 与 invocationId，
 *    adapter 不得伪造来源。
 *  - wrap 对 status=cancelled 也必须顶层 error/CANCELLED，
 *    不因"不等于 error"而误报 success。
 *  - 新增预期错误码只接受有限集合的受控映射，不把任意异常 message 向外透传。
 */

const SHELL_TOOLS = new Set(['ShellRun', 'ShellAwait', 'ShellKill', 'ShellList']);
const { isValidState, isTerminalFinal } = require('./tasks/dto.js');

/**
 * protocol-v1 允许的公开状态集合（§11、§4）。
 * 注意：cancelled 在 protocol-v1 中是合法状态，但 wrap 时必须映射为顶层 error。
 */
const PROTOCOL_STATUS = new Set(['success', 'error', 'cancelled']);

/** 允许由工具声明的错误码白名单（受控映射；未列入者一律归一为 INTERNAL_ERROR）。 */
const ALLOWED_ERROR_CODES = new Set([
  'INVALID_ARGUMENT',
  'NOT_FOUND',
  'PERMISSION_DENIED',
  'CANCELLED',
  'COMMAND_FAILED',
  'IO_ERROR',
  'UNSUPPORTED_CONTENT',
  'DEPENDENCY_UNAVAILABLE',
  'TIMEOUT',
  'RUNTIME_CLOSED',
  'INTERNAL_ERROR',
  // 确定性 CAS（EditFile expectedHash）：资源在读取后被并发修改。
  // 归入“不可重试的预期冲突”，与 IO_ERROR 区分开，使 Agent 能直接换“重读-重试”策略。
  'CONFLICT',
]);

/**
 * meta.partialReason 的**协议级唯一取值域**（C6：已抽出到零依赖的 constants 模块，
 * 由框架域与本构造共用，不再与 runtime/tasks/dto.js 各存一份）。
 * 语义与纪律见 runtime/constants/partial-reason.js。
 */
const { PARTIAL_REASON: PARTIAL_REASONS, PARTIAL_REASON_VALUES } = require('./constants/partial-reason.js');

/**
 * Node/系统原生错误码 → 框架规范码 的翻译表（受控有限映射）。
 *
 * 职责区分（唯一事实源原则）：
 *  - 本表：**外部码 → 规范码** 的输入侧翻译。
 *  - ALLOWED_ERROR_CODES：**规范码全集**（定义域）。
 *  两者不可互相替代：本表的输出必须落在 ALLOWED_ERROR_CODES 内。
 *
 * 注意：本表**不**列规范码自身——规范码由 normalizeCode 先查白名单命中（I4 幂等）。
 * 若在此重复列规范码，一旦两者失同步又会制造新的双份事实源。
 */
const NATIVE_CODE_TRANSLATION = Object.freeze({
  ERR_INVALID_ARG_TYPE: 'INVALID_ARGUMENT',
  EINVAL: 'INVALID_ARGUMENT',
  // W-5（2026-10-04）：路径里有一段不是目录（典型：误写成 "文件/子路径"）。
  // 这是**调用方传参**的用法错误，不是框架内部故障——与 EISDIR（工具层归 INVALID_ARGUMENT）对称。
  // 修复前归 INTERNAL_ERROR，调用方（含 Agent）收到无行动指向的"内部故障"。
  ENOTDIR: 'INVALID_ARGUMENT',
  ENOENT: 'NOT_FOUND',
  EACCES: 'PERMISSION_DENIED',
  EPERM: 'PERMISSION_DENIED',
  ABORT_ERR: 'CANCELLED',
  ETIMEDOUT: 'TIMEOUT',
  // W3（2026-10-05）：补全 POSIX 写/发布族。此前只有 atomic-write/file-evidence 在本地手写映射，
  // 且 EACCES/EPERM 被据坍缩为 IO_ERROR；中央表缺键又会让“直接抛原 error”落到 INTERNAL_ERROR。
  // 现把工具层会遇到的真实 POSIX 码集中在此（单一事实源），file-evidence 只回填原码。
  // 分派与 map-controller-error 一致：写错族→IO_ERROR；名称/类型错→INVALID_ARGUMENT；
  // 已存在（新建互斥被拒）→CONFLICT（确定性冲突）。
  EEXIST: 'CONFLICT',
  EISDIR: 'INVALID_ARGUMENT',
  ENAMETOOLONG: 'INVALID_ARGUMENT',
  ELOOP: 'INVALID_ARGUMENT',
  ENOSPC: 'IO_ERROR',
  EROFS: 'IO_ERROR',
  EDQUOT: 'IO_ERROR',
  EXDEV: 'IO_ERROR',
  EIO: 'IO_ERROR',
  EBUSY: 'IO_ERROR',
  EFAULT: 'IO_ERROR',
  ENOTSUP: 'IO_ERROR',
  EOPNOTSUPP: 'IO_ERROR',
  // 依赖加载失败（E-8）：原生模块 .node 无法加载（如 ABI 不匹配）→ 依赖不可用。
  // 语义无歧义：ERR_DLOPEN_FAILED 只由 dlopen 原生扩展失败产生。
  ERR_DLOPEN_FAILED: 'DEPENDENCY_UNAVAILABLE',
  // 模块解析失败 → 依赖不可用。init 语境下（插件加载依赖链）即为第三方包缺失；
  // 对"找不到模块"给出 DEPENDENCY_UNAVAILABLE 比 INTERNAL_ERROR 更有行动指向（可重装依赖）。
  MODULE_NOT_FOUND: 'DEPENDENCY_UNAVAILABLE',
  // C2：内部取消哨兵（deadline.js / systemd.js / systemd-dbus.js / journal.js /
  // controller.js 均有产出）。与 map-controller-error 的取消族保持一致：
  // ABORTED → CANCELLED；此前该哨兵落到此表之外，被闭合为 INTERNAL_ERROR。
  ABORTED: 'CANCELLED',
});

/**
 * 允许**透传工具原始 message** 的受控码白名单（W4）。
 *
 * 政策：只有那些 message 由工具自己构造、不外泄命令原文/内部路径的码才可透传：
 *   - INVALID_ARGUMENT：入参错误，工具已自行校验，message 面向调用方（如“expectedHash 须 64hex”）；
 *   - CONFLICT：并发/前置条件冲突，message 给出重读重试指引；
 *   - UNSUPPORTED_CONTENT：内容/尺寸不受支持，message 给出转码/缩小范围指引（如 iconv 提示）。
 * 其余码（尤其 IO_ERROR / PERMISSION_DENIED / COMMAND_FAILED）一律走固定安全文案——
 * 否则 Node 的 `EACCES: ... rename '/opt/...vcp-tmp-...' -> '/opt/.../target'` 会连内部路径一起透出。
 */
const MESSAGE_PASSTHROUGH_CODES = new Set([
  'INVALID_ARGUMENT',
  'CONFLICT',
  'UNSUPPORTED_CONTENT',
]);

/** 对外统一文案：不泄露内部诊断（§11）。 */
const PUBLIC_INTERNAL_ERROR = 'The operation failed unexpectedly.';

/**
 * 受控码 → 对外安全文案（唯一事实源；runtime.js / entry 复用，不再各写一份）。
 * 仅 INVALID_ARGUMENT / CONFLICT 等允许透传工具原始 message（诊断价值高），
 * 其余码用固定安全文案，避免命令原文/内部路径外泄。
 */
const SAFE_ERROR_MESSAGES = Object.freeze({
  NOT_FOUND: 'The file or path was not found.',
  PERMISSION_DENIED: 'Permission denied.',
  // R11 §4.1：原文案 "before it started" 与事实相反——CANCELLED 也来自运行中取消
  // （mapControllerError 的 ABORTED/CANCELLED/ABORT_ERR 族、buildCancelledResult 的
  //  "task keeps running"），改用中性描述，不再谎称取消发生在开始前。
  CANCELLED: 'The operation was cancelled.',
  COMMAND_FAILED: 'The command failed.',
  IO_ERROR: 'A file I/O error occurred.',
  UNSUPPORTED_CONTENT: 'The content is not supported.',
  DEPENDENCY_UNAVAILABLE: 'A required dependency is unavailable.',
  TIMEOUT: 'The operation timed out.',
  RUNTIME_CLOSED: 'Runtime is closed.',
  CONFLICT: 'The resource changed concurrently.',
});

function fail(message, code = 'INTERNAL_ERROR') {
  const error = new Error(message);
  error.code = code;
  throw error;
}

/**
 * R04 统一失败结果构造（纯函数）：runtime/入口不再各自复制失败结构。
 * 返回 protocol-v1 internal（status=error），确保带 tool/invocationId。
 * C1（2026-10-05 修正）：本构造器服务 runtime/入口的**终态边界失败**（RUNTIME_CLOSED /
 * INVALID_ARGUMENT / 未知工具 / INTERNAL_ERROR / 预算前取消 / decode 失败 / executor 抛出 /
 * 初始化失败），错误本身即完整答复，故 meta.complete 默认 true，与工具侧终态错误
 * （EditFile/ReadFile 的 CONFLICT、UNSUPPORTED_CONTENT 均 complete=true）保持一致。
 *
 * 不变量（与 normalizeProtocolV1 同款）：complete===false 时**必须**有 partialReason；
 * 调用方显式传 complete:false 表达"未终结"时，此处自动补 partialReason（非法取值回落 unknown），
 * 绝不返回 complete=false 却不带 partialReason。
 *
 * @param {{tool?:string, invocationId?:string, code:string, message?:string, data?:object,
 *          complete?:boolean, partialReason?:string}} p
 */
function createFailureResult({ tool, invocationId, code, message, data, complete = true, partialReason } = {}) {
  const normCode = normalizeCode(code);
  // R04：CONFLICT 等正常可解释错误保留；仅真正内部故障才用统一文案。
  const msg = (typeof message === 'string' && message.length > 0)
    ? message
    : (normCode === 'INTERNAL_ERROR' ? PUBLIC_INTERNAL_ERROR : defaultMessageFor(normCode));
  // C1：complete=false 必带 partialReason（与 normalizeProtocolV1 同款不变量）。
  const isComplete = complete !== false;
  const meta = { invocationId, complete: isComplete };
  if (!isComplete) {
    meta.partialReason = PARTIAL_REASON_VALUES.has(partialReason) ? partialReason : PARTIAL_REASONS.UNKNOWN;
  }
  return {
    protocolVersion: 1,
    tool: tool || undefined,
    status: 'error',
    output: '',
    data: (data && typeof data === 'object') ? { ...data } : {},
    meta,
    error: { code: normCode, message: normCode === 'INTERNAL_ERROR' ? PUBLIC_INTERNAL_ERROR : msg, retryable: false },
  };
}

/** 受控码的默认安全文案（不泄露内部诊断）。 */
function defaultMessageFor(code) {
  return SAFE_ERROR_MESSAGES[code] || PUBLIC_INTERNAL_ERROR;
}

/**
 * R04 统一宿主 wrapper（纯函数）：入口与 runtime 复用同一形态，
 * 绝不返回 result=null；意外诊断不进入 result。
 */
function toHostResult(internal) {
  if (!isPlainObject(internal)) {
    return { status: 'error', code: 'INTERNAL_ERROR', error: PUBLIC_INTERNAL_ERROR, result: null };
  }
  const failed = internal.status === 'error' || internal.status === 'cancelled';
  if (failed) {
    const code = internal.error && internal.error.code ? internal.error.code : 'INTERNAL_ERROR';
    const message = internal.error && internal.error.message ? internal.error.message : PUBLIC_INTERNAL_ERROR;
    return { status: 'error', code, error: message, result: internal };
  }
  return { status: 'success', result: internal };
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * **唯一**错误码归一化入口（唯一事实源原则 / 四条不变量）。
 *
 * 执行顺序刻意设计为「先白名单、后翻译表」，顺序不可颠倒：
 *  - ① I4 幂等：已是规范码（∈ ALLOWED_ERROR_CODES）→ 恒等返回。
 *  - ② I3 翻译：Node/系统原生码（∈ NATIVE_CODE_TRANSLATION）→ 翻译为规范码。
 *  - ③ I1 闭合：其余（未知码、空值、非字符串）→ INTERNAL_ERROR。
 *
 * 为什么必须先查白名单：若先查翻译表，规范码会被当"未知输入"，
 * 幂等性（I4）即被破坏。这也是本函数与旧 runtime.js 内 switch 版实现的关键差异——
 * 旧实现只认原生码，导致 6 个规范码被误抹为 INTERNAL_ERROR。
 *
 * @param {*} code 任意错误码输入（通常为 err.code）
 * @returns {string} 必落在 ALLOWED_ERROR_CODES 内的规范码
 */
function normalizeCode(code) {
  // ① I4：规范码幂等——将来新增规范码只需改 ALLOWED_ERROR_CODES 一处，此处自动生效
  if (typeof code === 'string' && ALLOWED_ERROR_CODES.has(code)) return code;
  // ② I3：原生码翻译（hasOwnProperty 防原型链污染，如 'toString'）
  if (typeof code === 'string' && Object.prototype.hasOwnProperty.call(NATIVE_CODE_TRANSLATION, code)) {
    return NATIVE_CODE_TRANSLATION[code];
  }
  // ③ I1：未知/非法输入 → 闭合到 INTERNAL_ERROR
  return 'INTERNAL_ERROR';
}

/** 错误消息的对外安全映射（W4：白名单透传，其余一律固定安全文案）。
 *  - 仅 MESSAGE_PASSTHROUGH_CODES 中的码允许携带工具原始 message；
 *  - 其余码：有登记则用 SAFE_ERROR_MESSAGES[code]，否则统一文案；
 *  - INTERNAL_ERROR 尤不得透传原文（防 stack/内部路径泄出）。
 */
function safeMessage(code, message) {
  if (MESSAGE_PASSTHROUGH_CODES.has(code) && typeof message === 'string' && message.length > 0) {
    return message;
  }
  return defaultMessageFor(code);
}

/**
 * legacy → protocol-v1 转换（保持阶段一行为，逐条对应原实现）。
 * @param {string} tool
 * @param {object} legacy 工具返回的旧形态 { output, details }
 * @param {string} invocationId 由 runtime 填写的可信调用 ID
 */
function normalizeLegacy(tool, legacy, invocationId) {
  if (!isPlainObject(legacy)) fail('Legacy executor result must be an object.');
  const output = legacy.output === undefined ? '' : legacy.output;
  const details = legacy.details === undefined ? {} : legacy.details;
  if (typeof output !== 'string' || !isPlainObject(details)) {
    fail('Legacy executor result has an invalid shape.');
  }

  const data = { ...details };
  const internal = {
    protocolVersion: 1,
    tool,
    status: 'success',
    output,
    data,
    meta: { invocationId, complete: details.truncated !== true },
  };

  if (details.truncated === true) internal.meta.partialReason = 'limit';

  if (details.status === 'binary_blocked') {
    internal.status = 'error';
    internal.error = { code: 'UNSUPPORTED_CONTENT', message: 'The file content is not supported as text.', retryable: false };
    return internal;
  }

  const numericExit = typeof details.exitCode === 'number' && Number.isFinite(details.exitCode);
  if (details.status === 'error' || (numericExit && details.exitCode !== 0)) {
    const code = SHELL_TOOLS.has(tool) ? 'COMMAND_FAILED' : 'IO_ERROR';
    internal.status = 'error';
    internal.error = { code, message: output || 'The tool operation failed.', retryable: false };
    if (SHELL_TOOLS.has(tool)) {
      internal.task = { state: 'failed', ...(typeof details.handle === 'string' && details.handle ? { handle: details.handle } : {}) };
    }
    return internal;
  }

  if (SHELL_TOOLS.has(tool)) {
    const status = details.status;
    if (status === 'backgrounded' || status === 'still_running' || status === 'running') {
      internal.meta.complete = false;
      internal.meta.partialReason = 'running';
      internal.task = { state: 'running', ...(typeof details.handle === 'string' && details.handle ? { handle: details.handle } : {}) };
    } else if ((status === 'ok' || status === 'done') && details.exitCode === 0) {
      internal.task = { state: 'succeeded', ...(typeof details.handle === 'string' && details.handle ? { handle: details.handle } : {}) };
    } else if (status === 'ok' || status === 'done' || status === 'killed') {
      internal.meta.complete = false;
      internal.meta.partialReason = status === 'killed' ? 'unverified_termination' : 'unknown';
      internal.task = { state: 'unknown', ...(typeof details.handle === 'string' && details.handle ? { handle: details.handle } : {}) };
    }
  }
  return internal;
}

/**
 * protocol-v1 → 内部结果：严格校验 + 来源固化（§11）。
 *
 * 承认的输入形态（协议 v1）：
 *   {
 *     protocolVersion: 1,
 *     status: 'success' | 'error' | 'cancelled',
 *     output?: string,
 *     data?: object,
 *     error?: { code, message, retryable?, action? },
 *     warnings?: { code, message }[],
 *     continuation?: { tool, args? },
 *     artifacts?: object[],
 *     task?:  { state, handle?, termination?, complete? },
 *     meta?:  { complete?, partialReason? }
 *   }
 * 其中 tool 与 invocationId 由 runtime 强制写入，工具不得自行声明（防伪造来源）。
 *
 * W-B23（2026-10-10）：§4 旁挂字段 warnings / continuation / artifacts 与 error.action
 * 此前被本归一化器**静默丢弃**（已落码与目标合同的差距）。现按 fail-closed 补形状校验：
 *  - warnings：{ code: string(非空), message: string }[]（不复制额外字段）；
 *  - continuation：{ tool: string(非空), args?: plain object }；
 *  - artifacts：plain object[]（单条内部形状待 §7 工具合同，此处只验“对象数组”）；
 *  - error.action：非空 string（后续动作提示；结构化续查走 §5 continuation）。
 * 通过校验的字段原样进入内部结果；toHostResult 成功后整份序列化，对 Agent 可见（§4）。
 */
function normalizeWarnings(value) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) fail('protocol-v1 result: warnings must be an array of {code,message}.');
  return value.map((w, i) => {
    if (!isPlainObject(w)) fail(`protocol-v1 result: warnings[${i}] must be a plain object.`);
    if (typeof w.code !== 'string' || w.code.length === 0) fail(`protocol-v1 result: warnings[${i}].code must be a non-empty string.`);
    if (typeof w.message !== 'string') fail(`protocol-v1 result: warnings[${i}].message must be a string.`);
    return { code: w.code, message: w.message };
  });
}

function normalizeContinuation(value) {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) fail('protocol-v1 result: continuation must be an object {tool,args}.');
  if (typeof value.tool !== 'string' || value.tool.length === 0) fail('protocol-v1 result: continuation.tool must be a non-empty string.');
  if (value.args === undefined) return { tool: value.tool, args: {} };
  if (!isPlainObject(value.args)) fail('protocol-v1 result: continuation.args must be a plain object.');
  return { tool: value.tool, args: { ...value.args } };
}

function normalizeArtifacts(value) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) fail('protocol-v1 result: artifacts must be an array.');
  return value.map((a, i) => {
    if (!isPlainObject(a)) fail(`protocol-v1 result: artifacts[${i}] must be a plain object.`);
    return { ...a };
  });
}

function normalizeProtocolV1(tool, raw, invocationId) {
  if (!isPlainObject(raw)) fail('protocol-v1 executor result must be an object.');
  if (raw.protocolVersion !== 1) {
    fail(`protocol-v1 result must declare protocolVersion=1 (got ${String(raw.protocolVersion)}).`);
  }

  const status = raw.status;
  if (!PROTOCOL_STATUS.has(status)) {
    fail(`protocol-v1 result has invalid status "${String(status)}".`);
  }

  // output / data 形态校验
  const output = raw.output === undefined ? '' : raw.output;
  if (typeof output !== 'string') fail('protocol-v1 result: output must be a string.');
  const data = raw.data === undefined ? {} : raw.data;
  if (!isPlainObject(data)) fail('protocol-v1 result: data must be a plain object.');

  // meta：complete 默认由 status 推导（success 视为 complete）
  const meta = { invocationId, complete: status === 'success' };
  if (raw.meta !== undefined) {
    if (!isPlainObject(raw.meta)) fail('protocol-v1 result: meta must be a plain object.');
    if (raw.meta.complete !== undefined) {
      if (typeof raw.meta.complete !== 'boolean') fail('protocol-v1 result: meta.complete must be a boolean.');
      meta.complete = raw.meta.complete;
    }
    if (raw.meta.partialReason !== undefined) {
      if (typeof raw.meta.partialReason !== 'string') fail('protocol-v1 result: meta.partialReason must be a string.');
      if (!PARTIAL_REASON_VALUES.has(raw.meta.partialReason)) {
        fail(`protocol-v1 result: meta.partialReason has unknown value "${raw.meta.partialReason}".`);
      }
      meta.partialReason = raw.meta.partialReason;
    }
  }

  const internal = { protocolVersion: 1, tool, status, output, data, meta };

  // task 透传（受控字段）+ 状态校验（R04：queued/starting/running/unknown 一律强 complete=false）
  if (raw.task !== undefined) {
    if (!isPlainObject(raw.task)) fail('protocol-v1 result: task must be a plain object.');
    const task = {};
    if (raw.task.state !== undefined) {
      if (typeof raw.task.state !== 'string' || !isValidState(raw.task.state)) {
        fail(`protocol-v1 result: task.state is invalid ("${String(raw.task.state)}").`);
      }
      task.state = raw.task.state;
    }
    if (typeof raw.task.handle === 'string' && raw.task.handle) task.handle = raw.task.handle;
    if (typeof raw.task.termination === 'string') task.termination = raw.task.termination;
    // task.complete 若传入必须为 boolean；规范化为 isTerminalFinal(task.state)，仅表示任务终态。
    if (raw.task.complete !== undefined) {
      if (typeof raw.task.complete !== 'boolean') fail('protocol-v1 result: task.complete must be a boolean.');
    }
    if (task.state !== undefined) task.complete = isTerminalFinal(task.state);
    internal.task = task;
  }

  if (status === 'error' || status === 'cancelled') {
    if (!isPlainObject(raw.error)) {
      fail('protocol-v1 result: error/cancelled status requires an error object.');
    }
    const code = normalizeCode(raw.error.code);
    const message = (status === 'cancelled' && typeof raw.error.message === 'string' && raw.error.message.trim().length > 0)
      ? raw.error.message
      : safeMessage(code, raw.error.message);
    internal.error = { code, message, retryable: raw.error.retryable === true };
    // W-B23：error.action（后续动作提示）此前被丢弃；非空 string 才收，否则拒收。
    if (raw.error.action !== undefined) {
      if (typeof raw.error.action !== 'string' || raw.error.action.length === 0) {
        fail('protocol-v1 result: error.action must be a non-empty string.');
      }
      internal.error.action = raw.error.action;
    }
    // cancelled 的码强制为 CANCELLED，避免工具把取消伪装成别的错误或成功
    if (status === 'cancelled') {
      internal.error.code = 'CANCELLED';
      if (!internal.error.message) internal.error.message = 'The operation was cancelled.';
    }
  }

  // W-B23：§4 旁挂字段（此前被静默丢弃）——先校验后透传，非法形状 fail-closed。
  const warnings = normalizeWarnings(raw.warnings);
  if (warnings !== undefined) internal.warnings = warnings;
  const continuation = normalizeContinuation(raw.continuation);
  if (continuation !== undefined) internal.continuation = continuation;
  const artifacts = normalizeArtifacts(raw.artifacts);
  if (artifacts !== undefined) internal.artifacts = artifacts;

  // R04：非终态（queued/starting/running/unknown）一律强制 complete=false，不受 task.complete 或
  // 传入 meta.complete 覆盖。
  if (internal.task && internal.task.state !== undefined && !isTerminalFinal(internal.task.state)) {
    meta.complete = false;
  }

  // complete=false 且未给 partialReason → 补 unknown；complete=true 时不保留 partialReason。
  if (meta.complete === false && meta.partialReason === undefined) {
    meta.partialReason = PARTIAL_REASONS.UNKNOWN;
  }
  if (meta.complete === true) {
    delete meta.partialReason;
  }

  return internal;
}

/**
 * 按声明的 resultKind 选择唯一转换路径（§11：不猜类型）。
 * @param {'legacy'|'protocol-v1'} resultKind
 */
function normalizeResult(resultKind, tool, raw, invocationId) {
  if (resultKind === 'protocol-v1') return normalizeProtocolV1(tool, raw, invocationId);
  if (resultKind === undefined || resultKind === null || resultKind === 'legacy') {
    return normalizeLegacy(tool, raw, invocationId);
  }
  fail(`Unknown resultKind: ${String(resultKind)}`);
}

module.exports = {
  createFailureResult,
  toHostResult,
  SAFE_ERROR_MESSAGES,
  normalizeLegacy,
  normalizeProtocolV1,
  normalizeResult,
  normalizeCode,
  safeMessage,
  ALLOWED_ERROR_CODES,
  NATIVE_CODE_TRANSLATION,
  PROTOCOL_STATUS,
  SHELL_TOOLS,
  PARTIAL_REASONS,
  PARTIAL_REASON_VALUES,
  PUBLIC_INTERNAL_ERROR,
};
