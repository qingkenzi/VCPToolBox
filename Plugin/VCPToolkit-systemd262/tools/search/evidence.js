'use strict';
/**
 * tools/search/evidence.js
 * Search 版本化证据采集子模块（P1：data.evidence）。
 *
 * 纪律：
 *  - 同源：sha256 复用 Kernel/file-evidence.js::readBytesObservation（与 ReadFile [FILE_HASH] 同源）。
 *  - 有界：文件数 / 单文件 / 总量三重硬界；单条失败仅降级该条，绝不失败整个 Search。
 *  - 不参与 complete：本模块只做附加观察，不碰截断/降级判定。
 */
const fsp = require('node:fs/promises');
const path = require('node:path');
const { resolveToCwd } = require('../../Kernel/path-utils.js');
const { readBytesObservation } = require('../../Kernel/file-evidence.js');

// ── P1：版本化证据（data.evidence）硬界。证据观察是**附加**观察，绝不得把 Search 变成全盘读取。──
const MAX_EVIDENCE_FILES = 24;                    // 至多观察多少个**去重文件**
const MAX_EVIDENCE_FILE_BYTES = 1024 * 1024;      // 单文件超过即不读（标 reason）
const MAX_EVIDENCE_TOTAL_BYTES = 2 * 1024 * 1024; // 累计封顶，超出后一律标 reason

/** 证据字段的取值域（fail-closed：reason 只允许这些）。 */
const EVIDENCE_REASON = Object.freeze({
    BYTE_CAP: 'evidence_byte_cap',
    FILE_TOO_LARGE: 'evidence_file_too_large',
    UNREADABLE: 'unreadable',
    UNSUPPORTED_CONTENT: 'unsupported_content',
    OUTSIDE_CWD: 'outside_cwd',
});

/** cwd 基准（与 ReadFile/EditFile 同口径：ctx.cwd，缺省走 resolveToCwd）。 */
function cwdBase(ctx) {
    try { return resolveToCwd('.', ctx && ctx.cwd); } catch { return null; }
}

/**
 * 为命中文件收集当前全文版本（sha256），供 EditFile.expectedHash / ReadFile.expectedHash 直接使用。
 *
 * @param {string[]} matchFiles 命中的原始路径（与 Search 内部用于显示的路径同源）
 * @param {{cwd?:string, signal?:object}} ctx
 * @returns {Promise<Array<{path:string,size:number|null,sha256:string|null,versioned:boolean,reason?:string}>>}
 */
async function collectSearchEvidence(matchFiles, ctx = {}) {
    const base = cwdBase(ctx);
    const signal = ctx.signal;
    const out = [];
    // 去重（保持首次出现顺序），并套用文件名上限
    const seen = new Set();
    const uniq = [];
    for (const f of matchFiles) {
        if (typeof f !== 'string' || !f) continue;
        if (seen.has(f)) continue;
        seen.add(f);
        uniq.push(f);
        if (uniq.length >= MAX_EVIDENCE_FILES) break;
    }

    let spent = 0;
    for (const f of uniq) {
        if (signal && signal.aborted) break;
        // 路径口径：绝对化后相对 cwd；cwd 之外拒绝给 hash（不泄绝对路径）
        const abs = path.resolve(base || '.', f);
        const relFromCwd = base ? path.relative(base, abs) : f;
        const relPosix = relFromCwd.split(path.sep).join('/');
        const outside = !base || relFromCwd.startsWith('..') || path.isAbsolute(relFromCwd);
        if (outside) {
            out.push({ path: relPosix, size: null, sha256: null, versioned: false, reason: EVIDENCE_REASON.OUTSIDE_CWD });
            continue;
        }
        if (spent >= MAX_EVIDENCE_TOTAL_BYTES) {
            out.push({ path: relPosix, size: null, sha256: null, versioned: false, reason: EVIDENCE_REASON.BYTE_CAP });
            continue;
        }
        // 先 stat 判断单文件是否越界（readBytesObservation 会因超 maxFileBytes 拒绝 → 不读）
        let size = null;
        try {
            const st = await fsp.stat(abs);
            if (!st.isFile()) {
                out.push({ path: relPosix, size: null, sha256: null, versioned: false, reason: EVIDENCE_REASON.UNSUPPORTED_CONTENT });
                continue;
            }
            size = st.size;
            if (size > MAX_EVIDENCE_FILE_BYTES) {
                out.push({ path: relPosix, size, sha256: null, versioned: false, reason: EVIDENCE_REASON.FILE_TOO_LARGE });
                continue;
            }
            if (spent + size > MAX_EVIDENCE_TOTAL_BYTES) {
                out.push({ path: relPosix, size, sha256: null, versioned: false, reason: EVIDENCE_REASON.BYTE_CAP });
                continue;
            }
        } catch {
            out.push({ path: relPosix, size: null, sha256: null, versioned: false, reason: EVIDENCE_REASON.UNREADABLE });
            continue;
        }
        // 一次读尽原始字节，同源派生 size+hash（不复用 stat.size 冒充，不另开一次读）
        try {
            const obs = await readBytesObservation(abs, { maxFileBytes: MAX_EVIDENCE_FILE_BYTES, signal });
            if (obs.stat.size > MAX_EVIDENCE_FILE_BYTES || spent + obs.stat.size > MAX_EVIDENCE_TOTAL_BYTES) {
                out.push({ path: relPosix, size: obs.stat.size, sha256: null, versioned: false, reason: EVIDENCE_REASON.BYTE_CAP });
                continue;
            }
            spent += obs.stat.size;
            out.push({ path: relPosix, size: obs.stat.size, sha256: obs.hash, versioned: true });
        } catch (e) {
            const c = e && e.code;
            const reason = (c === 'UNSUPPORTED_CONTENT')
                ? EVIDENCE_REASON.UNSUPPORTED_CONTENT
                : EVIDENCE_REASON.UNREADABLE;
            out.push({ path: relPosix, size, sha256: null, versioned: false, reason });
        }
    }
    return out;
}

module.exports = {
    collectSearchEvidence,
    EVIDENCE_REASON,
    MAX_EVIDENCE_FILES,
    MAX_EVIDENCE_FILE_BYTES,
    MAX_EVIDENCE_TOTAL_BYTES,
};