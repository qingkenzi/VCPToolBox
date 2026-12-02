/**
 * VCPToolkit / Kernel / truncate.js
 * 同源: pi coding-agent dist/core/tools/truncate.js (CJS 移植 + 预算工厂化)
 *
 * 双闸裁剪:行数(默认 2000)与字节(默认 50KB)任一先到先裁。
 * 相比 pi 原版的关键升级:makeTruncator(budget) 工厂——预算不再写死 50KB 常数,
 * 由会话级 Token 预算管理器注入(ShellRun 保尾 / ReadFile 保头各自独立配比例)。
 */

const DEFAULT_MAX_LINES = 2000;
const DEFAULT_MAX_BYTES = 50 * 1024; // 50KB
const GREP_MAX_LINE_LENGTH = 500;

/**
 * 整文件读取的**物理尺寸闸**（确定性下界）。
 *
 * 背景（定位：物理细节下沉）：ReadFile/EditFile 会 `Buffer.alloc(文件全尺寸)` 把整文件读入
 * 内存；导航元数据却向调用方承诺“永远在预算内给你可行动的页”。一个病态大文件会直接 OOM。
 * 此闸把“多大就不能整读”这个物理事实**下沉**给框架，以可行动的 UNSUPPORTED_CONTENT 返回，
 * 而不是让进程被内核杀掉。可用 VCP_TOOLKIT_MAX_FILE_BYTES 覆盖（正整数字节）。
 */
const DEFAULT_MAX_FILE_BYTES = 256 * 1024 * 1024; // 256MB

function resolveMaxFileBytes() {
    const raw = process.env.VCP_TOOLKIT_MAX_FILE_BYTES;
    if (typeof raw === 'string' && /^[0-9]+$/.test(raw.trim())) {
        const n = Number(raw.trim());
        if (Number.isSafeInteger(n) && n > 0) return n;
    }
    return DEFAULT_MAX_FILE_BYTES;
}

/**
 * truncatedBy 值域（本模块产出）。
 * 语义：截断是"因何而起"——行数闸 or 字节闸。二者互斥，先到先裁。
 */
const TRUNCATED_BY = Object.freeze({
    LINES: 'lines',
    BYTES: 'bytes',
});

/**
 * details.truncationKind 值域（工具向框架自述的截断性质）。
 *
 * 与 TRUNCATED_BY 的关系：
 *   - TRUNCATED_BY 是**本模块**的内部产物（只有 lines/bytes 两种）；
 *   - truncationKind 是**工具对外**的完整自述，包含本模块不产生的工具特有语义
 *     （Search 的 matches、ReadFile 的 window），以及多因并发（both）。
 *
 * 全集 = matches | bytes | lines | window | both（本常量是唯一事实源；
 * 修复前该值域只散落在三个工具的注释里，且注释与实现已有漂移）。
 *
 *   matches — 结果条数撞 limit 上限（Search 特有）
 *   bytes   — 输出体量撞字节上限
 *   lines   — 输出行数撞行数上限
 *   window  — 用户显式 limit/offset 主动截取，尚未读到末尾（ReadFile 特有）
 *   both    — 多种原因同时发生
 */
const TRUNCATION_KIND = Object.freeze({
    MATCHES: 'matches',
    BYTES: 'bytes',
    LINES: 'lines',
    WINDOW: 'window',
    BOTH: 'both',
});

function splitLinesForCounting(content) {
    if (content.length === 0) return [];
    const lines = content.split("\n");
    if (content.endsWith("\n")) lines.pop();
    return lines;
}

function formatSize(bytes) {
    if (bytes < 1024) return `${bytes}B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/** 从头截断(保开头)——文件读取场景。永不返回半行。 */
function truncateHead(content, options = {}) {
    const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    const totalBytes = Buffer.byteLength(content, "utf-8");
    const lines = splitLinesForCounting(content);
    const totalLines = lines.length;

    if (totalLines <= maxLines && totalBytes <= maxBytes) {
        return {
            content, truncated: false, truncatedBy: null,
            totalLines, totalBytes, outputLines: totalLines, outputBytes: totalBytes,
            lastLinePartial: false, firstLineExceedsLimit: false, maxLines, maxBytes,
        };
    }

    const firstLineBytes = Buffer.byteLength(lines[0], "utf-8");
    if (firstLineBytes > maxBytes) {
        return {
            content: "", truncated: true, truncatedBy: TRUNCATED_BY.BYTES,
            totalLines, totalBytes, outputLines: 0, outputBytes: 0,
            lastLinePartial: false, firstLineExceedsLimit: true, maxLines, maxBytes,
        };
    }

    const outputLinesArr = [];
    let outputBytesCount = 0;
    let truncatedBy = null; // W7：初值不预设归因，按**实际触发的闸**赋值（防假阳性/误归因）
    for (let i = 0; i < lines.length && i < maxLines; i++) {
        const line = lines[i];
        const lineBytes = Buffer.byteLength(line, "utf-8") + (i > 0 ? 1 : 0);
        if (outputBytesCount + lineBytes > maxBytes) {
            truncatedBy = TRUNCATED_BY.BYTES;
            break;
        }
        outputLinesArr.push(line);
        outputBytesCount += lineBytes;
    }
    if (truncatedBy === null && outputLinesArr.length >= maxLines && outputBytesCount <= maxBytes) {
        truncatedBy = TRUNCATED_BY.LINES;
    }
    // W7：所有行都保留（行闸未触及）却仍判定超额——只可能因为 splitLinesForCounting 已 pop
    // 掉末尾空行，使行字节和 = totalBytes - 1（末尾换行的 1 字节）。此时一个字符都没裁，
    // 不得报 truncated（假阳性），原样返回。
    if (outputLinesArr.length === totalLines) {
        return {
            content, truncated: false, truncatedBy: null,
            totalLines, totalBytes, outputLines: totalLines, outputBytes: totalBytes,
            lastLinePartial: false, firstLineExceedsLimit: false, maxLines, maxBytes,
        };
    }
    const outputContent = outputLinesArr.join("\n");
    const finalOutputBytes = Buffer.byteLength(outputContent, "utf-8");
    return {
        content: outputContent, truncated: true, truncatedBy,
        totalLines, totalBytes, outputLines: outputLinesArr.length, outputBytes: finalOutputBytes,
        lastLinePartial: false, firstLineExceedsLimit: false, maxLines, maxBytes,
    };
}

/** 从尾部截断(保结尾)——shell 输出场景(错误信息/最终结果在最后)。允许首行半行。 */
function truncateTail(content, options = {}) {
    const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    const totalBytes = Buffer.byteLength(content, "utf-8");
    const lines = splitLinesForCounting(content);
    const totalLines = lines.length;

    if (totalLines <= maxLines && totalBytes <= maxBytes) {
        return {
            content, truncated: false, truncatedBy: null,
            totalLines, totalBytes, outputLines: totalLines, outputBytes: totalBytes,
            lastLinePartial: false, firstLineExceedsLimit: false, maxLines, maxBytes,
        };
    }

    const outputLinesArr = [];
    let outputBytesCount = 0;
    let truncatedBy = null; // W7：初值不预设归因（与 truncateHead 同款修正）
    let lastLinePartial = false;
    for (let i = lines.length - 1; i >= 0 && outputLinesArr.length < maxLines; i--) {
        const line = lines[i];
        const lineBytes = Buffer.byteLength(line, "utf-8") + (outputLinesArr.length > 0 ? 1 : 0);
        if (outputBytesCount + lineBytes > maxBytes) {
            truncatedBy = TRUNCATED_BY.BYTES;
            if (outputLinesArr.length === 0) {
                const truncatedLine = truncateStringToBytesFromEnd(line, maxBytes);
                outputLinesArr.unshift(truncatedLine);
                outputBytesCount = Buffer.byteLength(truncatedLine, "utf-8");
                lastLinePartial = true;
            }
            break;
        }
        outputLinesArr.unshift(line);
        outputBytesCount += lineBytes;
    }
    if (truncatedBy === null && outputLinesArr.length >= maxLines && outputBytesCount <= maxBytes) {
        truncatedBy = TRUNCATED_BY.LINES;
    }
    // W7：全部行保留（仅末尾换行导致 totalBytes 超额）且未产生半行 → 未裁任何字符，原样返回。
    if (outputLinesArr.length === totalLines && !lastLinePartial) {
        return {
            content, truncated: false, truncatedBy: null,
            totalLines, totalBytes, outputLines: totalLines, outputBytes: totalBytes,
            lastLinePartial: false, firstLineExceedsLimit: false, maxLines, maxBytes,
        };
    }
    const outputContent = outputLinesArr.join("\n");
    const finalOutputBytes = Buffer.byteLength(outputContent, "utf-8");
    return {
        content: outputContent, truncated: true, truncatedBy,
        totalLines, totalBytes, outputLines: outputLinesArr.length, outputBytes: finalOutputBytes,
        lastLinePartial, firstLineExceedsLimit: false, maxLines, maxBytes,
    };
}

function truncateStringToBytesFromEnd(str, maxBytes) {
    const buf = Buffer.from(str, "utf-8");
    if (buf.length <= maxBytes) return str;
    let start = buf.length - maxBytes;
    while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
    return buf.slice(start).toString("utf-8");
}

/** 单行截断到 maxChars（UTF-16 码元计数，与 notice 文案 "N chars" 一致）,加 [truncated] 后缀。
 *  W8：绝不切在**代理对中间**——若第 maxChars 个码元是孤立高代理，则少取 1 个码元，
 *  避免产出孤立代理（序列化会退化为 U+FFFD 乱码）。 */
function truncateLine(line, maxChars = GREP_MAX_LINE_LENGTH) {
    if (line.length <= maxChars) return { text: line, wasTruncated: false };
    let cut = maxChars;
    const last = line.charCodeAt(cut - 1);
    if (last >= 0xd800 && last <= 0xdbff) cut -= 1; // 高代理，需与其低代理成对
    return { text: `${line.slice(0, cut)}... [truncated]`, wasTruncated: true };
}

/**
 * 预算工厂:把会话级 Token 预算换算成字节/行双闸,注入各工具。
 * @param {{maxBytes?: number, maxLines?: number}} budget 会话预算(缺省 50KB/2000行)
 * @returns {{maxBytes: number, maxLines: number, truncateHead: Function, truncateTail: Function}}
 */
function makeTruncator(budget = {}) {
    const maxBytes = Math.max(1024, budget.maxBytes ?? DEFAULT_MAX_BYTES);
    const maxLines = Math.max(1, budget.maxLines ?? DEFAULT_MAX_LINES);
    const defaults = { maxBytes, maxLines };
    return {
        maxBytes,
        maxLines,
        truncateHead: (content, opts = {}) => truncateHead(content, { ...defaults, ...opts }),
        truncateTail: (content, opts = {}) => truncateTail(content, { ...defaults, ...opts }),
    };
}

module.exports = {
    DEFAULT_MAX_LINES,
    DEFAULT_MAX_BYTES,
    GREP_MAX_LINE_LENGTH,
    DEFAULT_MAX_FILE_BYTES,
    resolveMaxFileBytes,
    splitLinesForCounting,
    TRUNCATED_BY,
    TRUNCATION_KIND,
    truncateHead,
    truncateTail,
    truncateLine,
    truncateStringToBytesFromEnd,
    makeTruncator,
    formatSize,
};
