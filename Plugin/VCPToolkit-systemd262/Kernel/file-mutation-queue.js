/**
 * VCPToolkit / Kernel / file-mutation-queue.js
 * 同源: pi coding-agent dist/core/tools/file-mutation-queue.js (CJS 移植)
 *
 * 按 realpath 分桶的"同文件串行、异文件并行"变更锁。
 * Write / Edit 共用。realpath 解 symlink 防"同一物理文件两条路径各拿一把锁"。
 *
 * W9（2026-10-05）：旧实现"文件存在时用 realpath、不存在时退回 resolve"——文件缺失期间
 * 若父目录含符号链接，同一物理文件会得到**两个不同键**（链接名 vs 真名），即使后续文件建成、
 * 两键也仍不一致 —— 同一文件两把锁，串行保证失效。
 * 现统一用 path-utils.js 的 realpathNearestExisting（已存在祖先 realpath + 拼回尾部），
 * 无论文件是否存在、无论父目录是否含链接，同一物理文件均得同一键。
 */
const { resolve } = require('node:path');
const { realpathNearestExisting } = require('./path-utils.js');

const fileMutationQueues = new Map();
let registrationQueue = Promise.resolve();

function getMutationQueueKey(filePath) {
    // realpathNearestExisting 为同步解析，不抛错（失败返回 null → 退化到词法 resolve）。
    return realpathNearestExisting(filePath) || resolve(filePath);
}

/**
 * 串行化指向同一文件的变更操作；不同文件并行。
 * @param {string} filePath 目标文件（可相对，按 process.cwd() 解析）
 * @param {() => Promise<any>} fn 临界区
 */
async function withFileMutationQueue(filePath, fn) {
    const registration = registrationQueue.then(() => {
        const key = getMutationQueueKey(filePath);
        const currentQueue = fileMutationQueues.get(key) ?? Promise.resolve();
        let releaseNext;
        const nextQueue = new Promise((resolveQueue) => {
            releaseNext = resolveQueue;
        });
        const chainedQueue = currentQueue.then(() => nextQueue);
        fileMutationQueues.set(key, chainedQueue);
        return { key, currentQueue, chainedQueue, releaseNext };
    });
    registrationQueue = registration.then(() => undefined, () => undefined);
    const { key, currentQueue, chainedQueue, releaseNext } = await registration;
    await currentQueue;
    try {
        return await fn();
    } finally {
        releaseNext();
        if (fileMutationQueues.get(key) === chainedQueue) {
            fileMutationQueues.delete(key);
        }
    }
}

module.exports = { withFileMutationQueue };
