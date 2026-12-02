'use strict';
/**
 * runtime/adapters/readFile.js
 * ReadFile 的 protocol-v1 原生适配层（第三阶段 · 裁定 B）。
 *
 * 历史：本适配器最初返回**裸 entry**（`{decode, execute}`），且**未声明 `resultKind`** ⇒
 * 默认走 legacy 路径，由 `normalizeLegacy` **推导** protocol-v1 外壳。
 * 结果虽然"看起来是 protocol-v1"，但**并非 ReadFile 直产** —— 裁定 B 要求四工具
 * "对内直产 protocol-v1"，此件是**最后补齐的一件**（2026-10-04）。
 *
 * 现形态与其余三件（search/writeFile/editFile）**统一**：
 *   - 返回**按工具名封装**的 entry：`{ ReadFile: { resultKind, decode, execute } }`；
 *   - 声明 `resultKind:'protocol-v1'` ⇒ 由 runtime 走 protocol-v1 唯一转换路径；
 *   - 入参解码仍用 `runtime/decode.js` 的 `decodeReadArgs`（唯一事实源，不重复实现）。
 *
 * 职责边界（手册 §10）：adapter 只做入参解码与上下文透传，不猜结果类型、不伪造来源；
 * tool 与 invocationId 一律由 runtime 填写。
 */

const { decodeReadArgs } = require('../decode');

/**
 * 创建 ReadFile 适配器。
 *
 * @param {Function} readExecute tools/ReadFile.js 导出的执行器
 *        （签名 (args, ctx) → Promise<protocol-v1 结果>）
 * @returns {{ ReadFile: { resultKind:'protocol-v1', decode, execute } }}
 */
function createReadFileAdapter(readExecute) {
  if (typeof readExecute !== 'function') throw new TypeError('createReadFileAdapter: readExecute must be a function');
  const entry = {
    resultKind: 'protocol-v1',
    decode: decodeReadArgs,
    async execute(args, context) {
      return readExecute(args, {
        cwd: context.cwd,
        signal: context.signal,
        budget: context.limits?.budget,
      });
    },
  };
  // 返回【按工具名封装】的 entry，与 search/writeFile/editFile 三件统一。
  // 同时保留【裸 entry】的兼容形态（`decode`/`execute` 直挂顶层）：
  //   · 生产契约测试 `docs/history/阶段一验收包/contract.test.cjs` 用 `createRegistry({ ReadFile: createReadFileAdapter(...) })`
  //     直接把它当 entry 用（不 spread）⇒ 若只返回封装形态会**破坏该验收文件**。
  //   · 两种形态都成立：封装形态供 `...createReadFileAdapter(...)` 使用；
  //     裸形态供 `ReadFile: createReadFileAdapter(...)` 使用（属性同源，非两份实现）。
  return { ReadFile: entry, ...entry };
}
module.exports = { createReadFileAdapter };
