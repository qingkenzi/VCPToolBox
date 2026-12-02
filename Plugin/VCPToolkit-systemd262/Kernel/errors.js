'use strict';
/**
 * VCPToolkit / Kernel / errors.js
 * 工具层规范错误码构造入口（唯一事实源）。
 *
 * 背景（2026-10-02 R6 剩余范围施工）：
 *  - 框架侧 runtime/result.js 的 ALLOWED_ERROR_CODES 是规范码**全集**（定义域）。
 *  - 工具侧原先一律 `throw new Error(...)`（无 code），经 runtime 归一后
 *    一律落到 INTERNAL_ERROR——工具的真实语义（参数错/权限拒绝/找不到）
 *    在边界处被抹平，Agent 拿不到可归因的信息。
 *  - 本模块让工具能抛出**带规范码**的错误，且不复制白名单：码由调用方显式传入，
 *    合法性由框架的 ALLOWED_ERROR_CODES 兜底（未列入者仍归一为 INTERNAL_ERROR）。
 *
 * 设计约束（唯一事实源原则）：
 *  - 本模块**不**再定义一份白名单。它只负责"把码挂到 Error 上"。
 *  - 码的合法性判据始终在 runtime/result.js，避免第二份事实源。
 *
 * 用法：
 *   const { fail } = require('../Kernel/errors.js');
 *   if (typeof p !== 'string') fail('INVALID_ARGUMENT', 'WriteFile: "path" is required.');
 *   // 需要保留底层原始错误码时（2A 决策）：直接 throw 原 error，框架会翻译 ENOENT→NOT_FOUND 等。
 */

/**
 * 构造一个带规范错误码的 Error 并抛出。
 * @param {string} code 规范错误码（应取自框架 ALLOWED_ERROR_CODES）
 * @param {string} message 面向调用方的可读消息
 * @returns {never}
 */
function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  throw err;
}

/**
 * 给已有 Error 附加规范错误码后抛出（保留原 message 与 stack）。
 * 用于"包装底层错误但仍要标注语义"的场景。
 * @param {Error} err 原始错误
 * @param {string} code 规范错误码
 * @returns {never}
 */
function rethrow(err, code) {
  if (err && typeof err === 'object') {
    err.code = code;
    throw err;
  }
  fail(code, String(err));
}

module.exports = { fail, rethrow };
