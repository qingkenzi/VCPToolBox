'use strict';
/**
 * tests/readfile-window-hash.test.cjs — 窗口读「同一次 fd 快照全文哈希入账」专项回归。
 *
 * 覆盖：
 *  a) ReadFile(offset, limit) 窗口读自动入账全文 SHA-256、不标 unpinned，
 *     紧接着省略 expectedHash 的 EditFile 一次成功；
 *  b) 窗口读后文件被外部修改，EditFile 仍精确返回 CONFLICT 且零写入；
 *  c) 「从未读过」与「只读过 unpinned 片段」的报错文案/归因准确区分；
 *  d) 窗口读全文哈希与正文来自同一份快照（同一次 open，无二次打开）；
 *  e) paths 批量窗口读：拿到全文哈希的项不标 unpinned，确实没拿到的项才标。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { readExecute } = require('../tools/ReadFile.js');
const { createToolkitInstance } = require('../VCPToolkit.js');

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function parseHeader(contentForAI) {
  assert.ok(Array.isArray(contentForAI) && contentForAI.length >= 1);
  const first = contentForAI[0];
  assert.equal(first.type, 'text');
  const prefix = '[header]\n';
  assert.ok(first.text.startsWith(prefix), 'first part must be [header]');
  return { header: JSON.parse(first.text.slice(prefix.length)) };
}

async function withToolkit(t, budget = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-winhash-'));
  const tk = createToolkitInstance();
  await tk.initialize({
    taskController: { enabled: false },
    ...budget,
  });
  t.after(async () => {
    await tk.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, tk };
}

test('窗口读：同一次 fd 快照内派生全文 SHA-256（不二次打开），与整文件哈希一致', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-win-fd-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const file = path.join(dir, 'fd.txt');
  fs.writeFileSync(file, Array.from({ length: 30 }, (_, i) => `l${i + 1}`).join('\n') + '\n', 'utf8');

  const origOpen = fsp.open;
  const attempts = [];
  fsp.open = async (...args) => {
    attempts.push(args[1]);
    return origOpen.apply(fsp, args);
  };
  let res;
  try {
    res = await readExecute({ path: file, offset: 5, limit: 3 }, { cwd: dir });
  } finally {
    fsp.open = origOpen;
  }

  assert.equal(res.status, 'success');
  assert.equal(res.data.totalLines, 30);
  assert.equal(res.data.outputLines, 3);
  // 全文哈希（不是窗口切片哈希），与整文件 SHA-256 完全一致。
  assert.equal(res.data.baseHash, sha256(fs.readFileSync(file)));
  assert.match(res.output, /\[FILE_HASH: [0-9a-f]{64}\]/);

  // 只允许「一次快照 open」；若发生 O_NOATIME 不可用的降级，第二次 open 必须只是去掉该标志。
  assert.ok(attempts.length >= 1 && attempts.length <= 2, `unexpected open count ${attempts.length}`);
  if (attempts.length === 2) {
    assert.notEqual(attempts[0], attempts[1], 'second open must only drop O_NOATIME');
  }
});

test('窗口读后自动入账：不标 unpinned，省略 expectedHash 的 EditFile 一次成功', async (t) => {
  const { dir, tk } = await withToolkit(t);
  const file = path.join(dir, 'win.txt');
  fs.writeFileSync(file, Array.from({ length: 40 }, (_, i) => `line-${i + 1}`).join('\n') + '\n', 'utf8');
  const ctx = { pluginName: 'VCPToolkit-systemd262', sessionKey: 'sess:win-pin', cwd: dir };

  const read = await tk.processToolCall({ tool: 'ReadFile', path: file, offset: 10, limit: 5 }, ctx);
  assert.equal(read.status, 'success');
  assert.equal(read.result.data.baseHash, sha256(fs.readFileSync(file)));

  const readHeader = parseHeader(read.result.__vcpContentForAI);
  assert.equal(readHeader.header.data.unpinned, undefined, '常规窗口读已 pin，不得再标 unpinned');
  assert.equal(readHeader.header.data.totalLines, 40);
  assert.equal(readHeader.header.data.outputLines, 5);

  // 省略 expectedHash：宿主隐式账本已由同一次 fd 快照的全文哈希入账。
  const edit = await tk.processToolCall({
    tool: 'EditFile',
    path: file,
    edits: [{ oldText: 'line-12', newText: 'LINE-12' }],
  }, ctx);
  assert.equal(edit.status, 'success');
  assert.equal(edit.result.data.editCount, 1);
  assert.equal(fs.readFileSync(file, 'utf8').split('\n')[11], 'LINE-12');
});

test('窗口读后文件被外部修改：EditFile 仍精确返回 CONFLICT 且零写入', async (t) => {
  const { dir, tk } = await withToolkit(t);
  const file = path.join(dir, 'conflict.txt');
  fs.writeFileSync(file, 'alpha\nbeta\ngamma\n', 'utf8');
  const ctx = { pluginName: 'VCPToolkit-systemd262', sessionKey: 'sess:win-conflict', cwd: dir };

  const read = await tk.processToolCall({ tool: 'ReadFile', path: file, offset: 2, limit: 1 }, ctx);
  assert.equal(read.status, 'success');

  const external = 'alpha\nBETA-external\ngamma\n';
  fs.writeFileSync(file, external, 'utf8');

  const conflict = await tk.processToolCall({
    tool: 'EditFile',
    path: file,
    edits: [{ oldText: 'beta', newText: 'beta-edited' }],
  }, ctx);
  assert.equal(conflict.status, 'error');
  assert.equal(conflict.code, 'CONFLICT');
  assert.equal(fs.readFileSync(file, 'utf8'), external, 'CONFLICT 必须零写入');
  // 冲突后账本已失效：再次省略 expectedHash 不得沿用旧版本静默重试。
  const again = await tk.processToolCall({
    tool: 'EditFile',
    path: file,
    edits: [{ oldText: 'BETA-external', newText: 'x' }],
  }, ctx);
  assert.equal(again.status, 'error');
  assert.equal(again.code, 'HASH_STATE_MISSING');
  assert.equal(parseHeader(again.result.__vcpContentForAI).header.data.reason, 'never_read');
});

test('报错文案区分：从未读过 vs 只读过 unpinned 片段', async (t) => {
  const { dir, tk } = await withToolkit(t, { 'budget.maxBytes': '1024', 'budget.maxLines': '100' });
  const ctx = { pluginName: 'VCPToolkit-systemd262', sessionKey: 'sess:win-msg', cwd: dir };

  // 1) 从未读过 → never_read，不得声称读过 unpinned 片段
  const neverPath = path.join(dir, 'never.txt');
  fs.writeFileSync(neverPath, 'abc\n', 'utf8');
  const never = await tk.processToolCall({
    tool: 'EditFile',
    path: neverPath,
    edits: [{ oldText: 'abc', newText: 'x' }],
  }, ctx);
  assert.equal(never.status, 'error');
  assert.equal(never.code, 'HASH_STATE_MISSING');
  const neverHeader = parseHeader(never.result.__vcpContentForAI).header;
  assert.equal(neverHeader.data.reason, 'never_read');
  assert.match(neverHeader.error.message, /请先 ReadFile/);
  assert.doesNotMatch(neverHeader.error.message, /unpinned/);
  assert.equal(fs.readFileSync(neverPath, 'utf8'), 'abc\n');

  // 2) 只读过 unpinned 片段（批量预算耗尽被跳过，未拿到全文哈希）→ unpinned_only
  fs.writeFileSync(path.join(dir, 'big.txt'), 'x'.repeat(1400) + '\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'rest.txt'), 'alpha\nbeta\ngamma\n', 'utf8');
  const batch = await tk.processToolCall({
    tool: 'ReadFile',
    paths: ['big.txt', { path: 'rest.txt', offset: 2, limit: 1 }],
    offset: 1,
    limit: 1,
  }, ctx);
  assert.equal(batch.status, 'success');
  const batchFiles = parseHeader(batch.result.__vcpContentForAI).header.data.files;
  const skipped = batchFiles.find((f) => f.path === 'rest.txt');
  assert.ok(skipped, 'rest.txt must be present in batch files');
  assert.equal(skipped.status, 'skipped');
  assert.equal(skipped.unpinned, true, '确实没拿到全文哈希的窗口项才标 unpinned');

  const unpinned = await tk.processToolCall({
    tool: 'EditFile',
    path: 'rest.txt',
    edits: [{ oldText: 'beta', newText: 'BETA' }],
  }, ctx);
  assert.equal(unpinned.status, 'error');
  assert.equal(unpinned.code, 'HASH_STATE_MISSING');
  const unpinnedHeader = parseHeader(unpinned.result.__vcpContentForAI).header;
  assert.equal(unpinnedHeader.data.reason, 'unpinned_only');
  assert.match(unpinnedHeader.error.message, /只被读过未锁版本片段（unpinned）/);
  assert.match(unpinnedHeader.error.message, /整文件 ReadFile/);
  assert.match(unpinnedHeader.error.message, /expectedHash/);
  assert.equal(fs.readFileSync(path.join(dir, 'rest.txt'), 'utf8'), 'alpha\nbeta\ngamma\n');
});

test('unpinned 标记可升级：整文件重读入账后，之前的 unpinned 观察立即失效', async (t) => {
  const { dir, tk } = await withToolkit(t, { 'budget.maxBytes': '1024', 'budget.maxLines': '100' });
  const ctx = { pluginName: 'VCPToolkit-systemd262', sessionKey: 'sess:win-upgrade', cwd: dir };
  fs.writeFileSync(path.join(dir, 'big.txt'), 'x'.repeat(1400) + '\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'rest.txt'), 'alpha\nbeta\ngamma\n', 'utf8');

  // 先制造 unpinned 观察（批量预算耗尽跳过 rest.txt）
  const batch = await tk.processToolCall({
    tool: 'ReadFile',
    paths: ['big.txt', { path: 'rest.txt', offset: 2, limit: 1 }],
    offset: 1,
    limit: 1,
  }, ctx);
  assert.equal(batch.status, 'success');
  const before = await tk.processToolCall({
    tool: 'EditFile', path: 'rest.txt', edits: [{ oldText: 'beta', newText: 'BETA' }],
  }, ctx);
  assert.equal(before.code, 'HASH_STATE_MISSING');
  assert.equal(parseHeader(before.result.__vcpContentForAI).header.data.reason, 'unpinned_only');

  // 整文件 ReadFile → 同一次 fd 快照全文哈希入账，unpinned 观察被撤销
  const full = await tk.processToolCall({ tool: 'ReadFile', path: 'rest.txt' }, ctx);
  assert.equal(full.status, 'success');
  assert.equal(full.result.data.baseHash, sha256(fs.readFileSync(path.join(dir, 'rest.txt'))));

  const after = await tk.processToolCall({
    tool: 'EditFile', path: 'rest.txt', edits: [{ oldText: 'beta', newText: 'BETA' }],
  }, ctx);
  assert.equal(after.status, 'success');
  assert.equal(fs.readFileSync(path.join(dir, 'rest.txt'), 'utf8'), 'alpha\nBETA\ngamma\n');
});

test('paths 批量窗口读：拿到全文哈希的项不标 unpinned，且可省略 expectedHash 直接编辑', async (t) => {
  const { dir, tk } = await withToolkit(t);
  const ctx = { pluginName: 'VCPToolkit-systemd262', sessionKey: 'sess:win-batch', cwd: dir };
  const a = path.join(dir, 'a.txt');
  const b = path.join(dir, 'b.txt');
  fs.writeFileSync(a, 'a1\na2\na3\n', 'utf8');
  fs.writeFileSync(b, 'b1\nb2\nb3\n', 'utf8');

  const batch = await tk.processToolCall({
    tool: 'ReadFile',
    paths: [{ path: a, offset: 2, limit: 1 }, { path: b, offset: 1, limit: 2 }],
  }, ctx);
  assert.equal(batch.status, 'success');
  const header = parseHeader(batch.result.__vcpContentForAI).header;
  assert.ok(Array.isArray(header.data.files), 'truncated batch items must be listed');
  assert.equal(header.data.files.length, 2);
  for (const item of header.data.files) {
    assert.equal(item.unpinned, undefined, '已入账全文哈希的批量窗口项不得标 unpinned');
  }

  const editA = await tk.processToolCall({
    tool: 'EditFile', path: a, edits: [{ oldText: 'a2', newText: 'A2' }],
  }, ctx);
  assert.equal(editA.status, 'success');
  const editB = await tk.processToolCall({
    tool: 'EditFile', path: b, edits: [{ oldText: 'b2', newText: 'B2' }],
  }, ctx);
  assert.equal(editB.status, 'success');
  assert.equal(fs.readFileSync(a, 'utf8'), 'a1\nA2\na3\n');
  assert.equal(fs.readFileSync(b, 'utf8'), 'b1\nB2\nb3\n');
});
