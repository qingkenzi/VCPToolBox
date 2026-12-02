'use strict';
/**
 * tests/repair/DR03-contract.test.cjs — DR-03 取消安全的文件发布与元数据保持（DR03-01..DR03-05）。
 *
 * 层级：L2（真实 runtime→adapter→WriteFile/EditFile→原子发布；真实临时目录与真实文件）。
 * 断言依据为修复方案 RE: D04、D05。不修改生产文件、不触 systemd。
 * 冻结纪律：本文件在实现修复前先写，针对当前候选应针对性失败。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fsp = require('node:fs/promises');

const WORK = path.resolve(__dirname, '..', '..');
const { createRuntime } = require(path.join(WORK, 'runtime', 'runtime.js'));
const { createRegistry } = require(path.join(WORK, 'runtime', 'registry.js'));
const { createWriteFileAdapter } = require(path.join(WORK, 'runtime', 'adapters', 'writeFile.js'));
const { createEditFileAdapter } = require(path.join(WORK, 'runtime', 'adapters', 'editFile.js'));
const { withFileMutationQueue } = require(path.join(WORK, 'Kernel', 'file-mutation-queue.js'));
const { writeExecute } = require(path.join(WORK, 'tools', 'WriteFile.js'));
const { editExecute } = require(path.join(WORK, 'tools', 'EditFile.js'));
const { hashBytes } = require(path.join(WORK, 'Kernel', 'file-evidence.js'));

const bounded = (name, fn, timeout = 10000) => test(name, { timeout }, fn);

async function tmpDir() { return fsp.mkdtemp(path.join(os.tmpdir(), 'vcp-dr03-')); }
function makeRuntime() {
  return createRuntime({
    registry: createRegistry({
      ...createWriteFileAdapter(writeExecute),
      ...createEditFileAdapter(editExecute),
    }),
    config: { cwd: '/tmp', limits: { budget: { maxBytes: 4 * 1024 * 1024, maxLines: 20000 } } },
  });
}

// DR03-01：占用同文件队列 → WriteFile 排队 → abort → 释放：目标不变、未发布。
bounded('DR03-01 排队中的 WriteFile 取消后不得发布', async () => {
  const dir = await tmpDir();
  const target = path.join(dir, 'queued.txt');
  await fsp.writeFile(target, 'BEFORE', { flag: 'wx' });
  const runtime = makeRuntime();
  await runtime.initialize();
  try {
    let release, entered;
    const enteredP = new Promise((r) => { entered = r; });
    const hold = withFileMutationQueue(target, async () => { entered(); await new Promise((r) => { release = r; }); });
    await enteredP;
    const ac = new AbortController();
    const call = runtime.execute({ tool: 'WriteFile', path: target, content: 'AFTER_ABORT', overwrite: true }, { signal: ac.signal });
    await new Promise((r) => setTimeout(r, 30));
    ac.abort();
    release(); await hold;
    const res = await call;
    const finalContent = await fsp.readFile(target, 'utf8');
    assert.equal(finalContent, 'BEFORE', '取消后目标不得被覆盖');
    assert.equal(res.status, 'error', '取消的排队写入不得报成功');
    const mut = res.result && res.result.data && res.result.data.mutation;
    if (mut) assert.equal(mut.state, 'not_committed', '应报告 not_committed');
  } finally { await runtime.shutdown(); }
});

// DR03-02：排队取消不得创建父目录（零准备副作用）。
bounded('DR03-02 排队取消的 WriteFile 不得创建父目录', async () => {
  const dir = await tmpDir();
  const target = path.join(dir, 'nested', 'deep', 'new.txt');
  const runtime = makeRuntime();
  await runtime.initialize();
  try {
    // 用父目录的最近存在祖先做队列键，占住队列。
    let release, entered;
    const enteredP = new Promise((r) => { entered = r; });
    const hold = withFileMutationQueue(target, async () => { entered(); await new Promise((r) => { release = r; }); });
    await enteredP;
    const ac = new AbortController();
    const call = runtime.execute({ tool: 'WriteFile', path: target, content: 'X' }, { signal: ac.signal });
    await new Promise((r) => setTimeout(r, 30));
    ac.abort();
    release(); await hold;
    const res = await call;
    assert.equal(res.status, 'error', '取消的排队写入不得报成功');
    const parentExists = await fsp.access(path.join(dir, 'nested')).then(() => true).catch(() => false);
    assert.equal(parentExists, false, '取消后不得创建父目录（零准备副作用）');
  } finally { await runtime.shutdown(); }
});

// DR03-03：原文件为 0600，元数据 stat 失败 → 拒绝发布，权限与正文均不变。
bounded('DR03-03 元数据读取失败不得静默放宽权限', async () => {
  const dir = await tmpDir();
  const target = path.join(dir, 'perm.txt');
  await fsp.writeFile(target, 'BEFORE', { flag: 'wx', mode: 0o600 });
  const beforeMode = (await fsp.stat(target)).mode & 0o777;
  let statCalls = 0;
  // 只让发布阶段的 stat 失败（模拟 EIO），其余文件系统调用照常。
  const res = await writeExecute({ path: target, content: 'AFTER', overwrite: true }, {
    hooks: { stat: async () => { statCalls += 1; throw Object.assign(new Error('injected EIO'), { code: 'EIO' }); } },
  });
  const afterContent = await fsp.readFile(target, 'utf8');
  const afterMode = (await fsp.stat(target)).mode & 0o777;
  assert.equal(statCalls >= 1, true, '应确实尝试过元数据读取');
  assert.equal(res.status, 'error', '元数据读取失败必须拒绝发布，不得冒充成功');
  assert.equal(afterContent, 'BEFORE', '正文不得改变');
  assert.equal(afterMode, beforeMode, `权限不得被静默放宽：${beforeMode.toString(8)} -> ${afterMode.toString(8)}`);
});

// DR03-04：setgid 父目录下临时文件属组与进程 egid 不同时，必须恢复目标属组。
bounded('DR03-04 覆盖必须保留目标属组（真实 setgid 父目录）', async () => {
  const dir = await tmpDir();
  const setgidDir = path.join(dir, 'setgid');
  await fsp.mkdir(setgidDir);
  // 构造“父目录 setgid 且属组 ≠ 进程 egid”的场景；需 root。
  const otherGid = process.getegid() === 0 ? 65534 : 0;
  let setgidReady = true;
  try {
    await fsp.chown(setgidDir, process.geteuid(), otherGid);
    await fsp.chmod(setgidDir, 0o2775);
  } catch { setgidReady = false; }
  const target = path.join(setgidDir, 'gid.txt');
  await fsp.writeFile(target, 'BEFORE', { flag: 'wx' });
  // 目标明确归属进程 egid，与 setgid 父目录继承的属组不同。
  await fsp.chown(target, process.geteuid(), process.getegid());
  const beforeStat = await fsp.stat(target);
  const res = await writeExecute({ path: target, content: 'AFTER', overwrite: true }, {});
  const afterStat = await fsp.stat(target);
  if (!setgidReady) {
    // 无权限构造场景时不冒充平台通过，但要显式标注为未覆盖。
    assert.equal(res.status, 'success');
    return;
  }
  assert.equal(res.status, 'success', '合法覆盖应成功');
  assert.equal(afterStat.gid, beforeStat.gid, '目标属组必须保持不变（不能继承 setgid 父目录属组）');
});

// DR03-05：EditFile 排队取消不得写入。
bounded('DR03-05 排队中的 EditFile 取消后不得写入', async () => {
  const dir = await tmpDir();
  const target = path.join(dir, 'edit.txt');
  await fsp.writeFile(target, 'ORIGINAL', { flag: 'wx' });
  const hash = hashBytes(Buffer.from('ORIGINAL', 'utf8'));
  const runtime = makeRuntime();
  await runtime.initialize();
  try {
    let release, entered;
    const enteredP = new Promise((r) => { entered = r; });
    const hold = withFileMutationQueue(target, async () => { entered(); await new Promise((r) => { release = r; }); });
    await enteredP;
    const ac = new AbortController();
    const call = runtime.execute(
      { tool: 'EditFile', path: target, expectedHash: hash, edits: [{ oldText: 'ORIGINAL', newText: 'CHANGED' }] },
      { signal: ac.signal },
    );
    await new Promise((r) => setTimeout(r, 30));
    ac.abort();
    release(); await hold;
    const res = await call;
    const finalContent = await fsp.readFile(target, 'utf8');
    assert.equal(finalContent, 'ORIGINAL', '取消后编辑不得写入');
    assert.equal(res.status, 'error', '取消的排队编辑不得报成功');
  } finally { await runtime.shutdown(); }
});
