'use strict';
/**
 * runtime/adapters/writeFile.js
 * WriteFile 的 protocol-v1 原生适配层（第三阶段 · 裁定 B：造新工具，不搬家）。
 *
 * 范本：runtime/adapters/search.js / shell.js。
 * 职责边界（手册 §10）：
 *  - adapter 只做「入参解码」与「调用工具执行器」，不猜结果类型、不伪造来源。
 *  - 声明 resultKind='protocol-v1'，由 runtime 走 protocol-v1 唯一转换路径。
 *  - tool 与 invocationId 一律由 runtime 填写，此处不参与。
 *
 * 对外契约（保持工具名/参数名/语义不变；权限不设限）：
 *  - path 必填非空 string；content 必填 string（**可为空串**）；
 *  - overwrite 可选**严格布尔**（boolean 或字符串 "true"/"false"；不做真值转换）；
 *    这是**安全相关**标志（缺省 false=仅新建；true=原子全量覆盖），故拒绝有歧义输入。
 *  - 未知字段一律丢弃（确定性：只保留合同字段）。
 *  - 注：原 `requireAdmin` HITL 人验码已随“权限不设限”移除。
 */

// B-6（2026-10-10）：解码原语统一从 runtime/decode.js 取（唯一事实源，不再就地复制）。
const { invalid, isPlainObject, decodeStrictBool } = require('../decode');

/**
 * 解码 WriteFile 参数并丢弃未知字段。
 * @returns {{path:string, content:string, overwrite:boolean}}
 */
const MAX_BATCH_FILES = 50;

function decodeWriteArgs(raw) {
  if (!isPlainObject(raw)) throw invalid('WriteFile: args must be an object.');

  if (raw.files !== undefined) {
    if (raw.path !== undefined || raw.content !== undefined) {
      throw invalid('WriteFile: cannot combine "files" with "path" or "content".');
    }
    let rawFiles = raw.files;
    if (typeof rawFiles === 'string') {
      try {
        rawFiles = JSON.parse(rawFiles);
      } catch {
        throw invalid('WriteFile: "files" JSON string is invalid.');
      }
    }
    if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
      throw invalid('WriteFile: "files" must be a non-empty array.');
    }
    if (rawFiles.length > MAX_BATCH_FILES) {
      throw invalid(`WriteFile: "files" exceeds maximum batch size of ${MAX_BATCH_FILES}.`);
    }
    const defaultOverwrite = decodeStrictBool(raw.overwrite, 'WriteFile', 'overwrite') ?? false;
    const files = rawFiles.map((item, idx) => {
      if (!isPlainObject(item)) {
        throw invalid(`WriteFile: files[${idx}] must be an object.`);
      }
      if (typeof item.path !== 'string' || item.path.length === 0) {
        throw invalid(`WriteFile: files[${idx}].path must be a non-empty string.`);
      }
      if (typeof item.content !== 'string') {
        throw invalid(`WriteFile: files[${idx}].content must be a string.`);
      }
      const itemOverwrite = item.overwrite === undefined
        ? defaultOverwrite
        : decodeStrictBool(item.overwrite, 'WriteFile', `files[${idx}].overwrite`);
      return { path: item.path, content: item.content, overwrite: itemOverwrite };
    });
    return { files };
  }

  const p = raw.path;
  if (typeof p !== 'string' || p.length === 0) {
    throw invalid('WriteFile: "path" must be a non-empty string.');
  }
  if (typeof raw.content !== 'string') {
    throw invalid('WriteFile: "content" must be a string.');
  }
  const decoded = { path: p, content: raw.content, overwrite: decodeStrictBool(raw.overwrite, 'WriteFile', 'overwrite') ?? false };
  return decoded;
}

/**
 * 创建 WriteFile 适配器。
 *
 * @param {Function} writeExecute tools/WriteFile.js 导出的执行器
 *        （签名 (args, ctx) → Promise<protocol-v1 结果>）
 * @returns {{ WriteFile: { resultKind:'protocol-v1', decode, execute } }}
 */
function createWriteFileAdapter(writeExecute) {
  if (typeof writeExecute !== 'function') {
    throw new TypeError('createWriteFileAdapter: writeExecute must be a function');
  }
  return {
    WriteFile: {
      resultKind: 'protocol-v1',
      decode: decodeWriteArgs,
      async execute(decoded, context) {
        // 只透传工具所需上下文：cwd 决定相对路径基准，signal 支持取消。
        return writeExecute(decoded, { cwd: context.cwd, signal: context.signal });
      },
    },
  };
}

module.exports = {
  createWriteFileAdapter,
  decodeWriteArgs,
};
