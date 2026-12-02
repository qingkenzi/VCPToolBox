'use strict';
/**
 * VCPToolkit / Kernel / atomic-write.js
 * 原子发布（唯一事实源；WriteFile/EditFile 共用；R03 合同）。
 *
 * 语义：**要么完整写成、要么目标原样不动** —— 读者与崩溃恢复都不应看到半截文件。
 * 手法（顺序不得交换）：
 *   确认目标/父目录 → 同目录随机临时文件(wx,0600) → 完整写入 → 设置保留的 mode/uid/gid
 *   → fsync 临时文件并关闭
 *   → 发布：replace=false 用 link(temp,target)（目标已存在则 EEXIST，绝不覆盖）；
 *           replace=true  用 rename(temp,target)
 *   → 记录 state=committed → 新建分支 unlink(temp，只清理准确的临时路径) → fsync 父目录
 *
 * 失败异常携带 `.publication = {state, durability}`，调用工具不得从一般错误码猜发布阶段：
 *   - 发布前失败：state='not_committed'（可证明未发布，目标原样不动）
 *   - 发布 syscall 抛无法确认未生效的错误：state='unknown'（禁止自动重提）
 *   - 已知拒绝（新建 EEXIST、EXDEV 等）：state='not_committed'
 * 目录 fsync 失败 → durability='unconfirmed'（不吞掉冒充已确认）。
 *
 * 兼容：保留 `atomicReplace` 作为 `publishFile(target, bytes, {replace:true})` 的薄封装。
 */
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

/** 已知拒绝（可证明发布未生效）的发布 syscall 错误码。 */
const KNOWN_REJECT = new Set([
  'EEXIST', 'EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EACCES', 'EISDIR', 'ENOTDIR',
  'ENOENT', 'EINVAL', 'ENAMETOOLONG', 'EROFS', 'ELOOP', 'EDQUOT', 'ENOSPC', 'EFAULT',
]);

/** 发布异常：统一携带 .publication。 */
function publicationError(err, state, durability = 'not_applicable') {
  const e = err instanceof Error ? err : new Error(String(err));
  e.publication = { state, durability };
  return e;
}

/**
 * 目标既有权限位；**仅明确不存在（ENOENT/ENOTDIR）时返回 null**。
 * DR-03：其他读取失败（EIO/EACCES 等）不得被当作“不存在”而回退新建权限 ——
 * 否则覆盖会静默放宽权限。此处抛出，由 publishFile 归为 not_committed（目标零写入）。
 */
async function existingStat(target, io) {
  try {
    return await io.stat(target);
  } catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return null;
    throw e;
  }
}

/**
 * 原子发布 bytes 到 target。
 * @param {string} target 目标文件绝对路径（已由 assertMutationTarget 规范化）
 * @param {Buffer|Uint8Array|string} bytes 完整内容（按原始字节写入，不做文本判定）
 * @param {{replace?:boolean, mode?:number, hooks?:object}} [opts]
 * @returns {Promise<{state:'committed', durability:'confirmed'|'unconfirmed', warnings:string[]}>}
 */
async function publishFile(target, bytes, opts = {}) {
  const replace = opts.replace === true;
  const hooks = opts.hooks || {};
  const io = {
    open: hooks.open || fsp.open,
    rename: hooks.rename || fsp.rename,
    link: hooks.link || fsp.link,
    unlink: hooks.unlink || fsp.unlink,
    stat: hooks.stat || fsp.stat,
    fsyncDir: hooks.fsyncDir || null, // null → 默认实现
    randomBytes: hooks.randomBytes || crypto.randomBytes,
  };
  const warnings = [];
  const dir = path.dirname(target);
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  // DR-03：取消/期限检查点 —— 首次副作用（创建临时文件/建父目录由上层完成）之前拒绝。
  const signal = opts.signal || null;
  const assertNotAborted = () => {
    if (signal && signal.aborted) {
      const e = new Error('WriteFile: cancelled before publication');
      e.code = 'CANCELLED';
      throw publicationError(e, 'not_committed');
    }
  };

  // mode 策略：显式 opts.mode > 覆盖时继承既有 mode > 新建 0644 & ~umask
  // DR-03：元数据读取失败 → 在此抛出（existingStat 不再吞非 ENOENT）。
  const st = replace ? await existingStat(target, io) : null;
  let mode;
  if (typeof opts.mode === 'number') mode = opts.mode;
  else if (replace && st) mode = st.mode & 0o777;
  else mode = 0o644 & ~process.umask();

  assertNotAborted(); // 发布前检查点（临时文件尚未创建）

  const tmp = path.join(dir, `.${path.basename(target)}.vcp-tmp-${process.pid}-${io.randomBytes(6).toString('hex')}`);
  let fh = null;
  let created = false; // 本次调用是否真正创建了该临时名（own the tmp path）
  try {
    // ① 同目录随机临时文件，wx，初始 0600
    fh = await io.open(tmp, 'wx', 0o600);
    created = true; // open('wx') 成功才拥有该名字
    // ② 完整写入
    await fh.writeFile(buf);
    // ③ 设置被允许保留的 mode/必要的 uid、gid
    await fh.chmod(mode);
    if (replace && st) {
      // DR-03：以**临时文件实际身份**判定是否需要 chown —— 不能假设它等于进程 egid。
      // setgid 父目录下临时文件会继承父目录属组；此时必须恢复目标 uid/gid。
      const tmpStat = (hooks.fstatTmp ? await hooks.fstatTmp() : await fh.stat());
      const needChown = tmpStat.uid !== st.uid || tmpStat.gid !== st.gid;
      if (needChown) await fh.chown(st.uid, st.gid); // 无法设置 → 抛出，发布前失败
    }
    // ④ fsync 临时文件并关闭
    await fh.sync();
    await fh.close(); fh = null;
  } catch (err) {
    if (fh) { try { await fh.close(); } catch { /* ignore */ } }
    // W1：只有**本次创建**了临时名才允许 unlink。若 open('wx') 抛 EEXIST，说明该路径上有一个
    // **不属于本次调用**的文件（随机名碰撞 / 上一调用的孤儿 / 占位者）——此时候 fh===null，
    // 删除它等于误删他人文件。created=false 时不碰它。
    if (created) { try { await io.unlink(tmp); } catch { /* 清理本次创建的临时名 */ } }
    if (err && err.publication) throw err; // 已是发布异常（如取消），保留其 state
    throw publicationError(err, 'not_committed');
  }

  // ④′ DR-03：发布前最后检查点（此刻临时文件已就绪，尚未触碰目标）。
  try {
    assertNotAborted();
  } catch (e) {
    try { await io.unlink(tmp); } catch { /* 清理本次创建的临时名 */ }
    throw e;
  }

  // ⑤ 发布
  try {
    if (replace) {
      await io.rename(tmp, target);   // 原子替换
    } else {
      await io.link(tmp, target);     // 创建互斥：目标已存在则 EEXIST，绝不覆盖
    }
  } catch (err) {
    // 已知拒绝 → 未发布；其余（IO/网络等无法证明未生效）→ unknown。
    const state = (err && KNOWN_REJECT.has(err.code)) ? 'not_committed' : 'unknown';
    try { await io.unlink(tmp); } catch {
      // 清理失败的孤儿临时文件由启动期清扫（sweepOrphanTempFiles）回收。
    }
    throw publicationError(err, state);
  }

  // ⑥ 记录 state=committed
  // ⑦ 新建分支：unlink 临时名（只清理准确的临时路径，绝不触碰已发布目标）
  if (!replace) {
    try { await io.unlink(tmp); } catch (e) {
      warnings.push(`temp cleanup failed for ${tmp}: ${e && e.code ? e.code : e}`);
    }
  }

  // ⑧ fsync 父目录（持久化发布本身）；失败如实置 unconfirmed，不吞掉冒充已确认。
  let durability = 'confirmed';
  try {
    const dirFsync = io.fsyncDir || defaultFsyncDir;
    await dirFsync(dir);
  } catch (e) {
    durability = 'unconfirmed';
    warnings.push(`directory fsync failed for ${dir}: ${e && e.code ? e.code : e}`);
  }

  return { state: 'committed', durability, warnings };
}

/** 尽力 fsync 目录；部分文件系统不支持 → 抛出由 publishFile 记为 unconfirmed。 */
async function defaultFsyncDir(dir) {
  const dh = await fsp.open(dir, 'r');
  try { await dh.sync(); } finally { await dh.close(); }
}

/** 临时文件命名：`.{basename}.vcp-tmp-{pid}-{12hex}`（与 publishFile 同源，防漏扫）。 */
const TMP_NAME_RE = /^\..*\.vcp-tmp-(\d+)-[0-9a-f]{12}$/;

/** 保守判活：process.kill(pid,0)。pid 不可用（权限/不存在）时按“可能存活”处理。 */
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true; // 无法解析 → 保守视为存活
  try { process.kill(pid, 0); return true; }
  catch (e) { return !(e && e.code === 'ESRCH'); }
}

/**
 * W2：回收孤儿临时文件（publishFile 在 link 成功后、unlink 前崩溃会永久残留）。
 *
 * 安全纪律（宁漏勿误删）：只删**同时满足**以下条件的普通文件：
 *   1. 文件名严格匹配 `.vcp-tmp-{pid}-{hex}`（TMP_NAME_RE），防误伤用户文件；
 *   2. 属主 pid 已不存在（ESRCH），或（pid 无法判活时）mtime 早于 staleMs；
 *   3. 不是目录/链接（lstat 判定为普通文件）。
 * 全程**不抛错**（启动清扫不得阻断业务）：单个 entry 的 stat/unlink 失败仅记入 skipped。
 * 有界：maxDepth / maxEntries 防在巨大目录树上失控。
 *
 * @param {string} root 起始目录（通常是内核 CWD）
 * @param {{maxDepth?:number, maxEntries?:number, staleMs?:number, now?:number, hooks?:object}} [opts]
 * @returns {Promise<{removed:string[], skipped:string[], scanned:number}>}
 */
async function sweepOrphanTempFiles(root, opts = {}) {
  const maxDepth = Number.isInteger(opts.maxDepth) && opts.maxDepth >= 0 ? opts.maxDepth : 8;
  const maxEntries = Number.isInteger(opts.maxEntries) && opts.maxEntries > 0 ? opts.maxEntries : 200000;
  const staleMs = Number.isSafeInteger(opts.staleMs) && opts.staleMs >= 0 ? opts.staleMs : 24 * 60 * 60 * 1000;
  let now = Date.now();
  if (typeof opts.now === 'function') now = opts.now();
  else if (Number.isFinite(opts.now)) now = opts.now;
  const hooks = opts.hooks || {};
  const lstat = hooks.lstat || fsp.lstat;
  const readdir = hooks.readdir || fsp.readdir;
  const unlink = hooks.unlink || fsp.unlink;
  const removed = [];
  const skipped = [];
  const scanned = { n: 0 };
  const stack = [{ dir: root, depth: 0 }];
  while (stack.length > 0) {
    const { dir, depth } = stack.pop();
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); }
    catch { continue; } // 不可读目录（权限/竞态删除）→ 跳过，不阻断
    for (const ent of entries) {
      if (scanned.n >= maxEntries) return { removed, skipped, scanned: scanned.n };
      scanned.n++;
      const full = path.join(dir, ent.name);
      let isDir = ent.isDirectory();
      let isSymlink = ent.isSymbolicLink();
      if (isDir && !isSymlink) {
        if (depth < maxDepth) stack.push({ dir: full, depth: depth + 1 });
        continue;
      }
      const m = TMP_NAME_RE.exec(ent.name);
      if (!m || isSymlink) continue;
      const ownerPid = Number(m[1]);
      try {
        const st = await lstat(full);
        if (!st.isFile() || st.isSymbolicLink()) { skipped.push(full); continue; }
        const ownerDead = !pidAlive(ownerPid);
        const stale = (now - st.mtimeMs) > staleMs;
        // 仅当“确定属主已死”或“超龄”才删（pid 存活且未超龄 = 可能是并发中的活跃临时文件）
        if (!ownerDead && !stale) continue;
        await unlink(full);
        removed.push(full);
      } catch { skipped.push(full); }
    }
  }
  return { removed, skipped, scanned: scanned.n };
}

/**
 * 兼容薄封装：原子覆盖（replace=true）。
 * @deprecated 新代码用 publishFile(...,{replace:true})。
 */
async function atomicReplace(target, data, opts = {}) {
  const res = await publishFile(target, data, { ...opts, replace: true });
  return res;
}

module.exports = { publishFile, atomicReplace, sweepOrphanTempFiles, TMP_NAME_RE };
