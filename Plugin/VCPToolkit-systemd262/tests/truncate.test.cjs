'use strict';
/**
 * tests/truncate.test.cjs — 双闸裁剪（Kernel/truncate.js）。
 *
 * 守护对象：truncateHead / truncateTail / makeTruncator。
 * 契约：行数闸与字节闸任一先到先裁；永不返回半行（head）；
 *       单行本身超字节闸 → firstLineExceedsLimit 标记（供 ReadFile 走 F-4 可读前缀路径）。
 * UTF-8 边界：truncateStringToBytesFromEnd 不得切坏多字节字符。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const T = require(path.join(__dirname, '..', 'Kernel', 'truncate.js'));

test('truncateHead：预算内逐字返回，truncated=false', () => {
  const r = T.truncateHead('a\nb\nc', { maxLines: 10, maxBytes: 1024 });
  assert.equal(r.content, 'a\nb\nc');
  assert.equal(r.truncated, false);
  assert.equal(r.truncatedBy, null);
  assert.equal(r.outputLines, 3);
});

test('truncateHead：行数闸先到 → truncatedBy=lines', () => {
  const r = T.truncateHead('l1\nl2\nl3\nl4\nl5', { maxLines: 2, maxBytes: 1024 });
  assert.equal(r.truncated, true);
  assert.equal(r.truncatedBy, 'lines');
  assert.equal(r.outputLines, 2);
  assert.equal(r.content, 'l1\nl2');
});

test('truncateHead：字节闸先到 → truncatedBy=bytes', () => {
  const r = T.truncateHead('aaaa\nbbbb\ncccc', { maxLines: 100, maxBytes: 9 });
  assert.equal(r.truncated, true);
  assert.equal(r.truncatedBy, 'bytes');
  assert.ok(Buffer.byteLength(r.content, 'utf-8') <= 9);
});

test('truncateHead：首行本身超字节闸 → firstLineExceedsLimit=true，正文为空', () => {
  const big = 'x'.repeat(200);
  const r = T.truncateHead(big, { maxLines: 100, maxBytes: 50 });
  assert.equal(r.truncated, true);
  assert.equal(r.truncatedBy, 'bytes');
  assert.equal(r.firstLineExceedsLimit, true);
  assert.equal(r.content, '');
  assert.equal(r.outputLines, 0);
});

test('truncateHead：永不返回半行（截断点总是行边界）', () => {
  const src = Array.from({ length: 10 }, (_, i) => `line-${i}`).join('\n');
  const r = T.truncateHead(src, { maxLines: 100, maxBytes: 20 });
  const kept = r.content.split('\n');
  for (const l of kept) assert.match(l, /^line-\d+$/);
});

test('truncateTail：保结尾，行数闸生效', () => {
  const r = T.truncateTail('a\nb\nc\nd', { maxLines: 2, maxBytes: 1024 });
  assert.equal(r.truncated, true);
  assert.equal(r.content, 'c\nd');
  assert.equal(r.truncatedBy, 'lines');
});

test('truncateTail：首行（从尾数）超字节闸 → 返回可读后缀且 lastLinePartial=true', () => {
  const r = T.truncateTail('x'.repeat(100), { maxLines: 10, maxBytes: 20 });
  assert.equal(r.truncated, true);
  assert.equal(r.truncatedBy, 'bytes');
  assert.equal(r.lastLinePartial, true);
  assert.ok(Buffer.byteLength(r.content, 'utf-8') <= 20);
});

test('UTF-8 边界：truncateStringToBytesFromEnd 不切坏多字节字符', () => {
  const s = '中'.repeat(10); // 每个汉字 3 字节
  const out = T.truncateStringToBytesFromEnd(s, 10); // 10 字节无法容纳 4 个完整汉字(12B)
  // 结果必须是合法 UTF-8 且不超过预算
  assert.ok(Buffer.byteLength(out, 'utf-8') <= 10);
  assert.equal(Buffer.from(out, 'utf-8').toString('utf-8'), out); // 可逆 = 无坏字节
  assert.ok(out.length < 4);
});

test('makeTruncator：注入预算后双闸默认值生效，可被单次 opts 覆盖', () => {
  const tr = T.makeTruncator({ maxBytes: 1024, maxLines: 3 });
  assert.equal(tr.maxBytes, 1024);
  assert.equal(tr.maxLines, 3);
  assert.equal(tr.truncateHead('a\nb\nc\nd').truncatedBy, 'lines');
  // 单次覆盖
  assert.equal(tr.truncateHead('a\nb\nc\nd', { maxLines: 10 }).truncated, false);
});

test('makeTruncator：非法预算兜底下界（maxBytes>=1024, maxLines>=1）', () => {
  const tr = T.makeTruncator({ maxBytes: 5, maxLines: 0 });
  assert.equal(tr.maxBytes, 1024);
  assert.equal(tr.maxLines, 1);
});

test('truncateLine：超长行加 [truncated] 后缀', () => {
  assert.deepEqual(T.truncateLine('short', 10), { text: 'short', wasTruncated: false });
  const r = T.truncateLine('x'.repeat(20), 5);
  assert.equal(r.wasTruncated, true);
  assert.match(r.text, /^xxxxx\.\.\. \[truncated\]$/);
});
