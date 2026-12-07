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
  }

  return {
    normalizeToolkitPath,
    recordFileHash,
    lookupFileHash,
    recordFileConflict,
    reset
  };
}

module.exports = {
  DEFAULT_TOOLKIT_CWD,
  normalizeToolkitPath,
  createFileHashStore
};
