/**
 * VCPToolkit / Kernel / path-utils.js
 * 同源: pi coding-agent dist/core/tools/path-utils.js (CJS 移植,精简)
 *
 * 相对路径一律按内核工作目录解析：优先 VCP_TOOLKIT_CWD，缺省由插件目录反推仓库根目录
 * （Plugin/<plugin-name> 的上两级），不再硬编码任何宿主机绝对路径。
 * 与 PluginManager 拉起插件时的 cwd 解耦,防"以为在 A 目录实际在 /root"一类静默错位。
 * 沙箱策略: 相对路径解析后若逃逸出 base 根, 直接抛错拒绝; 绝对路径不做根约束(manifest 声明的绝对路径读写能力)。
 *
 * 错误码纪律(R7 公共设施层 / S-4): 逃逸属"入参非法", 抛出的 Error 必须带
 * code='INVALID_ARGUMENT', 使框架 normalizeCode 归因为入参错误而非 INTERNAL_ERROR。
 * 文案不再列举具体工具名(四工具共用本模块, 列举会让非列举工具触发时误导)。
 *
 * R-10（L0）符号链接收口（2026-10-03）：
 *   仅做【词法】判定不够——实测：沙箱内 `ln -s /etc/hostname link`，请求 `link`
 *   词法上在 base 内，但 open() 会跟随软链读出【沙箱外】的内容。
 *   处置：相对路径在词法通过后追加 `realpathSync`，要求**解析后**仍落在 base 内；
 *   否则拒绝。绝对路径按既定策略不做根约束（manifest 声明的绝对路径能力），不受影响。
 *
 * R02（2026-10-05）修正：realpath 检查必须**向上找到最近已存在祖先**再解析，
 *   不能只检查一层 parent —— 多级父目录尚不存在时单层 realpath 会 ENOENT 而被放行，
 *   使“在沙箱内建多级软链目录逃逸”绕过。cwd 必须是已存在目录。
 */
const fs = require('node:fs');
const path = require('node:path');

const PLUGIN_DIR = path.resolve(__dirname, '..');

/** 由插件目录反推仓库根目录：<repo>/Plugin/<plugin-name> → <repo>。 */
function deriveRepoRoot() {
    return path.resolve(PLUGIN_DIR, '..', '..');
}

/** 内核工作目录：VCP_TOOLKIT_CWD 优先；缺省由插件目录反推仓库根目录。 */
function resolveDefaultCwd() {
    const fromEnv = process.env.VCP_TOOLKIT_CWD;
    if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) return path.resolve(fromEnv.trim());
    return deriveRepoRoot();
}

const DEFAULT_CWD = resolveDefaultCwd();

/** 构造逃逸错误（唯一出口，保证 code 一致）。 */
function escapeError(p, resolvedBase) {
    const err = new Error(`path "${p}" escapes sandbox root (${resolvedBase}). ` +
        `Relative paths must resolve within the kernel working directory.`);
    err.code = 'INVALID_ARGUMENT';
    return err;
}

/**
 * 向上找到最近的**已存在祖先**并 realpath，再把尚不存在的尾部拼回。
 * 任一层非 ENOENT/ENOTDIR 失败（如 EACCES）→ 返回 null（交由后续 open 归因）。
 * @returns {string|null}
 */
function realpathNearestExisting(target) {
    const abs = path.resolve(target);
    let cur = abs;
    const tail = [];
    for (;;) {
        try {
            const real = fs.realpathSync(cur);
            return tail.length ? path.join(real, ...tail.reverse()) : real;
        } catch (e) {
            if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') return null;
            const parent = path.dirname(cur);
            if (parent === cur) return null;
            tail.push(path.basename(cur));
            cur = parent;
        }
    }
}

function resolveToCwd(p, cwd) {
    const base = cwd || resolveDefaultCwd();
    let target;
    if (path.isAbsolute(p)) {
        target = path.normalize(p);
    } else {
        // 相对路径: 解析后若逃逸出 base 根, 拒绝
        target = path.resolve(base, p);
        const resolvedBase = path.resolve(base);
        if (target !== resolvedBase && !target.startsWith(resolvedBase + path.sep)) {
            throw escapeError(p, resolvedBase);
        }
        // R-10 / R02：词法通过 ≠ 真实位置在沙箱内（软链可跟随到外部）。
        // 解析【最近的已存在祖先】——目标本身/多级父目录尚未创建时（典型：WriteFile 新建）
        // 仍能拦下“在沙箱内建指向外部的软链目录”的情形（旧实现只解析一层 parent，多级缺失即放行）。
        const real = realpathNearestExisting(target);
        if (real) {
            // base 自身也可能经软链指向别处——比较时同样取 base 的真实路径
            let realBase = resolvedBase;
            try { realBase = fs.realpathSync(resolvedBase); } catch { /* base 不存在则用词法值 */ }
            if (real !== realBase && !real.startsWith(realBase + path.sep)) {
                throw escapeError(p, resolvedBase);
            }
        }
    }
    return target;
}

module.exports = { resolveToCwd, realpathNearestExisting, resolveDefaultCwd, deriveRepoRoot, DEFAULT_CWD };
