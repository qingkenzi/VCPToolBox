'use strict';
/**
 * tests/task-lock-native.test.cjs — P0 锁收口回归。
 *
 * 守护目标：
 *  1. 独占锁不再依赖 fs-ext，而由 native/vcp-task-helper 的 lock 子命令持有。
 *  2. 同进程第二实例、跨进程第二实例都被拒绝（STORE_LOCKED），且不按 PID 猜锁失效。
 *  3. release() 幂等；release 后 helper 退出、锁真正释放；主进程异常退出（SIGKILL）后
 *     helper 因 stdin EOF 自动退出并释锁。
 *  4. O_NOFOLLOW：锁文件被替换为符号链接时拒绝，不跟随目标。
 *  5. store.js 的 open/close 调用契约保持兼容。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const PLUGIN_DIR = path.resolve(__dirname, '..');
const HELPER = path.join(PLUGIN_DIR, 'native', 'vcp-task-helper');
const LOCK_MODULE = path.join(PLUGIN_DIR, 'runtime', 'tasks', 'lock.js');
const { acquireExclusiveLock } = require(LOCK_MODULE);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, { timeoutMs = 8000, intervalMs = 100, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  for (;;) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
    }
    await sleep(intervalMs);
  }
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-lock-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  return dir;
}

test('helper-build.json 登记 lock 子命令，且正式 helper 可执行', () => {
  const meta = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'native', 'helper-build.json'), 'utf8'));
  assert.ok(Array.isArray(meta.subcommands));
  assert.ok(meta.subcommands.includes('lock'), 'helper-build.json 必须登记 lock 子命令');
  assert.equal(meta.binary_sha256, require('node:crypto').createHash('sha256')
    .update(fs.readFileSync(HELPER)).digest('hex'), 'helper-build.json binary_sha256 必须与正式 helper 一致');
  fs.accessSync(HELPER, fs.constants.X_OK);
});

test('同进程：第二实例立即 STORE_LOCKED；release 幂等且锁文件保留', async (t) => {
  const dir = tempDir(t);
  const h1 = await acquireExclusiveLock(dir, { helperPath: HELPER });
  assert.equal(path.basename(h1.lockPath), 'store.lock');
  assert.equal(fs.statSync(h1.lockPath).isFile(), true);
  assert.ok(Number.isInteger(h1.holderPid) && h1.holderPid > 0);

  await assert.rejects(
    () => acquireExclusiveLock(dir, { helperPath: HELPER }),
    (err) => err && err.code === 'STORE_LOCKED',
  );

  const pid = h1.holderPid;
  await h1.release();
  await h1.release(); // 幂等
  assert.equal(fs.existsSync(h1.lockPath), true, '锁文件必须保留（不删文件抢占）');

  await waitFor(() => {
    try { process.kill(pid, 0); return false; } catch (err) { return err.code === 'ESRCH'; }
  }, { label: 'helper 进程退出' });

  const h2 = await acquireExclusiveLock(dir, { helperPath: HELPER });
  assert.notEqual(h2.holderPid, pid);
  await h2.release();
});

test('跨进程：第二实例 STORE_LOCKED；持锁进程被 SIGKILL 后自动释锁', async (t) => {
  const dir = tempDir(t);
  const childCode = `
    const { acquireExclusiveLock } = require(${JSON.stringify(LOCK_MODULE)});
    acquireExclusiveLock(process.argv[1], { helperPath: ${JSON.stringify(HELPER)} })
      .then((h) => { process.stdout.write('LOCKED ' + h.holderPid + '\\n'); setInterval(() => {}, 1000); })
      .catch((e) => { process.stderr.write(String(e && e.stack || e) + '\\n'); process.exit(1); });
  `;
  const child = spawn(process.execPath, ['-e', childCode, dir], { stdio: ['ignore', 'pipe', 'pipe'] });
  let childOut = '';
  let childErr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d) => { childOut += d; });
  child.stderr.on('data', (d) => { childErr += d; });
  t.after(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } });

  await waitFor(() => childOut.includes('LOCKED '), { label: `子进程持锁（stderr: ${childErr}）` });
  await assert.rejects(
    () => acquireExclusiveLock(dir, { helperPath: HELPER }),
    (err) => err && err.code === 'STORE_LOCKED',
  );

  child.kill('SIGKILL');
  await new Promise((resolve) => child.once('exit', resolve));

  const h = await waitFor(async () => {
    try {
      return await acquireExclusiveLock(dir, { helperPath: HELPER });
    } catch (err) {
      if (err && err.code === 'STORE_LOCKED') return null;
      throw err;
    }
  }, { label: '异常退出后锁释放' });
  await h.release();
});

test('O_NOFOLLOW：锁文件为符号链接时拒绝', async (t) => {
  const dir = tempDir(t);
  const target = path.join(dir, 'target');
  fs.writeFileSync(target, 'not-a-lock');
  fs.symlinkSync(target, path.join(dir, 'store.lock'));
  await assert.rejects(
    () => acquireExclusiveLock(dir, { helperPath: HELPER }),
    (err) => err && err.code === 'LOCK_HELPER_FAILED',
  );
  assert.equal(fs.readFileSync(target, 'utf8'), 'not-a-lock', '不得跟随符号链接写入目标');
});

test('store.js 调用契约：open 持锁、第二 store STORE_LOCKED、close 后释放', async (t) => {
  const dir = tempDir(t);
  const { createTaskStore } = require(path.join(PLUGIN_DIR, 'runtime', 'tasks', 'store.js'));
  const opts = { dataDir: dir, installId: 'lock-test', helperPath: HELPER };
  const s1 = createTaskStore(opts);
  const s2 = createTaskStore(opts);
  t.after(async () => {
    try { await s1.close(); } catch { /* ignore */ }
    try { await s2.close(); } catch { /* ignore */ }
  });

  await s1.open();
  await assert.rejects(() => s2.open(), (err) => err && err.code === 'STORE_LOCKED');

  await s1.close();
  await s2.open();
  await s2.close();
});
