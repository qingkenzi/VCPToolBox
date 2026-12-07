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
    recordFileConflict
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
            return buildErrorReceipt(
              'EditFile',
              'HASH_STATE_MISSING',
              '请先 ReadFile 读取该文件后再 EditFile。',
              { path: effectiveArgs.path || '' }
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
        return { conflictCount, unpinnedRead: false, unpinnedBatchPaths: null };
      }
      return { conflictCount: 0, unpinnedRead: false, unpinnedBatchPaths: null };
    }
    if (receipt.status !== 'success' || !receipt.data || typeof receipt.data !== 'object') {
      return { conflictCount: 0, unpinnedRead: false, unpinnedBatchPaths: null };
    }
    const data = receipt.data;
    const tool = receipt.tool;
    if (tool === 'ReadFile') {
      if (data.batch === true) {
        if (data.hashes && typeof data.hashes === 'object') {
          for (const [p, h] of Object.entries(data.hashes)) {
            recordFileHash(scopeKey, p, h, 'ReadFile', cwd);
          }
        }
        if (Array.isArray(data.files)) {
          for (const f of data.files) {
            if (f?.status === 'success' && f.baseHash) {
              recordFileHash(scopeKey, f.path || f.requestedPath, f.baseHash, 'ReadFile', cwd);
            }
          }
        }
      } else if (data.baseHash) {
        const targetPath = data.path || requestArgs?.path;
        recordFileHash(scopeKey, targetPath, data.baseHash, 'ReadFile', cwd);
      }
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
      unpinnedRead: Boolean(hashContext.unpinnedRead),
      unpinnedBatchPaths: hashContext.unpinnedBatchPaths || null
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