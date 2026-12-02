/**
 * VCPToolkit / tools / ShellRun.js
 * [2026-09-19 架构重塑: 显式状态仓依赖注入版]
 *
 * 核心变更:
 * - 函数签名统一注入 stateStore (第三参数), 彻底删除模块顶层幽灵变量
 *   (HANDLE_TABLE/ACCUMULATORS/handleTableMutex)
 * - 所有互斥锁→stateStore.getMutex, 所有读写表→stateStore.load/save,
 *   所有累计器→stateStore.getAccumulator
 * - 代码更新走正规军 (systemctl restart), 不再需要 purgeCache
 *
 * 保留既有能力:
 * - D-Bus Cgroups v2 物理天花板 (4GB/256进程/OOM)
 * - 事件驱动 exit 判定 + PID starttime 复用防护
 * - 50KB/2000 行双闸裁剪 (OutputAccumulator)
 * - 超时软挂起 (handle+pid+logPath)
 */

const { spawn } = require('node:child_process');
const { openSync, closeSync, mkdirSync, existsSync, statSync, renameSync, appendFileSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { randomBytes } = require('node:crypto');
const { trackDetachedChildPid, untrackDetachedChildPid, killProcessTree } = require('../Kernel/process-tree.js');
const { resolveToCwd } = require('../Kernel/path-utils.js');
const { fail } = require('../Kernel/errors.js');
const { TRUNCATION_KIND } = require('../Kernel/truncate.js');

const DEFAULT_TIMEOUT_MS = 30_000;
const POLL_MS = 100;

/** 追加写日志 (log 文件), 失败静默 */
function appendLog(logPath, msg) {
    try { appendFileSync(logPath, msg); } catch { /* 日志满/路径无效 */ }
}

/**
 * [原子性修补] 统一的原子读-改-写入口。
 * - 新版 state-store 提供 updateHandles (锁内 load→mutate→save), 优先使用;
 * - 旧版/热重载期间的实例无此方法时, 降级为等价的 getMutex+load+save,
 *   保证 ShellRun 在 Kernel 尚未随重启更新时也不会报 "not a function"。
 */
async function atomicUpdateHandles(stateStore, mutator) {
    if (typeof stateStore.updateHandles === 'function') {
        return stateStore.updateHandles(mutator);
    }
    return stateStore.getMutex(async () => {
        const handles = stateStore.loadHandles();
        const result = await mutator(handles);
        stateStore.saveHandles(handles);
        return result;
    });
}

/**
 * 从 log 文件 offset 起读增量, 喂给 stateStore 的 accumulator
 * 依赖 stateStore 显式注入 (DI), 不在模块顶层持有状态。
 */
function feedAccumulator(stateStore, handleId, logPath, offset) {
    const acc = stateStore.getAccumulator(handleId);
    let text = '';
    if (existsSync(logPath)) {
        const size = statSync(logPath).size;
        if (size > offset) {
            const buf = Buffer.alloc(size - offset);
            const fd = openSync(logPath, 'r');
            try { require('node:fs').readSync(fd, buf, 0, size - offset, offset); } finally { closeSync(fd); }
            acc.append(buf);
            text = buf.toString('utf-8');
        }
    }
    return { acc, text, newOffset: existsSync(logPath) ? statSync(logPath).size : offset };
}

/** 读 /proc/<pid>/stat 字段 22 (starttime, 单位 jiffies), 进程已死/不可读返回 null */
function readProcStarttime(pid) {
    try {
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf-8');
        const closeParen = stat.lastIndexOf(')');
        const fields = stat.slice(closeParen + 2).split(' ');
        const t = fields[19];
        return t !== undefined ? t : null;
    } catch { return null; }
}

/**
 * PID 复用防误判: kill(pid,0) 判活 + /proc starttime 与记录值比对。
 * starttime 不同说明该 pid 已被回收给别的进程, 视为原进程已死。
 */
function isProcessAliveWithStart(pid, recordedStarttime) {
    if (!isProcessAlive(pid)) return false;
    if (recordedStarttime === undefined || recordedStarttime === null) return true;
    const nowStart = readProcStarttime(pid);
    if (nowStart === null) return false;
    return nowStart === String(recordedStarttime);
}

function makeHandleId() { return `sh-${randomBytes(4).toString('hex')}`; }

function makeLogPath() {
    const id = randomBytes(6).toString('hex');
    const logDir = join(__dirname, '../../tmp/VCPToolkit-systemd262');
    mkdirSync(logDir, { recursive: true });
    return join(logDir, `vcp-shell-${id}.log`);
}

function isProcessAlive(pid) {
    try { process.kill(pid, 0); return true; } catch { return false; }
}

/**
 * 统一的 systemd D-Bus 调用封装:
 * - 建立 system bus → 解析 Manager 接口 → 执行 run(mgr, dbus)
 * - 无论成功/失败/超时, 都会断开总线并清理定时器, 绝不让 D-Bus 挂起拖垮工具链
 * - 硬超时 (默认 3000ms): 防止 bus 无响应时 ShellRun 卡死
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
async function systemdManagerCall(timeoutMs, run) {
    return new Promise((resolve) => {
        let settled = false;
        let bus = null;
        let timer = null;
        const finish = (ok, err) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            try { if (bus) bus.disconnect(); } catch { /* 忽略断开异常 */ }
            resolve({ ok, error: err });
        };
        timer = setTimeout(() => finish(false, `dbus call timed out after ${timeoutMs}ms`), timeoutMs);
        (async () => {
            try {
                const dbus = require('dbus-next');
                bus = dbus.systemBus();
                const obj = await bus.getProxyObject('org.freedesktop.systemd1', '/org/freedesktop/systemd1');
                const mgr = obj.getInterface('org.freedesktop.systemd1.Manager');
                await run(mgr, dbus);
                finish(true);
            } catch (e) {
                finish(false, e.message);
            }
        })();
    });
}

/**
 * [彻底修复 2026-09-19] 创建 transient scope 并收编 pid, 施加物理天花板。
 * 与原实现的三处致命错误对照:
 *   ① 原以空 PIDs (au []) 建 scope → systemd 255 直接拒绝 (Invalid argument)。
 *      现改为 spawn 后传真实 [pid], 单次成功。
 *   ② 原 mode 'ignore' → 非法 job mode。现用合法 'fail'。
 *   ③ 原 aux ['remove_on_stop'] 为纯字符串数组, 而 aux 真实签名是 a(sa(sv)),
 *      dbus-next 0.10.2 无法序列化非空 aux。现传 [] , scope 由退出时 StopUnit 显式清理。
 * @returns {Promise<boolean>} true=物理保护已生效, false=降级无保护
 */
async function startTransientScope(handleId, pid, logPath) {
    const unit = `vcp-task-${handleId}.scope`;
    const res = await systemdManagerCall(3000, (mgr, dbus) => mgr.StartTransientUnit(unit, 'fail', [
        ['PIDs', new dbus.Variant('au', [pid])],
        ['MemoryMax', new dbus.Variant('t', 4n * 1024n * 1024n * 1024n)],
        ['TasksMax', new dbus.Variant('t', 256n)],
        ['OOMPolicy', new dbus.Variant('s', 'kill')]
    ], []));
    if (res.ok) {
        appendLog(logPath, `[VCPToolkit DBus OK] mounted ${unit} (pid ${pid}, MemoryMax=4G, TasksMax=256, OOMPolicy=kill)\n`);
        return true;
    }
    // "No such process" = 进程已先于收编退出 (瞬时命令, 如 echo/cat/true)。
    // 保护本无意义, 且不应污染输出 —— 静默丢弃, 仅留控制台调试痕迹, 不写入 logPath。
    if (/No such process/i.test(res.error || '')) {
        if (process.env.VCP_TOOLKIT_DEBUG) console.error(`[VCPToolkit] ${unit}: process exited before join, skipped (${res.error})`);
    } else {
        appendLog(logPath, `[VCPToolkit DBus Warn] mount cgroup 失败, 降级无保护: ${res.error}\n`);
    }
    return false;
}

/** 拆卸 transient scope (systemBus StopUnit), 带硬超时防挂起 */
async function stopTransientScope(handleId, logPath) {
    const unit = `vcp-task-${handleId}.scope`;
    const res = await systemdManagerCall(5000, (mgr) => mgr.StopUnit(unit, 'replace'));
    if (res.ok) {
        appendLog(logPath, `[VCPToolkit DBus OK] stopped ${unit}\n`);
    } else if (/not loaded|not found/i.test(res.error || '')) {
        // scope 未建成或已被 systemd 回收 (如瞬时命令未收编) — 正常情况, 不污染输出
        if (process.env.VCP_TOOLKIT_DEBUG) console.error(`[VCPToolkit] stop ${unit}: nothing to stop (${res.error})`);
    } else {
        appendLog(logPath, `[VCPToolkit DBus Warn] stop ${unit}: ${res.error}\n`);
    }
}

/** 渲染 accumulator 快照: 截断时附加 [Full output: <path>] 一行 */
function renderSnapshot(acc, handleId) {
    const snap = acc.snapshot({ persistIfTruncated: true });
    let out = snap.content;
    if (snap.truncation.truncated && snap.fullOutputPath) {
        out += `\n[Full output: ${snap.fullOutputPath}]`;
    }
    return { text: out, truncation: snap.truncation, fullOutputPath: snap.fullOutputPath || undefined };
}

/**
 * [R6 口径统一] 把 rendered 的截断事实并入 details。
 *
 * 与 Search / ReadFile 对齐的三件事：
 *  1. `truncated`  —— 框架 normalizeLegacy 据此推导 meta.complete（缺则假 complete=true）
 *  2. `truncatedBy` —— 原已存在
 *  3. `truncationKind` —— 取值域唯一事实源 = Kernel/truncate.js 的 TRUNCATION_KIND
 *
 * Shell 路径的截断**只可能来自字节上限**（output-accumulator 按 Token 预算裁字节），
 * 不存在 Search 的"匹配数撞顶"或 ReadFile 的"用户窗口"语义，故恒为 'bytes'。
 * 该结论由 output-accumulator.js 的裁剪实现推导，并由本文件测试用例锁定。
 */
function attachTruncation(details, rendered) {
    if (!rendered || !rendered.truncation || rendered.truncation.truncated !== true) return details;
    details.fullOutputPath = rendered.fullOutputPath;
    details.truncated = true;
    details.truncatedBy = rendered.truncation.truncatedBy;
    details.truncationKind = TRUNCATION_KIND.BYTES;
    return details;
}

async function shellRunExecute(args, ctx = {}, stateStore = null) {
    if (!stateStore) throw new Error('ShellRun: stateStore injection required (VCPToolkit.js must pass it).');
    const { command, timeout, background, cwd: argCwd } = args || {};
    if (!command || typeof command !== 'string') fail('INVALID_ARGUMENT', 'ShellRun: "command" (string) is required.');
    const cwd = resolveToCwd(argCwd || ctx.cwd || '.', undefined);
    const timeoutMs = timeout !== undefined ? timeout * 1000 : DEFAULT_TIMEOUT_MS;
    const logPath = makeLogPath();
    const logFd = openSync(logPath, 'a');
    const handleId = makeHandleId();
    let child;
    let exitInfo = null; // spawn 后立即同步捕获 (竞态修复): 在 join 的 D-Bus 往返期间退出也不丢事件

    try {
        // spawn 绝不携带 D-Bus: 先拿到真实 pid, 再单次 StartTransientUnit 原子收编 + 施加物理上限。
        // (旧实现先以空 PIDs 创建 scope → systemd 255 拒绝 "Invalid argument", 必然降级无保护。)
        child = spawn('nice', ['-n', '10', 'ionice', '-c', '2', '-n', '7', '/bin/bash', '-c', command], {
            cwd, detached: true, stdio: ['ignore', logFd, logFd], env: { ...process.env },
        });
        // spawn 后【立即同步】注册 exit 监听 (竞态修复): 不可放在任何 await 之后,
        // 否则瞬时命令 (如 echo ok) 会在后续 D-Bus 往返期间退出而丢失事件 → 空等到整个 timeout。
        child.on('exit', (code, signal) => { exitInfo = { code, signal }; });
    } finally { closeSync(logFd); }

    // 单次 D-Bus 调用: 收编 pid 进 vcp-task-<handle>.scope 并施加 4G/256 进程上限。
    // systemd 255 实测约束: PIDs 不可为空; mode 必须是合法 job mode (旧代码的 'ignore' 非法);
    //   aux 真实签名为 a(sa(sv)), 而 dbus-next 0.10.2 无法序列化非空 aux → 传 [] ,
    //   由进程退出时的 StopUnit 显式清理。
    // 若进程在 join 前已退出, 保护本无意义, 跳过以避免无谓的 D-Bus 往返与噪音告警。
    const scopeProtected = (child.pid && !exitInfo)
        ? await startTransientScope(handleId, child.pid, logPath)
        : false;

    if (child.pid) trackDetachedChildPid(child.pid);
    const handle = await stateStore.getMutex(async () => {
        const handles = stateStore.loadHandles();
        const h = { handle: handleId, pid: child.pid, logPath, command, startedAt: Date.now(), offset: 0, status: 'running', exitCode: null, procStarttime: readProcStarttime(child.pid) };
        handles.set(handleId, h);
        stateStore.saveHandles(handles);
        return h;
    });

    stateStore.getAccumulator(handleId);

    if (background) return { output: `Backgrounded. handle=${handleId}, pid=${child.pid}`, details: { status: 'backgrounded', handle: handleId, pid: child.pid, logPath } };

    const exitPromise = new Promise((resolve) => {
        const finalizeExit = (code, signal) => {
            untrackDetachedChildPid(child.pid);
            handle.status = code === 0 ? 'ok' : 'error';
            handle.exitCode = code ?? (signal ? -1 : null);
            (async () => {
                await atomicUpdateHandles(stateStore, (h2) => {
                    if (!h2.has(handleId)) return; // 已被 ShellKill 删除, 绝不回刷复活
                    const h2h = h2.get(handleId);
                    h2h.status = handle.status;
                    h2h.exitCode = handle.exitCode;
                });
            })();
            stopTransientScope(handleId, logPath);
            resolve({ type: 'exit' });
        };
        // 快路径: spawn 后立即注册的捕获器已拿到退出信息 (瞬时命令在 join await 期间退出)
        if (exitInfo) { finalizeExit(exitInfo.code, exitInfo.signal); return; }
        // 双保险: exit 事件在 exitPromise 构造之后才触发
        child.on('exit', (code, signal) => finalizeExit(code, signal));
        // 极端兜底: exit 事件彻底丢失但进程确已死亡 → 补收尾并兑现
        //   (原实现此处漏了 resolve({type:'exit'}) → echo ok 空等 30s 转 backgrounded 的直接原因)
        setTimeout(() => {
            if (exitInfo) return; // 快路径已收尾, 防重复
            try { process.kill(child.pid, 0); } catch {
                handle.status = 'ok';
                handle.exitCode = null;
                (async () => {
                    await atomicUpdateHandles(stateStore, (h2) => {
                        if (!h2.has(handleId)) return; // 已被 ShellKill 删除, 绝不回刷复活
                        const h2h = h2.get(handleId);
                        h2h.status = 'ok';
                        h2h.exitCode = null;
                    });
                })();
                stopTransientScope(handleId, logPath);
                resolve({ type: 'exit' });
            }
        }, 0);
    });

    // timeout<=0 语义=纯后台托管
    if (timeoutMs <= 0) {
        handle.status = 'backgrounded';
        await stateStore.getMutex(async () => {
            const h2 = stateStore.loadHandles();
            if (!h2.has(handleId)) return;
            const h2h = h2.get(handleId);
            h2h.status = handle.status;
            stateStore.saveHandles(h2);
        });
        const rendered = renderSnapshot(stateStore.getAccumulator(handleId), handleId);
        const details = attachTruncation({ status: 'backgrounded', handle: handleId, pid: child.pid, logPath, cgroupProtection: scopeProtected }, rendered);
        return { output: `[Backgrounded]\nhandle=${handleId}\npid=${child.pid}`, details };
    }

    const winner = await Promise.race([
        exitPromise,
        new Promise((resolve) => setTimeout(() => resolve({ type: 'timeout' }), timeoutMs)),
    ]);

    if (winner.type === 'exit') {
        const { acc, newOffset } = feedAccumulator(stateStore, handleId, logPath, handle.offset ?? 0);
        handle.offset = newOffset;
        acc.finish();
        await acc.closeTempFile();
        const rendered = renderSnapshot(acc, handleId);
        const details = attachTruncation({ status: handle.status, exitCode: handle.exitCode, logPath }, rendered);
        const output = rendered.text || '(no output)';
        return { output, details };
    } else {
        handle.status = 'backgrounded';
        const { acc, newOffset } = feedAccumulator(stateStore, handleId, logPath, handle.offset ?? 0);
        handle.offset = newOffset;
        await stateStore.getMutex(async () => {
            const h2 = stateStore.loadHandles();
            if (!h2.has(handleId)) return;
            const h2h = h2.get(handleId);
            h2h.status = handle.status;
            h2h.offset = handle.offset;
            stateStore.saveHandles(h2);
        });
        const rendered = renderSnapshot(acc, handleId);
        const details = attachTruncation({ status: 'backgrounded', handle: handleId, pid: child.pid, logPath, cgroupProtection: scopeProtected }, rendered);
        const output = `[Timeout ${timeoutMs/1000}s, backgrounded]\nhandle=${handleId}\n[Output so far]\n${rendered.text}`;
        return { output, details };
    }
}

async function shellAwaitExecute(args, ctx = {}, stateStore = null) {
    if (!stateStore) throw new Error('ShellAwait: VCPToolkit.js must pass stateStore.');
    const { handle: handleId, timeout } = args || {};
    const waitMs = timeout !== undefined ? timeout * 1000 : DEFAULT_TIMEOUT_MS;
    const start = Date.now();
    while (true) {
        let result;
        await stateStore.getMutex(async () => {
            const handles = stateStore.loadHandles();
            const handle = handles.get(handleId);
            if (!handle) fail('NOT_FOUND', `Handle ${handleId} not found.`);
            const alive = isProcessAliveWithStart(handle.pid, handle.procStarttime);
            const { acc, newOffset } = feedAccumulator(stateStore, handleId, handle.logPath, handle.offset ?? 0);
            handle.offset = newOffset;
            const rendered = renderSnapshot(acc, handleId);
            if (!alive) {
                acc.finish();
                await acc.closeTempFile();
                handle.status = 'done';
                handles.set(handleId, handle);
                stateStore.saveHandles(handles);
                // [R6 修复] 原实现 details 缺 exitCode → 框架 result.js:116 的
                // `(status==='ok'||'done') && exitCode===0` 永远不成立 →
                // 正常退出的任务被判成 task.state='unknown'（语义错）。
                // 此处补齐 exitCode，使 succeeded / COMMAND_FAILED 两个分支可达。
                const details = attachTruncation({ status: 'done', pid: handle.pid, exitCode: handle.exitCode ?? null, logPath: handle.logPath }, rendered);
                result = { output: `[Finished]\n${rendered.text}`, details };
            } else if (waitMs > 0 && Date.now() - start >= waitMs) {
                handles.set(handleId, handle);
                stateStore.saveHandles(handles);
                const details = attachTruncation({ status: 'still_running', handle: handleId }, rendered);
                result = { output: `[Still running]\n${rendered.text}`, details };
            }
        });
        if (result) return result;
        await new Promise((r) => setTimeout(r, POLL_MS));
    }
}

async function shellKillExecute(args, ctx = {}, stateStore = null) {
    if (!stateStore) throw new Error('ShellKill: VCPToolkit.js must pass stateStore.');
    const { handle: handleId } = args || {};
    const handle = await stateStore.getMutex(async () => {
        const handles = stateStore.loadHandles();
        const h = handles.get(handleId);
        if (!h) fail('NOT_FOUND', `Handle ${handleId} not found.`);
        return h;
    });
    const logPath = handle.logPath;
    // [彻底修复] 复用统一的 StopUnit 封装: 带 5s 硬超时 + 断开回收, 消除内联重复实现
    await stopTransientScope(handleId, logPath);
    killProcessTree(handle.pid);
    untrackDetachedChildPid(handle.pid);
    // [原子性修补] 原子读-改-写: 锁内重读最新磁盘表再删除落盘,
    // 杜绝"持有旧近照回刷"将已删 handle 复活成脏记录。
    await atomicUpdateHandles(stateStore, (handles) => { handles.delete(handleId); });
    return { output: `Killed handle=${handleId}`, details: { status: 'killed' } };
}

module.exports = { shellRunExecute, shellAwaitExecute, shellKillExecute };