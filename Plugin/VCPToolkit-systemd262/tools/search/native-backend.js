'use strict';
/**
 * tools/search/native-backend.js
 * rg 缺失时的原生 Node 文件遍历兜底后端（含 10 并发信号量、单文件 10MB 与总堆 50MB 双闸）。
 */
const fsp = require('node:fs/promises');
const { stat, readFile } = require('node:fs/promises');
const path = require('node:path');
const { makeTruncator, truncateLine, formatSize, GREP_MAX_LINE_LENGTH } = require('../../Kernel/truncate.js');

const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB
const NATIVE_MAX_TOTAL_MEMORY_BYTES = 50 * 1024 * 1024; // 50MB 总堆上限

// [P1-1] 判断 glob 是否为 native 端无法完整表达的复杂形态(rg 全语义支持, native 仅支持 *.ext 后缀与无 * 前缀)
function isDegradedGlob(glob) {
    if (!glob || typeof glob !== 'string') return false;
    if (glob.includes('{') || glob.includes('!') || glob.includes('/')) return true;
    if (glob.includes('*')) {
        const rest = glob.startsWith('*.') ? glob.slice(2) : null;
        if (rest === null) return true;
        if (!/^\*+$/.test(rest) && !rest.includes('*')) return false;
        return glob.split('*').filter((s) => s.length > 0).length > 1;
    }
    return false;
}

// [Magi 科学家防线]: 全局并发信号量，防止 V8 异步 I/O 并发爆炸
class Semaphore {
    constructor(max) {
        this.max = max;
        this.active = 0;
        this.queue = [];
    }
    async acquire() {
        if (this.active < this.max) {
            this.active++;
            return;
        }
        await new Promise((resolve) => this.queue.push(resolve));
        this.active++;
    }
    release() {
        this.active--;
        if (this.queue.length > 0) {
            this.active++;
            const next = this.queue.shift();
            next();
        }
    }
}

/**
 * 执行原生兜底扫描（返回原始匹配、裁剪与降级观测指标，由 Search.js 统一封包）。
 */
async function runNativeScan({ args, searchPath, effectiveLimit, signal, truncator = makeTruncator() }) {
    const { pattern, ignoreCase, literal, glob, context } = args;
    const contextValue = context > 0 ? context : 0;
    let matchCount = 0;
    const matches = [];
    let linesTruncated = false;
    // N-1 探测：仅当存在第 (limit+1) 条匹配时才置 true（恰好等于 limit → 不截断）。
    let limitReached = false;

    // [P1-1] 复杂 glob 时 native 端语义降级
    const degradedGlob = isDegradedGlob(glob);

    // DR-06：非法正则是参数错误（可修正），不得被归一成 INTERNAL_ERROR。
    let regex;
    try {
        regex = literal
            ? new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), ignoreCase ? 'ig' : 'g')
            : new RegExp(pattern, ignoreCase ? 'ig' : 'g');
    } catch (e) {
        throw Object.assign(
            new Error(`Search: invalid pattern (regular expression): ${e && e.message ? e.message : 'parse error'}`),
            { code: 'INVALID_ARGUMENT' },
        );
    }

    const globSuffix = glob && glob.includes('*.') ? glob.slice(glob.lastIndexOf('*') + 1) : null;
    const globPrefix = glob && !glob.includes('*') ? glob : null;

    const fileSemaphore = new Semaphore(10);
    let totalFileBytes = 0;
    let skippedByMemory = 0;
    let skippedBySize = 0;

    // [P0 修复]: 目录遍历与文件处理分离 —— 串行 DFS 收集待读文件
    const collectFiles = async (dir, out) => {
        if (signal?.aborted || limitReached) return;
        let entries;
        try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
        for (const entry of entries) {
            if (signal?.aborted || limitReached) return;
            if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                await collectFiles(full, out);
            } else if (entry.isFile()) {
                if (globSuffix && !entry.name.endsWith(globSuffix)) continue;
                if (globPrefix && !full.startsWith(globPrefix)) continue;
                out.push(full);
            }
        }
    };

    const files = [];
    let traversedDir = false;
    try {
        const rootStat = await stat(searchPath);
        if (rootStat.isFile()) {
            const base = path.basename(searchPath);
            const globOk = !((globSuffix && !base.endsWith(globSuffix)) || (globPrefix && !searchPath.startsWith(globPrefix)));
            if (globOk) files.push(searchPath);
        } else {
            traversedDir = true;
            await collectFiles(searchPath, files);
        }
    } catch { /* searchPath stat 失败则无文件 */ }

    // 分片串行批次(每片 <=10 个文件), 批内 10 并发读取; 命中 limitReached 后续批次直接跳过
    for (let i = 0; i < files.length; i += 10) {
        if (limitReached || signal?.aborted) break;
        const slice = files.slice(i, i + 10);
        // [P2-2 fix] 预算判定与累加必须同步原子，先串行 stat 再并发读内容
        const toRead = [];
        for (const full of slice) {
            if (limitReached || signal?.aborted) break;
            let fileStat;
            try { fileStat = await stat(full); } catch { continue; }
            if (fileStat.size > MAX_FILE_SIZE) { skippedBySize++; continue; }
            if (totalFileBytes + fileStat.size > NATIVE_MAX_TOTAL_MEMORY_BYTES) {
                skippedByMemory++;
                continue;
            }
            totalFileBytes += fileStat.size;
            toRead.push({ full, fileStat });
        }
        const readTasks = [];
        for (const { full } of toRead) {
            readTasks.push((async () => {
                if (limitReached || signal?.aborted) return;
                await fileSemaphore.acquire();
                try {
                    if (limitReached) return;

                    const content = await readFile(full, 'utf-8');
                    const lines = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
                    const rel = path.relative(searchPath, full) || path.basename(full);

                    for (let j = 0; j < lines.length; j++) {
                        if (signal?.aborted) return;
                        const line = lines[j];
                        let matched = false;
                        if (literal) {
                            const hay = ignoreCase ? line.toLowerCase() : line;
                            const needle = ignoreCase ? pattern.toLowerCase() : pattern;
                            if (hay.includes(needle)) matched = true;
                        } else {
                            regex.lastIndex = 0;
                            if (regex.test(line)) matched = true;
                        }
                        if (matched) {
                            if (matchCount >= effectiveLimit) {
                                limitReached = true; // 探测到第 (limit+1) 条 → 确有更多
                                return;
                            }
                            matchCount++;
                            matches.push({ file: rel, lineNo: j + 1, text: line, allLines: contextValue > 0 ? lines : null, absPath: full });
                        }
                    }
                } catch {
                    /* ignore */
                } finally {
                    fileSemaphore.release();
                }
            })());
        }
        await Promise.all(readTasks);
    }

    // §1.5：取消必须显式归因 CANCELLED（native 侧不因 abort 而伪装成"无匹配"）。
    if (signal?.aborted) {
        throw Object.assign(new Error('Operation aborted'), { code: 'CANCELLED' });
    }

    const outputLines = [];
    for (const m of matches) {
        if (contextValue === 0 || !m.allLines) {
            const { text, wasTruncated } = truncateLine(m.text);
            if (wasTruncated) linesTruncated = true;
            outputLines.push(`${m.file}:${m.lineNo}: ${text}`);
        } else {
            const start = Math.max(0, m.lineNo - 1 - contextValue);
            const end = Math.min(m.allLines.length, m.lineNo - 1 + contextValue + 1);
            for (let i = start; i < end; i++) {
                const { text, wasTruncated } = truncateLine(m.allLines[i]);
                if (wasTruncated) linesTruncated = true;
                const prefix = i === m.lineNo - 1 ? `${m.file}:${i + 1}: ` : `${m.file}-${i + 1}- `;
                outputLines.push(prefix + text);
            }
        }
    }

    const rawOutput = outputLines.join('\n');
    // W6：预算走会话级 truncator（不再写死 50KB）；行闸对本工具禁用。
    const truncation = truncator.truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER });

    const notices = [];
    if (skippedByMemory > 0) notices.push(`${skippedByMemory} file(s) skipped: native memory budget ${formatSize(NATIVE_MAX_TOTAL_MEMORY_BYTES)} reached`);
    if (skippedBySize > 0) notices.push(`${skippedBySize} file(s) skipped: larger than the ${formatSize(MAX_FILE_SIZE)} native single-file limit`);
    if (linesTruncated) notices.push(`Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars`);

    return {
        output: truncation.content,
        truncation,
        matchCount,
        limitReached,
        degradedGlob,
        traversedDir,
        skippedByMemory,
        skippedBySize,
        notices,
        matchFiles: matches.map((m) => m.absPath).filter(Boolean),
    };
}

module.exports = {
    runNativeScan,
    isDegradedGlob,
    Semaphore,
    MAX_FILE_SIZE,
    NATIVE_MAX_TOTAL_MEMORY_BYTES,
};