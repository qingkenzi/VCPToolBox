'use strict';
/**
 * runtime/tasks/systemd.js
 * systemd system manager 的 D-Bus 客户端（B批 §2.1、手册 §2/§6/§7）。
 *
 * createSystemdClient(options) 构造无 I/O；依赖显式注入：
 *   - options.connectFactory    () => Promise<{ bus, manager }>
 *   - options.clock            () => number（毫秒时间戳）
 *   - options.timeoutMs         number（默认 3000ms）
 *   - options.probeFactory     () => Promise<probeInfo>（可整体替身 probe）
 *   - options.readUnifiedCgroup ()=> boolean|Promise<boolean>（默认读
 *     /sys/fs/cgroup/cgroup.controllers，判定统一层级）
 *
 * 未注入 connectFactory 时，依赖连接的方法一律以 DEPENDENCY_UNAVAILABLE 拒绝；
 * 本批不提供正式 dbus-next 适配器——真实 system bus 连接（`org.freedesktop.systemd1`，
 * 不混用 `systemctl` CLI、不做 user/system 自动回退）属 C 批/G0 注入项。
 * B 批不运行真实 systemd：测试一律注入替身。
 *
 * 方法：connect/disconnect/probe/start/inspect/stop/subscribe/resetFailed，全部 Promise 化。
 * 每个方法都支持 AbortSignal（signal）并受内部硬超时约束；超时后清理
 * listener/timer 与 bus 引用，不让失联 D-Bus 请求永久挂起。
 * disconnect() 幂等，且不在未连接状态创建连接；析构后仍可重新 connect。
 *
 * connect() 只建立 bus 与 Manager proxy，不启动任何 unit。
 * probe() 至少验证：Manager 可用、systemd 版本可读、统一层级 cgroup 可读；
 *   不能只检查 D-Bus 能连就报告资源能力可用（B批 §2.1）。
 *
 * 客户端对 manager 的接口约定（connectFactory 注入的替身须实现）：
 *   start(spec, signal)        -> Promise<{ jobId, startOutcome }>
 *   inspect(identity, signal)   -> Promise<unitState>
 *   stopUnit(identity, signal)  -> Promise<{ jobObjectPath }>
 *   resetFailedUnit(identity)   -> Promise<{ reset: 'done' }>（D-① 机制 A）
 *   getVersion()                -> string
 *   subscribe(identity, onEvent)-> Promise<() => void>
 */

const SAFE_ID = /^[A-Za-z0-9_-]+$/;
const SAFE_UNIT = /^[A-Za-z0-9_.:-]+$/;
const ID_MAX = 256;

function makeErr(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function validateToken(value, name, charset) {
  if (typeof value !== 'string' || value.length === 0) {
    throw makeErr('IDENTITY_INVALID', `systemd: ${name} must be a non-empty string`);
  }
  if (value.length > ID_MAX) throw makeErr('IDENTITY_INVALID', `systemd: ${name} too long`);
  if (value.includes('/') || value.includes('\\') || value.includes('..')) {
    throw makeErr('IDENTITY_INVALID', `systemd: ${name} disallowed path characters`);
  }
  if (!charset.test(value)) throw makeErr('IDENTITY_INVALID', `systemd: ${name} disallowed characters`);
  return value;
}
function validateUnit(value) {
  const v = validateToken(value, 'unit', SAFE_UNIT);
  if (!v.endsWith('.service')) throw makeErr('IDENTITY_INVALID', 'systemd: unit must end with .service');
  return v;
}
function normalizeIdentity(identity) {
  if (!identity || typeof identity !== 'object') {
    throw makeErr('IDENTITY_INVALID', 'systemd: identity must be an object');
  }
  const unit = validateUnit(identity.unit);
  const handle = validateToken(identity.handle, 'handle', SAFE_ID);
  if (!handle.startsWith('sh-')) throw makeErr('IDENTITY_INVALID', 'systemd: handle must start with sh-');
  if (identity.installId != null) validateToken(identity.installId, 'installId', SAFE_ID);
  if (identity.bootId != null) validateToken(identity.bootId, 'bootId', SAFE_ID);
  if (identity.systemdInvocationId != null) validateToken(identity.systemdInvocationId, 'systemdInvocationId', SAFE_ID);
  return { ...identity, handle, unit };
}
function defaultClock() { return Date.now(); }
function readDefaultUnifiedCgroup() {
  try {
    // eslint-disable-next-line global-require
    const s = require('node:fs').readFileSync('/sys/fs/cgroup/cgroup.controllers', 'utf8');
    return s.trim().length > 0;
  } catch { return false; }
}

/**
 * 构造 systemd 客户端。
 * @param {object} options
 */
function createSystemdClient(options) {
  const opts = options || {};
  const connectFactory = opts.connectFactory || (() =>
    Promise.reject(makeErr('DEPENDENCY_UNAVAILABLE',
      'systemd: no connectFactory injected (dbus-next system bus adapter must be provided in production)')));
  const clock = opts.clock || defaultClock;
  const timeoutMs = (typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0) ? opts.timeoutMs : 3000;
  const probeFactory = opts.probeFactory || null;
  const readUnifiedCgroup = opts.readUnifiedCgroup || readDefaultUnifiedCgroup;

  let state = 'new';            // 'new' | 'connecting' | 'connected'
  let conn = null;              // { bus, manager }
  let connectPromise = null;    // 并发共享的连接过程
  let gen = 0;                  // 连接代数（disconnect 使旧连接失效）
  const subscriptions = new Map();

  // ─────────────── 预算执行器：硬超时 + AbortSignal，失败后清理 ───────────────
  /**
   * 竞态执行：work() 与 timeout/abort 竞争。
   * 超时/中止对外拒绝后，work() 仍可能迟到完成——迟到值不得丢弃，交给 onLate 清理
   * （不变式：每份获取的资源必须恰好有一个释放者；Promise 已拒绝 ≠ 资源已释放）。
   * @param {Function} work
   * @param {string} label
   * @param {AbortSignal} [signal]
   * @param {Function} [onLate] (value) => any  竞态失败方的迟到成功值处理（清理入口）
   */
  function withBudget(work, label, signal, onLate, deadlineMonotonicMs) {
    let timer = null;
    let onAbort = null;
    let settled = false; // R08：独立 settled 标记，thunk 执行前再次检查
    let dispatched = false; // DR-01：work() 是否真的被调用（区分“未发送”与“已发送后失败”）
    const clear = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (onAbort && signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
        onAbort = null;
      }
    };
    if (signal && signal.aborted) {
      const e = makeErr('ABORTED', `${label}: already aborted`);
      e.dispatchState = 'not_sent'; e.label = label;
      return Promise.reject(e);
    }
    const late = (v) => {
      if (typeof onLate !== 'function') return;
      try { Promise.resolve(onLate(v)).catch(() => { /* 清理失败不得反向 crash */ }); } catch { /* ignore */ }
    };
    return new Promise((resolve, reject) => {
      const finish = (fn, v) => { if (settled) return; settled = true; clear(); fn(v); };
      timer = setTimeout(() => {
        const e = makeErr('TIMEOUT', `${label}: hard timeout ${timeoutMs}ms`);
        // DR-01：只有真正进入发送后超时才是 uncertain；thunk 未执行前不许冒充“已发送”。
        e.dispatchState = dispatched ? 'uncertain' : 'not_sent';
        e.label = label;
        finish(reject, e);
      }, timeoutMs);
      if (signal && typeof signal.addEventListener === 'function') {
        onAbort = () => {
          const e = makeErr('ABORTED', `${label}: aborted`);
          e.dispatchState = dispatched ? 'uncertain' : 'not_sent';
          e.label = label;
          finish(reject, e);
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      Promise.resolve().then(() => {
        // R08：thunk 执行前再次检查 settled/signal/单调期限；已失效则绝不执行。
        // DR-01：未执行必须以 dispatchState='not_sent' 的受控错误收尾，
        //        不能 resolve(undefined) 让调用方误判为“已发送且成功”。
        if (settled) return undefined;
        if (signal && signal.aborted) {
          const e = makeErr('ABORTED', `${label}: aborted before dispatch`);
          e.dispatchState = 'not_sent'; e.label = label; throw e;
        }
        if (Number.isFinite(deadlineMonotonicMs) && typeof performance !== 'undefined' && performance.now() >= deadlineMonotonicMs) {
          const e = makeErr('TIMEOUT', `${label}: deadline exceeded before dispatch`);
          e.dispatchState = 'not_sent'; e.label = label; throw e;
        }
        dispatched = true;
        return work();
      }).then(
        (v) => { if (!settled) { finish(resolve, v); } else { late(v); } },
        (e) => {
          // DR-01：未进入 work 的拒绝必须是 not_sent（含上面显式抛出的两个受控错误）。
          if (!dispatched && e && typeof e === 'object' && e.dispatchState === undefined) e.dispatchState = 'not_sent';
          if (!settled) { finish(reject, e); } else { late(undefined); }
        },
      );
    });
  }

  async function connect(signal) {
    if (signal && signal.aborted) throw makeErr('ABORTED', 'connect: already aborted');
    if (state === 'connected' && conn) return conn.manager;
    if (connectPromise) return connectPromise;
    const g = gen;
    const core = (async () => {
      state = 'connecting';
      // 连接本身也受硬超时/AbortSignal 约束：connectFactory 挂起时
      // probe/start/inspect/stop/subscribe 都在 await connect()，不受约束则全部穿透超时保护。
      const c = await withBudget(() => connectFactory(), 'connect', signal, (late) => {
        // 竞态失败方：超时/abort 已对外返回后，迟到的连接必须回收，不泄漏 bus
        if (late && late.bus && typeof late.bus.disconnect === 'function') return late.bus.disconnect();
        return undefined;
      });
      if (g !== gen) {
        // 连接期间被 disconnect 失效：丢弃
        if (c && c.bus && typeof c.bus.disconnect === 'function') { try { await c.bus.disconnect(); } catch { /* ignore */ } }
        throw makeErr('CONNECTION_CLOSED', 'systemd: connection discarded by disconnect');
      }
      if (!c || !c.manager) throw makeErr('DEPENDENCY_UNAVAILABLE', 'systemd: connectFactory returned no manager');
      state = 'connected';
      conn = c;
      return c.manager;
    })();
    const chained = core.finally(() => {
      // 无论成功/失败/被 disconnect 作废都释放共享过程：原实现只在 gen 未变时清理，
      // “connect 进行中 disconnect”会让该实例永远返回陈旧 rejected promise、
      // 再也无法建立连接（主审实测复现 2026-09-25，对应审核报告 P1-1）。
      if (connectPromise === chained) connectPromise = null;
      // factory 失败时不把 state 残留在 'connecting'
      if (state === 'connecting' && gen === g) state = 'new';
    });
    connectPromise = chained;
    return chained;
  }

  async function disconnect() {
    if (state !== 'connected' && state !== 'connecting') return; // 幂等，不在未连接态创建连接
    gen++;                     // 使进行中的连接失效
    connectPromise = null;     // 立即允许重建连接（旧过程由 gen 判定自废，不会反向清掉新过程）
    const c = conn;
    conn = null;
    state = 'new';
    for (const unsub of subscriptions.values()) {
      try { unsub(); } catch { /* ignore */ }
    }
    subscriptions.clear();
    if (c && c.bus && typeof c.bus.disconnect === 'function') {
      try { await c.bus.disconnect(); } catch { /* ignore */ }
    }
  }

  async function probe(signal) {
    await connect(signal);
    const info = await withBudget(async () => {
      if (probeFactory) return probeFactory();
      const mgr = conn.manager;
      if (!mgr || typeof mgr.getVersion !== 'function') throw makeErr('PROBE_FAILED', 'systemd: Manager unavailable');
      const version = await mgr.getVersion();
      if (typeof version !== 'string' || version.length === 0) throw makeErr('PROBE_FAILED', 'systemd: version unreadable');
      let unified = false;
      try { unified = !!(await readUnifiedCgroup()); } catch { unified = false; }
      if (!unified) throw makeErr('PROBE_FAILED', 'systemd: unified hierarchy unreadable');
      return { version, unifiedHierarchy: true };
    }, 'probe', signal);
    return { connected: state === 'connected', ...info };
  }

  async function start(spec, signal, options = {}) {
    if (!spec || typeof spec !== 'object') throw makeErr('SPEC_INVALID', 'systemd: start requires a spec object');
    const props = spec.props;
    if (!Array.isArray(props) || props.length === 0) throw makeErr('SPEC_INVALID', 'systemd: start requires spec.props');
    if (spec.unit != null) validateUnit(spec.unit);
    const mgr = await connect(signal);
    return withBudget(() => mgr.start(spec, signal, options), 'start', signal, undefined, options.deadlineMonotonicMs);
  }

  async function inspect(identity, signal, options = {}) {
    const id = normalizeIdentity(identity);
    const mgr = await connect(signal);
    return withBudget(() => mgr.inspect(id, signal, options), 'inspect', signal, undefined, options.deadlineMonotonicMs);
  }

  async function stop(identity, signal, options = {}) {
    const id = normalizeIdentity(identity);
    const mgr = await connect(signal);
    return withBudget(() => mgr.stopUnit(id, signal, options), 'stop', signal, undefined, options.deadlineMonotonicMs);
  }

  /**
   * 清除 unit 的 failed 态（D-① 机制 A）。
   * 复用既有连接与预算机制；仅清除失败态，不删收据/store/journal。
   * 幂等：unit 已非 failed / 已 GC 时 systemd 侧亦视为成功（不报错）。
   */
  async function resetFailed(identity, signal, options = {}) {
    const id = normalizeIdentity(identity);
    const mgr = await connect(signal);
    return withBudget(() => mgr.resetFailedUnit(id, signal, options), 'resetFailed', signal, undefined, options.deadlineMonotonicMs);
  }

  async function subscribe(identity, onEvent, signal, options = {}) {
    if (typeof onEvent !== 'function') throw new TypeError('systemd: subscribe requires onEvent function');
    const id = normalizeIdentity(identity);
    const mgr = await connect(signal);
    const g = gen;
    const unsub = await withBudget(() => mgr.subscribe(id, onEvent, options), 'subscribe', signal, (late) => {
      // 竞态失败方：迟到的 unsubscribe 必须立即调用，避免订阅泄漏
      if (typeof late === 'function') { try { late(); } catch { /* ignore */ } }
    }, options.deadlineMonotonicMs);
    if (g !== gen) {
      // subscribe 在途时被 disconnect 失效：迟到的订阅直接撤销，不得登记到已断开的生命周期
      if (typeof unsub === 'function') { try { unsub(); } catch { /* ignore */ } }
      return () => {};
    }
    if (typeof unsub === 'function') subscriptions.set(id.unit, unsub);
    return () => {
      subscriptions.delete(id.unit);
      if (typeof unsub === 'function') { try { unsub(); } catch { /* ignore */ } }
    };
  }

  return {
    connect, disconnect, probe, start, inspect, stop, subscribe, resetFailed,
    isConnected: () => state === 'connected',
  };
}

module.exports = {
  createSystemdClient,
  normalizeIdentity,
  validateUnit,
  validateToken,
  SAFE_ID,
  SAFE_UNIT,
  ID_MAX,
};