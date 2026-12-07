'use strict';
/**
 * runtime/tasks/controller/validators.js
 * controller 侧强类型参数校验与纯基础工具（无 I/O、无闭包状态）。
 */

const { isPlainObject } = require('../results.js');

function errWith(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function absPath(p, name) {
  if (typeof p !== 'string' || !p.startsWith('/') || p.includes('\0')) {
    throw new TypeError(`createTaskController: policy.${name} must be an absolute path`);
  }
  return p;
}

function positive(v, dflt) {
  return Number.isSafeInteger(v) && v > 0 ? v : dflt;
}

function validateRunArgs(args) {
  if (!isPlainObject(args)) throw errWith('INVALID_ARGUMENT', 'args must be an object');
  if (typeof args.command !== 'string' || args.command.length === 0) {
    throw errWith('INVALID_ARGUMENT', 'field "command" must be a non-empty string');
  }
  if (Buffer.byteLength(args.command, 'utf8') > 1 << 20) {
    throw errWith('INVALID_ARGUMENT', 'field "command" exceeds 1MiB');
  }
  if (args.cwd !== undefined) {
    if (typeof args.cwd !== 'string' || !args.cwd.startsWith('/') || args.cwd.includes('..')) {
      throw errWith('INVALID_ARGUMENT', 'field "cwd" must be an absolute path without ".."');
    }
  }
  if (args.timeout !== undefined && (!Number.isSafeInteger(args.timeout))) {
    throw errWith('INVALID_ARGUMENT', 'field "timeout" must be an integer number of seconds');
  }
  if (args.background !== undefined && typeof args.background !== 'boolean') {
    throw errWith('INVALID_ARGUMENT', 'field "background" must be a boolean');
  }
}

function validateHandleArg(args) {
  if (!isPlainObject(args)) throw errWith('INVALID_ARGUMENT', 'args must be an object');
  const hasHandle = typeof args.handle === 'string' && args.handle.length > 0;
  const hasRequestId = typeof args.requestId === 'string' && args.requestId.length > 0;
  if (args.requestId !== undefined && !hasRequestId) {
    throw errWith('INVALID_ARGUMENT', 'field "requestId" must be a non-empty string');
  }
  // R07：handle 与 requestId 必须且只能提供一个（严格二选一）。
  if (hasHandle === hasRequestId) {
    throw errWith('INVALID_ARGUMENT', 'provide exactly one of "handle" or "requestId"');
  }
  if (args.cursor !== undefined && args.cursor !== null && typeof args.cursor !== 'string') {
    throw errWith('INVALID_ARGUMENT', 'field "cursor" must be a string');
  }
  if (args.timeout !== undefined && !Number.isSafeInteger(args.timeout)) {
    throw errWith('INVALID_ARGUMENT', 'field "timeout" must be an integer number of seconds');
  }
  if (args.quiet !== undefined && typeof args.quiet !== 'boolean') {
    throw errWith('INVALID_ARGUMENT', 'field "quiet" must be a boolean');
  }
}

function validateKillArg(args) {
  if (!isPlainObject(args)) throw errWith('INVALID_ARGUMENT', 'args must be an object');
  const hasHandle = typeof args.handle === 'string' && args.handle.length > 0;
  const hasRequestId = typeof args.requestId === 'string' && args.requestId.length > 0;
  if (args.handle !== undefined && !hasHandle) {
    throw errWith('INVALID_ARGUMENT', 'field "handle" must be a non-empty string');
  }
  if (args.requestId !== undefined && !hasRequestId) {
    throw errWith('INVALID_ARGUMENT', 'field "requestId" must be a non-empty string');
  }
  // R07 对称：handle 与 requestId 必须且只能提供一个（严格二选一）。
  if (hasHandle === hasRequestId) {
    throw errWith('INVALID_ARGUMENT', 'provide exactly one of "handle" or "requestId"');
  }
}

module.exports = {
  errWith,
  absPath,
  positive,
  validateRunArgs,
  validateHandleArg,
  validateKillArg,
};