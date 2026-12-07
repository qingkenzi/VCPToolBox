'use strict';
/**
 * runtime/adapters/shell.js
 * Shell 三入口的适配层（手册 §10、§11）。
 *
 * 职责边界（§10）：adapter 仅做入参解码与结果桥接，所有创建/停止流程集中在 controller。
 *
 * A 批→C 批演化说明：
 *  - 解码与桥接骨架在 A 批成形；C 批按 §2.5 补字符串形态解码（真实 VCP 文本入口的字段
 *    一律为字符串），并由 VCPToolkit.js 在 config.taskController.enabled（默认 false，
 *    主审放行前不开启）为真时注入真实 createTaskController；默认仍走旧兼容路径。
 *  - adapter 声明 resultKind='protocol-v1'，由 runtime 走 protocol-v1 唯一转换路径。
 *  - adapter 不得伪造来源：tool 与 invocationId 一律由 runtime 填写，此处不参与。
 *
 * 参数合同（§9 有限等待 + §2.5 外部输入边界）：
 *  - ShellRun:  timeout 秒，缺失 30；安全整数或纯十进制整数字符串（如 "30"）；
 *               <=0 表示立即后台，>0 表示初次等待；background 严格 bool 或 "true"/"false"。
 *  - ShellAwait: handle + timeout 秒（同上），cursor / tail / quiet 为可选字段；
 *               quiet 严格 bool 或 "true"/"false"（decodeStrictBool），与 cursor 严格互斥、
 *               可与 tail 组合；quiet=true 且未显式给 timeout 时默认等待 90s（对齐
 *               控制器 maxAwaitTimeoutS 上限），仅静默等终态、不回吐中间日志。
 *  - ShellKill:  handle | requestId（严格二选一）；凭 requestId 定位时复用 ShellAwait 的
 *               会话作用域请求账本路径，仅在本会话内解析，不跨会话命中/误杀。
 *  拒绝：小数、布尔/数字当字符串布尔（"1"/1/""）、空白、指数、Infinity/NaN、非安全整数；
 *  明确不做真值转换。
 */

// 唯一事实源原则：Shell 入口集合只在 runtime/result.js 定义一处。
// 本文件原有同名 Object.freeze 数组定义（旧为死代码：仅导出、无引用）已删除；
// 如需该集合，从 result.js 导入，不要再就地复制。

/** ShellRun/ShellAwait 的默认等待秒数（§9）。 */
const DEFAULT_TIMEOUT_SECONDS = 30;
/** ShellAwait.quiet 的默认等待秒数：对齐 controller 侧 maxAwaitTimeoutS 硬上限（90s）。 */
const DEFAULT_QUIET_TIMEOUT_SECONDS = 90;
/** ShellAwait.tail 允许的最大尾行数。 */
const MAX_TAIL_LINES = 500;

// B-6（2026-10-10）：解码原语统一从 runtime/decode.js 取（唯一事实源，不再就地复制）。
const { invalid, isPlainObject, decodeStrictBool } = require('../decode');

/**
 * 解码 timeout（秒）。§2.5 外部输入边界（C 批补正）：
 * 合同：缺失 → 默认 30；接受安全整数，或**纯十进制整数字符串**（如 "30"/"-1"）；
 *       <=0 合法（表示立即后台 / 仅快照）。
 * 拒绝：小数、布尔、null、空串、带空白、指数/十六进制、Infinity/NaN、非安全整数。
 * 明确不做真值转换（不把 "true" 当布尔，不把 "3.0" 当数字）。
 */
function decodeTimeoutSeconds(value, tool) {
  if (value === undefined) return DEFAULT_TIMEOUT_SECONDS;
  if (typeof value === 'string') {
    // 纯十进制整数字符串（可带负号）：VCP 文本入口的真实形态
    if (!/^-?\d+$/.test(value)) {
      throw invalid(`${tool}: "timeout" must be a decimal integer string or number of seconds.`);
    }
    const n = Number(value);
    if (!Number.isSafeInteger(n)) {
      throw invalid(`${tool}: "timeout" must be a safe integer number of seconds.`);
    }
    return n;
  }
  if (typeof value !== 'number') {
    throw invalid(`${tool}: "timeout" must be a number of seconds.`);
  }
  if (!Number.isSafeInteger(value)) {
    throw invalid(`${tool}: "timeout" must be a safe integer number of seconds.`);
  }
  return value;
}

// decodeStrictBool 已上移至 runtime/decode.js（B-6）。

/**
 * 解码 handle（非空字符串，不 trim）。
 */
function decodeHandle(value, tool) {
  if (typeof value !== 'string' || value.length === 0) {
    throw invalid(`${tool}: "handle" must be a non-empty string.`);
  }
  return value;
}

/** R07：请求键形态：^[A-Za-z0-9._:-]{1,128}$。 */
const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

/** 解码可选 requestId（ShellRun）。缺失 → undefined。 */
function decodeOptionalRequestId(value, tool) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !REQUEST_ID_RE.test(value)) {
    throw invalid(`${tool}: "requestId" must be a string matching ^[A-Za-z0-9._:-]{1,128}$.`);
  }
  return value;
}

/** 解码可选 tail（ShellAwait）：1..500 正整数或纯十进制正整数字符串。 */
function decodeOptionalTail(value, tool) {
  if (value === undefined) return undefined;
  let n;
  if (typeof value === 'string') {
    if (!/^\d+$/.test(value)) {
      throw invalid(`${tool}: "tail" must be a positive integer between 1 and ${MAX_TAIL_LINES}.`);
    }
    n = Number(value);
  } else if (typeof value === 'number') {
    n = value;
  } else {
    throw invalid(`${tool}: "tail" must be a positive integer between 1 and ${MAX_TAIL_LINES}.`);
  }
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_TAIL_LINES) {
    throw invalid(`${tool}: "tail" must be a positive integer between 1 and ${MAX_TAIL_LINES}.`);
  }
  return n;
}

// ───────────────────────── ShellRun ─────────────────────────

/**
 * 解码 ShellRun 参数。
 * @returns {{ command: string, cwd?: string, timeout: number, background?: boolean }}
 */
function decodeShellRunArgs(raw) {
  if (!isPlainObject(raw)) throw invalid('ShellRun: args must be an object.');
  const command = raw.command;
  if (typeof command !== 'string') {
    throw invalid('ShellRun: "command" must be a string.');
  }
  // §3：原命令文本不 trim、不多一层 shell 转义
  const decoded = { command };
  if (raw.cwd !== undefined) {
    if (typeof raw.cwd !== 'string' || raw.cwd.length === 0) {
      throw invalid('ShellRun: "cwd" must be a non-empty string.');
    }
    decoded.cwd = raw.cwd;
  }
  decoded.timeout = decodeTimeoutSeconds(raw.timeout, 'ShellRun');
  const bg = decodeStrictBool(raw.background, 'ShellRun', 'background');
  if (bg !== undefined) decoded.background = bg;
  // R07：可选 requestId（合法显式键优先）
  const requestId = decodeOptionalRequestId(raw.requestId, 'ShellRun');
  if (requestId !== undefined) decoded.requestId = requestId;
  return decoded;
}

// ───────────────────────── ShellAwait ─────────────────────────

/**
 * 解码 ShellAwait 参数（R07）：handle 与 requestId 必须且只能提供一个。
 * 原 handle 调用保持兼容；cursor 语义不变。
 */
function decodeShellAwaitArgs(raw) {
  if (!isPlainObject(raw)) throw invalid('ShellAwait: args must be an object.');
  const hasHandle = raw.handle !== undefined && raw.handle !== null;
  const hasRequestId = raw.requestId !== undefined && raw.requestId !== null;
  if (hasHandle === hasRequestId) {
    throw invalid('ShellAwait: provide exactly one of "handle" or "requestId".');
  }
  const decoded = {};
  if (hasHandle) decoded.handle = decodeHandle(raw.handle, 'ShellAwait');
  if (hasRequestId) decoded.requestId = decodeOptionalRequestId(raw.requestId, 'ShellAwait');
  // quiet（P1 262opt-6）：严格布尔解码；缺失/显式 false 均不下发，保持旧回执形状不变。
  const quiet = decodeStrictBool(raw.quiet, 'ShellAwait', 'quiet');
  // 静默等终态是长等待场景：未显式给 timeout 时默认取 90s（= maxAwaitTimeoutS 上限），
  // 显式 timeout（含 <=0 快照）一律尊重调用方，不做真值转换。
  decoded.timeout = (quiet === true && raw.timeout === undefined)
    ? DEFAULT_QUIET_TIMEOUT_SECONDS
    : decodeTimeoutSeconds(raw.timeout, 'ShellAwait');
  if (raw.cursor !== undefined) {
    if (typeof raw.cursor !== 'string' || raw.cursor.length === 0) {
      throw invalid('ShellAwait: "cursor" must be a non-empty string.');
    }
    decoded.cursor = raw.cursor;
  }
  const tail = decodeOptionalTail(raw.tail, 'ShellAwait');
  if (tail !== undefined) {
    if (decoded.cursor !== undefined) {
      throw invalid('ShellAwait: "tail" and "cursor" are mutually exclusive.');
    }
    decoded.tail = tail;
  }
  if (quiet === true) {
    // quiet 只用于「从头静默等终态」，与 cursor 续读语义冲突（tail 可组合：终态后直取尾部）。
    if (decoded.cursor !== undefined) {
      throw invalid('ShellAwait: "quiet" and "cursor" are mutually exclusive.');
    }
    decoded.quiet = true;
  }
  return decoded;
}

// ───────────────────────── ShellKill ─────────────────────────

/** 解码 ShellKill 参数（R07 对称）：handle 与 requestId 必须且只能提供一个。 */
function decodeShellKillArgs(raw) {
  if (!isPlainObject(raw)) throw invalid('ShellKill: args must be an object.');
  const hasHandle = raw.handle !== undefined && raw.handle !== null;
  const hasRequestId = raw.requestId !== undefined && raw.requestId !== null;
  if (hasHandle === hasRequestId) {
    throw invalid('ShellKill: provide exactly one of "handle" or "requestId".');
  }
  const decoded = {};
  if (hasHandle) decoded.handle = decodeHandle(raw.handle, 'ShellKill');
  if (hasRequestId) decoded.requestId = decodeOptionalRequestId(raw.requestId, 'ShellKill');
  return decoded;
}

/**
 * 创建 Shell 适配器集合。
 *
 * @param {object} controller 任务控制器替身/真实实现，需提供：
 *        run(args, context) / awaitTask(args, context) / kill(args, context)
 * @returns {{ ShellRun: object, ShellAwait: object, ShellKill: object }}
 *          可直接并入 createRegistry 的 entries。
 */
function createShellAdapters(controller) {
  if (!controller || typeof controller !== 'object') {
    throw new TypeError('createShellAdapters: controller is required');
  }
  /** 校验 controller 具备所需方法。 */
  const need = (name) => {
    if (typeof controller[name] !== 'function') {
      throw new TypeError(`createShellAdapters: controller must implement ${name}()`);
    }
  };
  for (const m of ['run', 'awaitTask', 'kill']) need(m);

  /** 桥接：调用 controller 并把 protocol-v1 结果原样交给 runtime 归一。 */
  const bridge = (method, decoded, context) => controller[method](decoded, context);

  return {
    ShellRun: {
      resultKind: 'protocol-v1',
      decode: decodeShellRunArgs,
      async execute(decoded, context) {
        return bridge('run', decoded, context);
      },
    },
    ShellAwait: {
      resultKind: 'protocol-v1',
      decode: decodeShellAwaitArgs,
      async execute(decoded, context) {
        return bridge('awaitTask', decoded, context);
      },
    },
    ShellKill: {
      resultKind: 'protocol-v1',
      decode: decodeShellKillArgs,
      async execute(decoded, context) {
        return bridge('kill', decoded, context);
      },
    },
  };
}

module.exports = {
  DEFAULT_TIMEOUT_SECONDS,
  DEFAULT_QUIET_TIMEOUT_SECONDS,
  decodeShellRunArgs,
  decodeShellAwaitArgs,
  decodeShellKillArgs,
  decodeTimeoutSeconds,
  createShellAdapters,
};
