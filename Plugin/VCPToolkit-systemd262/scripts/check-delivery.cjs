'use strict';

// Read-only source-delivery checks. Does not load the plugin, open state, or start systemd units.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const DOCUMENTS = [
  'README.md', 'docs/CONFIGURATION.md', 'docs/TESTING.md',
  'docs/DELIVERY.md', 'docs/history/README.md', 'native/README.md',
];
const REQUIRED = [
  ...DOCUMENTS, '.gitignore', 'config.env.example', 'package.json', 'package-lock.json',
  'plugin-manifest.json', 'VCPToolkit.js', 'scripts/run-tests.cjs',
  'scripts/check-delivery.cjs', 'runtime/runtime.js', 'runtime/tasks/controller.js',
  'docs/history/RENAME-RECORD.md', 'docs/history/修正执行包/README.md',
  'docs/history/阶段一验收包/contract.test.cjs',
  'native/rg', 'native/rg.sha256', 'native/vcp-task-helper', 'native/vcp-task-helper.sha256',
  'native/task-helper.c', 'native/build-helper.cjs', 'native/helper-build.json',
];
const read = (name) => fs.readFileSync(path.join(ROOT, name), 'utf8');
const json = (name) => JSON.parse(read(name));

function checkBinary(name) {
  const sidecar = read(`native/${name}.sha256`).trim();
  const match = /^([a-f0-9]{64})\s+\*?([^\s]+)$/.exec(sidecar);
  assert.ok(match && match[2] === name, `Invalid checksum sidecar: ${name}`);
  const binary = path.join(ROOT, 'native', name);
  const digest = crypto.createHash('sha256').update(fs.readFileSync(binary)).digest('hex');
  assert.equal(digest, match[1], `Checksum mismatch: native/${name}`);
  fs.accessSync(binary, fs.constants.X_OK);
}

/** 校验一个 dotenv 形态配置文件的键都在 manifest.configSchema 中声明。 */
function checkConfigKeys(name, manifest) {
  for (const line of read(name).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const key = trimmed.split('=', 1)[0].trim();
    assert.ok(Object.hasOwn(manifest.configSchema, key), `Undeclared config key in ${name}: ${key}`);
  }
}

function sourceFiles(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (['node_modules', 'state', 'dist', '.git'].includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...sourceFiles(full));
    else if (entry.isFile() && /\.(?:js|cjs|json)$/.test(entry.name)) files.push(full);
  }
  return files;
}

function main() {
  for (const name of REQUIRED) {
    const info = fs.statSync(path.join(ROOT, name));
    assert.ok(info.isFile() && info.size > 0, `Missing or empty delivery file: ${name}`);
  }
  console.log(`[delivery] ${REQUIRED.length} required files present`);

  const pkg = json('package.json');
  const lock = json('package-lock.json');
  const manifest = json('plugin-manifest.json');
  assert.equal(pkg.version, manifest.version, 'Package/manifest version mismatch');
  assert.equal(lock.version, pkg.version, 'Lockfile version mismatch');
  assert.equal(lock.packages[''].version, pkg.version, 'Lockfile root version mismatch');
  assert.equal(lock.name, pkg.name);
  assert.equal(lock.packages[''].name, pkg.name);
  assert.deepEqual(lock.packages[''].dependencies, pkg.dependencies);
  assert.equal(pkg.private, true, 'Personal delivery must not be npm-published accidentally');
  assert.equal(pkg.main, manifest.entryPoint.script);
  assert.equal(manifest.communication.protocol, 'direct');
  console.log(`[delivery] metadata consistent (${manifest.name} ${pkg.version})`);

  assert.match(read('.gitignore'), /^\/config\.env\s*$/m, 'Private config.env must be gitignored');
  checkConfigKeys('config.env.example', manifest);
  // 本机现网 config.env 不纳入版本控制，但仍校验其键与 manifest 对齐（存在时）。
  if (fs.existsSync(path.join(ROOT, 'config.env'))) checkConfigKeys('config.env', manifest);
  for (const name of ['rg', 'vcp-task-helper']) checkBinary(name);
  const helperMeta = json('native/helper-build.json');
  assert.ok(Array.isArray(helperMeta.subcommands) && helperMeta.subcommands.includes('lock'),
    'helper-build.json must register the lock subcommand');
  const helperSidecar = read('native/vcp-task-helper.sha256').trim().split(/\s+/)[0];
  assert.equal(helperMeta.binary_sha256, helperSidecar,
    'helper-build.json binary_sha256 must match vcp-task-helper.sha256');
  console.log('[delivery] configuration keys and native checksums/executable permissions OK');

  // Historical records are frozen; validate the current navigation pages, not old design links.
  for (const name of DOCUMENTS) {
    for (const match of read(name).matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
      const link = match[1];
      if (/^(?:[a-z]+:|#)/i.test(link)) continue;
      const target = decodeURIComponent(link.split('#')[0]);
      assert.ok(fs.existsSync(path.resolve(ROOT, path.dirname(name), target)), `Broken link in ${name}: ${link}`);
    }
  }
  console.log('[delivery] current documentation links OK');

  let jsCount = 0;
  let jsonCount = 0;
  for (const file of sourceFiles(ROOT)) {
    if (file.endsWith('.json')) {
      JSON.parse(fs.readFileSync(file, 'utf8'));
      jsonCount += 1;
    } else {
      const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8', timeout: 15000 });
      assert.equal(result.status, 0, `Syntax check failed: ${path.relative(ROOT, file)}\n${result.error || result.stderr}`);
      jsCount += 1;
    }
  }
  console.log(`[delivery] syntax OK: ${jsCount} JavaScript/CommonJS files, ${jsonCount} JSON files`);
  console.log('[delivery] PASS (source layout only; not a live platform acceptance)');
  console.log('[delivery] Note: vcp-task-helper includes rebuild sources (native/task-helper.c, native/build-helper.cjs) and lock/receipt/journal subcommands; rg remains bundled binary-only.');
}

try { main(); } catch (error) {
  console.error(`[delivery] FAIL: ${error.message}`);
  process.exitCode = 1;
}
