'use strict';
/**
 * tests/repair/R11-contract.test.cjs — 本轮修正确认（C1/C2/C3/C5/C6/C8 + M2/M3）。
 *
 * 守护对象：
 *   C1 createFailureResult 的 meta.complete / partialReason 不变量
 *   C2 file-evidence 取消必须归因 CANCELLED（不得闭合为 INTERNAL_ERROR）
 *   C3 Search 的 kind=none 一律 resubmitAllowed=false；reread 保留 true
 *   C5 needs_operator 不得携带动作/重提 hint（两处构造器一致）
 *   C6 partialReason 单一事实源（dto 与 result 同源）
 *   C8 native 恒定登记 cr_normalization_line_drift（去恒真死条件）
 *   M2/M3 manifest 含 Search 降级语义与 glob/context/cwd
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const W = path.resolve(__dirname, '..', '..');
const result = require(path.join(W, 'runtime', 'result.js'));
const dto = require(path.join(W, 'runtime', 'tasks', 'dto.js'));
const nextAction = require(path.join(W, 'runtime', 'next-action.js'));
const { buildNextAction } = require(path.join(W, 'runtime', 'tasks', 'results.js'));
const { finalizeSearchResult } = require(path.join(W, 'tools', 'Search.js'));
const { readBytesObservation } = require(path.join(W, 'Kernel', 'file-evidence.js'));
const { readExecute } = require(path.join(W, 'tools', 'ReadFile.js'));
const { editExecute } = require(path.join(W, 'tools', 'EditFile.js'));
const crypto = require('node:crypto');

// ── C1 ──────────────────────────────────────────────────────────────
test('R11-C1 终态失败默认 complete=true；显式 complete=false 必带 partialReason', () => {
  const done = result.createFailureResult({ tool: 'ReadFile', invocationId: 'i', code: 'NOT_FOUND', message: 'x' });
  assert.equal(done.status, 'error');
  assert.equal(done.meta.complete, true);
  assert.equal('partialReason' in done.meta, false);

  const pend = result.createFailureResult({ tool: 'ReadFile', invocationId: 'i', code: 'NOT_FOUND', complete: false });
  assert.equal(pend.meta.complete, false);
  assert.equal(pend.meta.partialReason, 'unknown');

  const bogus = result.createFailureResult({ tool: 'X', invocationId: 'i', code: 'NOT_FOUND', complete: false, partialReason: 'not_a_reason' });
  assert.equal(bogus.meta.partialReason, 'unknown', '非法 partialReason 回落 unknown');

  const known = result.createFailureResult({ tool: 'X', invocationId: 'i', code: 'NOT_FOUND', complete: false, partialReason: 'running' });
  assert.equal(known.meta.partialReason, 'running');
});

// ── C2 ──────────────────────────────────────────────────────────────
test('R11-C2 取消归因 CANCELLED；ABORTED 不再是 file-evidence 的输出', () => {
  assert.equal(result.normalizeCode('CANCELLED'), 'CANCELLED');
  const src = fs.readFileSync(path.join(W, 'Kernel', 'file-evidence.js'), 'utf8');
  assert.doesNotMatch(src, /fail\('ABORTED'/, 'file-evidence 不得再抛非法码 ABORTED');
});

test('R11-C2b 读取中途取消 → 抛 CANCELLED（可归因，非 INTERNAL_ERROR）', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'r11-abort-'));
  const f = path.join(d, 'b.txt');
  fs.writeFileSync(f, 'x'.repeat(4096));
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => readBytesObservation(f, {
      signal: ac.signal,
      hooks: { open: async () => { const e = new Error('nope'); e.code = 'EPERM'; throw e; } },
    }),
    (e) => e.code === 'CANCELLED',
  );
  fs.rmSync(d, { recursive: true, force: true });
});

// ── C3 ──────────────────────────────────────────────────────────────
test('R11-C3 Search: none 一律 resubmitAllowed=false；reread 保留=true', () => {
  const requestArgs = { pattern: 'p', path: '.', limit: 100 };
  const byteNone = finalizeSearchResult({
    output: '', matchCount: 0, backend: 'native', truncation: { truncated: false },
    matchLimitReached: false, effectiveLimit: 100, requestArgs, degradedReasons: [], notices: [], collectionTruncated: true,
  });
  assert.equal(byteNone.data.nextAction.kind, 'none');
  assert.equal(byteNone.data.nextAction.resubmitAllowed, false);

  const capNone = finalizeSearchResult({
    output: 'x', matchCount: 10000, backend: 'native', truncation: { truncated: false },
    matchLimitReached: true, effectiveLimit: 10000, requestArgs, degradedReasons: [], notices: [],
  });
  assert.equal(capNone.data.nextAction.kind, 'none');
  assert.equal(capNone.data.nextAction.resubmitAllowed, false);

  const rere = finalizeSearchResult({
    output: 'x', matchCount: 100, backend: 'rg', truncation: { truncated: false },
    matchLimitReached: true, effectiveLimit: 100, requestArgs, degradedReasons: [], notices: [],
  });
  assert.equal(rere.data.nextAction.kind, 'reread');
  assert.equal(rere.data.nextAction.tool, 'Search');
  assert.equal(rere.data.nextAction.resubmitAllowed, true);
  assert.equal(rere.data.nextAction.args.path, '.');
});

// ── C4 ──────────────────────────────────────────────────────────────
test('R11-C4 next-action 不再自称唯一构造点；Search 复用统一构造器', () => {
  const src = fs.readFileSync(path.join(W, 'runtime', 'next-action.js'), 'utf8');
  assert.doesNotMatch(src, /— nextAction 固定形态的唯一构造点/);
  assert.match(src, /读取侧/);
  const searchSrc = fs.readFileSync(path.join(W, 'tools', 'Search.js'), 'utf8');
  assert.match(searchSrc, /require\('\.\.\/runtime\/next-action\.js'\)/);
  assert.doesNotMatch(searchSrc, /kind: 'none',\s*tool: null, args: null, resubmitAllowed: true/);
});

// ── C5 ──────────────────────────────────────────────────────────────
test('R11-C5 needs_operator 不得携带动作/重提 hint（两处构造器）', () => {
  for (const bad of ['如需新任务请使用新的请求键', '修正后可重试', '凭 handle 续查']) {
    assert.throws(() => buildNextAction({ kind: 'needs_operator', hint: bad }), /needs_operator hint/, `应拒绝: ${bad}`);
    assert.throws(() => nextAction.needsOperator({ hint: bad }), /needs_operator|must not/, `应拒绝: ${bad}`);
  }
  assert.doesNotThrow(() => buildNextAction({ kind: 'needs_operator', hint: '停止自动动作，交人工核对。' }));
  assert.doesNotThrow(() => nextAction.needsOperator({ hint: '停止自动动作，交人工核对。' }));
  // none 允许 resubmitAllowed=true（未提交、无副作用）
  assert.equal(buildNextAction({ kind: 'none', resubmitAllowed: true, hint: '任务未创建，可安全重试。' }).resubmitAllowed, true);
});

// ── C6 ──────────────────────────────────────────────────────────────
test('R11-C6 partialReason 单一事实源：dto 与 result 同源', () => {
  assert.equal(dto.PARTIAL_REASON.UNKNOWN, result.PARTIAL_REASONS.UNKNOWN);
  assert.equal(dto.PARTIAL_REASON.DEGRADED, result.PARTIAL_REASONS.DEGRADED);
  assert.equal(result.PARTIAL_REASONS.DEGRADED, 'degraded');
  const src = fs.readFileSync(path.join(W, 'runtime', 'tasks', 'dto.js'), 'utf8');
  assert.match(src, /require\('\.\.\/constants\/partial-reason\.js'\)/);
});

// ── C8 ──────────────────────────────────────────────────────────────
test('R11-C8 native 降级恒定登记 cr_normalization_line_drift（去恒真条件）', () => {
  const src = fs.readFileSync(path.join(W, 'tools', 'Search.js'), 'utf8');
  assert.doesNotMatch(src, /if \(pattern\) degradedReasons\.push\('cr_normalization_line_drift'\)/);
  assert.match(src, /degradedReasons\.push\('cr_normalization_line_drift'\)/);
  // 该原因不破坏完备性：complete 仍 true（仅登记）
  const r = finalizeSearchResult({
    output: 'm', matchCount: 1, backend: 'native', truncation: { truncated: false },
    matchLimitReached: false, effectiveLimit: 100, requestArgs: { pattern: 'x', path: '.' },
    degradedReasons: ['rg_missing', 'cr_normalization_line_drift'], notices: [],
  });
  assert.equal(r.data.degraded, true);
  assert.equal(r.meta.complete, true, '值漂移型降级不置 complete=false');
});

// ── C7 ──────────────────────────────────────────────────────────────
test('R11-C7 非 UTF-8 的 Read/Edit 均在 output 给出 iconv 转码提示（error.message 保持脱敏）', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'r11-c7-'));
  const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0a]); // GBK "中文\n"
  const f = path.join(d, 'gbk.txt');
  fs.writeFileSync(f, gbk);
  const h = crypto.createHash('sha256').update(gbk).digest('hex');
  const r = await readExecute({ path: 'gbk.txt' }, { cwd: d });
  assert.equal(r.error.code, 'UNSUPPORTED_CONTENT');
  assert.match(r.output, /iconv/);
  const e = await editExecute({ path: 'gbk.txt', expectedHash: h, edits: [{ oldText: 'x', newText: 'y' }] }, { cwd: d });
  assert.equal(e.error.code, 'UNSUPPORTED_CONTENT');
  assert.match(e.output, /iconv/, 'EditFile 也须在 output 给出转码提示');
  assert.deepEqual(fs.readFileSync(f), gbk, '拒绝时字节不得变化');
  fs.rmSync(d, { recursive: true, force: true });
});

// ── M2/M3 ───────────────────────────────────────────────────────────
test('R11-M manifest 含 Search 降级语义与 glob/context/cwd', () => {
  const m = JSON.parse(fs.readFileSync(path.join(W, 'plugin-manifest.json'), 'utf8'));
  const desc = m.capabilities.invocationCommands[0].description;
  assert.match(desc, /degradedReasons/);
  assert.match(desc, /partialReason="degraded"/);
  assert.match(desc, /- glob: string/);
  assert.match(desc, /- context: number/);
  assert.match(desc, /- cwd: string/);
  // 不得再声称 Search 在任何情况下均不受影响
  assert.doesNotMatch(desc, /Search 在任何情况下均不受影响/);
});
