'use strict';

const {
  CURSOR_ALIAS_PREFIX,
  HANDLE_ALIAS_PREFIX,
  createAliasStore
} = require('./session/alias-store.js');
const {
  DEFAULT_TOOLKIT_CWD,
  normalizeToolkitPath,
  createFileHashStore
} = require('./session/file-hash-store.js');

function createSessionState() {
  const aliasStore = createAliasStore();
  const fileHashStore = createFileHashStore();

  const {
    issueCursorAlias,
    resolveCursorAlias,
    issueHandleAlias,
    resolveHandleAlias
  } = aliasStore;
  const {
    recordFileHash,
    lookupFileHash,
    recordFileConflict,
    recordUnpinnedObservation,
    lookupUnpinnedObservation
  } = fileHashStore;

  function buildErrorReceipt(tool, code, message, data = {}) {
    return {
      ok: false,
      code,
      message,
      errorReceipt: {
        protocolVersion: 1,
        tool,
        status: 'error',
        output: '',
        data,
        meta: { complete: true },
        error: { code, message, retryable: false }
      }
    };
  }

  function prepareInboundArgs(args, scopeKey, cwd) {
    let effectiveArgs = args;

    if (effectiveArgs && typeof effectiveArgs.cursor === 'string' && effectiveArgs.cursor.startsWith(CURSOR_ALIAS_PREFIX)) {
      const resolved = resolveCursorAlias(effectiveArgs.cursor);
      if (!resolved.ok) {
        return buildErrorReceipt(effectiveArgs.tool || 'ShellAwait', resolved.code, resolved.message);
      }
      effectiveArgs = { ...effectiveArgs, cursor: resolved.cursor };
    }

    if (effectiveArgs && typeof effectiveArgs.handle === 'string' && effectiveArgs.handle.startsWith(HANDLE_ALIAS_PREFIX)) {
      const resolvedHandle = resolveHandleAlias(effectiveArgs.handle);
      if (!resolvedHandle.ok) {
        return buildErrorReceipt(effectiveArgs.tool || 'ShellAwait', resolvedHandle.code, resolvedHandle.message);
      }
      effectiveArgs = { ...effectiveArgs, handle: resolvedHandle.handle };
    }

    let unpinnedRead = false;
    let unpinnedBatchPaths = null;
    if (effectiveArgs && typeof effectiveArgs === 'object' && !Array.isArray(effectiveArgs)) {
      if (effectiveArgs.tool === 'EditFile') {
        const hasExplicitHash = typeof effectiveArgs.expectedHash === 'string' && effectiveArgs.expectedHash.trim().length > 0;
        if (!hasExplicitHash) {
          const cached = lookupFileHash(scopeKey, effectiveArgs.path, cwd);
          if (!cached) {
            // 「提示语不说谎」：区分「从未读过该文件」与「该文件仅读过 unpinned 片段」。
            const unpinnedOnly = Boolean(lookupUnpinnedObservation(scopeKey, effectiveArgs.path, cwd));
            if (unpinnedOnly) {
              return buildErrorReceipt(
                'EditFile',
                'HASH_STATE_MISSING',
                '该文件只被读过未锁版本片段（unpinned），未获得可用于 CAS 的全文哈希；'
                  + '请整文件 ReadFile（不带 offset/limit），或显式传 expectedHash。',
                { path: effectiveArgs.path || '', reason: 'unpinned_only' }
              );
            }
            return buildErrorReceipt(
              'EditFile',
              'HASH_STATE_MISSING',
              '请先 ReadFile 读取该文件后再 EditFile。',
              { path: effectiveArgs.path || '', reason: 'never_read' }
            );
          }
          effectiveArgs = { ...effectiveArgs, expectedHash: cached.sha256 };
        }
      } else if (effectiveArgs.tool === 'ReadFile') {
        const hasExplicitHash = typeof effectiveArgs.expectedHash === 'string' && effectiveArgs.expectedHash.trim().length > 0;
        if (effectiveArgs.path && !hasExplicitHash && Number(effectiveArgs.offset) > 1) {
          const cached = lookupFileHash(scopeKey, effectiveArgs.path, cwd);
          if (cached) {
            effectiveArgs = { ...effectiveArgs, expectedHash: cached.sha256 };
          } else {
            unpinnedRead = true;
          }
        } else if (effectiveArgs.paths !== undefined) {
          const wasString = typeof effectiveArgs.paths === 'string';
          let parsedPaths = effectiveArgs.paths;
          if (wasString) {
            try { parsedPaths = JSON.parse(effectiveArgs.paths); } catch { parsedPaths = null; }
          }
          if (Array.isArray(parsedPaths)) {
            let changed = false;
            const defaultOffset = Number(effectiveArgs.offset);
            const markUnpinned = (rawPath) => {
              const norm = normalizeToolkitPath(rawPath, cwd);
              if (norm) {
                if (!unpinnedBatchPaths) unpinnedBatchPaths = new Set();
                unpinnedBatchPaths.add(norm);
              }
            };
            const patched = parsedPaths.map(item => {
              if (typeof item === 'string' && defaultOffset > 1) {
                const cached = lookupFileHash(scopeKey, item, cwd);
                if (cached) {
                  changed = true;
                  return { path: item, expectedHash: cached.sha256 };
                }
                markUnpinned(item);
                return item;
              }
              if (item && typeof item === 'object' && !Array.isArray(item) && item.path && !item.expectedHash) {
                const effOffset = item.offset !== undefined ? Number(item.offset) : defaultOffset;
                if (effOffset > 1) {
                  const cached = lookupFileHash(scopeKey, item.path, cwd);
                  if (cached) {
                    changed = true;
                    return { ...item, expectedHash: cached.sha256 };
                  }
                  markUnpinned(item.path);
                }
              }
              return item;
            });
            if (changed) {
              effectiveArgs = { ...effectiveArgs, paths: wasString ? JSON.stringify(patched) : patched };
            }
          }
        }
      }
    }

    return {
      ok: true,
      effectiveArgs,
      hashContext: {
        scopeKey,
        cwd,
        requestArgs: effectiveArgs,
        unpinnedRead,
        unpinnedBatchPaths
      }
    };
  }

  function recordProtocolV1HashState(receipt, hashContext) {
    if (!hashContext?.scopeKey || !receipt || typeof receipt !== 'object' || receipt.protocolVersion !== 1) {
      return { conflictCount: 0, unpinnedRead: false, unpinnedBatchPaths: null };
    }
    const { scopeKey, requestArgs, cwd } = hashContext;
    if (receipt.status === 'error') {
      if (receipt.tool === 'WriteFile' && receipt.data?.batch && typeof receipt.data.batch === 'object') {
        const batchObj = receipt.data.batch;
        if (batchObj.hashes && typeof batchObj.hashes === 'object') {
          for (const [p, h] of Object.entries(batchObj.hashes)) {
            recordFileHash(scopeKey, p, h, 'WriteFile', cwd);
          }
        }
        if (Array.isArray(batchObj.completed)) {
          for (const item of batchObj.completed) {
            if (item?.hash && item.path) recordFileHash(scopeKey, item.path, item.hash, 'WriteFile', cwd);
          }
        }
      }
      if (receipt.tool === 'EditFile' && receipt.error?.code === 'CONFLICT') {
        const targetPath = receipt.data?.path || requestArgs?.path;
        const conflictCount = recordFileConflict(scopeKey, targetPath, cwd);
        // CONFLICT 时若该路径此前只被读过 unpinned 片段，投影层需要给出对应提示（不伪造哈希）。
        const unpinnedOnly = Boolean(lookupUnpinnedObservation(scopeKey, targetPath, cwd));
        return { conflictCount, unpinnedRead: false, unpinnedBatchPaths: null, unpinnedOnly };
      }
      return { conflictCount: 0, unpinnedRead: false, unpinnedBatchPaths: null };
    }
    if (receipt.status !== 'success' || !receipt.data || typeof receipt.data !== 'object') {
      return { conflictCount: 0, unpinnedRead: false, unpinnedBatchPaths: null };
    }
    const data = receipt.data;
    const tool = receipt.tool;
    if (tool === 'ReadFile') {
      // 同一 fd 快照入账：ReadFile 的 baseHash 来自与正文同一份 buffer 的全文 SHA-256
      // （tools/ReadFile.js 的单次 readBytesObservation，不二次打开文件）。
      // 这里把每条实际拿到全文哈希的路径记入会话账本；requestedPath 同步入账，
      // 使符号链接/相对路径两种写法都能命中同一个版本。
      const recorded = new Set();
      const recordReadHash = (rawPath, sha) => {
        if (!rawPath || typeof sha !== 'string') return;
        recordFileHash(scopeKey, rawPath, sha, 'ReadFile', cwd);
        const norm = normalizeToolkitPath(rawPath, cwd);
        if (norm) recorded.add(norm);
      };
      if (data.batch === true) {
        if (data.hashes && typeof data.hashes === 'object') {
          for (const [p, h] of Object.entries(data.hashes)) recordReadHash(p, h);
        }
        if (Array.isArray(data.files)) {
          for (const f of data.files) {
            if (f?.status === 'success' && f.baseHash) {
              recordReadHash(f.path || f.requestedPath, f.baseHash);
              if (f.requestedPath) recordReadHash(f.requestedPath, f.baseHash);
            }
          }
        }
      } else if (data.baseHash) {
        recordReadHash(data.path || requestArgs?.path, data.baseHash);
        if (requestArgs?.path) recordReadHash(requestArgs.path, data.baseHash);
      }
      // unpinned 对账：读取前按 offset>1 猜测的「未锁版本」候选，
      // 凡本次已拿到全文哈希即视为已 pin（不标 unpinned）；只有确实无全文哈希的路径才保留。
      let unpinnedRead = Boolean(hashContext.unpinnedRead);
      let unpinnedBatchPaths = hashContext.unpinnedBatchPaths instanceof Set
        ? hashContext.unpinnedBatchPaths
        : null;
      if (unpinnedBatchPaths) {
        const remaining = new Set();
        for (const normPath of unpinnedBatchPaths) {
          if (recorded.has(normPath)) continue;
          remaining.add(normPath);
          recordUnpinnedObservation(scopeKey, normPath, cwd);
        }
        unpinnedBatchPaths = remaining.size > 0 ? remaining : null;
      }
      if (unpinnedRead) {
        const targetPath = data.path || requestArgs?.path;
        const norm = normalizeToolkitPath(targetPath, cwd);
        if (norm && recorded.has(norm)) {
          unpinnedRead = false;
        } else {
          recordUnpinnedObservation(scopeKey, targetPath, cwd);
        }
      }
      return { conflictCount: 0, unpinnedRead, unpinnedBatchPaths, unpinnedOnly: false };
    } else if (tool === 'Search') {
      if (Array.isArray(data.evidence)) {
        for (const item of data.evidence) {
          if (item?.versioned === true && item.sha256 && item.path) {
            recordFileHash(scopeKey, item.path, item.sha256, 'Search', cwd);
          }
        }
      }
    } else if (tool === 'WriteFile') {
      if (data.batch === true) {
        if (data.hashes && typeof data.hashes === 'object') {
          for (const [p, h] of Object.entries(data.hashes)) {
            recordFileHash(scopeKey, p, h, 'WriteFile', cwd);
          }
        }
        if (Array.isArray(data.files)) {
          for (const f of data.files) {
            if (f?.hash && f.path) recordFileHash(scopeKey, f.path, f.hash, 'WriteFile', cwd);
          }
        }
      } else {
        const h = data.mutation?.observedHash || data.postHash;
        recordFileHash(scopeKey, data.path || requestArgs?.path, h, 'WriteFile', cwd);
      }
    } else if (tool === 'EditFile') {
      const h = data.mutation?.observedHash || data.postHash;
      recordFileHash(scopeKey, data.path || requestArgs?.path, h, 'EditFile', cwd);
    }
    return {
      conflictCount: 0,
      unpinnedRead: false,
      unpinnedBatchPaths: null,
      unpinnedOnly: false
    };
  }

  function reset() {
    aliasStore.reset();
    fileHashStore.reset();
  }

  return {
    normalizeToolkitPath,
    recordFileHash,
    lookupFileHash,
    recordFileConflict,
    recordUnpinnedObservation,
    lookupUnpinnedObservation,
    issueCursorAlias,
    resolveCursorAlias,
    issueHandleAlias,
    resolveHandleAlias,
    prepareInboundArgs,
    recordProtocolV1HashState,
    reset
  };
}

const defaultSessionState = createSessionState();

module.exports = {
  CURSOR_ALIAS_PREFIX,
  HANDLE_ALIAS_PREFIX,
  DEFAULT_TOOLKIT_CWD,
  normalizeToolkitPath,
  createSessionState,
  defaultSessionState,
  ...defaultSessionState
};