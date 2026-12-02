'use strict';
/**
 * tests/repair/R03-contract.test.cjs — R03 原子发布与框架内验收（R03-01..R03-09）。
 *
 * 层级：L2（真实文件工具 + FS 故障点注入）。不触真实 systemd。
 * 断言在实现修复前应针对性失败；实现者不得修改本文件。
 *
 * 约定：工具层对“入参非法/前置条件不满足”可 throw 带 code 的 Error 或返回 protocol-v1 error；
 * invoke() 统一吸收两种表达。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');

const WORK = path.resolve(__dirname, '..', '..');
const { writeExecute } = require(path.join(WORK, 'tools', 'WriteFile.js'));
const { editExecute } = require(path.join(WORK, 'tools', 'EditFile.js'));
let atomic = null;
try { atomic = require(path.join(WORK, 'Kernel', 'atomic-write.js')); } catch { atomic = null; }

const bounded = (name, fn, timeout = 8000) => test(name, { timeout }, fn);
function mkroot(prefix = 'vcp-r03-') { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
function rmroot(root) { fs.rmSync(root, { recursive: true, force: true }); }
function sha(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
async function invoke(fn) { try { return await fn(); } catch (e) { return { status: 'error', error: { code: e && e.code, message: e && e.message }, thrown: e }; } }
const codeOf = (r) => r && r.error && r.error.code;
const mut = (r) => r && r.data && r.data.mutation;

bounded('R03-01 新建目标不存在；临时写后抛 ENOSPC → 目标不存在，state=not_committed，无目标残留', async () => {
  assert.ok(atomic && typeof atomic.publishFile === 'function', 'R03 必须提供 atomic-write.publishFile');
  const root = mkroot();
  try {
    const target = path.join(root, 'new.txt');
    const fh = { writeFile: async () => { const e = new Error('no space'); e.code = 'ENOSPC'; throw e; }, chmod: async () => {}, sync: async () => {}, close: async () => {} };
    const hooks = { open: async () => fh };
    await assert.rejects(() => atomic.publishFile(target, Buffer.from('ABC'), { replace: false, hooks }), (e) => e.publication && e.publication.state === 'not_committed');
    assert.equal(fs.existsSync(target), false, '目标不得存在');
    assert.equal(fs.readdirSync(root).some((f) => f.includes('vcp-tmp')), false, '准确临时名应被清理');
  } finally { rmroot(root); }
});

bounded('R03-02 新建目标已存在 → EEXIST 拒绝且原内容不变；link 原子不覆盖', async () => {
  const root = mkroot();
  try {
    const target = path.join(root, 'exists.txt');
    fs.writeFileSync(target, 'ORIGINAL');
    const r = await invoke(() => writeExecute({ path: 'exists.txt', content: 'NEW' }, { cwd: root }));
    assert.equal(r.status, 'error');
    assert.equal(fs.readFileSync(target, 'utf8'), 'ORIGINAL', '已存在内容不得被覆盖');
    assert.match(r.error.message, /exist/i);
  } finally { rmroot(root); }
});

bounded('R03-02b 跨进程并发竞争同一新目标：恰好一个发布者，另一个可解释拒绝，无混合内容', async () => {
  assert.ok(atomic && typeof atomic.publishFile === 'function', 'R03 必须提供 atomic-write.publishFile');
  const root = mkroot();
  try {
    const target = path.join(root, 'race.txt');
    const results = await Promise.allSettled([
      atomic.publishFile(target, Buffer.from('AAAA'), { replace: false }),
      atomic.publishFile(target, Buffer.from('BBBB'), { replace: false }),
    ]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter((r) => r.status === 'rejected');
    assert.equal(ok.length, 1, '恰好一个发布者');
    assert.equal(failed.length, 1, '另一个被拒绝');
    assert.ok(['EEXIST', 'not_committed'].includes(failed[0].reason.code) || failed[0].reason.publication, '拒绝可解释');
    const content = fs.readFileSync(target, 'utf8');
    assert.ok(content === 'AAAA' || content === 'BBBB', `不得混合内容，实际 ${content}`);
  } finally { rmroot(root); }
});

bounded('R03-03 link 抛 ENOTSUP/EXDEV → 不退回 copy/目标 wx 写；目标未发布；错误说明发布方式', async () => {
  assert.ok(atomic && typeof atomic.publishFile === 'function', 'R03 必须提供 atomic-write.publishFile');
  const root = mkroot();
  try {
    const target = path.join(root, 'nosupport.txt');
    const hooks = { link: async () => { const e = new Error('not supported'); e.code = 'ENOTSUP'; throw e; }, unlink: fs.promises.unlink, open: fs.promises.open };
    await assert.rejects(() => atomic.publishFile(target, Buffer.from('X'), { replace: false, hooks }), (e) => e.publication && e.publication.state === 'not_committed' && e.code === 'ENOTSUP');
    assert.equal(fs.existsSync(target), false, '不得退回 copy 或目标就地写');
  } finally { rmroot(root); }
});

bounded('R03-04 覆盖前 chmod/chown/fsync 失败 → 原内容/mode/uid/gid 不变；无 rename；不静默落 0644', async () => {
  assert.ok(atomic && typeof atomic.publishFile === 'function', 'R03 必须提供 atomic-write.publishFile');
  const root = mkroot();
  try {
    const target = path.join(root, 'perm.txt');
    fs.writeFileSync(target, 'KEEP');
    fs.chmodSync(target, 0o600);
    const stBefore = fs.statSync(target);
    let renamed = false;
    for (const failAt of ['chmod', 'sync']) {
      const fh = {
        writeFile: async () => {},
        chmod: async () => { if (failAt === 'chmod') { const e = new Error('EACCES'); e.code = 'EACCES'; throw e; } },
        chown: async () => {},
        sync: async () => { if (failAt === 'sync') { const e = new Error('EIO'); e.code = 'EIO'; throw e; } },
        close: async () => {},
      };
      const hooks = { open: async () => fh, rename: async () => { renamed = true; } };
      await assert.rejects(() => atomic.publishFile(target, Buffer.from('NEW'), { replace: true, hooks }));
    }
    assert.equal(renamed, false, '不得发生 rename');
    assert.equal(fs.readFileSync(target, 'utf8'), 'KEEP');
    const stAfter = fs.statSync(target);
    assert.equal(stAfter.mode & 0o777, 0o600, 'mode 不得被静默改成 0644');
    assert.equal(stAfter.uid, stBefore.uid);
    assert.equal(stAfter.gid, stBefore.gid);
  } finally { rmroot(root); }
});

bounded('R03-05 正常新建/覆盖/编辑：真实字节回读 hash 相等；mutation committed/verified/confirmed', async () => {
  const root = mkroot();
  try {
    // 新建
    const w1 = await invoke(() => writeExecute({ path: 'a.txt', content: 'hello' }, { cwd: root }));
    assert.equal(w1.status, 'success', JSON.stringify(w1));
    assert.equal(sha(fs.readFileSync(path.join(root, 'a.txt'))), sha(Buffer.from('hello')));
    assert.equal(mut(w1).state, 'committed');
    assert.equal(mut(w1).verified, true);
    assert.equal(mut(w1).durability, 'confirmed');
    // 含 NUL 内容（Write 验证不得误走文本拒绝器）
    const w2 = await invoke(() => writeExecute({ path: 'nul.bin', content: 'A\u0000B' }, { cwd: root }));
    assert.equal(w2.status, 'success', JSON.stringify(w2));
    assert.deepEqual(fs.readFileSync(path.join(root, 'nul.bin')), Buffer.from([0x41, 0x00, 0x42]));
    assert.equal(mut(w2).verified, true);
    // 空内容
    const w3 = await invoke(() => writeExecute({ path: 'empty.txt', content: '', overwrite: true }, { cwd: root }));
    assert.equal(w3.status, 'success');
    assert.equal(mut(w3).verified, true);
    // 覆盖：mode 保留
    fs.chmodSync(path.join(root, 'a.txt'), 0o640);
    const w4 = await invoke(() => writeExecute({ path: 'a.txt', content: 'world', overwrite: true }, { cwd: root }));
    assert.equal(w4.status, 'success');
    assert.equal(fs.statSync(path.join(root, 'a.txt')).mode & 0o777, 0o640, '覆盖应保留既有普通权限位');
    // 编辑
    const e1 = await invoke(() => editExecute({ path: 'a.txt', expectedHash: sha(fs.readFileSync(path.join(root, 'a.txt'))), edits: [{ oldText: 'world', newText: 'WORLD' }] }, { cwd: root }));
    assert.equal(e1.status, 'success', JSON.stringify(e1));
    assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'WORLD');
    assert.equal(mut(e1).verified, true);
    assert.equal(e1.data.postHash, sha(fs.readFileSync(path.join(root, 'a.txt'))), 'postHash 必须是回读观察值');
  } finally { rmroot(root); }
});

bounded('R03-06 发布已成功但回读 EIO/不同字节 → error/IO_ERROR，state=committed，无第二次写/回滚/删除', async () => {
  const root = mkroot();
  try {
    const target = path.join(root, 'rb.txt');
    const hooks = { readBack: async () => { const e = new Error('io'); e.code = 'EIO'; throw e; } };
    const r = await invoke(() => writeExecute({ path: 'rb.txt', content: 'PAYLOAD' }, { cwd: root, hooks }));
    assert.equal(r.status, 'error');
    assert.equal(codeOf(r), 'IO_ERROR');
    assert.equal(mut(r).state, 'committed');
    assert.equal(mut(r).verified, false);
    assert.equal(mut(r).resubmitAllowed, false);
    // 目标已发布、不得被回滚或删除
    assert.deepEqual(fs.readFileSync(target), Buffer.from('PAYLOAD'));

    const root2 = mkroot();
    try {
      const t2 = path.join(root2, 'rb2.txt');
      const hooks2 = { readBack: async (t) => ({ bytes: Buffer.from('DIFFERENT'), hash: sha(Buffer.from('DIFFERENT')), stat: fs.statSync(t), path: t }) };
      const r2 = await invoke(() => writeExecute({ path: 'rb2.txt', content: 'EXPECTED' }, { cwd: root2, hooks: hooks2 }));
      assert.equal(r2.status, 'error');
      assert.equal(mut(r2).state, 'committed');
      assert.equal(mut(r2).verified, false);
      assert.deepEqual(fs.readFileSync(t2), Buffer.from('EXPECTED'), '不得第二次写');
    } finally { rmroot(root2); }
  } finally { rmroot(root); }
});

bounded('R03-07 发布成功但父目录 fsync 失败 → durability=unconfirmed，不得 success complete', async () => {
  assert.ok(atomic && typeof atomic.publishFile === 'function', 'R03 必须提供 atomic-write.publishFile');
  const root = mkroot();
  try {
    const target = path.join(root, 'dur.txt');
    const hooks = { fsyncDir: async () => { const e = new Error('dir fsync'); e.code = 'EIO'; throw e; } };
    const res = await atomic.publishFile(target, Buffer.from('DATA'), { replace: true, hooks });
    assert.equal(res.state, 'committed');
    assert.equal(res.durability, 'unconfirmed');
    // 工具层面：回读一致但 durability 不明 → error，不得 success complete
    const r = await invoke(() => writeExecute({ path: 'dur.txt', content: 'X', overwrite: true }, { cwd: root, hooks }));
    assert.equal(r.status, 'error', JSON.stringify(r));
    assert.equal(mut(r).durability, 'unconfirmed');
    assert.equal(r.meta.complete, false);
    assert.deepEqual(fs.readFileSync(target), Buffer.from('X'), '已提交事实保持');
  } finally { rmroot(root); }
});

bounded('R03-08 发布后 unlink 临时名失败 → 不删目标；其余满足则仍成功；临时清理失败记为警告', async () => {
  assert.ok(atomic && typeof atomic.publishFile === 'function', 'R03 必须提供 atomic-write.publishFile');
  const root = mkroot();
  try {
    const target = path.join(root, 'tmpclean.txt');
    const hooks = { unlink: async () => { const e = new Error('busy'); e.code = 'EBUSY'; throw e; } };
    const res = await atomic.publishFile(target, Buffer.from('CONTENT'), { replace: false, hooks });
    assert.equal(res.state, 'committed');
    assert.ok(Array.isArray(res.warnings) && res.warnings.length >= 1, '临时清理失败应记警告');
    assert.deepEqual(fs.readFileSync(target), Buffer.from('CONTENT'), '目标不得被删除');

    // 工具层面：写后回读一致 → 仍为 success（临时清理失败不把结果改成“未提交”）
    const r = await invoke(() => writeExecute({ path: 'tmpclean2.txt', content: 'OK' }, { cwd: root, hooks: { unlink: async () => { const e = new Error('busy'); e.code = 'EBUSY'; throw e; } } }));
    assert.equal(r.status, 'success', JSON.stringify(r));
    assert.equal(mut(r).state, 'committed');
  } finally { rmroot(root); }
});

bounded('R03-09 发布调用抛无法确认未生效的 IO 错误 → state=unknown；无盲目重试；输入 postHash 不冒充观测', async () => {
  assert.ok(atomic && typeof atomic.publishFile === 'function', 'R03 必须提供 atomic-write.publishFile');
  const root = mkroot();
  try {
    const target = path.join(root, 'unk.txt');
    // rename 抛 EIO（无法证明未生效）→ unknown
    const hooks = { rename: async () => { const e = new Error('io'); e.code = 'EIO'; throw e; } };
    await assert.rejects(() => atomic.publishFile(target, Buffer.from('X'), { replace: true, hooks }), (e) => e.publication && e.publication.state === 'unknown');

    // 工具层面 unknown：错误结果 + 不重发；data.mutation.observedHash 不得由输入计算冒充
    const r = await invoke(() => writeExecute({ path: 'unk2.txt', content: 'ZZZ' }, { cwd: root, hooks: { link: async () => { const e = new Error('io'); e.code = 'EIO'; throw e; } } }));
    assert.equal(r.status, 'error');
    assert.equal(mut(r).state, 'unknown');
    assert.equal(mut(r).resubmitAllowed, false);
    assert.equal(mut(r).observedHash, null, '不得拿输入计算值冒充回读值');
  } finally { rmroot(root); }
});
