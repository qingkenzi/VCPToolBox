'use strict';

const SHELL_TOOLS = new Set(['ShellRun', 'ShellAwait', 'ShellKill']);

function fail(message, code = 'INTERNAL_ERROR') {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function normalizeLegacy(tool, legacy, invocationId) {
  if (!isPlainObject(legacy)) fail('Legacy executor result must be an object.');
  const output = legacy.output === undefined ? '' : legacy.output;
  const details = legacy.details === undefined ? {} : legacy.details;
  if (typeof output !== 'string' || !isPlainObject(details)) {
    fail('Legacy executor result has an invalid shape.');
  }

  const data = { ...details };
  const internal = {
    protocolVersion: 1,
    tool,
    status: 'success',
    output,
    data,
    meta: { invocationId, complete: details.truncated !== true },
  };

  if (details.truncated === true) internal.meta.partialReason = 'limit';

  if (details.status === 'binary_blocked') {
    internal.status = 'error';
    internal.error = { code: 'UNSUPPORTED_CONTENT', message: 'The file content is not supported as text.', retryable: false };
    return internal;
  }

  const numericExit = typeof details.exitCode === 'number' && Number.isFinite(details.exitCode);
  if (details.status === 'error' || (numericExit && details.exitCode !== 0)) {
    const code = SHELL_TOOLS.has(tool) ? 'COMMAND_FAILED' : 'IO_ERROR';
    internal.status = 'error';
    internal.error = { code, message: output || 'The tool operation failed.', retryable: false };
    if (SHELL_TOOLS.has(tool)) internal.task = { state: 'failed', ...(typeof details.handle === 'string' && details.handle ? { handle: details.handle } : {}) };
    return internal;
  }

  if (SHELL_TOOLS.has(tool)) {
    const status = details.status;
    if (status === 'backgrounded' || status === 'still_running' || status === 'running') {
      internal.meta.complete = false;
      internal.meta.partialReason = 'running';
      internal.task = { state: 'running', ...(typeof details.handle === 'string' && details.handle ? { handle: details.handle } : {}) };
    } else if ((status === 'ok' || status === 'done') && details.exitCode === 0) {
      internal.task = { state: 'succeeded', ...(typeof details.handle === 'string' && details.handle ? { handle: details.handle } : {}) };
    } else if (status === 'ok' || status === 'done' || status === 'killed') {
      internal.meta.complete = false;
      internal.meta.partialReason = status === 'killed' ? 'unverified_termination' : 'unknown';
      internal.task = { state: 'unknown', ...(typeof details.handle === 'string' && details.handle ? { handle: details.handle } : {}) };
    }
  }
  return internal;
}

module.exports = { normalizeLegacy };
