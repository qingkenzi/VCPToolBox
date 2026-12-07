'use strict';
/**
 * tests/search-regex-error.test.cjs — #3 非法正则报错完整性（rg stderr → INVALID_ARGUMENT 文案）。
 *
 * 守护的回归：此前 rg 的正则解析错误只透出首行 `rg: regex parse error:`，
 * 丢失第 2~4 行的模式片段/箭头定位与具体错因，调用方无法判断错在哪、错在何处。
 *
 * 契约：
 *  - 具体错因（rg 的 `error: ...` 行）必须出现在错误消息中；
 *  - 「位置」必须保留：模式片段 + `^`/`^^^` 箭头行，且箭头相对模式片段的列不变；
 *  - 有长度上限（超长模式/超长 stderr 不得把报错撑爆）；
 *  - 仍归 INVALID_ARGUMENT（可修正参数错），不变成内部故障。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fsp = require('node:fs/promises');

const WORK = path.resolve(__dirname, '..');
const { searchExecute } = require(path.join(WORK, 'tools', 'Search.js'));
const {
    formatRegexParseError,
    formatRegexParseErrorSummary,
    clipWithEllipsis,
    REGEX_ERROR_MAX_CHARS,
    REGEX_ERROR_LINE_MAX_CHARS,
    REGEX_ERROR_MAX_LINES,
} = require(path.join(WORK, 'tools', 'search', 'rg-backend.js'));

const bounded = (name, fn, timeout = 20000) => test(name, { timeout }, fn);

// 临时目录统一在文件级钩子里清理（不把 /tmp 垃圾留给后续 session）。
const createdDirs = [];
test.after(async () => {
    await Promise.all(createdDirs.map((d) => fsp.rm(d, { recursive: true, force: true })));
});

async function tmpDir() {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vcp-rgerr-'));
    createdDirs.push(dir);
    await fsp.writeFile(path.join(dir, 'a.txt'), 'hello\n', { flag: 'wx' });
    return dir;
}

/** 在 message 中找出箭头行及其上一行（模式片段），返回两者的前导列数。 */
function caretBlock(message) {
    const lines = String(message).split('\n');
    const caretIdx = lines.findIndex((l) => /^[ \t]*[\^~]+[ \t]*$/.test(l));
    assert.notEqual(caretIdx, -1, `必须保留箭头定位行，实际消息: ${JSON.stringify(message)}`);
    const snippet = lines[caretIdx - 1];
    assert.ok(snippet !== undefined && snippet.trim() !== '', '箭头行之前必须有模式片段行');
    return {
        snippet,
        caret: lines[caretIdx],
        snippetCol: snippet.length - snippet.trimStart().length,
        caretCol: lines[caretIdx].length - lines[caretIdx].trimStart().length,
    };
}

// ---------------------------------------------------------------------------
// L3：真实 rg 的端到端行为
// ---------------------------------------------------------------------------
bounded('真实 rg：非法正则报错同时保留错因与箭头定位', async () => {
    const dir = await tmpDir();
    let error = null;
    try {
        await searchExecute({ pattern: 'foo(', path: dir }, { cwd: dir });
    } catch (e) { error = e; }
    assert.ok(error, '非法正则必须报错');
    assert.equal(error.code, 'INVALID_ARGUMENT', `非法正则应归 INVALID_ARGUMENT，实际 ${error.code}`);
    const msg = String(error.message);
    assert.match(msg, /regex/i, `应说明是正则解析错误，实际: ${msg}`);
    assert.match(msg, /unclosed group/i, `必须包含具体错因，实际: ${msg}`);
    assert.ok(msg.includes('(?:foo()'), `必须保留模式片段（定位上下文），实际: ${msg}`);
    const { snippet, caret } = caretBlock(msg);
    assert.equal(snippet.trim(), '(?:foo()');
    assert.match(caret.trim(), /^\^+$/);
    // 首行仍是可读的「原因」，而不是退化为只有 `rg: regex parse error:`
    assert.match(msg.split('\n')[0], /invalid pattern \(regular expression\): unclosed group/i);
});

bounded('真实 rg：箭头列相对模式片段保持不变（位置可读）', async () => {
    const dir = await tmpDir();
    let error = null;
    // '*' 在 rg 包装后的模式 `(?:*)` 中位于第 3 列（0 基）——箭头必须指在那儿。
    try {
        await searchExecute({ pattern: '*', path: dir }, { cwd: dir });
    } catch (e) { error = e; }
    assert.ok(error, '非法正则必须报错');
    const msg = String(error.message);
    assert.match(msg, /repetition operator missing expression/i, `必须包含具体错因，实际: ${msg}`);
    const { snippet, snippetCol, caretCol } = caretBlock(msg);
    assert.equal(snippet.trim(), '(?:*)');
    assert.equal(caretCol - snippetCol, 3, `箭头必须对齐到模式中的 '*'（相对列 3），实际: ${JSON.stringify({ snippet, caretCol, snippetCol })}`);
});

bounded('真实 rg：超长非法模式仍保留错因且报错长度有上限', async () => {
    const dir = await tmpDir();
    let error = null;
    try {
        await searchExecute({ pattern: `(${'a'.repeat(2000)}`, path: dir }, { cwd: dir });
    } catch (e) { error = e; }
    assert.ok(error, '非法正则必须报错');
    const msg = String(error.message);
    assert.match(msg, /unclosed group/i, `超长模式也必须保留具体错因，实际首行: ${msg.split('\n')[0]}`);
    const head = 'search_files: invalid pattern (regular expression): ';
    assert.ok(
        msg.length <= head.length + REGEX_ERROR_MAX_CHARS + REGEX_ERROR_LINE_MAX_CHARS + 8,
        `报错长度必须有上限，实际 ${msg.length} 字符`,
    );
});

bounded('真实 rg：长模式中箭头列超出可见宽度时仍可见且对齐', async () => {
    const dir = await tmpDir();
    const pattern = `${'a'.repeat(300)}[`;
    let error = null;
    try {
        await searchExecute({ pattern, path: dir }, { cwd: dir });
    } catch (e) { error = e; }
    assert.ok(error, '非法正则必须报错');
    const msg = String(error.message);
    assert.match(msg, /unclosed character class/i, `必须包含具体错因，实际首行: ${msg.split('\n')[0]}`);
    const lines = msg.split('\n');
    const caretIdx = lines.findIndex((l) => /^[ \t]*\^+[ \t]*$/.test(l));
    assert.notEqual(caretIdx, -1, `长模式的箭头不得丢失，实际: ${JSON.stringify(msg)}`);
    const snippet = lines[caretIdx - 1];
    assert.ok(snippet.includes('…'), '超出可见宽度时片段应以省略号开窗');
    const col = lines[caretIdx].indexOf('^');
    assert.equal(snippet[col], '[', `箭头必须对齐到出错的 '['（列 ${col}），实际片段: ${JSON.stringify(snippet)}`);
    assert.ok(lines.every((l) => l.length <= REGEX_ERROR_LINE_MAX_CHARS), '每行长度必须受限');
});

bounded('真实 rg：箭头列接近行上限时箭头仍可见且对齐（199 窄带回归）', async () => {
    const dir = await tmpDir();
    // caretCol=199、箭头宽 5：旧判据（列 ≥ 200）会走普通裁切，^ 全部掉到第 200 列之后而消失。
    const pattern = `${'a'.repeat(195)}a{2,1}`;
    let error = null;
    try {
        await searchExecute({ pattern, path: dir }, { cwd: dir });
    } catch (e) { error = e; }
    assert.ok(error, '非法正则必须报错');
    const msg = String(error.message);
    assert.match(msg, /invalid repetition count range/i, `必须包含具体错因，实际首行: ${msg.split('\n')[0]}`);
    const lines = msg.split('\n');
    const caretIdx = lines.findIndex((l) => /^[ \t]*\^+[ \t]*$/.test(l));
    assert.notEqual(caretIdx, -1, `箭头不得整行消失，实际: ${JSON.stringify(msg)}`);
    const snippet = lines[caretIdx - 1];
    const col = lines[caretIdx].indexOf('^');
    assert.equal(snippet[col], '{', `箭头必须对齐到重复量词的 '{'（列 ${col}），实际片段: ${JSON.stringify(snippet)}`);
    assert.ok(lines.every((l) => l.length <= REGEX_ERROR_LINE_MAX_CHARS), '每行长度必须受限');
});

// ---------------------------------------------------------------------------
// L1：stderr → 摘要 的纯函数口径（空白规范化 / 长度上限 / 兜底）
// ---------------------------------------------------------------------------
test('formatRegexParseError：CRLF/尾随空白/空行规范化后保留原因与定位', () => {
    const stderr = 'rg: regex parse error:\r\n    (?:a{2,1})   \r\n        ^^^^^\r\n\r\n    error: invalid repetition count range\r\n';
    const { reason, block } = formatRegexParseError(stderr);
    assert.equal(reason, 'invalid repetition count range');
    const lines = block.split('\n');
    assert.equal(lines[0], 'rg: regex parse error:');
    assert.equal(lines[1], '(?:a{2,1})', '模式片段应去尾随空白并整体左移到 0 列');
    assert.equal(lines[2], '    ^^^^^', '箭头行应保持相对列（相对片段 4 列）');
    assert.equal(lines.length, 3, '不应把原因行混进定位块（避免重复）');
    assert.doesNotMatch(block, /\r/, '不得残留 CR');
    assert.doesNotMatch(block, /[ \t]+\n/, '不得残留行尾空白');
});

test('formatRegexParseError：多条 error 行合并且逐行/整体长度受限', () => {
    const stderr = [
        'rg: regex parse error:',
        `    (?:${'x'.repeat(500)}`,
        '    ^',
        `error: ${'e'.repeat(500)}`,
        `error: ${'f'.repeat(500)}`,
    ].join('\n');
    const { reason, block } = formatRegexParseError(stderr);
    assert.ok(reason.length <= REGEX_ERROR_LINE_MAX_CHARS, `原因必须截断（总长含省略号），实际 ${reason.length}`);
    assert.match(reason, /^e{10}/);
    assert.ok(reason.includes(';'), '多条原因应以 ; 合并');
    const blockLines = block.split('\n');
    assert.ok(blockLines.length <= REGEX_ERROR_MAX_LINES, `定位块行数必须受限，实际 ${blockLines.length}`);
    assert.ok(blockLines.every((l) => l.length <= REGEX_ERROR_LINE_MAX_CHARS), '定位块每行必须受限');
    assert.ok(block.length <= REGEX_ERROR_MAX_CHARS, `定位块总长必须受限（含省略号），实际 ${block.length}`);
});

test('clipWithEllipsis：截断总长严格 ≤ max（含省略号）', () => {
    assert.equal(clipWithEllipsis('abc', 3), 'abc');
    assert.equal(clipWithEllipsis('abcd', 3), 'ab…');
    assert.equal(clipWithEllipsis('a'.repeat(50), 10).length, 10);
    assert.equal(clipWithEllipsis('', 0), '');
    assert.equal(clipWithEllipsis('abc', 0), '', '极小上限兜底不得超长');
});

test('formatRegexParseError：箭头列 0..260 × 多种宽度时箭头恒可见且列对齐', () => {
    const failures = [];
    for (let caretCol = 0; caretCol <= 260; caretCol++) {
        for (const run of [1, 2, 3, 5, 40]) {
            const snippet = `${'z'.repeat(caretCol)}X`;
            const caretLine = `${' '.repeat(caretCol)}${'^'.repeat(run)}`;
            const stderr = ['rg: regex parse error:', `    ${snippet}`, `    ${caretLine}`, 'error: synthetic'].join('\n');
            const { block, reason } = formatRegexParseError(stderr);
            const lines = block.split('\n');
            const ci = lines.findIndex((l) => /[\^~]/.test(l));
            const ok = ci > 0
                && lines[ci].trim().startsWith('^')
                && lines.every((l) => l.length <= REGEX_ERROR_LINE_MAX_CHARS)
                && block.length <= REGEX_ERROR_MAX_CHARS
                && lines[ci - 1][lines[ci].indexOf('^')] === 'X'; // 箭头仍指向片段里的 X
            if (!ok) failures.push(`caretCol=${caretCol} run=${run}: ${JSON.stringify(block)}`);
            assert.equal(reason, 'synthetic');
        }
    }
    assert.deepEqual(failures, [], `以下组合丢失/错位了箭头：${failures.slice(0, 3).join(' | ')}`);
});

test('formatRegexParseError：行数/总长超限时仍保留箭头定位行', () => {
    const stderr = [
        'rg: regex parse error:',
        ...Array.from({ length: 20 }, () => `    ${'y'.repeat(300)}`),
        '    ^',
        'error: too many lines',
    ].join('\n');
    const { block, reason } = formatRegexParseError(stderr);
    assert.equal(reason, 'too many lines');
    assert.ok(block.length <= REGEX_ERROR_MAX_CHARS, `定位块总长必须受限，实际 ${block.length}`);
    assert.equal(block.split('\n')[0], 'rg: regex parse error:', '表头必须保留');
    assert.match(block.split('\n').pop(), /^[ \t]*\^+[ \t]*$/, '整体截断不得丢掉箭头定位行');
    assert.ok(block.includes('y'), '模式片段仍应可见');
});

test('formatRegexParseError：缺少 error 行时兜底为 parse error，不重复模式片段', () => {
    const stderr = 'rg: regex parse error:\n    (?:x[\n       ^';
    const { reason, block } = formatRegexParseError(stderr);
    assert.equal(reason, 'parse error', '没有原因行时不得把模式片段当原因重复一遍');
    assert.ok(block.includes('(?:x['), '定位块仍需保留模式片段');
    assert.equal(formatRegexParseErrorSummary(stderr), `parse error\n${block}`);
});

test('formatRegexParseError：空输入安全兜底', () => {
    const { reason, block } = formatRegexParseError('');
    assert.equal(reason, 'parse error');
    assert.equal(block, '');
    assert.equal(formatRegexParseErrorSummary(''), 'parse error');
});
