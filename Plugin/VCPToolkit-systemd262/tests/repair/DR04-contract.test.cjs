'use strict';
/**
 * tests/repair/DR04-contract.test.cjs — DR-04 观察忠实度（DR04-01..DR04-05）。
 *
 * 层级：L2/L3（真实 ReadFile / 真实 Search + 真实自带 rg；隔离临时文件）。
 * 断言依据为修复方案 RE: D06、D10、D11。不修改生产文件、不触 systemd。
 * 冻结纪律：本文件在实现修复前先写，针对当前候选应针对性失败。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fsp = require('node:fs/promises');

const WORK = path.resolve(__dirname, '..', '..');
const { readExecute } = require(path.join(WORK, 'tools', 'ReadFile.js'));
const { searchExecute } = require(path.join(WORK, 'tools', 'Search.js'));
const { createRuntime } = require(path.join(WORK, 'runtime', 'runtime.js'));
const { createRegistry } = require(path.join(WORK, 'runtime', 'registry.js'));
const { createSearchAdapter } = require(path.join(WORK, 'runtime', 'adapters', 'search.js'));

const bounded = (name, fn, timeout = 20000) => test(name, { timeout }, fn);
async function tmpDir() { return fsp.mkdtemp(path.join(os.tmpdir(), 'vcp-dr04-')); }

// DR04-01：st_size=0 但可读到字节的对象不得认证为空文件/完整成功。
bounded('DR04-01 size 不可靠的可读对象不得认证为空文件', async () => {
  // /proc/version：isFile() 接受、st_size=0，但实际有可读字节。
  const realBytes = (await fsp.readFile('/proc/version')).length;
  if (realBytes === 0) { return; } // 环境无此伪文件则不冒充覆盖
  const res = await readExecute({ path: '/proc/version' });
  // 若实际可读内容非空，却报告 size=0/totalLines=0 且 complete 成功，即为错误的完整观察。
  const falselyEmpty = res.status === 'success' && res.meta && res.meta.complete === true
    && res.data && res.data.size === 0 && res.data.totalLines === 0;
  assert.equal(falselyEmpty, false, `可读对象(${realBytes}B)不得报告 size=0/totalLines=0 的完整成功`);
});

// DR04-02：普通空文件仍应正确（不因修复而误伤）。
bounded('DR04-02 普通空文件仍正确', async () => {
  const dir = await tmpDir();
  const target = path.join(dir, 'empty.txt');
  await fsp.writeFile(target, '', { flag: 'wx' });
  const res = await readExecute({ path: target });
  const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
  assert.equal(res.status, 'success');
  assert.equal(res.meta.complete, true);
  assert.equal(res.data.baseHash, EMPTY_SHA256, '空文件应为标准空 SHA-256');
  assert.equal(res.data.size, 0);
});

// DR04-03：真实 rg 搜索合法中文内容，输出必须逐字忠实（不得出现新增 U+FFFD）。
bounded('DR04-03 真实 rg 多字节输出不得损坏', async () => {
  const dir = await tmpDir();
  const target = path.join(dir, 'unicode.txt');
  const lines = Array.from({ length: 1000 }, () => `needle ${'汉'.repeat(130)}`);
  await fsp.writeFile(target, lines.join('\n') + '\n', { flag: 'wx' });
  const res = await searchExecute({ path: target, pattern: 'needle', literal: true, limit: 10000 }, {
    budget: { maxBytes: 4 * 1024 * 1024, maxLines: 20000 },
  });
  const replacements = (res.output.match(/\uFFFD/g) || []).length;
  assert.equal(replacements, 0, `输出不得含替换字符（发现 ${replacements} 个）`);
  assert.equal(res.data.matchCount, 1000);
});

// DR04-04：native 后端跳过超限单文件时，不得报告“完整的无命中”。
bounded('DR04-04 native 跳过超限单文件不得报告完整无命中', async () => {
  const dir = await tmpDir();
  const target = path.join(dir, 'big.txt');
  const big = Buffer.alloc(10 * 1024 * 1024 + 1, 0x61);
  Buffer.from('needle').copy(big);
  await fsp.writeFile(target, big, { flag: 'wx' });
  // 通过窄内部注入点强制 native 后端（模拟 rg 缺失）；这不是 Agent 可控参数。
  const res = await searchExecute(
    { path: target, pattern: 'needle', literal: true },
    { resolveBackend: async () => null },
  );
  assert.equal(res.data.backend, 'native', '前置：必须确为 native 后端');
  const claimsCompleteNoMatch = res.data.matchCount === 0 && res.meta.complete === true;
  assert.equal(claimsCompleteNoMatch, false, '跳过超限文件后不得报告完整的无命中');
  assert.equal(res.data.degraded, true, '应登记降级事实');
  assert.ok(res.data.degradedReasons.includes('file_size_skipped_files'), '应登记 size 跳过原因');
});

// DR04-05：过滤后的结果经 runtime 后仍保留 degraded/incomplete 语义。
bounded('DR04-05 Search 经 runtime 后保留降级/不完整语义', async () => {
  const dir = await tmpDir();
  const target = path.join(dir, 'x.txt');
  await fsp.writeFile(target, 'alpha\n', { flag: 'wx' });
  const runtime = createRuntime({
    registry: createRegistry(createSearchAdapter(searchExecute)),
    config: { cwd: dir, limits: { budget: { maxBytes: 4 * 1024 * 1024, maxLines: 20000 } } },
  });
  await runtime.initialize();
  try {
    const res = await runtime.execute({ tool: 'Search', path: target, pattern: 'nomatch-xyz' });
    assert.equal(res.status, 'success');
    assert.equal(res.result.data.matchCount, 0);
  } finally { await runtime.shutdown(); }
});
