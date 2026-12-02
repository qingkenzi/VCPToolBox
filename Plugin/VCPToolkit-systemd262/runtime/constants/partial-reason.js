'use strict';
/**
 * runtime/constants/partial-reason.js
 * `meta.partialReason` 的**协议级唯一取值域**（框架协议 §4；新增取值须同步本处）。
 *
 * 归属（C6 修正，2026-10-05）：此前取值域在 runtime/result.js 与 runtime/tasks/dto.js
 * 各存一份（result.js 多 `degraded`），是双事实源。本模块**零依赖**（不 require 任何
 * runtime/工具模块），故任务域（dto.js，声明"不 require 工具或框架模块"）与框架域
 * （result.js）可共同引用，无需打破任一侧的依赖纪律。
 *
 * 语义：complete=false 时说明原因（即"还差什么才能判定已完成"）。
 *   limit                  输出/条数/预算截断（加大内部上限可能有效）
 *   running                任务仍在运行，尚未终结
 *   timeout                本次等待超时，任务仍在运行
 *   unknown                事实不足，无法归因
 *   unverified_termination 终止归因无法证明
 *   degraded               后端能力降级导致结果**可能不完备**（如 native 漏读 hidden；
 *                          加大 limit 无效，须缩小范围或换后端）——第三阶段新增（主审 2026-10-03 甲）
 *
 * 纪律：工具声明的 partialReason 必须落在本集合内，否则拒收（fail-closed）。
 */
const PARTIAL_REASON = Object.freeze({
  LIMIT: 'limit',
  RUNNING: 'running',
  TIMEOUT: 'timeout',
  UNKNOWN: 'unknown',
  UNVERIFIED_TERMINATION: 'unverified_termination',
  DEGRADED: 'degraded',
});

/** PARTIAL_REASON 的值集（校验用）。 */
const PARTIAL_REASON_VALUES = new Set(Object.values(PARTIAL_REASON));

module.exports = { PARTIAL_REASON, PARTIAL_REASON_VALUES };
