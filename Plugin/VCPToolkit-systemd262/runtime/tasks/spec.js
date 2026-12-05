'use strict';
/**
 * runtime/tasks/spec.js
 * 纯函数：构建 systemd transient .service 的 D-Bus 属性表（B批 §2.3、手册 §7、§5）。
 *
 * 本模块是纯函数模块：不连接 D-Bus、不启动 unit、不读文件、不 require 工具。
 * 只产生"经过测试的结构"。正式适配器（systemd.js）把本模块输出编码为
 * `dbus-next` 的 Variant 对象送上总线。
 *
 * 核心安全边界（手册 §2.2、§7、B批 §2.3）：
 *  - 命令只通过 argv：ExecStart = `/bin/bash -c <command>`，绝不把整段 unit 配置
 *    拼成 shell 字符串，绝不把 command 放进 unit 名 / receipt 文件名 / SQLite 标识。
 *  - handle / unit / installId / bootId / invocationId 来自受控字符集，
 *    拒绝路径分隔符、`..`、空白与超长。
 *  - ExecStopPost 的 helper argv 只携带固定身份字段与固定 receipt 目录，
 *    不携带 command，也不携带任意用户路径。
 *  - 资源上限单独表达，不混入权限沙箱 —— 本批不加 nice/ionice、ProtectHome、
 *    PrivateNetwork 等新策略（手册 §2.3 明确不进入 B 批）。
 *
 * D-Bus 属性 Variant 签名与 org.freedesktop.systemd1 实际类型对齐：
 *   s = 字符串；b = 布尔；t = 微秒/字节（uint64）；a(sasb) = Exec** 数组。
 * 具体签名与单位的依据详见 B_REPORT §4（G0 前属于未实测项）。
 */

/** 内部身份字段字符集（ASCII 字母数字 + `-`）；unit 额外允许 `_.:`。 */
const SAFE_ID_CHARS = /^[A-Za-z0-9_-]+$/;
const SAFE_UNIT_CHARS = /^[A-Za-z0-9_.:-]+$/;

/** 受限身份字段最大长度（与 receipt MAX_STRING 一致）。 */
const ID_MAX = 256;

/** 固定命令 argv 前缀（手册 §7 / B批 §2.3）。 */
const BASH = '/bin/bash';

function fail(message) {
  const e = new Error(message);
  e.code = 'SPEC_INVALID';
  throw e;
}

/** 校验一个受限身份字符串字段。 */
function validateId(value, name, charset) {
  if (typeof value !== 'string' || value.length === 0) {
    fail(`spec: ${name} must be a non-empty string.`);
  }
  if (value.length > ID_MAX) fail(`spec: ${name} exceeds max length ${ID_MAX}.`);
  if (value.includes('..') || value.includes('/') || value.includes('\\')) {
    fail(`spec: ${name} must not contain path separators or "..".`);
  }
  if (!charset.test(value)) fail(`spec: ${name} contains disallowed characters.`);
  return value;
}

/** unit 名必须 `vcp-task-<installId>-<handle>.service` 形态受控字符。 */
function validateUnitName(value) {
  const v = validateId(value, 'unit', SAFE_UNIT_CHARS);
  if (!v.endsWith('.service')) fail('spec: unit must end with ".service".');
  if (v.includes('..')) fail('spec: unit must not contain "..".');
  return v;
}

/** 命令：非空字符串，任何内容均可（Unicode/换行/$/%/引号原样，作为 argv 元素）。 */
function validateCommand(command) {
  if (typeof command !== 'string') fail('spec: command must be a string.');
  if (command.length === 0) fail('spec: command must not be empty.');
  if (Buffer.byteLength(command, 'utf8') > 1 << 20) fail('spec: command too large.');
  return command;
}

/** 非负安全整数资源。 */
function requireNonNegInt(v, whatOr) {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) {
    fail(`spec: ${whatOr} must be a non-negative safe integer.`);
  }
  return v;
}
/** 正安全整数资源。 */
function requirePositiveInt(v, whatOr) {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v <= 0) {
    fail(`spec: ${whatOr} must be a positive safe integer.`);
  }
  return v;
}

/** 绝对路径表达式校验（WorkingDirectory / helper）。 */
function requireAbsolutePath(p, whatOr) {
  if (typeof p !== 'string' || p.length === 0) fail(`spec: ${whatOr} must be a string.`);
  if (p.includes('\0')) fail(`spec: ${whatOr} contains NUL.`);
  if (!p.startsWith('/')) fail(`spec: ${whatOr} must be absolute.`);
  if (p.includes('/..') || p.includes('../') || p === '..') {
    fail(`spec: ${whatOr} must not contain path traversal.`);
  }
  return p;
}

function hasTraversalParts(p) {
  const parts = p.split('/');
  return parts.includes('..');
}

/**
 * 构建 transient service 属性表（纯函数）。
 *
 * @param {object} input {
 *   installId, handle, unit, bootId, invocationId?, command, cwd,
 *   helperPath, helperReceiptDir
 * }
 * @param {object} policy {
 *   stopGraceMs, runtimeLimitMs, memoryMaxBytes, memorySwapMaxBytes,
 *   tasksMax, cpuPercent
 * }
 * @param {object} paths { cwd, helperPath, helperReceiptDir }
 * @returns {object} { name, mode, unit, properties:Map<string,{signature,value}>,
 *   execStart, execStopPost, cwd, command }
 */
function buildTransientSpec(input, policy = {}, paths = {}) {
  if (!input || typeof input !== 'object') fail('spec: input must be an object.');
  if (!paths || typeof paths !== 'object') fail('spec: paths must be an object.');
  if (!policy || typeof policy !== 'object') fail('spec: policy must be an object.');

  // ── 身份（受控字符集）──
  const installId = validateId(input.installId, 'installId', SAFE_ID_CHARS);
  const handle = validateId(input.handle, 'handle', SAFE_ID_CHARS);
  if (!handle.startsWith('sh-')) fail('spec: handle must start with "sh-".');
  const unit = validateUnitName(input.unit);
  const bootId = validateId(input.bootId, 'bootId', SAFE_ID_CHARS);
  const invocationId = input.invocationId == null ? null : validateId(input.invocationId, 'invocationId', SAFE_ID_CHARS);

  // ── 命令 / 路径 ──
  const command = validateCommand(input.command);
  const cwd = requireAbsolutePath(paths.cwd, 'cwd');
  const helperPath = requireAbsolutePath(paths.helperPath, 'helperPath');
  const helperReceiptDir = requireAbsolutePath(paths.helperReceiptDir, 'helperReceiptDir');

  // ── 资源 / 时限（手册 §5 初始部署配置；本批单表达资源，不展开沙箱）──
  const stopGraceMs = requirePositiveInt(policy.stopGraceMs ?? 5000, 'stopGraceMs');
  const runtimeLimitMs = requireNonNegInt(policy.runtimeLimitMs ?? 3600000, 'runtimeLimitMs');
  // B-4（2026-10-10）：本机物理内存仅 3.9GiB（VCP 自身约 2.1GiB），原先 4GiB/任务
  // 比整机还大。降至 1GiB/任务，并由 slice 总闸（vcp.slice）承担真正的全局上限。
  const memoryMax = requireNonNegInt(policy.memoryMaxBytes ?? 1 * 1024 * 1024 * 1024, 'memoryMaxBytes');
  const memorySwapMax = requireNonNegInt(policy.memorySwapMaxBytes ?? 0, 'memorySwapMaxBytes');
  const tasksMax = requirePositiveInt(policy.tasksMax ?? 256, 'tasksMax');
  const cpuPercent = requireNonNegInt(policy.cpuPercent ?? 200, 'cpuPercent');
  // B-4：单元归属 slice（总配额闸门）。必须是 slice 单元名；缺失默认 vcp.slice。
  const sliceRaw = policy.slice ?? 'vcp.slice';
  const slice = (typeof sliceRaw === 'string' && /^[A-Za-z0-9_.:-]+\.slice$/.test(sliceRaw))
    ? sliceRaw
    : (() => { throw new TypeError(`spec: policy.slice must be a slice unit name (got ${String(sliceRaw)})`); })();

  const execStart = {
    path: BASH,
    // 任务 cwd 由任务自身 shell 应用；unit 级 WorkingDirectory 不再承载任务 cwd，
    // 使 ExecStopPost（receipt writer）不受任务 cwd 影响（G0-01d 修正方案 §2.1）。
    // cd 失败 → exit 200，与 systemd 原生 EXIT_CHDIR 同码，下游可观测值不变。
    // P0-1：通过 ExecStartEx 的 no-env-expand 禁用 systemd 对 $VAR/${VAR} 的抢先展开。
    argv: [BASH, '-c', 'cd -- "$1" || exit 200; shift; exec "$@"', 'vcp-task', cwd, BASH, '-c', command],
    flags: ['no-env-expand'],
  };

  // ExecStopPost：只携带固定身份 + 固定 receipt 目录。result / exit 字段由
  // systemd 在 ExecStopPost 运行时环境提供（$SERVICE_RESULT / $EXIT_CODE / $EXIT_STATUS），
  // helper 读 env 回退（全有或全无），exit_kind 对齐 $EXIT_CODE 原值、protocol 留 service_result
  // （见 P0-A 值域对齐方案 v2 §3.2/§7-7）。此处绝不把 command / 任意路径放进 argv。
  const stopArgv = [
    helperPath,
    'receipt',
    '--receipt-dir', helperReceiptDir,
    '--install-id', installId,
    '--handle', handle,
    '--boot-id', bootId,
    '--invocation-id', invocationId || '-',
    '--unit', unit,
  ];
  const execStopPost = { path: helperPath, argv: stopArgv, flags: false };

  const properties = new Map();
  const P = (signature, value) => ({ signature, value });
  properties.set('Type', P('s', 'exec'));
  properties.set('ExitType', P('s', 'cgroup'));
  properties.set('RemainAfterExit', P('b', false));
  properties.set('Restart', P('s', 'no'));
  properties.set('ExecStartEx', P('a(sasas)', [[execStart.path, execStart.argv, execStart.flags]]));
  properties.set('ExecStopPost', P('a(sasb)', [[execStopPost.path, execStopPost.argv, execStopPost.flags]]));
  // 收尾程序（ExecStopPost）必须有恒存在的 cwd；任务 cwd 已移入 ExecStart（见上）。
  properties.set('WorkingDirectory', P('s', '/'));
  properties.set('StandardInput', P('s', 'null'));
  properties.set('StandardOutput', P('s', 'journal'));
  properties.set('StandardError', P('s', 'journal'));
  properties.set('KillMode', P('s', 'control-group'));
  properties.set('SendSIGKILL', P('b', true));
  properties.set('OOMPolicy', P('s', 'kill'));
  properties.set('TimeoutStopUSec', P('t', stopGraceMs * 1000));
  properties.set('RuntimeMaxUSec', P('t', runtimeLimitMs * 1000));
  properties.set('MemoryMax', P('t', memoryMax));
  properties.set('MemorySwapMax', P('t', memorySwapMax));
  properties.set('TasksMax', P('t', tasksMax));
  properties.set('CPUQuotaPerSecUSec', P('t', cpuPercent * 10000));
  properties.set('CollectMode', P('s', 'inactive'));
  // B-4（2026-10-10）：归入总配额 slice（vcp.slice）。slice 不存在时 systemd 会拒绝启动，
  // 属 fail-closed：宁可不启动，也不以“无总闸”形式落地。
  properties.set('Slice', P('s', slice));
  // 262 实战优化（2026-12-05）：默认注入 NO_COLOR=1 / TERM=dumb 抑制 ANSI 彩色转义占预算，
  // 并支持通过 policy.extraPath（config.env 的 taskController.extraPath）按需追加 PATH。
  const envVars = ['NO_COLOR=1', 'TERM=dumb'];
  if (typeof policy.extraPath === 'string' && policy.extraPath.trim().length > 0) {
    const rawExtra = policy.extraPath.trim();
    if (/[\0\r\n]/.test(rawExtra)) {
      throw new TypeError('spec: policy.extraPath must not contain control characters.');
    }
    const extraParts = rawExtra.split(':').map((s) => s.trim()).filter(Boolean);
    for (const p of extraParts) {
      if (!p.startsWith('/')) {
        throw new TypeError(`spec: policy.extraPath entry must be an absolute path (got ${p})`);
      }
    }
    if (extraParts.length > 0) {
      const basePath = (typeof process.env.PATH === 'string' && process.env.PATH.length > 0)
        ? process.env.PATH
        : '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
      const merged = [...new Set([...extraParts, ...basePath.split(':').filter(Boolean)])];
      envVars.push(`PATH=${merged.join(':')}`);
    }
  }
  properties.set('Environment', P('as', envVars));

  return {
    name: unit,
    mode: 'fail',
    unit,
    properties,
    execStart,
    execStopPost,
    command,
    cwd,
    installId,
    handle,
    bootId,
    invocationId,
  };
}

/** 把属性表编码为 dbus-next 的 Variant 对象列表（name → Variant）。 */
function toBusProperties(spec) {
  // dbus-next 的 Variant(t, value) 需要整型；这里做纯编码，若依赖存在则实例化。
  // 若 dbus-next 不可用（纯结构测试场景），返回带 type 标记的对象，避免硬 require。
  let Variant = null;
  try {
    // eslint-disable-next-line global-require
    Variant = require('dbus-next').Variant;
  } catch {
    Variant = null;
  }
  const out = [];
  for (const [name, p] of spec.properties) {
    out.push([name, Variant ? new Variant(p.signature, p.value) : { _s: p.signature, _v: p.value }]);
  }
  return out;
}

module.exports = {
  buildTransientSpec,
  toBusProperties,
  validateId,
  validateUnitName,
  SAFE_ID_CHARS,
  SAFE_UNIT_CHARS,
  ID_MAX,
  BASH,
};