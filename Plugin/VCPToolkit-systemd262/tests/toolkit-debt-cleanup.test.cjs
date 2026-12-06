'use strict';
/**
 * tests/toolkit-debt-cleanup.test.cjs — P0/P1/P2 技术债收口静态护栏。
 *
 * 守护目标：
 *  - fs-ext / node-gyp 不再出现在运行时依赖链（package.json / package-lock.json / manifest）。
 *  - 锁改由 native helper 的 lock 子命令承担，lock.js 不再 require fs-ext。
 *  - 宿主机绝对路径不再写死在 path-utils / file-hash-store / run-tests 中。
 *  - manifest configSchema 与 VCPToolkit.js 已解析的 taskController 资源键齐平。
 *  - 私有 config.env 被忽略，脱敏模板 config.env.example 随源码交付。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(ROOT, name), 'utf8');
const json = (name) => JSON.parse(read(name));

test('依赖链不再包含 fs-ext', () => {
  const pkg = json('package.json');
  assert.equal(Object.hasOwn(pkg.dependencies || {}, 'fs-ext'), false, 'package.json must not depend on fs-ext');
  assert.doesNotMatch(read('package-lock.json'), /"node_modules\/fs-ext"/, 'package-lock.json must not contain fs-ext');
  assert.doesNotMatch(read('package-lock.json'), /"fs-ext"\s*:/, 'package-lock.json must not contain fs-ext dependency edges');
  const manifest = json('plugin-manifest.json');
  assert.equal((manifest.dependencies && manifest.dependencies.npm || []).includes('fs-ext'), false,
    'plugin-manifest.json npm dependencies must not list fs-ext');
});

test('lock.js 通过 native helper 持锁，不再加载 fs-ext', () => {
  const lock = read('runtime/tasks/lock.js');
  assert.doesNotMatch(lock, /require\(['"]fs-ext['"]\)/, 'lock.js must not require fs-ext');
  assert.match(lock, /vcp-task-helper/, 'lock.js must reference the native helper');
  assert.match(lock, /\['lock', '--path'/, 'lock.js must invoke the helper lock subcommand');
  const helperMeta = json('native/helper-build.json');
  assert.ok(helperMeta.subcommands.includes('lock'), 'helper-build.json must register lock');
});

test('宿主机绝对路径已从运行代码与测试运行器解耦', () => {
  for (const file of ['Kernel/path-utils.js', 'runtime/session/file-hash-store.js']) {
    assert.doesNotMatch(read(file), /\/opt\/VCPToolBox/, `${file} must not hardcode /opt/VCPToolBox`);
  }
  const runner = read('scripts/run-tests.cjs');
  assert.doesNotMatch(runner, /\/usr\/local\/bin\/node/, 'run-tests.cjs must not hardcode /usr/local/bin/node');
  assert.match(runner, /VCP_TOOLKIT_NODE/, 'run-tests.cjs must honor VCP_TOOLKIT_NODE');
});

test('manifest configSchema 与 VCPToolkit.js 的资源键齐平', () => {
  const schema = json('plugin-manifest.json').configSchema;
  for (const key of [
    'taskController.memorySwapMaxBytes',
    'taskController.tasksMax',
    'taskController.stopGraceMs',
    'taskController.runtimeLimitMs',
  ]) {
    assert.equal(schema[key], 'string', `${key} must be declared in configSchema`);
  }
  const toolkit = read('VCPToolkit.js');
  assert.match(toolkit, /memorySwapMaxBytes/, 'VCPToolkit.js must parse memorySwapMaxBytes');
  assert.match(toolkit, /stopGraceMs/, 'VCPToolkit.js must parse stopGraceMs');
});

test('私有 config.env 被忽略，脱敏模板随源码交付', () => {
  const ignore = read('.gitignore');
  assert.match(ignore, /^\/config\.env\s*$/m, '.gitignore must ignore /config.env');
  assert.doesNotMatch(ignore, /^!\/config\.env\s*$/m, '.gitignore must not unignore config.env');
  assert.ok(fs.existsSync(path.join(ROOT, 'config.env.example')), 'config.env.example must exist');
  const template = read('config.env.example');
  assert.match(template, /^taskController\.cursorSecret=\s*$/m, 'template must not contain a real cursor secret');
  assert.doesNotMatch(template, /[0-9a-f]{64}/i, 'template must not contain a 64-hex secret');
});
