'use strict';
/**
 * runtime/tasks/lock.js
 * 单控制器所有权：进程级独占锁（手册 §2.1）。
 *
 * 历史与 P0 收口（2026-12-06）：
 *  - 旧实现依赖 fs-ext 的 flockSync。fs-ext 是 nan 原生模块，冷安装需要 node-gyp；
 *    Node 24 + Python 3.14 下 node-gyp@7.1.2 无法安装，导致插件无法冷启动。
 *  - 现改由随包分发的 native/vcp-task-helper `lock --path <abs>` 子命令持锁：
 *    helper 以 O_NOFOLLOW 打开锁文件并执行非阻塞 flock(LOCK_EX|LOCK_NB)，成功后输出
 *    `LOCKED\n` 并常驻；本模块只保留其 stdin 管道写端。主进程正常 release() 时关闭管道，
 *    主进程崩溃/被杀死时内核关闭管道，helper 读到 EOF 后退出，flock 由内核释放。
 *    不按 PID 猜锁失效、不删除锁文件抢占、不依赖任何 npm 原生扩展。
 *
 * 进程内互斥（heldDirs）仍保留：
 *  flock 是 per-open-file-description 的，同一进程内两个 helper 各自 open 同一路径时
 *  内核不会让它们互斥；而手册 §2.1 要求“第二个实例拿不到锁就拒绝初始化”。因此：
 *    - heldDirs 负责同进程第二个 store 对象；
 *    - helper 的 flock 负责跨进程。
 *  两层都通过才算持有成功。
 *
 * 本模块不加载工具模块、不加载旧 Kernel。
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const PLUGIN_DIR = path.resolve(__dirname, '..', '..');
const DEFAULT_HELPER_PATH = path.join(PLUGIN_DIR, 'native', 'vcp-task-helper');
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10000;
const RELEASE_TERM_GRACE_MS = 2000;
const RELEASE_KILL_GRACE_MS = 5000;
const STDERR_CAPTURE_MAX = 8192;

/**
 * 进程内已持有锁的数据目录集合。
 * 见文件头：flock 不能阻止同进程第二次 open，因此必须补一层进程内集合。
 */
const heldDirs = new Set();

function firstLine(text) {
  const s = typeof text === 'string' ? text.trim() : '';
  const i = s.indexOf('\n');
  return i === -1 ? s : s.slice(0, i);
}

function makeLockError(code, message, extra = {}) {
  const e = new Error(message);
  e.code = code;
  Object.assign(e, extra);
  return e;
}

function storeLockedError() {
  return makeLockError('STORE_LOCKED', 'Task store is locked by another instance.');
}

/**
 * 解析持锁 helper 路径。
 * 优先级：显式 options.helperPath > VCP_TOOLKIT_HELPER_PATH > 随包 native/vcp-task-helper。
 * 显式路径来自 controller 的 taskController.helperPath，保证锁与 receipt/journal 使用同一二进制。
 * @param {string} [explicit]
 * @returns {string}
 */
function resolveHelperPath(explicit) {
  if (typeof explicit === 'string' && explicit.length > 0) return path.resolve(explicit);
  const fromEnv = process.env.VCP_TOOLKIT_HELPER_PATH;
  if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) return path.resolve(fromEnv.trim());
  return DEFAULT_HELPER_PATH;
}

/**
 * 等待 helper 的 `LOCKED\n` 握手。
 * @param {import('node:child_process').ChildProcess} child
 * @param {{stdout:string, stderr:string}} io
 * @param {number} timeoutMs
 * @returns {Promise<void>}
 */
function waitForLocked(child, io, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;

    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      child.stdout.removeListener('data', onStdout);
      child.removeListener('exit', onExit);
      child.removeListener('error', onError);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const succeed = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onStdout = (chunk) => {
      io.stdout += chunk;
      const nl = io.stdout.indexOf('\n');
      if (nl === -1) {
        if (io.stdout.length > 4096) {
          fail(makeLockError('LOCK_HELPER_PROTOCOL', 'Lock helper produced an oversized handshake.'));
        }
        return;
      }
      const line = io.stdout.slice(0, nl).replace(/\r$/, '');
      if (line === 'LOCKED') succeed();
      else fail(makeLockError('LOCK_HELPER_PROTOCOL', `Unexpected lock helper handshake: ${firstLine(line)}`));
    };
    const onExit = (code, signal) => {
      if (code === 75) {
        fail(storeLockedError());
        return;
      }
      const detail = firstLine(io.stderr) || `helper exited (code=${code}, signal=${signal || 'none'})`;
      fail(makeLockError('LOCK_HELPER_FAILED', `Lock helper failed: ${detail}`, { exitCode: code, signal }));
    };
    const onError = (err) => {
      const code = (err && err.code === 'ENOENT') ? 'LOCK_HELPER_UNAVAILABLE' : 'LOCK_HELPER_FAILED';
      fail(makeLockError(code, `Lock helper failed to start: ${firstLine(err && err.message)}`, { cause: err }));
    };

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        fail(makeLockError('LOCK_HELPER_TIMEOUT', `Lock helper did not report LOCKED within ${timeoutMs}ms.`));
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    }
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', onStdout);
    child.once('exit', onExit);
    child.once('error', onError);
  });
}

/**
 * 获取进程级独占锁。
 *
 * @param {string} dataDir 私有数据目录（不存在则创建，0700）
 * @param {{helperPath?:string, handshakeTimeoutMs?:number}} [options]
 * @returns {Promise<{ lockPath: string, helperPath: string, holderPid: number,
 *   release: () => Promise<void>, released: boolean }>}
 * @throws {Error} code=STORE_LOCKED 表示已被其他实例（同进程或跨进程）持有
 */
async function acquireExclusiveLock(dataDir, options = {}) {
  if (typeof dataDir !== 'string' || dataDir.length === 0) {
    throw new TypeError('acquireExclusiveLock: dataDir must be a non-empty string');
  }
  const abs = path.resolve(dataDir);
  fs.mkdirSync(abs, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(abs, 0o700); } catch { /* 尽力而为 */ }

  // 第一层：进程内互斥（同进程第二个实例立即失败）。
  // 必须在任何 await 之前占位，避免两个并发 acquire 同时通过检查。
  if (heldDirs.has(abs)) throw storeLockedError();
  heldDirs.add(abs);

  const lockPath = path.join(abs, 'store.lock');
  const helperPath = resolveHelperPath(options.helperPath);
  const timeoutMs = (typeof options.handshakeTimeoutMs === 'number' && options.handshakeTimeoutMs > 0)
    ? options.handshakeTimeoutMs
    : DEFAULT_HANDSHAKE_TIMEOUT_MS;

  let child;
  try {
    child = spawn(helperPath, ['lock', '--path', lockPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (err) {
    heldDirs.delete(abs);
    throw makeLockError('LOCK_HELPER_UNAVAILABLE', `Lock helper failed to start: ${firstLine(err && err.message)}`, { cause: err });
  }

  const io = { stdout: '', stderr: '' };
  child.stderr.setEncoding('utf8');
  // 永久排空 stderr，避免 helper 诊断写满管道；只保留前 8KiB 供失败归因。
  child.stderr.on('data', (chunk) => {
    if (io.stderr.length < STDERR_CAPTURE_MAX) io.stderr += chunk;
  });

  let exited = false;
  child.once('exit', () => { exited = true; });

  try {
    await waitForLocked(child, io, timeoutMs);
  } catch (err) {
    heldDirs.delete(abs);
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
    throw err;
  }

  // 常驻 helper 不应阻止宿主进程退出：主进程退出后管道关闭，helper 自动释锁。
  child.unref();
  for (const stream of [child.stdin, child.stdout, child.stderr]) {
    if (stream && typeof stream.unref === 'function') {
      try { stream.unref(); } catch { /* ignore */ }
    }
  }

  let released = false;
  let releasePromise = null;

  return {
    lockPath,
    helperPath,
    holderPid: child.pid,
    get released() { return released; },
    /**
     * 释放锁：关闭 stdin 管道（helper 读到 EOF 后退出并释放 flock）。幂等。
     * 不删除锁文件（避免“删文件抢占”语义）。
     * @returns {Promise<void>} helper 退出后 resolve；超时则 SIGTERM/SIGKILL 兜底。
     */
    release() {
      if (releasePromise) return releasePromise;
      released = true;
      heldDirs.delete(abs);
      releasePromise = new Promise((resolve) => {
        if (exited || child.exitCode !== null || child.signalCode !== null) {
          resolve();
          return;
        }
        // 持锁期间 child/管道被 unref（不阻止宿主退出）；release 时临时 ref，
        // 确保调用方能等待 helper 真正退出、锁已释放。若调用方不 await，
        // helper 也会在管道 EOF 后很快退出，不会长期拖住进程。
        try { child.ref(); } catch { /* ignore */ }
        try { if (child.stdin && typeof child.stdin.ref === 'function') child.stdin.ref(); } catch { /* ignore */ }
        let termTimer = null;
        let killTimer = null;
        const done = () => {
          if (termTimer) { clearTimeout(termTimer); termTimer = null; }
          if (killTimer) { clearTimeout(killTimer); killTimer = null; }
          try { child.unref(); } catch { /* ignore */ }
          for (const stream of [child.stdin, child.stdout, child.stderr]) {
            if (!stream) continue;
            try { if (typeof stream.destroy === 'function') stream.destroy(); } catch { /* ignore */ }
            try { if (typeof stream.unref === 'function') stream.unref(); } catch { /* ignore */ }
          }
          resolve();
        };
        child.once('exit', done);
        termTimer = setTimeout(() => {
          try { child.kill('SIGTERM'); } catch { /* ignore */ }
        }, RELEASE_TERM_GRACE_MS);
        killTimer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }, RELEASE_KILL_GRACE_MS);
        if (typeof termTimer.unref === 'function') termTimer.unref();
        if (typeof killTimer.unref === 'function') killTimer.unref();
        try {
          child.stdin.end();
        } catch {
          try { child.kill('SIGTERM'); } catch { /* ignore */ }
        }
      });
      return releasePromise;
    },
  };
}

module.exports = { acquireExclusiveLock, resolveHelperPath, DEFAULT_HELPER_PATH };
