'use strict';
/**
 * tests/repair/R09-contract.test.cjs — R09 调用指引与认知闭环（R09-01..R09-05）。
 *
 * 层级：L1/L2（manifest/包脚本/文档；真实工具入口的机械闭环）。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');

const WORK = path.resolve(__dirname, '..', '..');
const manifest = JSON.parse(fs.readFileSync(path.join(WORK, 'plugin-manifest.json'), 'utf8'));
const pkg = JSON.parse(fs.readFileSync(path.join(WORK, 'package.json'), 'utf8'));
const shellAdapter = require(path.join(WORK, 'runtime', 'adapters', 'shell.js'));
const { decodeReadArgs } = require(path.join(WORK, 'runtime', 'decode.js'));
const { decodeEditArgs } = require(path.join(WORK, 'runtime', 'adapters', 'editFile.js'));
const { createRegistry } = require(path.join(WORK, 'runtime', 'registry.js'));

const bounded = (name, fn, timeout = 10000) => test(name, { timeout }, fn);
const DESC = manifest.capabilities.invocationCommands[0].description;

bounded('R09-01 七工具名/protocolVersion 不变；新 hash/requestId 说明与 decoder 一致；无未实现参数', () => {
  // registry 恰为七工具
  const entries = {};
  for (const t of ['ShellRun', 'ShellAwait', 'ShellKill', 'ReadFile', 'WriteFile', 'EditFile', 'Search']) entries[t] = { decode: (r) => r, async execute() { return { protocolVersion: 1, status: 'success', output: '', data: {}, meta: { complete: true } }; } };
  const reg = createRegistry(entries);
  assert.deepEqual([...reg.keys()].sort(), ['EditFile', 'ReadFile', 'Search', 'ShellAwait', 'ShellKill', 'ShellRun', 'WriteFile'].sort());
  // 文档描述必须与 decoder 一致：expectedHash 64hex、EditFile 必填、ReadFile 可带版本
  assert.match(DESC, /64\s*位十六进制|64hex|完整 64hex/i);
  assert.match(DESC, /EditFile[\s\S]*必须[\s\S]*expectedHash|expectedHash[\s\S]*执行时\*\*必须\*\*|执行时.*必须.*expectedHash|expectedHash:\s*显式透传须为 64 位十六进制/);
  assert.match(DESC, /nextAction\.args[\s\S]*expectedHash|expectedHash[\s\S]*同一版本|版本绑定续页|续页含 expectedHash 版本绑定/);
  assert.match(DESC, /requestId/);
  // 不得宣传越界能力
  assert.doesNotMatch(DESC, /采样\s*CAS|并发写确定拒绝/);
  // 不出现未实现参数（仅列合同字段）
  for (const bad of ['forceKillPid', 'pidForce', 'followStream']) assert.doesNotMatch(DESC, new RegExp(bad));
  // decoder 一致性抽查
  assert.equal(decodeReadArgs({ path: 'x', expectedHash: 'a'.repeat(64) }).expectedHash, 'a'.repeat(64));
  // C2：64hex 与必填约束在**执行器**的写入前置检查完成（decoder 只校验非空字符串形态）
  assert.equal(decodeEditArgs({ path: 'x', expectedHash: 'abc' }).expectedHash, 'abc');
  assert.throws(() => decodeEditArgs({ path: 'x', expectedHash: '' }), (e) => e.code === 'INVALID_ARGUMENT');
  assert.equal(shellAdapter.decodeShellRunArgs({ command: 'x', requestId: 'ok' }).requestId, 'ok');
});

bounded('R09-02 已知文件 Read→Edit 成功：Edit 已含完整回读验证；无需固定再 Read；无自动刷新 hash', async () => {
  const { readExecute } = require(path.join(WORK, 'tools', 'ReadFile.js'));
  const { editExecute } = require(path.join(WORK, 'tools', 'EditFile.js'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-r09-'));
  try {
    const file = path.join(root, 'f.txt');
    fs.writeFileSync(file, 'alpha\n');
    const r = await readExecute({ path: 'f.txt' }, { cwd: root });
    const hash = r.data.baseHash;
    const e = await editExecute({ path: 'f.txt', expectedHash: hash, edits: [{ oldText: 'alpha', newText: 'beta' }] }, { cwd: root });
    assert.equal(e.status, 'success');
    assert.equal(e.data.mutation.state, 'committed');
    assert.equal(e.data.mutation.verified, true);
    assert.equal(e.data.postHash, e.data.mutation.observedHash, 'postHash 是回读验证值');
    // 文档说明无需为同一次成功再 ReadFile
    assert.match(DESC, /回读验证|无需.*ReadFile|不必.*再.*ReadFile/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

bounded('R09-03 后台 Run 后不再发请求：文档提示不要求 Agent 当定时器；受理不冒充命令成功', () => {
  assert.match(DESC, /无需你?轮询|不需要 Agent 充当定时器|自主对账/);
  assert.match(DESC, /受理|后台托管|跳过初次等待/);
  assert.match(DESC, /meta\.complete/);
});

bounded('R09-04 unknown/needs_operator、单行超限、Search both：指引停止机械循环', () => {
  assert.match(DESC, /needs_operator[\s\S]*(?:停止|停手)|必须停止自动动作|停止自动/);
  assert.match(DESC, /不得.*重发|绝不重发|禁止?.*重发/);
  assert.match(DESC, /单次正文预算|不是.*剩余|pageOffsets/);
});

bounded('R09-05 默认测试脚本纳入 repair；L4 不在默认；不声称越界能力', () => {
  assert.match(pkg.scripts.test, /tests\/repair\/\*\.test\.cjs/);
  assert.doesNotMatch(pkg.scripts.test, /platform|l4|L4|real-systemd/);
  // repair 测试文件存在
  const files = fs.readdirSync(path.join(WORK, 'tests', 'repair'));
  for (const id of ['R01', 'R02', 'R03', 'R04', 'R05', 'R06', 'R07', 'R08']) {
    assert.ok(files.some((f) => f.startsWith(id)), `缺少 repair 测试 ${id}`);
  }
  // 不声称跨外部写者 CAS / 整轮 token 预算 / 无限历史日志保真
  assert.doesNotMatch(DESC, /外部任意写入.*丢失更新.*保证|线性化 CAS 保证/);
  assert.match(DESC, /不承诺线性化 CAS|不宣传.*CAS/);
  assert.match(DESC, /不承诺.*无限历史|不.*无限历史.*保真/);
});
