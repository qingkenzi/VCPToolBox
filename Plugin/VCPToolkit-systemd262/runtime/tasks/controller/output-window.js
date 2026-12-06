'use strict';
/**
 * runtime/tasks/controller/output-window.js
 * 日志窗口读取、tail 尾部扫描与游标锚点计算（§2.4）。
 */

const { PARTIAL_REASON, LIMITS, isTerminalFinal } = require('../dto.js');
const { encodeCursor, decodeCursor } = require('../cursor.js');
const { errWith } = require('./validators.js');

function identityForRow(row) {
  return {
    installId: row.install_id,
    bootId: row.boot_id,
    unit: row.unit,
    systemdInvocationId: row.systemd_invocation_id || null,
    handle: row.handle,
  };
}

function createOutputWindow({ reader, readLimits, cursorSecret }) {
  /**
   * 锚点计算（§2.4 不变式 2/3 & DR-05）：
   *  - reader 给出 nextCursor → 用它；
   *  - 活跃任务 EOF（nextCursor=null）→ 铸造稳定锚点（末记录 + 完整长度 / 同 jc + n+1）；
   *  - 活跃任务零记录 → 复用请求 cursor（不递增 nonce）；
   *  - 已终结且可靠读尽（且无请求 cursor）→ null；未可靠读尽则保留原位置。
   */
  function computeAnchor(row, requestCursor, res) {
    const active = !isTerminalFinal(row.state);
    if (res.nextCursor != null) return res.nextCursor;
    const reliableEof = res.reliableEof === true || res.complete === true;
    if (!active) {
      if (!reliableEof) {
        if (requestCursor) return requestCursor;
        return null;
      }
      if (requestCursor) return requestCursor;
      return null;
    }
    const identity = identityForRow(row);
    const records = res.records || [];
    if (records.length > 0) {
      const last = records[records.length - 1];
      let req = null;
      if (requestCursor) {
        try { req = decodeCursor(requestCursor, { cursorSecret }); } catch { req = null; }
      }
      const baseOff = (req && req.jc === last.journalCursor) ? req.off : 0;
      const msgLen = (last.message instanceof Buffer ? last.message : Buffer.from(String(last.message ?? ''), 'utf8')).length;
      return encodeCursor({
        h: identity.handle,
        b: identity.bootId,
        i: identity.systemdInvocationId,
        jc: last.journalCursor,
        off: baseOff + msgLen,
        n: (req ? req.n : 0) + 1,
      }, { cursorSecret });
    }
    if (requestCursor) {
      return requestCursor;
    }
    return null;
  }

  /**
   * 读取输出窗口。返回 { output, cursor, limited, encoding, ... }。
   * 错误码（LOG_UNAVAILABLE/CURSOR_EXPIRED/INVALID_CURSOR…）抛给调用方按 §2.7 映射。
   */
  async function readOutputWindow(row, requestCursor, tailLines = null) {
    const identity = identityForRow(row);
    if (!identity.systemdInvocationId) {
      return {
        output: '', cursor: computeAnchor(row, requestCursor, { records: [], nextCursor: null }),
        limited: false, complete: false, headSkipped: false, encoding: 'none', records: 0, invocationPending: true,
      };
    }
    const checkRes = (res) => {
      switch (res.code) {
        case 'OK':
        case 'OK_LIMIT':
        case 'OK_END':
          return;
        case 'EXTERNAL_CANCEL':
          throw errWith('ABORTED', 'read cancelled');
        default:
          throw errWith(
            res.code === 'MISSING_INVOCATION' || res.code === 'INCONSISTENT_END' ? 'LOG_UNAVAILABLE' : res.code,
            `journal read: ${res.code}${res.reason ? ` (${res.reason})` : ''}`,
          );
      }
    };
    if (Number.isSafeInteger(tailLines) && tailLines > 0) {
      const scanLimits = {
        maxRecords: 1024,
        maxBytes: LIMITS.DEFAULT_JOURNAL_READ_MAX_BYTES,
        maxMessageBytes: readLimits.maxMessageBytes,
      };
      const MAX_TAIL_SCAN_PAGES = 32;
      const tailBuf = [];
      let headSkipped = false;
      let cur = null;
      let lastRes = null;
      for (let page = 0; page < MAX_TAIL_SCAN_PAGES; page += 1) {
        const res = await reader.readWindow(identity, cur, scanLimits);
        checkRes(res);
        lastRes = res;
        for (const rec of (res.records || [])) {
          const b = rec.message instanceof Buffer ? rec.message : Buffer.from(String(rec.message ?? ''), 'utf8');
          if (b.length === 0) continue;
          tailBuf.push({ ...rec, message: b });
          if (tailBuf.length > tailLines) {
            tailBuf.shift();
            headSkipped = true;
          }
        }
        if (res.complete === true || !res.nextCursor) break;
        cur = res.nextCursor;
      }
      // 受单页字节上限约束，从尾部保留最新记录
      let keptBytes = 0;
      let startIdx = tailBuf.length;
      for (let i = tailBuf.length - 1; i >= 0; i -= 1) {
        const need = tailBuf[i].message.length + 1;
        if (startIdx < tailBuf.length && keptBytes + need > readLimits.maxBytes) {
          headSkipped = true;
          break;
        }
        keptBytes += need;
        startIdx = i;
      }
      const kept = tailBuf.slice(startIdx);
      const eofTerminal = lastRes && lastRes.complete === true && isTerminalFinal(row.state);
      const bufs = [];
      let nonUtf8 = false;
      for (let ri = 0; ri < kept.length; ri += 1) {
        const rec = kept[ri];
        let b = rec.message;
        if (kept.length === 1 && b.length > readLimits.maxBytes) {
          let cutOff = b.length - readLimits.maxBytes;
          while (cutOff < b.length && (b[cutOff] & 0xc0) === 0x80) cutOff += 1;
          b = b.subarray(cutOff);
          headSkipped = true;
        }
        if (rec.encoding === 'non-utf8') nonUtf8 = true;
        bufs.push(b);
        const isLast = ri === kept.length - 1;
        if (!rec.cut && !(isLast && eofTerminal)) bufs.push(Buffer.from('\n'));
      }
      const output = Buffer.concat(bufs).toString('utf8');
      const anchorRes = lastRes || { records: [], nextCursor: null, complete: true };
      const anchor = computeAnchor(row, null, anchorRes);
      const eofReached = Boolean(lastRes && lastRes.complete === true);
      return {
        output,
        cursor: anchor,
        limited: !eofReached || headSkipped,
        complete: eofReached && !headSkipped,
        eofReached,
        headSkipped,
        encoding: nonUtf8 ? 'non-utf8' : (bufs.length ? 'utf8' : 'none'),
        records: kept.length,
        invocationPending: false,
      };
    }
    const res = await reader.readWindow(identity, requestCursor ?? null, readLimits);
    checkRes(res);
    const recs = res.records || [];
    const eofTerminal = res.complete === true && isTerminalFinal(row.state);
    const bufs = [];
    let nonUtf8 = false;
    let deliveredRecords = 0;
    for (let ri = 0; ri < recs.length; ri += 1) {
      const rec = recs[ri];
      const b = rec.message instanceof Buffer ? rec.message : Buffer.from(String(rec.message ?? ''), 'utf8');
      if (rec.encoding === 'non-utf8') nonUtf8 = true;
      if (b.length === 0) continue;
      deliveredRecords += 1;
      bufs.push(b);
      const isLast = ri === recs.length - 1;
      if (!rec.cut && !(isLast && eofTerminal)) bufs.push(Buffer.from('\n'));
    }
    const output = Buffer.concat(bufs).toString('utf8');
    const anchor = computeAnchor(row, requestCursor, res);
    return {
      output,
      cursor: anchor,
      limited: res.partialReason === PARTIAL_REASON.LIMIT,
      complete: res.complete === true,
      headSkipped: false,
      encoding: nonUtf8 ? 'non-utf8' : (bufs.length ? 'utf8' : 'none'),
      records: deliveredRecords,
      ...(res.partialReason === PARTIAL_REASON.LIMIT && Number.isInteger(res.remainingLines) ? { remainingLines: res.remainingLines } : {}),
      ...(res.partialReason === PARTIAL_REASON.LIMIT && Number.isInteger(res.remainingBytes) ? { remainingBytes: res.remainingBytes } : {}),
      ...(res.partialReason === PARTIAL_REASON.LIMIT && res.remainingLowerBound === true ? { remainingLowerBound: true } : {}),
      invocationPending: false,
    };
  }

  return {
    identityForRow,
    readOutputWindow,
    computeAnchor,
  };
}

module.exports = {
  identityForRow,
  createOutputWindow,
};