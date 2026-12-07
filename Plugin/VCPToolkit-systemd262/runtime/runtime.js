'use strict';
/**
 * runtime/runtime.js
 * 生命周期状态机 + 统一错误边界 + 宿主 wrapper（实现规格 §5-§6）
 * 及阶段二扩展：结果类型分流与 beginShutdown（手册 §11）。
 *
 * 状态：new → initializing → ready → closing → closed；初始化失败进入 failed。
 * createRuntime 构造无任何 I/O（不启动进程、不写文件、不读密钥、不连 systemd）。
 * services 由调用方注入，测试可替换。运行实例负责资源归属，不使用 global 单例绕过。
 *
 * 阶段二新增（§11）：
 *  - registry entry 可声明 resultKind='legacy'|'protocol-v1'，缺失默认 legacy；
 *    按声明走唯一转换路径，不根据对象里是否有 status 猜类型。
 *  - 可选 services.beginShutdown()：置 closing → 立即结束新 Shell 等待并停止受理。
 *    §11 的箭头（置 closing → 结束等待 → activeCalls 排空 → services.shutdown 释放）
 *    描述的是【整体 shutdown 流程】，不是 beginShutdown 内部步骤：
 *    beginShutdown 本身只负责通知（停止受理 + 结束已有等待），不等待业务排空、
 *    不释放资源；shutdown 负责触发/等待同一通知过程 → 初始化 settle → 排空 → 释放，
 *    收尾向直接调用方报告关闭错误。beginShutdown 幂等（共享同一通知过程）；
 *    重复 shutdown 共享完整关闭过程；不杀任务、不提前关 SQLite/总线。
 */

const crypto = require('node:crypto');
const { normalizeResult, normalizeCode, createFailureResult, toHostResult, safeMessage } = require('./result.js');

/** R08：无宿主期限时的本地调用硬顶（与 manifest communication.timeout 对齐）。 */
const DEFAULTS_HOST_TIMEOUT_MS = 120000;

const STATE = {
  NEW: 'new',
  INITIALIZING: 'initializing',
  READY: 'ready',
  FAILED: 'failed',
  CLOSING: 'closing',
  CLOSED: 'closed',
};

// 未预期异常的公开文案：不向 Agent 暴露 stack/内部诊断。
const PUBLIC_INTERNAL_ERROR = 'The operation failed unexpectedly.';

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// 构造失败 internal（resolve 形态返回给宿主，不 reject）：复用 result.js 的统一失败构造（R04）。
function internalError(invocationId, tool, code, message) {
  return createFailureResult({ tool, invocationId, code, message });
}

/**
 * 统一宿主 wrapper（R04）：复用 result.js 的 toHostResult，入口与 runtime 不再各写一份。
 * status=cancelled 也必须产生顶层 error/CANCELLED。
 */
function wrap(internal) {
  return toHostResult(internal);
}

function buildSource(hostContext) {
  const source = {};
  if (hostContext && typeof hostContext === 'object') {
    if (hostContext.requestIp !== undefined) source.requestIp = hostContext.requestIp;
    if (hostContext.sourceNode !== undefined) source.sourceNode = hostContext.sourceNode;
    if (hostContext.pluginName !== undefined) source.pluginName = hostContext.pluginName;
  }
  return source;
}

/**
 * 错误消息的对外安全映射（唯一事实源原则：与 normalizeCode 同住 result 层）。
 *
 * W4 收口：本文件曾**另存一份** SAFE_ERROR_MESSAGES/errMsg，与 result.js 的同名常量策略相反
 * （这里实现了白名单，result.js 的 safeMessage 却是"非 INTERNAL_ERROR 即透传"），构成第二事实源。
 * 现统一委托 result.js.safeMessage：仅 INVALID_ARGUMENT/CONFLICT/UNSUPPORTED_CONTENT 透传工具原文，
 * 其余码走固定安全文案。此处不再复制任何表。
 */
function errMsg(rawErr, code) {
  return safeMessage(code, rawErr && typeof rawErr.message === 'string' ? rawErr.message : '');
}

function createRuntime({ registry, services = {}, config = {} } = {}) {
  if (!(registry instanceof Map)) throw new TypeError('registry must be a Map');

  let state = STATE.NEW;
  let initPromise = null;
  let initError = null; // 保存原始初始化失败（不依赖 truthiness 判状态）
  let initStarted = false; // services.initialize 是否被调用过（含失败）
  let closingRequested = false; // 单向关闭标记：一旦置位不可恢复
  let beginShutdownPromise = null; // 共享通知过程（重复 beginShutdown 与 shutdown 等待同一过程）
  let shutdownPromise = null;
  let activeCalls = 0;
  let drainWaiter = null;

  const configCwd = config.cwd;
  const limits = config.limits;
  const authorization = config.authorization;

  function doInit() {
    // 进入初始化（幂等：并发共享同一 Promise）
    // 必须先建立并保存 initPromise，再把用户初始化代码放进 Promise 链：
    // 这样 services.initialize 同步 throw 也会被 Promise 捕获，与异步 reject 走同一失败处理。
    initStarted = true;
    const svcInit = () => (services && typeof services.initialize === 'function')
      ? services.initialize()
      : Promise.resolve();
    if (!closingRequested) state = STATE.INITIALIZING;
    initPromise = Promise.resolve()
      .then(svcInit)
      .then(
        () => {
          // 关闭标记单向性：已请求关闭则不得被迟到初始化回调恢复为 ready
          if (!closingRequested) state = STATE.READY;
        },
        (e) => {
          initError = e; // 保留原始失败对象（即使 undefined/null 也不误判）
          if (!closingRequested) state = STATE.FAILED;
          throw e; // 保留初始错误
        }
      );
    return initPromise;
  }

  function initialize() {
    if (closingRequested || state === STATE.CLOSING || state === STATE.CLOSED) {
      return Promise.reject(Object.assign(new Error('Runtime is closed.'), { code: 'RUNTIME_CLOSED' }));
    }
    if (state === STATE.READY) return Promise.resolve();
    if (state === STATE.INITIALIZING && initPromise) return initPromise;
    if (state === STATE.NEW) return doInit();
    if (state === STATE.FAILED) {
      // 失败保持：返回原 rejected initPromise（不重建、不吞错、不假成功）
      return initPromise || Promise.reject(initError || new Error('Runtime initialization failed.'));
    }
    return Promise.reject(new Error('Runtime is in an unexpected state.'));
  }

  // execute 在 new/initializing 时触发/等待初始化；失败后不自动反复初始化。
  async function ensureReady() {
    if (closingRequested || state === STATE.CLOSING || state === STATE.CLOSED) return;
    if (state === STATE.READY) return;
    if (state === STATE.NEW) {
      try { await doInit(); } catch { /* → failed */ }
      return;
    }
    if (state === STATE.INITIALIZING && initPromise) {
      try { await initPromise; } catch { /* → failed */ }
    }
  }

  function drainActive() {
    if (activeCalls <= 0) return Promise.resolve();
    return new Promise((resolve) => { drainWaiter = resolve; });
  }
  function signalCallDone() {
    activeCalls -= 1;
    if (activeCalls <= 0 && drainWaiter) {
      const w = drainWaiter; drainWaiter = null; w();
    }
  }

  /**
   * beginShutdown（§11）：请求关闭但**不释放资源**。
   *
   * 职责：置 closing → 触发服务侧通知（services.beginShutdown：结束已有 Shell 等待、
   * 停止受理新任务），共享通知过程供重复调用与随后的 shutdown 等待。
   * 本方法**不等待 activeCalls 排空、不释放资源**——§11 的箭头（置 closing → 结束等待
   * → 排空 → 释放）描述的是整体 shutdown 流程，不是 beginShutdown 内部步骤。
   *
   * 约束：
   *  - 幂等：重复调用返回同一个共享通知过程（服务侧只被通知一次，不提前完成）。
   *  - 通知失败保留在共享过程中：直接 await 者仍收到错误（§11 判定重点），
   *    closing 保持单向；随后的 shutdown 继续排空/清理并在收尾报告关闭错误。
   *  - 不杀任务、不提前关 SQLite/总线。
   */
  function beginShutdown() {
    if (beginShutdownPromise) return beginShutdownPromise;
    closingRequested = true; // 单向：新调用立即被拒
    if (state !== STATE.CLOSED) state = STATE.CLOSING;

    let notify;
    try {
      notify = (services && typeof services.beginShutdown === 'function')
        ? Promise.resolve(services.beginShutdown())
        : Promise.resolve();
    } catch (e) {
      notify = Promise.reject(e);
    }
    // 及时附加处理器：避免共享拒绝 Promise 产生 unhandled rejection；
    // 直接 await 者仍收到错误（§11 判定重点）。
    notify.catch(() => {});
    beginShutdownPromise = notify;
    return beginShutdownPromise;
  }

  function shutdown() {
    if (shutdownPromise) return shutdownPromise;

    closingRequested = true; // 单向关闭标记：先于一切置位
    shutdownPromise = (async () => {
      const failures = [];
      try {
        state = STATE.CLOSING;
        // ① 触发并等待同一个通知过程（幂等：若 beginShutdown 已调用则复用共享过程）
        const notify = beginShutdown();
        try {
          await notify;
        } catch (e) {
          failures.push(e); // 通知失败：closing 保持，继续排空与清理
        }
        // ② 若初始化已开始，等待其成功/失败后再清理（不会因此重新开放入口）
        if (initPromise) {
          try { await initPromise; } catch { /* 失败已进入状态机 */ }
        }
        // ③ 等既有执行完成（drain；不杀任务）
        await drainActive();
        // ④ 至多调用一次 services.shutdown（仅当 initialize 曾被调用）
        if (initStarted && services && typeof services.shutdown === 'function') {
          try {
            await services.shutdown();
          } catch (e) {
            failures.push(e);
          }
        }
        // 收尾向直接调用方报告关闭错误（§11：不能静默吞错冒充完整关闭）
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1) throw new AggregateError(failures, 'Runtime shutdown completed with errors.');
      } finally {
        // 任何失败也保持终止状态（closingRequested 已保证拒绝语义）
        state = STATE.CLOSED;
      }
    })();
    return shutdownPromise;
  }

  function buildContext(tool, invocationId, hostContext) {
    const source = buildSource(hostContext);
    let cwd = configCwd;
    if (hostContext && typeof hostContext === 'object' && typeof hostContext.cwd === 'string' && hostContext.cwd.length > 0) {
      cwd = hostContext.cwd; // 可信宿主覆盖
    }
    const context = { invocationId, tool, source };
    if (cwd !== undefined) context.cwd = cwd;
    if (limits !== undefined) context.limits = limits;
    if (authorization !== undefined) context.authorization = authorization;
    if (hostContext && hostContext.signal) context.signal = hostContext.signal;
    // R07：只从可信 hostContext 转发 operationId；raw args 里的 authorization/deadline 等不得进入。
    if (hostContext && typeof hostContext.operationId === 'string' && hostContext.operationId.length > 0) {
      context.operationId = hostContext.operationId;
    }
    // R08：转发可信单调期限（入口捕获，不在此重新扣 reserve）。
    if (hostContext && Number.isFinite(hostContext.deadlineMonotonicMs)) {
      context.deadlineMonotonicMs = hostContext.deadlineMonotonicMs;
    }
    // R07 会话隔离：只从可信 hostContext 转发 sessionKey（raw args 不得携带），
    // 供任务控制器把请求键限定在本会话作用域内（ShellAwait/ShellKill 共用）。
    if (hostContext && typeof hostContext.sessionKey === 'string' && hostContext.sessionKey.trim().length > 0) {
      context.sessionKey = hostContext.sessionKey;
    }
    return context;
  }

  async function execute(rawArgs, hostContext = {}) {
    const invocationId = crypto.randomUUID();
    const toolFromArgs = isPlainObject(rawArgs) ? rawArgs.tool : undefined;

    // 关闭后拒绝新调用（RUNTIME_CLOSED 是阶段一补充错误码）；口径统一含单向标记
    if (closingRequested || state === STATE.CLOSING || state === STATE.CLOSED) {
      return wrap(internalError(invocationId, toolFromArgs, 'RUNTIME_CLOSED', 'Runtime is closed.'));
    }

    // 无效入参 / 未知工具
    if (!isPlainObject(rawArgs)) {
      return wrap(internalError(invocationId, undefined, 'INVALID_ARGUMENT', 'Arguments must be a plain object with a tool name.'));
    }
    if (typeof toolFromArgs !== 'string' || !registry.has(toolFromArgs)) {
      return wrap(internalError(invocationId, toolFromArgs, 'INVALID_ARGUMENT', `Unknown tool: ${String(toolFromArgs)}`));
    }
    const tool = toolFromArgs;
    const signal = (hostContext && hostContext.signal) || null;
    // R08：入口时刻捕获本地 hard 期限（无宿主期限时 120s），不能等 initialize 后重给。
    if (hostContext && hostContext.deadlineMonotonicMs === undefined) {
      hostContext = { ...hostContext, deadlineMonotonicMs: (typeof performance !== 'undefined' ? performance.now() : Date.now()) + DEFAULTS_HOST_TIMEOUT_MS };
    }

    // signal 预先 aborted → 不启动、不调用 executor
    if (signal && signal.aborted) {
      return wrap(internalError(invocationId, tool, 'CANCELLED', errMsg(null, 'CANCELLED')));
    }

    // 确保就绪（可能触发/等待初始化）
    await ensureReady();

    // ★ R4：等待初始化结束后必须重新检查关闭与取消，未通过不得进入业务执行器
    if (closingRequested || state === STATE.CLOSING || state === STATE.CLOSED) {
      return wrap(internalError(invocationId, tool, 'RUNTIME_CLOSED', 'Runtime is closed.'));
    }
    if (signal && signal.aborted) {
      return wrap(internalError(invocationId, tool, 'CANCELLED', errMsg(null, 'CANCELLED')));
    }
    if (state === STATE.FAILED) {
      return wrap(internalError(invocationId, tool, 'INTERNAL_ERROR', PUBLIC_INTERNAL_ERROR));
    }

    const entry = registry.get(tool);
    const context = buildContext(tool, invocationId, hostContext);

    activeCalls += 1;
    try {
      let typed;
      try {
        // ★ R6：剥离路由字段后交解码；不修改原始 rawArgs
        const { tool: _ignoredTool, ...businessArgs } = rawArgs;
        typed = entry.decode(businessArgs);
      } catch (de) {
        const code = normalizeCode(de && de.code);
        return wrap(internalError(invocationId, tool, code, errMsg(de, code)));
      }
      // ★ R4：解码成功后、执行器启动前，再次确认取消/关闭
      if (closingRequested || state === STATE.CLOSING || state === STATE.CLOSED) {
        return wrap(internalError(invocationId, tool, 'RUNTIME_CLOSED', 'Runtime is closed.'));
      }
      if (signal && signal.aborted) {
        return wrap(internalError(invocationId, tool, 'CANCELLED', errMsg(null, 'CANCELLED')));
      }
      const rawOut = await entry.execute(typed, context, services);
      // ★ 阶段二（§11）：按 entry 声明的 resultKind 走唯一转换路径。
      //   缺失 resultKind 默认 legacy，保持阶段一行为不变。
      const resultKind = entry.resultKind === 'protocol-v1' ? 'protocol-v1' : 'legacy';
      const internal = normalizeResult(resultKind, tool, rawOut, invocationId);
      return wrap(internal);
    } catch (e) {
      const code = normalizeCode(e && e.code);
      return wrap(internalError(invocationId, tool, code, errMsg(e, code)));
    } finally {
      signalCallDone();
    }
  }

  return { initialize, beginShutdown, shutdown, execute };
}

module.exports = { createRuntime };
