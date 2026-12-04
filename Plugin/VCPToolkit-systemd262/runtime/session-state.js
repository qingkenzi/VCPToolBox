'use strict';

const path = require('node:path');
const crypto = require('node:crypto');

const CURSOR_ALIAS_PREFIX = 'cur-';
const CURSOR_ALIAS_MAX_SIZE = 500;
const CURSOR_ALIAS_TTL_MS = 2 * 60 * 60 * 1000;

const HANDLE_ALIAS_PREFIX = 'hnd-';
const HANDLE_ALIAS_MAX_SIZE = 500;
const HANDLE_ALIAS_TTL_MS = 2 * 60 * 60 * 1000;

const FULL_SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;
const FILE_HASH_STATE_MAX_SCOPES = 200;
const FILE_HASH_STATE_MAX_PATHS = 500;
const FILE_HASH_STATE_TTL_MS = 2 * 60 * 60 * 1000;
const DEFAULT_TOOLKIT_CWD = '/opt/VCPToolBox';

function normalizeToolkitPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const trimmed = rawPath.trim();
  if (path.isAbsolute(trimmed)) return path.normalize(trimmed);
  const baseDir = (process.env.VCP_TOOLKIT_CWD && process.env.VCP_TOOLKIT_CWD.trim()) || DEFAULT_TOOLKIT_CWD;
  return path.resolve(baseDir, trimmed);
}

function createSessionState() {
  const cursorAliasStore = new Map();
  const handleAliasStore = new Map();
  const handleReverseStore = new Map();
  const fileHashState = new Map();
  const conflictCounter = new Map();

  function recordFileHash(scopeKey, rawPath, sha256, sourceTool) {
    if (!scopeKey || typeof sha256 !== 'string' || !FULL_SHA256_HEX_RE.test(sha256.trim())) return;
    const normPath = normalizeToolkitPath(rawPath);
    if (!normPath) return;
    const now = Date.now();
    let scopeMap = fileHashState.get(scopeKey);
    if (scopeMap) {
      fileHashState.delete(scopeKey);
    } else {
      scopeMap = new Map();
    }
    fileHashState.set(scopeKey, scopeMap);
    if (fileHashState.size > FILE_HASH_STATE_MAX_SCOPES) {
      const oldestKey = fileHashState.keys().next().value;
      if (oldestKey !== undefined) fileHashState.delete(oldestKey);
    }
    const prev = scopeMap.get(normPath);
    if (prev) scopeMap.delete(normPath);
    scopeMap.set(normPath, {
      sha256: sha256.trim().toLowerCase(),
      updatedAt: now,
      sourceTool
    });
    if (scopeMap.size > FILE_HASH_STATE_MAX_PATHS) {
      for (const [k, v] of scopeMap.entries()) {
        if (now - v.updatedAt > FILE_HASH_STATE_TTL_MS || scopeMap.size > FILE_HASH_STATE_MAX_PATHS) {
          scopeMap.delete(k);
        }
        if (scopeMap.size <= FILE_HASH_STATE_MAX_PATHS) break;
      }
    }
    if (sourceTool === 'ReadFile' || sourceTool === 'EditFile' || sourceTool === 'WriteFile') {
      conflictCounter.delete(`${scopeKey}::${normPath}`);
    }
  }

  function lookupFileHash(scopeKey, rawPath) {
    if (!scopeKey) return null;
    const normPath = normalizeToolkitPath(rawPath);
    if (!normPath) return null;
    const scopeMap = fileHashState.get(scopeKey);
    if (!scopeMap) return null;
    const entry = scopeMap.get(normPath);
    if (!entry) return null;
    if (Date.now() - entry.updatedAt > FILE_HASH_STATE_TTL_MS) {
      scopeMap.delete(normPath);
      return null;
    }
    scopeMap.delete(normPath);
    scopeMap.set(normPath, entry);
    return entry;
  }

  function recordFileConflict(scopeKey, rawPath) {
    if (!scopeKey) return 1;
    const normPath = normalizeToolkitPath(rawPath);
    if (!normPath) return 1;
    const scopeMap = fileHashState.get(scopeKey);
    if (scopeMap) scopeMap.delete(normPath);
    const key = `${scopeKey}::${normPath}`;
    const nextCount = (conflictCounter.get(key) || 0) + 1;
    conflictCounter.set(key, nextCount);
    return nextCount;
  }

  function issueCursorAlias(rawCursor) {
    if (typeof rawCursor !== 'string' || !rawCursor || rawCursor.startsWith(CURSOR_ALIAS_PREFIX)) {
      return rawCursor;
    }
    const alias = `${CURSOR_ALIAS_PREFIX}${crypto.randomBytes(4).toString('hex')}`;
    const now = Date.now();
    cursorAliasStore.set(alias, {
      rawCursor,
      expiresAt: now + CURSOR_ALIAS_TTL_MS
    });
    if (cursorAliasStore.size > CURSOR_ALIAS_MAX_SIZE) {
      for (const [k, v] of cursorAliasStore.entries()) {
        if (v.expiresAt < now || cursorAliasStore.size > CURSOR_ALIAS_MAX_SIZE) {
          cursorAliasStore.delete(k);
        }
        if (cursorAliasStore.size <= CURSOR_ALIAS_MAX_SIZE) break;
      }
    }
    return alias;
  }

  function resolveCursorAlias(cursor) {
    if (typeof cursor !== 'string' || !cursor.startsWith(CURSOR_ALIAS_PREFIX)) {
      return { ok: true, cursor };
    }
    const entry = cursorAliasStore.get(cursor);
    if (!entry || entry.expiresAt < Date.now()) {
      if (entry) cursorAliasStore.delete(cursor);
      return {
        ok: false,
        code: 'CURSOR_EXPIRED',
        message: `游标 ${cursor} 已失效，请丢弃并重新读取。`
      };
    }
    cursorAliasStore.delete(cursor);
    cursorAliasStore.set(cursor, entry);
    return { ok: true, cursor: entry.rawCursor };
  }

  function issueHandleAlias(rawHandle) {
    if (typeof rawHandle !== 'string' || !rawHandle || rawHandle.startsWith(HANDLE_ALIAS_PREFIX)) {
      return rawHandle;
    }
    const now = Date.now();
    const existingAlias = handleReverseStore.get(rawHandle);
    if (existingAlias) {
      const existingEntry = handleAliasStore.get(existingAlias);
      if (existingEntry && existingEntry.expiresAt >= now) {
        existingEntry.expiresAt = now + HANDLE_ALIAS_TTL_MS;
        handleAliasStore.delete(existingAlias);
        handleAliasStore.set(existingAlias, existingEntry);
        return existingAlias;
      }
      handleReverseStore.delete(rawHandle);
      if (existingEntry) handleAliasStore.delete(existingAlias);
    }
    const alias = `${HANDLE_ALIAS_PREFIX}${crypto.randomBytes(4).toString('hex')}`;
    handleAliasStore.set(alias, {
      rawHandle,
      expiresAt: now + HANDLE_ALIAS_TTL_MS
    });
    handleReverseStore.set(rawHandle, alias);
    if (handleAliasStore.size > HANDLE_ALIAS_MAX_SIZE) {
      for (const [k, v] of handleAliasStore.entries()) {
        if (v.expiresAt < now || handleAliasStore.size > HANDLE_ALIAS_MAX_SIZE) {
          handleAliasStore.delete(k);
          if (handleReverseStore.get(v.rawHandle) === k) {
            handleReverseStore.delete(v.rawHandle);
          }
        }
        if (handleAliasStore.size <= HANDLE_ALIAS_MAX_SIZE) break;
      }
    }
    return alias;
  }

  function resolveHandleAlias(handle) {
    if (typeof handle !== 'string' || !handle.startsWith(HANDLE_ALIAS_PREFIX)) {
      return { ok: true, handle };
    }
    const entry = handleAliasStore.get(handle);
    if (!entry || entry.expiresAt < Date.now()) {
      if (entry) {
        handleAliasStore.delete(handle);
        if (handleReverseStore.get(entry.rawHandle) === handle) {
          handleReverseStore.delete(entry.rawHandle);
        }
      }
      return {
        ok: false,
        code: 'HANDLE_EXPIRED',
        message: `句柄 ${handle} 已失效，请凭原 requestId 调 ShellAwait 对账。`
      };
    }
    handleAliasStore.delete(handle);
    handleAliasStore.set(handle, entry);
    return { ok: true, handle: entry.rawHandle };
  }

  function prepareInboundArgs(args, scopeKey) {
    let effectiveArgs = args;

    if (effectiveArgs && typeof effectiveArgs.cursor === 'string' && effectiveArgs.cursor.startsWith(CURSOR_ALIAS_PREFIX)) {
      const resolved = resolveCursorAlias(effectiveArgs.cursor);
      if (!resolved.ok) {
        return {
          ok: false,
          code: resolved.code,
          message: resolved.message,
          errorReceipt: {
            protocolVersion: 1,
            tool: effectiveArgs.tool || 'ShellAwait',
            status: 'error',
            output: '',
            data: {},
            meta: { complete: true },
            error: { code: resolved.code, message: resolved.message, retryable: false }
          }
        };
      }
      effectiveArgs = { ...effectiveArgs, cursor: resolved.cursor };
    }

    if (effectiveArgs && typeof effectiveArgs.handle === 'string' && effectiveArgs.handle.startsWith(HANDLE_ALIAS_PREFIX)) {
      const resolvedHandle = resolveHandleAlias(effectiveArgs.handle);
      if (!resolvedHandle.ok) {
        return {
          ok: false,
          code: resolvedHandle.code,
          message: resolvedHandle.message,
          errorReceipt: {
            protocolVersion: 1,
            tool: effectiveArgs.tool || 'ShellAwait',
            status: 'error',
            output: '',
            data: {},
            meta: { complete: true },
            error: { code: resolvedHandle.code, message: resolvedHandle.message, retryable: false }
          }
        };
      }
      effectiveArgs = { ...effectiveArgs, handle: resolvedHandle.handle };
    }

    let unpinnedRead = false;
    let unpinnedBatchPaths = null;
    if (effectiveArgs && typeof effectiveArgs === 'object' && !Array.isArray(effectiveArgs)) {
      if (effectiveArgs.tool === 'EditFile') {
        const hasExplicitHash = typeof effectiveArgs.expectedHash === 'string' && effectiveArgs.expectedHash.trim().length > 0;
        if (!hasExplicitHash) {
          const cached = lookupFileHash(scopeKey, effectiveArgs.path);
          if (!cached) {
            const missingMsg = '请先 ReadFile 读取该文件后再 EditFile。';
            return {
              ok: false,
              code: 'HASH_STATE_MISSING',
              message: missingMsg,
              errorReceipt: {
                protocolVersion: 1,
                tool: 'EditFile',
                status: 'error',
                output: '',
                data: { path: effectiveArgs.path || '' },
                meta: { complete: true },
                error: { code: 'HASH_STATE_MISSING', message: missingMsg, retryable: false }
              }
            };
          }
          effectiveArgs = { ...effectiveArgs, expectedHash: cached.sha256 };
        }
      } else if (effectiveArgs.tool === 'ReadFile') {
        const hasExplicitHash = typeof effectiveArgs.expectedHash === 'string' && effectiveArgs.expectedHash.trim().length > 0;
        if (effectiveArgs.path && !hasExplicitHash && Number(effectiveArgs.offset) > 1) {
          const cached = lookupFileHash(scopeKey, effectiveArgs.path);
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
            const patched = parsedPaths.map(item => {
              if (typeof item === 'string' && defaultOffset > 1) {
                const cached = lookupFileHash(scopeKey, item);
                if (cached) {
                  changed = true;
                  return { path: item, expectedHash: cached.sha256 };
                }
                const norm = normalizeToolkitPath(item);
                if (norm) {
                  if (!unpinnedBatchPaths) unpinnedBatchPaths = new Set();
                  unpinnedBatchPaths.add(norm);
                }
                return item;
              }
              if (item && typeof item === 'object' && !Array.isArray(item) && item.path && !item.expectedHash) {
                const effOffset = item.offset !== undefined ? Number(item.offset) : defaultOffset;
                if (effOffset > 1) {
                  const cached = lookupFileHash(scopeKey, item.path);
                  if (cached) {
                    changed = true;
                    return { ...item, expectedHash: cached.sha256 };
                  }
                  const norm = normalizeToolkitPath(item.path);
                  if (norm) {
                    if (!unpinnedBatchPaths) unpinnedBatchPaths = new Set();
                    unpinnedBatchPaths.add(norm);
                  }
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
    const { scopeKey, requestArgs } = hashContext;
    if (receipt.status === 'error') {
      if (receipt.tool === 'WriteFile' && receipt.data?.batch && typeof receipt.data.batch === 'object') {
        const batchObj = receipt.data.batch;
        if (batchObj.hashes && typeof batchObj.hashes === 'object') {
          for (const [p, h] of Object.entries(batchObj.hashes)) {
            recordFileHash(scopeKey, p, h, 'WriteFile');
          }
        }
        if (Array.isArray(batchObj.completed)) {
          for (const item of batchObj.completed) {
            if (item?.hash && item.path) recordFileHash(scopeKey, item.path, item.hash, 'WriteFile');
          }
        }
      }
      if (receipt.tool === 'EditFile' && receipt.error?.code === 'CONFLICT') {
        const targetPath = receipt.data?.path || requestArgs?.path;
        const conflictCount = recordFileConflict(scopeKey, targetPath);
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
            recordFileHash(scopeKey, p, h, 'ReadFile');
          }
        }
        if (Array.isArray(data.files)) {
          for (const f of data.files) {
            if (f?.status === 'success' && f.baseHash) {
              recordFileHash(scopeKey, f.path || f.requestedPath, f.baseHash, 'ReadFile');
            }
          }
        }
      } else if (data.baseHash) {
        const targetPath = data.path || requestArgs?.path;
        recordFileHash(scopeKey, targetPath, data.baseHash, 'ReadFile');
      }
    } else if (tool === 'Search') {
      if (Array.isArray(data.evidence)) {
        for (const item of data.evidence) {
          if (item?.versioned === true && item.sha256 && item.path) {
            recordFileHash(scopeKey, item.path, item.sha256, 'Search');
          }
        }
      }
    } else if (tool === 'WriteFile') {
      if (data.batch === true) {
        if (data.hashes && typeof data.hashes === 'object') {
          for (const [p, h] of Object.entries(data.hashes)) {
            recordFileHash(scopeKey, p, h, 'WriteFile');
          }
        }
        if (Array.isArray(data.files)) {
          for (const f of data.files) {
            if (f?.hash && f.path) recordFileHash(scopeKey, f.path, f.hash, 'WriteFile');
          }
        }
      } else {
        const h = data.mutation?.observedHash || data.postHash;
        recordFileHash(scopeKey, data.path || requestArgs?.path, h, 'WriteFile');
      }
    } else if (tool === 'EditFile') {
      const h = data.mutation?.observedHash || data.postHash;
      recordFileHash(scopeKey, data.path || requestArgs?.path, h, 'EditFile');
    }
    return {
      conflictCount: 0,
      unpinnedRead: Boolean(hashContext.unpinnedRead),
      unpinnedBatchPaths: hashContext.unpinnedBatchPaths || null
    };
  }

  function reset() {
    cursorAliasStore.clear();
    handleAliasStore.clear();
    handleReverseStore.clear();
    fileHashState.clear();
    conflictCounter.clear();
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