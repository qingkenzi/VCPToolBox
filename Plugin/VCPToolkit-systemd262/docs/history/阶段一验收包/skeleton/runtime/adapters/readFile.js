'use strict';
const { decodeReadArgs } = require('../decode');

// 返回旧结果；只能由 runtime 调用 normalizeLegacy 一次。
function createReadFileAdapter(readExecute) {
  if (typeof readExecute !== 'function') throw new TypeError('readExecute must be a function');
  return {
    decode: decodeReadArgs,
    async execute(args, context) {
      return readExecute(args, {
        cwd: context.cwd,
        signal: context.signal,
        budget: context.limits?.budget,
      });
    },
  };
}
module.exports = { createReadFileAdapter };
