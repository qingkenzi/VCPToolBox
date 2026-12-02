/**
 * VCPToolkit / Kernel / state-store.js
 * 显式状态仓 (Single Source of Truth for Stateful Entities)
 * 
 * 1. 持久化双映射: 每次写表同步原子落盘，重启时自动扫描重建，消除孤儿进程。
 * 2. 并发互斥锁: 基于 Promise 链串行化，彻底根除顶层 handleTableMutex 的状态污染。
 * 3. 累加器管理: 替代幽灵的顶层 Map，生命周期受控，防内存泄漏。
 */
const { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, readdirSync, statSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { OutputAccumulator } = require('./output-accumulator.js');

// 物理持久化锚点（支持 systemctl restart 后的状态重建）
const HANDLE_TABLE = join(tmpdir(), 'vcp-toolkit-handles.json');
const DEFAULT_MAX_BYTES = 50 * 1024;
const DEFAULT_MAX_LINES = 2000;

class StateStore {
    constructor() {
        this.accumulators = new Map();
        this.mutex = Promise.resolve();
        this._rehydrate(); // 冷启动自愈
    }

    /**
     * 冷启动自愈：扫描磁盘持久化表，验证 PID 存活，重建内存 Map。
     */
    _rehydrate() {
        this.getMutex(() => {
            const handles = this.loadHandles();
            for (const [id, h] of handles) {
                // 探测进程是否还活着
                try {
                    process.kill(h.pid, 0);
                } catch {
                    handles.delete(id);
                }
            }
            this.saveHandles(handles);
        });
    }

    /**
     * 并发互斥锁：替代旧的 withHandleTableMutex
     */
    getMutex(fn) {
        const prev = this.mutex;
        let release;
        this.mutex = new Promise((r) => { release = r; });
        return prev.then(() => fn()).then(v => { release(); return v; }, e => { release(); throw e; });
    }

    /**
     * 获取/创建指定 handle 的 OutputAccumulator
     */
    getAccumulator(handleId) {
        let acc = this.accumulators.get(handleId);
        if (!acc) {
            acc = new OutputAccumulator({
                maxBytes: DEFAULT_MAX_BYTES,
                maxLines: DEFAULT_MAX_LINES,
                tempFilePrefix: 'vcp-output',
            });
            this.accumulators.set(handleId, acc);
        }
        return acc;
    }

    loadHandles() {
        try {
            if (existsSync(HANDLE_TABLE)) {
                return new Map(Object.entries(JSON.parse(readFileSync(HANDLE_TABLE, 'utf-8'))));
            }
        } catch { /* 坏表重建 */ }
        return new Map();
    }

    saveHandles(map) {
        try {
            const tempPath = `${HANDLE_TABLE}.vcp-tmp`;
            writeFileSync(tempPath, JSON.stringify(Object.fromEntries(map)), 'utf-8');
            renameSync(tempPath, HANDLE_TABLE); // 原子重命名
        } catch (e) {
            console.warn('[VCPToolkit StateStore] 写表失败:', e.message);
        }
    }

    /**
     * [原子性修补] 原子读-改-写 (推荐的唯一写路径):
     *   互斥锁内 重新 load 最新磁盘表 → mutator 原地修改 → 落盘。
     * 彻底杜绝调用方"持有旧近照再 saveHandles 回刷"导致的脏写 /
     * 已被 ShellKill 删除的 handle 被其它写操作复活。
     * mutator(handlesMap) 可同步或返回 Promise, 其返回值原样透出。
     */
    async updateHandles(mutator) {
        return this.getMutex(async () => {
            const handles = this.loadHandles();
            const result = typeof mutator === 'function' ? await mutator(handles) : handles;
            this.saveHandles(handles);
            return result;
        });
    }
}

// 单例：全进程共享唯一状态仓。
// [原子性修补] 用全局符号锚定实例: 即使 require.cache 被反复清除 (Proxy Gateway / 热重载),
// 也始终复用同一 StateStore, 保证互斥锁与持久化表在全进程唯一 ——
// 从根上消除"新旧实例各自持锁、互不知情"导致的脏写与已删 handle 复活。
const GLOBAL_KEY = Symbol.for('vcp.toolkit.stateStore');
if (!global[GLOBAL_KEY]) global[GLOBAL_KEY] = new StateStore();
module.exports = global[GLOBAL_KEY];