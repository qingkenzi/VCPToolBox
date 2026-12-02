'use strict';
/**
 * tests/repair/R04-contract.test.cjs — R04 恢复导航、预算与结果口径（R04-01..R04-09）。
 *
 * 层级：L2（真实 Search/ReadFile + fake/bounded context）。不触真实 systemd。
 * 断言在实现修复前应针对性失败；实现者不得修改本文件。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');

const WORK = path.resolve(__dirname, '..', '..');
const { searchExecute } = require(path.join(WORK, 'tools', 'Search.js'));
const { readExecute } = require(path.join(WORK, 'tools', 'ReadFile.js'));
const result = require(path.join(WORK, 'runtime', 'result.js'));

const bounded = (name, fn, timeout = 15000) => test(name, { timeout }, fn);
function mkroot(prefix = 'vcp-r04-') { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
function rmroot(root) { fs.rmSync(root, { recursive: true, force: true }); }
function sha(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
async function invoke(fn) { try { return await fn(); } catch (e) { return { status: 'error', error: { code: e && e.code, message: e && e.message } }; } }
const codeOf = (r) => r && r.error && r.error.code;

// R04-01：宽匹配 350 条，limit=100，同时撞条数与字节 → both，nextAction none
bounded('R04-01 350 宽匹配 limit=100 同时撞条数与字节 → truncationKind=both；nextAction.kind=none', async () => {
  const root = mkroot();
  try {
    for (let f = 0; f < 6; f++) {
      const lines = [];
      for (let i = 0; i < 70; i++) lines.push(`MATCH_${f}_${i}_` + 'x'.repeat(600));
      fs.writeFileSync(path.join(root, `f${f}.txt`), lines.join('\n') + '\n');
    }
    const r = await searchExecute({ pattern: 'MATCH_', path: root, limit: 100 }, {});
    assert.equal(r.data.truncationKind, 'both', `实际 ${r.data.truncationKind}`);
    assert.equal(r.data.nextAction && r.data.nextAction.kind, 'none');
    assert.equal(r.meta.complete, false);
  } finally { rmroot(root); }
});

// R04-02：纯条数截断给 reread（原查询完整）；恰好 limit 不给假截断
bounded('R04-02 纯条数截断→reread 且原查询字段完整；总数恰好=limit 不假截断', async () => {
  const root = mkroot();
  try {
    const lines = [];
    for (let i = 0; i < 20; i++) lines.push(`needle ${i}`);
    fs.writeFileSync(path.join(root, 'm.txt'), lines.join('\n') + '\n');
    const r = await searchExecute({ pattern: 'needle', path: root, limit: 5, ignoreCase: true, literal: true }, {});
    assert.equal(r.data.truncationKind, 'matches', `实际 ${r.data.truncationKind}`);
    assert.equal(r.data.nextAction.kind, 'reread');
    assert.equal(r.data.nextAction.tool, 'Search');
    assert.equal(r.data.nextAction.args.pattern, 'needle');
    assert.equal(r.data.nextAction.args.path, root);
    assert.equal(r.data.nextAction.args.ignoreCase, true);
    assert.equal(r.data.nextAction.args.literal, true);
    assert.ok(r.data.nextAction.args.limit > 5, 'limit 应更大');
    // 恰好 = limit 的对照：不截断
    const exact = await searchExecute({ pattern: 'needle', path: root, limit: 20 }, {});
    assert.equal(exact.data.truncated === true, false, '恰好 limit 不应假截断');
    assert.equal(exact.meta.complete, true);
  } finally { rmroot(root); }
});

// R04-03：采集硬界（跨 chunk 超 4MiB 单行 / stderr 超 64KiB）
bounded('R04-03 超大采集：有界终止该 rg、complete=false、未解析记录不报 No matches、无 unhandled', async () => {
  const root = mkroot();
  try {
    // 构造一个超大单行匹配（>4MiB）——rg 输出 JSONL 单行超过采集硬界
    fs.writeFileSync(path.join(root, 'huge.txt'), 'Z'.repeat(5 * 1024 * 1024));
    const r = await invoke(() => searchExecute({ pattern: 'Z', path: root, limit: 100 }, {}));
    // 允许两种结果：采集截断（complete=false）或单行被截断；关键是不得抛出无受控码的异常
    if (r.status === 'error') {
      assert.ok(typeof codeOf(r) === 'string', '错误必须有受控码');
    } else {
      assert.equal(r.meta.complete, false, '超采集硬界必须 complete=false');
      assert.notEqual(r.output, 'No matches found', '不得因限额报 No matches');
    }
  } finally { rmroot(root); }
});

// R04-04：多页 Read 版本绑定续页；两页之间改文件中段 → CONFLICT
bounded('R04-04 多页 Read→nextAction 携同 hash 严格前进；改文件中段后带旧 hash 续页→CONFLICT', async () => {
  const root = mkroot();
  try {
    const lines = [];
    for (let i = 0; i < 50; i++) lines.push(`line-${i}-` + 'a'.repeat(50));
    const body = lines.join('\n') + '\n';
    const file = path.join(root, 'p.txt');
    fs.writeFileSync(file, body);
    const r1 = await readExecute({ path: 'p.txt' }, { cwd: root, budget: { maxLines: 10, maxBytes: 100000 } });
    assert.equal(r1.status, 'success');
    const na = r1.data.nextAction;
    assert.equal(na.kind, 'reread');
    assert.equal(na.tool, 'ReadFile');
    assert.equal(na.args.path, file, '须为实际规范路径');
    assert.equal(na.args.offset, 11, '严格前进到下一行');
    assert.equal(na.args.expectedHash, r1.data.baseHash, '续页须带当前全文 hash');
    // 正常续页（同 hash）
    const r2 = await readExecute(na.args, { cwd: root, budget: { maxLines: 10, maxBytes: 100000 } });
    assert.equal(r2.status, 'success');
    assert.equal(r2.data.baseHash, r1.data.baseHash);
    // 改文件中段后用旧 hash 续页 → CONFLICT
    const mid = body.slice(0, 200) + 'CHANGED' + body.slice(200);
    fs.writeFileSync(file, mid);
    const r3 = await readExecute({ path: file, offset: 21, expectedHash: r1.data.baseHash }, { cwd: root, budget: { maxLines: 10, maxBytes: 100000 } });
    assert.equal(r3.status, 'error');
    assert.equal(codeOf(r3), 'CONFLICT');
  } finally { rmroot(root); }
});

// R04-05：地图模式后正文从 1 开始；超宽单行不给假恢复/shell 命令
bounded('R04-05 地图模式后正文从 offset=1；宽行 nextAction=none 且无 shell 命令建议', async () => {
  const root = mkroot();
  try {
    // 地图模式：需 VCPToolkitMapEnabled=true 且 .js 且超预算
    const jsLines = [];
    for (let i = 0; i < 400; i++) jsLines.push(`function f${i}() { return ${i}; }`);
    const jsFile = path.join(root, 'm.js');
    fs.writeFileSync(jsFile, jsLines.join('\n') + '\n');
    const prev = process.env.VCPToolkitMapEnabled;
    process.env.VCPToolkitMapEnabled = 'true';
    try {
      const rm = await readExecute({ path: 'm.js' }, { cwd: root, budget: { maxLines: 10, maxBytes: 400 } });
      if (rm.data.mapRendered) {
        assert.equal(rm.data.nextAction && rm.data.nextAction.args && rm.data.nextAction.args.offset, 1, '地图后正文须从 1 开始');
      }
    } finally {
      if (prev === undefined) delete process.env.VCPToolkitMapEnabled; else process.env.VCPToolkitMapEnabled = prev;
    }
    // 超宽单行
    fs.writeFileSync(path.join(root, 'wide.txt'), 'W'.repeat(5000) + '\n');
    const rw = await readExecute({ path: 'wide.txt' }, { cwd: root, budget: { maxLines: 10, maxBytes: 100 } });
    assert.equal(rw.status, 'success');
    assert.equal(rw.data.nextAction && rw.data.nextAction.kind, 'none');
    assert.doesNotMatch(rw.output, /sed -n|ShellRun|head -c/, '不得生成未引用路径的 shell 命令');
  } finally { rmroot(root); }
});

// R04-06：整文件上限不因进程外更改；消息不给 offset/limit 绕过建议
bounded('R04-06 文件 19B、进程内上限 8B → 拒绝且不推荐 offset/limit 绕过', async () => {
  const root = mkroot();
  try {
    fs.writeFileSync(path.join(root, 'small.txt'), 'x'.repeat(19));
    const r = await invoke(() => readExecute({ path: 'small.txt', offset: 1, limit: 1 }, { cwd: root, maxFileBytes: 8, signal: undefined }));
    assert.equal(r.status, 'error');
    assert.equal(codeOf(r), 'UNSUPPORTED_CONTENT');
    assert.doesNotMatch(r.error.message, /Use offset\/limit|use offset\/limit|offset\/limit to read/i, '不得建议 offset/limit 绕过');
  } finally { rmroot(root); }
});

// R04-07：预算非法回落，不出有效 0；只称单次正文预算
bounded('R04-07 budget 非法（0.5B/0/NaN/过大）按既有规则回落；不出现有效 0', async () => {
  const root = mkroot();
  try {
    fs.writeFileSync(path.join(root, 'b.txt'), 'hello\n');
    const { buildBudgetLimits } = require(path.join(WORK, 'VCPToolkit.js'));
    for (const bad of ['0.5B', '0', 'NaN']) {
      const b = buildBudgetLimits({ 'budget.maxBytes': bad });
      assert.ok(b.budget.maxBytes >= 1, `${bad} 不得产生有效 0 预算`);
    }
    // 过大封顶
    const big = buildBudgetLimits({ 'budget.maxBytes': '10MB' });
    assert.ok(big.budget.maxBytes <= 2 * 1024 * 1024);
  } finally { rmroot(root); }
});

// R04-08：normalizeProtocolV1 状态口径
bounded('R04-08 running/unknown + raw complete=true 仍非 complete；非法 task.state 被拒；CONFLICT 保留', () => {
  const running = result.normalizeProtocolV1('ShellAwait', {
    protocolVersion: 1, status: 'success', output: '', data: {},
    task: { state: 'running', complete: true }, meta: { complete: true },
  }, 'inv');
  assert.equal(running.meta.complete, false, 'running 一律 complete=false');
  const unknown = result.normalizeProtocolV1('ShellAwait', {
    protocolVersion: 1, status: 'success', output: '', data: {}, task: { state: 'unknown' },
  }, 'inv');
  assert.equal(unknown.meta.complete, false);
  assert.throws(() => result.normalizeProtocolV1('ReadFile', {
    protocolVersion: 1, status: 'success', output: '', data: {}, task: { state: 'bogus' },
  }, 'inv'), /task.state is invalid/);
  const conflict = result.normalizeProtocolV1('EditFile', {
    protocolVersion: 1, status: 'error', output: '', data: {}, error: { code: 'CONFLICT', message: 'x' },
  }, 'inv');
  assert.equal(conflict.error.code, 'CONFLICT', 'CONFLICT 不得被改成 INTERNAL_ERROR');
  // complete=false 且未给 partialReason → 补 unknown
  const partial = result.normalizeProtocolV1('ReadFile', {
    protocolVersion: 1, status: 'success', output: '', data: {}, task: { state: 'running' },
  }, 'inv');
  assert.equal(partial.meta.partialReason, 'unknown');
});

// R04-09：入口 closed/failed 返回带 invocationId 的 protocol-v1，无 result=null
bounded('R04-09 入口 closed 返回带 invocationId 的 protocol-v1；统一失败构造无 result=null', async () => {
  const { createFailureResult, toHostResult } = result;
  const internal = createFailureResult({ tool: 'ReadFile', invocationId: 'inv-9', code: 'CONFLICT', message: 'conflict' });
  assert.equal(internal.tool, 'ReadFile');
  assert.equal(internal.meta.invocationId, 'inv-9');
  assert.equal(internal.protocolVersion, 1);
  const host = toHostResult(internal);
  assert.equal(host.status, 'error');
  assert.ok(host.result && host.result.protocolVersion === 1, 'result 不得为 null');
  assert.equal('stack' in host.result, false);
  // 入口路径
  const entryPath = path.join(WORK, 'VCPToolkit.js');
  delete require.cache[require.resolve(entryPath)];
  const entry = require(entryPath);
  await entry.shutdown();
  const r = await entry.processToolCall({ tool: 'ReadFile', path: '/' });
  assert.equal(r.status, 'error');
  assert.ok(r.result && r.result.protocolVersion === 1, 'closed 也必须返回 protocol-v1');
  assert.equal(r.result.tool, 'ReadFile');
  assert.ok(typeof r.result.meta.invocationId === 'string' && r.result.meta.invocationId.length > 0);
});
