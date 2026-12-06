'use strict';
/**
 * runtime/tasks/journal.js
 * journald 日志读取器（手册 §9 日志读取、B批 §2.4）。
 *
 * createJournalReader(options) 构造无 I/O；正式实现走 sd-journal helper 或
 * 已验证的等价方案（由 options.backend 注入替身）。不得隐式启动无界
 * `journalctl --follow`，不建立任务共享累计器。
 *
 * 接口：reader.readWindow(identity, cursor, limits, signal) -> Promise<result>
 *
 * 身份：installId / bootId / unit / systemdInvocationId 全齐；缺 invocation
 * 身份时必须拒绝"精确任务日志读取"，不能只按 unit 猜测新旧运行。
 *
 * cursor：不透明、带版本、绑定 handle/boot/invocation 的调用者令牌
 * （见 cursor.js），不保存到 SQLite、后端不维护共享 offset。
 *   - 篡改 / 错任务 / 格式非法 → result.code = 'INVALID_CURSOR'
 *   - 游标失效或 journal 已轮转 → result.code = 'CURSOR_EXPIRED'
 *   - 后端不可用（本机无 journal / 未接真实日志）→ result.code = 'LOG_UNAVAILABLE'
 * 不静默从头读取。
 *
 * limits 同时约束记录数 / 字节数 / 单条 MESSAGE 字节数；达到预算返回
 * partialReason='limit' 与下一 cursor。单条超长 MESSAGE 必须可分片续读，
 * 不得截断后跳过剩余内容。UTF-8 分片不切断码点；原始非 UTF-8 明确编码状态。
 */

const { LIMITS } = require('./dto.js');
const { encodeCursor, cursorFor } = require('./cursor.js');

/** 单次 window 默认预算（手册 §5 / §9）。 */
const DEFAULTS = Object.freeze({
  maxRecords: 1024,
  maxBytes: LIMITS.DEFAULT_JOURNAL_READ_MAX_BYTES, // 256 KiB
  maxMessageBytes: 64 * 1024,
});

function fail(code, message) {
  const e = new Error(message);
  e.code = code;
  throw e;
}

const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

function isUtf8(buf) {
  return Buffer.compare(Buffer.from(buf.toString('utf8'), 'utf8'), buf) === 0;
}

/** 归一化单条记录为 Buffer；对 UTF-8 文本剥离 ANSI CSI 色彩/控制序列（非 UTF-8 保持原字节）。 */
function normalizeMessageBuf(raw) {
  const b = raw.message instanceof Buffer ? raw.message : Buffer.from(String(raw.message ?? ''), 'utf8');
  if (raw.encoding !== 'non-utf8' && b.includes(0x1b) && isUtf8(b)) {
    return Buffer.from(b.toString('utf8').replace(ANSI_CSI_RE, ''), 'utf8');
  }
  return b;
}

/**
 * 从 `start` 向后找一个 UTF-8 干净切断边界：返回 ≤ 
 * 期望端、但绝不切断一个码点的最大可用字节位置。
 * 规则：位置 `e` 是合法边界当 `buffer[e]` 不是 UTF-8 续字节（或 e == buffer.length）。
 */
function utf8BoundaryEnd(buffer, start, end) {
  let e = end;
  if (e < start) e = start;
  if (e > buffer.length) e = buffer.length;
  while (e > start && (buffer[e] & 0xc0) === 0x80) e--;
  return e;
}

/**
 * 纯函数：从一条 MESSAGE 切出一片（每次窗口对超长记录只取一片，片段可续读）。
 * @param {Buffer} buffer 整条 MESSAGE（字节）
 * @param {number} start 起始字节偏移（>=0）
 * @param {number} budget 本片预算（>0 字节）
 * @returns {{ chunk: Buffer, nextStart: number, cut: boolean }}
 *   cut=true 表示本条还有剩余待续读；nextStart 为下一片起始。
 */
function sliceMessage(buffer, start, budget) {
  if (!Buffer.isBuffer(buffer)) throw new TypeError('sliceMessage: buffer required');
  if (budget <= 0) throw new RangeError('sliceMessage: budget must be > 0');
  if (!Number.isSafeInteger(start) || start < 0 || start > buffer.length) {
    throw new RangeError('sliceMessage: start out of range');
  }
  const avail = buffer.length - start;
  if (avail <= budget) {
    return { chunk: buffer.subarray(start), nextStart: buffer.length, cut: false };
  }
  let end = start + budget;
  const b = utf8BoundaryEnd(buffer, start, end); // 绝不切码点
  if (b > start) {
    end = b;
  } else {
    // 预算小于首码点长度（b 退回 start）：不能保留 start+budget 的脏切点，
    // 否则会切断码点并把合法 UTF-8 误标为 non-utf8（主审实测：budget=1 切 '你' 得 [0xE4]）。
    const lead = buffer[start];
    if (lead >= 0xc2 && lead <= 0xf4) {
      // 合法多字节码点：向前扩展到码点末尾（最多超预算 3 字节，超支有界且不丢字节）
      let f = start + 1;
      const cap = Math.min(start + 4, buffer.length);
      while (f < cap && (buffer[f] & 0xc0) === 0x80) f++;
      const invalidRun = f < buffer.length && (buffer[f] & 0xc0) === 0x80; // 续字节 >4：非法序列
      end = invalidRun ? start + budget : f;
      if (end >= buffer.length) {
        return { chunk: buffer.subarray(start), nextStart: buffer.length, cut: false };
      }
    } else {
      // 非 UTF-8 起始字节：按预算硬切，编码状态由上层 isUtf8 标记 non-utf8（正确语义）
      end = start + budget;
    }
  }
  return { chunk: buffer.subarray(start, end), nextStart: end, cut: true };
}

/** 归一化 limits（不信任调用者传的类型）。 */
function normalizeLimits(limits) {
  const l = limits || {};
  const pick = (k, dflt) => (Number.isSafeInteger(l[k]) && l[k] > 0 ? l[k] : dflt);
  const pickNonNeg = (k, dflt) => (Number.isSafeInteger(l[k]) && l[k] >= 0 ? l[k] : dflt);
  return {
    maxRecords: pick('maxRecords', DEFAULTS.maxRecords),
    maxBytes: pick('maxBytes', DEFAULTS.maxBytes),
    maxMessageBytes: pick('maxMessageBytes', DEFAULTS.maxMessageBytes),
    tailSlackLines: pickNonNeg('tailSlackLines', 0),
    tailSlackBytes: pickNonNeg('tailSlackBytes', 0),
  };
}

/**
 * 构造日志读取器。
 * @param {object} [options]
 * @param {object}  [options.backend]  经过验证的后端（正式 sd-journal helper 或替身），须含：
 *   read(meta, signal) -> Promise<{
 *     records: Array<{ journalCursor:String, message:Buffer|string, encoding?:'utf8'|'non-utf8',
 *                      realtime?:number }>,
 *     nextJournalCursor: String|null,   // 下一窗口起点（null 表示日志末尾）
 *     endOfLog: Boolean,
 *     expired?: Boolean,                // journal 已轮转 / 游标失效
 *     logUnavailable?: Boolean
 *   }>
 *   其中 meta = { identity, startJournalCursor, startOffset, signal }。
 *   契约（reader 与 backend 必须一致）：
 *     - records[].message 必须是该记录**完整内容**；字节定位（startOffset）由 reader 全权负责，
 *       backend 的 startJournalCursor/startOffset 仅用于自身位置推判（如记录耗尽判定）。
 *     - nextJournalCursor 是**下一条记录**的游标（同一条记录的分片中继由令牌 off 承载）；
 *       只要 endOfLog=false 且本批有记录，就必须给出非 null 的 nextJournalCursor，
 *       否则 reader 返回 INCONSISTENT_END（不得静默判读尽）。
 *     - endOfLog=true 只表示“无新记录”；分片中的最后一条记录仍可按 (jc, off) 续读。
 * @param {string} [options.cursorSecret]  传给 cursor 模块的校验 secret
 */
function createJournalReader(options) {
  const opts = options || {};
  const backend = opts.backend || null;

  /** 组装下一 cursor（把本次后端 journalCursor 与分片偏移绑定进令牌）。 */
  function buildNext(identity, journalCursor, offset, n) {
    return encodeCursor({
      h: identity.handle,
      b: identity.bootId,
      i: identity.systemdInvocationId,
      jc: journalCursor,
      off: offset,
      n,
    }, { cursorSecret: opts.cursorSecret });
  }

  async function readWindow(identity, cursor, limits, signal) {
    // ── 身份校验：缺 invocation 拒绝精确读取 ──
    if (!identity || typeof identity !== 'object') {
      return { code: 'INVALID_IDENTITY', records: [], nextCursor: null, complete: false };
    }
    const missing = [];
    for (const k of ['installId', 'bootId', 'unit', 'systemdInvocationId']) {
      const v = identity[k];
      if (typeof v !== 'string' || v.length === 0) missing.push(k);
    }
    if (missing.length) {
      return { code: 'MISSING_INVOCATION', missing, records: [], nextCursor: null, complete: false };
    }

    // ── 后端缺失：正式走 sd-journal；本机无 journal → LOG_UNAVAILABLE ──
    if (!backend) {
      return { code: 'LOG_UNAVAILABLE', records: [], nextCursor: null, complete: false };
    }

    // ── cursor 解码与绑定校验 ──
    let start = null;
    if (cursor != null && cursor !== '') {
      try {
        start = cursorFor(identity, cursor, { cursorSecret: opts.cursorSecret });
      } catch (e) {
        if (e.code === 'INVALID_CURSOR' || e.code === 'CURSOR_VERSION') {
          return { code: 'INVALID_CURSOR', reason: e.reason || 'malformed', records: [], nextCursor: null, complete: false };
        }
        throw e;
      }
    }

    const lim = normalizeLimits(limits);

    // ── 请求后端 ──
    let out;
    try {
      out = await backend.read({
        identity,
        startJournalCursor: start ? start.jc : null,
        startOffset: start ? start.off : 0,
        signal,
      });
    } catch (e) {
      if (e && e.code === 'ABORTED') return { code: 'EXTERNAL_CANCEL', records: [], nextCursor: null, complete: false };
      if (e && e.code === 'INVALID_CURSOR') return { code: 'INVALID_CURSOR', reason: e.reason || 'malformed', records: [], nextCursor: null, complete: false };
      throw e;
    }
    if (!out) return { code: 'LOG_UNAVAILABLE', records: [], nextCursor: null, complete: false };

    if (out.expired === true) {
      return { code: 'CURSOR_EXPIRED', records: [], nextCursor: null, complete: false };
    }
    if (out.logUnavailable === true) {
      return { code: 'LOG_UNAVAILABLE', records: [], nextCursor: null, complete: false };
    }

    const records = [];
    let spent = 0;
    let partial = null;              // 'limit' | null
    let resumeJc = start ? start.jc : null; // 最后触达的 journal 记录（cut 时为被分片记录）
    let resumeOff = 0;                       // 该记录内的字节位置（cut>0 / 完整消费=记录长度）
    let breakJc = null;                      // 预算在记录边界用尽时，本批第一条未消费记录
    let cut = false;                         // 本窗口是否有记录被分片（同记录续读标志）

    const rawList = out.records || [];
    let remainingLines = 0;
    let remainingBytes = 0;
    let unconsumedStartIdx = -1;

    for (let rawIdx = 0; rawIdx < rawList.length; rawIdx += 1) {
      const raw = rawList[rawIdx];
      if (records.length >= lim.maxRecords) { partial = 'limit'; breakJc = raw.journalCursor; unconsumedStartIdx = rawIdx; break; }
      if (spent >= lim.maxBytes) { partial = 'limit'; breakJc = raw.journalCursor; unconsumedStartIdx = rawIdx; break; }
      const jc = raw.journalCursor;
      const buf = normalizeMessageBuf(raw);
      const rawEnc = raw.encoding === 'non-utf8' ? 'non-utf8' : 'utf8';
      const budget = Math.min(lim.maxMessageBytes, lim.maxBytes - spent);
      if (budget <= 0) { partial = 'limit'; breakJc = jc; unconsumedStartIdx = rawIdx; break; }
      // 本窗口已有完整记录且下一条（含拼行换行符 +1 字节）超剩余预算：在记录边界收手留给下一窗，
      // 避免把正常行腰斩或因换行符累计擦线触发宿主外层截断；
      // 仅当本条是窗口首条（records.length === 0）且单行超限时才分片续读。
      if (records.length > 0 && (buf.length + 1) > budget) {
        partial = 'limit';
        breakJc = jc;
        unconsumedStartIdx = rawIdx;
        break;
      }
      resumeJc = jc;
      // 若这是本窗口首条记录且游标带着同一 jc 的续读偏移，从该偏移继续
      let off = (records.length === 0 && start && start.jc === jc && start.off > 0) ? start.off : 0;
      resumeOff = off;
      const sliced = sliceMessage(buf, off, budget);
      cut = sliced.cut;
      const chunk = sliced.chunk;
      const nextStart = sliced.nextStart;
      const enc = (rawEnc === 'non-utf8' || !isUtf8(chunk))
        ? 'non-utf8'
        : (cut ? 'utf8-partial' : 'utf8');
      records.push({ journalCursor: jc, message: chunk, encoding: enc, cut, realtime: raw.realtime });
      spent += chunk.length + 1;
      if (cut) {
        // 本条还有剩余：剩余位于 (jc, nextStart)，游标带此偏移续读。
        // 分片（无论由 maxBytes 还是 maxMessageBytes 触发）都意味着本窗口没读完：
        // 必须置 partialReason='limit' 并返回续读 cursor，否则日志末尾的巨行会在
        // “仍有剩余”时被判 complete=true 且 nextCursor=null —— 剩余内容永久丢失
        //（主审实测复现 2026-09-25，对应审核报告 P0-2 / P1-3）。
        resumeOff = nextStart;
        partial = 'limit';
        remainingLines += 1;
        remainingBytes += Math.max(0, buf.length - nextStart);
        unconsumedStartIdx = rawIdx + 1;
        break; // 本次窗口只取一片，避免把同一条巨行一次性塞满窗口
      }
      // 本条已完整消费：偏移移到本条末尾（越过本条，交由后端推进下一条）
      resumeOff = buf.length;
    }
    if (unconsumedStartIdx >= 0 && unconsumedStartIdx < rawList.length) {
      for (let i = unconsumedStartIdx; i < rawList.length; i += 1) {
        const nb = normalizeMessageBuf(rawList[i]);
        if (nb.length === 0) continue;
        remainingLines += 1;
        remainingBytes += nb.length;
      }
    }

    // Wave 1 尾余宽容：已见日志末尾（endOfLog=true）、非巨行分片且剩余量落入小尾余阈值时，
    // 直接并入本页一次吐完，消灭“为了最后 1–5 行多跑一轮 ShellAwait”的无效分页。
    if (
      partial === 'limit'
      && !cut
      && records.length > 0
      && out.endOfLog === true
      && lim.tailSlackLines > 0
      && lim.tailSlackBytes > 0
      && unconsumedStartIdx >= 0
      && unconsumedStartIdx < rawList.length
      && remainingLines <= lim.tailSlackLines
      && remainingBytes <= lim.tailSlackBytes
    ) {
      let canAbsorb = true;
      const tailItems = [];
      for (let i = unconsumedStartIdx; i < rawList.length; i += 1) {
        const raw = rawList[i];
        const nb = normalizeMessageBuf(raw);
        if (nb.length > lim.maxMessageBytes) { canAbsorb = false; break; }
        const rawEnc = raw.encoding === 'non-utf8' ? 'non-utf8' : 'utf8';
        const enc = (rawEnc === 'non-utf8' || !isUtf8(nb)) ? 'non-utf8' : 'utf8';
        tailItems.push({ journalCursor: raw.journalCursor, message: nb, encoding: enc, cut: false, realtime: raw.realtime });
      }
      if (canAbsorb) {
        for (const item of tailItems) {
          records.push(item);
          resumeJc = item.journalCursor;
          resumeOff = item.message.length;
        }
        partial = null;
        breakJc = null;
        remainingLines = 0;
        remainingBytes = 0;
      }
    }

    const atEndNoPartial = !partial && out.endOfLog === true;
    // ── 续读位置（不变式：off>0 仅在同一条记录分片中继或同标签续读时出现；
    //    切换到不同记录一律 off=0，杜绝“带上一记录偏移读新记录”的丢字节）──
    let nextJc = null;
    let nextOff = 0;
    if (cut) {
      // 分片中继：同一条记录从未消费偏移续读（含日志末尾巨行，不依赖 nextJournalCursor）
      nextJc = resumeJc;
      nextOff = resumeOff;
    } else if (breakJc != null) {
      // 预算在记录边界用尽：从本批第一条未消费记录从头续读
      nextJc = breakJc;
      nextOff = 0;
    } else if (!partial && !atEndNoPartial && out.nextJournalCursor != null) {
      // 正常跨窗口：后端给出下一窗口起点；与最后触达记录同标签（单记录流模型）时保留其
      // 末尾偏移（越过整条），否则 0（新记录从头开始）
      nextJc = out.nextJournalCursor;
      nextOff = out.nextJournalCursor === resumeJc ? resumeOff : 0;
    } else if (!partial && !atEndNoPartial) {
      // 后端契约违例：声明未到末尾却无下一窗口锚点。空窗口视为 follow 空轮询；
      // 已有记录却无处续读 → 显式报错，不得静默判读尽（修复 B2 合同二义）。
      return {
        code: records.length > 0 ? 'INCONSISTENT_END' : 'OK',
        records,
        nextCursor: null,
        complete: false,
        partialReason: null,
        nextJournalCursor: null,
      };
    }
    const code = partial ? 'OK_LIMIT' : (out.nextJournalCursor == null ? 'OK_END' : 'OK');
    const wantNext = partial || !atEndNoPartial;
    const nextCursor = wantNext && nextJc != null
      ? encodeCursor({
          h: identity.handle, b: identity.bootId, i: identity.systemdInvocationId,
          jc: nextJc, off: nextOff, n: ((start ? start.n : 0) + 1) & 0x7fffffff,
        }, { cursorSecret: opts.cursorSecret })
      : null;

    return {
      code,
      records,
      nextCursor,
      complete: atEndNoPartial,
      partialReason: partial,
      // 余量下界（262opt-8）：本批后端只回读到 endOfLog=false 的批次边界时，批次外可能还有
      // 未读记录，remainingLines/remainingBytes 只是下界而非精确值 → 显式标记，禁止上层当
      // 精确余量做“还差 N 行”的推断；endOfLog=true 时余量精确，省略该标记。
      ...(partial === 'limit'
        ? {
            remainingLines,
            remainingBytes,
            ...(out.endOfLog === false ? { remainingLowerBound: true } : {}),
          }
        : {}),
      encodingState: records.length ? records[records.length - 1].encoding : 'none',
      nextJournalCursor: out.nextJournalCursor,
    };
  }

  function isUtf8B(c) { return isUtf8(c); }

  return { readWindow };
}

/**
 * createHelperBackend(options) — 正式 sd-journal 后端：spawn C helper `journal read`
 * （C 批 §0.2 允许的 journal.js 最小接口适配：新增本导出；createJournalReader 签名不变）。
 *
 * helper 合同（native/task-helper.c 头注释，冻结）：
 *   vcp-task-helper journal read --boot-id B --invocation-id I --unit U
 *     [--cursor JC] [--limit N] [--journal-dir ABS]
 *   成功 stdout 两段式：第一行记录数组 [{journalCursor,messageB64,encoding}]，
 *   第二行 {nextJournalCursor,endOfLog}；失败只写 stderr 不写 stdout。
 *   退出码：0=正常；2=参数/身份错误；3=打开/权限/读取/超限（→LOG_UNAVAILABLE）；
 *           4=cursor 失效（→CURSOR_EXPIRED）。同码不同义，严格按本子命令解释。
 *
 * 后端返回形状即 createJournalReader 的 backend.read 合同：
 *   { records:[{journalCursor,message:Buffer,encoding}], nextJournalCursor, endOfLog }
 *   或 { expired:true } / { logUnavailable:true }；ABORTED 以异常 throw（reader 转 EXTERNAL_CANCEL）。
 *
 * @param {object} options
 * @param {string} options.helperPath     绝对路径 helper 二进制
 * @param {number} [options.limit]        每窗口记录数（helper 默认 64，上限 1024）
 * @param {string} [options.journalDir]   透传 --journal-dir（fixture/离线测试用）
 * @param {number} [options.timeoutMs]    单次 spawn 硬超时（默认 15000，超时杀进程 → 不可用）
 * @param {number} [options.maxOutputBytes] stdout 上限（默认 4MiB，超限杀进程 → 不可用，不截断）
 * @param {Function} [options.spawnImpl]  注入缝（默认 node:child_process.spawn；测试用真实现）
 */
function createHelperBackend(options) {
  const opts = options || {};
  const helperPath = opts.helperPath;
  if (typeof helperPath !== 'string' || !helperPath.startsWith('/') || helperPath.includes('\0')) {
    throw new TypeError('createHelperBackend: helperPath must be an absolute path');
  }
  const timeoutMs = Number.isSafeInteger(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 15000;
  const maxOutputBytes = Number.isSafeInteger(opts.maxOutputBytes) && opts.maxOutputBytes > 0
    ? opts.maxOutputBytes : 4 * 1024 * 1024;
  const spawnImpl = typeof opts.spawnImpl === 'function'
    ? opts.spawnImpl
    : require('node:child_process').spawn;
  const limit = Number.isSafeInteger(opts.limit) && opts.limit > 0 && opts.limit <= 1024 ? opts.limit : null;

  async function read(meta, signal) {
    const identity = (meta && meta.identity) || {};
    const bootId = identity.bootId;
    const inv = identity.systemdInvocationId;
    const unit = identity.unit;
    if (typeof bootId !== 'string' || !bootId || typeof inv !== 'string' || !inv || typeof unit !== 'string' || !unit) {
      // reader 已前置校验；此处再验是防旁路调用（不猜身份）
      return { logUnavailable: true };
    }
    // 注：helper 的 journal match 要求 boot-id 为无连字符十六进制（与 _BOOT_ID 字段一致，
    // 同 G0 用例 bootId.replace(/-/g,'')）；读侧身份为带连字符 UUID 形态。
    const args = ['journal', 'read', '--boot-id', String(bootId).replace(/-/g, ''), '--invocation-id', inv, '--unit', unit];
    if (meta.startJournalCursor) args.push('--cursor', String(meta.startJournalCursor));
    if (limit != null) args.push('--limit', String(limit));
    if (typeof opts.journalDir === 'string' && opts.journalDir) args.push('--journal-dir', opts.journalDir);

    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (v) => { if (!settled) { settled = true; resolve(v); } };
      const abortErr = () => { if (!settled) { settled = true; const e = new Error('journal read aborted'); e.code = 'ABORTED'; reject(e); } };
      let child;
      try {
        child = spawnImpl(helperPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
        // §3.2 基准埋点：reader 侧 helper 启动计数（每次 spawn 记 1，不做每调用日志）。
        // 仅内存计数，经 opts.onHelperSpawn 回调（注入缝）；未注入则零开销。
        if (typeof opts.onHelperSpawn === 'function') {
          try { opts.onHelperSpawn(); } catch { /* 埋点异常不得影响读取 */ }
        }
      } catch {
        done({ logUnavailable: true });
        return;
      }
      const chunks = [];
      let outBytes = 0;
      let stderrBytes = 0;
      let oversize = false;
      let aborted = false;
      let timedOut = false;

      const hardKill = () => { try { child.kill('SIGKILL'); } catch { /* ignore */ } };
      const timer = setTimeout(() => { timedOut = true; hardKill(); }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      const onAbort = () => { aborted = true; hardKill(); };
      if (signal) {
        if (signal.aborted) onAbort();
        else if (typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort, { once: true });
      }
      const cleanup = () => {
        clearTimeout(timer);
        if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort);
      };

      if (child.stdout) {
        child.stdout.on('data', (b) => {
          outBytes += b.length;
          if (outBytes > maxOutputBytes) { oversize = true; hardKill(); return; }
          chunks.push(b);
        });
      }
      if (child.stderr) {
        // D-③ 诊断采集缝（只读）：helper 在 env/显式冲突时经 stderr 发 warnx 一次性诊断。
        // 本缝仅采集、不改输出通道、不混入 stdout；上限 8KB 防诊断灌爆内存。
        // 采集结果经 opts.onHelperStderr 回调（注入缝）供测试断言；未注入则静默丢弃（等同旧行为）。
        child.stderr.on('data', (b) => {
          if (stderrBytes >= 8192) return;
          stderrBytes += b.length;
          try {
            if (typeof opts.onHelperStderr === 'function') opts.onHelperStderr(b.toString('utf8'));
          } catch { /* 诊断回调异常不得影响读取 */ }
        });
      }
      child.on('error', () => { cleanup(); done({ logUnavailable: true }); });
      child.on('close', (code) => {
        cleanup();
        if (aborted) { abortErr(); return; }
        if (code === 0 && !oversize && !timedOut) {
          const out = Buffer.concat(chunks).toString('utf8');
          try {
            const nl = out.indexOf('\n');
            if (nl < 0) throw new Error('missing records line');
            const recs = JSON.parse(out.slice(0, nl));
            const tailLine = out.slice(nl + 1).trim();
            const tail = JSON.parse(tailLine);
            if (!Array.isArray(recs) || typeof tail.endOfLog !== 'boolean') throw new Error('malformed journal output');
            const records = recs.map((r) => ({
              journalCursor: String(r.journalCursor),
              message: Buffer.from(String(r.messageB64 || ''), 'base64'),
              encoding: r.encoding === 'non-utf8' ? 'non-utf8' : 'utf8',
            }));
            done({
              records,
              nextJournalCursor: tail.nextJournalCursor == null ? null : String(tail.nextJournalCursor),
              endOfLog: tail.endOfLog,
            });
          } catch {
            done({ logUnavailable: true }); // stdout 解析失败 = 显式失败，不静默降级
          }
          return;
        }
        if (code === 4 && !timedOut && !oversize) { done({ expired: true }); return; }
        // 2=参数/身份、3=读取/权限/超限、非零异常退出、超时、超限杀进程 → 一律「日志不可用」
        done({ logUnavailable: true });
      });
    });
  }

  return { read };
}

module.exports = {
  createJournalReader,
  createHelperBackend,
  sliceMessage,
  utf8BoundaryEnd,
  isUtf8,
  DEFAULTS,
};
