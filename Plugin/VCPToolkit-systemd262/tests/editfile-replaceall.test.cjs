'use strict';
/**
 * tests/editfile-replaceall.test.cjs — EditFile 单条 edit 可选 replaceAll 专项回归。
 *
 * 覆盖：
 *  - replaceAll: true 对原文所有非重叠匹配一次性替换（newText 包含 oldText 不递归/不死循环）；
 *  - 缺省 / false 严格保持 oldText 全局唯一，多处命中仍 INVALID_ARGUMENT 且零写入；
 *  - replaceAll 非布尔值、与 startAnchor/endAnchor 混传、命中 0 次均 INVALID_ARGUMENT 且零写入；
 *  - 与隐式哈希账本联动（省略 expectedHash 的宿主直连路径）。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { editExecute, prepareEditArguments, applyEdits } = require('../tools/EditFile.js');
const { decodeEditArgs } = require('../runtime/adapters/editFile.js');
const { createToolkitInstance } = require('../VCPToolkit.js');

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function mkTemp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-replaceall-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('prepareEditArguments / decodeEditArgs: edits 项里的 replaceAll 原样保留', () => {
  const items = [{ oldText: 'a', newText: 'b', replaceAll: true }];
  assert.deepEqual(prepareEditArguments({ path: 'f', edits: items }).edits, items);
  assert.deepEqual(prepareEditArguments({ path: 'f', edits: items[0] }).edits, items);
  assert.deepEqual(prepareEditArguments({ path: 'f', edits: JSON.stringify(items) }).edits, items);
  // adapter 只透传 edits，不逐项解码（replaceAll 由工具唯一判定）。
  assert.deepEqual(decodeEditArgs({ path: 'f', edits: items }).edits, items);
});

test('editExecute(replaceAll: true): 多处一次性替换，newText 包含 oldText 也不递归', async (t) => {
  const dir = mkTemp(t);
  const file = path.join(dir, 'multi.txt');
  const initial = 'foo bar foo baz foo\n';
  fs.writeFileSync(file, initial, 'utf8');
  const h1 = sha256(fs.readFileSync(file));

  const res = await editExecute({
    path: file,
    expectedHash: h1,
    edits: [{ oldText: 'foo', newText: 'foo-foo', replaceAll: true }],
  }, { cwd: dir });

  assert.equal(res.status, 'success');
  assert.equal(res.data.editCount, 1);
  // 3 处匹配各替换一次；若递归替换会变成 6 个以上片段。
  assert.equal(fs.readFileSync(file, 'utf8'), 'foo-foo bar foo-foo baz foo-foo\n');
  assert.equal(res.data.postHash, sha256(fs.readFileSync(file)));
  assert.equal((fs.readFileSync(file, 'utf8').match(/foo-foo/g) || []).length, 3);
});

test('applyEdits(replaceAll: true): 非重叠语义（aaa 中的 aa 只替换首个，不重叠回溯）', () => {
  const out = applyEdits('aaa\n', [{ oldText: 'aa', newText: 'X', replaceAll: true }], 'overlap.txt');
  assert.equal(out.next, 'Xa\n');
  // 缺省（未给 replaceAll）时同一输入必须拒绝：oldText 不再唯一。
  assert.throws(
    () => applyEdits('aaa\n', [{ oldText: 'aa', newText: 'X' }], 'overlap.txt'),
    (e) => e && e.code === 'INVALID_ARGUMENT',
  );
});

test('replaceAll 缺省 / false：多处命中仍 INVALID_ARGUMENT 且零写入', async (t) => {
  const dir = mkTemp(t);
  const file = path.join(dir, 'dup.txt');
  const content = 'dup\ndup\ndup\n';
  fs.writeFileSync(file, content, 'utf8');
  const hash = sha256(fs.readFileSync(file));

  for (const edit of [
    { oldText: 'dup', newText: 'x' },
    { oldText: 'dup', newText: 'x', replaceAll: false },
  ]) {
    await assert.rejects(
      () => editExecute({ path: file, expectedHash: hash, edits: [edit] }, { cwd: dir }),
      (e) => e && e.code === 'INVALID_ARGUMENT',
      `should reject ${JSON.stringify(edit)}`,
    );
    assert.equal(fs.readFileSync(file, 'utf8'), content, '拒绝时必须零写入');
  }
});

test('replaceAll 非布尔值：INVALID_ARGUMENT 且零写入', async (t) => {
  const dir = mkTemp(t);
  const file = path.join(dir, 'bool.txt');
  const content = 'a b a\n';
  fs.writeFileSync(file, content, 'utf8');
  const hash = sha256(fs.readFileSync(file));

  for (const bad of ['true', 1, 0, null, {}, []]) {
    await assert.rejects(
      () => editExecute({
        path: file,
        expectedHash: hash,
        edits: [{ oldText: 'a', newText: 'x', replaceAll: bad }],
      }, { cwd: dir }),
      (e) => e && e.code === 'INVALID_ARGUMENT',
      `should reject replaceAll=${JSON.stringify(bad)}`,
    );
    assert.equal(fs.readFileSync(file, 'utf8'), content, '拒绝时必须零写入');
  }
});

test('replaceAll: true 与 startAnchor/endAnchor 混传：INVALID_ARGUMENT 且零写入', async (t) => {
  const dir = mkTemp(t);
  const file = path.join(dir, 'anchor.txt');
  const content = 'BEGIN\nbody\nEND\n';
  fs.writeFileSync(file, content, 'utf8');
  const hash = sha256(fs.readFileSync(file));

  await assert.rejects(
    () => editExecute({
      path: file,
      expectedHash: hash,
      edits: [{ startAnchor: 'BEGIN', endAnchor: 'END', newText: 'x', replaceAll: true }],
    }, { cwd: dir }),
    (e) => e && e.code === 'INVALID_ARGUMENT',
  );
  assert.equal(fs.readFileSync(file, 'utf8'), content);
});

test('replaceAll: true 命中 0 次：INVALID_ARGUMENT 且零写入；命中 1 次正常替换', async (t) => {
  const dir = mkTemp(t);
  const file = path.join(dir, 'zero.txt');
  const content = 'alpha beta\n';
  fs.writeFileSync(file, content, 'utf8');
  const hash = sha256(fs.readFileSync(file));

  await assert.rejects(
    () => editExecute({
      path: file,
      expectedHash: hash,
      edits: [{ oldText: 'gamma', newText: 'x', replaceAll: true }],
    }, { cwd: dir }),
    (e) => e && e.code === 'INVALID_ARGUMENT',
  );
  assert.equal(fs.readFileSync(file, 'utf8'), content, '命中 0 次不得静默成功');

  const ok = await editExecute({
    path: file,
    expectedHash: hash,
    edits: [{ oldText: 'beta', newText: 'BETA', replaceAll: true }],
  }, { cwd: dir });
  assert.equal(ok.status, 'success');
  assert.equal(fs.readFileSync(file, 'utf8'), 'alpha BETA\n');
});

test('replaceAll: true 与其他 edit 区间重叠：INVALID_ARGUMENT 且零写入', async (t) => {
  const dir = mkTemp(t);
  const file = path.join(dir, 'overlap.txt');
  const content = 'aa aa\n';
  fs.writeFileSync(file, content, 'utf8');
  const hash = sha256(fs.readFileSync(file));

  await assert.rejects(
    () => editExecute({
      path: file,
      expectedHash: hash,
      edits: [
        { oldText: 'aa', newText: 'x', replaceAll: true },
        { oldText: ' aa\n', newText: '!\n' },
      ],
    }, { cwd: dir }),
    (e) => e && e.code === 'INVALID_ARGUMENT',
  );
  assert.equal(fs.readFileSync(file, 'utf8'), content);
});

test('replaceAll: true 保留 CRLF 行尾与空转拒绝', async (t) => {
  const dir = mkTemp(t);
  const file = path.join(dir, 'crlf.txt');
  const content = 'foo\r\nbar\r\nfoo\r\n';
  fs.writeFileSync(file, content, 'utf8');
  const hash = sha256(fs.readFileSync(file));

  const ok = await editExecute({
    path: file,
    expectedHash: hash,
    edits: [{ oldText: 'foo', newText: 'qux', replaceAll: true }],
  }, { cwd: dir });
  assert.equal(ok.status, 'success');
  assert.equal(fs.readFileSync(file, 'utf8'), 'qux\r\nbar\r\nqux\r\n');

  const h2 = sha256(fs.readFileSync(file));
  await assert.rejects(
    () => editExecute({
      path: file,
      expectedHash: h2,
      edits: [{ oldText: 'qux', newText: 'qux', replaceAll: true }],
    }, { cwd: dir }),
    (e) => e && e.code === 'INVALID_ARGUMENT',
  );
  assert.equal(fs.readFileSync(file, 'utf8'), 'qux\r\nbar\r\nqux\r\n');
});

test('宿主直连：窗口读入账后省略 expectedHash 的 replaceAll 编辑一次成功', async (t) => {
  const dir = mkTemp(t);
  const file = path.join(dir, 'host.txt');
  fs.writeFileSync(file, 'item\nitem\nitem\n', 'utf8');

  const tk = createToolkitInstance();
  t.after(() => tk.shutdown());
  await tk.initialize({ taskController: { enabled: false } });
  const ctx = { pluginName: 'VCPToolkit-systemd262', sessionKey: 'sess:replaceall', cwd: dir };

  const read = await tk.processToolCall({ tool: 'ReadFile', path: file, offset: 2, limit: 1 }, ctx);
  assert.equal(read.status, 'success');

  // JSON 字符串形态（模型入口）里的 replaceAll 是真正的 JSON boolean。
  const edit = await tk.processToolCall({
    tool: 'EditFile',
    path: file,
    edits: JSON.stringify([{ oldText: 'item', newText: 'ITEM', replaceAll: true }]),
  }, ctx);
  assert.equal(edit.status, 'success');
  assert.equal(fs.readFileSync(file, 'utf8'), 'ITEM\nITEM\nITEM\n');
});
