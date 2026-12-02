'use strict';
/**
 * VCPToolkit / Kernel / file-evidence.js
 * 文件观察与变更前置条件的唯一事实源（R02）。
 *
 * 提供（合同固定）：
 *   hashBytes(buffer)                         完整 SHA-256（64 hex，不截位）
 *   assertTextBytes(buffer)                   非 UTF-8 或任意位置含 NUL → UNSUPPORTED_CONTENT
 *   readBytesObservation(absPath, opts)       一次性读尽**原始字节** + 完整 hash + stat
 *   readObservation(absPath, opts)            同上 + 严格文本解码
 *   assertMutationTarget(absPath, opts)       变更目标路径策略（叶子链接/普通文件/真实父目录）
 *
 * 纪律：
 *  - 只读一次完整原始字节，再从同一 buffer 派生正文与 hash（不另开一次文件计算版本）。
 *  - 分块 read 累计 bytesRead；短读不得用 Buffer.alloc 的零填充伪装文件内容。
 *  - 读前后检查 size/ino/mtime/ctime；检测到变化或读取未完成 → CONFLICT，不交付假完整结果。
 *  - O_NOATIME 因 EPERM/EINVAL/EOPNOTSUPP（兼容 ENOATIME）失败时，仅移除 O_NOATIME 再试；
 *    其余保护标志（O_NONBLOCK）保留。普通打开仍失败才如实报告原错误。
 *  - 打开采用非阻塞标志：检查后被换成 FIFO 时不永久挂起。
 *  - 本检查只发现**可观测**变化，不扩展 README 声明的外部写入保证。
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { isUtf8 } = require('node:buffer');
const { fail } = require('./errors.js');
const { resolveMaxFileBytes, formatSize } = require('./truncate.js');

/** 完整 SHA-256：小写 64 hex；空 buffer 按标准 SHA-256 计算。 */
function hashBytes(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/** 严格文本校验：任意位置含 NUL 或全文非 UTF-8 → UNSUPPORTED_CONTENT（保留 BOM，不豁免 .log）。 */
function assertTextBytes(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (buf.includes(0)) {
    fail('UNSUPPORTED_CONTENT', 'File contains NUL bytes and cannot be treated as text.');
  }
  if (!isUtf8(buf)) {
    fail('UNSUPPORTED_CONTENT', 'File is not valid UTF-8 text.');
  }
}

/** 读取选项归一。 */
function normOpts(opts = {}) {
  return {
    maxFileBytes: Number.isSafeInteger(opts.maxFileBytes) && opts.maxFileBytes > 0
      ? opts.maxFileBytes
      : resolveMaxFileBytes(),
    signal: opts.signal || null,
  };
}

function isNoAtimeUnsupported(code) {
  // ENOATIME：旧口径；EPERM/EINVAL/EOPNOTSUPP：规格要求兼容的其他实现。
  return code === 'ENOATIME' || code === 'EPERM' || code === 'EINVAL' || code === 'EOPNOTSUPP';
}

/**
 * 以 O_NOATIME 打开；若因 EPERM/EINVAL/EOPNOTSUPP/ENOATIME 失败，仅移除 O_NOATIME 再试。
 * 其余保护标志（O_NONBLOCK）始终保留。普通打开仍失败则原样上抛。
 * @param {Function} [openFn] 可注入的 open（测试）；默认 fsp.open
 * @returns {Promise<import('node:fs/promises').FileHandle>}
 */
async function openNoAtimeFailover(absPath, { signal, openFn } = {}) {
  const open = openFn || fsp.open;
  const base = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK;
  const noatime = base | fs.constants.O_NOATIME;
  try {
    return await open(absPath, noatime);
  } catch (e) {
    if (!e || !isNoAtimeUnsupported(e.code)) throw e;
    if (signal && signal.aborted) {
      fail('CANCELLED', 'read cancelled');
    }
    // 仅移除 O_NOATIME：普通打开仍失败则如实报告其真实错误。
    return open(absPath, base);
  }
}

/**
 * 一次性读尽文件的**原始字节**，同源派生 hash 与 stat。读期间的可观测变化 → CONFLICT。
 * @param {object} [opts]
 * @param {object} [opts.hooks] 故障注入：{open, read, stat, statAfter, realpath}
 * @returns {Promise<{bytes:Buffer, hash:string, stat:object, path:string}>}
 */
async function readBytesObservation(absPath, opts = {}) {
  const { maxFileBytes, signal } = normOpts(opts);
  const hooks = opts.hooks || {};
  const lstatFn = hooks.lstat || fsp.lstat;
  const realpathFn = hooks.realpath || fsp.realpath;

  // 打开前：确认普通文件（对符号链接先解析目标）。stat 对 FIFO/设备不会阻塞。
  let target = absPath;
  let preStat;
  try {
    preStat = await lstatFn(absPath);
  } catch (e) {
    throw e; // ENOENT/ENOTDIR → 由上层归类
  }
  if (preStat.isSymbolicLink()) {
    target = await realpathFn(absPath); // 断链 → ENOENT
  } else if (!preStat.isFile()) {
    fail('UNSUPPORTED_CONTENT',
      `Path is not a regular file (${describeKind(preStat)}); reading it may block or is unsupported.`);
  }

  const handle = await openNoAtimeFailover(target, { signal, openFn: hooks.open });
  try {
    // 打开后：再次确认普通文件（防检查后被换成 FIFO/设备）。
    const stBefore = await handle.stat();
    if (!stBefore.isFile()) {
      fail('UNSUPPORTED_CONTENT',
        `Path is not a regular file (${describeKind(stBefore)}); reading it may block or is unsupported.`);
    }
    if (stBefore.size > maxFileBytes) {
      fail('UNSUPPORTED_CONTENT',
        `File is ${formatSize(stBefore.size)}, which exceeds the ${formatSize(maxFileBytes)} whole-file read limit ` +
        `(override with VCP_TOOLKIT_MAX_FILE_BYTES). This interface does not support partial reads of an oversized file.`);
    }
    const bytes = Buffer.alloc(stBefore.size);
    const readFn = hooks.read || handle.read.bind(handle);
    let total = 0;
    while (total < stBefore.size) {
      if (signal && signal.aborted) fail('CANCELLED', 'read cancelled');
      const { bytesRead } = await readFn(bytes, total, stBefore.size - total, total);
      if (bytesRead === 0) {
        fail('CONFLICT', 'File changed while reading (unexpected short read); no consistent snapshot delivered.');
      }
      total += bytesRead;
    }
    // DR-04：st_size 不可靠的对象（如 procfs 伪文件）不得仅凭 size 断言读尽。
    // 读完 size 字节后用**真实文件句柄**做一次有界 EOF 探测；若仍可读到字节，说明 size 不代表
    // 内容长度，此时拒绝交付（UNSUPPORTED_CONTENT），不得返回“空文件 + 完整 hash”的错误观察。
    // 注：探测必须用真实 handle.read，不走 hooks.read（后者是测试对“按 size 读”的注入替身）。
    if (!hooks.read) {
      const probe = Buffer.alloc(1);
      const probeRes = await handle.read(probe, 0, 1, stBefore.size);
      if (probeRes && probeRes.bytesRead > 0) {
        fail('UNSUPPORTED_CONTENT',
          'File size is not reliable for this object (readable content beyond st_size); refusing to deliver an inconsistent snapshot.');
      }
    }
    const stAfter = hooks.statAfter ? await hooks.statAfter(stBefore) : await handle.stat();
    if (stAfter.size !== stBefore.size || stAfter.ino !== stBefore.ino ||
        stAfter.mtimeMs !== stBefore.mtimeMs || stAfter.ctimeMs !== stBefore.ctimeMs) {
      fail('CONFLICT', 'File changed while reading (size/ino/mtime/ctime moved); no consistent snapshot delivered.');
    }
    const canonical = await realpathFn(target).catch(() => target);
    return { bytes, hash: hashBytes(bytes), stat: stBefore, path: canonical };
  } finally {
    await handle.close().catch(() => {});
  }
}

/** 复用 readBytesObservation，再严格校验并解码文本。 */
async function readObservation(absPath, opts = {}) {
  const o = await readBytesObservation(absPath, opts);
  assertTextBytes(o.bytes);
  return { bytes: o.bytes, text: o.bytes.toString('utf8'), hash: o.hash, stat: o.stat, path: o.path };
}

function describeKind(st) {
  if (st.isDirectory()) return 'directory';
  if (st.isFIFO()) return 'FIFO';
  if (st.isCharacterDevice()) return 'character device';
  if (st.isBlockDevice()) return 'block device';
  if (st.isSocket()) return 'socket';
  return 'special file';
}

/** 向上找到最近的**已存在祖先**并 realpath，再拼回尾部（处理多级尚不存在的父目录）。 */
function realpathNearestExisting(target) {
  let cur = target;
  const tail = [];
  for (;;) {
    try {
      const real = fs.realpathSync(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') return null;
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

/**
 * 变更目标路径策略（EditFile/WriteFile 共用）：
 *  - 叶子目录项为符号链接（含断链）→ INVALID_ARGUMENT（不跟随、不替换链接本身）。
 *  - 既有叶子非普通文件 → INVALID_ARGUMENT。
 *  - allowMissing=false 时缺失叶子 → ENOENT（上层归 NOT_FOUND）。
 *  - allowMissing=true 时父目录缺失则 mkdir -p；返回**规范化后的真实父目录 + 叶子名**。
 *  - mkdir 后再次确认真实父目录与叶子对象（防并发换链）。
 * @returns {Promise<{path:string, existingStat:object|null}>}
 */
async function assertMutationTarget(absPath, { allowMissing = false, signal = null } = {}) {
  // DR-03：取得队列后、可能 mkdir -p 之前先检查取消/期限，保证排队取消零准备副作用。
  if (signal && signal.aborted) {
    fail('CANCELLED', 'Write/Edit cancelled before target preparation');
  }
  const parent = path.dirname(absPath);
  const leaf = path.basename(absPath);

  let existingStat = null;
  try {
    existingStat = await fsp.lstat(absPath);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  if (existingStat) {
    if (existingStat.isSymbolicLink()) {
      fail('INVALID_ARGUMENT',
        `Refusing to modify "${absPath}": the final path component is a symbolic link (including broken links). ` +
        `Target the real file path instead; the link is never followed or replaced.`);
    }
    if (!existingStat.isFile()) {
      fail('INVALID_ARGUMENT', `Refusing to modify "${absPath}": it is a ${describeKind(existingStat)}, not a regular file.`);
    }
  } else if (!allowMissing) {
    const e = new Error(`File not found: ${absPath}`);
    e.code = 'ENOENT';
    throw e;
  }

  // DR-03：mkdir -p 之前的最后检查（允许缺父目录时会产生副作用）。
  if (signal && signal.aborted) {
    fail('CANCELLED', 'Write/Edit cancelled before creating parent directories');
  }

  // 解析/创建真实父目录。
  let realParent;
  try {
    realParent = await fsp.realpath(parent);
  } catch (e) {
    if (e.code === 'ENOENT' && allowMissing) {
      await fsp.mkdir(parent, { recursive: true });
      realParent = await fsp.realpath(parent);
    } else {
      throw e;
    }
  }
  const pstat = await fsp.stat(realParent);
  if (!pstat.isDirectory()) {
    fail('INVALID_ARGUMENT', `Cannot modify "${absPath}": parent "${realParent}" is not a directory.`);
  }

  const normalized = path.join(realParent, leaf);
  // mkdir 后再确认叶子未被并发换成链接/特殊文件。
  try {
    const again = await fsp.lstat(normalized);
    if (again.isSymbolicLink()) {
      fail('INVALID_ARGUMENT', `Refusing to modify "${normalized}": the final path component is a symbolic link.`);
    }
    if (!again.isFile()) {
      fail('INVALID_ARGUMENT', `Refusing to modify "${normalized}": it is a ${describeKind(again)}, not a regular file.`);
    }
    existingStat = again;
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    existingStat = null;
  }
  return { path: normalized, existingStat };
}

/**
 * 在一个变更队列临界区内完成发布 + 回读验收（WriteFile/EditFile 共用，R03）。
 * 返回 protocol-v1 data 里的 `mutation` 字段；发布/回读失败时**返回错误结果**（不抛出），
 * 以确保调用方能拿到结构化的 mutation 证据。
 *
 * @param {object} p
 * @param {string} p.target      已规范化的目标绝对路径
 * @param {Buffer}  p.bytes      准备发布的完整字节
 * @param {boolean} p.replace    true=rename 覆盖；false=link 新建
 * @param {object} [p.hooks]     故障注入（测试）
 * @param {number} [p.expectedMode]
 * @returns {Promise<{ok:boolean, result:object}>}
 */
async function commitFileWithVerification({ target, bytes, replace, hooks = {}, expectedMode, signal = null }) {
  const { publishFile } = require('./atomic-write.js');
  const expectedHash = hashBytes(bytes);

  let pub;
  try {
    pub = await publishFile(target, bytes, { replace, hooks, signal, ...(typeof expectedMode === 'number' ? { mode: expectedMode } : {}) });
  } catch (e) {
    const publication = (e && e.publication) || { state: 'unknown', durability: 'not_applicable' };
    const state = publication.state;
    // 发布后（含 unknown）必须 resubmitAllowed=false；仅可证明未发布才允许重提。
    const resubmitAllowed = state === 'not_committed';
    // W3：**不再手写错误码映射**（第二事实源，且更差）——只把底层原始码回填进 error.code，
    // 由 runtime 的 normalizeCode/NATIVE_CODE_TRANSLATION（唯一事实源）统一翻译。
    // state=unknown 时发布结果不可证明，对外一律归 IO_ERROR。
    const nativeCode = state === 'unknown' ? 'IO_ERROR' : ((e && e.code) || 'IO_ERROR');
    return {
      ok: false,
      result: {
        protocolVersion: 1,
        status: 'error',
        output: '',
        data: {
          path: target,
          mutation: {
            state,
            verified: false,
            durability: publication.durability || 'not_applicable',
            observedHash: null,
            resubmitAllowed,
          },
          nextAction: state === 'unknown'
            ? { kind: 'needs_operator', tool: null, args: null, resubmitAllowed: false, hint: '发布结果不确定：勿重提、勿回滚，请人工核对目标文件。' }
            : undefined,
        },
        error: {
          code: nativeCode,
          message: (e && e.message) ? e.message : 'publish failed',
          retryable: false,
        },
        meta: { complete: false },
      },
    };
  }

  // 回读目标完整原始字节并核对（输入 bytes 数/预计算 hash 不是验收证据）。
  let observed = null;
  let readErr = null;
  try {
    const readBack = hooks.readBack
      || ((t) => readBytesObservation(t, { maxFileBytes: Math.max(bytes.length, 1) + 4096 }));
    observed = await readBack(target);
  } catch (e) {
    readErr = e;
  }
  const verified = !!observed && observed.hash === expectedHash && observed.bytes.length === bytes.length;
  const durability = pub.durability === 'confirmed' ? 'confirmed' : 'unconfirmed';

  if (verified && durability === 'confirmed') {
    return {
      ok: true,
      result: {
        protocolVersion: 1,
        status: 'success',
        output: '',
        data: {
          path: target,
          mutation: {
            state: 'committed',
            verified: true,
            durability: 'confirmed',
            observedHash: observed.hash,
            resubmitAllowed: false,
          },
          // W10：publishFile 收集的 warnings（临时清理失败 / 目录 fsync 失败）不得静默丢弃；
          // 仅在确实存在时附加，避免污染常见路径的结果形态。
          ...(Array.isArray(pub.warnings) && pub.warnings.length > 0
            ? { warnings: pub.warnings } : {}),
        },
        meta: { complete: true },
      },
    };
  }

  // 已发布但回读失败/不等，或耐久性不明 → error/IO_ERROR，state=committed，resubmitAllowed=false。
  const observedHash = observed ? observed.hash : null;
  return {
    ok: false,
    result: {
      protocolVersion: 1,
      status: 'error',
      output: '',
      data: {
        path: target,
        mutation: {
          state: 'committed',
          verified: false,
          durability,
          observedHash,
          resubmitAllowed: false,
        },
        // W10：同样透传警告（如“目录 fsync 失败”正是导致 durability=unconfirmed 的证据）。
        ...(Array.isArray(pub.warnings) && pub.warnings.length > 0
          ? { warnings: pub.warnings } : {}),
        nextAction: { kind: 'needs_operator', tool: null, args: null, resubmitAllowed: false, hint: '已发布但回读验证未通过：勿重写、勿回滚，请人工核对。' },
      },
      error: {
        code: 'IO_ERROR',
        message: readErr
          ? `published but read-back failed: ${readErr.message || readErr}`
          : (durability === 'unconfirmed'
            ? 'published but directory fsync could not be confirmed (durability unconfirmed).'
            : `published but read-back hash mismatch (expected ${expectedHash}, observed ${observedHash}).`),
        retryable: false,
      },
      meta: { complete: false },
    },
  };
}

module.exports = {
  hashBytes,
  assertTextBytes,
  readBytesObservation,
  readObservation,
  assertMutationTarget,
  realpathNearestExisting,
  commitFileWithVerification,
};
