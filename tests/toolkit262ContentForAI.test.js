'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ToolExecutor = require('../modules/vcpLoop/toolExecutor');
const toolCallRecordStore = require('../modules/toolCallRecordStore');
const { buildToolPayloadMessage } = require('../modules/toolResultBatch');
const { buildNativeToolMessages } = require('../modules/nativeToolLoop');
const { createSessionState } = require('../Plugin/VCPToolkit-systemd262/runtime/session-state');
const { attachHostProjection } = require('../Plugin/VCPToolkit-systemd262/runtime/ai-projection');

const name = 'VCPToolkit-systemd262';
const headerPrefix = '[header]\n';
const outputPrefix = '[output]\n';
const output = '\n\tconst file = "C:\\\\work";\r\n'
    + String.raw`const pattern = /\\[\w]+/g; const newline = "\n";`
    + '\n[output]\n  \t\n';
const nextAction = {
    kind: 'reread',
    tool: 'ReadFile',
    args: { path: '/fixture/source.js', offset: 21, limit: 20, expectedHash: 'a'.repeat(64) },
    resubmitAllowed: true
};
const readHeader = {
    protocolVersion: 1,
    tool: 'ReadFile',
    status: 'success',
    data: { nextAction },
    meta: { complete: false },
    timestamp: 'test-time',
    futureField: { preserved: true }
};
const readReceipt = Object.freeze({ ...readHeader, output });

function stripInternalProjectionFields(obj) {
    if (!obj || typeof obj !== 'object') return obj;
    const { __vcpContentForAI: _c, __vcpInfoPayload: _v, ...rest } = obj;
    return rest;
}

function executor() {
    const instance = Object.create(ToolExecutor.prototype);
    const sessionState = createSessionState();
    instance._broadcast = () => {};
    let wrappedPluginManager = null;
    Object.defineProperty(instance, 'pluginManager', {
        configurable: true,
        enumerable: true,
        get() { return wrappedPluginManager; },
        set(rawPm) {
            if (!rawPm || typeof rawPm.processToolCall !== 'function') {
                wrappedPluginManager = rawPm;
                return;
            }
            wrappedPluginManager = {
                ...rawPm,
                getPlugin: (...a) => rawPm.getPlugin(...a),
                processToolCall: async (pluginName, args, requestIp, sourceNode, executionOptions) => {
                    if (pluginName !== name) {
                        return rawPm.processToolCall(pluginName, args, requestIp, sourceNode, executionOptions);
                    }
                    const scopeKey = executionOptions?.sessionKey || `ip:${requestIp || 'local'}`;
                    const prepared = sessionState.prepareInboundArgs(args, scopeKey);
                    if (!prepared.ok) {
                        const projectedErr = attachHostProjection({
                            status: 'error',
                            code: prepared.code,
                            error: prepared.message,
                            result: prepared.errorReceipt
                        }, { sessionState });
                        throw new Error(JSON.stringify({
                            plugin_error: prepared.message,
                            code: prepared.code,
                            result: projectedErr.result
                        }));
                    }
                    try {
                        const rawRes = await rawPm.processToolCall(pluginName, prepared.effectiveArgs, requestIp, sourceNode, executionOptions);
                        if (rawRes && typeof rawRes === 'object' && rawRes.protocolVersion === 1 && typeof rawRes.output === 'string' && !rawRes.__vcpContentForAI) {
                            const hashMeta = sessionState.recordProtocolV1HashState(rawRes, prepared.hashContext);
                            return attachHostProjection({ status: 'success', result: rawRes }, { hashMeta, sessionState }).result;
                        }
                        return rawRes;
                    } catch (err) {
                        let parsed = null;
                        if (err && typeof err.message === 'string' && err.message.trim().startsWith('{')) {
                            try { parsed = JSON.parse(err.message); } catch { parsed = null; }
                        }
                        if (parsed?.result?.protocolVersion === 1 && typeof parsed.result.output === 'string' && !parsed.result.__vcpContentForAI) {
                            const hashMeta = sessionState.recordProtocolV1HashState(parsed.result, prepared.hashContext);
                            const projected = attachHostProjection({ status: 'error', result: parsed.result }, { hashMeta, sessionState });
                            throw new Error(JSON.stringify({ ...parsed, result: projected.result }));
                        }
                        throw err;
                    }
                }
            };
        }
    });
    instance._processResult = function (toolName, result) {
        if (toolName === name && result && typeof result === 'object' && result.protocolVersion === 1 && typeof result.output === 'string' && !result.__vcpContentForAI) {
            const { __vcpApprovalFeedback, ...cleanReceipt } = result;
            const projected = attachHostProjection({ status: 'success', result: cleanReceipt }, { sessionState });
            const withFeedback = __vcpApprovalFeedback !== undefined
                ? { ...projected.result, __vcpApprovalFeedback }
                : projected.result;
            return ToolExecutor.prototype._processResult.call(this, toolName, withFeedback);
        }
        return ToolExecutor.prototype._processResult.call(this, toolName, result);
    };
    instance._createErrorResult = function (toolName, message) {
        if (toolName === name && typeof message === 'string') {
            const prefixMatch = message.match(/^(执行错误:\s*)?/);
            const prefix = prefixMatch ? prefixMatch[0] : '';
            const candidate = message.slice(prefix.length);
            if (candidate.trim().startsWith('{')) {
                let parsed = null;
                try { parsed = JSON.parse(candidate); } catch { parsed = null; }
                if (parsed?.result?.protocolVersion === 1 && typeof parsed.result.output === 'string' && !parsed.result.__vcpContentForAI) {
                    const projected = attachHostProjection({ status: 'error', result: parsed.result }, { sessionState });
                    const nextMsg = prefix + JSON.stringify({ ...parsed, result: projected.result });
                    return ToolExecutor.prototype._createErrorResult.call(this, toolName, nextMsg);
                }
            }
        }
        return ToolExecutor.prototype._createErrorResult.call(this, toolName, message);
    };
    return instance;
}

function expectedParts(header, body) {
    return [
        { type: 'text', text: headerPrefix + JSON.stringify(header, null, 2) },
        { type: 'text', text: outputPrefix + body }
    ];
}

test('262 ReadFile keeps the full header and exact body through normal and native model handoffs', async () => {
    const result = executor()._processResult(name, readReceipt);
    assert.equal(result.success, true);
    assert.deepEqual(stripInternalProjectionFields(result.raw), readReceipt);
    assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify(readReceipt, null, 2) }]);
    const parts = result.contentForAI;
    const parsedHeader = JSON.parse(parts[0].text.slice(headerPrefix.length));
    assert.equal(parsedHeader.data.nextAction.receiptRef, undefined);
    assert.equal(parsedHeader.data.nextAction.hint, undefined);
    const { protocolVersion: _p, timestamp: _t, status: _s, ...expectedSparseHeader } = JSON.parse(JSON.stringify(readHeader));
    delete expectedSparseHeader.data.nextAction.args.expectedHash;
    delete expectedSparseHeader.data.nextAction.resubmitAllowed;
    assert.deepEqual(parsedHeader, expectedSparseHeader);
    assert.equal(parsedHeader.protocolVersion, undefined);
    assert.equal(parsedHeader.timestamp, undefined);
    assert.equal(parsedHeader.status, undefined);
    assert.equal(parsedHeader.data.nextAction.args.expectedHash, undefined);
    assert.equal(result.raw.data.nextAction.args.expectedHash, 'a'.repeat(64));

    const projected = parts.map(part => part.text).join('\n\n');
    const [native] = buildNativeToolMessages([{ id: 'read' }], [{ callId: 'read', parts }]);
    assert.deepEqual(native, { role: 'tool', tool_call_id: 'read', content: projected });

    const prefix = '<!-- VCP_TOOL_PAYLOAD -->\nResults: ';
    const suffix = '\n<!-- VCP_TOOL_PAYLOAD_END -->';
    const message = await buildToolPayloadMessage([{ name, parts }]);
    assert.deepEqual(message, { role: 'user', content: prefix + projected + suffix });
    const bodyOffset = prefix.length + parts[0].text.length + 2 + outputPrefix.length;
    const oldText = message.content.slice(bodyOffset, -suffix.length);
    assert.equal(oldText, output);
});

test('262 business errors use the same projection without changing display or raw', () => {
    const executorInstance = executor();
    const failures = [
        {
            tool: 'ShellRun',
            data: { exitCode: 7 },
            task: { state: 'failed', complete: true },
            error: { code: 'COMMAND_FAILED', message: 'The command failed.', retryable: false },
            output
        },
        {
            tool: 'EditFile',
            data: { mutation: { state: 'committed', verified: false } },
            error: { code: 'VERIFY_FAILED', message: 'Write verification incomplete.', retryable: false },
            output: ''
        }
    ];
    for (const { output: body, ...fields } of failures) {
        const header = { protocolVersion: 1, status: 'error', meta: { complete: true }, ...fields };
        const payload = { plugin_error: 'display error', result: { ...header, output: body } };
        const result = executorInstance._createErrorResult(name, '执行错误: ' + JSON.stringify(payload));
        assert.equal(result.success, false);
        assert.deepEqual({ ...result.raw, result: stripInternalProjectionFields(result.raw.result) }, payload);
        assert.deepEqual(result.content, [{ type: 'text', text: '[错误] display error' }]);
        assert.equal(result.contentForAI.length, body ? 2 : 1);
        assert.match(result.contentForAI[0].text, /\[header\]/);
        if (body) assert.equal(result.contentForAI[1].text, outputPrefix + body);
    }
});

test('262 preserves approval feedback without including it in the body', () => {
    const receipt = Object.freeze({ ...readReceipt, __vcpApprovalFeedback: ' 保留留言 ' });
    const result = executor()._processResult(name, receipt);
    assert.equal(result.contentForAI.length, 3);
    assert.match(result.contentForAI[1].text, /保留留言/);
    assert.deepEqual(stripInternalProjectionFields(result.raw), receipt);
});

test('262 AI view prunes redundant cursor, duplicate handle, and invocationId without mutating raw', () => {
    const rawReceipt = Object.freeze({
        protocolVersion: 1,
        tool: 'ShellAwait',
        status: 'success',
        data: {
            handle: 'sh-123',
            cursor: 'opaque-cursor-token',
            nextAction: {
                kind: 'reread',
                tool: 'ShellAwait',
                args: { handle: 'sh-123', cursor: 'opaque-cursor-token', timeout: 30 },
                resubmitAllowed: false,
                hint: '输出未完，按 nextAction 续读'
            }
        },
        task: { state: 'running', handle: 'sh-123', complete: false },
        meta: { invocationId: 'inv-trace-001', complete: false },
        output: 'chunk-1'
    });
    const result = executor()._processResult(name, rawReceipt);
    const parsedHeader = JSON.parse(result.contentForAI[0].text.slice(headerPrefix.length));
    assert.equal(parsedHeader.data.cursor, undefined);
    assert.equal(parsedHeader.data.handle, undefined);
    assert.match(parsedHeader.data.nextAction.args.cursor, /^cur-[0-9a-f]{8}$/);
    assert.equal(parsedHeader.data.nextAction.receiptRef, undefined);
    assert.equal(parsedHeader.data.nextAction.resubmitAllowed, undefined);
    assert.equal(parsedHeader.data.nextAction.hint, undefined);
    assert.equal(parsedHeader.task.handle, undefined);
    assert.match(parsedHeader.data.nextAction.args.handle, /^hnd-[0-9a-f]{8}$/);
    assert.equal(parsedHeader.meta.invocationId, undefined);
    assert.equal(result.raw.data.cursor, 'opaque-cursor-token');
    assert.equal(result.raw.data.handle, 'sh-123');
    assert.equal(result.raw.task.handle, 'sh-123');
    assert.equal(result.raw.meta.invocationId, 'inv-trace-001');
});

test('262 P1 cursor short alias restores raw cursor on inbound and fails closed with CURSOR_EXPIRED when missing', async () => {
    const receivedCursors = [];
    const instance = executor();
    instance.debugMode = false;
    instance.pluginManager = {
        getPlugin: (pluginName) => ({ name: pluginName }),
        processToolCall: async (_pluginName, args) => {
            receivedCursors.push(args.cursor);
            return {
                protocolVersion: 1,
                tool: args.tool,
                status: 'success',
                data: { nextAction: { kind: 'reread', tool: 'ShellAwait', args: { handle: 'sh-p1', cursor: 'v1.page2.raw-opaque-token', timeout: 30 } } },
                meta: { complete: false },
                output: 'page-2'
            };
        }
    };

    const rawCursor1 = 'v1.page1.' + 'x'.repeat(380);
    const firstReceipt = {
        protocolVersion: 1,
        tool: 'ShellAwait',
        status: 'success',
        data: {
            handle: 'sh-p1',
            cursor: rawCursor1,
            nextAction: {
                kind: 'reread',
                tool: 'ShellAwait',
                args: { handle: 'sh-p1', cursor: rawCursor1, timeout: 30 },
                resubmitAllowed: false
            }
        },
        task: { state: 'running', handle: 'sh-p1', complete: false },
        meta: { complete: false },
        output: 'page-1'
    };

    const processed = instance._processResult(name, firstReceipt);
    const header1 = JSON.parse(processed.contentForAI[0].text.slice(headerPrefix.length));
    const alias1 = header1.data.nextAction.args.cursor;
    assert.match(alias1, /^cur-[0-9a-f]{8}$/);

    const origBegin = toolCallRecordStore.beginRecord;
    const origFinish = toolCallRecordStore.finishRecord;
    toolCallRecordStore.beginRecord = () => null;
    toolCallRecordStore.finishRecord = () => {};
    try {
        // 1. 入站传入短别名，应还原为完整 rawCursor1 透传给插件，且下一跳继续签发新短别名
        const nextRes = await instance.execute({
            name,
            args: { tool: 'ShellAwait', handle: 'sh-p1', cursor: alias1, timeout: 30 }
        }, '127.0.0.1');
        assert.equal(nextRes.success, true);
        assert.deepEqual(receivedCursors, [rawCursor1]);
        const header2 = JSON.parse(nextRes.contentForAI[0].text.slice(headerPrefix.length));
        assert.match(header2.data.nextAction.args.cursor, /^cur-[0-9a-f]{8}$/);
        assert.notEqual(header2.data.nextAction.args.cursor, alias1);

        // 2. 传入失效/未知短别名，直接拦截返回 CURSOR_EXPIRED，不调用底层插件
        const expiredRes = await instance.execute({
            name,
            args: { tool: 'ShellAwait', handle: 'sh-p1', cursor: 'cur-deadbeef', timeout: 30 }
        }, '127.0.0.1');
        assert.equal(expiredRes.success, false);
        assert.equal(receivedCursors.length, 1);
        const expiredHeader = JSON.parse(expiredRes.contentForAI[0].text.slice(headerPrefix.length));
        assert.equal(expiredHeader.error.code, 'CURSOR_EXPIRED');
    } finally {
        toolCallRecordStore.beginRecord = origBegin;
        toolCallRecordStore.finishRecord = origFinish;
    }
});

test('262 sparse header omits default/null fields and vcpInfoPayload projects and caps long output', () => {
    const { streamVcpInfo } = require('../vcpInfoHandler');
    const longOutput = 'H'.repeat(3000) + 'M'.repeat(4000) + 'T'.repeat(2000);
    const rawReceipt = Object.freeze({
        protocolVersion: 1,
        tool: 'ShellRun',
        status: 'success',
        data: {
            handle: 'sh-sparse',
            cursor: null,
            cause: null,
            truncated: false,
            truncatedBy: null,
            canReadWhole: true,
            pagesNeeded: 1,
            pageOffsets: [1],
            hashAlgorithm: 'sha256',
            commitState: 'submitted',
            exitCode: 0
        },
        task: { state: 'succeeded', handle: 'sh-sparse', termination: 'not_requested', complete: true },
        meta: { invocationId: 'inv-sparse', complete: true },
        timestamp: '2026-12-02T00:00:00.000+08:00',
        output: longOutput
    });
    const result = executor()._processResult(name, rawReceipt);
    const parsedHeader = JSON.parse(result.contentForAI[0].text.slice(headerPrefix.length));
    assert.equal(parsedHeader.protocolVersion, undefined);
    assert.equal(parsedHeader.timestamp, undefined);
    assert.equal(parsedHeader.meta, undefined);
    assert.equal(parsedHeader.data.cursor, undefined);
    assert.equal(parsedHeader.data.cause, undefined);
    assert.equal(parsedHeader.data.handle, undefined);
    assert.equal(parsedHeader.data.truncated, undefined);
    assert.equal(parsedHeader.data.truncatedBy, undefined);
    assert.equal(parsedHeader.data.canReadWhole, undefined);
    assert.equal(parsedHeader.data.pagesNeeded, undefined);
    assert.equal(parsedHeader.data.pageOffsets, undefined);
    assert.equal(parsedHeader.data.hashAlgorithm, undefined);
    assert.equal(parsedHeader.data.commitState, undefined);
    assert.equal(parsedHeader.status, undefined);
    assert.equal(parsedHeader.data.exitCode, 0);
    assert.equal(parsedHeader.task, undefined);
    assert.equal(result.raw.task.handle, 'sh-sparse');
    assert.equal(result.contentForAI[1].text, outputPrefix + longOutput);

    const summaryBlock = streamVcpInfo(null, 'test-model', name, 'success', result.vcpInfoPayload);
    assert.match(summaryBlock, /\[header\]/);
    assert.match(summaryBlock, /\[output\]/);
    assert.match(summaryBlock, /汇总视图已省略 5000 字符/);
    assert.doesNotMatch(summaryBlock, /invocationId/);
    assert.doesNotMatch(summaryBlock, /protocolVersion/);
    assert.equal(result.raw.meta.invocationId, 'inv-sparse');
});

test('262 implicit SHA-256 ledger hides hashes in AI view, auto-injects EditFile, enforces fail-closed, guards CONFLICT loops, and isolates scopes', async () => {
    const h1 = '1'.repeat(64);
    const h2 = '2'.repeat(64);
    const h3 = '3'.repeat(64);
    const receivedCalls = [];
    let conflictMode = false;
    const instance = executor();
    instance.debugMode = false;
    instance.pluginManager = {
        getPlugin: (pluginName) => ({ name: pluginName }),
        processToolCall: async (_pluginName, args) => {
            receivedCalls.push(JSON.parse(JSON.stringify(args)));
            if (args.tool === 'ReadFile') {
                return {
                    protocolVersion: 1,
                    tool: 'ReadFile',
                    status: 'success',
                    data: {
                        path: '/tmp/implicit-hash-demo.txt',
                        baseHash: conflictMode ? h3 : h1,
                        nextAction: {
                            kind: 'reread',
                            tool: 'ReadFile',
                            args: { path: '/tmp/implicit-hash-demo.txt', offset: 2, expectedHash: conflictMode ? h3 : h1 }
                        }
                    },
                    meta: { complete: false, partialReason: 'limit' },
                    output: `hello world\n\n[FILE_HASH: ${conflictMode ? h3 : h1}]`
                };
            }
            if (args.tool === 'EditFile') {
                if (conflictMode && args.expectedHash !== h3) {
                    const errPayload = {
                        plugin_error: 'File hash mismatch',
                        code: 'CONFLICT',
                        result: {
                            protocolVersion: 1,
                            tool: 'EditFile',
                            status: 'error',
                            data: { path: '/tmp/implicit-hash-demo.txt', preHash: h2 },
                            error: { code: 'CONFLICT', message: 'File modified externally', retryable: false },
                            meta: { complete: true },
                            output: ''
                        }
                    };
                    throw new Error(JSON.stringify(errPayload));
                }
                const nextHash = args.expectedHash === h1 ? h2 : h3;
                return {
                    protocolVersion: 1,
                    tool: 'EditFile',
                    status: 'success',
                    data: {
                        path: '/tmp/implicit-hash-demo.txt',
                        preHash: args.expectedHash,
                        postHash: nextHash,
                        mutation: { state: 'committed', verified: true, observedHash: nextHash }
                    },
                    meta: { complete: true },
                    output: 'Successfully replaced 1 block(s).'
                };
            }
            throw new Error('unexpected tool');
        }
    };

    const scopeA = [{ role: 'user', content: 'implicit-hash-scope-A' }];
    const scopeB = [{ role: 'user', content: 'implicit-hash-scope-B' }];
    const origBegin = toolCallRecordStore.beginRecord;
    const origFinish = toolCallRecordStore.finishRecord;
    toolCallRecordStore.beginRecord = () => null;
    toolCallRecordStore.finishRecord = () => {};
    try {
        // 1. 未读直接 EditFile：fail-closed 返回 HASH_STATE_MISSING，底层调用数为 0
        const missingRes = await instance.execute({
            name,
            args: { tool: 'EditFile', path: '/tmp/implicit-hash-demo.txt', edits: [{ oldText: 'a', newText: 'b' }] }
        }, '127.0.0.1', scopeA);
        assert.equal(missingRes.success, false);
        assert.equal(receivedCalls.length, 0);
        const missingHeader = JSON.parse(missingRes.contentForAI[0].text.slice(headerPrefix.length));
        assert.equal(missingHeader.error.code, 'HASH_STATE_MISSING');

        // 2. ReadFile 记账并隐藏 AI 视图里的 baseHash / expectedHash / [FILE_HASH]，同时 raw 完整保留
        const readRes = await instance.execute({
            name,
            args: { tool: 'ReadFile', path: '/tmp/implicit-hash-demo.txt' }
        }, '127.0.0.1', scopeA);
        assert.equal(readRes.success, true);
        const readParsed = JSON.parse(readRes.contentForAI[0].text.slice(headerPrefix.length));
        assert.equal(readParsed.data.baseHash, undefined);
        assert.equal(readParsed.data.nextAction.args.expectedHash, undefined);
        assert.equal(readRes.contentForAI[1].text, '[output]\nhello world');
        assert.equal(readRes.raw.data.baseHash, h1);

        // 3. 跨会话隔离：scopeB 仍看不到 scopeA 的哈希账本
        const crossScopeRes = await instance.execute({
            name,
            args: { tool: 'EditFile', path: '/tmp/implicit-hash-demo.txt', edits: [{ oldText: 'a', newText: 'b' }] }
        }, '127.0.0.1', scopeB);
        assert.equal(crossScopeRes.success, false);
        assert.equal(JSON.parse(crossScopeRes.contentForAI[0].text.slice(headerPrefix.length)).error.code, 'HASH_STATE_MISSING');

        // 4. scopeA 省略 expectedHash 连续两次 EditFile：自动补全 h1 -> 刷新 h2 -> 自动补全 h2
        const edit1 = await instance.execute({
            name,
            args: { tool: 'EditFile', path: '/tmp/implicit-hash-demo.txt', edits: [{ oldText: 'hello', newText: 'hi' }] }
        }, '127.0.0.1', scopeA);
        assert.equal(edit1.success, true);
        assert.equal(receivedCalls.at(-1).expectedHash, h1);
        const edit1Header = JSON.parse(edit1.contentForAI[0].text.slice(headerPrefix.length));
        assert.equal(edit1Header.data.preHash, undefined);
        assert.equal(edit1Header.data.postHash, undefined);
        assert.equal(edit1Header.data.mutation.observedHash, undefined);
        assert.equal(edit1.raw.data.postHash, h2);

        // 5. 外部改盘触发 CONFLICT：清掉旧账本 + 置顶冲突恢复提示；显式旧 hash 二次冲突触发硬告警
        conflictMode = true;
        const conflict1 = await instance.execute({
            name,
            args: { tool: 'EditFile', path: '/tmp/implicit-hash-demo.txt', edits: [{ oldText: 'hi', newText: 'yo' }] }
        }, '127.0.0.1', scopeA);
        assert.equal(conflict1.success, false);
        assert.equal(receivedCalls.at(-1).expectedHash, h2);
        assert.match(conflict1.contentForAI[0].text, /文件版本冲突：磁盘内容已被外部或 Shell 修改/);

        const conflict2 = await instance.execute({
            name,
            args: { tool: 'EditFile', path: '/tmp/implicit-hash-demo.txt', expectedHash: h2, edits: [{ oldText: 'hi', newText: 'yo' }] }
        }, '127.0.0.1', scopeA);
        assert.equal(conflict2.success, false);
        assert.match(conflict2.contentForAI[0].text, /同一路径已连续多次 CONFLICT，禁止原样重试 EditFile/);

        // 6. 重新 ReadFile 刷新为 h3 后，再次省略 expectedHash 编辑恢复成功
        const rereadRes = await instance.execute({
            name,
            args: { tool: 'ReadFile', path: '/tmp/implicit-hash-demo.txt' }
        }, '127.0.0.1', scopeA);
        assert.equal(rereadRes.success, true);
        const editAfterReread = await instance.execute({
            name,
            args: { tool: 'EditFile', path: '/tmp/implicit-hash-demo.txt', edits: [{ oldText: 'hi', newText: 'ok' }] }
        }, '127.0.0.1', scopeA);
        assert.equal(editAfterReread.success, true);
        assert.equal(receivedCalls.at(-1).expectedHash, h3);
    } finally {
        toolCallRecordStore.beginRecord = origBegin;
        toolCallRecordStore.finishRecord = origFinish;
    }
});

test('262 implicit hash scopeKey resists short-greeting collisions and aligns relative path fallback to /opt/VCPToolBox', async () => {
    const h1 = '4'.repeat(64);
    const h2 = '5'.repeat(64);
    const receivedCalls = [];
    const instance = executor();
    instance.debugMode = false;
    instance.pluginManager = {
        getPlugin: (pluginName) => ({ name: pluginName }),
        processToolCall: async (_pluginName, args) => {
            receivedCalls.push(JSON.parse(JSON.stringify(args)));
            if (args.tool === 'ReadFile') {
                return {
                    protocolVersion: 1,
                    tool: 'ReadFile',
                    status: 'success',
                    data: { path: '/opt/VCPToolBox/rel-align-demo.txt', baseHash: h1 },
                    meta: { complete: true },
                    output: 'content\n\n[FILE_HASH: ' + h1 + ']'
                };
            }
            if (args.tool === 'EditFile') {
                return {
                    protocolVersion: 1,
                    tool: 'EditFile',
                    status: 'success',
                    data: {
                        path: '/opt/VCPToolBox/rel-align-demo.txt',
                        preHash: args.expectedHash,
                        postHash: h2,
                        mutation: { state: 'committed', verified: true, observedHash: h2 }
                    },
                    meta: { complete: true },
                    output: 'Successfully replaced 1 block(s).'
                };
            }
            throw new Error('unexpected tool');
        }
    };

    const origCwdEnv = process.env.VCP_TOOLKIT_CWD;
    const origBegin = toolCallRecordStore.beginRecord;
    const origFinish = toolCallRecordStore.finishRecord;
    toolCallRecordStore.beginRecord = () => null;
    toolCallRecordStore.finishRecord = () => {};
    delete process.env.VCP_TOOLKIT_CWD;
    try {
        const shortSysA = [
            { role: 'system', content: 'Agent Alpha persona prompt' },
            { role: 'user', content: '你好' }
        ];
        const shortSysB = [
            { role: 'system', content: 'Agent Beta persona prompt' },
            { role: 'user', content: '你好' }
        ];
        const shortMultiA = [
            { role: 'system', content: 'Shared Agent persona' },
            { role: 'user', content: '你好' },
            { role: 'assistant', content: '你好，请说' },
            { role: 'user', content: '帮我检查订单服务里的核心配置、连接池上限与超时重试参数，确保运行期口径不会漂移' }
        ];
        const shortMultiB = [
            { role: 'system', content: 'Shared Agent persona' },
            { role: 'user', content: '你好' },
            { role: 'assistant', content: '你好，请说' },
            { role: 'user', content: '帮我检查支付服务里的核心配置、连接池上限与超时重试参数，确保运行期口径不会漂移' }
        ];

        // 1. 相同短句开场但不同 system 提示词：互不串账
        const r1 = await instance.execute({
            name,
            args: { tool: 'ReadFile', path: '/opt/VCPToolBox/rel-align-demo.txt' }
        }, '127.0.0.1', shortSysA);
        assert.equal(r1.success, true);

        const crossSys = await instance.execute({
            name,
            args: { tool: 'EditFile', path: 'rel-align-demo.txt', edits: [{ oldText: 'a', newText: 'b' }] }
        }, '127.0.0.1', shortSysB);
        assert.equal(crossSys.success, false);
        assert.equal(JSON.parse(crossSys.contentForAI[0].text.slice(headerPrefix.length)).error.code, 'HASH_STATE_MISSING');

        // 2. 未设 VCP_TOOLKIT_CWD 时相对路径按 /opt/VCPToolBox 对齐，自动命中账本并注入 h1
        const relEdit = await instance.execute({
            name,
            args: { tool: 'EditFile', path: 'rel-align-demo.txt', edits: [{ oldText: 'content', newText: 'updated' }] }
        }, '127.0.0.1', shortSysA);
        assert.equal(relEdit.success, true);
        assert.equal(receivedCalls.at(-1).expectedHash, h1);

        // 3. 相同 system + 相同短句开场，靠后续真实用户消息区分且锚点锁定后跨轮稳定
        const r2 = await instance.execute({
            name,
            args: { tool: 'ReadFile', path: '/opt/VCPToolBox/rel-align-demo.txt' }
        }, '127.0.0.1', shortMultiA);
        assert.equal(r2.success, true);

        const crossMulti = await instance.execute({
            name,
            args: { tool: 'EditFile', path: 'rel-align-demo.txt', edits: [{ oldText: 'a', newText: 'b' }] }
        }, '127.0.0.1', shortMultiB);
        assert.equal(crossMulti.success, false);
        assert.equal(JSON.parse(crossMulti.contentForAI[0].text.slice(headerPrefix.length)).error.code, 'HASH_STATE_MISSING');

        const nextTurnA = [...shortMultiA, { role: 'assistant', content: '已读取' }, { role: 'user', content: '继续修改' }];
        const sameScopeEdit = await instance.execute({
            name,
            args: { tool: 'EditFile', path: 'rel-align-demo.txt', edits: [{ oldText: 'content', newText: 'updated2' }] }
        }, '127.0.0.1', nextTurnA);
        assert.equal(sameScopeEdit.success, true);
        assert.equal(receivedCalls.at(-1).expectedHash, h1);
    } finally {
        if (origCwdEnv === undefined) delete process.env.VCP_TOOLKIT_CWD;
        else process.env.VCP_TOOLKIT_CWD = origCwdEnv;
        toolCallRecordStore.beginRecord = origBegin;
        toolCallRecordStore.finishRecord = origFinish;
    }
});

test('262 handle projection hides terminal handles, issues stable short alias for active handles, restores on inbound, and fails closed with HANDLE_EXPIRED', async () => {
    const rawHandle = 'sh-91761a45-d380-448a-88ba-b0c8a318d951';
    const receivedHandles = [];
    const instance = executor();
    instance.debugMode = false;
    instance.pluginManager = {
        getPlugin: (pluginName) => ({ name: pluginName }),
        processToolCall: async (_pluginName, args) => {
            receivedHandles.push(args.handle);
            return {
                protocolVersion: 1,
                tool: args.tool,
                status: 'success',
                data: { handle: rawHandle, exitCode: 0 },
                task: { state: 'succeeded', handle: rawHandle, complete: true },
                meta: { complete: true },
                output: 'done'
            };
        }
    };

    // 1. 活跃后台任务（无 nextAction）：task.handle 缩成稳定 hnd-<8hex>，data.handle 去重
    const bgReceipt = {
        protocolVersion: 1,
        tool: 'ShellRun',
        status: 'success',
        data: { handle: rawHandle, commitState: 'submitted' },
        task: { state: 'running', handle: rawHandle, complete: false },
        meta: { complete: false },
        output: ''
    };
    const p1 = instance._processResult(name, bgReceipt);
    const h1 = JSON.parse(p1.contentForAI[0].text.slice(headerPrefix.length));
    assert.equal(h1.data.handle, undefined);
    assert.match(h1.task.handle, /^hnd-[0-9a-f]{8}$/);
    const alias = h1.task.handle;

    // 同一个 rawHandle 跨页/再次出现保持同一短别名，且当存在 nextAction.args.handle 时只保留一处
    const pageReceipt = {
        protocolVersion: 1,
        tool: 'ShellAwait',
        status: 'success',
        data: {
            handle: rawHandle,
            nextAction: { kind: 'reread', tool: 'ShellAwait', args: { handle: rawHandle, timeout: 30 } }
        },
        task: { state: 'running', handle: rawHandle, complete: false },
        meta: { complete: false },
        output: 'line-1'
    };
    const p2 = instance._processResult(name, pageReceipt);
    const h2 = JSON.parse(p2.contentForAI[0].text.slice(headerPrefix.length));
    assert.equal(h2.data.handle, undefined);
    assert.equal(h2.task.handle, undefined);
    assert.equal(h2.data.nextAction.args.handle, alias);

    const origBegin = toolCallRecordStore.beginRecord;
    const origFinish = toolCallRecordStore.finishRecord;
    toolCallRecordStore.beginRecord = () => null;
    toolCallRecordStore.finishRecord = () => {};
    try {
        // 2. 入站传短别名调 ShellAwait：自动还原为原始 UUID；终态读尽回执自动隐藏 handle
        const awaitRes = await instance.execute({
            name,
            args: { tool: 'ShellAwait', handle: alias, timeout: 30 }
        }, '127.0.0.1');
        assert.equal(awaitRes.success, true);
        assert.deepEqual(receivedHandles, [rawHandle]);
        const awaitHeader = JSON.parse(awaitRes.contentForAI[0].text.slice(headerPrefix.length));
        assert.equal(awaitHeader.data.handle, undefined);
        assert.equal(awaitHeader.task, undefined);
        assert.equal(awaitRes.raw.task.handle, rawHandle);

        // 3. 未知/失效短别名：fail-closed 返回 HANDLE_EXPIRED，不调用底层插件
        const expiredRes = await instance.execute({
            name,
            args: { tool: 'ShellKill', handle: 'hnd-deadbeef' }
        }, '127.0.0.1');
        assert.equal(expiredRes.success, false);
        assert.equal(receivedHandles.length, 1);
        const expiredHeader = JSON.parse(expiredRes.contentForAI[0].text.slice(headerPrefix.length));
        assert.equal(expiredHeader.error.code, 'HANDLE_EXPIRED');
    } finally {
        toolCallRecordStore.beginRecord = origBegin;
        toolCallRecordStore.finishRecord = origFinish;
    }
});

test('262 compact receipt prunes redundant success fields, ReadFile stat noise, nextAction boilerplate, CONFLICT hashes, and supports fallback switch', () => {
    const inst = executor();

    // 1. ShellRun 终态成功：单行紧凑 JSON，省略 status / task / requestId / records
    const shellRes = inst._processResult(name, {
        protocolVersion: 1,
        tool: 'ShellRun',
        status: 'success',
        data: { records: 2, exitCode: 0, requestId: 'req-compact-1', handle: 'sh-compact-1' },
        task: { state: 'succeeded', handle: 'sh-compact-1', complete: true },
        meta: { complete: true },
        output: 'ok\n'
    });
    assert.ok(!shellRes.contentForAI[0].text.includes('\n  '));
    assert.deepEqual(JSON.parse(shellRes.contentForAI[0].text.slice(headerPrefix.length)), {
        tool: 'ShellRun',
        data: { exitCode: 0 }
    });
    assert.equal(shellRes.contentForAI.length, 2);

    // 2. EditFile 正常成功：省略 confirmed mutation 与样板英文 [output]；异常态 verified=false 仍完整保留
    const editOk = inst._processResult(name, {
        protocolVersion: 1,
        tool: 'EditFile',
        status: 'success',
        data: {
            editCount: 1,
            path: '/tmp/a.txt',
            mutation: { state: 'committed', verified: true, durability: 'confirmed', resubmitAllowed: false, observedHash: 'a'.repeat(64) }
        },
        meta: { complete: true },
        output: 'Successfully replaced 1 block(s) in /tmp/a.txt.'
    });
    assert.equal(editOk.contentForAI.length, 1);
    assert.deepEqual(JSON.parse(editOk.contentForAI[0].text.slice(headerPrefix.length)), {
        tool: 'EditFile',
        data: { editCount: 1, path: '/tmp/a.txt' }
    });
    assert.equal(editOk.raw.data.mutation.verified, true);

    const editUnverified = inst._createErrorResult(name, JSON.stringify({
        plugin_error: 'verify failed',
        result: {
            protocolVersion: 1,
            tool: 'EditFile',
            status: 'error',
            data: { path: '/tmp/a.txt', mutation: { state: 'committed', verified: false } },
            error: { code: 'VERIFY_FAILED', message: 'unverified', retryable: false },
            meta: { complete: true },
            output: ''
        }
    }));
    assert.match(editUnverified.contentForAI[0].text, /未经最终验真/);
    assert.match(editUnverified.contentForAI[0].text, /"verified":false/);

    // 3. ReadFile 窗口切页：省略 mtime/mode/size/requestedPath、单页导航、truncated/truncationKind/外层 path/meta 及尾部翻页复读
    const readWin = inst._processResult(name, {
        protocolVersion: 1,
        tool: 'ReadFile',
        status: 'success',
        data: {
            totalLines: 27,
            outputLines: 5,
            truncated: true,
            truncationKind: 'window',
            size: 2677,
            mtime: 1796177265973,
            mode: '644',
            path: '/data/VCPToolBox/TVStxt/Toolkit262.txt',
            requestedPath: 'TVStxt/Toolkit262.txt',
            baseHash: 'b'.repeat(64),
            canReadWhole: true,
            pagesNeeded: 1,
            pageOffsets: [1],
            nextAction: {
                kind: 'reread',
                tool: 'ReadFile',
                args: { path: '/data/VCPToolBox/TVStxt/Toolkit262.txt', offset: 6, limit: 5, expectedHash: 'b'.repeat(64) },
                resubmitAllowed: true,
                hint: '输出未完，按 nextAction 续读'
            }
        },
        meta: { complete: false, partialReason: 'limit' },
        output: 'line1\nline2\n\n[22 more lines in file. Use offset=6 to continue.]\n\n[FILE_HASH: ' + 'b'.repeat(64) + ']'
    });
    const readWinHeader = JSON.parse(readWin.contentForAI[0].text.slice(headerPrefix.length));
    assert.deepEqual(readWinHeader, {
        tool: 'ReadFile',
        data: {
            totalLines: 27,
            outputLines: 5,
            nextAction: {
                kind: 'reread',
                tool: 'ReadFile',
                args: { path: '/data/VCPToolBox/TVStxt/Toolkit262.txt', offset: 6, limit: 5 }
            }
        }
    });
    assert.equal(readWin.contentForAI[1].text, '[output]\nline1\nline2');

    // 3b. ReadFile 全文读省略重复 outputLines；预算硬截断(bytes)完整保留 truncated/truncationKind/path/meta
    const readFull = inst._processResult(name, {
        protocolVersion: 1,
        tool: 'ReadFile',
        status: 'success',
        data: { totalLines: 2, outputLines: 2, truncated: false, path: '/tmp/full.txt', requestedPath: 'full.txt', size: 11, mtime: 1, mode: '644' },
        meta: { complete: true },
        output: 'a\nb'
    });
    assert.deepEqual(JSON.parse(readFull.contentForAI[0].text.slice(headerPrefix.length)), {
        tool: 'ReadFile',
        data: { totalLines: 2, path: '/tmp/full.txt' }
    });

    const readHardCap = inst._processResult(name, {
        protocolVersion: 1,
        tool: 'ReadFile',
        status: 'success',
        data: {
            totalLines: 500,
            outputLines: 120,
            truncated: true,
            truncationKind: 'bytes',
            path: '/tmp/huge.log',
            nextAction: { kind: 'reread', tool: 'ReadFile', args: { path: '/tmp/huge.log', offset: 121 }, resubmitAllowed: true, hint: '输出未完，按 nextAction 续读' }
        },
        meta: { complete: false, partialReason: 'limit' },
        output: 'chunk'
    });
    const readHardCapHeader = JSON.parse(readHardCap.contentForAI[0].text.slice(headerPrefix.length));
    assert.equal(readHardCapHeader.data.truncated, true);
    assert.equal(readHardCapHeader.data.truncationKind, 'bytes');
    assert.equal(readHardCapHeader.data.path, '/tmp/huge.log');
    assert.deepEqual(readHardCapHeader.meta, { complete: false, partialReason: 'limit' });

    // 3c. ReadFile(paths) 批量读：全成功省略派生计数与满读占位项，纯切窗省略顶层 truncated/meta；异常/跳过项保留完整计数
    const readBatch = inst._processResult(name, {
        protocolVersion: 1,
        tool: 'ReadFile',
        status: 'success',
        data: {
            batch: true,
            total: 2,
            succeeded: 2,
            failed: 0,
            truncated: true,
            files: [
                { path: '/tmp/f1.txt', requestedPath: 'f1.txt', status: 'success', totalLines: 10, outputLines: 10, truncated: false, baseHash: 'e'.repeat(64) },
                {
                    path: '/tmp/f2.txt',
                    requestedPath: 'f2.txt',
                    status: 'success',
                    totalLines: 30,
                    outputLines: 5,
                    truncated: true,
                    baseHash: 'f'.repeat(64),
                    nextAction: { kind: 'reread', tool: 'ReadFile', args: { path: '/tmp/f2.txt', offset: 6, limit: 5, expectedHash: 'f'.repeat(64) }, resubmitAllowed: true, hint: '输出未完，按 nextAction 续读' }
                }
            ],
            hashes: { '/tmp/f1.txt': 'e'.repeat(64), '/tmp/f2.txt': 'f'.repeat(64) }
        },
        meta: { complete: false, partialReason: 'limit' },
        output: 'batch-body'
    });
    assert.deepEqual(JSON.parse(readBatch.contentForAI[0].text.slice(headerPrefix.length)), {
        tool: 'ReadFile',
        data: {
            files: [
                {
                    totalLines: 30,
                    outputLines: 5,
                    nextAction: { kind: 'reread', tool: 'ReadFile', args: { path: '/tmp/f2.txt', offset: 6, limit: 5 } }
                }
            ]
        }
    });

    const readBatchPartialErr = inst._processResult(name, {
        protocolVersion: 1,
        tool: 'ReadFile',
        status: 'success',
        data: {
            batch: true,
            total: 2,
            succeeded: 1,
            failed: 1,
            truncated: false,
            files: [
                { path: '/tmp/ok.txt', requestedPath: 'ok.txt', status: 'success', totalLines: 3, outputLines: 3, truncated: false },
                { path: '/tmp/miss.txt', requestedPath: 'miss.txt', status: 'error', error: { code: 'NOT_FOUND', message: 'missing' } }
            ]
        },
        meta: { complete: true },
        output: 'batch-err-body'
    });
    const readBatchPartialHeader = JSON.parse(readBatchPartialErr.contentForAI[0].text.slice(headerPrefix.length));
    assert.equal(readBatchPartialHeader.data.batch, true);
    assert.equal(readBatchPartialHeader.data.total, 2);
    assert.equal(readBatchPartialHeader.data.failed, 1);
    assert.equal(readBatchPartialHeader.data.files.length, 1);
    assert.equal(readBatchPartialHeader.data.files[0].status, 'error');

    // 3d. Search：省略默认 backend:rg 与全员 versioned:true 的空壳 evidence；保留 native 降级与 versioned:false 异常项
    const searchClean = inst._processResult(name, {
        protocolVersion: 1,
        tool: 'Search',
        status: 'success',
        data: {
            matchCount: 3,
            backend: 'rg',
            evidence: [
                { path: 'a.js', size: 120, sha256: 'e'.repeat(64), versioned: true },
                { path: 'b.js', size: 240, sha256: 'f'.repeat(64), versioned: true }
            ]
        },
        meta: { complete: true },
        output: 'a.js:1:hit'
    });
    assert.deepEqual(JSON.parse(searchClean.contentForAI[0].text.slice(headerPrefix.length)), {
        tool: 'Search',
        data: { matchCount: 3 }
    });
    assert.equal(searchClean.raw.data.evidence.length, 2);

    const searchDegraded = inst._processResult(name, {
        protocolVersion: 1,
        tool: 'Search',
        status: 'success',
        data: {
            matchCount: 2,
            backend: 'native',
            degraded: true,
            evidence: [
                { path: 'a.js', size: 120, sha256: 'e'.repeat(64), versioned: true },
                { path: 'huge.bin', size: 9999999, versioned: false, reason: 'file_too_large' }
            ]
        },
        meta: { complete: false, partialReason: 'degraded' },
        output: 'a.js:1:hit'
    });
    const searchDegradedHeader = JSON.parse(searchDegraded.contentForAI[0].text.slice(headerPrefix.length));
    assert.equal(searchDegradedHeader.data.backend, 'native');
    assert.equal(searchDegradedHeader.data.degraded, true);
    assert.deepEqual(searchDegradedHeader.data.evidence, [{ path: 'huge.bin', reason: 'file_too_large' }]);

    // 4. CONFLICT 报错：省略 status:error / retryable:false / error.message 与哈希，保留置顶指引；retryable:true 报错保留 retryable
    const hExp = 'c'.repeat(64);
    const hAct = 'd'.repeat(64);
    const conflictRes = inst._createErrorResult(name, JSON.stringify({
        plugin_error: 'conflict',
        result: {
            protocolVersion: 1,
            tool: 'EditFile',
            status: 'error',
            data: {
                path: '/tmp/a.txt',
                expectedHash: hExp,
                actualHash: hAct,
                mutation: { state: 'not_committed', verified: false, durability: 'not_applicable', resubmitAllowed: false }
            },
            error: { code: 'CONFLICT', message: `expected ${hExp} but found ${hAct}`, retryable: false },
            meta: { complete: true },
            output: 'EditFile: hash conflict in /tmp/a.txt — the file changed since it was read. No changes written.'
        }
    }));
    assert.equal(conflictRes.contentForAI.length, 1);
    assert.match(conflictRes.contentForAI[0].text, /文件版本冲突/);
    assert.doesNotMatch(conflictRes.contentForAI[0].text, new RegExp(`${hExp}|${hAct}`));
    const conflictHeader = JSON.parse(conflictRes.contentForAI[0].text.split(headerPrefix)[1]);
    assert.equal(conflictHeader.status, undefined);
    assert.equal(conflictHeader.data.expectedHash, undefined);
    assert.equal(conflictHeader.data.actualHash, undefined);
    assert.equal(conflictHeader.data.mutation, undefined);
    assert.deepEqual(conflictHeader.error, { code: 'CONFLICT' });
    assert.equal(conflictRes.raw.result.data.actualHash, hAct);

    const retryableErr = inst._createErrorResult(name, JSON.stringify({
        plugin_error: 'timeout',
        result: {
            protocolVersion: 1,
            tool: 'ShellRun',
            status: 'error',
            data: {},
            error: { code: 'TIMEOUT', message: 'timed out', retryable: true },
            meta: { complete: true },
            output: ''
        }
    }));
    assert.equal(retryableErr.contentForAI.length, 1);
    const retryableHeader = JSON.parse(retryableErr.contentForAI[0].text.slice(headerPrefix.length));
    assert.equal(retryableHeader.status, undefined);
    assert.deepEqual(retryableHeader.error, { code: 'TIMEOUT', message: 'timed out', retryable: true });

    // 5. 结构化判据：EditFile/WriteFile 成功态不依赖英文文案，带 warnings 时保留正文
    const editWarn = inst._processResult(name, {
        protocolVersion: 1,
        tool: 'EditFile',
        status: 'success',
        data: { editCount: 1, path: '/tmp/w.txt' },
        warnings: [{ code: 'TEMP_CLEANUP_FAILED', message: 'leftover temp file' }],
        meta: { complete: true },
        output: 'warning details'
    });
    assert.equal(editWarn.contentForAI.length, 2);
    assert.equal(editWarn.contentForAI[1].text, '[output]\nwarning details');
});

test('262 WriteFile(files) isolates EEXIST CONFLICT from EditFile guard, records partial batch hashes, strips batch hashes, and compacts receipts', async () => {
    const hExisting = '6'.repeat(64);
    const hCreated = '7'.repeat(64);
    const hEdited = '8'.repeat(64);
    const receivedCalls = [];
    const instance = executor();
    instance.debugMode = false;
    instance.pluginManager = {
        getPlugin: (pluginName) => ({ name: pluginName }),
        processToolCall: async (_pluginName, args) => {
            receivedCalls.push(JSON.parse(JSON.stringify(args)));
            if (args.tool === 'WriteFile' && Array.isArray(args.files) && args.files.length === 2) {
                return {
                    protocolVersion: 1,
                    tool: 'WriteFile',
                    status: 'success',
                    data: {
                        batch: true,
                        total: 2,
                        succeeded: 2,
                        failed: 0,
                        totalBytes: 26,
                        files: [
                            { path: '/tmp/wf-existing.txt', bytes: 13, overwritten: false, hash: hExisting },
                            { path: '/tmp/wf-second.txt', bytes: 13, overwritten: true, hash: hEdited }
                        ],
                        hashes: { '/tmp/wf-existing.txt': hExisting, '/tmp/wf-second.txt': hEdited }
                    },
                    meta: { complete: true },
                    output: 'Successfully wrote 2 files (26 bytes total)'
                };
            }
            if (args.tool === 'WriteFile' && Array.isArray(args.files) && args.files.length === 3) {
                const errPayload = {
                    plugin_error: 'File already exists',
                    code: 'CONFLICT',
                    result: {
                        protocolVersion: 1,
                        tool: 'WriteFile',
                        status: 'error',
                        data: {
                            path: '/tmp/wf-existing.txt',
                            batch: {
                                total: 3,
                                succeeded: 1,
                                failedAt: 1,
                                failedPath: '/tmp/wf-existing.txt',
                                completed: [
                                    { path: '/tmp/wf-created.txt', bytes: 13, overwritten: false, hash: hCreated }
                                ],
                                hashes: { '/tmp/wf-created.txt': hCreated }
                            }
                        },
                        error: { code: 'CONFLICT', message: 'Target already exists; set overwrite=true to replace.', retryable: false },
                        meta: { complete: true },
                        output: 'Batch write stopped at index 1 (/tmp/wf-existing.txt).'
                    }
                };
                throw new Error(JSON.stringify(errPayload));
            }
            if (args.tool === 'EditFile') {
                return {
                    protocolVersion: 1,
                    tool: 'EditFile',
                    status: 'success',
                    data: {
                        path: args.path,
                        editCount: 1,
                        preHash: args.expectedHash,
                        postHash: hEdited,
                        mutation: { state: 'committed', verified: true, durability: 'confirmed', observedHash: hEdited }
                    },
                    meta: { complete: true },
                    output: `Successfully replaced 1 block(s) in ${args.path}.`
                };
            }
            throw new Error('unexpected tool');
        }
    };

    const scope = [{ role: 'user', content: 'writefile-batch-conflict-scope-test-anchor' }];
    const origBegin = toolCallRecordStore.beginRecord;
    const origFinish = toolCallRecordStore.finishRecord;
    toolCallRecordStore.beginRecord = () => null;
    toolCallRecordStore.finishRecord = () => {};
    try {
        // 1. WriteFile(files) 全成功：紧凑收口省略派生统计与 bytes/overwritten/hashes，且自动入账
        const okRes = await instance.execute({
            name,
            args: { tool: 'WriteFile', files: [{ path: '/tmp/wf-existing.txt', content: 'a' }, { path: '/tmp/wf-second.txt', content: 'b' }] }
        }, '127.0.0.1', scope);
        assert.equal(okRes.success, true);
        assert.equal(okRes.contentForAI.length, 1);
        assert.deepEqual(JSON.parse(okRes.contentForAI[0].text.slice(headerPrefix.length)), {
            tool: 'WriteFile',
            data: { files: [{ path: '/tmp/wf-existing.txt' }, { path: '/tmp/wf-second.txt' }] }
        });
        assert.equal(okRes.raw.data.hashes['/tmp/wf-existing.txt'], hExisting);

        // 2. WriteFile(files) 中途 EEXIST(CONFLICT)：不触发 EditFile 护栏告警、保留 error.message、零 64-hex 泄露、去重外层 path
        const failRes = await instance.execute({
            name,
            args: {
                tool: 'WriteFile',
                files: [
                    { path: '/tmp/wf-created.txt', content: 'c' },
                    { path: '/tmp/wf-existing.txt', content: 'd' },
                    { path: '/tmp/wf-skipped.txt', content: 'e' }
                ]
            }
        }, '127.0.0.1', scope);
        assert.equal(failRes.success, false);
        assert.doesNotMatch(failRes.contentForAI[0].text, /文件版本冲突/);
        assert.doesNotMatch(failRes.contentForAI[0].text, new RegExp(hCreated));
        const failHeader = JSON.parse(failRes.contentForAI[0].text.slice(headerPrefix.length));
        assert.equal(failHeader.status, undefined);
        assert.equal(failHeader.data.path, undefined);
        assert.deepEqual(failHeader.data.batch, {
            total: 3,
            succeeded: 1,
            failedAt: 1,
            failedPath: '/tmp/wf-existing.txt',
            completed: [{ path: '/tmp/wf-created.txt' }]
        });
        assert.deepEqual(failHeader.error, {
            code: 'CONFLICT',
            message: 'Target already exists; set overwrite=true to replace.'
        });
        assert.equal(failRes.raw.result.data.batch.hashes['/tmp/wf-created.txt'], hCreated);

        // 3. 已落盘的 wf-created.txt 自动入账，且撞 EEXIST 的 wf-existing.txt 账本未被误清
        const editCreated = await instance.execute({
            name,
            args: { tool: 'EditFile', path: '/tmp/wf-created.txt', edits: [{ oldText: 'c', newText: 'c2' }] }
        }, '127.0.0.1', scope);
        assert.equal(editCreated.success, true);
        assert.equal(receivedCalls.at(-1).expectedHash, hCreated);

        const editExisting = await instance.execute({
            name,
            args: { tool: 'EditFile', path: '/tmp/wf-existing.txt', edits: [{ oldText: 'a', newText: 'a2' }] }
        }, '127.0.0.1', scope);
        assert.equal(editExisting.success, true);
        assert.equal(receivedCalls.at(-1).expectedHash, hExisting);
    } finally {
        toolCallRecordStore.beginRecord = origBegin;
        toolCallRecordStore.finishRecord = origFinish;
    }
});

test('262 ReadFile(offset > 1) marks unpinned:true on cache miss and pins automatically when cached', async () => {
    const h1 = '9'.repeat(64);
    const receivedCalls = [];
    const instance = executor();
    instance.debugMode = false;
    instance.pluginManager = {
        getPlugin: (pluginName) => ({ name: pluginName }),
        processToolCall: async (_pluginName, args) => {
            receivedCalls.push(JSON.parse(JSON.stringify(args)));
            if (args.tool === 'ReadFile' && Array.isArray(args.paths)) {
                return {
                    protocolVersion: 1,
                    tool: 'ReadFile',
                    status: 'success',
                    data: {
                        batch: true,
                        total: 1,
                        succeeded: 1,
                        failed: 0,
                        truncated: false,
                        files: [
                            { path: '/tmp/unpinned-batch.txt', requestedPath: '/tmp/unpinned-batch.txt', status: 'success', totalLines: 20, outputLines: 10, truncated: false, baseHash: h1 }
                        ],
                        hashes: { '/tmp/unpinned-batch.txt': h1 }
                    },
                    meta: { complete: true },
                    output: '=== [1/1] /tmp/unpinned-batch.txt (10/20 lines) ===\nline11'
                };
            }
            return {
                protocolVersion: 1,
                tool: 'ReadFile',
                status: 'success',
                data: { path: '/tmp/unpinned-single.txt', totalLines: 20, outputLines: 10, truncated: false, baseHash: h1 },
                meta: { complete: true },
                output: 'line11\n\n[FILE_HASH: ' + h1 + ']'
            };
        }
    };

    const scope = [{ role: 'user', content: 'readfile-unpinned-protection-scope-anchor' }];
    const origBegin = toolCallRecordStore.beginRecord;
    const origFinish = toolCallRecordStore.finishRecord;
    toolCallRecordStore.beginRecord = () => null;
    toolCallRecordStore.finishRecord = () => {};
    try {
        // 1. 账本未命中且 offset > 1：允许读取，但在 AI 视图显式标出 unpinned: true（raw 不污染）
        const unpinnedRes = await instance.execute({
            name,
            args: { tool: 'ReadFile', path: '/tmp/unpinned-single.txt', offset: 11 }
        }, '127.0.0.1', scope);
        assert.equal(unpinnedRes.success, true);
        assert.equal(receivedCalls.at(-1).expectedHash, undefined);
        const unpinnedHeader = JSON.parse(unpinnedRes.contentForAI[0].text.slice(headerPrefix.length));
        assert.equal(unpinnedHeader.data.unpinned, true);
        assert.equal(unpinnedRes.raw.data.unpinned, undefined);

        // 2. 账本已记账后再次 offset > 1：自动补全 expectedHash，不再标 unpinned
        const pinnedRes = await instance.execute({
            name,
            args: { tool: 'ReadFile', path: '/tmp/unpinned-single.txt', offset: 11 }
        }, '127.0.0.1', scope);
        assert.equal(pinnedRes.success, true);
        assert.equal(receivedCalls.at(-1).expectedHash, h1);
        const pinnedHeader = JSON.parse(pinnedRes.contentForAI[0].text.slice(headerPrefix.length));
        assert.equal(pinnedHeader.data.unpinned, undefined);

        // 3. 批量 ReadFile(paths) 未命中项带 offset > 1：紧凑模式下保留该项并标 unpinned: true
        const batchUnpinnedRes = await instance.execute({
            name,
            args: { tool: 'ReadFile', paths: [{ path: '/tmp/unpinned-batch.txt', offset: 11 }] }
        }, '127.0.0.1', scope);
        assert.equal(batchUnpinnedRes.success, true);
        const batchHeader = JSON.parse(batchUnpinnedRes.contentForAI[0].text.slice(headerPrefix.length));
        assert.equal(batchHeader.data.files.length, 1);
        assert.equal(batchHeader.data.files[0].unpinned, true);
    } finally {
        toolCallRecordStore.beginRecord = origBegin;
        toolCallRecordStore.finishRecord = origFinish;
    }
});

test('262 implicit hash scope prefers explicit sessionId across IP changes and isolates same-IP sessions', async () => {
    const h1 = 'a'.repeat(64);
    const h2 = 'b'.repeat(64);
    const receivedCalls = [];
    const instance = executor();
    instance.debugMode = false;
    instance.pluginManager = {
        getPlugin: (pluginName) => ({ name: pluginName }),
        processToolCall: async (_pluginName, args) => {
            receivedCalls.push(JSON.parse(JSON.stringify(args)));
            if (args.tool === 'ReadFile') {
                return {
                    protocolVersion: 1,
                    tool: 'ReadFile',
                    status: 'success',
                    data: { path: '/tmp/session-scope-demo.txt', baseHash: h1 },
                    meta: { complete: true },
                    output: 'v1\n\n[FILE_HASH: ' + h1 + ']'
                };
            }
            return {
                protocolVersion: 1,
                tool: 'EditFile',
                status: 'success',
                data: { path: '/tmp/session-scope-demo.txt', editCount: 1, postHash: h2, mutation: { state: 'committed', verified: true, durability: 'confirmed', observedHash: h2 } },
                meta: { complete: true },
                output: 'ok'
            };
        }
    };

    const sameMessages = [{ role: 'user', content: '你好' }];
    const origBegin = toolCallRecordStore.beginRecord;
    const origFinish = toolCallRecordStore.finishRecord;
    toolCallRecordStore.beginRecord = () => null;
    toolCallRecordStore.finishRecord = () => {};
    try {
        // 1. sessionId=sess-alpha 在 IP-1 记账，切到 IP-2 且消息被裁剪后仍命中同一账本
        const r = await instance.execute({
            name,
            args: { tool: 'ReadFile', path: '/tmp/session-scope-demo.txt' }
        }, '10.0.0.1', sameMessages, { sessionId: 'sess-alpha' });
        assert.equal(r.success, true);

        const eSameSess = await instance.execute({
            name,
            args: { tool: 'EditFile', path: '/tmp/session-scope-demo.txt', edits: [{ oldText: 'v1', newText: 'v2' }] }
        }, '10.0.0.2', [{ role: 'user', content: 'trimmed-context' }], { sessionId: 'sess-alpha' });
        assert.equal(eSameSess.success, true);
        assert.equal(receivedCalls.at(-1).expectedHash, h1);

        // 2. 同 IP + 相同短句但不同 sessionId：严格隔离，fail-closed
        const eOtherSess = await instance.execute({
            name,
            args: { tool: 'EditFile', path: '/tmp/session-scope-demo.txt', edits: [{ oldText: 'v2', newText: 'v3' }] }
        }, '10.0.0.1', sameMessages, { sessionId: 'sess-beta' });
        assert.equal(eOtherSess.success, false);
        assert.equal(JSON.parse(eOtherSess.contentForAI[0].text.slice(headerPrefix.length)).error.code, 'HASH_STATE_MISSING');
    } finally {
        toolCallRecordStore.beginRecord = origBegin;
        toolCallRecordStore.finishRecord = origFinish;
    }
});

test('262 failure terminal receipt drops redundant fields and COMMAND_FAILED boilerplate while preserving raw', () => {
    const inst = executor();

    function makeErrorResult(fields) {
        const header = { protocolVersion: 1, status: 'error', meta: { complete: true }, ...fields };
        const payload = { plugin_error: 'display error', result: { ...header } };
        return inst._createErrorResult(name, '执行错误: ' + JSON.stringify(payload));
    }

    // 1. exitCode 非零：只留 exitCode，[output] 原样保留，raw 完整不变
    const exitFailRes = makeErrorResult({
        tool: 'ShellRun',
        data: { commitState: 'submitted', records: 1, exitCode: 2, requestId: 'req-fail-1', cause: 'exit-code' },
        task: { state: 'failed', complete: true },
        error: { code: 'COMMAND_FAILED', message: 'The command failed.', retryable: false },
        output: "ls: cannot access '/nonexistent': No such file or directory\n"
    });
    assert.deepEqual(JSON.parse(exitFailRes.contentForAI[0].text.slice(headerPrefix.length)), {
        tool: 'ShellRun',
        data: { exitCode: 2 }
    });
    assert.equal(exitFailRes.contentForAI[1].text, '[output]\n' + "ls: cannot access '/nonexistent': No such file or directory\n");
    assert.equal(exitFailRes.raw.result.data.cause, 'exit-code');
    assert.equal(exitFailRes.raw.result.task.state, 'failed');
    assert.equal(exitFailRes.raw.result.error.message, 'The command failed.');
    assert.equal(exitFailRes.raw.result.data.requestId, 'req-fail-1');

    // 2. signal 存在（被信号杀死）：只留 signal，空 output 一并省略
    const sigFailRes = makeErrorResult({
        tool: 'ShellRun',
        data: { commitState: 'submitted', records: 0, signal: 'SIGTERM', requestId: 'req-fail-2', cause: 'signal' },
        task: { state: 'failed', complete: true },
        error: { code: 'COMMAND_FAILED', message: 'The command failed.', retryable: false },
        output: ''
    });
    assert.equal(sigFailRes.contentForAI.length, 1);
    assert.deepEqual(JSON.parse(sigFailRes.contentForAI[0].text.slice(headerPrefix.length)), {
        tool: 'ShellRun',
        data: { signal: 'SIGTERM' }
    });
    assert.equal(sigFailRes.raw.result.data.cause, 'signal');

    // 3. cause=timeout（无退出事实）：保留 cause、error.code 与 retryable=true，task 被删
    const timeoutFailRes = makeErrorResult({
        tool: 'ShellRun',
        data: { commitState: 'submitted', records: 0, requestId: 'req-fail-3', cause: 'timeout' },
        task: { state: 'failed', complete: true },
        error: { code: 'TIMEOUT', message: 'timed out', retryable: true },
        output: ''
    });
    assert.deepEqual(JSON.parse(timeoutFailRes.contentForAI[0].text.slice(headerPrefix.length)), {
        tool: 'ShellRun',
        data: { cause: 'timeout' },
        error: { code: 'TIMEOUT', message: 'timed out', retryable: true }
    });

    // 4. task.state='cancelled'：task 与 error.code 保留，requestId/records/commitState 删除
    const cancelFailRes = makeErrorResult({
        tool: 'ShellRun',
        data: { commitState: 'submitted', records: 0, requestId: 'req-fail-4', cause: 'cancelled' },
        task: { state: 'cancelled', complete: true },
        error: { code: 'CANCELLED', message: 'cancelled', retryable: false },
        output: ''
    });
    const cancelHeader = JSON.parse(cancelFailRes.contentForAI[0].text.slice(headerPrefix.length));
    assert.equal(cancelHeader.task?.state, 'cancelled');
    assert.equal(cancelHeader.error?.code, 'CANCELLED');
    assert.equal(cancelHeader.data.requestId, undefined);
    assert.equal(cancelHeader.data.records, undefined);
    assert.equal(cancelHeader.data.commitState, undefined);
    assert.equal(cancelHeader.data.cause, 'cancelled');

    // 5. meta.complete=false（输出未读尽）：不触发失败终态裁剪
    const partialFailRes = makeErrorResult({
        tool: 'ShellRun',
        data: { commitState: 'submitted', records: 64, exitCode: 2, requestId: 'req-fail-5', cause: 'exit-code' },
        task: { state: 'failed', complete: false },
        meta: { complete: false, partialReason: 'limit' },
        error: { code: 'COMMAND_FAILED', message: 'The command failed.', retryable: false },
        output: 'partial output'
    });
    const partialHeader = JSON.parse(partialFailRes.contentForAI[0].text.slice(headerPrefix.length));
    assert.equal(partialHeader.data.requestId, 'req-fail-5');
    assert.equal(partialHeader.data.records, 64);
    assert.equal(partialHeader.data.cause, 'exit-code');
    assert.equal(partialHeader.error.message, 'The command failed.');
});

test('262 strips ShellKill confirmed CANCELLED error, omits paging task.complete collision, and enriches NOT_FOUND guidance', () => {
    const inst = executor();

    // 1. ShellKill 成功终止（confirmed / already_terminal）：去除误导性的 CANCELLED error，保留 raw
    const killConfirmed = inst._processResult(name, {
        protocolVersion: 1,
        tool: 'ShellKill',
        status: 'cancelled',
        data: { commitState: 'submitted', signal: 'TERM', kill: 'stop_requested', cause: 'cancelled' },
        task: { state: 'cancelled', termination: 'confirmed', complete: true },
        error: { code: 'CANCELLED', message: '任务已终止（state=cancelled, cause=cancelled）', retryable: false },
        meta: { complete: true },
        output: ''
    });
    const killConfirmedHeader = JSON.parse(killConfirmed.contentForAI[0].text.slice(headerPrefix.length));
    assert.equal(killConfirmedHeader.error, undefined);
    assert.equal(killConfirmedHeader.task.state, 'cancelled');
    assert.equal(killConfirmedHeader.task.termination, 'confirmed');
    assert.equal(killConfirmed.raw.error.code, 'CANCELLED');

    const killAlready = inst._processResult(name, {
        protocolVersion: 1,
        tool: 'ShellKill',
        status: 'cancelled',
        data: { kill: 'already_terminal', cause: 'cancelled' },
        task: { state: 'cancelled', complete: true },
        error: { code: 'CANCELLED', message: 'already terminal', retryable: false },
        meta: { complete: true },
        output: ''
    });
    const killAlreadyHeader = JSON.parse(killAlready.contentForAI[0].text.slice(headerPrefix.length));
    assert.equal(killAlreadyHeader.error, undefined);

    // 2. ShellRun 分页态（nextAction.kind=reread）：省略 task.complete=true，消除与 meta.complete=false 的对撞
    const pagingShell = inst._processResult(name, {
        protocolVersion: 1,
        tool: 'ShellRun',
        status: 'success',
        data: {
            records: 64,
            exitCode: 0,
            requestId: 'req-page-collision',
            nextAction: {
                kind: 'reread',
                tool: 'ShellAwait',
                args: { handle: 'sh-page-1', cursor: 'v1.raw-cursor', timeout: 30 }
            }
        },
        task: { state: 'succeeded', handle: 'sh-page-1', complete: true },
        meta: { complete: false, partialReason: 'limit' },
        output: 'line-1\nline-2'
    });
    const pagingHeader = JSON.parse(pagingShell.contentForAI[0].text.slice(headerPrefix.length));
    assert.equal(pagingHeader.task.state, 'succeeded');
    assert.equal(pagingHeader.task.complete, undefined);
    assert.equal(pagingHeader.meta.complete, false);
    assert.equal(pagingShell.raw.task.complete, true);

    // 2b. ShellAwait(tail) 终态（nextAction.kind=none 且 task.complete=true）：
    //     同步收敛 task.complete、终态 task.handle 及 nextAction 空壳样板，raw 保持不变
    const tailShell = inst._processResult(name, {
        protocolVersion: 1,
        tool: 'ShellAwait',
        status: 'success',
        data: {
            records: 40,
            exitCode: 0,
            nextAction: {
                kind: 'none',
                tool: null,
                args: null,
                resubmitAllowed: false,
                hint: '已返回尾部输出（头部已跳过）。'
            }
        },
        task: { state: 'succeeded', handle: 'sh-tail-1', complete: true },
        meta: { complete: false, partialReason: 'limit' },
        output: 'tail-line-1\ntail-line-2'
    });
    const tailHeader = JSON.parse(tailShell.contentForAI[0].text.slice(headerPrefix.length));
    assert.equal(tailHeader.task.state, 'succeeded');
    assert.equal(tailHeader.task.complete, undefined);
    assert.equal(tailHeader.task.handle, undefined);
    assert.deepEqual(tailHeader.data.nextAction, {
        kind: 'none',
        hint: '已返回尾部输出（头部已跳过）。'
    });
    assert.equal(tailShell.raw.task.complete, true);
    assert.equal(tailShell.raw.task.handle, 'sh-tail-1');
    assert.equal(tailShell.raw.data.nextAction.tool, null);

    // 3. NOT_FOUND 错误：补齐极短恢复指引，不新增 recovery 对象，raw 不变
    const notFoundRes = inst._createErrorResult(name, JSON.stringify({
        plugin_error: 'not found',
        result: {
            protocolVersion: 1,
            tool: 'ReadFile',
            status: 'error',
            data: {},
            error: { code: 'NOT_FOUND', message: 'The file or path was not found.', retryable: false },
            meta: { complete: true },
            output: ''
        }
    }));
    const notFoundHeader = JSON.parse(notFoundRes.contentForAI[0].text.slice(headerPrefix.length));
    assert.equal(notFoundHeader.status, undefined);
    assert.equal(notFoundHeader.error.code, 'NOT_FOUND');
    assert.equal(notFoundHeader.error.retryable, undefined);
    assert.match(notFoundHeader.error.message, /请核对路径是否存在.*WriteFile/);
    assert.equal(notFoundRes.raw.result.error.message, 'The file or path was not found.');

    // 4. Search 的 NOT_FOUND 不误推 WriteFile
    const searchNotFoundRes = inst._createErrorResult(name, JSON.stringify({
        plugin_error: 'not found',
        result: {
            protocolVersion: 1,
            tool: 'Search',
            status: 'error',
            data: {},
            error: { code: 'NOT_FOUND', message: 'The file or path was not found.', retryable: false },
            meta: { complete: true },
            output: ''
        }
    }));
    const searchNotFoundHeader = JSON.parse(searchNotFoundRes.contentForAI[0].text.slice(headerPrefix.length));
    assert.equal(searchNotFoundHeader.error.code, 'NOT_FOUND');
    assert.match(searchNotFoundHeader.error.message, /请核对搜索路径是否存在/);
    assert.doesNotMatch(searchNotFoundHeader.error.message, /WriteFile/);
});

test('262 strips residual raw cursor on non-continuable actions and omits empty pending shell output', () => {
    const inst = executor();

    // 1. nextAction.kind=none/needs_operator 时剥离残余裸 cursor，不向模型面泄漏 v1.eyJ...
    const rawCursor = 'v1.eyJ2IjoxLCJoIjoic2gtY2xvc2luZyJ9.sig';
    const closingFallback = inst._processResult(name, {
        protocolVersion: 1,
        tool: 'ShellRun',
        status: 'success',
        data: {
            handle: 'sh-closing-1',
            cursor: rawCursor,
            records: 0,
            nextAction: { kind: 'none', tool: null, args: null, resubmitAllowed: false, hint: '控制器已关闭' }
        },
        task: { state: 'running', handle: 'sh-closing-1', complete: false },
        meta: { complete: false, partialReason: 'unknown' },
        output: ''
    });
    const closingHeader = JSON.parse(closingFallback.contentForAI[0].text.slice(headerPrefix.length));
    assert.equal(closingHeader.data.cursor, undefined);
    assert.equal(closingFallback.contentForAI.length, 1);
    assert.equal(closingFallback.raw.data.cursor, rawCursor);

    // 2. 无输出超时（partialReason=timeout 且 output=""）省略空 [output] 块
    const emptyTimeout = inst._processResult(name, {
        protocolVersion: 1,
        tool: 'ShellAwait',
        status: 'success',
        data: {
            handle: 'sh-timeout-1',
            records: 0,
            nextAction: { kind: 'await', tool: 'ShellAwait', args: { handle: 'sh-timeout-1', timeout: 60 } }
        },
        task: { state: 'running', handle: 'sh-timeout-1', complete: false },
        meta: { complete: false, partialReason: 'timeout' },
        output: ''
    });
    const timeoutHeader = JSON.parse(emptyTimeout.contentForAI[0].text.slice(headerPrefix.length));
    assert.equal(timeoutHeader.data.records, 0);
    assert.equal(timeoutHeader.data.nextAction.args.timeout, 60);
    assert.equal(emptyTimeout.contentForAI.length, 1);
});

test('non-v1 protocol shapes retain existing raw rendering', () => {
    const instance = executor();
    const nonV1Receipt = { ...readReceipt, protocolVersion: 2 };
    const original = [{ type: 'text', text: JSON.stringify(nonV1Receipt, null, 2) }];
    const success = instance._processResult(name, nonV1Receipt);
    assert.deepEqual(success.content, original);
    assert.equal(success.contentForAI, undefined);
    const failure = instance._createErrorResult(name, JSON.stringify({ plugin_error: 'test', result: nonV1Receipt }));
    assert.deepEqual(failure.contentForAI, original);
});