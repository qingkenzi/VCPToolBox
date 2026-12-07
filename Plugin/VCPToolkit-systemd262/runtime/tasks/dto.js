'use strict';
/**
 * runtime/tasks/dto.js
 * 阶段二任务的固定枚举与数据合同常量（手册 §4 身份/状态、§5 数据合同、§7 receipt 平台合同）。
 *
 * 本模块是纯常量与纯校验函数，不做 I/O、不 require 工具或框架模块。
 * 任何模块（reducer / store / store-worker / controller）如需枚举字样，一律从这里取，
 * 避免各模块各自硬编码字符串造成语义漂移。
 */

/** 公开任务状态（手册 §4）。stopping 是控制器操作阶段，不作公开终态。 */
const TASK_STATE = Object.freeze({
  QUEUED: 'queued',
  STARTING: 'starting',
  RUNNING: 'running',
  SUCCEEDED: 'succeeded',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
  TIMED_OUT: 'timed_out',
  UNKNOWN: 'unknown',
});

/**
 * 终态集合（手册 §4）。
 * 注意：unknown 不是"已完成"的证明，但在状态机意义上它可以是当前收敛结果；
 * 后续若获得同身份的可靠事实，unknown 允许收敛为真终态（见 reducer）。
 * 因此这里区分 TERMINAL_FINAL（不可被覆盖）与 UNKNOWN（可收敛）。
 */
const TERMINAL_FINAL = Object.freeze([
  TASK_STATE.SUCCEEDED,
  TASK_STATE.FAILED,
  TASK_STATE.CANCELLED,
  TASK_STATE.TIMED_OUT,
]);

const TERMINAL_ANY = Object.freeze([...TERMINAL_FINAL, TASK_STATE.UNKNOWN]);

/** 非终态（可能仍有活任务）。 */
const NON_TERMINAL = Object.freeze([TASK_STATE.QUEUED, TASK_STATE.STARTING, TASK_STATE.RUNNING]);

/** 启动结果（手册 §5 start_outcome）。 */
const START_OUTCOME = Object.freeze({
  NOT_SENT: 'not_sent',
  ACCEPTED: 'accepted',
  REJECTED: 'rejected',
  UNCERTAIN: 'uncertain',
});

/** 终止确认（手册 §4 termination）。 */
const TERMINATION = Object.freeze({
  NOT_REQUESTED: 'not_requested',
  REQUESTED: 'requested',
  CONFIRMED: 'confirmed',
  UNKNOWN: 'unknown',
});

/**
 * 结束性质（reducer 内部判定用，写入 exit_kind）。
 * v2（P0-A 值域对齐）：对齐 systemd $EXIT_CODE 单变量原值（exited/killed/dumped），
 * 缺证据一律 null；SIGNALED/UNKNOWN 枚举值已删除（无存量、不设别名，见
 * 《P0A值域对齐方案》§3.1/§4）。protocol 事实由 service_result 列独立承载，不入 exit_kind。
 */
const EXIT_KIND = Object.freeze({
  EXITED: 'exited',
  KILLED: 'killed',
  DUMPED: 'dumped',
});

/** systemd service result 的受控枚举（sd-bus 的 ActiveState Result 字段常用取值）。 */
const SERVICE_RESULT = Object.freeze([
  'success',
  'protocol',
  'timeout',
  'exit-code',
  'signal',
  'core-dump',
  'watchdog',
  'start-limit-hit',
  'resources',
  'oom-kill',
  'exec-condition',
  'resources-exhausted',
  'skipped',
  'failed',
]);

/**
 * meta.partialReason 唯一取值域（C6：已抽出到零依赖的 constants 模块）。
 *
 * 本文件声明"不 require 工具或框架模块"；runtime/constants/partial-reason.js 是纯常量、
 * 零依赖，故可直接 require，无需打破该纪律。任务域实际使用的仍是 LIMIT/RUNNING/TIMEOUT/
 * UNVERIFIED_TERMINATION/UNKNOWN 五值（共享表另含框架侧 DEGRADED，多出未使用不影响语义）。
 *
 * 语义：为什么 complete=false —— 即"还差什么才能判定已完成"。
 * 纪律：任何模块必须从此处/共享常量取值，不得硬编码字符串。
 */
const { PARTIAL_REASON } = require('../constants/partial-reason.js');

/** evidence 来源类型（手册 §8：只接受可验证事实，不接受自然语言）。 */
const EVIDENCE_KIND = Object.freeze({
  RECEIPT: 'receipt',
  SNAPSHOT: 'snapshot',
  START_REJECTED: 'start_rejected',
  STOP_REQUEST: 'stop_request',
  BOOT_CHANGE: 'boot_change',
});

/** receipt schema 版本与长度上限（手册 §5）。 */
const RECEIPT = Object.freeze({
  VERSION: 1,
  MAX_BYTES: 4096,
  MAX_STRING: 256,
});

/** 停止发送阶段（R05，schema v2）。仅此四值，且绝不能被布尔转换。 */
const STOP_DISPATCH_STATE = Object.freeze({
  NOT_SENT: 'not_sent',
  DISPATCHING: 'dispatching',
  ACKNOWLEDGED: 'acknowledged',
  UNCERTAIN: 'uncertain',
});

/** 数据合同数值（手册 §5）。 */
const LIMITS = Object.freeze({
  // v4（ShellList）：tasks 新增 session_key（会话作用域哈希；''=无作用域，NULL=旧库历史行）。
  SCHEMA_VERSION: 4,
  REQUEST_FINGERPRINT_VERSION: 1,
  DEFAULT_STOP_GRACE_MS: 5000,
  DEFAULT_RUNTIME_LIMIT_MS: 3600000,
  DEFAULT_MAX_CONCURRENT: 16,
  DEFAULT_MAX_PENDING_OPERATIONS: 64,
  DEFAULT_JOURNAL_READ_MAX_BYTES: 262144,
  // W5（2026-10-05）：此常量是**任务日志窗口**（ShellAwait/ShellRun 经 journal.readWindow
  // 取输出）的字节上限，与「文件页预算」（VCPToolkit BUDGET_DEFAULT ≈ 50KB / truncate.DEFAULT_MAX_BYTES=51200）
  // 是**两个不同领域**。旧名 DEFAULT_RESPONSE_BUDGET_BYTES 与后者撞车，易被误当成同一个"框架默认"；
  // 已改名以消歧（纯粹命名收口，数值 48KiB 不变）。
  DEFAULT_JOURNAL_WINDOW_BYTES: 49152,
  RETENTION_DAYS: 7,
});

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isTerminalFinal(state) {
  return TERMINAL_FINAL.includes(state);
}

function isTerminalAny(state) {
  return TERMINAL_ANY.includes(state);
}

function isNonTerminal(state) {
  return NON_TERMINAL.includes(state);
}

/** 公开状态是否合法。 */
function isValidState(state) {
  return Object.values(TASK_STATE).includes(state);
}

module.exports = {
  TASK_STATE,
  TERMINAL_FINAL,
  TERMINAL_ANY,
  NON_TERMINAL,
  START_OUTCOME,
  TERMINATION,
  EXIT_KIND,
  PARTIAL_REASON,
  SERVICE_RESULT,
  EVIDENCE_KIND,
  RECEIPT,
  STOP_DISPATCH_STATE,
  LIMITS,
  isPlainObject,
  isTerminalFinal,
  isTerminalAny,
  isNonTerminal,
  isValidState,
};
