'use strict';

// TODO: 按实现规格 §5-§6 实现状态机、调用计数、统一错误边界和宿主 wrapper。
function createRuntime({ registry, services = {}, config = {} } = {}) {
  if (!(registry instanceof Map)) throw new TypeError('registry must be a Map');
  return {
    async initialize() { throw Object.assign(new Error('TODO: initialize'), { code: 'NOT_IMPLEMENTED' }); },
    async execute() { throw Object.assign(new Error('TODO: execute'), { code: 'NOT_IMPLEMENTED' }); },
    async shutdown() { throw Object.assign(new Error('TODO: shutdown'), { code: 'NOT_IMPLEMENTED' }); },
  };
}

module.exports = { createRuntime };
