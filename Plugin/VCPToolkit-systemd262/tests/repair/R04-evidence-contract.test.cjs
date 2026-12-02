'use strict';
/**
 * tests/repair/R04-evidence-contract.test.cjs — P1：Search 返回版本化证据（R04-10..R04-14）。
 *
 * 层级：L2/L3（真实 Search(rg/native) + 真实文件系统 + 真实 EditFile/ReadFile）。不触 systemd。
 * 断言在实现修复前应针对性失败；实现者不得修改本文件（R00.4 冻结纪律）。
 *
 * 设计依据：`修正执行包/提案-P01-版本化证据与日志故障降级.md` §2。
 * 核心不变量（同源 / 有界 / 不参与 complete / 路径口径 / 无条件性）。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');

const WORK = path.resolve(__dirname, '..', '..');
const { searchExecute } = require(path.join(WORK, 'tools', 'Search.js'));
const { editExecute } = require(path.join(WORK, 'tools', 'EditFile.js'));
const { readExecute } = require(path.join(WORK, 'tools', 'ReadFile.js'));

const bounded = (name, fn, timeout = 20000) => test(name, { timeout }, fn);
function mkroot(prefix = 'vcp-r04ev-') { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
function rmroot(root) { fs.rmSync(root, { recursive: true, force: true }); }
function sha(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
const codeOf = (r) => r && r.error && r.error.code;

// ── R04-10：命中文件的证据 sha256 必须与 ReadFile 的 [FILE_HASH] 同源 ──
bounded('R04-10 Search 命中 → data.evidence 带该文件 sha256，且与 ReadFile 的 [FILE_HASH] 逐字节相等', async () => {
  const root = mkroot();
  try {
    const body = 'function target() {\n    return UNIQUE_TOKEN_10;\n}\n';
    fs.writeFileSync(path.join(root, 'a.js'), body);

    const s = await searchExecute({ pattern: 'UNIQUE_TOKEN_10', path: root, limit: 10 }, { cwd: root });
    assert.equal(s.status, 'success');
    assert.ok(Array.isArray(s.data.evidence), 'data.evidence 必须存在且为数组');
    const ev = s.data.evidence.find((e) => String(e.path).endsWith('a.js'));
    assert.ok(ev, `evidence 应含 a.js，实际 ${JSON.stringify(s.data.evidence)}`);
    assert.equal(ev.sha256, sha(Buffer.from(body)), 'evidence.sha256 必须是全文 SHA-256（同源）');
    assert.equal(ev.versioned, true);

    // 与 ReadFile 的输出逐字节相等（同源事实，不是两份实现）
    const r = await readExecute({ path: 'a.js' }, { cwd: root, budget: { maxLines: 1000, maxBytes: 100000 } });
    const hashFromRead = (r.output.match(/\[FILE_HASH: ([0-9a-f]{64})\]/) || [])[1];
    assert.equal(ev.sha256, hashFromRead, 'Search 与 ReadFile 必须给出同一个全文 hash');
  } finally { rmroot(root); }
});

// ── R04-11：证据是「可用 token」——可直接作 EditFile.expectedHash，无需先 ReadFile ──
bounded('R04-11 用 evidence.sha256 直接调 EditFile 成功（省掉一轮 ReadFile）', async () => {
  const root = mkroot();
  try {
    const body = 'function target() {\n    return UNIQUE_TOKEN_11;\n}\n';
    fs.writeFileSync(path.join(root, 'a.js'), body);

    const s = await searchExecute({ pattern: 'UNIQUE_TOKEN_11', path: root, limit: 10 }, { cwd: root });
    const ev = s.data.evidence.find((e) => String(e.path).endsWith('a.js'));
    assert.ok(ev && ev.versioned === true);

    // 只用 Search 结果（hash + 输出里可见的整行）完成编辑，全程不 ReadFile
    const shown = s.output.split('\n').find((l) => l.includes('UNIQUE_TOKEN_11'));
    const oldText = shown.replace(/^.*?:(\d+): /, (m, n) => ''); // 去掉 "path:line: " 前缀，保留原缩进
    const r = await editExecute(
      { path: ev.path, expectedHash: ev.sha256, edits: [{ oldText, newText: '    return UNIQUE_TOKEN_11_CHANGED;' }] },
      { cwd: root },
    );
    assert.equal(r.status, 'success', `EditFile 应成功，实际 ${JSON.stringify(r.error)}`);
    assert.ok(fs.readFileSync(path.join(root, 'a.js'), 'utf8').includes('UNIQUE_TOKEN_11_CHANGED'));
  } finally { rmroot(root); }
});

// ── R04-12：有界 —— 文件数/单文件/总量三重硬界，且不把 Search 变成失败 ──
bounded('R04-12 有界证据：≤24 文件、单文件 >1MiB 标 reason、总量封顶；Search 整体仍 success 且 complete 不变', async () => {
  const root = mkroot();
  try {
    // 30 个命中文件（> 24 上限）
    for (let i = 0; i < 30; i++) {
      fs.writeFileSync(path.join(root, `f${String(i).padStart(2, '0')}.txt`), `hit-COMMON-TOKEN\n${'x'.repeat(10)}\n`);
    }
    // 一个 >1MiB 的命中文件（应被标记而不是读取）
    fs.writeFileSync(path.join(root, 'big.txt'), 'hit-COMMON-TOKEN\n' + 'y'.repeat(1100 * 1024) + '\n');

    const s = await searchExecute({ pattern: 'COMMON-TOKEN', path: root, limit: 100 }, { cwd: root });
    assert.equal(s.status, 'success', '证据观察失败不得让 Search 失败');
    assert.ok(Array.isArray(s.data.evidence));
    assert.ok(s.data.evidence.length <= 24, `evidence 应 ≤24，实际 ${s.data.evidence.length}`);
    const big = s.data.evidence.find((e) => String(e.path).endsWith('big.txt'));
    if (big) {
      assert.equal(big.versioned, false);
      assert.equal(big.sha256, null);
      assert.equal(big.reason, 'evidence_file_too_large');
    }
    // complete 判定不受 evidence 影响：本查询未截断 → 仍 complete
    assert.equal(s.meta.complete, true);
  } finally { rmroot(root); }
});

// ── R04-13：路径口径 —— evidence.path 相对 cwd；cwd 外不给 hash、不泄绝对路径 ──
bounded('R04-13 evidence.path 相对 cwd；cwd 之外标 outside_cwd 且不给 sha256、不外泄绝对路径', async () => {
  const root = mkroot();
  try {
    const inside = path.join(root, 'sub');
    fs.mkdirSync(inside);
    fs.writeFileSync(path.join(inside, 'in.txt'), 'TOKEN13 inside\n');
    const outsideDir = mkroot('vcp-r04ev-out-');
    fs.writeFileSync(path.join(outsideDir, 'out.txt'), 'TOKEN13 outside\n');

    // cwd=root, 搜索 path 指向 root（能覆盖到 sub/in.txt），再单测一个 cwd 外文件
    const s = await searchExecute({ pattern: 'TOKEN13', path: root, limit: 10 }, { cwd: root });
    const inEv = s.data.evidence.find((e) => String(e.path).includes('in.txt'));
    assert.ok(inEv, `应含 in.txt，实际 ${JSON.stringify(s.data.evidence)}`);
    assert.ok(!path.isAbsolute(inEv.path), 'path 必须相对 cwd');
    assert.equal(inEv.path, path.join('sub', 'in.txt').replace(/\\/g, '/'));
    assert.equal(inEv.versioned, true);

    // 直接以 cwd 外目录为搜索根 → 该文件在 cwd 之外
    const so = await searchExecute({ pattern: 'TOKEN13', path: outsideDir, limit: 10 }, { cwd: root });
    const outEv = so.data.evidence.find((e) => String(e.path).includes('out.txt'));
    assert.ok(outEv, `应含 out.txt，实际 ${JSON.stringify(so.data.evidence)}`);
    assert.equal(outEv.versioned, false);
    assert.equal(outEv.reason, 'outside_cwd');
    assert.equal(outEv.sha256, null);
    assert.ok(!JSON.stringify(outEv).includes(outsideDir), '不得外泄 cwd 之外的绝对路径');
  } finally { rmroot(root); }
});

// ── R04-14：无条件性 —— 截断（complete=false）时 evidence 仍必须存在（防被改成"仅未截断时给"）──
bounded('R04-14 字节截断（complete=false）时 evidence 仍存在且同形（无条件性）', async () => {
  const root = mkroot();
  try {
    // 造会被字节预算截断的宽匹配：单行会被 truncateLine 砍到 300 字符，
    // 故需多行总量 > 预算下界（makeTruncator 最小 1024B）。
    const lines = [];
    for (let i = 0; i < 20; i++) lines.push(`WIDE_TOKEN_${i}_` + 'z'.repeat(120));
    fs.writeFileSync(path.join(root, 'w.txt'), lines.join('\n') + '\n');
    const s = await searchExecute(
      { pattern: 'WIDE_TOKEN_', path: root, limit: 100 },
      { cwd: root, budget: { maxBytes: 1024, maxLines: 1000 } }, // 正文预算 1KiB < 总量 → 截断
    );
    assert.equal(s.meta.complete, false, '本用例应触发截断');
    assert.equal(s.data.truncated, true, '应标记正文截断');
    assert.ok(Array.isArray(s.data.evidence), '截断时证据仍必须存在（无条件）');
    const ev = s.data.evidence.find((e) => String(e.path).endsWith('w.txt'));
    assert.ok(ev, `截断时 evidence 应含 w.txt，实际 ${JSON.stringify(s.data.evidence)}`);
    assert.equal(ev.sha256, sha(fs.readFileSync(path.join(root, 'w.txt'))), '截断不影响证据完整性');
  } finally { rmroot(root); }
});
