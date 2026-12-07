'use strict';
/**
 * runtime/tasks/schema.js
 * SQLite schema 定义与迁移（手册 §5 数据合同；R05：schema v2；R07：v3 会话作用域；
 * ShellList：v4 任务级会话作用域）。
 *
 * 约束（§5）：
 * - 至少包含 tasks / receipts / metadata / task_requests 表及指定字段。
 * - 不存 observer cursor；不持久保存整份宿主环境和密钥。
 * - 数据目录 0700、文件 0600（由 store-worker 落地时强制）。
 *
 * R05：
 * - 版本只定义一处：从 dto.LIMITS.SCHEMA_VERSION 取（目前 =4），避免双份事实源。
 * - v2 新增 tasks 列（停止证明 / 恢复无进展）与 task_requests 请求账本。
 * - task_requests 刻意不设指向 tasks 的 FK/级联：任务过期删除后仍保留请求墓碑，
 *   防相同键重新启动命令。
 * - v3（R07 会话隔离）：task_requests 新增 session_key（宿主 sessionKey 的 SHA-256，
 *   非明文）。NULL 表历史/无作用域墓碑（跨会话可见，向后兼容）；非 NULL 时查询方
 *   作用域不同则视为 missing，ShellAwait/ShellKill 均不得跨会话命中。
 * - v4（ShellList）：tasks 新增 session_key（同一哈希；''=无作用域，NULL=旧库历史行）。
 *   只读枚举严格按当前作用域过滤，历史 NULL 行对任何调用方不可见。
 */

const { LIMITS, STOP_DISPATCH_STATE } = require('./dto.js');

const SCHEMA_VERSION = LIMITS.SCHEMA_VERSION;

/**
 * v1 建表语句（历史版本，保持不变）。
 */
const MIGRATION_V1 = `
CREATE TABLE IF NOT EXISTS metadata (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  handle                  TEXT PRIMARY KEY,
  install_id              TEXT NOT NULL,
  boot_id                 TEXT NOT NULL,
  unit                    TEXT NOT NULL UNIQUE,
  systemd_invocation_id   TEXT,
  state                   TEXT NOT NULL,
  revision                INTEGER NOT NULL DEFAULT 0,
  created_at              INTEGER NOT NULL,
  started_at              INTEGER,
  finished_at             INTEGER,
  command                 TEXT NOT NULL,
  cwd                     TEXT NOT NULL,
  effective_policy_json   TEXT NOT NULL,
  start_attempted         INTEGER NOT NULL DEFAULT 0,
  start_outcome           TEXT NOT NULL DEFAULT 'not_sent',
  stop_requested_at       INTEGER,
  stop_request_id         TEXT,
  termination             TEXT NOT NULL DEFAULT 'not_requested',
  service_result          TEXT,
  exit_kind               TEXT,
  exit_status             TEXT,
  cause                   TEXT,
  uncertainty_reason      TEXT,
  receipt_digest          TEXT,
  expires_at              INTEGER
);

CREATE TABLE IF NOT EXISTS receipts (
  identity    TEXT PRIMARY KEY,
  handle      TEXT NOT NULL REFERENCES tasks(handle),
  digest      TEXT NOT NULL,
  imported_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tasks_state ON tasks(state);
CREATE INDEX IF NOT EXISTS idx_tasks_unit ON tasks(unit);
CREATE INDEX IF NOT EXISTS idx_tasks_boot ON tasks(boot_id);
CREATE INDEX IF NOT EXISTS idx_tasks_expires ON tasks(expires_at);
CREATE INDEX IF NOT EXISTS idx_receipts_handle ON receipts(handle);
`;

/**
 * v2 迁移（R05）：停发证明列、恢复无进展列、请求账本。
 * 整个迁移在现有事务中执行（store-worker 的 db.transaction 包裹 exec + pragma）。
 */
const MIGRATION_V2 = `
ALTER TABLE tasks ADD COLUMN stop_dispatch_state    TEXT NOT NULL DEFAULT 'not_sent';
ALTER TABLE tasks ADD COLUMN stop_ack_at            INTEGER;
ALTER TABLE tasks ADD COLUMN stop_ack_request_id    TEXT;
ALTER TABLE tasks ADD COLUMN stop_ack_invocation_id TEXT;
ALTER TABLE tasks ADD COLUMN stop_ack_boot_id       TEXT;
ALTER TABLE tasks ADD COLUMN recovery_stalled       INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tasks ADD COLUMN recovery_no_progress   INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tasks ADD COLUMN recovery_progress_key  TEXT;

CREATE TABLE IF NOT EXISTS task_requests (
  install_id          TEXT NOT NULL,
  request_id          TEXT NOT NULL,
  fingerprint_version INTEGER NOT NULL,
  fingerprint         TEXT NOT NULL,
  handle              TEXT NOT NULL UNIQUE,
  created_at          INTEGER NOT NULL,
  PRIMARY KEY (install_id, request_id)
);
`;

/**
 * v3 迁移（R07 会话隔离）：请求账本记录会话作用域键（SHA-256，不存明文）。
 * NULL = 历史/无作用域墓碑（保持全局可见）；非 NULL 时仅同作用域可见。
 */
const MIGRATION_V3 = `
ALTER TABLE task_requests ADD COLUMN session_key TEXT;
`;

/**
 * v4 迁移（ShellList 会话作用域枚举）：tasks 记录创建者的会话作用域键（SHA-256，不存明文）。
 * - 旧库升级：旧行自动为 NULL（历史无作用域），不重写、不猜测、不破坏既有数据；
 * - 新行：有 sessionKey 的会话写入 64hex；无会话调用方写入 ''（显式无作用域）；
 * - ShellList 查询只按当前作用域严格过滤，NULL 对任何调用方均不可见（历史行不泄露）。
 */
const MIGRATION_V4 = `
ALTER TABLE tasks ADD COLUMN session_key TEXT;
CREATE INDEX IF NOT EXISTS idx_tasks_session_created ON tasks(session_key, created_at);
`;

/** 每个 schema 版本对应的迁移语句（按序执行，事务内）。 */
const MIGRATIONS = Object.freeze({
  1: MIGRATION_V1,
  2: MIGRATION_V2,
  3: MIGRATION_V3,
  4: MIGRATION_V4,
});

/** tasks 表列名白名单：用于 patch -> UPDATE 的安全映射，杜绝 SQL 注入。 */
const TASK_COLUMNS = Object.freeze([
  'handle',
  'install_id',
  'boot_id',
  'unit',
  'systemd_invocation_id',
  'state',
  'revision',
  'created_at',
  'started_at',
  'finished_at',
  'command',
  'cwd',
  'effective_policy_json',
  'start_attempted',
  'start_outcome',
  'stop_requested_at',
  'stop_request_id',
  'termination',
  'service_result',
  'exit_kind',
  'exit_status',
  'cause',
  'uncertainty_reason',
  'receipt_digest',
  'expires_at',
  // R05 v2
  'stop_dispatch_state',
  'stop_ack_at',
  'stop_ack_request_id',
  'stop_ack_invocation_id',
  'stop_ack_boot_id',
  'recovery_stalled',
  'recovery_no_progress',
  'recovery_progress_key',
  // v4（ShellList 会话作用域）
  'session_key',
]);

/** 布尔型列（SQLite 无 bool，存 0/1）。**只有 recovery_stalled 是布尔**。 */
const BOOLEAN_COLUMNS = Object.freeze(['start_attempted', 'recovery_stalled']);

/** 非负整数列（写库前必须校验为非负整数，不能只加建表 SQL）。 */
const NON_NEGATIVE_INT_COLUMNS = Object.freeze(['recovery_no_progress']);

/**
 * 不可通过通用 patch 改写的任务身份列（R05）。
 * install_id/boot_id/unit/command/cwd/created_at/handle 一经创建即固定。
 */
const IMMUTABLE_COLUMNS = Object.freeze([
  'handle', 'install_id', 'boot_id', 'unit', 'created_at', 'command', 'cwd', 'session_key',
]);

/** 将 JS 值适配为 SQLite 可绑定值（boolean → 0/1；undefined → null）。 */
function toSqlValue(column, value) {
  if (value === undefined) return null;
  if (BOOLEAN_COLUMNS.includes(column)) return value ? 1 : 0;
  return value;
}

/** 将 SQLite 读出的行适配回 JS 语义（仅 BOOLEAN_COLUMNS 做 0/1 → boolean）。 */
function fromSqlRow(row) {
  if (!row) return row;
  const out = { ...row };
  for (const col of BOOLEAN_COLUMNS) {
    if (col in out && out[col] !== null && out[col] !== undefined) out[col] = out[col] === 1;
  }
  return out;
}

module.exports = {
  SCHEMA_VERSION,
  MIGRATIONS,
  TASK_COLUMNS,
  BOOLEAN_COLUMNS,
  NON_NEGATIVE_INT_COLUMNS,
  IMMUTABLE_COLUMNS,
  STOP_DISPATCH_STATE,
  toSqlValue,
  fromSqlRow,
};
