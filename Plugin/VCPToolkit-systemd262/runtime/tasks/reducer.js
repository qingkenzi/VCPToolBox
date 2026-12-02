'use strict';
/**
 * runtime/tasks/reducer.js
 * 纯状态归并：reduceTask(row, evidence) -> patch（手册 §4 状态语义、§8 纯状态归并与恢复）。
 *
 * 设计约束（逐条对应手册）：
 * - 纯函数：无 I/O、无时钟读取、无随机、不 require 工具/框架/存储模块。相同输入必得相同输出。
 * - evidence 只接受可验证事实（§8）：已验证 receipt、同身份 systemd 快照、明确启动拒绝、
 *   持久停止请求、boot 变化。自然语言/模型判断不作为状态依据。
 * - 终态不可复活（§4）：已确认终态（succeeded/failed/cancelled/timed_out）不被迟到的
 *   running 或模糊结果覆盖。
 * - unknown 可收敛（§4）：unknown 在后来获得可靠同身份事实后收敛为终态。
 * - cancelled 需因果证据（§4）：仅凭"请求先写入"或墙钟时间顺序不足以证明因果；
 *   自然退出仍按原结果。
 * - boot 变化（§8）：已确认终态不动；未确认任务先查匹配旧 boot 的 receipt，可确认则导入，
 *   否则 unknown。不得访问同名但新 invocation 的 unit。
 *
 * 返回值是"相对 row 的增量 patch"，只含需要变更的字段；无变更时返回 {}。
 * patch 不含 revision —— revision 推进由 store 在单事务内完成（§5 revision/CAS）。
 */

const {
  TASK_STATE,
  START_OUTCOME,
  TERMINATION,
  EXIT_KIND,
  EVIDENCE_KIND,
  isPlainObject,
  isValidState,
} = require('./dto.js');

/** 状态优先级：数值越大越"终局"。终态同为最高 rank。 */
const STATE_RANK = Object.freeze({
  [TASK_STATE.QUEUED]: 0,
  [TASK_STATE.STARTING]: 1,
  [TASK_STATE.RUNNING]: 2,
  [TASK_STATE.UNKNOWN]: 3,
  [TASK_STATE.SUCCEEDED]: 4,
  [TASK_STATE.FAILED]: 4,
  [TASK_STATE.CANCELLED]: 4,
  [TASK_STATE.TIMED_OUT]: 4,
});

const TERMINAL_STATES = Object.freeze([
  TASK_STATE.SUCCEEDED,
  TASK_STATE.FAILED,
  TASK_STATE.CANCELLED,
  TASK_STATE.TIMED_OUT,
]);

/** 已确认终态（unknown 不算"已确认"）。 */
function confirmedTerminal(row) {
  return TERMINAL_STATES.includes(row.state) ? row.state : null;
}

/** 取出可用的 exitKind / exitStatus（未知一律 null，不伪造）。
 * v2（P0-A 值域对齐）：接受 EXITED/KILLED/DUMPED；C-0 下 exited 的数字码字符串
 * parse 为 int 再返回，否则 success+exited+"0" 会误判 unknown（P0 修复）。 */
function deriveExit(ev) {
  const exitKind =
    ev.exitKind === EXIT_KIND.EXITED ||
    ev.exitKind === EXIT_KIND.KILLED ||
    ev.exitKind === EXIT_KIND.DUMPED
      ? ev.exitKind
      : null;
  let exitStatus = null;
  if (ev.exitStatus !== null && ev.exitStatus !== undefined) {
    if (ev.exitKind === EXIT_KIND.EXITED) {
      // 数字码：int 或字符串（"0"/"17"）均归一为 int；不可解析 → null
      const n = Number(ev.exitStatus);
      if ((typeof ev.exitStatus === 'number' && Number.isInteger(ev.exitStatus)) ||
          (typeof ev.exitStatus === 'string' && /^-?[0-9]+$/.test(ev.exitStatus))) {
        if (Number.isSafeInteger(n)) exitStatus = n;
      }
    } else if (typeof ev.exitStatus === 'string') {
      // killed/dumped：信号名字符串原样透传（字符集已由 receipt 校验）
      exitStatus = ev.exitStatus;
    }
  }
  return { exitKind, exitStatus };
}

function readServiceResult(ev) {
  return typeof ev.serviceResult === 'string' ? ev.serviceResult : null;
}

/**
 * 由 receipt / snapshot 判定结束事实对应的终态。
 * 返回 { state, cause }，或 null 表示"证据不足以判定具体终态"。
 *
 * 判定顺序（§4）：
 *  1. OOM / 资源耗尽 → failed（保留 cause，不当作取消）
 *  2. serviceResult=timeout → timed_out（任务执行期限触发）
 *  3. 启动失败类 → failed
 *  4. success 时按退出码/信号判定 succeeded / failed
 */
function classifyTermination(ev) {
  const serviceResult = readServiceResult(ev);
  const { exitKind, exitStatus } = deriveExit(ev);

  if (serviceResult === 'oom-kill' || serviceResult === 'resources' || serviceResult === 'resources-exhausted') {
    return { state: TASK_STATE.FAILED, cause: serviceResult };
  }
  if (serviceResult === 'timeout') {
    return { state: TASK_STATE.TIMED_OUT, cause: 'timeout' };
  }
  if (
    serviceResult === 'exit-code' ||
    serviceResult === 'signal' ||
    serviceResult === 'core-dump' ||
    serviceResult === 'start-limit-hit' ||
    serviceResult === 'exec-condition' ||
    serviceResult === 'protocol' ||
    serviceResult === 'failed' ||
    serviceResult === 'watchdog'
  ) {
    return { state: TASK_STATE.FAILED, cause: serviceResult };
  }

  // serviceResult 为 success 或缺失：以退出码/信号判定
  if (exitKind === EXIT_KIND.EXITED && exitStatus === 0) return { state: TASK_STATE.SUCCEEDED, cause: null };
  if (exitKind === EXIT_KIND.EXITED && exitStatus !== null) return { state: TASK_STATE.FAILED, cause: 'exit-code' };
  // serviceResult 缺失（snapshot 路径）时的 kind 兜底：killed→failed(signal)、dumped→failed(core-dump)
  if (exitKind === EXIT_KIND.KILLED) return { state: TASK_STATE.FAILED, cause: 'signal' };
  if (exitKind === EXIT_KIND.DUMPED) return { state: TASK_STATE.FAILED, cause: 'core-dump' };

  // 结束事实存在但性质不明：交给调用方映射为 unknown
  return null;
}

/**
 * 非停止性的结束原因：这些 serviceResult 表示任务因系统资源/故障终止，
 * 绝不能被当作显式取消（§4：不把 OOM 当显式取消）。
 */
const NON_CANCEL_RESULTS = Object.freeze([
  'oom-kill',
  'resources',
  'resources-exhausted',
  'watchdog',
  'core-dump',
  'start-limit-hit',
  'exec-condition',
]);

/**
 * 因果判定 cancelled（§4）。
 * 全部满足才算：1) 已登记持久停止请求；2) 有停止后的结束证据；3) 结束性质与显式终止一致。
 * 自然的 exit（0 或非 0）不认 cancelled —— 保留自然结果。
 * 资源类终止（OOM 等）不认 cancelled —— 即使进程同样是被 SIGKILL 结束的。
 */
function isCausallyCancelled(ev, stopRequested) {
  if (!stopRequested) return false;
  const serviceResult = readServiceResult(ev);
  // 资源/OOM/看门狗等非停止性原因优先排除：被信号杀死 ≠ 被我们停止
  if (NON_CANCEL_RESULTS.includes(serviceResult)) return false;
  const { exitKind, exitStatus } = deriveExit(ev);
  if (exitKind === EXIT_KIND.KILLED) return true;               // 被信号结束（只认 killed；dumped 归 NON_CANCEL_RESULTS）
  if (serviceResult === 'signal' || serviceResult === 'timeout') return true; // systemd 明确反映被停止
  if (exitKind === EXIT_KIND.EXITED && exitStatus !== null) return false;     // 自然退出
  return false; // 性质不明，不足以证明因果
}

/**
 * 判断证据是否与本行同身份（§8 不得访问同名但新 invocation 的 unit）。
 * 规则：证据携带 unit 时必须与 row.unit 相同；双方都有 invocationId 时必须相同。
 */
function identityMatches(row, ev) {
  if (typeof ev.unit === 'string' && row.unit && ev.unit !== row.unit) return false;
  if (
    typeof ev.systemdInvocationId === 'string' && ev.systemdInvocationId &&
    typeof row.systemd_invocation_id === 'string' && row.systemd_invocation_id &&
    ev.systemdInvocationId !== row.systemd_invocation_id
  ) return false;
  return true;
}

/** patch 写入器：仅当值确实变化时写入，保持 patch 最小且幂等。 */
function makeWriter(patch, row) {
  return function put(key, value) {
    if (row[key] !== value) patch[key] = value;
  };
}

/** 写入终态与相关明细字段（统一出口，避免各分支字段漂移）。 */
function writeTerminal(put, state, cause, ev) {
  put('state', state);
  // 成功的 null 同样是明确的新事实，必须清除之前 unknown 等残留原因。
  put('cause', cause);
  const { exitKind, exitStatus } = deriveExit(ev);
  put('exit_kind', exitKind);
  put('exit_status', exitStatus);
  put('service_result', readServiceResult(ev));
  put('uncertainty_reason', null);
}

/** 写入 unknown 收敛（保留原因，便于诊断）。 */
function writeUnknown(put, reason, ev) {
  put('state', TASK_STATE.UNKNOWN);
  put('cause', 'unknown');
  put('uncertainty_reason', reason);
  if (ev) {
    const { exitKind, exitStatus } = deriveExit(ev);
    put('exit_kind', exitKind);
    put('exit_status', exitStatus);
  }
}

/**
 * 主入口。
 * @param {object} row  tasks 表一行（§5 schema）
 * @param {object} evidence  { kind, ... }，kind 取 dto.EVIDENCE_KIND
 * @returns {object} 需要写入的字段集合；无变更返回 {}
 */
function reduceTask(row, evidence) {
  if (!isPlainObject(row)) throw new TypeError('reduceTask: row must be a plain object');
  if (!isPlainObject(evidence)) throw new TypeError('reduceTask: evidence must be a plain object');
  if (!isValidState(row.state)) throw new TypeError(`reduceTask: invalid row.state ${String(row.state)}`);

  const kind = evidence.kind;
  const confirmed = confirmedTerminal(row); // 已确认终态（不可复活）
  const stopRequested = Boolean(row.stop_requested_at);
  const patch = {};
  const put = makeWriter(patch, row);

  switch (kind) {
    // ── 明确启动拒绝（§6）：failed + 释放预留 ──
    case EVIDENCE_KIND.START_REJECTED: {
      if (confirmed) return {};
      put('state', TASK_STATE.FAILED);
      put('cause', 'start_rejected');
      put('start_outcome', START_OUTCOME.REJECTED);
      put('start_attempted', true);
      put('uncertainty_reason', null);
      break;
    }

    // ── 持久停止请求（§9）：登记请求，本身不改终态 ──
    case EVIDENCE_KIND.STOP_REQUEST: {
      const alreadyRegistered = row.stop_requested_at !== undefined && row.stop_requested_at !== null;
      const incomingValid = Number.isInteger(evidence.at) && evidence.at > 0;
      if (!alreadyRegistered && incomingValid) {
        put('stop_requested_at', evidence.at);
        if (typeof evidence.stopRequestId === 'string' && evidence.stopRequestId) {
          put('stop_request_id', evidence.stopRequestId);
        }
      }
      // 只有“持久停止请求确实已登记”才置 requested：
      // 无有效 at 的 STOP_REQUEST 不得留下“已请求终止但无登记”的不一致状态。
      const registered = alreadyRegistered || incomingValid;
      if (registered && row.termination === TERMINATION.NOT_REQUESTED) {
        put('termination', TERMINATION.REQUESTED);
      }
      break;
    }

    // ── 结束事实（receipt / 同身份 systemd 快照）──
    case EVIDENCE_KIND.RECEIPT:
    case EVIDENCE_KIND.SNAPSHOT: {
      if (!identityMatches(row, evidence)) return {};

      // 因果取消优先（§4）：自然退出仍按原结果，不被 stop 请求吞掉。
      if (!confirmed && isCausallyCancelled(evidence, stopRequested)) {
        writeTerminal(put, TASK_STATE.CANCELLED, 'cancelled', evidence);
        put('termination', TERMINATION.CONFIRMED);
        put('start_outcome', START_OUTCOME.ACCEPTED);
        // 与 classified 路径保持字段一致：登记同身份 invocation，避免两条路径字段漂移
        if (typeof evidence.systemdInvocationId === 'string' && evidence.systemdInvocationId) {
          put('systemd_invocation_id', evidence.systemdInvocationId);
        }
        put('receipt_digest', typeof evidence.receiptDigest === 'string' ? evidence.receiptDigest : null);
        break;
      }

      // 已确认终态：不复活，仅允许 termination 从 requested 收敛为 confirmed。
      // 收敛条件是“同身份的结束证据已存在”，与是否因果取消无关（cancelled 只影响 state 判定，
      // 此处已由 confirmed 分支前置拦截）。
      if (confirmed) {
        if (row.termination === TERMINATION.REQUESTED) put('termination', TERMINATION.CONFIRMED);
        break;
      }

      const classified = classifyTermination(evidence);
      if (classified === null) {
        // 结束事实存在但不足以判定：收敛为 unknown（§4 证据不足即 unknown，不猜）
        if (row.state !== TASK_STATE.UNKNOWN) writeUnknown(put, 'insufficient_evidence', evidence);
        break;
      }

      writeTerminal(put, classified.state, classified.cause, evidence);
      if (typeof evidence.systemdInvocationId === 'string' && evidence.systemdInvocationId) {
        put('systemd_invocation_id', evidence.systemdInvocationId);
      }
      if (typeof evidence.receiptDigest === 'string' && evidence.receiptDigest) {
        put('receipt_digest', evidence.receiptDigest);
      }
      if (row.start_outcome !== START_OUTCOME.ACCEPTED) put('start_outcome', START_OUTCOME.ACCEPTED);
      // 停止请求 + 结束证据 ⇒ 终止确认
      if (stopRequested && row.termination !== TERMINATION.CONFIRMED) {
        put('termination', TERMINATION.CONFIRMED);
      }
      break;
    }

    // ── boot 变化（§8）──
    case EVIDENCE_KIND.BOOT_CHANGE: {
      if (confirmed) break; // 已确认终态不动

      // 优先用匹配旧 boot 的 receipt 收敛（调用方随附 evidence.oldBootReceipt）
      const oldReceipt = isPlainObject(evidence.oldBootReceipt) ? evidence.oldBootReceipt : null;
      if (oldReceipt && identityMatches(row, oldReceipt)) {
        // 行的列是 snake_case（§4.1）：必须读 row.boot_id。
        // 原实现读 row.bootId（恒 undefined）→ 校验恒通过、任何旧 boot receipt 都被采纳
        //（主审实测发现 2026-09-25，对应审核报告 P1-9）。
        // 严格判定：receipt 声明了 bootId 就必须与本行 boot_id 一致；行缺 boot_id（无法核实）不采纳。
        const oldBootOk = typeof oldReceipt.bootId !== 'string'
          ? true
          : (typeof row.boot_id === 'string' && row.boot_id.length > 0 && oldReceipt.bootId === row.boot_id);
        if (oldBootOk) {
          if (isCausallyCancelled(oldReceipt, stopRequested)) {
            writeTerminal(put, TASK_STATE.CANCELLED, 'cancelled', oldReceipt);
            put('termination', TERMINATION.CONFIRMED);
            break;
          }
          const classified = classifyTermination(oldReceipt);
          if (classified !== null) {
            writeTerminal(put, classified.state, classified.cause, oldReceipt);
            if (typeof oldReceipt.receiptDigest === 'string' && oldReceipt.receiptDigest) {
              put('receipt_digest', oldReceipt.receiptDigest);
            }
            break;
          }
        }
      }

      // 无可用旧 boot receipt → unknown（不得由"不存在"推断未执行）
      if (row.state !== TASK_STATE.UNKNOWN) writeUnknown(put, 'boot_changed', null);
      if (row.termination === TERMINATION.REQUESTED) put('termination', TERMINATION.UNKNOWN);
      break;
    }

    // 未登记的 evidence 类型：不猜、不改（调用方应拒绝）
    default:
      return {};
  }

  // ── 单调性守卫：已确认终态绝不被低 rank 状态覆盖（§4）──
  if (patch.state !== undefined && confirmed && patch.state !== row.state) {
    delete patch.state;
    delete patch.cause;
  }

  // 状态未变时，不应把"终态明细"写成与 row 相同的重复值（put 已保证），
  // 但若 patch 仅剩状态无关字段则照常返回。
  return patch;
}

module.exports = {
  reduceTask,
  // 供测试与 store 复用（纯函数）
  confirmedTerminal,
  classifyTermination,
  isCausallyCancelled,
  identityMatches,
  STATE_RANK,
};
