'use strict';
/**
 * scripts/run-tests.cjs — 确定性测试运行器（唯一入口，禁止隐式用错解释器）。
 *
 * 目的（与 docs/history/修正执行包/README.md §5 规则 6/7 对齐）：
 *   规则 6：固定用确认过的 Node 24（PATH 上的另一个 node 不得替代）。
 *   规则 7：不得 npm rebuild／替换原生二进制来「让测试变绿」。
 *
 * 做法：
 *   在**当前**解释器上探测原生依赖（fs-ext + better-sqlite3 实际查询）。
 *     - 可用 → 直接跑（已是正确解释器，零开销）；
 *     - 不可用 → 不重编译、不跳过：改以**确认过的 Node 24** 重新 exec 自身（传同一批测试参数）。
 *       若 Node 24 也不可用（或不存在），才报明确错误退出（可行动，不静默）。
 *
 * 用法：
 *   node scripts/run-tests.cjs               # 默认跑 tests 下的单测（不含 platform L4）
 *   node scripts/run-tests.cjs <file...>     # 显式指定
 *   VCP_TOOLKIT_NODE=/path/to/node24 node scripts/run-tests.cjs
 *   npm test                                 # package.json 已指向本脚本
 *
 * 环境：
 *   VCP_TOOLKIT_NODE             期望 Node 24 可执行文件（缺省 /usr/local/bin/node）
 *   VCP_TOOLKIT_TEST_GLOB        默认测试 glob（缺省 tests 下的一层单测 + repair）
 *   VCP_TOOLKIT_TEST_CONCURRENCY 测试文件并发上限（正整数；缺省 min(4, availableParallelism)）
 *
 * 注：注释里不写带星号斜杠的 glob 字面量，避免提前终止块注释。
 */

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const PREFERRED_NODE = process.env.VCP_TOOLKIT_NODE || '/usr/local/bin/node';
// 默认只跑单测 + repair（L1-L3）；platform（L4）需授权单独跑。
const DEFAULT_TARGETS = ['tests/*.test.cjs', 'tests/repair/*.test.cjs'];

function firstLine(t) { const s = String(t || ''); const i = s.indexOf('\n'); return i === -1 ? s : s.slice(0, i); }

/** 原生依赖在本解释器上能否真正使用（与 Kernel/native-preflight.js 同款：实际查询）。 */
function nativeOk() {
  try {
    require('fs-ext');
    const Database = require('better-sqlite3');
    const db = new Database(':memory:');
    try { db.prepare('SELECT 1').get(); } finally { db.close(); }
    return { ok: true };
  } catch (e) {
    return { ok: false, code: (e && e.code) || 'UNKNOWN', message: firstLine(e && e.message) };
  }
}

/** 解析测试文件并发上限（防全量并发争抢 CPU 拖超时单个重负载用例，如 R04-03）。 */
function resolveConcurrency() {
  const raw = process.env.VCP_TOOLKIT_TEST_CONCURRENCY;
  if (raw !== undefined && String(raw).trim() !== '') {
    const n = Number(String(raw).trim());
    if (Number.isInteger(n) && n >= 1) return n;
  }
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : 4;
  return Math.max(1, Math.min(4, cpus));
}

function runWith(execPath, targets) {
  // DR-00（纯插件化）：不注入任何宿主候选。插件 test-suite 不依赖宿主实现。
  const hasExplicit = targets.some(
    (a) => a === '--test-concurrency' || String(a).startsWith('--test-concurrency=')
  );
  const testFlags = hasExplicit ? ['--test'] : ['--test', `--test-concurrency=${resolveConcurrency()}`];
  return spawnSync(execPath, [...testFlags, ...targets], { stdio: 'inherit', cwd: ROOT });
}

function main() {
  const args = process.argv.slice(2);
  const targets = args.length > 0 ? args : DEFAULT_TARGETS;

  const probe = nativeOk();
  if (probe.ok) {
    // 规则 6：固定使用确认过的 Node 24 —— 即使当前解释器可用，也显式报告“由哪个解释器执行”，
    // 使“重新确认”在成功路径也可审计（不凭历史路径直接运行）。
    if (process.env.VCP_TOOLKIT_QUIET !== '1') {
      console.error(`[run-tests] 解释器 ${process.execPath}（node ${process.version}，ABI ${process.versions.modules}）原生依赖可用；先探测后执行。`);
    }
    const r = runWith(process.execPath, targets);
    process.exit(r.status === null ? 1 : r.status);
  }

  // 当前解释器不能用原生依赖：按项目规则**不重编译**，改以确认过的 Node 24 重跑。
  const curAbi = process.versions.modules;
  if (path.resolve(process.execPath) === path.resolve(PREFERRED_NODE)) {
    console.error(
      `[run-tests] 确认过的解释器 ${PREFERRED_NODE} 也无法加载原生依赖，停止（不重编译）。\n` +
      `  失败: [${probe.code}] ${probe.message}`
    );
    process.exit(1);
  }
  if (!fs.existsSync(PREFERRED_NODE)) {
    console.error(
      `[run-tests] 当前解释器 ABI=${curAbi} 无法加载原生依赖（[${probe.code}] ${probe.message}）。\n` +
      `  期望的 Node 24 不存在：${PREFERRED_NODE}\n` +
      `  请设置 VCP_TOOLKIT_NODE 指向确认过的 Node 24（禁止 npm rebuild／替换原生二进制）。`
    );
    process.exit(1);
  }

  console.error(
    `[run-tests] 当前解释器 ABI=${curAbi}（${process.execPath}）无法加载原生依赖；` +
    `按项目规则不重编译，改以确认过的解释器重跑：${PREFERRED_NODE}`
  );
  const r = runWith(PREFERRED_NODE, targets);
  process.exit(r.status === null ? 1 : r.status);
}

main();
