'use strict';
/**
 * runtime/next-action.js — **读取侧** nextAction 的唯一构造点（R04 / C5）。
 *
 * 覆盖：ReadFile（rereadReadFile / none）与 Search（rereadSearch / none）。
 * 不覆盖：任务侧 nextAction（kind=await、以及终结降级 needs_operator）由
 * runtime/tasks/results.js::buildNextAction 构造——两者形态同源但归属不同，
 * 本文件不构造 await，也不是全仓唯一源（C4 修正：不再自称"唯一构造点"）。
 *
 * 形态（固定）：{ kind, tool, args, resubmitAllowed, hint }
 *   - reread：ReadFile/Search 的只读续接；args 必须保留原路径/查询/版本或 cursor。
 *   - none / needs_operator：tool=null、args=null。
 *   - resubmitAllowed：是否允许"原样重发**同一次**请求"。none 时 tool/args=null，
 *     宾语是原请求本身（例如"未提交、无副作用的 Shell 请求可安全重试"→true）；
 *     只读检索照抄恒无效 → false（本文件 none() 默认）。
 * 纪律：换 nonce 不算 cursor 推进；条数增加但正文完全一样不算新增证据（调用方据此判断）。
 * 纪律（C5）：needs_operator 的 hint 只陈述事实并要求停止/交人工，不得指示任何动作或重提。
 */

/** needs_operator 的 hint 不得包含"继续动作/重提"的指引（C5：契约级 fail-closed）。 */
const NEEDS_OPERATOR_ACTION_HINT =
  /可重试|重新提交|重发|新的请求键|可凭新一次调用|可安全重试|再次查询|再次读|续查|再试/;

function rereadReadFile({ path, offset, expectedHash, limit }) {
  const args = { path, offset };
  if (expectedHash) args.expectedHash = expectedHash;
  if (limit !== undefined) args.limit = limit;
  return {
    kind: 'reread',
    tool: 'ReadFile',
    args,
    resubmitAllowed: true,
    hint: '输出未完，按 nextAction 续读',
  };
}

function none({ hint, resubmitAllowed = false } = {}) {
  return { kind: 'none', tool: null, args: null, resubmitAllowed: resubmitAllowed === true, ...(hint ? { hint } : {}) };
}

function needsOperator({ hint } = {}) {
  // C5：needs_operator 必须停止自动动作、交人工；携带动作/重提指引会与协议纪律冲突，故拒收。
  if (typeof hint === 'string' && hint && NEEDS_OPERATOR_ACTION_HINT.test(hint)) {
    throw new TypeError('needsOperator: hint must not instruct an action/resubmit; it must stop automatic actions.');
  }
  return { kind: 'needs_operator', tool: null, args: null, resubmitAllowed: false, ...(hint ? { hint } : {}) };
}

function rereadSearch({ requestArgs, limit }) {
  return {
    kind: 'reread',
    tool: 'Search',
    args: { ...requestArgs, limit },
    resubmitAllowed: true,
    hint: '匹配未完，按 nextAction 续查',
  };
}

module.exports = { rereadReadFile, none, needsOperator, rereadSearch };
