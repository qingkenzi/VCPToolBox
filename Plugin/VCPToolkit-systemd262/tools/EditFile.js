/**
 * VCPToolkit / tools / EditFile.js
 * 同源: pi coding-agent edit.js + edit-diff.js (CJS 移植, 预检三关 + 模型容错归一)
 *
 * R02（编辑前置条件）+ R03（原子发布与回读验收）：
 *  - `expectedHash` **执行时必填**：完整 64-hex SHA-256（ReadFile 的 [FILE_HASH]）。
 *    缺失或旧 12 位采样值 → INVALID_ARGUMENT（写入前返回）。全文 hash 不同 → CONFLICT，
 *    目标零写入，且**禁止自动更新 hash 重试**。
 *  - edits 每项 oldText/newText 必须为 string；oldText 非空，newText 可空。
 *  - edits 每项可选 `replaceAll`（严格布尔，缺省/false 保持 oldText 全局唯一）：
 *    true 时对原文中所有**非重叠**匹配一次性替换（newText 包含 oldText 也不会二次替换/死循环）；
 *    非布尔值、与 startAnchor/endAnchor 混传、命中 0 次均 INVALID_ARGUMENT 且零写入。
 *  - 每条编辑在原始规范文本上定位；第二次查找从首次位置+1开始（拒绝 `aaa`/`aa` 重叠）。
 *  - 保留正常 LF/CRLF 与 BOM；发现混合行尾或裸 CR 时拒绝本次编辑，不全文件归一化。
 *  - 发布与回读在同一变更队列临界区内完成；mutation 证据固定形态见协议。
 */
const { withFileMutationQueue } = require('../Kernel/file-mutation-queue.js');
const { resolveToCwd } = require('../Kernel/path-utils.js');
const { fail } = require('../Kernel/errors.js');
const {
    readObservation,
    assertMutationTarget,
    hashBytes,
    commitFileWithVerification,
} = require('../Kernel/file-evidence.js');
// B-6（2026-10-10）：JSON 字符串形态的唯一解码入口（不再就地 JSON.parse）。
const { decodeJsonContainer } = require('../runtime/decode.js');

/** 完整 SHA-256 十六进制（允许大小写）。 */
const FULL_SHA256_HEX = /^[0-9a-fA-F]{64}$/;

/** 错误文案里的值描述：字符串带引号，其余按原值。 */
function describeValue(value) {
    return typeof value === 'string' ? JSON.stringify(value) : String(value);
}

// ---- 模型容错:把各种形态的入参归一成 { path, edits[], expectedHash } ----
function prepareEditArguments(input) {
    if (!input || typeof input !== 'object') return input;
    const args = { ...input };
    const isSingleEdit = (v) =>
        v && typeof v === 'object' && !Array.isArray(v) &&
        typeof v.newText === 'string' &&
        (typeof v.oldText === 'string' || (typeof v.startAnchor === 'string' && typeof v.endAnchor === 'string'));
    if (typeof args.edits === 'string') {
        // B-6：字符串形态走共享原语（唯一事实源）。解析失败即 INVALID_ARGUMENT 并带可行动提示。
        const parsed = decodeJsonContainer(args.edits, 'EditFile', 'edits');
        if (Array.isArray(parsed)) args.edits = parsed;
        else if (isSingleEdit(parsed)) args.edits = [parsed];
    } else if (isSingleEdit(args.edits)) {
        args.edits = [args.edits];
    }
    // legacy: 顶层平铺 oldText/newText,并入 edits
    if (typeof args.oldText === 'string' && typeof args.newText === 'string') {
        const edits = Array.isArray(args.edits) ? [...args.edits] : [];
        edits.push({ oldText: args.oldText, newText: args.newText });
        delete args.oldText;
        delete args.newText;
        args.edits = edits;
    }
    return args;
}

/** 校验 edits 与 expectedHash 形态；任何非法都在写入前返回 INVALID_ARGUMENT。 */
function validateEditInput(input) {
    if (!input || typeof input !== 'object') {
        fail('INVALID_ARGUMENT', 'EditFile input invalid: args must be an object.');
    }
    if (!Array.isArray(input.edits) || input.edits.length === 0) {
        const got = input.edits === undefined ? 'undefined'
            : input.edits === null ? 'null'
            : Array.isArray(input.edits) ? 'empty array'
            : typeof input.edits;
        fail('INVALID_ARGUMENT', `EditFile input invalid: edits[] must contain at least one {oldText, newText} (got ${got}).`);
    }
    for (let i = 0; i < input.edits.length; i++) {
        const e = input.edits[i];
        if (!e || typeof e !== 'object' || Array.isArray(e)) {
            fail('INVALID_ARGUMENT', `EditFile: edits[${i}] must be an object with string oldText and newText (or startAnchor/endAnchor and newText).`);
        }
        const hasOld = e.oldText !== undefined;
        const hasAnchor = e.startAnchor !== undefined || e.endAnchor !== undefined;
        // replaceAll：严格布尔可选。非布尔值（字符串 "true"、数字 1 等）一律拒绝，不做真值转换。
        if (e.replaceAll !== undefined && typeof e.replaceAll !== 'boolean') {
            fail('INVALID_ARGUMENT',
                `EditFile: edits[${i}].replaceAll must be a boolean (true/false); got ${describeValue(e.replaceAll)}. No changes were written.`);
        }
        if (hasOld && hasAnchor) {
            fail('INVALID_ARGUMENT', `EditFile: edits[${i}] cannot combine oldText with startAnchor/endAnchor.`);
        }
        if (hasAnchor) {
            if (e.replaceAll === true) {
                fail('INVALID_ARGUMENT',
                    `EditFile: edits[${i}] cannot combine replaceAll with startAnchor/endAnchor; replaceAll only applies to oldText. No changes were written.`);
            }
            if (typeof e.startAnchor !== 'string' || e.startAnchor.length === 0) {
                fail('INVALID_ARGUMENT', `EditFile: edits[${i}].startAnchor must be a non-empty string.`);
            }
            if (typeof e.endAnchor !== 'string' || e.endAnchor.length === 0) {
                fail('INVALID_ARGUMENT', `EditFile: edits[${i}].endAnchor must be a non-empty string.`);
            }
            if (typeof e.newText !== 'string') {
                fail('INVALID_ARGUMENT', `EditFile: edits[${i}].newText must be a string (use "" to delete).`);
            }
        } else {
            if (typeof e.oldText !== 'string') {
                fail('INVALID_ARGUMENT', `EditFile: edits[${i}].oldText must be a string.`);
            }
            if (typeof e.newText !== 'string') {
                fail('INVALID_ARGUMENT', `EditFile: edits[${i}].newText must be a string (use "" to delete).`);
            }
            if (e.oldText.length === 0) {
                fail('INVALID_ARGUMENT', `EditFile: edits[${i}].oldText must not be empty.`);
            }
        }
    }
    // expectedHash 执行时必填：64-hex SHA-256，允许大小写；拒绝旧 12 位采样值。
    const eh = input.expectedHash;
    if (eh === undefined || eh === null || typeof eh !== 'string' || !FULL_SHA256_HEX.test(eh.trim())) {
        fail('INVALID_ARGUMENT',
            'EditFile: "expectedHash" is required (full 64-hex SHA-256 from ReadFile\'s [FILE_HASH]). ' +
            'Re-run ReadFile to obtain the current version; the old 12-hex sample hash is no longer accepted. No changes were written.');
    }
    return { path: input.path, edits: input.edits, expectedHash: eh.trim().toLowerCase() };
}

// ---- BOM / 行尾 ----
function splitBom(raw) {
    const buf = Buffer.from(raw);
    if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
        return { bom: buf.subarray(0, 3).toString('utf-8'), text: buf.subarray(3).toString('utf-8') };
    }
    return { bom: '', text: raw };
}

/** 行尾形态画像：crlf / lf / bareCR 计数。 */
function lineEndingProfile(text) {
    const crlf = (text.match(/\r\n/g) || []).length;
    const totalLF = (text.match(/\n/g) || []).length;
    const totalCR = (text.match(/\r/g) || []).length;
    return { crlf, lf: totalLF - crlf, bareCR: totalCR - crlf };
}

function normalizeToLF(text) {
    return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}
function restoreLineEndings(text, ending) {
    return ending === '\r\n' ? text.replace(/\n/g, '\r\n') : text;
}

/**
 * 预检 + 应用：唯一匹配（含重叠拒绝）、不重叠、空转检测；全在写入前跑完。
 * 在 LF 归一化的文本上定位（文件行尾已确认单一），最终由调用方恢复行尾。
 */
function applyEdits(normalizedContent, edits, path) {
    const nEdits = edits.map((e, i) => {
        const hasAnchor = e.startAnchor !== undefined || e.endAnchor !== undefined;
        if (hasAnchor && e.oldText !== undefined) {
            fail('INVALID_ARGUMENT', `EditFile: edits[${i}] cannot combine oldText with startAnchor/endAnchor in ${path}.`);
        }
        if (hasAnchor) {
            return {
                kind: 'anchor',
                startAnchor: normalizeToLF(e.startAnchor),
                endAnchor: normalizeToLF(e.endAnchor),
                newText: normalizeToLF(e.newText),
            };
        }
        return {
            kind: 'exact',
            oldText: normalizeToLF(e.oldText),
            newText: normalizeToLF(e.newText),
            replaceAll: e.replaceAll === true,
        };
    });
    for (let i = 0; i < nEdits.length; i++) {
        if (nEdits[i].kind === 'anchor') {
            if (nEdits[i].startAnchor.length === 0 || nEdits[i].endAnchor.length === 0) {
                fail('INVALID_ARGUMENT', `EditFile: edits[${i}] startAnchor and endAnchor must be non-empty in ${path}.`);
            }
        } else if (nEdits[i].oldText.length === 0) {
            fail('INVALID_ARGUMENT', `EditFile: edits[${i}].oldText must not be empty in ${path}.`);
        }
    }
    const matches = nEdits.flatMap((e, i) => {
        if (e.kind === 'anchor') {
            const startFirst = normalizedContent.indexOf(e.startAnchor);
            if (startFirst === -1) {
                fail('INVALID_ARGUMENT',
                    `EditFile: could not find edits[${i}].startAnchor in ${path}. Anchors must match exactly (whitespace and newlines included).`);
            }
            if (normalizedContent.indexOf(e.startAnchor, startFirst + 1) !== -1) {
                fail('INVALID_ARGUMENT',
                    `EditFile: edits[${i}].startAnchor matches more than once (including overlapping matches) in ${path}; it must be unique.`);
            }
            const endFirst = normalizedContent.indexOf(e.endAnchor);
            if (endFirst === -1) {
                fail('INVALID_ARGUMENT',
                    `EditFile: could not find edits[${i}].endAnchor in ${path}. Anchors must match exactly (whitespace and newlines included).`);
            }
            if (normalizedContent.indexOf(e.endAnchor, endFirst + 1) !== -1) {
                fail('INVALID_ARGUMENT',
                    `EditFile: edits[${i}].endAnchor matches more than once (including overlapping matches) in ${path}; it must be unique.`);
            }
            if (endFirst < startFirst + e.startAnchor.length) {
                fail('INVALID_ARGUMENT',
                    `EditFile: edits[${i}].endAnchor must appear after startAnchor without overlapping in ${path}.`);
            }
            return {
                index: startFirst,
                length: (endFirst + e.endAnchor.length) - startFirst,
                newText: e.newText,
                editIndex: i,
            };
        }
        const first = normalizedContent.indexOf(e.oldText);
        if (first === -1) {
            fail('INVALID_ARGUMENT',
                `EditFile: could not find edits[${i}] in ${path}. oldText must match exactly (whitespace and newlines included).`);
        }
        if (e.replaceAll === true) {
            // 所有匹配区间在替换前一次性固定（非重叠：下一次从 idx + oldText.length 起找），
            // 随后从后往前替换；故 newText 包含 oldText 也不会二次替换或死循环。
            const ranges = [];
            let idx = first;
            while (idx !== -1) {
                ranges.push({ index: idx, length: e.oldText.length, newText: e.newText, editIndex: i });
                idx = normalizedContent.indexOf(e.oldText, idx + e.oldText.length);
            }
            return ranges;
        }
        // 第二次查找从首次位置+1开始：拒绝 `aaa` 中 `aa` 这类重叠重复匹配。
        const second = normalizedContent.indexOf(e.oldText, first + 1);
        if (second !== -1) {
            fail('INVALID_ARGUMENT',
                `EditFile: edits[${i}] matches more than once (including overlapping matches) in ${path}; it must be unique. Add context to make it unique, or pass replaceAll: true.`);
        }
        return { index: first, length: e.oldText.length, newText: e.newText, editIndex: i };
    });
    matches.sort((a, b) => a.index - b.index);
    for (let i = 1; i < matches.length; i++) {
        const prev = matches[i - 1];
        const cur = matches[i];
        if (prev.index + prev.length > cur.index) {
            fail('INVALID_ARGUMENT',
                `EditFile: edits[${prev.editIndex}] and edits[${cur.editIndex}] overlap in ${path}. Merge them into one edit or target disjoint regions.`);
        }
    }
    let result = normalizedContent;
    for (let i = matches.length - 1; i >= 0; i--) {
        const m = matches[i];
        result = result.substring(0, m.index) + m.newText + result.substring(m.index + m.length);
    }
    if (result === normalizedContent) {
        fail('INVALID_ARGUMENT', `EditFile: no changes made to ${path} (replacement produced identical content).`);
    }
    return { base: normalizedContent, next: result };
}

async function editExecute(args, ctx = {}) {
    const normalized = prepareEditArguments(args || {});
    const { path: p, edits, expectedHash } = validateEditInput(normalized);
    if (!p || typeof p !== 'string') {
        fail('INVALID_ARGUMENT', 'EditFile: "path" (string) is required.');
    }
    const absolutePath = resolveToCwd(p, ctx.cwd);

    return await withFileMutationQueue(absolutePath, async () => {
        // 路径策略：叶子链接/特殊文件拒绝；EditFile 目标必须存在。
        let target, existingStat;
        try {
            ({ path: target, existingStat } = await assertMutationTarget(absolutePath, { allowMissing: false, signal: ctx.signal }));
        } catch (e) {
            if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) {
                fail('NOT_FOUND', `EditFile: file not found: ${p}`);
            }
            throw e;
        }

        // 一次读尽原始字节 + 严格文本校验 + 完整 SHA-256。
        // C7：非 UTF-8 / NUL 内容不可编辑。转码提示与 ReadFile 同款，放进 `output`
        //（error.message 对非 INVALID_ARGUMENT 出口脱敏，不能承载提示）；目标零写入。
        let obs;
        try {
            obs = await readObservation(target, { signal: ctx.signal });
        } catch (e) {
            if (e && e.code === 'UNSUPPORTED_CONTENT') {
                const size = existingStat ? existingStat.size : '?';
                return {
                    protocolVersion: 1,
                    status: 'error',
                    output: `[FILE BLOCKED] "${p}" is not valid UTF-8 text (Size: ${size}B). ` +
                        `hint: 若确认是编码差异(如 GBK), 请先用 ShellRun 跑 iconv 转码后再编辑`,
                    data: { path: target, status: 'binary_blocked', size: existingStat ? existingStat.size : null },
                    error: { code: 'UNSUPPORTED_CONTENT', message: 'The file content is not supported as text.', retryable: false },
                    meta: { complete: true },
                };
            }
            throw e;
        }

        // 全文 hash 比较：不同 → CONFLICT，零写入；禁止自动更新 hash 重试。
        if (obs.hash !== expectedHash) {
            return {
                protocolVersion: 1,
                status: 'error',
                output: `EditFile: hash conflict in ${p} — the file changed since it was read. No changes written.`,
                data: {
                    path: target,
                    expectedHash,
                    actualHash: obs.hash,
                    mutation: { state: 'not_committed', verified: false, durability: 'not_applicable', observedHash: null, resubmitAllowed: false },
                },
                error: {
                    code: 'CONFLICT',
                    message: `EditFile: CONFLICT in ${p} — expected ${expectedHash} but found ${obs.hash} (file changed after read). Re-read with ReadFile, then retry with the fresh [FILE_HASH]. No changes were written.`,
                    retryable: false,
                },
                meta: { complete: true },
            };
        }

        // 行尾策略：混合行尾或裸 CR → 拒绝，不全文件偷偷归一化无关字节。
        const { bom, text } = splitBom(obs.text);
        const profile = lineEndingProfile(text);
        if (profile.bareCR > 0 || (profile.crlf > 0 && profile.lf > 0)) {
            fail('INVALID_ARGUMENT',
                `EditFile: ${p} has mixed line endings or bare CR characters; refusing to normalize unrelated bytes. ` +
                `Normalize the file to a single LF or CRLF style first. No changes were written.`);
        }
        const originalEnding = profile.crlf > 0 ? '\r\n' : '\n';
        const normalizedContent = normalizeToLF(text);

        // 预检2/3：唯一匹配（含重叠拒绝）+ 空转检测。
        const { next } = applyEdits(normalizedContent, edits, p);
        const finalContent = bom + restoreLineEndings(next, originalEnding);
        const finalBytes = Buffer.from(finalContent, 'utf-8');

        // R03：原子发布 + 同临界区回读验收（保留既有 mode）。
        // DR-03：传入 signal，使排队取消在取得队列后、发布前即被拒绝（已发布后仍完成验证）。
        const { ok, result } = await commitFileWithVerification({
            target,
            bytes: finalBytes,
            replace: true,
            expectedMode: existingStat ? (existingStat.mode & 0o777) : undefined,
            hooks: ctx.hooks || {},
            signal: ctx.signal,
        });
        if (!ok) {
            result.data = { ...result.data, editCount: edits.length, preHash: obs.hash };
            return result;
        }

        const observedHash = result.data.mutation.observedHash;
        return {
            protocolVersion: 1,
            status: 'success',
            output: `Successfully replaced ${edits.length} block(s) in ${p}.`,
            data: {
                editCount: edits.length,
                path: target,
                preHash: obs.hash,
                // 验证成功才回传观察到的 postHash（不拿输入计算值冒充回读值）。
                postHash: observedHash,
                mutation: result.data.mutation,
            },
            meta: { complete: true },
        };
    });
}

module.exports = { editExecute, prepareEditArguments, applyEdits };
