'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createSessionState } = require('../runtime/session-state.js');
const {
  VCP_INFO_OUTPUT_MAX_CHARS,
  projectProtocolV1ForAI,
  buildProtocolV1SummaryPayload,
  attachHostProjection
} = require('../runtime/ai-projection.js');

function parseHeader(parts) {
  assert.ok(Array.isArray(parts) && parts.length >= 1);
  const text = parts[0].text;
  const marker = '[header]\n';
  const idx = text.indexOf(marker);
  assert.notEqual(idx, -1, 'header marker must exist');
  return {
    alert: text.slice(0, idx),
    header: JSON.parse(text.slice(idx + marker.length))
  };
}

test('ai-projection: ReadFile 紧凑投影剥离 FILE_HASH 与分页尾注、保留正文零转义', () => {
  const state = createSessionState();
  const sha = 'a'.repeat(64);
  const body = 'line1\n\tconst s = "C:\\\\work";\n[output]\n';
  const receipt = {
    protocolVersion: 1,
    tool: 'ReadFile',
    status: 'success',
    output: `${body}\n\n[Showing lines 1-3 of 20. Use offset=4 to continue.]\n\n[FILE_HASH: ${sha}]`,
    data: {
      path: '/tmp/demo.js',
      requestedPath: 'demo.js',
      mtime: 123,
      mode: 0o644,
      size: 42,
      totalLines: 20,
      outputLines: 3,
      truncated: true,
      truncationKind: 'window',
      baseHash: sha,
      nextAction: {
        kind: 'reread',
        tool: 'ReadFile',
        args: { path: '/tmp/demo.js', offset: 4, limit: 3, expectedHash: sha },
        resubmitAllowed: true,
        hint: '继续读取'
      }
    },
    meta: { invocationId: 'inv-1', complete: false, partialReason: 'limit' },
    timestamp: '2026-12-05T00:00:00Z'
  };

  const parts = projectProtocolV1ForAI(receipt, { sessionState: state });
  assert.equal(parts.length, 2);
  const { header } = parseHeader(parts);
  assert.equal(header.protocolVersion, undefined);
  assert.equal(header.status, undefined);
  assert.equal(header.timestamp, undefined);
  assert.equal(header.meta, undefined);
  assert.equal(header.data.baseHash, undefined);
  assert.equal(header.data.mtime, undefined);
  assert.equal(header.data.path, undefined);
  assert.equal(header.data.truncated, undefined);
  assert.equal(header.data.nextAction.args.expectedHash, undefined);
  assert.equal(header.data.nextAction.hint, undefined);
  assert.equal(header.data.nextAction.resubmitAllowed, undefined);
  assert.equal(parts[1].text, `[output]\n${body}`);
});

test('ai-projection: cursor/handle 短别名签发、还原、复用与失效 fail-closed', () => {
  const state = createSessionState();
  const receipt = {
    protocolVersion: 1,
    tool: 'ShellRun',
    status: 'success',
    output: 'running...',
    data: {
      handle: 'raw-handle-001',
      cursor: 'raw-cursor-opaque-token-001',
      nextAction: {
        kind: 'reread',
        tool: 'ShellAwait',
        args: { handle: 'raw-handle-001', cursor: 'raw-cursor-opaque-token-001', timeout: 30 }
      }
    },
    task: { state: 'running', handle: 'raw-handle-001', complete: false, termination: 'not_requested' },
    meta: { invocationId: 'inv-2', complete: false, partialReason: 'timeout' }
  };

  const parts = projectProtocolV1ForAI(receipt, { sessionState: state });
  const { header } = parseHeader(parts);
  const aliasHandle = header.data.nextAction.args.handle;
  const aliasCursor = header.data.nextAction.args.cursor;
  assert.match(aliasHandle, /^hnd-[0-9a-f]{8}$/);
  assert.match(aliasCursor, /^cur-[0-9a-f]{8}$/);
  assert.equal(header.data.handle, undefined);
  assert.equal(header.data.cursor, undefined);
  assert.equal(header.task.handle, undefined);

  // 同 rawHandle 再次签发应复用同一稳定短别名
  assert.equal(state.issueHandleAlias('raw-handle-001'), aliasHandle);

  // 入站还原
  const prep = state.prepareInboundArgs({ tool: 'ShellAwait', handle: aliasHandle, cursor: aliasCursor }, 'sess:s1');
  assert.equal(prep.ok, true);
  assert.equal(prep.effectiveArgs.handle, 'raw-handle-001');
  assert.equal(prep.effectiveArgs.cursor, 'raw-cursor-opaque-token-001');

  // 失效短别名 fail-closed
  const badCur = state.prepareInboundArgs({ tool: 'ShellAwait', cursor: 'cur-deadbeef' }, 'sess:s1');
  assert.equal(badCur.ok, false);
  assert.equal(badCur.code, 'CURSOR_EXPIRED');

  const badHnd = state.prepareInboundArgs({ tool: 'ShellAwait', handle: 'hnd-deadbeef' }, 'sess:s1');
  assert.equal(badHnd.ok, false);
  assert.equal(badHnd.code, 'HANDLE_EXPIRED');
});

test('ai-projection: 隐式 SHA-256 账本、会话隔离、CONFLICT 升级与 unpinned 标记', () => {
  const state = createSessionState();
  const sha1 = '1'.repeat(64);
  const sha2 = '2'.repeat(64);
  const filePath = '/tmp/implicit-test.txt';

  // 未读先改 → HASH_STATE_MISSING
  const missing = state.prepareInboundArgs({ tool: 'EditFile', path: filePath, edits: [] }, 'sess:A');
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'HASH_STATE_MISSING');

  // ReadFile offset>1 未命中缓存 → unpinnedRead=true
  const unpinnedPrep = state.prepareInboundArgs({ tool: 'ReadFile', path: filePath, offset: 10 }, 'sess:A');
  assert.equal(unpinnedPrep.ok, true);
  assert.equal(unpinnedPrep.hashContext.unpinnedRead, true);

  // Search evidence 静默入账 → sess:A 可直接 EditFile，sess:B 隔离不可见
  state.recordProtocolV1HashState({
    protocolVersion: 1,
    tool: 'Search',
    status: 'success',
    output: 'hit',
    data: { evidence: [{ path: filePath, sha256: sha1, versioned: true }] }
  }, { scopeKey: 'sess:A', requestArgs: { tool: 'Search' } });

  const editA = state.prepareInboundArgs({ tool: 'EditFile', path: filePath, edits: [] }, 'sess:A');
  assert.equal(editA.ok, true);
  assert.equal(editA.effectiveArgs.expectedHash, sha1);

  const editB = state.prepareInboundArgs({ tool: 'EditFile', path: filePath, edits: [] }, 'sess:B');
  assert.equal(editB.ok, false);
  assert.equal(editB.code, 'HASH_STATE_MISSING');

  // 连续两次 EditFile CONFLICT 触发升级告警，且剥离 64-hex
  const conflictReceipt = {
    protocolVersion: 1,
    tool: 'EditFile',
    status: 'error',
    output: 'conflict detail',
    data: { path: filePath, expectedHash: sha1, actualHash: sha2, mutation: { state: 'not_committed' } },
    error: { code: 'CONFLICT', message: 'hash mismatch', retryable: false },
    meta: { complete: true }
  };
  const meta1 = state.recordProtocolV1HashState(conflictReceipt, { scopeKey: 'sess:A', requestArgs: { path: filePath } });
  assert.equal(meta1.conflictCount, 1);
  const p1 = projectProtocolV1ForAI(conflictReceipt, { sessionState: state, conflictCount: meta1.conflictCount });
  assert.equal(p1.length, 1);
  const parsed1 = parseHeader(p1);
  assert.match(parsed1.alert, /文件版本冲突/);
  assert.equal(parsed1.header.data.expectedHash, undefined);
  assert.equal(parsed1.header.data.actualHash, undefined);

  const meta2 = state.recordProtocolV1HashState(conflictReceipt, { scopeKey: 'sess:A', requestArgs: { path: filePath } });
  assert.equal(meta2.conflictCount, 2);
  const p2 = projectProtocolV1ForAI(conflictReceipt, { sessionState: state, conflictCount: meta2.conflictCount });
  assert.match(parseHeader(p2).alert, /连续多次 CONFLICT/);
});

test('ai-projection: ShellKill confirmed/already_terminal 去 CANCELLED、NOT_FOUND 补指引、终态失败去样板', () => {
  const state = createSessionState();

  const killParts = projectProtocolV1ForAI({
    protocolVersion: 1,
    tool: 'ShellKill',
    status: 'error',
    output: '',
    data: { kill: 'already_terminal', exitCode: 0 },
    task: { state: 'succeeded', complete: true },
    error: { code: 'CANCELLED', message: 'cancelled', retryable: false },
    meta: { complete: true }
  }, { sessionState: state });
  assert.equal(parseHeader(killParts).header.error, undefined);

  const notFoundParts = projectProtocolV1ForAI({
    protocolVersion: 1,
    tool: 'ReadFile',
    status: 'error',
    output: '',
    data: {},
    error: { code: 'NOT_FOUND', message: 'file not found', retryable: false },
    meta: { complete: true }
  }, { sessionState: state });
  assert.match(parseHeader(notFoundParts).header.error.message, /WriteFile/);

  const failParts = projectProtocolV1ForAI({
    protocolVersion: 1,
    tool: 'ShellRun',
    status: 'error',
    output: 'boom',
    data: { exitCode: 2, cause: 'exit-code', commitState: 'submitted', requestId: 'r1', records: 1 },
    task: { state: 'failed', complete: true },
    error: { code: 'COMMAND_FAILED', message: 'failed', retryable: false },
    meta: { complete: true }
  }, { sessionState: state });
  const failParsed = parseHeader(failParts).header;
  assert.equal(failParsed.error, undefined);
  assert.equal(failParsed.task, undefined);
  assert.equal(failParsed.data.cause, undefined);
  assert.equal(failParsed.data.exitCode, 2);
});

test('ai-projection: buildProtocolV1SummaryPayload 5900/6000/6100 边界与 UTF-16 代理对安全', () => {
  const makeParts = (body) => [
    { type: 'text', text: '[header]\n{"tool":"ReadFile"}' },
    { type: 'text', text: `[output]\n${body}` }
  ];

  const p5900 = buildProtocolV1SummaryPayload(makeParts('a'.repeat(5900)));
  assert.equal(p5900.content[1].text, `[output]\n${'a'.repeat(5900)}`);

  const p6000 = buildProtocolV1SummaryPayload(makeParts('b'.repeat(VCP_INFO_OUTPUT_MAX_CHARS)));
  assert.equal(p6000.content[1].text, `[output]\n${'b'.repeat(VCP_INFO_OUTPUT_MAX_CHARS)}`);

  // 6100 字符且在 2500 / 倒数 1500 切点放置 Emoji 代理对（🚀 = \uD83D\uDE80）
  const headPart = 'x'.repeat(2499) + '🚀';
  const tailPart = '🚀' + 'y'.repeat(1499);
  const middleLen = 6100 - headPart.length - tailPart.length;
  const body6100 = headPart + 'm'.repeat(middleLen) + tailPart;
  assert.equal(body6100.length, 6100);

  const p6100 = buildProtocolV1SummaryPayload(makeParts(body6100));
  const summaryText = p6100.content[1].text;
  assert.match(summaryText, /汇总视图已省略 \d+ 字符/);
  // 验证不包含孤立的高/低代理码元
  for (let i = 0; i < summaryText.length; i++) {
    const code = summaryText.charCodeAt(i);
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = summaryText.charCodeAt(i + 1);
      assert.ok(next >= 0xDC00 && next <= 0xDFFF, 'high surrogate must be paired');
      i++;
    } else {
      assert.ok(!(code >= 0xDC00 && code <= 0xDFFF), 'no lone low surrogate');
    }
  }
});

test('ai-projection: VCPToolkit.processToolCall 仅在宿主直连(pluginName)时附加投影并启用隐式哈希', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp262-proj-'));
  const filePath = path.join(tmpDir, 'sample.txt');
  fs.writeFileSync(filePath, 'hello world\n', 'utf8');

  const toolkitPath = require.resolve('../VCPToolkit.js');
  delete require.cache[toolkitPath];
  const toolkit = require(toolkitPath);
  try {
    await toolkit.initialize({ taskController: { enabled: false } });

    // 1. 非宿主直连（无 pluginName）：不附加 __vcpContentForAI，且 EditFile 缺 expectedHash 走原生 INVALID_ARGUMENT
    const plainRead = await toolkit.processToolCall({ tool: 'ReadFile', path: filePath }, { cwd: tmpDir });
    assert.equal(plainRead.status, 'success');
    assert.equal(plainRead.result.__vcpContentForAI, undefined);
    assert.equal(plainRead.result.__vcpInfoPayload, undefined);

    const plainEdit = await toolkit.processToolCall(
      { tool: 'EditFile', path: filePath, edits: [{ oldText: 'hello', newText: 'hi' }] },
      { cwd: tmpDir }
    );
    assert.equal(plainEdit.status, 'error');
    assert.equal(plainEdit.code, 'INVALID_ARGUMENT');

    // 2. 宿主直连（带 pluginName + sessionKey）：自动投影并驱动隐式哈希
    const hostCtx = { pluginName: 'VCPToolkit-systemd262', sessionKey: 'sess:e2e-1', cwd: tmpDir };
    const missingEdit = await toolkit.processToolCall(
      { tool: 'EditFile', path: filePath, edits: [{ oldText: 'hello', newText: 'hi' }] },
      hostCtx
    );
    assert.equal(missingEdit.status, 'error');
    assert.equal(missingEdit.code, 'HASH_STATE_MISSING');
    assert.ok(Array.isArray(missingEdit.result.__vcpContentForAI));

    const hostRead = await toolkit.processToolCall({ tool: 'ReadFile', path: filePath, maid: 'Nova' }, hostCtx);
    assert.equal(hostRead.status, 'success');
    assert.ok(Array.isArray(hostRead.result.__vcpContentForAI));
    assert.ok(hostRead.result.__vcpInfoPayload && Array.isArray(hostRead.result.__vcpInfoPayload.content));
    const readHeader = parseHeader(hostRead.result.__vcpContentForAI).header;
    assert.equal(readHeader.MaidName, 'Nova');
    assert.equal(readHeader.data.baseHash, undefined);

    // 省略 expectedHash 直接 EditFile 成功
    const hostEdit = await toolkit.processToolCall(
      { tool: 'EditFile', path: filePath, edits: [{ oldText: 'hello', newText: 'hi' }] },
      hostCtx
    );
    assert.equal(hostEdit.status, 'success');
    assert.equal(fs.readFileSync(filePath, 'utf8'), 'hi world\n');
    assert.equal(hostEdit.result.__vcpContentForAI.length, 1);

    // attachHostProjection 保护原始对象不被原地污染
    const rawFrozen = Object.freeze({
      status: 'success',
      result: Object.freeze({ protocolVersion: 1, tool: 'WriteFile', status: 'success', output: 'ok', data: {}, meta: { complete: true } })
    });
    const attached = attachHostProjection(rawFrozen, { maidName: 'Nova' });
    assert.ok(Array.isArray(attached.result.__vcpContentForAI));
    assert.equal(rawFrozen.result.__vcpContentForAI, undefined);
  } finally {
    await toolkit.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ai-projection: createToolkitInstance 多实例隔离与动态 cwd 相对路径隐式 CAS', async () => {
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp262-inst-a-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp262-inst-b-'));
  fs.mkdirSync(path.join(dirA, 'sub'), { recursive: true });
  fs.mkdirSync(path.join(dirB, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(dirA, 'sub', 'note.txt'), 'hello A\n', 'utf8');
  fs.writeFileSync(path.join(dirB, 'sub', 'note.txt'), 'hello B\n', 'utf8');

  const toolkitPath = require.resolve('../VCPToolkit.js');
  const { createToolkitInstance } = require(toolkitPath);
  const instA = createToolkitInstance();
  const instB = createToolkitInstance();
  try {
    await instA.initialize({ taskController: { enabled: false } });
    await instB.initialize({ taskController: { enabled: false } });

    const ctxA = { pluginName: 'dsh-toolkit-262', sessionKey: 'sess-shared', cwd: dirA };
    const ctxB = { pluginName: 'dsh-toolkit-262', sessionKey: 'sess-shared', cwd: dirB };

    // instA 在 dirA 下按相对路径 ReadFile 入账
    const readA = await instA.processToolCall({ tool: 'ReadFile', path: 'sub/note.txt' }, ctxA);
    assert.equal(readA.status, 'success');

    // 同 sessionKey 不同 cwd（dirB）下直接 EditFile 必须命中 HASH_STATE_MISSING（不跨工作区碰撞）
    const crossCwdEdit = await instA.processToolCall(
      { tool: 'EditFile', path: 'sub/note.txt', edits: [{ oldText: 'hello B', newText: 'bad' }] },
      ctxB
    );
    assert.equal(crossCwdEdit.status, 'error');
    assert.equal(crossCwdEdit.code, 'HASH_STATE_MISSING');

    // 不同实例 instB 的 sessionState 独立，即使同 sessionKey + 同 cwd 也不共享账本
    const crossInstEdit = await instB.processToolCall(
      { tool: 'EditFile', path: 'sub/note.txt', edits: [{ oldText: 'hello A', newText: 'bad' }] },
      ctxA
    );
    assert.equal(crossInstEdit.status, 'error');
    assert.equal(crossInstEdit.code, 'HASH_STATE_MISSING');

    // instA 在 dirA 下按相对路径省略 expectedHash 直接 EditFile 成功
    const okEditA = await instA.processToolCall(
      { tool: 'EditFile', path: 'sub/note.txt', edits: [{ oldText: 'hello A', newText: 'hi A' }] },
      ctxA
    );
    assert.equal(okEditA.status, 'success');
    assert.equal(fs.readFileSync(path.join(dirA, 'sub', 'note.txt'), 'utf8'), 'hi A\n');
    assert.equal(fs.readFileSync(path.join(dirB, 'sub', 'note.txt'), 'utf8'), 'hello B\n');

    // 关闭 instA 不影响 instB，且默认不清理 require.cache
    await instA.shutdown();
    assert.ok(require.cache[toolkitPath], 'createToolkitInstance shutdown must keep require.cache by default');
    const closedRes = await instA.processToolCall({ tool: 'ReadFile', path: 'sub/note.txt' }, ctxA);
    assert.equal(closedRes.status, 'error');
    assert.equal(closedRes.code, 'RUNTIME_CLOSED');

    const readB = await instB.processToolCall({ tool: 'ReadFile', path: 'sub/note.txt' }, ctxB);
    assert.equal(readB.status, 'success');
  } finally {
    await instA.shutdown();
    await instB.shutdown();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});