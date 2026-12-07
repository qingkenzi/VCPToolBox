'use strict';
/**
 * VCPToolkit.js — Stage1 框架入口（隔离副本中的重构版）
 *
 * 目标：模块加载零副作用（不 require 旧的 Kernel/state-store / Kernel/process-tree，
 * 不会在 require 时触发 handle 文件读写或进程扫描）。
 * 八个工具执行器全部惰性 require：只有在对应工具被 route 且真正执行时才 `require`。
 * ReadFile 路径不触碰旧 state-store（其构造副作用见 Kernel/state-store.js 的 _rehydrate）。
 *
 * 生命周期（返修 R3）：模块实例内只持有一个运行实例与一个初始过程，不在每次 initialize
 * 重建；初次无显式 init 的工具调用可惰性初始化，并发首次调用共享它；初次配置固化，重复
 * initialize 不热更配置。shutdown 请求即封闭入口（含从未初始化），processToolCall/
 * initialize 不会自动复活。初始化失败让 processToolCall 返回标准错误 wrapper，不 reject。
 * 返修 R5：仅当进入旧 Shell 兼容路径才在 shutdown 时惰性清理进程追踪，幂等。
 *
 * 对外保持旧签名：initialize(config) / processToolCall(args, context) / shutdown()。
 *
 * E-10 修复（宿主热重载自愈）：宿主 PluginManager 的重载语义是「shutdown 旧实例 →
 * 重新 require(scriptPath) → 重新 initialize」。因 Node 的 require 缓存，第二步会拿回
 * 同一实例，而本模块 shutdown 后 initState 单向封闭，导致 initialize 抛 RUNTIME_CLOSED，
 * 同一进程内永久失效（实测：同 PID 内第二次 plugin discovery 即触发）。
 * 处置：shutdown 完成后清理本模块自身的 require 缓存，使宿主的「重新 require」真正得到
 * 全新实例（模块级状态随之归零）。**不改变 closed 的单向语义**——旧实例引用仍旧 closed、
 * 不复活；只是不再把它继续作为后代的缓存来源。宿主侧零改动。
 */

const path = require('node:path');
const crypto = require('node:crypto');
const { createRuntime } = require('./runtime/runtime.js');
const { createRegistry } = require('./runtime/registry.js');
const { createReadFileAdapter } = require('./runtime/adapters/readFile.js');
const { createShellAdapters } = require('./runtime/adapters/shell.js');
const { createSearchAdapter } = require('./runtime/adapters/search.js');
const { createWriteFileAdapter } = require('./runtime/adapters/writeFile.js');
const { createEditFileAdapter } = require('./runtime/adapters/editFile.js');
const { normalizeCode, createFailureResult, toHostResult } = require('./runtime/result.js');
const { createSessionState } = require('./runtime/session-state.js');
const { attachHostProjection } = require('./runtime/ai-projection.js');

const PLUGIN_DIR = __dirname;
// 实例级生命周期状态与 Shell 能力门收敛在 createToolkitInstance() 闭包内；
// 模块顶层默认导出委托给 defaultInstance（开启 clearRequireCacheOnShutdown 保持 VCP 热重载行为）。

/** 统一的“Shell 不可用”结构化结果（门关/失效后端共用，避免两处文案漂移）。 */
function gatedShellResult(message) {
  // DR-06：Agent 必须能据此判断“停止自动动作、不要再试”，而不是只能看到一个泛化的依赖错误。
  // 保留脱敏的受控原因码 + 明确的 nextAction（needs_operator），不让模型猜。
  const reason = message || 'Shell backend unavailable.';
  const fileToolsNote = 'ReadFile/WriteFile/EditFile/Search are unaffected.';
  return {
    protocolVersion: 1,
    status: 'error',
    output: `[SHELL UNAVAILABLE] ${reason}`,
    data: {
      shellUnavailable: true,
      reasonCode: 'SHELL_BACKEND_UNAVAILABLE',
      reason,
      nextAction: {
        kind: 'needs_operator',
        tool: null,
        args: null,
        resubmitAllowed: false,
        hint: `Shell 能力不可用（${reason}）。不要原样重试 Shell 调用；停止自动动作，修好后端或改用文件工具。${fileToolsNote}`,
      },
    },
    error: { code: 'DEPENDENCY_UNAVAILABLE', message: reason, retryable: false },
    // DR-06：这是终端能力不可用，不是“未完成的运行中任务”；但也不能假装成功。
    meta: { complete: true },
  };
}





/**
 * C 批组合根：由 config.taskController 构建真实 task controller（默认 OFF）。
 *  - enabled !== true → 返回 null，旧路径不变（生产默认，须主审另行放行）。
 *  - enabled === true 但缺必填项 → 直接抛错，初始化进入 failed 并保持（不静默降级回旧路径）。
 * 部署必填：dataDir / installId / helperPath / helperReceiptDir；
 * 可选：unitPrefix（默认 'vcp-task-'；测试注入 vcp-g0- 仅限 §0.3 授权）、cursorSecret、ids、policy。
 */
/**
 * 解析会话预算（`budget.*` 扁平键）→ runtime 的 `config.limits` 形态。
 *
 * 主审 2026-10-03 裁定 A：把 ReadFile 的「单页上限」从框架硬编码 50KB
 * 对齐到**模型窗口预算**（实测：50KB 只有模型容量的 1/3~1/16）。
 *
 * 宿主机制：插件 manifest 的 `configSchema` 声明了哪些键，宿主就把哪些键
 * （来自插件 config.env，全局 process.env 兜底）传进来——**无需改 VCPToolBox**。
 *
 * 纪律：
 *  - 缺省/非法一律**回落框架默认**（50KB/2000 行），**不报错、不阻塞启动**
 *    （与「预算不阻塞业务」一致）；即未配置时行为与改动前**逐字一致**。
 *  - 接受纯数字字节，或带单位 "287KB"/"1MB"（大小写不敏感）。
 *  - 硬上限防配置写错把上下文炸了。
 *
 * 预算来源可观测（主审裁定，stage3）：返回值附 `budgetSource`
 *   'config'  至少一项来自配置且未被硬顶截断（正常态，config.env 生效）；
 *   'clamped' 配置值超硬顶被截断（配置写错，框架兜底）；
 *   'default' 配置缺失/非法，两项均回落框架默认（50KB/2000 行）——
 *             **静默态最危险**：一旦发生，大文件 pagesNeeded 会翻数倍且无任何信号。
 * ensureInitialized 据此在启动期打一次性告警，防配置丢失被无声吞掉。
 */
const BUDGET_DEFAULT = Object.freeze({ maxBytes: 50 * 1024, maxLines: 2000 });
const BUDGET_CAP_BYTES = 2 * 1024 * 1024; // 2MB 硬顶
const BUDGET_CAP_LINES = 100000;           // 10 万行硬顶

/** 解析 "287KB"/"1MB"/"51200" → 字节数；无法解析返回 null。 */
function parseByteSize(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : null;
  if (typeof raw !== 'string') return null;
  const m = raw.trim().match(/^(\d+(?:\.\d+)?)\s*(B|KB|MB|GB)?$/i);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const unit = (m[2] || 'B').toUpperCase();
  const mult = unit === 'GB' ? 1024 ** 3 : unit === 'MB' ? 1024 ** 2 : unit === 'KB' ? 1024 : 1;
  // R04：换算并 floor 后若小于 1 即非法（如 "0.5B"），不得变成有效的 0 预算。
  const floored = Math.floor(n * mult);
  return floored >= 1 ? floored : null;
}

/** 解析行数（纯十进制正整数）；无法解析返回 null。 */
function parseLineCount(raw) {
  const n = typeof raw === 'number' ? raw : (typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw) : NaN);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * 从 config 中提取 `budget.*` 扁平键，产出 `{ budget: {maxBytes, maxLines} }`。
 * 返回值直接作为 `createRuntime({ config: { ...snapshot, limits } })` 的 `limits`。
 */
function buildBudgetLimits(config) {
  const flat = {};
  if (config && typeof config === 'object') {
    for (const key of Object.keys(config)) {
      if (key.startsWith('budget.')) flat[key.slice('budget.'.length)] = config[key];
    }
  }
  const nested = (config && config.budget && typeof config.budget === 'object') ? config.budget : {};
  const b = { ...nested, ...flat };

  const bytes = parseByteSize(b.maxBytes);
  const lines = parseLineCount(b.maxLines);
  const maxBytes = Math.min(bytes ?? BUDGET_DEFAULT.maxBytes, BUDGET_CAP_BYTES);
  const maxLines = Math.min(lines ?? BUDGET_DEFAULT.maxLines, BUDGET_CAP_LINES);
  // 来源归因（不改预算数值，仅附可观测标签）：
  //  - clamped：任一配置值超硬顶被截断（配置写错）；
  //  - default：两项都未从配置解析出（缺失/非法）→ 静默回落，最需要告警；
  //  - config ：至少一项来自配置且未截断。
  let budgetSource = 'config';
  if ((bytes !== null && bytes > BUDGET_CAP_BYTES) || (lines !== null && lines > BUDGET_CAP_LINES)) {
    budgetSource = 'clamped';
  } else if (bytes === null && lines === null) {
    budgetSource = 'default';
  }
  return { budget: { maxBytes, maxLines }, budgetSource };
}

function createConfiguredTaskController(config) {
  // 宿主形态兼容：configSchema 扁平键（taskController.*，来自插件 config.env）与
  // 嵌套对象并容，扁平键优先（宿主实际只会给出扁平键）；enabled 必须为真布尔 true。
  const flat = {};
  if (config && typeof config === 'object') {
    for (const key of Object.keys(config)) {
      if (key.startsWith('taskController.')) flat[key.slice('taskController.'.length)] = config[key];
    }
  }
  const nested = (config && config.taskController && typeof config.taskController === 'object')
    ? config.taskController : {};
  const tc = { ...nested, ...flat };
  if (tc.enabled !== true) return null;
  // R01 步骤 3：**先完成全部配置校验（纯）**，再构造任何依赖。
  // 之前把 req() 与路径解析散在构造流程中，且构造阶段就 mkdirSync(receiptDir)，
  // 导致：配置缺项时可能已产生物理副作用；且配置错误与依赖构造错误难以分离。
  const req = (key) => {
    const v = tc[key];
    if (typeof v !== 'string' || v.length === 0) {
      throw new Error(`taskController.${key} is required when taskController.enabled is true.`);
    }
    return v;
  };
  const unitPrefix = (typeof tc.unitPrefix === 'string' && tc.unitPrefix) ? tc.unitPrefix : 'vcp-task-';
  // 插件相对路径 → 绝对（systemd 规格要求绝对路径；config.env 里可写相对，便于随插件部署迁移）
  const resolveP = (v) => (path.isAbsolute(v) ? v : path.resolve(PLUGIN_DIR, v));
  const policy = {
    unitPrefix,
    installId: req('installId'),
    helperPath: resolveP(req('helperPath')),
    helperReceiptDir: resolveP(req('helperReceiptDir')),
    ...(tc.policy && typeof tc.policy === 'object' ? tc.policy : {}),
  };
  // B-4（2026-10-10）：资源闸门可由 config.env 调整（无需改码）；数字型字符串转 number，
  // 非法值**留给 spec.js 按各自规则拒收**（此处不做宽忍转换）。
  for (const k of ['memoryMaxBytes', 'memorySwapMaxBytes', 'cpuPercent', 'tasksMax', 'stopGraceMs', 'runtimeLimitMs', 'slice', 'extraPath', 'retentionDays', 'requestRetentionDays', 'expirySweepIntervalMs']) {
    const v = tc[k];
    if (v === undefined || v === null || v === '') continue;
    if (k === 'slice' || k === 'extraPath') { policy[k] = v; continue; }
    const n = Number(v);
    policy[k] = Number.isFinite(n) ? n : v; // 非数字原样传入，由下游或 spec.js 校验/拒绝
  }
  // P0（Shell 输出窗口对齐 budget.maxBytes）：当宿主显式配置了更紧的 budget.maxBytes
  // （如 VCP 5600B 对齐 6000 字符汇总线、DSH 7400B 对齐 8192 裁剪线）且未显式覆盖
  // policy.readMaxBytes 时，自动收敛 Shell 单窗字节上限并关闭字节尾余宽容，防止外层腰斩。
  if (policy.readMaxBytes === undefined) {
    const flatBudget = (config && typeof config === 'object') ? config['budget.maxBytes'] : undefined;
    const nestedBudget = (config && config.budget && typeof config.budget === 'object') ? config.budget.maxBytes : undefined;
    const configuredBytes = parseByteSize(flatBudget !== undefined ? flatBudget : nestedBudget);
    if (configuredBytes !== null && configuredBytes >= 1024 && configuredBytes < 12288) {
      policy.readMaxBytes = configuredBytes;
      if (policy.readTailSlackBytes === undefined) policy.readTailSlackBytes = 0;
    }
  }
  const dataDir = resolveP(req('dataDir'));
  const cursorSecret = (typeof tc.cursorSecret === 'string' && tc.cursorSecret) ? tc.cursorSecret : undefined;
  if (cursorSecret) policy.cursorSecret = cursorSecret;

  // ── 配置校验全部通过后才 require/构造依赖 ──
  const { createTaskStore } = require(path.join(PLUGIN_DIR, 'runtime', 'tasks', 'store.js'));
  const { createDbusSystemdClient } = require(path.join(PLUGIN_DIR, 'runtime', 'tasks', 'systemd-dbus.js'));
  const { createJournalReader, createHelperBackend } = require(path.join(PLUGIN_DIR, 'runtime', 'tasks', 'journal.js'));
  const { createTaskController } = require(path.join(PLUGIN_DIR, 'runtime', 'tasks', 'controller.js'));
  // 回执目录的创建从构造阶段移入 Shell 服务 initialize 阶段：构造保持无物理副作用
  // （dataDir 由 store 在 open 时自建 0700）。
  // helperPath 同时供 store 的常驻 lock 子进程与 receipt/journal 使用，避免锁与收据
  // 落在两个不同二进制上（配置自定义 helperPath 时尤为重要）。
  const store = createTaskStore({ dataDir, installId: policy.installId, helperPath: policy.helperPath });
  const client = createDbusSystemdClient(); // 构造不连；connect 在 controller.initialize
  // cursorSecret 必须**同时**注入 reader（解码）与 controller（policy，铸造）。
  // 原实现只给 reader：一旦配置了 secret，controller 仍用默认 secret 铸锚点，
  // reader 用注入 secret 解 —— 必然 INVALID_CURSOR，导致续读永远重头（n 爆炸）。
  // 默认拉满 C helper 上限 1024 条/批，减少 256 批截断触发 remainingLowerBound 局部余量。
  const helperLimit = 1024;
  const reader = createJournalReader({
    backend: createHelperBackend({ helperPath: policy.helperPath, limit: helperLimit, timeoutMs: 15000 }),
    ...(cursorSecret ? { cursorSecret } : {}),
  });
  const controller = createTaskController({
    store, client, reader, policy,
    ...(tc.ids && typeof tc.ids === 'object' ? { ids: tc.ids } : {}),
  });
  Object.defineProperty(controller, '_preflightTargets', {
    value: Object.freeze({
      dataDir,
      helperReceiptDir: policy.helperReceiptDir,
      helperPath: policy.helperPath,
    }),
    enumerable: false,
  });
  return controller;
}

function createToolkitInstance(options = {}) {
  const clearRequireCacheOnShutdown = Boolean(options && options.clearRequireCacheOnShutdown === true);
  const sessionState = createSessionState();

  // ── 实例级生命周期 ──
  let runtime = null;          // 唯一实例（首次创建后不再重建）
  let initPromise = null;      // 共享初始过程
  let configSnapshot = null;   // 首次初始化固化配置
  let initState = 'new';       // new | initializing | ready | failed | closed
  let initFailure = null;      // 初始化失败的原始错误对象（E-8：供兜底按 e.code 细分归因）
  let shutdownPromise = null;  // 共享关闭过程（并发 shutdown 等同一过程）
  let taskController = null;   // C 批组合：config.taskController.enabled===true 才创建

  // ── Shell 能力门（确定性降级：二态 deterministic | gated）──
  let shellGateMode = 'deterministic';
  let shellGateReason = '';

  /** 关闭 Shell 门：结构化不可用（绝不静默回退到旧路径）。 */
  function closeShellGate(reason) {
    shellGateMode = 'gated';
    shellGateReason = reason;
  }

  /** Shell 能力门快照（诊断/验收用；不进协议结果体，避免占用 Agent 上下文）。 */
  function shellGateSnapshot() {
    return { open: shellGateMode !== 'gated', mode: shellGateMode, reason: shellGateReason };
  }

  /** 闭门 adapter：与 Shell 三入口同形（resultKind='protocol-v1'），返回结构化不可用。 */
  function buildGatedShellEntry() {
    return {
      resultKind: 'protocol-v1',
      decode: (raw) => (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {},
      async execute() {
        // R01 步骤 5：执行时读取当前门态，绝不穿透到已失效后端。
        return gatedShellResult(shellGateReason || 'Shell backend unavailable.');
      },
    };
  }

  /** 给真实 controller 的 Shell entry 包一层执行时门态检查（R01 步骤 5）。 */
  function withShellGateCheck(entry) {
    return {
      resultKind: entry.resultKind || 'protocol-v1',
      decode: entry.decode,
      async execute(decoded, context, services) {
        if (shellGateMode === 'gated') return gatedShellResult(shellGateReason);
        return entry.execute(decoded, context, services);
      },
    };
  }

  function buildShellEntries(controller) {
    if (controller && shellGateMode !== 'gated') {
      const shell = createShellAdapters(controller, {
        issueHandleAlias: sessionState.issueHandleAlias,
        resolveHandleAlias: sessionState.resolveHandleAlias,
      });
      return { ShellRun: shell.ShellRun, ShellAwait: shell.ShellAwait, ShellKill: shell.ShellKill, ShellList: shell.ShellList };
    }
    const gated = buildGatedShellEntry();
    return { ShellRun: gated, ShellAwait: gated, ShellKill: gated, ShellList: gated };
  }

  function buildRegistry(controller) {
    const entries = {
      ...createReadFileAdapter(
        (args, ctx) => require(path.join(PLUGIN_DIR, 'tools', 'ReadFile.js')).readExecute(args, ctx)),
      ...createWriteFileAdapter(
        (args, ctx) => require(path.join(PLUGIN_DIR, 'tools', 'WriteFile.js')).writeExecute(args, ctx)),
      ...createEditFileAdapter(
        (args, ctx) => require(path.join(PLUGIN_DIR, 'tools', 'EditFile.js')).editExecute(args, ctx)),
      ...createSearchAdapter(
        (args, ctx) => require(path.join(PLUGIN_DIR, 'tools', 'Search.js')).searchExecute(args, ctx)),
    };
    if (controller) {
      const shell = (shellGateMode !== 'gated')
        ? createShellAdapters(controller, {
          issueHandleAlias: sessionState.issueHandleAlias,
          resolveHandleAlias: sessionState.resolveHandleAlias,
        })
        : buildShellEntries(null);
      entries.ShellRun = withShellGateCheck(shell.ShellRun);
      entries.ShellAwait = withShellGateCheck(shell.ShellAwait);
      entries.ShellKill = withShellGateCheck(shell.ShellKill);
      entries.ShellList = withShellGateCheck(shell.ShellList);
    } else {
      const shell = buildShellEntries(null);
      entries.ShellRun = shell.ShellRun;
      entries.ShellAwait = shell.ShellAwait;
      entries.ShellKill = shell.ShellKill;
      entries.ShellList = shell.ShellList;
    }
    return createRegistry(entries);
  }

function buildServices(controller) {
  const services = {
    shutdown: async () => {
      if (taskController) {
        const c = taskController;
        taskController = null;
        await c.shutdown(); // 控制器收尾：不杀任务；关闭错误如实上抛（§11）
      }
    },
  };
  if (controller) {
    // 确定性降级（下沉物理细节）：controller（仅 Shell 后端）初始化失败**不得**把
    // 整个 runtime 拖入 failed。若让它 reject，runtime 会 FAILED，连 ReadFile/Search
    // 也返回 INTERNAL_ERROR。处置：捕获其失败并 resolve，让 runtime 进入 READY；
    // 彼时 Shell 三入口自身已各自捕获 ensureReady 失败并返回结构化 error，
    // 其余四工具完全不受影响。
    services.initialize = async () => {
      try {
        if (controller && controller._preflightTargets) {
          const { preflightShellEnv } = require(path.join(PLUGIN_DIR, 'Kernel', 'native-preflight.js'));
          const envCheck = preflightShellEnv(controller._preflightTargets);
          if (!envCheck.ok) {
            const summary = envCheck.issues.map((i) => i.message).join(' | ');
            console.error(`[VCPToolkit] Shell preflight failed: ${summary}`);
            throw Object.assign(new Error(summary), { code: 'DEPENDENCY_UNAVAILABLE' });
          }
        }
        return await controller.initialize();
      } catch (e) {
        const raw = (e && e.message) ? String(e.message) : 'controller initialize failed';
        closeShellGate(
          `Shell backend unavailable: ${raw.replace(/\.*\s*$/, '')}. ` +
          `ReadFile/WriteFile/EditFile/Search are unaffected.`
        );
        // 不重新抛出：保持 runtime READY，Shell 不可用性由各 Shell 调用的结构化错误承载。
        return { degraded: true, shellUnavailable: true, reason: shellGateReason };
      }
    };
    services.beginShutdown = () => controller.beginShutdown();
  }
  return services;
}

// 惰性建立唯一实例。并发首调共享同一 initPromise。
// 失败保持：保存失败态与原始失败 Promise，不置 runtime=null、不重置 initPromise。
function ensureInitialized(config) {
  if (initPromise) return initPromise; // 进行中/已成功/已失败 → 共享同一结果
  initState = 'initializing';
  configSnapshot = configSnapshot || config || {};
  let rt;
  try {
    // ── 确定性预检（P0）：先判原生能力，再决定 Shell 后端门态 ──
    // 注意：预检**不**进入全局 failed，而是关闭 Shell 门，让其余四工具照常服务
    // （下沉物理细节，上浮场景感知）。
    // 探测**完整原生闭包**：新后端只剩 better-sqlite3（store worker 的 SQLite 引擎）
    // 这一颗绑定 Node ABI 的 .node；独占锁已改由 native helper 的 lock 子命令承担，
    // 不再引入 fs-ext/node-gyp 冷安装依赖。
    // 归因分类（本次修复）：不再用 describeFailures 拼“依赖加载失败”一句话——
    // 那会把“解释器/ABI 不匹配”误报成“依赖坏了”，诱导运维在本机跑 `npm rebuild`，
    // 而本机若不在构建该二进制的 Node 下执行，rebuild 反而会覆写正确的二进制、破坏宿主。
    // describeNativeFailure 按被测 .node 的**真实错误文本**分类，首句直陈根因，并给出安全补救。
    const { preflightNative, describeNativeFailure } = require(path.join(PLUGIN_DIR, 'Kernel', 'native-preflight.js'));
    let pre = { ok: false, failures: [{ name: 'preflight', code: 'PROBE_FAILED', rawMessage: 'native preflight threw' }] };
    try {
      pre = preflightNative(['better-sqlite3']);
    } catch (probeErr) {
      // 预检自身异常也不得把整个插件拖入 failed：视作 Shell 能力不可用。
      pre = {
        ok: false,
        failures: [{ name: 'preflight', code: 'PROBE_FAILED', rawMessage: (probeErr && probeErr.message) ? probeErr.message : String(probeErr) }],
      };
    }

    // C 批组合：deterministic 默认 = 真任务管家（enabled=true）。
    // 预检失败时不再构建 controller（buildRegistry 走门态入口）。
    // R01：**Shell 专属配置/装配异常必须纳入 Shell 能力门**——捕获后 taskController=null
    // 且门关闭，但仍继续建立四个文件工具的 runtime；绝不因 Shell 装配失败把整个插件封死。
    // 也绝不静默切 legacy。
    if (pre.ok) {
      try {
        taskController = createConfiguredTaskController(configSnapshot);
      } catch (cfgErr) {
        taskController = null;
        closeShellGate(
          `Shell backend unavailable: ${(cfgErr && cfgErr.message) ? cfgErr.message : 'task controller assembly failed'}. ` +
          `ReadFile/WriteFile/EditFile/Search are unaffected.`
        );
      }
    } else {
      taskController = null;
    }

    if (!pre.ok) {
      // 确定性降级（移除 B）：preflight 失败 = 一律关闭 Shell 门，结构化不可用。
      // 不提供 legacy 逃生门——ABI/解释器不匹配是**部署错误**，正确修法是用构建该二进制的
      // 同一 Node 运行（见 describeNativeFailure 的可行动指引），而非降级到非确定性后端。
      closeShellGate(
        `Shell backend unavailable. Cause: ${describeNativeFailure(pre.failures)} ` +
        `ReadFile/WriteFile/EditFile/Search are unaffected.`
      );
    } else if (!taskController) {
      // 原生可用，但确定性任务后端未启动。两种原因：
      //   (a) taskController.enabled!==true（未启用）；
      //   (b) 已启用但装配抛错（上面已 closeShellGate）。
      const shellAssemblyFailed = (shellGateMode === 'gated');
      if (!shellAssemblyFailed) {
        closeShellGate(
          'Shell backend disabled: deterministic task backend is off. ' +
          'Enable taskController.enabled=true. ReadFile/WriteFile/EditFile/Search are unaffected.'
        );
      }
    }
    const services = buildServices(taskController);
    // 预算接线（主审裁定 A）：把 budget.* 解析成 config.limits 交给 runtime → 注入 context.limits
    // → adapter 转发 ctx.budget → tools/ReadFile.js 消费。未配置时等于框架默认，行为不变。
    const limits = buildBudgetLimits(configSnapshot);
    // 预算来源可观测（stage3）：静默回落到 50KB/2000 行会让大文件 pagesNeeded 翻数倍而
    // 无任何信号。配置非 config 时打一次性启动告警（只告警，不阻断、不改预算数值）。
    if (limits.budgetSource !== 'config') {
      console.error(`[VCPToolkit] WARNING: session read budget source=${limits.budgetSource} ` +
        `(effective ${limits.budget.maxBytes}B/${limits.budget.maxLines} lines). ` +
        `Check budget.maxBytes/budget.maxLines in config.env; falling back to frame default ` +
        `(${BUDGET_DEFAULT.maxBytes}B/${BUDGET_DEFAULT.maxLines} lines) makes large-file reads ` +
        `far more expensive.`);
    }
    const runtimeConfig = { ...configSnapshot, limits };
    // W2：启动期回收孤儿临时文件（publishFile 在 link 成功后、unlink 前崩溃会永久残留
    // `.name.vcp-tmp-<pid>-<hex>`）。**非阻塞、非致命、有界**：在后台扫内核工作目录树，
    // 仅删“属主进程已死或超龄”的临时名（详见 atomic-write.sweepOrphanTempFiles）。
    // 设 VCP_TOOLKIT_NO_TMP_SWEEP=1 可关闭（调试/无写权限目录）。
    if (process.env.VCP_TOOLKIT_NO_TMP_SWEEP !== '1') {
      const { sweepOrphanTempFiles } = require(path.join(PLUGIN_DIR, 'Kernel', 'atomic-write.js'));
      const sweepRoot = (require(path.join(PLUGIN_DIR, 'Kernel', 'path-utils.js')).DEFAULT_CWD) || PLUGIN_DIR;
      // 不入 initPromise：清扫不得拖慢/阻断启动；失败仅告警（仅失败路径写 console.error）。
      (async () => {
        try {
          await sweepOrphanTempFiles(sweepRoot, { maxDepth: 8 });
        } catch (e) {
          console.error(`[VCPToolkit] WARNING: orphan temp sweep failed: ${e && e.message ? e.message : e}`);
        }
      })();
    }
    rt = createRuntime({ registry: buildRegistry(taskController), services, config: runtimeConfig });
  } catch (ctorErr) {
    // 构造同步抛错：锁定 failed；没有实例可清理
    initState = 'failed';
    initFailure = ctorErr; // E-8：留存原始错误供兜底归因
    initPromise = Promise.reject(ctorErr);
    initPromise.catch(() => {}); // 防未处理 rejection
    return initPromise;
  }
  runtime = rt;
  const p = rt.initialize();
  initPromise = p.then(
    () => { if (initState !== 'closed') initState = 'ready'; return rt; },
    (e) => {
      // 失败保持：保留 runtime 引用供 shutdown 清理；保留 rejected initPromise 阻止隐式重试
      if (initState !== 'closed') { initState = 'failed'; initFailure = e; } // E-8：留存原始错误
      throw e;
    }
  );
  initPromise.catch(() => {}); // 防未处理 rejection（调用方仍可 await 到 rejection）
  return initPromise;
}

async function initialize(config = {}) {
  if (initState === 'closed') {
    throw Object.assign(new Error('VCPToolKit is closed.'), { code: 'RUNTIME_CLOSED' });
  }
  // 已就绪：不隐式热更配置
  if (initState === 'ready' && runtime) return runtime;
  // 已失败：保持失败，不重建、不热更配置
  if (initState === 'failed') return ensureInitialized(configSnapshot); // 返回原 rejected Promise
  return ensureInitialized(config);
}

// E-8：初始化失败的标准错误 wrapper（R04）。
// 归因走 normalizeCode 单一入口（I2 唯一事实源），不在此硬编码 INTERNAL_ERROR。
// R04：失败也返回带 invocationId 的 protocol-v1（result 不为 null），入口与 runtime 复用同一构造。
function buildEntryFailure(invocationId, tool, code, message) {
  const internal = createFailureResult({ tool, invocationId, code, message });
  return toHostResult(internal);
}

function initFailureResult(invocationId, tool) {
  const code = normalizeCode(initFailure && initFailure.code);
  const message = code === 'DEPENDENCY_UNAVAILABLE'
    ? 'A required dependency is unavailable.'
    : 'The tool operation failed unexpectedly.';
  return buildEntryFailure(invocationId, tool, code, message);
}

async function processToolCall(args = {}, context = {}) {
  const invocationId = crypto.randomUUID();
  const tool = (args && typeof args === 'object' && !Array.isArray(args) && typeof args.tool === 'string')
    ? args.tool : undefined;
  const isHostDirectCall = Boolean(
    context && typeof context === 'object' &&
    typeof context.pluginName === 'string' && context.pluginName.trim()
  );
  const scopeKey = isHostDirectCall
    ? ((typeof context.sessionKey === 'string' && context.sessionKey.trim())
      || `ip:${(typeof context.requestIp === 'string' && context.requestIp.trim()) || 'local'}`)
    : null;
  const maidName = (args && typeof args === 'object' && !Array.isArray(args) && typeof args.maid === 'string' && args.maid.trim())
    ? args.maid.trim()
    : undefined;
  // 会话 cwd：隐式哈希账本与投影的路径归一化必须使用同一个基准（否则相对路径的
  // batch 项在投影里对不上账本，unpinned 标记会漏报）。提前计算供两处共用。
  const effectiveCwd = (context && typeof context.cwd === 'string' && context.cwd.trim())
    ? context.cwd.trim()
    : (configSnapshot && typeof configSnapshot.cwd === 'string' && configSnapshot.cwd.trim()
      ? configSnapshot.cwd.trim()
      : undefined);
  const finalizeHostResult = (hostResult, hashMeta) => (
    isHostDirectCall ? attachHostProjection(hostResult, { hashMeta, maidName, sessionState, cwd: effectiveCwd }) : hostResult
  );

  // R08：入口时刻捕获单调期限（若宿主未提供）。不能等 initialize 后重给 120s。
  if (context && typeof context === 'object' && !Number.isFinite(context.deadlineMonotonicMs)) {
    context = { ...context, deadlineMonotonicMs: performance.now() + 120000 };
  }
  if (initState === 'closed') {
    return finalizeHostResult(buildEntryFailure(invocationId, tool, 'RUNTIME_CLOSED', 'VCPToolKit is closed.'));
  }
  // 失败保持：不重建、不重试、不执行失败实例
  if (initState === 'failed') {
    return finalizeHostResult(initFailureResult(invocationId, tool));
  }
  if (initState !== 'ready') {
    // 等待同一次初始化（首次惰性触发或并发共享）；构造同步抛错也在此转换为标准错误
    let initErr = null;
    try {
      await (initPromise || ensureInitialized(configSnapshot));
    } catch (e) {
      initErr = e;
    }
    if (initState === 'closed') {
      return finalizeHostResult(buildEntryFailure(invocationId, tool, 'RUNTIME_CLOSED', 'VCPToolKit is closed.'));
    }
    if (initErr || initState === 'failed') {
      if (!initFailure && initErr) initFailure = initErr; // E-8：补记（覆盖首次路径）
      return finalizeHostResult(initFailureResult(invocationId, tool));
    }
  }
  if (!isHostDirectCall) {
    return runtime.execute(args, context);
  }
  const prepared = sessionState.prepareInboundArgs(args, scopeKey, effectiveCwd);
  if (!prepared.ok) {
    return finalizeHostResult(toHostResult(prepared.errorReceipt));
  }
  const hostResult = await runtime.execute(prepared.effectiveArgs, context);
  const hashMeta = sessionState.recordProtocolV1HashState(hostResult && hostResult.result, prepared.hashContext);
  return finalizeHostResult(hostResult, hashMeta);
}

function shutdown() {
  if (shutdownPromise) return shutdownPromise; // 并发 shutdown 共享同一关闭过程
  if (initState === 'closed') return Promise.resolve();
  initState = 'closed'; // 单向封闭（含从未初始化）
  const p = (async () => {
    // 等待初始化 settle（成功或失败），再清理保留下来的实例一次
    if (initPromise) {
      try { await initPromise; } catch { /* 初始化失败也算已开始，仍清理失败实例 */ }
    }
    if (runtime) {
      try { await runtime.shutdown(); } catch (e) { /* 清理可 reject，但关闭状态不复活 */ throw e; }
    }
    runtime = null;
    taskController = null; // 组合引用释放（未初始化实例无已打开资源：构造不连总线/不建库）
    sessionState.reset();
    // E-10：清理本插件目录内 JS/CJS 子模块的 require 缓存（显式跳过 node_modules 与 .node 原生扩展）。
    // 宿主热重载「shutdown → require → initialize」时不仅入口归零，子模块变更也能同步生效，
    // 同时避免重复加载 better-sqlite3 等原生二进制触发异常。
    // closed 的单向语义不变：本实例引用仍拒绝一切调用，只是不再充当后代的缓存来源。
    if (clearRequireCacheOnShutdown) {
      const sep = require('node:path').sep;
      const pluginPrefix = __dirname.endsWith(sep) ? __dirname : `${__dirname}${sep}`;
      const nmSegment = `${sep}node_modules${sep}`;
      for (const key of Object.keys(require.cache)) {
        if (key === __filename) {
          delete require.cache[key];
          continue;
        }
        if (!key.startsWith(pluginPrefix)) continue;
        if (key.includes(nmSegment) || key.endsWith('.node')) continue;
        delete require.cache[key];
      }
    }
  })();
  shutdownPromise = p;
  return p;
}

  const getRuntimeFingerprint = () => {
    const { getRuntimeFingerprint: collect } = require(path.join(PLUGIN_DIR, 'Kernel', 'native-preflight.js'));
    return collect(PLUGIN_DIR);
  };

  return {
    initialize,
    processToolCall,
    shutdown,
    getShellGate: () => shellGateSnapshot(),
    getRuntimeFingerprint,
    sessionState,
  };
}

const defaultInstance = createToolkitInstance({ clearRequireCacheOnShutdown: true });

// createConfiguredTaskController 导出仅为装配门控可测（缺省/关闭→null、开启缺键→抛、
// 齐键→六方法控制器）；initialize/processToolCall/shutdown 对外签名不变。
// createToolkitInstance 供同进程多宿主复用（如 dsh-toolkit-262 薄壳），默认不清理 require.cache。
module.exports = {
  initialize: defaultInstance.initialize,
  processToolCall: defaultInstance.processToolCall,
  shutdown: defaultInstance.shutdown,
  createToolkitInstance,
  createConfiguredTaskController,
  buildBudgetLimits,
  BUDGET_DEFAULT,
  // 测试/诊断用：Shell 能力门状态与只读运行态版本指纹（不进协议结果）。
  getShellGate: defaultInstance.getShellGate,
  getRuntimeFingerprint: defaultInstance.getRuntimeFingerprint,
};
