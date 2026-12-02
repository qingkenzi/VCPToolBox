'use strict';
/**
 * runtime/adapters/search.js
 * Search 的 protocol-v1 原生适配层（第三阶段 · 裁定 B：造新工具，不搬家）。
 *
 * 范本：runtime/adapters/shell.js（createShellAdapters）。
 * 职责边界（手册 §10）：
 *  - adapter 只做「入参解码」与「调用工具执行器」，不猜结果类型、不伪造来源。
 *  - 声明 resultKind='protocol-v1'，由 runtime 走 protocol-v1 唯一转换路径。
 *  - tool 与 invocationId 一律由 runtime 填写，此处不参与。
 *
 * 对外契约（R1 / R04 / 决策包 §8）：
 *  - pattern 必填 string；path 可选（默认 '.'）；glob 可选；
 *    ignoreCase / literal 可选严格布尔；context 可选整数 ≥0（可接受十进整数字符串）。
 *  - limit 可选正安全整数（1..10000，接受纯十进制整数字符串），与 tools/Search.js
 *    保持单一事实源严格校验，非法值一律抛 INVALID_ARGUMENT（不静默钳制或回落默认）。
 */

// B-6（2026-10-10）：解码原语统一从 runtime/decode.js 取（唯一事实源，不再就地复制）。
const { invalid, isPlainObject, decodeStrictBool, decodeNonNegativeInt, decodeSafePositiveInt } = require('../decode');

const MAX_LIMIT = 10000;

/**
 * 解码 Search 参数并丢弃未知字段（确定性：只保留合同字段）。
 * @returns {{pattern, path, glob?, ignoreCase?, literal?, context, limit?}}
 */
function decodeSearchArgs(raw) {
  if (!isPlainObject(raw)) throw invalid('Search: args must be an object.');
  const pattern = raw.pattern;
  if (typeof pattern !== 'string' || pattern.length === 0) {
    throw invalid('Search: "pattern" must be a non-empty string.');
  }
  const decoded = { pattern, path: '.' };

  if (raw.path !== undefined) {
    if (typeof raw.path !== 'string' || raw.path.length === 0) {
      throw invalid('Search: "path" must be a non-empty string.');
    }
    decoded.path = raw.path;
  }
  if (raw.glob !== undefined) {
    if (typeof raw.glob !== 'string' || raw.glob.length === 0) {
      throw invalid('Search: "glob" must be a non-empty string.');
    }
    decoded.glob = raw.glob;
  }
  const ignoreCase = decodeStrictBool(raw.ignoreCase, 'Search', 'ignoreCase');
  if (ignoreCase !== undefined) decoded.ignoreCase = ignoreCase;
  const literal = decodeStrictBool(raw.literal, 'Search', 'literal');
  if (literal !== undefined) decoded.literal = literal;

  // 缺失 → 0（保持既有缺省）；负数/小数/非法文本一律拒绝。
  decoded.context = decodeNonNegativeInt(raw.context, 'Search', 'context') ?? 0;
  const limit = decodeSafePositiveInt(raw.limit, 'Search', 'limit');
  if (limit !== undefined) {
    if (limit > MAX_LIMIT) {
      throw invalid(`Search: "limit" must be a positive safe integer <= ${MAX_LIMIT} (got ${limit}).`);
    }
    decoded.limit = limit;
  }
  return decoded;
}

/**
 * 创建 Search 适配器。
 *
 * @param {Function} searchExecute tools/Search.js 导出的执行器
 *        （签名 (args, ctx) → Promise<protocol-v1 结果>）
 * @returns {{ Search: { resultKind:'protocol-v1', decode, execute } }}
 */
function createSearchAdapter(searchExecute) {
  if (typeof searchExecute !== 'function') {
    throw new TypeError('createSearchAdapter: searchExecute must be a function');
  }
  return {
    Search: {
      resultKind: 'protocol-v1',
      decode: decodeSearchArgs,
      async execute(decoded, context) {
        // 只透传工具所需上下文：cwd 决定相对路径基准，signal 支持取消，
        // budget 决定会话级正文预算（W6：与 ReadFile 同源，避免 Search 写死 50KB）。
        return searchExecute(decoded, { cwd: context.cwd, signal: context.signal, budget: context.limits?.budget });
      },
    },
  };
}

module.exports = {
  createSearchAdapter,
  decodeSearchArgs,
};
