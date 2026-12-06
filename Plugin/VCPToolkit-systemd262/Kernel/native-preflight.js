'use strict';
/**
 * VCPToolkit / Kernel / native-preflight.js
 * 原生能力预检（确定性启动的唯一判据 / 定位：物理细节下沉）。
 *
 * 职责边界：
 *  - 只回答“这些原生模块在当前解释器上**能不能真正用**”，不判断业务、不改状态、不抛错。
 *  - 供入口在启动时判定 Shell 后端的门态；使“原生依赖 ABI 不匹配”这类
 *    物理失败**降级为场景感知**（逐工具给出可行动原因），而不是把整个插件封死。
 *
 * 为什么必须有：
 *  - better-sqlite3 是**预编译绑定 Node ABI 的 .node**（N-API）。同一台机器上常存多个
 *    Node（如 systemd 用 Node 24/ABI 137，PATH 上的 node 为 Node 22/ABI 127）；
 *    用**非构建宿主**的解释器拉起插件时
 *    dlopen 抛 ERR_DLOPEN_FAILED。若该失败被当作全局 init 失败，连**不需要任何原生依赖**
 *    的 ReadFile/WriteFile/EditFile/Search 也会一并失效。
 *    独占锁已改由 native/vcp-task-helper 的 lock 子命令承担，不再是 Node 原生扩展。
 *  - 预检把“能否用”与“用哪个后端”分离，是 n 最小化的前提：模型不该因为一个可选
 *    子系统的物理细节而收到“框架坏了”。
 *
 * 归因纪律（本次修复）：失败原因**按被测模块的真实错误文本取证分类**，而不是把所有
 *   加载失败一律称“依赖不可用”。规格 R01 要求区分：Node ABI 不匹配 / 架构-ELF 不符 /
 *   系统库-工具链不符 / 模块缺失 / 其他。四类可行动指向各不相同，且**绝不建议在不指明
 *   解释器的情况下盲目运行 `npm rebuild`**——那会用错误 Node 重编、覆写原本正确的二进制，
 *   反而是破坏。架构/系统库型同样不是“依赖坏了”，不应靠换依赖解决。
 *
 * better-sqlite3 探测：**必须实际打开内存库并执行一次查询**（`new Database(':memory:')`
 *   → `SELECT 1` → `finally close`）。只 require 构造函数不够——better-sqlite3 的主 .node
 *   在实例化阶段才真正 dlopen，仅探测 require 会漏掉真实的 ABI/架构失败，形成
 *   “预检 OK、Shell 每次调用才报错”的半残态。**绝不打开生产库**。
 *
 * 纪律：本模块**不缓存失败**（允许依赖被修复后再次探测成功），只缓存成功（require 自身缓存）。
 */

/** 取错误首行（跨线程/日志友好，不夹带 stack）。 */
function firstLine(text) {
  if (typeof text !== 'string') return '';
  const i = text.indexOf('\n');
  return i === -1 ? text : text.slice(0, i);
}

/** 从异常对象构造统一失败记录。 */
function failureFrom(name, e) {
  const full = (e && typeof e.message === 'string' && e.message) ? e.message : '';
  return {
    name,
    ok: false,
    code: (e && typeof e.code === 'string' && e.code) ? e.code : 'ERR_MODULE_LOAD',
    message: firstLine(full) || `native module "${name}" failed to load`,
    rawMessage: full,
  };
}

/**
 * better-sqlite3 专探：真实打开 `:memory:` 库并 `SELECT 1`，`finally close`。
 * @param {{DatabaseCtor?:Function}} [opts] 允许测试注入构造器（默认 require 真模块）
 */
function probeBetterSqlite3(opts = {}) {
  const name = 'better-sqlite3';
  let Database;
  try {
    Database = (typeof opts.DatabaseCtor === 'function') ? opts.DatabaseCtor : require(name);
  } catch (e) {
    return failureFrom(name, e);
  }
  let db = null;
  try {
    db = new Database(':memory:');            // 只允许内存库，绝不触碰生产库
    db.prepare('SELECT 1 AS ok').get();       // 实际执行查询，验证引擎可用
    return { name, ok: true };
  } catch (e) {
    return failureFrom(name, e);
  } finally {
    if (db) { try { db.close(); } catch { /* 关闭失败不改变探测结论 */ } }
  }
}

/**
 * 探测单个原生模块。
 * @param {string} name 模块名（如 'better-sqlite3'）
 * @param {{DatabaseCtor?:Function}} [opts]
 * @returns {{name:string, ok:boolean, code?:string, message?:string, rawMessage?:string}}
 *   message    —— 首行（日志/单行友好）
 *   rawMessage —— 完整错误文本（供归因分类；ABI 不匹配的关键字在后续行，首行会丢失）
 */
function probeNative(name, opts = {}) {
  if (name === 'better-sqlite3') return probeBetterSqlite3(opts);
  try {
    require(name);
    return { name, ok: true };
  } catch (e) {
    return failureFrom(name, e);
  }
}

/**
 * 批量预检。
 * @param {string[]} names
 * @param {{DatabaseCtor?:Function}} [opts]
 * @returns {{ok:boolean, results:Array, failures:Array}}
 */
function preflightNative(names, opts = {}) {
  const list = Array.isArray(names) ? names : [];
  const results = list.map((n) => probeNative(n, opts));
  const failures = results.filter((r) => !r.ok);
  return { ok: failures.length === 0, results, failures };
}

/** 把预检失败渲染成一句诊断短串（分类见 describeNativeFailure）。 */
function describeFailures(failures) {
  if (!Array.isArray(failures) || failures.length === 0) return '';
  return failures.map((f) => `${f.name} (${f.code})`).join(', ');
}

// ────────────────────────────── 归因分类（本次修复） ──────────────────────────────
// 依据被测 .node 的**真实错误文本**分类。这是归因的唯一事实源：不在别处再写一套判断，
// 也不凭“名字看起来像原生”猜测。
//
// 覆盖的错误形态（来自 Node dlopen 路径，均实测出现/可复现）：
//   · NODE_MODULE_VERSION / "compiled against a different Node.js version" —— Node ABI 不匹配
//   · "invalid ELF header" / "wrong ELF class" / "Exec format error" —— 架构/ELF 不符
//   · "undefined symbol" / "symbol lookup error" / GLIBC_ —— 系统库/工具链不匹配
//   · Cannot find module / MODULE_NOT_FOUND —— 依赖未安装
const ABI_MISMATCH_RE = /NODE_MODULE_VERSION|was compiled against|different Node\.js version/i;
const ARCH_MISMATCH_RE = /invalid ELF header|wrong ELF class|Exec format error|cannot execute binary file/i;
const SYSLIB_MISMATCH_RE = /undefined symbol|symbol lookup error|GLIBC_|libstdc\+\+|required by/i;
const MODULE_NOT_FOUND_RE = /Cannot find module|MODULE_NOT_FOUND/i;

/** 取失败记录里的完整错误文本。 */
function failureText(failure) {
  if (!failure) return '';
  if (typeof failure.rawMessage === 'string' && failure.rawMessage) return failure.rawMessage;
  return typeof failure.message === 'string' ? failure.message : '';
}

/**
 * 是否为“环境/解释器不匹配”型失败（ABI、架构、系统库）。
 * 此型正确处置是：用匹配的环境运行/重建；**不是**换依赖。
 * @param {{name?:string, code?:string, message?:string, rawMessage?:string}} failure
 * @returns {boolean}
 */
function isAbiMismatch(failure) {
  const kind = classifyFailure(failure).kind;
  return kind === 'abi-mismatch' || kind === 'arch-mismatch' || kind === 'syslib-mismatch';
}

/**
 * 宿主运行环境摘要。措辞中一并给出宿主 Node 版本与宿主 modules ABI，
 * 便于运维**一眼**对照“二进制 vs 宿主”是否错配（这正是此前被误导的缺口）。
 * @param {string} [hostNode] 宿主 Node 版本（缺省取 process.version）
 * @param {string|number} [hostAbi] 宿主 modules ABI（缺省取 process.versions.modules）
 */
function hostRuntimeSummary(hostNode, hostAbi) {
  const v = (typeof hostNode === 'string' && hostNode) ? hostNode : process.version;
  const abi = (hostAbi === undefined || hostAbi === null) ? process.versions.modules : String(hostAbi);
  return `host node ${v}, host modules ABI ${abi}`;
}

/**
 * 失败取证分类（规格 R01 五类）：
 *   'abi-mismatch'    Node ABI 不匹配（预编译二进制与当前解释器不同大版本）
 *   'arch-mismatch'   架构/ELF 不符（ELF class/目标平台不符）
 *   'syslib-mismatch' 系统库/工具链不符（undefined symbol / GLIBC_ 版本）
 *   'not-found'       依赖未安装（MODULE_NOT_FOUND）
 *   'other'           其他未知加载失败
 * @returns {{kind:string, failure:object}}
 */
function classifyFailure(failure) {
  if (!failure) return { kind: 'other', failure };
  const msg = failureText(failure);
  if (ABI_MISMATCH_RE.test(msg)) return { kind: 'abi-mismatch', failure };
  if (ARCH_MISMATCH_RE.test(msg)) return { kind: 'arch-mismatch', failure };
  if (SYSLIB_MISMATCH_RE.test(msg)) return { kind: 'syslib-mismatch', failure };
  if (MODULE_NOT_FOUND_RE.test(msg)) return { kind: 'not-found', failure };
  return { kind: 'other', failure };
}

/** 分类优先级：环境不匹配（需修环境）> 未安装（需装依赖）> 其他。 */
const KIND_PRIORITY = ['abi-mismatch', 'arch-mismatch', 'syslib-mismatch', 'not-found', 'other'];

/**
 * 把预检失败渲染成**分类好的**可行动原因（供降级/关闭文案使用）。
 * 与 describeFailures 的区别：本函数产出面向运维/Agent 的完整句子，且**区分**
 * Node ABI / 架构-ELF / 系统库-工具链 / 依赖未安装——四类可行动指向不同，不可混为一谈。
 *
 * @param {Array} failures preflightNative().failures
 * @param {{hostNode?:string, hostAbi?:string|number}} [opts]
 * @returns {string}
 */
function describeNativeFailure(failures, opts = {}) {
  const list = Array.isArray(failures) ? failures : [];
  if (list.length === 0) return '';
  const codes = list.map((f) => `${f.name} (${f.code || 'ERR_MODULE_LOAD'})`).join(', ');
  const host = hostRuntimeSummary(opts.hostNode, opts.hostAbi);
  const kinds = new Set(list.map((f) => classifyFailure(f).kind));
  const primary = KIND_PRIORITY.find((k) => kinds.has(k) && k !== 'other') || 'other';

  switch (primary) {
    case 'abi-mismatch':
      return `runtime/interpreter mismatch (NOT a broken install): native module [${codes}] ` +
        `was built against a different Node.js ABI than the running host (${host}). ` +
        `The binaries are likely correct — run the plugin with the SAME Node.js that built them. ` +
        `Do NOT run \`npm rebuild\` from a different node on PATH: it would overwrite ABI-correct ` +
        `binaries with incompatible ones and break the host process.`;
    case 'arch-mismatch':
      return `architecture/format mismatch (NOT a broken install): native module [${codes}] ` +
        `was built for a different CPU architecture or ELF class than the running host (${host}). ` +
        `Use a build that matches this platform/arch; do not blindly run \`npm rebuild\` under a ` +
        `different node on PATH — install a matching prebuilt or rebuild on this platform.`;
    case 'syslib-mismatch':
      return `system library/toolchain mismatch (NOT a broken install): native module [${codes}] ` +
        `failed to resolve a symbol or GLIBC version required by the host (${host}). ` +
        `The binary needs a newer/matching system library or toolchain — run it in a matching ` +
        `environment; reinstalling dependencies is unlikely to help.`;
    case 'not-found':
      return `native dependency not installed: module(s) [${codes}] could not be resolved (${host}). ` +
        `Install dependencies with the host Node.js (npm install).`;
    default:
      return `native dependency failed to load [${codes}] (${host}).`;
  }
}

module.exports = { probeNative, preflightNative, describeFailures, describeNativeFailure, classifyFailure, isAbiMismatch, firstLine };
