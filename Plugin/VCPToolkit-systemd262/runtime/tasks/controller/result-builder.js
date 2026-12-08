'use strict';
/**
 * runtime/tasks/controller/result-builder.js
 * controller 业务结果组装、cgroup 回收/CPU 探针、受控错误出口与请求键冲突构造。
 */

const { START_OUTCOME, PARTIAL_REASON, isTerminalFinal } = require('../dto.js');
const {
  buildNextAction,
  buildPendingData,
  filterAgentDataSurface,
  exitFactsFor,
  terminalOutcome,
  buildErrorResult,
  demoteCancelled,
  cgroupPopulated,
  cgroupCpuUsageMs,
} = require('../results.js');

function truncate(s, n) {
  if (typeof s !== 'string') return '';
  if (s.length <= n) return s;
  // 不切断代理对（emoji / 生僻字）：截点落在高代理时回退一位。
  let end = n;
  const code = s.charCodeAt(end - 1);
  if (code >= 0xD800 && code <= 0xDBFF) end -= 1;
  return `${s.slice(0, end)}\n…[truncated]`;
}

/** commitState（§2.3 data.commitState）：未知提交 / 未提交 / 已接受。 */
function commitStateOf(row) {
  if (row.start_outcome === START_OUTCOME.UNCERTAIN) return 'unknown';
  if (row.start_outcome === START_OUTCOME.NOT_SENT || !row.start_outcome) return null;
  return 'submitted';
}

/** R07：请求键冲突/过期 → 公开 CONFLICT（不新增公开错误码）。
 *  scopeConflict：该键已属于其他会话作用域（或作用域不一致）——未创建任何任务，
 *  引导调用方改用新 requestId，而不是把普通多会话撞键升格成人工故障。
 */
function buildConflictRequestResult(requestId, internalCode, existing = null) {
  const expired = internalCode === 'REQUEST_EXPIRED';
  const scopeConflict = internalCode === 'REQUEST_SCOPE_CONFLICT';
  const existingHandle = !expired && !scopeConflict && existing && typeof existing.handle === 'string' && existing.handle ? existing.handle : null;
  const existingState = !expired && !scopeConflict && existing && typeof existing.state === 'string' && existing.state ? existing.state : null;
  const summarySuffix = existingHandle
    ? ` (existingHandle=${existingHandle}${existingState ? `, existingState=${existingState}` : ''})`
    : '';
  const nextAction = scopeConflict
    ? buildNextAction({
      kind: 'none',
      resubmitAllowed: true,
      hint: '该请求键属于其他会话：本次未创建任何任务；请改用新的 requestId 重新提交，勿复用他会话的键。',
    })
    : buildNextAction({
      kind: 'needs_operator',
      resubmitAllowed: false,
      hint: expired
        ? '请求键已过期（任务墓碑仍在）：本次拒绝；停止自动动作，交人工核对。'
        : '同一请求键已映射到不同参数指纹：本次拒绝；停止自动动作，交人工核对。',
    });
  return {
    protocolVersion: 1,
    status: 'error',
    output: '',
    data: {
      requestId,
      ...(expired ? { requestExpired: true } : {}),
      ...(existingHandle ? { existingHandle } : {}),
      ...(existingState ? { existingState } : {}),
      nextAction,
    },
    error: {
      code: 'CONFLICT',
      message: scopeConflict
        ? `ShellRun: requestId ${requestId} 已被其他会话占用；请改用新的 requestId 重新提交。`
        : (expired
          ? `ShellRun: requestId ${requestId} is expired (request tombstone retained); refusing to create a new task for the same key.`
          : `ShellRun: requestId ${requestId} already maps to a different command/fingerprint${summarySuffix}; refusing to submit again.`),
      retryable: false,
    },
    meta: { complete: true },
  };
}

function createResultBuilder({
  client,
  cgroupRoot,
  now,
  defaultAwaitTimeoutS,
  maxAwaitTimeoutS,
  confirmedStops,
  readOutputWindow,
  computeAnchor,
}) {
  const emptyTimeoutStreak = new Map();
  const warnedMissingProps = new Set();

  function awaitArgs(handle, cursor, timeoutS = defaultAwaitTimeoutS, opts = null) {
    const args = { handle, timeout: timeoutS };
    if (cursor) args.cursor = cursor;
    if (opts && opts.quiet === true) {
      args.quiet = true;
      if (Number.isSafeInteger(opts.tailLines) && opts.tailLines > 0) {
        args.tail = opts.tailLines;
      }
    }
    return args;
  }

  function warnMissingControlGroup(row, snap) {
    const missing = snap && Array.isArray(snap.missing) ? snap.missing : null;
    if (!missing || missing.length === 0) return;
    const hit = missing.filter((m) => typeof m === 'string' && m.endsWith('.ControlGroup'));
    if (hit.length === 0) return;
    const key = `${row.unit}|ControlGroup`;
    if (warnedMissingProps.has(key)) return;
    warnedMissingProps.add(key);
    try {
      process.stderr.write(
        `[vcp-inspect] ${row.unit}: ControlGroup 读取失败（${hit.join(', ')}）；`
        + 'B-5 cgroup 回收护栏与 cpuMs 心跳将降级不可用。\n'
      );
    } catch { /* ignore */ }
  }

  async function cgroupStillPopulated(row) {
    let snap = null;
    try {
      snap = await client.inspect({ unit: row.unit, handle: row.handle, installId: row.install_id, bootId: row.boot_id });
    } catch {
      return null;
    }
    if (!snap || typeof snap.controlGroup !== 'string' || snap.controlGroup.length === 0) {
      warnMissingControlGroup(row, snap);
      return null;
    }
    return cgroupPopulated(snap.controlGroup, { root: cgroupRoot });
  }

  async function cgroupCpuMs(row) {
    let snap = null;
    try {
      snap = await client.inspect({ unit: row.unit, handle: row.handle, installId: row.install_id, bootId: row.boot_id });
    } catch {
      return null;
    }
    if (!snap || typeof snap.controlGroup !== 'string' || snap.controlGroup.length === 0) {
      warnMissingControlGroup(row, snap);
      return null;
    }
    return cgroupCpuUsageMs(snap.controlGroup, { root: cgroupRoot });
  }

  /**
   * 统一把内部异常转为 protocol-v1 错误结果，兜底补齐 data.nextAction（R11-A）。
   */
  function toErrorResult(err, handle, extraData, meta) {
    const result = buildErrorResult({ err, handle: handle || null, data: extraData || {}, meta: meta || {} });
    if (!result.data.nextAction) {
      const rawCode = err && typeof err.code === 'string' ? err.code : '';
      const handleStr = typeof result.data.handle === 'string' ? result.data.handle : '';
      const resumable = handleStr.length > 0 && rawCode !== 'NOT_FOUND';
      if (resumable) {
        result.data.nextAction = buildNextAction({
          kind: 'await',
          tool: 'ShellAwait',
          args: { handle: handleStr, timeout: defaultAwaitTimeoutS },
          resubmitAllowed: false,
          hint: '错误后任务状态仍有效：凭 nextAction.args 用 ShellAwait 续查真实状态，不要重发 ShellRun。',
        });
      } else {
        result.data.nextAction = buildNextAction({
          kind: 'none',
          resubmitAllowed: false,
          hint: rawCode === 'NOT_FOUND'
            ? 'handle 不对应已登记任务（不据此推断任务未运行）：核对 handle/requestId，勿用新键重跑。'
            : '任务未登记 handle，无可靠自动续接：先消除本错误，再自行判断是否重发；不要用新请求键重跑。',
        });
      }
    }
    return result;
  }

  async function finalizeResult({ row, requestCursor, tailLines = null, quiet = false, partialReason, extraData = {}, hint = '', budget = null }) {
    const isQuietPending = quiet === true && !isTerminalFinal(row.state);
    let win;
    if (isQuietPending) {
      win = {
        output: '', cursor: null, limited: false, complete: false,
        headSkipped: false, encoding: 'none', records: 0, invocationPending: false,
      };
    } else {
      try {
        const doRead = () => readOutputWindow(row, requestCursor, tailLines);
        if (budget && budget.remainingMs() <= 0) {
          win = {
            output: '', cursor: computeAnchor(row, requestCursor, { records: [], nextCursor: null }),
            limited: false, complete: false, encoding: 'unavailable', records: 0, invocationPending: true, readError: 'TIMEOUT',
          };
        } else if (budget) {
          win = await budget.waitRead(doRead);
        } else {
          win = await doRead();
        }
      } catch (e) {
        if (e.code === 'INVALID_CURSOR' || e.code === 'CURSOR_EXPIRED') throw e;
        win = {
          output: '', cursor: computeAnchor(row, requestCursor, { records: [], nextCursor: null }),
          limited: false,
          encoding: 'unavailable', records: 0, invocationPending: true, readError: e.code || 'LOG_UNAVAILABLE',
          cancelled: e.code === 'ABORTED',
        };
      }
    }
    // T1-1b：journald stdout 转发竞态兜底。
    // 若已有 receipt_digest，说明 ExecStopPost 的 helper 已在主进程退出后完成双 fsync 物理屏障，
    // 直接跳过 200ms 盲等；仅在 unit 快照抢先入终态（尚无 receipt）时保留受 budget/signal 约束的短兜底重读。
    const hasReceiptBarrier = typeof row.receipt_digest === 'string' && row.receipt_digest.length > 0;
    if (
      isTerminalFinal(row.state)
      && !hasReceiptBarrier
      && win.records === 0
      && !win.readError
      && !win.invocationPending
      && !requestCursor
    ) {
      const sig = budget && budget.signal ? budget.signal : null;
      const rem = budget ? Math.floor(budget.remainingMs()) : 200;
      const retryDelayMs = Math.min(200, Math.max(0, rem));
      if (retryDelayMs > 0 && !(sig && sig.aborted)) {
        await new Promise((resolve) => {
          let done = false;
          let t = null;
          const finish = () => {
            if (done) return;
            done = true;
            if (t) { clearTimeout(t); t = null; }
            if (sig && typeof sig.removeEventListener === 'function') {
              sig.removeEventListener('abort', finish);
            }
            resolve();
          };
          t = setTimeout(finish, retryDelayMs);
          if (t && typeof t.unref === 'function') t.unref();
          if (sig && typeof sig.addEventListener === 'function') {
            sig.addEventListener('abort', finish, { once: true });
          }
        });
      }
      if (!(sig && sig.aborted) && (!budget || budget.remainingMs() > 0)) {
        try {
          const doRetryRead = () => readOutputWindow(row, null, tailLines);
          win = budget ? await budget.waitRead(doRetryRead) : await doRetryRead();
        } catch (e) {
          if (e.code === 'INVALID_CURSOR' || e.code === 'CURSOR_EXPIRED') throw e;
          win = {
            output: '', cursor: null, limited: false, complete: false,
            encoding: 'unavailable', records: 0, invocationPending: true,
            readError: e.code || 'LOG_UNAVAILABLE',
            cancelled: e.code === 'ABORTED',
          };
        }
      }
    }
    const terminal = isTerminalFinal(row.state);
    const outcome = terminalOutcome(row);
    const stopSent = (extraData && extraData.stopUnit)
      || (confirmedStops.has(row.handle) ? 'confirmed' : 'unconfirmed');
    const readFailed = !!win.readError || (win.invocationPending === true && terminal);
    const windowDone = win.complete !== false;

    if (terminal) {
      emptyTimeoutStreak.delete(row.handle);
    }
    if (!terminal || !windowDone || readFailed) {
      const reason = readFailed ? PARTIAL_REASON.UNKNOWN : (terminal ? PARTIAL_REASON.LIMIT : (partialReason || PARTIAL_REASON.UNKNOWN));
      let nextTimeoutS = defaultAwaitTimeoutS;
      let heartbeatExtra = null;
      if (!terminal && !readFailed && (isQuietPending || (reason === PARTIAL_REASON.TIMEOUT && win.records === 0))) {
        if (isQuietPending) {
          nextTimeoutS = maxAwaitTimeoutS;
        } else {
          const streak = (emptyTimeoutStreak.get(row.handle) || 0) + 1;
          emptyTimeoutStreak.set(row.handle, streak);
          nextTimeoutS = Math.min(maxAwaitTimeoutS, defaultAwaitTimeoutS * Math.min(streak + 1, 3));
        }
        const elapsedSec = Number.isFinite(row.created_at) ? Math.max(0, Math.floor((now() - row.created_at) / 1000)) : null;
        const cpuMs = await cgroupCpuMs(row);
        heartbeatExtra = {
          ...(Number.isInteger(elapsedSec) ? { elapsedSec } : {}),
          ...(Number.isInteger(cpuMs) ? { cpuMs } : {}),
        };
      } else if (!terminal && win.records > 0) {
        emptyTimeoutStreak.delete(row.handle);
      }
      if (readFailed) {
        hint = win.cancelled
          ? '本次读取被取消（任务未受影响）：凭 nextAction.args 立即重试即可。'
          : '日志通道不可用：任务状态仍有效；凭 nextAction.args 续读，通道恢复后可重试。';
      }
      const tailTerminalEof = terminal && !readFailed && Number.isSafeInteger(tailLines) && win.eofReached === true && win.headSkipped === true;
      let nextAction = null;
      if (tailTerminalEof) {
        nextAction = buildNextAction({
          kind: 'none',
          resubmitAllowed: false,
          hint: '已返回尾部输出（头部已跳过）。',
        });
      } else if ((terminal || requestCursor || (win.limited && !Number.isSafeInteger(tailLines))) && win.cursor) {
        nextAction = buildNextAction({
          kind: 'reread',
          tool: 'ShellAwait',
          args: { ...awaitArgs(row.handle, win.cursor, nextTimeoutS), cursor: win.cursor },
          resubmitAllowed: false,
          hint: hint || (terminal
            ? '任务已终结，输出尚未读完：带上 nextAction.args 原样续读。'
            : '不要重跑命令：凭 nextAction.args 续读。'),
        });
      }
      if (!nextAction) {
        nextAction = buildNextAction({
          kind: 'await',
          tool: 'ShellAwait',
          args: awaitArgs(row.handle, win.cursor, nextTimeoutS, { quiet: isQuietPending, tailLines }),
          resubmitAllowed: false,
          hint: hint || (isQuietPending
            ? '任务运行中（静默等终态）：凭 nextAction.args 继续静默等待。'
            : '不要重跑命令：凭 nextAction.args 续查。'),
        });
      }
      const data = buildPendingData({
        handle: row.handle,
        cursor: tailTerminalEof ? null : win.cursor,
        commitState: commitStateOf(row),
        nextAction,
        extra: {
          records: win.records,
          ...(reason === PARTIAL_REASON.LIMIT && !tailTerminalEof && Number.isInteger(win.remainingLines) ? { remainingLines: win.remainingLines } : {}),
          ...(reason === PARTIAL_REASON.LIMIT && !tailTerminalEof && Number.isInteger(win.remainingBytes) ? { remainingBytes: win.remainingBytes } : {}),
          ...(reason === PARTIAL_REASON.LIMIT && !tailTerminalEof && win.remainingLowerBound === true ? { remainingLowerBound: true } : {}),
          ...(heartbeatExtra || {}),
          ...exitFactsFor(row),
          ...extraData,
        },
      });
      const result = {
        protocolVersion: 1,
        status: 'success',
        output: win.output,
        data,
        meta: { complete: false, partialReason: reason },
        task: { state: row.state, handle: row.handle, termination: row.termination },
      };
      return outcome.status === 'cancelled' && stopSent !== 'confirmed'
        ? demoteCancelled(result, stopSent, row)
        : result;
    }

    // ── 任务终结且窗口读尽 ──
    const base = {
      protocolVersion: 1,
      output: win.output,
      data: filterAgentDataSurface({
        handle: row.handle,
        cursor: null,
        commitState: commitStateOf(row),
        records: win.records,
        ...exitFactsFor(row),
        ...extraData,
      }),
      meta: { complete: true },
      task: { state: row.state, handle: row.handle, termination: row.termination },
    };
    if (outcome.status === 'cancelled') {
      if (stopSent === 'confirmed') {
        const stillPopulated = await cgroupStillPopulated(row);
        if (stillPopulated === true) {
          return demoteCancelled(base, 'confirmed', row,
            '停止命令已确认，但该 unit 的 cgroup 仍报告 populated=1（进程树未回收完毕）：不得宣称 cancelled，需再等待或运维核对。');
        }
        base.status = 'cancelled';
        base.data.cause = row.cause || PARTIAL_REASON.UNKNOWN;
        base.error = { code: 'CANCELLED', message: `任务已终止（state=cancelled, cause=${row.cause || 'cancelled'}）`, retryable: false };
        return base;
      }
      return demoteCancelled(base, stopSent, row);
    }
    if (outcome.code) {
      base.status = 'error';
      base.data.cause = row.cause || PARTIAL_REASON.UNKNOWN;
      const msg = win.output
        ? `${outcome.code === 'TIMEOUT' ? '任务超过执行期限被终止' : '命令以非零状态结束'}（state=${row.state}${row.cause ? `, cause=${row.cause}` : ''}）；输出见 output。`
        : `命令以非零状态结束（state=${row.state}${row.cause ? `, cause=${row.cause}` : ''}），无输出。`;
      base.error = { code: outcome.code, message: win.output ? `${msg}\n${truncate(win.output, 8192)}` : msg, retryable: false };
      return base;
    }
    base.status = 'success';
    base.data.cause = null;
    return base;
  }

  return {
    awaitArgs,
    commitStateOf,
    finalizeResult,
    toErrorResult,
    buildConflictRequestResult,
    getMissingPropDiagnostics: () => ({ warned: Array.from(warnedMissingProps) }),
  };
}

module.exports = {
  createResultBuilder,
  commitStateOf,
  buildConflictRequestResult,
  truncate,
};