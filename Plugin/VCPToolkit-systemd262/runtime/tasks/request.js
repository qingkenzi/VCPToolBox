'use strict';
/**
 * runtime/tasks/request.js — 请求键与指纹（R05/R07）。
 *
 * 纯函数：不 I/O、不连总线、不读配置。
 *  - validateRequestId：非空字符串，^[A-Za-z0-9._:-]{1,128}$。
 *  - sessionScopeHash：把宿主 sessionKey 单向哈希成请求账本的会话作用域键（不落库原值）。
 *  - requestFingerprint(spec)：对固定数组的 JSON 做 SHA-256。
 *    资源值来自**已经通过 buildTransientSpec 校验的 properties Map**（唯一真实来源）。
 *    不包含随机 handle/unit、时间、cursor、前台 timeout、background、整个环境或凭证。
 */

const crypto = require('node:crypto');

const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

/** 生成一次性自动请求键（auto-<8hex>），供缺省 requestId 的非幂等短命令使用。 */
function generateAutoRequestId() {
  return `auto-${crypto.randomBytes(4).toString('hex')}`;
}

/** 请求键校验（R07）：非法即 INVALID_ARGUMENT。 */
function validateRequestId(value, { name = 'requestId' } = {}) {
  if (typeof value !== 'string' || !REQUEST_ID_RE.test(value)) {
    const e = new Error(`${name} must be a non-empty string matching ^[A-Za-z0-9._:-]{1,128}$.`);
    e.code = 'INVALID_ARGUMENT';
    throw e;
  }
  return value;
}

/** 从 properties Map 取属性值（缺失/无值 → null 的字符串形态）。 */
function propValue(spec, name) {
  const p = spec && spec.properties && spec.properties.get ? spec.properties.get(name) : null;
  if (!p || p.value === undefined || p.value === null) return 'null';
  return String(p.value);
}

/**
 * 对固定数组的 JSON 做 SHA-256（R05）。
 * @param {object} spec buildTransientSpec 的返回值（含 properties Map）
 * @returns {string} 64hex
 */
function requestFingerprint(spec) {
  const tuple = [
    1,
    spec.command,
    spec.cwd,
    propValue(spec, 'TimeoutStopUSec'),
    propValue(spec, 'RuntimeMaxUSec'),
    propValue(spec, 'MemoryMax'),
    propValue(spec, 'MemorySwapMax'),
    propValue(spec, 'TasksMax'),
    propValue(spec, 'CPUQuotaPerSecUSec'),
  ];
  return crypto.createHash('sha256').update(JSON.stringify(tuple)).digest('hex');
}

/**
 * 会话作用域键（R07 会话隔离）：把宿主 `context.sessionKey` 单向哈希后写入请求账本。
 * - 空/非字符串 → null（无作用域：stdio/测试/旧宿主调用保持全局可见，向后兼容）。
 * - 哈希而非明文：账本不持久保存宿主会话标识原值（§5 不存宿主环境）。
 * @param {unknown} sessionKey
 * @returns {string|null} 64hex 或 null
 */
function sessionScopeHash(sessionKey) {
  if (typeof sessionKey !== 'string') return null;
  const trimmed = sessionKey.trim();
  if (!trimmed) return null;
  return crypto.createHash('sha256').update(trimmed).digest('hex');
}

module.exports = { validateRequestId, generateAutoRequestId, requestFingerprint, sessionScopeHash, REQUEST_ID_RE };
