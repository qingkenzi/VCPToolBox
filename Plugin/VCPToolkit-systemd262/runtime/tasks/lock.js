'use strict';
/**
 * runtime/tasks/lock.js
 * 单控制器所有权：进程级独占锁（手册 §2.1）。
 *
 * 背景（A 批平台发现，见 evidence/A01_PLATFORM_FLOCK.md）：
 * fs-ext 的 flock 在"常驻 worker thread"中调用会导致 Node 以 SIGABRT 崩溃
 * （HandleScope::HandleScope Entering the V8 API without proper locking in place，
 *  fs_ext.node 的异步回调在错误的 V8 上下文执行）。对照探针证明：worker 内同步
 * flock 后立即退出不崩溃，崩溃源于 worker 长期存活时其内部回调被事件循环唤起。
 *
 * 因此本模块在主线程持有 flock，只把 SQLite 同步 I/O 留在 worker：
 *  - 仍满足 §2.1 的硬要求——主事件循环不承受 SQLite 同步 I/O；
 *  - flock 是一次性 O(1) 系统调用，非高频路径，不构成性能负担；
 *  - 锁语义与手册完全一致：非阻塞 flock(EX)、持有到关闭、第二实例拒绝初始化、
 *    不按 PID 判失效、不删锁文件抢占、进程退出由内核释放。
 *
 * 本模块不加载工具模块、不加载旧 Kernel。
 */

const fs = require('node:fs');
const path = require('node:path');

/**
 * 进程内已持有锁的数据目录集合。
 *
 * 为什么需要它：flock 是 per-open-file-description 的，同一进程内两次 open 同一路径
 * 各自取得 fd，两次 flock(EX) 都会成功——内核不会让同进程的两个 fd 互斥。
 * 而手册 §2.1 要求"第二个实例拿不到锁就拒绝 Shell 后端初始化"，
 * 这里的"实例"既可能是别的进程，也可能是同进程内第二个 store 对象（例如插件被
 * 重复初始化、或测试中并存两个控制器）。因此除了 flock 之外，再用进程内集合补一层。
 * 两层都通过才算持有成功；flock 负责跨进程，集合负责进程内。
 */
const heldDirs = new Set();

/**
 * 获取进程级独占锁。
 * @param {string} dataDir 私有数据目录（不存在则创建，0700）
 * @returns {{ lockPath: string, release: () => void, holderPid: number }}
 * @throws {Error} code=STORE_LOCKED 表示已被其他实例（同进程或跨进程）持有
 */
function acquireExclusiveLock(dataDir) {
  if (typeof dataDir !== 'string' || dataDir.length === 0) {
    throw new TypeError('acquireExclusiveLock: dataDir must be a non-empty string');
  }
  const abs = path.resolve(dataDir);
  fs.mkdirSync(abs, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(abs, 0o700); } catch { /* 尽力而为 */ }

  // 第一层：进程内互斥（同进程第二个实例立即失败）
  if (heldDirs.has(abs)) {
    const e = new Error('Task store is locked by another instance.');
    e.code = 'STORE_LOCKED';
    throw e;
  }

  const lockPath = path.join(abs, 'store.lock');
  // fs-ext 延迟加载：仅在真正需要锁时才 require，便于纯逻辑测试与依赖缺失隔离。
  // eslint-disable-next-line global-require
  const fsExt = require('fs-ext');

  // O_NOFOLLOW：锁文件被替换成符号链接时拒绝（避免对任意文件加锁/写诊断）。
  const fd = fs.openSync(lockPath, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600);
  try {
    // 第二层：跨进程互斥。非阻塞独占锁：拿不到立即失败，绝不等待、绝不抢占。
    //
    // 必须用 flockSync（同步），不能用 flock（异步）：
    //  fs-ext 的 flock(fd, flags) 在缺省第三参时把 callback 兜底为 noop，
    //  错误经 libuv 线程池异步投递给 noop 被静默吞掉，且函数返回时锁尚未生效 ——
    //  结果是第二实例同样“拿到”锁、下面的 catch 成为死代码（主审实测复现 2026-09-25）。
    //  flockSync 同步返回或抛 EAGAIN，与手册 §2.1“非阻塞、拿不到立即失败”一致。
    fsExt.flockSync(fd, 'exnb');
  } catch (err) {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    const e = new Error('Task store is locked by another instance.');
    const raw = err && err.code;
    e.code = raw === 'EAGAIN' || raw === 'EWOULDBLOCK' || raw === 'EACCES' ? 'STORE_LOCKED' : (raw || 'STORE_LOCKED');
    throw e;
  }

  heldDirs.add(abs);

  // 诊断信息（PID/时间）仅供人工排查；判定锁有效性一律依赖 flock 的内核状态，
  // 绝不读取文件内容来"猜测"锁是否失效（§2.1：不按 PID 猜锁是否失效）。
  try {
    const diag = Buffer.from(JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }));
    fs.ftruncateSync(fd, 0);
    fs.writeSync(fd, diag, 0, diag.length, 0);
    fs.fsyncSync(fd);
  } catch { /* 诊断写入失败不影响加锁语义 */ }

  let released = false;
  return {
    lockPath,
    holderPid: process.pid,
    /** 释放锁：flock unlock + 关闭 fd + 清理进程内集合。幂等。锁文件保留（不删，避免抢占语义）。 */
    release() {
      if (released) return;
      released = true;
      heldDirs.delete(abs);
      try { fsExt.flockSync(fd, 'un'); } catch { /* 忽略 */ }
      try { fs.closeSync(fd); } catch { /* 忽略 */ }
    },
  };
}

module.exports = { acquireExclusiveLock };
