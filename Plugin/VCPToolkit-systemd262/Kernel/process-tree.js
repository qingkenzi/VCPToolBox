/**
 * VCPToolkit / Kernel / process-tree.js
 * 同源: pi coding-agent dist/utils/shell.js (Linux 分支裁剪 + CJS 移植)
 *
 * detached 子进程树管理:spawn 时 detached:true 开新进程组,
 * killProcessTree 用 SIGKILL 打整组(-pid),杀不掉单 pid 时降级打 pid。
 * trackDetachedChildPid 登记仍在跑的后代,父进程收到 SIGHUP/SIGTERM 时清场,
 * 防 systemd 重启 vcptoolbox 后孤儿进程赖着不走。
 */
const { spawn } = require('node:child_process');
const { join } = require('node:path');

const trackedDetachedChildPids = new Set();

function trackDetachedChildPid(pid) {
    trackedDetachedChildPids.add(pid);
}

function untrackDetachedChildPid(pid) {
    trackedDetachedChildPids.delete(pid);
}

function killTrackedDetachedChildren() {
    for (const pid of trackedDetachedChildPids) {
        killProcessTree(pid);
    }
    trackedDetachedChildPids.clear();
}

/** 杀进程及其整棵子树(POSIX)。杀 -pid 组失败则降级杀 pid,都失败=进程已死。 */
function killProcessTree(pid) {
    if (process.platform === 'win32') {
        try {
            const child = spawn(
                join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'),
                ['/F', '/T', '/PID', String(pid)],
                { stdio: 'ignore', detached: true, windowsHide: true }
            );
            child.once('error', () => {});
        } catch { /* taskkill 失败忽略 */ }
        return;
    }
    try {
        process.kill(-pid, 'SIGKILL');
    } catch {
        try {
            process.kill(pid, 'SIGKILL');
        } catch { /* 进程已死 */ }
    }
}

// [原子性修补] 全局符号锚定: 保证孤儿进程追踪集与函数对象在 require.cache 反复清除后依然唯一,
// 否则每次热重载都会产生新的空 Set, 导致 shutdown 的 killTrackedDetachedChildren 失效。
const GLOBAL_KEY = Symbol.for('vcp.toolkit.processTree');
if (!global[GLOBAL_KEY]) {
    global[GLOBAL_KEY] = {
        trackDetachedChildPid,
        untrackDetachedChildPid,
        killTrackedDetachedChildren,
        killProcessTree,
    };
}
module.exports = global[GLOBAL_KEY];
