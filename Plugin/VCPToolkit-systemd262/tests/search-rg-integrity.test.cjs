'use strict';
/**
 * tests/search-rg-integrity.test.cjs — 自带 rg 供应链校验（tools/Search.js::verifySha256）。
 *
 * 守护对象：sha256 sidecar 校验的纯 I/O 逻辑（不依赖插件自带二进制的真实内容）。
 * 契约：合法 sidecar + 匹配文件 → 通过；内容不符/格式非法/缺失 → 抛错（调用方据此拒绝执行）。
 * 用临时文件构造，不触碰 native/rg。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');

const { verifySha256, BUNDLED_RG } = require(path.join(__dirname, '..', 'tools', 'Search.js'));

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'rg-int-'));
}

test('sidecar 与文件一致 → 通过', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'bin');
  const body = 'hello-rg';
  fs.writeFileSync(file, body);
  const sha = crypto.createHash('sha256').update(body).digest('hex');
  const sidecar = path.join(dir, 'bin.sha256');
  fs.writeFileSync(sidecar, `${sha}  bin\n`);
  await assert.doesNotReject(() => verifySha256(file, sidecar));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('内容被篡改 → 抛 sha256 mismatch', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'bin');
  fs.writeFileSync(file, 'original');
  const sha = crypto.createHash('sha256').update('original').digest('hex');
  const sidecar = path.join(dir, 'bin.sha256');
  fs.writeFileSync(sidecar, `${sha}  bin\n`);
  fs.writeFileSync(file, 'TAMPERED'); // 篡改二进制，sidecar 不变
  await assert.rejects(() => verifySha256(file, sidecar), /sha256 mismatch/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('sidecar 格式非法（非 64hex）→ 抛 invalid', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'bin');
  fs.writeFileSync(file, 'x');
  const sidecar = path.join(dir, 'bin.sha256');
  fs.writeFileSync(sidecar, 'not-a-hash  bin\n');
  await assert.rejects(() => verifySha256(file, sidecar), /invalid sha256 sidecar/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('sidecar 缺失 → 抛错（fail-closed，不静默通过）', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'bin');
  fs.writeFileSync(file, 'x');
  await assert.rejects(() => verifySha256(file, path.join(dir, 'nope.sha256')));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('大小写/换行/额外空白容忍：sha 字段大小写不敏感', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'bin');
  const body = 'case-test';
  fs.writeFileSync(file, body);
  const sha = crypto.createHash('sha256').update(body).digest('hex');
  const sidecar = path.join(dir, 'bin.sha256');
  fs.writeFileSync(sidecar, `${sha.toUpperCase()}   bin\r\n`);
  await assert.doesNotReject(() => verifySha256(file, sidecar));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('BUNDLED_RG 导出指向插件 native/rg', () => {
  assert.equal(BUNDLED_RG, path.join(__dirname, '..', 'native', 'rg'));
});

test('真实自带 sidecar 与二进制一致（若随包存在）', async () => {
  const fs2 = require('node:fs');
  if (!fs2.existsSync(BUNDLED_RG) || !fs2.existsSync(`${BUNDLED_RG}.sha256`)) {
    return; // 环境中未随包分发 → 跳过（不失败）
  }
  await assert.doesNotReject(() => verifySha256(BUNDLED_RG, `${BUNDLED_RG}.sha256`));
});
