'use strict';
/**
 * runtime/adapters/editFile.js
 * EditFile 的 protocol-v1 原生适配层（第三阶段 · 裁定 B：造新工具，不搬家）。
 *
 * 范本：runtime/adapters/search.js / writeFile.js。
 * 职责边界（手册 §10）：
 *  - adapter 只做「入参解码」与「调用工具执行器」，不猜结果类型、不伪造来源。
 *  - 声明 resultKind='protocol-v1'，由 runtime 走 protocol-v1 唯一转换路径。
 *  - tool 与 invocationId 一律由 runtime 填写，此处不参与。
 *
 * 对外契约（保持工具名/参数名/语义不变）：
 *  - path 必填非空 string；
 *  - edits 为 `[{oldText, newText}]`；**兼容旧形态**（工具内做归一）：
 *      · 单个 {oldText,newText} 对象
 *      · JSON 字符串（"[...]" 或 "{...}"）
 *      · 顶层平铺 oldText/newText
 *    故此处**只校验 path**，`edits`/`oldText`/`newText` **原样透传**给工具做容错归一
 *    （避免在两层各写一份归一逻辑 —— 唯一事实源）。
 *  - expectedHash 可选 string（确定性 CAS）：ReadFile 输出的 [FILE_HASH]；同码→原子替换，
 *    异码→CONFLICT 拒绝。结构非法（非字符串）在此就地拒绝；语义比对在工具内与 preHash 完成。
 *  - 未知字段一律丢弃（确定性：只保留合同字段）。
 */

// B-6（2026-10-10）：解码原语统一从 runtime/decode.js 取（唯一事实源，不再就地复制）。
const { invalid, isPlainObject } = require('../decode');

/**
 * 解码 EditFile 参数并丢弃未知字段。
 * @returns {{path:string, edits?:*, oldText?:string, newText?:string}}
 */
function decodeEditArgs(raw) {
  if (!isPlainObject(raw)) throw invalid('EditFile: args must be an object.');
  const p = raw.path;
  if (typeof p !== 'string' || p.length === 0) {
    throw invalid('EditFile: "path" must be a non-empty string.');
  }
  const decoded = { path: p };
  // 三种等价形态原样透传（结构合法性由工具统一判定，避免双层归一）
  if (raw.edits !== undefined) decoded.edits = raw.edits;
  if (raw.oldText !== undefined) decoded.oldText = raw.oldText;
  if (raw.newText !== undefined) decoded.newText = raw.newText;
  // 确定性 CAS：expectedHash 只做“是否给了合法字符串”的形态校验（语义比对在工具内）。
  if (raw.expectedHash !== undefined && raw.expectedHash !== null) {
    if (typeof raw.expectedHash !== 'string' || raw.expectedHash.length === 0) {
      throw invalid('EditFile: "expectedHash" must be a non-empty string (the [FILE_HASH] from ReadFile).');
    }
    decoded.expectedHash = raw.expectedHash;
  }
  return decoded;
}

/**
 * 创建 EditFile 适配器。
 *
 * @param {Function} editExecute tools/EditFile.js 导出的执行器
 *        （签名 (args, ctx) → Promise<protocol-v1 结果>）
 * @returns {{ EditFile: { resultKind:'protocol-v1', decode, execute } }}
 */
function createEditFileAdapter(editExecute) {
  if (typeof editExecute !== 'function') {
    throw new TypeError('createEditFileAdapter: editExecute must be a function');
  }
  return {
    EditFile: {
      resultKind: 'protocol-v1',
      decode: decodeEditArgs,
      async execute(decoded, context) {
        // 只透传工具所需上下文：cwd 决定相对路径基准，signal 支持取消。
        return editExecute(decoded, { cwd: context.cwd, signal: context.signal });
      },
    },
  };
}

module.exports = {
  createEditFileAdapter,
  decodeEditArgs,
};
