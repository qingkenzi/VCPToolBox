'use strict';
/**
 * runtime/tasks/store-worker.js
 * SQLite worker 线程：独占锁 + 全部同步 SQLite I/O（手册 §2.1、§5、§10）。
 *
 * 职责与约束：
 * - 在 worker_threads 中运行，主事件循环绝不承受 SQLite 同步 I/O（§2.1）。
 * - better-sqlite3 + prepared statements + 短事务；WAL、synchronous=FULL、
 *   foreign_keys=ON、有限 busy_timeout（§2.1：不为性能改成 OFF/NORMAL 后仍声称同等持久性）。
 * - 单控制器所有权由主线程侧的 runtime/tasks/lock.js 通过 native/vcp-task-helper lock
 *   子进程持有 flock(EX)（见该文件顶部说明）。worker 只承担 SQLite 同步 I/O，不参与锁。
 * - 数据目录 0700、文件 0600（§5）。
 * - 本文件不加载任何工具模块（§10：SQLite+flock，不加载工具）。
 *
 * 主线程通过消息与 worker 通信；消息队列设上限，不能无限排队（§10 store 约定）。
 */

const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { MIGRATIONS, SCHEMA_VERSION, TASK_COLUMNS, BOOLEAN_COLUMNS, NON_NEGATIVE_INT_COLUMNS, IMMUTABLE_COLUMNS, toSqlValue, fromSqlRow } = require('./schema.js');

/** 终态集合（本地常量，避免 worker 引入额外依赖；与 dto.TERMINAL_FINAL 同值）。 */
const TERMINAL_FINAL_STATES = ['succeeded', 'failed', 'cancelled', 'timed_out'];

// ── worker 内部状态 ──
let Database = null;   // better-sqlite3 构造器（延迟 require，便于宿主伪造测试）
let db = null;         // SQLite 句柄
let dataDir = null;
let dbPath = null;
let statements = {};   // prepared statements 缓存
let initialized = false;

/** 统一响应封装。 */
function reply(id, ok, payload) {
  const msg = { id, ok };
  if (ok) msg.result = payload === undefined ? null : payload;
  else msg.error = payload || { code: 'WORKER_ERROR', message: 'worker operation failed' };
  parentPort.postMessage(msg);
}

/** 归一化错误为可跨线程传输的普通对象。 */
function normalizeError(err, fallbackCode = 'WORKER_ERROR') {
  if (!err) return { code: fallbackCode, message: 'unknown worker error' };
  const code = typeof err.code === 'string' && err.code ? err.code : fallbackCode;
  const message = typeof err.message === 'string' && err.message ? err.message : String(err);
  return { code, message };
}

/** 建立数据目录（0700）并返回规范化路径。 */
function ensureDataDir(dir) {
  if (typeof dir !== 'string' || dir.length === 0) throw new Error('dataDir must be a non-empty string');
  const abs = path.resolve(dir);
  fs.mkdirSync(abs, { recursive: true, mode: 0o700 });
  // 显式收紧权限（已存在目录 mkdirSync 不改 mode）
  try { fs.chmodSync(abs, 0o700); } catch { /* 尽力而为：非所有者场景由 flock 保护 */ }
  return abs;
}

/** 打开数据库并做强制 pragma 设置 + 迁移。 */
function openDatabase(file, meta) {
  db = new Database(file);
  // §2.1：WAL + synchronous=FULL + foreign_keys=ON + 有限 busy_timeout
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = FULL');
  db.pragma('foreign_keys = ON');
  db.pragma(`busy_timeout = ${Number.isInteger(meta.busyTimeoutMs) ? meta.busyTimeoutMs : 5000}`);
  // 收紧数据库文件权限（0600）
  try { fs.chmodSync(file, 0o600); } catch { /* 尽力而为 */ }

  // 事务化迁移
  const current = Number(db.pragma('user_version', { simple: true })) || 0;
  if (current > SCHEMA_VERSION) {
    const e = new Error(`Database schema version ${current} is newer than supported ${SCHEMA_VERSION}.`);
    e.code = 'SCHEMA_TOO_NEW';
    throw e;
  }
  for (let v = current + 1; v <= SCHEMA_VERSION; v++) {
    const sql = MIGRATIONS[v];
    if (!sql) continue;
    const migrate = db.transaction(() => {
      db.exec(sql);
      db.pragma(`user_version = ${v}`);
    });
    migrate();
  }
  prepareStatements();
}

/** 准备所有 statement（prepared statements，避免重复解析）。 */
function prepareStatements() {
  statements = {
    insertMetadata: db.prepare('INSERT INTO metadata(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'),
    getMetadata: db.prepare('SELECT value FROM metadata WHERE key = ?'),
    insertTask: db.prepare(`
      INSERT INTO tasks (
        handle, install_id, boot_id, unit, systemd_invocation_id, state, revision,
        created_at, started_at, finished_at, command, cwd, effective_policy_json,
        start_attempted, start_outcome, stop_requested_at, stop_request_id, termination,
        service_result, exit_kind, exit_status, cause, uncertainty_reason,
        receipt_digest, expires_at, stop_dispatch_state, stop_ack_at, stop_ack_request_id,
        stop_ack_invocation_id, stop_ack_boot_id, recovery_stalled, recovery_no_progress,
        recovery_progress_key, session_key
      ) VALUES (
        @handle, @install_id, @boot_id, @unit, @systemd_invocation_id, @state, @revision,
        @created_at, @started_at, @finished_at, @command, @cwd, @effective_policy_json,
        @start_attempted, @start_outcome, @stop_requested_at, @stop_request_id, @termination,
        @service_result, @exit_kind, @exit_status, @cause, @uncertainty_reason,
        @receipt_digest, @expires_at, @stop_dispatch_state, @stop_ack_at, @stop_ack_request_id,
        @stop_ack_invocation_id, @stop_ack_boot_id, @recovery_stalled, @recovery_no_progress,
        @recovery_progress_key, @session_key
      )
    `),
    getTask: db.prepare('SELECT * FROM tasks WHERE handle = ?'),
    getTaskByUnit: db.prepare('SELECT * FROM tasks WHERE unit = ?'),
    // R05：active 并发额度包括 queued/starting/running/unknown；未确认结束不释放。
    countActive: db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE state IN ('queued','starting','running','unknown')"),
    countUnresolved: db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE state IN ('queued','starting','running','unknown')"),
    // 游标语义：@after/@afterHandle 构成 (created_at, handle) 上的严格递增游标。
    // 首轮调用方传 after=-1（时间戳恒非负，-1 即"从头开始"哨兵），此后以末条记录的值续读。
    // 用严格 > 而非 >=，配合 handle 的并列消歧，保证不重复、不漏。
    listUnresolved: db.prepare(`
      SELECT * FROM tasks
      WHERE state IN ('queued','starting','running','unknown')
        AND (created_at > @after OR (created_at = @after AND handle > @afterHandle))
      ORDER BY created_at ASC, handle ASC
      LIMIT @limit
    `),
    // 游标语义同 listUnresolved，键为 (expires_at, handle)，首轮 after=-1。
    // 硬条件：仅当 expires_at 已到期（<= @now）且状态为已确认终态时方可清理；
    // unknown 与运行中任务永不进入清理集合。
    listExpired: db.prepare(`
      SELECT * FROM tasks
      WHERE expires_at IS NOT NULL AND expires_at <= @now
        AND state IN ('succeeded','failed','cancelled','timed_out')
        AND (expires_at > @after OR (expires_at = @after AND handle > @afterHandle))
      ORDER BY expires_at ASC, handle ASC
      LIMIT @limit
    `),
    insertReceipt: db.prepare('INSERT INTO receipts(identity, handle, digest, imported_at) VALUES (?, ?, ?, ?)'),
    getReceipt: db.prepare('SELECT * FROM receipts WHERE identity = ?'),
    // v4（ShellList）：只读枚举。严格按当前会话作用域过滤：
    //   session_key = @scope —— 有 sessionKey 只命中本会话哈希；无 sessionKey 只命中 ''（显式无作用域）。
    //   旧库历史行 session_key IS NULL，对任何调用方都不可见（不泄露历史任务）。
    // 排序：created_at DESC 取最近 N 条，handle DESC 作稳定消歧。
    listTasksActive: db.prepare(`
      SELECT t.*, r.request_id AS request_id
      FROM tasks t LEFT JOIN task_requests r ON r.handle = t.handle
      WHERE t.session_key = @scope
        AND t.state IN ('queued','starting','running','unknown')
      ORDER BY t.created_at DESC, t.handle DESC
      LIMIT @limit
    `),
    listTasksTerminal: db.prepare(`
      SELECT t.*, r.request_id AS request_id
      FROM tasks t LEFT JOIN task_requests r ON r.handle = t.handle
      WHERE t.session_key = @scope
        AND t.state IN ('succeeded','failed','cancelled','timed_out')
      ORDER BY t.created_at DESC, t.handle DESC
      LIMIT @limit
    `),
    listTasksAll: db.prepare(`
      SELECT t.*, r.request_id AS request_id
      FROM tasks t LEFT JOIN task_requests r ON r.handle = t.handle
      WHERE t.session_key = @scope
      ORDER BY t.created_at DESC, t.handle DESC
      LIMIT @limit
    `),
    deleteExpired: db.prepare('DELETE FROM tasks WHERE handle = ?'),
    deleteReceiptsFor: db.prepare('DELETE FROM receipts WHERE handle = ?'),
    // R05 v2 请求账本
    getRequest: db.prepare('SELECT * FROM task_requests WHERE install_id = ? AND request_id = ?'),
    insertRequest: db.prepare('INSERT INTO task_requests(install_id, request_id, fingerprint_version, fingerprint, handle, created_at, session_key) VALUES (@install_id, @request_id, @fingerprint_version, @fingerprint, @handle, @created_at, @session_key)'),
    deleteRequest: db.prepare('DELETE FROM task_requests WHERE install_id = ? AND request_id = ?'),
  };
}

/** 依据 patch 动态构造 UPDATE 语句（列名走白名单，杜绝注入）。 */
function buildUpdate(patch) {
  // revision 不接受 patch 直接赋值（始终由 revision = revision + 1 推进）；
  // 身份列（handle/install_id/boot_id/unit/created_at/command/cwd）不可被通用 patch 改写。
  const keys = Object.keys(patch).filter((k) =>
    TASK_COLUMNS.includes(k) && k !== 'revision' && !IMMUTABLE_COLUMNS.includes(k));
  if (keys.length === 0) return null;
  const assignments = keys.map((k) => `${k} = @${k}`).join(', ');
  return { sql: `UPDATE tasks SET ${assignments}, revision = revision + 1 WHERE handle = @__handle`, keys };
}

/**
 * P1：终态首次落库 finished_at（同源时钟、毫秒级、单调下限、幂等）。
 *
 * 规则（单一写库边界，覆盖 applyEvidence/recordStartOutcome/importReceipt 全部终态迁移）：
 *  - 仅当"首次进入终态"（cur 非终态且 patch.state 为终态）时自动写入；
 *    unknown 不是已确认终态，日后收敛为真终态仍算首次进入。
 *  - 时间源：调用方传入的 now（controller 的 clock，与 created_at/started_at 同源）；
 *    缺省才回落 Date.now()。值必须是安全正整数。
 *  - 单调下限：finished_at >= created_at，若 started_at 非空则 >= started_at；
 *    时钟回拨/旧值不会写出"早于创建"的终态时间。
 *  - 幂等护栏：已有非空 finished_at 的行，patch 里的 finished_at 一律忽略，
 *    重复对账/清理不得覆写首次终态时间。
 */
function resolveTerminalPatch(cur, patch, nowMs) {
  if (!patch || typeof patch !== 'object') return patch;
  const next = { ...patch };
  const hasFinished = Object.prototype.hasOwnProperty.call(next, 'finished_at');
  const enteringTerminal = typeof next.state === 'string'
    && TERMINAL_FINAL_STATES.includes(next.state)
    && !TERMINAL_FINAL_STATES.includes(cur.state);

  // 幂等护栏：已固化的 finished_at 永不被覆写（显式或隐式均同）。
  if (cur.finished_at !== null && cur.finished_at !== undefined) {
    if (hasFinished) delete next.finished_at;
    return next;
  }

  if (!enteringTerminal) {
    // 只有“首次进入终态”才允许写 finished_at：非终态 patch 里显式/隐式的值一律忽略，
    // 避免留下“state=running 但有终态时间”的不一致行。
    if (hasFinished) delete next.finished_at;
    return next;
  }

  let proposed = hasFinished ? next.finished_at : undefined;
  if (!Number.isSafeInteger(proposed) || proposed < 0) {
    proposed = (Number.isSafeInteger(nowMs) && nowMs > 0) ? nowMs : Date.now();
  }
  const floor = Math.max(
    Number.isSafeInteger(cur.created_at) ? cur.created_at : 0,
    Number.isSafeInteger(cur.started_at) ? cur.started_at : 0,
  );
  if (proposed < floor) proposed = floor;
  next.finished_at = proposed;
  return next;
}

/** 非负整数列写库前校验（不能只加建表 SQL）。 */
function validateNonNegativeColumns(patch) {
  if (!patch || typeof patch !== 'object') return;
  for (const col of NON_NEGATIVE_INT_COLUMNS) {
    if (col in patch && patch[col] !== null && patch[col] !== undefined) {
      if (!Number.isSafeInteger(patch[col]) || patch[col] < 0) {
        const e = new Error(`Column ${col} must be a non-negative integer (got ${JSON.stringify(patch[col])}).`);
        e.code = 'INVALID_ARGUMENT';
        throw e;
      }
    }
  }
}

/**
 * 统一构造受保护的 UPDATE（finished_at 首次落库 + 终态复活/身份改绑/非负整数护栏）。
 * applyPatch 与 importReceipt 共用，避免两个写库边界各自演化出不同规则。
 * @returns {{changed:boolean, task?:object, effective?:object, built?:object}}
 */
function buildGuardedUpdate(cur, patch, nowMs) {
  validateNonNegativeColumns(patch);
  const effective = resolveTerminalPatch(cur, patch, nowMs);
  const built = buildUpdate(effective);
  if (!built) return { changed: false, task: cur };
  // R05：终态不得被迟到的 accepted/running patch 复活（同值 no-op 允许）。
  if (effective && typeof effective.state === 'string' && effective.state !== cur.state) {
    if (TERMINAL_FINAL_STATES.includes(cur.state) && !TERMINAL_FINAL_STATES.includes(effective.state)) {
      const e = new Error(`Refusing to revive terminal task ${cur.handle} (${cur.state} -> ${effective.state}).`);
      e.code = 'TERMINAL_REVIVAL';
      throw e;
    }
  }
  // R05：InvocationID 仅允许 null→首个可信值，不允许不同非空值替换。
  if (built.keys.includes('systemd_invocation_id') && effective.systemd_invocation_id && cur.systemd_invocation_id
      && effective.systemd_invocation_id !== cur.systemd_invocation_id) {
    const e = new Error(`Refusing to rebind invocation id for ${cur.handle}.`);
    e.code = 'IDENTITY_INVALID';
    throw e;
  }
  return { changed: true, effective, built };
}

/** 在事务内应用 patch（revision/CAS，§5）。nowMs 为同源时钟毫秒值（可缺省）。 */
function applyPatch(handle, patch, expectedRevision, nowMs) {
  const tx = db.transaction(() => {
    const cur = statements.getTask.get(handle);
    if (!cur) {
      const e = new Error(`Unknown task handle: ${handle}`);
      e.code = 'NOT_FOUND';
      throw e;
    }
    // CAS：调用方给出期望 revision 时必须匹配
    if (Number.isInteger(expectedRevision) && cur.revision !== expectedRevision) {
      const e = new Error(`Revision conflict: expected ${expectedRevision}, found ${cur.revision}`);
      e.code = 'REVISION_CONFLICT';
      throw e;
    }
    const guarded = buildGuardedUpdate(cur, patch, nowMs);
    if (!guarded.changed) {
      // 空 patch（或全是白名单外字段）同样必须做 CAS 校验：
      // 否则错误的 expectedRevision 收不到 REVISION_CONFLICT，调用方会把“没写入”误当已校验
      //（审核报告 P2-1）。
      return { changed: false, task: cur };
    }
    const params = { __handle: handle };
    for (const k of guarded.built.keys) params[k] = toSqlValue(k, guarded.effective[k]);
    db.prepare(guarded.built.sql).run(params);
    return { changed: true, task: fromSqlRow(statements.getTask.get(handle)) };
  });
  return tx();
}

function getTaskRow(handle) {
  const row = statements.getTask.get(handle);
  return row ? fromSqlRow(row) : null;
}

// ── 操作分派 ──
const OPS = {
  /** 初始化：加锁 → 打开库 → 迁移 → 记录 installId/bootId。 */
  open(payload) {
    if (initialized) return { alreadyOpen: true };
    dataDir = ensureDataDir(payload.dataDir);
    try {
      dbPath = path.join(dataDir, 'tasks.db');
      openDatabase(dbPath, payload);
      const stmtMeta = statements.getMetadata;
      const existingInstall = stmtMeta.get('install_id');
      const installId = payload.installId || (existingInstall ? existingInstall.value : null);
      if (!installId) {
        const e = new Error('installId is required on first open.');
        e.code = 'INSTALL_ID_REQUIRED';
        throw e;
      }
      if (existingInstall && existingInstall.value !== installId) {
        const e = new Error('installId mismatch with existing database.');
        e.code = 'INSTALL_ID_MISMATCH';
        throw e;
      }
      statements.insertMetadata.run('schema_version', String(SCHEMA_VERSION));
      statements.insertMetadata.run('install_id', installId);
      initialized = true;
      return { dataDir, dbPath, installId, schemaVersion: SCHEMA_VERSION };
    } catch (err) {
      // 打开失败：释放锁与句柄，保持进程可继续（Shell 能力禁用由上层处理）
      try { if (db) db.close(); } catch { /* ignore */ }
      db = null;
      throw err;
    }
  },

  close() {
    if (db) { try { db.close(); } catch { /* ignore */ } db = null; }
    initialized = false;
    return { closed: true };
  },

  /**
   * 创建任务意图（§6 步骤 2：登记 handle/unit/bootId/queued 与容量预留，同一事务）。
   * R05 事务顺序（固定）：查 task_requests（先于额度）→ 已存在且指纹不同：REQUEST_CONFLICT，无写入
   *   → 已存在且指纹相同且 task 存在：{created:false, task:旧任务} → 已存在但 task 已过期：REQUEST_EXPIRED
   *   → 新请求：检查额度 → 插 tasks → 插 task_requests → 同事务提交。
   * request_id/request_fingerprint 是**提交元数据**，写入 task_requests，**不进 tasks 表**。
   */
  createIntent(payload) {
    const { task, reservation } = payload;
    const hasKey = task.request_id !== undefined && task.request_id !== null;
    const hasFp = task.request_fingerprint !== undefined && task.request_fingerprint !== null;
    // install_id 必须使用已打开 store 的安装身份，拒绝传入另一个 install 的任务。
    const installId = statements.getMetadata.get('install_id')?.value;
    if (task.install_id !== installId) {
      const e = new Error(`createIntent install_id mismatch (store=${installId}, task=${task.install_id}).`);
      e.code = 'IDENTITY_INVALID';
      throw e;
    }
    if (hasKey !== hasFp) {
      const e = new Error('request_id and request_fingerprint must be provided together.');
      e.code = 'INVALID_ARGUMENT';
      throw e;
    }
    const tx = db.transaction(() => {
      // ① 查请求账本（先于额度）：命中即处理，不因额度已满误拒。
      if (hasKey) {
        const existing = statements.getRequest.get(installId, task.request_id);
        if (existing) {
          // R07 会话隔离：不同会话作用域的墓碑互不可见，也不得被复用/覆盖（fail-closed）。
          // session_key = NULL 为历史墓碑（旧库升级），保持既有全局语义；'' 表示无会话作用域的
          // 调用方（如无 sessionKey 的宿主工具），与任何哈希作用域严格互斥。
          const existingScope = existing.session_key ?? null;
          const incomingScope = task.request_session_key ?? '';
          if (existingScope !== null && existingScope !== incomingScope) {
            const e = new Error(`Request ${task.request_id} belongs to another session scope.`);
            e.code = 'REQUEST_SCOPE_CONFLICT';
            throw e;
          }
          if (existing.fingerprint !== task.request_fingerprint) {
            // 乙方案：原任务已被 expireConfirmed 清理 → 墓碑失效，允许换指纹重建（同事务内删旧墓碑）。
            // 原任务仍存活 → 保持 fail-closed，抛 REQUEST_CONFLICT（R05-05 锁定该语义）。
            if (getTaskRow(existing.handle)) {
              const e = new Error(`Request fingerprint conflict for ${task.request_id}.`);
              e.code = 'REQUEST_CONFLICT';
              throw e;
            }
            statements.deleteRequest.run(installId, task.request_id);
          } else {
            const oldTask = getTaskRow(existing.handle);
            if (oldTask) return { created: false, task: oldTask };
            // 墓碑仍在但 task 已过期删除 → 禁止创建（不因 task 行没了就重新启动命令）。
            const e = new Error(`Request ${task.request_id} expired.`);
            e.code = 'REQUEST_EXPIRED';
            throw e;
          }
        }
      }
      // ② 额度（仅新请求才检查）
      const active = statements.countActive.get().n;
      const unresolved = statements.countUnresolved.get().n;
      const maxConcurrent = reservation && Number.isInteger(reservation.maxConcurrent) ? reservation.maxConcurrent : Infinity;
      const maxPending = reservation && Number.isInteger(reservation.maxPendingOperations) ? reservation.maxPendingOperations : Infinity;
      if (active >= maxConcurrent) {
        const e = new Error(`Concurrency limit reached (${active}/${maxConcurrent}).`);
        e.code = 'CONCURRENCY_LIMIT';
        throw e;
      }
      if (unresolved >= maxPending) {
        const e = new Error(`Pending operation limit reached (${unresolved}/${maxPending}).`);
        e.code = 'PENDING_LIMIT';
        throw e;
      }
      const row = {
        handle: task.handle,
        install_id: task.install_id,
        boot_id: task.boot_id,
        unit: task.unit,
        systemd_invocation_id: task.systemd_invocation_id ?? null,
        state: task.state,
        revision: 0,
        created_at: task.created_at,
        started_at: null,
        finished_at: null,
        command: task.command,
        cwd: task.cwd,
        effective_policy_json: task.effective_policy_json,
        start_attempted: false,
        start_outcome: 'not_sent',
        stop_requested_at: null,
        stop_request_id: null,
        termination: 'not_requested',
        service_result: null,
        exit_kind: null,
        exit_status: null,
        cause: null,
        uncertainty_reason: null,
        receipt_digest: null,
        expires_at: task.expires_at ?? null,
        stop_dispatch_state: 'not_sent',
        stop_ack_at: null,
        stop_ack_request_id: null,
        stop_ack_invocation_id: null,
        stop_ack_boot_id: null,
        recovery_stalled: false,
        recovery_no_progress: 0,
        recovery_progress_key: null,
        // v4：会话作用域。'' = 显式无作用域（无 sessionKey 的调用方），NULL 只属于旧库历史行。
        session_key: task.session_key ?? '',
      };
      const bind = {};
      for (const k of TASK_COLUMNS) bind[k] = toSqlValue(k, row[k]);
      statements.insertTask.run(bind);
      // ③ 同事务登记请求映射（指纹版本固定 1）
      if (hasKey) {
        statements.insertRequest.run({
          install_id: installId,
          request_id: task.request_id,
          fingerprint_version: task.request_fingerprint_version ?? 1,
          fingerprint: task.request_fingerprint,
          handle: task.handle,
          created_at: task.created_at,
          session_key: task.request_session_key ?? '',
        });
      }
      return { created: true, task: getTaskRow(task.handle) };
    });
    return tx();
  },

  /**
   * 请求键查找（R05/R07）：{kind:'missing'|'found'|'expired', handle?, task?}。
   * missing = 无墓碑（或仅存在于其他会话作用域）；found = 有墓碑且有 task；expired = 有墓碑但 task 已过期删除。
   * R07 会话隔离：payload.sessionKey 非空时，墓碑 session_key 必须与之相等；不相等一律 missing，
   * 不泄露 handle/task，也不得据此停止或误杀其他会话的任务。
   * 缺省（无 sessionKey）按 '' 处理：只能命中 '' 或无作用域墓碑，不得到达任何会话作用域任务。
   * session_key = NULL（旧库升级的历史墓碑）保持全局可见，向后兼容（重启恢复窗口）。
   */
  lookupRequest(payload) {
    const installId = statements.getMetadata.get('install_id')?.value;
    const row = statements.getRequest.get(installId, payload.requestId);
    if (!row) return { kind: 'missing' };
    const requestedScope = payload.sessionKey ?? '';
    if (row.session_key !== null && row.session_key !== undefined && row.session_key !== requestedScope) {
      return { kind: 'missing' };
    }
    const task = getTaskRow(row.handle);
    if (task) return { kind: 'found', handle: row.handle, task };
    return { kind: 'expired', handle: row.handle };
  },

  getTask(payload) {
    return { task: getTaskRow(payload.handle) };
  },

  getTaskByUnit(payload) {
    const row = statements.getTaskByUnit.get(payload.unit);
    return { task: row ? fromSqlRow(row) : null };
  },

  /** 记录已尝试启动（§6 步骤 3 的持久化部分）。 */
  markStartAttempted(payload) {
    return applyPatch(payload.handle, patchWithState(payload.patch, {
      start_attempted: true,
      state: payload.state || 'starting',
      started_at: payload.startedAt ?? null,
    }), payload.expectedRevision, payload.now);
  },

  /** 记录启动结果（§5 start_outcome）。 */
  recordStartOutcome(payload) {
    return applyPatch(payload.handle, patchWithState(payload.patch, {
      start_outcome: payload.startOutcome,
      systemd_invocation_id: payload.systemdInvocationId ?? undefined,
      state: payload.state || (payload.startOutcome === 'rejected' ? 'failed' : 'running'),
      uncertainty_reason: payload.uncertaintyReason ?? null,
    }), payload.expectedRevision, payload.now);
  },

  /** 应用 reducer 产出的 patch（单事务，revision+1）。 */
  applyEvidence(payload) {
    return applyPatch(payload.handle, payload.patch, payload.expectedRevision, payload.now);
  },

  /** 记录停止请求（§9）。 */
  recordStopRequest(payload) {
    return applyPatch(payload.handle, patchWithState(payload.patch, {
      stop_requested_at: payload.at,
      stop_request_id: payload.stopRequestId ?? null,
      termination: 'requested',
    }), payload.expectedRevision, payload.now);
  },

  /**
   * 幂等导入 receipt（§5、§7）。
   * 同身份同内容 → 无副作用；同身份不同内容 → 冲突，保留诊断且不覆盖已确认结果。
   */
  importReceipt(payload) {
    const { identity, handle, digest, importedAt, patch } = payload;
    const tx = db.transaction(() => {
      const existing = statements.getReceipt.get(identity);
      if (existing) {
        if (existing.digest === digest) {
          return { imported: false, duplicate: true, task: getTaskRow(handle) };
        }
        // 冲突：不覆盖，返回诊断（§7）
        return {
          imported: false,
          conflict: true,
          existingDigest: existing.digest,
          incomingDigest: digest,
          task: getTaskRow(handle),
        };
      }
      const cur = statements.getTask.get(handle);
      if (!cur) {
        const e = new Error(`Receipt references unknown task handle: ${handle}`);
        e.code = 'NOT_FOUND';
        throw e;
      }
      statements.insertReceipt.run(identity, handle, digest, importedAt);
      if (patch && Object.keys(patch).length > 0) {
        // P1：receipt 导入是主终态迁移路径之一，同样经统一护栏（finished_at 首次落库、
        // 幂等不覆写、>= created_at/started_at，以及终态复活/身份改绑/非负整数校验）。
        // 传入 importedAt（controller 的同源时钟）。
        const guarded = buildGuardedUpdate(statements.getTask.get(handle), patch, importedAt);
        if (guarded.changed) {
          const params = { __handle: handle };
          for (const k of guarded.built.keys) params[k] = toSqlValue(k, guarded.effective[k]);
          db.prepare(guarded.built.sql).run(params);
        }
      }
      return { imported: true, duplicate: false, task: statements.getTask.get(handle) ? fromSqlRow(statements.getTask.get(handle)) : null };
    });
    return tx();
  },

  /** 分页列出未决任务（恢复顺序 §8）。 */
  listUnresolved(payload) {
    const limit = clampLimit(payload.limit);
    const rows = statements.listUnresolved.all({
      after: payload.after ?? -1,
      afterHandle: payload.afterHandle ?? '',
      limit,
    });
    return { tasks: rows.map(fromSqlRow), limit };
  },

  /**
   * ShellList：本会话作用域内的只读任务枚举（v4）。
   * state ∈ active|terminal|all（已由 adapter/controller 严格校验，此处仅防御性约束）；
   * limit ∈ 1..100（默认 20）。返回行含 task_requests.request_id（若存在）。
   */
  listTasks(payload) {
    const state = payload.state === 'terminal' || payload.state === 'all' ? payload.state : 'active';
    const limit = clampTaskListLimit(payload.limit);
    // 作用域：非空 sessionKey（sessionScopeHash 64hex）或显式无作用域 ''。
    // 绝不接受 raw args 传入的“会话键”；调用方（controller）只从可信 hostContext 派生。
    const scope = (typeof payload.sessionKey === 'string' && payload.sessionKey.length > 0)
      ? payload.sessionKey
      : '';
    const stmt = state === 'terminal' ? statements.listTasksTerminal
      : (state === 'all' ? statements.listTasksAll : statements.listTasksActive);
    // 多取一行：仅为判定 hasMore，不返回给调用方。
    const rows = stmt.all({ scope, limit: limit + 1 });
    const hasMore = rows.length > limit;
    return {
      state,
      limit,
      hasMore,
      tasks: (hasMore ? rows.slice(0, limit) : rows).map(fromSqlRow),
    };
  },

  /** 分页清理已确认终态且过期的任务（§5 保留期）。 */
  expireConfirmed(payload) {
    const limit = clampLimit(payload.limit);
    const rows = statements.listExpired.all({
      now: payload.now ?? Date.now(),
      after: payload.after ?? -1,
      afterHandle: payload.afterHandle ?? '',
      limit,
    });
    const tx = db.transaction(() => {
      let removed = 0;
      for (const r of rows) {
        statements.deleteReceiptsFor.run(r.handle);
        statements.deleteExpired.run(r.handle);
        removed += 1;
      }
      return removed;
    });
    return { removed: tx(), handles: rows.map((r) => r.handle) };
  },

  /** 统计信息（容量与诊断用）。 */
  stats() {
    return {
      active: statements.countActive.get().n,
      unresolved: statements.countUnresolved.get().n,
      schemaVersion: Number(db.pragma('user_version', { simple: true })),
      journalMode: String(db.pragma('journal_mode', { simple: true })),
      synchronous: String(db.pragma('synchronous', { simple: true })),
      foreignKeys: Number(db.pragma('foreign_keys', { simple: true })),
    };
  },

  /** 健康探测：执行一次最小查询确认库可用。 */
  probe() {
    const v = db.pragma('user_version', { simple: true });
    return { ok: true, schemaVersion: Number(v) };
  },
};

/** 合并外部 patch 与内部固定字段（内部字段优先，避免调用方覆盖）。 */
function patchWithState(extraPatch, internal) {
  const out = {};
  if (extraPatch && typeof extraPatch === 'object') {
    for (const [k, v] of Object.entries(extraPatch)) {
      if (TASK_COLUMNS.includes(k)) out[k] = v;
    }
  }
  for (const [k, v] of Object.entries(internal)) {
    if (v === undefined) continue;
    out[k] = v;
  }
  return out;
}

function clampLimit(v) {
  const n = Number.isInteger(v) ? v : 100;
  if (n < 1) return 1;
  if (n > 1000) return 1000;
  return n;
}

/** ShellList limit 硬上限 100（默认 20）。 */
function clampTaskListLimit(v) {
  if (!Number.isSafeInteger(v)) return 20;
  if (v < 1) return 1;
  if (v > 100) return 100;
  return v;
}

/** 惰性加载原生依赖：允许宿主在测试中注入替身。 */
function loadDependencies() {
  Database = require('better-sqlite3');
}

// ── 消息循环 ──
parentPort.on('message', (msg) => {
  const { id, op, payload } = msg || {};
  if (op === '__loadDelegates') {
    // 测试注入：允许替换 native 依赖加载器
    try {
      if (typeof payload.requireDatabase === 'string') {
        Database = require(payload.requireDatabase);
      }
      reply(id, true, { ok: true });
    } catch (err) {
      reply(id, false, normalizeError(err, 'DELEGATE_LOAD_FAILED'));
    }
    return;
  }
  try {
    if (!Database) loadDependencies();
    const fn = OPS[op];
    if (typeof fn !== 'function') {
      reply(id, false, { code: 'UNKNOWN_OP', message: `Unknown store operation: ${String(op)}` });
      return;
    }
    const result = fn(payload || {});
    reply(id, true, result);
  } catch (err) {
    reply(id, false, normalizeError(err));
  }
});

// 启动即报告就绪（bootstrap 由 store.js 的首个 open 请求触发）
parentPort.postMessage({ id: 0, ok: true, ready: true });
