'use strict';
/**
 * tests/repair/R02-contract.test.cjs — R02 完整文件观察与编辑前置条件（R02-01..R02-12）。
 *
 * 层级：L2（真实文件工具 + 故障注入）。不触真实 systemd。
 * 断言在实现修复前应针对性失败；实现者不得修改本文件。
 *
 * 约定：本仓库工具层对“入参非法/前置条件不满足”既有两种合法表达——直接 throw 带
 * code 的 Error（由 runtime 归一为 protocol-v1），或返回 protocol-v1 error 结果。
 * 本测试用 invoke() 统一吸收两种表达，只断言**错误码语义**（不得是 TypeError/INTERNAL_ERROR）。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const crypto = require('node:crypto');

const WORK = path.resolve(__dirname, '..', '..');
const { readExecute } = require(path.join(WORK, 'tools', 'ReadFile.js'));
const { editExecute } = require(path.join(WORK, 'tools', 'EditFile.js'));
const { writeExecute } = require(path.join(WORK, 'tools', 'WriteFile.js'));
const { resolveToCwd } = require(path.join(WORK, 'Kernel', 'path-utils.js'));
// file-evidence.js 是 R02 新增模块；在上一批候选上尚不存在。
// 用惰性 require 让“工具面向”的断言仍能逐个红，而不是被一个模块加载错误整体遮蔽。
let evidence = null;
try { evidence = require(path.join(WORK, 'Kernel', 'file-evidence.js')); } catch { evidence = null; }

const bounded = (name, fn, timeout = 8000) => test(name, { timeout }, fn);

function mkroot(prefix = 'vcp-r02-') { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
function sha(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function rmroot(root) { fs.rmSync(root, { recursive: true, force: true }); }

/** 吸收 throw 与 return 两种表达，统一成 {status, error:{code,message}}。 */
async function invoke(fn) {
  try {
    const r = await fn();
    if (r && typeof r === 'object' && r.status) return r;
    return r;
  } catch (e) {
    return { status: 'error', error: { code: e && e.code, message: e && e.message }, thrown: e };
  }
}
const codeOf = (r) => r && r.error && r.error.code;

// ───────────────────────── R02-01 完整 SHA-256 ─────────────────────────
bounded('R02-01 空/中文/BOM/ASCII：hash=独立 crypto SHA-256 全字节 64hex，BOM 不被丢弃', async () => {
  const root = mkroot();
  try {
    const cases = { empty: Buffer.alloc(0), ascii: Buffer.from('hello world\n'), chinese: Buffer.from('中文内容\n'), bom: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('abc')]) };
    for (const [name, buf] of Object.entries(cases)) {
      const p = path.join(root, name);
      fs.writeFileSync(p, buf);
      const r = await readExecute({ path: name }, { cwd: root });
      assert.equal(r.status, 'success', `${name} 应 success`);
      assert.equal(r.data.baseHash, sha(buf), `${name} 应等于全字节 SHA-256`);
      assert.match(r.data.baseHash, /^[0-9a-f]{64}$/);
      assert.match(r.output, new RegExp(`FILE_HASH: ${sha(buf)}`));
      assert.doesNotMatch(r.output, /sample/i);
      if (name === 'bom') assert.ok(r.output.includes('\uFEFFabc'), 'BOM 不得被无声丢弃');
    }
    const er = await readExecute({ path: 'empty' }, { cwd: root });
    assert.equal(er.data.baseHash, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  } finally { rmroot(root); }
});

// ───────────────────────── R02-02 版本绑定 CONFLICT ─────────────────────────
bounded('R02-02 大文件中段被外部改动后用旧 hash 编辑 → CONFLICT、零写入、不还原外部改动', async () => {
  const root = mkroot();
  try {
    const file = path.join(root, 'big.txt');
    const body = 'BEGIN\n' + 'a'.repeat(20000) + '\nEND\n';
    fs.writeFileSync(file, body);
    const oldHash = sha(Buffer.from(body));
    const changed = body.slice(0, 10000 + 6) + 'Z' + body.slice(10000 + 7);
    fs.writeFileSync(file, changed);
    const before = fs.readFileSync(file);
    const r = await invoke(() => editExecute({ path: 'big.txt', expectedHash: oldHash, edits: [{ oldText: 'BEGIN', newText: 'START' }] }, { cwd: root }));
    assert.equal(r.status, 'error');
    assert.equal(codeOf(r), 'CONFLICT');
    assert.equal(r.data.actualHash, sha(before));
    assert.equal(r.data.mutation.state, 'not_committed');
    assert.equal(r.data.mutation.resubmitAllowed, false);
    assert.deepEqual(fs.readFileSync(file), before, '外部改动不得被回滚、编辑不得发生');
  } finally { rmroot(root); }
});

// ───────────────────────── R02-03 expectedHash 形态 ─────────────────────────
bounded('R02-03 Edit 缺 hash/12hex/非hex → 写入前 INVALID_ARGUMENT；合法大写64hex 接受', async () => {
  const root = mkroot();
  try {
    const file = path.join(root, 'e.txt');
    fs.writeFileSync(file, 'alpha\n');
    const real = sha(fs.readFileSync(file));
    for (const bad of [undefined, 'abc123def456', 'zz'.repeat(32), '1234']) {
      const r = await invoke(() => editExecute({ path: 'e.txt', expectedHash: bad, edits: [{ oldText: 'alpha', newText: 'beta' }] }, { cwd: root }));
      assert.equal(r.status, 'error', `expectedHash=${bad} 应拒绝`);
      assert.equal(codeOf(r), 'INVALID_ARGUMENT');
      assert.match(r.error.message, /64|ReadFile|SHA-256/i);
    }
    assert.equal(fs.readFileSync(file, 'utf8'), 'alpha\n', '非法 hash 不得写入');
    const upper = real.toUpperCase();
    const ok = await invoke(() => editExecute({ path: 'e.txt', expectedHash: upper, edits: [{ oldText: 'alpha', newText: 'beta' }] }, { cwd: root }));
    assert.equal(ok.status, 'success', '合法大写 64hex 应按同值接受');
    assert.equal(fs.readFileSync(file, 'utf8'), 'beta\n');
  } finally { rmroot(root); }
});

// ───────────────────────── R02-04 并发编辑 ─────────────────────────
bounded('R02-04 同队列并发两个 Edit 用同一旧 hash → 至多一个成功，另一个 CONFLICT，无半写', async () => {
  const root = mkroot();
  try {
    const file = path.join(root, 'c.txt');
    fs.writeFileSync(file, 'one\ntwo\n');
    const h = sha(fs.readFileSync(file));
    const mk = (oldT, newT) => invoke(() => editExecute({ path: 'c.txt', expectedHash: h, edits: [{ oldText: oldT, newText: newT }] }, { cwd: root }));
    const [a, b] = await Promise.all([mk('one', 'ONE'), mk('two', 'TWO')]);
    const okCount = [a, b].filter((r) => r.status === 'success').length;
    const conflictCount = [a, b].filter((r) => r.status === 'error' && codeOf(r) === 'CONFLICT').length;
    assert.equal(okCount, 1, '恰好一个成功');
    assert.equal(conflictCount, 1, '另一个为 CONFLICT');
    const final = fs.readFileSync(file, 'utf8');
    assert.ok(final === 'ONE\ntwo\n' || final === 'one\nTWO\n', `最终内容应为单次提交结果，实际 ${JSON.stringify(final)}`);
  } finally { rmroot(root); }
});

// ───────────────────────── R02-05 非法 UTF-8 / 0xff（含 .log） ─────────────────────────
bounded('R02-05 0xff 与 4096 后非法 UTF-8：txt/log 均 Read/Edit 拒绝，字节不变', async () => {
  const root = mkroot();
  try {
    for (const name of ['x.txt', 'x.log']) {
      const p = path.join(root, name);
      const buf = Buffer.alloc(5000, 0x61);
      buf[100] = 0xff;
      buf[4099] = 0xc3; buf[4100] = 0x28;
      fs.writeFileSync(p, buf);
      const before = fs.readFileSync(p);
      const rr = await invoke(() => readExecute({ path: name }, { cwd: root }));
      assert.equal(rr.status, 'error', `${name} Read 应拒绝`);
      assert.equal(codeOf(rr), 'UNSUPPORTED_CONTENT');
      assert.doesNotMatch(rr.output || '', /\uFFFD/, '不得把 ff 替换成 U+FFFD 后交付');
      const er = await invoke(() => editExecute({ path: name, expectedHash: sha(before), edits: [{ oldText: 'aaa', newText: 'bbb' }] }, { cwd: root }));
      assert.equal(er.status, 'error', `${name} Edit 应拒绝`);
      assert.equal(codeOf(er), 'UNSUPPORTED_CONTENT');
      assert.deepEqual(fs.readFileSync(p), before, `${name} 字节不得变化`);
    }
  } finally { rmroot(root); }
});

// ───────────────────────── R02-06 NUL 任意位置 ─────────────────────────
bounded('R02-06 NUL 位于开头及第 4500 字节 → 均 UNSUPPORTED_CONTENT（不只查前 512B）', async () => {
  const root = mkroot();
  try {
    const a = path.join(root, 'nul-head.bin'); fs.writeFileSync(a, Buffer.concat([Buffer.from([0]), Buffer.from('rest')]));
    const bBuf = Buffer.alloc(5000, 0x62); bBuf[4499] = 0;
    const b = path.join(root, 'nul-late.bin'); fs.writeFileSync(b, bBuf);
    for (const name of ['nul-head.bin', 'nul-late.bin']) {
      const r = await invoke(() => readExecute({ path: name }, { cwd: root }));
      assert.equal(r.status, 'error', `${name} 应拒绝`);
      assert.equal(codeOf(r), 'UNSUPPORTED_CONTENT');
    }
  } finally { rmroot(root); }
});

// ───────────────────────── R02-07 O_NOATIME 失败降级 ─────────────────────────
bounded('R02-07 O_NOATIME EPERM→普通打开成功；普通打开也失败→真实权限错误（保留保护标志）', async () => {
  assert.ok(evidence && typeof evidence.readBytesObservation === 'function', 'R02 必须提供 file-evidence.readBytesObservation');
  const root = mkroot();
  try {
    const p = path.join(root, 'oa.txt'); fs.writeFileSync(p, 'content');
    const calls = [];
    const openFn = async (file, flags) => {
      calls.push(flags);
      if (flags & fs.constants.O_NOATIME) { const e = new Error('EPERM'); e.code = 'EPERM'; throw e; }
      return fsp.open(file, flags);
    };
    const obs = await evidence.readBytesObservation(p, { hooks: { open: openFn } });
    assert.equal(obs.bytes.toString(), 'content');
    assert.ok(calls[0] & fs.constants.O_NOATIME, '首次必须尝试 O_NOATIME');
    assert.equal(calls[1] & fs.constants.O_NOATIME, 0, '降级必须移除 O_NOATIME');
    assert.ok((calls[1] & fs.constants.O_NONBLOCK), '必须保留 O_NONBLOCK 保护标志');

    const openFn2 = async (file, flags) => {
      if (flags & fs.constants.O_NOATIME) { const e = new Error('EPERM'); e.code = 'EPERM'; throw e; }
      const e = new Error('EACCES'); e.code = 'EACCES'; throw e;
    };
    await assert.rejects(() => evidence.readBytesObservation(p, { hooks: { open: openFn2 } }), (e) => e.code === 'EACCES');
  } finally { rmroot(root); }
});

// ───────────────────────── R02-08 分块读/短读/中途变化 ─────────────────────────
bounded('R02-08 2B+3B 读全 5B；2B+0B → CONFLICT；size/ino 中途变化 → CONFLICT；句柄关闭', async () => {
  assert.ok(evidence && typeof evidence.readBytesObservation === 'function', 'R02 必须提供 file-evidence.readBytesObservation');
  const root = mkroot();
  try {
    const p = path.join(root, 'chunk.bin'); fs.writeFileSync(p, Buffer.from('HELLO'));
    let closed = 0;
    const realOpen = fsp.open;
    const openFn = async (f, flags) => {
      const h = await realOpen(f, flags);
      const origClose = h.close.bind(h);
      h.close = async () => { closed++; return origClose(); };
      return h;
    };
    let n = 0;
    const readSplit = async (buf, off, len, pos) => { n++; const chunk = n === 1 ? 2 : 3; const slice = Buffer.from('HELLO').subarray(off, off + chunk); slice.copy(buf, off); return { bytesRead: slice.length }; };
    const ok = await evidence.readBytesObservation(p, { hooks: { open: openFn, read: readSplit } });
    assert.equal(ok.bytes.toString(), 'HELLO');
    assert.equal(closed, 1, '句柄必须关闭');
    let m = 0;
    const readZero = async (buf, off) => { m++; if (m === 1) { Buffer.from('HE').copy(buf, off); return { bytesRead: 2 }; } return { bytesRead: 0 }; };
    await assert.rejects(() => evidence.readBytesObservation(p, { hooks: { read: readZero } }), (e) => e.code === 'CONFLICT');
    await assert.rejects(() => evidence.readBytesObservation(p, { hooks: { statAfter: (st) => ({ ...st, ino: st.ino + 1, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, isFile: () => true }) } }), (e) => e.code === 'CONFLICT');
  } finally { rmroot(root); }
});

// ───────────────────────── R02-09 链接拒绝 ─────────────────────────
bounded('R02-09 link→target 及断链：Edit/Write overwrite 均拒绝，link 仍为 link，target 不变', async () => {
  const root = mkroot();
  try {
    const target = path.join(root, 'target.txt'); fs.writeFileSync(target, 'orig');
    fs.symlinkSync(target, path.join(root, 'link.txt'));
    fs.symlinkSync(path.join(root, 'nope'), path.join(root, 'broken.txt'));
    const targetBefore = fs.readFileSync(target);
    for (const name of ['link.txt', 'broken.txt']) {
      const er = await invoke(() => editExecute({ path: name, expectedHash: 'a'.repeat(64), edits: [{ oldText: 'x', newText: 'y' }] }, { cwd: root }));
      assert.equal(er.status, 'error', `${name} Edit 应拒绝`);
      assert.equal(codeOf(er), 'INVALID_ARGUMENT');
      const wr = await invoke(() => writeExecute({ path: name, content: 'z', overwrite: true }, { cwd: root }));
      assert.equal(wr.status, 'error', `${name} Write overwrite 应拒绝`);
      assert.equal(codeOf(wr), 'INVALID_ARGUMENT');
      assert.ok(fs.lstatSync(path.join(root, name)).isSymbolicLink(), `${name} 必须仍为链接`);
    }
    assert.deepEqual(fs.readFileSync(target), targetBefore, 'target 不得变化');
  } finally { rmroot(root); }
});

// ───────────────────────── R02-10 行尾 ─────────────────────────
bounded('R02-10 LF、CRLF+BOM 正常；混合行尾/裸CR 编辑拒绝零写入，不全文件归一', async () => {
  const root = mkroot();
  try {
    const lf = path.join(root, 'lf.txt'); fs.writeFileSync(lf, 'a\nb\n');
    const lfh = sha(fs.readFileSync(lf));
    assert.equal((await invoke(() => editExecute({ path: 'lf.txt', expectedHash: lfh, edits: [{ oldText: 'b', newText: 'B' }] }, { cwd: root }))).status, 'success');
    assert.equal(fs.readFileSync(lf, 'utf8'), 'a\nB\n');

    const crlf = path.join(root, 'crlf.txt'); fs.writeFileSync(crlf, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('x\r\ny\r\n')]));
    const crlfh = sha(fs.readFileSync(crlf));
    const cr = await invoke(() => editExecute({ path: 'crlf.txt', expectedHash: crlfh, edits: [{ oldText: 'y', newText: 'Y' }] }, { cwd: root }));
    assert.equal(cr.status, 'success');
    assert.deepEqual(fs.readFileSync(crlf), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('x\r\nY\r\n')]), 'CRLF+BOM 应保留');

    const mixed = path.join(root, 'mixed.txt'); fs.writeFileSync(mixed, 'a\r\nb\nc\n');
    const mixedBefore = fs.readFileSync(mixed);
    const mr = await invoke(() => editExecute({ path: 'mixed.txt', expectedHash: sha(mixedBefore), edits: [{ oldText: 'c', newText: 'C' }] }, { cwd: root }));
    assert.equal(mr.status, 'error');
    assert.equal(codeOf(mr), 'INVALID_ARGUMENT');
    assert.deepEqual(fs.readFileSync(mixed), mixedBefore, '混合行尾拒绝且零写入');

    const bare = path.join(root, 'bare.txt'); fs.writeFileSync(bare, 'a\rb\n');
    const bareBefore = fs.readFileSync(bare);
    const br = await invoke(() => editExecute({ path: 'bare.txt', expectedHash: sha(bareBefore), edits: [{ oldText: 'b', newText: 'B' }] }, { cwd: root }));
    assert.equal(br.status, 'error');
    assert.deepEqual(fs.readFileSync(bare), bareBefore, '裸 CR 拒绝且零写入');
  } finally { rmroot(root); }
});

// ───────────────────────── R02-11 edits 形态 ─────────────────────────
bounded('R02-11 edits 缺 newText/null/非string；aaa 中 aa；重叠块 → INVALID_ARGUMENT 且零写入', async () => {
  const root = mkroot();
  try {
    const file = path.join(root, 'ed.txt'); fs.writeFileSync(file, 'aaa\nxxx\nyyy\n');
    const before = fs.readFileSync(file);
    const h = sha(before);
    const cases = [
      { edits: [{ oldText: 'a' }] },
      { edits: [{ oldText: 'a', newText: null }] },
      { edits: [{ oldText: 'a', newText: 5 }] },
      { edits: [{ oldText: 'aa', newText: 'z' }] },
      { edits: [{ oldText: 'aaa', newText: 'A' }, { oldText: 'aa', newText: 'B' }] },
    ];
    for (const c of cases) {
      const r = await invoke(() => editExecute({ path: 'ed.txt', expectedHash: h, ...c }, { cwd: root }));
      assert.equal(r.status, 'error', JSON.stringify(c));
      assert.equal(codeOf(r), 'INVALID_ARGUMENT', `${JSON.stringify(c)} → 实际 ${codeOf(r)}`);
    }
    assert.deepEqual(fs.readFileSync(file), before, '所有非法形态均零写入');
  } finally { rmroot(root); }
});

// ───────────────────────── R02-12 路径与逃逸 ─────────────────────────
bounded('R02-12 多级缺失父目录可解析；经更高层 symlink 逃逸被拒且未在外部建/写', async () => {
  const root = mkroot();
  try {
    const outside = mkroot('vcp-r02-out-');
    try {
      const target = resolveToCwd('a/b/c/file.txt', root);
      assert.equal(target, path.join(root, 'a', 'b', 'c', 'file.txt'));
      fs.symlinkSync(outside, path.join(root, 'sublink'));
      assert.throws(() => resolveToCwd('sublink/evil.txt', root), (e) => e.code === 'INVALID_ARGUMENT');
      const wr = await invoke(() => writeExecute({ path: 'sublink/evil.txt', content: 'x' }, { cwd: root }));
      assert.equal(wr.status, 'error');
      assert.equal(fs.existsSync(path.join(outside, 'evil.txt')), false, '外部不得被写入');
    } finally { rmroot(outside); }
  } finally { rmroot(root); }
});
