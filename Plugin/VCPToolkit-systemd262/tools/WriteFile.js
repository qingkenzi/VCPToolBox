/**
 * VCPToolkit / tools / WriteFile.js
 * 原子化写入文件：自动建父目录；权限不设限。
 *
 * R03（原子发布 + 框架内回读验收）：
 *  - 新建：同目录临时文件(wx,0600) → 写入 → fsync → **link(temp,target)** 创建互斥
 *    （目标已存在则 EEXIST，绝不覆盖）；link 不支持/跨设备 → 失败关闭，禁止退回 copy。
 *  - 覆盖：**rename(temp,target)** 原子替换；保留既有普通权限位与 uid/gid。
 *  - 同一变更队列临界区内完成发布与**回读验收**；mutation 证据固定形态见协议。
 *
 * 语义要点：
 *  - 缺省 `overwrite=false` → 仅新建；`overwrite=true` → 原子全量覆盖（不暗示版本保护）。
 */
const path = require('node:path');
const { resolveToCwd } = require('../Kernel/path-utils.js');
const { withFileMutationQueue } = require('../Kernel/file-mutation-queue.js');
const {
    assertMutationTarget,
    commitFileWithVerification,
} = require('../Kernel/file-evidence.js');
const { fail } = require('../Kernel/errors.js');

async function writeSingleFile(args, ctx = {}) {
    const { path: p, content, overwrite } = args || {};
    if (!p || typeof p !== 'string') fail('INVALID_ARGUMENT', 'WriteFile: "path" (string) is required.');
    if (typeof content !== 'string') fail('INVALID_ARGUMENT', 'WriteFile: "content" (string) is required.');

    const isOverwrite = overwrite === true || overwrite === 'true';
    if (!isOverwrite && overwrite !== false && overwrite !== undefined && overwrite !== 'false') {
        fail('INVALID_ARGUMENT', 'WriteFile: "overwrite" must be a boolean or the strings "true"/"false".');
    }

    const absolutePath = resolveToCwd(p, ctx.cwd);

    return await withFileMutationQueue(absolutePath, async () => {
        // 路径策略：叶子链接/特殊文件拒绝；新建与覆盖都允许目标/父目录缺失（mkdir -p）。
        // 内容按**原始 UTF-8 字节**发布，随后回读**原始字节**校验——
        // WriteFile 允许写 NUL 内容（不走文本拒绝器）。
        // DR-03：传入 signal，使排队取消在取得队列后、建父目录/发布前即被拒绝。
        const { path: target } = await assertMutationTarget(absolutePath, { allowMissing: true, signal: ctx.signal });
        const bytes = Buffer.from(content, 'utf-8');

        const { ok, result } = await commitFileWithVerification({
            target,
            bytes,
            replace: isOverwrite,
            hooks: ctx.hooks || {},
            signal: ctx.signal,
        });
        if (!ok) return result;

        const bytesWritten = bytes.length;
        return {
            protocolVersion: 1,
            status: 'success',
            output: `Successfully wrote ${bytesWritten} bytes to ${target}`,
            data: {
                bytes: bytesWritten,
                path: target,
                overwritten: isOverwrite,
                ...result.data,
            },
            meta: { complete: true },
        };
    });
}

async function writeBatchFiles(files, ctx = {}) {
    if (!Array.isArray(files) || files.length === 0) {
        fail('INVALID_ARGUMENT', 'WriteFile: "files" must be a non-empty array.');
    }
    const completed = [];
    const hashes = {};
    let totalBytes = 0;

    for (let i = 0; i < files.length; i++) {
        const item = files[i];
        let res;
        try {
            res = await writeSingleFile(item, ctx);
        } catch (err) {
            const code = (err && typeof err.code === 'string') ? err.code : 'IO_ERROR';
            const message = (err && typeof err.message === 'string') ? err.message : String(err);
            return {
                protocolVersion: 1,
                status: 'error',
                output: `Batch write stopped at index ${i} (${item?.path || 'unknown'}): ${message}`,
                data: {
                    batch: {
                        total: files.length,
                        succeeded: completed.length,
                        failedAt: i,
                        failedPath: item?.path || null,
                        completed,
                        hashes,
                    },
                },
                error: { code, message, retryable: false },
                meta: { complete: true },
            };
        }

        if (!res || res.status !== 'success') {
            const failedData = (res && res.data && typeof res.data === 'object') ? res.data : {};
            return {
                protocolVersion: 1,
                status: 'error',
                output: (res && typeof res.output === 'string' && res.output)
                    ? res.output
                    : `Batch write stopped at index ${i} (${item.path}).`,
                data: {
                    ...failedData,
                    batch: {
                        total: files.length,
                        succeeded: completed.length,
                        failedAt: i,
                        failedPath: item.path,
                        completed,
                        hashes,
                    },
                },
                error: (res && res.error) ? res.error : { code: 'IO_ERROR', message: 'Batch write item failed.', retryable: false },
                meta: { complete: true },
            };
        }

        const targetPath = res.data.path;
        const hash = res.data.mutation?.observedHash || res.data.postHash || null;
        totalBytes += res.data.bytes;
        completed.push({
            path: targetPath,
            bytes: res.data.bytes,
            overwritten: res.data.overwritten,
            ...(hash ? { hash } : {}),
        });
        if (hash) hashes[targetPath] = hash;
    }

    return {
        protocolVersion: 1,
        status: 'success',
        output: `Successfully wrote ${completed.length} files (${totalBytes} bytes total)`,
        data: {
            batch: true,
            total: completed.length,
            succeeded: completed.length,
            failed: 0,
            totalBytes,
            files: completed,
            hashes,
        },
        meta: { complete: true },
    };
}

async function writeExecute(args, ctx = {}) {
    if (args && Array.isArray(args.files)) {
        return await writeBatchFiles(args.files, ctx);
    }
    return await writeSingleFile(args, ctx);
}
module.exports = { writeExecute };
