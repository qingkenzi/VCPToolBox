'use strict';
// 仅保留用于冻结的阶段一验收契约测试（docs/history/阶段一验收包/contract.test.cjs，受 check-delivery.cjs 门禁锁定）；生产路径零引用。
// 唯一事实源原则：Shell 入口集合只在 runtime/result.js 定义一处，此处引用不复制。
const { SHELL_TOOLS } = require('../result.js');

function createLegacyAdapter(tool, executor, decode = args => ({ ...args })) {
  if (typeof executor !== 'function') throw new TypeError('executor must be a function');
  return {
    decode,
    async execute(args, context, services) {
      const ctx = { cwd: context.cwd, signal: context.signal, budget: context.limits?.budget };
      // 只在 Shell 调用路径访问状态服务，Read/Write/Edit/Search 不触发加载。
      if (SHELL_TOOLS.has(tool)) return executor(args, ctx, await services.getLegacyStateStore());
      return executor(args, ctx);
    },
  };
}
module.exports = { createLegacyAdapter };
