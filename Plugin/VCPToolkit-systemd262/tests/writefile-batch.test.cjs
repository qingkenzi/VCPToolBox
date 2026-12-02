'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { decodeWriteArgs } = require('../runtime/adapters/writeFile.js');
const { writeExecute } = require('../tools/WriteFile.js');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-write-batch-'));
}

test('decodeWriteArgs: 支持 files 数组与 JSON 字符串，并正确继承 overwrite', () => {
  const arrDecoded = decodeWriteArgs({
    overwrite: true,
    files: [
      { path: 'a.txt', content: 'A' },
      { path: 'b.txt', content: 'B', overwrite: false },
    ],
  });
  assert.deepEqual(arrDecoded, {
    files: [
      { path: 'a.txt', content: 'A', overwrite: true },
      { path: 'b.txt', content: 'B', overwrite: false },
    ],
  });

  const jsonDecoded = decodeWriteArgs({
    files: JSON.stringify([{ path: 'c.txt', content: 'C' }]),
  });
  assert.deepEqual(jsonDecoded, {
    files: [{ path: 'c.txt', content: 'C', overwrite: false }],
  });
});

test('decodeWriteArgs: 拒绝 files 与 path/content 混传、空数组及超限批次', () => {
  assert.throws(
    () => decodeWriteArgs({ path: 'a.txt', files: [{ path: 'b.txt', content: 'B' }] }),
    /cannot combine/
  );
  assert.throws(
    () => decodeWriteArgs({ files: [] }),
    /non-empty array/
  );
  assert.throws(
    () => decodeWriteArgs({ files: '{bad-json' }),
    /JSON string is invalid/
  );
  const tooMany = Array.from({ length: 51 }, (_, i) => ({ path: `f${i}.txt`, content: 'x' }));
  assert.throws(
    () => decodeWriteArgs({ files: tooMany }),
    /exceeds maximum batch size/
  );
});

test('writeExecute(batch): 顺序原子写入多文件并返回紧凑 hashes 摘要', async () => {
  const dir = makeTempDir();
  try {
    const res = await writeExecute(
      {
        files: [
          { path: 'sub/one.txt', content: 'hello-1', overwrite: false },
          { path: 'sub/two.txt', content: 'hello-2', overwrite: false },
        ],
      },
      { cwd: dir }
    );

    assert.equal(res.status, 'success');
    assert.equal(res.data.batch, true);
    assert.equal(res.data.total, 2);
    assert.equal(res.data.succeeded, 2);
    assert.equal(res.data.failed, 0);
    assert.equal(res.data.totalBytes, 14);
    assert.equal(res.data.files.length, 2);

    const p1 = path.join(dir, 'sub/one.txt');
    const p2 = path.join(dir, 'sub/two.txt');
    assert.equal(fs.readFileSync(p1, 'utf8'), 'hello-1');
    assert.equal(fs.readFileSync(p2, 'utf8'), 'hello-2');
    assert.match(res.data.hashes[p1], /^[0-9a-f]{64}$/);
    assert.match(res.data.hashes[p2], /^[0-9a-f]{64}$/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writeExecute(batch): 中途 EEXIST 立即 fail-fast，后续文件不写入且保留已完成摘要', async () => {
  const dir = makeTempDir();
  try {
    const existing = path.join(dir, 'exists.txt');
    fs.writeFileSync(existing, 'KEEP_ORIGINAL', 'utf8');

    const res = await writeExecute(
      {
        files: [
          { path: 'first.txt', content: 'FIRST_OK', overwrite: false },
          { path: 'exists.txt', content: 'SHOULD_NOT_OVERWRITE', overwrite: false },
          { path: 'third.txt', content: 'MUST_NOT_BE_WRITTEN', overwrite: false },
        ],
      },
      { cwd: dir }
    );

    assert.equal(res.status, 'error');
    assert.ok(res.error && typeof res.error.code === 'string');
    assert.equal(res.data.batch.total, 3);
    assert.equal(res.data.batch.succeeded, 1);
    assert.equal(res.data.batch.failedAt, 1);
    assert.equal(res.data.batch.failedPath, 'exists.txt');
    assert.equal(res.data.batch.completed.length, 1);

    assert.equal(fs.readFileSync(path.join(dir, 'first.txt'), 'utf8'), 'FIRST_OK');
    assert.equal(fs.readFileSync(existing, 'utf8'), 'KEEP_ORIGINAL');
    assert.equal(fs.existsSync(path.join(dir, 'third.txt')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});