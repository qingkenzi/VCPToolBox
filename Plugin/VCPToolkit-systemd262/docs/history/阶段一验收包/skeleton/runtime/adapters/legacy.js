'use strict';
const SHELL = new Set(['ShellRun', 'ShellAwait', 'ShellKill']);

function createLegacyAdapter(tool, executor, decode = args => ({ ...args })) {
  if (typeof executor !== 'function') throw new TypeError('executor must be a function');
  return {
    decode,
    async execute(args, context, services) {
      const ctx = { cwd: context.cwd, signal: context.signal, budget: context.limits?.budget };
      // 只在 Shell 调用路径访问状态服务，Read/Write/Edit/Search 不触发加载。
      if (SHELL.has(tool)) return executor(args, ctx, await services.getLegacyStateStore());
      return executor(args, ctx);
    },
  };
}
module.exports = { createLegacyAdapter };
