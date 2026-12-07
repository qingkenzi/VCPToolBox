'use strict';
/**
 * tests/repair/DR06-contract.test.cjs — DR-06 错误与提示词语义（DR06-01..DR06-04）。
 *
 * 层级：L2/L3（真实 Search；真实插件入口 VCPToolkit.js 的显式关闭 Shell 场景）。
 * 断言依据为修复方案 RE: D12、D13。不修改生产文件、不触 systemd。
 * 冻结纪律：本文件在实现修复前先写，针对当前候选应针对性失败。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fsp = require('node:fs/promises');

const WORK = path.resolve(__dirname, '..', '..');
const { searchExecute } = require(path.join(WORK, 'tools', 'Search.js'));
const { readExecute } = require(path.join(WORK, 'tools', 'ReadFile.js'));

const bounded = (name, fn, timeout = 20000) => test(name, { timeout }, fn);
async function tmpDir() { return fsp.mkdtemp(path.join(os.tmpdir(), 'vcp-dr06-')); }

// DR06-01：非法正则必须是可行动的参数错误，而不是内部故障。
bounded('DR06-01 非法正则归 INVALID_ARGUMENT', async () => {
  const dir = await tmpDir();
  await fsp.writeFile(path.join(dir, 'a.txt'), 'hello\n', { flag: 'wx' });
  let error = null;
  try {
    const res = await searchExecute({ pattern: '(', path: dir, literal: false }, { cwd: dir });
    // 若实现改为返回结构化 error 而非抛出，也接受。
    assert.equal(res.status, 'error');
    assert.equal(res.error.code, 'INVALID_ARGUMENT');
    return;
  } catch (e) { error = e; }
  assert.equal(error.code, 'INVALID_ARGUMENT', `非法正则应归 INVALID_ARGUMENT，实际 ${error && error.code}`);
  assert.match(String(error.message), /regex/i);
  assert.match(String(error.message), /unclosed group|unterminated group/i, `非法正则报错不得丢失具体原因，实际: ${error.message}`);
  // #3：不得只留首行——rg 的定位块（模式片段 + 箭头行）必须一并保留。
  assert.match(String(error.message), /\(\?:\(\)/, `非法正则报错必须保留模式片段，实际: ${error.message}`);
  assert.match(String(error.message), /^\s*\^+\s*$/m, `非法正则报错必须保留箭头定位行，实际: ${error.message}`);
});

// DR06-02：literal=true 不应受正则语法影响。
bounded('DR06-02 literal 搜索不受正则语法影响', async () => {
  const dir = await tmpDir();
  await fsp.writeFile(path.join(dir, 'a.txt'), 'a(b\n', { flag: 'wx' });
  const res = await searchExecute({ pattern: 'a(b', path: dir, literal: true }, { budget: { maxBytes: 1024 * 1024, maxLines: 1000 } });
  assert.equal(res.data.matchCount, 1, 'literal 应原样匹配');
});

// DR06-03：普通文件读取的预算截断提示不得包含无增益的强制重读。
bounded('DR06-03 预算截断提示不得强制无增益重读', async () => {
  const dir = await tmpDir();
  const target = path.join(dir, 'long.txt');
  const body = Array.from({ length: 5000 }, (_, i) => `line-${i}`).join('\n') + '\n';
  await fsp.writeFile(target, body, { flag: 'wx' });
  const res = await readExecute({ path: target }, { budget: { maxBytes: 4096, maxLines: 200 } });
  assert.equal(res.meta.complete, false, '应明确未读尽');
  assert.doesNotMatch(res.output, /重读本窗口/, '不得再要求无条件重读同一窗口');
  assert.ok(res.data.nextAction, '应给出结构化续接');
});

// DR06-04：真实插件入口显式关闭 Shell 时，返回可行动原因与停止指令（不再是无信息的泛化错误）。
bounded('DR06-04 显式关闭 Shell 返回可行动原因与停止指令', async () => {
  process.env.VCP_TOOLKIT_NO_TMP_SWEEP = '1';
  const entry = require(path.join(WORK, 'VCPToolkit.js'));
  await entry.initialize({ 'taskController.enabled': false, 'budget.maxBytes': '224KB', 'budget.maxLines': '5540' });
  try {
    const res = await entry.processToolCall({ tool: 'ShellRun', command: 'echo hi', requestId: 'dr06-gate' });
    assert.equal(res.status, 'error');
    assert.equal(res.code, 'DEPENDENCY_UNAVAILABLE');
    const data = res.result && res.result.data;
    assert.ok(data, '必须有结构化 data');
    // 必须能据返回判断“Shell 被关闭、应停止而不是重试”，且给出明确原因而非泛化文案。
    const actionableReason = data.reasonCode || data.reason || (data.nextAction && data.nextAction.hint);
    assert.ok(actionableReason, '必须携带可行动原因（reasonCode/reason/hint 至少其一）');
    const na = data.nextAction;
    assert.ok(na, '应给出 nextAction');
    assert.equal(na.resubmitAllowed, false, '不得允许原样重提');
    // 文件工具不受影响：同一入口的 ReadFile 仍可用。
    const dir = await tmpDir();
    const f = path.join(dir, 'ok.txt');
    await fsp.writeFile(f, 'ok\n', { flag: 'wx' });
    const r = await entry.processToolCall({ tool: 'ReadFile', path: f });
    assert.equal(r.status, 'success', 'Shell 关闭不得影响 ReadFile');
  } finally {
    await entry.shutdown();
  }
});
