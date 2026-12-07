'use strict';

const path = require('node:path');
const { resolveDefaultCwd, DEFAULT_CWD: DEFAULT_TOOLKIT_CWD } = require('../../Kernel/path-utils.js');

const FULL_SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;
const FILE_HASH_STATE_MAX_SCOPES = 200;
const FILE_HASH_STATE_MAX_PATHS = 500;
const FILE_HASH_STATE_TTL_MS = 2 * 60 * 60 * 1000;
function normalizeToolkitPath(rawPath, cwd) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const trimmed = rawPath.trim();
  if (path.isAbsolute(trimmed)) return path.normalize(trimmed);
  const baseDir = (typeof cwd === 'string' && cwd.trim()) ? cwd.trim() : resolveDefaultCwd();
  return path.resolve(baseDir, trimmed);
}

function createFileHashStore() {
  const fileHashState = new Map();
  const conflictCounter = new Map();
  // 未锁版本（unpinned）观察记录：只记「该路径被读过片段但未拿到全文 SHA-256」，
  // 绝不在这里存任何哈希 —— 用于把「从未读过」与「只读过 unpinned 片段」区分开。
  const unpinnedState = new Map();

  function recordFileHash(scopeKey, rawPath, sha256, sourceTool, cwd) {
    if (!scopeKey || typeof sha256 !== 'string' || !FULL_SHA256_HEX_RE.test(sha256.trim())) return;
    const normPath = normalizeToolkitPath(rawPath, cwd);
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
    // 拿到全文哈希即视为已 pin：撤销该路径的 unpinned 观察标记。
    const unpinnedScope = unpinnedState.get(scopeKey);
    if (unpinnedScope) unpinnedScope.delete(normPath);
  }

  /**
   * 记录「该路径只被读过未锁版本片段（unpinned）」。
   * 仅在本次读取确实拿不到全文 SHA-256 时调用；已有全文哈希的路径不再降级标记。
   */
  function recordUnpinnedObservation(scopeKey, rawPath, cwd) {
    if (!scopeKey) return;
    const normPath = normalizeToolkitPath(rawPath, cwd);
    if (!normPath) return;
    // 已有全文哈希 → 该路径是 pinned 的，不得再标 unpinned。
    const hashedScope = fileHashState.get(scopeKey);
    if (hashedScope && hashedScope.has(normPath)) return;
    const now = Date.now();
    let scopeMap = unpinnedState.get(scopeKey);
    if (scopeMap) {
      unpinnedState.delete(scopeKey);
    } else {
      scopeMap = new Map();
    }
    unpinnedState.set(scopeKey, scopeMap);
    if (unpinnedState.size > FILE_HASH_STATE_MAX_SCOPES) {
      const oldestKey = unpinnedState.keys().next().value;
      if (oldestKey !== undefined) unpinnedState.delete(oldestKey);
    }
    scopeMap.delete(normPath);
    scopeMap.set(normPath, { updatedAt: now });
    if (scopeMap.size > FILE_HASH_STATE_MAX_PATHS) {
      for (const [k, v] of scopeMap.entries()) {
        if (now - v.updatedAt > FILE_HASH_STATE_TTL_MS || scopeMap.size > FILE_HASH_STATE_MAX_PATHS) {
          scopeMap.delete(k);
        }
        if (scopeMap.size <= FILE_HASH_STATE_MAX_PATHS) break;
      }
    }
  }

  /** 查询该路径是否只被读过 unpinned 片段（TTL 内有效）；无记录返回 null。 */
  function lookupUnpinnedObservation(scopeKey, rawPath, cwd) {
    if (!scopeKey) return null;
    const normPath = normalizeToolkitPath(rawPath, cwd);
    if (!normPath) return null;
    const scopeMap = unpinnedState.get(scopeKey);
    if (!scopeMap) return null;
    const entry = scopeMap.get(normPath);
    if (!entry) return null;
    if (Date.now() - entry.updatedAt > FILE_HASH_STATE_TTL_MS) {
      scopeMap.delete(normPath);
      return null;
    }
    return entry;
  }

  function lookupFileHash(scopeKey, rawPath, cwd) {
    if (!scopeKey) return null;
    const normPath = normalizeToolkitPath(rawPath, cwd);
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

  function recordFileConflict(scopeKey, rawPath, cwd) {
    if (!scopeKey) return 1;
    const normPath = normalizeToolkitPath(rawPath, cwd);
    if (!normPath) return 1;
    const scopeMap = fileHashState.get(scopeKey);
    if (scopeMap) scopeMap.delete(normPath);
    const key = `${scopeKey}::${normPath}`;
    const nextCount = (conflictCounter.get(key) || 0) + 1;
    conflictCounter.set(key, nextCount);
    return nextCount;
  }

  function reset() {
    fileHashState.clear();
    conflictCounter.clear();
    unpinnedState.clear();
  }

  return {
    normalizeToolkitPath,
    recordFileHash,
    lookupFileHash,
    recordFileConflict,
    recordUnpinnedObservation,
    lookupUnpinnedObservation,
    reset
  };
}

module.exports = {
  DEFAULT_TOOLKIT_CWD,
  normalizeToolkitPath,
  createFileHashStore
};
