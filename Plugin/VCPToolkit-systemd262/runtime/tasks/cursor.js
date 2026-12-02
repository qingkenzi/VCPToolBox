'use strict';
/**
 * runtime/tasks/cursor.js
 * journal 读取游标的编解码（手册 §9 日志读取、B批 §2.4）。
 *
 * cursor 是不透明、有限长度、带版本、绑定任务身份的调用者令牌：
 *  - 不保存到 SQLite；后端不维护共享 offset。
 *  - 绑定 handle / boot / invocation；篡改或错任务 → INVALID_CURSOR。
 *  - 采用校验和（HMAC-SHA256）检测篡改。secret 由宿主注入（options.cursorSecret），
 *    缺省用编译期常量（防意外篡改，非高安全防线；生产建议注入独立 secret）。
 *
 * 明文载荷字段：
 *  - v   版本（当前 1）
 *  - h   handle
 *  - b   bootId
 *  - i   systemdInvocationId
 *  - jc  后端 journal 游标（不透明字符串，来自 sd-journal / 替身 backend）
 *  - off 当前 MESSAGE 内的字节偏移（用于巨行分片续读）
 *  - n   正向序号（防重复消费的辅助）
 *
 * 本模块是纯模块：无 I/O、无随机、不 require 工具。
 */

const crypto = require('node:crypto');

const CURSOR_VERSION = 1;
/**
 * 默认 secret：**确定性派生**（no 硬编码密钥）。
 *
 * 背景：原为编译期常量 'vcp-task-cursor-v1-secret'。cursor 是“同一进程内、由本框架
 * 铸造并回读”的锚点令牌，密钥目的仅是防意外混淆，而非抗敌手。硬编码常量只能防
 * “无意跨部署复用”，但会让“必须显式配置”的意图落空（缺省就悄悄用固定串）。
 *
 * 现改为显式注入优先；未注入时用**本插件根目录路径**派生：
 *  - 确定：同一部署反复进程/重启得到相同串（续读锚点跨重启仍有效）；
 *  - 唯一：不同安装实例/目录自然域隔离；
 *  - 不硬编码：即使未配 cursorSecret，也不再是人人可猜的固定串。
 * 仍强烈建议生产显式注入随机 `taskController.cursorSecret`；**若注入，必须同时注入
 * reader 与 controller**（否则铸/解不一致，锚点无法回读 —— 已修）。
 */
const DEFAULT_SECRET = (() => {
  const root = __dirname; // <plugin>/runtime/tasks
  return `vcp-task-cursor-v1:${require('node:crypto').createHash('sha256').update(root).digest('hex').slice(0, 32)}`;
})();

const MAX_TOKEN_LEN = 2048;

function fail(code, message, reason) {
  const e = new Error(message);
  e.code = code;
  if (reason) e.reason = reason;
  throw e;
}

/** 规范化载荷，只保留受控字段。 */
function normalizePayload(p) {
  if (!p || typeof p !== 'object') fail('INVALID_CURSOR', 'cursor payload must be an object', 'payload_invalid');
  const { h, b, i, jc, off, n } = p;
  for (const [k, v] of Object.entries({ h, b, jc })) {
    if (typeof v !== 'string' || v.length === 0 || v.length > 512) {
      fail('INVALID_CURSOR', `cursor field ${k} invalid`, 'payload_invalid');
    }
  }
  if (i !== undefined && i !== null && (typeof i !== 'string' || i.length > 256)) {
    fail('INVALID_CURSOR', 'cursor invocation invalid', 'payload_invalid');
  }
  if (off !== undefined && off !== null && (!Number.isSafeInteger(off) || off < 0)) {
    fail('INVALID_CURSOR', 'cursor offset invalid', 'payload_invalid');
  }
  if (n !== undefined && n !== null && (!Number.isSafeInteger(n) || n < 0)) {
    fail('INVALID_CURSOR', 'cursor ordinal invalid', 'payload_invalid');
  }
  return {
    h, b,
    i: i == null ? null : i,
    jc,
    off: off == null ? 0 : off,
    n: n == null ? 0 : n,
  };
}

function secretOf(options) {
  return (options && typeof options.cursorSecret === 'string' && options.cursorSecret)
    ? options.cursorSecret
    : DEFAULT_SECRET;
}

/**
 * 编码游标令牌。
 * @param {object} payload  { h, b, i, jc, off, n }
 * @param {object} [options] { cursorSecret }
 * @returns {string} base64url 令牌（长度受限）
 */
function encodeCursor(payload, options = {}) {
  const norm = normalizePayload(payload);
  const secret = secretOf(options);
  const body = Buffer.from(JSON.stringify({ v: CURSOR_VERSION, ...norm }), 'utf8').toString('base64url');
  const mac = crypto.createHmac('sha256', secret).update(body).digest('base64url').slice(0, 32);
  const token = `v1.${body}.${mac}`;
  if (token.length > MAX_TOKEN_LEN) fail('INVALID_CURSOR', 'cursor token too long');
  return token;
}

/**
 * 解码并校验游标令牌。
 * @param {string} token
 * @param {object} [options] { cursorSecret }
 * @returns {object} 规范化载荷
 * @throws code=INVALID_CURSOR（篡改 / 版本不符 / 格式非法）
 */
function decodeCursor(token, options = {}) {
  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_LEN) {
    fail('INVALID_CURSOR', 'cursor token invalid', 'token_invalid');
  }
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') fail('INVALID_CURSOR', 'cursor malformed', 'malformed');
  const [, body, mac] = parts;
  const secret = secretOf(options);
  const expect = crypto.createHmac('sha256', secret).update(body).digest('base64url').slice(0, 32);
  // 常量时间比较
  const a = Buffer.from(mac);
  const b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    fail('INVALID_CURSOR', 'cursor checksum mismatch', 'checksum_mismatch');
  }
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    fail('INVALID_CURSOR', 'cursor body invalid', 'body_invalid');
  }
  return normalizePayload(parsed);
}

/**
 * 校验游标是否绑定给定任务身份。
 * @returns {object} 规范化载荷
 * @throws code=INVALID_CURSOR（不匹配 / 篡改）
 */
function cursorFor(identity, token, options = {}) {
  const payload = decodeCursor(token, options);
  if (payload.h !== identity.handle || payload.b !== identity.bootId) {
    fail('INVALID_CURSOR', 'cursor not bound to this task', 'task_mismatch');
  }
  if (payload.i !== identity.systemdInvocationId) {
    fail('INVALID_CURSOR', 'cursor invocation mismatch', 'invocation_mismatch');
  }
  return payload;
}

module.exports = {
  encodeCursor,
  decodeCursor,
  cursorFor,
  CURSOR_VERSION,
  DEFAULT_SECRET,
  MAX_TOKEN_LEN,
};