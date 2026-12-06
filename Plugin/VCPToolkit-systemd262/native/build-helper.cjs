#!/usr/bin/env node
'use strict';
/**
 * native/build-helper.cjs
 * 在隔离构建环境编译 task helper（receipt / journal / lock；手册 §2.1/§7/§10；B批 §2.2 构建）。
 *
 * 用法：node native/build-helper.cjs <destDir>
 * 用 gcc 把 native/task-helper.c 编译成 <destDir>/vcp-task-helper（可执行，0700）。
 * 合同要求 helper 是**一个 C 二进制、三个固定子命令**（receipt / journal / lock），
 * 因此本脚本不再复制任何 .cjs 源码；Node 版本仅用于驱动构建。
 *
 * 登记（写 <destDir>/helper-build.json，供 G0 前置 ABI 核对与源码溯源）：
 *   source / source_sha256 / build_script / build_script_sha256 /
 *   compiler 版本 / libsystemd-dev 版本 /
 *   运行时实际链接的 libsystemd.so.0 目标与 PID1 版本 /
 *   产物 sha256 / 依赖的动态库清单。
 *
 * 注意：本机历史上是"包/头/man 259.5 + 运行时组件 262"的错配，
 * 因此这里必须逐层登记，不能笼统写"全套 262"，也不能默认 ABI 一定兼容。
 *
 * 本脚本不改生产目录；destDir 应位于隔离构建环境（如 /tmp/vcp-helper-build）。
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const SRC = path.join(__dirname, 'task-helper.c');
const GCC = '/usr/bin/gcc';

function run(cmd, args) {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8' }).trim();
  } catch (e) {
    return `UNAVAILABLE: ${e.message}`;
  }
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function main() {
  const dest = process.argv[2];
  if (!dest) {
    process.stderr.write('usage: node native/build-helper.cjs <destDir>\n');
    process.exit(2);
  }
  if (!fs.existsSync(SRC)) {
    process.stderr.write(`build-helper: missing source ${SRC}\n`);
    process.exit(2);
  }
  const abs = path.resolve(dest);
  fs.mkdirSync(abs, { recursive: true });
  const out = path.join(abs, 'vcp-task-helper');

  // 编译：警告即视为构建信息的一部分；失败必须非 0，绝不产出半成品
  const cflags = ['-O2', '-Wall', '-Wextra', '-Wformat=2', '-std=gnu11', '-o', out, SRC, '-lsystemd'];
  try {
    execFileSync(GCC, cflags, { stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    process.stderr.write(`build-helper: gcc failed\n${e.stderr ? e.stderr.toString() : e.message}\n`);
    process.exit(1);
  }
  fs.chmodSync(out, 0o700);

  const libdir = run('pkg-config', ['--variable=libdir', 'libsystemd']) || '/usr/lib/x86_64-linux-gnu';
  const libsystemdSo = (() => {
    try { return fs.realpathSync(path.join(libdir, 'libsystemd.so.0')); } catch { return 'UNKNOWN'; }
  })();

  const sha256 = sha256File(out);
  const meta = {
    source: 'native/task-helper.c',
    source_sha256: sha256File(SRC),
    build_script: 'native/build-helper.cjs',
    build_script_sha256: sha256File(__filename),
    language: 'C',
    subcommands: ['receipt', 'journal', 'lock'],
    compiler: run(GCC, ['--version']).split('\n')[0],
    libsystemd_dev_version: run('pkg-config', ['--modversion', 'libsystemd']),
    libsystemd_runtime: libsystemdSo,
    pid1_version: run('/usr/bin/systemctl', ['--version']).split('\n')[0],
    systemd_pkg_version: run('dpkg-query', ['-W', '-f=${Version}', 'systemd']),
    ldd: run('/usr/bin/ldd', [out]),
    binary_sha256: sha256,
    builtAt: new Date().toISOString(),
    builtBy_node: process.version,
    note: 'one C binary with three fixed subcommands (receipt/journal/lock); receipt/journal are '
      + 'short-lived, lock is a resident flock holder driven by stdin EOF/SIGTERM; '
      + 'no interpreter dependency (PATH/shebang 无关)',
  };
  fs.writeFileSync(path.join(abs, 'helper-build.json'), JSON.stringify(meta, null, 2));
  process.stdout.write(`built ${out} sha256=${sha256}\n`);
}

main();
