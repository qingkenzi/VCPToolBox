'use strict';
/**
 * runtime/decode.js
 * 工具入参的确定类型解码（**唯一事实源**，B-6 2026-10-10）。
 *
 * 背景（宿主契约，证据 modules/vcpLoop/toolCallParser.js）：
 *  - AI 文本入口写入的工具参数**一律是字符串**（parseBlock → _normalizeFieldValue；
 *    非字符串直接置空串），所以 `timeout=30` 到此是 `"30"`、`overwrite=true` 是 `"true"`、
 *    `edits=[{...}]` 是 `"[{...}]"`；
 *  - 宿主自身注入的附属字段（river_context / vref_files）才是原生数组。
 *  ⇒ 每个参数都必须**同时接受原生值与等价文本形态**；本模块是唯一实现处，
 *    adapter 与工具不得各写一份（禁止双份事实源与口径漂移）。
 *
 * 纯函数：不 import runtime/工具/状态仓，不改写 raw。
 * 无效入参抛出 code='INVALID_ARGUMENT' 的 Error（不抛字符串）。
 */

const INTEGER_STRING = /^[0-9]+$/;

/** 完整 SHA-256 的十六进制形式（64 hex，允许大小写）。 */
const FULL_SHA256_HEX = /^[0-9a-fA-F]{64}$/;

/** 统一的非法参数错误（adapter 与工具共用；调用方必须自带工具名前缀）。 */
function invalid(message) {
  const error = new Error(message || 'invalid argument.');
  error.code = 'INVALID_ARGUMENT';
  return error;
}

/** plain object 判定（null/数组/类实例均不算）。 */
function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * 解码严格布尔（可选）。接受 boolean，或字符串 "true"/"false"；
 * 其余一律拒绝（含 "1"/1/""/"TRUE" —— 不做真值转换）。
 * undefined → undefined（未提供，由调用方决定缺省）。
 *
 * @param {*} value
 * @param {string} tool  错误消息里的工具名（如 'WriteFile'）
 * @param {string} name  参数名
 */
function decodeStrictBool(value, tool, name) {
  if (value === undefined) return undefined;
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw invalid(`${tool}: "${name}" must be a boolean or the strings "true"/"false".`);
}

/**
 * 解码正安全整数（可选，>=1）。
 * 接受 number 或**纯十进制整数字符串**；undefined → undefined；
 * null / 布尔 / 小数 / 0 / 负数 / 空串 / 带空白 / 指数 / Infinity / NaN / 不安全整数一律拒绝。
 */
function decodeSafePositiveInt(value, tool, name) {
  if (value === undefined) return undefined; // 缺失：结果中省略该字段
  let num;
  if (typeof value === 'number') {
    num = value;
  } else if (typeof value === 'string' && INTEGER_STRING.test(value)) {
    num = Number(value);
  } else {
    throw invalid(`${tool}: ${name} must be a positive integer or a decimal integer string.`);
  }
  if (!Number.isSafeInteger(num) || num < 1) {
    throw invalid(`${tool}: ${name} must be a positive integer >= 1.`);
  }
  return num;
}

/**
 * 解码非负安全整数（可选，>=0）。接受 number 或纯十进制整数字符串；
 * undefined → undefined（调用方决定缺省，如 Search.context 缺省 0）。
 */
function decodeNonNegativeInt(value, tool, name) {
  if (value === undefined) return undefined;
  let num;
  if (typeof value === 'number') {
    num = value;
  } else if (typeof value === 'string' && INTEGER_STRING.test(value)) {
    num = Number(value);
  } else {
    throw invalid(`${tool}: "${name}" must be a non-negative integer.`);
  }
  if (!Number.isSafeInteger(num) || num < 0) {
    throw invalid(`${tool}: "${name}" must be a non-negative safe integer.`);
  }
  return num;
}

/**
 * 解码「对象/数组」类参数（`edits` 等）：**原生值**或**合法 JSON 字符串**都接受。
 *  - 非字符串：原样返回（形状由调用方按各自契约校验）；
 *  - 字符串：JSON.parse，失败即 INVALID_ARGUMENT，并给出可行动提示；
 *  - undefined：返回 undefined。
 * 不做形状（array vs object）判定——那是各工具自己的契约。
 */
function decodeJsonContainer(value, tool, name) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    throw invalid(`${tool}: "${name}" must be an object/array, or a JSON string of one (invalid JSON received).`);
  }
}

/**
 * 解码 expectedHash：只接受 64 位十六进制 SHA-256（允许大小写），规范化为小写。
 * 缺失（undefined/null）→ 返回 undefined（允许第一次独立观察）；
 * 旧 12 位采样 hash / 非 hex / 非字符串 → INVALID_ARGUMENT，且必须能被调用方行动。
 * @param {*} value
 * @param {string} tool
 * @returns {string|undefined}
 */
function decodeExpectedHash(value, tool) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !FULL_SHA256_HEX.test(value.trim())) {
    throw invalid(`${tool}: "expectedHash" must be a full 64-hex SHA-256 string (the [FILE_HASH] from ReadFile); ` +
      `the old 12-hex sample hash is no longer accepted. Re-run ReadFile to obtain it.`);
  }
  return value.trim().toLowerCase();
}

const MAX_BATCH_READ_PATHS = 20;
const MAX_READ_RANGES = 20;

/**
 * 解码单文件多区间参数 ranges：接受 [[start, end], ...] 或 [{ start, end }, ...]（原生数组或 JSON 字符串），
 * 统一归一为 Array<[number, number]>（1-based 闭区间，start >= 1 且 end >= start）。
 */
function decodeReadRanges(rawRanges) {
  const parsed = decodeJsonContainer(rawRanges, 'ReadFile', 'ranges');
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw invalid('ReadFile: "ranges" must be a non-empty array of [start, end] line pairs.');
  }
  if (parsed.length > MAX_READ_RANGES) {
    throw invalid(`ReadFile: "ranges" exceeds maximum of ${MAX_READ_RANGES} ranges.`);
  }
  return parsed.map((item, idx) => {
    let startRaw;
    let endRaw;
    if (Array.isArray(item)) {
      if (item.length !== 2) {
        throw invalid(`ReadFile: ranges[${idx}] must be a [start, end] pair of length 2.`);
      }
      [startRaw, endRaw] = item;
    } else if (isPlainObject(item)) {
      startRaw = item.start;
      endRaw = item.end;
    } else {
      throw invalid(`ReadFile: ranges[${idx}] must be a [start, end] array or {start, end} object.`);
    }
    const start = decodeSafePositiveInt(startRaw, 'ReadFile', `ranges[${idx}].start`);
    const end = decodeSafePositiveInt(endRaw, 'ReadFile', `ranges[${idx}].end`);
    if (start === undefined || end === undefined) {
      throw invalid(`ReadFile: ranges[${idx}] requires both positive integer start and end.`);
    }
    if (end < start) {
      throw invalid(`ReadFile: ranges[${idx}] end (${end}) must be >= start (${start}).`);
    }
    return [start, end];
  });
}

/**
 * 解码 ReadFile 参数。
 * 单文件返回 { path, offset?, limit?, ranges?, expectedHash? }；批量读返回 { paths: Array<{ path, offset?, limit?, expectedHash? }> }。
 * 其余宿元信息（cwd/authorization/maid 等）一律丢弃；path 必须为长度>0 的字符串且不额外 trim。
 */
function decodeReadArgs(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw invalid('ReadFile: args must be an object.');
  }
  if (raw.paths !== undefined) {
    if (raw.path !== undefined) {
      throw invalid('ReadFile: cannot combine "paths" with "path".');
    }
    if (raw.ranges !== undefined) {
      throw invalid('ReadFile: cannot combine "paths" with "ranges".');
    }
    if (raw.expectedHash !== undefined && raw.expectedHash !== null) {
      throw invalid('ReadFile: cannot combine top-level "expectedHash" with "paths"; specify expectedHash per item instead.');
    }
    const rawPaths = decodeJsonContainer(raw.paths, 'ReadFile', 'paths');
    if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
      throw invalid('ReadFile: "paths" must be a non-empty array.');
    }
    if (rawPaths.length > MAX_BATCH_READ_PATHS) {
      throw invalid(`ReadFile: "paths" exceeds maximum batch size of ${MAX_BATCH_READ_PATHS}.`);
    }
    const defaultOffset = decodeSafePositiveInt(raw.offset, 'ReadFile', 'offset');
    const defaultLimit = decodeSafePositiveInt(raw.limit, 'ReadFile', 'limit');
    const paths = rawPaths.map((item, idx) => {
      if (typeof item === 'string') {
        if (item.length === 0) {
          throw invalid(`ReadFile: paths[${idx}] must be a non-empty string.`);
        }
        const entry = { path: item };
        if (defaultOffset !== undefined) entry.offset = defaultOffset;
        if (defaultLimit !== undefined) entry.limit = defaultLimit;
        return entry;
      }
      if (!isPlainObject(item)) {
        throw invalid(`ReadFile: paths[${idx}] must be a string or an object.`);
      }
      if (typeof item.path !== 'string' || item.path.length === 0) {
        throw invalid(`ReadFile: paths[${idx}].path must be a non-empty string.`);
      }
      const entry = { path: item.path };
      const itemOffset = item.offset !== undefined
        ? decodeSafePositiveInt(item.offset, 'ReadFile', `paths[${idx}].offset`)
        : defaultOffset;
      if (itemOffset !== undefined) entry.offset = itemOffset;
      const itemLimit = item.limit !== undefined
        ? decodeSafePositiveInt(item.limit, 'ReadFile', `paths[${idx}].limit`)
        : defaultLimit;
      if (itemLimit !== undefined) entry.limit = itemLimit;
      const itemHash = decodeExpectedHash(item.expectedHash, 'ReadFile');
      if (itemHash !== undefined) entry.expectedHash = itemHash;
      return entry;
    });
    return { paths };
  }
  const p = raw.path;
  if (typeof p !== 'string' || p.length === 0) {
    throw invalid('ReadFile: "path" must be a non-empty string.');
  }
  const decoded = { path: p };
  if (raw.ranges !== undefined) {
    if (raw.offset !== undefined) {
      throw invalid('ReadFile: cannot combine "ranges" with "offset".');
    }
    if (raw.limit !== undefined) {
      throw invalid('ReadFile: cannot combine "ranges" with "limit".');
    }
    decoded.ranges = decodeReadRanges(raw.ranges);
  } else {
    const offset = decodeSafePositiveInt(raw.offset, 'ReadFile', 'offset');
    if (offset !== undefined) decoded.offset = offset;
    const limit = decodeSafePositiveInt(raw.limit, 'ReadFile', 'limit');
    if (limit !== undefined) decoded.limit = limit;
  }
  // R02：ReadFile 可选 expectedHash，用于版本绑定续页；缺省允许第一次独立观察。
  const expectedHash = decodeExpectedHash(raw.expectedHash, 'ReadFile');
  if (expectedHash !== undefined) decoded.expectedHash = expectedHash;
  return decoded;
}

module.exports = {
  // 共享原语（B-6：adapter 与工具的唯一解码实现处）
  invalid,
  isPlainObject,
  decodeStrictBool,
  decodeSafePositiveInt,
  decodeNonNegativeInt,
  decodeJsonContainer,
  // ReadFile 专用（保持既有导出与签名不变）
  decodeReadArgs,
  decodeReadRanges,
  decodeExpectedHash,
  FULL_SHA256_HEX,
};
