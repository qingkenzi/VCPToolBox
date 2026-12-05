'use strict';

const crypto = require('node:crypto');

const CURSOR_ALIAS_PREFIX = 'cur-';
const CURSOR_ALIAS_MAX_SIZE = 500;
const CURSOR_ALIAS_TTL_MS = 2 * 60 * 60 * 1000;

const HANDLE_ALIAS_PREFIX = 'hnd-';
const HANDLE_ALIAS_MAX_SIZE = 500;
const HANDLE_ALIAS_TTL_MS = 2 * 60 * 60 * 1000;

function createAliasStore() {
  const cursorAliasStore = new Map();
  const handleAliasStore = new Map();
  const handleReverseStore = new Map();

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

  function reset() {
    cursorAliasStore.clear();
    handleAliasStore.clear();
    handleReverseStore.clear();
  }

  return {
    issueCursorAlias,
    resolveCursorAlias,
    issueHandleAlias,
    resolveHandleAlias,
    reset
  };
}

module.exports = {
  CURSOR_ALIAS_PREFIX,
  HANDLE_ALIAS_PREFIX,
  createAliasStore
};