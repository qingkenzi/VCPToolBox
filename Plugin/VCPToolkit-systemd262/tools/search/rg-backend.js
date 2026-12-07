'use strict';
/**
 * tools/search/rg-backend.js
 * ripgrep 探测、自带二进制供应链校验（verifySha256）与 JSONL 流式采集子模块。
 */
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execFileAsync = promisify(execFile); // [P2-1] 异步 which, 不阻塞事件循环
const fsp = require('node:fs/promises');
const { stat, access } = require('node:fs/promises');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { makeTruncator, truncateLine, formatSize, GREP_MAX_LINE_LENGTH } = require('../../Kernel/truncate.js');

/** R04：单次 rg stdout 采集硬界（4MiB）与 stderr 硬界（64KiB）。 */
const MAX_STDOUT_BYTES = 4 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;

// [P2-1] 模块级缓存: 首次调用后无论结果(路径或 null)都缓存, 进程生命周期内 rg 位置不变
let rgPathCache = undefined;

// 插件自带 rg 及其完整性旁文件（供应链防篡改）。
// 自带二进制随包分发（5.4MB, 静态链接），若无校验则无法发现被替换。
const BUNDLED_RG = path.join(__dirname, '..', '..', 'native', 'rg');
const BUNDLED_RG_SHA256 = `${BUNDLED_RG}.sha256`;
// 自带 rg 完整性状态：null=未探测 / 'ok'=已校验通过 / 'tampered'=存在但校验不过（已拒绝执行）。
let bundledRgState = null;

/**
 * 校验 filePath 的 sha256 是否与 sidecarPath 首字段一致（纯 I/O，抛错表示不通过）。
 * sidecar 形态：`<64hex>  <filename>`（sha256sum 输出），只取首字段。
 * 供测试与 findRg 复用，是供应链校验的唯一实现点。
 */
async function verifySha256(filePath, sidecarPath) {
    const shaLine = await fsp.readFile(sidecarPath, 'utf-8');
    const expected = (shaLine.trim().split(/\s+/)[0] || '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(expected)) {
        throw new Error(`invalid sha256 sidecar at ${sidecarPath}`);
    }
    const actual = crypto.createHash('sha256').update(await fsp.readFile(filePath)).digest('hex');
    if (actual !== expected) {
        throw new Error(`sha256 mismatch for ${path.basename(filePath)} ` +
            `(expected ${expected.slice(0, 12)}…, got ${actual.slice(0, 12)}…)`);
    }
    return true;
}

async function findRg() {
    // [P2-1] 结果缓存, 后续调用直接返回
    if (rgPathCache !== undefined) return rgPathCache;
    // [P3-R8 甲] 插件自带 rg 优先: 随插件部署迁移, 不依赖系统包管理器
    // [stage4 供应链] 自带 rg 若存在，必须先通过 sha256 校验才可执行；
    //   校验不过 ⇒ 拒绝执行该二进制（防篡改），降级到系统 rg / native，并在结果中
    //   以 degradedReasons 如实登记（不静默）。
    try {
        await access(BUNDLED_RG, fs.constants.X_OK);
        try {
            await verifySha256(BUNDLED_RG, BUNDLED_RG_SHA256);
            bundledRgState = 'ok';
            rgPathCache = BUNDLED_RG;
            return rgPathCache;
        } catch (e) {
            bundledRgState = 'tampered';
            process.stderr.write(`[Search] bundled rg integrity check failed: ${e.message}; refusing to execute it and falling back.\n`);
        }
    } catch { /* 自带 rg 不存在（非篡改）→ 正常回落 */ }

    const paths = [
        '/usr/bin/rg', '/usr/local/bin/rg', '/snap/bin/rg',
    ];
    for (const p of paths) {
        try {
            await access(p, fs.constants.X_OK);
            rgPathCache = p;
            return rgPathCache;
        } catch { /* pass */ }
    }
    // [P2-1] 同步 which → 异步 execFile, 不再阻塞 Node 主线程
    try {
        const { stdout } = await execFileAsync('which', ['rg'], { timeout: 3000 });
        const found = stdout.trim().split('\n')[0];
        rgPathCache = found || null;
    } catch { /* which 失败/超时视为未找到 */ }
    if (rgPathCache === undefined) rgPathCache = null;
    return rgPathCache;
}

/** 自带 rg 完整性状态的只读快照（供 searchExecute 组装降级原因 / 测试诊断）。 */
function getBundledRgState() { return bundledRgState; }

/** DR-06：正则解析错误摘要的长度上限（总长，含 `…` 省略号）。 */
const REGEX_ERROR_LINE_MAX_CHARS = 200;
const REGEX_ERROR_REASON_MAX_CHARS = 120;
const REGEX_ERROR_MAX_LINES = 12;
const REGEX_ERROR_MAX_CHARS = 800;

/** DR-06：裁到 max 个 UTF-16 码元（含省略号，总长严格 ≤ max）。 */
function clipWithEllipsis(text, max) {
    if (text.length <= max) return text;
    if (max <= 0) return '';
    return `${text.slice(0, max - 1)}…`;
}

/**
 * DR-06：箭头列超出可见宽度时，以箭头为中心对「模式片段 + 箭头」成对开窗。
 *
 * 长模式（如 300 字符后出错）下，若仍按「保留前 200 列」裁切，箭头会整行掉出窗口，
 * 调用方只剩一行空白 + 省略号（位置信息反而丢失）。此处改为：
 *   …<箭头前若干列><箭头所在片段>…
 *   <对齐空格>^…
 * 箭头始终可见且与片段列对齐，两行长度均 ≤ max。
 *
 * @returns {[string, string]} [片段行, 箭头行]
 */
function windowCaretPair(snippet, caret, max) {
    const caretRun = caret.trim();
    const caretCol = caret.length - caret.trimStart().length;
    // 未超出可见宽度（整行不会被裁切）→ 普通裁剪即可。
    if (caretCol + caretRun.length <= max) return [clipWithEllipsis(snippet, max), clipWithEllipsis(caret, max)];

    const slack = Math.max(16, Math.floor(max / 3)); // 箭头前保留的上下文列数
    const start = Math.max(0, caretCol - slack);
    const lead = start > 0 ? 1 : 0; // 前导省略号占 1 列

    let end = Math.min(snippet.length, start + (max - lead));
    const trail = end < snippet.length;
    if (trail) end -= 1; // 给尾随省略号留位
    if (end < start) end = start;
    const snippetShown = `${lead ? '…' : ''}${snippet.slice(start, end)}${trail ? '…' : ''}`;

    // 箭头在展示片段中的列 = 前导省略号(如有) + (原列 - 窗口起点)，列对齐不变。
    const offset = lead + (caretCol - start);
    const room = max - offset;
    const shownRun = caretRun.length <= room
        ? caretRun
        : `${caretRun.slice(0, Math.max(0, room - 1))}…`;
    const caretShown = `${' '.repeat(Math.max(0, offset))}${shownRun}`;
    return [snippetShown, caretShown];
}

/**
 * DR-06：把 rg 的正则解析错误 stderr 整理为「原因 + 定位」两段式摘要。
 *
 * rg 的原始形态是 4 行，第 2~4 行才是定位信息，必须保留（此前只取首行，
 * 调用方只能看到 `rg: regex parse error:`，既不知错因也不知错在模式哪里）：
 *
 *   rg: regex parse error:
 *       (?:foo()
 *       ^
 *   error: unclosed group
 *
 * 处理口径：
 *  - 逐行去尾随空白、丢空行（不改变行内列位置）；
 *  - `error: <原因>` 行抽为原因（多条以 `; ` 合并）；
 *  - 其余行（表头 + 模式片段 + ^/~/^^^ 箭头行）按**公共缩进**整体左移：
 *    模式片段回到 0 列，箭头保持相对列 →「位置」不丢；
 *  - 逐行与整体长度上限保护（上限为含省略号的总长），超限以 `…` 收尾；
 *    整体超限时优先保住末尾的「模式片段 + 箭头」定位行。
 *
 * @param {string} errText rg 的 stderr 原文
 * @returns {{reason: string, block: string}}
 */
function formatRegexParseError(errText) {
    const lines = String(errText || '')
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .split('\n')
        .map((l) => l.replace(/[ \t]+$/, ''))
        .filter((l) => l.trim() !== '');

    const reasonLines = lines
        .filter((l) => /^\s*error:/i.test(l))
        .map((l) => l.replace(/^\s*error:\s*/i, '').trim())
        .filter(Boolean);

    const headerIdx = lines.findIndex((l) => /regex parse error|error parsing regex/i.test(l));
    const header = headerIdx >= 0 ? lines[headerIdx].trim() : '';
    const positionLines = lines.filter((l, i) => i !== headerIdx && !/^\s*error:/i.test(l));

    // 公共缩进整体左移：模式片段回到 0 列，箭头保持相对列（位置信息不丢）。
    let indent = Infinity;
    for (const l of positionLines) {
        const lead = /^[ \t]*/.exec(l)[0].length;
        if (lead < indent) indent = lead;
    }
    if (!Number.isFinite(indent)) indent = 0;
    const dedented = positionLines.map((l) => l.slice(Math.min(indent, /^[ \t]*/.exec(l)[0].length)));

    let blockLines = [];
    if (header) blockLines.push(header);
    blockLines.push(...dedented);
    // 行数上限：极端多行块保留表头与末尾两行（模式片段 + 箭头定位），中间行让位。
    if (blockLines.length > REGEX_ERROR_MAX_LINES) {
        blockLines = [blockLines[0], ...blockLines.slice(-2)];
    }
    const clipped = [];
    for (let i = 0; i < blockLines.length; i++) {
        const line = blockLines[i];
        const prev = i > 0 ? blockLines[i - 1] : null;
        const isCaret = /^[ \t]*[\^~]+[ \t]*$/.test(line);
        if (isCaret && prev !== null && line.length > REGEX_ERROR_LINE_MAX_CHARS && !/^[ \t]*[\^~]+[ \t]*$/.test(prev)) {
            // 箭头行会被裁切（含箭头列接近/超出可见宽度）：成对开窗，保证箭头字符不丢。
            // 注：判据必须是「整行会被裁切」，而非「箭头列 ≥ 上限」——
            //     caretCol=199、箭头宽≥2 时按旧判据会走普通裁切，^ 全落在第 200 列之后而消失。
            const [snippetShown, caretShown] = windowCaretPair(prev, line, REGEX_ERROR_LINE_MAX_CHARS);
            if (clipped.length > 0) clipped[clipped.length - 1] = snippetShown;
            clipped.push(caretShown);
            continue;
        }
        clipped.push(clipWithEllipsis(line, REGEX_ERROR_LINE_MAX_CHARS));
    }
    let block = clipped.join('\n');
    if (block.length > REGEX_ERROR_MAX_CHARS) {
        // 整体超限：保留表头 + 末尾两行（片段 + 箭头），其余让位；无箭头行时退化为普通截断。
        const tail = clipped.slice(-2).join('\n');
        const headRoom = REGEX_ERROR_MAX_CHARS - tail.length - 1;
        if (clipped.length > 2 && headRoom > 0 && /^[ \t]*[\^~]+[ \t]*$/.test(clipped[clipped.length - 1])) {
            block = `${clipWithEllipsis(clipped[0], headRoom)}\n${tail}`;
        } else {
            block = clipWithEllipsis(block, REGEX_ERROR_MAX_CHARS);
        }
    }

    let reason = reasonLines
        .map((l) => clipWithEllipsis(l, REGEX_ERROR_REASON_MAX_CHARS))
        .join('; ');
    if (reason.length > REGEX_ERROR_LINE_MAX_CHARS) reason = clipWithEllipsis(reason, REGEX_ERROR_LINE_MAX_CHARS);
    // 原因缺失时退回「非表头、非模式片段、非箭头行」的内容（模式片段已在定位块中展示，不重复）。
    if (!reason) {
        const caretIdxs = [];
        dedented.forEach((l, i) => { if (/^[ \t]*[\^~]+[ \t]*$/.test(l)) caretIdxs.push(i); });
        const snippetIdxs = new Set(caretIdxs.map((i) => i - 1));
        const msgLines = dedented.filter((l, i) => !snippetIdxs.has(i) && !caretIdxs.includes(i) && l.trim() !== '');
        reason = msgLines.join(' ').trim().slice(0, REGEX_ERROR_LINE_MAX_CHARS) || 'parse error';
    }

    return { reason, block };
}

/** DR-06：非法正则的摘要正文（原因置首行，随后附 rg 的定位块），供 `invalid pattern` 文案拼接。 */
function formatRegexParseErrorSummary(errText) {
    const { reason, block } = formatRegexParseError(errText);
    return block ? `${reason}\n${block}` : reason;
}

/**
 * 执行 ripgrep 扫描并完成行截断与会话预算裁剪（不做最终协议封包与证据采集）。
 * R04：stdout/stderr 采集加硬界，用 Buffer 分割完整 JSONL；越界立即强杀子进程。
 */
async function runRgScan({ rgPath, args, searchPath, effectiveLimit, signal, truncator = makeTruncator() }) {
    const { pattern, ignoreCase, literal, glob, context } = args;
    const contextValue = context > 0 ? context : 0;

    const rgArgs = ['--json', '--line-number', '--color=never', '--hidden', '--glob', '!.git'];
    if (ignoreCase) rgArgs.push('--ignore-case');
    if (literal) rgArgs.push('--fixed-strings');
    if (glob) rgArgs.push('--glob', glob);
    if (contextValue > 0) {
        rgArgs.push('-C', String(contextValue)); // 算力下沉给 Rust
    }
    rgArgs.push('--', pattern, searchPath);

    const child = spawn(rgPath, rgArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    let matchCount = 0;
    // N-1 探测：仅当确实存在第 (limit+1) 条匹配时才置 true。
    let moreMatchesExist = false;
    let linesTruncated = false;
    let aborted = false;
    let killedDueToLimit = false;
    // R04：采集硬界
    let stdoutBytes = 0;
    let collectionTruncated = false;
    const results = [];
    let pending = Buffer.alloc(0);

    const cleanup = () => {
        if (child.stdout && !child.stdout.destroyed) child.stdout.destroy();
        if (child.stderr && !child.stderr.destroyed) child.stderr.destroy();
        if (signal) signal.removeEventListener('abort', onAbort);
    };
    const stopChild = (dueToLimit = false) => {
        if (!child.killed) {
            killedDueToLimit = killedDueToLimit || dueToLimit;
            child.kill('SIGKILL'); // 直接强杀，防止尾挂
        }
    };
    const onAbort = () => {
        aborted = true;
        stopChild();
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    // 处理一条完整 JSONL 行（bounded）。
    const handleLine = (line) => {
        if (moreMatchesExist) return;
        let event;
        try { event = JSON.parse(line); } catch { return; }
        if (event.type === 'match' || event.type === 'context') {
            if (event.type === 'match' && matchCount >= effectiveLimit) {
                moreMatchesExist = true;
                stopChild(true);
                return;
            }
            const filePath = event.data?.path?.text;
            const lineNumber = event.data?.line_number;
            const lineText = event.data?.lines?.text;
            if (filePath && typeof lineNumber === 'number') {
                results.push({ type: event.type, filePath, lineNumber, lineText });
            }
            if (event.type === 'match') matchCount++;
        }
    };

    // DR-04：按原始 Buffer 按 LF 切分，完整 JSONL 行才解码，防多字节 UTF-8 截断污染。
    const LF = 0x0a;
    const handleBufferedLines = (buf, keepTail) => {
        let start = 0;
        for (;;) {
            const nl = buf.indexOf(LF, start);
            if (nl === -1) break;
            if (nl > start) handleLine(buf.toString('utf8', start, nl));
            start = nl + 1;
        }
        return keepTail ? buf.subarray(start) : Buffer.alloc(0);
    };

    await new Promise((resolve, reject) => {
        child.stdout?.on('data', (chunk) => {
            if (collectionTruncated || moreMatchesExist) return;
            stdoutBytes += chunk.length;
            if (stdoutBytes > MAX_STDOUT_BYTES) {
                collectionTruncated = true;
                const room = MAX_STDOUT_BYTES - (stdoutBytes - chunk.length);
                const kept = room > 0 ? chunk.subarray(0, room) : Buffer.alloc(0);
                pending = Buffer.concat([pending, kept]);
                pending = handleBufferedLines(pending, true);
                stopChild();
                return;
            }
            pending = Buffer.concat([pending, chunk]);
            pending = handleBufferedLines(pending, true);
            if (moreMatchesExist) return;
        });
        child.stderr?.on('data', (chunk) => {
            if (stderr.length >= MAX_STDERR_BYTES) return;
            stderr += chunk.toString().slice(0, MAX_STDERR_BYTES - stderr.length);
        });
        child.on('error', (err) => { cleanup(); reject(err); });
        child.on('close', (code) => {
            cleanup();
            if (killedDueToLimit) { resolve(); return; }
            if (collectionTruncated) { resolve(); return; }
            if (aborted) { reject(Object.assign(new Error('Operation aborted'), { code: 'CANCELLED' })); return; }
            if (code === 0) { resolve(); return; }
            if (code === 1) {
                const s = stderr.trim();
                if (s && !/^no matches?$/i.test(s)) reject(new Error(s));
                else resolve();
                return;
            }
            // DR-06：rg 因非法正则/模式语法失败时，归因 INVALID_ARGUMENT（可修正参数错）。
            const errText = stderr.trim();
            if (/regex parse error|error parsing regex|repetition operator missing|unclosed group|unmatched paren/i.test(errText)) {
                const summary = formatRegexParseErrorSummary(errText);
                reject(Object.assign(
                    new Error(`Search: invalid pattern (regular expression): ${summary}`),
                    { code: 'INVALID_ARGUMENT' },
                ));
                return;
            }
            reject(new Error(errText || `ripgrep exited with code ${code}`));
        });
    });

    let isDir = false;
    try { isDir = (await stat(searchPath)).isDirectory(); } catch { /* ignore */ }

    const formatPath = (filePath) => {
        if (isDir) {
            const relative = path.relative(searchPath, filePath);
            if (relative && !relative.startsWith('..')) return relative.replace(/\\/g, '/');
        }
        return path.basename(filePath);
    };

    const outputLines = [];
    for (const m of results) {
        const relativePath = formatPath(m.filePath);
        const sanitized = (m.lineText || '').replace(/\r\n/g, '\n').replace(/\r/g, '').replace(/\n$/, '');
        const { text, wasTruncated } = truncateLine(sanitized);
        if (wasTruncated) linesTruncated = true;
        const prefix = m.type === 'match' ? `${relativePath}:${m.lineNumber}: ` : `${relativePath}-${m.lineNumber}- `;
        outputLines.push(prefix + text);
    }

    const rawOutput = outputLines.join('\n');
    // W6：预算走会话级 truncator（不再写死 50KB）；行闸对本工具禁用（输出行数由命中决定）。
    const truncation = truncator.truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER });

    // [R4] 诊断信息移出 output 正文, 改入 data.notices 结构化数组。
    const notices = [];
    if (linesTruncated) notices.push(`Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars`);
    if (collectionTruncated) notices.push(`rg collection stopped at the ${formatSize(MAX_STDOUT_BYTES)} byte cap`);

    return {
        output: truncation.content,
        truncation,
        matchCount,
        moreMatchesExist,
        collectionTruncated,
        notices,
        matchFiles: results.map((m) => m.filePath).filter(Boolean),
    };
}

module.exports = {
    BUNDLED_RG,
    verifySha256,
    findRg,
    getBundledRgState,
    runRgScan,
    formatRegexParseError,
    formatRegexParseErrorSummary,
    clipWithEllipsis,
    MAX_STDOUT_BYTES,
    MAX_STDERR_BYTES,
    REGEX_ERROR_LINE_MAX_CHARS,
    REGEX_ERROR_REASON_MAX_CHARS,
    REGEX_ERROR_MAX_LINES,
    REGEX_ERROR_MAX_CHARS,
};