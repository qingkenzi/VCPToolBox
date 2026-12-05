'use strict';
/**
 * tests/readfile-ranges.test.cjs — Wave 2：ReadFile 单文件多区间只读（ranges）专项回归。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { decodeReadArgs } = require('../runtime/decode.js');
const { readExecute } = require('../tools/ReadFile.js');
const { createSessionState } = require('../runtime/session-state.js');
const { projectProtocolV1ForAI } = require('../runtime/ai-projection.js');

test('decodeReadArgs: 支持 ranges 原生数组、JSON 字符串与 {start,end} 对象形态', () => {
  const a = decodeReadArgs({ path: 'a.js', ranges: [[1, 10], [50, 60]] });
  assert.deepEqual(a, { path: 'a.js', ranges: [[1, 10], [50, 60]] });

  const b = decodeReadArgs({ path: 'a.js', ranges: '[[2, 5], {"start": "10", "end": "15"}]' });
  assert.deepEqual(b, { path: 'a.js', ranges: [[2, 5], [10, 15]] });

  const sha = 'a'.repeat(64);
  const c = decodeReadArgs({ path: 'a.js', ranges: [[1, 3]], expectedHash: sha.toUpperCase() });
  assert.deepEqual(c, { path: 'a.js', ranges: [[1, 3]], expectedHash: sha });
});

test('decodeReadArgs: 拒绝 ranges 与 paths/offset/limit 混传及非法区间', () => {
  const badCases = [
    { paths: ['a.js'], ranges: [[1, 2]] },
    { path: 'a.js', ranges: [[1, 2]], offset: 1 },
    { path: 'a.js', ranges: [[1, 2]], limit: 10 },
    { path: 'a.js', ranges: [] },
    { path: 'a.js', ranges: 'not-json' },
    { path: 'a.js', ranges: [[10, 5]] },
    { path: 'a.js', ranges: [[0, 5]] },
    { path: 'a.js', ranges: [[1]] },
    { path: 'a.js', ranges: Array.from({ length: 21 }, (_, i) => [i + 1, i + 1]) },
  ];
  for (const input of badCases) {
    assert.throws(() => decodeReadArgs(input), (e) => e && e.code === 'INVALID_ARGUMENT', `should reject ${JSON.stringify(input)}`);
  }
});

test('readExecute(ranges): 一次拉回多段内容、钳制尾行、入账全文哈希并校验越界与 CAS', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-ranges-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const file = path.join(dir, 'sample.txt');
  const lines = Array.from({ length: 20 }, (_, i) => `line-${i + 1}`);
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');

  // 1. 多区间正常读取 + 末尾区间自动钳制到总行数
  const res = await readExecute({ path: file, ranges: [[1, 3], [18, 99]] }, { cwd: dir });
  assert.equal(res.status, 'success');
  assert.equal(res.meta.complete, true);
  assert.equal(res.data.totalLines, 20);
  assert.equal(res.data.outputLines, 6);
  assert.deepEqual(res.data.ranges, [[1, 3], [18, 20]]);
  assert.match(res.data.baseHash, /^[0-9a-f]{64}$/);
  assert.match(res.output, /=== \[L1-L3\/20\] ===\nline-1\nline-2\nline-3/);
  assert.match(res.output, /=== \[L18-L20\/20\] ===\nline-18\nline-19\nline-20/);
  assert.match(res.output, new RegExp(`\\[FILE_HASH: ${res.data.baseHash}\\]`));

  // 2. 与 session-state 联动：ranges 读取同样自动入账全文 SHA-256，供后续 EditFile 免手抄哈希
  const state = createSessionState();
  const prep = state.prepareInboundArgs({ tool: 'ReadFile', path: file, ranges: [[1, 3], [18, 99]] }, 'scope-r');
  assert.equal(prep.ok, true);
  state.recordProtocolV1HashState({ ...res, tool: 'ReadFile' }, prep.hashContext);
  const cached = state.lookupFileHash('scope-r', file);
  assert.equal(cached && cached.sha256, res.data.baseHash);

  // 3. AI 投影干净透传 ranges、剥离 FILE_HASH
  const parts = projectProtocolV1ForAI({ ...res, tool: 'ReadFile' }, { sessionState: state });
  const header = JSON.parse(parts[0].text.slice('[header]\n'.length));
  assert.deepEqual(header.data.ranges, [[1, 3], [18, 20]]);
  assert.equal(header.data.baseHash, undefined);
  assert.doesNotMatch(parts[1].text, /\[FILE_HASH:/);

  // 4. expectedHash 冲突拒收
  const conflict = await readExecute({ path: file, ranges: [[1, 2]], expectedHash: '0'.repeat(64) }, { cwd: dir });
  assert.equal(conflict.status, 'error');
  assert.equal(conflict.error.code, 'CONFLICT');

  // 5. 起始行超出文件总行数 → INVALID_ARGUMENT
  await assert.rejects(
    () => readExecute({ path: file, ranges: [[25, 30]] }, { cwd: dir }),
    (e) => e && e.code === 'INVALID_ARGUMENT',
  );
});

test('readExecute(ranges): 超出会话预算时标记 complete=false 并返回 nextAction.kind=none', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-ranges-cap-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const file = path.join(dir, 'big.txt');
  const lines = Array.from({ length: 40 }, (_, i) => `L${i + 1}:${'x'.repeat(120)}`);
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');

  const res = await readExecute(
    { path: file, ranges: [[1, 15], [20, 35]] },
    { cwd: dir, budget: { maxBytes: 1024, maxLines: 100 } },
  );
  assert.equal(res.status, 'success');
  assert.equal(res.meta.complete, false);
  assert.equal(res.meta.partialReason, 'limit');
  assert.equal(res.data.truncated, true);
  assert.equal(res.data.nextAction.kind, 'none');
  assert.equal(res.data.nextAction.resubmitAllowed, false);
});