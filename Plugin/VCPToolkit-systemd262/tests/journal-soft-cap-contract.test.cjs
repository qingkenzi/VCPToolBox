'use strict';
/**
 * journal 2MiB 软停批续读 & partialReason=unknown 保留 hint 契约单测：
 *  1) data-projector：meta.partialReason === 'unknown' 时保留 nextAction.hint，避免日志故障盲目死循环
 *  2) data-projector：meta.partialReason === 'limit' / 'running' 时仍裁剪 nextAction.hint（零冗余膨胀）
 *  3) journalReader：软停批（单批条数 < limit 且 endOfLog=false）跨批游标续读不丢行、不重复
 *  4) helperBackend：helper 显式退出 3（如单条 MESSAGE > 1MiB）仍返回 logUnavailable=true，不伪造部分成功
 */

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '..');
const { projectProtocolV1ForAI } = require(path.join(ROOT, 'runtime/ai-projection.js'));
const { createJournalReader, createHelperBackend } = require(path.join(ROOT, 'runtime/tasks/journal.js'));

function parseHeader(parts) {
  const first = parts.find((p) => p && p.type === 'text' && p.text.includes('[header]\n'));
  assert.ok(first, 'must emit [header] text part');
  const idx = first.text.indexOf('[header]\n');
  return JSON.parse(first.text.slice(idx + '[header]\n'.length));
}

test('T-JCAP-01: partialReason=unknown 时投影保留 nextAction.hint', () => {
  const hint = '日志通道不可用：任务状态仍有效；凭 nextAction.args 续读，通道恢复后可重试。';
  const parts = projectProtocolV1ForAI({
    protocolVersion: 1,
    tool: 'ShellAwait',
    status: 'success',
    output: '',
    data: {
      records: 0,
      exitCode: 0,
      nextAction: {
        kind: 'await',
        tool: 'ShellAwait',
        args: { handle: 'sh-jcap-01', timeout: 30 },
        resubmitAllowed: false,
        hint,
      },
    },
    meta: { complete: false, partialReason: 'unknown' },
    task: { state: 'succeeded', complete: true, handle: 'sh-jcap-01', termination: 'not_requested' },
  });

  const header = parseHeader(parts);
  assert.equal(header.meta?.partialReason, 'unknown');
  assert.equal(header.data?.nextAction?.hint, hint, 'unknown 态必须保留可行动 hint');
  assert.equal(header.data?.nextAction?.resubmitAllowed, undefined);
});

test('T-JCAP-02: partialReason=limit / running 时继续裁剪 nextAction.hint', () => {
  for (const reason of ['limit', 'running']) {
    const parts = projectProtocolV1ForAI({
      protocolVersion: 1,
      tool: 'ShellRun',
      status: 'success',
      output: 'line-1\n',
      data: {
        records: 1,
        nextAction: {
          kind: reason === 'limit' ? 'reread' : 'await',
          tool: 'ShellAwait',
          args: { handle: `sh-jcap-${reason}`, timeout: 30 },
          resubmitAllowed: false,
          hint: '常规翻页/等待提示应被裁剪',
        },
      },
      meta: { complete: false, partialReason: reason },
      task: { state: reason === 'limit' ? 'succeeded' : 'running', complete: reason === 'limit', handle: `sh-jcap-${reason}`, termination: 'not_requested' },
    });

    const header = parseHeader(parts);
    assert.equal(header.data?.nextAction?.hint, undefined, `partialReason=${reason} 应维持紧凑裁剪`);
  }
});

test('T-JCAP-03: 软停批（endOfLog=false + nextJournalCursor）跨批续读无缝衔接，不丢行不重复', async () => {
  const all = Array.from({ length: 5 }, (_, i) => ({
    journalCursor: `jc-${i}`,
    message: Buffer.from(`chunk-${i}-${'x'.repeat(2048)}`, 'utf8'),
    encoding: 'utf8',
  }));
  const seenCursors = [];
  const backend = {
    async read(meta) {
      seenCursors.push(meta.startJournalCursor ?? null);
      const startIdx = meta.startJournalCursor
        ? all.findIndex((r) => r.journalCursor === meta.startJournalCursor)
        : 0;
      assert.ok(startIdx >= 0, `unexpected cursor ${meta.startJournalCursor}`);
      // 模拟 2MiB 软停批：每批仅吐 2 条，剩余交由 nextJournalCursor 续读
      const slice = all.slice(startIdx, startIdx + 2);
      const nextIdx = startIdx + slice.length;
      const hasMore = nextIdx < all.length;
      return {
        records: slice,
        nextJournalCursor: hasMore ? all[nextIdx].journalCursor : null,
        endOfLog: !hasMore,
      };
    },
  };

  const reader = createJournalReader({ backend });
  const identity = {
    handle: 'sh-jcap-stitch',
    installId: 'inst-jcap',
    bootId: '86753270-d6ea-4c20-a79f-a28171d53779',
    unit: 'vcp-task-jcap.service',
    systemdInvocationId: '8c04d62db09349868518ad3ab821e02d',
  };

  const collected = [];
  let cursor = null;
  for (let round = 0; round < 10; round += 1) {
    const win = await reader.readWindow(identity, cursor, { maxRecords: 1024, maxBytes: 1024 * 1024 });
    assert.ok(win.code === 'OK' || win.code === 'OK_END', `unexpected code ${win.code}`);
    for (const r of win.records) collected.push(r.message.toString('utf8'));
    if (win.complete) break;
    assert.ok(win.nextCursor, '未读尽时必须产出可续读游标');
    cursor = win.nextCursor;
  }

  assert.deepEqual(collected, all.map((r) => r.message.toString('utf8')));
  assert.deepEqual(seenCursors, [null, 'jc-2', 'jc-4']);
});

test('T-JCAP-04: helper 退出 3（单条超限/读取失败）仍显式返回 logUnavailable', async () => {
  const stderrChunks = [];
  const fakeSpawn = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    process.nextTick(() => {
      child.stderr.emit('data', Buffer.from('task-helper: journal: single MESSAGE exceeds 1048576 bytes\n'));
      child.emit('close', 3);
    });
    return child;
  };

  const backend = createHelperBackend({
    helperPath: '/bin/true',
    spawnImpl: fakeSpawn,
    onHelperStderr: (s) => stderrChunks.push(s),
  });
  const out = await backend.read({
    identity: {
      bootId: '86753270-d6ea-4c20-a79f-a28171d53779',
      systemdInvocationId: '8c04d62db09349868518ad3ab821e02d',
      unit: 'vcp-task-jcap.service',
    },
  });

  assert.equal(out.logUnavailable, true);
  assert.ok(stderrChunks.join('').includes('single MESSAGE exceeds 1048576'));
});