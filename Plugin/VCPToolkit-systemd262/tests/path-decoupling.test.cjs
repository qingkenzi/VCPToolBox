'use strict';
/**
 * tests/path-decoupling.test.cjs — P1 宿主机路径解耦回归。
 *
 * 守护目标：
 *  - VCP_TOOLKIT_CWD 优先；
 *  - 缺省由插件目录反推仓库根目录（Plugin/<plugin-name> 的上两级），不写死 /opt/VCPToolBox；
 *  - file-hash-store 的相对路径归一化使用同一默认值。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PLUGIN_DIR = path.resolve(__dirname, '..');
const { resolveDefaultCwd, deriveRepoRoot } = require(path.join(PLUGIN_DIR, 'Kernel', 'path-utils.js'));
const { normalizeToolkitPath } = require(path.join(PLUGIN_DIR, 'runtime', 'session', 'file-hash-store.js'));

test('缺省 cwd 由插件目录反推仓库根目录', () => {
  const saved = process.env.VCP_TOOLKIT_CWD;
  delete process.env.VCP_TOOLKIT_CWD;
  try {
    assert.equal(deriveRepoRoot(), path.resolve(PLUGIN_DIR, '..', '..'));
    assert.equal(resolveDefaultCwd(), deriveRepoRoot());
    assert.equal(normalizeToolkitPath('docs/README.md'), path.join(deriveRepoRoot(), 'docs', 'README.md'));
  } finally {
    if (saved === undefined) delete process.env.VCP_TOOLKIT_CWD;
    else process.env.VCP_TOOLKIT_CWD = saved;
  }
});

test('VCP_TOOLKIT_CWD 优先于反推默认值', () => {
  const saved = process.env.VCP_TOOLKIT_CWD;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-cwd-'));
  try {
    process.env.VCP_TOOLKIT_CWD = tmp;
    assert.equal(resolveDefaultCwd(), path.resolve(tmp));
    assert.equal(normalizeToolkitPath('a.txt'), path.join(path.resolve(tmp), 'a.txt'));
  } finally {
    if (saved === undefined) delete process.env.VCP_TOOLKIT_CWD;
    else process.env.VCP_TOOLKIT_CWD = saved;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
