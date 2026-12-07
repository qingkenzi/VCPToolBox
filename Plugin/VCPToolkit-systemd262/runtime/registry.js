'use strict';
/**
 * runtime/registry.js
 * 工具注册表（手册 §11：registry entry 支持 resultKind 声明）。
 *
 * entry 形态：
 *   {
 *     decode:   (args) => typed,
 *     execute:  async (typed, context, services) => raw,
 *     resultKind?: 'legacy' | 'protocol-v1'   // 缺失默认 legacy
 *   }
 *
 * 校验：
 *  - 未知工具名被忽略（不注册）。
 *  - decode/execute 必须是函数；resultKind 若声明必须在允许集合内，
 *    否则拒绝注册（避免运行期才暴露的类型歧义）。
 */

const TOOL_NAMES = Object.freeze(['ShellRun', 'ShellAwait', 'ShellKill', 'ShellList', 'ReadFile', 'WriteFile', 'EditFile', 'Search']);
const RESULT_KINDS = Object.freeze(['legacy', 'protocol-v1']);

function createRegistry(entries = {}) {
  const registry = new Map();
  for (const name of TOOL_NAMES) {
    const entry = entries[name];
    if (!entry) continue;
    if (typeof entry.decode !== 'function') {
      throw new TypeError(`registry entry "${name}" must provide a decode function`);
    }
    if (typeof entry.execute !== 'function') {
      throw new TypeError(`registry entry "${name}" must provide an execute function`);
    }
    if (entry.resultKind !== undefined && entry.resultKind !== null && !RESULT_KINDS.includes(entry.resultKind)) {
      throw new TypeError(`registry entry "${name}" has unknown resultKind "${String(entry.resultKind)}"`);
    }
    registry.set(name, entry);
  }
  return registry;
}

module.exports = { createRegistry, TOOL_NAMES, RESULT_KINDS };
