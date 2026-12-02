'use strict';
/**
 * runtime/tasks/receipt.js
 * receipt 解析与校验（手册 §5 receipt schema、§7 receipt writer 平台合同）。
 *
 * receipt 由独立短命 C helper 写出（§7），本模块负责解析与严格校验。
 * 合同：
 *  - 字段固定为：version、installId、handle、bootId、unit、systemdInvocationId、
 *    serviceResult、exitKind、exitStatus、writtenRealtime、writtenMonotonic。
 *  - 未知值显式 null（不填伪造退出码）。
 *  - 长度上限 4KiB；字符串长度与枚举严格校验。
 *  - receipt 不携带命令、日志、密钥。
 *
 * 本模块是纯函数模块：不读文件、不连数据库、不 require 工具。
 * 文件读取与原子发布由 controller/helper 负责；此处只处理"已读到的字节/对象"。
 */

const crypto = require('node:crypto');
const { RECEIPT, EXIT_KIND, SERVICE_RESULT, isPlainObject } = require('./dto.js');

/** 允许出现在 receipt 中的键（白名单，防注入额外字段）。 */
const ALLOWED_KEYS = Object.freeze([
  'version',
  'installId',
  'handle',
  'bootId',
  'unit',
  'systemdInvocationId',
  'serviceResult',
  'exitKind',
  'exitStatus',
  'writtenRealtime',
  'writtenMonotonic',
]);

/** 必填键（其余可为 null）。 */
const REQUIRED_KEYS = Object.freeze([
  'version',
  'installId',
  'handle',
  'bootId',
  'unit',
]);

/** 允许的 exitKind 取值（对齐 $EXIT_CODE 原值；缺证据 null）。 */
const EXIT_KINDS = Object.freeze([EXIT_KIND.EXITED, EXIT_KIND.KILLED, EXIT_KIND.DUMPED]);

/** serviceResult 字符集校验（§3.1）：$SERVICE_RESULT 权威在 systemd 自身，未知值不拒、原样落盘。 */
const SERVICE_RESULT_RE = /^[A-Za-z][A-Za-z0-9-]*$/;

/** 信号名字符集级校验（§3.1）：字母/数字/+/ -，覆盖实时信号 RTMIN+n / RTMAX-n，不做 POSIX 枚举。 */
const SIGNAL_NAME_RE = /^[A-Za-z0-9+-]+$/;

/** 构造带 code 的错误。 */
function fail(message, code) {
  const e = new Error(message);
  e.code = code;
  throw e;
}

/** 校验一个可为 null 的字符串字段。 */
function checkNullableString(value, name) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') fail(`receipt: ${name} must be a string or null.`, 'RECEIPT_INVALID');
  if (value.length === 0) fail(`receipt: ${name} must not be empty when present.`, 'RECEIPT_INVALID');
  if (value.length > RECEIPT.MAX_STRING) {
    fail(`receipt: ${name} exceeds max length ${RECEIPT.MAX_STRING}.`, 'RECEIPT_INVALID');
  }
  return value;
}

/** 校验可空的整数（writtenRealtime / writtenMonotonic）。 */
function checkNullableInt(value, name) {
  if (value === null || value === undefined) return null;
  if (!Number.isInteger(value)) fail(`receipt: ${name} must be an integer or null.`, 'RECEIPT_INVALID');
  return value;
}

/**
 * 校验 exitStatus：由 exit_kind 定格式（C-0 规则，§3.1）。
 *  - exited    → 可解析数字码（接受 int 或 "0"/"17" 字符串，落库前归一为字符串存）；缺码 → 拒
 *  - killed    → 信号名字符串（字符集级，含 RTMIN+n）或 null（缺证据）
 *  - dumped    → 触发信号名字符串（字符集级）或 null（缺证据）
 *  - null      → status 必 null
 */
function checkNullableExitStatus(value, exitKind) {
  if (exitKind === null) {
    if (value === null || value === undefined) return null;
    fail('receipt: exitStatus must be null when exitKind is null.', 'RECEIPT_INVALID');
  }
  if (value === null || value === undefined) return null;
  if (exitKind === EXIT_KIND.EXITED) {
    // 接受 int 或数字码字符串，统一归一为字符串（C-0：原样存 $EXIT_STATUS formatted as string）
    let s;
    if (typeof value === 'number') {
      if (!Number.isInteger(value)) fail('receipt: exitStatus must be an integer code string or null.', 'RECEIPT_INVALID');
      s = String(value);
    } else if (typeof value === 'string') {
      if (!/^-?[0-9]+$/.test(value)) fail('receipt: exitStatus must be a numeric code string or null.', 'RECEIPT_INVALID');
      s = value;
    } else {
      fail('receipt: exitStatus must be a numeric code string or null.', 'RECEIPT_INVALID');
    }
    return s;
  }
  // killed / dumped：信号名字符串（字符集级，不做 POSIX 枚举）
  if (typeof value !== 'string') fail(`receipt: exitStatus must be a signal name string or null for exitKind=${exitKind}.`, 'RECEIPT_INVALID');
  if (value.length === 0) fail('receipt: exitStatus must not be empty when present.', 'RECEIPT_INVALID');
  if (value.length > RECEIPT.MAX_STRING) {
    fail(`receipt: exitStatus exceeds max length ${RECEIPT.MAX_STRING}.`, 'RECEIPT_INVALID');
  }
  if (!SIGNAL_NAME_RE.test(value)) fail('receipt: exitStatus is not a valid signal name.', 'RECEIPT_INVALID');
  return value;
}

/**
 * 解析并严格校验 receipt 对象。
 * @param {object} raw 由 JSON 解析得到的普通对象
 * @returns {{ receipt: object, digest: string }} 规范化 receipt 与其内容摘要
 * @throws {Error} code=RECEIPT_INVALID / RECEIPT_VERSION_UNSUPPORTED / RECEIPT_OVERSIZE
 */
function parseReceipt(raw) {
  if (!isPlainObject(raw)) fail('receipt: payload must be a plain object.', 'RECEIPT_INVALID');

  // 先做体积上限（序列化后 4KiB）——大对象直接拒，避免后续解析开销
  let serialized;
  try {
    serialized = JSON.stringify(raw);
  } catch {
    fail('receipt: payload is not serializable.', 'RECEIPT_INVALID');
  }
  if (Buffer.byteLength(serialized, 'utf8') > RECEIPT.MAX_BYTES) {
    fail(`receipt: payload exceeds ${RECEIPT.MAX_BYTES} bytes.`, 'RECEIPT_OVERSIZE');
  }

  // 白名单：拒绝任何未登记字段（receipt 不得夹带命令/日志/密钥）
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_KEYS.includes(key)) {
      fail(`receipt: unexpected field "${key}".`, 'RECEIPT_INVALID');
    }
  }

  // 必填字段
  for (const key of REQUIRED_KEYS) {
    if (raw[key] === undefined || raw[key] === null) {
      fail(`receipt: missing required field "${key}".`, 'RECEIPT_INVALID');
    }
  }

  // 版本
  if (raw.version !== RECEIPT.VERSION) {
    fail(`receipt: unsupported version ${String(raw.version)}.`, 'RECEIPT_VERSION_UNSUPPORTED');
  }

  const receipt = {
    version: RECEIPT.VERSION,
    installId: checkNullableString(raw.installId, 'installId'),
    handle: checkNullableString(raw.handle, 'handle'),
    bootId: checkNullableString(raw.bootId, 'bootId'),
    unit: checkNullableString(raw.unit, 'unit'),
    systemdInvocationId: checkNullableString(raw.systemdInvocationId, 'systemdInvocationId'),
    serviceResult: raw.serviceResult === undefined ? null : checkNullableString(raw.serviceResult, 'serviceResult'),
    exitKind: raw.exitKind === undefined ? null : checkNullableString(raw.exitKind, 'exitKind'),
    exitStatus: checkNullableExitStatus(raw.exitStatus, raw.exitKind === undefined ? null : raw.exitKind),
    writtenRealtime: checkNullableInt(raw.writtenRealtime, 'writtenRealtime'),
    writtenMonotonic: checkNullableInt(raw.writtenMonotonic, 'writtenMonotonic'),
  };

  // 校验：exitKind 受控集合或 null；serviceResult 仅字符集校验（§7-8：未知值不拒、原样落盘，
  // 但非法字符仍拒——否则基线内也含下划线等绝不会由 systemd 产出的形态）
  if (receipt.exitKind !== null && !EXIT_KINDS.includes(receipt.exitKind)) {
    fail(`receipt: unknown exitKind "${receipt.exitKind}".`, 'RECEIPT_INVALID');
  }
  if (receipt.serviceResult !== null && !SERVICE_RESULT_RE.test(receipt.serviceResult)) {
    fail(`receipt: invalid serviceResult "${receipt.serviceResult}".`, 'RECEIPT_INVALID');
  }
  // exitStatus 与 exitKind 的一致性：声明 exited 时必须有数字码（checkNullableExitStatus 已保证）
  if (receipt.exitKind === EXIT_KIND.EXITED && receipt.exitStatus === null) {
    fail('receipt: exitKind=exited requires exitStatus.', 'RECEIPT_INVALID');
  }

  return { receipt, digest: digestOf(receipt) };
}

/** 从原始字节解析（helper 写出的 JSON 文本）。 */
function parseReceiptBytes(buffer) {
  if (!Buffer.isBuffer(buffer)) fail('receipt: expected a Buffer.', 'RECEIPT_INVALID');
  if (buffer.length > RECEIPT.MAX_BYTES) {
    fail(`receipt: payload exceeds ${RECEIPT.MAX_BYTES} bytes.`, 'RECEIPT_OVERSIZE');
  }
  let raw;
  try {
    raw = JSON.parse(buffer.toString('utf8'));
  } catch {
    fail('receipt: payload is not valid JSON.', 'RECEIPT_INVALID');
  }
  return parseReceipt(raw);
}

/**
 * receipt 内容摘要：对规范化后的固定字段序列计算 sha256。
 * 用途：同身份同内容 → 幂等；同身份不同内容 → 冲突（§7）。
 * 摘要不含 writtenRealtime/writtenMonotonic，避免同一事实因写入时刻不同被误判冲突。
 */
function digestOf(receipt) {
  const canonical = {
    version: receipt.version,
    installId: receipt.installId,
    handle: receipt.handle,
    bootId: receipt.bootId,
    unit: receipt.unit,
    systemdInvocationId: receipt.systemdInvocationId,
    serviceResult: receipt.serviceResult,
    exitKind: receipt.exitKind,
    exitStatus: receipt.exitStatus,
  };
  return `sha256:${crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex')}`;
}

/**
 * 由 receipt 派生任务的稳定身份键（receipts.identity 主键，§5）。
 * 采用 (installId, handle, bootId, systemdInvocationId) 组合；
 * invocationId 缺失时退化为 boot+handle，仍保证同一 boot 内唯一。
 */
function identityOf(receipt) {
  const inv = receipt.systemdInvocationId || '-';
  return `${receipt.installId}|${receipt.handle}|${receipt.bootId}|${inv}`;
}

/**
 * 把 receipt 转换为 reducer 可消费的 evidence。
 * 字段名采用 evidence 约定的 camelCase（与 receipt JSON 一致）。
 */
function toEvidence(receipt, { receiptDigest } = {}) {
  return {
    kind: 'receipt',
    unit: receipt.unit,
    systemdInvocationId: receipt.systemdInvocationId,
    serviceResult: receipt.serviceResult,
    exitKind: receipt.exitKind,
    exitStatus: receipt.exitStatus,
    bootId: receipt.bootId,
    receiptDigest: receiptDigest || digestOf(receipt),
  };
}

module.exports = {
  parseReceipt,
  parseReceiptBytes,
  digestOf,
  identityOf,
  toEvidence,
  ALLOWED_KEYS,
  REQUIRED_KEYS,
};
