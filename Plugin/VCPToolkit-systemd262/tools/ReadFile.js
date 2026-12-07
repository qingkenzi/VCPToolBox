/**
 * VCPToolkit / tools / ReadFile.js
 * 同源: pi coding-agent dist/core/tools/read.js (CJS 移植,砍图片分支,加预算)
 *
 * 原子读: offset/limit 窗口 + 头部截断 + 可续读 actionable notice。
 *
 * R02（完整文件观察 + 版本绑定续页）：
 *  - 全文 **SHA-256**（64 hex）取代旧的头尾 4KB MD5 采样指纹；一次读尽原始字节，
 *    正文与 hash 从**同一份 buffer** 派生。
 *  - 严格文本校验：任意位置含 NUL 或非 UTF-8 → UNSUPPORTED_CONTENT（保留 BOM，不豁免 .log）。
 *  - 可选 `expectedHash`：带版本绑定续页；提供时先比较本次全文观察，匹配才交付窗口。
 *  - `data.path` 返回实际观察的规范路径；`data.baseHash` 为完整 SHA-256；
 *    输出 `[FILE_HASH: <sha256>]`（不再带 sample 声明）。
 *  - 窗口读（offset/limit 与 paths 批量窗口）与 ranges 同源：在**同一次打开的 fd** 上读尽
 *    同一份快照字节，并从同一份 buffer 派生全文 SHA-256，随结果以 `data.baseHash` 交付；
 *    宿主隐式哈希账本据此入账（不二次打开文件，无 TOCTOU 窗口），故常规窗口读已 pin，
 *    只有本次确实拿不到全文哈希时才可能保留 `unpinned: true`（绝不伪造哈希）。
 */
const {
    formatSize,
    splitLinesForCounting,
    makeTruncator,
    TRUNCATION_KIND,
} = require('../Kernel/truncate.js');
const { resolveToCwd } = require('../Kernel/path-utils.js');
const { fail } = require('../Kernel/errors.js');
const { readBytesObservation, assertTextBytes } = require('../Kernel/file-evidence.js');
const { decodeReadRanges } = require('../runtime/decode.js');

/**
 * 批量读的最小剩余预算（262opt-7）：剩余正文预算不足 1024B 时不再「强行放行」下一个文件，
 * 否则 Math.max(1024, …) 会让每项都吃满 1024B，多块拼装后撞穿外层 6000 字符汇总线。
 */
const MIN_BATCH_REMAINING_BYTES = 1024;

/**
 * 渲染符号地图正文 (人类/LLM 可读)
 * header: "# 符号地图 <file> (N 符号, parser)"; rows: "行号\t符号名\t类型" 按 line 升序
 */
function renderSymbolMap(mapResult, absPath) {
    const rows = [...mapResult.map].sort((a, b) => (a.line || 0) - (b.line || 0));
    const header = `# 符号地图 ${absPath} (${rows.length} 符号, ${mapResult.parserUsed})`;
    return [header, ...rows.map((r) => `${r.line}\t${r.name}\t${r.kind}`)].join('\n');
}

/** 单页可容纳的行数——与 truncateHead 的双闸口径一致。 */
function fitPage(allLines, start, maxLines, maxBytes) {
    if (start >= allLines.length) return { lines: 0, firstLineExceeds: false };
    if (Buffer.byteLength(allLines[start], 'utf-8') > maxBytes) {
        return { lines: 0, firstLineExceeds: true };
    }
    let count = 0;
    let bytes = 0;
    for (let i = start; i < allLines.length && count < maxLines; i++) {
        const lineBytes = Buffer.byteLength(allLines[i], 'utf-8') + (count > 0 ? 1 : 0);
        if (bytes + lineBytes > maxBytes) break;
        count++;
        bytes += lineBytes;
    }
    return { lines: count, firstLineExceeds: false };
}

const NAV_OFFSET_CAP = 50;
const NAV_PAGE_GUARD = 200000;

/** 预算导航：把「读完全文要分几页、每页从第几行开始」一次算清（纯元数据，不触正文）。 */
function computeNavigation(allLines, maxLines, maxBytes) {
    if (allLines.length === 0) {
        return { canReadWhole: true, pagesNeeded: 1, pageOffsets: [] };
    }
    const first = fitPage(allLines, 0, maxLines, maxBytes);
    const canReadWhole = !first.firstLineExceeds && first.lines >= allLines.length;
    if (canReadWhole) return { canReadWhole: true, pagesNeeded: 1, pageOffsets: [1] };

    const pageOffsets = [];
    let start = 0;
    let pages = 0;
    let reachable = true;
    let offsetsTruncated = false;
    while (start < allLines.length) {
        const fit = fitPage(allLines, start, maxLines, maxBytes);
        if (fit.firstLineExceeds || fit.lines === 0) { reachable = false; break; }
        if (pageOffsets.length < NAV_OFFSET_CAP) pageOffsets.push(start + 1);
        else offsetsTruncated = true;
        start += fit.lines;
        pages++;
        if (pages >= NAV_PAGE_GUARD) { reachable = false; break; }
    }
    const nav = { canReadWhole: false, pageOffsets };
    if (reachable) nav.pagesNeeded = pages;
    if (offsetsTruncated) nav.pageOffsetsTruncated = true;
    return nav;
}

async function readSingleFile(args, ctx = {}) {
    const { path: p } = args || {};
    let offset = args?.offset;
    let limit = args?.limit;
    let ranges;
    const expectedHash = args?.expectedHash;
    if (!p || typeof p !== 'string') {
        fail('INVALID_ARGUMENT', 'ReadFile: "path" (string) is required.');
    }
    if (args?.ranges !== undefined) {
        if (offset !== undefined && offset !== null) {
            fail('INVALID_ARGUMENT', 'ReadFile: cannot combine "ranges" with "offset".');
        }
        if (limit !== undefined && limit !== null) {
            fail('INVALID_ARGUMENT', 'ReadFile: cannot combine "ranges" with "limit".');
        }
        ranges = decodeReadRanges(args.ranges);
    }
    if (offset !== undefined && offset !== null) {
        offset = Number(offset);
        if (!Number.isInteger(offset) || offset < 1) {
            fail('INVALID_ARGUMENT', `ReadFile: "offset" must be an integer >= 1 (got ${offset}).`);
        }
    }
    if (limit !== undefined && limit !== null) {
        limit = Number(limit);
        if (!Number.isInteger(limit) || limit < 1) {
            fail('INVALID_ARGUMENT', `ReadFile: "limit" must be an integer >= 1 (got ${limit}).`);
        }
    }
    if (expectedHash !== undefined && expectedHash !== null &&
        (typeof expectedHash !== 'string' || !/^[0-9a-f]{64}$/.test(expectedHash))) {
        fail('INVALID_ARGUMENT',
            'ReadFile: "expectedHash" must be a full 64-hex SHA-256 (the [FILE_HASH] from ReadFile).');
    }
    const cwd = ctx.cwd;
    // W6：统一走 makeTruncator（未配置时内部回落框架默认 50KB/2000 行，行为不变）。
    const truncator = makeTruncator(ctx.budget || {});
    const budget = { maxLines: truncator.maxLines, maxBytes: truncator.maxBytes };
    const absolutePath = resolveToCwd(p, cwd);

    // ── R02：一次读尽原始字节 + 完整 SHA-256（同源派生） ──
    // 只开一次 fd：正文、行切分、导航与全文哈希全部来自这份快照；
    // 窗口读不另开文件重算版本（避免二次打开引入 TOCTOU），也不跳过全文哈希。
    let obs;
    try {
        obs = await readBytesObservation(absolutePath, { signal: ctx.signal, maxFileBytes: ctx.maxFileBytes });
    } catch (e) {
        if (e && e.code === 'ENOENT') {
            fail('NOT_FOUND', `ReadFile: file not found: ${p}`);
        }
        // DR-04：尺寸不可靠的可读对象（如 procfs 伪文件）不得被当作可稳定观察的文件。
        // 拒绝时返回结构化、可行动的结果，而不是抛出内部异常或给出空文件 Hash。
        if (e && e.code === 'UNSUPPORTED_CONTENT' && /size is not reliable/.test(String(e.message))) {
            return {
                protocolVersion: 1,
                status: 'error',
                output: `[FILE UNSUPPORTED] "${p}": its size is not a reliable indication of content length ` +
                    `(a virtual/procfs-like object). This interface cannot provide a consistent whole-file snapshot. ` +
                    `hint: 若确实需要其内容，请用 ShellRun 读取（例如 cat ${p}）。`,
                data: { path: absolutePath, status: 'unsupported_sizeless', size: null },
                error: { code: 'UNSUPPORTED_CONTENT', message: 'The file object does not expose a reliable size; refusing to deliver an inconsistent snapshot.', retryable: false },
                meta: { complete: true },
            };
        }
        throw e;
    }
    const buffer = obs.bytes;

    // ── 严格文本校验（NUL / 非 UTF-8，全文；保留 BOM，不豁免 .log） ──
    try {
        assertTextBytes(buffer);
    } catch (e) {
        if (e && e.code === 'UNSUPPORTED_CONTENT') {
            return {
                protocolVersion: 1,
                status: 'error',
                output: `[FILE BLOCKED] "${p}" is not valid UTF-8 text (Size: ${formatSize(buffer.length)}). ` +
                    `hint: 若确认是编码差异(如 GBK), 请先用 ShellRun 跑 iconv 转码再读`,
                data: { status: 'binary_blocked', size: buffer.length, mtime: obs.stat.mtime.getTime(), baseHash: obs.hash, path: obs.path },
                error: { code: 'UNSUPPORTED_CONTENT', message: 'The file content is not supported as text.', retryable: false },
                meta: { complete: true },
            };
        }
        throw e;
    }

    // ── 版本绑定：提供 expectedHash 时必须与本次全文观察匹配 ──
    const actualHash = obs.hash;
    if (expectedHash !== undefined && expectedHash !== null) {
        if (actualHash !== expectedHash) {
            return {
                protocolVersion: 1,
                status: 'error',
                output: `ReadFile: version mismatch for ${p} — expected ${expectedHash} but observed ${actualHash}. No window delivered.`,
                data: { path: obs.path, expectedHash, actualHash, conflict: true },
                error: {
                    code: 'CONFLICT',
                    message: `ReadFile: CONFLICT in ${p} — expectedHash ${expectedHash} does not match observed full SHA-256 ${actualHash}. ` +
                        `Re-read without expectedHash to observe the current version; do not stitch pages from different versions.`,
                    retryable: false,
                },
                meta: { complete: true },
            };
        }
    }

    const textContent = buffer.toString('utf-8');
    const allLines = splitLinesForCounting(textContent);
    const totalFileLines = allLines.length;

    // ── Wave 2：单文件多区间只读（一次读取全文并同源派生 SHA-256，按区段切片交付）──
    if (ranges !== undefined) {
        const deliveredRanges = [];
        const blocks = [];
        let selectedFileLines = 0;
        for (let i = 0; i < ranges.length; i++) {
            const [start, end] = ranges[i];
            if (totalFileLines > 0 && start > totalFileLines) {
                fail('INVALID_ARGUMENT',
                    `ReadFile: ranges[${i}] start line ${start} is beyond end of file (file has ${totalFileLines} lines; valid range is 1..${totalFileLines}).`);
            }
            if (totalFileLines === 0) {
                deliveredRanges.push([start, end]);
                blocks.push(`=== [L${start}-L${end}/0] ===\n`);
                continue;
            }
            const clampedEnd = Math.min(end, totalFileLines);
            const sliceLines = allLines.slice(start - 1, clampedEnd);
            selectedFileLines += sliceLines.length;
            deliveredRanges.push([start, clampedEnd]);
            blocks.push(`=== [L${start}-L${clampedEnd}/${totalFileLines}] ===\n${sliceLines.join('\n')}`);
        }
        const combined = blocks.join('\n\n');
        const truncation = truncator.truncateHead(combined);
        const isTruncated = truncation.truncated === true;
        const truncationKind = isTruncated ? (truncation.truncatedBy || TRUNCATION_KIND.BYTES) : undefined;
        let outputText = truncation.content;
        if (isTruncated) {
            outputText += `\n\n[Ranges output truncated (${formatSize(budget.maxBytes)} / ${budget.maxLines} lines limit). Narrow ranges or read fewer ranges per call.]`;
        }
        const actionableOutput = `${outputText}\n\n[FILE_HASH: ${actualHash}]`;
        const details = {
            totalLines: totalFileLines,
            outputLines: isTruncated ? truncation.outputLines : selectedFileLines,
            truncated: isTruncated,
            truncatedBy: truncation.truncatedBy,
            truncationKind,
            ranges: deliveredRanges,
            size: obs.stat.size,
            mtime: obs.stat.mtime.getTime(),
            mode: (obs.stat.mode & 0o777).toString(8),
            path: obs.path,
            requestedPath: p,
            baseHash: actualHash,
            hashAlgorithm: 'sha256',
        };
        if (isTruncated) {
            const { none } = require('../runtime/next-action.js');
            details.nextAction = none({
                hint: 'Selected ranges exceeded the response budget; narrow the ranges or read fewer ranges per call.',
            });
        }
        return {
            protocolVersion: 1,
            status: 'success',
            output: actionableOutput,
            data: details,
            meta: isTruncated ? { complete: false, partialReason: 'limit' } : { complete: true },
        };
    }

    let startLine = 0;
    if (offset !== undefined && offset !== null) {
        if (offset < 1) fail('INVALID_ARGUMENT', `ReadFile: "offset" must be >= 1 (got ${offset}).`);
        startLine = offset - 1;
    }
    const startLineDisplay = startLine + 1;

    if (offset !== undefined && offset !== null && allLines.length > 0 && startLine >= allLines.length) {
        fail('INVALID_ARGUMENT',
            `ReadFile: "offset" ${offset} is beyond end of file (file has ${totalFileLines} lines; valid range is 1..${totalFileLines}).`);
    }

    let selectedContent;
    let userLimitedLines;
    if (limit !== undefined && limit !== null) {
        const endLine = Math.min(startLine + limit, allLines.length);
        selectedContent = allLines.slice(startLine, endLine).join('\n');
        userLimitedLines = endLine - startLine;
    } else {
        selectedContent = allLines.slice(startLine).join('\n');
    }

    const truncation = truncator.truncateHead(selectedContent);

    let outputText;
    if (truncation.firstLineExceedsLimit) {
        const firstLine = allLines[startLine];
        const firstLineSize = formatSize(Buffer.byteLength(firstLine, 'utf-8'));
        const buf = Buffer.from(firstLine, 'utf-8');
        let cut = Math.min(buf.length, budget.maxBytes);
        while (cut > 0 && (buf[cut] & 0xc0) === 0x80) cut--;
        const prefix = buf.subarray(0, cut).toString('utf-8');
        const truncatedBytes = Buffer.byteLength(firstLine, 'utf-8') - cut;
        outputText =
            `[Line ${startLineDisplay} is ${firstLineSize}, exceeds the ${formatSize(budget.maxBytes)} limit; `
            + `showing its first ${formatSize(cut)} (${formatSize(truncatedBytes)} not returned). `
            + `The remainder of THIS line is NOT retrievable via offset (offset moves by whole lines).`
            + `]\n\n`
            + prefix;
    } else if (truncation.truncated) {
        const endLineDisplay = startLineDisplay + truncation.outputLines - 1;
        const nextOffset = endLineDisplay + 1;
        outputText = truncation.content;
        if (truncation.truncatedBy === 'lines') {
            outputText += `\n\n[Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalFileLines}. Use offset=${nextOffset} to continue.]`;
        } else {
            outputText += `\n\n[Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalFileLines} (${formatSize(budget.maxBytes)} limit). Use offset=${nextOffset} to continue.]`;
        }
    } else if (userLimitedLines !== undefined && startLine + userLimitedLines < allLines.length) {
        const remaining = allLines.length - (startLine + userLimitedLines);
        const nextOffset = startLine + userLimitedLines + 1;
        outputText = `${truncation.content}\n\n[${remaining} more lines in file. Use offset=${nextOffset} to continue.]`;
    } else {
        outputText = truncation.content;
    }

    const actionableOutput = `${outputText}\n\n[FILE_HASH: ${actualHash}]`;

    const userWindowIncomplete =
        userLimitedLines !== undefined && startLine + userLimitedLines < allLines.length;
    const isTruncated = truncation.truncated === true || userWindowIncomplete;
    const truncationKind = truncation.truncated && userWindowIncomplete ? TRUNCATION_KIND.BOTH
        : truncation.truncated ? (truncation.truncatedBy || TRUNCATION_KIND.BYTES)
        : userWindowIncomplete ? TRUNCATION_KIND.WINDOW
        : undefined;

    const details = {
        totalLines: totalFileLines,
        outputLines: truncation.outputLines,
        truncated: isTruncated,
        truncatedBy: truncation.truncatedBy,
        truncationKind,
        size: obs.stat.size,
        mtime: obs.stat.mtime.getTime(),
        mode: (obs.stat.mode & 0o777).toString(8),
        path: obs.path,
        requestedPath: p,
        baseHash: actualHash,
        hashAlgorithm: 'sha256',
    };
    if (budget && Number.isFinite(budget.maxLines) && Number.isFinite(budget.maxBytes)) {
        const nav = computeNavigation(allLines, budget.maxLines, budget.maxBytes);
        details.canReadWhole = nav.canReadWhole;
        details.pagesNeeded = nav.pagesNeeded;
        if (Array.isArray(nav.pageOffsets)) details.pageOffsets = nav.pageOffsets;
        if (nav.pageOffsetsTruncated) details.pageOffsetsTruncated = true;
    }
    // ── R04：续页导航（nextAction 固定形态）──
    // 续页必须携带实际 path、正确的 nextOffset、当前全文 expectedHash。
    const nextAction = buildReadNextAction({
        requestedPath: p,
        observedPath: obs.path,
        actualHash,
        truncation,
        firstLineExceedsLimit: truncation.firstLineExceedsLimit,
        startLineDisplay,
        userLimitedLines,
        totalLines: totalFileLines,
        limit: (limit !== undefined && limit !== null) ? limit : undefined,
    });
    if (nextAction) details.nextAction = nextAction;

    return {
        protocolVersion: 1,
        status: 'success',
        output: actionableOutput,
        data: details,
        meta: isTruncated ? { complete: false, partialReason: 'limit' } : { complete: true },
    };
}

/** R04 续页导航：首行超限/超文件上限 → none（不生成 shell 命令、不推荐重读同一前缀）。 */
function buildReadNextAction({ requestedPath, observedPath, actualHash, truncation, firstLineExceedsLimit, startLineDisplay, userLimitedLines, totalLines, limit }) {
    const { rereadReadFile, none } = require('../runtime/next-action.js');
    const readPath = observedPath || requestedPath;
    if (firstLineExceedsLimit) {
        return none({ hint: 'This single line exceeds the response budget and its remainder is NOT retrievable via offset (offset moves by whole lines). Narrow the target instead of rereading the same prefix.' });
    }
    let nextOffset;
    if (truncation.truncated) {
        nextOffset = startLineDisplay + truncation.outputLines; // 1-based next line
    } else if (userLimitedLines !== undefined && startLineDisplay - 1 + userLimitedLines < totalLines) {
        nextOffset = startLineDisplay + userLimitedLines;
    } else {
        return null;
    }
    return rereadReadFile({ path: readPath, offset: nextOffset, expectedHash: actualHash, limit });
}

async function readBatchFiles(paths, ctx = {}) {
    if (!Array.isArray(paths) || paths.length === 0) {
        fail('INVALID_ARGUMENT', 'ReadFile: "paths" must be a non-empty array.');
    }
    const truncator = makeTruncator(ctx.budget || {});
    const totalMaxBytes = truncator.maxBytes;
    const totalMaxLines = truncator.maxLines;
    let usedBytes = 0;
    let usedLines = 0;
    let succeeded = 0;
    let failed = 0;
    let batchTruncated = false;
    let firstError = null;
    let suppressedSkips = 0;
    const files = [];
    const hashes = {};
    const outputBlocks = [];

    for (let i = 0; i < paths.length; i++) {
        if (ctx.signal && ctx.signal.aborted) {
            fail('CANCELLED', 'ReadFile: batch read cancelled.');
        }
        const rawItem = paths[i];
        const item = typeof rawItem === 'string' ? { path: rawItem } : rawItem;
        const labelPath = item?.path || `index:${i}`;
        const remBytes = totalMaxBytes - usedBytes;
        const remLines = totalMaxLines - usedLines;
        // 余量不足一页最小可用预算（<1024B 或 <1 行）时直接跳过：不再用 Math.max(1024, …)
        // 强行放行，否则拼装后的多块正文会撞穿外层 6000 字符汇总截断线。
        if (remBytes < MIN_BATCH_REMAINING_BYTES || remLines < 1) {
            batchTruncated = true;
            files.push({
                path: labelPath,
                requestedPath: labelPath,
                status: 'skipped',
                reason: 'budget_exhausted',
            });
            // 跳过标记本身也占正文：只为「装得下」的项写块，余下的压缩成一条汇总，
            // 保证多文件批量不会因 N 条 skipped 块把总输出顶穿 6000 字符汇总线。
            const skippedBlock = `=== [${i + 1}/${paths.length}] ${labelPath} [SKIPPED: budget_exhausted] ===`;
            const skippedBytes = Buffer.byteLength(skippedBlock, 'utf-8') + (outputBlocks.length > 0 ? 2 : 0);
            if (usedBytes + skippedBytes <= totalMaxBytes) {
                outputBlocks.push(skippedBlock);
                usedBytes += skippedBytes;
            } else {
                suppressedSkips += 1;
            }
            continue;
        }
        let res;
        try {
            res = await readSingleFile(item, {
                ...ctx,
                budget: { maxBytes: remBytes, maxLines: remLines },
            });
        } catch (err) {
            const code = (err && typeof err.code === 'string') ? err.code : 'IO_ERROR';
            const message = (err && typeof err.message === 'string') ? err.message : String(err);
            failed++;
            if (!firstError) firstError = { code, message };
            files.push({
                path: labelPath,
                requestedPath: labelPath,
                status: 'error',
                error: { code, message },
            });
            const errBlock = `=== [${i + 1}/${paths.length}] ${labelPath} [ERROR: ${code}] ===\n${message}`;
            usedBytes += Buffer.byteLength(errBlock, 'utf-8') + (outputBlocks.length > 0 ? 2 : 0);
            outputBlocks.push(errBlock);
            continue;
        }

        if (!res || res.status !== 'success') {
            const errObj = (res && res.error) ? res.error : { code: 'IO_ERROR', message: 'ReadFile item failed.' };
            failed++;
            if (!firstError) firstError = { code: errObj.code || 'IO_ERROR', message: errObj.message || 'ReadFile item failed.' };
            files.push({
                path: res?.data?.path || labelPath,
                requestedPath: labelPath,
                status: 'error',
                error: { code: errObj.code || 'IO_ERROR', message: errObj.message || 'ReadFile item failed.' },
            });
            const errBlock = `=== [${i + 1}/${paths.length}] ${labelPath} [ERROR: ${errObj.code || 'IO_ERROR'}] ===\n${res?.output || errObj.message}`;
            usedBytes += Buffer.byteLength(errBlock, 'utf-8') + (outputBlocks.length > 0 ? 2 : 0);
            outputBlocks.push(errBlock);
            continue;
        }

        succeeded++;
        const targetPath = res.data.path;
        const itemOutLines = res.data.outputLines || 0;
        // 块头与块间空行同样是最终正文的一部分：一并计入共享预算，否则预算会系统性高估余量。
        const blockHeader = `=== [${i + 1}/${paths.length}] ${targetPath} (${itemOutLines}/${res.data.totalLines} lines) ===\n`;
        const blockText = `${blockHeader}${res.output}`;
        usedBytes += Buffer.byteLength(blockText, 'utf-8') + (outputBlocks.length > 0 ? 2 : 0);
        usedLines += itemOutLines;
        if (res.data.truncated) batchTruncated = true;
        if (res.data.baseHash) hashes[targetPath] = res.data.baseHash;
        files.push({
            path: targetPath,
            requestedPath: labelPath,
            status: 'success',
            totalLines: res.data.totalLines,
            outputLines: itemOutLines,
            truncated: Boolean(res.data.truncated),
            baseHash: res.data.baseHash,
            ...(res.data.nextAction ? { nextAction: res.data.nextAction } : {}),
        });
        outputBlocks.push(blockText);
    }

    if (suppressedSkips > 0) {
        const summary = `=== [${suppressedSkips} more item(s) skipped: budget_exhausted] ===`;
        const summaryBytes = Buffer.byteLength(summary, 'utf-8') + (outputBlocks.length > 0 ? 2 : 0);
        if (usedBytes + summaryBytes <= totalMaxBytes) {
            outputBlocks.push(summary);
            usedBytes += summaryBytes;
        }
    }

    const data = {
        batch: true,
        total: paths.length,
        succeeded,
        failed,
        truncated: batchTruncated,
        files,
        hashes,
    };
    if (succeeded === 0) {
        return {
            protocolVersion: 1,
            status: 'error',
            output: outputBlocks.join('\n\n'),
            data,
            error: {
                code: firstError?.code || 'IO_ERROR',
                message: firstError?.message || 'ReadFile: all batch items failed.',
                retryable: false,
            },
            meta: { complete: true },
        };
    }
    return {
        protocolVersion: 1,
        status: 'success',
        output: outputBlocks.join('\n\n'),
        data,
        meta: batchTruncated ? { complete: false, partialReason: 'limit' } : { complete: true },
    };
}

async function readExecute(args, ctx = {}) {
    if (args && Array.isArray(args.paths)) {
        return await readBatchFiles(args.paths, ctx);
    }
    return await readSingleFile(args, ctx);
}

module.exports = { readExecute, computeNavigation };
