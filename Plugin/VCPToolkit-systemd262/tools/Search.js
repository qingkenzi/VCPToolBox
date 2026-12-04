/**
 * VCPToolkit / tools / Search.js
 * 蓝图: 专职检索, 结构参规避 Bash 转义。
 *
 * 第三阶段重造（主审裁定 B：造新工具，不搬家）：
 * 本工具的**出参**由旧 legacy 形态 `{ output, details }` 改为 **protocol-v1 原生形态**，
 * 经 runtime/adapters/search.js 的 `resultKind:'protocol-v1'` 路径归一，不再走 legacy 桥接。
 * 对外**工具名 / 参数名 / 核心用途不变**（R1：`limit` 降级为框架内部参数）。
 *
 * 核心架构(融合 Magi 三贤者建议):
 * 1. 算力下沉: 正则/忽略大小写/取前N条全部下推给 ripgrep (Rust), Node 只做 JSONL 管道解析。
 * 2. 并发防护: 使用带 abort 监听的子进程 + 强制 kill, 防止尾挂拖垮网关。
 * 3. 物理并发边界: 原生兜底模式不仅有 10MB 单文件上限，更引入 Semaphore 限制全局最高并发数为 10，彻底防御 OOM。
 * 4. 契约透明化: rg 缺失时强制输出结构化降级标注(data.degraded/degradedReasons)，不混入 output 正文。
 *
 * 第三阶段修的缺陷（决策包 §8 / 执行规格 §2.3）：
 *  - S-1：纯字节截断时不再返回「limit×2 的 reread」（照抄恒无效 → 死循环）；改 kind:'none' + 缩小范围提示。
 *  - S-2：native 语义降级若可能漏结果，强制 complete=false、partialReason='degraded'（不再假 complete）。
 *  - S-3：nextAction 只在「照抄执行确能取得更多信息」时返回（不变量 N-1）；否则不给。
 *  - S-5：nextAction.args 必含原查询 path（否则照抄落到框架默认 cwd，续接落空）。
 */
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execFileAsync = promisify(execFile); // [P2-1] 异步 which, 不阻塞事件循环
const fsp = require('node:fs/promises');
const { stat, readFile, access } = require('node:fs/promises');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { resolveToCwd } = require('../Kernel/path-utils.js');
const { readBytesObservation } = require('../Kernel/file-evidence.js');
const { makeTruncator, truncateLine, formatSize, DEFAULT_MAX_BYTES, GREP_MAX_LINE_LENGTH, TRUNCATION_KIND } = require('../Kernel/truncate.js');
// 唯一事实源：partialReason 取值域在 runtime/constants/partial-reason.js 定义一处（result.js 转出）。
const { PARTIAL_REASONS } = require('../runtime/result.js');
// 唯一事实源（读取侧）：nextAction 固定形态由 runtime/next-action.js 构造，此处不内联复制。
const { none, rereadSearch } = require('../runtime/next-action.js');

const DEFAULT_LIMIT = 100;
/** R04：内部条数上限（nextLimit 不得越过）；显式 limit 超过即 INVALID_ARGUMENT。 */
const MAX_LIMIT = 10000;
/** R04：单次 rg stdout 采集硬界（4MiB）与 stderr 硬界（64KiB）。 */
const MAX_STDOUT_BYTES = 4 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;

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
 * P1：为命中文件收集**当前全文版本**（sha256），供 EditFile.expectedHash / ReadFile.expectedHash 直接使用。
 *
 * 纪律（提案 §2.2）：
 *  - **同源**：sha256 复用 Kernel/file-evidence.js::hashBytes（与 ReadFile [FILE_HASH] 同一事实源）。
 *  - **同一 buffer 派生**：size 与 hash 来自同一次 readBytesObservation。
 *  - **有界**：文件数 / 单文件 / 总量三重硬界；失败只降级该条，绝不失败整个 Search。
 *  - **不参与 complete**：本函数只读文件，不碰截断/降级判定。
 *  - 路径：相对 cwd；cwd 之外 → outside_cwd 且**不给 sha256**、不泄绝对路径。
 *
 * @param {string[]} matchFiles 命中的**原始路径**（与 Search 内部用于显示的路径同源）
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
 *   1) **先**处理正文/采集字节截断，**再**处理单独条数截断。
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
        // R04-01：字节/采集截断 → 不翻倍 limit（照抄恒无效）；none() 默认 resubmitAllowed=false
        // ——只读检索原样重发无法取得剩余，故不得允许重提；由 hint 指引缩小范围。
        nextAction = none({
            hint: collectionTruncated
                ? 'Result collection stopped at the internal byte cap; the body may be incomplete. Narrow the search (path/glob, or a more specific pattern).'
                : `Output was cut off at ${formatSize(maxBytes)}. Re-running as given cannot fetch the remainder; narrow the search (path/glob, or a more specific pattern).`,
        });
    } else if (countTruncated) {
        // R04-02/R04-03：仅当 nextLimit 确实更大才给 reread；原查询字段完整保留。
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
    // P1：版本化证据是**附加**观察，不参与 complete/truncation 判定；仅在有命中文件时出现。
    if (Array.isArray(evidence) && evidence.length) data.evidence = evidence;

    const result = { protocolVersion: 1, status: 'success', output, data, meta: { complete } };
    if (partialReason) result.meta.partialReason = partialReason;
    return result;
}

// [P1-1] 判断 glob 是否为 native 端无法完整表达的复杂形态(rg 全语义支持, native 仅支持 *.ext 后缀与无 * 前缀)
// 含 /* 且非纯 *.xxx 单段后缀, 或含 / { ! 即视为复杂
function isDegradedGlob(glob) {
    if (!glob || typeof glob !== 'string') return false;
    if (glob.includes('{') || glob.includes('!') || glob.includes('/')) return true;
    if (glob.includes('*')) {
        // 纯后缀形态: *.ext 单段(允许末尾多个 *, 如 *.x*), 无其他 * 段
        const rest = glob.startsWith('*.') ? glob.slice(2) : null;
        if (rest === null) return true;
        if (!/^\*+$/.test(rest) && !rest.includes('*')) return false; // 纯 *.ext
        return glob.split('*').filter(s => s.length > 0).length > 1; // 含多段 * 段则复杂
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
        await new Promise(resolve => this.queue.push(resolve));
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

// [P2-1] 模块级缓存: 首次调用后无论结果(路径或 null)都缓存, 进程生命周期内 rg 位置不变
let rgPathCache = undefined;

// 插件自带 rg 及其完整性旁文件（供应链防篡改）。
// 自带二进制随包分发（5.4MB, 静态链接），若无校验则无法发现被替换。
const BUNDLED_RG = path.join(__dirname, '..', 'native', 'rg');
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
    // 静态链接(static-pie), 无动态库依赖; 排在系统路径前, 保证"自带即用"
    // [Magi 女人防线]: 绝对环境契约，插件本地优先，其后依次探测系统路径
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
    // [P2-1] 同步 which → 异步 execFile, 不再阻塞 Node 主线程(原 3s 阻塞会拖垮 VCPToolkit 常驻网关)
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

// ---------- ripgrep 后端 ----------
// `degradedReasons`：调用方（searchExecute）传入的后端级降级事实（如自带 rg 校验失败），
// 与 rg 自身产生的截断/降级一并汇总进 protocol-v1 结果。
// R04：stdout/stderr 采集加**硬界**，用 Buffer 分割完整 JSONL；越界立即停止该 rg 子进程。
async function searchWithRg(rgPath, args, searchPath, signal, degradedReasons = [], truncator = makeTruncator(), ctx = {}) {
    const { pattern, ignoreCase, literal, glob, limit, context } = args;
    const effectiveLimit = normalizeLimit(limit);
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

    // DR-04：按**原始 Buffer** 按 LF 切分，完整 JSONL 行才解码。
    // 旧实现把未完成的尾行 Buffer 先 toString→再 Buffer 回去，若切点落在多字节 UTF-8 字符中间，
    // 会把残余字节替换成 U+FFFD，永久污染正文却仍声称 complete。此处不得损坏字节。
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
                // 越界：立即停止该 rg 子进程，标记采集截断；只保留硬界内的未完成行。
                collectionTruncated = true;
                const room = MAX_STDOUT_BYTES - (stdoutBytes - chunk.length);
                const kept = room > 0 ? chunk.subarray(0, room) : Buffer.alloc(0);
                pending = Buffer.concat([pending, kept]);
                // 只处理硬界内的完整行；残余（可能是不完整的多字节字符）保留为原始字节。
                pending = handleBufferedLines(pending, true);
                stopChild();
                return;
            }
            pending = Buffer.concat([pending, chunk]);
            pending = handleBufferedLines(pending, true); // 未完成尾行保留为原始字节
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
            // R04：采集硬界触发后有界结束（结果已按已有记录产出），不报未受控错。
            if (collectionTruncated) { resolve(); return; }
            if (aborted) { reject(Object.assign(new Error('Operation aborted'), { code: 'CANCELLED' })); return; }
            if (code === 0) { resolve(); return; }
            if (code === 1) {
                const s = stderr.trim();
                if (s && !/^no matches?$/i.test(s)) reject(new Error(s));
                else resolve();
                return;
            }
            // DR-06：rg 因非法正则/模式语法失败时，这是**参数错误**（可修正），
            // 不得落到 INTERNAL_ERROR 让 Agent 无法据因处置。只认 rg 的明确语法诊断，
            // 不把任意 exit=2 都当成正则错误。
            const errText = stderr.trim();
            if (/regex parse error|error parsing regex|repetition operator missing|unclosed group|unmatched paren/i.test(errText)) {
                reject(Object.assign(
                    new Error(`Search: invalid pattern (regular expression): ${errText.split('\n')[0] || 'parse error'}`),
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

    let rawOutput = outputLines.join('\n');
    // W6：预算走会话级 truncator（不再写死 50KB）；行闸对本工具禁用（输出行数由命中决定）。
    const truncation = truncator.truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER });
    const output = truncation.content;

    // [R4] 诊断信息移出 output 正文, 改入 data.notices 结构化数组。
    const notices = [];
    if (linesTruncated) notices.push(`Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars`);
    if (collectionTruncated) notices.push(`rg collection stopped at the ${formatSize(MAX_STDOUT_BYTES)} byte cap`);

    // R04-03：因采集限额停止且一条都未解析时，不能报告 No matches found。
    // P1：版本化证据（去重/有界/可取消）；观察失败只降级该条，不影响本结果的 success/complete。
    const evFiles = results.map((m) => m.filePath).filter(Boolean);
    const evidence = await collectSearchEvidence(evFiles, ctx);
    if (matchCount === 0) {
        return finalizeSearchResult({
            output: collectionTruncated ? '' : 'No matches found', matchCount: 0, backend: 'rg',
            truncation, matchLimitReached: moreMatchesExist, effectiveLimit, requestArgs: args,
            degradedReasons: [...degradedReasons], notices, collectionTruncated, maxBytes: truncator.maxBytes,
        });
    }

    return finalizeSearchResult({
        output, matchCount, backend: 'rg',
        truncation, matchLimitReached: moreMatchesExist, effectiveLimit, requestArgs: args,
        degradedReasons: [...degradedReasons], notices, collectionTruncated, evidence, maxBytes: truncator.maxBytes,
    });
}

// ---------- 原生 walker 后端(rg 缺失时的兜底) ----------
async function searchNative(args, searchPath, signal, truncator = makeTruncator(), ctx = {}) {
    const { pattern, ignoreCase, literal, glob, limit, context } = args;
    const effectiveLimit = normalizeLimit(limit);
    const contextValue = context > 0 ? context : 0;
    let matchCount = 0;
    const matches = [];
    let linesTruncated = false;
    // N-1 探测：仅当存在第 (limit+1) 条匹配时才置 true（恰好等于 limit → 不截断）。
    let limitReached = false;

    // [P1-1] 复杂 glob 时 native 端语义降级, 入口即发警告(degradedReasons 为 native 侧专属)
    const degradedGlob = isDegradedGlob(glob);

    // DR-06：非法正则是**参数错误**（可修正），不得被归一成 INTERNAL_ERROR。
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

    const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB
    const fileSemaphore = new Semaphore(10); // [Magi 防线]: 全局最高 10 并发读
    // [P2-2] 总内存预算: allLines 使每个 match 持有整文件 lines 引用, 10 并发 × 10MB 上限 = 瞬时 ~100MB 堆
    // 已读文件内容的总堆上限 50MB(与 50KB 输出闸区分), 两道闸: 单文件 10MB + 总 50MB
    const NATIVE_MAX_TOTAL_MEMORY_BYTES = 50 * 1024 * 1024;
    let totalFileBytes = 0; // 已成功读入堆里的文件字节累计
    let skippedByMemory = 0; // 因总预算被跳过的文件计数
    // DR-04：被单文件大小上限跳过的文件计数 —— 同样意味着“未检查”，不得报告完整无命中。
    let skippedBySize = 0;

    // [P0 修复]: 目录遍历与文件处理分离 —— 串行 DFS 收集待读文件, 避免递归塞进并发池导致死锁式串行等待链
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

    // searchPath 本身可能是文件而非目录: 单文件直接作为唯一待读目标(仍走 10MB 熔断与 glob 过滤)
    const files = [];
    let traversedDir = false;
    try {
        const rootStat = await stat(searchPath);
        if (rootStat.isFile()) {
            const base = path.basename(searchPath);
            const globOk = !( (globSuffix && !base.endsWith(globSuffix)) || (globPrefix && !searchPath.startsWith(globPrefix)) );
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
        // [P2-2 fix] 预算判定与累加必须同步原子, 不能在 Promise.all 并发任务里做(竞态):
        // 先对 slice 内每个文件串行 stat + 预算判定, 收进 toRead, 再并发读内容
        const toRead = [];
        for (const full of slice) {
            if (limitReached || signal?.aborted) break;
            let fileStat;
            try { fileStat = await stat(full); } catch { continue; }
            if (fileStat.size > MAX_FILE_SIZE) { skippedBySize++; continue; }
            // [P2-2] 总内存预算闸: 超额则跳过该文件(不读取, 不匹配), 计入跳过计数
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
            await fileSemaphore.acquire(); // 获取并发许可
            try {
                if (limitReached) return;

                const content = await readFile(full, 'utf-8');
                const lines = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
                const rel = path.relative(searchPath, full) || path.basename(full);

                for (let i = 0; i < lines.length; i++) {
                    if (signal?.aborted) return;
                    const line = lines[i];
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
                        matches.push({ file: rel, lineNo: i + 1, text: line, allLines: contextValue > 0 ? lines : null, absPath: full });
                    }
                }
            } catch { 
                /* ignore */ 
            } finally {
                fileSemaphore.release(); // 释放并发许可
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

    let rawOutput = outputLines.join('\n');
    // W6：预算走会话级 truncator（不再写死 50KB）；行闸对本工具禁用。
    const truncation = truncator.truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER });
    const output = truncation.content;

    // [R4] native 后端的降级事实(跳过 dotfile / \r 归一 / glob 退化)确实影响结果正确性,
    // 故不能对 Agent 隐藏; 但必须结构化(data.degraded + degradedReasons), 而非正文文本。
    // S-2：其中「可能漏结果」的三项由 COMPLETENESS_BREAKING_DEGRADED 判定 → complete=false。
    const degradedReasons = ['rg_missing'];
    if (degradedGlob) degradedReasons.push('complex_glob_ignored');
    // 仅在确实遍历了目录时才存在"跳过 hidden/node_modules"这一漏读风险（单文件检索不跳过任何文件）
    if (traversedDir) degradedReasons.push('skips_hidden_files_and_node_modules');
    // C8：native 后端一律对行做 CR/CRLF 归一化（属值漂移、不破坏完备性），恒定登记。
    // 原 `if (pattern)` 恒真（pattern 在入口已校验非空），是误导性死条件，去之。
    degradedReasons.push('cr_normalization_line_drift');
    if (skippedByMemory > 0) degradedReasons.push('memory_budget_skipped_files');
    // DR-04：单文件超限同样可能漏结果，属完备性破坏型降级（不得声称“完整无命中”）。
    if (skippedBySize > 0) degradedReasons.push('file_size_skipped_files');

    const notices = [];
    if (skippedByMemory > 0) notices.push(`${skippedByMemory} file(s) skipped: native memory budget ${formatSize(NATIVE_MAX_TOTAL_MEMORY_BYTES)} reached`);
    if (skippedBySize > 0) notices.push(`${skippedBySize} file(s) skipped: larger than the ${formatSize(MAX_FILE_SIZE)} native single-file limit`);
    if (linesTruncated) notices.push(`Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars`);

    if (matchCount === 0) {
        // DR-04：若有文件被跳过（未检查），不得声称“无命中”；只说明已检查部分没有命中。
        const incompleteScan = skippedBySize > 0 || skippedByMemory > 0;
        const zeroOutput = incompleteScan
            ? 'No matches found in the scanned subset (some files were skipped; this is not a complete result).'
            : 'No matches found';
        return finalizeSearchResult({
            output: zeroOutput, matchCount: 0, backend: 'native',
            truncation, matchLimitReached: limitReached, effectiveLimit, requestArgs: args,
            degradedReasons, notices, maxBytes: truncator.maxBytes,
        });
    }

    // P1：版本化证据（去重/有界/可取消）；失败只降级该条，不影响 success/complete。
    const evidence = await collectSearchEvidence(matches.map((m) => m.absPath).filter(Boolean), ctx);
    return finalizeSearchResult({
        output, matchCount, backend: 'native',
        truncation, matchLimitReached: limitReached, effectiveLimit, requestArgs: args,
        degradedReasons, notices, evidence, maxBytes: truncator.maxBytes,
    });
}

// ---------- 主入口 ----------
async function searchExecute(args, ctx = {}) {
    const { pattern, path: p, glob, ignoreCase, literal, context } = args || {};
    let limit = args ? args.limit : undefined;
    // [R6-错误语义] 错误码对齐框架受控映射(runtime/result.js ALLOWED_ERROR_CODES):
    // 裸 Error 无 code → 被抹成 INTERNAL_ERROR, Agent 无法归因。此处显式声明。
    if (!pattern || typeof pattern !== 'string') {
        throw Object.assign(new Error('Search: "pattern" (string) is required.'), { code: 'INVALID_ARGUMENT' });
    }
    // R04：显式 limit 必须是正安全整数且 ≤ 内部上限；否则 INVALID_ARGUMENT（不溢出、不静默取整）。
    if (limit !== undefined && limit !== null) {
        const n = Number(limit);
        if (!Number.isSafeInteger(n) || n < 1 || n > MAX_LIMIT) {
            throw Object.assign(
                new Error(`Search: "limit" must be a positive safe integer <= ${MAX_LIMIT} (got ${JSON.stringify(limit)}).`),
                { code: 'INVALID_ARGUMENT' });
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

    // W6：会话级预算（ctx.budget）经 makeTruncator 注入，替代写死的 DEFAULT_MAX_BYTES；
    // 未配置时 makeTruncator 内部即回落 DEFAULT_MAX_BYTES，行为与改动前一致。
    const truncator = makeTruncator(ctx.budget || {});

    // DR-04：窄测试注入点 —— 允许注入解析后端（默认仍为真实 findRg）。
    // 这不是 Agent 可控参数；仅内部/测试可传，用于确定性覆盖 native 后端行为。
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
