'use strict';
/**
 * runtime/tasks/systemd-dbus.js
 * 正式 dbus-next 适配器（G0-PREP P1 补件；B批 §2.1 的 connectFactory 注入项）。
 *
 * 职责：把 `org.freedesktop.systemd1` 的 system bus 暴露成
 * `runtime/tasks/systemd.js` 客户端要求的 manager 接口：
 *
 *   getVersion()                                    -> string（Manager.Version）
 *   start(spec)                                     -> { jobId, startOutcome }
 *   inspect(identity)                               -> unitState
 *   stopUnit(identity)                              -> { jobObjectPath }
 *   resetFailedUnit(identity)                       -> { reset: 'done' }（D-① 机制 A 新增）
 *   subscribe(identity, onEvent)                    -> () => void
 *
 * 通道决策：system bus，`org.freedesktop.systemd1`；**不做 user/system 自动回退**。
 * 构造/require 不连总线；真实连接只发生在 connectFactory 被调用时（获批后的 G0-00）。
 * 每个方法带内部硬超时（默认 3000ms），超时/中止后不悬挂 dbus 调用句柄。
 *
 * 单元对象路径编码（systemd `unit_dbus_path` 规则）：
 *   可打印字母数字保留；`_` -> `_5f`；其它字节 -> `_xx`（小写十六进制）。
 *   例：`vcp-g0-x.service` -> `/org/freedesktop/systemd1/unit/vcp_2dg0_2dx_2eservice`
 *
 * 属性读取优先走 `org.freedesktop.DBus.Properties.GetAll`（Unit + Service 两接口各 1 次；无 GetAll 时回退 Get），
 * 从**单元对象路径**读，不从根对象猜；`LoadState=not-found` 或 NoSuchUnit 时的
 * 默认值不得被当作真实终态（那是 runbook 明确禁止的误读）。
 */

const dbusNext = require('dbus-next');

const DBUS_NAME = 'org.freedesktop.systemd1';
const DBUS_PATH = '/org/freedesktop/systemd1';
const MGR_IFACE = 'org.freedesktop.systemd1.Manager';
const UNIT_IFACE = 'org.freedesktop.systemd1.Unit';
const SERVICE_IFACE = 'org.freedesktop.systemd1.Service';
const PROPS_IFACE = 'org.freedesktop.DBus.Properties';

/**
 * D 批 §3.2 D-Bus 真实总线请求计数（只读埋点）。
 *
 * 与 controller.getClientCallStats() 的区别：后者计的是 **方法调用数**，
 * 一次 inspect 内部会发多条总线请求（GetProxyObject + Properties.GetAll），故方法数 ≠ 总线请求数。
 * 本层直接挂在发送边界（`bus.call` 之前），得到的是 **真实总线往返条数**。
 *
 * 契约：只读内存计数；不进协议结果、不进模型可见输出；无副作用、不改变调用语义。
 * 计数维度：total + byMethod（D-Bus 成员名）+ byInterface（接口名）。
 */
const dbusCallStats = { total: 0, byMethod: {}, byInterface: {} };
let dbusCounterEnabled = false;

/** 上报一次即将发出的总线请求（发送边界唯一入口）。 */
function noteBusCall(iface, member) {
  if (!dbusCounterEnabled) return;
  dbusCallStats.total += 1;
  dbusCallStats.byMethod[member] = (dbusCallStats.byMethod[member] || 0) + 1;
  dbusCallStats.byInterface[iface] = (dbusCallStats.byInterface[iface] || 0) + 1;
}

/** 只读快照（深拷贝，防外部改写内部计数）。 */
function getDbusCallStats() {
  return {
    total: dbusCallStats.total,
    byMethod: { ...dbusCallStats.byMethod },
    byInterface: { ...dbusCallStats.byInterface },
  };
}

/** 归零计数（基准脚本按场景分段用）。 */
function resetDbusCallStats() {
  dbusCallStats.total = 0;
  dbusCallStats.byMethod = {};
  dbusCallStats.byInterface = {};
}

/** 启/停计数（默认关；仅基准/证据场景显式打开，避免常态化开销）。 */
function setDbusCounterEnabled(on) {
  dbusCounterEnabled = !!on;
}

/** systemd unit -> D-Bus object path 片段编码（与 unit_dbus_path 规则一致）。 */
function escapeUnitName(name) {
  const hex = '0123456789abcdef';
  let out = '';
  for (const ch of String(name)) {
    const c = ch.charCodeAt(0);
    if ((c >= 0x61 && c <= 0x7a) || (c >= 0x41 && c <= 0x5a) || (c >= 0x30 && c <= 0x39)) {
      out += ch;
    } else if (ch === '_') {
      out += '_5f';
    } else {
      out += '_' + hex[(c >> 4) & 0x0f] + hex[c & 0x0f];
    }
  }
  return out;
}

function unitObjectPath(unit) {
  return `${DBUS_PATH}/unit/${escapeUnitName(unit)}`;
}

/**
 * ProxyInterface 的 JobRemoved 监听器上限。
 *
 * 背景（D 批主审裁定 · 并发 16 监听器专项）：
 *   dbus-next 的 `ProxyInterface` 是 EventEmitter，Node 默认阈值 10；
 *   每个并发任务在 start/kill 路径各 `subscribe` 一次 → 并发 16 时活跃监听器峰值 16，
 *   触发 `MaxListenersExceededWarning: 11 JobRemoved listeners added to [ProxyInterface]`。
 *
 * 实测结论（探针 `subscribe×16 → unsub×16`、5 轮反复）：峰值恒 16、回收恒 0，
 *   **无单调增长、无泄漏**；警告纯属"阈值(10) < 并发上限(16)"的误报。
 * 处置：把阈值对齐真实并发上限（controller `LIMITS.DEFAULT_MAX_CONCURRENT=16`）
 *   并留安全余量，**不掩盖真实泄漏**——若监听器持续增长，仍会在超过本阈值时报警。
 */
const DEFAULT_MAX_CONCURRENT = 16;
const LISTENERS_PER_TASK = 2; // 前台等待 + 后台 watch-loop 各持 1 枚 JobRemoved 订阅
const LISTENER_HEADROOM = 4;
const JOB_REMOVED_MAX_LISTENERS = DEFAULT_MAX_CONCURRENT * LISTENERS_PER_TASK + LISTENER_HEADROOM;

function withTimeout(promise, ms, label) {
  let t = null;
  const guard = new Promise((_, reject) => {
    t = setTimeout(() => {
      const e = new Error(`systemd-dbus: ${label} timed out after ${ms}ms`);
      e.code = 'TIMEOUT';
      reject(e);
    }, ms);
  });
  return Promise.race([promise, guard]).finally(() => {
    if (t) clearTimeout(t);
  });
}

/** uint64（usec 等）转可 JSON 化的值：2^53 内转 Number，否则保留字符串。 */
function toJsonSafe(v) {
  if (typeof v === 'bigint') {
    const big = BigInt.asUintN(64, v);
    if (big <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(big);
    return String(big);
  }
  return v;
}

class SystemdManager {
  /**
   * @param {object} o
   * @param {object} o.bus    dbus-next connection（connect 后）
   * @param {object} o.obj    Manager proxy object
   * @param {object} o.mgr    Manager interface（含 StartTransientUnit / StopUnit / 信号）
   * @param {object} o.props  org.freedesktop.DBus.Properties interface
   * @param {number} o.timeoutMs
   */
  constructor({ bus, obj, mgr, props, timeoutMs = 3000 }) {
    this.bus = bus;
    this.obj = obj;
    this.mgr = mgr;
    this.props = props;
    this.timeoutMs = timeoutMs;
  }

  async getVersion() {
    noteBusCall(PROPS_IFACE, 'Get');
    const v = await withTimeout(this.props.Get(MGR_IFACE, 'Version'), this.timeoutMs, 'getVersion');
    return String(v.value);
  }

  /**
   * StartTransientUnit(unit, 'fail', properties, [])；只报告"已请求"，
   * 不伪造 jobId/invocation/已完成。返回的 job 是 D-Bus object path。
   * R08：带 signal 与 {deadlineMonotonicMs}；真正调用前再次检查取消/期限，
   * 未通过则拒绝且 dispatchState='not_sent'；已开始后失败 → 'uncertain'。
   */
  async start(spec, signal, options = {}) {
    if (!spec || typeof spec !== 'object' || typeof spec.unit !== 'string') {
      const e = new Error('systemd-dbus: start requires { unit, props }');
      e.code = 'SPEC_INVALID';
      e.dispatchState = 'not_sent';
      throw e;
    }
    const guard = this._preDispatchGuard(signal, options);
    if (guard) throw guard;
    const props = Array.isArray(spec.props) ? spec.props : [];
    noteBusCall(MGR_IFACE, 'StartTransientUnit');
    let job;
    try {
      job = await withTimeout(this.mgr.StartTransientUnit(spec.unit, 'fail', props, []), this.timeoutMs, 'StartTransientUnit');
    } catch (e) {
      // 已实际发起调用后失败：无法证明未生效
      if (e && e.dispatchState === undefined) e.dispatchState = 'uncertain';
      throw e;
    }
    return { jobId: String(job), startOutcome: 'accepted' };
  }

  /** 从单元对象路径读属性（Unit + Service）。 */
  async inspect(identity) {
    if (!identity || typeof identity.unit !== 'string') {
      const e = new Error('systemd-dbus: inspect requires identity.unit');
      e.code = 'IDENTITY_INVALID';
      throw e;
    }
    const unitPath = unitObjectPath(identity.unit);
    let unitObj = this.obj;
    if (unitPath !== this.obj.path) {
      noteBusCall(DBUS_NAME, 'GetProxyObject');
      unitObj = await withTimeout(
        this.bus.getProxyObject(DBUS_NAME, unitPath),
        this.timeoutMs,
        `getProxyObject(${identity.unit})`,
      );
    }
    const props = unitObj.getInterface(PROPS_IFACE);

    const unitProps = [
      'LoadState', 'ActiveState', 'SubState', 'InvocationID',
      'ControlGroup', 'MainPID', 'Id',
    ];
    const serviceProps = [
      'Result', 'ExecMainCode', 'ExecMainStatus',
      'ExecMainStartTimestampMonotonic', 'ExecMainExitTimestampMonotonic',
    ];
    const missing = [];

    // systemd 262+ 接口迁移兼容：ControlGroup / MainPID 已从 Unit 接口移至 Service 接口。
    // 老版本（≤261）挂在 Unit；新版本挂在 Service。
    // 该兼容对 cpuMs 活性心跳与 B-5「cgroup 未回收不得宣称 cancelled」护栏均为必需。
    const CROSS_IFACE_PROPS = new Set(['ControlGroup', 'MainPID']);
    const unwrapVariant = (v) => (
      v !== null && typeof v === 'object' && !Buffer.isBuffer(v) && !Array.isArray(v)
      && !ArrayBuffer.isView(v) && Object.prototype.hasOwnProperty.call(v, 'value')
        ? v.value
        : v
    );

    let values;
    if (typeof props.GetAll === 'function') {
      // 合并为 2 次并发 Properties.GetAll（Unit + Service），避免 12~14 次逐属性往返。
      const getAll = async (iface) => {
        try {
          noteBusCall(PROPS_IFACE, 'GetAll');
          const map = await withTimeout(props.GetAll(iface), this.timeoutMs, `GetAll(${iface})`);
          return (map && typeof map === 'object') ? map : null;
        } catch {
          return null;
        }
      };
      const [unitMap, serviceMap] = await Promise.all([
        getAll(UNIT_IFACE),
        getAll(SERVICE_IFACE),
      ]);
      const pick = (map, iface, name) => {
        if (map && Object.prototype.hasOwnProperty.call(map, name)) {
          const v = unwrapVariant(map[name]);
          if (v !== undefined) return v;
        }
        missing.push(`${iface}.${name}`);
        return undefined;
      };
      const pickUnitProp = (name) => {
        if (unitMap && Object.prototype.hasOwnProperty.call(unitMap, name)) {
          const v = unwrapVariant(unitMap[name]);
          if (v !== undefined) return v;
        }
        if (CROSS_IFACE_PROPS.has(name)) {
          return pick(serviceMap, SERVICE_IFACE, name);
        }
        missing.push(`${UNIT_IFACE}.${name}`);
        return undefined;
      };
      values = [
        ...unitProps.map(pickUnitProp),
        ...serviceProps.map((n) => pick(serviceMap, SERVICE_IFACE, n)),
      ];
    } else {
      // 兼容仅实现 Properties.Get 的单测夹具
      const get = async (iface, name) => {
        try {
          noteBusCall(PROPS_IFACE, 'Get');
          const v = await withTimeout(props.Get(iface, name), this.timeoutMs, `Get(${iface}.${name})`);
          return v ? v.value : undefined;
        } catch {
          missing.push(`${iface}.${name}`);
          return undefined;
        }
      };
      const getUnitProp = async (name) => {
        const v = await get(UNIT_IFACE, name);
        if (v !== undefined || !CROSS_IFACE_PROPS.has(name)) return v;
        const missKey = `${UNIT_IFACE}.${name}`;
        const idx = missing.indexOf(missKey);
        if (idx >= 0) missing.splice(idx, 1);
        return get(SERVICE_IFACE, name);
      };
      const reads = [];
      for (const n of unitProps) reads.push(getUnitProp(n));
      for (const n of serviceProps) reads.push(get(SERVICE_IFACE, n));
      values = await Promise.all(reads);
    }

    const out = {
      unit: identity.unit,
      loadState: values[0], activeState: values[1], subState: values[2],
      invocationId: values[3], controlGroup: values[4], mainPID: toJsonSafe(values[5]),
      id: values[6],
      result: values[7], execMainCode: toJsonSafe(values[8]),
      execMainStatus: toJsonSafe(values[9]),
      execMainStartTimestampMonotonic: toJsonSafe(values[10]),
      execMainExitTimestampMonotonic: toJsonSafe(values[11]),
      missing,
    };
    return out;
  }

  async stopUnit(identity, signal, options = {}) {
    if (!identity || typeof identity.unit !== 'string') {
      const e = new Error('systemd-dbus: stopUnit requires identity.unit');
      e.code = 'IDENTITY_INVALID';
      e.dispatchState = 'not_sent';
      throw e;
    }
    const guard = this._preDispatchGuard(signal, options);
    if (guard) throw guard;
    noteBusCall(MGR_IFACE, 'StopUnit');
    let job;
    try {
      job = await withTimeout(this.mgr.StopUnit(identity.unit, 'replace'), this.timeoutMs, 'StopUnit');
    } catch (e) {
      if (e && e.dispatchState === undefined) e.dispatchState = 'uncertain';
      throw e;
    }
    return { jobObjectPath: String(job) };
  }

  /** R08：公共发送前门禁：settled/signal/单调期限。未通过返回错误（dispatchState='not_sent'）。 */
  _preDispatchGuard(signal, options) {
    if (signal && signal.aborted) {
      const e = new Error('systemd-dbus: aborted before dispatch');
      e.code = 'ABORTED';
      e.dispatchState = 'not_sent';
      return e;
    }
    const deadline = options && options.deadlineMonotonicMs;
    if (Number.isFinite(deadline) && typeof performance !== 'undefined' && performance.now() >= deadline) {
      const e = new Error('systemd-dbus: deadline exceeded before dispatch');
      e.code = 'TIMEOUT';
      e.dispatchState = 'not_sent';
      return e;
    }
    return null;
  }

  /**
   * ResetFailedUnit(unit)：清除 unit 的 failed 态（D-① 机制 A）。
   * 仅清除失败态，不删 unit 记录/收据/journal——与 systemctl reset-failed 等价。
   * Manager.ResetFailedUnit 返回空（无 job）；成功即表示失败态已清除。
   */
  async resetFailedUnit(identity) {
    if (!identity || typeof identity.unit !== 'string') {
      const e = new Error('systemd-dbus: resetFailedUnit requires identity.unit');
      e.code = 'IDENTITY_INVALID';
      throw e;
    }
    noteBusCall(MGR_IFACE, 'ResetFailedUnit');
    await withTimeout(
      this.mgr.ResetFailedUnit(identity.unit),
      this.timeoutMs,
      'ResetFailedUnit',
    );
    return { reset: 'done' };
  }

  /**
   * 订阅 JobRemoved，按 unit 过滤；返回取消函数。
   *
   * 监听器阈值修正（D 批主审裁定）：`this.mgr` 是 dbus-next 的 ProxyInterface
   * （EventEmitter，默认 maxListeners=10）。并发 16 时活跃订阅峰值 16 → 误报
   * MaxListenersExceededWarning。此处按真实并发上限抬升阈值；订阅本身仍是
   * `on`/`removeListener` 严格配对，**不改变回收语义**。
   */
  subscribe(identity, onEvent) {
    if (!identity || typeof identity.unit !== 'string' || typeof onEvent !== 'function') {
      const e = new Error('systemd-dbus: subscribe requires identity.unit and onEvent');
      e.code = 'IDENTITY_INVALID';
      throw e;
    }
    if (typeof this.mgr.setMaxListeners === 'function'
      && this.mgr.getMaxListeners() !== JOB_REMOVED_MAX_LISTENERS) {
      this.mgr.setMaxListeners(JOB_REMOVED_MAX_LISTENERS);
    }
    const handler = (jobId, jobPath, unit, result) => {
      if (unit === identity.unit) {
        onEvent({ type: 'JobRemoved', jobId, jobPath, unit, result });
      }
    };
    this.mgr.on('JobRemoved', handler);
    return () => {
      try {
        this.mgr.removeListener('JobRemoved', handler);
      } catch {
        /* 幂等清理 */
      }
    };
  }
}

/**
 * 创建适配器。
 * @param {object} [options]
 * @param {object} [options.dbus]  dbus-next 模块实例（测试可注入替身；缺省用本模块顶部实例）
 * @param {number} [options.timeoutMs]
 * @returns {{ connectFactory: Function, SystemdManager: Function, escapeUnitName: Function, unitObjectPath: Function }}
 */
function createDbusAdapter(options = {}) {
  const dbus = options.dbus || dbusNext;
  const timeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : 3000;

  async function connectFactory() {
    const bus = dbus.systemBus();
    const origDisconnect = (bus && typeof bus.disconnect === 'function') ? bus.disconnect.bind(bus) : null;
    // dbus-next 的 bus.disconnect() 仅调用 stream.end() 做半关闭，对端未及时回 FIN 时
    // 半开 Socket（readable:true, destroyed:false）会拖住 Node 事件循环导致测试/退出挂起。
    const cleanDisconnect = () => {
      try { if (origDisconnect) origDisconnect(); } catch { /* ignore */ }
      const stream = bus && bus._connection && bus._connection.stream;
      if (stream) {
        try { if (typeof stream.destroy === 'function') stream.destroy(); } catch { /* ignore */ }
        try { if (typeof stream.unref === 'function') stream.unref(); } catch { /* ignore */ }
      }
    };
    let exportedBus = bus;
    if (origDisconnect) {
      try {
        bus.disconnect = cleanDisconnect;
      } catch {
        exportedBus = { disconnect: cleanDisconnect };
      }
    }
    try {
      const obj = await bus.getProxyObject(DBUS_NAME, DBUS_PATH);
      const mgr = obj.getInterface(MGR_IFACE);
      const props = obj.getInterface(PROPS_IFACE);
      // 监听器阈值预置：Manager ProxyInterface 供 JobRemoved 订阅复用（见 subscribe 注释）
      if (typeof mgr.setMaxListeners === 'function') {
        mgr.setMaxListeners(JOB_REMOVED_MAX_LISTENERS);
      }
      const manager = new SystemdManager({ bus, obj, mgr, props, timeoutMs });
      return { bus: exportedBus, manager, obj };
    } catch (err) {
      cleanDisconnect();
      throw err;
    }
  }

  return { connectFactory, SystemdManager, escapeUnitName, unitObjectPath };
}

/**
 * 一步接线：createSystemdClient({ connectFactory: 真实 adapter }).
 * 返回与 runtime/tasks/systemd.js 相同的客户端对象。
 */
function createDbusSystemdClient(options = {}) {
  // eslint-disable-next-line global-require
  const { createSystemdClient } = require('./systemd.js');
  const adapter = createDbusAdapter(options);
  return createSystemdClient({ ...options, connectFactory: adapter.connectFactory });
}

module.exports = {
  createDbusAdapter,
  createDbusSystemdClient,
  SystemdManager,
  escapeUnitName,
  unitObjectPath,
  DBUS_NAME,
  DBUS_PATH,
  MGR_IFACE,
  UNIT_IFACE,
  SERVICE_IFACE,
  PROPS_IFACE,
  // D 批 §3.2：D-Bus 真实总线请求计数（只读内省）
  getDbusCallStats,
  resetDbusCallStats,
  setDbusCounterEnabled,
  JOB_REMOVED_MAX_LISTENERS,
};
