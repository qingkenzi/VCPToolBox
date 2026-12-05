'use strict';
/**
 * tests/editfile-anchor-range.test.cjs — Wave 3：EditFile 首尾唯一锚点区间替换专项回归。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { editExecute, prepareEditArguments, applyEdits } = require('../tools/EditFile.js');

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

test('prepareEditArguments: 支持 {startAnchor, endAnchor, newText} 的数组、单对象与 JSON 字符串三种形态', () => {
  const one = [{ startAnchor: 'BEGIN', endAnchor: 'END', newText: 'REPLACED' }];
  assert.deepEqual(prepareEditArguments({ path: 'f', edits: one }).edits, one);
  assert.deepEqual(prepareEditArguments({ path: 'f', edits: one[0] }).edits, one);
  assert.deepEqual(prepareEditArguments({ path: 'f', edits: JSON.stringify(one) }).edits, one);
  assert.deepEqual(prepareEditArguments({ path: 'f', edits: JSON.stringify(one[0]) }).edits, one);
});

test('editExecute(anchor range): 支持大段区间替换、空串删除、与 oldText 混合编辑及 CRLF/BOM 保持', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-edit-anchor-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const file = path.join(dir, 'demo.js');
  const bom = '\ufeff';
  const initial = [
    'const header = 1;',
    '// BEGIN_BLOCK_A',
    'function legacyA() {',
    '  return 42;',
    '}',
    '// END_BLOCK_A',
    'const mid = 2;',
    '// BEGIN_BLOCK_B',
    'const temp = true;',
    '// END_BLOCK_B',
    'module.exports = { header, mid };',
  ].join('\r\n') + '\r\n';
  fs.writeFileSync(file, bom + initial, 'utf8');
  const h1 = sha256(fs.readFileSync(file));

  // 1. 混合使用 oldText 与 startAnchor/endAnchor（含空串删除）
  const r1 = await editExecute({
    path: file,
    expectedHash: h1,
    edits: [
      { oldText: 'const header = 1;', newText: 'const header = 10;' },
      { startAnchor: '// BEGIN_BLOCK_A', endAnchor: '// END_BLOCK_A', newText: 'const extractedA = require("./a");' },
      { startAnchor: '// BEGIN_BLOCK_B\r\n', endAnchor: '// END_BLOCK_B\r\n', newText: '' },
    ],
  }, { cwd: dir });

  assert.equal(r1.status, 'success');
  assert.equal(r1.data.editCount, 3);
  const afterBuf = fs.readFileSync(file);
  assert.equal(afterBuf[0], 0xef);
  assert.equal(afterBuf[1], 0xbb);
  assert.equal(afterBuf[2], 0xbf);
  const afterText = afterBuf.subarray(3).toString('utf8');
  assert.ok(afterText.includes('\r\n'), 'must preserve CRLF line endings');
  assert.equal(afterText, [
    'const header = 10;',
    'const extractedA = require("./a");',
    'const mid = 2;',
    'module.exports = { header, mid };',
  ].join('\r\n') + '\r\n');
  assert.equal(r1.data.postHash, sha256(afterBuf));
});

test('editExecute / applyEdits(anchor range): 拒绝混传、缺失、不唯一、乱序、重叠与空转', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-edit-anchor-err-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const file = path.join(dir, 'bad.txt');
  const content = 'dup\nSTART\nbody\nEND\ndup\n';
  fs.writeFileSync(file, content, 'utf8');
  const hash = sha256(Buffer.from(content, 'utf8'));

  const badEdits = [
    // oldText 与锚点混传
    [{ oldText: 'START', startAnchor: 'START', endAnchor: 'END', newText: 'x' }],
    // 缺 endAnchor 或空串
    [{ startAnchor: 'START', newText: 'x' }],
    [{ startAnchor: '', endAnchor: 'END', newText: 'x' }],
    [{ startAnchor: 'START', endAnchor: '', newText: 'x' }],
    // 锚点找不到
    [{ startAnchor: 'NOPE', endAnchor: 'END', newText: 'x' }],
    [{ startAnchor: 'START', endAnchor: 'NOPE', newText: 'x' }],
    // 锚点不唯一
    [{ startAnchor: 'dup', endAnchor: 'END', newText: 'x' }],
    [{ startAnchor: 'START', endAnchor: 'dup', newText: 'x' }],
    // 乱序（endAnchor 在 startAnchor 之前）
    [{ startAnchor: 'END', endAnchor: 'START', newText: 'x' }],
    // 首尾锚点重叠
    [{ startAnchor: 'START\nb', endAnchor: 'body', newText: 'x' }],
    // 多条编辑区间重叠
    [
      { startAnchor: 'START', endAnchor: 'END', newText: 'x' },
      { oldText: 'body', newText: 'y' },
    ],
    // 空转（替换结果与原文完全相同）
    [{ startAnchor: 'START', endAnchor: 'END', newText: 'START\nbody\nEND' }],
  ];

  for (const edits of badEdits) {
    await assert.rejects(
      () => editExecute({ path: file, expectedHash: hash, edits }, { cwd: dir }),
      (e) => e && e.code === 'INVALID_ARGUMENT',
      `should reject ${JSON.stringify(edits)}`,
    );
  }

  // 重叠重复匹配（aaa 中的 aa）也必须拒绝
  assert.throws(
    () => applyEdits('aaa\nEND\n', [{ startAnchor: 'aa', endAnchor: 'END', newText: 'x' }], 'overlap.txt'),
    (e) => e && e.code === 'INVALID_ARGUMENT',
  );

  // 文件内容全程零写入
  assert.equal(fs.readFileSync(file, 'utf8'), content);
});