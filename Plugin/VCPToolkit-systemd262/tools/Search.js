'use strict';
/**
 * VCPToolkit / tools / Search.js
 * 专职检索编排入口与 protocol-v1 结果封包。
 *
 * 模块分工（Wave 2 拆分，行为与导出面 100% 保持不变）：
 *  - tools/search/evidence.js       ：命中文件版本化证据（data.evidence）采集
 *  - tools/search/rg-backend.js     ：ripgrep 探测、自带二进制 sha256 校验与 JSONL 流采集
 *  - tools/search/native-backend.js ：rg 缺失时的 Node 原生遍历兜底
 *  - tools/Search.js（本文件）      ：参数校验、后端调度、降级口径与 finalizeSearchResult 封包
 */
const { stat } = require('node:fs/promises');
const { resolveToCwd } = require('../Kernel/path-utils.js');
const { makeTruncator, formatSize, DEFAULT_MAX_BYTES, TRUNCATION_KIND } = require('../Kernel/truncate.js');
// 唯一事实源：partialReason 取值域在 runtime/constants/partial-reason.js 定义一处（result.js 转出）。
const { PARTIAL_REASONS } = require('../runtime/result.js');
// 唯一事实源（读取侧）：nextAction 固定形态由 runtime/next-action.js 构造，此处不内联复制。
const { none, rereadSearch } = require('../runtime/next-action.js');

const { collectSearchEvidence } = require('./search/evidence.js');
const { BUNDLED_RG, verifySha256, findRg, getBundledRgState, runRgScan } = require('./search/rg-backend.js');
const { runNativeScan } = require('./search/native-backend.js');

const DEFAULT_LIMIT = 100;
/** R04：内部条数上限（nextLimit 不得越过）；显式 limit 超过即 INVALID_ARGUMENT。 */
const MAX_LIMIT = 10000;

/**
 * 完备性破坏型降级原因（S-2）。
 * 命中其一即表示「结果可能含缺失」→ complete 必须为 false、partialReason='degraded'。
 * 不破坏完备性的降级（如 cr_normalization_line_drift：行内容归一化差异，属值漂移非缺失）
 * 不在此列，仅登记 degradedReasons，不影响 complete（D-Search-4）。
 */
const COMPLETENESS_BREAKING_DEGRADED = new Set([
    'skips_hidden_files_and_node_modules',
    'memory_budget_skipped_files',
    'complex_glob_ignored',
    // DR-04：被单文件大小上限跳过 → 结果可能缺失，complete 必须为 false。
    'file_size_skipped_files',
]);

function normalizeLimit(limit) {
    if (limit === undefined || limit === null) return DEFAULT_LIMIT;
    const n = Number(limit);
    if (!Number.isFinite(n)) return DEFAULT_LIMIT;
    return Math.max(1, Math.floor(n));
}

/**
 * 组装 protocol-v1 结果（两个后端共用）。
 *
 * R04 口径（顺序固定）：
 *   1) 先处理正文/采集字节截断，再处理单独条数截断。
 *   2) bytes/collection 截断 → kind=none（不翻倍 limit）。
 *   3) 仅 matches 截断且确有第 limit+1 个命中 → reread（完整原查询 + nextLimit=min(limit*2,10000)）；
 *      仅当 nextLimit 更大才给 reread。
 *   4) complete ⟺ 无截断 且 无完备性破坏型降级。
 */
function finalizeSearchResult({ output, matchCount, backend, truncation, matchLimitReached, effectiveLimit, requestArgs, degradedReasons, notices, collectionTruncated, evidence, maxBytes = DEFAULT_MAX_BYTES }) {
    const byteTruncated = truncation.truncated === true || collectionTruncated === true;
    const countTruncated = matchLimitReached === true;
    const truncated = byteTruncated || countTruncated;
    const truncationKind = byteTruncated && countTruncated ? TRUNCATION_KIND.BOTH
        : byteTruncated ? TRUNCATION_KIND.BYTES
        : countTruncated ? TRUNCATION_KIND.MATCHES
        : undefined;

    const degradedBreaking = degradedReasons.some((r) => COMPLETENESS_BREAKING_DEGRADED.has(r));
    const complete = !truncated && !degradedBreaking;

    const partialReason = complete ? undefined
        : (degradedBreaking ? PARTIAL_REASONS.DEGRADED : PARTIAL_REASONS.LIMIT);

    let nextAction;
    if (byteTruncated) {
        nextAction = none({
            hint: collectionTruncated
                ? 'Result collection stopped at the internal byte cap; the body may be incomplete. Narrow the search (path/glob, or a more specific pattern).'
                : `Output was cut off at ${formatSize(maxBytes)}. Re-running as given cannot fetch the remainder; narrow the search (path/glob, or a more specific pattern).`,
        });
    } else if (countTruncated) {
        const nextLimit = Math.min(effectiveLimit * 2, MAX_LIMIT);
        if (nextLimit > effectiveLimit) {
            nextAction = rereadSearch({ requestArgs, limit: nextLimit });
        } else {
            nextAction = none({
                hint: `Match limit already at the internal cap (${MAX_LIMIT}); narrow the search (path/glob, or a more specific pattern).`,
            });
        }
    }

    const data = { matchCount, backend };
    if (truncated) data.truncated = true;
    if (truncationKind) data.truncationKind = truncationKind;
    if (collectionTruncated) data.collectionTruncated = true;
    if (nextAction) data.nextAction = nextAction;
    if (degradedReasons.length) {
        data.degraded = true;
        data.degradedReasons = degradedReasons;
    }
    if (notices.length) data.notices = notices;
    // P1：版本化证据是附加观察，不参与 complete/truncation 判定；仅在有命中文件时出现。
    if (Array.isArray(evidence) && evidence.length) data.evidence = evidence;

    const result = { protocolVersion: 1, status: 'success', output, data, meta: { complete } };
    if (partialReason) result.meta.partialReason = partialReason;
    return result;
}

// ---------- ripgrep 后端编排 ----------
async function searchWithRg(rgPath, args, searchPath, signal, degradedReasons = [], truncator = makeTruncator(), ctx = {}) {
    const effectiveLimit = normalizeLimit(args.limit);
    const scan = await runRgScan({ rgPath, args, searchPath, effectiveLimit, signal, truncator });

    // R04-03：因采集限额停止且一条都未解析时，不能报告 No matches found。
    // P1：版本化证据（去重/有界/可取消）；观察失败只降级该条，不影响本结果的 success/complete。
    const evidence = await collectSearchEvidence(scan.matchFiles, ctx);
    if (scan.matchCount === 0) {
        return finalizeSearchResult({
            output: scan.collectionTruncated ? '' : 'No matches found',
            matchCount: 0,
            backend: 'rg',
            truncation: scan.truncation,
            matchLimitReached: scan.moreMatchesExist,
            effectiveLimit,
            requestArgs: args,
            degradedReasons: [...degradedReasons],
            notices: scan.notices,
            collectionTruncated: scan.collectionTruncated,
            maxBytes: truncator.maxBytes,
        });
    }

    return finalizeSearchResult({
        output: scan.output,
        matchCount: scan.matchCount,
        backend: 'rg',
        truncation: scan.truncation,
        matchLimitReached: scan.moreMatchesExist,
        effectiveLimit,
        requestArgs: args,
        degradedReasons: [...degradedReasons],
        notices: scan.notices,
        collectionTruncated: scan.collectionTruncated,
        evidence,
        maxBytes: truncator.maxBytes,
    });
}

// ---------- 原生兜底后端编排 ----------
async function searchNative(args, searchPath, signal, truncator = makeTruncator(), ctx = {}) {
    const effectiveLimit = normalizeLimit(args.limit);
    const scan = await runNativeScan({ args, searchPath, effectiveLimit, signal, truncator });

    // [R4] native 后端的降级事实必须结构化登记（data.degraded + degradedReasons），而非混入正文。
    // S-2：其中「可能漏结果」的项由 COMPLETENESS_BREAKING_DEGRADED 判定 → complete=false。
    const degradedReasons = ['rg_missing'];
    if (scan.degradedGlob) degradedReasons.push('complex_glob_ignored');
    // 仅在确实遍历了目录时才存在"跳过 hidden/node_modules"这一漏读风险（单文件检索不跳过任何文件）
    if (scan.traversedDir) degradedReasons.push('skips_hidden_files_and_node_modules');
    // C8：native 后端一律对行做 CR/CRLF 归一化（属值漂移、不破坏完备性），恒定登记。
    degradedReasons.push('cr_normalization_line_drift');
    if (scan.skippedByMemory > 0) degradedReasons.push('memory_budget_skipped_files');
    // DR-04：单文件超限同样可能漏结果，属完备性破坏型降级（不得声称“完整无命中”）。
    if (scan.skippedBySize > 0) degradedReasons.push('file_size_skipped_files');

    if (scan.matchCount === 0) {
        // DR-04：若有文件被跳过（未检查），不得声称“无命中”；只说明已检查部分没有命中。
        const incompleteScan = scan.skippedBySize > 0 || scan.skippedByMemory > 0;
        const zeroOutput = incompleteScan
            ? 'No matches found in the scanned subset (some files were skipped; this is not a complete result).'
            : 'No matches found';
        return finalizeSearchResult({
            output: zeroOutput,
            matchCount: 0,
            backend: 'native',
            truncation: scan.truncation,
            matchLimitReached: scan.limitReached,
            effectiveLimit,
            requestArgs: args,
            degradedReasons,
            notices: scan.notices,
            maxBytes: truncator.maxBytes,
        });
    }

    // P1：版本化证据（去重/有界/可取消）；失败只降级该条，不影响 success/complete。
    const evidence = await collectSearchEvidence(scan.matchFiles, ctx);
    return finalizeSearchResult({
        output: scan.output,
        matchCount: scan.matchCount,
        backend: 'native',
        truncation: scan.truncation,
        matchLimitReached: scan.limitReached,
        effectiveLimit,
        requestArgs: args,
        degradedReasons,
        notices: scan.notices,
        evidence,
        maxBytes: truncator.maxBytes,
    });
}

// ---------- 主入口 ----------
async function searchExecute(args, ctx = {}) {
    const { pattern, path: p, glob, ignoreCase, literal, context } = args || {};
    let limit = args ? args.limit : undefined;
    // [R6-错误语义] 错误码对齐框架受控映射(runtime/result.js ALLOWED_ERROR_CODES)
    if (!pattern || typeof pattern !== 'string') {
        throw Object.assign(new Error('Search: "pattern" (string) is required.'), { code: 'INVALID_ARGUMENT' });
    }
    // R04：显式 limit 必须是正安全整数且 ≤ 内部上限；否则 INVALID_ARGUMENT（不溢出、不静默取整）。
    if (limit !== undefined && limit !== null) {
        const n = Number(limit);
        if (!Number.isSafeInteger(n) || n < 1 || n > MAX_LIMIT) {
            throw Object.assign(
                new Error(`Search: "limit" must be a positive safe integer <= ${MAX_LIMIT} (got ${JSON.stringify(limit)}).`),
                { code: 'INVALID_ARGUMENT' },
            );
        }
        limit = n;
    }

    // S-4：沙箱逃逸路径由 Kernel/path-utils.js 抛 code='INVALID_ARGUMENT'（公共设施层统一修）。
    const searchPath = resolveToCwd(p || '.', ctx.cwd);
    try {
        await stat(searchPath);
    } catch {
        throw Object.assign(new Error(`Search: path not found: ${searchPath}`), { code: 'NOT_FOUND' });
    }

    // 规范化请求参数：**nextAction 照抄的原始来源**，必须含 path（S-5）+ 完整查询语义。
    const requestArgs = {
        pattern,
        path: p || '.',
        ...(glob !== undefined ? { glob } : {}),
        ignoreCase: !!ignoreCase,
        literal: !!literal,
        context: context ?? 0,
        limit: limit ?? DEFAULT_LIMIT,
    };

    // W6：会话级预算（ctx.budget）经 makeTruncator 注入，替代写死的 DEFAULT_MAX_BYTES。
    const truncator = makeTruncator(ctx.budget || {});

    // DR-04：窄测试注入点 —— 允许注入解析后端（默认仍为真实 findRg）。
    const rgPath = ctx.resolveBackend ? await ctx.resolveBackend() : await findRg();
    if (rgPath) {
        // stage4：自带 rg 校验失败（拒绝执行）时，即使回落到系统 rg/native，也须如实登记降级原因。
        const backendDegraded = getBundledRgState() === 'tampered' ? ['bundled_rg_integrity_failed'] : [];
        return await searchWithRg(rgPath, requestArgs, searchPath, ctx.signal, backendDegraded, truncator, ctx);
    }
    // 触发兜底
    return await searchNative(requestArgs, searchPath, ctx.signal, truncator, ctx);
}

module.exports = { searchExecute, findRg, verifySha256, getBundledRgState, BUNDLED_RG, finalizeSearchResult, collectSearchEvidence, MAX_LIMIT };